package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Serialize admission through the owner-ledger write or the durable creating
// record. Other accounts and users with no limits do not contend.
var quotaOps operationSet[string]

type quotaCheck struct {
	*creationCatalog
	limit  schema.UserQuota
	report bool // Include unlimited resources and continue past configured limits.
	quotaUsage
}

type quotaExceeded string

func (e quotaExceeded) Error() string { return string(e) + " quota exceeded" }

func userQuota(owner string) schema.UserQuota {
	if owner == "" || service.Manager.Users == nil {
		return schema.UserQuota{}
	}
	user, _ := service.Manager.Users.Get(owner)
	return user.Quota
}

// The caller must hold the returned reservation until its change is visible.
func admitQuota(w http.ResponseWriter, r *http.Request, owner string, change func(*quotaCheck) error) (func(), bool) {
	limit := userQuota(owner)
	if limit == (schema.UserQuota{}) {
		return func() {}, true
	}
	if !quotaOps.begin(w, owner) {
		return nil, false
	}
	release := func() { quotaOps.release(owner) }
	q := &quotaCheck{
		creationCatalog: newCreationCatalog(r.Context()),
		limit:           limit,
	}
	err := change(q)
	if err == nil {
		err = q.owned(owner, quotaInventoryFor(owner))
	}
	if err != nil {
		release()
		var exceeded quotaExceeded
		if errors.As(err, &exceeded) {
			ErrorJson(w, http.StatusConflict, "quota_exceeded", err.Error())
		} else {
			libstar.Warn("quota check for %s: %v", owner, err)
			ErrorJson(w, http.StatusServiceUnavailable, "quota_unavailable", "cannot verify resource usage for this account")
		}
		return nil, false
	}
	return release, true
}

// Check before adding so even an oversized API request cannot wrap the sum.
func (q *quotaCheck) compute(cpu, memoryKiB uint64) error {
	if q.report || q.limit.VCPUs != 0 {
		if cpu == 0 {
			return errors.New("missing vCPU count")
		}
		if q.limit.VCPUs != 0 && cpu > uint64(q.limit.VCPUs)-q.VCPUs {
			return quotaExceeded(fmt.Sprintf("vCPU (%d)", q.limit.VCPUs))
		}
		if cpu > ^uint64(0)-q.VCPUs {
			return errors.New("vCPU usage overflow")
		}
		q.VCPUs += cpu
	}
	if q.report || q.limit.MemoryGiB != 0 {
		if memoryKiB == 0 {
			return errors.New("missing memory size")
		}
		if q.limit.MemoryGiB != 0 && memoryKiB > (uint64(q.limit.MemoryGiB)<<20)-q.MemoryKiB {
			return quotaExceeded(fmt.Sprintf("memory (%d GiB)", q.limit.MemoryGiB))
		}
		if memoryKiB > ^uint64(0)-q.MemoryKiB {
			return errors.New("memory usage overflow")
		}
		q.MemoryKiB += memoryKiB
	}
	return nil
}

func (q *quotaCheck) disk(size uint64) error {
	if !q.report && q.limit.DiskGiB == 0 {
		return nil
	}
	if size == 0 {
		return errors.New("missing disk capacity")
	}
	if q.limit.DiskGiB != 0 && size > (uint64(q.limit.DiskGiB)<<30)-q.DiskBytes {
		return quotaExceeded(fmt.Sprintf("disk (%d GiB)", q.limit.DiskGiB))
	}
	if size > ^uint64(0)-q.DiskBytes {
		return errors.New("disk usage overflow")
	}
	q.DiskBytes += size
	return nil
}

func (q *quotaCheck) instance(inst schema.Instance) error {
	if err := q.compute(uint64(inst.MaxCpu), inst.MaxMem); err != nil {
		return err
	}
	for _, disk := range inst.Disks {
		if disk.Kind == "cdrom" {
			continue
		}
		if err := q.disk(disk.Volume.Capacity); err != nil {
			return err
		}
	}
	return nil
}

func quotaNode(name string) (schema.ClusterNode, error) {
	if name == schema.LocalNodeName && localNodeEnabled {
		return schema.ClusterNode{Name: name}, nil
	}
	node, err := remoteTargetNode(name, http.MethodGet)
	if err != nil {
		return schema.ClusterNode{}, errors.New(err.message)
	}
	return node, nil
}

// Take one ownership snapshot for the whole Users table. A single-account
// request only needs the deployments of that owner.
type quotaInventory struct {
	assigned map[managedResource]string
	guests   map[string][]managedResource
	pending  map[string][]schema.ClusterEnvironmentMember
}

func quotaInventoryFor(owner string) *quotaInventory {
	store := clusterOwnerStore()
	if store == nil {
		return nil
	}
	inventory := &quotaInventory{
		guests:  make(map[string][]managedResource),
		pending: make(map[string][]schema.ClusterEnvironmentMember),
	}
	// Read deployments first. Workers publish each UUID to the ledger before
	// marking a deployment ready. A pending member must never fall between reads.
	var deployments []schema.ClusterEnvironmentRecord
	if service.SERVICE.ClusterEnvs != nil {
		deployments = service.SERVICE.ClusterEnvs.List(owner)
	}
	guests := make(map[managedResource]string)
	for _, rec := range store.List() {
		if rec.Kind == "" || rec.Kind == clusterResourceInstance {
			guests[managedResource{clusterResourceInstance, rec.Node, rec.UUID}] = rec.Owner
		}
	}
	for _, dep := range deployments {
		for _, m := range dep.Members {
			if m.State == "failed" || m.State == "deleted" {
				continue
			}
			if m.Instance != "" {
				key := managedResource{clusterResourceInstance, m.Node, m.Instance}
				if _, assigned := guests[key]; !assigned && (m.State == "ready" || dep.State == "partial") {
					guests[key] = dep.Owner
				}
			} else if dep.State == "creating" || m.State == "unknown" {
				inventory.pending[dep.Owner] = append(inventory.pending[dep.Owner], m)
			}
		}
	}
	inventory.assigned = guests
	for key, assigned := range guests {
		inventory.guests[assigned] = append(inventory.guests[assigned], key)
	}
	return inventory
}

type quotaNodeInventory struct {
	ids   map[string]bool
	fresh bool
}

// Older nodes ignore view=ids and return full instances. Use only the UUIDs,
// and never take a missing, malformed or truncated list as proof of deletion.
func quotaGuestIDs(ctx context.Context, node schema.ClusterNode) (*quotaNodeInventory, error) {
	var list nodeInstanceIDs
	var err error
	if node.Name == schema.LocalNodeName {
		list, err = localInstanceIDs()
	} else {
		err = nodeRequestJSONContext(ctx, node, http.MethodGet, "/api/v1/node/instances?view=ids", nil, &list, clusterReadTimeout)
	}
	if err != nil {
		return nil, err
	}
	if list.Items == nil || list.Metadata.Offset != 0 || (list.Metadata.Total != 0 && list.Metadata.Total != len(list.Items)) ||
		(list.Metadata.Size != 0 && list.Metadata.Size != len(list.Items)) {
		return nil, errors.New("incomplete guest inventory")
	}
	ids := make(map[string]bool, len(list.Items))
	for _, inst := range list.Items {
		if inst.UUID == "" {
			return nil, errors.New("missing guest UUID")
		}
		ids[inst.UUID] = true
	}
	return &quotaNodeInventory{ids: ids, fresh: list.Fresh}, nil
}

func (q *quotaCheck) owned(owner string, inventory *quotaInventory) error {
	if inventory == nil {
		return errClusterOwnerStore
	}
	for _, m := range inventory.pending[owner] {
		if err := q.member(m); err != nil {
			return err
		}
	}
	guests := inventory.guests[owner]
	live := make(map[string]*quotaNodeInventory)
	// Only the default account also owns unassigned guests.
	if owner == schema.DefaultOwner {
		if service.SERVICE.Cluster == nil {
			return errors.New("missing cluster registry")
		}
		nodes := service.SERVICE.Cluster.List()
		if localNodeEnabled {
			nodes = append(nodes, schema.ClusterNode{Name: schema.LocalNodeName})
		}
		for _, node := range nodes {
			snapshot, err := quotaGuestIDs(q.ctx, node)
			if err != nil {
				return err
			}
			live[node.Name] = snapshot
			for id := range snapshot.ids {
				key := managedResource{clusterResourceInstance, node.Name, id}
				if _, assigned := inventory.assigned[key]; assigned {
					continue
				}
				if clusterResourceOwner(key.kind, key.node, key.id, "") == owner {
					guests = append(guests, key)
				}
			}
		}
	}
	for _, key := range guests {
		if err := q.ctx.Err(); err != nil {
			return err
		}
		node, err := quotaNode(key.node)
		if err != nil {
			return err
		}
		// A complete, uncached list can rule out every stale record on this
		// node. Older nodes can only corroborate an individual lookup miss.
		snapshot := live[key.node]
		if snapshot != nil && snapshot.fresh && !snapshot.ids[key.id] {
			continue
		}
		inst, err := readNodeInstance(q.ctx, node, key.id, clusterReadTimeout)
		if err != nil {
			var missing *nodeNotFoundError
			if !errors.As(err, &missing) {
				return err
			}
			if snapshot == nil {
				var listErr error
				snapshot, listErr = quotaGuestIDs(q.ctx, node)
				if listErr != nil {
					return listErr
				}
				live[key.node] = snapshot
			}
			if snapshot.ids[key.id] {
				return err
			}
			continue
		}
		if inst.UUID != key.id {
			return errors.New("unexpected guest UUID")
		}
		if err := q.instance(inst); err != nil {
			return err
		}
	}
	return nil
}

func (q *quotaCheck) member(m schema.ClusterEnvironmentMember) error {
	node, err := quotaNode(m.Node)
	if err != nil {
		return err
	}
	inst := schema.Instance{Template: m.Template, Image: m.Image}
	// The node uses template sizing when present. Only image-based members
	// read the environment CPU and MiB overrides.
	if m.Template == "" {
		inst.MaxCpu = m.Resources.Cpu
		if uint64(m.Resources.Mem) > ^uint64(0)>>10 {
			return errors.New("invalid memory size")
		}
		inst.MaxMem = uint64(m.Resources.Mem) << 10
	}
	need, err := q.resolve(node, inst, q.report || q.limit.DiskGiB > 0)
	if err != nil {
		return err
	}
	if err := q.charge(need); err != nil {
		return err
	}
	for _, d := range m.DataDisks {
		if err := q.disk(uint64(d.SizeGiB) << 30); err != nil {
			return err
		}
	}
	return nil
}

func admitMembers(w http.ResponseWriter, r *http.Request, owner string, members []schema.ClusterEnvironmentMember) (func(), bool) {
	return admitQuota(w, r, owner, func(q *quotaCheck) error {
		for _, m := range members {
			if err := q.member(m); err != nil {
				return err
			}
		}
		return nil
	})
}

func (q *quotaCheck) charge(need guestRequirements) error {
	if err := q.compute(need.cpu, need.memoryKiB); err != nil {
		return err
	}
	if need.diskBytes > 0 {
		return q.disk(need.diskBytes)
	}
	return nil
}
