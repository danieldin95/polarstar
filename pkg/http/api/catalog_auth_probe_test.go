package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/danieldin95/lightstar/pkg/service"
)

func TestCatalogAuthBackendTestEndpoint(t *testing.T) {
	password := v1Fixture(t)
	catalogAuthAPIFixture(t)
	router := v1Router()
	writer := createToken(t, router, password, `{"name":"catalog","scopes":["secret:r","secret:rw","admin"]}`)
	reader := createToken(t, router, password, `{"name":"catalog-reader","scopes":["secret:r"]}`)
	call := func(token, method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "http://lightstar"+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	type capturedRequest struct {
		path      string
		auth      string
		model     string
		reasoning string
		stream    bool
	}
	var mu sync.Mutex
	var captured []capturedRequest
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model     string `json:"model"`
			Stream    bool   `json:"stream"`
			Reasoning struct {
				Effort string `json:"effort"`
			} `json:"reasoning"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		captured = append(captured, capturedRequest{
			path: r.URL.Path, auth: r.Header.Get("Authorization"), model: body.Model,
			reasoning: body.Reasoning.Effort, stream: body.Stream,
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		if strings.HasPrefix(r.URL.Path, "/fail/") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"message":"no accounts available"}}`))
			return
		}
		_, _ = w.Write([]byte("event: response.created\ndata: {}\n\n"))
	}))
	defer backend.Close()

	last := func() capturedRequest {
		mu.Lock()
		defer mu.Unlock()
		if len(captured) == 0 {
			return capturedRequest{}
		}
		return captured[len(captured)-1]
	}
	type testResult struct {
		OK              bool   `json:"ok"`
		Provider        string `json:"provider"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort"`
		BaseURL         string `json:"baseUrl"`
		LatencyMS       int64  `json:"latencyMs"`
	}
	checkResult := func(w *httptest.ResponseRecorder, provider, model, reasoning, baseURL string) testResult {
		t.Helper()
		if w.Code != http.StatusOK {
			t.Fatalf("%s test: %d %s", provider, w.Code, w.Body.String())
		}
		var result testResult
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if !result.OK || result.Provider != provider || result.Model != model ||
			result.ReasoningEffort != reasoning || result.BaseURL != baseURL {
			t.Fatalf("%s test result = %+v", provider, result)
		}
		return result
	}

	if err := service.SERVICE.CatalogAuths.SetDeepSeekConfig("sk-deepseek-test", service.CatalogAuthOptions{
		BaseURL: backend.URL + "/ds", Model: "deepseek-v4-pro", ReasoningEffort: "max",
	}); err != nil {
		t.Fatal(err)
	}
	w := call(writer.Token, "POST", "/api/v1/catalog/auth/deepseek/test", "")
	checkResult(w, "deepseek", "deepseek-v4-pro", "max", backend.URL+"/ds")
	if got := last(); got.path != "/ds/responses" || got.auth != "Bearer sk-deepseek-test" ||
		got.model != "deepseek-v4-pro" || got.reasoning != "max" || !got.stream {
		t.Fatalf("deepseek test request = %+v", got)
	}

	if err := service.SERVICE.CatalogAuths.SetCodexLBConfig("sk-clb-test", service.CatalogAuthOptions{
		BaseURL: backend.URL + "/clb", Model: "gpt-6.2-sol", ReasoningEffort: "xhigh",
	}); err != nil {
		t.Fatal(err)
	}
	w = call(writer.Token, "POST", "/api/v1/catalog/auth/codex-lb/test", "")
	checkResult(w, "codex-lb", "gpt-6.2-sol", "xhigh", backend.URL+"/clb")
	if got := last(); got.path != "/clb/responses" || got.auth != "Bearer sk-clb-test" ||
		got.model != "gpt-6.2-sol" || got.reasoning != "xhigh" || !got.stream {
		t.Fatalf("codex-lb test request = %+v", got)
	}

	// Overrides test the entered credential, URL, model and think mode without
	// saving any of them.
	before := service.SERVICE.CatalogAuths.Status()
	w = call(writer.Token, "POST", "/api/v1/catalog/auth/deepseek/test",
		`{"apiKey":"sk-override-test","baseUrl":"`+backend.URL+
			`/override","model":"deepseek-flash","reasoningEffort":"high"}`)
	checkResult(w, "deepseek", "deepseek-flash", "high", backend.URL+"/override")
	if got := last(); got.path != "/override/responses" || got.auth != "Bearer sk-override-test" ||
		got.model != "deepseek-flash" || got.reasoning != "high" {
		t.Fatalf("override test request = %+v", got)
	}
	if after := service.SERVICE.CatalogAuths.Status(); after != before {
		t.Fatalf("backend test mutated the catalog: before=%+v after=%+v", before, after)
	}

	// A malformed auth.json is rejected, but an explicit API-key probe still works.
	if err := service.SERVICE.CatalogAuths.SetCodexAPIKey("sk-codex-api", service.CatalogAuthOptions{
		BaseURL: backend.URL + "/codex", Model: "gpt-6.2-sol", ReasoningEffort: "max",
	}); err != nil {
		t.Fatal(err)
	}
	w = call(writer.Token, "POST", "/api/v1/catalog/auth/codex/test", "")
	checkResult(w, "codex", "gpt-6.2-sol", "max", backend.URL+"/codex")
	if got := last(); got.path != "/codex/responses" || got.auth != "Bearer sk-codex-api" ||
		got.model != "gpt-6.2-sol" || got.reasoning != "max" || !got.stream {
		t.Fatalf("codex test request = %+v", got)
	}
	if err := service.SERVICE.CatalogAuths.SetCodexAuthJSON(
		`{"auth_mode":"chatgpt","tokens":{}}`, service.CatalogAuthOptions{
			Model: "gpt-6.1-sol", ReasoningEffort: "low",
		}); err != nil {
		t.Fatal(err)
	}
	if w = call(writer.Token, "POST", "/api/v1/catalog/auth/codex/test", ""); w.Code != http.StatusUnprocessableEntity ||
		!strings.Contains(w.Body.String(), "tokens.access_token") {
		t.Fatalf("codex auth.json probe without an override: %d %s", w.Code, w.Body.String())
	}
	w = call(writer.Token, "POST", "/api/v1/catalog/auth/codex/test",
		`{"apiKey":"sk-codex-override","baseUrl":"`+backend.URL+`/codex"}`)
	checkResult(w, "codex", "gpt-6.1-sol", "low", backend.URL+"/codex")
	if got := last(); got.auth != "Bearer sk-codex-override" {
		t.Fatalf("codex auth.json override request = %+v", got)
	}

	// Clearing the DeepSeek credential makes an empty probe fail.
	if err := service.SERVICE.CatalogAuths.ClearDeepSeek(); err != nil {
		t.Fatal(err)
	}
	if w = call(writer.Token, "POST", "/api/v1/catalog/auth/deepseek/test", ""); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("missing deepseek credential: %d %s", w.Code, w.Body.String())
	}
	w = call(writer.Token, "POST", "/api/v1/catalog/auth/codex-lb/test",
		`{"baseUrl":"`+backend.URL+`/fail"}`)
	if w.Code != http.StatusBadGateway || !strings.Contains(w.Body.String(), "backend returned HTTP 503") ||
		!strings.Contains(w.Body.String(), "no accounts available") {
		t.Fatalf("backend failure test: %d %s", w.Code, w.Body.String())
	}
	if w = call(writer.Token, "POST", "/api/v1/catalog/auth/codex-lb/test", `{"baseUrl":"ftp://bad"}`); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("invalid test base URL: %d %s", w.Code, w.Body.String())
	}
	if w = call(reader.Token, "POST", "/api/v1/catalog/auth/codex-lb/test", ""); w.Code != http.StatusForbidden {
		t.Fatalf("read-only backend test: %d %s", w.Code, w.Body.String())
	}
}

type codexProbeTransport func(*http.Request) (*http.Response, error)

func (fn codexProbeTransport) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }

func TestCatalogCodexJSONAccess(t *testing.T) {
	password := v1Fixture(t)
	catalogAuthAPIFixture(t)
	router := v1Router()
	const raw = `{"auth_mode":"chatgpt","tokens":{"access_token":"test-access","refresh_token":"never-send","account_id":"acct-test"}}`
	if err := service.SERVICE.CatalogAuths.SetCodexAuthJSON(raw, service.CatalogAuthOptions{}); err != nil {
		t.Fatal(err)
	}
	old := catalogAuthTestClient
	t.Cleanup(func() { catalogAuthTestClient = old })
	calls := 0
	event := "response.completed"
	catalogAuthTestClient = &http.Client{Transport: codexProbeTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), "never-send") || strings.Contains(string(body), "test-access") {
			t.Fatal("credential in model input")
		}
		switch r.Header.Get("Authorization") {
		case "Bearer test-access":
			if r.URL.String() != "https://chatgpt.com/backend-api/codex/responses" || r.Header.Get("ChatGPT-Account-Id") != "acct-test" || !strings.Contains(string(body), `"store":false`) {
				t.Fatal("wrong ChatGPT request")
			}
		case "Bearer test-override":
			if r.URL.String() != "https://api.openai.com/v1/responses" || r.Header.Get("ChatGPT-Account-Id") != "" {
				t.Fatal("wrong API key request")
			}
		default:
			t.Fatal("unexpected credential")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("data: {\"type\":\"" + event + "\"}\n\n"))}, nil
	})}
	call := func(body string, status int) {
		t.Helper()
		w := serveAPI(router, basicRequest("POST", "http://lightstar/api/v1/catalog/auth/codex/test", "admin", password, body))
		if w.Code != status || strings.Contains(w.Body.String(), "test-access") || strings.Contains(w.Body.String(), "test-override") {
			t.Fatalf("response = %d %s", w.Code, w.Body.String())
		}
	}
	call(`{"authMode":"authjson","baseUrl":"https://other.invalid"}`, 422)
	call(`{"authMode":"authjson","content":"invalid"}`, 422)
	if calls != 0 {
		t.Fatal("invalid probes reached upstream")
	}
	call(`{"authMode":"authjson","content":"{\"OPENAI_API_KEY\":\"test-override\"}"}`, 200)
	call(`{"authMode":"authjson"}`, 200)
	event = "response.failed"
	call(`{}`, 502)
	if calls != 3 {
		t.Fatal(calls)
	}
}
