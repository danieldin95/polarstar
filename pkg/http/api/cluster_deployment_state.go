package api

import (
	"context"
	"net/http"

	"github.com/danieldin95/lightstar/pkg/schema"
)

// Only update response copies. Power changes must not alter the provisioning
// ledger used to authorize guest operations, deletion and retries.
func refreshDeploymentStates(r *http.Request, records []schema.ClusterEnvironmentRecord) {
	resolveDeploymentStates(r, records, nil)
}

// The dashboard passes its own inventory. Other callers still require live power states.
func resolveDeploymentStates(r *http.Request, records []schema.ClusterEnvironmentRecord, inventory map[string][]schema.Instance) {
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

	apply := func(name string, instances []schema.Instance) {
		guests := make(map[string]*schema.Instance, len(instances))
		for i := range instances {
			guests[instances[i].UUID] = &instances[i]
		}
		for _, t := range byNode[name] {
			m := t.member
			guest := guests[m.Instance]
			if guest != nil && guest.Name == m.InstanceName && guest.Labels[EnvironmentLabel] == t.label {
				switch guest.State {
				case "running", "shutoff", "shutdown", "paused", "blocked", "crashed", "pm-suspended", "no-state":
					m.State = guest.State
				}
			}
		}
	}
	if inventory != nil {
		for name := range byNode {
			apply(name, inventory[name])
		}
	} else if len(q.nodes) > 0 {
		aggregateNodeRead(r, q, nil, func(ctx context.Context, node schema.ClusterNode) (clusterNodeRead, error) {
			var list schema.ListInstance
			_, err := cachedNodeGetJSON(ctx, node, "/api/v1/node/instances", clusterInstancesTTL, q.timeout, true, &list)
			if err != nil {
				return clusterNodeRead{}, err
			}
			apply(node.Name, list.Items)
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
