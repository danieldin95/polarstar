package http

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/http/api"
)

func TestDashboardBrowserOrigins(t *testing.T) {
	for _, tt := range []struct {
		name, method, path, site, origin, referer string
		want                                      bool
	}{
		{"form", "POST", "/ui/login", "same-origin", "https://app:10011", "", true},
		{"other site", "POST", "/ui/login", "cross-site", "", "", false},
		{"other port", "PUT", "/api/me", "same-site", "https://app:10010", "", false},
		{"other scheme", "DELETE", "/api/item", "", "http://app:10011", "", false},
		{"opaque origin", "POST", "/api/item", "", "null", "", false},
		{"older browser", "PATCH", "/api/item", "", "https://app:10011", "", true},
		{"referer", "POST", "/api/item", "", "", "https://app:10011/ui", true},
		{"external referer", "POST", "/api/item", "", "", "https://other/ui", false},
		{"native request", "POST", "/api/item", "", "", "", true},
		{"logout", "GET", "/ui/login", "cross-site", "", "", false},
		{"direct login", "GET", "/ui/login", "none", "", "", true},
		{"read", "GET", "/api/item", "cross-site", "", "", true},
		{"console", "GET", "/ext/ws/graphics", "", "https://app:10011", "", true},
		{"cross origin console", "GET", "/ext/ws/graphics", "", "https://other", "", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := httptest.NewRequest(tt.method, "https://app:10011"+tt.path, nil)
			r.Header.Set("Sec-Fetch-Site", tt.site)
			r.Header.Set("Origin", tt.origin)
			r.Header.Set("Referer", tt.referer)
			if strings.HasPrefix(tt.path, "/ext/ws/") {
				r.Header.Set("Upgrade", "websocket")
			}
			if checkBrowserOrigin(r) != tt.want {
				t.Errorf("allowed = %v, want %v", !tt.want, tt.want)
			}
		})
	}
}

func TestDashboardSecurityBothListeners(t *testing.T) {
	authFixture(t)
	node, manager := NewServer("", "static", ""), NewClusterServer("", "static", "")
	node.LoadRouter()
	manager.LoadClusterRouter()
	for _, h := range []*Server{node, manager} {
		post := func(remote string, form url.Values, site string) *httptest.ResponseRecorder {
			r := httptest.NewRequest("POST", "https://app/ui/login", strings.NewReader(form.Encode()))
			r.RemoteAddr = remote
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			r.Header.Set("Sec-Fetch-Site", site)
			w := httptest.NewRecorder()
			h.Router().ServeHTTP(w, r)
			return w
		}
		good := url.Values{"name": {"admin"}, "password": {"login-secret"}}
		if w := post("192.0.2.1:80", good, "cross-site"); w.Code != 403 || len(w.Result().Cookies()) != 0 {
			t.Fatalf("cross-site login returned %d or set cookies", w.Code)
		}
		w := post("192.0.2.1:80", good, "same-origin")
		cookie := sessionCookie(w)
		if cookie == nil {
			t.Fatalf("login failed %d", w.Code)
		}
		for _, path := range []string{"/ui/login", "/ui"} {
			r := httptest.NewRequest("GET", "https://app"+path, nil)
			r.AddCookie(cookie)
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			w := httptest.NewRecorder()
			h.Router().ServeHTTP(w, r)
			policy := w.Header().Get("Content-Security-Policy")
			if w.Header().Get("X-Frame-Options") != "DENY" || !strings.Contains(policy, "frame-ancestors 'none'") || !strings.Contains(policy, "form-action 'self'") || !strings.Contains(policy, "script-src 'self'") || strings.Contains(policy, "script-src 'self' 'unsafe-inline'") {
				t.Fatalf("%s: missing page protection %q", path, policy)
			}
			if path == "/ui/login" && (w.Code != 403 || strings.Contains(policy, "unsafe-eval") || len(w.Result().Cookies()) != 0) {
				t.Fatalf("cross-origin logout: %d, %s", w.Code, policy)
			}
			if path == "/ui" && w.Code != 200 {
				t.Fatalf("session not preserved: %d", w.Code)
			}
		}
		for i := 0; i < loginAccountLimit; i++ {
			if w := post("192.0.2.2:90", url.Values{"name": {"admin"}, "password": {"wrong"}}, "same-origin"); w.Code != 200 || sessionCookie(w) != nil {
				t.Fatalf("login %d: %d", i, w.Code)
			}
		}
		limited := post("192.0.2.3:99", good, "same-origin")
		if wait, err := strconv.Atoi(limited.Header().Get("Retry-After")); limited.Code != 429 || err != nil || wait < 1 || wait > 60 || sessionCookie(limited) != nil {
			t.Fatalf("expected account limit, got %d, wait %d", limited.Code, wait)
		}
		for i := 0; i <= loginIPLimit; i++ {
			token := url.Values{"token": {"invalid"}}
			if i%2 == 1 {
				token = url.Values{"password": {"lst_invalid"}}
			}
			w := post("192.0.2.4:"+strconv.Itoa(1000+i), token, "same-origin")
			if (i < loginIPLimit && w.Code != 200) || (i == loginIPLimit && w.Code != 429) {
				t.Fatalf("token login %d returned %d", i, w.Code)
			}
		}
	}
}

func TestDashboardLoginWindow(t *testing.T) {
	var l loginLimiter
	now := time.Now()
	const client = "[2001:db8::1]:3000"
	for i := 0; i < 20; i++ {
		done, retry := l.reserve(client, "admin", now)
		if retry != 0 {
			t.Fatal("successful logins consumed the budget")
		}
		done(true)
	}
	var wg sync.WaitGroup
	accepted := make(chan bool, 32)
	for i := 0; i < cap(accepted); i++ {
		wg.Go(func() {
			done, retry := l.reserve(client, "admin", now)
			if retry == 0 {
				accepted <- true
				done(false)
			}
		})
	}
	wg.Wait()
	if len(accepted) != loginAccountLimit {
		t.Fatalf("parallel attempts admitted: %d", len(accepted))
	}
	if _, retry := l.reserve(client, "admin", now.Add(15*time.Second)); retry != 45*time.Second {
		t.Fatalf("cooldown: %s", retry)
	}
	if _, retry := l.reserve(client, "admin", now.Add(loginWindow)); retry != 0 {
		t.Fatalf("expired cooldown: %s", retry)
	}
}

func TestConsoleCSP(t *testing.T) {
	old := api.GetStatic()
	api.SetStatic("static")
	t.Cleanup(func() { api.SetStatic(old) })
	seen := map[string]bool{}
	for _, handler := range []http.HandlerFunc{UI{}.Console, UI{}.Lite, UI{}.Console} {
		w := httptest.NewRecorder()
		handler(w, httptest.NewRequest("GET", "/ui/console?id=guest-1", nil))
		policy := w.Header().Get("Content-Security-Policy")
		_, s, _ := strings.Cut(policy, "'nonce-")
		nonce, _, _ := strings.Cut(s, "'")
		if w.Code != 200 || w.Header().Get("X-Frame-Options") != "SAMEORIGIN" || !strings.Contains(policy, "frame-ancestors 'self'") || nonce == "" || seen[nonce] || !strings.Contains(w.Body.String(), `nonce="`+nonce+`"`) {
			t.Fatalf("console policy or nonce: %q", policy)
		}
		seen[nonce] = true
	}
}
