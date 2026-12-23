package api

import (
	"context"
	"net/http"

	"github.com/danieldin95/lightstar/pkg/schema"
)

// Only update response copies. Power changes must not alter the provisioning
// ledger used to authorize guest operations, deletion and retries.
func refreshDeploymentStates(r *http.Request, records []schema.ClusterEnvironmentRecord) {
	type target struct {
		member *schema.ClusterEnvironmentMember
		label  string
	}
	byNode := make(map[string][]target)
	q := clusterQuery{timeout: clusterReadTimeout}
	for i := range records {
		run := &records[i]
		if run.State != "ready" && run.State != "degraded" {
			continue
		}
		for j := range run.Members {
			m := &run.Members[j]
			if m.State != "ready" {
				continue
			}
			m.State = "unknown"
			if m.Node == "" || m.Node == schema.LocalNodeName || m.Instance == "" || m.InstanceName == "" ||
				normalizeResourceOwner(m.Owner) != run.Owner {
				continue
			}
			if owner := clusterOwnerFor(m.Node, m.Instance); owner != "" && owner != run.Owner {
				continue
			}
			if _, ok := byNode[m.Node]; !ok {
				q.nodes = append(q.nodes, m.Node)
			}
			byNode[m.Node] = append(byNode[m.Node], target{m, clusterMemberEnvironmentName(run.Name, m.Name)})
		}
	}

	// Share the guest list cache and fan out once per participating node.
	// Each callback owns a disjoint set of members. Never report stale power.
	if len(q.nodes) > 0 {
		aggregateNodeRead(r, q, nil, func(ctx context.Context, node schema.ClusterNode) (clusterNodeRead, error) {
			var list schema.ListInstance
			_, err := cachedNodeGetJSON(ctx, node, "/api/v1/node/instances", clusterInstancesTTL, q.timeout, true, &list)
			if err != nil {
				return clusterNodeRead{}, err
			}
			guests := make(map[string]*schema.Instance, len(list.Items))
			for i := range list.Items {
				guests[list.Items[i].UUID] = &list.Items[i]
			}
			for _, t := range byNode[node.Name] {
				m := t.member
				guest := guests[m.Instance]
				if guest != nil && guest.Name == m.InstanceName && guest.Labels[EnvironmentLabel] == t.label {
					switch guest.State {
					case "running", "shutoff", "shutdown", "paused", "blocked", "crashed", "pm-suspended", "no-state":
						m.State = guest.State
					}
				}
			}
			return clusterNodeRead{items: len(list.Items)}, nil
		})
	}
	for i := range records {
		run := &records[i]
		if run.State != "ready" {
			continue
		}
		run.State = "unknown"
		for j, m := range run.Members {
			if m.State == "unknown" || m.State == "" {
				run.State = "unknown"
				break
			}
			if j == 0 {
				run.State = m.State
			} else if run.State != m.State {
				run.State = "mixed"
			}
		}
	}
}
