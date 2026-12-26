package alert

import (
	"bufio"
	"bytes"
	"io"
	"mime"
	"net"
	"net/mail"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeSMTP struct {
	listener net.Listener
	address  string
	port     int
	messages chan string
	done     chan struct{}
	close    sync.Once
}

func newFakeSMTP(t *testing.T) *fakeSMTP {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen fake SMTP: %v", err)
	}
	host, portText, err := net.SplitHostPort(listener.Addr().String())
	if err != nil {
		_ = listener.Close()
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		_ = listener.Close()
		t.Fatal(err)
	}
	f := &fakeSMTP{listener: listener, address: host, port: port, messages: make(chan string, 16), done: make(chan struct{})}
	go f.serve()
	t.Cleanup(f.Close)
	return f
}

func (f *fakeSMTP) Close() {
	f.close.Do(func() {
		_ = f.listener.Close()
		<-f.done
		close(f.messages)
	})
}

func (f *fakeSMTP) serve() {
	defer close(f.done)
	for {
		conn, err := f.listener.Accept()
		if err != nil {
			return
		}
		go f.handle(conn)
	}
}

func (f *fakeSMTP) handle(conn net.Conn) {
	defer conn.Close()
	reader := bufio.NewReader(conn)
	write := func(line string) bool {
		_, err := conn.Write([]byte(line))
		return err == nil
	}
	if !write("220 localhost ESMTP test\r\n") {
		return
	}
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		upper := strings.ToUpper(strings.TrimSpace(line))
		switch {
		case strings.HasPrefix(upper, "EHLO"), strings.HasPrefix(upper, "HELO"):
			_ = write("250-localhost\r\n250 OK\r\n")
		case strings.HasPrefix(upper, "MAIL FROM:"), strings.HasPrefix(upper, "RCPT TO:"):
			_ = write("250 OK\r\n")
		case upper == "DATA":
			if !write("354 End data with <CR><LF>.<CR><LF>\r\n") {
				return
			}
			var message bytes.Buffer
			for {
				data, err := reader.ReadString('\n')
				if err != nil {
					return
				}
				if data == ".\r\n" || data == ".\n" {
					break
				}
				if strings.HasPrefix(data, "..") {
					data = data[1:]
				}
				message.WriteString(data)
			}
			f.messages <- message.String()
			_ = write("250 queued\r\n")
		case upper == "QUIT":
			_ = write("221 bye\r\n")
			return
		default:
			_ = write("250 OK\r\n")
		}
	}
}

func (f *fakeSMTP) next(t *testing.T) string {
	t.Helper()
	select {
	case message, ok := <-f.messages:
		if !ok {
			t.Fatal("fake SMTP closed before receiving a message")
		}
		return message
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for SMTP message")
		return ""
	}
}

func smtpSettings(server *fakeSMTP) Settings {
	settings := DefaultSettings()
	settings.Enabled = true
	settings.Host = server.address
	settings.Port = server.port
	settings.Security = SecurityNone
	settings.From = "polarstar@example.test"
	settings.Recipients = []string{"oncall@example.test", "owner@example.test"}
	settings.PublicURL = "https://polarstar.example.test/"
	return settings
}

func waitDeliveryStatus(t *testing.T, m *Manager, count int) []Record {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		records := m.Records(10)
		sent := 0
		for _, record := range records {
			if record.Status == StatusSent {
				sent++
			}
		}
		if sent >= count {
			return records
		}
		if time.Now().After(deadline) {
			t.Fatalf("delivery history = %+v, want %d sent", records, count)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestSettingsEncryptPasswordAndPreserveOnReload(t *testing.T) {
	dir := t.TempDir()
	m, err := newManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	settings := DefaultSettings()
	settings.Host = "smtp.example.test"
	settings.Username = "mailer"
	settings.Password = "  secret with spaces  "
	settings.From = "PolarStar <polarstar@example.test>"
	settings.Recipients = []string{"On Call <oncall@example.test>", "oncall@example.test"}
	updated, err := m.UpdateSettings(settings)
	if err != nil {
		t.Fatalf("update settings: %v", err)
	}
	if !updated.PasswordSet || updated.Password != "" || len(updated.Recipients) != 1 || updated.Recipients[0] != "oncall@example.test" {
		t.Fatalf("public settings = %+v", updated)
	}
	data, err := os.ReadFile(filepath.Join(dir, settingsFile))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte("secret with spaces")) {
		t.Fatalf("settings file contains plaintext password: %s", data)
	}
	for _, name := range []string{keyFile, settingsFile} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0600 {
			t.Fatalf("%s mode = %o", name, info.Mode().Perm())
		}
	}
	m.Close()

	reloaded, err := newManager(dir)
	if err != nil {
		t.Fatalf("reload manager: %v", err)
	}
	defer reloaded.Close()
	if reloaded.password != "  secret with spaces  " {
		t.Fatalf("reloaded password = %q", reloaded.password)
	}
	public := reloaded.Settings()
	if !public.PasswordSet || public.Password != "" {
		t.Fatalf("reloaded public settings = %+v", public)
	}

	// An omitted password preserves the credential; clearPassword removes it.
	settings = public
	settings.From = "polarstar@example.test"
	if _, err := reloaded.UpdateSettings(settings); err != nil {
		t.Fatalf("preserve password: %v", err)
	}
	if reloaded.password != "  secret with spaces  " {
		t.Fatalf("password changed by update = %q", reloaded.password)
	}
	settings.ClearPassword = true
	if _, err := reloaded.UpdateSettings(settings); err != nil {
		t.Fatalf("clear password: %v", err)
	}
	if reloaded.password != "" || reloaded.Settings().PasswordSet {
		t.Fatalf("password was not cleared: %+v", reloaded.Settings())
	}
}

func TestSettingsValidation(t *testing.T) {
	base := DefaultSettings()
	base.Enabled = true
	base.Host = "smtp.example.test"
	base.From = "polarstar@example.test"
	base.Recipients = []string{"oncall@example.test"}

	cases := []struct {
		name            string
		mutate          func(*Settings)
		requireDelivery bool
	}{
		{"missing host", func(s *Settings) { s.Host = "" }, false},
		{"missing sender", func(s *Settings) { s.From = "" }, false},
		{"missing global recipient for test", func(s *Settings) { s.Recipients = nil }, true},
		{"bad recipient", func(s *Settings) { s.Recipients = []string{"not-an-address"} }, false},
		{"bad security", func(s *Settings) { s.Security = "ssl" }, false},
		{"header injection", func(s *Settings) { s.From = "a@example.test\r\nBcc: victim@example.test" }, false},
		{"unknown event", func(s *Settings) { s.Events = []string{"node.exploded"} }, false},
		{"password without user", func(s *Settings) { s.Password = "secret" }, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			candidate := base
			candidate.Recipients = append([]string(nil), base.Recipients...)
			candidate.Events = append([]string(nil), base.Events...)
			tc.mutate(&candidate)
			if _, err := validateSettings(candidate, tc.requireDelivery); err == nil {
				t.Fatalf("invalid settings accepted: %+v", candidate)
			}
		})
	}
}

func TestSettingsAllowUserOnlyRecipients(t *testing.T) {
	settings := DefaultSettings()
	settings.Enabled = true
	settings.Host = "smtp.example.test"
	settings.From = "polarstar@example.test"
	if _, err := validateSettings(settings, false); err != nil {
		t.Fatalf("user-only settings rejected: %v", err)
	}
	if _, err := validateSettings(settings, true); err == nil {
		t.Fatal("global test accepted without a global recipient")
	}
}

func TestUserSettingsPersistAndDelete(t *testing.T) {
	dir := t.TempDir()
	m, err := newManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := m.UpdateUserSettings("bob", UserSettings{
		Username: "spoofed", Email: "Bob <bob@example.test>", Enabled: true,
		Events: []string{EventDeploymentFailed, EventDeploymentFailed},
	})
	if err != nil {
		t.Fatalf("update user settings: %v", err)
	}
	if updated.Username != "bob" || updated.Email != "bob@example.test" || !updated.Enabled ||
		len(updated.Events) != 1 || updated.Events[0] != EventDeploymentFailed || updated.UpdatedAt == "" {
		t.Fatalf("updated user settings = %+v", updated)
	}
	if _, err := m.UpdateUserSettings("bob", UserSettings{Email: "bob@example.test", Enabled: true, Events: []string{"node.exploded"}}); err == nil {
		t.Fatal("unknown event accepted in a personal subscription")
	}
	m.Close()

	reloaded, err := newManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reloaded.Close()
	got := reloaded.UserSettings("bob")
	if got.Email != "bob@example.test" || !got.Enabled || len(got.Events) != 1 {
		t.Fatalf("reloaded user settings = %+v", got)
	}
	if list := reloaded.UserSettingsList(); len(list) != 1 || list[0].Username != "bob" || list[0].Email != "bob@example.test" {
		t.Fatalf("user recipient list = %+v", list)
	}
	if err := reloaded.DeleteUserSettings("bob"); err != nil {
		t.Fatal(err)
	}
	if got := reloaded.UserSettings("bob"); got.Enabled || got.Email != "" {
		t.Fatalf("deleted user settings = %+v", got)
	}
}

func TestNodeIncidentDeduplicatesAndSendsRecovery(t *testing.T) {
	server := newFakeSMTP(t)
	m, err := newManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.retries = nil
	if _, err := m.UpdateSettings(smtpSettings(server)); err != nil {
		t.Fatal(err)
	}

	m.Notify(Notification{
		Type: EventNodeUnreachable, State: StateFiring, Severity: "critical",
		Subject: "Node unreachable: node-a", Message: "probe failed",
		Node: "node-a", Resource: "node-a", Incident: "node:node-a",
	})
	first := server.next(t)
	// A repeated firing inside the cooldown must not send another email.
	m.Notify(Notification{
		Type: EventNodeUnreachable, State: StateFiring, Severity: "critical",
		Subject: "Node unreachable: node-a", Message: "probe failed",
		Node: "node-a", Resource: "node-a", Incident: "node:node-a",
	})
	time.Sleep(100 * time.Millisecond)
	select {
	case duplicate := <-server.messages:
		t.Fatalf("duplicate alert delivered inside cooldown: %s", duplicate)
	default:
	}
	m.notifyNodeState("node-a", "unreachable", "ready", "")
	recovery := server.next(t)
	for label, raw := range map[string]string{"alert": first, "recovery": recovery} {
		message, err := mail.ReadMessage(strings.NewReader(raw))
		if err != nil {
			t.Fatalf("%s message: %v", label, err)
		}
		subject, err := new(mime.WordDecoder).DecodeHeader(message.Header.Get("Subject"))
		if err != nil {
			t.Fatalf("%s subject: %v", label, err)
		}
		if !strings.Contains(subject, "[PolarStar]") {
			t.Fatalf("%s subject = %q", label, subject)
		}
		body, _ := bufio.NewReader(message.Body).ReadString(0)
		if !strings.Contains(body, "https://polarstar.example.test/ui") {
			t.Fatalf("%s body lacks dashboard URL: %s", label, body)
		}
	}
	records := waitDeliveryStatus(t, m, 2)
	if len(records) != 2 || records[0].State != StateResolved || records[1].State != StateFiring {
		t.Fatalf("delivery records = %+v", records)
	}
}

func TestDeploymentRetryBypassesCooldown(t *testing.T) {
	server := newFakeSMTP(t)
	m, err := newManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.retries = nil
	if _, err := m.UpdateSettings(smtpSettings(server)); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		m.Notify(Notification{
			Type: EventDeploymentFailed, State: StateFiring, Severity: "error",
			Subject: "Deployment failed: env-a", Message: "retry failed",
			Resource: "env-a", Incident: "deployment:env-a", BypassCooldown: true,
		})
		_ = server.next(t)
	}
	waitDeliveryStatus(t, m, 2)
}

func TestOwnerAlertUsesUserSubscription(t *testing.T) {
	server := newFakeSMTP(t)
	m, err := newManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.retries = nil
	settings := smtpSettings(server)
	settings.Recipients = []string{"ops@example.test"}
	if _, err := m.UpdateSettings(settings); err != nil {
		t.Fatal(err)
	}
	if _, err := m.UpdateUserSettings("alice", UserSettings{
		Email: "alice@example.test", Enabled: true,
		Events: []string{EventDeploymentFailed, EventDeploymentRecovered},
	}); err != nil {
		t.Fatal(err)
	}

	m.Notify(Notification{
		Type: EventDeploymentFailed, State: StateFiring, Severity: "error",
		Subject: "Deployment failed: env-a", Message: "clone failed",
		Resource: "env-a", Owner: "alice", Incident: "deployment:env-a", BypassCooldown: true,
	})
	toFor := func(raw string) string {
		t.Helper()
		message, err := mail.ReadMessage(strings.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		return message.Header.Get("To")
	}
	if got := toFor(server.next(t)); got != "ops@example.test" {
		t.Fatalf("global recipient = %q", got)
	}
	if got := toFor(server.next(t)); got != "alice@example.test" {
		t.Fatalf("owner recipient = %q", got)
	}
	records := waitDeliveryStatus(t, m, 2)
	if len(records) != 2 || records[0].Audience != "user" || records[1].Audience != "global" {
		t.Fatalf("owner delivery records = %+v", records)
	}

	// The owner is not subscribed to automation events, so only global mail is
	// created even though the SMTP event is globally enabled.
	m.Notify(Notification{
		Type: EventAutomationFailed, State: StateFiring, Severity: "error",
		Subject: "Automation failed: env-a", Message: "case failed",
		Resource: "env-a/box", Owner: "alice", BypassCooldown: true,
	})
	if got := toFor(server.next(t)); got != "ops@example.test" {
		t.Fatalf("unsubscribed owner recipient = %q", got)
	}
}

func TestResourceAlertRequiresMatchingOwner(t *testing.T) {
	m := &Manager{
		settings: Settings{Enabled: true, Events: allEvents},
		users:    map[string]UserSettings{"alice": {Enabled: true, Email: "alice@example.test", Events: defaultUserEvents}},
		now:      time.Now, incidents: make(map[string]time.Time), queue: make(chan delivery, 10),
	}
	for _, owner := range []string{"", "  ", "bob"} {
		for _, event := range defaultUserEvents {
			m.Notify(Notification{Type: event, Owner: owner, Subject: "resource alert", Resource: "env-a"})
			if len(m.queue) != 0 {
				t.Fatalf("%s for owner %q queued for alice", event, owner)
			}
		}
	}
}

func TestUserCanBeOnlyRecipientAndTestDelivery(t *testing.T) {
	server := newFakeSMTP(t)
	m, err := newManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.retries = nil
	settings := smtpSettings(server)
	settings.Recipients = nil
	if _, err := m.UpdateSettings(settings); err != nil {
		t.Fatal(err)
	}
	if _, err := m.UpdateUserSettings("alice", UserSettings{
		Email: "alice@example.test", Enabled: true, Events: []string{EventAutomationFailed, EventNodeUnreachable},
	}); err != nil {
		t.Fatal(err)
	}
	m.Notify(Notification{
		Type: EventAutomationFailed, State: StateFiring, Severity: "error",
		Subject: "Automation failed: env-a", Message: "case failed",
		Resource: "env-a/box", Owner: "alice", BypassCooldown: true,
	})
	message, err := mail.ReadMessage(strings.NewReader(server.next(t)))
	if err != nil {
		t.Fatal(err)
	}
	if message.Header.Get("To") != "alice@example.test" {
		t.Fatalf("user-only recipient = %q", message.Header.Get("To"))
	}
	waitDeliveryStatus(t, m, 1)

	// Infrastructure alerts without an owner go to every subscribed user.
	m.Notify(Notification{
		Type: EventNodeUnreachable, State: StateFiring, Severity: "critical",
		Subject: "Node unreachable: node-a", Message: "probe failed",
		Node: "node-a", Resource: "node-a", Incident: "node:node-a",
	})
	message, err = mail.ReadMessage(strings.NewReader(server.next(t)))
	if err != nil {
		t.Fatal(err)
	}
	if message.Header.Get("To") != "alice@example.test" {
		t.Fatalf("node alert user recipient = %q", message.Header.Get("To"))
	}
	waitDeliveryStatus(t, m, 2)

	if err := m.SendUserTest("alice"); err != nil {
		t.Fatalf("user test delivery: %v", err)
	}
	message, err = mail.ReadMessage(strings.NewReader(server.next(t)))
	if err != nil {
		t.Fatal(err)
	}
	subject, err := new(mime.WordDecoder).DecodeHeader(message.Header.Get("Subject"))
	if err != nil || subject != "[PolarStar][INFO] User alert test email" {
		t.Fatalf("user test subject = %q (%v)", subject, err)
	}
}

func TestSendTestUsesSavedSettingsWhileDisabled(t *testing.T) {
	server := newFakeSMTP(t)
	m, err := newManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	settings := smtpSettings(server)
	settings.Enabled = false
	if _, err := m.UpdateSettings(settings); err != nil {
		t.Fatal(err)
	}
	if err := m.SendTest(); err != nil {
		t.Fatalf("send test: %v", err)
	}
	raw := server.next(t)
	message, err := mail.ReadMessage(strings.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	subject, err := new(mime.WordDecoder).DecodeHeader(message.Header.Get("Subject"))
	if err != nil || subject != "[PolarStar][INFO] Test email" {
		t.Fatalf("test subject = %q (%v)", subject, err)
	}
	records := m.Records(10)
	if len(records) != 1 || records[0].Type != "test.email" || records[0].Status != StatusSent {
		t.Fatalf("test delivery record = %+v", records)
	}
}

func TestMessageSanitizesSubjectAndRetainsBody(t *testing.T) {
	settings := DefaultSettings()
	settings.From = "polarstar@example.test"
	settings.Recipients = []string{"oncall@example.test"}
	raw, err := buildMessage(settings, "line one\r\nBcc: victim@example.test", "hello\nworld")
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte("\r\nBcc:")) {
		t.Fatalf("header injection retained: %s", raw)
	}
	message, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	if message.Header.Get("Bcc") != "" {
		t.Fatalf("injected Bcc header = %q", message.Header.Get("Bcc"))
	}
	subject, err := new(mime.WordDecoder).DecodeHeader(message.Header.Get("Subject"))
	if err != nil {
		t.Fatal(err)
	}
	if subject != "line one Bcc: victim@example.test" {
		t.Fatalf("subject = %q", subject)
	}
	bodyBytes, err := io.ReadAll(message.Body)
	if err != nil || string(bodyBytes) != "hello\r\nworld\r\n" {
		t.Fatalf("body = %q (%v)", bodyBytes, err)
	}
}

func TestQueuedHistoryIsMarkedFailedOnRestart(t *testing.T) {
	dir := t.TempDir()
	st, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.saveHistory([]Record{{ID: "al-1", Type: EventNodeUnreachable, Status: StatusQueued}}); err != nil {
		t.Fatal(err)
	}
	m, err := newManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	records := m.Records(10)
	if len(records) != 1 || records[0].Status != StatusFailed || !strings.Contains(records[0].LastError, "restarted") {
		t.Fatalf("reloaded record = %+v", records)
	}
}

func TestAccessDeniedGlobalCooldown(t *testing.T) {
	server := newFakeSMTP(t)
	dir := t.TempDir()
	m, err := newManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	settings := smtpSettings(server)
	settings.CooldownMinutes = 10
	if _, err = m.UpdateSettings(settings); err != nil {
		t.Fatal(err)
	}
	if _, err = m.UpdateUserSettings("guest", UserSettings{Enabled: true, Email: "guest@example.test", Events: []string{EventAccessDenied}}); err == nil {
		t.Fatal("guest subscribed to security mail")
	}
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	m.now = func() time.Time { return now }
	var wg sync.WaitGroup
	for i := range 100 {
		wg.Go(func() {
			if i%2 == 0 {
				m.notifyAccessDenied("auth.login", "192.0.2."+strconv.Itoa(i)+":5000", 401)
			} else {
				m.notifyAccessDenied("access.denied", "[2001:db8::1]:5001", 403)
			}
		})
	}
	wg.Wait()
	server.next(t)
	records := waitDeliveryStatus(t, m, 1)
	if len(records) != 1 || records[0].Audience != "global" || records[0].Type != EventAccessDenied {
		t.Fatalf("unexpected mail: %+v", records)
	}
	now = now.Add(10 * time.Minute)
	m.notifyAccessDenied("access.rate_limited", "[2001:db8::1]:5002", 429)
	server.next(t)
	records = waitDeliveryStatus(t, m, 2)
	if len(records) != 2 || !strings.Contains(records[0].Message, "suppressed during cooldown: 99") || !strings.Contains(records[0].Message, "Source IP: 2001:db8::1") {
		t.Fatal(records)
	}
	m.Close()
	restarted, err := newManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	restarted.now = func() time.Time { return now.Add(time.Minute) }
	restarted.notifyAccessDenied("auth.login", "192.0.2.1:123", 401)
	if restarted.historyCount() != 2 {
		t.Fatal("restart bypassed cooldown")
	}
}

func TestAccessDeniedSettings(t *testing.T) {
	server := newFakeSMTP(t)
	m, err := newManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	settings := smtpSettings(server)
	for _, event := range []string{EventNodeUnreachable, EventAccessDenied} {
		settings.Events = []string{event}
		if event == EventAccessDenied {
			settings.Recipients = nil
		}
		if _, err := m.UpdateSettings(settings); err != nil {
			t.Fatal(err)
		}
		m.notifyAccessDenied("access.denied", "192.0.2.1:123", 403)
		if m.historyCount() != 0 {
			t.Fatal("unexpected security mail")
		}
	}
}
