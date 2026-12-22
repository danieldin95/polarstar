package api

import (
	"net/http"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/janitor"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Hold the first delete at the external boundary. Exercise other API paths
// while the first call is live without using sleeps or a real hypervisor.
func TestConcurrencyLightDeleteAndRenew(t *testing.T) {
	password := automationFixture(t)
	router := v1Router()
	fakeV1Lookup(t, map[string]*compute.Domain{"first": {Name: "first", UUID: "vm1"}})
	for _, name := range []string{"first", "second"} {
		if err := service.SERVICE.Environments.Add(schema.Environment{Name: name, InstanceName: name, Owner: "admin", ExpiresAt: "2020-01-02T00:00:00Z"}); err != nil {
			t.Fatal(err)
		}
	}
	old := deleteInstance
	entered, release := make(chan struct{}), make(chan struct{})
	finished := make(chan int, 1)
	deleteInstance = func(dom *compute.Domain) (int, error) { close(entered); <-release; return 0, nil }
	defer func() { deleteInstance = old }()
	request := func(method, path string) int {
		req := basicRequest(method, "http://lightstar/api/v1/environment/"+path, "admin", password, `{"ttl":"2h"}`)
		return serveAPI(router, req).Code
	}
	go func() { finished <- request(http.MethodDelete, "first") }()
	select {
	case <-entered:
	case status := <-finished:
		t.Fatalf("first delete returned %d", status)
	case <-time.After(30 * time.Second):
		close(release)
		t.Fatal("delete did not reach hypervisor")
	}
	for _, op := range []struct {
		method, path string
		want         int
	}{
		{"POST", "first/renew", 409}, {"DELETE", "first", 409}, {"POST", "second/renew", 200},
	} {
		if status := request(op.method, op.path); status != op.want {
			t.Errorf("%s %s: %d", op.method, op.path, status)
		}
	}
	close(release)
	if status := <-finished; status != 200 {
		t.Fatal(status)
	}
	if status := request("POST", "first/renew"); status != 404 {
		t.Fatalf("renew after delete: %d", status)
	}
}

func TestConcurrencyLightStaleSweep(t *testing.T) {
	automationFixture(t)
	deleted := fakeDeleteInstance(t)
	fakeV1Lookup(t, map[string]*compute.Domain{"vm": {Name: "vm", UUID: "uuid"}})
	expired := time.Now().UTC().Truncate(time.Second).Add(-time.Hour)
	if err := service.SERVICE.Meta.Set(service.InstanceMeta{Name: "vm", ExpiresAt: expired.Format(time.RFC3339)}); err != nil {
		t.Fatal(err)
	}
	stale := instanceJanitorItems()[0]
	if err := service.SERVICE.Meta.Update("vm", func(m *service.InstanceMeta) { m.ExpiresAt = expired.Add(2 * time.Hour).Format(time.RFC3339) }); err != nil {
		t.Fatal(err)
	}
	if err := removeJanitorItem(stale); err != janitor.ErrSkipped {
		t.Fatal(err)
	}
	if err := service.SERVICE.Meta.Del("vm"); err != nil {
		t.Fatal(err)
	}
	if err := service.SERVICE.Meta.Set(service.InstanceMeta{Name: "vm", ExpiresAt: expired.Format(time.RFC3339)}); err != nil {
		t.Fatal(err)
	}
	reaper := instanceReaper(0, func() []janitor.Item { return []janitor.Item{stale} })
	if result := reaper.Sweep(); len(result.Reclaimed) != 0 || len(result.Failed) != 0 {
		t.Fatalf("obsolete expiry was counted: %+v", result)
	}
	if len(*deleted) != 0 {
		t.Fatal("sweep deleted a renewed guest")
	}
}

func TestConcurrencyPolarResourceGuards(t *testing.T) {
	password := v1Fixture(t)
	clusterApiFixture(t)
	clusterOwnersFixture(t)
	definitions := clusterEnvironmentDefinitionFixture(t)
	deployments, _, _, _ := clusterEnvironmentFixture(t)
	if err := definitions.Add(schema.ClusterEnvironmentDefinition{Name: "lab", ID: "def", Owner: "admin", Revision: 1, Parameters: []byte("{}")}); err != nil {
		t.Fatal(err)
	}
	if err := deployments.Add(schema.ClusterEnvironmentRecord{Name: "run", Environment: "lab", Owner: "admin", State: "ready", TaskID: "ct-x", EnvRevision: 1, EnvID: "def"}); err != nil {
		t.Fatal(err)
	}
	router := federationRouter()
	request := func(method, path, body, version string, want int) {
		t.Helper()
		r := basicRequest(method, "http://lightstar/api/v1/cluster/envs/lab"+path, "admin", password, body)
		if version != "" {
			r.Header.Set("If-Match", `"`+version+`"`)
		}
		w := serveAPI(router, r)
		if w.Code != want {
			t.Fatalf("%s %s = %d want %d: %s", method, path, w.Code, want, w.Body.String())
		}
	}
	def, _ := definitions.Get("lab")
	request("PUT", "/visibility", `{"public":true}`, def.Version, 200)
	request("DELETE", "", "", def.Version, 409)
	request("PUT", "", `{"parameters":{}}`, def.Version, 409)
	request("PUT", "/visibility", `{"public":false}`, def.Version, 409)
	if !deploymentOps.try("run") {
		t.Fatal("busy before operation")
	}
	defer deploymentOps.release("run")
	request("PUT", "/deployments/run/visibility", `{"public":true}`, "", 409)
	request("DELETE", "/deployments/run", "", "", 409)
	request("POST", "/deployments/run/renew", `{"ttl":"1h"}`, "", 409)
	request("GET", "/deployments/run", "", "", 200)
	request("PUT", "/visibility", `{"public":false}`, "", 200)
}

func TestConcurrencyPolarOwnerVersion(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	server, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/instances/vm1": jsonReply(schema.Instance{Name: "app", UUID: "vm1"}),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "node-a", URL: server.URL, Token: "tok", Status: schema.NodeStatus{State: schema.NodeStateReady}})
	router := federationRouter()
	set := func(body string, want int) string {
		t.Helper()
		w := serveAPI(router, basicRequest("PUT", "http://lightstar/api/v1/cluster/instances/vm1/owner?node=node-a", "admin", password, body))
		if w.Code != want {
			t.Fatalf("assignment=%d want %d: %s", w.Code, want, w.Body.String())
		}
		return w.Header().Get("ETag")
	}
	if tag := set(`{"owner":"admin","public":true}`, 200); tag == "" {
		t.Fatal("missing ACL tag")
	}
	old, _ := owners.Get("node-a", "vm1")
	set(`{"owner":"bob","public":false,"version":"`+old.Version+`"}`, 200)
	set(`{"owner":"admin","public":true,"version":"`+old.Version+`"}`, 409)
	current, _ := owners.Get("node-a", "vm1")
	if current.Version == old.Version || current.Owner != "bob" || current.Public || current.SharedTo != "" {
		t.Fatal(current)
	}
}

func TestConcurrencyGuestReservation(t *testing.T) {
	password := automationFixture(t)
	router := v1Router()
	dom := &compute.Domain{Name: "vm-2", UUID: "uuid-2"}
	if !tryGuest(dom) {
		t.Fatal("unexpected guest conflict")
	}
	defer releaseGuest(dom)
	if tryGuest(&compute.Domain{Name: "alias", UUID: dom.UUID}) {
		t.Fatal("UUID alias bypassed guard")
	}
	if !guestOps.try("alias") {
		t.Fatal("failed reservation leaked its name")
	}
	guestOps.release("alias")
	for _, item := range []struct{ path, body string }{
		{"batch", `{"count":2,"namePrefix":"vm-"}`},
		{"?async=true", `{"name":"vm-2"}`},
	} {
		path := "http://lightstar/api/v1/instance"
		if item.path == "batch" {
			path += "/"
		}
		w := serveAPI(router, basicRequest("POST", path+item.path, "admin", password, item.body))
		if w.Code != http.StatusConflict {
			t.Fatalf("%s = %d %s", path, w.Code, w.Body.String())
		}
	}
	if !guestOps.try("vm-1") {
		t.Fatal("failed batch leaked its first name")
	}
	guestOps.release("vm-1")
}

func TestConcurrencyLightMetadataVersion(t *testing.T) {
	password := automationFixture(t)
	dom := &compute.Domain{Name: "vm", UUID: "uuid-1"}
	fakeV1Lookup(t, map[string]*compute.Domain{"vm": dom, "uuid-1": dom})
	if err := service.SERVICE.Meta.Set(service.InstanceMeta{Name: "vm", Owner: "admin"}); err != nil {
		t.Fatal(err)
	}
	before, _ := service.SERVICE.Meta.Get("vm")
	router := v1Router()
	renew := func(id, ttl string, want int) string {
		t.Helper()
		r := basicRequest("POST", "http://lightstar/api/v1/instance/"+id+"/renew", "admin", password, `{"ttl":"`+ttl+`"}`)
		r.Header.Set("If-Match", `"`+before.Version+`"`)
		w := serveAPI(router, r)
		if w.Code != want {
			t.Fatalf("renew: %d %s", w.Code, w.Body.String())
		}
		return w.Header().Get("ETag")
	}
	tag := renew("uuid-1", "2h", 200)
	renew("vm", "1h", 409)
	current, _ := service.SERVICE.Meta.Get("vm")
	if tag != `"`+current.Version+`"` || current.Owner != "admin" || before.Version == current.Version {
		t.Fatal(current)
	}
}
