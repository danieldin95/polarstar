package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/janitor"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func waitClusterEnvironmentReady(t *testing.T, store interface {
	Get(string) (schema.ClusterEnvironmentRecord, bool)
}, name string) schema.ClusterEnvironmentRecord {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		record, ok := store.Get(name)
		if ok && record.State == "ready" {
			return record
		}
		if time.Now().After(deadline) {
			t.Fatalf("environment did not become ready: %+v", record)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestClusterEnvironmentTTL(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	store, nodeServer, _, deleted := clusterEnvironmentFixture(t)
	router := federationRouter()
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: nodeServer.URL, Token: "tok",
		Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	call := func(method, target, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, "http://lightstar"+target, "admin", password, body))
	}

	body := `{"name":"env-ttl","node":"node-a","template":"ubuntu","project":{"url":"git@example.com:acme/app.git"},"ttl":"30m"}`
	if w := call("POST", "/api/v1/cluster/environments", body); w.Code != http.StatusAccepted {
		t.Fatalf("create = %d %s", w.Code, w.Body.String())
	}
	record := waitClusterEnvironmentReady(t, store, "env-ttl")
	expires, err := time.Parse(time.RFC3339, record.ExpiresAt)
	if err != nil || expires.Before(time.Now().Add(25*time.Minute)) {
		t.Fatalf("expiresAt = %q (%v)", record.ExpiresAt, err)
	}

	// The detail carries the manager-owned expiry.
	w := call("GET", "/api/v1/cluster/environments/env-ttl", "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"expiresAt"`) {
		t.Fatalf("detail = %d %s", w.Code, w.Body.String())
	}

	stale := clusterEnvironmentJanitorItems()[0]
	// Renewal replaces the record's expiry.
	w = call("POST", "/api/v1/cluster/environments/env-ttl/renew", `{"ttl":"3h"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("renew = %d %s", w.Code, w.Body.String())
	}
	if err := stopExpiredClusterEnvironment(stale); err != janitor.ErrSkipped {
		t.Fatal(err)
	}
	if w := call("POST", "/api/v1/cluster/environments/env-ttl/renew", `{"ttl":"1h"}`); w.Code != 422 {
		t.Fatalf("shorter renewal: %d", w.Code)
	}
	if w := call("POST", "/api/v1/cluster/environments/env-ttl/renew", `{"expiresAt":"2099-12-31T00:00:00Z"}`); w.Code != 422 {
		t.Fatalf("oversized renewal: %d", w.Code)
	}
	renewed, _ := store.Get("env-ttl")
	expires, err = time.Parse(time.RFC3339, renewed.ExpiresAt)
	if err != nil || expires.Before(time.Now().Add(150*time.Minute)) {
		t.Fatalf("renewed expiresAt = %q (%v)", renewed.ExpiresAt, err)
	}
	if w = call("POST", "/api/v1/cluster/environments/env-ttl/renew", `{}`); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("empty renew = %d %s", w.Code, w.Body.String())
	}

	// A malformed ttl is rejected before the environment record is created.
	w = call("POST", "/api/v1/cluster/environments",
		`{"name":"env-bad","node":"node-a","template":"ubuntu","project":{"url":"git@example.com:acme/app.git"},"ttl":"soon"}`)
	if w.Code != http.StatusUnprocessableEntity ||
		decodeError(t, w.Body.String()).Error.Code != "invalid_ttl" {
		t.Fatalf("invalid ttl = %d %s", w.Code, w.Body.String())
	}

	// A shutdown request alone is not confirmation. Simulate the guest
	// progressing through shutdown while retaining its identity and owner.
	oldHistory := service.Manager.History
	service.Manager.History = &service.History{}
	defer func() { service.Manager.History = oldHistory }()
	var stops atomic.Int32
	var state atomic.Value
	state.Store("running")
	power := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/v1/instance/uuid-env-ttl":
			writeTestJSON(t, w, schema.Instance{UUID: "uuid-env-ttl", Name: "env-ttl",
				Labels: map[string]string{EnvironmentLabel: "env-ttl"}, State: state.Load().(string)})
		case "POST /api/v1/node/instances/uuid-env-ttl/action":
			var body map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body["action"] != "shutdown" {
				t.Errorf("unexpected action: %v (%v)", body, err)
			}
			stops.Add(1)
			state.Store("shutdown")
			writeTestJSON(t, w, map[string]string{"message": "accepted"})
		default:
			t.Errorf("unexpected expiry request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer power.Close()
	node := injectNode(t, cluster, schema.ClusterNode{Name: "node-a", URL: power.URL, Token: "tok", Status: schema.NodeStatus{State: schema.NodeStateReady}})
	if err := store.Update("env-ttl", func(rec *schema.ClusterEnvironmentRecord) {
		rec.ExpiresAt = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		result := sweepExpiredClusterEnvironments(time.Now())
		if len(result.Failed) != 0 || len(result.Reclaimed) != 0 || stops.Load() != 1 {
			t.Fatalf("pending shutdown: %+v stops=%d", result, stops.Load())
		}
	}
	state.Store("shutoff")
	result := sweepExpiredClusterEnvironments(time.Now())
	if len(result.Reclaimed) != 1 || result.Reclaimed[0].Name != "env-ttl" || len(result.Failed) != 0 {
		t.Fatalf("sweep = %+v", result)
	}
	rows, total := service.Manager.History.Query(service.HistoryFilter{Action: "environment.expiry.shutdown", Limit: -1})
	if total != 2 || rows[0].Status != 200 || rows[0].Target != "env-ttl" || rows[1].Node != "node-a" || rows[1].Status != 202 || !strings.Contains(rows[1].Result, "uuid-env-ttl") {
		t.Fatalf("expiry audit = %+v", rows)
	}
	retained, ok := store.Get("env-ttl")
	if !ok || !retained.ExpiryStopped || retained.State != "ready" || retained.Members[0].Instance != "uuid-env-ttl" ||
		atomic.LoadInt32(deleted) != 0 || len(clusterEnvironmentJanitorItems()) != 0 || stops.Load() != 1 {
		t.Fatalf("expired deployment: %+v", retained)
	}
	if entry, ok := owners.GetResource(clusterResourceInstance, "node-a", "uuid-env-ttl"); !ok || entry.Owner != record.Owner {
		t.Fatalf("owner after expiry: %+v", entry)
	}
	if w = call("POST", "/api/v1/cluster/environments/env-ttl/renew", `{"ttl":"1h"}`); w.Code != 200 || len(clusterEnvironmentJanitorItems()) != 1 {
		t.Fatalf("renew after shutdown = %d %s", w.Code, w.Body.String())
	}
	node.URL = nodeServer.URL
	injectNode(t, cluster, node)
	if w = call("DELETE", "/api/v1/cluster/environments/env-ttl", ""); w.Code != 200 || atomic.LoadInt32(deleted) != 1 {
		t.Fatalf("manual delete = %d %s", w.Code, w.Body.String())
	}
}

func TestClusterEnvironmentTTLMemberRetry(t *testing.T) {
	v1Fixture(t)
	cluster := clusterApiFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	record := environmentTestRecord()
	record.ExpiresAt = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	record.SharedNetwork = "retained"
	record.State = "degraded"
	record.Members = append(record.Members, schema.ClusterEnvironmentMember{
		Name: "gone", Node: "b", Owner: "bob", Instance: "uuid-gone", InstanceName: "lab-gone", State: "deleted",
	})
	record.Members = append(record.Members, schema.ClusterEnvironmentMember{
		Name: "db", Node: "b", Owner: "bob", Instance: "uuid-2", InstanceName: "lab-db", State: "ready",
	})
	if err := store.Add(record); err != nil {
		t.Fatal(err)
	}
	var retry, stopped atomic.Bool
	server := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/v1/instance/uuid-1":
			label := "replacement"
			if retry.Load() {
				label = "lab-worker"
			}
			writeTestJSON(t, w, schema.Instance{UUID: "uuid-1", Name: "lab-worker", Labels: map[string]string{EnvironmentLabel: label}, State: "shutoff"})
		case "GET /api/v1/instance/uuid-2":
			state := "running"
			if stopped.Load() {
				state = "shutoff"
			}
			writeTestJSON(t, w, schema.Instance{UUID: "uuid-2", Name: "lab-db", Labels: map[string]string{EnvironmentLabel: "lab-db"}, State: state})
		case "POST /api/v1/node/instances/uuid-2/action":
			if stopped.Swap(true) {
				t.Error("repeated shutdown")
			}
			writeTestJSON(t, w, map[string]string{"message": "accepted"})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	for _, name := range []string{"a", "b"} {
		injectNode(t, cluster, schema.ClusterNode{Name: name, URL: server.URL, Status: schema.NodeStatus{State: schema.NodeStateReady}})
	}
	if !deploymentOps.try(record.Name) {
		t.Fatal("failed to simulate concurrent renewal")
	}
	busy := sweepExpiredClusterEnvironments(time.Now())
	deploymentOps.release(record.Name)
	if len(busy.Reclaimed) != 0 || len(busy.Failed) != 0 || stopped.Load() {
		t.Fatalf("busy deployment should be skipped: %+v", busy)
	}
	if got := sweepExpiredClusterEnvironments(time.Now()); len(got.Failed) != 1 || !stopped.Load() {
		t.Fatalf("unverified guest should not block the other member: %+v", got)
	}
	retry.Store(true)
	if got := sweepExpiredClusterEnvironments(time.Now()); len(got.Reclaimed) != 1 {
		t.Fatalf("retry: %+v", got)
	}
	if retained, ok := store.Get("lab"); !ok || retained.SharedNetwork != "retained" || len(retained.Members) != 3 {
		t.Fatalf("lost deployment: %+v", retained)
	}
}

func TestClusterEnvironmentTTLValidation(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	store, nodeServer, _, _ := clusterEnvironmentFixture(t)
	router := federationRouter()
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: nodeServer.URL, Token: "tok",
		Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	// Default leases last 365 days. Reject malformed and oversized requests.
	cases := []struct {
		ttl  string
		code string
	}{
		{"366d", "invalid_ttl"}, {"8761h", "invalid_ttl"}, {"soon", "invalid_ttl"},
		{"-1h", "invalid_ttl"},
	}
	for _, c := range cases {
		body := `{"name":"env-bad","node":"node-a","template":"ubuntu","project":{"url":"git@example.com:acme/app.git"},"ttl":"` + c.ttl + `"}`
		w := serveAPI(router, basicRequest("POST", "http://lightstar/api/v1/cluster/environments", "admin", password, body))
		if w.Code != http.StatusUnprocessableEntity {
			t.Fatalf("ttl %q = %d %s", c.ttl, w.Code, w.Body.String())
		}
		var decoded struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &decoded)
		if decoded.Error.Code != c.code {
			t.Fatalf("ttl %q code = %q, want %q", c.ttl, decoded.Error.Code, c.code)
		}
	}
	if _, ok := store.Get("env-bad"); ok {
		t.Fatal("an invalid ttl still created a record")
	}
}
