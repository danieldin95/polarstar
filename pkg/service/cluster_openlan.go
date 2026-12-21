package service

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// OpenLANConnection is private manager state. Never use it as an HTTP response.
// Empty fields fall back to the deployment's read-only credentials.
type OpenLANConnection struct {
	URL      string `json:"url"`
	Token    string `json:"token"`
	CA       string `json:"ca"`
	Insecure bool   `json:"insecure,omitempty"`
	// An absent credential mount must not turn an existing host-mode
	// connection into an isolated Switch with unpinned routes.
	Manual bool `json:"manual,omitempty"`
}

func (c *Cluster) OpenLANConnection() (OpenLANConnection, error) {
	c.Lock.RLock()
	defer c.Lock.RUnlock()
	var config OpenLANConnection
	if c.Dir == "" {
		return config, errors.New("manager registry unavailable")
	}
	data, err := os.ReadFile(filepath.Join(c.Dir, "openlan.enc"))
	if errors.Is(err, os.ErrNotExist) {
		return config, nil
	}
	if err != nil {
		return config, err
	}
	raw, err := c.openLocked(string(data))
	if err != nil {
		return config, err
	}
	err = json.Unmarshal(raw, &config)
	return config, err
}

func (c *Cluster) SaveOpenLANConnection(config OpenLANConnection) error {
	c.Lock.Lock()
	defer c.Lock.Unlock()
	if c.Dir == "" {
		return errors.New("manager registry unavailable")
	}
	file := filepath.Join(c.Dir, "openlan.enc")
	if config == (OpenLANConnection{}) {
		err := os.Remove(file)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	data, err := json.Marshal(config)
	if err != nil {
		return err
	}
	sealed, err := c.sealLocked(string(data))
	if err != nil {
		return err
	}
	return writePrivateFile(file, []byte(sealed))
}
