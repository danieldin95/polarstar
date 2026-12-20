package api

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

const (
	catalogAuthTestTimeout = 30 * time.Second
	catalogAuthTestPrompt  = "Reply with exactly OK and nothing else."
	catalogAuthTestMaxBody = 64 << 10
)

var catalogAuthTestClient = &http.Client{Timeout: catalogAuthTestTimeout}

// TestCodex checks API-key and auth.json access without changing the saved credential.
func (t CatalogAuth) TestCodex(w http.ResponseWriter, r *http.Request) {
	catalogAuthTestBackend(w, r, schema.AuthProviderCodex, t.Manager)
}

// TestDeepSeek sends a minimal Responses API request to the configured
// DeepSeek backend. It uses the stored credential/URL unless the caller passes
// overrides in the request body, and never changes the catalog.
func (t CatalogAuth) TestDeepSeek(w http.ResponseWriter, r *http.Request) {
	catalogAuthTestBackend(w, r, schema.AuthProviderDeepSeek, t.Manager)
}

// TestCodexLB sends a minimal Responses API request to the configured codex-lb
// backend, with the same stored/override and no-mutation semantics as
// TestDeepSeek.
func (t CatalogAuth) TestCodexLB(w http.ResponseWriter, r *http.Request) {
	catalogAuthTestBackend(w, r, schema.AuthProviderCodexLB, t.Manager)
}

func catalogAuthTestBackend(w http.ResponseWriter, r *http.Request, provider string, manager bool) {
	user, ok := requireCatalogAuthWrite(w, r, manager)
	if !ok {
		return
	}
	owner, ok := catalogAuthOwner(w, r, user)
	if !ok {
		return
	}
	req := catalogCodexAuthRequest{}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil &&
		!errors.Is(err, io.EOF) {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
		return
	}
	store := catalogAuthStore(w)
	if store == nil {
		return
	}
	var resolved service.CatalogAuthTestConfig
	var err error
	useJSON := provider == schema.AuthProviderCodex && (req.AuthMode == schema.CodexAuthModeAuthJSON ||
		req.Content != "" || (req.AuthMode == "" && req.APIKey == "" && store.StatusFor(owner).Codex.AuthMode == schema.CodexAuthModeAuthJSON))
	if useJSON {
		if req.APIKey != "" || req.BaseURL != "" || (req.AuthMode != "" && req.AuthMode != schema.CodexAuthModeAuthJSON) {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_backend_test_config", "auth.json cannot be combined with an API key or custom server URL")
			return
		}
		resolved, err = store.ResolveCodexJSONTestFor(owner, req.Content, req.Model, req.ReasoningEffort)
	} else {
		resolved, err = store.ResolveForTestFor(owner, provider, req.APIKey, req.BaseURL, req.Model, req.ReasoningEffort)
	}
	if err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_backend_test_config", err.Error())
		return
	}
	endpoint, err := catalogAuthTestEndpoint(resolved.BaseURL)
	if err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_backend_test_config", err.Error())
		return
	}
	body := map[string]any{
		"model": resolved.Model, "input": catalogAuthTestPrompt, "stream": true,
		"reasoning": map[string]string{"effort": resolved.ReasoningEffort},
	}
	if resolved.ChatGPT {
		body["store"] = false
		body["instructions"] = "You are a helpful assistant."
		body["input"] = []map[string]any{{
			"type": "message", "role": "user",
			"content": []map[string]string{{"type": "input_text", "text": catalogAuthTestPrompt}},
		}}
	}
	payload, err := json.Marshal(body)
	if err != nil {
		ErrorJson(w, http.StatusInternalServerError, "backend_test_failed", err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), catalogAuthTestTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_backend_test_config", err.Error())
		return
	}
	httpReq.Header.Set("Authorization", "Bearer "+resolved.APIKey)
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "text/event-stream")

	client := *catalogAuthTestClient
	if useJSON {
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	}
	if resolved.ChatGPT {
		httpReq.Header.Set("originator", "codex_cli_rs")
		if resolved.AccountID != "" {
			httpReq.Header.Set("ChatGPT-Account-Id", resolved.AccountID)
		}
	}
	started := time.Now()
	resp, err := client.Do(httpReq)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			ErrorJson(w, http.StatusGatewayTimeout, "backend_test_timeout",
				fmt.Sprintf("%s backend request timed out after %s", provider, catalogAuthTestTimeout))
			return
		}
		if useJSON {
			ErrorJson(w, http.StatusBadGateway, "backend_test_failed", "Codex access request failed")
			return
		}
		ErrorJson(w, http.StatusBadGateway, "backend_test_failed",
			fmt.Sprintf("%s backend request failed: %v", provider, err))
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, catalogAuthTestMaxBody))
		detail := ""
		if readErr == nil && !useJSON {
			detail = catalogAuthTestErrorDetail(body)
		}
		if detail == "" {
			detail = http.StatusText(resp.StatusCode)
		}
		ErrorJson(w, http.StatusBadGateway, "backend_test_failed",
			fmt.Sprintf("%s backend returned HTTP %d: %s", provider, resp.StatusCode, detail))
		return
	}
	if useJSON && !codexAccessGranted(resp.Body) {
		ErrorJson(w, http.StatusBadGateway, "backend_test_failed", "Codex did not return a completed response")
		return
	}
	ResponseJson(w, struct {
		OK              bool   `json:"ok"`
		Provider        string `json:"provider"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort,omitempty"`
		BaseURL         string `json:"baseUrl"`
		LatencyMS       int64  `json:"latencyMs"`
	}{
		OK: true, Provider: provider, Model: resolved.Model,
		ReasoningEffort: resolved.ReasoningEffort, BaseURL: resolved.BaseURL, LatencyMS: time.Since(started).Milliseconds(),
	})
}

func catalogAuthTestEndpoint(baseURL string) (string, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return "", fmt.Errorf("invalid backend base url")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if parsed.Host == "" || (scheme != "http" && scheme != "https") {
		return "", fmt.Errorf("backend base url must be an absolute http(s) URL")
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/") + "/responses"
	parsed.RawPath = ""
	parsed.Fragment = ""
	return parsed.String(), nil
}

func catalogAuthTestErrorDetail(body []byte) string {
	var envelope struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
	}
	if err := json.Unmarshal(body, &envelope); err == nil {
		if len(envelope.Error) > 0 {
			var nested struct {
				Message string `json:"message"`
			}
			if err := json.Unmarshal(envelope.Error, &nested); err == nil && nested.Message != "" {
				return catalogAuthTestClip(nested.Message)
			}
			var text string
			if err := json.Unmarshal(envelope.Error, &text); err == nil && text != "" {
				return catalogAuthTestClip(text)
			}
		}
		if envelope.Message != "" {
			return catalogAuthTestClip(envelope.Message)
		}
	}
	return catalogAuthTestClip(strings.TrimSpace(string(body)))
}

func catalogAuthTestClip(value string) string {
	value = strings.TrimSpace(value)
	runes := []rune(value)
	if len(runes) <= 500 {
		return value
	}
	return string(runes[:500]) + "…"
}

// A streaming backend may report an error after the HTTP 200 headers.
func codexAccessGranted(body io.Reader) bool {
	scanner := bufio.NewScanner(io.LimitReader(body, catalogAuthTestMaxBody))
	for scanner.Scan() {
		data, ok := strings.CutPrefix(scanner.Text(), "data:")
		if !ok {
			continue
		}
		var event struct {
			Type string `json:"type"`
		}
		if json.Unmarshal([]byte(data), &event) != nil {
			continue
		}
		switch event.Type {
		case "response.completed":
			return true
		case "response.failed", "error", "response.incomplete":
			return false
		}
	}
	return false
}
