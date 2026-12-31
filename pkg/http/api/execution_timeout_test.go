package api

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/danieldin95/lightstar/pkg/service"
)

func TestEnvironmentExecutionTimeout(t *testing.T) {
	password := automationFixture(t)
	environmentTTLFixture(t)
	router := v1Router()

	body := `{"name":"env-timeout","template":"base-tpl","project":{"url":"ssh://git@example.com/acme/repo.git"},"executionTimeout":"2d"}`
	w := httptest.NewRecorder()
	router.ServeHTTP(w, basicRequest("POST", "http://lightstar/api/v1/environment", "admin", password, body))
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d %s", w.Code, w.Body.String())
	}
	environment, ok := service.SERVICE.Environments.Get("env-timeout")
	if !ok || environment.ExecutionTimeout != "2d" {
		t.Fatalf("environment = %+v (ok=%v)", environment, ok)
	}

	w = httptest.NewRecorder()
	router.ServeHTTP(w, basicRequest("POST", "http://lightstar/api/v1/environment", "admin", password,
		`{"name":"env-bad-timeout","template":"base-tpl","project":{"url":"ssh://git@example.com/acme/repo.git"},"executionTimeout":"soon"}`))
	if w.Code != http.StatusUnprocessableEntity ||
		decodeError(t, w.Body.String()).Error.Code != "invalid_execution_timeout" {
		t.Fatalf("invalid timeout = %d %s", w.Code, w.Body.String())
	}
}
