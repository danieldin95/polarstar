package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func clusterEnvironmentDefinitionFixture(t *testing.T) *service.ClusterEnvironmentDefinitions {
	t.Helper()
	old := service.SERVICE.ClusterEnvDefs
	t.Cleanup(func() { service.SERVICE.ClusterEnvDefs = old })
	store := &service.ClusterEnvironmentDefinitions{}
	if err := store.Load(filepath.Join(t.TempDir(), "environment-definitions.json")); err != nil {
		t.Fatal(err)
	}
	service.SERVICE.ClusterEnvDefs = store
	return store
}

func TestEnvironmentDefinitionDeploymentLifecycle(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	definitions := clusterEnvironmentDefinitionFixture(t)
	deployments, nodeServer, created, deleted := clusterEnvironmentFixture(t)
	router := federationRouter()
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: nodeServer.URL, Token: "tok",
		Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	call := func(method, target, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, "http://lightstar"+target, "admin", password, body))
	}
	runsFor := func(name string) int {
		t.Helper()
		def, ok := definitions.Get(name)
		if !ok {
			t.Fatalf("missing definition %s", name)
		}
		return len(environmentDeployments(schema.User{Name: "admin"}, def))
	}

	definition := `{"name":"shared","parameters":{"node":"node-a","template":"ubuntu",` +
		`"project":{"url":"https://example.org/app.git"}}}`
	w := call(http.MethodPost, "/api/v1/cluster/envs", definition)
	if w.Code != http.StatusCreated {
		t.Fatalf("save env = %d %s", w.Code, w.Body.String())
	}
	if atomic.LoadInt32(created) != 0 || len(deployments.List("")) != 0 {
		t.Fatal("saving an Env materialised a Deployment")
	}

	for _, name := range []string{"run-a", "run-b"} {
		w = call(http.MethodPost, "/api/v1/cluster/envs/shared/deployments", `{"name":"`+name+`"}`)
		if w.Code != http.StatusAccepted {
			t.Fatalf("deploy %s = %d %s", name, w.Code, w.Body.String())
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			record, ok := deployments.Get(name)
			if ok && record.State == "ready" {
				if record.Environment != "shared" || record.EnvRevision != 1 {
					t.Fatalf("deployment identity = %+v", record)
				}
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("deployment %s not ready: %+v", name, record)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	if atomic.LoadInt32(created) != 2 || runsFor("shared") != 2 {
		t.Fatalf("created=%d deployments=%d", atomic.LoadInt32(created), runsFor("shared"))
	}
	w = call(http.MethodGet, "/api/v1/cluster/deployments", "")
	var runs struct {
		Items []schema.ClusterEnvironmentRecord `json:"items"`
		Total int                               `json:"total"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &runs) != nil ||
		runs.Total != 2 || len(runs.Items) != 2 || runs.Items[0].Name != "run-a" ||
		runs.Items[1].Environment != "shared" || runs.Items[1].EnvRevision != 1 ||
		strings.Contains(w.Body.String(), `"spec"`) {
		t.Fatalf("deployment list = %d %s", w.Code, w.Body.String())
	}

	w = call(http.MethodPost, "/api/v1/cluster/envs/shared/clone", `{"name":"shared-copy"}`)
	if w.Code != http.StatusCreated {
		t.Fatalf("clone env = %d %s", w.Code, w.Body.String())
	}
	copy, ok := definitions.Get("shared-copy")
	if !ok || copy.Revision != 1 || runsFor(copy.Name) != 0 ||
		!strings.Contains(string(copy.Parameters), `"template":"ubuntu"`) {
		t.Fatalf("cloned definition = %+v", copy)
	}

	w = call(http.MethodDelete, "/api/v1/cluster/envs/shared", "")
	if w.Code != http.StatusOK {
		t.Fatalf("delete env in use = %d %s", w.Code, w.Body.String())
	}
	w = call(http.MethodGet, "/api/v1/cluster/deployments", "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"detached":true`) || !strings.Contains(w.Body.String(), `"total":2`) {
		t.Fatal(w.Code, w.Body.String())
	}
	w = call(http.MethodGet, "/api/v1/cluster/envs/shared/deployments/run-a", "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"detached":true`) ||
		!strings.Contains(w.Body.String(), `"envRevision":1`) {
		t.Fatal(w.Code, w.Body.String())
	}
	w = call(http.MethodPost, "/api/v1/cluster/envs", definition)
	if w.Code != http.StatusCreated || runsFor("shared") != 0 {
		t.Fatal("a new Env inherited previous deployments", w.Code, w.Body.String())
	}
	for _, name := range []string{"run-a", "run-b"} {
		w = call(http.MethodDelete, "/api/v1/cluster/envs/shared/deployments/"+name, "")
		if w.Code != http.StatusOK {
			t.Fatalf("delete deployment %s = %d %s", name, w.Code, w.Body.String())
		}
	}
	if atomic.LoadInt32(deleted) != 2 {
		t.Fatalf("deleted guests = %d", atomic.LoadInt32(deleted))
	}
	w = call(http.MethodDelete, "/api/v1/cluster/envs/shared", "")
	if w.Code != http.StatusOK {
		t.Fatalf("delete env = %d %s", w.Code, w.Body.String())
	}
}

func TestDeploymentListVisibility(t *testing.T) {
	password := v1Fixture(t)
	clusterApiFixture(t)
	definitions := clusterEnvironmentDefinitionFixture(t)
	deployments, _, _, _ := clusterEnvironmentFixture(t)
	for _, owner := range []string{"admin", "bob"} {
		if err := definitions.Add(schema.ClusterEnvironmentDefinition{
			Name: owner, Owner: owner, Revision: 1, Parameters: json.RawMessage(`{}`),
		}); err != nil {
			t.Fatal(err)
		}
		if err := deployments.Add(schema.ClusterEnvironmentRecord{
			Name: owner + "-run", Owner: owner, Environment: owner, EnvRevision: 1,
		}); err != nil {
			t.Fatal(err)
		}
	}
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	owner := createTokenAsAdmin(t, router, password, `{"name":"own","scopes":["env:rw"]}`)
	reader := createTokenAsAdmin(t, router, password, `{"name":"all","scopes":["cluster:r"]}`)
	for _, path := range []string{"/api/v1/cluster/envs", "/api/v1/cluster/deployments"} {
		for _, tc := range []struct {
			token string
			all   bool
		}{{owner.Token, false}, {reader.Token, true}} {
			w := serveAPI(router, bearerTokenRequest("GET", path, tc.token, ""))
			body := w.Body.String()
			if w.Code != 200 || !strings.Contains(body, `"owner":"admin"`) ||
				strings.Contains(body, `"owner":"bob"`) != tc.all {
				t.Fatalf("GET %s all=%v: %d %s", path, tc.all, w.Code, body)
			}
		}
	}
}

func TestEnvironmentVisibility(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	definitions := clusterEnvironmentDefinitionFixture(t)
	deployments, server, _, _ := clusterEnvironmentFixture(t)
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: server.URL, Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	owner := createTokenAsAdmin(t, router, password, `{"name":"owner","scopes":["env:rw"]}`).Token
	viewer := createTokenAsAdmin(t, router, password, `{"name":"other","user":"bob","scopes":["env:rw"]}`).Token
	reader := createTokenAsAdmin(t, router, password, `{"name":"read","scopes":["cluster:r"]}`).Token
	const guest = ""
	call := func(token, method, path, body string, want int) string {
		t.Helper()
		path = "/api/v1/cluster" + path
		req := bearerTokenRequest(method, path, token, body)
		if token == guest {
			req = basicRequest(method, "http://lightstar"+path, "bob", "bob-secret", body)
		}
		w := serveAPI(router, req)
		if w.Code != want {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, w.Code, want, w.Body.String())
		}
		if method == "GET" && w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("cacheable environment response: %s", path)
		}
		return w.Body.String()
	}
	const env = "/envs/lab"
	const runs = env + "/deployments"
	const run = runs + "/run-a"
	const share = `{"public":true}`
	const hide = `{"public":false}`
	call(owner, "POST", "/envs", `{"name":"lab","parameters":{"template":"ubuntu","project":{"url":"https://example.org/app.git"}}}`, 201)
	call(guest, "GET", env, "", 404)
	call(viewer, "GET", env, "", 404)
	call(reader, "GET", env, "", 200)
	call(reader, "PUT", env+"/visibility", share, 403)
	call(owner, "PUT", env+"/visibility", `{}`, 400)
	const direct = `{"public":false,"sharedTo":"bob"}`
	for _, bad := range []string{
		`{"public":true,"sharedTo":"bob"}`, `{"public":false,"sharedTo":"admin"}`,
		`{"public":false,"sharedTo":"nobody"}`, `{"public":false,"sharedTo":"bob,admin"}`,
	} {
		call(owner, "PUT", env+"/visibility", bad, 422)
	}
	call(owner, "PUT", env+"/visibility", `{"public":false,"sharedTo":["bob","admin"]}`, 400)
	call(owner, "PUT", env+"/visibility", direct, 200)
	if err := definitions.Load(definitions.File); err != nil {
		t.Fatal(err)
	}
	for _, actor := range []string{guest, viewer} {
		body := call(actor, "GET", env, "", 200)
		if !strings.Contains(body, `"sharedTo":"bob"`) || !strings.Contains(body, `"revision":1`) || !strings.Contains(body, `"public":false`) {
			t.Fatal(body)
		}
		call(actor, "PUT", env+"/visibility", share, 404)
		call(actor, "PUT", env, `{"parameters":{}}`, 404)
		call(actor, "DELETE", env, "", 404)
		call(actor, "POST", env+"/clone", `{"name":"not-mine"}`, 404)
		call(actor, "POST", env+"/placement", "{}", 404)
		call(actor, "POST", runs, `{"name":"not-mine"}`, 404)
	}
	call(owner, "PUT", env+"/visibility", hide, 200)
	call(guest, "GET", env, "", 404)
	call(owner, "POST", "/envs", `{"name":"specific","sharedTo":"bob","parameters":{"template":"ubuntu"}}`, 201)
	call(viewer, "GET", "/envs/specific", "", 200)
	call(owner, "PUT", "/envs/specific", `{"parameters":{"template":"new"}}`, 200)
	call(viewer, "GET", "/envs/specific", "", 200)
	call(owner, "POST", "/envs/specific/clone", `{"name":"not-shared"}`, 201)
	call(viewer, "GET", "/envs/not-shared", "", 404)
	call(owner, "DELETE", "/envs/specific", "", 200)
	call(owner, "DELETE", "/envs/not-shared", "", 200)
	call(owner, "PUT", env+"/visibility", share, 200)
	if err := definitions.Load(definitions.File); err != nil {
		t.Fatal(err)
	}
	call(owner, "POST", runs, `{"name":"run-a"}`, 202)
	if record := waitClusterEnvironmentReady(t, deployments, "run-a"); record.Public {
		t.Fatal("deployment inherited public parameters")
	}
	call(owner, "POST", runs, `{"name":"run-b","public":true}`, 202)
	if record := waitClusterEnvironmentReady(t, deployments, "run-b"); !record.Public || record.Spec.Public {
		t.Fatal("deployment visibility must be stored on the manager record only")
	}
	call(owner, "POST", env+"/clone", `{"name":"copy"}`, 201)
	call(viewer, "GET", "/envs/copy", "", 404)

	for _, actor := range []string{guest, viewer} {
		for _, path := range []string{"/envs", env} {
			body := call(actor, "GET", path, "", 200)
			if !strings.Contains(body, `"public":true`) || !strings.Contains(body, `"deploymentCount":1`) ||
				!strings.Contains(body, `"revision":1`) || strings.Contains(body, `"name":"copy"`) {
				t.Fatalf("unexpected public parameters: %s", body)
			}
		}
		for _, path := range []string{"/deployments", runs, "/environments"} {
			body := call(actor, "GET", path, "", 200)
			if strings.Contains(body, "run-a") || !strings.Contains(body, "run-b") || !strings.Contains(body, `"public":true`) {
				t.Fatalf("unexpected visible deployments at %s: %s", path, body)
			}
		}
		call(actor, "GET", run, "", 404)
		call(actor, "PUT", env+"/visibility", hide, 404)
		call(actor, "PUT", env, `{"parameters":{}}`, 404)
		call(actor, "POST", env+"/clone", `{"name":"other"}`, 201)
		clone, ok := definitions.Get("other")
		if !ok || clone.Owner != "bob" || clone.Public || clone.SharedTo != "" || clone.Revision != 1 ||
			!strings.Contains(string(clone.Parameters), `"template":"ubuntu"`) {
			t.Fatalf("unexpected clone of public parameters: %+v", clone)
		}
		call(owner, "GET", "/envs/other", "", 404)
		call(actor, "DELETE", "/envs/other", "", 200)
		if body := call(actor, "POST", env+"/placement", "{}", 200); !strings.Contains(body, `"template":"ubuntu"`) {
			t.Fatal(body)
		}
		call(actor, "DELETE", env, "", 404)
	}

	call(reader, "POST", env+"/clone", `{"name":"readonly"}`, 403)
	call(reader, "POST", env+"/placement", "{}", 403)
	call(reader, "POST", runs, `{"name":"readonly"}`, 403)
	// Public parameters authorize the saved template only. An override
	// cannot add a private template or a deploy key to the grant.
	if body := call(guest, "POST", runs, `{"name":"denied","overrides":{"template":"unrelated"}}`, 404); !strings.Contains(body, "template") {
		t.Fatal(body)
	}
	if body := call(guest, "POST", runs, `{"name":"denied","overrides":{"project":{"auth":{"type":"ssh_deploy_key","secretRef":"private-key"}}}}`, 404); !strings.Contains(body, "secret") {
		t.Fatal(body)
	}
	if _, ok := owners.GetResource(clusterResourceTemplate, "node-a", "ubuntu"); ok {
		t.Fatal("sharing modified the template ACL")
	}
	for _, tc := range []struct{ actor, name string }{{guest, "guest-run"}, {viewer, "token-run"}} {
		call(tc.actor, "POST", runs, `{"name":"`+tc.name+`","overrides":{"ttl":"1h"}}`, 202)
		record := waitClusterEnvironmentReady(t, deployments, tc.name)
		if record.Owner != "bob" || record.Spec.Owner != "bob" || len(record.Members) != 1 ||
			record.Members[0].Owner != "bob" || record.Public || record.SharedTo != "" || record.EnvRevision != 1 {
			t.Fatalf("unexpected deployment from public parameters: %+v", record)
		}
		call(owner, "GET", runs+"/"+tc.name, "", 404)
	}
	if def, ok := definitions.Get("lab"); !ok || def.Owner != "admin" || !def.Public || def.Revision != 1 ||
		strings.Contains(string(def.Parameters), "ttl") {
		t.Fatalf("source parameters changed: %+v", def)
	}
	call(owner, "PUT", env+"/visibility", hide, 200)
	call(guest, "POST", env+"/clone", `{"name":"revoked"}`, 404)
	call(guest, "POST", env+"/placement", "{}", 404)
	call(guest, "POST", runs, `{"name":"revoked"}`, 404)
	call(guest, "GET", runs+"/guest-run", "", 200)
	call(owner, "PUT", run+"/visibility", `{"public":null}`, 400)
	call(owner, "PUT", "/envs/other/deployments/run-a/visibility", share, 404)
	call(owner, "PUT", run+"/visibility", direct, 200)
	if err := deployments.Load(deployments.File); err != nil {
		t.Fatal(err)
	}
	for _, actor := range []string{guest, viewer} {
		for _, path := range []string{"/deployments", run, "/environments/run-a"} {
			if body := call(actor, "GET", path, "", 200); !strings.Contains(body, `"sharedTo":"bob"`) || !strings.Contains(body, `"detached":true`) {
				t.Fatal(body)
			}
		}
		call(actor, "GET", env, "", 404)
		call(actor, "GET", run+"/log", "", 404)
		call(actor, "PUT", run+"/visibility", share, 404)
		call(actor, "POST", run+"/renew", `{"ttl":"1h"}`, 404)
		call(actor, "POST", run+"/retry", "", 404)
		call(actor, "DELETE", run, "", 404)
	}
	call(owner, "PUT", run+"/visibility", hide, 200)
	call(viewer, "GET", run, "", 404)
	call(owner, "PUT", run+"/visibility", share, 200)
	if err := deployments.Load(deployments.File); err != nil {
		t.Fatal(err)
	}
	if err := definitions.Load(definitions.File); err != nil {
		t.Fatal(err)
	}
	for _, actor := range []string{guest, viewer} {
		call(actor, "GET", env, "", 404)
		call(actor, "GET", runs, "", 404)
		for _, path := range []string{"/deployments", run, "/environments/run-a"} {
			body := call(actor, "GET", path, "", 200)
			if !strings.Contains(body, `"public":true`) || !strings.Contains(body, `"detached":true`) {
				t.Fatalf("public run links to hidden source at %s: %s", path, body)
			}
		}
		call(actor, "GET", run+"/log", "", 404)
		call(actor, "GET", "/environments/run-a/log", "", 404)
		call(actor, "PUT", run+"/visibility", hide, 404)
		call(actor, "POST", run+"/renew", `{"ttl":"1h"}`, 404)
		call(actor, "POST", run+"/retry", "", 404)
		call(actor, "DELETE", run, "", 404)
	}
	call(reader, "PUT", run+"/visibility", hide, 403)
	call(owner, "DELETE", env, "", 200)
	call(owner, "PUT", run+"/visibility", hide, 200)
	call(guest, "GET", run, "", 404)
	call(owner, "GET", run, "", 200)

	// Password owners may change sharing. Replacing parameters without a
	// visibility field preserves their choice.
	call(guest, "POST", "/envs", `{"name":"mine","public":true}`, 201)
	call(owner, "GET", "/envs/mine", "", 200)
	call(guest, "PUT", "/envs/mine", `{"parameters":{"ttl":"2h"}}`, 200)
	call(owner, "GET", "/envs/mine", "", 200)
	call(guest, "PUT", "/envs/mine/visibility", hide, 200)
	call(guest, "POST", "/envs/mine/clone", `{"name":"mine-copy"}`, 201)
	call(guest, "POST", "/envs/mine/placement", "{}", 200)
	call(owner, "GET", "/envs/mine", "", 404)
}

func TestEnvironmentDeploymentReadsRepositoryManifest(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	clusterEnvironmentDefinitionFixture(t)
	deployments, nodeServer, _, _ := clusterEnvironmentFixture(t)
	router := federationRouter()
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: nodeServer.URL, Token: "tok",
		Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	oldReader := readEnvironmentDeploymentSource
	readEnvironmentDeploymentSource = func(context.Context, schema.EnvironmentDeploymentSource) ([]byte, error) {
		return []byte(`{"node":"node-a","template":"from-repo","ttl":"4h","executionTimeout":"2d","sshKeys":["ssh-ed25519 AAAABASE"],` +
			`"project":{"url":"https://github.com/danieldin95/polar-env.git"}}`), nil
	}
	t.Cleanup(func() { readEnvironmentDeploymentSource = oldReader })
	call := func(method, target, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, "http://lightstar"+target, "admin", password, body))
	}
	source := `"source":{"url":"https://github.com/danieldin95/polar-env.git",` +
		`"ref":"main","path":"env.json"}`
	w := call(http.MethodPost, "/api/v1/cluster/envs",
		`{"name":"repo-env",`+source+`,"parameters":{"template":"override"}}`)
	if w.Code != http.StatusCreated {
		t.Fatalf("save source env = %d %s", w.Code, w.Body.String())
	}
	w = call(http.MethodPost, "/api/v1/cluster/envs/repo-env/placement", "{}")
	var result struct {
		Defaults schema.ClusterEnvironmentCreate
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Defaults.Template != "override" ||
		result.Defaults.TTL != "4h" || result.Defaults.ExecutionTimeout != "2d" ||
		strings.Join(result.Defaults.SSHKeys, ",") != "ssh-ed25519 AAAABASE" || result.Defaults.Node != "" {
		t.Fatal(w.Code, w.Body.String())
	}
	w = call(http.MethodPost, "/api/v1/cluster/envs/repo-env/deployments",
		`{"name":"repo-run","overrides":{"clone":"full","ttl":"2h","project":{"ref":"feature"},"sshKeys":["ssh-ed25519 AAAATEMP"]}}`)
	if w.Code != http.StatusAccepted {
		t.Fatalf("deploy source env = %d %s", w.Code, w.Body.String())
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		record, ok := deployments.Get("repo-run")
		if ok && record.State == "ready" {
			if record.Spec.Template != "override" || record.Spec.Clone != "full" || record.Source == nil ||
				record.Source.Path != "env.json" || record.Spec.Project.Ref != "feature" || record.Spec.Project.Url == "" ||
				record.Spec.ExecutionTimeout != "2d" || strings.Join(record.Spec.SSHKeys, ",") != "ssh-ed25519 AAAATEMP" {
				t.Fatalf("resolved deployment = %+v", record)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("repo deployment not ready: %+v", record)
		}
		time.Sleep(10 * time.Millisecond)
	}
	w = call(http.MethodPost, "/api/v1/cluster/envs/repo-env/placement", "{}")
	if w.Code != 200 || strings.Contains(w.Body.String(), "AAAATEMP") || !strings.Contains(w.Body.String(), "AAAABASE") ||
		strings.Contains(w.Body.String(), "feature") {
		t.Fatal("deployment changed default parameters", w.Body.String())
	}
	data, _ := json.Marshal(deployments.List(""))
	if !strings.Contains(string(data), `"environment":"repo-env"`) {
		t.Fatalf("persisted deployment = %s", data)
	}
}

func TestEnvironmentPlacementAtDeployment(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	store := clusterEnvironmentDefinitionFixture(t)
	_, server, created, _ := clusterEnvironmentFixture(t)
	for _, name := range []string{"node-a", "node-b", "drained"} {
		injectNode(t, cluster, schema.ClusterNode{Name: name, URL: server.URL, Token: "test",
			Status: schema.NodeStatus{State: schema.NodeStateReady, Drain: name == "drained"}})
	}
	router := federationRouter()
	post := func(path, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest("POST", "http://lightstar/api/v1/cluster/envs"+path, "admin", password, body))
	}
	w := post("", `{"name":"lab","parameters":{"node":"old","template":"base","members":[{"name":"db","node":"old","dataDisks":[],"labels":{"role":"db"}},{"name":"web","template":"webvm"}],"project":{"url":"https://example.org/app.git"}}}`)
	if w.Code != 201 {
		t.Fatal(w.Body.String())
	}
	def, ok := store.Get("lab")
	if !ok || strings.Contains(string(def.Parameters), `"node"`) {
		t.Fatal("saved node assignment")
	}
	w = post("/lab/placement", "{}")
	var choices struct {
		Members, Nodes []string
		Defaults       schema.ClusterEnvironmentCreate
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &choices) != nil || strings.Join(choices.Members, ",") != "db,web" ||
		strings.Join(choices.Nodes, ",") != "node-a,node-b" || atomic.LoadInt32(created) != 0 ||
		len(choices.Defaults.Members) != 2 || choices.Defaults.Members[0].DataDisks == nil ||
		choices.Defaults.Members[1].DataDisks != nil || choices.Defaults.Members[0].Node != "" {
		t.Fatal(w.Body.String())
	}
	if w = post("/lab/deployments", `{"name":"run","overrides":{"sshKeys":["-----BEGIN PRIVATE KEY-----"]}}`); w.Code != 422 || atomic.LoadInt32(created) != 0 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w = post("/lab/deployments", `{"name":"run","memberNodes":{"unknown":"node-a"}}`); w.Code != 422 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w = post("/lab/deployments", `{"name":"run","memberNodes":{"db":"drained"}}`); w.Code != 409 {
		t.Fatal(w.Code, w.Body.String())
	}
	resolve := func(req schema.ClusterEnvironmentDeploymentCreate) schema.ClusterEnvironmentCreate {
		spec, _, err := resolveEnvironmentDeployment(context.Background(), def, req)
		if err != nil {
			t.Fatal(err)
		}
		return spec
	}
	spec := resolve(schema.ClusterEnvironmentDeploymentCreate{MemberNodes: map[string]string{"db": "node-b", "web": "node-a"}})
	if spec.Members[0].Node != "node-b" || spec.Members[1].Node != "node-a" || spec.Members[0].Labels["role"] != "db" || spec.Members[1].Template != "webvm" {
		t.Fatal(spec.Members)
	}
	auto := resolve(schema.ClusterEnvironmentDeploymentCreate{Name: "run-auto"})
	if auto.Node != "" || auto.Members[0].Node != "" || auto.Members[1].Node != "" {
		t.Fatal("placement leaked into later deployment")
	}
}

func TestEnvironmentPlacementAcrossCatalogs(t *testing.T) {
	store, a, b, _, _, _, password := vxlanManagerFixture(t)
	defs := clusterEnvironmentDefinitionFixture(t)
	a.setTemplate(schema.Template{Name: "ubuntu"})
	b.setTemplate(schema.Template{Name: "rocky"})
	params := json.RawMessage(`{"node":"old","project":{"url":"https://example.org/demo.git"},
		"members":[{"name":"db","template":"ubuntu","node":"old"},{"name":"web","template":"rocky"}],
		"networks":[{"name":"lab","prefix":"10.77.0.0/24"}]}`)
	if err := defs.Add(schema.ClusterEnvironmentDefinition{Name: "demo", Owner: "admin", Revision: 1, Parameters: params}); err != nil {
		t.Fatal(err)
	}
	w := serveAPI(federationRouter(), basicRequest("POST", "http://lightstar/api/v1/cluster/envs/demo/deployments", "admin", password, `{"name":"auto"}`))
	if w.Code != 202 {
		t.Fatal(w.Code, w.Body.String())
	}
	record := waitClusterEnvironment(t, store, "auto", func(r schema.ClusterEnvironmentRecord) bool { return r.State == "ready" })
	if len(record.Members) != 2 || record.Members[0].Node != "node-a" || record.Members[1].Node != "node-b" {
		t.Fatal(record.Members)
	}
}

func TestEnvironmentImportSnapshot(t *testing.T) {
	password := v1Fixture(t)
	clusterApiFixture(t)
	defs := clusterEnvironmentDefinitionFixture(t)
	runs, _, created, _ := clusterEnvironmentFixture(t)
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	reader := createTokenAsAdmin(t, router, password, `{"name":"read","scopes":["cluster:r"]}`)
	const target = "http://lightstar/api/v1/cluster/envs"
	post := func(body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest("POST", target+"/import", "admin", password, body))
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("Git is required for the local repository fixture")
	}
	repo := t.TempDir()
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
	}
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	git("init", "-b", "test")
	if err := os.MkdirAll(filepath.Join(repo, "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	for path, data := range map[string]string{
		"env.ceph.json": `{"name":"lab","node":"old-node","template":"ubuntu","ttl":"4h",
			"members":[{"name":"web","node":"old-node","dataDisks":[],"labels":{"role":"web"}}],
			"networks":[{"name":"lab","vni":10010,"segments":[{"node":"old-node"}]}],
			"project":{"url":"git@example.org:app.git","auth":{"type":"ssh_deploy_key","secretRef":"old-key"},"postCreate":"bash setup.sh"}}`,
		"env.project.json":       `{"template":"debian"}`,
		"env.bad.json":           "invalid",
		"env.large.json":         strings.Repeat(" ", maxEnvironmentManifestSize+1),
		"nested/env.hidden.json": "{}",
		"nested/env.json":        "{}",
		"env.json":               `{"template":"alpine"}`,
		"env..json":              "{}",
		"other.json":             "{}",
		"env.db.json.bak":        "{}",
	} {
		if err := os.WriteFile(filepath.Join(repo, path), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("env.ceph.json", filepath.Join(repo, "env.link.json")); err != nil {
		t.Fatal(err)
	}
	git("add", ".")
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Add test manifests")
	git("checkout", "--orphan", "empty")
	git("rm", "-rf", ".")
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Empty branch")
	t.Setenv("GIT_CONFIG_COUNT", "1")
	t.Setenv("GIT_CONFIG_KEY_0", "url.file://"+repo+".insteadOf")
	t.Setenv("GIT_CONFIG_VALUE_0", "https://example.invalid/config.git")
	t.Setenv("GIT_ALLOW_PROTOCOL", "file")
	const source = `{"url":"https://example.invalid/config.git","ref":"test"}`
	if w := serveAPI(router, bearerTokenRequest("POST", target+"/import", reader.Token, source)); w.Code != 403 {
		t.Fatal(w.Code)
	}
	for _, body := range []string{`{"url":"file:///tmp/test"}`, `{"url":"https://example.org/a","path":"../env.db.json"}`, `{"url":"https://example.org/a","path":"nested/env.db.json"}`, `{"url":"https://token@example.org/a"}`} {
		if w := post(body); w.Code != 422 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	w := post(source)
	var result struct {
		Files []environmentImportFile `json:"files"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || len(result.Files) != 5 {
		t.Fatal(w.Code, w.Body.String())
	}
	files := result.Files
	if files[0].Path != "env.bad.json" || files[0].Error == "" || files[0].Draft != nil ||
		files[1].Path != "env.ceph.json" || files[1].Draft == nil || files[1].Draft.Name != "lab" ||
		files[2].Path != "env.json" || files[2].Draft == nil || files[2].Draft.Name != "env" ||
		files[3].Path != "env.large.json" || files[3].Error == "" ||
		files[4].Path != "env.project.json" || files[4].Draft == nil || files[4].Draft.Name != "project" {
		t.Fatal(w.Body.String())
	}
	if len(defs.List("")) != 0 || len(runs.List("")) != 0 || atomic.LoadInt32(created) != 0 {
		t.Fatal("import allocated resources")
	}
	if strings.Contains(w.Body.String(), "old-node") || strings.Contains(w.Body.String(), "vni") || !strings.Contains(w.Body.String(), `"dataDisks":[]`) {
		t.Fatal(w.Body.String())
	}
	draft, err := json.Marshal(files[1].Draft)
	if err != nil {
		t.Fatal(err)
	}
	saved := serveAPI(router, basicRequest("POST", target, "admin", password, string(draft)))
	def, ok := defs.Get("lab")
	if saved.Code != 201 || !ok || def.Source != nil {
		t.Fatal(saved.Code, saved.Body.String())
	}
	spec, _, err := resolveEnvironmentDeployment(context.Background(), def, schema.ClusterEnvironmentDeploymentCreate{Name: "run"})
	if err != nil || spec.TTL != "4h" || spec.Project.Url != "https://example.org/app.git" || spec.Project.Auth.SecretRef != "" || spec.Project.PostCreate != "bash setup.sh" || spec.Members[0].Labels["role"] != "web" {
		t.Fatal(err, spec)
	}
	if w = post(`{"url":"https://example.invalid/config.git"}`); w.Code != 200 || !strings.Contains(w.Body.String(), `"files":[]`) {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, path := range []string{"env.json", "env.project.json"} {
		w = post(`{"url":"https://example.invalid/config.git","ref":"test","path":"` + path + `"}`)
		result.Files = nil
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || len(result.Files) != 1 ||
			result.Files[0].Path != path || result.Files[0].Draft == nil {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}

func TestEnvironmentImportManifest(t *testing.T) {
	repo, _ := url.Parse("https://example.org/team/env.git")
	for _, body := range []string{"null", "[]", "{}", "{}{}", `{"name":"empty"}`, `{"oops":true}`, `{"parameters":null}`, `{"sshKeys":["-----BEGIN OPENSSH PRIVATE KEY-----"]}`} {
		if _, err := importedEnvironment([]byte(body), repo); err == nil {
			t.Errorf("accepted %s", body)
		}
	}
	draft, err := importedEnvironment([]byte(`{"name":"wrapped","parameters":{"template":"ubuntu","node":"old"}}`), repo)
	if err != nil || draft.Name != "wrapped" || string(draft.Parameters) != `{"template":"ubuntu"}` {
		t.Fatal(err, draft)
	}
}

func TestEnvironmentImportProjectProtocol(t *testing.T) {
	repository, _ := url.Parse("https://example.org:8443/team/env.git")
	for input, expected := range map[string]string{
		"git@example.org:team/app.git":            "https://example.org:8443/team/app.git",
		"ssh://git@example.org:22/a/b.git":        "https://example.org:8443/a/b.git",
		"ssh://git@another.example.org:29418/app": "https://another.example.org/app",
		"https://other.example.org:9443/app":      "https://other.example.org:9443/app",
		"http://other.example.org/app":            "https://other.example.org/app",
	} {
		got, err := importedProjectURL(input, repository)
		if err != nil || got != expected {
			t.Errorf("%s: got %s %v", input, got, err)
		}
	}
	for _, input := range []string{"git@example.org:team/app.git", "ssh://git@example.org:22/app.git", "git+ssh://example.org/app"} {
		project := schema.EnvironmentProject{Url: input}
		if validateProjectKeys(project) == nil {
			t.Fatalf("unkeyed SSH repository %s", input)
		}
		project.Auth = schema.EnvironmentAuth{Type: "ssh_deploy_key", SecretRef: "test-key"}
		project.Auto = &schema.EnvironmentAuto{Url: "git@example.org:auto.git"}
		if err := validateProjectKeys(project); err != nil {
			t.Fatal(err)
		}
	}
}

func TestEnvironmentDeploymentIndependentSnapshot(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	defs := clusterEnvironmentDefinitionFixture(t)
	runs, nodeServer, _, _ := clusterEnvironmentFixture(t)
	injectNode(t, cluster, schema.ClusterNode{Name: "node-a", URL: nodeServer.URL, Token: "test",
		Status: schema.NodeStatus{State: schema.NodeStateReady}})
	router := federationRouter()
	call := func(method, path, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, "http://lightstar/api/v1/cluster/envs"+path, "admin", password, body))
	}
	old := readEnvironmentDeploymentSource
	t.Cleanup(func() { readEnvironmentDeploymentSource = old })
	reads := 0
	readEnvironmentDeploymentSource = func(context.Context, schema.EnvironmentDeploymentSource) ([]byte, error) {
		reads++
		return []byte(`{"project":{"url":"git@example.org:org/app.git"},"template":"ubuntu","ttl":"5h"}`), nil
	}
	if w := call("POST", "", `{"name":"ssh","parameters":{"project":{"url":"git@example.org:app.git"}}}`); w.Code != 422 {
		t.Fatal("SSH without key saved", w.Code)
	}
	if w := call("POST", "", `{"name":"lab","source":{"url":"https://example.org/env","path":"env.project.json"},"parameters":{}}`); w.Code != 201 {
		t.Fatal(w.Code, w.Body.String())
	}
	w := call("POST", "/lab/placement", "{}")
	var copy struct {
		Defaults    schema.ClusterEnvironmentCreate
		EnvID       string
		EnvRevision int
	}
	if json.Unmarshal(w.Body.Bytes(), &copy) != nil || copy.EnvRevision != 1 || copy.EnvID == "" || reads != 1 {
		t.Fatal(w.Body.String())
	}
	if w = call("PUT", "/lab", `{"source":{"url":"https://example.org/new","path":"env.new.json"},"parameters":{"template":"changed"}}`); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	submit := func() *httptest.ResponseRecorder {
		data, _ := json.Marshal(map[string]any{"name": "copy", "parameters": copy.Defaults, "node": "node-a", "envId": copy.EnvID, "envRevision": copy.EnvRevision})
		return call("POST", "/lab/deployments", string(data))
	}
	if w = submit(); w.Code != 422 || !strings.Contains(w.Body.String(), "deploy key") {
		t.Fatal(w.Code, w.Body.String())
	}
	copy.Defaults.Project.Url = "https://example.org/other.git"
	copy.Defaults.Project.Ref = "topic"
	copy.Defaults.SSHKeys = []string{"ssh-ed25519 AAAACOPY"}
	if w = submit(); w.Code != 202 {
		t.Fatal(w.Code, w.Body.String())
	}
	record := waitClusterEnvironment(t, runs, "copy", func(r schema.ClusterEnvironmentRecord) bool { return r.State == "ready" })
	def, _ := defs.Get("lab")
	if reads != 1 || record.EnvRevision != 1 || record.EnvID != copy.EnvID || record.Source != nil ||
		record.Spec.Template != "ubuntu" || record.Spec.Project.Ref != "topic" || strings.Join(record.Spec.SSHKeys, ",") != "ssh-ed25519 AAAACOPY" ||
		def.Revision != 2 || strings.Contains(string(def.Parameters), "topic") {
		t.Fatal(reads, record, def)
	}
}

func TestParameterCatalogSharing(t *testing.T) {
	v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	defs := clusterEnvironmentDefinitionFixture(t)
	server := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/node/templates":
			writeTestJSON(t, w, schema.ListTemplate{Items: []schema.Template{{Name: "base", Image: "ubuntu"}, {Name: "db", Image: "foreign"}, {Name: "other", Image: "hidden"}}})
		case "/api/v1/node/images":
			writeTestJSON(t, w, schema.ListImage{Items: []schema.Image{{Name: "ubuntu"}, {Name: "old"}, {Name: "foreign"}, {Name: "hidden"}}})
		case "/api/v1/secret":
			writeTestJSON(t, w, schema.ListSecret{Items: []schema.Secret{{Name: "login", Type: "ssh_public_key", PublicKey: "ssh-ed25519 AAAA"}, {Name: "deploy", Type: "ssh_deploy_key", PublicKey: "ssh-ed25519 AAAA"}, {Name: "private", Type: "ssh_public_key", PublicKey: "ssh-ed25519 BBBB"}}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	injectNode(t, cluster, schema.ClusterNode{Name: "node-a", URL: server.URL, Token: "tok", Status: schema.NodeStatus{State: schema.NodeStateReady}})
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	if err := owners.SetResource(clusterResourceImage, "node-a", "foreign", "foreign", "alice", "admin"); err != nil {
		t.Fatal(err)
	}
	if err := defs.Add(schema.ClusterEnvironmentDefinition{Name: "lab", Owner: "admin", SharedTo: "bob", Parameters: json.RawMessage(`{"template":"base","members":[{"name":"web"},{"name":"db","template":"db"},{"name":"legacy","image":"old"}],"sshKeys":["ssh-ed25519 AAAA"],"project":{"auth":{"type":"ssh_deploy_key","secretRef":"deploy"},"auto":{"auth":{"type":"ssh_deploy_key","secretRef":"deploy"}}}}`)}); err != nil {
		t.Fatal(err)
	}
	check := func(path string, want string) {
		t.Helper()
		w := serveAPI(router, basicRequest("GET", "http://lightstar/api/v1/cluster/"+path+"?node=node-a", "bob", "bob-secret", ""))
		var list struct {
			Items []struct {
				Name                  string
				ViaParameters, Public bool
			}
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &list) != nil {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		var names []string
		for _, item := range list.Items {
			if !item.ViaParameters || item.Public {
				t.Fatalf("unexpected grant: %+v", item)
			}
			names = append(names, item.Name)
		}
		if strings.Join(names, ",") != want {
			t.Fatalf("%s: want %s; got %s", path, want, w.Body.String())
		}
	}
	check("templates", "base,db")
	check("images", "old,ubuntu")
	check("secrets", "login")
	bob := schema.User{Name: "bob", Type: "guest"}
	if sharedParameterCatalog(bob).canDeploy(bob, clusterResourceTemplate, "node-a", "base") || sharedParameterCatalog(schema.User{Name: "alice", Type: "guest"}).reads("admin", clusterResourceTemplate, "base") {
		t.Fatal("direct share exceeded read-only recipient access")
	}
	if err := defs.Add(schema.ClusterEnvironmentDefinition{Name: "also", Owner: "admin", Public: true, Parameters: json.RawMessage(`{"template":"base"}`)}); err != nil {
		t.Fatal(err)
	}
	current, _ := defs.Get("lab")
	if err := defs.SetVisibility(current, false, ""); err != nil {
		t.Fatal(err)
	}
	check("templates", "base")
	check("images", "ubuntu")
	check("secrets", "")
	if !sharedParameterCatalog(bob).canDeploy(bob, clusterResourceTemplate, "node-a", "base") {
		t.Fatal("public deployment unavailable")
	}
	current, _ = defs.Get("also")
	if _, err := defs.Del(current); err != nil {
		t.Fatal(err)
	}
	check("templates", "")
	check("images", "")
	if err := defs.Add(schema.ClusterEnvironmentDefinition{Name: "forged", Owner: "alice", Public: true, Parameters: json.RawMessage(`{"template":"base","image":"hidden"}`)}); err != nil {
		t.Fatal(err)
	}
	check("templates", "")
	check("images", "")
}
