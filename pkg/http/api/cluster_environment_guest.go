package api

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

type environmentGuest struct {
	node  schema.ClusterNode
	guest instanceBootstrapView
}

func guestNotFound(w http.ResponseWriter) {
	ErrorJson(w, http.StatusNotFound, "instance_not_found", "environment guest not found")
}

// Check both the manager's placement and the node's live automation identity.
// Neither a matching name nor an assignment in the guest ledger grants access.
func verifyEnvironmentGuest(ctx context.Context, owner, environment string, member schema.ClusterEnvironmentMember, includeBootstrap bool) (*environmentGuest, error) {
	missing := &clusterTargetError{http.StatusNotFound, "instance_not_found", "environment guest not found"}
	owner = normalizeResourceOwner(owner)
	if environment == "" || normalizeResourceOwner(member.Owner) != owner || member.State != "ready" ||
		!service.ValidCatalogName(member.Instance) || member.InstanceName == "" ||
		strings.TrimSpace(member.Node) == "" || member.Node == schema.LocalNodeName {
		return nil, missing
	}
	if assigned := clusterOwnerFor(member.Node, member.Instance); assigned != "" && assigned != owner {
		return nil, missing
	}
	node, failure := remoteTargetNode(member.Node, http.MethodGet)
	if failure != nil {
		return nil, failure
	}
	if node.AuthType == schema.NodeAuthLegacyBasic || node.Status.State == schema.NodeStateLegacy {
		return nil, &clusterTargetError{http.StatusConflict, "capability_missing", "node does not support environment guests"}
	}
	// The v1 instance view includes the automation owner and environment label.
	// The cluster guest view replaces that owner with a separate ledger.
	var guest instanceBootstrapView
	path := "/api/v1/instance/" + url.PathEscape(member.Instance)
	if includeBootstrap {
		path += "?view=bootstrap"
	}
	if err := nodeRequestJSONContext(ctx, node, http.MethodGet, path, nil, &guest, clusterReadTimeout); err != nil {
		return nil, err
	}
	if guest.UUID != member.Instance || guest.Name != member.InstanceName ||
		normalizeResourceOwner(guest.Owner) != owner ||
		guest.Labels[EnvironmentLabel] != clusterMemberEnvironmentName(environment, member.Name) {
		return nil, missing
	}
	return &environmentGuest{node: node, guest: guest}, nil
}

// Do not relay node error bodies, which can include local paths or credentials.
func writeEnvironmentGuestError(w http.ResponseWriter, err error) {
	if failure, ok := err.(*clusterTargetError); ok {
		ErrorJson(w, failure.status, failure.code, failure.message)
		return
	}
	probe := asProbeError(err)
	switch {
	case probe.status == http.StatusNotFound && (probe.nodeCode == "not_found" || probe.nodeCode == "instance_not_found"):
		guestNotFound(w)
	case probe.status == http.StatusConflict && probe.nodeCode == "console_log_unavailable":
		ErrorJson(w, http.StatusConflict, "console_log_unavailable", "bootstrap capture is unavailable")
	case probe.status == http.StatusConflict && probe.nodeCode == "instance_active":
		ErrorJson(w, http.StatusConflict, "instance_active", "guest must be inactive before removal")
	default:
		writeClusterOpError(w, &probeError{code: probe.code, message: "environment guest request failed"})
	}
}

// Deleting a guest through the ordinary guest API also retires the exact
// environment member. Never match a replacement guest by its reused name.
func markEnvironmentGuestDeleted(node, uuid string) error {
	store := clusterEnvironmentStore()
	for _, record := range store.List("") {
		if record.State != "ready" && record.State != "degraded" {
			continue
		}
		for _, member := range record.Members {
			if member.Node != node || member.Instance != uuid || member.State != "ready" {
				continue
			}
			return store.Update(record.Name, func(current *schema.ClusterEnvironmentRecord) {
				if current.State != "ready" && current.State != "degraded" {
					return
				}
				for i, m := range current.Members {
					if m.Node == node && m.Instance == uuid && m.State == "ready" {
						current.Members[i].State = "deleted"
						current.State = "degraded"
						return
					}
				}
			})
		}
	}
	return nil
}
