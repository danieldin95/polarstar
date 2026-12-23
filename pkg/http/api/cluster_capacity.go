package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"strings"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
)

type guestRequirements struct {
	cpu, memoryKiB, diskBytes uint64
	store                     string
}

// Per-request catalog reads shared by quota and node admission.
type creationCatalog struct {
	ctx       context.Context
	templates map[string]schema.ListTemplate
	images    map[string]schema.ListImage
	volumes   map[string]schema.Volumes
}

func newCreationCatalog(ctx context.Context) *creationCatalog {
	return &creationCatalog{
		ctx:       ctx,
		templates: make(map[string]schema.ListTemplate),
		images:    make(map[string]schema.ListImage),
		volumes:   make(map[string]schema.Volumes),
	}
}

// Resolve defaults from the selected node, never from an aggregate catalog
// where two nodes can have different templates with the same name.
func (c *creationCatalog) resolve(node schema.ClusterNode, inst schema.Instance, withDisk bool) (guestRequirements, error) {
	need := guestRequirements{store: inst.DataStore}
	if need.store == "" {
		need.store = defaultGuestStore
	}
	var tpl schema.Template
	if inst.Template != "" && (withDisk || inst.MaxCpu == 0 || inst.MaxMem == 0) {
		list, ok := c.templates[node.Name]
		if !ok {
			if node.Name == schema.LocalNodeName {
				list = localCatalogTemplates()
			} else if err := nodeRequestJSONContext(c.ctx, node, http.MethodGet, "/api/v1/node/templates", nil, &list, clusterReadTimeout); err != nil {
				return need, err
			}
			c.templates[node.Name] = list
		}
		for _, t := range list.Items {
			if t.Name == inst.Template {
				tpl = t
				break
			}
		}
		if tpl.Name == "" || (withDisk && tpl.Image == "") {
			return need, errors.New("missing template or source image")
		}
		inst.Image = tpl.Image
	}
	if inst.Template != "" || inst.Image != "" {
		applyGuestSizing(&inst, tpl)
	}
	need.cpu, need.memoryKiB = uint64(inst.MaxCpu), inst.MaxMem
	if !withDisk {
		return need, nil
	}
	if inst.Image != "" {
		list, ok := c.images[node.Name]
		if !ok {
			if node.Name == schema.LocalNodeName {
				list = localCatalogImages()
			} else if err := nodeRequestJSONContext(c.ctx, node, http.MethodGet, "/api/v1/node/images", nil, &list, clusterReadTimeout); err != nil {
				return need, err
			}
			c.images[node.Name] = list
		}
		var minimum uint64
		if tpl.MinDisk != "" {
			size, err := libstar.ParseSizeBytes(tpl.MinDisk)
			if err != nil {
				return need, err
			}
			minimum = size
		}
		for _, img := range list.Items {
			if img.Name == inst.Image {
				if inst.DataStore == "" && img.Datastore != "" {
					need.store = img.Datastore
				}
				size, err := c.sourceDisk(node, img.Datastore, img.File)
				need.diskBytes = max(size, minimum)
				return need, err
			}
		}
		return need, errors.New("missing source image")
	}
	for _, d := range inst.Disks {
		if strings.HasSuffix(d.Source, ".iso") || strings.HasSuffix(d.Source, ".ISO") || strings.HasPrefix(d.Source, "/dev") {
			continue
		}
		size := diskSizeBytes(&d)
		if d.Source != "" {
			store, file, _ := strings.Cut(d.Source, ":")
			capacity, err := c.sourceDisk(node, store, file)
			if err != nil {
				return need, err
			}
			size = max(size, capacity)
		}
		if size == 0 || size > ^uint64(0)-need.diskBytes {
			return need, errors.New("invalid disk capacity")
		}
		need.diskBytes += size
	}
	return need, nil
}

// Catalog file length is not the virtual capacity of a sparse or linked disk.
func (c *creationCatalog) sourceDisk(node schema.ClusterNode, store, file string) (uint64, error) {
	dir, base := path.Split(strings.TrimPrefix(file, "/"))
	dir = strings.TrimSuffix(dir, "/")
	if store == "" || base == "" {
		return 0, errors.New("invalid disk source")
	}
	target := "/api/v1/node/datastores/" + url.PathEscape(store) + "/volumes"
	if dir != "" {
		target += "?directory=" + url.QueryEscape(dir)
	}
	key := node.Name + target
	list, ok := c.volumes[key]
	if !ok {
		var err error
		if node.Name == schema.LocalNodeName {
			list, err = localDatastoreVolumesAt(store, dir)
		} else {
			err = nodeRequestJSONContext(c.ctx, node, http.MethodGet, target, nil, &list, clusterReadTimeout)
		}
		if err != nil {
			return 0, err
		}
		c.volumes[key] = list
	}
	for _, vol := range list.Items {
		if vol.Name == base && vol.Capacity != 0 {
			return vol.Capacity, nil
		}
	}
	return 0, errors.New("missing source disk capacity")
}

const (
	minNodeMemoryMiB = 1024
	minNodeDiskGiB   = 20
)

// Nodes registered before reservations were enforced may have unset values.
func nodeReservation(reserved schema.NodeCapacity) schema.NodeCapacity {
	reserved.MemMiB = max(reserved.MemMiB, minNodeMemoryMiB)
	reserved.DiskGiB = max(reserved.DiskGiB, minNodeDiskGiB)
	return reserved
}

func validReservation(w http.ResponseWriter, reserved schema.NodeCapacity) bool {
	if (reserved.MemMiB != 0 && reserved.MemMiB < minNodeMemoryMiB) ||
		(reserved.DiskGiB != 0 && reserved.DiskGiB < minNodeDiskGiB) ||
		reserved.MemMiB > ^uint64(0)>>20 || reserved.DiskGiB > ^uint64(0)>>30 {
		ErrorJson(w, http.StatusBadRequest, "invalid_node_reservation",
			"reserve at least 1024 MiB of memory and 20 GiB of disk within the supported size range")
		return false
	}
	return true
}

func capacitySize(bytes uint64) string {
	switch {
	case bytes >= 1<<30:
		return fmt.Sprintf("%.2f GiB", float64(bytes)/(1<<30))
	case bytes >= 1<<20:
		return fmt.Sprintf("%.2f MiB", float64(bytes)/(1<<20))
	case bytes >= 1<<10:
		return fmt.Sprintf("%.2f KiB", float64(bytes)/1024)
	default:
		return fmt.Sprintf("%d B", bytes)
	}
}

func capacityFits(w http.ResponseWriter, node, store string, available, requested, reserved uint64) bool {
	if available >= reserved && requested <= available-reserved {
		return true
	}
	resource, target := "memory", node
	if store != "" {
		resource, target = "disk", node+" / "+store
	}
	free, need, keep := capacitySize(available), capacitySize(requested), capacitySize(reserved)
	message := fmt.Sprintf("Insufficient %s on %s. Available %s, VM requires %s, reserved %s.", resource, target, free, need, keep)
	details := map[string]string{
		"code": "insufficient_" + resource, "message": message, "node": node, "datastore": store,
		"available": free, "requested": need, "reserved": keep,
	}
	if requested <= ^uint64(0)-reserved {
		details["shortfall"] = capacitySize(requested + reserved - available)
		details["message"] += " Short by " + details["shortfall"] + "."
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusConflict)
	ResponseJson(w, map[string]any{"error": details})
	return false
}

func capacityUnavailable(w http.ResponseWriter, node string, err error) bool {
	libstar.Warn("cannot verify VM capacity on %s: %v", node, err)
	var probe *probeError
	if errors.As(err, &probe) && (probe.code == "node_unavailable" || probe.code == "node_timeout" || probe.code == "node_auth") {
		writeClusterOpError(w, err)
		return false
	}
	ErrorJson(w, http.StatusServiceUnavailable, "capacity_unavailable",
		fmt.Sprintf("Cannot verify VM size or available resources on %s. Creation stopped.", node))
	return false
}

// Read the selected node directly. Aggregated facts are cached and datastore
// summaries truncate to GiB, which is too coarse for the reservation boundary.
func checkNodeCapacity(w http.ResponseWriter, ctx context.Context, node schema.ClusterNode, need guestRequirements) bool {
	reserved := nodeReservation(node.Reserved)
	if !validReservation(w, reserved) {
		return false
	}
	if need.memoryKiB > ^uint64(0)>>10 {
		ErrorJson(w, http.StatusBadRequest, "invalid_memory", "VM memory size exceeds the supported range")
		return false
	}
	var facts schema.NodeFacts
	if node.Name == schema.LocalNodeName {
		facts = collectLocalFactsUncached()
	} else if err := nodeRequestJSONContext(ctx, node, http.MethodGet, "/api/v1/node/facts?fresh=true", nil, &facts, clusterReadTimeout); err != nil {
		return capacityUnavailable(w, node.Name, err)
	}
	available := facts.Memory.AvailableMiB
	if available == 0 {
		available = facts.Memory.FreeMiB
	}
	if available > ^uint64(0)>>20 || (available == 0 && facts.Memory.TotalMiB == 0) {
		return capacityUnavailable(w, node.Name, errors.New("invalid node memory statistics"))
	}
	if !capacityFits(w, node.Name, "", available<<20, need.memoryKiB<<10, reserved.MemMiB<<20) {
		return false
	}
	var store schema.DataStore
	var err error
	if node.Name == schema.LocalNodeName {
		store, err = localDatastoreDetail(need.store)
	} else {
		err = nodeRequestJSONContext(ctx, node, http.MethodGet, "/api/v1/node/datastores/"+url.PathEscape(need.store), nil, &store, clusterReadTimeout)
	}
	if err != nil {
		return capacityUnavailable(w, node.Name, err)
	}
	if store.Capacity == 0 && store.Available == 0 {
		return capacityUnavailable(w, node.Name, errors.New("missing datastore statistics"))
	}
	return capacityFits(w, node.Name, need.store, store.Available, need.diskBytes, reserved.DiskGiB<<30)
}
