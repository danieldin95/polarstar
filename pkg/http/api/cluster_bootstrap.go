package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/bootstrap"
	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/danieldin95/lightstar/pkg/testrun"
)

var bootstrapStore *testrun.Store

// StartBootstrapSchedules runs on the management listener only, including
// embedded PolarStar. A restart resumes collection, never a second POST.
func StartBootstrapSchedules(conf string) error {
	s, err := testrun.Open(filepath.Join(conf, "bootstrap-runs"))
	if err != nil {
		return err
	}
	bootstrapStore = s
	for _, r := range s.Pending() {
		go executeTest(s, r, false)
	}
	go func() {
		tick := time.NewTicker(15 * time.Second)
		defer tick.Stop()
		var prune time.Time
		for now := time.Now(); ; now = <-tick.C {
			if now.After(prune) {
				if err := s.Prune(now); err != nil {
					libstar.Warn("bootstrap log cleanup: %v", err)
				}
				prune = now.Add(time.Hour)
			}
			due, err := s.DueWithSkipped(now)
			if err != nil {
				libstar.Warn("bootstrap schedule: %v", err)
				continue
			}
			for _, r := range due {
				if r.State != "running" {
					auditScheduledRun(r)
					continue
				}
				go executeTest(s, r, true)
			}
		}
	}()
	return nil
}

func scheduleTarget(rec schema.ClusterEnvironmentRecord, m schema.ClusterEnvironmentMember) testrun.Target {
	return testrun.Target{Environment: rec.Name, Owner: normalizeResourceOwner(rec.Owner), Member: m.Name, Node: m.Node, UUID: m.Instance, Created: rec.CreatedAt}
}

func scheduleMember(rec schema.ClusterEnvironmentRecord, name string) (testrun.Target, schema.ClusterEnvironmentMember, bool) {
	for _, m := range rec.Members {
		if (m.Name == name || name == "" && len(rec.Members) == 1) && m.Instance != "" && m.Node != "" {
			return scheduleTarget(rec, m), m, true
		}
	}
	return testrun.Target{}, schema.ClusterEnvironmentMember{}, false
}

func scheduleAllowed(u schema.User, owner string) bool {
	return isManagerAdmin(u) || u.Name == owner && HasScope(u, service.ScopeEnvRW)
}

func scheduleProject(rec schema.ClusterEnvironmentRecord) bool {
	return strings.TrimSpace(rec.Spec.Project.Url) != "" && strings.TrimSpace(rec.Spec.Project.PostCreate) == ""
}

func scheduleTargets(rec schema.ClusterEnvironmentRecord, members []schema.ClusterEnvironmentMember) ([]testrun.Target, bool) {
	owner := normalizeResourceOwner(rec.Owner)
	targets := make([]testrun.Target, 0, len(members))
	ready := len(members) > 0
	for _, m := range members {
		if m.State != "ready" || m.Node == "" || m.Instance == "" || normalizeResourceOwner(m.Owner) != owner {
			ready = false
		}
		if m.Node != "" && m.Instance != "" {
			targets = append(targets, scheduleTarget(rec, m))
		}
	}
	return targets, ready
}

// A deployment plan has no single member identity or actor.
type deploymentPlan struct {
	testrun.Calendar
	Enabled bool      `json:"enabled"`
	NextAt  time.Time `json:"nextAt"`
	Reason  string    `json:"reason,omitempty"`
}

func sharedPlan(plan *testrun.Plan, mixed bool, targets, members int) (*deploymentPlan, bool) {
	if plan == nil {
		return nil, mixed
	}
	if targets != members {
		return nil, true
	}
	return &deploymentPlan{plan.Calendar, plan.Enabled, plan.NextAt, plan.Reason}, false
}

// Calendar previews are independent of any deployment or existing plan.
func bootstrapSchedulePreview(w http.ResponseWriter, raw string, now time.Time) {
	var c testrun.Calendar
	if len(raw) > 1024 || json.Unmarshal([]byte(raw), &c) != nil {
		ErrorJson(w, 400, "invalid_schedule", "invalid calendar")
		return
	}
	var dates []time.Time
	for len(dates) < 3 {
		at, err := c.Next(now)
		if err != nil {
			ErrorJson(w, 422, "invalid_schedule", err.Error())
			return
		}
		dates = append(dates, at)
		now = at
	}
	ResponseJson(w, map[string]any{"dates": dates})
}

func (Cluster) BootstrapSchedules(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	s := bootstrapStore
	if s == nil {
		ErrorJson(w, 503, "schedule_disabled", "bootstrap scheduler unavailable")
		return
	}
	if query := r.URL.Query(); query.Has("preview") {
		bootstrapSchedulePreview(w, query.Get("preview"), time.Now())
		return
	}
	records := visibleDeployments(user)
	targets := make(map[string][]testrun.Target)
	unavailable := make(map[string]string)
	for _, rec := range records {
		if !scheduleAllowed(user, normalizeResourceOwner(rec.Owner)) {
			continue
		}
		group, ready := scheduleTargets(rec, rec.Members)
		targets[rec.Name] = group
		switch {
		case !ready:
			unavailable[rec.Name] = "not_ready"
		case strings.TrimSpace(rec.Spec.Project.Url) == "":
			unavailable[rec.Name] = "no_project"
		case !scheduleProject(rec):
			unavailable[rec.Name] = "custom_runner"
		}
	}
	summaries := s.Summaries(targets)
	items := make([]map[string]any, 0, len(summaries))
	for _, rec := range records {
		summary := summaries[rec.Name]
		if summary == nil {
			continue
		}
		plan, mixed := sharedPlan(summary.Plan, summary.Mixed, len(targets[rec.Name]), len(rec.Members))
		items = append(items, map[string]any{
			"name": rec.Name, "environment": rec.Environment, "version": rec.Version,
			"owner": rec.Owner, "members": rec.Members, "plan": plan, "mixed": mixed,
			"runCount": summary.RunCount, "running": summary.Running, "latest": summary.Latest,
			"eligible": unavailable[rec.Name] == "", "unavailable": unavailable[rec.Name],
		})
	}
	ResponseJson(w, map[string]any{"items": items, "total": len(items)})
}

func decodeScheduleBatch(w http.ResponseWriter, r *http.Request, input any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(input) != nil || dec.Decode(new(any)) != io.EOF {
		ErrorJson(w, 400, "invalid_schedule", "invalid selection")
		return false
	}
	return true
}

func (Cluster) CreateBootstrapSchedules(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	s := bootstrapStore
	if s == nil {
		ErrorJson(w, 503, "schedule_disabled", "bootstrap scheduler unavailable")
		return
	}
	var input struct {
		testrun.Calendar
		Deployments []struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"deployments"`
	}
	if !decodeScheduleBatch(w, r, &input) {
		return
	}
	if len(input.Deployments) == 0 {
		ErrorJson(w, 400, "invalid_schedule", "select at least one deployment")
		return
	}
	now := time.Now()
	if _, err := input.Calendar.Next(now); err != nil {
		ErrorJson(w, 422, "invalid_schedule", err.Error())
		return
	}
	var targets []testrun.Target
	seen := make(map[string]bool)
	for _, selected := range input.Deployments {
		if selected.Name == "" || seen[selected.Name] {
			ErrorJson(w, 400, "invalid_schedule", "expected distinct deployment names")
			return
		}
		seen[selected.Name] = true
		rec, found := clusterEnvironmentStore().Get(selected.Name)
		if !found || rec.EnvRevision == 0 || !scheduleAllowed(user, normalizeResourceOwner(rec.Owner)) {
			guestNotFound(w)
			return
		}
		if !matchVersion(w, r, rec.Version, selected.Version) {
			return
		}
		group, ready := scheduleTargets(rec, rec.Members)
		if !ready || !scheduleProject(rec) {
			ErrorJson(w, 422, "invalid_schedule_target", "deployment is not ready for scheduling: "+rec.Name)
			return
		}
		targets = append(targets, group...)
	}
	plan := testrun.Plan{Calendar: input.Calendar, Actor: testrun.Actor{Name: user.Name, TokenID: user.TokenId}, Enabled: true}
	switch err := s.CreateAll(targets, plan, now); err {
	case nil:
		ResponseJson(w, map[string]int{"created": len(input.Deployments)})
	case testrun.ErrPlanExists:
		ErrorJson(w, 409, "schedule_exists", err.Error())
	default:
		ErrorJson(w, 500, "schedule_store", "cannot persist plans")
	}
}

func (Cluster) BootstrapSchedule(w http.ResponseWriter, r *http.Request) {
	user, rec, ok := requestedClusterEnvironment(w, r)
	if !ok {
		return
	}
	owner := normalizeResourceOwner(rec.Owner)
	if !scheduleAllowed(user, owner) {
		guestNotFound(w)
		return
	}
	query := r.URL.Query()
	all := query.Get("scope") == "deployment"
	if query.Has("scope") && (!all || query.Has("member") || len(query["scope"]) != 1) {
		ErrorJson(w, 400, "invalid_schedule", "choose deployment scope or a single member")
		return
	}
	members := rec.Members
	if !all {
		_, m, found := scheduleMember(rec, query.Get("member"))
		if !found {
			guestNotFound(w)
			return
		}
		members = []schema.ClusterEnvironmentMember{m}
	}
	targets, ready := scheduleTargets(rec, members)
	s := bootstrapStore
	if s == nil {
		ErrorJson(w, 503, "schedule_disabled", "bootstrap scheduler unavailable")
		return
	}
	actor := testrun.Actor{Name: user.Name, TokenID: user.TokenId}
	now := time.Now()
	if raw := query.Get("preview"); r.Method == http.MethodGet && raw != "" {
		bootstrapSchedulePreview(w, raw, now)
		return
	}
	if r.Method == http.MethodPost || r.Method == http.MethodPut {
		if !scheduleProject(rec) {
			ErrorJson(w, 422, "invalid_project", "a project with the default automation runner is required")
			return
		}
		if !ready {
			ErrorJson(w, 422, "invalid_schedule_target", "all selected instances must be ready and owned by the deployment owner")
			return
		}
	}
	switch r.Method {
	case http.MethodPost:
		runs, err := s.ManualAll(targets, actor, now)
		if err != nil {
			ErrorJson(w, 500, "schedule_store", "cannot persist run")
			return
		}
		for i, run := range runs {
			if run.State == "running" {
				go executeTest(s, run, true)
			}
			runs[i].TokenID = ""
		}
		if all {
			ResponseJson(w, map[string]any{"runs": runs})
		} else {
			ResponseJson(w, runs[0])
		}
		return
	case http.MethodPut, http.MethodDelete:
		var plan *testrun.Plan
		if r.Method == http.MethodPut {
			var input struct {
				testrun.Calendar
				Enabled bool `json:"enabled"`
			}
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
			dec.DisallowUnknownFields()
			if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF {
				ErrorJson(w, 400, "invalid_schedule", "invalid schedule")
				return
			}
			if _, err := input.Calendar.Next(now); err != nil {
				ErrorJson(w, 422, "invalid_schedule", err.Error())
				return
			}
			plan = &testrun.Plan{Actor: actor, Calendar: input.Calendar, Enabled: input.Enabled}
		}
		if err := s.SetAll(targets, plan, now); err != nil {
			ErrorJson(w, 500, "schedule_store", "cannot persist plan")
			return
		}
	}
	plan, runs, mixed := s.ViewAll(targets)
	if plan != nil {
		plan.TokenID = ""
	}
	for i := range runs {
		runs[i].TokenID = ""
	}
	autoRef := ""
	if rec.Spec.Project.Auto != nil {
		autoRef = rec.Spec.Project.Auto.Ref
	}
	resp := map[string]any{"plan": plan, "runs": runs, "expiresAt": rec.ExpiresAt,
		"projectRef": rec.Spec.Project.Ref, "autoRef": autoRef, "separateAuto": rec.Spec.Project.Auto != nil}
	if all {
		resp["plan"], resp["mixed"] = sharedPlan(plan, mixed, len(targets), len(members))
		resp["memberCount"] = len(members)
	}
	ResponseJson(w, resp)
}

// Historical runs are authorized by the original owner, independently of a
// deleted deployment or a different tenant reusing its name.
func authorizedBootstrapRun(w http.ResponseWriter, u schema.User, id string) (testrun.Run, bool) {
	if bootstrapStore != nil {
		if run, found := bootstrapStore.Get(id); found && scheduleAllowed(u, run.Owner) {
			return run, true
		}
	}
	guestNotFound(w)
	return testrun.Run{}, false
}

func (Cluster) DeleteBootstrapRun(w http.ResponseWriter, r *http.Request) {
	u, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	id, single := GetArg(r, "run")
	input := struct {
		IDs []string `json:"ids"`
	}{}
	if single {
		input.IDs = []string{id}
	} else if !decodeScheduleBatch(w, r, &input) {
		return
	}
	if len(input.IDs) == 0 {
		ErrorJson(w, 400, "invalid_selection", "select at least one run")
		return
	}
	for _, key := range input.IDs {
		run, ok := authorizedBootstrapRun(w, u, key)
		if !ok {
			return
		}
		if run.State == "running" {
			ErrorJson(w, 409, "run_running", testrun.ErrRunRunning.Error())
			return
		}
	}
	switch err := bootstrapStore.DeleteRuns(input.IDs); err {
	case nil:
		if single {
			ResponseJson(w, map[string]string{"id": id})
		} else {
			ResponseJson(w, map[string]int{"deleted": len(input.IDs)})
		}
	case os.ErrNotExist:
		guestNotFound(w)
	case testrun.ErrRunRunning:
		ErrorJson(w, http.StatusConflict, "run_running", err.Error())
	default:
		libstar.Warn("delete bootstrap runs: %v", err)
		ErrorJson(w, 500, "schedule_store", "cannot delete run")
	}
}

func (Cluster) BootstrapLog(w http.ResponseWriter, r *http.Request) {
	u, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	id, _ := GetArg(r, "run")
	run, ok := authorizedBootstrapRun(w, u, id)
	if !ok {
		return
	}
	name, _ := GetArg(r, "file")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	preview := r.URL.Query().Get("preview") == "1" && r.URL.Query().Get("download") != "1"
	if run.Console() {
		if !run.CurrentConsole || name != testrun.Bootstrap {
			ErrorJson(w, 404, "log_not_found", "run log unavailable")
			return
		}
		if preview && run.State != "running" {
			// The live viewer will switch to a bounded range request.
			run.Files = []testrun.File{{Name: name}}
			writeRunPreview(w, run, "")
			return
		}
		if !preview && run.State == "running" {
			ErrorJson(w, 409, "run_running", "use the live preview")
			return
		}
		serveConsoleRunLog(w, r, run, preview)
		return
	}
	if preview {
		if name != testrun.Bootstrap && name != testrun.Automation {
			ErrorJson(w, 404, "log_not_found", "run log unavailable")
			return
		}
		var text string
		if run.State == "running" {
			var err error
			text, err = bootstrapStore.Preview(id, name)
			// Finish may have sealed the files while we were reading.
			run, ok = bootstrapStore.Get(id)
			if !ok || !scheduleAllowed(u, run.Owner) {
				guestNotFound(w)
				return
			}
			if err != nil && run.State == "running" {
				ErrorJson(w, 500, "log_unavailable", "cannot read run log")
				return
			}
		}
		if run.State != "running" {
			text = ""
		}
		writeRunPreview(w, run, text)
		return
	}
	if name == "archive.zip" {
		downloadBootstrapArchive(w, run)
		return
	}
	f, err := bootstrapStore.Log(run, name)
	if err != nil {
		ErrorJson(w, 404, "log_not_found", "run log unavailable")
		return
	}
	defer f.Close()
	serveRunFile(w, r, run, name, f)
}

func writeRunPreview(w http.ResponseWriter, run testrun.Run, text string) {
	ResponseJson(w, map[string]any{
		"state": run.State, "exit": run.Exit, "files": run.Files, "text": text, "shortWorkDir": run.ShortWorkDir,
		"reason": run.Reason, "stage": run.Stage, "case": run.Case, "ended": run.Ended, "expiredAt": run.ExpiredAt,
	})
}

// The node exposes only the latest bootstrap. A retry can replace its log
// before the next inventory poll, so verify the start marker on every read.
func serveConsoleRunLog(w http.ResponseWriter, r *http.Request, run testrun.Run, preview bool) {
	member, reason := currentTarget(&run)
	if reason != "" {
		guestNotFound(w)
		return
	}
	target, err := verifyEnvironmentGuest(r.Context(), run.Owner, run.Environment, member, false)
	if err != nil {
		writeEnvironmentGuestError(w, err)
		return
	}
	path := fmt.Sprintf("/api/v1/instance/%s/logs/bootstrap?bytes=%d", url.PathEscape(run.UUID), consoleLogMaxBytes)
	raw, err := nodeRequestRawContext(r.Context(), target.node, http.MethodGet, path, nil, clusterReadTimeout)
	if err != nil {
		writeEnvironmentGuestError(w, err)
		return
	}
	first, _, _ := bytes.Cut(raw, []byte("\n"))
	_, stamp, found := strings.Cut(string(first), bootstrap.ConsoleMarker+" start ")
	started, err := time.Parse(time.RFC3339, strings.TrimSpace(stamp))
	if !found || err != nil || !started.Equal(run.Started) {
		ErrorJson(w, 404, "log_not_found", "run log unavailable")
		return
	}
	data, err := testrun.ConsoleLog(raw, preview)
	if err != nil {
		ErrorJson(w, 500, "log_unavailable", "cannot read run log")
		return
	}
	if preview {
		writeRunPreview(w, run, string(data))
		return
	}
	serveRunFile(w, r, run, testrun.Bootstrap, bytes.NewReader(data))
}

func serveRunFile(w http.ResponseWriter, r *http.Request, run testrun.Run, name string, f io.ReadSeeker) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	if r.URL.Query().Get("download") == "1" {
		w.Header().Set("Content-Disposition", `attachment; filename="`+run.ID+"-"+name+`"`)
	}
	http.ServeContent(w, r, name, run.Ended, f)
}

// Open the sealed files before sending any bytes. Pruning may race with
// the download, but an open file remains readable after it is unlinked.
func downloadBootstrapArchive(w http.ResponseWriter, run testrun.Run) {
	if len(run.Files) == 0 {
		ErrorJson(w, 404, "log_not_found", "run archive unavailable")
		return
	}
	files := make([]*os.File, 0, len(run.Files))
	for _, meta := range run.Files {
		f, err := bootstrapStore.Log(run, meta.Name)
		if err != nil {
			ErrorJson(w, 404, "log_not_found", "run archive unavailable")
			return
		}
		defer f.Close()
		files = append(files, f)
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="bootstrap-`+run.ID+`.zip"`)
	zw := zip.NewWriter(w)
	for i, f := range files {
		meta := run.Files[i]
		entry, err := zw.CreateHeader(&zip.FileHeader{Name: meta.Name, Method: zip.Deflate, Modified: run.Ended})
		if err == nil {
			_, err = io.CopyN(entry, f, meta.Size)
		}
		if err != nil {
			// Never finalize a truncated archive as a successful download.
			panic(http.ErrAbortHandler)
		}
	}
	if err := zw.Close(); err != nil {
		panic(http.ErrAbortHandler)
	}
}

// Check identity before reporting any facts about the current deployment.
// Keep the observed deadline with the result, even if the lease is renewed.
func currentTarget(r *testrun.Run) (schema.ClusterEnvironmentMember, string) {
	rec, ok := clusterEnvironmentStore().Get(r.Environment)
	if !ok {
		return schema.ClusterEnvironmentMember{}, "deployment_missing"
	}
	t, m, ok := scheduleMember(rec, r.Member)
	if !ok || t != r.Target || normalizeResourceOwner(m.Owner) != t.Owner {
		return schema.ClusterEnvironmentMember{}, "target_changed"
	}
	if deploymentExpired(rec) {
		if _, err := time.Parse(time.RFC3339, rec.ExpiresAt); err != nil {
			return schema.ClusterEnvironmentMember{}, "invalid_expiry"
		}
		r.ExpiredAt = rec.ExpiresAt
		return schema.ClusterEnvironmentMember{}, "deployment_expired"
	}
	if rec.State != "ready" && rec.State != "degraded" {
		return schema.ClusterEnvironmentMember{}, "deployment_not_ready"
	}
	if m.State != "ready" {
		return schema.ClusterEnvironmentMember{}, "member_not_ready"
	}
	return m, ""
}

func actorActive(r testrun.Run) bool {
	u, ok := service.Manager.Users.Get(r.Actor.Name)
	if !ok {
		return false
	}
	if r.Actor.TokenID != "" {
		tok, ok := service.Manager.Tokens.GetByID(r.Actor.TokenID)
		if !ok || tok.User != u.Name || service.ValidateTokenScopesForOwner(u.Type, tok.Scopes) != nil {
			return false
		}
		u.Token, u.Scopes = tok.Name, tok.Scopes
	}
	return scheduleAllowed(u, r.Owner)
}

func dispatchTest(r *testrun.Run, path string) (string, bool) {
	if !actorActive(*r) {
		return "access_revoked", true
	}
	m, reason := currentTarget(r)
	if reason != "" {
		return reason, true
	}
	record, exists := clusterEnvironmentStore().Get(r.Environment)
	if !exists || checkStoredDeploymentKeys(record, r.Node) != nil {
		return "access_revoked", true
	}
	target, err := verifyEnvironmentGuest(context.Background(), r.Owner, r.Environment, m, true)
	if err != nil {
		return "guest_unavailable", false
	}
	if target.guest.Bootstrap != nil && target.guest.Bootstrap.State == "running" {
		return "bootstrap_busy", false
	}
	node, failure := remoteTargetNode(r.Node, http.MethodPost)
	if failure != nil || node.URL != target.node.URL {
		return "node_unavailable", false
	}
	if service.Manager.CatalogAuths == nil {
		return "credentials_unavailable", false
	}
	snapshot, err := service.Manager.CatalogAuths.SnapshotFor(r.Owner)
	if err != nil {
		return "credentials_unavailable", false
	}
	body := map[string]any{"environment": clusterMemberEnvironmentName(r.Environment, r.Member), "catalogAuth": snapshot}
	var reply struct {
		ID string `json:"runId"`
	}
	err = nodeRequestJSONLongContext(context.Background(), node, http.MethodPost, path, body, &reply, 65*time.Second)
	if err == nil && reply.ID == r.ID {
		return "", false
	}
	if err != nil {
		p := asProbeError(err)
		switch p.nodeCode {
		case "bootstrap_busy", "flock_missing", "invalid_project", "rerun_bootstrap", "project_unreachable",
			"guest_exec_disabled", "guest_exec_too_large", "guest_exec_timeout", "guest_exec_unpack_failed":
			return p.nodeCode, false
		}
		if p.status == 404 || p.status == 405 {
			return "unsupported_node_or_missing_guest", false
		}
		if p.status >= 400 && p.status < 500 {
			return "node_rejected", false
		}
	}
	// An ambiguous transport error may have occurred after the guest started.
	// Poll by the reserved ID, never repeat a launch.
	return "", false
}

func executeTest(s *testrun.Store, r testrun.Run, launch bool) {
	path := "/api/v1/instance/" + url.PathEscape(r.UUID) + "/bootstrap/runs/" + r.ID
	finish := func(state, reason string, pause bool) {
		r.State, r.Reason, r.Ended = state, reason, time.Now().UTC()
		// Keep the instance reserved if the durable index is temporarily unavailable.
		for {
			if err := s.Finish(r, pause); err == nil {
				auditScheduledRun(r)
				return
			} else {
				libstar.Warn("seal bootstrap run %s: %v", r.ID, err)
			}
			time.Sleep(time.Minute)
		}
	}
	if launch {
		auditScheduledRun(r)
		if reason, pause := dispatchTest(&r, path); reason != "" {
			state := "error"
			if reason == "bootstrap_busy" {
				state = "skipped"
			}
			finish(state, reason, pause)
			return
		}
	}
	lastOK := time.Now()
	lastStage, lastShort := r.Stage, r.ShortWorkDir
	runnerGoneSince := time.Time{}
	for {
		if time.Since(r.Started) > 13*time.Hour {
			r.Archive = "partial"
			finish("timeout", "collection_timeout", false)
			return
		}
		if _, reason := currentTarget(&r); reason != "" {
			r.Archive = "partial"
			finish("unknown", reason, true)
			return
		}
		var c bootstrap.Chunk
		files := []struct {
			name   string
			data   *[]byte
			offset int64
		}{
			{name: testrun.Bootstrap, data: &c.Bootstrap},
			{name: testrun.Automation, data: &c.Automation},
			{name: testrun.Report, data: &c.Report},
		}
		for i := range files {
			offset, err := s.Offset(r.ID, files[i].name)
			if err != nil {
				r.Archive = "partial"
				finish("unknown", "log_storage_error", false)
				return
			}
			files[i].offset = offset
		}
		node, fail := remoteTargetNode(r.Node, http.MethodGet)
		query := fmt.Sprintf("%s?boot=%d&auto=%d&report=%d", path, files[0].offset, files[1].offset, files[2].offset)
		if fail != nil || nodeRequestJSONContext(context.Background(), node, http.MethodGet, query, nil, &c, 15*time.Second) != nil {
			if time.Since(lastOK) > 5*time.Minute {
				r.Archive = "partial"
				finish("unknown", "log_unavailable", false)
				return
			}
			time.Sleep(5 * time.Second)
			continue
		}
		lastOK = time.Now()
		r.Stage, r.Project, r.Auto, r.Case, r.Exit = c.Stage, c.Project, c.Auto, c.Case, c.Exit
		r.ShortWorkDir = r.ShortWorkDir || c.ShortWorkDir
		if c.Truncated {
			r.Archive = "partial"
		}
		more := false
		for _, file := range files {
			size := len(*file.data)
			if size > bootstrap.ChunkBytes || file.offset+int64(size) > bootstrap.MaxLogBytes {
				r.Archive = "partial"
				finish("unknown", "invalid_chunk", false)
				return
			}
			if err := s.Append(r.ID, file.name, *file.data); err != nil {
				r.Archive = "partial"
				finish("unknown", "log_storage_error", false)
				return
			}
			more = more || size == bootstrap.ChunkBytes
		}
		if more {
			continue
		}
		if c.Exit != nil {
			switch {
			case *c.Exit == 124:
				finish("timeout", "execution_timeout", false)
			case *c.Exit != 0:
				finish("error", "bootstrap_failed", false)
			case c.Case == nil:
				finish("unknown", "missing_case_result", false)
			case c.Project == "":
				finish("unknown", "missing_project_revision", false)
			case *c.Case != 0:
				finish("failed", "case_failed", false)
			default:
				finish("passed", "", false)
			}
			return
		}
		var lost bool
		runnerGoneSince, lost = runnerExited(runnerGoneSince, c.Runner, time.Now())
		if lost {
			if err := s.Append(r.ID, testrun.Report, []byte(runnerLostReport)); err != nil {
				libstar.Warn("save runner-exit report %s: %v", r.ID, err)
			}
			r.Archive = "partial"
			finish("unknown", "runner_exited", false)
			return
		}
		if lastStage != r.Stage || lastShort != r.ShortWorkDir {
			if err := s.Update(r, false); err != nil {
				libstar.Warn("bootstrap progress: %v", err)
			} else {
				lastStage, lastShort = r.Stage, r.ShortWorkDir
			}
		}
		time.Sleep(5 * time.Second)
	}
}

const runnerExitGrace = 15 * time.Second

const runnerLostReport = "# AI 复核未完成 · UNCONFIRMED\n\n" +
	"客户机上的 runner 进程在写回最终退出码并启动 AI 复核前退出。" +
	"已收到的日志仍可用于判断执行进度，但本次没有独立的 Codex 结论。\n\n" +
	"请检查运行日志或重跑本轮；运行记录已标记为“未确认”。\n"

// A node reports "exited" only after the worker PID is gone. Keep a short
// grace period because the exit marker can appear between two reads of the
// same chunk. This prevents a crash without exit.rc from pinning a run as
// running until the multi-hour collection deadline.
func runnerExited(since time.Time, state string, now time.Time) (time.Time, bool) {
	if state != bootstrap.RunnerExited {
		return time.Time{}, false
	}
	if since.IsZero() {
		return now, false
	}
	return since, !now.Before(since.Add(runnerExitGrace))
}
