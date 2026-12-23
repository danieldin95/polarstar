package api

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestDeploymentVMStates(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	defs := clusterEnvironmentDefinitionFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	if err := defs.Add(schema.ClusterEnvironmentDefinition{Name: "app", ID: "id", Owner: "bob"}); err != nil {
		t.Fatal(err)
	}
	run := environmentTestRecord()
	run.Environment, run.EnvID, run.EnvRevision = "app", "id", 1
	run.Members = append(run.Members, schema.ClusterEnvironmentMember{
		Name: "db", Node: "a", Owner: "bob", State: "ready", Instance: "uuid-db", InstanceName: "lab-db"})
	if err := store.Add(run); err != nil {
		t.Fatal(err)
	}
	inventory := schema.ListInstance{Items: []schema.Instance{
		{UUID: "uuid-db", Name: "lab-db", Labels: map[string]string{EnvironmentLabel: "lab-db"}},
		{UUID: "uuid-1", Name: "lab-worker", Labels: map[string]string{EnvironmentLabel: "lab-worker"}},
	}}
	node, calls := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/instances": jsonReply(&inventory),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: node.URL, Token: "node-secret"})
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	token := createTokenAsAdmin(t, router, password, `{"name":"owner","user":"bob","scopes":["env:rw"]}`).Token
	check := func(want, db, worker string) {
		t.Helper()
		for _, path := range []string{"/deployments", "/envs/app/deployments"} {
			resp := serveAPI(router, bearerTokenRequest("GET", "/api/v1/cluster"+path, token, ""))
			var list struct {
				Items []schema.ClusterEnvironmentRecord
			}
			if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &list) != nil || len(list.Items) != 1 ||
				list.Items[0].State != want || len(list.Items[0].Members) != 2 ||
				list.Items[0].Members[0].State != worker || list.Items[0].Members[1].State != db {
				t.Fatalf("%s: want %s (%s, %s), got %s", path, want, worker, db, resp.Body)
			}
			if nextCapturedRequest(t, calls).Path != "/api/v1/node/instances" {
				t.Fatal("expected node inventory")
			}
			expectNoCapturedRequest(t, calls)
		}
	}
	for _, state := range []string{"running", "shutoff", "paused", "crashed"} {
		inventory.Items[0].State, inventory.Items[1].State = state, state
		check(state, state, state)
	}
	inventory.Items[0].State, inventory.Items[1].State = "running", "shutoff"
	check("mixed", "running", "shutoff")
	inventory.Items[1].Labels[EnvironmentLabel] = "replacement"
	check("unknown", "running", "unknown")
	inventory.Items = nil
	check("unknown", "unknown", "unknown")
	if saved, _ := store.Get("lab"); saved.State != "ready" || saved.Members[0].State != "ready" {
		t.Fatal("live VM state changed the provisioning ledger")
	}
}

func TestDeploymentVMStatePreservesLifecycle(t *testing.T) {
	clusterApiFixture(t)
	records := []schema.ClusterEnvironmentRecord{}
	for _, state := range []string{"creating", "deleting", "failed", "partial", "degraded", "ready"} {
		run := environmentTestRecord()
		run.State = state
		records = append(records, run)
	}
	refreshDeploymentStates(bearerTokenRequest("GET", "/api/v1/cluster/deployments", "", ""), records)
	for i, state := range []string{"creating", "deleting", "failed", "partial", "degraded", "unknown"} {
		if records[i].State != state {
			t.Fatalf("missing node: got %s, want %s", records[i].State, state)
		}
	}
}
