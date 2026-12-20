package api

import (
	"net/http"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestTemplateNetworkBindings(t *testing.T) {
	nets := templateNetworks{{Name: "private", Bridge: "virbr1"}, {Name: "other", Bridge: "virbr0"}}
	nics := []schema.Interface{{Network: "private", Source: "virbr0"}, {Source: "virbr1"},
		{Network: "other"}, {Source: "eth-br"}, {Network: "mesh", Source: "vr-10000"}}
	if err := nets.bindLocal(nics); err != nil {
		t.Fatal(err)
	}
	if nics[0].Source != "virbr1" || nics[1].Network != "private" || nics[2].Source != "virbr0" ||
		nics[3].Network != "" || nics[3].Source != "eth-br" || nics[4].Source != "vr-10000" {
		t.Fatalf("unexpected local bindings: %+v", nics)
	}
	if err := nets.bindLocal([]schema.Interface{{Network: "gone", Source: "virbr0"}}); err == nil {
		t.Fatal("a missing named network must not fall back to its old bridge")
	}
}

func TestCatalogCopyRejectsUnresolvedNetwork(t *testing.T) {
	server, captured := fakeFederationNode(t, map[string]http.HandlerFunc{})
	src := schema.ClusterNode{Name: "src"}
	dst := schema.ClusterNode{Name: "dst", URL: server.URL, Token: "lst_dst"}
	for _, tc := range []struct {
		name string
		nic  schema.Interface
		want string
	}{
		{"missing", schema.Interface{Network: "private", Source: "virbr0"}, "private"},
		{"ambiguous source", schema.Interface{Source: "virbr0"}, "multiple networks"},
		{"ambiguous target", schema.Interface{Network: "data"}, "multiple bridges"},
		{"private target", schema.Interface{Network: "hidden"}, "not available"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := catalogCopyRun{target: dst, actor: schema.User{Name: "alice"}, networks: map[string]templateNetworks{
				"src": {{Name: "private", Bridge: "virbr0"}, {Name: "other", Bridge: "virbr0"}},
				"dst": {{Name: "data", Bridge: "virbr0"}, {Name: "data", Bridge: "virbr1"}, {Name: "hidden", Bridge: "br-hidden", Owner: "bob"}},
			}}
			err := run.copyTemplate(src, schema.Template{Name: "test", Interfaces: []schema.Interface{tc.nic}})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
	if len(captured) != 0 {
		t.Fatal("a template with unresolved networks was posted")
	}
}
