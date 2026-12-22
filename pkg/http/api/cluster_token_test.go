package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestClusterNodeToken(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	router := federationRouter()
	token := schema.ListToken{
		Id:     "tok-1",
		Name:   "polarstar-node",
		User:   "admin",
		Scopes: []string{"node:identity:r", "node:facts:r"},
		Groups: []string{"node-service"},
	}
	server, captured := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/token/self": jsonReply(token),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "node-a", URL: server.URL, Token: "lst_node_a"})
	call := func(target string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest("GET", "http://lightstar"+target, "admin", password, ""))
	}

	w := call("/api/v1/nodes/node-a/token")
	if w.Code != http.StatusOK {
		t.Fatalf("node token = %d %s", w.Code, w.Body.String())
	}
	got := schema.ListToken{}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Name != token.Name || strings.Join(got.Scopes, ",") != strings.Join(token.Scopes, ",") {
		t.Fatalf("token = %+v", got)
	}
	request := nextCapturedRequest(t, captured)
	if request.Method != http.MethodGet || request.Path != "/api/v1/token/self" {
		t.Fatalf("forwarded request = %s %s", request.Method, request.Path)
	}

	// A legacy Basic node has no service token to introspect.
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-old", URL: "https://10.0.0.9:10010",
		AuthType: schema.NodeAuthLegacyBasic, Username: "admin", Password: "secret",
	})
	w = call("/api/v1/nodes/node-old/token")
	if w.Code != http.StatusConflict ||
		decodeError(t, w.Body.String()).Error.Code != "no_service_token" {
		t.Fatalf("legacy node token = %d %s", w.Code, w.Body.String())
	}

	injectNode(t, cluster, schema.ClusterNode{Name: "node-dead", URL: deadNodeURL(t), Token: "tok"})
	w = call("/api/v1/nodes/node-dead/token")
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("dead node token = %d %s", w.Code, w.Body.String())
	}
	w = call("/api/v1/nodes/missing/token")
	if w.Code != http.StatusNotFound ||
		decodeError(t, w.Body.String()).Error.Code != "node_not_found" {
		t.Fatalf("unknown node token = %d %s", w.Code, w.Body.String())
	}
}

func TestNodeAdminScopeRequiredAndRotation(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	router := federationRouter()
	server, calls := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/token/self": func(w http.ResponseWriter, r *http.Request) {
			scopes := []string{"node:instances:rw"}
			if r.Header.Get("Authorization") == "Bearer node-admin" {
				scopes = []string{"admin"}
			}
			jsonReply(schema.ListToken{User: "admin", Scopes: scopes})(w, r)
		},
		"GET /api/v1/node/identity": jsonReply(schema.NodeIdentity{NodeID: "test"}),
	})
	node := injectNode(t, cluster, schema.ClusterNode{Name: "node", URL: server.URL, Token: "node-admin"})
	path := "/api/v1/node/identity"
	if err := nodeGetJSON(node, path, &schema.NodeIdentity{}); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{nodeTokenSelfPath, path} {
		if got := nextCapturedRequest(t, calls); got.Path != want || got.Auth != "Bearer node-admin" {
			t.Fatalf("admin request = %+v", got)
		}
	}
	node.Token = "restricted"
	injectNode(t, cluster, node)
	if err := nodeGetJSON(node, path, &schema.NodeIdentity{}); err == nil || asProbeError(err).code != "node_auth" {
		t.Fatalf("restricted node token = %v", err)
	}
	w := serveAPI(router, basicRequest("GET", "/api/v1/nodes/node/proxy"+path, "admin", password, ""))
	if w.Code != http.StatusBadGateway || decodeError(t, w.Body.String()).Error.Code != "node_auth" {
		t.Fatalf("proxy with restricted token = %d %s", w.Code, w.Body.String())
	}
	for i := 0; i < 2; i++ {
		if got := nextCapturedRequest(t, calls); got.Path != nodeTokenSelfPath || got.Auth != "Bearer restricted" {
			t.Fatalf("unexpected management call: %+v", got)
		}
	}
	expectNoCapturedRequest(t, calls)
}
