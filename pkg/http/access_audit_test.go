package http

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/alert"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestAccessAuditManager(t *testing.T) {
	tokenLoginFixture(t)
	tok, plain := fixtureToken(t, "reader", "admin", []string{service.ScopeClusterR})
	old := service.Manager
	defer func() { service.Manager = old }()
	history := &service.History{}
	service.Manager = &service.Service{Users: service.SERVICE.Users, Tokens: service.SERVICE.Tokens, Session: service.SERVICE.Session, History: history}
	server := NewClusterServer("", "static", "")
	server.LoadClusterRouter()
	for i, c := range []struct {
		method, path, credential, action string
		status                           int
	}{
		{"GET", "/api/user", "invalid", "auth.unauthorized", 401},
		{"GET", "/api/user", plain, "access.denied", 403},
		{"POST", "/api/user/bob/token", plain, "access.denied", 403},
		{"POST", "/ui/login", "origin", "access.origin_denied", 403},
		{"TRACE", "/api/user", "", "access.method_not_allowed", 405},
		{"GET", "/api/audit/export", plain, "audit.export", 200},
		{"GET", "/ui/console", "", "auth.unauthorized", 302},
	} {
		r := httptest.NewRequest(c.method, c.path+"?password=hidden-value", strings.NewReader("hidden-value"))
		if c.credential == "origin" {
			r.Header.Set("Origin", "https://untrusted.invalid")
		} else if c.credential != "" {
			r.Header.Set("Authorization", "Bearer "+c.credential)
		}
		w := httptest.NewRecorder()
		server.Router().ServeHTTP(w, r)
		rows, n := history.Query(service.HistoryFilter{Limit: -1})
		if w.Code != c.status || n != i+1 || rows[0].Action != c.action || rows[0].RequestId == "" || rows[0].Client != r.RemoteAddr {
			t.Fatalf("%s %s: %d %+v", c.method, c.path, w.Code, rows)
		}
		if c.credential == plain && (rows[0].TokenId != tok.Id || rows[0].TokenOwner != "admin") {
			t.Fatal(rows[0])
		}
		data, _ := json.Marshal(rows)
		if strings.Contains(string(data), plain) || strings.Contains(string(data), "hidden-value") {
			t.Fatal("credentials in audit")
		}
	}
	if _, n := service.SERVICE.History.Query(service.HistoryFilter{}); n != 0 {
		t.Fatal("manager wrote node history")
	}
}

func TestAccessAuditNode(t *testing.T) {
	authFixture(t)
	server := &Server{}
	for i, c := range []struct {
		path, action string
		status       int
	}{
		{"/api/instance", "access.denied", 403},
		{"/api/v1/secret/demo/private-key", "secret.private-key.download", 200},
		{"/api/v1/catalog/auth/export", "catalog.auth.export", 200},
		{"/api/v1/nodes/a/proxy/api/v1/catalog/auth/codex/download", "catalog.auth.download", 200},
		{"/ui/login", "access.rate_limited", 429},
	} {
		r := httptest.NewRequest("GET", c.path, nil)
		r.SetBasicAuth("admin", "login-secret")
		server.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(`{"message":"sensitive"}`))
		})).ServeHTTP(httptest.NewRecorder(), r)
		rows, n := service.SERVICE.History.Query(service.HistoryFilter{Limit: -1})
		if n != i+1 || rows[0].Status != c.status || rows[0].Action != c.action || rows[0].User != "admin" || strings.Contains(rows[0].Result, "sensitive") {
			t.Fatal(rows)
		}
	}
}

func TestAccessAuditRepeatedUnauthorized(t *testing.T) {
	authFixture(t)
	server := &Server{}
	handler := server.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("unauthorized request reached handler") }))
	for _, client := range []string{"192.0.2.1:123", "192.0.2.1:456", "192.0.2.1:789"} {
		r := httptest.NewRequest("GET", "/api/user?token=hidden-value", nil)
		r.RemoteAddr = client
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != 401 {
			t.Fatal(w.Code)
		}
	}
	rows, n := service.SERVICE.History.Query(service.HistoryFilter{})
	if n != 1 || rows[0].Count != 3 || rows[0].Url != "/api/user" || rows[0].FirstRequestId == rows[0].RequestId {
		t.Fatal(rows)
	}
}

func TestAccessAuditQueuesSecurityMail(t *testing.T) {
	authFixture(t)
	// Local listener only. SMTP delivery is exercised separately by the alert tests.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			conn.Close()
		}
	}()
	if err := alert.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer alert.Close()
	settings := alert.DefaultSettings()
	settings.Enabled = true
	settings.Host = "127.0.0.1"
	settings.Port = listener.Addr().(*net.TCPAddr).Port
	settings.Security = alert.SecurityNone
	settings.From = "alerts@example.test"
	settings.Recipients = []string{"ops@example.test"}
	if _, err := alert.UpdateSettings(settings); err != nil {
		t.Fatal(err)
	}
	server := &Server{}
	handler := server.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("unauthenticated request reached handler") }))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/ui", nil))
	if n := len(alert.Default().Records(10)); n != 0 {
		t.Fatal("ordinary login redirect sent mail")
	}
	for range 3 {
		r := httptest.NewRequest("GET", "/api/user?token=hidden-value", nil)
		r.Header.Set(auditRequestIDHeader, "hidden-value")
		r.RemoteAddr = "192.0.2.3:10000"
		handler.ServeHTTP(httptest.NewRecorder(), r)
	}
	rows := alert.Default().Records(10)
	if len(rows) != 1 || rows[0].Type != alert.EventAccessDenied || !strings.Contains(rows[0].Message, "192.0.2.3") || strings.Contains(rows[0].Message, "hidden-value") {
		t.Fatal(rows)
	}
}
