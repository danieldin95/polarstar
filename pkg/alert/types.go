// Package alert stores email notification settings and delivers lifecycle
// events as asynchronous email messages. Alert delivery is best effort: the
// authoritative resource state remains in the API and on disk.
package alert

import (
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/url"
	"slices"
	"strings"
	"time"
)

const (
	EventAccessDenied            = "security.access_denied"
	EventNodeUnreachable         = "node.unreachable"
	EventNodeRecovered           = "node.recovered"
	EventNodeTemperature         = "node.temperature"
	EventDeploymentFailed        = "deployment.failed"
	EventDeploymentRecovered     = "deployment.recovered"
	EventAutomationFailed        = "automation.failed"
	StateFiring                  = "firing"
	StateResolved                = "resolved"
	StatusQueued                 = "queued"
	StatusSent                   = "sent"
	StatusFailed                 = "failed"
	SecurityStartTLS             = "starttls"
	SecurityTLS                  = "tls"
	SecurityNone                 = "none"
	DefaultPort                  = 587
	DefaultCooldownMinutes       = 30
	DefaultTemperatureThresholdC = 80.0
	minTemperatureThresholdC     = 30.0
	maxTemperatureThresholdC     = 125.0
	maxRecipients                = 20
	maxConfiguredHistoryItems    = 500
)

var ErrInvalidSettings = errors.New("invalid alert settings")
var ErrInvalidUserSettings = errors.New("invalid user alert settings")

func invalidSettingsf(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidSettings, fmt.Sprintf(format, args...))
}

var allEvents = []string{
	EventAccessDenied,
	EventNodeUnreachable,
	EventNodeRecovered,
	EventNodeTemperature,
	EventDeploymentFailed,
	EventDeploymentRecovered,
	EventAutomationFailed,
}

var defaultUserEvents = []string{
	EventDeploymentFailed,
	EventDeploymentRecovered,
	EventAutomationFailed,
}

// Settings is the public alert configuration. Password is accepted on write
// and is never returned by the API; PasswordSet reports whether one is stored.
type Settings struct {
	Enabled               bool     `json:"enabled"`
	Host                  string   `json:"host"`
	Port                  int      `json:"port"`
	Security              string   `json:"security"`
	Username              string   `json:"username,omitempty"`
	Password              string   `json:"password,omitempty"`
	PasswordSet           bool     `json:"passwordSet"`
	ClearPassword         bool     `json:"clearPassword,omitempty"`
	From                  string   `json:"from"`
	Recipients            []string `json:"recipients"`
	PublicURL             string   `json:"publicUrl,omitempty"`
	CooldownMinutes       int      `json:"cooldownMinutes"`
	TemperatureThresholdC float64  `json:"temperatureThresholdC"`
	Events                []string `json:"events"`
}

// DefaultSettings returns a disabled configuration with all built-in alert
// types selected. Operators only need to fill in SMTP and recipients.
func DefaultSettings() Settings {
	return Settings{
		Port:                  DefaultPort,
		Security:              SecurityStartTLS,
		CooldownMinutes:       DefaultCooldownMinutes,
		TemperatureThresholdC: DefaultTemperatureThresholdC,
		Events:                slices.Clone(allEvents),
	}
}

func normalizeSettings(s Settings) Settings {
	s.Host = strings.TrimSpace(s.Host)
	s.Security = strings.ToLower(strings.TrimSpace(s.Security))
	s.Username = strings.TrimSpace(s.Username)
	s.From = strings.TrimSpace(s.From)
	s.PublicURL = strings.TrimRight(strings.TrimSpace(s.PublicURL), "/")
	if s.Port == 0 {
		s.Port = DefaultPort
	}
	if s.Security == "" {
		s.Security = SecurityStartTLS
	}
	if s.CooldownMinutes == 0 {
		s.CooldownMinutes = DefaultCooldownMinutes
	}
	if s.TemperatureThresholdC == 0 {
		s.TemperatureThresholdC = DefaultTemperatureThresholdC
	}
	if s.Events == nil {
		s.Events = slices.Clone(allEvents)
	}
	events := make([]string, 0, len(s.Events))
	seen := make(map[string]bool, len(s.Events))
	for _, event := range s.Events {
		event = strings.ToLower(strings.TrimSpace(event))
		if event == "" || seen[event] {
			continue
		}
		seen[event] = true
		events = append(events, event)
	}
	s.Events = events

	// Keep the canonical mailbox address and reject display-name ambiguity.
	if parsed, err := mail.ParseAddress(s.From); err == nil {
		s.From = parsed.Address
	}
	addresses := make([]string, 0, len(s.Recipients))
	seenRecipients := make(map[string]bool, len(s.Recipients))
	for _, raw := range s.Recipients {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		parsed, err := mail.ParseAddress(raw)
		if err != nil {
			addresses = append(addresses, raw)
			continue
		}
		if seenRecipients[parsed.Address] {
			continue
		}
		seenRecipients[parsed.Address] = true
		addresses = append(addresses, parsed.Address)
	}
	s.Recipients = addresses
	return s
}

func validateSettings(s Settings, requireDelivery bool) (Settings, error) {
	s = normalizeSettings(s)
	if s.Port < 1 || s.Port > 65535 {
		return s, invalidSettingsf("SMTP port must be between 1 and 65535")
	}
	switch s.Security {
	case SecurityStartTLS, SecurityTLS, SecurityNone:
	default:
		return s, invalidSettingsf("security must be %q, %q or %q", SecurityStartTLS, SecurityTLS, SecurityNone)
	}
	if s.CooldownMinutes < 1 || s.CooldownMinutes > 7*24*60 {
		return s, invalidSettingsf("cooldown must be between 1 and 10080 minutes")
	}
	if s.TemperatureThresholdC < minTemperatureThresholdC || s.TemperatureThresholdC > maxTemperatureThresholdC {
		return s, invalidSettingsf("temperature threshold must be between %.0f and %.0f degrees Celsius",
			minTemperatureThresholdC, maxTemperatureThresholdC)
	}
	if containsHeaderBreak(s.Host) || containsHeaderBreak(s.Username) || containsHeaderBreak(s.From) || containsHeaderBreak(s.PublicURL) {
		return s, invalidSettingsf("configuration values must not contain line breaks")
	}
	if s.Password != "" && s.Username == "" {
		return s, invalidSettingsf("SMTP username is required when a password is set")
	}
	if len(s.Password) > 4096 || len(s.Username) > 512 {
		return s, invalidSettingsf("SMTP credentials are too long")
	}
	if s.PublicURL != "" {
		parsed, err := url.Parse(s.PublicURL)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
			return s, invalidSettingsf("public URL must be an http or https URL")
		}
	}
	for _, event := range s.Events {
		if !slices.Contains(allEvents, event) {
			return s, invalidSettingsf("unknown alert event %q", event)
		}
	}
	if !s.Enabled && !requireDelivery {
		return s, nil
	}
	if s.Host == "" {
		return s, invalidSettingsf("SMTP host is required")
	}
	if strings.ContainsAny(s.Host, "/?#@") || strings.ContainsAny(s.Host, " \t") {
		return s, invalidSettingsf("SMTP host is invalid")
	}
	if _, err := mail.ParseAddress(s.From); err != nil {
		return s, invalidSettingsf("valid sender address is required")
	}
	if len(s.Recipients) > maxRecipients {
		return s, invalidSettingsf("at most %d recipients are allowed", maxRecipients)
	}
	for _, recipient := range s.Recipients {
		if _, err := mail.ParseAddress(recipient); err != nil {
			return s, invalidSettingsf("invalid recipient %q", recipient)
		}
	}
	if s.Enabled && len(s.Events) == 0 {
		return s, invalidSettingsf("select at least one alert event")
	}
	if requireDelivery && len(s.Recipients) == 0 {
		return s, invalidSettingsf("at least one global recipient is required")
	}
	return s, nil
}

// UserSettings controls one account's personal alert email. Resource-scoped
// events are delivered only for resources owned by that account.
type UserSettings struct {
	Username  string   `json:"username,omitempty"`
	Email     string   `json:"email"`
	Enabled   bool     `json:"enabled"`
	Events    []string `json:"events"`
	UpdatedAt string   `json:"updatedAt,omitempty"`
}

func DefaultUserSettings() UserSettings {
	return UserSettings{Events: slices.Clone(defaultUserEvents)}
}

func normalizeUserSettings(s UserSettings) UserSettings {
	s.Username = strings.TrimSpace(s.Username)
	s.Email = strings.TrimSpace(s.Email)
	if parsed, err := mail.ParseAddress(s.Email); err == nil {
		s.Email = parsed.Address
	}
	if s.Events == nil {
		s.Events = slices.Clone(defaultUserEvents)
	}
	events := make([]string, 0, len(s.Events))
	seen := make(map[string]bool, len(s.Events))
	for _, event := range s.Events {
		event = strings.ToLower(strings.TrimSpace(event))
		if event == "" || seen[event] {
			continue
		}
		seen[event] = true
		events = append(events, event)
	}
	s.Events = events
	return s
}

func validateUserSettings(s UserSettings) (UserSettings, error) {
	s = normalizeUserSettings(s)
	if containsHeaderBreak(s.Email) || len(s.Email) > 254 {
		return s, fmt.Errorf("%w: invalid email address", ErrInvalidUserSettings)
	}
	if s.Email != "" {
		if _, err := mail.ParseAddress(s.Email); err != nil {
			return s, fmt.Errorf("%w: invalid email address", ErrInvalidUserSettings)
		}
	}
	for _, event := range s.Events {
		if event == EventAccessDenied || !slices.Contains(allEvents, event) {
			return s, fmt.Errorf("%w: unknown user alert event %q", ErrInvalidUserSettings, event)
		}
	}
	if s.Enabled && s.Email == "" {
		return s, fmt.Errorf("%w: email is required when user alerts are enabled", ErrInvalidUserSettings)
	}
	if s.Enabled && len(s.Events) == 0 {
		return s, fmt.Errorf("%w: select at least one user alert event", ErrInvalidUserSettings)
	}
	return s, nil
}

func containsHeaderBreak(value string) bool {
	return strings.ContainsAny(value, "\r\n")
}

func smtpAddress(host string, port int) string {
	return net.JoinHostPort(strings.Trim(host, "[]"), fmt.Sprintf("%d", port))
}

// Record is one alert delivery attempt retained for diagnostics. Message
// bodies never contain SMTP credentials.
type Record struct {
	ID         string `json:"id"`
	Type       string `json:"type"`
	State      string `json:"state"`
	Severity   string `json:"severity"`
	Subject    string `json:"subject"`
	Message    string `json:"message"`
	Node       string `json:"node,omitempty"`
	Resource   string `json:"resource,omitempty"`
	Audience   string `json:"audience,omitempty"`
	Incident   string `json:"incident,omitempty"`
	OccurredAt string `json:"occurredAt"`
	Status     string `json:"status"`
	Attempts   int    `json:"attempts,omitempty"`
	SentAt     string `json:"sentAt,omitempty"`
	LastError  string `json:"lastError,omitempty"`
}

type Notification struct {
	Type           string
	State          string
	Severity       string
	Subject        string
	Message        string
	Node           string
	Resource       string
	Owner          string
	Incident       string
	BypassCooldown bool
	OccurredAt     time.Time
}

type AutomationFailure struct {
	Environment string
	Member      string
	Owner       string
	Node        string
	Trigger     string
	State       string
	Reason      string
	Project     string
	RunID       string
	Exit        *int
	Ended       string
}
