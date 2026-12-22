package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestClusterPerNodeInsecureTLS(t *testing.T) {
	SetClusterTLS("", false)
	t.Cleanup(func() { SetClusterTLS("", false) })
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case nodeTokenSelfPath:
			writeTestJSON(t, w, schema.ListToken{Scopes: []string{"admin"}})
		case "/api/v1/node/identity":
			writeTestJSON(t, w, schema.NodeIdentity{NodeID: "nid-tls", Capabilities: []string{"identity", "facts"}})
		case "/api/v1/node/facts":
			writeTestJSON(t, w, schema.NodeFacts{Schema: "lightstar.node-facts/1"})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)

	cluster := clusterApiFixture(t)
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-insecure", URL: server.URL, Token: "tok", Insecure: true,
		Status: schema.NodeStatus{State: schema.NodeStateUnknown},
	})
	node, err := refreshNode("node-insecure")
	if err != nil {
		t.Fatalf("insecure probe: %v", err)
	}
	if node.Status.State != schema.NodeStateReady || node.NodeID != "nid-tls" {
		t.Fatalf("insecure probe result = %+v", node)
	}

	// The same self-signed certificate must fail when the node is verified.
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-secure", URL: server.URL, Token: "tok",
		Status: schema.NodeStatus{State: schema.NodeStateUnknown},
	})
	node, err = refreshNode("node-secure")
	if err != nil {
		t.Fatalf("secure probe: %v", err)
	}
	if node.Status.State == schema.NodeStateReady {
		t.Fatalf("untrusted certificate was accepted: %+v", node.Status)
	}
}

func TestClusterLegacyCredentialsRequireUpgrade(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	router := federationRouter()
	server, calls := fakeFederationNode(t, nil)
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-legacy", URL: server.URL,
		AuthType: schema.NodeAuthLegacyBasic, Username: "admin", Password: "pw",
	})
	node, err := refreshNode("node-legacy")
	if err != nil || node.Status.State != schema.NodeStateLegacy || !strings.Contains(node.Status.Message, "admin token") {
		t.Fatalf("legacy status = %+v, %v", node.Status, err)
	}
	for _, method := range []string{"GET", "POST"} {
		w := serveAPI(router, basicRequest(method,
			"http://lightstar/api/v1/nodes/node-legacy/proxy/api/instance/uuid-1", "admin", password, ""))
		if w.Code != http.StatusBadGateway || decodeError(t, w.Body.String()).Error.Code != "node_auth" {
			t.Fatalf("legacy proxy %s = %d %s", method, w.Code, w.Body.String())
		}
	}
	expectNoCapturedRequest(t, calls)
	// Password never appears in API responses.
	w := serveAPI(router, basicRequest("GET", "http://lightstar/api/v1/nodes/node-legacy", "admin", password, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("legacy get = %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), `"password":"pw"`) || strings.Contains(w.Body.String(), `"token"`) {
		t.Fatalf("node response leaked a credential: %s", w.Body.String())
	}
}

func TestClusterLifecycleAPI(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	router := federationRouter()
	server := fakeNodeServer(t,
		schema.NodeIdentity{NodeID: "nid-a", Capabilities: []string{"identity", "facts"}},
		schema.NodeFacts{Schema: "lightstar.node-facts/1"},
		schema.ListInstance{})
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: server.URL, Token: "tok",
		Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	if _, err := refreshNode("node-a"); err != nil {
		t.Fatalf("probe: %v", err)
	}
	call := func(method, target, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, "http://lightstar"+target, "admin", password, body))
	}
	state := func(w *httptest.ResponseRecorder) string {
		t.Helper()
		if w.Code != http.StatusOK {
			t.Fatalf("lifecycle = %d %s", w.Code, w.Body.String())
		}
		var node schema.ClusterNode
		if err := json.Unmarshal(w.Body.Bytes(), &node); err != nil {
			t.Fatalf("decode node: %v", err)
		}
		return node.Status.State
	}

	if got := state(call("POST", "/api/v1/nodes/node-a/drain", "")); got != schema.NodeStateDraining {
		t.Fatalf("drain state = %q", got)
	}
	if got := state(call("POST", "/api/v1/nodes/node-a/maintenance", `{"enabled":true}`)); got != schema.NodeStateMaintenance {
		t.Fatalf("maintenance state = %q", got)
	}
	// Resource writes are rejected while in maintenance.
	w := call("POST", "/api/v1/cluster/instances/uuid-1/action?node=node-a", `{"action":"start"}`)
	if w.Code != http.StatusConflict || decodeError(t, w.Body.String()).Error.Code != "node_maintenance" {
		t.Fatalf("maintenance write = %d %s", w.Code, w.Body.String())
	}
	if got := state(call("POST", "/api/v1/nodes/node-a/quarantine", "")); got != schema.NodeStateQuarantined {
		t.Fatalf("quarantine state = %q", got)
	}
	w = call("GET", "/api/v1/cluster/instances?nodes=node-a", "")
	if w.Code != http.StatusOK {
		t.Fatalf("quarantined aggregate = %d %s", w.Code, w.Body.String())
	}
	var list schema.ListClusterInstance
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil {
		t.Fatalf("decode aggregate: %v", err)
	}
	if len(list.Errors) != 1 || list.Errors[0].Code != "node_quarantined" {
		t.Fatalf("quarantined aggregate errors = %+v", list.Errors)
	}
	if got := state(call("POST", "/api/v1/nodes/node-a/release", "")); got != schema.NodeStateMaintenance {
		t.Fatalf("release state = %q", got)
	}
	if got := state(call("POST", "/api/v1/nodes/node-a/maintenance", `{"enabled":false}`)); got != schema.NodeStateDraining {
		t.Fatalf("maintenance exit state = %q", got)
	}
	if got := state(call("POST", "/api/v1/nodes/node-a/undrain", "")); got != schema.NodeStateReady {
		t.Fatalf("undrain state = %q", got)
	}
}

func TestClusterPatchInsecureAndCapacityMerge(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	router := federationRouter()
	server := fakeNodeServer(t,
		schema.NodeIdentity{NodeID: "nid-a"},
		schema.NodeFacts{Schema: "lightstar.node-facts/1"},
		schema.ListInstance{})
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: server.URL, Token: "tok",
		Capacity: schema.NodeCapacity{CPU: 4, MemMiB: 1024, DiskGiB: 20},
		Status:   schema.NodeStatus{State: schema.NodeStateReady},
	})
	w := serveAPI(router, basicRequest("PATCH", "http://lightstar/api/v1/nodes/node-a", "admin", password,
		`{"insecure":true,"capacity":{"cpu":8}}`))
	if w.Code != http.StatusOK {
		t.Fatalf("patch = %d %s", w.Code, w.Body.String())
	}
	var node schema.ClusterNode
	if err := json.Unmarshal(w.Body.Bytes(), &node); err != nil {
		t.Fatalf("decode patched node: %v", err)
	}
	if !node.Insecure || node.Capacity.CPU != 8 || node.Capacity.MemMiB != 1024 || node.Capacity.DiskGiB != 20 {
		t.Fatalf("patched node = %+v", node)
	}
	w = serveAPI(router, basicRequest("PATCH", "http://lightstar/api/v1/nodes/node-a", "admin", password,
		`{"insecure":false}`))
	if w.Code != http.StatusOK {
		t.Fatalf("patch insecure=false = %d %s", w.Code, w.Body.String())
	}
	var cleared schema.ClusterNode
	if err := json.Unmarshal(w.Body.Bytes(), &cleared); err != nil {
		t.Fatalf("decode node: %v", err)
	}
	if cleared.Insecure {
		t.Fatal("insecure was not cleared")
	}
	if cleared.Capacity.CPU != 8 || cleared.Capacity.MemMiB != 1024 {
		t.Fatalf("capacity lost on insecure-only patch: %+v", cleared.Capacity)
	}
}

func TestClusterManagerScopes(t *testing.T) {
	password := v1Fixture(t)
	clusterApiFixture(t)
	router := federationRouter()

	_, readToken, err := service.SERVICE.Tokens.Create("cluster-reader", "admin",
		[]string{service.ScopeClusterR}, time.Time{})
	if err != nil {
		t.Fatalf("create read token: %v", err)
	}
	_, writeToken, err := service.SERVICE.Tokens.Create("cluster-writer", "admin",
		[]string{service.ScopeClusterRW}, time.Time{})
	if err != nil {
		t.Fatalf("create write token: %v", err)
	}

	w := serveAPI(router, bearerRequest("GET", "http://lightstar/api/v1/nodes", readToken))
	if w.Code != http.StatusOK {
		t.Fatalf("cluster:r read = %d %s", w.Code, w.Body.String())
	}
	w = serveAPI(router, bearerRequest("POST", "http://lightstar/api/v1/nodes", readToken))
	if w.Code != http.StatusForbidden {
		t.Fatalf("cluster:r write = %d %s", w.Code, w.Body.String())
	}
	w = serveAPI(router, bearerRequest("POST", "http://lightstar/api/v1/nodes", writeToken))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("cluster:rw write = %d %s", w.Code, w.Body.String())
	}
	// An unrelated token still cannot use the manager API.
	_, otherToken, err := service.SERVICE.Tokens.Create("instance-only", "admin",
		[]string{service.ScopeInstanceR}, time.Time{})
	if err != nil {
		t.Fatalf("create other token: %v", err)
	}
	w = serveAPI(router, bearerRequest("GET", "http://lightstar/api/v1/nodes", otherToken))
	if w.Code != http.StatusForbidden {
		t.Fatalf("unrelated token read = %d %s", w.Code, w.Body.String())
	}
	_ = password
}

func TestClusterFactsManagerMetadata(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	router := federationRouter()
	collected := time.Now().Add(-1500 * time.Millisecond).Format(time.RFC3339)
	server, captured := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/facts": func(w http.ResponseWriter, r *http.Request) {
			writeTestJSON(t, w, schema.NodeFacts{
				Schema:      "lightstar.node-facts/1",
				CollectedAt: collected,
				CPU:         schema.NodeCPU{Arch: "x86_64", Model: "Xeon", Threads: 16, UtilPercent: 21.5, UtilSampledAt: collected},
			})
		},
	})
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: server.URL, Token: "tok",
		Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	w := serveAPI(router, basicRequest("GET",
		"http://lightstar/api/v1/nodes/node-a/facts?include=network,catalog&fresh=true", "admin", password, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("facts = %d %s", w.Code, w.Body.String())
	}
	var facts schema.NodeFacts
	if err := json.Unmarshal(w.Body.Bytes(), &facts); err != nil {
		t.Fatalf("decode facts: %v", err)
	}
	if facts.Transport != "http" || facts.FetchedAt == "" || facts.AgeMs < 1000 {
		t.Fatalf("facts metadata = %+v", facts)
	}
	if facts.CPU.Arch != "x86_64" || facts.CPU.Model != "Xeon" || facts.CPU.Threads != 16 {
		t.Fatalf("facts details = %+v", facts.CPU)
	}
	if facts.CPU.UtilPercent != 21.5 || facts.CPU.UtilSampledAt != collected {
		t.Fatalf("facts CPU sample = %+v", facts.CPU)
	}
	request := nextCapturedRequest(t, captured)
	if !strings.Contains(request.RawQuery, "include=network%2Ccatalog") || !strings.Contains(request.RawQuery, "fresh=true") {
		t.Fatalf("facts query = %q", request.RawQuery)
	}
}
