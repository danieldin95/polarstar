package http

import (
	"net/http"
	"net/url"
	"strings"
)

var browserOrigins = http.NewCrossOriginProtection()

// GET /ui/login revokes the session. Console upgrades also need a same-origin
// check even though their HTTP handshake is a GET.
func checkBrowserOrigin(r *http.Request) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		if r.Method != http.MethodGet || (r.URL.Path != "/ui/login" && !strings.EqualFold(r.Header.Get("Upgrade"), "websocket")) {
			return true
		}
		check := *r
		check.Method = http.MethodPost
		r = &check
	}
	if browserOrigins.Check(r) != nil {
		return false
	}
	// Also check the scheme, port and legacy Referer. Do not trust forwarded
	// host headers or require browser metadata from native API clients.
	origin := r.Header.Get("Origin")
	if origin == "" {
		if r.Header.Get("Sec-Fetch-Site") != "" {
			return true
		}
		origin = r.Referer()
		if origin == "" {
			return true
		}
	}
	u, err := url.Parse(origin)
	if err != nil || u.User != nil || !strings.EqualFold(u.Host, r.Host) {
		return false
	}
	// An HTTPS reverse proxy may terminate TLS before the application.
	return u.Scheme == "https" || (r.TLS == nil && u.Scheme == "http")
}
