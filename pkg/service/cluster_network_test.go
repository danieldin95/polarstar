package service

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestClusterNetworksStoreAndIPAM(t *testing.T) {
	store := &ClusterNetworks{}
	file := filepath.Join(t.TempDir(), "networks.json")
	if err := store.Load(file); err != nil {
		t.Fatal(err)
	}
	record := schema.ClusterNetworkRecord{
		Name: "lab", ID: "cn-0123456789abcdef", Provider: "vxlan-mesh",
		VNI: schema.MinEnvironmentVNI, Prefix: "10.77.0.0/29", MTU: 1450,
		Remotes: []string{"192.0.2.1", "192.0.2.2"}, State: "ready",
		Segments: []schema.EnvironmentSegment{{Node: "node-a", Local: "192.0.2.1", State: "ready"}},
	}
	if err := store.Add(record); err != nil {
		t.Fatal(err)
	}
	duplicate := record
	duplicate.Name = "lab2"
	if err := store.Add(duplicate); !errors.Is(err, ErrVNIConflict) {
		t.Fatalf("duplicate VNI error = %v", err)
	}
	ip, err := store.AllocateIP("lab", "env/client")
	if err != nil || ip != "10.77.0.2" {
		t.Fatalf("first IP = %q, %v", ip, err)
	}
	ip, err = store.AllocateIP("lab", "env/server")
	if err != nil || ip != "10.77.0.3" {
		t.Fatalf("second IP = %q, %v", ip, err)
	}
	// The first address is reserved and existing keys are idempotent.
	if again, err := store.AllocateIP("lab", "env/client"); err != nil || again != "10.77.0.2" {
		t.Fatalf("idempotent allocation = %q, %v", again, err)
	}
	for i := 4; i <= 6; i++ {
		if _, err := store.AllocateIP("lab", "env/m"+string(rune('0'+i))); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.AllocateIP("lab", "env/overflow"); !errors.Is(err, ErrClusterNetworkIPExhausted) {
		t.Fatalf("exhausted IPAM error = %v", err)
	}
	if err := store.ReleaseEnv("lab", "env"); err != nil {
		t.Fatal(err)
	}
	reloaded := &ClusterNetworks{}
	if err := reloaded.Load(file); err != nil {
		t.Fatal(err)
	}
	got, ok := reloaded.Get("lab")
	if !ok || len(got.Allocations) != 0 || got.ID != record.ID || len(got.Remotes) != 2 {
		t.Fatalf("reloaded network = %+v (found %v)", got, ok)
	}
	if ip, err := reloaded.AllocateIP("lab", "env/retry"); err != nil || ip != "10.77.0.2" {
		t.Fatalf("reused IP = %q, %v", ip, err)
	}
	if deleted, err := reloaded.Del("lab"); err != nil || !deleted {
		t.Fatalf("delete = %v, %v", deleted, err)
	}
}

func TestClusterNetworksInterruptedCreate(t *testing.T) {
	store := &ClusterNetworks{}
	file := filepath.Join(t.TempDir(), "networks.json")
	if err := store.Load(file); err != nil {
		t.Fatal(err)
	}
	if err := store.Add(schema.ClusterNetworkRecord{
		Name: "lab", ID: "cn-0123456789abcdef", VNI: schema.MinEnvironmentVNI, State: "creating",
	}); err != nil {
		t.Fatal(err)
	}
	reloaded := &ClusterNetworks{}
	if err := reloaded.Load(file); err != nil {
		t.Fatal(err)
	}
	got, ok := reloaded.Get("lab")
	if !ok || got.State != "partial" || got.Error == "" {
		t.Fatalf("interrupted network = %+v", got)
	}
}

func TestClusterNetworksUpdatePersistsAndRollsBack(t *testing.T) {
	file := filepath.Join(t.TempDir(), "networks.json")
	store := &ClusterNetworks{}
	if err := store.Load(file); err != nil {
		t.Fatal(err)
	}
	if err := store.Add(schema.ClusterNetworkRecord{
		Name: "lab", ID: "cn-0123456789abcdef", VNI: schema.MinEnvironmentVNI, State: "creating",
		Segments: []schema.EnvironmentSegment{{Node: "a", State: "creating"}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.Update("lab", func(n *schema.ClusterNetworkRecord) {
		n.State, n.Segments[0].State = "ready", "ready"
	}); err != nil {
		t.Fatal(err)
	}
	check := func(s *ClusterNetworks) {
		t.Helper()
		n, ok := s.Get("lab")
		if !ok || n.State != "ready" || n.Segments[0].State != "ready" || len(n.Allocations) != 0 {
			t.Fatalf("unexpected network after update: %+v", n)
		}
	}
	reloaded := &ClusterNetworks{}
	if err := reloaded.Load(file); err != nil {
		t.Fatal(err)
	}
	check(reloaded)
	store.File = filepath.Join(file, "invalid.json") // parent is a regular file
	if err := store.Update("lab", func(n *schema.ClusterNetworkRecord) {
		n.State, n.Segments[0].State = "deleting", "deleting"
		n.Allocations["env/vm"] = "10.0.0.2"
	}); err == nil {
		t.Fatal("expected a write failure")
	}
	check(store)
	if err := reloaded.Load(file); err != nil {
		t.Fatal(err)
	}
	check(reloaded)
}
