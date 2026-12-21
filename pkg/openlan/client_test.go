package openlan

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testClient(t *testing.T, h http.HandlerFunc) *Client {
	t.Helper()
	sw := httptest.NewTLSServer(h)
	t.Cleanup(sw.Close)
	dir := t.TempDir()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: sw.Certificate().Raw})
	for name, data := range map[string][]byte{"ca.crt": ca, "token": []byte("test.value")} {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	c, err := New(sw.URL, dir, "172.31.255.1", "172.31.255.0/29")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

func TestLoopbackTLSIdentity(t *testing.T) {
	sw := httptest.NewTLSServer(http.NotFoundHandler())
	defer sw.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: sw.Certificate().Raw})
	for _, name := range []string{"localhost", "127.0.0.1"} {
		endpoint, err := NormalizeURL("https://" + name + ":11000/")
		if err != nil {
			t.Fatal(err)
		}
		c, err := NewWithCredentials(endpoint, t.TempDir(), "172.31.255.1", "172.31.255.0/29", "test.value", string(ca))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		cfg := c.http.Transport.(*http.Transport).TLSClientConfig
		if c.RemoteConsoleURL() != "" || c.endpoint != "https://127.0.0.1:11000" || cfg.ServerName != name || cfg.InsecureSkipVerify {
			t.Errorf("unexpected endpoint or TLS identity for %s: %s, %s", name, c.endpoint, cfg.ServerName)
		}
	}
}

func TestRemoteOpenLANEndpoint(t *testing.T) {
	for endpoint, name := range map[string]string{
		"https://localhost.example.org:11000": "localhost.example.org",
		"https://openlan.example.org":         "openlan.example.org",
		"https://192.0.2.1:10000":             "192.0.2.1",
		"https://[2001:db8::1]:10000":         "2001:db8::1",
	} {
		c, err := NewWithCredentials(endpoint+"/", "", "172.31.255.1", "172.31.255.0/29", "test.value", "")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		cfg := c.http.Transport.(*http.Transport).TLSClientConfig
		if c.RemoteConsoleURL() != endpoint || cfg.ServerName != name || cfg.InsecureSkipVerify || cfg.RootCAs != nil {
			t.Errorf("unexpected console URL or TLS settings for %s", endpoint)
		}
	}
}

func TestRemoteOpenLANTLS(t *testing.T) {
	sw := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "example.com" || r.TLS.ServerName != "example.com" || r.Header.Get("Authorization") != "Bearer test.value" {
			t.Error("unexpected remote hostname or authorization")
		}
		io.WriteString(w, `{"name":"polar","config":{"snat":"disable"}}`)
	}))
	defer sw.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: sw.Certificate().Raw})
	// The httptest certificate includes example.com. Keep the test entirely local.
	c, err := NewWithCredentials("https://example.com", "", "172.31.255.1", "172.31.255.0/29", "test.value", string(ca))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.http.Transport.(*http.Transport).DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, sw.Listener.Addr().String())
	}
	if _, err := c.Read(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestOptionalMountedCA(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "token"), []byte("test.value"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{"test.value", ""} {
		c, err := NewWithCredentials("https://openlan.example.org", dir, "172.31.255.1", "172.31.255.0/29", token, "")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		if cfg := c.http.Transport.(*http.Transport).TLSClientConfig; cfg.RootCAs != nil || cfg.InsecureSkipVerify {
			t.Fatal("missing CA must use system trust")
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "ca.crt"), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := New("https://openlan.example.org", dir, "172.31.255.1", "172.31.255.0/29"); err == nil {
		t.Fatal("invalid CA accepted")
	}
}

func TestOpenLANInvalidURLAndNoRedirect(t *testing.T) {
	for _, url := range []string{"http://127.0.0.1", "https://", "https://admin@127.0.0.1", "https://127.0.0.1/other",
		"https://example.org?key=value", "https://example.org/#x", "https://host:", "https://host:0", "https://host:65536",
		"https://[host]", "https://2001:db8::1", "https://[fe80::1%25eth0]"} {
		if _, err := NormalizeURL(url); err == nil {
			t.Errorf("accepted %s", url)
		}
	}
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/network/polar" {
			t.Error("followed redirect")
		}
		http.Redirect(w, r, "/unexpected", 302)
	})
	if _, err := c.Read(context.Background()); err == nil || !strings.Contains(err.Error(), "302") {
		t.Fatal(err)
	}
}

func TestRollbackOnListenerFailure(t *testing.T) {
	var route *Route
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/network/polar":
			state := State{SNAT: "disable"}
			if route != nil {
				state.Routes = []Route{*route}
			}
			json.NewEncoder(w).Encode(map[string]any{"name": "polar", "config": state})
		case "POST /api/network/polar/route":
			if err := json.NewDecoder(r.Body).Decode(&route); err != nil {
				t.Error(err)
			}
			io.WriteString(w, "true")
		case "POST /api/network/polar/openvpn":
			http.Error(w, "internal diagnostic", 500)
		case "DELETE /api/network/polar/route":
			route = nil
			io.WriteString(w, "true")
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	})
	want, err := client.Plan([]netip.Prefix{netip.MustParsePrefix("10.88.0.0/26")}, "disable", "10.93.0.0/24")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = client.Apply(context.Background(), want); err == nil || !strings.Contains(err.Error(), "500") || strings.Contains(err.Error(), "diagnostic") {
		t.Fatal(err)
	}
	got, err := client.Read(context.Background())
	if err != nil || len(got.Routes) != 0 {
		t.Fatalf("rollback failed: %v %v", got, err)
	}
}
