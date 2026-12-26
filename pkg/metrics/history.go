package metrics

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/danieldin95/lightstar/pkg/libstar"
)

const (
	historyFile    = "metrics-history.json"
	historyVersion = 1
	historyLimit   = 64 << 20
)

// Save chart points only. Counter baselines, live inventory and sampler clocks
// must be established again after a restart.
type historySnapshot struct {
	Version int                         `json:"version"`
	Host    []HostPoint                 `json:"host"`
	Samples []historySample             `json:"samples"`
	Guests  map[string]guestHistory     `json:"guests"`
	Stores  map[string][]DatastorePoint `json:"stores"`
}

type guestHistory struct {
	UUID   string       `json:"uuid"`
	Points []guestPoint `json:"points"`
}

type historySample struct {
	Time      int64              `json:"t"`
	CPU       float64            `json:"cpu"`
	DiskRead  float64            `json:"diskRead"`
	DiskWrite float64            `json:"diskWrite"`
	RX        map[string]float64 `json:"rx"`
	TX        map[string]float64 `json:"tx"`
	BridgeRX  map[string]float64 `json:"bridgeRx"`
	BridgeTX  map[string]float64 `json:"bridgeTx"`
}

func snapshot(now time.Time) historySnapshot {
	h := historySnapshot{Version: historyVersion, Host: HOST.RawHistory(now, 0).Points,
		Guests: make(map[string]guestHistory), Stores: make(map[string][]DatastorePoint)}
	HISTORY.mu.RLock()
	// Rate maps are immutable once a sample is appended.
	for _, p := range HISTORY.samples {
		h.Samples = append(h.Samples, historySample{p.at, p.cpu, p.diskRead, p.diskWrite, p.rx, p.tx, p.vrx, p.vtx})
	}
	HISTORY.mu.RUnlock()
	GUESTS.mu.RLock()
	for name, points := range GUESTS.history {
		h.Guests[name] = guestHistory{GUESTS.historyUUID[name], slices.Clone(points)}
	}
	GUESTS.mu.RUnlock()
	DATASTORES.mu.RLock()
	for name, points := range DATASTORES.history {
		h.Stores[name] = slices.Clone(points)
	}
	DATASTORES.mu.RUnlock()
	h.trim(now)
	return h
}

// Ignore timestamps outside the original window, including future samples
// after a clock adjustment. All readers expect points in chronological order.
func recent[T any](points []T, start, end int64, stamp func(T) int64) []T {
	out := points[:0]
	for _, point := range points {
		if at := stamp(point); at >= start && at <= end {
			out = append(out, point)
			start = at + 1
		}
	}
	return out
}

func (h *historySnapshot) trim(now time.Time) {
	end := now.Unix()
	h.Host = recent(h.Host, now.Add(-HostRetention).Unix()+1, end, func(p HostPoint) int64 { return p.Time })
	if len(h.Host) > hostSlots {
		h.Host = h.Host[len(h.Host)-hostSlots:]
	}
	h.Samples = recent(h.Samples, now.Add(-Retention).Unix(), end, func(p historySample) int64 { return p.Time })
	for name, series := range h.Guests {
		series.Points = recent(series.Points, now.Add(-GuestHistoryWindow).Unix(), end, func(p guestPoint) int64 { return p.Time })
		if len(series.Points) == 0 {
			delete(h.Guests, name)
		} else {
			h.Guests[name] = series
		}
	}
	for name, points := range h.Stores {
		points = recent(points, now.Add(-datastoreWindow).Unix(), end, func(p DatastorePoint) int64 { return p.Time })
		if len(points) == 0 {
			delete(h.Stores, name)
		} else {
			h.Stores[name] = points
		}
	}
}

func (h *historySnapshot) log(action string) {
	libstar.Info("monitoring history %s: host=%d samples=%d guests=%d stores=%d", action, len(h.Host), len(h.Samples), len(h.Guests), len(h.Stores))
}

// SaveHistory writes a private snapshot on orderly shutdown. Replace the last
// good file only after the entire new file has reached disk.
func SaveHistory(dir string) error {
	h := snapshot(time.Now())
	data, err := json.Marshal(&h)
	if err != nil {
		return err
	}
	if len(data) > historyLimit {
		return fmt.Errorf("monitoring history exceeds %d bytes", historyLimit)
	}
	f, err := os.CreateTemp(dir, ".metrics-history-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(f.Name(), filepath.Join(dir, historyFile)); err != nil {
		return err
	}
	h.log("saved")
	return nil
}

// LoadHistory runs before Start, while the samplers have no readers or writers.
func LoadHistory(dir string) error {
	f, err := os.Open(filepath.Join(dir, historyFile))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, historyLimit+1))
	if err != nil {
		return err
	}
	if len(data) > historyLimit {
		return fmt.Errorf("monitoring history exceeds %d bytes", historyLimit)
	}
	var h historySnapshot
	if err := json.Unmarshal(data, &h); err != nil {
		return err
	}
	if h.Version != historyVersion {
		return fmt.Errorf("unsupported monitoring history version %d", h.Version)
	}
	h.trim(time.Now())
	HOST.ring, HOST.next = h.Host, len(h.Host)%hostSlots
	HISTORY.samples = make([]sample, 0, len(h.Samples))
	for _, p := range h.Samples {
		HISTORY.samples = append(HISTORY.samples, sample{at: p.Time, cpu: p.CPU, diskRead: p.DiskRead, diskWrite: p.DiskWrite,
			rx: p.RX, tx: p.TX, vrx: p.BridgeRX, vtx: p.BridgeTX})
	}
	GUESTS.history = make(map[string][]guestPoint, len(h.Guests))
	GUESTS.historyUUID = make(map[string]string, len(h.Guests))
	for name, series := range h.Guests {
		GUESTS.history[name], GUESTS.historyUUID[name] = series.Points, series.UUID
	}
	DATASTORES.history = h.Stores
	if DATASTORES.history == nil {
		DATASTORES.history = make(map[string][]DatastorePoint)
	}
	h.log("loaded")
	return nil
}
