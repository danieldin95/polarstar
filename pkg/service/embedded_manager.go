package service

import (
	"path/filepath"
	"time"
)

// Manager is the identity store for PolarStar. A standalone process uses
// its own SERVICE. LightStar installs a separate store before serving traffic.
var Manager = &SERVICE

// NewEmbeddedManager leaves the existing cluster registry and resource
// ledgers in place. Only listener-specific data lives in cluster/manager.
func NewEmbeddedManager(conf string) (*Service, error) {
	path := filepath.Join(conf, "cluster", "manager")
	s := &Service{
		Users: &Users{}, History: &History{}, Session: &Session{},
		Tokens: &Tokens{}, CatalogAuths: &CatalogAuths{}, Done: make(chan bool),
	}
	if err := s.loadIdentity(path); err != nil {
		return nil, err
	}
	s.Ticker = time.NewTicker(2 * time.Second)
	return s, nil
}
