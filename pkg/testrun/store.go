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
	"strings"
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
	ID             string    `json:"id"`
	Trigger        string    `json:"trigger"`
	Scheduled      time.Time `json:"scheduled"`
	Started        time.Time `json:"started"`
	Ended          time.Time `json:"ended"`
	State          string    `json:"state"`
	Stage          string    `json:"stage,omitempty"`
	Reason         string    `json:"reason,omitempty"`
	Project        string    `json:"project,omitempty"`
	Auto           string    `json:"auto,omitempty"`
	Case           *int      `json:"case,omitempty"`
	Exit           *int      `json:"exit,omitempty"`
	Archive        string    `json:"archive,omitempty"`
	Files          []File    `json:"files,omitempty"`
	CurrentConsole bool      `json:"currentConsole,omitempty"`
	ShortWorkDir   bool      `json:"shortWorkDir,omitempty"`
	ExpiredAt      string    `json:"expiredAt,omitempty"` // Lease deadline observed when this run stopped.
}

type index struct {
	// Suppress deleted summaries while a node can still report them.
	Deleted map[string]time.Time `json:"deletedConsole,omitempty"`
	Plans   map[string]Plan      `json:"plans"`
	Runs    map[string]Run       `json:"runs"`
}

func (i index) cloneRuns() index {
	i.Runs = maps.Clone(i.Runs)
	return i
}

type Store struct {
	console  map[Target]Run
	root     string
	mu       sync.Mutex
	data     index
	previews map[string]*logPreview
}

var validID = regexp.MustCompile("^[0-9a-f]{32}$")

func Open(root string) (*Store, error) {
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	s := &Store{root: root, previews: make(map[string]*logPreview), data: index{Plans: map[string]Plan{}, Runs: map[string]Run{}}}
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
	return s.SetAll([]Target{t}, p, now)
}

// SetAll commits a deployment's plans in one index update. Each instance
// retains its own identity and overlap protection when the timer fires.
func (s *Store) SetAll(targets []Target, p *Plan, now time.Time) error {
	return s.setAll(targets, p, now, false)
}

var ErrPlanExists = errors.New("a selected instance already has a schedule")

func (s *Store) CreateAll(targets []Target, p Plan, now time.Time) error {
	return s.setAll(targets, &p, now, true)
}

func (s *Store) setAll(targets []Target, p *Plan, now time.Time, createOnly bool) error {
	var item Plan
	if p != nil {
		item = *p
		at, err := item.Calendar.Next(now)
		if err != nil {
			return err
		}
		item.NextAt = time.Time{}
		if item.Enabled {
			item.NextAt = at
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.data
	next.Plans = maps.Clone(s.data.Plans)
	for _, t := range targets {
		if p == nil {
			if old, ok := next.Plans[t.key()]; ok && old.Target == t {
				delete(next.Plans, t.key())
			}
		} else {
			if _, exists := next.Plans[t.key()]; createOnly && exists {
				return ErrPlanExists
			}
			item.Target = t
			next.Plans[t.key()] = item
		}
	}
	return s.save(next)
}

func (s *Store) View(t Target) (*Plan, []Run) {
	plan, runs, _ := s.ViewAll([]Target{t})
	return plan, runs
}

// ViewAll returns a common schedule only when every target agrees. Legacy
// per-member plans and independently paused targets can differ.
func (s *Store) ViewAll(targets []Target) (*Plan, []Run, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	plan, mixed := s.commonPlan(targets)
	selected := make(map[Target]bool, len(targets))
	for _, t := range targets {
		selected[t] = true
	}
	runs := []Run{}
	for r := range s.history {
		if selected[r.Target] {
			runs = append(runs, r)
		}
	}
	slices.SortFunc(runs, func(a, b Run) int {
		if order := b.Started.Compare(a.Started); order != 0 {
			return order
		}
		return strings.Compare(a.Member, b.Member)
	})
	return plan, runs, mixed
}

// Caller holds s.mu.
func (s *Store) commonPlan(targets []Target) (*Plan, bool) {
	var plan *Plan
	mixed := false
	for i, t := range targets {
		p, ok := s.data.Plans[t.key()]
		if !ok || p.Target != t {
			mixed = mixed || plan != nil
			continue
		}
		if plan == nil {
			mixed = mixed || i != 0
			plan = &p
		} else if p.Calendar != plan.Calendar || p.Enabled != plan.Enabled || !p.NextAt.Equal(plan.NextAt) || p.Reason != plan.Reason {
			mixed = true
		}
	}
	if mixed {
		plan = nil
	}
	return plan, mixed
}

// RunSummary groups instances started together by the same scheduler tick
// or manual request. A deployment can have both failures and successes.
type RunSummary struct {
	Started time.Time      `json:"started"`
	States  map[string]int `json:"states"`
}

type Summary struct {
	Plan     *Plan
	Mixed    bool
	RunCount int
	Running  int
	Latest   *RunSummary
}

// Summaries scans history once for all deployments without sorting individual runs.
func (s *Store) Summaries(deployments map[string][]Target) map[string]*Summary {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]*Summary, len(deployments))
	selected := make(map[Target]*Summary)
	for name, targets := range deployments {
		plan, mixed := s.commonPlan(targets)
		summary := &Summary{Plan: plan, Mixed: mixed}
		out[name] = summary
		for _, t := range targets {
			selected[t] = summary
		}
	}
	for r := range s.history {
		if summary := selected[r.Target]; summary != nil {
			summary.RunCount++
			if summary.Latest == nil {
				summary.Latest = &RunSummary{Started: r.Started, States: make(map[string]int)}
			} else if r.Started.After(summary.Latest.Started) {
				summary.Latest.Started = r.Started
				clear(summary.Latest.States)
			}
			if r.Started.Equal(summary.Latest.Started) {
				summary.Latest.States[r.State]++
			}
			if r.State == "running" {
				summary.Running++
			}
		}
	}
	return out
}

func (s *Store) Get(id string) (Run, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.data.Runs[id]; ok {
		r.CurrentConsole = r.Console() && s.console[r.Target].ID == id
		return r, true
	}
	// Live console observations have no persisted job or log spool.
	for _, r := range s.console {
		if r.ID == id && r.State == "running" && s.data.Deleted[id].IsZero() {
			return r, true
		}
	}
	return Run{}, false
}

var ErrRunRunning = errors.New("cannot delete a running test")

// DeleteRuns validates the entire selection before committing a single index change.
func (s *Store) DeleteRuns(ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	previous := s.data
	next := s.data.cloneRuns()
	next.Deleted = maps.Clone(previous.Deleted)
	for _, id := range ids {
		r, ok := next.Runs[id]
		if !ok {
			return os.ErrNotExist
		}
		if r.State == "running" {
			return ErrRunRunning
		}
		if r.Console() {
			if next.Deleted == nil {
				next.Deleted = make(map[string]time.Time)
			}
			next.Deleted[id] = r.Ended
		}
		delete(next.Runs, id)
	}
	if err := s.save(next); err != nil {
		return err
	}
	for i, id := range ids {
		if err := os.RemoveAll(filepath.Join(s.root, id)); err != nil {
			// Restore only the records whose archives still need cleanup.
			retry := next.cloneRuns()
			retry.Deleted = maps.Clone(next.Deleted)
			for _, remaining := range ids[i:] {
				retry.Runs[remaining] = previous.Runs[remaining]
				delete(retry.Deleted, remaining)
			}
			return errors.Join(err, s.save(retry))
		}
	}
	return nil
}

// Activity keeps individual failures so a retry cannot replace an earlier
// failure. LastEnded also lets callers discard stale console progress.
type Activity struct {
	LastEnded  time.Time
	LastPassed time.Time
	Running    Run
	Failures   []Run
}

// ActivityByTarget snapshots progress and failures under one lock. A skipped
// or unconfirmed run never clears a failure. Map iteration is unordered, so
// apply the last pass cutoff only after visiting every run.
func (s *Store) ActivityByTarget(targets []Target) map[Target]*Activity {
	out := make(map[Target]*Activity, len(targets))
	for _, t := range targets {
		out[t] = &Activity{}
	}
	s.mu.Lock()
	for r := range s.history {
		a := out[r.Target]
		if a == nil {
			continue
		}
		switch r.State {
		case "running":
			if a.Running.ID == "" || !r.Console() {
				a.Running = r
			}
			continue
		case "passed":
			if r.Ended.After(a.LastPassed) {
				a.LastPassed = r.Ended
			}
		case "failed", "error", "timeout":
			if r.Ended.After(a.LastPassed) {
				a.Failures = append(a.Failures, r)
			}
		default:
			continue
		}
		if r.Ended.After(a.LastEnded) {
			a.LastEnded = r.Ended
		}
	}
	s.mu.Unlock()
	for _, a := range out {
		a.Failures = slices.DeleteFunc(a.Failures, func(r Run) bool {
			return !r.Ended.After(a.LastPassed)
		})
	}
	return out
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
	runs, err := s.ManualAll([]Target{t}, a, now)
	if err != nil {
		return Run{}, err
	}
	return runs[0], nil
}

// ManualAll reserves every run before the caller dispatches any of them.
func (s *Store) ManualAll(targets []Target, a Actor, now time.Time) ([]Run, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.data.cloneRuns()
	runs := make([]Run, 0, len(targets))
	for _, t := range targets {
		runs = append(runs, create(&next, t, a, "manual", now, now))
	}
	if err := s.save(next); err != nil {
		return nil, err
	}
	return runs, nil
}

// Due commits each run ID and the next firing together before dispatch.
func (s *Store) Due(now time.Time) ([]Run, error) {
	runs, err := s.DueWithSkipped(now)
	return slices.DeleteFunc(runs, func(r Run) bool { return r.State != "running" }), err
}

// DueWithSkipped also returns persisted missed and busy runs for auditing.
func (s *Store) DueWithSkipped(now time.Time) ([]Run, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Run
	var next index
	for key, p := range s.data.Plans {
		if !p.Enabled || p.NextAt.After(now) {
			continue
		}
		if next.Plans == nil {
			next = s.data.cloneRuns()
			next.Plans = maps.Clone(s.data.Plans)
		}
		at := p.NextAt
		n, err := p.Calendar.Next(now)
		if err != nil {
			return nil, err
		}
		p.NextAt = n
		next.Plans[key] = p
		r := create(&next, p.Target, p.Actor, "scheduled", at, now)
		out = append(out, r)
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
	next := s.data.cloneRuns()
	next.Runs[r.ID] = r
	if p, ok := next.Plans[r.Target.key()]; pause && ok && p.Target == r.Target && p.Actor == r.Actor {
		next.Plans = maps.Clone(next.Plans)
		p.Enabled, p.NextAt, p.Reason = false, time.Time{}, r.Reason
		next.Plans[r.Target.key()] = p
	}
	return s.save(next)
}
