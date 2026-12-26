package http

import (
	"net/http"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/http/api"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// Audit only selected reads. Never inspect a download or denial body, which
// may contain credentials or reflect untrusted input.
func sensitiveRead(path string) (string, string) {
	if node := auditNodePath(path); node != "" {
		_, path, _ = strings.Cut(path, "/nodes/"+node+"/proxy")
	}
	switch path {
	case "/api/audit/export":
		return "audit.export", "audit"
	case "/api/v1/catalog/auth/export":
		return "catalog.auth.export", "catalog"
	case "/api/v1/catalog/auth/codex/download":
		return "catalog.auth.download", "codex"
	case "/api/v1/catalog/auth/deepseek/download":
		return "catalog.auth.download", "deepseek"
	}
	if strings.HasPrefix(path, "/api/v1/secret/") && strings.HasSuffix(path, "/private-key") {
		return "secret.private-key.download", strings.TrimSuffix(strings.TrimPrefix(path, "/api/v1/secret/"), "/private-key")
	}
	if strings.HasPrefix(path, "/ext/files/") {
		return "file.download", strings.TrimPrefix(path, "/ext/files/")
	}
	return "", ""
}

func auditAccess(user schema.User, r *http.Request, status int, action, target, result string) {
	if user.Name == "" {
		user = schema.User{Name: "anonymous"}
	}
	node := auditNodePath(r.URL.Path)
	if node == "" && (r.URL.Path == "/ui/console" || strings.HasPrefix(r.URL.Path, "/api/")) && user.Name != "anonymous" {
		node = r.URL.Query().Get("node")
	}
	api.RequestService(r).History.Add(auditWithActor(user, schema.History{
		Date: time.Now().Format(time.RFC3339), Method: auditResult(r.Method), Client: r.RemoteAddr,
		Url: auditResult(r.URL.EscapedPath()), Action: action, Target: auditResult(target), Status: status,
		Result: result, Node: auditResult(node), RequestId: auditResult(auditRequestID(r)),
	}))
}

func auditAccessResult(user schema.User, r *http.Request, status int) bool {
	path := r.URL.Path
	action, target := "", ""
	switch status {
	case http.StatusUnauthorized:
		action = "auth.unauthorized"
	case http.StatusForbidden:
		action = "access.denied"
	case http.StatusTooManyRequests:
		action = "access.rate_limited"
	case http.StatusMethodNotAllowed:
		action = "access.method_not_allowed"
	case http.StatusNotFound:
		if strings.HasPrefix(path, "/api/") && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			action = "access.not_found"
		}
	case http.StatusBadRequest:
		if path == "/ui/login" {
			action = "auth.login"
		}
	}
	if action != "" {
		_, target = auditRequest(r.Method, path)
		auditAccess(user, r, status, action, target, http.StatusText(status))
		return true
	}
	if r.Method == http.MethodGet {
		if action, target = sensitiveRead(path); action != "" {
			auditAccess(user, r, status, action, target, http.StatusText(status))
			return true
		}
	}
	return false
}

// mux skips middleware for unmatched routes. Preserve the listener's original
// response and identity scope while recording the rejected request.
func (h *Server) auditUnmatched(status int, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h.clusterOnly {
			r = r.WithContext(api.WithCookieScope(r.Context(), api.CookieScopeCluster))
		}
		if status == http.StatusMethodNotAllowed || strings.HasPrefix(r.URL.Path, "/api/") {
			user, _ := api.GetUser(r)
			action := "access.not_found"
			if status == http.StatusMethodNotAllowed {
				action = "access.method_not_allowed"
			}
			auditAccess(user, r, status, action, "", http.StatusText(status))
		}
		if next != nil {
			next(w, r)
		} else {
			w.WriteHeader(status)
		}
	}
}
