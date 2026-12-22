package http

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestEmbeddedManagerIdentityIsolation(t *testing.T) {
	authFixture(t)
	conf := filepath.Dir(service.SERVICE.Users.File)
	old := service.Manager
	t.Cleanup(func() { service.Manager = old })
	open := func() *service.Service {
		t.Helper()
		s, err := service.NewEmbeddedManager(conf)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			close(s.Done)
			s.Ticker.Stop()
		})
		service.Manager = s
		return s
	}
	manager := open()
	if _, ok := manager.Users.Authenticate("admin", "login-secret"); ok {
		t.Fatal("bootstrap copied node credentials")
	}
	if err := manager.Users.Update("admin", "admin", nil, "manager-secret"); err != nil {
		t.Fatal(err)
	}
	if err := manager.Users.Add(&schema.User{Name: "polar-only", Type: "guest", Password: "guest-secret"}); err != nil {
		t.Fatal(err)
	}
	node := NewServer("", "static", service.SERVICE.Users.File)
	node.LoadRouter()
	polar := NewClusterServer("", "static", manager.Users.File)
	polar.LoadClusterRouter()
	call := func(h *Server, method, path, password, bearer, body string, cookie *http.Cookie, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if password != "" {
			req.SetBasicAuth("admin", password)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		if path == "/ui/login" {
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		}
		w := httptest.NewRecorder()
		h.Router().ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("manager=%v %s %s = %d, want %d", h.clusterOnly, method, path, w.Code, status)
		}
		return w
	}
	for _, tc := range []struct {
		server, other                 *Server
		password, cookie, otherCookie string
	}{
		{node, polar, "login-secret", "token", "polarstar_token"},
		{polar, node, "manager-secret", "polarstar_token", "token"},
	} {
		list := call(tc.server, "GET", "/api/user", tc.password, "", "", nil, 200)
		if strings.Contains(list.Body.String(), "polar-only") != tc.server.clusterOnly {
			t.Fatal("user list crossed listener boundary")
		}
		call(tc.other, "GET", "/api/me", tc.password, "", "", nil, 401)
		w := call(tc.server, "POST", "/api/v1/token", tc.password, "", `{"name":"admin-token","scopes":["admin"]}`, nil, 201)
		var result struct{ Token string }
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Token == "" {
			t.Fatal("missing issued token")
		}
		call(tc.server, "GET", "/api/v1/token/self", "", result.Token, "", nil, 200)
		call(tc.other, "GET", "/api/v1/token/self", "", result.Token, "", nil, 401)
		call(tc.other, "GET", "/api/me", result.Token, "", "", nil, 401)
		form := url.Values{"token": {result.Token}}
		login := call(tc.server, "POST", "/ui/login", "", "", form.Encode(), nil, 301)
		session := &http.Cookie{Name: tc.cookie}
		for _, cookie := range login.Result().Cookies() {
			if cookie.Name == session.Name && cookie.Value != "" {
				session.Value = cookie.Value
			}
		}
		if session.Value == "" {
			t.Fatal("missing login session")
		}
		call(tc.server, "GET", "/api/me", "", "", "", session, 200)
		session.Name = tc.otherCookie
		call(tc.other, "GET", "/api/me", "", "", "", session, 401)
		if tc.server == polar {
			manager.Flush()
			reloaded := open()
			if _, ok := reloaded.Users.Get("polar-only"); !ok || reloaded.Tokens.Count() != 1 {
				t.Fatal("manager identities not persisted separately")
			}
			session.Name = tc.cookie
			call(polar, "GET", "/api/me", "", "", "", session, 200)
		}
	}
}
