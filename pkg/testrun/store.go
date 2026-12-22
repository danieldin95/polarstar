// Package testrun owns recurring automation plans and per-run log archives.
// One manager process owns the directory; workers never hold a lock over RPC.
package testrun

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"time"
	_ "time/tzdata"
)

type Calendar struct {
	Period  string `json:"period"`
	Zone    string `json:"zone"`
	Hour    int    `json:"hour"`
	Minute  int    `json:"minute"`
	Weekday int    `json:"weekday"` // Sunday = 0
	Day     int    `json:"day"`
}

// Find a real local minute, including across daylight saving transitions.
// A nonexistent minute is skipped; a repeated wall time fires only once.
func (c Calendar) Next(after time.Time) (time.Time, error) {
	loc, err := time.LoadLocation(c.Zone)
	if err != nil || c.Zone == "" || c.Zone == "Local" || len(c.Zone) > 100 || c.Minute < 0 || c.Minute > 59 || c.Hour < 0 || c.Hour > 23 ||
		!slices.Contains([]string{"hourly", "daily", "weekly", "monthly"}, c.Period) ||
		c.Period == "weekly" && (c.Weekday < 0 || c.Weekday > 6) || c.Period == "monthly" && (c.Day < 1 || c.Day > 31) {
		return time.Time{}, errors.New("invalid calendar or timezone")
	}
	// Advance by calendar day, clamping the requested day to the month end.
	from := after.In(loc)
	for d := 0; d < 70; d++ {
		day := time.Date(from.Year(), from.Month(), from.Day()+d, 12, 0, 0, 0, loc)
		if c.Period == "weekly" && int(day.Weekday()) != c.Weekday {
			continue
		}
		if c.Period == "monthly" && day.Day() != min(c.Day, time.Date(day.Year(), day.Month()+1, 0, 12, 0, 0, 0, loc).Day()) {
			continue
		}
		first, last := c.Hour, c.Hour
		if c.Period == "hourly" {
			first, last = 0, 23
		}
		for h := first; h <= last; h++ {
			t := time.Date(day.Year(), day.Month(), day.Day(), h, c.Minute, 0, 0, loc)
			if t.Day() == day.Day() && t.Hour() == h && t.Minute() == c.Minute && t.After(after) {
				return t.UTC(), nil
			}
		}
	}
	return time.Time{}, errors.New("no future occurrence")
}

type Target struct {
	Environment string `json:"environment"`
	Owner       string `json:"owner"`
	Member      string `json:"member"`
	Node        string `json:"node"`
	UUID        string `json:"uuid"`
	Created     string `json:"created"`
}

type Actor struct {
	Name    string `json:"actor"`
	TokenID string `json:"tokenId,omitempty"`
}

type Plan struct {
	Target
	Actor
	Calendar
	Enabled bool      `json:"enabled"`
	NextAt  time.Time `json:"nextAt"`
	Reason  string    `json:"reason,omitempty"`
}

type Run struct {
	Target
	Actor
	ID        string    `json:"id"`
	Trigger   string    `json:"trigger"`
	Scheduled time.Time `json:"scheduled"`
	Started   time.Time `json:"started"`
	Ended     time.Time `json:"ended"`
	State     string    `json:"state"`
	Stage     string    `json:"stage,omitempty"`
	Reason    string    `json:"reason,omitempty"`
	Project   string    `json:"project,omitempty"`
	Auto      string    `json:"auto,omitempty"`
	Case      *int      `json:"case,omitempty"`
	Exit      *int      `json:"exit,omitempty"`
	Archive   string    `json:"archive,omitempty"`
	Files     []File    `json:"files,omitempty"`
}

type index struct {
	Plans map[string]Plan `json:"plans"`
	Runs  map[string]Run  `json:"runs"`
}

type Store struct {
	root string
	mu   sync.Mutex
	data index
}

var validID = regexp.MustCompile("^[0-9a-f]{32}$")

func Open(root string) (*Store, error) {
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	s := &Store{root: root, data: index{map[string]Plan{}, map[string]Run{}}}
	data, err := os.ReadFile(filepath.Join(root, "index.json"))
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(data, &s.data); err != nil {
		return nil, err
	}
	if s.data.Plans == nil || s.data.Runs == nil {
		return nil, errors.New("invalid bootstrap index")
	}
	for id, r := range s.data.Runs {
		if id != r.ID || !validID.MatchString(id) {
			return nil, errors.New("invalid bootstrap run")
		}
	}
	return s, nil
}

func (s *Store) save(next index) error {
	b, err := json.Marshal(next)
	if err != nil {
		return err
	}
	name := filepath.Join(s.root, "index.json")
	if err = os.WriteFile(name+".tmp", b, 0600); err != nil {
		return err
	}
	if err = os.Rename(name+".tmp", name); err != nil {
		return err
	}
	s.data = next
	return nil
}

func (t Target) key() string { return t.Node + "\x00" + t.UUID }

func (s *Store) Set(t Target, p *Plan, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := index{maps.Clone(s.data.Plans), s.data.Runs}
	if p == nil {
		delete(next.Plans, t.key())
	} else {
		item := *p
		item.Target = t
		at, err := item.Calendar.Next(now)
		if err != nil {
			return err
		}
		if item.Enabled {
			item.NextAt = at
		} else {
			item.NextAt = time.Time{}
		}
		next.Plans[t.key()] = item
	}
	return s.save(next)
}

func (s *Store) View(t Target) (*Plan, []Run) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var plan *Plan
	if p, ok := s.data.Plans[t.key()]; ok && p.Target == t {
		plan = &p
	}
	runs := []Run{}
	for _, r := range s.data.Runs {
		if r.Target == t {
			runs = append(runs, r)
		}
	}
	slices.SortFunc(runs, func(a, b Run) int { return b.Started.Compare(a.Started) })
	return plan, runs
}

func (s *Store) Get(id string) (Run, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.data.Runs[id]
	return r, ok
}

func (s *Store) Pending() []Run {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Run
	for _, r := range s.data.Runs {
		if r.State == "running" {
			out = append(out, r)
		}
	}
	return out
}

func create(i *index, t Target, a Actor, trigger string, at, now time.Time) Run {
	var key [16]byte
	rand.Read(key[:])
	r := Run{ID: hex.EncodeToString(key[:]), Target: t, Actor: a, Trigger: trigger, Scheduled: at.UTC(), Started: now.UTC(), State: "running"}
	if now.Sub(at) >= time.Minute {
		r.State, r.Reason, r.Ended = "skipped", "missed", now.UTC()
	}
	for _, other := range i.Runs {
		if other.State == "running" && other.Target.key() == t.key() {
			r.State, r.Reason, r.Ended = "skipped", "busy "+other.ID, now.UTC()
			break
		}
	}
	i.Runs[r.ID] = r
	return r
}

func (s *Store) Manual(t Target, a Actor, now time.Time) (Run, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := index{s.data.Plans, maps.Clone(s.data.Runs)}
	r := create(&next, t, a, "manual", now, now)
	return r, s.save(next)
}

// Due commits each run ID and the next firing together before dispatch.
func (s *Store) Due(now time.Time) ([]Run, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Run
	var next index
	for key, p := range s.data.Plans {
		if !p.Enabled || p.NextAt.After(now) {
			continue
		}
		if next.Plans == nil {
			next = index{maps.Clone(s.data.Plans), maps.Clone(s.data.Runs)}
		}
		at := p.NextAt
		n, err := p.Calendar.Next(now)
		if err != nil {
			return nil, err
		}
		p.NextAt = n
		next.Plans[key] = p
		r := create(&next, p.Target, p.Actor, "scheduled", at, now)
		if r.State == "running" {
			out = append(out, r)
		}
	}
	if next.Plans != nil {
		if err := s.save(next); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (s *Store) Update(r Run, pause bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	old, ok := s.data.Runs[r.ID]
	if !ok || old.State != "running" || old.Target != r.Target {
		return fmt.Errorf("inactive run %s", r.ID)
	}
	next := index{s.data.Plans, maps.Clone(s.data.Runs)}
	next.Runs[r.ID] = r
	if p, ok := next.Plans[r.Target.key()]; pause && ok && p.Target == r.Target && p.Actor == r.Actor {
		next.Plans = maps.Clone(next.Plans)
		p.Enabled, p.NextAt, p.Reason = false, time.Time{}, r.Reason
		next.Plans[r.Target.key()] = p
	}
	return s.save(next)
}
