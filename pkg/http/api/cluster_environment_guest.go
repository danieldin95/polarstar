package api

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

type environmentGuest struct {
	node  schema.ClusterNode
	guest schema.Instance
}

func guestNotFound(w http.ResponseWriter) {
	ErrorJson(w, http.StatusNotFound, "instance_not_found", "environment guest not found")
}

// Check both the manager's placement and the node's live automation identity.
// Neither a matching name nor an assignment in the guest ledger grants access.
func verifyEnvironmentGuest(w http.ResponseWriter, r *http.Request, owner, environment string, member schema.ClusterEnvironmentMember) (*environmentGuest, bool) {
	owner = normalizeResourceOwner(owner)
	if environment == "" || normalizeResourceOwner(member.Owner) != owner || member.State != "ready" ||
		!service.ValidCatalogName(member.Instance) || member.InstanceName == "" ||
		strings.TrimSpace(member.Node) == "" || member.Node == schema.LocalNodeName {
		guestNotFound(w)
		return nil, false
	}
	if assigned := clusterOwnerFor(member.Node, member.Instance); assigned != "" && assigned != owner {
		guestNotFound(w)
		return nil, false
	}
	node, ok := clusterTargetNode(w, r, member.Node)
	if !ok {
		return nil, false
	}
	if node.AuthType == schema.NodeAuthLegacyBasic || node.Status.State == schema.NodeStateLegacy {
		ErrorJson(w, http.StatusConflict, "capability_missing", "node does not support environment guests")
		return nil, false
	}
	// The v1 instance view includes the automation owner and environment label.
	// The cluster guest view replaces that owner with a separate ledger.
	var guest schema.Instance
	path := "/api/v1/instance/" + url.PathEscape(member.Instance)
	if err := nodeRequestJSONContext(r.Context(), node, http.MethodGet, path, nil, &guest, clusterReadTimeout); err != nil {
		writeEnvironmentGuestError(w, err)
		return nil, false
	}
	if guest.UUID != member.Instance || guest.Name != member.InstanceName ||
		normalizeResourceOwner(guest.Owner) != owner ||
		guest.Labels[EnvironmentLabel] != clusterMemberEnvironmentName(environment, member.Name) {
		guestNotFound(w)
		return nil, false
	}
	guest.CloudInit = nil
	guest.Graphics = nil
	return &environmentGuest{node: node, guest: guest}, true
}

// Do not relay node error bodies, which can include local paths or credentials.
func writeEnvironmentGuestError(w http.ResponseWriter, err error) {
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
