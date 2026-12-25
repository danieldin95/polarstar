package api

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

const openLANURL = "http://polar/api/v1/cluster/openlan"

func openLANFixture(t *testing.T, h http.HandlerFunc) (string, string) {
	t.Helper()
	password := v1Fixture(t)
	old := localNodeEnabled
	SetLocalNodeEnabled(false)
	t.Cleanup(func() { SetLocalNodeEnabled(old) })
	cluster := clusterApiFixture(t)
	for name, addr := range map[string]string{"a": "10.88.0.1", "b": "10.88.0.65", "same": "10.88.0.1", "bad": "192.0.2.1"} {
		node, _ := fakeFederationNode(t, map[string]http.HandlerFunc{
			"GET /api/v1/node/networks/private": func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer lst_remote_service_token" {
					t.Error("wrong node credentials")
				}
				writeTestJSON(t, w, schema.Network{Name: "private", Address: addr, Netmask: "255.255.255.192", Mode: "nat", State: "active"})
			},
		})
		injectNode(t, cluster, schema.ClusterNode{Name: name, URL: node.URL})
	}
	sw := httptest.NewTLSServer(h)
	t.Cleanup(sw.Close)
	dir := t.TempDir()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: sw.Certificate().Raw})
	for file, data := range map[string][]byte{"ca.crt": ca, "token": []byte("test.credential\n")} {
		if err := os.WriteFile(filepath.Join(dir, file), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("POLARSTAR_OPENLAN_DIR", dir)
	t.Setenv("POLARSTAR_OPENLAN_URL", sw.URL)
	t.Setenv("POLARSTAR_OPENLAN_TRANSIT", "172.31.255.0/29")
	t.Setenv("POLARSTAR_OPENLAN_GATEWAY", "172.31.255.1")
	return password, dir
}

func TestOpenLANConsole(t *testing.T) {
	password, dir := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"name":"polar","config":{"snat":"disable"}}`)
	})
	endpoint, err := url.Parse(os.Getenv("POLARSTAR_OPENLAN_URL"))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("POLARSTAR_OPENLAN_DIR", "")
	if OpenLANEnabled() || serveAPI(federationRouter(), basicRequest("GET", openLANURL, "admin", password, "")).Code != 404 {
		t.Fatal("unconfigured manager exposed OpenLAN")
	}
	t.Setenv("POLARSTAR_OPENLAN_DIR", dir)
	router := federationRouter()
	for _, tc := range []struct{ override, want string }{
		{"", ""},
		{"https://console.example.org/openlan/", "https://console.example.org/openlan/"},
		{"http://console.example.org", ""},
		{"javascript:alert(1)", ""},
		{"https://user:secret@console.example.org", ""},
		{"https://console.example.org/?token=secret", ""},
	} {
		t.Setenv("POLARSTAR_OPENLAN_CONSOLE_URL", tc.override)
		w := serveAPI(router, basicRequest("GET", openLANURL, "admin", password, ""))
		var state struct{ ConsoleURL, ConsolePort string }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &state) != nil ||
			state.ConsoleURL != tc.want || state.ConsolePort != endpoint.Port() ||
			strings.Contains(w.Body.String(), "secret") || strings.Contains(w.Body.String(), endpoint.Hostname()) {
			t.Fatalf("unexpected console settings: %d %s", w.Code, w.Body.String())
		}
	}
}

func TestOpenLANFirstConnection(t *testing.T) {
	password, dir := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/api/network/polar" || r.Header.Get("Authorization") != "Bearer manual-token" {
			t.Error("unexpected Switch operation")
		}
		io.WriteString(w, `{"name":"polar","config":{"snat":"disable","bridge":{"address":"192.168.231.1/24"}}}`)
	})
	endpoint := os.Getenv("POLARSTAR_OPENLAN_URL")
	ca, err := os.ReadFile(filepath.Join(dir, "ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"DIR", "URL", "GATEWAY", "TRANSIT"} {
		t.Setenv("POLARSTAR_OPENLAN_"+name, "")
	}
	router := federationRouter()
	call := func(method, path, body string, status int) string {
		t.Helper()
		w := serveAPI(router, basicRequest(method, openLANURL+path, "admin", password, body))
		data := w.Body.String()
		if w.Code != status || strings.Contains(data, "manual-token") || strings.Contains(data, "BEGIN CERTIFICATE") {
			t.Fatalf("%s %s: unexpected status or sensitive response (%d)", method, path, w.Code)
		}
		return data
	}
	if w := serveAPI(router, basicRequest("GET", openLANURL+"/connection", "bob", "bob-secret", "")); w.Code != 403 {
		t.Fatal("guest can read settings")
	}
	if !strings.Contains(call("GET", "/connection", "", 200), `"manual":true`) {
		t.Fatal("missing manual setup")
	}
	call("GET", "", "", 404)
	input := map[string]any{"url": endpoint, "token": "manual-token"}
	noCA, _ := json.Marshal(input)
	// The fixture is self-signed. Omitting the CA attempts a verified TLS connection.
	call("PUT", "/connection", string(noCA), 502)
	input["insecure"] = true
	unverified, _ := json.Marshal(input)
	call("POST", "/connection/test", string(unverified), 200)
	if OpenLANEnabled() {
		t.Fatal("test activated OpenLAN")
	}
	call("PUT", "/connection", string(unverified), 200)
	router = federationRouter()
	if !strings.Contains(call("GET", "/connection", "", 200), `"insecure":true`) {
		t.Fatal("missing saved Insecure flag")
	}
	call("GET", "", "", 200)
	call("POST", "/connection/test", string(noCA), 200)
	input["insecure"] = false
	input["ca"] = string(ca)
	body, _ := json.Marshal(input)
	call("POST", "/connection/test", string(body), 200)
	call("PUT", "/connection", string(body), 200)
	if !strings.Contains(call("GET", "/connection", "", 200), `"insecure":false`) {
		t.Fatal("failed to restore certificate verification")
	}
	call("PUT", "/connection", `{"url":"`+endpoint+`","insecure":true}`, 422)
	call("PUT", "/connection", `{"url":"`+endpoint+`"}`, 200)
	if !OpenLANEnabled() || !strings.Contains(call("GET", "", "", 200), "192.168.231.1/24") {
		t.Fatal("saved connection did not activate")
	}
	call("GET", "/connection", "", 200)
	router = federationRouter()
	call("GET", "", "", 200)
	SetLocalNodeEnabled(true)
	router = federationRouter()
	call("GET", "/connection", "", 404)
}

func TestOpenLANPrivateRoutesSNATAndVPN(t *testing.T) {
	// Match the OpenLAN /api/network/{id} envelope and the different
	// response types returned by its route, SNAT, OpenVPN and save APIs.
	const base = "/api/network/polar"
	const a = `{"prefix":"10.88.0.0/26","nexthop":"172.31.255.1","metric":600}`
	const b = `{"prefix":"10.88.0.64/26","nexthop":"172.31.255.1","metric":600}`
	const vpn = `{"listen":"0.0.0.0:1194","protocol":"tcp","subnet":"10.93.0.0/24"}`
	var routes []string
	var listener json.RawMessage
	scope := "disable"
	var operations []string
	password, _ := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test.credential" || r.URL.RawQuery != "" || !strings.HasPrefix(r.URL.Path, base) {
			t.Error("wrong switch authorization or path")
		}
		body, _ := io.ReadAll(r.Body)
		body = bytes.TrimSpace(body)
		op := r.Method + " " + strings.TrimPrefix(r.URL.Path, base)
		if r.Method != "GET" {
			operations = append(operations, strings.TrimSpace(op))
		}
		switch op {
		case "GET ":
			config := map[string]any{"snat": scope, "routes": json.RawMessage("[" + strings.Join(routes, ",") + "]"), "openvpn": listener, "crypt": map[string]string{"secret": "private-data"}}
			writeTestJSON(t, w, map[string]any{"name": "polar", "config": config})
		case "POST /snat":
			var req struct {
				Scope string `json:"scope"`
			}
			if json.Unmarshal(body, &req) != nil || (req.Scope != "openvpn" && req.Scope != "disable") {
				t.Error("invalid SNAT payload")
			}
			scope = req.Scope
			writeTestJSON(t, w, "success")
		case "POST /route":
			if string(body) != a && string(body) != b {
				t.Errorf("unexpected route %s", body)
			}
			routes = append(routes, string(body))
			writeTestJSON(t, w, true)
		case "DELETE /route":
			routes = slices.DeleteFunc(routes, func(s string) bool { return s == string(body) })
			writeTestJSON(t, w, true)
		case "POST /openvpn", "PUT /openvpn":
			if string(body) != vpn {
				t.Errorf("unexpected OpenVPN settings %s", body)
			}
			listener = body
			writeTestJSON(t, w, true)
		case "DELETE /openvpn":
			listener = nil
			writeTestJSON(t, w, true)
		case "PUT ":
			writeTestJSON(t, w, "success")
		default:
			t.Errorf("unexpected operation %s", op)
			w.WriteHeader(404)
		}
	})
	router := federationRouter()
	call := func(body, ops string) {
		t.Helper()
		operations = nil
		method := "PUT"
		if body == "" {
			method = "GET"
		}
		w := serveAPI(router, basicRequest(method, openLANURL, "admin", password, body))
		if w.Code != 200 || strings.Contains(w.Body.String(), "private-data") || strings.Contains(w.Body.String(), "credential") || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("response %d %s", w.Code, w.Body.String())
		}
		if strings.Join(operations, ",") != ops {
			t.Fatalf("operations %v, expected %s", operations, ops)
		}
	}
	const desired = `{"nodes":["a","b"],"openvpnSubnet":"10.93.0.0/24"}`
	w := serveAPI(router, basicRequest("POST", openLANURL+"/plan", "admin", password, desired))
	var preview struct {
		Revision string `json:"revision"`
		Desired  struct {
			SNAT   string            `json:"snat"`
			Routes []json.RawMessage `json:"routes"`
		} `json:"desired"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &preview) != nil || preview.Revision == "" ||
		preview.Desired.SNAT != "openvpn" || len(preview.Desired.Routes) != 2 || len(operations) != 0 || strings.Contains(w.Body.String(), "private-data") {
		t.Fatalf("unsafe preview: %s %v", w.Body.String(), operations)
	}
	confirmed := strings.TrimSuffix(desired, "}") + `,"revision":"` + preview.Revision + `"}`
	call(confirmed, "POST /snat,POST /route,POST /route,POST /openvpn,PUT")
	operations = nil
	w = serveAPI(router, basicRequest("PUT", openLANURL, "admin", password, confirmed))
	if w.Code != 409 || len(operations) != 0 {
		t.Fatalf("stale plan: %d %v", w.Code, operations)
	}
	call("", "")
	call(desired, "PUT")
	call(`{"nodes":["a"],"snat":"disable","openvpnSubnet":"10.93.0.0/24"}`, "POST /snat,DELETE /route,PUT /openvpn,PUT")
	call(`{"nodes":[],"snat":"disable","openvpnSubnet":""}`, "DELETE /openvpn,DELETE /route,PUT")
}

func TestOpenLANRejectBeforeSwitch(t *testing.T) {
	password, _ := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected call to switch"); w.WriteHeader(403) })
	router := federationRouter()
	for _, bad := range []string{
		`{"nodes":["a","same"],"snat":"disable","openvpnSubnet":"10.93.0.0/24"}`,
		`{"nodes":["b"],"snat":"disable","openvpnSubnet":"10.88.0.0/24"}`,
		`{"nodes":["a"],"snat":"enable","openvpnSubnet":"10.93.0.0/24"}`,
		`{"nodes":["a"],"snat":"disable","openvpnSubnet":"172.31.255.0/24"}`,
		`{"nodes":["bad"],"snat":"disable","openvpnSubnet":"10.93.0.0/24"}`,
		`{"nodes":["a"],"snat":"disable","openvpnSubnet":"169.254.169.254/32"}`,
		`{"nodes":[],"snat":"disable","openvpnSubnet":"0.0.0.0/0"}`,
		`{"nodes":[],"snat":"disable","openvpnSubnet":"","url":"https://example.org"}`,
		`{"nodes":[],"snat":"disable"}`,
	} {
		w := serveAPI(router, basicRequest("PUT", openLANURL, "admin", password, bad))
		if w.Code != 422 && w.Code != 400 {
			t.Errorf("accepted invalid request %s: %d", bad, w.Code)
		}
	}
	token := createToken(t, tokenRoleRouter(true), password, `{"name":"limited","scopes":["cluster:rw"],"expires":"1h"}`)
	for _, method := range []string{"GET", "PUT", "POST"} {
		url := openLANURL
		if method == "POST" {
			url += "/plan"
		}
		req := httptest.NewRequest(method, url, nil)
		req.Header.Set("Authorization", "Bearer "+token.Token)
		if w := serveAPI(router, req); w.Code != 403 {
			t.Errorf("limited token = %d", w.Code)
		}
		if w := serveAPI(router, basicRequest(method, url, "bob", "bob-secret", "")); w.Code != 403 {
			t.Errorf("guest = %d", w.Code)
		}
	}
	SetLocalNodeEnabled(true)
	if w := serveAPI(federationRouter(), basicRequest("GET", openLANURL, "admin", password, "")); w.Code != 404 {
		t.Errorf("embedded manager = %d", w.Code)
	}
}

func TestOpenLANAuthRotationAndFailedReadback(t *testing.T) {
	password, dir := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer rotated" {
			http.Error(w, "private-data", 401)
			return
		}
		if r.Method == "GET" {
			io.WriteString(w, `{"name":"polar","config":{"snat":"disable"}}`)
		} else if r.URL.Path == "/api/network/polar" {
			writeTestJSON(t, w, "success")
		} else {
			writeTestJSON(t, w, true)
		}
	})
	router := federationRouter()
	call := func(method, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, openLANURL, "admin", password, body))
	}
	w := call("GET", "")
	if w.Code != 502 || !strings.Contains(w.Body.String(), "401") || strings.Contains(w.Body.String(), "private-data") {
		t.Fatal(w.Body.String())
	}
	if err := os.WriteFile(filepath.Join(dir, "token"), []byte("rotated"), 0600); err != nil {
		t.Fatal(err)
	}
	if w = call("GET", ""); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	w = call("PUT", `{"nodes":["a"],"snat":"disable","openvpnSubnet":"10.93.0.0/24"}`)
	if w.Code != 502 || !strings.Contains(w.Body.String(), "readback") {
		t.Fatal(w.Body.String())
	}
}

func TestOpenLANConnectionSettings(t *testing.T) {
	missing := true
	unavailable := false
	creates := 0
	password, _ := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("Authorization")
		if token != "Bearer test.credential" && token != "Bearer fresh-secret" && token != "Bearer create-secret" {
			http.Error(w, "invalid-secret", 401)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /api/network/polar":
			if unavailable {
				http.Error(w, "offline", 502)
				return
			}
			if missing {
				http.Error(w, "polar", 404)
				return
			}
			io.WriteString(w, `{"name":"polar","config":{"snat":"openvpn","bridge":{"address":"169.254.169.254/32"}}}`)
		case "POST /api/network":
			b, _ := io.ReadAll(r.Body)
			if token != "Bearer create-secret" || !strings.Contains(string(b), `"snat":"openvpn"`) ||
				!strings.Contains(string(b), "169.254.169.254/32") || !strings.Contains(string(b), `"name":"polar"`) {
				t.Error("unexpected network creation")
			}
			creates++
			missing = false
			writeTestJSON(t, w, "success")
		case "PUT /api/network/polar":
			writeTestJSON(t, w, "success")
		default:
			t.Error("unexpected request")
			w.WriteHeader(400)
		}
	})
	router := federationRouter()
	call := func(method, suffix, body string, code int) string {
		t.Helper()
		w := serveAPI(router, basicRequest(method, openLANURL+"/connection"+suffix, "admin", password, body))
		data := w.Body.String()
		if w.Code != code || strings.Contains(data, "secret") || strings.Contains(data, "credential") {
			t.Fatalf("%d %s", w.Code, data)
		}
		return data
	}
	url := os.Getenv("POLARSTAR_OPENLAN_URL")
	info := call("GET", "", "", 200)
	if !strings.Contains(info, url) || !strings.Contains(info, `"networkMissing":true`) || strings.Contains(info, `"bridge":`) {
		t.Error("missing network should only offer creation", info)
	}
	unavailable = true
	info = call("GET", "", "", 200)
	if strings.Contains(info, "networkMissing") || strings.Contains(info, `"bridge":`) {
		t.Error("failed probe should not claim a missing network or show an address", info)
	}
	unavailable = false
	desired := `{"url":"` + url + `","token":"fresh-secret"}`
	call("POST", "/test", desired, 422)
	call("PUT", "", desired, 422)
	if creates != 0 {
		t.Fatal("implicit create")
	}
	created := call("POST", "/create", strings.TrimSuffix(desired, "}")+`,"createToken":"create-secret"}`, 200)
	if !strings.Contains(created, `"bridge":"169.254.169.254/32"`) {
		t.Error("missing bridge readback", created)
	}
	call("POST", "/create", desired, 409)
	if creates != 1 {
		t.Fatal(creates)
	}
	call("POST", "/test", desired, 200)
	call("PUT", "", desired, 200)
	registry := service.SERVICE.Cluster
	stored, err := os.ReadFile(filepath.Join(registry.Dir, "openlan.enc"))
	if err != nil || bytes.Contains(stored, []byte("secret")) {
		t.Fatal("unencrypted credentials", err)
	}
	call("GET", "", "", 200)
	call("PUT", "", `{"url":"`+url+`","token":"invalid-secret"}`, 502)
	call("PUT", "", `{"url":"http://example.org","token":"fresh-secret"}`, 422)
	if !strings.Contains(call("PUT", "", `{"url":"https://127.0.0.1:9999","insecure":true}`, 422), "openlan_token_required") {
		t.Fatal("enabling Insecure must require a fresh token")
	}
	call("PUT", "", `{"url":"`+url+`","ca":"other"}`, 422)
	call("PUT", "", `{"url":"`+url+`","token":""}`, 200)
	got, err := registry.OpenLANConnection()
	if err != nil || got.Token != "fresh-secret" {
		t.Fatal("lost saved credentials")
	}
	call("PUT", "", `{"reset":true}`, 200)
	got, err = registry.OpenLANConnection()
	if err != nil || got.Token != "" {
		t.Fatal("reset failed")
	}
	for _, tc := range []struct{ method, path string }{{"GET", ""}, {"PUT", ""}, {"POST", "/test"}, {"POST", "/create"}} {
		w := serveAPI(router, basicRequest(tc.method, openLANURL+"/connection"+tc.path, "bob", "bob-secret", desired))
		if w.Code != 403 {
			t.Errorf("guest %s %s: %d", tc.method, tc.path, w.Code)
		}
	}
}

func TestOpenLANChangeURLKeepToken(t *testing.T) {
	for _, source := range []string{"mounted", "saved"} {
		t.Run(source, func(t *testing.T) {
			want := "test.credential"
			if source == "saved" {
				want = "saved-token"
			}
			accept := true
			handler := func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.URL.Path != "/api/network/polar" || r.Header.Get("Authorization") != "Bearer "+want {
					t.Error("wrong request or token source")
				}
				if !accept {
					http.Error(w, "access denied", 401)
					return
				}
				io.WriteString(w, `{"name":"polar","config":{"snat":"openvpn"}}`)
			}
			password, dir := openLANFixture(t, handler)
			original := os.Getenv("POLARSTAR_OPENLAN_URL")
			next := httptest.NewTLSServer(http.HandlerFunc(handler))
			defer next.Close()
			registry := service.SERVICE.Cluster
			if source == "saved" {
				ca, err := os.ReadFile(filepath.Join(dir, "ca.crt"))
				if err != nil {
					t.Fatal(err)
				}
				t.Setenv("POLARSTAR_OPENLAN_DIR", "")
				t.Setenv("POLARSTAR_OPENLAN_URL", "")
				err = registry.SaveOpenLANConnection(service.OpenLANConnection{Manual: true, URL: original, Token: want, CA: string(ca)})
				if err != nil {
					t.Fatal(err)
				}
			}
			router := federationRouter()
			call := func(method, suffix, body string, code int) {
				t.Helper()
				w := serveAPI(router, basicRequest(method, openLANURL+"/connection"+suffix, "admin", password, body))
				if w.Code != code || strings.Contains(w.Body.String(), want) {
					t.Fatalf("unexpected response or exposed token, status %d", w.Code)
				}
			}
			before, err := registry.OpenLANConnection()
			if err != nil {
				t.Fatal(err)
			}
			check := func(expected service.OpenLANConnection) {
				t.Helper()
				if got, err := registry.OpenLANConnection(); err != nil || got != expected {
					t.Fatal("unexpected saved URL or credential change", err)
				}
			}
			body := `{"url":"` + next.URL + `","token":"  "}`
			call("POST", "/test", body, 200)
			check(before)
			accept = false
			call("PUT", "", body, 502)
			check(before)
			accept = true
			call("PUT", "", `{"url":"`+next.URL+`"}`, 200)
			changed := before
			changed.URL = next.URL
			check(changed)
			call("PUT", "", `{"url":"`+original+`","token":""}`, 200)
			check(before)
		})
	}
}

func TestOpenLANHostNetworkRefresh(t *testing.T) {
	bridge, pool := "169.254.169.254/32", "192.168.232.0/24"
	password, dir := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/api/network/polar" {
			t.Errorf("unexpected switch request %s %s", r.Method, r.URL.Path)
			return
		}
		hop, _, _ := strings.Cut(bridge, "/")
		writeTestJSON(t, w, map[string]any{"name": "polar", "config": map[string]any{
			"bridge": map[string]string{"address": bridge}, "snat": "openvpn",
			"openvpn": map[string]string{"subnet": pool, "protocol": "tcp", "state": "running", "listen": "0.0.0.0:1194"},
			"routes":  []map[string]any{{"prefix": "10.88.0.0/26", "nexthop": hop, "metric": 600}},
		}})
	})
	t.Setenv("POLARSTAR_OPENLAN_GATEWAY", "host")
	const policy = `{"bridge":"192.168.231.1/24","listen":"100.100.5.254:1194","vpn":"192.168.232.0/24",
		"nodes":{"a":{"prefix":"10.88.0.0/26","nexthop":"local"},"b":{"prefix":"10.88.0.64/26","nexthop":"100.100.5.250"}}}`
	if err := os.WriteFile(filepath.Join(dir, "host.json"), []byte(policy), 0600); err != nil {
		t.Fatal(err)
	}
	// The fixture's loopback certificate does not include the Switch's localhost SAN.
	if err := service.SERVICE.Cluster.SaveOpenLANConnection(service.OpenLANConnection{Insecure: true}); err != nil {
		t.Fatal(err)
	}
	router := federationRouter()
	for _, next := range []struct{ bridge, pool string }{
		{bridge, pool}, {"10.94.0.1/24", "10.95.0.0/24"},
	} {
		bridge, pool = next.bridge, next.pool
		settings := serveAPI(router, basicRequest("GET", openLANURL+"/connection", "admin", password, ""))
		var info struct{ Bridge, CreateBridge string }
		if settings.Code != 200 || json.Unmarshal(settings.Body.Bytes(), &info) != nil ||
			info.Bridge != bridge || info.CreateBridge != "192.168.231.1/24" {
			t.Fatalf("connection settings mixed up live and creation addresses: %s", settings.Body)
		}
		w := serveAPI(router, basicRequest("GET", openLANURL, "admin", password, ""))
		var state struct {
			BridgeAddress string
			HostPolicy    struct{ Bridge, VPN string }
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &state) != nil || state.BridgeAddress != bridge ||
			state.HostPolicy.Bridge != bridge || state.HostPolicy.VPN != pool {
			t.Fatalf("unexpected Access Network state %d %s", w.Code, w.Body)
		}
		body := `{"nodes":["a","b"],"snat":"openvpn","listen":":1194","openvpnSubnet":"` + pool + `"}`
		w = serveAPI(router, basicRequest("POST", openLANURL+"/plan", "admin", password, body))
		var preview struct {
			Desired struct{ Routes []struct{ NextHop string } }
		}
		hop, _, _ := strings.Cut(bridge, "/")
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &preview) != nil || len(preview.Desired.Routes) != 2 ||
			preview.Desired.Routes[0].NextHop != hop || preview.Desired.Routes[1].NextHop != "100.100.5.250" {
			t.Fatalf("unexpected host routes %d %s", w.Code, w.Body)
		}
	}
}

func TestOpenLANProfile(t *testing.T) {
	var identity map[string]string
	var checked bool
	var rotations int
	password, _ := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/network/polar":
			io.WriteString(w, `{"name":"polar","config":{"snat":"disable","openvpn":{"listen":"0.0.0.0:1194","protocol":"tcp","state":"running","subnet":"10.93.0.0/24"}}}`)
		case "GET /api/network/polar/ovpn":
			io.WriteString(w, "remote 127.0.0.1 1194\n<ca>CA</ca>\n<tls-auth>KEY</tls-auth>\nauth-user-pass\nup /unsafe")
		case "GET /api/user/admin@polar":
			if identity == nil {
				http.Error(w, "admin@polar", 404)
				return
			}
			writeTestJSON(t, w, identity)
		case "GET /api/vpn/client/polar":
			if identity == nil {
				t.Error("looked up clients before account creation")
			}
			io.WriteString(w, `[{"name":"bob@polar","network":"polar","state":"success","address":"10.93.0.3"},
				{"name":"admin@polar","network":"polar","state":"success","address":"10.93.0.8","uptime":1700000000,"remote":"private-endpoint"}]`)
		case "POST /api/user":
			rotations++
			if json.NewDecoder(r.Body).Decode(&identity) != nil || identity["network"] != "polar" || identity["role"] != "access-user" || identity["leaseTime"] == "" {
				t.Error("unexpected account")
			}
			io.WriteString(w, `{"code":0}`)
		case "POST /api/user/admin@polar":
			var req map[string]string
			if json.NewDecoder(r.Body).Decode(&req) != nil || len(req) != 3 || req["network"] != "polar" || req["name"] != "admin" || req["leaseTime"] == "" {
				t.Error("renew must only send identity and lease")
			}
			identity["leaseTime"] = req["leaseTime"]
			io.WriteString(w, `{"code":0}`)
		case "POST /api/user/admin@polar/check":
			var req map[string]string
			if json.NewDecoder(r.Body).Decode(&req) != nil || req["name"] != "admin@polar" || req["password"] == "" || req["password"] != identity["password"] {
				t.Error("wrong auth")
			}
			checked = true
			io.WriteString(w, `{"code":0}`)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	})
	t.Setenv("POLARSTAR_OPENLAN_PUBLIC", "")
	router := federationRouter()
	call := func(name, pass string, confirm bool, query string) *httptest.ResponseRecorder {
		req := basicRequest("POST", openLANURL+"/profile"+query, name, pass, "")
		req.Host = "polar.example.org:10011"
		req.Header.Set("X-Forwarded-Host", "untrusted.example.org")
		if confirm {
			req.Header.Set("X-PolarStar-Profile", "rotate")
		}
		return serveAPI(router, req)
	}
	if call("bob", "bob-secret", false, "?format=compatible").Code != 400 ||
		call("admin", password, false, "?format=compatible").Code != 400 || identity != nil {
		t.Fatal("unconfirmed credential write")
	}
	for _, query := range []string{"?format=unknown", "?format=inline&format=compatible", "?format=%xx"} {
		if call("admin", password, true, query).Code != 400 || rotations != 0 {
			t.Fatal("invalid profile format must not rotate credentials")
		}
	}
	lease := func(name, pass, body string, code int) string {
		t.Helper()
		method, path := "GET", openLANURL+"/lease"
		if body != "" {
			method, path = "POST", path+"/renew"
		}
		resp := serveAPI(router, basicRequest(method, path, name, pass, body))
		if resp.Code != code || resp.Header().Get("Cache-Control") != "no-store" || strings.Contains(resp.Body.String(), "password") || strings.Contains(resp.Body.String(), "alias") {
			t.Fatalf("lease response %d, want %d", resp.Code, code)
		}
		if code != 200 {
			return ""
		}
		var current struct {
			Account   string `json:"account"`
			Exists    bool   `json:"exists"`
			LeaseTime string `json:"leaseTime"`
			Expired   bool   `json:"expired"`
		}
		if json.Unmarshal(resp.Body.Bytes(), &current) != nil || current.Account != "admin@polar" || current.Exists != (identity != nil) {
			t.Fatal("wrong current account")
		}
		if current.Exists {
			if !strings.Contains(resp.Body.String(), `"state":"online"`) || !strings.Contains(resp.Body.String(), "10.93.0.8") ||
				strings.Contains(resp.Body.String(), "10.93.0.3") || strings.Contains(resp.Body.String(), "private-endpoint") {
				t.Fatal("wrong client status or another session exposed")
			}
			expiry, err := time.Parse(time.RFC3339, current.LeaseTime)
			if err != nil || current.Expired != expiry.Before(time.Now()) {
				t.Fatal("wrong lease timestamp")
			}
		}
		return current.LeaseTime
	}
	lease("bob", "bob-secret", `{"leaseTime":"old","renewDate":"2027-01-01","account":"admin@polar"}`, 400)
	lease("admin", password, "", 200)
	lease("admin", password, `{"leaseTime":"old"}`, 400)
	lease("admin", password, `{"leaseTime":"old","renewDate":"2027-01-01"}`, 409)
	lease("admin", password, `{"account":"bob@polar","leaseTime":"old","renewDate":"2027-01-01"}`, 400)
	if identity != nil {
		t.Fatal("unexpected account creation")
	}
	w := call("admin", password, true, "")
	data := w.Body.String()
	if w.Code != 200 || rotations != 1 || w.Header().Get("Content-Type") != "application/x-openvpn-profile" ||
		w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Header().Get("Content-Disposition"), "polar.ovpn") ||
		!strings.Contains(data, "\nremote polar.example.org 1194\n") || !strings.Contains(data, "<auth-user-pass>\nadmin@polar\n"+identity["password"]+"\n") ||
		!checked || strings.Contains(data, "test.credential") || strings.Contains(data, "/unsafe") {
		t.Fatal("incorrect or unsafe profile", w.Code)
	}
	oldPassword := identity["password"]
	old := lease("admin", password, "", 200)
	renew := func(current, date string) string {
		return `{"leaseTime":"` + current + `","renewDate":"` + date + `"}`
	}
	before, _ := time.Parse(time.RFC3339, old)
	before = before.In(time.Local)
	for _, date := range []string{"2026-02-30", before.Format(time.DateOnly), time.Now().AddDate(0, 0, 366).Format(time.DateOnly)} {
		lease("admin", password, renew(old, date), 422)
	}
	if lease("admin", password, "", 200) != old {
		t.Fatal("invalid renewal changed expiry")
	}
	want := before.AddDate(0, 0, 7)
	body := renew(old, want.Format(time.DateOnly))
	lease("admin", password, strings.TrimSuffix(body, "}")+`,"password":"must-not-be-applied"}`, 400)
	if identity["password"] != oldPassword || lease("admin", password, "", 200) != old {
		t.Fatal("rejected renewal changed the password or expiry")
	}
	renewed := lease("admin", password, body, 200)
	if renewed != want.Format(time.RFC3339) || identity["password"] != oldPassword {
		t.Fatal("wrong date or changed credentials")
	}
	lease("admin", password, body, 409)
	checked = false
	download := call("admin", password, true, "?format=compatible")
	if download.Code != 200 || rotations != 2 || !checked || identity["password"] == oldPassword || lease("admin", password, "", 200) != renewed {
		t.Fatal("rotation must keep the renewed expiry")
	}
	if download.Header().Get("Content-Type") != "application/zip" || download.Header().Get("Cache-Control") != "no-store" ||
		download.Header().Get("Content-Disposition") != `attachment; filename="polar.zip"` {
		t.Fatal("incorrect compatible download headers")
	}
	archive, err := zip.NewReader(bytes.NewReader(download.Body.Bytes()), int64(download.Body.Len()))
	if err != nil || len(archive.File) != 3 {
		t.Fatal("invalid compatible archive")
	}
	files := map[string]string{}
	for _, file := range archive.File {
		if file.Mode().Perm() != 0600 {
			t.Fatal("VPN files must be private")
		}
		f, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		content, err := io.ReadAll(f)
		f.Close()
		if err != nil {
			t.Fatal(err)
		}
		files[file.Name] = string(content)
	}
	_, base, _ := strings.Cut(data, "\n")
	base, _, _ = strings.Cut(base, "<auth-user-pass>")
	_, prompt, _ := strings.Cut(files["polar.ovpn"], "\n")
	_, auto, _ := strings.Cut(files["polar-auto.ovpn"], "\n")
	if prompt != base+"auth-user-pass\n" || auto != base+"auth-user-pass auth.txt\n" ||
		files["auth.txt"] != "admin@polar\n"+identity["password"]+"\n" {
		t.Fatal("incorrect compatible profiles or credentials")
	}
	rotatedPassword := identity["password"]
	identity["leaseTime"] = "2020-01-02T03"
	expired := lease("admin", password, "", 200)
	limit := time.Now().AddDate(0, 0, 365).Format(time.DateOnly)
	last := lease("admin", password, renew(expired, limit), 200)
	if !strings.HasPrefix(last, limit+"T") {
		t.Fatal("expired lease did not accept the maximum date")
	}
	if identity["password"] != rotatedPassword {
		t.Fatal("renewing an expired lease changed the current password")
	}
	lease("admin", password, renew(last, time.Now().AddDate(0, 0, 366).Format(time.DateOnly)), 422)
	identity["alias"] = "another-user"
	lease("admin", password, "", 502)
	lease("admin", password, body, 502)
}

func TestOpenLANGuestAccount(t *testing.T) {
	var account map[string]string
	running := true
	password, _ := openLANFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/network/polar":
			if !running {
				io.WriteString(w, `{"name":"polar","config":{"snat":"disable"}}`)
				return
			}
			io.WriteString(w, `{"name":"polar","config":{"snat":"disable","openvpn":{"listen":"0.0.0.0:1194","protocol":"tcp","state":"running","subnet":"10.93.0.0/24"}}}`)
		case "GET /api/network/polar/ovpn":
			io.WriteString(w, "<ca>CA</ca>\n<tls-auth>KEY</tls-auth>")
		case "GET /api/user/bob@polar":
			if account == nil {
				http.Error(w, "bob@polar", 404)
				return
			}
			writeTestJSON(t, w, account)
		case "POST /api/user":
			if json.NewDecoder(r.Body).Decode(&account) != nil || account["name"] != "bob" || account["role"] != "access-user" {
				t.Error("incorrect guest identity")
			}
			io.WriteString(w, `{"code":0}`)
		case "POST /api/user/bob@polar/check":
			io.WriteString(w, `{"code":0}`)
		case "POST /api/user/bob@polar":
			var renewal map[string]string
			if json.NewDecoder(r.Body).Decode(&renewal) != nil || renewal["name"] != "bob" || len(renewal) != 3 {
				t.Error("unexpected renewal")
			}
			account["leaseTime"] = renewal["leaseTime"]
			io.WriteString(w, `{"code":0}`)
		case "GET /api/vpn/client/polar":
			io.WriteString(w, `[{"name":"admin@polar","network":"polar","state":"success","address":"10.93.0.8"},
				{"name":"bob@polar","network":"polar","state":"success","address":"10.93.0.3"}]`)
		default:
			t.Errorf("unexpected switch operation %s %s", r.Method, r.URL.Path)
		}
	})
	t.Setenv("POLARSTAR_OPENLAN_PUBLIC", "192.0.2.1:1194")
	router := federationRouter()
	token := createTokenAsAdmin(t, tokenRoleRouter(true), password, `{"name":"network","user":"bob","scopes":["network:rw"]}`)
	for _, path := range []string{"/lease", "/lease/renew", "/profile"} {
		method := "POST"
		if path == "/lease" {
			method = "GET"
		}
		req := bearerTokenRequest(method, openLANURL+path, token.Token, "")
		req.Header.Set("X-PolarStar-Profile", "rotate")
		if w := serveAPI(router, req); w.Code != 403 {
			t.Fatalf("resource token %s = %d", path, w.Code)
		}
	}
	call := func(method, path, body string) string {
		t.Helper()
		req := basicRequest(method, openLANURL+path, "bob", "bob-secret", body)
		req.Header.Set("X-PolarStar-Profile", "rotate")
		w := serveAPI(router, req)
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("guest %s = %d", path, w.Code)
		}
		return w.Body.String()
	}
	initial := call("GET", "/lease", "")
	if !strings.Contains(initial, `"canDownload":true`) || !strings.Contains(initial, `"exists":false`) || account != nil {
		t.Fatal("reading an unissued lease should only offer download")
	}
	profile := call("POST", "/profile", "")
	if !strings.Contains(profile, "\nremote 192.0.2.1 1194\n") || !strings.Contains(profile, "<auth-user-pass>\nbob@polar\n"+account["password"]+"\n") {
		t.Fatal("profile does not belong to guest")
	}
	data := call("GET", "/lease?account=admin@polar", "")
	var lease struct{ Account, LeaseTime string }
	if json.Unmarshal([]byte(data), &lease) != nil || lease.Account != "bob@polar" || !strings.Contains(data, "10.93.0.3") ||
		strings.Contains(data, "10.93.0.8") || strings.Contains(data, "10.93.0.0/24") || strings.Contains(data, account["password"]) {
		t.Fatal("guest lease not isolated")
	}
	running = false
	renewed := call("POST", "/lease/renew", `{"leaseTime":"`+lease.LeaseTime+`","renewDate":"`+time.Now().AddDate(0, 0, 7).Format(time.DateOnly)+`"}`)
	if !strings.Contains(renewed, `"canDownload":false`) || strings.Contains(renewed, lease.LeaseTime) {
		t.Fatal("guest lease renewal or stopped VPN state incorrect")
	}
}
