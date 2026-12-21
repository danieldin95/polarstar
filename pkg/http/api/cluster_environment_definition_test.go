package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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
	if atomic.LoadInt32(created) != 2 || len(environmentDeployments("shared")) != 2 {
		t.Fatalf("created=%d deployments=%d", atomic.LoadInt32(created), len(environmentDeployments("shared")))
	}

	w = call(http.MethodPost, "/api/v1/cluster/envs/shared/clone", `{"name":"shared-copy"}`)
	if w.Code != http.StatusCreated {
		t.Fatalf("clone env = %d %s", w.Code, w.Body.String())
	}
	copy, ok := definitions.Get("shared-copy")
	if !ok || copy.Revision != 1 || len(environmentDeployments(copy.Name)) != 0 ||
		!strings.Contains(string(copy.Parameters), `"template":"ubuntu"`) {
		t.Fatalf("cloned definition = %+v", copy)
	}

	w = call(http.MethodDelete, "/api/v1/cluster/envs/shared", "")
	if w.Code != http.StatusConflict {
		t.Fatalf("delete env in use = %d %s", w.Code, w.Body.String())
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
		return []byte(`{"node":"node-a","template":"from-repo",` +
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
	w = call(http.MethodPost, "/api/v1/cluster/envs/repo-env/deployments",
		`{"name":"repo-run","overrides":{"clone":"full"}}`)
	if w.Code != http.StatusAccepted {
		t.Fatalf("deploy source env = %d %s", w.Code, w.Body.String())
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		record, ok := deployments.Get("repo-run")
		if ok && record.State == "ready" {
			if record.Spec.Template != "override" || record.Spec.Clone != "full" || record.Source == nil ||
				record.Source.Path != "env.json" {
				t.Fatalf("resolved deployment = %+v", record)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("repo deployment not ready: %+v", record)
		}
		time.Sleep(10 * time.Millisecond)
	}
	data, _ := json.Marshal(deployments.List(""))
	if !strings.Contains(string(data), `"environment":"repo-env"`) {
		t.Fatalf("persisted deployment = %s", data)
	}
}
