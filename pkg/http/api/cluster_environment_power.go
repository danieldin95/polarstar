package api

import (
	"context"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
)

type deploymentPowerTarget struct {
	Node     string `json:"node"`
	Instance string `json:"instance"`
}

type deploymentPowerResult struct {
	deploymentPowerTarget
	Status string `json:"status"`
	State  string `json:"state,omitempty"`
}

// DeploymentPower validates the entire selection before sending the first
// command. A node-local UUID alone does not identify a deployment member.
func (Cluster) DeploymentPower(w http.ResponseWriter, r *http.Request) {
	user, record, ok := requestedClusterEnvironment(w, r)
	if !ok {
		return
	}
	if !clusterResourceVisible(user, record.Owner) {
		guestNotFound(w)
		return
	}
	var req struct {
		Action  string                  `json:"action"`
		Targets []deploymentPowerTarget `json:"targets"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if err := GetData(r, &req); err != nil || len(req.Targets) == 0 || len(req.Targets) > len(record.Members) ||
		(req.Action != "start" && req.Action != "shutdown" && req.Action != "reboot") {
		ErrorJson(w, 400, "invalid_body", "select deployment members and a valid power action")
		return
	}
	members := make(map[deploymentPowerTarget]schema.ClusterEnvironmentMember)
	for _, m := range record.Members {
		if m.Instance != "" && m.Node != "" && m.State == "ready" {
			members[deploymentPowerTarget{m.Node, m.Instance}] = m
		}
	}
	selected := make([]schema.ClusterEnvironmentMember, len(req.Targets))
	for i, key := range req.Targets {
		m, ok := members[key]
		if !ok {
			ErrorJson(w, 409, "invalid_selection", "refresh the deployment and select each available instance once")
			return
		}
		selected[i] = m
		delete(members, key)
	}
	results := make([]deploymentPowerResult, len(selected))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i, member := range selected {
		sem <- struct{}{}
		wg.Go(func() {
			defer func() { <-sem }()
			results[i] = runDeploymentPower(r.Context(), record, member, req.Action)
		})
	}
	wg.Wait()
	ResponseJson(w, map[string]any{"items": results})
}

func (target *environmentGuest) power(action string) error {
	if _, failure := remoteTargetNode(target.node.Name, http.MethodPost); failure != nil {
		return failure
	}
	path := "/api/v1/node/instances/" + url.PathEscape(target.guest.UUID) + "/action"
	if err := nodeRequestJSON(target.node, http.MethodPost, path, map[string]string{"action": action}, nil); err != nil {
		return err
	}
	clusterCache.invalidateNode(target.node.Name)
	return nil
}

func deploymentExpired(record schema.ClusterEnvironmentRecord) bool {
	if record.ExpiresAt == "" {
		return false
	}
	expires, err := time.Parse(time.RFC3339, record.ExpiresAt)
	return err != nil || !time.Now().Before(expires)
}

func runDeploymentPower(ctx context.Context, record schema.ClusterEnvironmentRecord, member schema.ClusterEnvironmentMember, action string) deploymentPowerResult {
	result := deploymentPowerResult{deploymentPowerTarget: deploymentPowerTarget{member.Node, member.Instance}, Status: "failed"}
	key := managedResource{clusterResourceInstance, member.Node, member.Instance}
	if !managerOps.try(key) {
		result.Status = "busy"
		return result
	}
	defer managerOps.release(key)
	current, ok := clusterEnvironmentStore().Get(record.Name)
	if !ok || current.Version != record.Version || (current.State != "ready" && current.State != "degraded") {
		result.Status = "changed"
		return result
	}
	target, err := verifyEnvironmentGuest(ctx, record.Owner, record.Name, member, false)
	if err != nil {
		return result
	}
	result.State = target.guest.State
	if action != "shutdown" && deploymentExpired(current) {
		result.Status = "expired"
		return result
	}
	if (action == "start" && result.State != "shutoff") || (action != "start" && result.State != "running") {
		result.Status = "skipped"
		return result
	}
	command := action
	if action == "reboot" {
		command = "shutdown"
	}
	if ctx.Err() != nil {
		return result
	}
	if err := target.power(command); err != nil {
		return result
	}
	result.Status = "submitted"
	result.State = ""
	if action != "reboot" {
		return result
	}

	// Finish an accepted reboot even if the user closes the tab. Recheck
	// identity and lease before starting. Never escalate to a hard reset.
	wait, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	for {
		select {
		case <-wait.Done():
			result.Status = "timeout"
			return result
		case <-time.After(2 * time.Second):
		}
		next, err := verifyEnvironmentGuest(wait, record.Owner, record.Name, member, false)
		if err != nil {
			continue
		}
		if next.guest.State != "shutoff" {
			continue
		}
		result.State = "shutoff"
		latest, found := clusterEnvironmentStore().Get(record.Name)
		if !found || latest.TaskID != record.TaskID || latest.Owner != record.Owner || latest.CreatedAt != record.CreatedAt {
			result.Status = "changed"
		} else if deploymentExpired(latest) {
			result.Status = "expired"
		} else if err := next.power("start"); err != nil {
			result.Status = "failed"
		} else {
			result.State = ""
		}
		return result
	}
}
