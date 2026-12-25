package openlan

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const policyJSON = `{
"bridge":"192.168.231.1/24","listen":"100.100.5.254:18004","vpn":"192.168.232.0/24",
"nodes":{
 "local":{"prefix":"192.168.236.0/24","nexthop":"local"},
 "remote":{"prefix":"192.168.251.0/24","nexthop":"100.100.5.250"}
}}`

func policyFile(t *testing.T, s string) string {
	t.Helper()
	d := t.TempDir()
	if err := os.WriteFile(filepath.Join(d, "host.json"), []byte(s), 0600); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestHostPolicy(t *testing.T) {
	for from, to := range map[string]string{
		"192.168.232.0/24": "fd00::/64",
		"192.168.231.1/24": "192.168.232.1/24",
		"192.168.251.0/24": "192.168.236.0/25",
		"100.100.5.250":    "192.168.251.1",
		"100.100.5.254":    "192.168.236.11",
	} {
		if _, err := loadHostPolicy(policyFile(t, strings.ReplaceAll(policyJSON, from, to))); err == nil {
			t.Errorf("accepted %s", to)
		}
	}
	policy, err := loadHostPolicy(policyFile(t, policyJSON))
	if err != nil {
		t.Fatal(err)
	}
	c := Client{host: policy}
	vpn := policy.VPN.String()
	prefixes := []netip.Prefix{policy.Nodes["local"].Prefix, policy.Nodes["remote"].Prefix}
	names := []string{"local", "remote"}
	got, err := c.PlanNodes(names, prefixes, "disable", vpn)
	if err != nil || len(got.Routes) != 2 || got.Routes[0].NextHop != "192.168.231.1" || got.Routes[1].NextHop != "100.100.5.250" || got.OpenVPN.Listen != policy.Listen.String() {
		t.Fatalf("%+v %v", got, err)
	}
	if _, err := c.PlanNodes([]string{"remote", "local"}, prefixes, "disable", vpn); err == nil {
		t.Fatal("accepted swapped nodes")
	}
	if _, err := c.PlanNodes(names, prefixes, "openvpn", vpn); err != nil {
		t.Fatal("switch-managed SNAT", err)
	}
	if _, err := c.PlanNodes(names, prefixes, "disable", "10.11.0.0/24"); err == nil {
		t.Fatal("accepted unapproved VPN pool")
	}
}

func TestHostNetworkConflicts(t *testing.T) {
	policy, err := loadHostPolicy(policyFile(t, policyJSON))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ bridge, pool string }{
		{"", "192.168.232.0/24"},
		{"169.254.169.1/32", "192.168.232.0/24"},
		{"192.168.236.1/24", "192.168.232.0/24"},
		{"192.168.232.1/24", "192.168.232.0/24"},
		{DefaultBridge, "192.168.251.0/24"},
		{DefaultBridge, "0.0.0.0/0"},
	} {
		if _, err := policy.forNetwork(State{BridgeAddress: tc.bridge, OpenVPN: &VPN{Subnet: tc.pool}}); err == nil {
			t.Errorf("accepted conflicting or unsafe network %+v", tc)
		}
	}
}

func TestHostBridgeChangesBeforeApply(t *testing.T) {
	policy, err := loadHostPolicy(policyFile(t, policyJSON))
	if err != nil {
		t.Fatal(err)
	}
	bridge := DefaultBridge
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Errorf("unexpected write %s", r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]any{"name": "polar", "config": map[string]any{
			"bridge": map[string]string{"address": bridge}, "snat": "openvpn"}})
	})
	client.host = policy
	ctx := context.Background()
	_, live, err := client.ReadNetwork(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want, err := live.Plan([]netip.Prefix{policy.Nodes["local"].Prefix}, "openvpn", policy.VPN.String())
	if err != nil || want.Routes[0].NextHop != "169.254.169.254" {
		t.Fatal("missing live bridge next hop", err)
	}
	bridge = "10.94.0.1/24"
	if _, err := live.Apply(ctx, want); !errors.Is(err, ErrPlanChanged) {
		t.Fatal("stale bridge was not rejected", err)
	}
	if client.HostPolicy().Bridge.String() != "192.168.231.1/24" {
		t.Fatal("live addresses replaced the creation defaults")
	}
}

func TestHostRouteRefresh(t *testing.T) {
	policy, err := loadHostPolicy(policyFile(t, policyJSON))
	if err != nil {
		t.Fatal(err)
	}
	vpn := VPN{Listen: policy.Listen.String(), Protocol: "tcp", Subnet: policy.VPN.String(), State: "running"}
	var routes []Route
	refreshed := false
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/network/polar":
			json.NewEncoder(w).Encode(map[string]any{"name": "polar", "config": map[string]any{
				"bridge": map[string]any{"address": policy.Bridge.String()}, "snat": "disable", "routes": routes, "openvpn": vpn}})
			vpn.State = "running"
		case "POST /api/network/polar/route":
			var route Route
			if err := json.NewDecoder(r.Body).Decode(&route); err != nil {
				t.Error(err)
			}
			routes = append(routes, route)
			io.WriteString(w, "true")
		case "POST /api/network/polar/openvpn/restart":
			if refreshed {
				t.Error("unexpected second restart")
			}
			refreshed = true
			vpn.State = "stopped"
			io.WriteString(w, "true")
		case "PUT /api/network/polar":
			if !refreshed {
				t.Error("saved stale push routes")
			}
			io.WriteString(w, `"success"`)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	})
	client.host = policy
	want, err := client.PlanNodes([]string{"remote"}, []netip.Prefix{policy.Nodes["remote"].Prefix}, "disable", vpn.Subnet)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		got, err := client.Apply(context.Background(), want)
		if err != nil || got.OpenVPN == nil || got.OpenVPN.State != "running" {
			t.Fatalf("listener not ready: %+v %v", got, err)
		}
	}
}

func TestEditHostListener(t *testing.T) {
	policy, err := loadHostPolicy(policyFile(t, policyJSON))
	if err != nil {
		t.Fatal(err)
	}
	initial := VPN{Listen: policy.Listen.String(), Protocol: "tcp", Subnet: policy.VPN.String(), State: "running"}
	var current *VPN
	current = &initial
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/network/polar":
			json.NewEncoder(w).Encode(map[string]any{"name": "polar", "config": map[string]any{
				"snat": "disable", "bridge": map[string]string{"address": policy.Bridge.String()}, "openvpn": current}})
		case "DELETE /api/network/polar/openvpn":
			current = nil
			io.WriteString(w, "true")
		case "POST /api/network/polar/openvpn":
			var next VPN
			if current != nil || json.NewDecoder(r.Body).Decode(&next) != nil {
				t.Error("expected replacement")
			}
			if next.Listen == "0.0.0.0:1195" {
				http.Error(w, "bind failed", 400)
				return
			}
			next.State = "running"
			current = &next
			io.WriteString(w, "true")
		case "PUT /api/network/polar":
			io.WriteString(w, `"success"`)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	})
	client.host = policy
	ctx := context.Background()
	plan, _ := client.Plan(nil, "disable", policy.VPN.String())
	for _, value := range []string{":0", ":80", "8.8.8.8:18004", ":65536", "https://localhost:1194"} {
		if client.SetListener(ctx, &plan, value) == nil {
			t.Errorf("accepted %s", value)
		}
	}
	if err := client.SetListener(ctx, &plan, ":1194"); err != nil {
		t.Fatal(err)
	}
	got, err := client.Apply(ctx, plan)
	if err != nil || got.OpenVPN.Listen != "0.0.0.0:1194" {
		t.Fatalf("edit failed: %+v %v", got, err)
	}
	if err := client.SetListener(ctx, &plan, ":1195"); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Apply(ctx, plan); err == nil {
		t.Fatal("expected bind error")
	}
	restored, err := client.Read(ctx)
	if err != nil || restored.OpenVPN == nil || restored.OpenVPN.Listen != "0.0.0.0:1194" {
		t.Fatal("failed to restore listener")
	}
}

func TestSingleAddressBridge(t *testing.T) {
	data := strings.Replace(policyJSON, `"bridge":"192.168.231.1/24",`, "", 1)
	p, err := loadHostPolicy(policyFile(t, data))
	if err != nil || p.Bridge.String() != "169.254.169.254/32" || p.nextHop("192.168.236.0/24") != "169.254.169.254" {
		t.Fatalf("default bridge: %v %v", p, err)
	}
	for _, invalid := range []string{"169.254.169.254/24", "169.254.169.1/32", "100.100.5.254/32"} {
		if _, err := loadHostPolicy(policyFile(t, strings.Replace(policyJSON, "192.168.231.1/24", invalid, 1))); err == nil {
			t.Errorf("unexpected bridge %s", invalid)
		}
	}
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"name":"polar","config":{"snat":"disable","bridge":{"address":"10.94.0.1/24"}}}`)
	})
	plan, err := c.Plan(nil, "disable", "10.94.0.0/24")
	if err != nil {
		t.Fatal("old subnet should not be reserved for new installations", err)
	}
	if _, err = c.Preview(context.Background(), plan); err == nil || !strings.Contains(err.Error(), "overlaps") {
		t.Fatal("expected live bridge conflict", err)
	}
}
