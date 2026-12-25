package metrics

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHostSamplingPersistence(t *testing.T) {
	dir := t.TempDir()
	s := new(hostSampler)
	if err := s.LoadSampling(dir); err != nil {
		t.Fatalf("missing config: %v", err)
	}
	if s.IntervalSeconds() != 10 {
		t.Fatalf("default interval = %d", s.IntervalSeconds())
	}
	if err := s.SaveSampling(dir, HostSampling{Interval: 30}); err != nil {
		t.Fatalf("save sampling: %v", err)
	}
	if s.IntervalSeconds() != 30 {
		t.Fatalf("saved interval = %d", s.IntervalSeconds())
	}
	data, err := os.ReadFile(filepath.Join(dir, "host-history.json"))
	if err != nil {
		t.Fatal(err)
	}
	var stored HostSampling
	if err = json.Unmarshal(data, &stored); err != nil || stored.Interval != 30 {
		t.Fatalf("stored config = %s, %v", data, err)
	}

	reloaded := new(hostSampler)
	if err = reloaded.LoadSampling(dir); err != nil {
		t.Fatalf("reload sampling: %v", err)
	}
	if reloaded.IntervalSeconds() != 30 {
		t.Fatalf("reloaded interval = %d", reloaded.IntervalSeconds())
	}
	if err = reloaded.SaveSampling(dir, HostSampling{Interval: 7}); err == nil {
		t.Fatal("invalid interval was saved")
	}
	if err = reloaded.SaveSampling("", HostSampling{Interval: 5}); err == nil {
		t.Fatal("empty directory was accepted")
	}
	if reloaded.IntervalSeconds() != 30 {
		t.Fatalf("failed save changed interval to %d", reloaded.IntervalSeconds())
	}

	if err = os.WriteFile(filepath.Join(dir, "host-history.json"), []byte(`{"interval":7}`), 0600); err != nil {
		t.Fatal(err)
	}
	invalid := new(hostSampler)
	if err = invalid.LoadSampling(dir); err == nil {
		t.Fatal("invalid stored interval was accepted")
	}
	if invalid.IntervalSeconds() != 10 {
		t.Fatalf("invalid config changed interval to %d", invalid.IntervalSeconds())
	}
}

func TestHostSamplingWakesWorkers(t *testing.T) {
	s := new(hostSampler)
	interval, wake := s.schedule()
	if interval != HostInterval {
		t.Fatalf("default schedule = %v", interval)
	}
	s.applySampling(HostSampling{Interval: 60})
	select {
	case <-wake:
	default:
		t.Fatal("interval change did not wake workers")
	}
	interval, next := s.schedule()
	if interval != time.Minute || next == wake {
		t.Fatalf("updated schedule = %v, same channel=%v", interval, next == wake)
	}
	s.applySampling(HostSampling{Interval: 60})
	select {
	case <-next:
		t.Fatal("unchanged interval woke workers")
	default:
	}
}
