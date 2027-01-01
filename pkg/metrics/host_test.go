package metrics

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHostHistoryWindow(t *testing.T) {
	s := new(hostSampler)
	end := time.Unix(1800000000, 0)
	if hostSlots != 34560 || HostInterval != 10*time.Second || HostRetention != 48*time.Hour {
		t.Fatalf("invalid host retention %d", hostSlots)
	}
	for i := hostSlots + 1; i >= 0; i-- {
		p := HostPoint{Time: end.Unix() - int64(i)*10, CPU: 2, Memory: 40, RX: 10, TX: 20, Disk: -1}
		if i == 123 {
			p.CPU = 99
		}
		if i == 124 {
			p.RX = 9000
			p.DiskRead = 77
		}
		if i == 125 {
			p.TX = 7000
			p.DiskWrite = 88
			p.Temp = 88
		}
		s.record(p)
	}
	h := s.History(end, HostRetention, 480)
	if len(s.ring) != hostSlots || len(h.Points) > 481 || h.Interval != 10 || h.Start != end.Unix()-172800 ||
		h.Points[0].Time != h.Start+10 || h.Latest.Time != end.Unix() || h.Latest.CPU != 2 {
		t.Fatalf("wrong window, count %d, first %+v, latest %+v", len(h.Points), h.Points[0], h.Latest)
	}
	var cpu, rx, tx, read, write, temp float64
	for i, p := range h.Points {
		if i > 0 && p.Time <= h.Points[i-1].Time {
			t.Fatal("ring is out of order")
		}
		read, write = max(read, p.DiskRead), max(write, p.DiskWrite)
		cpu, rx, tx = max(cpu, p.CPU), max(rx, p.RX), max(tx, p.TX)
		temp = max(temp, p.Temp)
	}
	if read != 77 || write != 88 || cpu != 99 || rx != 9000 || tx != 7000 || temp != 88 {
		t.Fatal("lost transient spike")
	}
	delta := s.RawHistory(end, end.Unix()-10)
	if !delta.DiskIO || len(delta.Points) != 2 || delta.Start != end.Unix()-172800+10 || delta.Points[0].Time != end.Unix()-10 {
		t.Fatalf("unexpected raw window start %d, length %d", delta.Start, len(delta.Points))
	}
	raw := s.History(end, 2*time.Hour, 800)
	if raw.Step != 10 || len(raw.Points) != 720 || raw.Points[1].Time-raw.Points[0].Time != 10 {
		t.Fatal("missing 10s samples")
	}
	if old := s.History(end.Add(HostRetention), HostRetention, 480); old.Latest != nil || len(old.Points) > 0 {
		t.Fatal("expired samples returned")
	}
	s.record(HostPoint{Time: end.Unix() - 100})
	if len(s.ring) != 1 {
		t.Fatal("clock rollback kept future samples")
	}
}

func TestHostMeasurements(t *testing.T) {
	dir := t.TempDir()
	mem := filepath.Join(dir, "meminfo")
	write := func(path, text string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(mem, "MemTotal: 8192 kB\nMemAvailable: 3072 kB\nMemFree: 1024 kB\n")
	stat := filepath.Join(dir, "stat")
	write(stat, "cpu  20 0 0 80 0\n")
	for _, name := range []string{"eth0", "eth1", "lo"} {
		if name != "lo" {
			write(filepath.Join(dir, name, "device", "driver"), "driver")
		}
		write(filepath.Join(dir, name, "statistics", "rx_bytes"), "10")
		write(filepath.Join(dir, name, "statistics", "tx_bytes"), "20")
	}
	block := filepath.Join(dir, "block")
	for _, name := range []string{"sda", "nvme0n1", "dm-0"} {
		if name != "dm-0" {
			write(filepath.Join(block, name, "device", "driver"), "driver")
		}
		write(filepath.Join(block, name, "stat"), "1 0 20 1 1 0 40 1 0 0 0")
	}
	prev := counters(stat, dir, block)
	for _, name := range []string{"sda", "nvme0n1", "dm-0"} {
		write(filepath.Join(block, name, "stat"), "2 0 40 1 2 0 80 1 0 0 0")
	}
	for _, name := range []string{"eth0", "eth1", "lo"} {
		write(filepath.Join(dir, name, "statistics", "rx_bytes"), "3010")
		write(filepath.Join(dir, name, "statistics", "tx_bytes"), "1020")
	}
	write(stat, "cpu  45 0 0 155 0 0 0 0 20 0\n")
	cur := counters(stat, dir, block)
	cur.at = prev.at.Add(HostInterval)
	p := cur.point(prev, mem, HostInterval)
	if p.CPU != 25 || p.Memory != 62.5 || p.RX != 600 || p.TX != 200 || p.DiskRead != 2048 || p.DiskWrite != 4096 {
		t.Fatalf("bad sample %+v", p)
	}
	cur.disks = map[string]diskSectors{"sda": {1, 2}, "new": {100, 100}}
	cur.net = map[string]netCounters{"eth0": {rx: 1, tx: 1}, "new": {rx: 1 << 30, tx: 1 << 30}}
	if p := cur.point(prev, "", HostInterval); p.RX != -1 || p.TX != -1 || p.Memory != -1 || p.DiskRead != -1 || p.DiskWrite != -1 {
		t.Fatalf("new or reset counters leaked %+v", p)
	}
	cur.net = prev.net
	cur.disks = prev.disks
	if p := cur.point(prev, mem, HostInterval); p.RX != 0 || p.TX != 0 || p.DiskRead != 0 || p.DiskWrite != 0 {
		t.Fatal("idle traffic is valid")
	}
	s := new(hostSampler)
	stores := []DatastoreUsage{{Capacity: 100, Available: 50}, {Capacity: 300, Available: 250}}
	s.recordDisk(cur.at, stores, 2)
	s.record(p)
	if s.ring[0].Disk != 25 {
		t.Fatalf("weighted disk use %+v", s.ring[0])
	}
	s.recordDisk(cur.at, stores[:1], 2)
	p.Time += 10
	s.record(p)
	if s.ring[1].Disk != -1 {
		t.Fatal("partial disk sample treated as complete")
	}
}
