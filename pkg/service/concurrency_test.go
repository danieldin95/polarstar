package service

import (
	"errors"
	"path/filepath"
	"sync"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestConcurrencyDefinitionIdentity(t *testing.T) {
	s := &ClusterEnvironmentDefinitions{}
	if err := s.Load(filepath.Join(t.TempDir(), "params.json")); err != nil {
		t.Fatal(err)
	}
	record := schema.ClusterEnvironmentDefinition{ID: "first", Name: "lab", Owner: "alice", Revision: 1, Parameters: []byte(`{"ttl":"1h"}`)}
	if err := s.Add(record); err != nil {
		t.Fatal(err)
	}
	old, _ := s.Get("lab")
	if err := s.SetVisibility(old, true, ""); err != nil {
		t.Fatal(err)
	}
	current, _ := s.Get("lab")
	if current.Version == old.Version || current.Revision != 1 {
		t.Fatal(current)
	}
	req := schema.ClusterEnvironmentDefinitionRequest{Parameters: []byte(`{"ttl":"2h"}`)}
	if _, err := s.Replace(old, req); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("stale edit: %v", err)
	}
	if _, err := s.Del(current); err != nil {
		t.Fatal(err)
	}
	record.ID = "second"
	if err := s.Add(record); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Replace(current, req); !errors.Is(err, ErrVersionConflict) {
		t.Fatal(err)
	}
	if _, err := s.Del(current); !errors.Is(err, ErrVersionConflict) {
		t.Fatal(err)
	}
	fresh, _ := s.Get("lab")
	fresh.Parameters[0] = 'x'
	again, _ := s.Get("lab")
	if again.ID != "second" || string(again.Parameters) != `{"ttl":"1h"}` {
		t.Fatal(again)
	}
}

func TestConcurrencyEnvironmentRenewAfterDelete(t *testing.T) {
	s := &Environments{}
	if err := s.Load(filepath.Join(t.TempDir(), "env.json")); err != nil {
		t.Fatal(err)
	}
	if err := s.Add(schema.Environment{Name: "lab", Owner: "alice", Instance: "first"}); err != nil {
		t.Fatal(err)
	}
	old, _ := s.Get("lab")
	if _, err := s.Del("lab"); err != nil {
		t.Fatal(err)
	}
	old.ExpiresAt = "2027-05-01T00:00:00Z"
	if err := s.Set(old); err == nil {
		t.Fatal("late renewal succeeded")
	}
	if _, exists := s.Get("lab"); exists {
		t.Fatal("removed environment resurrected")
	}
	if err := s.Add(schema.Environment{Name: "lab", Instance: "second"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Set(old); !errors.Is(err, ErrVersionConflict) {
		t.Fatal(err)
	}
}

func TestConcurrencyInstanceMeta(t *testing.T) {
	s := &InstanceMetas{}
	path := filepath.Join(t.TempDir(), "meta.json")
	if err := s.Load(path); err != nil {
		t.Fatal(err)
	}
	if err := s.Set(InstanceMeta{Name: "vm", Owner: "alice"}); err != nil {
		t.Fatal(err)
	}
	old, _ := s.Get("vm")
	start := make(chan struct{})
	var wg sync.WaitGroup
	for _, edit := range []func(*InstanceMeta){
		func(v *InstanceMeta) { v.Owner = "bob" },
		func(v *InstanceMeta) { v.ExpiresAt = "2027-05-01T00:00:00Z" },
	} {
		wg.Go(func() {
			<-start
			if err := s.Update("vm", edit); err != nil {
				t.Error(err)
			}
		})
	}
	close(start)
	wg.Wait()
	if err := s.Set(old); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("stale replacement: %v", err)
	}
	if err := s.Load(path); err != nil {
		t.Fatal(err)
	}
	v, _ := s.Get("vm")
	if v.Owner != "bob" || v.ExpiresAt == "" {
		t.Fatal(v)
	}
	s.File = filepath.Join(path, "invalid")
	if err := s.Set(InstanceMeta{Name: "new"}); err == nil {
		t.Fatal("unexpected save")
	}
	if _, ok := s.Get("new"); ok {
		t.Fatal("failed create was published")
	}
	if err := s.Update("vm", func(m *InstanceMeta) { m.Owner = "c" }); err == nil {
		t.Fatal("unexpected update")
	}
	if err := s.Del("vm"); err == nil {
		t.Fatal("unexpected delete")
	}
	if latest, ok := s.Get("vm"); !ok || latest.Owner != "bob" || latest.Version != v.Version {
		t.Fatal(latest)
	}
}

func TestConcurrencyAccessPolicy(t *testing.T) {
	store := &ClusterOwners{}
	path := filepath.Join(t.TempDir(), "owners.json")
	if err := store.Load(path); err != nil {
		t.Fatal(err)
	}
	if err := store.Set("a", "id", "vm", "alice", "admin"); err != nil {
		t.Fatal(err)
	}
	snapshot, _ := store.Get("a", "id")
	if err := store.Set("a", "id", "vm", "bob", "admin"); err != nil {
		t.Fatal(err)
	}
	if err := store.CompareAndSetSharing(snapshot, "instance", "a", "id", "vm", "alice", true, "", "alice"); !errors.Is(err, ErrVersionConflict) {
		t.Fatal(err)
	}
	current, _ := store.Get("a", "id")
	if current.Owner != "bob" || current.Public || current.SharedTo != "" {
		t.Fatal(current)
	}
	store.File = filepath.Join(path, "invalid")
	if err := store.Del("a", "id"); err == nil {
		t.Fatal("expected a persistence failure")
	}
	if v, _ := store.Get("a", "id"); v != current {
		t.Fatal(v)
	}
}

func TestConcurrencyDeploymentSnapshots(t *testing.T) {
	s := &ClusterEnvironments{}
	path := filepath.Join(t.TempDir(), "deployments.json")
	if err := s.Load(path); err != nil {
		t.Fatal(err)
	}
	v := schema.ClusterEnvironmentRecord{Name: "run", EnvRevision: 1, Owner: "alice", Members: []schema.ClusterEnvironmentMember{{Labels: map[string]string{"role": "db"}, IPs: []string{"192.0.2.1"}}}, Spec: schema.Environment{SSHKeys: []string{"original"}}}
	if err := s.Add(v); err != nil {
		t.Fatal(err)
	}
	v.Members[0].Labels["role"] = "changed"
	got, _ := s.Get(v.Name)
	got.Spec.SSHKeys[0] = "changed"
	s.List("")[0].Members[0].IPs[0] = "changed"
	s.File = filepath.Join(path, "invalid")
	if err := s.Update(v.Name, func(r *schema.ClusterEnvironmentRecord) { r.Members[0].Labels["role"] = "oops" }); err == nil {
		t.Fatal("missing persistence failure")
	}
	latest, _ := s.Get(v.Name)
	if latest.Members[0].Labels["role"] != "db" || latest.Members[0].IPs[0] != "192.0.2.1" || latest.Spec.SSHKeys[0] != "original" || latest.Version != got.Version {
		t.Fatal(latest)
	}
}

func TestConcurrencyIPAllocationRollback(t *testing.T) {
	s := &ClusterNetworks{}
	path := filepath.Join(t.TempDir(), "networks.json")
	if err := s.Load(path); err != nil {
		t.Fatal(err)
	}
	if err := s.Add(schema.ClusterNetworkRecord{Name: "lab", VNI: schema.MinEnvironmentVNI, Prefix: "10.77.0.0/29", MTU: 1450, State: "ready"}); err != nil {
		t.Fatal(err)
	}
	addr, err := s.AllocateIP("lab", "run/vm")
	if err != nil {
		t.Fatal(err)
	}
	old, _ := s.Get("lab")
	s.File = filepath.Join(path, "invalid")
	if err := s.ReleaseEnv("lab", "run"); err == nil {
		t.Fatal("unexpected release")
	}
	if _, err := s.AllocateIP("lab", "run/other"); err == nil {
		t.Fatal("unexpected allocation")
	}
	latest, _ := s.Get("lab")
	if latest.Version != old.Version || len(latest.Allocations) != 1 || latest.Allocations["run/vm"] != addr {
		t.Fatal(latest)
	}
}

func TestConcurrencyNetworkSharingRollback(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "networks.json")
	networks, owners := &ClusterNetworks{}, &ClusterOwners{}
	if err := networks.Load(path); err != nil {
		t.Fatal(err)
	}
	if err := owners.Load(filepath.Join(dir, "owners.json")); err != nil {
		t.Fatal(err)
	}
	if err := networks.Add(schema.ClusterNetworkRecord{Name: "lab", ID: "vxlan-1", Owner: "alice", State: "ready", VNI: schema.MinEnvironmentVNI}); err != nil {
		t.Fatal(err)
	}
	original, _ := networks.Get("lab")
	owners.File = filepath.Join(path, "invalid")
	if err := networks.SetSharing(original, owners, ClusterOwnerRecord{}, "bob", true, "", "admin"); err == nil {
		t.Fatal("unexpected policy commit")
	}
	disk := &ClusterNetworks{}
	if err := disk.Load(path); err != nil {
		t.Fatal(err)
	}
	for _, store := range []*ClusterNetworks{networks, disk} {
		got, ok := store.Get("lab")
		if !ok || got.Version != original.Version || got.Owner != "alice" || got.Public {
			t.Fatalf("network rollback: %+v", got)
		}
	}
	if _, ok := owners.GetResource("network", schema.ClusterManagerNode, "lab"); ok {
		t.Fatal("failed policy became visible")
	}
}

func TestConcurrencyNodeSnapshots(t *testing.T) {
	c := clusterFixture(t)
	node := schema.ClusterNode{Name: "n", URL: "https://192.0.2.1", Token: "token", Labels: map[string]string{"zone": "a"}}
	if err := c.Add(node); err != nil {
		t.Fatal(err)
	}
	caps := []string{"compute"}
	facts := schema.NodeFacts{Catalog: &schema.NodeCatalog{Images: []string{"base"}, ImageArch: map[string]string{"base": "x86_64"}}}
	c.Observe(node.Name, schema.NodeStatus{State: schema.NodeStateReady}, schema.Version{}, caps, &facts)
	node.Labels["zone"] = "mutated"
	caps[0] = "mutated"
	facts.Catalog.Images[0] = "mutated"
	c.List()[0].Labels["zone"] = "mutated"
	got, _ := c.Get(node.Name)
	got.Capabilities[0] = "mutated"
	snapshot, _ := c.Facts(node.Name)
	snapshot.Catalog.ImageArch["base"] = "mutated"
	again, _ := c.Get(node.Name)
	current, _ := c.Facts(node.Name)
	if again.Labels["zone"] != "a" || again.Capabilities[0] != "compute" || current.Catalog.Images[0] != "base" || current.Catalog.ImageArch["base"] != "x86_64" {
		t.Fatalf("node snapshot escaped: %+v, %+v", again, current.Catalog)
	}
}
