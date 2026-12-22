package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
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

func scheduleMember(rec schema.ClusterEnvironmentRecord, name string) (testrun.Target, schema.ClusterEnvironmentMember, bool) {
	for _, m := range rec.Members {
		if (m.Name == name || name == "" && len(rec.Members) == 1) && m.Instance != "" && m.Node != "" {
			return testrun.Target{Environment: rec.Name, Owner: normalizeResourceOwner(rec.Owner), Member: m.Name, Node: m.Node, UUID: m.Instance, Created: rec.CreatedAt}, m, true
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
	target, member, ok := scheduleMember(rec, r.URL.Query().Get("member"))
	if !ok || !scheduleAllowed(user, target.Owner) {
		guestNotFound(w)
		return
	}
	s := bootstrapStore
	if s == nil {
		ErrorJson(w, 503, "schedule_disabled", "bootstrap scheduler unavailable")
		return
	}
	actor := testrun.Actor{Name: user.Name, TokenID: user.TokenId}
	now := time.Now()
	if raw := r.URL.Query().Get("preview"); r.Method == http.MethodGet && raw != "" {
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
	if r.Method == http.MethodPost || r.Method == http.MethodPut {
		if member.State != "ready" || strings.TrimSpace(rec.Spec.Project.Url) == "" || strings.TrimSpace(rec.Spec.Project.PostCreate) != "" {
			ErrorJson(w, 422, "invalid_project", "select a ready member with the default automation runner")
			return
		}
	}
	switch r.Method {
	case http.MethodPost:
		run, err := s.Manual(target, actor, now)
		if err != nil {
			ErrorJson(w, 500, "schedule_store", "cannot persist run")
			return
		}
		if run.State == "running" {
			go executeTest(s, run, true)
		}
		run.TokenID = ""
		ResponseJson(w, run)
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
		if err := s.Set(target, plan, now); err != nil {
			ErrorJson(w, 500, "schedule_store", "cannot persist plan")
			return
		}
	}
	plan, runs := s.View(target)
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
	ResponseJson(w, map[string]any{"plan": plan, "runs": runs, "expiresAt": rec.ExpiresAt,
		"projectRef": rec.Spec.Project.Ref, "autoRef": autoRef, "separateAuto": rec.Spec.Project.Auto != nil})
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
	f, err := bootstrapStore.Log(run, name)
	if err != nil {
		ErrorJson(w, 404, "log_not_found", "run log unavailable")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	if r.URL.Query().Get("download") == "1" {
		w.Header().Set("Content-Disposition", `attachment; filename="`+id+"-"+name+`"`)
	}
	http.ServeContent(w, r, name, run.Ended, f)
}

func currentTarget(r testrun.Run) (schema.ClusterEnvironmentMember, bool) {
	rec, ok := clusterEnvironmentStore().Get(r.Environment)
	if !ok || rec.State != "ready" && rec.State != "degraded" {
		return schema.ClusterEnvironmentMember{}, false
	}
	if rec.ExpiresAt != "" {
		expires, err := time.Parse(time.RFC3339, rec.ExpiresAt)
		if err != nil || !time.Now().Before(expires) {
			return schema.ClusterEnvironmentMember{}, false
		}
	}
	t, m, ok := scheduleMember(rec, r.Member)
	return m, ok && t == r.Target && m.State == "ready" && normalizeResourceOwner(m.Owner) == t.Owner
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

func dispatchTest(r testrun.Run, path string) (string, bool) {
	if !actorActive(r) {
		return "access_revoked", true
	}
	m, ok := currentTarget(r)
	if !ok {
		return "target_changed_or_expired", true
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
		if reason, pause := dispatchTest(r, path); reason != "" {
			state := "error"
			if reason == "bootstrap_busy" {
				state = "skipped"
			}
			finish(state, reason, pause)
			return
		}
	}
	lastOK := time.Now()
	lastStage := r.Stage
	for {
		if time.Since(r.Started) > 13*time.Hour {
			r.Archive = "partial"
			finish("timeout", "collection_timeout", false)
			return
		}
		if _, ok := currentTarget(r); !ok {
			r.Archive = "partial"
			finish("unknown", "target_changed_or_expired", true)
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
			case c.Case == nil || c.Project == "":
				finish("unknown", "missing_case_result", false)
			case *c.Case != 0:
				finish("failed", "case_failed", false)
			default:
				finish("passed", "", false)
			}
			return
		}
		if lastStage != r.Stage {
			if err := s.Update(r, false); err != nil {
				libstar.Warn("bootstrap progress: %v", err)
			} else {
				lastStage = r.Stage
			}
		}
		time.Sleep(5 * time.Second)
	}
}
