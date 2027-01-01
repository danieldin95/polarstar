package alert

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

const (
	keyFile      = "alert.key"
	settingsFile = "settings.json"
	historyFile  = "history.json"
	usersFile    = "users.json"
)

type settingsRecord struct {
	Enabled               bool     `json:"enabled"`
	Host                  string   `json:"host,omitempty"`
	Port                  int      `json:"port"`
	Security              string   `json:"security"`
	Username              string   `json:"username,omitempty"`
	SealedPassword        string   `json:"sealedPassword,omitempty"`
	From                  string   `json:"from,omitempty"`
	Recipients            []string `json:"recipients,omitempty"`
	PublicURL             string   `json:"publicUrl,omitempty"`
	CooldownMinutes       int      `json:"cooldownMinutes"`
	TemperatureThresholdC float64  `json:"temperatureThresholdC,omitempty"`
	Events                []string `json:"events"`
}

type store struct {
	dir string
	key []byte
}

func openStore(dir string) (*store, error) {
	if dir == "" {
		return nil, fmt.Errorf("alert directory is required")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	s := &store{dir: dir}
	data, err := os.ReadFile(filepath.Join(dir, keyFile))
	if err == nil {
		if len(data) != 32 {
			return nil, fmt.Errorf("alert key must be 32 bytes")
		}
		s.key = append([]byte(nil), data...)
		return s, nil
	}
	if !os.IsNotExist(err) {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := writePrivateFile(filepath.Join(dir, keyFile), key); err != nil {
		return nil, err
	}
	s.key = key
	return s, nil
}

func (s *store) loadSettings() (Settings, string, error) {
	data, err := os.ReadFile(filepath.Join(s.dir, settingsFile))
	if os.IsNotExist(err) {
		return DefaultSettings(), "", nil
	}
	if err != nil {
		return Settings{}, "", err
	}
	var record settingsRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return Settings{}, "", fmt.Errorf("parse alert settings: %w", err)
	}
	settings := Settings{
		Enabled: record.Enabled, Host: record.Host, Port: record.Port,
		Security: record.Security, Username: record.Username,
		PasswordSet: record.SealedPassword != "", From: record.From,
		Recipients: record.Recipients, PublicURL: record.PublicURL,
		CooldownMinutes: record.CooldownMinutes, TemperatureThresholdC: record.TemperatureThresholdC,
		Events: record.Events,
	}
	password := ""
	if record.SealedPassword != "" {
		plain, err := s.open(record.SealedPassword)
		if err != nil {
			return Settings{}, "", fmt.Errorf("decrypt SMTP password: %w", err)
		}
		password = string(plain)
	}
	return settings, password, nil
}

func (s *store) saveSettings(settings Settings, password string) error {
	sealed := ""
	if password != "" {
		var err error
		sealed, err = s.seal([]byte(password))
		if err != nil {
			return err
		}
	}
	record := settingsRecord{
		Enabled: settings.Enabled, Host: settings.Host, Port: settings.Port,
		Security: settings.Security, Username: settings.Username, SealedPassword: sealed,
		From: settings.From, Recipients: settings.Recipients, PublicURL: settings.PublicURL,
		CooldownMinutes: settings.CooldownMinutes, TemperatureThresholdC: settings.TemperatureThresholdC,
		Events: settings.Events,
	}
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	return writePrivateFile(filepath.Join(s.dir, settingsFile), data)
}

func (s *store) loadHistory() ([]Record, error) {
	data, err := os.ReadFile(filepath.Join(s.dir, historyFile))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var records []Record
	if err := json.Unmarshal(data, &records); err != nil {
		return nil, fmt.Errorf("parse alert history: %w", err)
	}
	if len(records) > maxConfiguredHistoryItems {
		records = records[len(records)-maxConfiguredHistoryItems:]
	}
	return records, nil
}

func (s *store) saveHistory(records []Record) error {
	if len(records) > maxConfiguredHistoryItems {
		records = records[len(records)-maxConfiguredHistoryItems:]
	}
	data, err := json.MarshalIndent(records, "", "  ")
	if err != nil {
		return err
	}
	return writePrivateFile(filepath.Join(s.dir, historyFile), data)
}

func (s *store) loadUserSettings() (map[string]UserSettings, error) {
	users := make(map[string]UserSettings)
	data, err := os.ReadFile(filepath.Join(s.dir, usersFile))
	if os.IsNotExist(err) {
		return users, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &users); err != nil {
		return nil, fmt.Errorf("parse user alert settings: %w", err)
	}
	for username, settings := range users {
		settings.Username = username
		settings, err = validateUserSettings(settings)
		if err != nil {
			delete(users, username)
			continue
		}
		users[username] = settings
	}
	return users, nil
}

func (s *store) saveUserSettings(users map[string]UserSettings) error {
	if users == nil {
		users = make(map[string]UserSettings)
	}
	data, err := json.MarshalIndent(users, "", "  ")
	if err != nil {
		return err
	}
	return writePrivateFile(filepath.Join(s.dir, usersFile), data)
}

func (s *store) seal(plain []byte) (string, error) {
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	out := append(nonce, gcm.Seal(nil, nonce, plain, nil)...)
	return base64.StdEncoding.EncodeToString(out), nil
}

func (s *store) open(sealed string) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(raw) < gcm.NonceSize() {
		return nil, fmt.Errorf("encrypted SMTP password is truncated")
	}
	return gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
}

func writePrivateFile(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".alert-*")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	if err := f.Chmod(0600); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
