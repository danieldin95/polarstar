package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/metrics"
	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestClusterDashboard(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	defs := clusterEnvironmentDefinitionFixture(t)
	if err := defs.Add(schema.ClusterEnvironmentDefinition{Name: "app", ID: "id", Owner: "bob"}); err != nil {
		t.Fatal(err)
	}
	store, _, _, _ := clusterEnvironmentFixture(t)
	run := environmentTestRecord()
	run.Environment, run.EnvID, run.EnvRevision = "app", "id", 1
	if err := store.Add(run); err != nil {
		t.Fatal(err)
	}
	old := localNodeEnabled
	SetLocalNodeEnabled(false)
	t.Cleanup(func() { SetLocalNodeEnabled(old) })
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	adminToken := createTokenAsAdmin(t, router, password, `{"name":"monitor","scopes":["admin"]}`).Token
	token := createTokenAsAdmin(t, router, password, `{"name":"owner","user":"bob","scopes":["env:rw"]}`).Token

	// Hold the node inventory open until both the cold and warm requests
	// have returned. A synchronous inventory read would hit the node timeout.
	release := make(chan struct{}, 2)
	var inventories, batches atomic.Int32
	node := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/node/instances":
			inventories.Add(1)
			select {
			case <-release:
			case <-r.Context().Done():
				t.Error("dashboard waited for inventory")
				return
			}
			items := make([]schema.Instance, 1001)
			items[0] = schema.Instance{UUID: "other", Name: "private", State: "running", Owner: "bob", Public: true}
			items[1000] = schema.Instance{UUID: "uuid-1", Name: "lab-worker", Labels: map[string]string{EnvironmentLabel: "lab-worker"}, State: "running"}
			writeTestJSON(t, w, schema.ListInstance{Items: items})
		case "/api/instance/usage":
			batches.Add(1)
			writeTestJSON(t, w, guestUsageList{At: 123, Items: []metrics.GuestUsage{
				{UUID: "uuid-1", Name: "lab-worker", State: "running", CPU: 23.5},
				{UUID: "other", Name: "replacement", State: "running", CPU: 71},
			}})
		case "/api/v1/node/facts":
			if r.URL.Query().Get("include") != "catalog" {
				t.Error("missing catalog facts")
			}
			writeTestJSON(t, w, schema.NodeFacts{CPU: schema.NodeCPU{Cores: 8}, Catalog: &schema.NodeCatalog{
				Images: []string{"private"}, Templates: []string{"private"},
			}})
		case "/api/v1/node/networks", "/api/v1/node/datastores":
			_, _ = w.Write([]byte(`{"items":[{"name":"private","state":"active","public":true,"owner":"bob"}]}`))
		default:
			t.Errorf("unexpected remote read %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer node.Close()
	defer close(release)
	defer dashboard.invalidate("a")
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: node.URL})
	injectNode(t, cluster, schema.ClusterNode{Name: "disabled", URL: node.URL, Disabled: true})
	const path = "/api/v1/cluster/dashboard"
	read := func(req *http.Request) dashboardView {
		t.Helper()
		start := time.Now()
		resp := serveAPI(router, req)
		var view dashboardView
		if resp.Code != 200 || resp.Header().Get("Cache-Control") != "no-store" ||
			json.Unmarshal(resp.Body.Bytes(), &view) != nil {
			t.Fatalf("dashboard response %d after %v", resp.Code, time.Since(start))
		}
		return view
	}
	admin := func(query string) dashboardView {
		return read(bearerTokenRequest("GET", path+query, adminToken, ""))
	}
	wait := func() dashboardView {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if result := admin(""); !result.Metadata.Refreshing {
				return result
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("dashboard refresh did not finish")
		return dashboardView{}
	}
	cold := admin("")
	if !cold.Metadata.Refreshing || !cold.Metadata.Partial["instances"] || cold.Metadata.CapturedAt != "" || len(cold.Instances) != 0 {
		t.Fatalf("cold dashboard: %+v", cold.Metadata)
	}
	release <- struct{}{}
	view := wait()
	if len(view.Metadata.Partial) != 0 || view.Metadata.CapturedAt == "" || len(view.Nodes) != 2 || view.Nodes[0].CPU.Cores != 8 ||
		len(view.Instances) != 1001 || view.Instances[0].Usage != nil || view.Images != 1 || view.Templates != 1 ||
		view.ActiveNetworks != 1 || len(view.Datastores) != 1 || view.Deployments["running"] != 1 {
		t.Fatalf("incomplete snapshot: %+v, %d guests, deployments %v", view.Metadata, len(view.Instances), view.Deployments)
	}
	if err := owners.Set("a", "uuid-1", "lab-worker", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	bob := func() dashboardView { return read(basicRequest("GET", path, "bob", "bob-secret", "")) }
	own := bob()
	if len(own.Instances) != 1 || own.Instances[0].Usage == nil || own.Instances[0].Usage.CPU != 23.5 || own.Instances[0].Usage.At != 123 ||
		own.Images+own.Templates+own.Networks+len(own.Datastores) != 0 {
		t.Fatalf("incorrect filtered snapshot: %d guests, %d networks", len(own.Instances), own.Networks)
	}
	scoped := read(bearerTokenRequest("GET", path, token, ""))
	if len(scoped.Instances) != 1 || scoped.Deployments["running"] != 1 || scoped.AttachedDeployments != 1 || scoped.Environments != 1 {
		t.Fatal("env:rw includes access to the owner's guests and deployments")
	}
	catalog := createTokenAsAdmin(t, router, password, `{"name":"catalog","user":"bob","scopes":["catalog:rw"]}`).Token
	limited := read(bearerTokenRequest("GET", path, catalog, ""))
	if len(limited.Instances) != 0 || limited.Deployments != nil {
		t.Fatal("catalog scope exposed guests or deployments")
	}
	if err := owners.Set("a", "uuid-1", "lab-worker", "alice", "admin"); err != nil {
		t.Fatal(err)
	}
	if len(bob().Instances) != 0 {
		t.Fatal("cached guest still visible after reassignment")
	}
	dashboard.mu.Lock()
	dashboard.entries["a"].started = time.Now().Add(-3 * time.Second)
	dashboard.mu.Unlock()
	for i := 0; i < 3; i++ {
		warm := admin("?refresh=1")
		if !warm.Metadata.Refreshing || len(warm.Instances) != 1001 {
			t.Fatal("refresh dropped the warm snapshot")
		}
	}
	release <- struct{}{}
	wait()
	if inventories.Load() != 2 || batches.Load() != 2 {
		t.Fatalf("expected one inventory and batch per refresh, got %d and %d", inventories.Load(), batches.Load())
	}
}

func TestDashboardSampleLifetime(t *testing.T) {
	meta := &dashboardMeta{Partial: map[string]bool{}}
	var sample dashboardSample[int]
	sample.update(42, nil)
	at := sample.at
	sample.update(0, errors.New("timeout"))
	if sample.read(meta, "instances") != 42 || !meta.Stale || meta.Partial["instances"] || sample.at != at {
		t.Fatal("timeout replaced or re-dated the previous reading")
	}
	sample.at = time.Now().Add(-dashboardMaxAge - time.Second)
	if sample.read(meta, "instances") != 0 || !meta.Partial["instances"] {
		t.Fatal("expired sample still served")
	}
	sample.update(42, nil)
	sample.update(0, &probeError{code: "node_auth"})
	if sample.read(meta, "instances") != 0 {
		t.Fatal("retained data after the node denied access")
	}
}
