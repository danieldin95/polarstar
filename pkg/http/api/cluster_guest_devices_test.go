package api

import (
	"net/http"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestGuestDeviceProxy(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	owners := clusterOwnersFixture(t)
	if err := owners.Set("node-a", "vm1", "demo", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	if err := owners.SetResourceVisibility(clusterResourceNetwork, "node-a", "shared", "shared", "admin", true, "admin"); err != nil {
		t.Fatal(err)
	}
	ok := jsonReply(map[string]int{"code": 0})
	server, captured := fakeFederationNode(t, map[string]http.HandlerFunc{
		"GET /api/v1/node/instances/vm1":                       jsonReply(schema.Instance{UUID: "vm1", Name: "demo"}),
		"GET /api/v1/node/instances/vm2":                       jsonReply(schema.Instance{UUID: "vm2", Owner: "alice", Public: true}),
		"GET /api/v1/node/networks/shared":                     jsonReply(schema.Network{Name: "shared", Bridge: "br0"}),
		"GET /api/v1/node/networks/private":                    jsonReply(schema.Network{Name: "private", Bridge: "br1", Owner: "bob", Public: true}),
		"POST /api/instance/vm1/disk":                          ok,
		"DELETE /api/instance/vm1/disk/vdb":                    ok,
		"POST /api/instance/vm1/interface":                     ok,
		"DELETE /api/instance/vm1/interface/52:54:00:11:22:33": ok,
		"POST /api/instance/vm1/snapshot":                      ok,
		"PUT /api/instance/vm1/snapshot/clean/revert":          ok,
		"DELETE /api/instance/vm1/snapshot/clean":              ok,
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "node-a", URL: server.URL, Token: "lst_proxy",
		Status: schema.NodeStatus{State: schema.NodeStateReady}})
	router := tokenRoleRouter(true)
	Cluster{}.Router(router)
	writer := createTokenAsAdmin(t, router, password, `{"name":"write","user":"bob","scopes":["owner-admin"]}`)
	reader := createTokenAsAdmin(t, router, password, `{"name":"read","user":"bob","scopes":["cluster:r"]}`)
	for _, tc := range []struct {
		token, method, path, body string
		status                    int
	}{
		{"", "POST", "vm1/disk", `{"bus":"virtio","size":"10","sizeUnit":"GiB","seq":"2"}`, 200},
		{writer.Token, "DELETE", "vm1/disk/vdb", "", 200},
		{"", "POST", "vm1/interface", `{"network":"shared","source":"br0","seq":"2","model":"virtio"}`, 200},
		{"", "DELETE", "vm1/interface/52:54:00:11:22:33", "", 200},
		{writer.Token, "POST", "vm1/snapshot", `{"name":"clean"}`, 200},
		{"", "PUT", "vm1/snapshot/clean/revert", "", 200},
		{"", "DELETE", "vm1/snapshot/clean", "", 200},
		{"", "POST", "vm2/snapshot", `{"name":"clean"}`, 404},
		{writer.Token, "DELETE", "vm2/disk/vdb", "", 404},
		{reader.Token, "POST", "vm1/disk", "{}", 403},
		{writer.Token, "POST", "vm1/disk", `{"source":"/private.iso"}`, 403},
		{"", "POST", "vm1/disk", `{"size":"-1","sizeUnit":"GiB"}`, 400},
		{"", "POST", "vm1/disk", `{"datastore":"private"}`, 403},
		{"", "POST", "vm1/interface", `{"type":"hostdev","source":"vf0"}`, 403},
		{writer.Token, "POST", "vm1/interface", `{"network":"shared","source":"br1"}`, 403},
		{"", "POST", "vm1/interface", `{"network":"private","source":"br1"}`, 403},
		{"", "DELETE", "vm1", "", 403},
		{writer.Token, "PUT", "vm1/disk/vdb/revert", "", 403},
	} {
		path := "/api/instance/" + tc.path
		target := "http://lightstar/api/v1/nodes/node-a/proxy" + path
		r := basicRequest(tc.method, target, "bob", "bob-secret", tc.body)
		if tc.token != "" {
			r = bearerTokenRequest(tc.method, target, tc.token, tc.body)
		}
		w := serveAPI(router, r)
		if w.Code != tc.status {
			t.Fatalf("%s %s = %d, want %d: %s", tc.method, path, w.Code, tc.status, w.Body.String())
		}
		writes := 0
		for len(captured) > 0 {
			got := nextCapturedRequest(t, captured)
			if got.Method == "GET" {
				continue
			}
			writes++
			if got.Path != path || got.Body != tc.body || got.Method != tc.method {
				t.Fatalf("unexpected forwarded request %+v", got)
			}
		}
		if (tc.status == 200 && writes != 1) || (tc.status != 200 && writes != 0) {
			t.Fatalf("%s %s sent %d writes", tc.method, path, writes)
		}
		if record, ok := owners.Get("node-a", "vm1"); !ok || record.Owner != "bob" {
			t.Fatalf("%s %s changed VM ownership", tc.method, path)
		}
	}
}
