package api

import (
	"context"
	"net/http"
	"sync"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Keep exact quantities until presentation, including fractional GiB.
type quotaUsage struct {
	VCPUs     uint64 `json:"vcpus"`
	MemoryKiB uint64 `json:"memoryKiB"`
	DiskBytes uint64 `json:"diskBytes"`
}

type quotaView struct {
	Name  string           `json:"name"`
	Quota schema.UserQuota `json:"quota"`
	Usage *quotaUsage      `json:"usage"` // null when any part cannot be verified
}

func (v *quotaView) measure(ctx context.Context, inventory *quotaInventory) {
	// Do not enforce limits here. An administrator may have lowered them
	// below current usage, and unlimited accounts need their totals too.
	q := &quotaCheck{creationCatalog: newCreationCatalog(ctx), report: true}
	if err := q.owned(v.Name, inventory); err != nil {
		if ctx.Err() == nil {
			libstar.Warn("quota usage for %s: %v", v.Name, err)
		}
		return
	}
	usage := q.quotaUsage
	v.Usage = &usage
}

// MyQuota has no username selector. Resource-scoped sessions can read their
// own totals without gaining access to the user directory.
func (Cluster) MyQuota(w http.ResponseWriter, r *http.Request) {
	prepareClusterRequest(w, r)
	user, ok := GetUser(r)
	if !ok || user.Name == "" {
		ErrorJson(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	view := quotaView{Name: user.Name, Quota: userQuota(user.Name)}
	view.measure(r.Context(), quotaInventoryFor(user.Name))
	ResponseJson(w, view)
}

// UserQuotas is separate from the user list so node latency never blocks
// account management. A failed read only hides the affected account's totals.
func (Cluster) UserQuotas(w http.ResponseWriter, r *http.Request) {
	prepareClusterRequest(w, r)
	if !userTokenAdmin(w, r) {
		return
	}
	inventory := quotaInventoryFor("")
	items := make([]quotaView, 0)
	for user := range service.Manager.Users.List() {
		items = append(items, quotaView{Name: user.Name, Quota: user.Quota})
	}
	// Bound concurrent calls to the federation regardless of account count.
	var wg sync.WaitGroup
	workers := min(4, len(items))
	for i := range workers {
		wg.Go(func() {
			for j := i; j < len(items) && r.Context().Err() == nil; j += workers {
				items[j].measure(r.Context(), inventory)
			}
		})
	}
	wg.Wait()
	ResponseJson(w, map[string]any{"items": items})
}
