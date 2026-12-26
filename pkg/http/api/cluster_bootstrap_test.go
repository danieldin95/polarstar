package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"net/url"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/bootstrap"
	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/danieldin95/lightstar/pkg/testrun"
)

// Exercise both routers, live member verification, manager auth injection and
// archive access with only repository preflight and the guest agent stubbed.
func TestScheduledBootstrap(t *testing.T) {
	password := automationFixture(t)
	cluster := clusterApiFixture(t)
	records, _, _, _ := clusterEnvironmentFixture(t)
	rec := environmentTestRecord()
	rec.Spec.Project.Url = "https://example.org/app.git"
	if err := records.Add(rec); err != nil {
		t.Fatal(err)
	}
	mgr := tokenRoleRouter(true)
	Cluster{}.Router(mgr)
	node := v1Router()
	tok := createToken(t, node, password, `{"name":"agent","scopes":["admin"]}`)
	server := httptest.NewServer(node)
	defer server.Close()
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: server.URL, Token: tok.Token})
	if err := service.SERVICE.Meta.Set(service.InstanceMeta{Name: "lab-worker", Owner: schema.DefaultOwner, Labels: map[string]string{EnvironmentLabel: "lab-worker"}}); err != nil {
		t.Fatal(err)
	}
	fakeV1Lookup(t, map[string]*compute.Domain{"uuid-1": {Name: "lab-worker", UUID: "uuid-1"}})
	seedEnvironment(t, schema.Environment{Name: "lab-worker", InstanceName: "lab-worker", Project: rec.Spec.Project, LoginUser: "ubuntu"})
	withPreflight(t, func(string, string, string) (string, error) { return "", nil })
	old, agent, snap, shot := bootstrapStore, runAgent, createGuestSnapshot, guestScreenshot
	defer func() { bootstrapStore, runAgent, createGuestSnapshot, guestScreenshot = old, agent, snap, shot }()
	createGuestSnapshot = func(*compute.Domain, string) (string, error) { t.Error("unexpected snapshot"); return "", nil }
	guestScreenshot = func(*compute.Domain) (string, string, []byte, error) {
		t.Error("unexpected screenshot")
		return "", "", nil, nil
	}
	const report = "# UNCONFIRMED\n本次复核未完成\n"
	runAgent = func(_ *compute.Domain, cmd string) (string, int, error) {
		if strings.Contains(cmd, "flock -n") {
			if !strings.Contains(cmd, "git clone") || strings.Contains(cmd, "reusing the existing") {
				t.Error("not a fresh clone")
			}
			return "", 0, nil
		}
		return "0\n7\npost-create\n" + strings.Repeat("a", 40) + "\n\nrunning\nYm9vdAo=\nY2FzZQo=\n" + base64.StdEncoding.EncodeToString([]byte(report)) + "\n0\nshort\n", 0, nil
	}
	s, err := testrun.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	bootstrapStore = s
	const path = "/api/v1/cluster/environments/lab/bootstrap/schedule?member=worker"
	request := func(method, url, body string) *httptest.ResponseRecorder {
		return serveAPI(mgr, basicRequest(method, "http://lightstar"+url, "bob", "bob-secret", body))
	}
	preview := request("GET", path+"&preview="+url.QueryEscape(`{"period":"monthly","day":31,"zone":"Asia/Shanghai"}`), "")
	var dates struct {
		Dates []string `json:"dates"`
	}
	if json.Unmarshal(preview.Body.Bytes(), &dates) != nil || len(dates.Dates) != 3 {
		t.Fatal(preview.Body.String())
	}
	if w := request("PUT", path, `{"enabled":true,"period":"weekly","zone":"UTC","weekday":8}`); w.Code != 422 {
		t.Fatal(w.Code)
	}
	w := request("PUT", path, `{"enabled":true,"period":"hourly","minute":10,"zone":"Asia/Shanghai"}`)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	var resp struct {
		Plan testrun.Plan `json:"plan"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || !resp.Plan.Enabled {
		t.Fatal(err, w.Body.String())
	}
	due, err := s.Due(resp.Plan.NextAt)
	if err != nil || len(due) != 1 {
		t.Fatal(err, due)
	}
	runURL := "/api/v1/cluster/bootstrap/runs/" + due[0].ID
	if w = request("DELETE", runURL, ""); w.Code != 409 {
		t.Fatal("delete running test", w.Code, w.Body.String())
	}
	executeTest(s, due[0], true)
	auditRows, total := service.Manager.History.Query(service.HistoryFilter{Action: "bootstrap.schedule.run", Search: due[0].ID, Limit: -1})
	if total != 2 || auditRows[1].Status != 202 || auditRows[0].Result != "failed case_failed" || auditRows[0].User != due[0].Actor.Name || auditRows[0].Node != due[0].Node {
		t.Fatalf("scheduled audit = %+v", auditRows)
	}
	r, _ := s.Get(due[0].ID)
	if r.State != "failed" || !r.ShortWorkDir || r.Case == nil || *r.Case != 7 || len(r.Files) != 3 || r.Project != strings.Repeat("a", 40) {
		t.Fatalf("run = %+v", r)
	}
	logURL := "/api/v1/cluster/bootstrap/runs/" + r.ID + "/logs/star-auto.log"
	if w = request("GET", logURL, ""); w.Code != 200 || w.Body.String() != "case\n" {
		t.Fatal(w.Code, w.Body.String())
	}
	reportURL := "/api/v1/cluster/bootstrap/runs/" + r.ID + "/logs/ai-report.md"
	if w = request("GET", reportURL+"?download=1", ""); w.Code != 200 || w.Body.String() != report || !strings.Contains(w.Header().Get("Content-Disposition"), "ai-report.md") {
		t.Fatalf("report download %d %q", w.Code, w.Body.String())
	}
	archiveURL := "/api/v1/cluster/bootstrap/runs/" + r.ID + "/logs/archive.zip"
	if err := service.SERVICE.Users.Add(&schema.User{Name: "alice", Password: "Alice-test-9234"}); err != nil {
		t.Fatal(err)
	}
	if other := serveAPI(mgr, basicRequest("DELETE", "http://lightstar"+runURL, "alice", "Alice-test-9234", "")); other.Code != 404 {
		t.Fatal("non-owner run deletion", other.Code)
	}
	for _, endpoint := range []string{archiveURL, logURL} {
		other := serveAPI(mgr, basicRequest("GET", "http://lightstar"+endpoint, "alice", "Alice-test-9234", ""))
		if other.Code != 404 {
			t.Fatal("non-owner log access", other.Code)
		}
	}
	w = request("GET", archiveURL, "")
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/zip" || !strings.Contains(w.Header().Get("Content-Disposition"), r.ID+".zip") {
		t.Fatal(w.Code, w.Header())
	}
	archive, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil || len(archive.File) != 3 {
		t.Fatal("run archive", err)
	}
	for _, entry := range archive.File {
		file, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		content, err := io.ReadAll(file)
		file.Close()
		single := request("GET", "/api/v1/cluster/bootstrap/runs/"+r.ID+"/logs/"+entry.Name, "")
		if err != nil || single.Code != 200 || !bytes.Equal(content, single.Body.Bytes()) {
			t.Fatal(entry.Name, err)
		}
	}
	partial := basicRequest("GET", "http://lightstar"+logURL, "bob", "bob-secret", "")
	partial.Header.Set("Range", "bytes=-3")
	if w = serveAPI(mgr, partial); w.Code != 206 || w.Body.String() != "se\n" {
		t.Fatalf("log preview %d %q", w.Code, w.Body.String())
	}
	if w = request("DELETE", path, ""); w.Code != 200 || !strings.Contains(w.Body.String(), r.ID) {
		t.Fatal(w.Code, w.Body.String())
	}
	// Check the node response as well as the reason forwarded to the manager.
	for _, tc := range []struct {
		rc     int
		err    error
		status int
		reason string
	}{
		{0, syscall.E2BIG, 413, "guest_exec_too_large"},
		{0, context.DeadlineExceeded, 504, "guest_exec_timeout"},
		{0, compute.ErrGuestExecDisabled, 409, "guest_exec_disabled"},
		{0, errors.New("guest-exec reply: private-marker"), 409, "rerun_bootstrap"},
		{0, compute.ErrGuestExecUnpack, 409, "guest_exec_unpack_failed"},
		{74, nil, 409, "rerun_bootstrap"},
		{69, nil, 409, "flock_missing"},
		{75, nil, 409, "bootstrap_busy"},
	} {
		t.Run(tc.reason, func(t *testing.T) {
			prev := runAgent
			defer func() { runAgent = prev }()
			runAgent = func(*compute.Domain, string) (string, int, error) { return "", tc.rc, tc.err }
			out := httptest.NewRecorder()
			if launchBootstrap(out, nil, "private-marker") || out.Code != tc.status || strings.Contains(out.Body.String(), "private-marker") {
				t.Fatalf("launch returned %d %s", out.Code, out.Body.String())
			}
			reason, pause := dispatchTest(&r, "/api/v1/instance/"+r.UUID+"/bootstrap/runs/"+r.ID)
			if reason != tc.reason || pause {
				t.Fatalf("dispatch returned %q, pause=%t", reason, pause)
			}
		})
	}
	if err = records.Update("lab", func(x *schema.ClusterEnvironmentRecord) { x.Owner = "admin"; x.Public = true }); err != nil {
		t.Fatal(err)
	}
	if w = request("GET", path, ""); w.Code != 404 {
		t.Fatal("public schedule", w.Code)
	}
	if w = request("GET", logURL, ""); w.Code != 200 {
		t.Fatal("lost owner's historical logs", w.Code)
	}
	if w = request("GET", archiveURL, ""); w.Code != 200 {
		t.Fatal("lost archive after ownership change", w.Code)
	}
	if w = request("GET", strings.Replace(archiveURL, r.ID, strings.Repeat("0", 32), 1), ""); w.Code != 404 {
		t.Fatal("missing archive", w.Code)
	}
	if scheduleAllowed(schema.User{Type: "guest", Name: "other"}, "bob") {
		t.Fatal("shared logs")
	}
	if _, reason := currentTarget(&r); reason != "target_changed" {
		t.Fatal("changed owner should pause plan")
	}
	if w = request("DELETE", runURL, ""); w.Code != 200 {
		t.Fatal("historical run deletion", w.Code, w.Body.String())
	}
	for _, endpoint := range []string{logURL, reportURL, archiveURL} {
		if w = request("GET", endpoint, ""); w.Code != 404 {
			t.Fatal("deleted log still available", endpoint, w.Code)
		}
	}
	if w = request("DELETE", runURL, ""); w.Code != 404 {
		t.Fatal("missing run", w.Code)
	}
}

func TestDeploymentBootstrapSchedule(t *testing.T) {
	automationFixture(t)
	clusterApiFixture(t)
	records, _, _, _ := clusterEnvironmentFixture(t)
	rec := environmentTestRecord()
	rec.Environment, rec.EnvRevision = "app", 1
	rec.Spec.Project.Url = "https://example.org/app.git"
	rec.Members = append(rec.Members, schema.ClusterEnvironmentMember{Name: "web", Owner: "bob", State: "ready", Node: "b", Instance: "uuid-2"})
	if err := records.Add(rec); err != nil {
		t.Fatal(err)
	}
	public := environmentTestRecord()
	public.Name, public.Environment, public.EnvRevision, public.Owner, public.Public = "shared", "app", 1, "alice", true
	if err := records.Add(public); err != nil {
		t.Fatal(err)
	}
	mgr := tokenRoleRouter(true)
	Cluster{}.Router(mgr)
	root := t.TempDir()
	s, err := testrun.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	old := bootstrapStore
	bootstrapStore = s
	t.Cleanup(func() { bootstrapStore = old })
	const base = "/api/v1/cluster/environments/lab/bootstrap/"
	const path = "schedule?scope=deployment"
	const plan = `{"enabled":true,"period":"daily","hour":2,"zone":"Asia/Shanghai"}`
	type result struct {
		Plan        *testrun.Plan `json:"plan"`
		Runs        []testrun.Run `json:"runs"`
		Mixed       bool          `json:"mixed"`
		MemberCount int           `json:"memberCount"`
	}
	checkList := func(mixed, enabled bool, count, running int) {
		t.Helper()
		w := serveAPI(mgr, basicRequest("GET", "http://lightstar/api/v1/cluster/bootstrap/schedules", "bob", "bob-secret", ""))
		var list struct {
			Items []struct {
				Name     string
				Plan     *testrun.Plan
				Mixed    bool
				RunCount int
				Running  int
				Latest   *testrun.RunSummary
			}
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Items) != 1 ||
			strings.Contains(w.Body.String(), "tokenId") || strings.Contains(w.Body.String(), `"actor"`) {
			t.Fatalf("schedule list: %d %s", w.Code, w.Body.String())
		}
		item := list.Items[0]
		if item.Name != rec.Name || item.Mixed != mixed || (item.Plan != nil && item.Plan.Enabled) != enabled ||
			item.RunCount != count || item.Running != running {
			t.Fatalf("unexpected schedule summary: %s", w.Body.String())
		}
		if (count == 0) != (item.Latest == nil) || item.Latest != nil &&
			(item.Latest.Started.IsZero() || item.Latest.States["running"] != 2 || len(item.Latest.States) != 1) {
			t.Fatalf("latest runs by start time: %s", w.Body.String())
		}
	}
	request := func(method, path, body string, code int) result {
		t.Helper()
		w := serveAPI(mgr, basicRequest(method, "http://lightstar"+base+path, "bob", "bob-secret", body))
		if w.Code != code || strings.Contains(w.Body.String(), "tokenId") {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		var data result
		if code == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &data); err != nil {
				t.Fatal(err)
			}
		}
		return data
	}
	request("PUT", path+"&member=web", plan, 400)
	request("PUT", "schedule?member=worker", plan, 200)
	if d := request("GET", path, "", 200); !d.Mixed || d.Plan != nil {
		t.Fatalf("partial schedule: %+v", d)
	}
	checkList(true, false, 0, 0)
	if err := records.Update("lab", func(r *schema.ClusterEnvironmentRecord) { r.Members[1].State = "bootstrapping" }); err != nil {
		t.Fatal(err)
	}
	request("PUT", path, plan, 422)
	request("POST", "runs?scope=deployment", "{}", 422)
	if d := request("GET", path, "", 200); !d.Mixed || len(d.Runs) != 0 {
		t.Fatalf("partial update: %+v", d)
	}
	if err := records.Update("lab", func(r *schema.ClusterEnvironmentRecord) { r.Members[1].State = "ready" }); err != nil {
		t.Fatal(err)
	}
	d := request("PUT", path, plan, 200)
	if d.Mixed || d.MemberCount != 2 || d.Plan == nil || !d.Plan.Enabled {
		t.Fatalf("save: %+v", d)
	}
	request("PUT", path, strings.Replace(plan, "true", "false", 1), 200)
	for _, m := range rec.Members {
		if d := request("GET", "schedule?member="+m.Name, "", 200); d.Plan == nil || d.Plan.Enabled {
			t.Fatal("not paused", m.Name)
		}
	}
	d = request("PUT", path, plan, 200)
	s, err = testrun.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	bootstrapStore = s
	due, err := s.Due(d.Plan.NextAt)
	if err != nil || len(due) != 2 || due[0].Member == due[1].Member || due[0].ID == due[1].ID {
		t.Fatal(err, due)
	}
	// Both instances are reserved. No guest RPC is needed to exercise Run now.
	d = request("POST", "runs?scope=deployment", "{}", 200)
	if len(d.Runs) != 2 || d.Runs[0].State != "skipped" || d.Runs[1].State != "skipped" || d.Runs[0].Member == d.Runs[1].Member {
		t.Fatal(d.Runs)
	}
	checkList(false, true, 4, 2)
	d = request("DELETE", path, "", 200)
	if d.Plan != nil || d.Mixed || len(d.Runs) != 4 {
		t.Fatalf("delete: %+v", d)
	}
	checkList(false, false, 4, 2)
	for _, m := range rec.Members {
		if d := request("GET", "schedule?member="+m.Name, "", 200); d.Plan != nil || len(d.Runs) != 2 {
			t.Fatal("unexpected member history", m.Name)
		}
	}
}

func TestBootstrapBatchActions(t *testing.T) {
	automationFixture(t)
	clusterApiFixture(t)
	records, _, _, _ := clusterEnvironmentFixture(t)
	s, err := testrun.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	old := bootstrapStore
	bootstrapStore = s
	t.Cleanup(func() { bootstrapStore = old })
	mgr := tokenRoleRouter(true)
	Cluster{}.Router(mgr)
	request := func(method, resource, body string, want int) {
		t.Helper()
		w := serveAPI(mgr, basicRequest(method, "http://lightstar/api/v1/cluster/bootstrap/"+resource, "bob", "bob-secret", body))
		if w.Code != want {
			t.Fatalf("%s %s: %d %s", method, resource, w.Code, w.Body.String())
		}
	}
	// An owner can preview a calendar before creating any deployments.
	preview := "http://lightstar/api/v1/cluster/bootstrap/schedules?preview=" + url.QueryEscape(`{"period":"daily","hour":2,"zone":"Asia/Shanghai"}`)
	w := serveAPI(mgr, basicRequest("GET", preview, "bob", "bob-secret", ""))
	var dates struct{ Dates []time.Time }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &dates) != nil || len(dates.Dates) != 3 || !dates.Dates[1].After(dates.Dates[0]) {
		t.Fatalf("calendar preview: %d %s", w.Code, w.Body.String())
	}
	request("GET", "schedules?preview=invalid", "", 400)
	request("GET", "schedules?preview=%7B%7D", "", 422)
	var targets []testrun.Target
	for _, name := range []string{"a", "b", "shared", "pending", "custom", "missing"} {
		rec := environmentTestRecord()
		rec.Name, rec.Environment, rec.EnvRevision = name, "app", 1
		rec.Spec.Project.Url, rec.Members[0].Instance = "https://example.org/app.git", name
		if name == "shared" {
			rec.Owner, rec.Public = "alice", true
		}
		switch name {
		case "pending":
			rec.Members[0].State, rec.Members[0].Instance = "creating", ""
		case "custom":
			rec.Spec.Project.PostCreate = "custom"
		case "missing":
			rec.Spec.Project.Url = ""
		}
		if err := records.Add(rec); err != nil {
			t.Fatal(err)
		}
		targets = append(targets, scheduleTarget(rec, rec.Members[0]))
	}
	w = serveAPI(mgr, basicRequest("GET", "http://lightstar/api/v1/cluster/bootstrap/schedules", "bob", "bob-secret", ""))
	var list struct {
		Items []struct {
			Name, Unavailable string
			Eligible          bool
		}
	}
	reasons := map[string]string{"a": "", "b": "", "pending": "not_ready", "custom": "custom_runner", "missing": "no_project"}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Items) != len(reasons) {
		t.Fatalf("deployment choices: %d %s", w.Code, w.Body.String())
	}
	for _, item := range list.Items {
		want, ok := reasons[item.Name]
		if !ok || item.Unavailable != want || item.Eligible != (want == "") {
			t.Fatalf("unexpected deployment choice: %+v", item)
		}
		delete(reasons, item.Name)
	}
	create := func(names string, want int) {
		request("POST", "schedules", `{"period":"daily","zone":"UTC","deployments":[`+names+`]}`, want)
	}
	create("", 400)
	create(`{"name":"a"},{"name":"shared"}`, 404)
	create(`{"name":"a"},{"name":"pending"}`, 422)
	create(`{"name":"custom"}`, 422)
	create(`{"name":"missing"}`, 422)
	create(`{"name":"a"},{"name":"b","version":"stale"}`, 409)
	create(`{"name":"a"},{"name":"a"}`, 400)
	create(`{"name":"a"},{"name":"b"}`, 200)
	plan, _, mixed := s.ViewAll(targets[:2])
	if mixed || plan == nil || !plan.Enabled || plan.Name != "bob" {
		t.Fatal("batch creation", plan, mixed)
	}
	if err := s.Set(targets[0], nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	create(`{"name":"a"},{"name":"b"}`, 409)
	if p, _ := s.View(targets[0]); p != nil {
		t.Fatal("partial write on conflict")
	}
	runs, err := s.ManualAll(targets[:3], testrun.Actor{}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	finish := func(r testrun.Run) {
		r.State, r.Ended = "passed", time.Now()
		if err := s.Finish(r, false); err != nil {
			t.Fatal(err)
		}
	}
	finish(runs[0])
	finish(runs[2])
	remove := func(second string, want int) {
		request("DELETE", "runs", `{"ids":["`+runs[0].ID+`","`+second+`"]}`, want)
	}
	request("DELETE", "runs", `{"ids":[]}`, 400)
	remove(runs[1].ID, 409)
	remove(runs[2].ID, 404)
	remove("missing", 404)
	finish(runs[1])
	remove(runs[1].ID, 200)
	if _, left, _ := s.ViewAll(targets); len(left) != 1 || left[0].ID != runs[2].ID {
		t.Fatal("unexpected history", left)
	}
}

func TestBootstrapLivePreview(t *testing.T) {
	automationFixture(t)
	clusterApiFixture(t)
	mgr := tokenRoleRouter(true)
	Cluster{}.Router(mgr)
	s, err := testrun.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	old := bootstrapStore
	bootstrapStore = s
	defer func() { bootstrapStore = old }()
	if err := service.SERVICE.Users.Add(&schema.User{Name: "alice", Password: "Alice-test-9234"}); err != nil {
		t.Fatal(err)
	}
	run, err := s.Manual(testrun.Target{Owner: "bob", UUID: "test"}, testrun.Actor{TokenID: "hidden"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	base := "http://lightstar/api/v1/cluster/bootstrap/runs/" + run.ID + "/logs/"
	get := func(path string) *httptest.ResponseRecorder {
		return serveAPI(mgr, basicRequest("GET", base+path, "bob", "bob-secret", ""))
	}
	const path = "star-auto.log?preview=1"
	check := func(state, text string, files int) {
		t.Helper()
		w := get(path)
		var p struct {
			State        string
			Exit         *int
			Text         string
			Files        []testrun.File
			ShortWorkDir bool
		}
		if w.Code != 200 || w.Header().Get("Cache-Control") != "private, no-store" || w.Header().Get("X-Content-Type-Options") != "nosniff" ||
			json.Unmarshal(w.Body.Bytes(), &p) != nil || p.State != state || p.ShortWorkDir != run.ShortWorkDir || p.Text != text || len(p.Files) != files || strings.Contains(w.Body.String(), "hidden") {
			t.Fatalf("preview %d %s", w.Code, w.Body.String())
		}
		if (p.Exit == nil) != (run.Exit == nil) || p.Exit != nil && *p.Exit != *run.Exit {
			t.Fatalf("unexpected preview exit code: %s", w.Body.String())
		}
	}
	check("running", "", 0)
	run.ShortWorkDir = true
	if err := s.Update(run, false); err != nil {
		t.Fatal(err)
	}
	if err := s.Append(run.ID, testrun.Automation, []byte("test\npassword=hidden\nincomplete")); err != nil {
		t.Fatal(err)
	}
	check("running", "test\n[redacted]\n", 0)
	for _, path := range []string{"star-auto.log", "star-auto.log?download=1", path + "&download=1", "archive.zip", "ai-report.md?preview=1", "star-auto.log.part?preview=1"} {
		if w := get(path); w.Code != 404 {
			t.Fatal(path, w.Code)
		}
	}
	if w := serveAPI(mgr, basicRequest("GET", base+path, "alice", "Alice-test-9234", "")); w.Code != 404 {
		t.Fatal("non-owner live preview", w.Code)
	}
	run.State, run.Ended, run.Exit = "passed", time.Now(), new(int)
	if err := s.Finish(run, false); err != nil {
		t.Fatal(err)
	}
	check("passed", "", 2)
	if w := get("star-auto.log?download=1"); w.Code != 200 || w.Body.String() != "test\n[redacted]\nincomplete" {
		t.Fatal("sealed log", w.Code, w.Body.String())
	}
}

func TestScheduledBootstrapUnconfirmed(t *testing.T) {
	automationFixture(t)
	clusterApiFixture(t)
	records, _, _, _ := clusterEnvironmentFixture(t)
	rec := environmentTestRecord()
	rec.ExpiresAt = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	if err := records.Add(rec); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	s, err := testrun.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	r, err := s.Manual(scheduleTarget(rec, rec.Members[0]), testrun.Actor{Name: "bob"}, time.Now().Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	r.Stage = "post-create"
	executeTest(s, r, false)
	if err := records.Update(rec.Name, func(e *schema.ClusterEnvironmentRecord) {
		e.ExpiresAt = time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	}); err != nil {
		t.Fatal(err)
	}
	s, err = testrun.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	got, ok := s.Get(r.ID)
	if !ok || got.State != "unknown" || got.Reason != "deployment_expired" || got.ExpiredAt != rec.ExpiresAt ||
		got.Stage != r.Stage || got.Ended.IsZero() || got.Archive != "partial" {
		t.Fatalf("expired run after renewal: %+v", got)
	}
	mgr := tokenRoleRouter(true)
	Cluster{}.Router(mgr)
	old := bootstrapStore
	bootstrapStore = s
	defer func() { bootstrapStore = old }()
	url := "http://lightstar/api/v1/cluster/bootstrap/runs/" + r.ID + "/logs/bootstrap.log?preview=1"
	w := serveAPI(mgr, basicRequest("GET", url, "bob", "bob-secret", ""))
	var preview testrun.Run
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &preview) != nil || preview.Reason != got.Reason ||
		preview.ExpiredAt != got.ExpiredAt || !preview.Ended.Equal(got.Ended) || preview.Stage != r.Stage {
		t.Fatalf("unconfirmed preview %d %s", w.Code, w.Body.String())
	}
	for _, tc := range []struct{ state, member, expiry, want string }{
		{"ready", "ready", "", ""},
		{"ready", "ready", "invalid", "invalid_expiry"},
		{"deleting", "ready", "", "deployment_not_ready"},
		{"ready", "failed", "", "member_not_ready"},
	} {
		if err := records.Update(rec.Name, func(e *schema.ClusterEnvironmentRecord) {
			e.State, e.Members[0].State, e.ExpiresAt = tc.state, tc.member, tc.expiry
		}); err != nil {
			t.Fatal(err)
		}
		if _, reason := currentTarget(&r); reason != tc.want || r.ExpiredAt != "" {
			t.Fatalf("target %+v: got %q, deadline %q", tc, reason, r.ExpiredAt)
		}
	}
	r.Environment = "absent"
	if _, reason := currentTarget(&r); reason != "deployment_missing" {
		t.Fatalf("missing deployment: %s", reason)
	}
}

func TestRunnerExitedGrace(t *testing.T) {
	start := time.Date(2026, 12, 25, 8, 0, 0, 0, time.UTC)
	if got, lost := runnerExited(time.Time{}, bootstrap.RunnerRunning, start); lost || !got.IsZero() {
		t.Fatalf("running state = %v, %t", got, lost)
	}
	got, lost := runnerExited(time.Time{}, bootstrap.RunnerExited, start)
	if lost || !got.Equal(start) {
		t.Fatalf("dead runner start = %v, %t", got, lost)
	}
	if got, lost = runnerExited(got, bootstrap.RunnerExited, start.Add(runnerExitGrace-time.Second)); lost || !got.Equal(start) {
		t.Fatalf("dead runner before grace = %v, %t", got, lost)
	}
	if _, lost = runnerExited(got, bootstrap.RunnerExited, start.Add(runnerExitGrace+time.Second)); !lost {
		t.Fatal("dead runner was never declared lost")
	}
	if _, lost = runnerExited(got, bootstrap.RunnerUnknown, start.Add(runnerExitGrace+time.Second)); lost {
		t.Fatal("legacy node declared the runner lost")
	}
}
