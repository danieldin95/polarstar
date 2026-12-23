package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/metrics"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func environmentTestRecord() schema.ClusterEnvironmentRecord {
	return schema.ClusterEnvironmentRecord{Name: "lab", Owner: "bob", State: "ready",
		Members: []schema.ClusterEnvironmentMember{
			{Name: "worker", Owner: "bob", State: "ready", Node: "a", Instance: "uuid-1", InstanceName: "lab-worker"},
		}}
}

// Exercise the actual node admin-token handlers, with only the hypervisor
// and the serial transcript replaced.
func TestClusterEnvironmentLog(t *testing.T) {
	password := automationFixture(t)
	cluster := clusterApiFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	if err := store.Add(environmentTestRecord()); err != nil {
		t.Fatal(err)
	}
	manager := tokenRoleRouter(true)
	Cluster{}.Router(manager)
	runner := createTokenAsAdmin(t, manager, password, `{"name":"runner","user":"bob","scopes":["env-automation"]}`)
	node := v1Router()
	serviceToken := createToken(t, node, password, `{"name":"polar","scopes":["admin"]}`)
	server := httptest.NewServer(node)
	t.Cleanup(server.Close)
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: server.URL, Token: serviceToken.Token})
	if err := service.SERVICE.Meta.Set(service.InstanceMeta{Name: "lab-worker", Owner: schema.DefaultOwner,
		Labels: map[string]string{EnvironmentLabel: "lab-worker"}}); err != nil {
		t.Fatal(err)
	}
	const path = "/api/v1/cluster/environments/lab/log"
	withGuestAddress(t, func(*compute.Domain) (string, bool, error) {
		return "192.168.236.141", true, nil
	})
	for _, tc := range []struct {
		state, text string
	}{
		{"pending", "booting"},
		{"running", consoleTranscript("clone", "done", 0, "old") + "== star-bootstrap start new-run\n"},
		{"running", strings.TrimSuffix(consoleTranscript("clone", "running", 0, "fetching"), "== star-bootstrap end 2026-12-08T06:00:40Z\n")},
		{"running", strings.TrimSuffix(consoleTranscript("clone", "done", 0, "cloned"), "== star-bootstrap end 2026-12-08T06:00:40Z\n")},
		{"failed", consoleTranscript("clone", "failed", 128, "clone failed")},
		{"done", consoleTranscript("clone", "done", 0, "cloned ok") + "late console output"},
	} {
		t.Run(tc.state, func(t *testing.T) {
			withConsoleLog(t, tc.text)
			fakeV1Lookup(t, map[string]*compute.Domain{"uuid-1": {Name: "lab-worker", UUID: "uuid-1"}})
			w := serveAPI(manager, bearerTokenRequest("GET", path, runner.Token, ""))
			if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("log = %d %s", w.Code, w.Body.String())
			}
			expected := map[string]string{"pending": "bootstrapping", "running": "bootstrapping", "failed": "bootstrap_failed", "done": "ready"}
			for _, endpoint := range []string{"/api/v1/cluster/environments/lab", "/api/v1/cluster/environments"} {
				resp := serveAPI(manager, bearerTokenRequest("GET", endpoint, runner.Token, ""))
				var env schema.ClusterEnvironment
				if strings.HasSuffix(endpoint, "/lab") {
					if err := json.Unmarshal(resp.Body.Bytes(), &env); err != nil {
						t.Fatal(err)
					}
					if len(env.Members) != 1 || env.Members[0].IP != "192.168.236.141" {
						t.Fatalf("missing live address: %s", resp.Body)
					}
				} else {
					var list schema.ListClusterEnvironment
					if err := json.Unmarshal(resp.Body.Bytes(), &list); err != nil || len(list.Items) != 1 {
						t.Fatalf("list = %s", resp.Body)
					}
					env = list.Items[0]
					if env.Members[0].IP != "" {
						t.Fatal("list included detail-only IP")
					}
				}
				if resp.Code != 200 || env.State != expected[tc.state] || env.Bootstrap == nil ||
					env.Bootstrap.State != tc.state || len(env.Members) != 1 || env.Members[0].State != env.State ||
					env.Members[0].Bootstrap == nil || *env.Members[0].Bootstrap != *env.Bootstrap ||
					strings.Contains(resp.Body.String(), "== star-bootstrap") || strings.Contains(resp.Body.String(), "clone failed") {
					t.Fatalf("%s = %d %s", endpoint, resp.Code, resp.Body)
				}
				if tc.state == "failed" && (env.Bootstrap.Stage != "clone" || env.Bootstrap.ExitCode != 128) {
					t.Fatalf("failure missing: %+v", env.Bootstrap)
				}
			}
			if record, _ := store.Get("lab"); record.Members[0].Bootstrap != nil || record.Members[0].State != "ready" || record.Members[0].IP != "" {
				t.Fatal("live status overwrote the provisioning ledger")
			}
			got := decodeLog(t, w.Body.Bytes())
			if got.Name != "lab" || got.Bootstrap.State != tc.state || strings.Contains(got.Log, "Linux version") ||
				strings.Contains(got.Log, "late console") || (tc.state == "done" && !strings.Contains(got.Log, "cloned ok")) ||
				(tc.state == "failed" && got.Bootstrap.ExitCode != 128) {
				t.Fatalf("unexpected log: %+v", got)
			}
		})
	}
}

func TestDeploymentLiveIP(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	clusterEnvironmentDefinitionFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	record := environmentTestRecord()
	record.Environment, record.EnvRevision, record.Public = "app", 1, true
	if err := store.Add(record); err != nil {
		t.Fatal(err)
	}
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	owner := createTokenAsAdmin(t, router, password, `{"name":"owner","user":"bob","scopes":["env:rw"]}`).Token
	reader := createTokenAsAdmin(t, router, password, `{"name":"reader","scopes":["env-automation"]}`).Token
	guest := instanceBootstrapView{UUID: "uuid-1", Name: "lab-worker",
		Labels: map[string]string{EnvironmentLabel: "lab-worker"}, Bootstrap: &schema.BootstrapStatus{Stage: "clone", State: "done"}}
	addr := instanceAddressView{UUID: guest.UUID, Name: guest.Name, Labels: guest.Labels, IP: "192.0.2.15"}
	node, calls := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/instances": jsonReply(schema.ListInstance{Items: []schema.Instance{{
			UUID: guest.UUID, Name: guest.Name, Labels: guest.Labels, State: "running",
		}}}),
		"GET /api/v1/instance/uuid-1": func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("view") == "address" {
				jsonReply(addr)(w, r)
				return
			}
			jsonReply(guest)(w, r)
		},
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: node.URL, Token: "node-secret"})
	check := func(token, want string) {
		t.Helper()
		resp := serveAPI(router, bearerTokenRequest("GET", "/api/v1/cluster/envs/app/deployments/lab", token, ""))
		var env schema.ClusterEnvironment
		if err := json.Unmarshal(resp.Body.Bytes(), &env); err != nil || resp.Code != 200 ||
			env.State != "running" || len(env.Members) != 1 || env.Members[0].State != "running" ||
			env.Bootstrap == nil || env.Bootstrap.State != "done" || env.Members[0].IP != want {
			t.Fatalf("want running with IP %q, got %d %s", want, resp.Code, resp.Body)
		}
	}
	check(reader, "")
	if nextCapturedRequest(t, calls).RawQuery != "view=bootstrap" || nextCapturedRequest(t, calls).Path != "/api/v1/node/instances" {
		t.Fatal("unexpected public guest request")
	}
	expectNoCapturedRequest(t, calls)
	check(owner, addr.IP)
	addr.IP = "192.0.2.16"
	check(owner, addr.IP)
	addr.UUID = "replacement"
	check(owner, "")
	addr.UUID, addr.IP = guest.UUID, ""
	check(owner, "")
}

func TestClusterEnvironmentGuestScopes(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	record := environmentTestRecord()
	record.Members = append(record.Members, schema.ClusterEnvironmentMember{
		Node: "a", Name: "db", Instance: "uuid-db", InstanceName: "lab-db", Owner: "bob", State: "ready"})
	if err := store.Add(record); err != nil {
		t.Fatal(err)
	}
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	owner := createTokenAsAdmin(t, router, password, `{"name":"owner","user":"bob","scopes":["env:rw"]}`).Token
	other := createTokenAsAdmin(t, router, password, `{"name":"other","scopes":["env-automation"]}`).Token
	mixed := createTokenAsAdmin(t, router, password, `{"name":"mixed","scopes":["env:rw","cluster:r"]}`).Token
	mixedOwner := createTokenAsAdmin(t, router, password, `{"name":"mixed-owner","user":"bob","scopes":["env:rw","cluster:r"]}`).Token
	catalog := createTokenAsAdmin(t, router, password, `{"name":"catalog","scopes":["catalog:r"]}`).Token
	const guest = "/api/v1/cluster/instances/"
	const log = "/api/v1/cluster/environments/lab/log"
	const check = "/api/v1/instance/uuid-1"
	const nodePath = "/api/v1/node/instances/uuid-1"
	const action = `{"node":"a","action":"reset"}`
	inst := schema.Instance{UUID: "uuid-1", Name: "lab-worker", Owner: schema.DefaultOwner, Labels: map[string]string{EnvironmentLabel: "lab-worker"}}
	usage := guestUsageList{Items: []metrics.GuestUsage{{UUID: "uuid-1", Name: "lab-worker"}}}
	node, calls := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET " + nodePath:                       jsonReply(&inst),
		"GET /api/v1/node/instances/lab-worker": jsonReply(&inst),
		"GET " + check:                          jsonReply(&inst),
		"GET " + check + "/logs/bootstrap":      statusReply(200, consoleTranscript("clone", "done", 0, "hello")),
		"GET " + nodePath + "/usage":            jsonReply(&usage),
		"GET " + nodePath + "/snapshots":        jsonReply(schema.ListSnapshot{}),
		"GET " + nodePath + "/ssh":              jsonReply(sshInfo{UUID: "uuid-1", IP: "192.0.2.15", WebSSH: "private", DefaultBind: "private"}),
		"POST " + nodePath + "/action":          statusReply(200, ""),
		"DELETE " + nodePath:                    statusReply(200, ""),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: node.URL, Token: "node-secret"})
	call := func(token, method, path, body string, want int) string {
		t.Helper()
		w := serveAPI(router, bearerTokenRequest(method, path, token, body))
		if w.Code != want {
			t.Fatalf("%s %s = %d want %d: %s", method, path, w.Code, want, w.Body.String())
		}
		return w.Body.String()
	}
	expect := func(method, path string) {
		t.Helper()
		got := nextCapturedRequest(t, calls)
		if got.Method != method || got.Path != path || got.RawQuery != "" || got.Auth != "Bearer node-secret" {
			t.Fatalf("unexpected node request %s %s %s", got.Method, got.Path, got.RawQuery)
		}
		if method == "POST" && got.Body != `{"action":"reset"}` {
			t.Fatal(got.Body)
		}
	}
	call(catalog, "GET", log, "", 403)
	call(catalog, "GET", guest+"uuid-1", "", 403)
	call(owner, "GET", log, "", 400)
	call(owner, "GET", log+"?member=bogus", "", 404)
	call(owner, "GET", log+"?member=worker&node=b", "", 400)
	call(owner, "GET", guest+"uuid-1?node=b", "", 404)
	call(owner, "POST", guest+"uuid-1/action", `{"node":"b","action":"reset"}`, 404)
	call(other, "GET", log+"?member=worker", "", 404)
	for _, state := range []string{"creating", "failed", "ready"} {
		if err := store.Update("lab", func(rec *schema.ClusterEnvironmentRecord) { rec.State = state }); err != nil {
			t.Fatal(err)
		}
		switch state {
		case "creating":
			if body := call(owner, "GET", log+"?member=worker", "", 200); decodeLog(t, []byte(body)).Bootstrap.State != "pending" {
				t.Fatal(body)
			}
		case "failed":
			call(owner, "GET", log+"?member=worker", "", 409)
		}
	}
	expectNoCapturedRequest(t, calls)
	for _, suffix := range []string{"", "/usage", "/snapshots", "/ssh"} {
		call(other, "GET", guest+"uuid-1"+suffix+"?node=a", "", 404)
		expect("GET", nodePath)
	}
	for _, token := range []string{other, mixed} {
		call(token, "POST", guest+"uuid-1/action", action, 404)
		expect("GET", nodePath)
		call(token, "DELETE", guest+"uuid-1?node=a", "", 404)
		expect("GET", nodePath)
	}
	call(owner, "GET", guest+"uuid-1?node=a", "", 200)
	expect("GET", nodePath)
	call(owner, "GET", guest+"by-name/lab-worker?node=a", "", 200)
	expect("GET", "/api/v1/node/instances/lab-worker")
	for _, suffix := range []string{"/usage", "/snapshots", "/ssh"} {
		body := call(owner, "GET", guest+"uuid-1"+suffix+"?node=a", "", 200)
		if suffix == "/ssh" && !strings.Contains(body, "192.0.2.15") {
			t.Fatal(body)
		}
		expect("GET", nodePath)
		expect("GET", nodePath+suffix)
	}
	usage.Items[0] = metrics.GuestUsage{UUID: "other-id", Name: "uuid-1"}
	call(owner, "GET", guest+"uuid-1/usage?node=a", "", 404)
	expect("GET", nodePath)
	expect("GET", nodePath+"/usage")
	call(owner, "GET", log+"?member=worker", "", 200)
	expect("GET", check)
	expect("GET", check+"/logs/bootstrap")
	// Existing environment clients can address a unique member without a node.
	call(owner, "POST", guest+"uuid-1/action", `{"action":"reset"}`, 200)
	expect("GET", nodePath)
	expect("POST", nodePath+"/action")
	for _, token := range []string{owner, mixedOwner} {
		call(token, "POST", guest+"uuid-1/action", action, 200)
		expect("GET", nodePath)
		expect("POST", nodePath+"/action")
	}
	for _, field := range []*string{&inst.UUID, &inst.Name} {
		old := *field
		*field = "other"
		call(owner, "GET", log+"?member=worker", "", 404)
		expect("GET", check)
		*field = old
	}
	inst.Labels[EnvironmentLabel] = "unrelated"
	call(owner, "GET", log+"?member=worker", "", 404)
	expect("GET", check)
	inst.Labels[EnvironmentLabel] = "lab-worker"
	if err := owners.Set("a", "uuid-1", "lab-worker", "admin", "admin"); err != nil {
		t.Fatal(err)
	}
	call(owner, "POST", guest+"uuid-1/action", action, 404)
	expect("GET", nodePath)
	expectNoCapturedRequest(t, calls)
	if err := owners.Del("a", "uuid-1"); err != nil {
		t.Fatal(err)
	}
	if err := owners.Set("a", "other-id", "uuid-1", "admin", "admin"); err != nil {
		t.Fatal(err)
	}
	call(owner, "DELETE", guest+"uuid-1?node=a", "", 200)
	if _, ok := owners.Get("a", "other-id"); !ok {
		t.Fatal("removed another guest's assignment by name")
	}
	expect("GET", nodePath)
	expect("DELETE", nodePath)
	call(owner, "GET", log+"?member=worker", "", 404)
	remaining, _ := store.Get("lab")
	if remaining.State != "degraded" || remaining.Members[0].State != "deleted" || remaining.Members[1].State != "ready" {
		t.Fatalf("bad state: %+v", remaining)
	}
	expectNoCapturedRequest(t, calls)
}

func TestEnvironmentTokenOwnStandaloneGuest(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	const proxy = "/api/v1/nodes/a/proxy/api/v1/instance/"
	const guest = "/api/v1/cluster/instances/"
	const path = "/api/v1/node/instances/standalone"
	own := schema.Instance{UUID: "standalone", Name: "outside", Owner: "bob"}
	server, calls := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/facts":                   jsonReply(schema.NodeFacts{Memory: schema.NodeMemory{AvailableMiB: 8192}}),
		"GET /api/v1/node/datastores/datastore@01": jsonReply(schema.DataStore{Available: 100 << 30}),
		"POST /api/v1/node/instances":              jsonReply(own),
		"GET " + path:                              jsonReply(own),
		"POST " + path + "/action":                 statusReply(200, ""),
		"GET /api/v1/instance/standalone/bundle":   jsonReply(bundleListView{}),
		"POST /api/v1/instance/standalone/bundle":  jsonReply(bundleResponse{Id: "b-1"}),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: server.URL, Token: "node-secret"})
	call := func(token, method, endpoint, body string, status int) {
		t.Helper()
		w := serveAPI(router, bearerTokenRequest(method, endpoint, token, body))
		if w.Code != status {
			t.Fatalf("%s %s = %d want %d: %s", method, endpoint, w.Code, status, w.Body.String())
		}
	}
	for _, scope := range []string{"env:rw", "env-automation", "guest:rw"} {
		token := createTokenAsAdmin(t, router, password, `{"name":"test-`+strings.ReplaceAll(scope, ":", "-")+`","user":"bob","scopes":["`+scope+`"]}`).Token
		call(token, "POST", "/api/v1/cluster/instances", `{"node":"a","name":"outside"}`, 201)
		nextCapturedRequest(t, calls) // facts
		nextCapturedRequest(t, calls) // datastore
		nextCapturedRequest(t, calls)
		call(token, "POST", guest+"standalone/action", `{"node":"a","action":"start"}`, 200)
		nextCapturedRequest(t, calls)
		nextCapturedRequest(t, calls)
		for _, method := range []string{"GET", "POST"} {
			call(token, method, proxy+"standalone/bundle", "", 200)
			got := nextCapturedRequest(t, calls)
			if got.Path != "/api/v1/instance/standalone/bundle" || got.Method != method || got.Auth != "Bearer node-secret" {
				t.Fatalf("unexpected bundle request: %+v", got)
			}
		}
		if err := owners.SetResourceVisibility(clusterResourceInstance, "a", "standalone", "outside", "admin", true, "admin"); err != nil {
			t.Fatal(err)
		}
		call(token, "POST", proxy+"standalone/bundle", "", 404)
		call(token, "POST", guest+"standalone/action", `{"node":"a","action":"start"}`, 404)
		nextCapturedRequest(t, calls) // ownership lookup only
		call(token, "DELETE", guest+"standalone?node=a", "", 404)
		nextCapturedRequest(t, calls)
		expectNoCapturedRequest(t, calls)
	}
}

func TestClusterEnvironmentGuestNameReuse(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	record := environmentTestRecord()
	record.State = "degraded"
	record.Members[0].State = "deleted"
	record.Members = append(record.Members, schema.ClusterEnvironmentMember{
		Name: "db", Node: "a", Owner: "bob", State: "ready", Instance: "uuid-2", InstanceName: "lab-db"})
	if err := store.Add(record); err != nil {
		t.Fatal(err)
	}
	const base = "/api/v1/node/automation/environments/lab-"
	node, calls := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET " + base + "worker": jsonReply(environmentCreationResult{
			Environment: schema.Environment{Name: "lab-worker", Owner: "bob", Instance: "uuid-1", InstanceName: "lab-worker"},
			SSH:         sshInfo{UUID: "replacement"},
		}),
		"GET " + base + "db": jsonReply(environmentCreationResult{
			Environment: schema.Environment{Name: "lab-db", Owner: "bob", Instance: "replacement", InstanceName: "lab-db"},
		}),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: node.URL})
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	token := createTokenAsAdmin(t, router, password, `{"name":"owner","user":"bob","scopes":["env:rw"]}`).Token
	w := serveAPI(router, bearerTokenRequest("DELETE", "/api/v1/cluster/environments/lab", token, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("delete = %d %s", w.Code, w.Body.String())
	}
	for _, member := range []string{"worker", "db"} {
		if got := nextCapturedRequest(t, calls); got.Method != "GET" || got.Path != base+member {
			t.Fatalf("unexpected node request %s %s", got.Method, got.Path)
		}
	}
	expectNoCapturedRequest(t, calls)
}

func TestClusterEnvironmentBootstrapAcrossMembers(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	record := environmentTestRecord()
	record.Members[0].IPs = []string{"10.77.0.2", "10.78.0.2"}
	record.Members[0].IP = "10.77.0.2"
	record.Members = append(record.Members, schema.ClusterEnvironmentMember{
		Node: "a", Name: "db", Instance: "uuid-db", InstanceName: "lab-db", Owner: "bob", State: "ready"})
	if err := store.Add(record); err != nil {
		t.Fatal(err)
	}
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	token := createTokenAsAdmin(t, router, password, `{"name":"owner","user":"bob","scopes":["env:rw"]}`).Token
	// Simulate a node that ignores ?view=bootstrap during a rolling upgrade.
	guest := func(name, uuid string) schema.Instance {
		return schema.Instance{UUID: uuid, Name: name, Owner: "bob", Labels: map[string]string{EnvironmentLabel: name},
			Interfaces: []schema.Interface{{}, {IpAddr: "192.168.236.171"}}}
	}
	db := guest("lab-db", "uuid-db")
	dbLog := consoleTranscript("post-create", "failed", 42, "private output")
	const base = "/api/v1/instance/"
	node, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET " + base + "uuid-1":                jsonReply(guest("lab-worker", "uuid-1")),
		"GET " + base + "uuid-1/logs/bootstrap": statusReply(200, consoleTranscript("clone", "done", 0, "ok")),
		"GET " + base + "uuid-db":               jsonReply(&db),
		"GET " + base + "uuid-db/logs/bootstrap": func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(dbLog))
		},
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: node.URL, Token: "node-secret"})
	check := func(want string) {
		t.Helper()
		resp := serveAPI(router, bearerTokenRequest("GET", "/api/v1/cluster/environments/lab", token, ""))
		var env schema.ClusterEnvironment
		if err := json.Unmarshal(resp.Body.Bytes(), &env); err != nil || resp.Code != 200 ||
			env.State != want || len(env.Members) != 2 || env.Members[0].State != "ready" ||
			env.Members[1].State != want || strings.Contains(resp.Body.String(), "private output") {
			t.Fatalf("want %s, got %d %s", want, resp.Code, resp.Body)
		}
		wantIP := "192.168.236.171"
		if want == "bootstrap_unknown" {
			wantIP = ""
		}
		if env.Members[0].IP != "10.77.0.2" || strings.Join(env.Members[0].IPs, ",") != "10.77.0.2,10.78.0.2" ||
			env.Members[1].IP != wantIP {
			t.Fatalf("unexpected member addresses: %+v", env.Members)
		}
	}
	check("bootstrap_failed")
	dbLog += "== star-bootstrap start rerun\n"
	check("bootstrapping")
	dbLog += consoleTranscript("post-create", "done", 0, "ok")
	check("ready")
	db.Owner = "someone-else"
	check("ready")
	db.Labels[EnvironmentLabel] = "unrelated"
	check("bootstrap_unknown")
}

func TestEnvironmentBootstrapRequiresAllExpectedStages(t *testing.T) {
	for _, tc := range []struct {
		name    string
		project schema.EnvironmentProject
		status  schema.BootstrapStatus
		want    string
	}{
		{"plain clone", schema.EnvironmentProject{}, schema.BootstrapStatus{Stage: "clone", State: "done"}, "ready"},
		{"missing hook", schema.EnvironmentProject{PostCreate: "install"}, schema.BootstrapStatus{Stage: "clone", State: "done"}, "bootstrap_unknown"},
		{"auto checkout only", schema.EnvironmentProject{Auto: &schema.EnvironmentAuto{}}, schema.BootstrapStatus{Stage: "clone-auto", State: "done"}, "bootstrap_unknown"},
		{"nonzero exit", schema.EnvironmentProject{}, schema.BootstrapStatus{Stage: "post-create", State: "done", ExitCode: 1}, "bootstrap_failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := managedClusterEnvironmentItem(environmentTestRecord())
			env.Project = tc.project
			env.Members[0].Bootstrap = &tc.status
			aggregateEnvironmentBootstrap(&env)
			if env.State != tc.want || env.Members[0].State != tc.want {
				t.Fatalf("environment = %s, member = %s, want %s", env.State, env.Members[0].State, tc.want)
			}
		})
	}
}
