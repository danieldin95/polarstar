package alert

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/danieldin95/lightstar/pkg/libstar"
)

var (
	ErrUnavailable = errors.New("alert service is unavailable")
	defaultManager atomic.Pointer[Manager]
)

type delivery struct {
	recordID string
	settings Settings
	password string
	message  []byte
}

// Manager owns settings, bounded delivery history and the asynchronous mail
// worker. A single worker preserves a deterministic delivery order and keeps
// alert producers from waiting on SMTP.
type Manager struct {
	store            *store
	mu               sync.Mutex
	persistMu        sync.Mutex
	settings         Settings
	password         string
	history          []Record
	users            map[string]UserSettings
	incidents        map[string]time.Time
	suppressedAccess uint64
	queue            chan delivery
	retries          []time.Duration
	now              func() time.Time
	stop             chan struct{}
	done             chan struct{}
	closeOnce        sync.Once
}

func newManager(dir string) (*Manager, error) {
	s, err := openStore(dir)
	if err != nil {
		return nil, err
	}
	settings, password, err := s.loadSettings()
	if err != nil {
		return nil, err
	}
	settings = normalizeSettings(settings)
	settings, err = validateSettings(settings, false)
	if err != nil {
		return nil, err
	}
	history, err := s.loadHistory()
	if err != nil {
		return nil, err
	}
	users, err := s.loadUserSettings()
	if err != nil {
		return nil, err
	}
	for i := range history {
		if history[i].Status == StatusQueued {
			history[i].Status = StatusFailed
			history[i].LastError = "manager restarted before email delivery"
		}
	}
	m := &Manager{
		store: s, settings: settings, password: password, history: history, users: users,
		incidents: make(map[string]time.Time), queue: make(chan delivery, 128),
		retries: []time.Duration{2 * time.Second, 10 * time.Second}, now: time.Now,
		stop: make(chan struct{}), done: make(chan struct{}),
	}
	for _, record := range history {
		if record.Incident == "" {
			continue
		}
		switch record.State {
		case StateFiring:
			if at, err := time.Parse(time.RFC3339, record.OccurredAt); err == nil {
				m.incidents[record.Incident] = at
			}
		case StateResolved:
			delete(m.incidents, record.Incident)
		}
	}
	go m.worker()
	return m, nil
}

func (m *Manager) worker() {
	defer close(m.done)
	for {
		select {
		case <-m.stop:
			return
		case job := <-m.queue:
			m.deliver(job)
		}
	}
}

func (m *Manager) deliver(job delivery) {
	var lastErr error
	for attempt := 0; attempt <= len(m.retries); attempt++ {
		err := sendSMTP(job.settings, job.password, job.message)
		status := StatusSent
		if err != nil {
			status = StatusFailed
			lastErr = err
		}
		m.updateRecord(job.recordID, func(record *Record) {
			record.Status = status
			record.Attempts = attempt + 1
			if err == nil {
				record.SentAt = m.now().UTC().Format(time.RFC3339)
				record.LastError = ""
			} else {
				record.LastError = err.Error()
			}
		})
		if err == nil {
			return
		}
		if attempt == len(m.retries) {
			break
		}
		select {
		case <-m.stop:
			return
		case <-time.After(m.retries[attempt]):
		}
	}
	libstar.Warn("alert delivery %s failed: %v", job.recordID, lastErr)
}

func (m *Manager) Close() {
	m.closeOnce.Do(func() {
		close(m.stop)
		<-m.done
	})
}

// Initialize configures the process-wide manager. A missing directory or
// settings file creates a disabled default configuration.
func Init(dir string) error {
	m, err := newManager(dir)
	if err != nil {
		return err
	}
	if old := defaultManager.Swap(m); old != nil {
		old.Close()
	}
	return nil
}

// Close stops the process-wide worker. It is primarily useful in tests.
func Close() {
	if old := defaultManager.Swap(nil); old != nil {
		old.Close()
	}
}

func Default() *Manager { return defaultManager.Load() }

func (m *Manager) publicSettingsLocked() Settings {
	settings := m.settings
	settings.Password = ""
	settings.PasswordSet = m.password != ""
	settings.ClearPassword = false
	settings.Recipients = slices.Clone(settings.Recipients)
	settings.Events = slices.Clone(settings.Events)
	return settings
}

func (m *Manager) Settings() Settings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.publicSettingsLocked()
}

// UpdateSettings validates and atomically replaces the configuration. An
// empty password preserves the stored credential; ClearPassword removes it.
func (m *Manager) UpdateSettings(input Settings) (Settings, error) {
	if input.Password != "" && input.ClearPassword {
		return Settings{}, invalidSettingsf("password and clearPassword cannot be set together")
	}
	validated, err := validateSettings(input, false)
	if err != nil {
		return Settings{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	password := m.password
	if validated.ClearPassword {
		password = ""
	} else if validated.Password != "" {
		password = validated.Password
	}
	validated.Password = ""
	validated.PasswordSet = password != ""
	validated.ClearPassword = false
	if err := m.store.saveSettings(validated, password); err != nil {
		return Settings{}, err
	}
	if !validated.Enabled || !slices.Contains(validated.Events, EventAccessDenied) || !slices.Equal(validated.Recipients, m.settings.Recipients) {
		m.suppressedAccess = 0
	}
	m.settings, m.password = validated, password
	return m.publicSettingsLocked(), nil
}

func cloneUserSettings(values map[string]UserSettings) map[string]UserSettings {
	out := make(map[string]UserSettings, len(values))
	for username, settings := range values {
		settings.Events = slices.Clone(settings.Events)
		out[username] = settings
	}
	return out
}

func (m *Manager) UserSettings(username string) UserSettings {
	username = strings.TrimSpace(username)
	m.mu.Lock()
	defer m.mu.Unlock()
	settings, ok := m.users[username]
	if !ok {
		settings = DefaultUserSettings()
	}
	settings.Username = username
	settings.Events = slices.Clone(settings.Events)
	return settings
}

// UpdateUserSettings saves one account's personal alert email and event
// subscription. The caller supplies the authenticated username, never the
// request body, so a guest cannot modify another account.
func (m *Manager) UpdateUserSettings(username string, input UserSettings) (UserSettings, error) {
	username = strings.TrimSpace(username)
	if username == "" {
		return UserSettings{}, fmt.Errorf("%w: username is required", ErrInvalidUserSettings)
	}
	input.Username = username
	input.UpdatedAt = ""
	validated, err := validateUserSettings(input)
	if err != nil {
		return UserSettings{}, err
	}
	validated.Username = username
	validated.UpdatedAt = m.now().UTC().Format(time.RFC3339)
	m.mu.Lock()
	defer m.mu.Unlock()
	next := cloneUserSettings(m.users)
	next[username] = validated
	if err := m.store.saveUserSettings(next); err != nil {
		return UserSettings{}, err
	}
	m.users = next
	result := validated
	result.Events = slices.Clone(result.Events)
	return result, nil
}

func (m *Manager) DeleteUserSettings(username string) error {
	username = strings.TrimSpace(username)
	if username == "" {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.users[username]; !ok {
		return nil
	}
	next := cloneUserSettings(m.users)
	delete(next, username)
	if err := m.store.saveUserSettings(next); err != nil {
		return err
	}
	m.users = next
	return nil
}

// UserSettingsList returns accounts with a configured receiving address for
// the administrator's test-recipient selector. Disabled subscriptions remain
// testable so an administrator can validate an address before enabling it.
func (m *Manager) UserSettingsList() []UserSettings {
	m.mu.Lock()
	defer m.mu.Unlock()
	items := make([]UserSettings, 0, len(m.users))
	for username, settings := range m.users {
		if strings.TrimSpace(settings.Email) == "" {
			continue
		}
		settings.Username = username
		settings.Events = slices.Clone(settings.Events)
		items = append(items, settings)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Username < items[j].Username })
	return items
}

func (m *Manager) Records(limit int) []Record {
	m.mu.Lock()
	defer m.mu.Unlock()
	if limit <= 0 || limit > len(m.history) {
		limit = len(m.history)
	}
	if limit > maxConfiguredHistoryItems {
		limit = maxConfiguredHistoryItems
	}
	out := make([]Record, 0, limit)
	for i := len(m.history) - 1; i >= 0 && len(out) < limit; i-- {
		out = append(out, m.history[i])
	}
	return out
}

func (m *Manager) historyCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.history)
}

func (m *Manager) appendRecord(record Record) {
	m.mu.Lock()
	m.history = append(m.history, record)
	if len(m.history) > maxConfiguredHistoryItems {
		m.history = append([]Record(nil), m.history[len(m.history)-maxConfiguredHistoryItems:]...)
	}
	m.mu.Unlock()
}

func (m *Manager) updateRecord(id string, fn func(*Record)) {
	m.mu.Lock()
	for i := len(m.history) - 1; i >= 0; i-- {
		if m.history[i].ID != id {
			continue
		}
		fn(&m.history[i])
		break
	}
	m.mu.Unlock()
	m.persistHistory()
}

func (m *Manager) persistHistory() {
	m.persistMu.Lock()
	defer m.persistMu.Unlock()
	m.mu.Lock()
	records := slices.Clone(m.history)
	m.mu.Unlock()
	if err := m.store.saveHistory(records); err != nil {
		libstar.Warn("alert history save: %v", err)
	}
}

func newRecordID() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("al-%d", time.Now().UnixNano())
	}
	return "al-" + hex.EncodeToString(raw[:])
}

func (m *Manager) snapshotLocked() (Settings, string) {
	settings := m.settings
	settings.Recipients = slices.Clone(settings.Recipients)
	settings.Events = slices.Clone(settings.Events)
	return settings, m.password
}

func addressInList(address string, values []string) bool {
	for _, value := range values {
		if strings.EqualFold(strings.TrimSpace(value), strings.TrimSpace(address)) {
			return true
		}
	}
	return false
}

type recipientGroup struct {
	recipients []string
	audience   string
}

func isClusterWideNodeEvent(event string) bool {
	return event == EventNodeUnreachable || event == EventNodeRecovered || event == EventNodeTemperature
}

// Notify enqueues one lifecycle notification. Firing incidents are suppressed
// during their cooldown unless the caller asks to bypass it. A resolved event
// is only delivered when the same incident was previously fired.
func (m *Manager) Notify(notification Notification) {
	if notification.State != StateResolved {
		notification.State = StateFiring
	}
	if notification.Severity == "" {
		if notification.State == StateResolved {
			notification.Severity = "info"
		} else {
			notification.Severity = "warning"
		}
	}
	m.mu.Lock()
	if !m.settings.Enabled {
		m.mu.Unlock()
		return
	}
	eventEnabled := slices.Contains(m.settings.Events, notification.Type)
	now := m.now()
	if !eventEnabled {
		if notification.State == StateResolved && notification.Incident != "" {
			delete(m.incidents, notification.Incident)
		}
		m.mu.Unlock()
		return
	}
	globalRecipients := slices.Clone(m.settings.Recipients)
	userRecipients := make([]string, 0, 2)
	seenRecipients := make(map[string]bool)
	addUserRecipient := func(settings UserSettings) {
		email := strings.TrimSpace(settings.Email)
		key := strings.ToLower(email)
		if email != "" && !seenRecipients[key] {
			seenRecipients[key] = true
			userRecipients = append(userRecipients, email)
		}
	}
	if owner := strings.TrimSpace(notification.Owner); owner != "" {
		userSettings, ok := m.users[owner]
		if ok && userSettings.Enabled && slices.Contains(userSettings.Events, notification.Type) {
			addUserRecipient(userSettings)
		}
	} else if isClusterWideNodeEvent(notification.Type) {
		for _, userSettings := range m.users {
			if userSettings.Enabled && slices.Contains(userSettings.Events, notification.Type) {
				addUserRecipient(userSettings)
			}
		}
		sort.Slice(userRecipients, func(i, j int) bool { return strings.ToLower(userRecipients[i]) < strings.ToLower(userRecipients[j]) })
	}
	if len(globalRecipients) == 0 && len(userRecipients) == 0 {
		if notification.State == StateResolved && notification.Incident != "" {
			delete(m.incidents, notification.Incident)
		}
		m.mu.Unlock()
		return
	}
	if notification.Incident != "" {
		last, active := m.incidents[notification.Incident]
		if notification.State == StateResolved {
			if !active {
				m.mu.Unlock()
				return
			}
			delete(m.incidents, notification.Incident)
		} else {
			if active && !notification.BypassCooldown && now.Sub(last) < time.Duration(m.settings.CooldownMinutes)*time.Minute {
				if notification.Type == EventAccessDenied {
					m.suppressedAccess++
				}
				m.mu.Unlock()
				return
			}
			if notification.Type == EventAccessDenied && m.suppressedAccess > 0 {
				notification.Message += fmt.Sprintf("\nAdditional requests suppressed during cooldown: %d", m.suppressedAccess)
				m.suppressedAccess = 0
			}
			m.incidents[notification.Incident] = now
		}
	}
	settings, password := m.snapshotLocked()
	m.mu.Unlock()

	occurred := notification.OccurredAt
	if occurred.IsZero() {
		occurred = now
	}
	groups := make([]recipientGroup, 0, 2)
	if len(settings.Recipients) > 0 {
		groups = append(groups, recipientGroup{recipients: slices.Clone(settings.Recipients), audience: "global"})
	}
	for _, email := range userRecipients {
		if !addressInList(email, settings.Recipients) {
			groups = append(groups, recipientGroup{recipients: []string{email}, audience: "user"})
		}
	}
	for _, group := range groups {
		groupSettings := settings
		groupSettings.Recipients = group.recipients
		m.enqueue(groupSettings, password, notification, occurred, group.audience)
	}
}

func (m *Manager) enqueue(settings Settings, password string, notification Notification, occurred time.Time, audience string) {
	subject, body := formatMessage(settings, notification, occurred)
	raw, err := buildMessage(settings, subject, body)
	record := Record{
		ID: newRecordID(), Type: notification.Type, State: notification.State,
		Severity: notification.Severity, Subject: subject, Message: body,
		Node: notification.Node, Resource: notification.Resource, Audience: audience,
		Incident: notification.Incident, OccurredAt: occurred.UTC().Format(time.RFC3339),
		Status: StatusQueued,
	}
	if err != nil {
		record.Status, record.Attempts, record.LastError = StatusFailed, 0, err.Error()
		m.appendRecord(record)
		m.persistHistory()
		return
	}
	m.appendRecord(record)
	select {
	case m.queue <- delivery{recordID: record.ID, settings: settings, password: password, message: raw}:
		m.persistHistory()
	default:
		m.updateRecord(record.ID, func(record *Record) {
			record.Status, record.LastError = StatusFailed, "alert delivery queue is full"
		})
	}
}

// SendTest performs one synchronous delivery using the saved configuration,
// even while alerts are disabled, and records the result for diagnostics.
func (m *Manager) SendTest() error {
	m.mu.Lock()
	settings, password := m.snapshotLocked()
	m.mu.Unlock()
	settings, err := validateSettings(settings, true)
	if err != nil {
		return err
	}
	notification := Notification{
		Type: "test.email", State: StateFiring, Severity: "info",
		Subject: "Test email", Message: "This message confirms that PolarStar can deliver alert emails using the saved SMTP settings.",
	}
	return m.sendSynchronous(settings, password, notification, "global")
}

// SendUserTest verifies delivery to one account's saved email address. It
// uses the global SMTP transport even when global alert delivery is disabled.
func (m *Manager) SendUserTest(username string) error {
	userSettings := m.UserSettings(username)
	if userSettings.Email == "" {
		return fmt.Errorf("%w: email is required", ErrInvalidUserSettings)
	}
	m.mu.Lock()
	settings, password := m.snapshotLocked()
	m.mu.Unlock()
	settings.Recipients = []string{userSettings.Email}
	settings, err := validateSettings(settings, true)
	if err != nil {
		return err
	}
	notification := Notification{
		Type: "test.user.email", State: StateFiring, Severity: "info",
		Subject: "User alert test email",
		Message: fmt.Sprintf("This message confirms that PolarStar can deliver alert emails to user %s.", userSettings.Username),
	}
	return m.sendSynchronous(settings, password, notification, "user")
}

func (m *Manager) sendSynchronous(settings Settings, password string, notification Notification, audience string) error {
	now := m.now()
	subject, body := formatMessage(settings, notification, now)
	raw, err := buildMessage(settings, subject, body)
	record := Record{
		ID: newRecordID(), Type: notification.Type, State: StateFiring,
		Severity: notification.Severity, Subject: subject, Message: body,
		Audience:   audience,
		OccurredAt: now.UTC().Format(time.RFC3339), Status: StatusQueued,
	}
	if err == nil {
		err = sendSMTP(settings, password, raw)
	}
	record.Attempts = 1
	if err != nil {
		record.Status, record.LastError = StatusFailed, err.Error()
	} else {
		record.Status, record.SentAt = StatusSent, m.now().UTC().Format(time.RFC3339)
	}
	m.appendRecord(record)
	m.persistHistory()
	return err
}

func GetSettings() (Settings, error) {
	m := Default()
	if m == nil {
		return Settings{}, ErrUnavailable
	}
	return m.Settings(), nil
}

func UpdateSettings(settings Settings) (Settings, error) {
	m := Default()
	if m == nil {
		return Settings{}, ErrUnavailable
	}
	return m.UpdateSettings(settings)
}

func SendTest() error {
	m := Default()
	if m == nil {
		return ErrUnavailable
	}
	return m.SendTest()
}

func GetUserSettings(username string) (UserSettings, error) {
	m := Default()
	if m == nil {
		return UserSettings{}, ErrUnavailable
	}
	return m.UserSettings(username), nil
}

func UpdateUserSettings(username string, settings UserSettings) (UserSettings, error) {
	m := Default()
	if m == nil {
		return UserSettings{}, ErrUnavailable
	}
	return m.UpdateUserSettings(username, settings)
}

func SendUserTest(username string) error {
	m := Default()
	if m == nil {
		return ErrUnavailable
	}
	return m.SendUserTest(username)
}

func DeleteUserSettings(username string) error {
	m := Default()
	if m == nil {
		return nil
	}
	return m.DeleteUserSettings(username)
}

func ListUserSettings() ([]UserSettings, error) {
	m := Default()
	if m == nil {
		return nil, ErrUnavailable
	}
	return m.UserSettingsList(), nil
}

func Records(limit int) ([]Record, int, error) {
	m := Default()
	if m == nil {
		return nil, 0, ErrUnavailable
	}
	return m.Records(limit), m.historyCount(), nil
}

func emit(notification Notification) {
	if m := Default(); m != nil {
		m.Notify(notification)
	}
}

// NotifyAccessDenied shares one incident across clients, accounts and routes.
// Only server-defined action codes and peer IPs go into security mail. Paths,
// login form values and request IDs can contain untrusted or secret data.
func NotifyAccessDenied(action, client string, status int) {
	if m := Default(); m != nil {
		m.notifyAccessDenied(action, client, status)
	}
}

func (m *Manager) notifyAccessDenied(action, client string, status int) {
	host, _, err := net.SplitHostPort(client)
	if err != nil {
		host = client
	}
	ip := net.ParseIP(host)
	source := "unknown"
	if ip != nil {
		source = ip.String()
	}
	m.Notify(Notification{
		Type: EventAccessDenied, Incident: EventAccessDenied, Subject: "Access denied",
		Message: fmt.Sprintf("Audit action: %s\nStatus: %d\nSource IP: %s\nReview the audit log for details.", action, status, source),
	})
}

// NotifyNodeState maps probe transitions to incidents. Only unreachable and
// recovery are mailed; degraded is visible in the dashboard while the probe
// counter continues toward the three-failure threshold.
func NotifyNodeState(name, previous, current, detail string) {
	if m := Default(); m != nil {
		m.notifyNodeState(name, previous, current, detail)
	}
}

func (m *Manager) notifyNodeState(name, previous, current, detail string) {
	name = strings.TrimSpace(name)
	if name == "" {
		return
	}
	switch {
	case current == "unreachable" && previous != "unreachable":
		message := fmt.Sprintf("Node %s changed from %s to unreachable.", name, previous)
		if detail != "" {
			message += "\n\n" + detail
		}
		m.Notify(Notification{
			Type: EventNodeUnreachable, State: StateFiring, Severity: "critical",
			Subject: "Node unreachable: " + name, Message: message,
			Node: name, Resource: name, Incident: "node:" + name,
		})
	case current == "ready" && previous == "unreachable":
		m.Notify(Notification{
			Type: EventNodeRecovered, State: StateResolved, Severity: "info",
			Subject: "Node recovered: " + name,
			Message: fmt.Sprintf("Node %s is ready again.", name),
			Node:    name, Resource: name, Incident: "node:" + name,
		})
	}
}

// NotifyNodeTemperature raises or resolves a node overheat incident. The
// threshold comes from the current alert settings so operators can tune it
// without restarting the manager. A small fall-off band avoids flapping emails
// when a sensor hovers around the threshold.
func NotifyNodeTemperature(name string, temperature float64, detail string) {
	if m := Default(); m != nil {
		m.notifyNodeTemperature(name, temperature, detail)
	}
}

func (m *Manager) notifyNodeTemperature(name string, temperature float64, detail string) {
	name = strings.TrimSpace(name)
	if name == "" || math.IsNaN(temperature) || math.IsInf(temperature, 0) || temperature < 0 {
		return
	}
	m.mu.Lock()
	threshold := m.settings.TemperatureThresholdC
	m.mu.Unlock()
	if threshold <= 0 {
		threshold = DefaultTemperatureThresholdC
	}
	incident := "temperature:" + name
	if temperature >= threshold {
		severity := "warning"
		if temperature >= threshold+10 {
			severity = "critical"
		}
		message := fmt.Sprintf("Node %s temperature is %.1f°C, above the %.1f°C threshold.",
			name, temperature, threshold)
		if detail != "" {
			message += "\n\n" + detail
		}
		m.Notify(Notification{
			Type: EventNodeTemperature, State: StateFiring, Severity: severity,
			Subject: "Node temperature high: " + name, Message: message,
			Node: name, Resource: name, Incident: incident,
		})
		return
	}
	if temperature <= threshold-2 {
		m.Notify(Notification{
			Type: EventNodeTemperature, State: StateResolved, Severity: "info",
			Subject: "Node temperature recovered: " + name,
			Message: fmt.Sprintf("Node %s temperature is %.1f°C, below the %.1f°C threshold.",
				name, temperature, threshold),
			Node: name, Resource: name, Incident: incident,
		})
	}
}

// NotifyDeploymentTransition reports terminal deployment failures and their
// recovery back to ready. Each real transition bypasses cooldown so a failed
// retry is not hidden by the previous attempt.
func NotifyDeploymentTransition(name, owner, previous, current, detail string) {
	name = strings.TrimSpace(name)
	if name == "" {
		return
	}
	failed := func(state string) bool { return state == "failed" || state == "partial" }
	incident := "deployment:" + name
	switch {
	case !failed(previous) && failed(current):
		message := fmt.Sprintf("Deployment %s entered state %s.", name, current)
		if owner != "" {
			message += "\nOwner: " + owner
		}
		if detail != "" {
			message += "\n\n" + detail
		}
		emit(Notification{
			Type: EventDeploymentFailed, State: StateFiring, Severity: "error",
			Subject: "Deployment failed: " + name, Message: message,
			Resource: name, Owner: owner, Incident: incident, BypassCooldown: true,
		})
	case failed(previous) && current == "ready":
		emit(Notification{
			Type: EventDeploymentRecovered, State: StateResolved, Severity: "info",
			Subject:  "Deployment recovered: " + name,
			Message:  fmt.Sprintf("Deployment %s is ready again.", name),
			Resource: name, Owner: owner, Incident: incident,
		})
	}
}

// NotifyAutomationFailure reports a completed test run that did not pass.
func NotifyAutomationFailure(run AutomationFailure) {
	resource := strings.TrimSpace(run.Environment)
	if run.Member != "" {
		resource += "/" + run.Member
	}
	if resource == "" {
		resource = run.RunID
	}
	severity := "error"
	if run.State == "unknown" {
		severity = "warning"
	}
	var message strings.Builder
	fmt.Fprintf(&message, "Automation run %s finished with state %s.", run.RunID, run.State)
	if run.Reason != "" {
		fmt.Fprintf(&message, "\nReason: %s", run.Reason)
	}
	if run.Trigger != "" {
		fmt.Fprintf(&message, "\nTrigger: %s", run.Trigger)
	}
	if run.Project != "" {
		fmt.Fprintf(&message, "\nProject revision: %s", run.Project)
	}
	if run.Exit != nil {
		fmt.Fprintf(&message, "\nExit code: %d", *run.Exit)
	}
	if run.Owner != "" {
		fmt.Fprintf(&message, "\nOwner: %s", run.Owner)
	}
	occurred := time.Now()
	if parsed, err := time.Parse(time.RFC3339, run.Ended); err == nil {
		occurred = parsed
	}
	emit(Notification{
		Type: EventAutomationFailed, State: StateFiring, Severity: severity,
		Subject: "Automation failed: " + resource, Message: message.String(),
		Node: run.Node, Resource: resource, Owner: run.Owner,
		BypassCooldown: true, OccurredAt: occurred,
	})
}
