package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestDeploymentPower(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	store, _, _, _ := clusterEnvironmentFixture(t)
	record := environmentTestRecord()
	record.Environment, record.EnvRevision, record.Public = "app", 1, true
	record.Members = append(record.Members, schema.ClusterEnvironmentMember{
		Node: "b", Name: "db", Instance: "uuid-1", InstanceName: "lab-db", State: "ready", Owner: "bob",
	})
	if err := store.Add(record); err != nil {
		t.Fatal(err)
	}
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	owner := createTokenAsAdmin(t, router, password, `{"name":"owner","user":"bob","scopes":["env:rw"]}`).Token
	other := createTokenAsAdmin(t, router, password, `{"name":"other","scopes":["env-automation"]}`).Token
	reader := createTokenAsAdmin(t, router, password, `{"name":"reader","scopes":["cluster:r"]}`).Token
	var mu sync.Mutex
	states := map[string]string{"a": "shutoff", "b": "running"}
	var calls []string
	for _, m := range record.Members {
		server := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			switch r.Method + " " + r.URL.Path {
			case "GET /api/v1/instance/uuid-1":
				writeTestJSON(t, w, schema.Instance{Name: m.InstanceName, UUID: m.Instance, State: states[m.Node],
					Labels: map[string]string{EnvironmentLabel: m.InstanceName}})
			case "POST /api/v1/node/instances/uuid-1/action":
				var body struct {
					Action string `json:"action"`
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				calls = append(calls, m.Node+"-"+body.Action)
				switch body.Action {
				case "shutdown":
					states[m.Node] = "shutoff"
				case "start":
					states[m.Node] = "running"
				default:
					t.Errorf("unexpected action %s", body.Action)
				}
				writeTestJSON(t, w, map[string]string{"message": "success"})
			default:
				t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		injectNode(t, cluster, schema.ClusterNode{Name: m.Node, URL: server.URL, Status: schema.NodeStatus{State: schema.NodeStateReady}})
	}
	const path = "/api/v1/cluster/envs/app/deployments/lab/power"
	const a = `{"node":"a","instance":"uuid-1"}`
	const b = `{"node":"b","instance":"uuid-1"}`
	call := func(token, action, targets string, want int) string {
		t.Helper()
		w := serveAPI(router, bearerTokenRequest("POST", path, token, `{"action":"`+action+`","targets":[`+targets+`]}`))
		if w.Code != want {
			t.Fatalf("%s: got %d %s, want %d", action, w.Code, w.Body.String(), want)
		}
		var resp struct {
			Items []deploymentPowerResult `json:"items"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		var results []string
		for _, it := range resp.Items {
			results = append(results, it.Node+"-"+it.Status)
		}
		return strings.Join(results, ",")
	}
	call(reader, "shutdown", b, 403)
	call(other, "shutdown", b, 404)
	call(owner, "destroy", b, 400)
	call(owner, "shutdown", b+","+b, 409)
	call(owner, "shutdown", b+`,{"node":"wrong","instance":"uuid-1"}`, 409)
	if got := call(owner, "start", a+","+b, 200); got != "a-submitted,b-skipped" {
		t.Fatal(got)
	}
	if got := call(owner, "reboot", b, 200); got != "b-submitted" {
		t.Fatal(got)
	}
	key := managedResource{clusterResourceInstance, "b", "uuid-1"}
	if !managerOps.try(key) {
		t.Fatal("cannot simulate busy guest")
	}
	got := call(owner, "shutdown", a+","+b, 200)
	managerOps.release(key)
	if got != "a-submitted,b-busy" {
		t.Fatal(got)
	}
	if err := store.Update("lab", func(r *schema.ClusterEnvironmentRecord) {
		r.ExpiresAt = time.Now().Add(-time.Minute).Format(time.RFC3339)
	}); err != nil {
		t.Fatal(err)
	}
	if got := call(owner, "start", a, 200); got != "a-expired" {
		t.Fatal(got)
	}
	if got := call(owner, "reboot", b, 200); got != "b-expired" {
		t.Fatal(got)
	}
	if got := call(owner, "shutdown", b, 200); got != "b-submitted" {
		t.Fatal(got)
	}
	mu.Lock()
	defer mu.Unlock()
	if got := strings.Join(calls, ","); got != "a-start,b-shutdown,b-start,a-shutdown,b-shutdown" {
		t.Fatalf("commands: %s", got)
	}
}
