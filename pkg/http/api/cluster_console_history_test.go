package api

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/testrun"
)

func TestConsoleHistory(t *testing.T) {
	clusterOwnersFixture(t)
	now := time.Date(2026, 12, 24, 15, 0, 0, 0, time.UTC)
	rec := environmentTestRecord()
	rec.EnvRevision, rec.CreatedAt = 1, "2026-12-24T11:54:37Z"
	target := scheduleTarget(rec, rec.Members[0])
	root := t.TempDir()
	s, err := testrun.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	vm := schema.Instance{UUID: target.UUID, Name: "lab-worker", State: "running", Labels: map[string]string{EnvironmentLabel: "lab-worker"}, ConsoleLogPath: root + "/console"}
	collect := func() []testrun.Run {
		inventory := collectDashboardInventory(schema.ListInstance{Items: []schema.Instance{vm}})
		b, err := json.Marshal(inventory)
		if err != nil || strings.Contains(string(b), "private") {
			t.Fatalf("unsafe inventory: %s", b)
		}
		var snapshot dashboardSnapshot
		snapshot.instances.at = now
		if err := json.Unmarshal(b, &snapshot.instances.value); err != nil {
			t.Fatal(err)
		}
		return consoleSamples([]schema.ClusterEnvironmentRecord{rec}, map[string]dashboardEntry{"a": {data: snapshot}}, now)
	}
	sync := func() []testrun.Run {
		if err := s.SyncConsole(collect(), now); err != nil {
			t.Fatal(err)
		}
		_, runs := s.View(target)
		return runs
	}
	appendLog := func(text string) {
		f, err := os.OpenFile(vm.ConsoleLogPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err = f.WriteString(text); err != nil {
			t.Fatal(err)
		}
	}
	appendLog("== star-bootstrap start 2026-12-24T12:04:24Z\r\n" +
		"== star-bootstrap stage=post-create state=running rc=0 at=2026-12-24T12:06:39Z\n" +
		strings.Repeat("private output\n", 70000) + "automation_RESULT rc=2\r\n" +
		"== star-bootstrap stage=post-create state=done rc=0 at=2026-12-24T13:22:00Z\n== star-bootstrap end 2026-12-24T13:22:00Z\n")
	manual, err := s.Manual(target, testrun.Actor{Name: "bob"}, now.Add(-12*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	runs := sync()
	if len(runs) != 2 || runs[0].ID != manual.ID || runs[1].Trigger != "deployment" || runs[1].State != "failed" ||
		runs[1].Case == nil || *runs[1].Case != 2 || !runs[1].CurrentConsole || runs[1].Actor.Name != "" {
		t.Fatalf("expected separate manual run and deployment failure: %+v", runs)
	}
	firstID := runs[1].ID
	summary := s.Summaries(map[string][]testrun.Target{rec.Name: {target}})[rec.Name]
	if summary.RunCount != 2 || summary.Running != 1 {
		t.Fatalf("bad summary: %+v", summary)
	}
	failed, live := dashboardAutomation(schema.User{Name: "bob", Type: "guest"}, []schema.ClusterEnvironmentRecord{rec}, nil, s)
	if len(failed) != 1 || failed[0].Trigger != "deployment" || failed[0].RunID != "" || len(live) != 1 || live[0].RunID != manual.ID {
		t.Fatalf("inconsistent dashboard: %+v %+v", failed, live)
	}
	manual.State, manual.Ended = "failed", now.Add(-10*time.Minute)
	if err = s.Update(manual, false); err != nil {
		t.Fatal(err)
	}
	appendLog("== star-bootstrap start 2026-12-24T14:55:00Z\nbootstrap: re-running the project setup\r\n== star-bootstrap stage=clone state=running")
	if len(sync()) != 2 {
		t.Fatal("partial marker created a run")
	}
	appendLog(" rc=0 at=2026-12-24T14:55:01Z\n")
	runs = sync()
	if len(runs) != 3 || runs[0].Trigger != "retry" || runs[0].State != "running" || runs[2].CurrentConsole || len(s.Pending()) != 0 {
		t.Fatalf("unexpected retry: %+v", runs)
	}
	retryID := runs[0].ID
	appendLog("automation_RESULT rc=0\n== star-bootstrap stage=post-create state=done rc=0 at=2026-12-24T14:59:00Z\n== star-bootstrap end 2026-12-24T14:59:01Z\n")
	runs = sync()
	if len(runs) != 3 || runs[0].ID != retryID || runs[0].State != "passed" || len(s.ActivityByTarget([]testrun.Target{target})[target].Failures) != 0 {
		t.Fatalf("retry did not clear failures: %+v", runs)
	}
	if err = s.DeleteRuns([]string{firstID}); err != nil {
		t.Fatal(err)
	}
	s, err = testrun.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	if runs = sync(); len(runs) != 2 || runs[0].ID != retryID {
		t.Fatalf("deleted or duplicate result after restart: %+v", runs)
	}
	appendLog("== star-bootstrap start 2026-12-24T14:59:10Z\nbootstrap: re-running the project setup\n" +
		"== star-bootstrap stage=post-create state=done rc=0 at=2026-12-24T14:59:50Z\n== star-bootstrap end 2026-12-24T14:59:51Z\n")
	if runs = sync(); len(runs) != 3 || runs[0].State != "unknown" || runs[0].Reason != "missing_case_result" || runs[1].CurrentConsole {
		t.Fatalf("missing case code must not count as a pass: %+v", runs)
	}
	vm.Labels[EnvironmentLabel] = "another"
	if len(collect()) != 0 {
		t.Fatal("incorrect guest label accepted")
	}
	vm.Labels[EnvironmentLabel] = "lab-worker"
	rec.CreatedAt = now.Format(time.RFC3339)
	if len(collect()) != 0 {
		t.Fatal("new deployment inherited historical results")
	}
}
