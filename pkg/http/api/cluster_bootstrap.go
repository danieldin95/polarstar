package api

import (
	"archive/zip"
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
			due, err := s.Due(now)
			if err != nil {
				libstar.Warn("bootstrap schedule: %v", err)
				continue
			}
			for _, r := range due {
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
	s := bootstrapStore
	if s == nil {
		ErrorJson(w, 503, "schedule_disabled", "bootstrap scheduler unavailable")
		return
	}
	actor := testrun.Actor{Name: user.Name, TokenID: user.TokenId}
	now := time.Now()
	if raw := query.Get("preview"); r.Method == http.MethodGet && raw != "" {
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
		return
	}
	validProject := strings.TrimSpace(rec.Spec.Project.Url) != "" && strings.TrimSpace(rec.Spec.Project.PostCreate) == ""
	if r.Method == http.MethodPost || r.Method == http.MethodPut {
		if !validProject {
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
	if plan != nil && len(targets) != len(members) {
		plan, mixed = nil, true
	}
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
		resp["mixed"] = mixed
		resp["memberCount"] = len(members)
		if plan != nil {
			// A shared plan has no single member identity or actor.
			resp["plan"] = struct {
				testrun.Calendar
				Enabled bool      `json:"enabled"`
				NextAt  time.Time `json:"nextAt"`
				Reason  string    `json:"reason,omitempty"`
			}{plan.Calendar, plan.Enabled, plan.NextAt, plan.Reason}
		}
	}
	ResponseJson(w, resp)
}

// Historical logs are authorized by the original owner, independently of a
// deleted deployment or a different tenant reusing its name.
func (Cluster) BootstrapLog(w http.ResponseWriter, r *http.Request) {
	u, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	id, _ := GetArg(r, "run")
	name, _ := GetArg(r, "file")
	if bootstrapStore == nil {
		guestNotFound(w)
		return
	}
	run, ok := bootstrapStore.Get(id)
	if !ok || !scheduleAllowed(u, run.Owner) {
		guestNotFound(w)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.URL.Query().Get("preview") == "1" && r.URL.Query().Get("download") != "1" {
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
		ResponseJson(w, map[string]any{
			"state": run.State, "exit": run.Exit, "files": run.Files, "text": text, "shortWorkDir": run.ShortWorkDir,
			"reason": run.Reason, "stage": run.Stage, "case": run.Case, "ended": run.Ended, "expiredAt": run.ExpiredAt,
		})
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
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	if r.URL.Query().Get("download") == "1" {
		w.Header().Set("Content-Disposition", `attachment; filename="`+id+"-"+name+`"`)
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
		case "bootstrap_busy", "flock_missing", "invalid_project", "rerun_bootstrap", "guest_exec_disabled", "project_unreachable":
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
				return
			} else {
				libstar.Warn("seal bootstrap run %s: %v", r.ID, err)
			}
			time.Sleep(time.Minute)
		}
	}
	if launch {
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
