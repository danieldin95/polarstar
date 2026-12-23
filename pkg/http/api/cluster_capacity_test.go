package api

import (
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestClusterCreateInstanceCapacity(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	clusterOwnersFixture(t)
	router := federationRouter()
	var ram, disk atomic.Uint64
	var creates atomic.Int32
	server, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/templates":                 jsonReply(schema.ListTemplate{Items: []schema.Template{{Name: "tpl", Image: "img", DefaultMem: 4096, MinDisk: "30GiB"}}}),
		"GET /api/v1/node/images":                    jsonReply(schema.ListImage{Items: []schema.Image{{Name: "img", Datastore: "source", File: "images/base.qcow2"}}}),
		"GET /api/v1/node/datastores/source/volumes": jsonReply(schema.Volumes{Items: []schema.Volume{{Name: "base.qcow2", Capacity: 10 << 30}}}),
		"GET /api/v1/node/facts": func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("fresh") != "true" {
				t.Error("missing fresh facts request")
			}
			writeTestJSON(t, w, schema.NodeFacts{Memory: schema.NodeMemory{AvailableMiB: ram.Load(), FreeMiB: 100, TotalMiB: 8192}})
		},
		"GET /api/v1/node/datastores/target": func(w http.ResponseWriter, r *http.Request) {
			writeTestJSON(t, w, schema.DataStore{Name: "target", Capacity: 100 << 30, Available: disk.Load()})
		},
		"POST /api/v1/node/instances": func(w http.ResponseWriter, r *http.Request) {
			creates.Add(1)
			writeTestJSON(t, w, schema.Instance{Name: "vm", UUID: "created"})
		},
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "n", URL: server.URL})
	call := func(method, path, body string, status int, message string) {
		t.Helper()
		before := creates.Load()
		w := serveAPI(router, basicRequest(method, "http://polar/api/v1/"+path, "admin", password, body))
		if w.Code != status || !strings.Contains(w.Body.String(), message) {
			t.Fatalf("%s %s = %d %s", method, body, w.Code, w.Body.String())
		}
		if status != 201 && before != creates.Load() {
			t.Fatal("refused VM forwarded to node")
		}
	}
	const vm = `{"node":"n","name":"vm","template":"tpl","datastore":"target","start":"false"}`
	const create = "cluster/instances"
	call("POST", "nodes/n/proxy/api/v1/node/instances", vm, 403, "quota_requires_manager")
	call("GET", "nodes/n", "", 200, `"memMiB":1024,"diskGiB":20`)
	ram.Store(5119)
	disk.Store(50 << 30)
	call("POST", create, vm, 409, "insufficient_memory")
	ram.Store(5120)
	disk.Store((50 << 30) - 1)
	call("POST", create, vm, 409, `"shortfall":"1 B"`)
	disk.Store(50 << 30)
	call("POST", create, vm, 201, "created")
	call("PATCH", "nodes/n", `{"reserved":{"memMiB":1023}}`, 400, "invalid_node_reservation")
	call("PATCH", "nodes/n", `{"reserved":{"diskGiB":19}}`, 400, "invalid_node_reservation")
	call("PATCH", "nodes/n", `{"reserved":{"memMiB":2048,"diskGiB":21}}`, 200, `"diskGiB":21`)
	var saved service.Cluster
	if err := saved.Load(cluster.Dir); err != nil {
		t.Fatal(err)
	}
	if n, ok := saved.Get("n"); !ok || n.Reserved.MemMiB != 2048 || n.Reserved.DiskGiB != 21 {
		t.Fatalf("node policy was not persisted: %+v", n.Reserved)
	}
	call("POST", create, vm, 409, `"reserved":"2.00 GiB"`)
	ram.Store(6144)
	call("POST", create, vm, 409, `"reserved":"21.00 GiB"`)
	call("POST", create, `{"node":"n","name":"vm","maxMem":1048576,"datastore":"target","disks":[{"size":"10","sizeUnit":"GiB"},{"size":"20","sizeUnit":"GiB"},{"source":"/dev/sr0"}]}`, 409, "insufficient_disk")
	call("POST", create, `{"node":"n","name":"vm","maxMem":1048576,"datastore":"unknown"}`, 503, "capacity_unavailable")
	key := managedResource{clusterResourceNode, "n", "n"}
	if !managerOps.try(key) {
		t.Fatal("node still busy")
	}
	defer managerOps.release(key)
	call("POST", create, vm, 409, "resource_busy")
	if creates.Load() != 1 {
		t.Fatal("expected one successful create")
	}
}
