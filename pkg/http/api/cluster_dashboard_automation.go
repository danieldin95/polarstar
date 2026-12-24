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
}

func collectDashboardInventory(list schema.ListInstance) dashboardInventory {
	view := dashboardInventory{ListInstance: list, Automation: make(map[string]automationResult)}
	for _, vm := range list.Items {
		if vm.Labels[EnvironmentLabel] == "" || vm.ConsoleLogPath == "" {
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
	var finished, active map[testrun.Target]testrun.Run
	if store != nil {
		finished, active = store.LatestRuns(selected)
	}
	for t, row := range targets {
		// Prefer the manager's live run ID for log previews. An old console
		// marker must not reappear after a later rerun has finished.
		last := finished[t]
		if run, ok := active[t]; ok {
			live := row
			live.Trigger, live.RunID = run.Trigger, run.ID
			live.automationResult = automationResult{State: run.State, Stage: run.Stage, At: run.Started}
			running = append(running, live)
		} else if row.State == "running" && row.At.After(last.Ended) {
			running = append(running, row)
		}
		if last.ID != "" && (row.State == "running" || !last.Ended.Before(row.At)) {
			row.Trigger, row.RunID, row.Reason = last.Trigger, last.ID, last.Reason
			row.automationResult = automationResult{State: last.State, Stage: last.Stage, At: last.Ended, Case: last.Case, Exit: last.Exit}
		}
		switch row.State {
		case "failed", "error", "timeout":
			failures = append(failures, row)
		}
	}
	newest := func(a, b dashboardRun) int {
		if order := b.At.Compare(a.At); order != 0 {
			return order
		}
		return strings.Compare(a.UUID, b.UUID)
	}
	slices.SortFunc(failures, newest)
	slices.SortFunc(running, newest)
	return failures, running
}
