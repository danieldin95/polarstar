package api

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"time"

	"github.com/danieldin95/lightstar/pkg/bootstrap"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// ClusterEnvironmentLog exposes only the bootstrap transcript of a confirmed
// managed member. Neither the node nor the guest ID comes from the caller.
func (Cluster) ClusterEnvironmentLog(w http.ResponseWriter, r *http.Request) {
	user, record, ok := requestedClusterEnvironment(w, r)
	if !ok {
		return
	}
	// A public deployment shares its status, never its guest transcript.
	if !environmentAccessible(user, record.Owner, false, "", http.MethodGet) {
		ErrorJson(w, http.StatusNotFound, "not_found", "cluster environment not found")
		return
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(query) > 1 || (len(query) == 1 && len(query["member"]) != 1) {
		ErrorJson(w, http.StatusBadRequest, "invalid_query", "only one member selector is supported")
		return
	}
	selector := query.Get("member")
	if selector == "" && len(record.Members) > 1 {
		ErrorJson(w, http.StatusBadRequest, "member_required", "select an environment member")
		return
	}
	payload := environmentLog{Name: record.Name, Status: bootstrap.Status{State: "pending"},
		CheckedAt: time.Now().Format(time.RFC3339)}
	// A create can fail because a different account already owns this name
	// on the node. Never resolve an unconfirmed member by name.
	if record.State == "creating" {
		ResponseJson(w, payload)
		return
	}
	if record.State != "ready" && record.State != "degraded" {
		ErrorJson(w, http.StatusConflict, "environment_not_ready", "environment has no active deployment")
		return
	}
	index := slices.IndexFunc(record.Members, func(m schema.ClusterEnvironmentMember) bool {
		return selector == "" || m.Name == selector
	})
	if index < 0 {
		ErrorJson(w, http.StatusNotFound, "not_found", "environment member not found")
		return
	}
	target, err := verifyEnvironmentGuest(r.Context(), record.Owner, record.Name, record.Members[index], false)
	if err != nil {
		writeEnvironmentGuestError(w, err)
		return
	}
	payload.Status, payload.Log, payload.Truncated, err = readEnvironmentBootstrap(r.Context(), target)
	if err != nil {
		writeEnvironmentGuestError(w, err)
		return
	}
	ResponseJson(w, payload)
}

func readEnvironmentBootstrap(ctx context.Context, target *environmentGuest) (bootstrap.Status, string, bool, error) {
	path := "/api/v1/instance/" + url.PathEscape(target.guest.UUID) + "/logs/bootstrap"
	raw, err := nodeRequestRawContext(ctx, target.node, http.MethodGet, path, nil, clusterReadTimeout)
	if err != nil {
		// Only the node's explicit missing-transcript response means pending.
		if probe := asProbeError(err); probe.status == http.StatusNotFound && probe.nodeCode == "log_not_found" {
			return bootstrap.Status{State: "pending"}, "", false, nil
		}
		return bootstrap.Status{State: "unknown"}, "", false, err
	}
	status, log, truncated := bootstrap.ParseConsole(string(raw))
	return status, log, truncated, nil
}
