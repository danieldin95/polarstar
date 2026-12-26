package http

import (
	"crypto/rand"
	_ "embed"
	"encoding/base64"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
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

// The headless browser tests serve these same policies with the real UI.
// Dashboard widgets still compile art-template expressions at runtime.
//
//go:embed dashboard.csp
var dashboardPolicy string

//go:embed login.csp
var loginPolicy string

const sameFrame = "frame-ancestors 'self'; base-uri 'none'; form-action 'self'"

func dashboardHeaders(h http.Header, path string) {
	switch path {
	case "/ui/login":
		h.Set("Content-Security-Policy", strings.TrimSpace(loginPolicy))
		h.Set("X-Frame-Options", "DENY")
	case "/", "/ui", "/ui/", "/ui/index":
		h.Set("Content-Security-Policy", strings.TrimSpace(dashboardPolicy))
		h.Set("X-Frame-Options", "DENY")
	default:
		if strings.HasPrefix(path, "/static/sshy/") || strings.HasPrefix(path, "/static/ui/") {
			h.Set("Content-Security-Policy", sameFrame)
			h.Set("X-Frame-Options", "SAMEORIGIN")
		}
	}
}

// The node embeds its console preview. Only the scripts in the server-rendered
// noVNC shell get a nonce, never arbitrary inline scripts or event handlers.
func consolePage(w http.ResponseWriter, manager bool) any {
	var b [18]byte
	rand.Read(b[:])
	nonce := base64.StdEncoding.EncodeToString(b[:])
	w.Header().Set("Content-Security-Policy", sameFrame+
		"; default-src 'self'; object-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'nonce-"+nonce+"'")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	return struct {
		PolarStar bool
		Nonce     string
	}{manager, nonce}
}

const (
	loginWindow       = time.Minute
	loginIPLimit      = 10
	loginAccountLimit = 5
	maxLoginBuckets   = 8192
)

type loginBucket struct {
	until    time.Time
	attempts int
}

// Each listener keeps its own bounded counters. Reserve before checking the
// password so parallel requests cannot all pass a check for prior failures.
type loginLimiter struct {
	mu        sync.Mutex
	buckets   map[string]*loginBucket
	nextSweep time.Time
}

func (l *loginLimiter) reserve(remote, account string, now time.Time) (finish func(bool), retry time.Duration) {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		host = remote
	}
	keys := []string{"ip:" + host}
	if account != "" {
		keys = append(keys, "user:"+account)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.buckets == nil {
		l.buckets = make(map[string]*loginBucket)
	}
	if !now.Before(l.nextSweep) {
		for k, b := range l.buckets {
			if !now.Before(b.until) {
				delete(l.buckets, k)
			}
		}
		l.nextSweep = now.Add(10 * time.Second)
	}
	missing := 0
	for i, key := range keys {
		b := l.buckets[key]
		if b == nil || !now.Before(b.until) {
			if b == nil {
				missing++
			}
			continue
		}
		limit := loginIPLimit
		if i == 1 {
			limit = loginAccountLimit
		}
		if b.attempts >= limit {
			retry = max(retry, b.until.Sub(now))
		}
	}
	if retry > 0 {
		return nil, retry
	}
	if len(l.buckets)+missing > maxLoginBuckets {
		return nil, l.nextSweep.Sub(now)
	}
	var held []*loginBucket
	for _, key := range keys {
		b := l.buckets[key]
		if b == nil || !now.Before(b.until) {
			b = &loginBucket{until: now.Add(loginWindow)}
			l.buckets[key] = b
		}
		b.attempts++
		held = append(held, b)
	}
	return func(success bool) {
		if !success {
			return
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		for i, b := range held {
			b.attempts--
			if b.attempts == 0 && l.buckets[keys[i]] == b {
				delete(l.buckets, keys[i])
			}
		}
	}, 0
}
