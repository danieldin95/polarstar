package api

import (
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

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
		return "0\n7\npost-create\n" + strings.Repeat("a", 40) + "\n\nYm9vdAo=\nY2FzZQo=\n" + base64.StdEncoding.EncodeToString([]byte(report)) + "\n0\n", 0, nil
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
	executeTest(s, due[0], true)
	r, _ := s.Get(due[0].ID)
	if r.State != "failed" || r.Case == nil || *r.Case != 7 || len(r.Files) != 3 || r.Project != strings.Repeat("a", 40) {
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
	if w = request("DELETE", path, ""); w.Code != 200 || !strings.Contains(w.Body.String(), r.ID) {
		t.Fatal(w.Code, w.Body.String())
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
	if scheduleAllowed(schema.User{Type: "guest", Name: "other"}, "bob") {
		t.Fatal("shared logs")
	}
	if _, ok := currentTarget(r); ok {
		t.Fatal("changed owner should pause plan")
	}
}
