package api

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestClusterNetworkDNSForwarding(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	router := federationRouter()
	server, captured := fakeFederationNode(t, map[string]http.HandlerFunc{
		"PUT /api/v1/node/networks/lab/dns": statusReply(http.StatusOK, "{}"),
	})
	injectNode(t, cluster, schema.ClusterNode{Name: "node-a", URL: server.URL, Token: "lst_node_a"})
	for _, tc := range []struct{ body, want string }{
		{`{}`, ""},
		{`{"dns":["invalid"]}`, ""},
		{`{"domain":"not valid"}`, ""},
		{`{"dns":["192.0.2.53, 2001:db8::53"],"domain":" lab.lan ","address":"10.1.1.1"}`,
			`{"dns":["192.0.2.53","2001:db8::53"],"domain":"lab.lan"}`},
		{`{"dns":[],"domain":""}`, `{"dns":[],"domain":""}`},
	} {
		w := serveAPI(router, basicRequest("PUT", "http://lightstar/api/v1/cluster/networks/lab/dns?node=node-a", "admin", password, tc.body))
		if tc.want == "" {
			if w.Code != http.StatusBadRequest || len(captured) != 0 {
				t.Fatalf("invalid body %s: %d %s", tc.body, w.Code, w.Body.String())
			}
			continue
		}
		if w.Code != http.StatusOK {
			t.Fatalf("edit DNS: %d %s", w.Code, w.Body.String())
		}
		req := nextCapturedRequest(t, captured)
		if req.Auth != "Bearer lst_node_a" || req.Body != tc.want {
			t.Fatalf("forwarded request: %+v", req)
		}
	}
}

func TestNetworkDNSUpdateXML(t *testing.T) {
	const desc = `<network><forward mode="nat"/><ip address="10.0.0.1" netmask="255.255.255.0"/>
<dns forwardPlainNames="no"><forwarder domain="corp.lan" addr="192.0.2.53"/></dns></network>`
	next, err := (networkDNSUpdate{DNS: []string{"192.0.2.54"}}).editXML(desc)
	if err != nil || strings.Contains(next, "<dhcp") || !strings.Contains(next, `<forwarder addr="192.0.2.54"`) {
		t.Fatalf("edit DNS: %v %s", err, next)
	}
	cleared, err := (networkDNSUpdate{DNS: []string{}}).editXML(next)
	if err != nil || cleared != desc {
		t.Fatalf("clearing default forwarders changed unrelated settings: %v %s", err, cleared)
	}
	for _, invalid := range []string{
		strings.Replace(desc, "nat", "bridge", 1),
		strings.Replace(desc, "nat", "route", 1),
		`<network><forward mode="nat"/></network>`,
		strings.Replace(desc, "<dns ", `<dns enable="no" `, 1),
	} {
		if _, err := (networkDNSUpdate{DNS: []string{"192.0.2.53"}}).editXML(invalid); err == nil {
			t.Errorf("unexpected DNS edit: %s", invalid)
		}
	}
}

func TestNodeNetworkDNSRestartAndRollback(t *testing.T) {
	password := v1Fixture(t)
	router := federationRouter()
	dir := t.TempDir()
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("DNS_TEST_DIR", dir)
	const script = `#!/bin/sh
cd "$DNS_TEST_DIR" || exit 1
if [ "$1" = "--connect" ]; then shift 2; fi
case "$1" in
  uri|net-list) ;;
  net-name) echo lab ;;
  net-uuid) echo 11111111-2222-3333-4444-555555555555 ;;
  net-info) echo "Active: $DNS_TEST_ACTIVE" ;;
  net-dumpxml) [ "$3" = "--inactive" ] && cat network.xml ;;
  net-define) cp "$2" network.xml && echo define >> actions ;;
  net-destroy) echo stop >> actions ;;
  net-start) echo start >> actions; ! grep -q fail.lan network.xml ;;
  *) exit 1 ;;
esac
`
	for file, data := range map[string]string{"virsh": script, "network.xml": networkUpdateFixture, "actions": ""} {
		if err := os.WriteFile(filepath.Join(dir, file), []byte(data), 0700); err != nil {
			t.Fatal(err)
		}
	}
	read := func(file string) string {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(dir, file))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	call := func(body string, status int) {
		t.Helper()
		w := serveAPI(router, basicRequest("PUT", "http://lightstar/api/v1/node/networks/lab/dns", "admin", password, body))
		if w.Code != status {
			t.Fatalf("update %s: %d %s", body, w.Code, w.Body.String())
		}
	}
	t.Setenv("DNS_TEST_ACTIVE", "no")
	call(`{"dns":["192.0.2.53"]}`, http.StatusOK)
	t.Setenv("DNS_TEST_ACTIVE", "yes")
	call(`{"dns":["192.0.2.53"],"domain":"old.lan"}`, http.StatusOK)
	if read("actions") != "define\n" {
		t.Fatal("unexpected restart on an inactive network or unchanged settings")
	}
	call(`{"domain":"new.lan"}`, http.StatusOK)
	updated := read("network.xml")
	for _, want := range []string{`name="new.lan"`, `addr="192.0.2.53"`, `start="10.77.0.10" end="10.77.0.20"`, `name="db"`, "<hostname>db</hostname>"} {
		if !strings.Contains(updated, want) {
			t.Fatalf("missing %q: %s", want, updated)
		}
	}
	call(`{"domain":"fail.lan"}`, http.StatusInternalServerError)
	if read("network.xml") != updated || read("actions") != "define\ndefine\nstop\nstart\ndefine\nstop\nstart\ndefine\nstart\n" {
		t.Fatalf("failed to restore the active network: %s %s", read("actions"), read("network.xml"))
	}
}
