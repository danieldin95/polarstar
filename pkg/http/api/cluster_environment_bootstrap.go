package api

import (
	"context"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/bootstrap"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// The ledger tracks provisioning and owns the resources needed for logs,
// reruns and deletion. Derive readiness on the response copies only, so a
// guest-side failure never triggers provisioning rollback or create retry.
func enrichEnvironmentBootstrap(ctx context.Context, items []schema.ClusterEnvironment, timeout time.Duration, includeIP bool) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	// Bound fan-out across the whole visible page, including multi-node ENVs.
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for i := range items {
		env := &items[i]
		if !env.Managed || (env.State != "ready" && env.State != "degraded" && env.State != "creating") {
			continue
		}
		for j := range env.Members {
			member := &env.Members[j]
			if member.State != "ready" {
				continue
			}
			if env.State == "creating" {
				member.State = "bootstrapping"
				member.Bootstrap = &bootstrap.Status{State: "pending"}
				continue
			}
			member.Bootstrap = &bootstrap.Status{State: "unknown"}
			if ctx.Err() != nil {
				continue
			}
			sem <- struct{}{}
			wg.Go(func() {
				defer func() { <-sem }()
				target, err := verifyEnvironmentGuest(ctx, env.Owner, env.Name, *member, true)
				if err != nil {
					return
				}
				status := target.guest.Bootstrap
				if status == nil {
					// Older nodes ignore ?view=bootstrap. Use the same verified
					// transcript as the log endpoint during rolling upgrades.
					parsed, _, _, err := readEnvironmentBootstrap(ctx, target)
					if err != nil {
						return
					}
					status = &parsed
				}
				member.Bootstrap = status
				if includeIP && member.IP == "" && len(member.IPs) == 0 {
					member.IP = target.liveIP(ctx)
				}
			})
		}
	}
	wg.Wait()
	for i := range items {
		env := &items[i]
		if env.Managed && (env.State == "ready" || env.State == "degraded") {
			aggregateEnvironmentBootstrap(env)
		}
	}
}

// Report the first blocking member at the highest severity. A missing or
// unreadable status can never turn a provisioned guest into a ready one.
func aggregateEnvironmentBootstrap(env *schema.ClusterEnvironment) {
	priority := map[string]int{"done": 1, "pending": 2, "running": 3, "unknown": 4, "failed": 5}
	for i := range env.Members {
		m := &env.Members[i]
		if m.State != "ready" {
			if env.State == "ready" {
				env.State = "degraded"
			}
			continue
		}
		s := m.Bootstrap
		switch {
		case s == nil || priority[s.State] == 0:
			m.Bootstrap = &bootstrap.Status{State: "unknown"}
		case s.ExitCode != 0:
			s.State = "failed"
		case s.State == "done" && s.Stage != "post-create" &&
			(s.Stage != "clone" || env.Project.PostCreate != "" || env.Project.Auto != nil):
			s.State = "unknown"
		}
		m.State = environmentBootstrapState(m.Bootstrap.State)
		if env.Bootstrap == nil || priority[m.Bootstrap.State] > priority[env.Bootstrap.State] {
			env.Bootstrap = m.Bootstrap
		}
	}
	if env.State == "ready" {
		if env.Bootstrap == nil {
			env.Bootstrap = &bootstrap.Status{State: "unknown"}
		}
		env.State = environmentBootstrapState(env.Bootstrap.State)
	}
}

func environmentBootstrapState(state string) string {
	switch state {
	case "done":
		return "ready"
	case "failed":
		return "bootstrap_failed"
	case "pending", "running":
		return "bootstrapping"
	default:
		return "bootstrap_unknown"
	}
}
