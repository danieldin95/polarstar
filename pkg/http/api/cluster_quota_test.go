package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestManagerUserQuota(t *testing.T) {
	password := v1Fixture(t)
	router := tokenRoleRouter(true)
	User{Manager: true}.Router(router)
	call := func(method, path, body string, want int) {
		t.Helper()
		w := serveAPI(router, basicRequest(method, "http://polar/api/user"+path, "admin", password, body))
		if w.Code != want {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
	}
	call("POST", "", `{"name":"quota-user","password":"test-password","quota":{"vcpus":4,"memoryGiB":8,"diskGiB":100}}`, 200)
	call("PUT", "/quota-user", `{"quota":{"vcpus":-2}}`, 400)
	call("PUT", "/quota-user", `{"quota":{"memoryGiB":1.5}}`, 400)
	call("PUT", "/quota-user", `{"quota":{"diskGiB":4294967296}}`, 400)
	call("PUT", "/quota-user", `{"password":"changed-password"}`, 200)
	guest := serveAPI(router, basicRequest("PUT", "http://polar/api/user/bob", "bob", "bob-secret", `{"quota":{}}`))
	if guest.Code != 403 {
		t.Fatalf("guest edit: %d", guest.Code)
	}
	check := func(want schema.UserQuota) {
		t.Helper()
		var users service.Users
		if err := users.Load(service.Manager.Users.File); err != nil {
			t.Fatal(err)
		}
		user, ok := users.Get("quota-user")
		if !ok || user.Quota != want {
			t.Fatalf("quota after reload = %+v", user.Quota)
		}
	}
	check(schema.UserQuota{VCPUs: 4, MemoryGiB: 8, DiskGiB: 100})
	call("PUT", "/quota-user", `{"quota":{"vcpus":3}}`, 200)
	check(schema.UserQuota{VCPUs: 3})
	call("PUT", "/quota-user", `{"quota":{}}`, 200)
	check(schema.UserQuota{})
}

func TestClusterQuotaAcrossNodes(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	router := federationRouter()
	q := schema.UserQuota{VCPUs: 4, MemoryGiB: 8, DiskGiB: 30}
	if err := service.Manager.Users.UpdateWithQuota("bob", "", nil, "", &q); err != nil {
		t.Fatal(err)
	}
	const gib = 1 << 30
	vm := schema.Instance{UUID: "old", State: "shutoff", MaxCpu: 2, MaxMem: 4 << 20, Disks: []schema.Disk{
		{Kind: "disk", Volume: schema.Volume{Capacity: 10 * gib, Allocation: 1}},
		{Kind: "cdrom", Volume: schema.Volume{Capacity: 40 * gib}},
	}}
	a, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/instances": jsonReply(schema.ListInstance{Items: []schema.Instance{vm}}),
		"GET /api/v1/node/instances/deleted": func(w http.ResponseWriter, r *http.Request) {
			ErrorJson(w, http.StatusNotFound, "instance_not_found", "deleted")
		},
		"GET /api/v1/node/instances/old": jsonReply(vm),
		"POST /api/instance/old/disk":    jsonReply(map[string]int{"code": 0}),
	})
	b, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/facts":                    jsonReply(schema.NodeFacts{Memory: schema.NodeMemory{AvailableMiB: 8192}}),
		"GET /api/v1/node/datastores/store":         jsonReply(schema.DataStore{Available: 100 << 30}),
		"GET /api/v1/node/instances/other":          jsonReply(schema.Instance{UUID: "other", MaxCpu: 3, MaxMem: 1 << 20}),
		"POST /api/v1/node/instances":               jsonReply(schema.Instance{UUID: "new", Name: "new", MaxCpu: 2, MaxMem: 4 << 20}),
		"GET /api/v1/node/templates":                jsonReply(schema.ListTemplate{Items: []schema.Template{{Name: "ubuntu", Image: "base", DefaultCpu: 2, DefaultMem: 4096, MinDisk: "18GiB"}}}),
		"GET /api/v1/node/images":                   jsonReply(schema.ListImage{Items: []schema.Image{{Name: "base", Datastore: "store", File: "dir/base.qcow2", Size: 42}}}),
		"GET /api/v1/node/datastores/store/volumes": jsonReply(schema.Volumes{Items: []schema.Volume{{Name: "base.qcow2", Capacity: 20 * gib}}}),
	})
	for name, server := range map[string]*httptest.Server{"a": a, "b": b} {
		injectNode(t, cluster, schema.ClusterNode{Name: name, URL: server.URL, Status: schema.NodeStatus{State: schema.NodeStateReady}})
	}
	if err := owners.Set("a", "deleted", "deleted", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	if err := owners.Set("a", "old", "old", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	call := func(method, path, body string, want int, text string) {
		t.Helper()
		w := serveAPI(router, basicRequest(method, "http://polar/api/v1/"+path, "admin", password, body))
		if w.Code != want || !strings.Contains(w.Body.String(), text) {
			t.Fatalf("%s %s: %d %s", path, body, w.Code, w.Body.String())
		}
	}
	const create = "cluster/instances"
	call("POST", create, `{"node":"b","owner":"bob","maxCpu":3,"maxMem":1000}`, 409, "vCPU")
	call("POST", create, `{"node":"b","owner":"bob","maxCpu":1,"maxMem":4194305}`, 409, "memory")
	call("POST", create, `{"node":"b","owner":"bob","maxCpu":1,"maxMem":1000,"disks":[{"size":"21","sizeUnit":"GiB"}]}`, 409, "disk")
	call("PUT", "cluster/instances/other/owner?node=b", `{"owner":"bob"}`, 409, "quota_exceeded")
	call("POST", "nodes/a/proxy/api/instance/old/disk", `{"size":"21","sizeUnit":"GiB"}`, 409, "quota_exceeded")
	call("POST", "nodes/a/proxy/api/instance/old/disk", `{"size":"20","sizeUnit":"GiB"}`, 200, "code")
	q.DiskGiB = 29
	if err := service.Manager.Users.UpdateWithQuota("bob", "", nil, "", &q); err != nil {
		t.Fatal(err)
	}
	call("POST", create, `{"node":"b","name":"new","owner":"bob","template":"ubuntu"}`, 409, "disk")
	q.DiskGiB = 30
	if err := service.Manager.Users.UpdateWithQuota("bob", "", nil, "", &q); err != nil {
		t.Fatal(err)
	}
	call("POST", create, `{"node":"b","name":"new","owner":"bob","template":"ubuntu"}`, 201, `"owner":"bob"`)
	if err := owners.Del("b", "new"); err != nil {
		t.Fatal(err)
	}
	if err := owners.Set("missing", "bad", "bad", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	call("POST", create, `{"node":"b","owner":"bob","maxCpu":1,"maxMem":1000}`, 503, "quota_unavailable")
}

func TestClusterQuotaDeploymentAdmission(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	router := federationRouter()
	q := schema.UserQuota{VCPUs: 4, MemoryGiB: 8, DiskGiB: 25}
	if err := service.Manager.Users.UpdateWithQuota("bob", "", nil, "", &q); err != nil {
		t.Fatal(err)
	}
	node, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/templates":                jsonReply(schema.ListTemplate{Items: []schema.Template{{Name: "ubuntu", Image: "base", DefaultCpu: 2, DefaultMem: 4096, MinDisk: "10GiB"}}}),
		"GET /api/v1/node/images":                   jsonReply(schema.ListImage{Items: []schema.Image{{Name: "base", Datastore: "store", File: "base.qcow2"}}}),
		"GET /api/v1/node/datastores/store/volumes": jsonReply(schema.Volumes{Items: []schema.Volume{{Name: "base.qcow2", Capacity: 8 << 30}}}),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "n", URL: node.URL, Status: schema.NodeStatus{State: schema.NodeStateReady}, Capabilities: []string{schema.EnvironmentDataDisksCapability}})
	if err := owners.SetResource("template", "n", "ubuntu", "ubuntu", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	body := `{"name":"demo","node":"n","template":"ubuntu","project":{"url":"git@example.com:acme/app.git"},"sshKeys":["ssh-ed25519 AAAA"],"members":[{"name":"db"},{"name":"web"}],"dataDisks":[{"sizeGiB":3}]}`
	w := serveAPI(router, basicRequest("POST", "http://polar/api/v1/cluster/environments", "bob", "bob-secret", body))
	if w.Code != 409 || !strings.Contains(w.Body.String(), "quota_exceeded") {
		t.Fatalf("multi-member request: %d %s", w.Code, w.Body.String())
	}
	if _, ok := store.Get("demo"); ok {
		t.Fatal("over-limit deployment persisted")
	}
	m := schema.ClusterEnvironmentMember{Name: "vm", Node: "n", Template: "ubuntu", State: "creating"}
	if err := store.Add(schema.ClusterEnvironmentRecord{Name: "pending", Owner: "bob", State: "creating", Members: []schema.ClusterEnvironmentMember{m}}); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "/", nil)
	check := func(n int, want int) func() {
		t.Helper()
		rec := httptest.NewRecorder()
		release, ok := admitMembers(rec, req, "bob", []schema.ClusterEnvironmentMember{m, m}[:n])
		if rec.Code != want || ok != (want == 200) {
			t.Fatalf("admit %d: %d %s", n, rec.Code, rec.Body.String())
		}
		return release
	}
	check(2, 409)
	release := check(1, 200)
	check(1, 409)
	release()
	check(1, 200)()
	if err := store.Add(schema.ClusterEnvironmentRecord{Name: "retry", Owner: "bob", State: "failed", Members: []schema.ClusterEnvironmentMember{m, m}}); err != nil {
		t.Fatal(err)
	}
	w = serveAPI(router, basicRequest("POST", "http://polar/api/v1/cluster/environments/retry/retry", "admin", password, "{}"))
	if w.Code != 409 || !strings.Contains(w.Body.String(), "quota_exceeded") {
		t.Fatalf("retry: %d %s", w.Code, w.Body.String())
	}
}

func TestClusterQuotaTokenAndMemberOwnership(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	limit := schema.UserQuota{VCPUs: 4}
	if err := service.Manager.Users.UpdateWithQuota("bob", "", nil, "", &limit); err != nil {
		t.Fatal(err)
	}
	token := createTokenAsAdmin(t, router, password, `{"name":"write","user":"bob","scopes":["owner-admin"]}`)
	node, writes := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/instances/vm": jsonReply(schema.Instance{UUID: "vm", MaxCpu: 2}),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "n", URL: node.URL, Status: schema.NodeStatus{State: schema.NodeStateReady}})
	member := schema.ClusterEnvironmentMember{Node: "n", Name: "app", Owner: "bob", State: "ready", Instance: "vm"}
	if err := store.Add(schema.ClusterEnvironmentRecord{Name: "app", State: "ready", Owner: "bob", Members: []schema.ClusterEnvironmentMember{member}}); err != nil {
		t.Fatal(err)
	}
	request := func(path, body string, want int, code string) {
		t.Helper()
		r := bearerTokenRequest("POST", "http://polar/api/v1/"+path, token.Token, body)
		w := serveAPI(router, r)
		if w.Code != want || !strings.Contains(w.Body.String(), code) {
			t.Fatalf("%s = %d %s", path, w.Code, w.Body.String())
		}
	}
	request("cluster/instances", `{"node":"n","name":"new","owner":"admin","maxCpu":3}`, 409, "quota_exceeded")
	request("nodes/n/proxy/api/v1/node/instances", `{"name":"new","maxCpu":3}`, 403, "quota_requires_manager")
	if err := owners.Set("n", "vm", "app", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	check := func(cpu uint64) {
		t.Helper()
		w := httptest.NewRecorder()
		release, ok := admitQuota(w, httptest.NewRequest("POST", "/", nil), "bob", func(q *quotaCheck) error { return q.compute(cpu, 0) })
		if !ok {
			t.Fatalf("unexpected charge: %s", w.Body.String())
		}
		release()
	}
	check(2) // Ledger and deployment both reference this VM.
	if err := owners.SetResourceSharing("instance", "n", "vm", "app", "admin", false, "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	check(4) // A shared guest belongs solely to its new owner.
	for len(writes) > 0 {
		if req := <-writes; req.Method != "GET" {
			t.Fatalf("unexpected node mutation %s %s", req.Method, req.Path)
		}
	}
}

func TestClusterQuotaUsage(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	envs, _, _, _ := clusterEnvironmentFixture(t)
	oldLocal := localNodeEnabled
	localNodeEnabled = false
	t.Cleanup(func() { localNodeEnabled = oldLocal })
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	limit := schema.UserQuota{VCPUs: 1, MemoryGiB: 4}
	if err := service.Manager.Users.UpdateWithQuota("bob", "", nil, "", &limit); err != nil {
		t.Fatal(err)
	}
	const gib = 1 << 30
	vm := schema.Instance{UUID: "vm", MaxCpu: 2, MaxMem: 1536 << 10, State: "shutoff", Disks: []schema.Disk{
		{Volume: schema.Volume{Capacity: 5 * gib / 2, Allocation: 1}},
		{Kind: "cdrom", Volume: schema.Volume{Capacity: 30 * gib}},
	}}
	adminVM := schema.Instance{UUID: "other", MaxCpu: 3, MaxMem: 1 << 20}
	a, calls := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/instances/deleted": func(w http.ResponseWriter, r *http.Request) {
			ErrorJson(w, http.StatusNotFound, "instance_not_found", "deleted")
		},
		"GET /api/v1/node/instances/vm":    jsonReply(vm),
		"GET /api/v1/node/instances/other": jsonReply(adminVM),
		"GET /api/v1/node/instances":       jsonReply(schema.ListInstance{Items: []schema.Instance{vm, adminVM}}),
	})
	b, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/instances":             jsonReply(schema.ListInstance{Items: []schema.Instance{}}),
		"GET /api/v1/node/templates":             jsonReply(schema.ListTemplate{Items: []schema.Template{{Name: "base", Image: "img", DefaultCpu: 1, DefaultMem: 2048}}}),
		"GET /api/v1/node/images":                jsonReply(schema.ListImage{Items: []schema.Image{{Name: "img", Datastore: "ds", File: "vm.raw"}}}),
		"GET /api/v1/node/datastores/ds/volumes": jsonReply(schema.Volumes{Items: []schema.Volume{{Name: "vm.raw", Capacity: 5 * gib}}}),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: a.URL})
	injectNode(t, cluster, schema.ClusterNode{Name: "b", URL: b.URL})
	if err := owners.SetResourceVisibility("instance", "a", "vm", "vm", "bob", true, "admin"); err != nil {
		t.Fatal(err)
	}
	if err := envs.Add(schema.ClusterEnvironmentRecord{Name: "dep", Owner: "bob", State: "creating", Members: []schema.ClusterEnvironmentMember{
		{Name: "existing", State: "ready", Node: "a", Instance: "vm", Owner: "bob"},
		{Name: "pending", State: "creating", Node: "b", Template: "base"},
		{Name: "gone", State: "deleted", Node: "gone", Template: "base"},
	}}); err != nil {
		t.Fatal(err)
	}
	const self = "http://polar/api/v1/cluster/quota"
	const all = self + "s"
	read := func(req *http.Request, status int, into any) {
		t.Helper()
		w := serveAPI(router, req)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("quota read = %d %s", w.Code, w.Body.String())
		}
		if into != nil {
			if err := json.Unmarshal(w.Body.Bytes(), into); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(w.Body.String(), "password") || strings.Contains(w.Body.String(), "secret") {
				t.Fatal("credential in quota response")
			}
		}
	}
	read(httptest.NewRequest("GET", self, nil), 401, nil)
	read(basicRequest("GET", all, "bob", "bob-secret", ""), 403, nil)
	var own quotaView
	read(basicRequest("GET", self+"?user=admin", "bob", "bob-secret", ""), 200, &own)
	want := quotaUsage{VCPUs: 3, MemoryKiB: 3584 << 10, DiskBytes: 15 * gib / 2}
	if own.Name != "bob" || own.Quota != limit || own.Usage == nil || *own.Usage != want {
		t.Fatalf("own quota: %+v usage %+v", own, own.Usage)
	}
	if req := nextCapturedRequest(t, calls); req.Path != "/api/v1/node/instances/vm" || len(calls) != 0 {
		t.Fatal("self read should only fetch own VM")
	}
	token := createTokenAsAdmin(t, router, password, `{"name":"reader","user":"admin","scopes":["cluster:r"]}`)
	read(bearerTokenRequest("GET", all, token.Token, ""), 403, nil)
	check := func(unavailable bool) {
		var list struct {
			Items []quotaView `json:"items"`
		}
		read(basicRequest("GET", all, "admin", password, ""), 200, &list)
		if len(list.Items) != 2 {
			t.Fatalf("unexpected accounts: %d", len(list.Items))
		}
		for _, v := range list.Items {
			if v.Name == "bob" {
				if v.Quota != limit || (v.Usage == nil) != unavailable || v.Usage != nil && *v.Usage != want {
					t.Fatalf("bob usage: %+v", v.Usage)
				}
			} else if v.Name != "admin" || v.Quota != (schema.UserQuota{}) || v.Usage == nil || v.Usage.VCPUs != 3 || v.Usage.DiskBytes != 0 {
				t.Fatalf("unlimited usage: %+v", v.Usage)
			}
		}
	}
	if err := owners.Set("a", "deleted", "deleted", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	read(basicRequest("GET", self, "bob", "bob-secret", ""), 200, &own)
	if own.Usage == nil || *own.Usage != want {
		t.Fatalf("deleted guest blocked live usage: %+v", own.Usage)
	}
	check(false)
	if err := owners.Set("missing", "bad", "bad", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	check(true)
}

func TestClusterQuotaMissingGuest(t *testing.T) {
	cluster := clusterApiFixture(t)
	for _, tc := range []struct {
		name         string
		detail, list int
		body         string
		absent       bool
	}{
		{"deleted", 404, 200, `{"items":[]}`, true},
		{"still present", 404, 200, `{"items":[{"uuid":"vm"}]}`, false},
		{"incomplete", 404, 200, `{"items":[],"metadata":{"total":1}}`, false},
		{"missing UUID", 404, 200, `{"items":[{}]}`, false},
		{"missing list", 404, 200, `{}`, false},
		{"list failed", 404, 503, `{}`, false},
		{"lookup failed", 503, 200, `{"items":[]}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
				"GET /api/v1/node/instances/vm": func(w http.ResponseWriter, r *http.Request) {
					ErrorJson(w, tc.detail, "instance_not_found", "failed")
				},
				"GET /api/v1/node/instances": func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Query().Get("view") != "ids" {
						t.Error("expected a fresh inventory")
					}
					w.WriteHeader(tc.list)
					w.Write([]byte(tc.body))
				},
			})
			injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: server.URL})
			q := quotaCheck{creationCatalog: newCreationCatalog(t.Context()), report: true}
			err := q.owned("bob", &quotaInventory{guests: map[string][]managedResource{
				"bob": {{clusterResourceInstance, "a", "vm"}},
			}})
			if (err == nil) != tc.absent {
				t.Fatalf("absent=%t, got %v", tc.absent, err)
			}
		})
	}
}

func TestQuotaFreshNodeIDs(t *testing.T) {
	password := v1Fixture(t)
	router := federationRouter()
	original := listGuestDomains
	t.Cleanup(func() { listGuestDomains = original })
	read := func(want int) nodeInstanceIDs {
		t.Helper()
		w := serveAPI(router, basicRequest("GET", "http://lightstar/api/v1/node/instances?view=ids", "admin", password, ""))
		if w.Code != want {
			t.Fatalf("inventory HTTP %d: %s", w.Code, w.Body.String())
		}
		var list nodeInstanceIDs
		if want == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil || list.Items == nil || !list.Fresh {
				t.Fatalf("bad inventory %s", w.Body.String())
			}
		}
		return list
	}
	listGuestDomains = func() ([]compute.Domain, error) { return []compute.Domain{{UUID: "live"}}, nil }
	if list := read(200); len(list.Items) != 1 || list.Items[0].UUID != "live" || list.Metadata.Total != 1 {
		t.Fatal(list)
	}
	listGuestDomains = func() ([]compute.Domain, error) { return nil, nil }
	if list := read(200); len(list.Items) != 0 {
		t.Fatal(list)
	}
	listGuestDomains = func() ([]compute.Domain, error) { return []compute.Domain{{Name: "unknown"}}, nil }
	read(503)
	listGuestDomains = func() ([]compute.Domain, error) { return nil, errors.New("offline") }
	read(503)
}

func TestQuotaSkipsOnlyConfirmedMissingIDs(t *testing.T) {
	cluster := clusterApiFixture(t)
	for _, fresh := range []bool{true, false} {
		server, calls := fakeFederationNode(t, map[string]http.HandlerFunc{
			"GET /api/v1/node/instances":         jsonReply(nodeInstanceIDs{Items: []nodeInstanceID{{UUID: "live"}}, Fresh: fresh}),
			"GET /api/v1/node/instances/live":    jsonReply(schema.Instance{UUID: "live", MaxCpu: 2, MaxMem: 1 << 20}),
			"GET /api/v1/node/instances/missing": func(w http.ResponseWriter, r *http.Request) { ErrorJson(w, 404, "instance_not_found", "deleted") },
			"GET /api/v1/node/instances/other":   func(w http.ResponseWriter, r *http.Request) { ErrorJson(w, 404, "instance_not_found", "deleted") },
		})
		injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: server.URL})
		q := quotaCheck{creationCatalog: newCreationCatalog(t.Context()), report: true}
		err := q.owned("bob", &quotaInventory{guests: map[string][]managedResource{"bob": {
			{clusterResourceInstance, "a", "missing"}, {clusterResourceInstance, "a", "other"}, {clusterResourceInstance, "a", "live"},
		}}})
		want := 4
		if fresh {
			want = 3
		}
		if err != nil || len(calls) != want || q.VCPUs != 2 {
			t.Fatalf("fresh=%t calls=%d usage=%+v err=%v", fresh, len(calls), q.quotaUsage, err)
		}
	}
}
