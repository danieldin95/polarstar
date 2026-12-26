package metrics

import (
	"math"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func freshHistory(t *testing.T) {
	t.Helper()
	host, samples, guests, stores, read := HOST, HISTORY, GUESTS, DATASTORES, guestReadStats
	t.Cleanup(func() {
		HOST, HISTORY, GUESTS, DATASTORES, guestReadStats = host, samples, guests, stores, read
	})
	HOST = &hostSampler{}
	HISTORY = &Sampler{}
	GUESTS = &GuestSampler{}
	DATASTORES = &datastoreSampler{usage: map[string]DatastoreUsage{}, history: map[string][]DatastorePoint{}}
}

func TestMonitoringHistoryRestart(t *testing.T) {
	dir := t.TempDir()
	freshHistory(t)
	if err := LoadHistory(dir); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	at := now.Add(-time.Minute).Unix()
	HOST.record(HostPoint{Time: at, CPU: 34, CPUTicks: 10, Memory: 42, Disk: 91, RX: 99, DiskWrite: 3})
	HISTORY.samples = []sample{{at: at, cpu: 42, rx: map[string]float64{"eth0": 23}, tx: map[string]float64{"eth0": 7},
		vrx: map[string]float64{"br0": 9}, vtx: map[string]float64{"br0": 17}, diskRead: 11, diskWrite: 13}}
	DATASTORES.record(time.Unix(at, 0), []DatastoreUsage{{Name: "data", Capacity: 100, Allocation: 70}})
	guestReadStats = func() ([]guestSnapshot, error) { return []guestSnapshot{{name: "vm", uuid: "id", vcpu: 2}}, nil }
	GUESTS.sample(time.Unix(at-30, 0))
	GUESTS.sample(time.Unix(at, 0))
	want := snapshot(now)
	if err := SaveHistory(dir); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, historyFile)
	if stat, err := os.Stat(file); err != nil || stat.Mode().Perm() != 0600 {
		t.Fatal("snapshot missing or public", err)
	}
	HISTORY.samples[0].cpu = math.NaN()
	if err := SaveHistory(dir); err == nil {
		t.Fatal("invalid data replaced snapshot")
	}
	freshHistory(t)
	HOST.applySampling(HostSampling{Interval: 15})
	if err := LoadHistory(dir); err != nil {
		t.Fatal(err)
	}
	if got := snapshot(now); !reflect.DeepEqual(got, want) {
		t.Fatalf("restored %#v, want %#v", got, want)
	}
	if len(GUESTS.Series(0, nil)) != 0 || HISTORY.hasLast || HOST.IntervalSeconds() != 15 {
		t.Fatal("restored stale live state or changed sampling interval")
	}
	HOST.record(HostPoint{Time: now.Unix(), CPU: 22})
	if len(HOST.RawHistory(now, 0).Points) != 2 {
		t.Fatal("new host reading dropped prior samples")
	}
	result, err := HISTORY.Query(Range2h, "eth0")
	if err != nil || len(result.Points) != 1 || result.Points[0].RX != 23 || result.Points[0].DiskRead != 11 ||
		HISTORY.Bridge("br0", 0)[0].TX != 17 || DATASTORES.History("data", 0)[0].Used != 70 {
		t.Fatal("missing chart data")
	}
	GUESTS.sample(now)
	if series := GUESTS.Series(0, nil); len(series) != 1 || len(series[0].Points) != 1 || series[0].Points[0].Time != at {
		t.Fatal("lost VM history or synthesized a rate across downtime")
	}
	guestReadStats = func() ([]guestSnapshot, error) { return []guestSnapshot{{name: "vm", uuid: "new"}}, nil }
	GUESTS.sample(now.Add(Interval))
	if len(GUESTS.Series(0, nil)[0].Points) != 0 {
		t.Fatal("new guest inherited history of a previous guest")
	}
}

func TestMonitoringHistoryLoadBounds(t *testing.T) {
	freshHistory(t)
	dir := t.TempDir()
	file := filepath.Join(dir, historyFile)
	now := time.Now()
	at := now.Unix()
	HOST.record(HostPoint{Time: at})
	for _, data := range []string{"{", `{"version":42}`} {
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if LoadHistory(dir) == nil || len(HOST.ring) != 1 {
			t.Fatal("bad snapshot changed live history")
		}
	}
	h := historySnapshot{
		Host:    []HostPoint{{Time: now.Add(-HostRetention).Unix()}, {Time: at - 10}, {Time: at - 10}, {Time: at - 100}, {Time: at + 1}},
		Samples: []historySample{{Time: now.Add(-Retention - time.Minute).Unix()}, {Time: at}},
		Guests:  map[string]guestHistory{"old": {Points: []guestPoint{{GuestPoint: GuestPoint{Time: at - 3601}}}}},
		Stores:  map[string][]DatastorePoint{"old": {{Time: at - 86401}}, "current": {{Time: at}}},
	}
	h.trim(now)
	if len(h.Host) != 1 || h.Host[0].Time != at-10 || len(h.Samples) != 1 || len(h.Guests) != 0 || len(h.Stores) != 1 {
		t.Fatalf("unexpected retained history: %+v", h)
	}
}
