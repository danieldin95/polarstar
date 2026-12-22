package service

import (
	"os"
	"path/filepath"
	"time"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// Manager is the identity store for PolarStar. A standalone process uses
// its own SERVICE. LightStar installs a separate store before serving traffic.
var Manager = &SERVICE

// NewEmbeddedManager leaves the existing cluster registry and resource
// ledgers in place. Only listener-specific data lives in cluster/manager.
func NewEmbeddedManager(conf string) (*Service, error) {
	path := filepath.Join(conf, "cluster", "manager")
	if err := os.MkdirAll(path, 0700); err != nil {
		return nil, err
	}
	s := &Service{
		Users: &Users{}, History: &History{}, Session: &Session{},
		Tokens: &Tokens{}, CatalogAuths: &CatalogAuths{}, Done: make(chan bool),
	}
	auth := filepath.Join(path, "auth.json")
	if _, err := os.Stat(auth); os.IsNotExist(err) {
		// Never import node credentials or leave a plaintext initial password.
		password, err := NewToken()
		if err != nil {
			return nil, err
		}
		s.Users.File = auth
		if err := s.Users.Add(&schema.User{Name: "admin", Type: "admin", Password: password}); err != nil {
			return nil, err
		}
		libstar.Warn("initialize embedded PolarStar login with starctl passwd-reset --conf %s --generate", path)
	} else if err != nil {
		return nil, err
	}
	if err := s.loadIdentity(path); err != nil {
		return nil, err
	}
	s.Ticker = time.NewTicker(2 * time.Second)
	return s, nil
}
