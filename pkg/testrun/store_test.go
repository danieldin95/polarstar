package testrun

import (
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCalendar(t *testing.T) {
	for _, tc := range []struct{ p, after, want string }{
		{"hourly", "2028-02-28T01:10:00+08:00", "2028-02-28T02:10:00+08:00"},
		{"daily", "2028-02-28T03:00:00+08:00", "2028-02-29T02:10:00+08:00"},
		{"weekly", "2028-02-28T03:00:00+08:00", "2028-03-06T02:10:00+08:00"},
		{"monthly", "2028-02-01T00:00:00+08:00", "2028-02-29T02:10:00+08:00"},
		{"monthly", "2028-02-29T02:10:00+08:00", "2028-03-31T02:10:00+08:00"},
	} {
		after, _ := time.Parse(time.RFC3339, tc.after)
		want, _ := time.Parse(time.RFC3339, tc.want)
		c := Calendar{Period: tc.p, Zone: "Asia/Shanghai", Minute: 10, Hour: 2, Weekday: 1, Day: 31}
		got, err := c.Next(after)
		if err != nil || !got.Equal(want) {
			t.Fatalf("%s %v %v", tc.p, got, err)
		}
	}
	for _, c := range []Calendar{{Period: "daily", Zone: "../bad"}, {Period: "monthly", Zone: "UTC", Day: 0}, {Period: "weekly", Zone: "UTC", Weekday: 7}, {Period: "hourly", Zone: "UTC", Minute: 60}} {
		if _, err := c.Next(time.Now()); err == nil {
			t.Errorf("accepted %+v", c)
		}
	}
}

func TestDeleteRun(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	target := Target{Node: "node", UUID: "vm", Owner: "bob"}
	plan := Plan{Calendar: Calendar{Period: "daily", Zone: "UTC"}, Enabled: true}
	if err := s.Set(target, &plan, now); err != nil {
		t.Fatal(err)
	}
	run, err := s.Manual(target, Actor{}, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteRuns([]string{run.ID}); err != ErrRunRunning {
		t.Fatal("running", err)
	}
	other, err := s.Manual(target, Actor{}, now)
	if err != nil || other.State != "skipped" {
		t.Fatal("lost overlap protection", other, err)
	}
	run.State, run.Ended = "failed", now
	if err := s.Finish(run, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, run.ID, Bootstrap)); err != nil {
		t.Fatal(err)
	}
	// A failed index write must leave both the record and its logs intact.
	tmp := filepath.Join(dir, "index.json.tmp")
	if err := os.Mkdir(tmp, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteRuns([]string{run.ID}); err == nil {
		t.Fatal("deletion succeeded without persisting the index")
	}
	if _, ok := s.Get(run.ID); !ok {
		t.Fatal("lost run after failed deletion")
	}
	if _, err := os.Stat(filepath.Join(dir, run.ID, Bootstrap)); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(tmp); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteRuns([]string{run.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, run.ID)); !os.IsNotExist(err) {
		t.Fatal("archive directory", err)
	}
	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	p, runs := s.View(target)
	if p == nil || !p.Enabled || len(runs) != 1 || runs[0].ID != other.ID {
		t.Fatal("unexpected schedule after deletion", p, runs)
	}
	if err := s.DeleteRuns([]string{other.ID}); err != nil {
		t.Fatal("skipped run without logs", err)
	}
}

func TestRestartOverlapArchive(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 1, 2, 0, 0, 0, time.UTC)
	target := Target{Node: "n", UUID: "u", Owner: "alice"}
	p := Plan{Calendar: Calendar{Period: "hourly", Zone: "UTC"}, Enabled: true}
	if err := s.Set(target, &p, now); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Hour)
	due, err := s.Due(now)
	if err != nil || len(due) != 1 {
		t.Fatal(due, err)
	}
	r := due[0]
	if err := s.Append(r.ID, Bootstrap, []byte("one\nAuthorization: Bear")); err != nil {
		t.Fatal(err)
	}
	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if pending := s.Pending(); len(pending) != 1 || pending[0].ID != r.ID {
		t.Fatal(pending)
	}
	for _, when := range []time.Time{now, now.Add(time.Hour), now.Add(4 * time.Hour)} {
		if d, err := s.Due(when); err != nil || len(d) != 0 {
			t.Fatal(d, err)
		}
	}
	if skip, err := s.Manual(target, Actor{}, now); err != nil || skip.State != "skipped" {
		t.Fatal(skip, err)
	}
	if err := s.Append(r.ID, Bootstrap, []byte("er secret\ntwo\n-----BEGIN OPENSSH PRIVATE KEY-----\nkey\n-----END OPENSSH PRIVATE KEY-----\n")); err != nil {
		t.Fatal(err)
	}
	if err := s.Append(r.ID, Automation, []byte("case=1\n")); err != nil {
		t.Fatal(err)
	}
	r.State, r.Ended = "failed", now
	if err := s.Finish(r, false); err != nil {
		t.Fatal(err)
	}
	got, _ := s.Get(r.ID)
	if len(got.Files) != 2 || got.Archive != "complete" {
		t.Fatal(got)
	}
	f, err := s.Log(got, Bootstrap)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(f)
	f.Close()
	if err != nil || !strings.Contains(string(data), "one\n[redacted]\ntwo") || strings.Contains(string(data), "secret") || strings.Contains(string(data), "key") || fmt.Sprintf("%x", sha256.Sum256(data)) != got.Files[0].SHA256 {
		t.Fatalf("archive %s: %v", data, err)
	}
	if _, err := s.Log(got, "../index.json"); err == nil {
		t.Fatal("traversal")
	}
	if err = s.Set(target, nil, now); err != nil {
		t.Fatal(err)
	}
	if plan, items := s.View(target); plan != nil || len(items) != 4 {
		t.Fatal(plan, len(items))
	}
	if err = s.Prune(now.Add(31 * 24 * time.Hour)); err != nil {
		t.Fatal(err)
	}
	got, _ = s.Get(r.ID)
	if got.Archive != "expired" || len(got.Files) > 0 {
		t.Fatal(got)
	}
}

func TestSchedulePauseAndDST(t *testing.T) {
	c := Calendar{Period: "daily", Zone: "America/New_York", Hour: 2, Minute: 30}
	after, _ := time.Parse(time.RFC3339, "2027-03-13T03:00:00-05:00")
	want, _ := time.Parse(time.RFC3339, "2027-03-15T02:30:00-04:00")
	if got, err := c.Next(after); err != nil || !got.Equal(want) {
		t.Fatal(got, err)
	}
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	target := Target{Node: "n", UUID: "u", Member: "test", Owner: "alice"}
	p := Plan{Calendar: c, Enabled: true, Actor: Actor{Name: "alice"}}
	if err = s.Set(target, &p, after); err != nil {
		t.Fatal(err)
	}
	rows, err := s.Due(want)
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	r := rows[0]
	r.State, r.Reason, r.Ended = "error", "access_revoked", want
	if err = s.Finish(r, true); err != nil {
		t.Fatal(err)
	}
	plan, history := s.View(target)
	if plan == nil || plan.Enabled || len(history) != 1 || len(history[0].Files) != 1 || history[0].Files[0].Name != Bootstrap {
		t.Fatal(plan, history)
	}
	if more, err := s.Due(want.Add(24 * time.Hour)); err != nil || len(more) > 0 {
		t.Fatal(more, err)
	}
	target.UUID = "replacement"
	if plan, history = s.View(target); plan != nil || len(history) != 0 {
		t.Fatal("replacement inherited schedule or logs")
	}
}

func TestManualAllSkipsOnlyBusyInstance(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	targets := []Target{{Member: "db", Node: "a", UUID: "1"}, {Member: "web", Node: "b", UUID: "2"}}
	if _, err = s.Manual(targets[0], Actor{}, now); err != nil {
		t.Fatal(err)
	}
	runs, err := s.ManualAll(targets, Actor{}, now.Add(time.Minute))
	if err != nil || len(runs) != 2 || runs[0].State != "skipped" || runs[1].State != "running" || len(s.Pending()) != 2 {
		t.Fatal(err, runs)
	}
	_, history, _ := s.ViewAll(targets)
	if len(history) != 3 || history[0].Member != "db" || history[1].Member != "web" || !history[2].Started.Equal(now) {
		t.Fatal(history)
	}
}

func TestLiveLogPreview(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	r, err := s.Manual(Target{Node: "node", UUID: "vm", Owner: "bob"}, Actor{}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{Report, "../index.json", Bootstrap + ".part"} {
		if _, err := s.Preview(r.ID, file); err == nil {
			t.Fatal("unexpected preview", file)
		}
	}
	check := func(chunk, want string) {
		t.Helper()
		if err := s.Append(r.ID, Bootstrap, []byte(chunk)); err != nil {
			t.Fatal(err)
		}
		got, err := s.Preview(r.ID, Bootstrap)
		if err != nil || got != want {
			t.Fatalf("preview length %d, want %d: %v", len(got), len(want), err)
		}
	}
	check("", "")
	check("start\nAuthoriz", "start\n")
	check("ation: Bearer abc\n-----BEGIN OPENSSH PRIVATE KEY-----\n", "start\n[redacted]\n[redacted]\n")
	check("key\n", "start\n[redacted]\n[redacted]\n[redacted]\n")
	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	check("more key\n-----END OPENSSH PRIVATE KEY-----\nok\n", "start\n"+strings.Repeat("[redacted]\n", 5)+"ok\n")
	full := strings.Repeat("abcd123\n", previewBytes/8)
	check(full, full)
	check("", full)
	check(strings.Repeat("x", previewBytes), full[24:]+"[long line omitted]\n")
	check("hidden\nend\npartial", full[24:]+"[long line omitted]\nend\n")
	r.State, r.Ended = "passed", time.Now()
	if err := s.Finish(r, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Preview(r.ID, Bootstrap); err == nil || len(s.previews) != 0 {
		t.Fatal("live preview retained after finish")
	}
	r, _ = s.Get(r.ID)
	file, err := s.Log(r, Bootstrap)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil || !strings.Contains(string(data), "[long line omitted]\nend\npartial\nstate=passed") {
		t.Fatal("missing final unterminated line", err)
	}
}

func TestScheduleSummaryLatest(t *testing.T) {
	a := Target{Member: "web", Owner: "bob"}
	b := Target{Member: "worker", Owner: "bob"}
	now := time.Now().UTC()
	s := Store{data: index{Runs: map[string]Run{
		"old":    {Target: a, Started: now.Add(-time.Hour), State: "skipped"},
		"first":  {Target: a, Started: now, State: "failed"},
		"second": {Target: b, Started: now, State: "passed"},
		"other":  {Target: Target{Member: "web", Owner: "alice"}, Started: now.Add(time.Hour), State: "running"},
	}}}
	got := s.Summaries(map[string][]Target{"lab": {a, b}})["lab"]
	if got.RunCount != 3 || got.Running != 0 || got.Latest == nil || !got.Latest.Started.Equal(now) ||
		len(got.Latest.States) != 2 || got.Latest.States["failed"] != 1 || got.Latest.States["passed"] != 1 {
		t.Fatalf("unexpected latest run summary: %+v", got)
	}
}

func TestDueWithSkipped(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 1, 2, 0, 0, 0, time.UTC)
	target := Target{Node: "a", UUID: "vm"}
	plan := Plan{Enabled: true, Calendar: Calendar{Period: "hourly", Zone: "UTC"}}
	if err := s.Set(target, &plan, now); err != nil {
		t.Fatal(err)
	}
	runs, err := s.DueWithSkipped(now.Add(61 * time.Minute))
	if err != nil || len(runs) != 1 || runs[0].State != "skipped" || runs[0].Reason != "missed" {
		t.Fatal(runs, err)
	}
	manual, err := s.Manual(target, Actor{}, now.Add(90*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	runs, err = s.DueWithSkipped(now.Add(2 * time.Hour))
	if err != nil || len(runs) != 1 || runs[0].State != "skipped" || runs[0].Reason != "busy "+manual.ID {
		t.Fatal(runs, err)
	}
	if pending := s.Pending(); len(pending) != 1 || pending[0].ID != manual.ID {
		t.Fatal(pending)
	}
}
