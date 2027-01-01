package metrics

import (
	"bufio"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ReadMemInfo parses /proc/meminfo into whole MiB. ok is false when the file is
// missing or unreadable.
func ReadMemInfo(path string) (totalMiB, freeMiB, availableMiB uint64, ok bool) {
	file, err := os.Open(path)
	if err != nil {
		return 0, 0, 0, false
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		key, value, found := strings.Cut(scanner.Text(), ":")
		if !found {
			continue
		}
		fields := strings.Fields(value)
		if len(fields) == 0 {
			continue
		}
		kib, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			continue
		}
		switch strings.TrimSpace(key) {
		case "MemTotal":
			totalMiB = kib / 1024
		case "MemFree":
			freeMiB = kib / 1024
		case "MemAvailable":
			availableMiB = kib / 1024
		}
	}
	return totalMiB, freeMiB, availableMiB, scanner.Err() == nil
}

const (
	HostInterval  = 10 * time.Second
	HostRetention = 48 * time.Hour
	// Allow a live interval change without evicting samples from the last 48h.
	hostSlots = int(HostRetention / (5 * time.Second))
)

// Negative readings mean unavailable. A real zero (including idle links)
// must remain distinguishable from a failed read.
type HostPoint struct {
	Time      int64   `json:"t"`
	CPU       float64 `json:"cpu"`
	Memory    float64 `json:"memory"`
	Disk      float64 `json:"disk"`
	RX        float64 `json:"rx"`
	TX        float64 `json:"tx"`
	DiskRead  float64 `json:"diskRead"`
	DiskWrite float64 `json:"diskWrite"`
	Temp      float64 `json:"temp"`
	// Weights are sent only in raw node responses, before aggregation.
	CPUTicks  float64 `json:"cpuTicks,omitempty"`
	MemoryMiB float64 `json:"memoryMiB,omitempty"`
	DiskBytes float64 `json:"diskBytes,omitempty"`
}

type HostHistory struct {
	DiskIO   bool        `json:"diskIO,omitempty"`
	Start    int64       `json:"start"`
	End      int64       `json:"end"`
	Interval int64       `json:"interval"`
	Step     int64       `json:"step"`
	Points   []HostPoint `json:"points"`
	Latest   *HostPoint  `json:"latest,omitempty"`
}

// HOST stores only aggregate numbers. No per-interface maps are retained.
var HOST = &hostSampler{}

type hostSampler struct {
	saveMu          sync.Mutex
	interval        time.Duration
	changed         chan struct{}
	mu              sync.RWMutex
	ring            []HostPoint
	next            int
	diskAt          time.Time
	disk, diskBytes float64
}

func (s *hostSampler) recordDisk(now time.Time, stores []DatastoreUsage, expected int) {
	var capacity, used float64
	for _, store := range stores {
		if store.Available > store.Capacity {
			capacity = 0
			break
		}
		capacity += float64(store.Capacity)
		used += float64(store.Capacity - store.Available)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.diskAt, s.disk, s.diskBytes = now, -1, 0
	if len(stores) == expected && capacity > 0 {
		s.diskBytes = capacity
		s.disk = used / capacity * 100
	}
	// The capacity worker can finish just after the host tick. Attach its
	// reading to that tick as well, without delaying other measurements.
	if n := len(s.ring); n > 0 {
		last := &s.ring[(s.next+n-1)%n]
		if delta := last.Time - now.Unix(); delta >= -1 && delta <= 1 {
			last.Disk, last.DiskBytes = s.disk, s.diskBytes
		}
	}
}

type hostCounters struct {
	at    time.Time
	cpu   cpuTimes
	net   map[string]netCounters
	disks map[string]diskSectors
	temp  float64
}

type diskSectors struct{ read, written uint64 }

// /sys/block lists whole devices. Require a backing device to skip virtual
// layers such as dm, md and loop that would count the same I/O again.
func readDiskSectors(root string) map[string]diskSectors {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	result := make(map[string]diskSectors)
	for _, entry := range entries {
		dir := filepath.Join(root, entry.Name())
		if _, err := os.Stat(filepath.Join(dir, "device")); os.IsNotExist(err) {
			continue
		} else if err != nil {
			return nil
		}
		data, err := os.ReadFile(filepath.Join(dir, "stat"))
		fields := strings.Fields(string(data))
		if err != nil || len(fields) < 7 {
			return nil
		}
		read, er := strconv.ParseUint(fields[2], 10, 64)
		written, ew := strconv.ParseUint(fields[6], 10, 64)
		if er != nil || ew != nil {
			return nil
		}
		result[entry.Name()] = diskSectors{read, written}
	}
	return result
}

func counters(stat, sys, block string) hostCounters {
	c := hostCounters{at: time.Now(), net: make(map[string]netCounters), temp: -1}
	c.cpu, _ = readCPU(stat)
	c.disks = readDiskSectors(block)
	if reading, ok := ReadTemperature(filepath.Dir(sys)); ok {
		c.temp = reading.MaxC
	}
	for _, name := range physicalNICs(sys) {
		dir := filepath.Join(sys, name, "statistics")
		rx, rxErr := readUint(filepath.Join(dir, "rx_bytes"))
		tx, txErr := readUint(filepath.Join(dir, "tx_bytes"))
		if rxErr != nil || txErr != nil {
			c.net = nil
			break
		}
		c.net[name] = netCounters{rx: rx, tx: tx}
	}
	return c
}

func (cur hostCounters) point(prev hostCounters, mem string, interval time.Duration) HostPoint {
	p := HostPoint{Time: cur.at.Unix(), CPU: -1, Memory: -1, Disk: -1, RX: -1, TX: -1, DiskRead: -1, DiskWrite: -1, Temp: -1}
	if total, free, available, ok := ReadMemInfo(mem); ok && total > 0 {
		if available == 0 {
			available = free
		}
		if available <= total {
			p.MemoryMiB = float64(total)
			p.Memory = 100 * float64(total-available) / float64(total)
		}
	}
	if cur.temp >= 0 {
		p.Temp = cur.temp
	}
	elapsed := cur.at.Sub(prev.at)
	if elapsed <= 0 || elapsed > 2*interval {
		return p
	}
	if prev.cpu.total > 0 && cur.cpu.total > prev.cpu.total && cur.cpu.idle >= prev.cpu.idle {
		// Total CPU ticks per second scales with the number of online CPUs.
		p.CPUTicks = float64(cur.cpu.total-prev.cpu.total) / elapsed.Seconds()
		p.CPU = cpuUsage(prev.cpu, cur.cpu)
	}
	// Linux block statistics use 512-byte sectors regardless of block size.
	for name, v := range cur.disks {
		old, ok := prev.disks[name]
		if !ok || v.read < old.read || v.written < old.written {
			continue
		}
		p.DiskRead = max(p.DiskRead, 0) + 512*rate(old.read, v.read, elapsed.Seconds())
		p.DiskWrite = max(p.DiskWrite, 0) + 512*rate(old.written, v.written, elapsed.Seconds())
	}
	for name, v := range cur.net {
		old, ok := prev.net[name]
		if !ok || v.rx < old.rx || v.tx < old.tx {
			continue
		}
		p.RX = max(p.RX, 0) + rate(old.rx, v.rx, elapsed.Seconds())
		p.TX = max(p.TX, 0) + rate(old.tx, v.tx, elapsed.Seconds())
	}
	return p
}

func (s *hostSampler) loop() {
	prev := counters("/proc/stat", "/sys/class/net", "/sys/block")
	interval, changed := s.schedule()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-changed:
			interval, changed = s.schedule()
			prev = counters("/proc/stat", "/sys/class/net", "/sys/block")
			ticker.Reset(interval)
		case <-ticker.C:
			cur := counters("/proc/stat", "/sys/class/net", "/sys/block")
			s.record(cur.point(prev, "/proc/meminfo", interval))
			prev = cur
		}
	}
}

func (s *hostSampler) record(p HostPoint) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if age := p.Time - s.diskAt.Unix(); !s.diskAt.IsZero() && age >= 0 && age <= int64(s.intervalLocked().Seconds()) {
		p.Disk, p.DiskBytes = s.disk, s.diskBytes
	}
	if s.ring == nil {
		s.ring = make([]HostPoint, 0, int(HostRetention/s.intervalLocked()))
	}
	if n := len(s.ring); n > 0 && p.Time <= s.ring[(s.next+n-1)%n].Time {
		// A backwards wall clock must not leave a future tail on the chart.
		s.ring, s.next = s.ring[:0], 0
	}
	if len(s.ring) < hostSlots {
		s.ring = append(s.ring, p)
	} else {
		s.ring[s.next] = p
	}
	s.next = (s.next + 1) % hostSlots
}

// History bounds the response to the requested plot width. Use raw samples
// while warming up, and independent per-series maxima for wider time buckets.
// Latest always reports the actual reading, never the peak of its bucket.
func (s *hostSampler) History(now time.Time, window time.Duration, width int) HostHistory {
	s.mu.RLock()
	defer s.mu.RUnlock()
	n := len(s.ring)
	return plotHistory(now, window, width, int64(s.intervalLocked()/time.Second), n, func(i int) HostPoint { return s.ring[(s.next+i)%n] })
}

// RawHistory includes the cursor sample so a late datastore measurement can
// replace the previous tail. Start identifies the oldest sample still retained.
func (s *hostSampler) RawHistory(now time.Time, since int64) HostHistory {
	s.mu.RLock()
	defer s.mu.RUnlock()
	n := len(s.ring)
	interval := int64(s.intervalLocked() / time.Second)
	h := HostHistory{DiskIO: true, Start: now.Add(-HostRetention).Unix() + 1, End: now.Unix(), Interval: interval, Step: interval}
	at := func(i int) HostPoint { return s.ring[(s.next+i)%n] }
	oldest := sort.Search(n, func(i int) bool { return at(i).Time >= h.Start })
	if oldest < n {
		h.Start = at(oldest).Time
	}
	first := sort.Search(n, func(i int) bool { return at(i).Time >= max(h.Start, since) })
	h.Points = make([]HostPoint, 0, n-first)
	for i := first; i < n && at(i).Time <= h.End; i++ {
		h.Points = append(h.Points, at(i))
	}
	return h
}

func PlotHostHistory(now time.Time, window time.Duration, width int, interval int64, points []HostPoint) HostHistory {
	return plotHistory(now, window, width, interval, len(points), func(i int) HostPoint { return points[i] })
}

func plotHistory(now time.Time, window time.Duration, width int, interval int64, n int, at func(int) HostPoint) HostHistory {
	if interval <= 0 {
		interval = int64(HostInterval / time.Second)
	}
	h := HostHistory{DiskIO: true, Start: now.Add(-window).Unix(), End: now.Unix(), Interval: interval, Step: interval, Points: []HostPoint{}}
	first := sort.Search(n, func(i int) bool { return at(i).Time > h.Start })
	if first == n {
		return h
	}
	width = max(120, min(width, 1000))
	if n-first > width {
		span := h.End - at(first).Time + 1
		h.Step = (span + int64(width)*interval - 1) / (int64(width) * interval) * interval
	}
	for i := first; i < n; i++ {
		p := at(i)
		p.CPUTicks, p.MemoryMiB, p.DiskBytes = 0, 0, 0
		if p.Time > h.End {
			break
		}
		if h.Latest == nil {
			h.Latest = new(HostPoint)
		}
		*h.Latest = p
		if k := len(h.Points); k > 0 && h.Step > interval {
			b := &h.Points[k-1]
			if b.Time/h.Step == p.Time/h.Step {
				b.CPU = max(b.CPU, p.CPU)
				b.Memory = max(b.Memory, p.Memory)
				b.Disk = max(b.Disk, p.Disk)
				b.RX = max(b.RX, p.RX)
				b.TX = max(b.TX, p.TX)
				b.DiskRead = max(b.DiskRead, p.DiskRead)
				b.DiskWrite = max(b.DiskWrite, p.DiskWrite)
				b.Temp = max(b.Temp, p.Temp)
				continue
			}
		}
		h.Points = append(h.Points, p)
	}
	return h
}
