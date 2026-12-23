package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/danieldin95/lightstar/pkg/task"
	"golang.org/x/crypto/bcrypt"
)

func TestCatalogCopyPasswordTemplate(t *testing.T) {
	password := automationFixture(t)
	seedImage(t, "linux")
	router := v1Router()
	token := createToken(t, router, password, `{"name":"transfer","scopes":["admin"]}`).Token
	const secret = "console recovery test "
	w := serveAPI(router, basicRequest("POST", "https://node/api/v1/template", "admin", password, `{"name":"rescue","image":"linux","consolePassword":"`+secret+`"}`))
	if w.Code != 201 {
		t.Fatalf("create status %d", w.Code)
	}
	var item schema.Template
	if err := json.Unmarshal(w.Body.Bytes(), &item); err != nil || !item.ConsolePasswordSet {
		t.Fatal("expected a password-enabled template")
	}
	cluster := clusterApiFixture(t)
	manager := federationRouter()
	task.Reset()
	catalog := service.SERVICE.Templates
	original, _ := catalog.Get(item.Name)
	source := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/node/networks" {
			jsonReply(schema.ListNetwork{})(w, r)
			return
		}
		router.ServeHTTP(w, r)
		if r.URL.Path == templateTransferPath+"export" {
			// The two test nodes share one catalog. Empty it for the import.
			if ok, err := catalog.Del(item.Name); err != nil || !ok {
				t.Error("failed to prepare target")
			}
		}
	}))
	defer source.Close()
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/template":
			if r.Method != http.MethodGet {
				t.Error("unexpected ordinary create")
			}
			jsonReply(schema.ListTemplate{})(w, r)
		case "/api/v1/node/networks":
			jsonReply(schema.ListNetwork{})(w, r)
		case "/api/v1/node/facts":
			jsonReply(schema.NodeFacts{Network: &schema.NodeNetwork{Bridges: []schema.NodeBridge{{Name: "virbr0"}}}})(w, r)
		default:
			router.ServeHTTP(w, r)
		}
	}))
	defer target.Close()
	for name, server := range map[string]*httptest.Server{"src": source, "dst": target} {
		injectNode(t, cluster, schema.ClusterNode{Name: name, URL: server.URL, Token: token, Insecure: true,
			Status: schema.NodeStatus{State: schema.NodeStateReady}})
	}
	w = serveAPI(manager, basicRequest("POST", "https://manager/api/v1/nodes/src/proxy"+templateTransferPath+"export", "admin", password, "{}"))
	if w.Code != http.StatusForbidden {
		t.Fatalf("proxy status %d", w.Code)
	}
	w = serveAPI(manager, basicRequest("POST", "https://manager/api/v1/cluster/catalog/copy", "admin", password,
		`{"source":"src","target":"dst","resources":["templates"],"names":{"templates":["rescue"]}}`))
	var accepted clusterCatalogCopyResponse
	if w.Code != 202 || json.Unmarshal(w.Body.Bytes(), &accepted) != nil {
		t.Fatalf("manager status %d", w.Code)
	}
	result := catalogCopyTaskWait(t, accepted.TaskID)
	output, _ := json.Marshal(result)
	if strings.Contains(string(output), secret) || strings.Contains(string(output), original.ConsolePasswordHash) {
		t.Fatal("task exposed password material")
	}
	if result.State != task.StateDone || result.Progress != 100 || !strings.Contains(string(output), "template/rescue: created") {
		t.Fatalf("unexpected task result: %s", output)
	}
	if err := catalog.Load(catalog.File); err != nil {
		t.Fatal(err)
	}
	copied, ok := catalog.Get(item.Name)
	if !ok || !copied.ConsolePasswordSet || copied.ConsolePasswordHash != original.ConsolePasswordHash ||
		bcrypt.CompareHashAndPassword([]byte(copied.ConsolePasswordHash), []byte(secret)) != nil {
		t.Fatal("target lost the original console password")
	}
	w = serveAPI(router, bearerTokenRequest("GET", "https://node/api/v1/template/rescue", token, ""))
	if w.Code != 200 || strings.Contains(w.Body.String(), secret) || strings.Contains(w.Body.String(), copied.ConsolePasswordHash) {
		t.Fatal("unsafe template details")
	}
}

func TestTemplateTransferGuard(t *testing.T) {
	password := automationFixture(t)
	router := v1Router()
	admin := createToken(t, router, password, `{"name":"transfer","scopes":["admin"]}`).Token
	scoped := createToken(t, router, password, `{"name":"writer","scopes":["template:rw"]}`).Token
	for _, action := range []string{"export", "import"} {
		path := "https://node" + templateTransferPath + action
		proxied := bearerTokenRequest("POST", path, admin, "{}")
		proxied.Header.Set("X-LightStar-Proxy-Depth", "1")
		for _, req := range []*http.Request{
			basicRequest("POST", path, "admin", password, "{}"),
			bearerTokenRequest("POST", path, scoped, "{}"),
			bearerTokenRequest("POST", "http://node"+templateTransferPath+action, admin, "{}"),
			proxied,
		} {
			w := serveAPI(router, req)
			if w.Code != 403 || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("%s guard status %d", action, w.Code)
			}
		}
	}
	for _, hash := range []string{"", "invalid", "$2a$99$" + strings.Repeat("x", 53), "$2a$10$" + strings.Repeat("x", 53) + "\n"} {
		data, _ := json.Marshal(templateImport{Credential: templateCredential{Hash: hash}})
		w := serveAPI(router, bearerTokenRequest("POST", "https://node"+templateTransferPath+"import", admin, string(data)))
		if w.Code != 422 || !strings.Contains(w.Body.String(), "invalid_credential") {
			t.Errorf("invalid credential status %d", w.Code)
		}
	}
}

func TestTemplateTransferNoDowngrade(t *testing.T) {
	hash, _ := bcrypt.GenerateFromPassword([]byte("test"), bcrypt.MinCost)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case nodeTokenSelfPath:
			jsonReply(schema.ListToken{Scopes: []string{"admin"}})(w, r)
		case templateTransferPath + "export":
			jsonReply(templateCredential{Hash: string(hash)})(w, r)
		case templateTransferPath + "import":
			http.Error(w, string(hash), http.StatusNotFound)
		default:
			t.Errorf("unexpected fallback %s", r.URL.Path)
		}
	}))
	defer server.Close()
	node := schema.ClusterNode{URL: server.URL, Name: "old", Token: "test", Insecure: true}
	err := transferPasswordTemplate(node, node, schema.Template{Name: "test"}, templateRequest{Name: "test"})
	if err == nil || strings.Contains(err.Error(), string(hash)) || !strings.Contains(err.Error(), "upgrade LightStar") {
		t.Fatal("expected a redacted upgrade error")
	}
}
