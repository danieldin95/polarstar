package api

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/danieldin95/lightstar/pkg/bootstrap"
	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

var runAgent = func(dom *compute.Domain, cmd string) (string, int, error) {
	out, _, rc, err := dom.GuestExecWait(cmd, 10*time.Second)
	return out, rc, err
}

func launchBootstrap(w http.ResponseWriter, dom *compute.Domain, cmd string) bool {
	_, rc, err := runAgent(dom, cmd)
	if err != nil || rc != 0 {
		switch {
		case rc == 69:
			ErrorJson(w, 409, "flock_missing", "guest requires flock")
		case rc == 75:
			ErrorJson(w, 409, "bootstrap_busy", "another bootstrap is running")
		case errors.Is(err, compute.ErrGuestExecUnpack):
			ErrorJson(w, 409, "guest_exec_unpack_failed", "cannot unpack bootstrap script, check gzip in the guest")
		case errors.Is(err, syscall.E2BIG):
			ErrorJson(w, 413, "guest_exec_too_large", "bootstrap request exceeds the guest agent command size limit")
		case errors.Is(err, context.DeadlineExceeded):
			ErrorJson(w, 504, "guest_exec_timeout", "timed out waiting for the guest agent to confirm launch")
		case errors.Is(err, compute.ErrGuestExecDisabled):
			ErrorJson(w, 409, "guest_exec_disabled", "guest-exec is disabled by the guest agent")
		default:
			ErrorJson(w, 409, "rerun_bootstrap", "guest could not launch bootstrap")
		}
		return false
	}
	return true
}

// TestRun is a private node protocol. A distinct URL keeps old nodes from
// silently accepting a refresh request as a legacy checkout-reusing rerun.
func (DiagnosticsV1) TestRun(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireScope(w, r, service.ScopeAdmin); !ok {
		return
	}
	id, _ := GetArg(r, "run")
	boot, err1 := strconv.ParseInt(r.URL.Query().Get("boot"), 10, 64)
	auto, err2 := strconv.ParseInt(r.URL.Query().Get("auto"), 10, 64)
	var report int64
	var err3 error
	if offset := r.URL.Query().Get("report"); offset != "" {
		report, err3 = strconv.ParseInt(offset, 10, 64)
	}
	if r.Method == http.MethodPost {
		boot, auto, report = 0, 0, 0
	}
	read, err := bootstrap.ReadCommand(id, boot, auto, report)
	if err != nil || (r.Method == http.MethodGet && (err1 != nil || err2 != nil || err3 != nil)) {
		ErrorJson(w, 400, "invalid_run", "invalid run or offsets")
		return
	}
	dom, _, ok := v1Guest(w, r)
	if !ok {
		return
	}
	defer dom.Free()
	uuid, _ := GetArg(r, "id")
	if dom.UUID != uuid {
		guestNotFound(w)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodGet {
		out, rc, err := runAgent(dom, read)
		if rc == 44 {
			ErrorJson(w, 404, "run_missing", "run directory missing")
			return
		}
		chunk, parseErr := bootstrap.ParseChunk(out)
		if err != nil || rc != 0 || parseErr != nil {
			ErrorJson(w, 503, "run_unavailable", "cannot read test logs")
			return
		}
		ResponseJson(w, chunk)
		return
	}
	var req struct {
		Environment string                    `json:"environment"`
		CatalogAuth *schema.CatalogAuthExport `json:"catalogAuth"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if GetData(r, &req) != nil || req.CatalogAuth == nil {
		ErrorJson(w, 400, "invalid_run", "missing manager snapshot")
		return
	}
	env, ok := environmentForGuest(dom)
	if !ok || env.Name != req.Environment || env.InstanceName != dom.Name {
		guestNotFound(w)
		return
	}
	cfg, err := environmentBootstrapConfig(env, req.CatalogAuth)
	if err != nil || strings.TrimSpace(cfg.PostCreate) != "" {
		ErrorJson(w, 422, "invalid_project", "a default automation project is required")
		return
	}
	cfg.KnownHosts, err = rerunKnownHosts(cfg)
	if err != nil {
		ErrorJson(w, 422, "project_unreachable", "repository preflight failed")
		return
	}
	cmd, err := bootstrap.TestCommand(cfg, id)
	if err != nil {
		ErrorJson(w, 422, "invalid_project", "invalid test configuration")
		return
	}
	if launchBootstrap(w, dom, cmd) {
		ResponseJson(w, map[string]string{"runId": id})
	}
}
