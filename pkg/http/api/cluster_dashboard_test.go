package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/metrics"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/testrun"
)

func TestDashboardCatalogSummary(t *testing.T) {
	var summary dashboardCatalogSummary
	seen := make(map[string]bool)
	visible := func(name string) bool { return name != "private" }
	total := summary.addNode([]string{"a", "b", "private"}, seen, visible)
	total += summary.addNode([]string{"b"}, seen, visible)
	total += summary.addNode([]string{"private"}, seen, visible)
	if total != 3 || summary.Names != 2 || summary.Nodes != 2 {
		t.Fatalf("visible registrations=%d, summary=%+v", total, summary)
	}
}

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
	run.ExpiresAt = time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)
	if err := store.Add(run); err != nil {
		t.Fatal(err)
	}
	private := environmentTestRecord()
	private.Name, private.Owner, private.Environment, private.EnvRevision = "private-lab", "alice", "private", 1
	private.Members = nil
	private.ExpiresAt, private.ExpiryStopped = time.Now().Add(-time.Hour).UTC().Format(time.RFC3339), true
	if err := store.Add(private); err != nil {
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
			if r.URL.Query().Get("view") != "dashboard" {
				t.Errorf("missing dashboard inventory view")
			}
			writeTestJSON(t, w, dashboardInventory{ListInstance: schema.ListInstance{Items: items},
				Automation: map[string]automationResult{"uuid-1": {State: "error", Stage: "clone", At: time.Now().UTC()}}})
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
	if len(cold.ExpiryWarnings) != 2 || cold.ExpiryWarnings[0].Deployment != private.Name ||
		cold.ExpiryWarnings[0].Level != "expired" || cold.ExpiryWarnings[1].Level != "critical" {
		t.Fatalf("expiry warnings independent of node inventory: %+v", cold.ExpiryWarnings)
	}
	release <- struct{}{}
	view := wait()
	if view.TemplateSummary != (dashboardCatalogSummary{Names: 1, Nodes: 1}) || view.ImageSummary != view.TemplateSummary {
		t.Fatalf("incorrect catalog summaries: %+v %+v", view.TemplateSummary, view.ImageSummary)
	}
	if len(view.Metadata.Partial) != 0 || view.Metadata.CapturedAt == "" || len(view.Nodes) != 2 || view.Nodes[0].CPU.Cores != 8 ||
		len(view.Instances) != 1001 || view.Instances[0].Usage != nil || view.Images != 1 || view.Templates != 1 ||
		view.ActiveNetworks != 1 || len(view.Datastores) != 1 || view.Deployments["running"] != 1 {
		t.Fatalf("incomplete snapshot: %+v, %d guests, deployments %v", view.Metadata, len(view.Instances), view.Deployments)
	}
	if len(view.AutomationFailures) != 1 || view.AutomationFailures[0].Deployment != "lab" || view.AutomationFailures[0].Stage != "clone" {
		t.Fatalf("missing automation result on running deployment: %+v", view.AutomationFailures)
	}
	if err := owners.Set("a", "uuid-1", "lab-worker", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	bob := func() dashboardView { return read(basicRequest("GET", path, "bob", "bob-secret", "")) }
	own := bob()
	if own.TemplateSummary != (dashboardCatalogSummary{}) || own.ImageSummary != (dashboardCatalogSummary{}) {
		t.Fatal("private catalog counts exposed to guest")
	}
	if len(own.Instances) != 1 || own.Instances[0].Usage == nil || own.Instances[0].Usage.CPU != 23.5 || own.Instances[0].Usage.At != 123 ||
		own.Images+own.Templates+own.Networks+len(own.Datastores) != 0 {
		t.Fatalf("incorrect filtered snapshot: %d guests, %d networks", len(own.Instances), own.Networks)
	}
	scoped := read(bearerTokenRequest("GET", path, token, ""))
	if len(scoped.AutomationFailures) != 1 || len(scoped.Instances) != 1 || scoped.Deployments["running"] != 1 || scoped.AttachedDeployments != 1 || scoped.Environments != 1 {
		t.Fatal("env:rw includes access to the owner's guests and deployments")
	}
	if len(scoped.ExpiryWarnings) != 1 || scoped.ExpiryWarnings[0].Deployment != run.Name ||
		scoped.ExpiryWarnings[0].Owner != "bob" || scoped.ExpiryWarnings[0].Environment != run.Environment {
		t.Fatalf("owner expiry warnings: %+v", scoped.ExpiryWarnings)
	}
	checkMenu := func(want int) {
		t.Helper()
		w := serveAPI(router, bearerTokenRequest("GET", "/api/v1/cluster/envs", token, ""))
		var list schema.ListClusterEnvironmentDefinition
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &list) != nil || list.ExpiryWarningCount != want {
			t.Fatalf("menu warning count: want %d, got %s", want, w.Body.String())
		}
	}
	checkMenu(1)
	if err := store.Update(run.Name, func(rec *schema.ClusterEnvironmentRecord) {
		rec.ExpiresAt = time.Now().Add(8 * 24 * time.Hour).UTC().Format(time.RFC3339)
	}); err != nil {
		t.Fatal(err)
	}
	checkMenu(0)
	if len(bob().ExpiryWarnings) != 0 {
		t.Fatal("renewed deployment still warns")
	}
	catalog := createTokenAsAdmin(t, router, password, `{"name":"catalog","user":"bob","scopes":["catalog:rw"]}`).Token
	limited := read(bearerTokenRequest("GET", path, catalog, ""))
	if len(limited.ExpiryWarnings) != 0 || len(limited.AutomationFailures) != 0 || len(limited.Instances) != 0 || limited.Deployments != nil {
		t.Fatal("catalog scope exposed guests or deployments")
	}
	if err := owners.Set("a", "uuid-1", "lab-worker", "alice", "admin"); err != nil {
		t.Fatal(err)
	}
	if current := bob(); len(current.Instances) != 0 || len(current.AutomationFailures) != 0 {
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

func TestDashboardAutomationInventory(t *testing.T) {
	const start = "== star-bootstrap start 2026-12-23T09:00:00Z\n"
	const end = "== star-bootstrap stage=post-create state=done rc=0 at=2026-12-23T09:44:07Z\n== star-bootstrap end 2026-12-23T09:44:07Z\n"
	const failed = "automation_RESULT rc=2\r\n"
	const passed = "automation_RESULT rc=0\n"
	path := t.TempDir() + "/console.log"
	if err := os.WriteFile(path, []byte(start+"private transcript\n"+failed+end), 0600); err != nil {
		t.Fatal(err)
	}
	vm := schema.Instance{UUID: "vm", ConsoleLogPath: path, Labels: map[string]string{EnvironmentLabel: "lab-worker"}}
	view := collectDashboardInventory(schema.ListInstance{Items: []schema.Instance{vm}})
	got := view.Automation["vm"]
	if got.State != "failed" || got.Case == nil || *got.Case != 2 || got.Exit == nil || *got.Exit != 0 {
		t.Fatalf("case failure hidden by bootstrap success: %+v", got)
	}
	data, err := json.Marshal(view)
	if err != nil || bytes.Contains(data, []byte(path)) || bytes.Contains(data, []byte("private transcript")) {
		t.Fatal("inventory must contain only a summary")
	}
	const active = "== star-bootstrap stage=post-create state=running rc=0 at=2026-12-23T09:01:00Z\n"
	if err := os.WriteFile(path, []byte(start+active), 0600); err != nil {
		t.Fatal(err)
	}
	vm.State = "running"
	got = collectDashboardInventory(schema.ListInstance{Items: []schema.Instance{vm}}).Automation["vm"]
	if got.State != "running" || got.Stage != "post-create" || got.Exit != nil || got.Case != nil {
		t.Fatalf("invalid bootstrap progress: %+v", got)
	}
	vm.State = "shutoff"
	if len(collectDashboardInventory(schema.ListInstance{Items: []schema.Instance{vm}}).Automation) != 0 {
		t.Fatal("stopped guest still reports a running stage")
	}
	for _, tc := range []struct{ log, want string }{
		{failed + end, "failed"},
		{start + failed + end + start + passed + end, "passed"},
		{start + failed + end + start, ""},
		{start + failed + passed + end, ""},
		{start + end, ""},
		{start + "== star-bootstrap stage=clone state=failed rc=9 at=2026-12-23T09:44:07Z\n", "error"},
	} {
		if result, ok := consoleAutomationResult(tc.log); ok != (tc.want != "") || result.State != tc.want {
			t.Errorf("log %q: got %+v, want %q", tc.log, result, tc.want)
		}
	}
}

func TestDashboardFailureHistory(t *testing.T) {
	clusterOwnersFixture(t)
	store, err := testrun.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	rec := environmentTestRecord()
	rec.Public = true
	rec.Environment = "app"
	rec.CreatedAt = "2026-12-23T05:48:50Z"
	rec.Members = append(rec.Members, schema.ClusterEnvironmentMember{Name: "db", Owner: "bob", State: "ready", Node: "b", Instance: "uuid-2", InstanceName: "lab-db"})
	target := scheduleTarget(rec, rec.Members[0])
	now := time.Now().UTC()
	console := map[dashboardMember]automationResult{{"b", "uuid-2", "lab-db", "lab-db"}: {State: "error", At: now.Add(-time.Hour), Stage: "clone"}}
	record := func(state, trigger string) string {
		t.Helper()
		run, err := store.Manual(target, testrun.Actor{Name: "bob", TokenID: "private-token"}, now)
		if err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Minute)
		run.State, run.Trigger, run.Ended = state, trigger, now
		if err := store.Update(run, false); err != nil {
			t.Fatal(err)
		}
		return run.ID
	}
	owner := schema.User{Name: "bob", Type: "guest"}
	rows := func(u schema.User) []dashboardRun {
		failures, _ := dashboardAutomation(u, []schema.ClusterEnvironmentRecord{rec}, console, store)
		return failures
	}
	first := record("error", "manual")
	second := record("failed", "scheduled")
	third := record("failed", "manual")
	last := record("timeout", "manual")
	record("skipped", "scheduled")
	record("unknown", "manual")
	got := rows(owner)
	if len(got) != 5 || got[4].Member != "db" || got[2].Trigger != "scheduled" {
		t.Fatalf("failure history: %+v", got)
	}
	for i, id := range []string{last, third, second, first} {
		if got[i].RunID != id || !got[i].At.After(got[i+1].At) {
			t.Fatalf("failure %d: want %s, got %+v", i, id, got[i])
		}
	}
	for _, u := range []schema.User{{Name: "alice", Type: "guest"}, {Name: "bob", Type: "guest", Token: "read", Scopes: []string{"cluster:r"}}} {
		if len(rows(u)) != 0 {
			t.Fatal("shared status or read-only scope exposed failures")
		}
	}
	rec.CreatedAt = "2026-12-24T00:00:00Z"
	if got := rows(owner); len(got) != 1 || got[0].Member != "db" {
		t.Fatal("an earlier deployment shared its schedule history")
	}
	rec.CreatedAt = target.Created
	record("passed", "manual")
	if got := rows(owner); len(got) != 1 || got[0].Member != "db" {
		t.Fatal("pass did not clear the previous failure")
	}
	afterPass := record("timeout", "scheduled")
	if got := rows(owner); len(got) != 2 || got[0].State != "timeout" || got[0].RunID != afterPass {
		t.Fatal("missing timeout")
	}
	console[dashboardMember{"a", "uuid-1", "lab-worker", "lab-worker"}] = automationResult{State: "passed", At: now.Add(time.Minute)}
	if len(rows(owner)) != 1 {
		t.Fatal("later bootstrap pass did not clear timeout")
	}
}

func TestDashboardRunningAutomation(t *testing.T) {
	clusterOwnersFixture(t)
	store, err := testrun.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	rec := environmentTestRecord()
	rec.Public = true
	target := scheduleTarget(rec, rec.Members[0])
	owner := schema.User{Name: "bob", Type: "guest"}
	now := time.Now().UTC()
	key := dashboardMember{"a", "uuid-1", "lab-worker", "lab-worker"}
	console := map[dashboardMember]automationResult{key: {State: "running", At: now, Stage: "clone"}}
	rows := func(user schema.User) ([]dashboardRun, []dashboardRun) {
		return dashboardAutomation(user, []schema.ClusterEnvironmentRecord{rec}, console, store)
	}
	if failed, active := rows(owner); len(failed) != 0 || len(active) != 1 || active[0].Trigger != "automation" || active[0].Stage != "clone" {
		t.Fatalf("bootstrap in progress: %+v %+v", failed, active)
	}
	start := func(at time.Time) testrun.Run {
		t.Helper()
		r, err := store.Manual(target, testrun.Actor{Name: "bob"}, at)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	first := start(now.Add(time.Minute))
	first.State, first.Ended = "failed", now.Add(2*time.Minute)
	if err := store.Update(first, false); err != nil {
		t.Fatal(err)
	}
	if failed, active := rows(owner); len(failed) != 1 || len(active) != 0 {
		t.Fatal("stale console progress survived a completed run")
	}
	retry := start(now.Add(3 * time.Minute))
	retry.Stage, retry.Trigger = "post-create", "scheduled"
	if err := store.Update(retry, false); err != nil {
		t.Fatal(err)
	}
	if failed, active := rows(owner); len(failed) != 1 || failed[0].RunID != first.ID ||
		len(active) != 1 || active[0].RunID != retry.ID || active[0].Trigger != "scheduled" ||
		active[0].Stage != retry.Stage || !active[0].At.Equal(retry.Started) || active[0].State != "running" {
		t.Fatalf("retry and preceding result: %+v %+v", failed, active)
	}
	if _, active := rows(schema.User{Name: "alice", Type: "guest"}); len(active) != 0 {
		t.Fatal("public deployment exposed an active run")
	}
	retry.State, retry.Ended = "passed", now.Add(4*time.Minute)
	if err := store.Update(retry, false); err != nil {
		t.Fatal(err)
	}
	if failed, active := rows(owner); len(failed)+len(active) != 0 {
		t.Fatal("successful run did not clear progress and failure")
	}
}

func TestDashboardExpiryWindows(t *testing.T) {
	now := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		after time.Duration
		level string
	}{
		{-time.Second, "expired"}, {0, "expired"}, {time.Second, "critical"}, {48 * time.Hour, "critical"},
		{48*time.Hour + time.Second, "soon"}, {7 * 24 * time.Hour, "soon"}, {7*24*time.Hour + time.Second, ""},
	} {
		at := now.Add(tc.after)
		when, level := deploymentWarning(at.Format(time.RFC3339), now)
		if level != tc.level || !when.Equal(at) {
			t.Fatalf("remaining %v: got %s %v", tc.after, level, when)
		}
	}
	for _, invalid := range []string{"", "invalid"} {
		if _, level := deploymentWarning(invalid, now); level != "" {
			t.Fatal("invalid expiry classified as", level)
		}
	}
}
