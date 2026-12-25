package metrics

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

type HostSampling struct {
	Interval int64 `json:"interval"`
}

func (c HostSampling) Valid() bool {
	switch c.Interval {
	case 5, 10, 15, 30, 60:
		return true
	}
	return false
}

func (s *hostSampler) intervalLocked() time.Duration {
	if s.interval == 0 {
		return HostInterval
	}
	return s.interval
}

func (s *hostSampler) IntervalSeconds() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return int64(s.intervalLocked() / time.Second)
}

// Both workers subscribe to the same change channel. Closing it wakes even
// a worker that is waiting on a long interval or reading slow storage.
func (s *hostSampler) schedule() (time.Duration, <-chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.changed == nil {
		s.changed = make(chan struct{})
	}
	return s.intervalLocked(), s.changed
}

func (s *hostSampler) applySampling(c HostSampling) {
	s.mu.Lock()
	defer s.mu.Unlock()
	interval := time.Duration(c.Interval) * time.Second
	if interval == s.intervalLocked() {
		return
	}
	s.interval = interval
	if s.changed != nil {
		close(s.changed)
		s.changed = nil
	}
}

func (s *hostSampler) LoadSampling(dir string) error {
	data, err := os.ReadFile(filepath.Join(dir, "host-history.json"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var c HostSampling
	if err = json.Unmarshal(data, &c); err != nil {
		return err
	}
	if !c.Valid() {
		return fmt.Errorf("unsupported host sampling interval %d", c.Interval)
	}
	s.applySampling(c)
	return nil
}

// Serialize saves separately from sampling. Publish only after the file has
// been atomically replaced, so a failed write leaves both settings unchanged.
func (s *hostSampler) SaveSampling(dir string, c HostSampling) error {
	if dir == "" || !c.Valid() {
		return fmt.Errorf("invalid host sampling configuration")
	}
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	file, err := os.CreateTemp(dir, ".host-history-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(c)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Rename(file.Name(), filepath.Join(dir, "host-history.json")); err != nil {
		return err
	}
	s.applySampling(c)
	return nil
}
