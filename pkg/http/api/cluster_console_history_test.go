package api

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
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

func TestConsoleRunPreview(t *testing.T) {
	password := automationFixture(t)
	cluster := clusterApiFixture(t)
	records, _, _, _ := clusterEnvironmentFixture(t)
	rec := environmentTestRecord()
	if err := records.Add(rec); err != nil {
		t.Fatal(err)
	}
	manager := tokenRoleRouter(true)
	Cluster{}.Router(manager)
	node := v1Router()
	token := createToken(t, node, password, `{"name":"agent","scopes":["admin"]}`)
	server := httptest.NewServer(node)
	defer server.Close()
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: server.URL, Token: token.Token})
	if err := service.SERVICE.Meta.Set(service.InstanceMeta{Name: "lab-worker", Owner: schema.DefaultOwner, Labels: map[string]string{EnvironmentLabel: "lab-worker"}}); err != nil {
		t.Fatal(err)
	}
	setLog := func(text string) {
		withConsoleLog(t, text)
		fakeV1Lookup(t, map[string]*compute.Domain{"uuid-1": {Name: "lab-worker", UUID: "uuid-1"}})
	}
	store, err := testrun.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	old := bootstrapStore
	bootstrapStore = store
	defer func() { bootstrapStore = old }()
	started := time.Date(2026, 12, 8, 6, 0, 0, 0, time.UTC)
	run := testrun.Run{Target: scheduleTarget(rec, rec.Members[0]), Trigger: "deployment", Started: started, CurrentConsole: true, State: "running"}
	sync := func() string {
		if err := store.SyncConsole([]testrun.Run{run}, started.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		_, runs := store.View(run.Target)
		return "/api/v1/cluster/bootstrap/runs/" + runs[0].ID + "/logs/"
	}
	path := sync()
	request := func(file, byteRange string) *httptest.ResponseRecorder {
		req := basicRequest("GET", "http://lightstar"+path+file, "bob", "bob-secret", "")
		if byteRange != "" {
			req.Header.Set("Range", byteRange)
		}
		return serveAPI(manager, req)
	}
	setLog(consoleTranscript("clone", "running", 0, "progress\npassword=private"))
	w := request("bootstrap.log?preview=1", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), "progress") || strings.Contains(w.Body.String(), "private") {
		t.Fatalf("live console preview: %d %s", w.Code, w.Body)
	}
	run.State, run.Ended = "failed", started.Add(40*time.Second)
	if sync() != path {
		t.Fatal("run identity changed")
	}
	setLog(consoleTranscript("post-create", "done", 0, "case output\npassword=private\nautomation_RESULT rc=2"))
	w = request("bootstrap.log?preview=1", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"name":"bootstrap.log"`) {
		t.Fatalf("live to complete: %d %s", w.Code, w.Body)
	}
	w = request("bootstrap.log", "bytes=-64")
	if w.Code != 206 || w.Body.Len() != 64 || !strings.Contains(w.Body.String(), "star-bootstrap end") {
		t.Fatalf("range: %d %s", w.Code, w.Body)
	}
	w = request("bootstrap.log?download=1", "")
	if w.Code != 200 || !strings.Contains(w.Header().Get("Content-Disposition"), "attachment") || !strings.Contains(w.Body.String(), "case output") || strings.Contains(w.Body.String(), "private") {
		t.Fatalf("download: %d %s", w.Code, w.Body)
	}
	for _, file := range []string{"star-auto.log", "archive.zip"} {
		if w = request(file, ""); w.Code != 404 {
			t.Fatalf("unexpected console file %s: %d", file, w.Code)
		}
	}
	setLog(strings.ReplaceAll(consoleTranscript("clone", "running", 0, "another retry"), "06:00:00Z", "06:01:00Z"))
	if w = request("bootstrap.log", ""); w.Code != 404 || strings.Contains(w.Body.String(), "another retry") {
		t.Fatalf("replaced log: %d %s", w.Code, w.Body)
	}
}
