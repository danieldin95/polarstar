package testrun

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"time"
)

func (r Run) Console() bool {
	return r.Trigger == "deployment" || r.Trigger == "retry"
}

// Console runs are observations, never jobs to dispatch or resume. Keep live
// progress in memory until the node confirms a result. Only summaries are
// retained: the serial transcript always belongs to the latest bootstrap.
func (s *Store) SyncConsole(samples []Run, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	current := make(map[Target]Run)
	var next index
	for _, r := range samples {
		if !r.Console() || r.Started.IsZero() || r.Started.After(now.Add(time.Minute)) {
			continue
		}
		key, _ := json.Marshal([]any{r.Target, r.Trigger, r.Started.UTC()})
		hash := sha256.Sum256(key)
		r.ID = hex.EncodeToString(hash[:16])
		r.Scheduled = r.Started
		if r.CurrentConsole && r.Started.After(current[r.Target].Started) {
			current[r.Target] = r
		}
		if r.State == "running" || r.Ended.Before(r.Started) || r.Ended.After(now.Add(time.Minute)) ||
			now.Sub(r.Ended) > 90*24*time.Hour || !s.data.Deleted[r.ID].IsZero() {
			continue
		}
		if _, exists := s.data.Runs[r.ID]; exists {
			continue
		}
		if next.Runs == nil {
			next = s.data.cloneRuns()
		}
		r.CurrentConsole = false
		next.Runs[r.ID] = r
	}
	if next.Runs != nil {
		if err := s.save(next); err != nil {
			return err
		}
	}
	s.console = current
	return nil
}

// history is called under mu. The current log is a link to the member, not
// an archived run file. Never advertise it for an older diagnostic retry.
func (s *Store) history(yield func(Run) bool) {
	for _, r := range s.data.Runs {
		r.CurrentConsole = r.Console() && s.console[r.Target].ID == r.ID
		if !yield(r) {
			return
		}
	}
	for _, r := range s.console {
		if r.State == "running" && s.data.Runs[r.ID].ID == "" && s.data.Deleted[r.ID].IsZero() {
			r.CurrentConsole = true
			if !yield(r) {
				return
			}
		}
	}
}
