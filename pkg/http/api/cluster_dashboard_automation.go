package api

import (
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/bootstrap"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/testrun"
)

// The optional dashboard view extends the existing inventory batch. Older
// nodes still supply power states and the manager still has scheduled runs.
type dashboardInventory struct {
	schema.ListInstance
	History    map[string][]consoleRun     `json:"consoleHistory,omitempty"`
	Automation map[string]automationResult `json:"automation,omitempty"`
}

type automationResult struct {
	State string    `json:"state"`
	Stage string    `json:"stage,omitempty"`
	At    time.Time `json:"at"`
	Case  *int      `json:"case,omitempty"`
	Exit  *int      `json:"exit,omitempty"`
}

type dashboardMember struct{ node, uuid, name, label string }

type dashboardRun struct {
	automationResult
	Environment string `json:"environment"`
	Deployment  string `json:"deployment"`
	Member      string `json:"member"`
	Node        string `json:"node"`
	UUID        string `json:"uuid"`
	Trigger     string `json:"trigger"`
	RunID       string `json:"runId,omitempty"`
	Reason      string `json:"reason,omitempty"`
	Archive     string `json:"archive,omitempty"`
}

func collectDashboardInventory(list schema.ListInstance) dashboardInventory {
	view := dashboardInventory{ListInstance: list, History: collectConsoleHistory(list), Automation: make(map[string]automationResult)}
	for _, vm := range list.Items {
		if vm.Labels[EnvironmentLabel] == "" || vm.ConsoleLogPath == "" {
			continue
		}
		if runs := view.History[vm.UUID]; len(runs) > 0 && runs[len(runs)-1].Current {
			view.Automation[vm.UUID] = runs[len(runs)-1].automationResult
			continue
		}
		// Reuse the path from the inventory XML. No extra virsh calls or
		// guest-agent probes, and no transcript or host path on the wire.
		if text, _, err := readConsoleLog(vm.ConsoleLogPath, environmentLogLimit); err == nil {
			if result, ok := consoleAutomationResult(text); ok && (result.State != "running" || vm.State == "running") {
				view.Automation[vm.UUID] = result
			}
		}
	}
	return view
}

func consoleAutomationResult(text string) (automationResult, bool) {
	status, log, truncated := bootstrap.ParseConsole(text)
	at, err := time.Parse(time.RFC3339, status.At)
	if err != nil {
		return automationResult{}, false
	}
	switch status.Stage {
	case "clone", "clone-auto", "post-create":
	default:
		return automationResult{}, false
	}
	result := automationResult{State: status.State, At: at, Stage: status.Stage}
	if status.State == "running" {
		return result, true
	}
	result.Exit = &status.ExitCode
	if status.State == "failed" {
		result.State = "error"
		return result, true
	}
	if status.State != "done" || status.Stage != "post-create" {
		return automationResult{}, false
	}
	// A long build can push the start marker out of the console tail.
	// The result then precedes the first remaining (final) stage marker.
	if truncated {
		log, _, _ = strings.Cut(text, bootstrap.ConsoleMarker+" end")
	}
	for line := range strings.SplitSeq(log, "\n") {
		if rc, found := strings.CutPrefix(strings.TrimSpace(line), "automation_RESULT rc="); found {
			code, err := strconv.Atoi(rc)
			if err != nil || code < 0 || code > 255 || result.Case != nil {
				return automationResult{}, false
			}
			result.Case = &code
		}
	}
	if result.Case == nil {
		return automationResult{}, false
	}
	result.State = "passed"
	if *result.Case != 0 {
		result.State = "failed"
	}
	return result, true
}

// Match the current deployment incarnation before comparing first-boot,
// diagnostic retry and scheduled results. Public visibility grants no logs.
func dashboardAutomation(user schema.User, records []schema.ClusterEnvironmentRecord, results map[dashboardMember]automationResult, store *testrun.Store) (failures, running []dashboardRun) {
	targets := make(map[testrun.Target]dashboardRun)
	var selected []testrun.Target
	for _, rec := range records {
		owner := normalizeResourceOwner(rec.Owner)
		if !scheduleAllowed(user, owner) || (rec.State != "ready" && rec.State != "degraded") {
			continue
		}
		for _, m := range rec.Members {
			if m.State != "ready" || m.Node == "" || m.Instance == "" || m.InstanceName == "" || normalizeResourceOwner(m.Owner) != owner {
				continue
			}
			if assigned := clusterOwnerFor(m.Node, m.Instance); assigned != "" && assigned != owner {
				continue
			}
			t := scheduleTarget(rec, m)
			selected = append(selected, t)
			key := dashboardMember{m.Node, m.Instance, m.InstanceName, clusterMemberEnvironmentName(rec.Name, m.Name)}
			targets[t] = dashboardRun{
				automationResult: results[key], Environment: rec.Environment, Deployment: rec.Name,
				Member: m.Name, Node: m.Node, UUID: m.Instance, Trigger: "automation",
			}
		}
	}
	if len(selected) == 0 {
		return nil, nil
	}
	var activity map[testrun.Target]*testrun.Activity
	if store != nil {
		activity = store.ActivityByTarget(selected)
	}
	for t, row := range targets {
		a := activity[t]
		if a == nil {
			a = &testrun.Activity{}
		}
		// Prefer a manager run ID over stale progress from the console.
		if run := a.Running; run.ID != "" {
			live := row
			live.Trigger, live.RunID = run.Trigger, run.ID
			if run.Console() {
				live.RunID = ""
			}
			live.automationResult = automationResult{State: run.State, Stage: run.Stage, At: run.Started}
			running = append(running, live)
		} else if row.State == "running" && row.At.After(a.LastEnded) {
			running = append(running, row)
		}
		for _, run := range a.Failures {
			if row.State == "passed" && row.At.After(run.Ended) {
				continue
			}
			failed := row
			failed.Trigger, failed.RunID = run.Trigger, run.ID
			failed.Reason, failed.Archive = run.Reason, run.Archive
			if run.Console() {
				failed.RunID = ""
				if !run.CurrentConsole {
					failed.Archive = "summary"
				}
			}
			failed.automationResult = automationResult{
				State: run.State, Stage: run.Stage, At: run.Ended, Case: run.Case, Exit: run.Exit,
			}
			failures = append(failures, failed)
		}
		// The console has a single current result, not a per-run archive.
		if (row.State == "failed" || row.State == "error" || row.State == "timeout") && row.At.After(a.LastEnded) {
			failures = append(failures, row)
		}
	}
	newest := func(a, b dashboardRun) int {
		if order := b.At.Compare(a.At); order != 0 {
			return order
		}
		if order := strings.Compare(a.UUID, b.UUID); order != 0 {
			return order
		}
		return strings.Compare(a.RunID, b.RunID)
	}
	slices.SortFunc(failures, newest)
	slices.SortFunc(running, newest)
	return failures, running
}
