package api

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestNetworkTemplateReferences(t *testing.T) {
	templates := []schema.Template{
		{Name: "named", Interfaces: []schema.Interface{{Network: "lab", Source: "old"}, {Network: "lab"}}},
		{Name: "legacy", Interfaces: []schema.Interface{{Source: "virbr1"}}},
		{Name: "other", Interfaces: []schema.Interface{{Network: "private", Source: "virbr1"}}},
		{Name: "pci", Interfaces: []schema.Interface{{Type: "hostdev", Source: "virbr1"}}},
		{Name: "default"},
	}
	for _, tc := range []struct{ name, bridge, want string }{
		{"lab", "virbr1", "named,legacy"}, {"private", "virbr0", "other,default"}, {"unused", "old", ""},
	} {
		if got := strings.Join(networkTemplateReferences(templates, tc.name, tc.bridge), ","); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestNetworkTemplateProtection(t *testing.T) {
	password := automationFixture(t)
	clusterApiFixture(t)
	clusterNetworkFixture(t)
	router := federationRouter()
	Network{}.Router(router)
	dir := t.TempDir()
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	actions := filepath.Join(dir, "actions")
	t.Setenv("NETWORK_ACTIONS", actions)
	const script = `#!/bin/sh
if [ "$1" = "--connect" ]; then shift 2; fi
case "$1" in
  uri|net-list) ;;
  net-name) [ "$2" = "lab" ] || exit 1; echo lab ;;
  net-uuid) echo 11111111-2222-3333-4444-555555555555 ;;
  net-dumpxml) echo '<network><name>lab</name><bridge name="virbr1"/></network>' ;;
  net-destroy|net-undefine) echo "$1" >> "$NETWORK_ACTIONS" ;;
  *) exit 1 ;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "virsh"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tpl := range []schema.Template{
		{Name: "dev", Interfaces: []schema.Interface{{Network: "lab", Source: "virbr9"}}},
		{Name: "legacy", Interfaces: []schema.Interface{{Source: "virbr1"}}},
	} {
		if err := service.SERVICE.Templates.Add(tpl); err != nil {
			t.Fatal(err)
		}
	}
	const legacy = "/api/network/11111111-2222-3333-4444-555555555555"
	for _, tc := range []struct{ method, path, body string }{
		{"DELETE", legacy, ""}, {"PUT", legacy + "/remove", ""},
		{"DELETE", "/api/v1/node/networks/lab", ""},
		{"POST", "/api/v1/node/networks/lab/action", `{"action":"remove"}`},
		{"DELETE", "/api/v1/cluster/networks/lab?node=localhost", ""},
		{"POST", "/api/v1/cluster/networks/lab/action", `{"node":"localhost","action":"remove"}`},
	} {
		t.Run(tc.path, func(t *testing.T) {
			if err := os.WriteFile(actions, nil, 0600); err != nil {
				t.Fatal(err)
			}
			req := basicRequest(tc.method, "http://lightstar"+tc.path, "admin", password, tc.body)
			w := serveAPI(router, req)
			if w.Code != 409 || !strings.Contains(w.Body.String(), `"templates":["dev","legacy"]`) || !strings.Contains(w.Body.String(), `"forceAllowed":true`) {
				t.Fatalf("protected: %d %s", w.Code, w.Body.String())
			}
			if got, err := os.ReadFile(actions); err != nil || len(got) > 0 {
				t.Fatalf("unexpected actions: %q %v", got, err)
			}
			q := req.URL.Query()
			q.Set("force", "true")
			req.URL.RawQuery = q.Encode()
			w = serveAPI(router, basicRequest(tc.method, req.URL.String(), "admin", password, tc.body))
			if w.Code != 200 {
				t.Fatalf("forced: %d %s", w.Code, w.Body.String())
			}
			if got, err := os.ReadFile(actions); err != nil || string(got) != "net-destroy\nnet-undefine\n" {
				t.Fatalf("forced actions: %q %v", got, err)
			}
		})
	}
	// The network conflict is still reported without exposing private template names.
	w := serveAPI(router, basicRequest("DELETE", "http://lightstar"+legacy+"?force=false", "bob", "bob-secret", ""))
	if w.Code != 409 || strings.Contains(w.Body.String(), "legacy") || strings.Contains(w.Body.String(), "dev") {
		t.Fatalf("unexpected conflict for guest: %d %s", w.Code, w.Body.String())
	}

	// Force leaves templates unchanged. Removing the last reference restores ordinary deletion.
	for _, name := range []string{"dev", "legacy"} {
		if ok, err := service.SERVICE.Templates.Del(name); err != nil || !ok {
			t.Fatalf("missing template after force: %s, %v", name, err)
		}
	}
	w = serveAPI(router, basicRequest("DELETE", "http://lightstar"+legacy, "admin", password, ""))
	if w.Code != 200 {
		t.Fatalf("unreferenced: %d %s", w.Code, w.Body.String())
	}
}

func TestClusterRemoteNetworkTemplateProtection(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	clusterNetworkFixture(t)
	router := federationRouter()
	respond := func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("force") != "true" {
			statusReply(409, `{"error":{"code":"network_in_use","forceAllowed":true,"network":"lab","templates":["dev"]}}`)(w, r)
			return
		}
		ResponseMsg(w, 0, "success")
	}
	server, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
		"DELETE /api/v1/node/networks/lab":      respond,
		"POST /api/v1/node/networks/lab/action": respond,
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "node-a", URL: server.URL})
	for _, tc := range []struct{ method, path, body string }{
		{"DELETE", "lab?node=node-a", ""},
		{"POST", "lab/action?node=node-a", `{"node":"node-a","action":"remove"}`},
	} {
		target := "http://lightstar/api/v1/cluster/networks/" + tc.path
		w := serveAPI(router, basicRequest(tc.method, target, "admin", password, tc.body))
		if w.Code != 409 || !strings.Contains(w.Body.String(), `"templates":["dev"]`) {
			t.Fatalf("protected: %d %s", w.Code, w.Body.String())
		}
		w = serveAPI(router, basicRequest(tc.method, target+"&force=true", "admin", password, tc.body))
		if w.Code != 200 {
			t.Fatalf("forced: %d %s", w.Code, w.Body.String())
		}
	}
}
