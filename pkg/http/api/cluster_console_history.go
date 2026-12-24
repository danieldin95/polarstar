package api

import (
	"bufio"
	"bytes"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/bootstrap"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/testrun"
)

// The node sends only marker summaries over the existing inventory request.
// Manual and scheduled jobs have private logs and never write these markers.
type consoleRun struct {
	automationResult
	Started time.Time `json:"started"`
	Trigger string    `json:"trigger"`
	Current bool      `json:"current,omitempty"`
}

type consoleCursor struct {
	info    os.FileInfo
	offset  int64
	skip    bool
	markers string
	started time.Time
	trigger string
	done    []consoleRun
}

var consoleCursors = struct {
	sync.Mutex
	byGuest map[string]*consoleCursor
}{byGuest: make(map[string]*consoleCursor)}

const retryMarker = "bootstrap: re-running the project setup"

func (c *consoleCursor) line(line string) {
	if _, raw, ok := strings.Cut(line, bootstrap.ConsoleMarker+" start "); ok {
		if n := len(c.done); n != 0 {
			c.done[n-1].Current = false
		}
		c.started, _ = time.Parse(time.RFC3339, strings.TrimSpace(raw))
		c.trigger = "deployment"
		c.markers = ""
	}
	if c.started.IsZero() {
		return
	}
	if line == retryMarker {
		c.trigger = "retry"
		return
	}
	if !strings.Contains(line, bootstrap.ConsoleMarker+" ") && !strings.HasPrefix(strings.TrimSpace(line), "automation_RESULT rc=") {
		return
	}
	if len(c.markers)+len(line) > 4096 {
		c.started = time.Time{}
		c.markers = ""
		return
	}
	c.markers += line + "\n"
	if strings.Contains(line, bootstrap.ConsoleMarker+" end ") {
		result, ok := consoleAutomationResult(c.markers)
		if !ok {
			// Completion without a unique case exit code cannot establish a pass.
			status, _, _ := bootstrap.ParseConsole(c.markers)
			if status.State == "done" && status.Stage == "post-create" {
				if at, err := time.Parse(time.RFC3339, status.At); err == nil {
					result, ok = automationResult{State: "unknown", Stage: status.Stage, At: at, Exit: &status.ExitCode}, true
				}
			}
		}
		if ok && result.State != "running" {
			c.done = append(c.done, consoleRun{result, c.started, c.trigger, true})
			if len(c.done) > 16 {
				c.done = c.done[1:]
			}
		}
		c.started = time.Time{}
		c.markers = ""
	}
}

// Read append-only console output once. Bound catch-up after a restart, and
// never keep the transcript, partial user output or an unbounded line.
func (c *consoleCursor) read(path string, running bool) []consoleRun {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	if c.info == nil || !os.SameFile(c.info, info) || info.Size() < c.info.Size() ||
		(info.Size() == c.info.Size() && !info.ModTime().Equal(c.info.ModTime())) {
		*c = consoleCursor{}
	}
	c.info = info
	if info.Size()-c.offset > 4<<20 {
		c.offset, c.skip = info.Size()-(4<<20), true
		c.started, c.markers = time.Time{}, ""
	}
	if c.offset < info.Size() {
		reader := bufio.NewReader(io.NewSectionReader(f, c.offset, info.Size()-c.offset))
		for {
			line, err := reader.ReadSlice('\n')
			if err == bufio.ErrBufferFull {
				c.offset += int64(len(line))
				c.skip = true
				continue
			}
			if err != nil {
				// Re-read an incomplete line on the next poll.
				break
			}
			c.offset += int64(len(line))
			if !c.skip && (bytes.Contains(line, []byte(bootstrap.ConsoleMarker)) ||
				bytes.Contains(line, []byte("automation_RESULT")) || bytes.Contains(line, []byte(retryMarker))) {
				c.line(strings.TrimSpace(string(line)))
			}
			c.skip = false
		}
	}
	out := append([]consoleRun(nil), c.done...)
	if running && !c.started.IsZero() {
		if result, ok := consoleAutomationResult(c.markers); ok && result.State == "running" {
			out = append(out, consoleRun{result, c.started, c.trigger, true})
		}
	}
	return out
}

func collectConsoleHistory(list schema.ListInstance) map[string][]consoleRun {
	consoleCursors.Lock()
	defer consoleCursors.Unlock()
	next := make(map[string]*consoleCursor)
	history := make(map[string][]consoleRun)
	for _, vm := range list.Items {
		if vm.Labels[EnvironmentLabel] == "" || vm.ConsoleLogPath == "" {
			continue
		}
		cursor := consoleCursors.byGuest[vm.UUID]
		if cursor == nil {
			cursor = &consoleCursor{}
		}
		next[vm.UUID] = cursor
		if runs := cursor.read(vm.ConsoleLogPath, vm.State == "running"); len(runs) > 0 {
			history[vm.UUID] = runs
		}
	}
	consoleCursors.byGuest = next
	return history
}

// Match both inventory identity and manager ownership before binding any
// node-reported result to the current incarnation of a deployment.
func consoleSamples(records []schema.ClusterEnvironmentRecord, entries map[string]dashboardEntry, now time.Time) []testrun.Run {
	byGuest := make(map[dashboardMember][]consoleRun)
	for node, entry := range entries {
		sample := entry.data.instances
		if sample.failed || now.Sub(sample.at) > dashboardMaxAge {
			continue
		}
		for _, vm := range sample.value.Items {
			if runs := sample.value.History[vm.UUID]; len(runs) > 0 {
				byGuest[dashboardMember{node, vm.UUID, vm.Name, vm.Labels[EnvironmentLabel]}] = runs
			}
		}
	}
	var out []testrun.Run
	for _, rec := range records {
		if rec.EnvRevision == 0 || (rec.State != "ready" && rec.State != "degraded") {
			continue
		}
		created, err := time.Parse(time.RFC3339, rec.CreatedAt)
		if err != nil {
			continue
		}
		for _, m := range rec.Members {
			t := scheduleTarget(rec, m)
			if m.State != "ready" || m.Instance == "" || m.InstanceName == "" || normalizeResourceOwner(m.Owner) != t.Owner {
				continue
			}
			if assigned := clusterOwnerFor(m.Node, m.Instance); assigned != "" && assigned != t.Owner {
				continue
			}
			key := dashboardMember{m.Node, m.Instance, m.InstanceName, clusterMemberEnvironmentName(rec.Name, m.Name)}
			for _, row := range byGuest[key] {
				if row.Started.Before(created.Truncate(time.Second)) || row.At.Before(row.Started) || row.At.After(now.Add(time.Minute)) {
					continue
				}
				if row.Stage != "clone" && row.Stage != "clone-auto" && row.Stage != "post-create" {
					continue
				}
				r := testrun.Run{Target: t, Trigger: row.Trigger, Started: row.Started, Stage: row.Stage,
					State: row.State, Case: row.Case, Exit: row.Exit, CurrentConsole: row.Current}
				switch r.State {
				case "unknown":
					r.Reason = "missing_case_result"
					fallthrough
				case "failed", "passed", "error":
					r.Ended = row.At
				case "running":
				default:
					continue
				}
				out = append(out, r)
			}
		}
	}
	return out
}
