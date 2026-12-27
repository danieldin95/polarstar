package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestEnvironmentDataDisks(t *testing.T) {
	withPrivateNetwork(t)
	password := automationFixture(t)
	seedImage(t, "ubuntu-24.04")
	seedTemplate(t, "ubuntu", "ubuntu-24.04", false)
	withPreflight(t, func(string, string, string) (string, error) { return "", nil })
	withGuestAddress(t, func(*compute.Domain) (string, bool, error) { return "", false, fmt.Errorf("not ready") })
	old := createEnvironmentGuest
	t.Cleanup(func() { createEnvironmentGuest = old })
	var created []*schema.Instance
	createEnvironmentGuest = func(conf *schema.Instance) (*compute.Domain, compute.DomainXML, int, error) {
		created = append(created, conf)
		return &compute.Domain{Name: conf.Name, UUID: "uuid-" + conf.Name}, compute.DomainXML{}, 0, nil
	}
	router := v1Router()
	post := func(path, body string) int {
		return serveAPI(router, basicRequest("POST", "http://lightstar/api/v1/environment"+path, "admin", password, body)).Code
	}
	for _, disks := range []string{`[{}]`, `[{"sizeGiB":-1}]`, `[{"sizeGiB":16385}]`, `[` + strings.Repeat(`{"sizeGiB":1},`, 8) + `{"sizeGiB":1}]`} {
		if status := post("", `{"name":"bad","template":"ubuntu","project":{"url":"https://example.org/app"},"dataDisks":`+disks+`}`); status != 422 {
			t.Fatalf("invalid disk request returned %d", status)
		}
	}
	for _, src := range []string{`"template":"ubuntu"`, `"image":"ubuntu-24.04"`} {
		name := fmt.Sprintf("test-%d", len(created))
		if post("", `{"name":"`+name+`",`+src+`,"project":{"url":"https://example.org/app"},"dataDisks":[{"sizeGiB":8},{"sizeGiB":16}]}`) != 201 ||
			post("/"+name+"/clone", `{"name":"`+name+`-copy"}`) != 201 {
			t.Fatal("create or clone failed")
		}
	}
	if len(created) != 4 {
		t.Fatal("unexpected number of creates")
	}
	for _, conf := range created {
		if len(conf.Disks) != 3 || conf.Disks[0].Source == "" || conf.Disks[0].Serial != "" {
			t.Fatal("missing original system disk")
		}
		for i, d := range conf.Disks[1:] {
			if d.Source != "" || d.Clone != "" || d.Bus != "virtio" || d.Serial != fmt.Sprintf("polar-data-%d", i+1) || diskSizeBytes(&d) != uint64((i+1)*8)<<30 {
				t.Fatalf("unexpected data disk %d", i)
			}
		}
		if record, ok := service.SERVICE.Environments.Get(conf.Name); !ok || len(record.DataDisks) != 2 {
			t.Fatal("disk sizes not persisted")
		}
	}
}

func TestEnvironmentDataDiskXML(t *testing.T) {
	// Exercise real file allocation arguments and XML construction without QEMU.
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "qemu-img"), []byte("#!/bin/sh\n[ \"$1 $2 $3\" = 'create -f qcow2' ] && printf %s \"$5\" > \"$4\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	conf := &schema.Instance{Name: "disk-test", Family: "linux", MaxCpu: 1, MaxMem: 1024, Disks: []schema.Disk{
		{Size: "40", SizeUnit: "GiB"}, {Size: "8", SizeUnit: "GiB", Serial: "polar-data-1"}, {Size: "16", SizeUnit: "GiB", Serial: "polar-data-2"},
	}}
	var paths []string
	dom, err := Instance2XML(conf, dir, &paths)
	if err != nil {
		t.Fatal(err)
	}
	if len(dom.Devices.Disks) != 3 {
		t.Fatal("all disks must be tracked for cleanup")
	}
	for i, d := range dom.Devices.Disks {
		data, err := os.ReadFile(d.Source.File)
		if err != nil || string(data) != fmt.Sprint(diskSizeBytes(&conf.Disks[i])) || d.Target.Dev != []string{"vda", "vdb", "vdc"}[i] || !slices.Contains(paths, d.Source.File) {
			t.Fatalf("unexpected disk %d", i)
		}
	}
	if !strings.Contains(libstar.XML.Encode(dom), "<serial>polar-data-1</serial>") {
		t.Fatal("missing serial in domain XML")
	}
}

func TestClusterEnvironmentDataDisks(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	store, nodeServer, _, _ := clusterEnvironmentFixture(t)
	router := federationRouter()
	for _, node := range []string{"old", "new"} {
		n := schema.ClusterNode{Name: node, URL: nodeServer.URL, Token: "tok", Status: schema.NodeStatus{State: schema.NodeStateReady}}
		if node == "new" {
			n.Capabilities = []string{schema.EnvironmentDataDisksCapability}
		}
		injectNode(t, cluster, n)
	}
	post := func(path, body string) int {
		return serveAPI(router, basicRequest("POST", "http://lightstar/api/v1/cluster/environments"+path, "admin", password, body)).Code
	}
	body := `{"name":"lab","node":"new","template":"ubuntu","project":{"url":"https://example.org/app"},"dataDisks":[{"sizeGiB":8}],"members":[{"name":"a"},{"name":"b","dataDisks":[]},{"name":"c","dataDisks":[{"sizeGiB":16}]}]}`
	if post("", strings.Replace(body, `"new"`, `"old"`, 1)) != 409 || post("", strings.Replace(body, ":16", ":0", 1)) != 422 {
		t.Fatal("expected unsupported node and invalid size rejection")
	}
	for _, name := range []string{"lab", "copy"} {
		path, request := "", body
		if name == "copy" {
			path, request = "/lab/clone", `{"name":"copy"}`
		}
		if code := post(path, request); code != 202 {
			t.Fatalf("create %s status %d", name, code)
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			record, ok := store.Get(name)
			if ok && record.State == "ready" {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s did not become ready: %s", name, record.State)
			}
			time.Sleep(10 * time.Millisecond)
		}
		for member, want := range map[string][]schema.EnvironmentDataDisk{"a": {{SizeGiB: 8}}, "b": nil, "c": {{SizeGiB: 16}}} {
			client := &http.Client{Timeout: 3 * time.Second}
			r, err := client.Get(nodeServer.URL + "/api/v1/node/automation/environments/" + name + "-" + member)
			if err != nil {
				t.Fatal(err)
			}
			var result struct{ Environment schema.Environment }
			err = json.NewDecoder(r.Body).Decode(&result)
			r.Body.Close()
			if r.StatusCode != 200 || err != nil || !slices.Equal(result.Environment.DataDisks, want) {
				t.Fatalf("wrong disks sent for %s-%s", name, member)
			}
		}
	}
}
