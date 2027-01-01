package alert

import (
	"bufio"
	"encoding/json"
	"errors"
	"net/mail"
	"strings"
	"testing"
	"time"
)

func TestNodeTemperatureAlertDeduplicatesAndSendsRecovery(t *testing.T) {
	server := newFakeSMTP(t)
	m, err := newManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	m.retries = nil
	settings := smtpSettings(server)
	settings.Events = []string{EventNodeTemperature}
	settings.TemperatureThresholdC = 70
	if _, err := m.UpdateSettings(settings); err != nil {
		t.Fatal(err)
	}

	m.notifyNodeTemperature("node-a", 75, "Max: 75.0°C")
	first := server.next(t)
	message, err := mail.ReadMessage(strings.NewReader(first))
	if err != nil {
		t.Fatal(err)
	}
	body, _ := bufio.NewReader(message.Body).ReadString(0)
	if !strings.Contains(body, "75.0°C") || !strings.Contains(body, "70.0°C") {
		t.Fatalf("temperature alert body = %q", body)
	}

	// Repeated firing inside cooldown must be suppressed.
	m.notifyNodeTemperature("node-a", 78, "")
	// Small drop inside the fall-off band must not resolve yet.
	m.notifyNodeTemperature("node-a", 69, "")
	time.Sleep(100 * time.Millisecond)
	select {
	case duplicate := <-server.messages:
		t.Fatalf("unexpected alert inside cooldown/fall-off band: %s", duplicate)
	default:
	}

	m.notifyNodeTemperature("node-a", 60, "")
	recovery := server.next(t)
	message, err = mail.ReadMessage(strings.NewReader(recovery))
	if err != nil {
		t.Fatal(err)
	}
	body, _ = bufio.NewReader(message.Body).ReadString(0)
	if !strings.Contains(body, "60.0°C") || !strings.Contains(body, "70.0°C") {
		t.Fatalf("temperature recovery body = %q", body)
	}
	records := waitDeliveryStatus(t, m, 2)
	if len(records) != 2 || records[0].State != StateResolved || records[1].State != StateFiring ||
		records[0].Type != EventNodeTemperature || records[1].Type != EventNodeTemperature {
		t.Fatalf("delivery records = %+v", records)
	}
}

func TestNodeTemperatureThresholdSettingsAndUserBroadcast(t *testing.T) {
	dir := t.TempDir()
	m, err := newManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	settings := smtpSettings(newFakeSMTP(t))
	if settings.TemperatureThresholdC != DefaultTemperatureThresholdC {
		t.Fatalf("default threshold = %v", settings.TemperatureThresholdC)
	}
	settings.TemperatureThresholdC = 10
	if _, err := m.UpdateSettings(settings); !errors.Is(err, ErrInvalidSettings) {
		t.Fatalf("out-of-range threshold error = %v", err)
	}
	settings.TemperatureThresholdC = 65
	if _, err := m.UpdateSettings(settings); err != nil {
		t.Fatal(err)
	}
	m.Close()

	reloaded, err := newManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reloaded.Close()
	got, err := json.Marshal(reloaded.Settings())
	if err != nil || !strings.Contains(string(got), `"temperatureThresholdC":65`) {
		t.Fatalf("persisted threshold = %s (%v)", got, err)
	}

	server := newFakeSMTP(t)
	reloaded.retries = nil
	settings = smtpSettings(server)
	settings.Recipients = nil
	settings.Events = []string{EventNodeTemperature}
	settings.TemperatureThresholdC = 65
	if _, err := reloaded.UpdateSettings(settings); err != nil {
		t.Fatal(err)
	}
	if _, err := reloaded.UpdateUserSettings("bob", UserSettings{
		Email: "bob@example.test", Enabled: true, Events: []string{EventNodeTemperature},
	}); err != nil {
		t.Fatal(err)
	}
	reloaded.notifyNodeTemperature("node-b", 70, "")
	message, err := mail.ReadMessage(strings.NewReader(server.next(t)))
	if err != nil {
		t.Fatal(err)
	}
	if message.Header.Get("To") != "bob@example.test" {
		t.Fatalf("temperature user recipient = %q", message.Header.Get("To"))
	}
	records := waitDeliveryStatus(t, reloaded, 1)
	if len(records) != 1 || records[0].Audience != "user" || records[0].Type != EventNodeTemperature {
		t.Fatalf("temperature user records = %+v", records)
	}
}
