package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/alert"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestClusterAlertSettingsAndHistoryAPI(t *testing.T) {
	password := v1Fixture(t)
	if err := alert.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(alert.Close)
	router := federationRouter()

	// Anonymous access never reveals SMTP configuration or delivery history.
	w := serveAPI(router, httptest.NewRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts/settings", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous settings read = %d %s", w.Code, w.Body.String())
	}

	w = serveAPI(router, basicRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts/settings", "admin", password, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("settings read = %d %s", w.Code, w.Body.String())
	}
	var settings alert.Settings
	if err := json.Unmarshal(w.Body.Bytes(), &settings); err != nil {
		t.Fatal(err)
	}
	if settings.Enabled || settings.PasswordSet || settings.Password != "" || settings.Port != alert.DefaultPort || len(settings.Events) == 0 {
		t.Fatalf("default settings = %+v", settings)
	}
	if w = serveAPI(router, basicRequest(http.MethodPost, "http://lightstar/api/v1/cluster/alerts/settings/test", "admin", password, "")); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("incomplete test delivery = %d %s", w.Code, w.Body.String())
	}

	body := `{
		"enabled":false,
		"host":"smtp.example.test",
		"port":587,
		"security":"starttls",
		"username":"mailer",
		"password":"smtp-secret",
		"from":"polarstar@example.test",
		"recipients":["oncall@example.test"],
		"publicUrl":"https://polarstar.example.test",
		"cooldownMinutes":30,
		"events":["node.unreachable","deployment.failed"]
	}`
	w = serveAPI(router, basicRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/settings", "admin", password, body))
	if w.Code != http.StatusOK {
		t.Fatalf("settings update = %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), `"password":`) || !strings.Contains(w.Body.String(), `"passwordSet":true`) {
		t.Fatalf("settings response leaked password or omitted passwordSet: %s", w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &settings); err != nil {
		t.Fatal(err)
	}
	if settings.Password != "" || !settings.PasswordSet || len(settings.Events) != 2 {
		t.Fatalf("updated settings = %+v", settings)
	}

	invalid := `{"enabled":false,"events":["node.exploded"]}`
	if w = serveAPI(router, basicRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/settings", "admin", password, invalid)); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("unknown event = %d %s", w.Code, w.Body.String())
	}
	userOnly := `{"enabled":true,"host":"smtp.example.test","from":"polarstar@example.test","recipients":[],"events":["node.unreachable"]}`
	if w = serveAPI(router, basicRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/settings", "admin", password, userOnly)); w.Code != http.StatusOK {
		t.Fatalf("enabled with user-only recipients = %d %s", w.Code, w.Body.String())
	}

	w = serveAPI(router, basicRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts", "admin", password, ""))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"items":[]`) {
		t.Fatalf("empty history = %d %s", w.Code, w.Body.String())
	}
	if w = serveAPI(router, basicRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts?limit=0", "admin", password, "")); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid history limit = %d %s", w.Code, w.Body.String())
	}

	// Cluster readers may inspect settings and history, while only writers may
	// change or test delivery. A guest password session is denied even for read.
	_, readerToken, err := service.SERVICE.Tokens.Create("cluster-reader", "admin", []string{service.ScopeClusterR}, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	request := bearerRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts/settings", readerToken)
	if w = serveAPI(router, request); w.Code != http.StatusOK {
		t.Fatalf("cluster reader settings = %d %s", w.Code, w.Body.String())
	}
	request = bearerRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts/users", readerToken)
	if w = serveAPI(router, request); w.Code != http.StatusForbidden {
		t.Fatalf("cluster reader user email list = %d %s", w.Code, w.Body.String())
	}
	request = bearerRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/settings", readerToken)
	request.Body = io.NopCloser(strings.NewReader(body))
	request.ContentLength = int64(len(body))
	if w = serveAPI(router, request); w.Code != http.StatusForbidden {
		t.Fatalf("cluster reader update = %d %s", w.Code, w.Body.String())
	}
	if w = serveAPI(router, basicRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts", "bob", "bob-secret", "")); w.Code != http.StatusForbidden {
		t.Fatalf("guest manager history = %d %s", w.Code, w.Body.String())
	}
}

func TestGuestAlertSubscriptionAPI(t *testing.T) {
	password := v1Fixture(t)
	if err := alert.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(alert.Close)
	router := federationRouter()

	w := serveAPI(router, httptest.NewRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts/subscription", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous subscription = %d %s", w.Code, w.Body.String())
	}
	w = serveAPI(router, basicRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts/subscription", "bob", "bob-secret", ""))
	if w.Code != http.StatusOK {
		t.Fatalf("guest subscription read = %d %s", w.Code, w.Body.String())
	}
	var settings alert.UserSettings
	if err := json.Unmarshal(w.Body.Bytes(), &settings); err != nil {
		t.Fatal(err)
	}
	if settings.Username != "bob" || settings.Enabled || settings.Email != "" || len(settings.Events) != 3 {
		t.Fatalf("default guest subscription = %+v", settings)
	}

	body := `{"username":"admin","email":"Bob <bob@example.test>","enabled":true,"events":["deployment.failed","automation.failed"]}`
	w = serveAPI(router, basicRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/subscription", "bob", "bob-secret", body))
	if w.Code != http.StatusOK {
		t.Fatalf("guest subscription update = %d %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &settings); err != nil {
		t.Fatal(err)
	}
	if settings.Username != "bob" || settings.Email != "bob@example.test" || !settings.Enabled || len(settings.Events) != 2 {
		t.Fatalf("updated guest subscription = %+v", settings)
	}
	invalid := `{"email":"bob@example.test","enabled":true,"events":["node.exploded"]}`
	if w = serveAPI(router, basicRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/subscription", "bob", "bob-secret", invalid)); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("guest node subscription = %d %s", w.Code, w.Body.String())
	}
	if w = serveAPI(router, basicRequest(http.MethodPost, "http://lightstar/api/v1/cluster/alerts/subscription/test", "bob", "bob-secret", "")); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("unconfigured SMTP user test = %d %s", w.Code, w.Body.String())
	}
	w = serveAPI(router, basicRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts/users", "admin", password, ""))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"username":"bob"`) ||
		!strings.Contains(w.Body.String(), `"email":"bob@example.test"`) ||
		!strings.Contains(w.Body.String(), `"role":"guest"`) {
		t.Fatalf("admin user recipient list = %d %s", w.Code, w.Body.String())
	}
	adminSet := `{"email":"Admin Set <bob-admin@example.test>","enabled":true,"events":["deployment.failed"]}`
	if w = serveAPI(router, basicRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/users/bob", "admin", password, adminSet)); w.Code != http.StatusOK {
		t.Fatalf("admin set guest alert email = %d %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &settings); err != nil {
		t.Fatal(err)
	}
	if settings.Username != "bob" || settings.Email != "bob-admin@example.test" || !settings.Enabled || len(settings.Events) != 1 {
		t.Fatalf("admin-set guest settings = %+v", settings)
	}
	if w = serveAPI(router, basicRequest(http.MethodGet, "http://lightstar/api/v1/cluster/alerts/subscription", "bob", "bob-secret", "")); w.Code != http.StatusOK ||
		!strings.Contains(w.Body.String(), `"email":"bob-admin@example.test"`) {
		t.Fatalf("guest sees admin-set email = %d %s", w.Code, w.Body.String())
	}
	if w = serveAPI(router, basicRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/users/missing", "admin", password, adminSet)); w.Code != http.StatusNotFound {
		t.Fatalf("missing guest alert email update = %d %s", w.Code, w.Body.String())
	}
	unknown := `{"username":"missing"}`
	if w = serveAPI(router, basicRequest(http.MethodPost, "http://lightstar/api/v1/cluster/alerts/settings/test", "admin", password, unknown)); w.Code != http.StatusUnprocessableEntity ||
		decodeError(t, w.Body.String()).Error.Code != "invalid_test_recipient" {
		t.Fatalf("unknown selected test user = %d %s", w.Code, w.Body.String())
	}
	known := `{"username":"bob"}`
	if w = serveAPI(router, basicRequest(http.MethodPost, "http://lightstar/api/v1/cluster/alerts/settings/test", "admin", password, known)); w.Code != http.StatusUnprocessableEntity ||
		decodeError(t, w.Body.String()).Error.Code != "invalid_alert_settings" {
		t.Fatalf("selected test user without SMTP = %d %s", w.Code, w.Body.String())
	}

	// The personal endpoint never opens the manager-wide SMTP settings.
	if w = serveAPI(router, basicRequest(http.MethodPut, "http://lightstar/api/v1/cluster/alerts/settings", "bob", "bob-secret", body)); w.Code != http.StatusForbidden {
		t.Fatalf("guest global settings update = %d %s", w.Code, w.Body.String())
	}
}
