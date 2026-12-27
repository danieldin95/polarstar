package api

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

const (
	dashboardInterval = 15 * time.Second
	dashboardMaxAge   = time.Minute
)

// Cache only node data. Account visibility is resolved when serving each
// request, including for snapshots collected before a sharing change.
type dashboardSample[T any] struct {
	value  T
	at     time.Time
	failed bool
}

type dashboardSnapshot struct {
	instances dashboardSample[dashboardInventory]
	usage     dashboardSample[guestUsageList]
	facts     dashboardSample[schema.NodeFacts]
	networks  dashboardSample[schema.ListNetwork]
	stores    dashboardSample[schema.ListDataStore]
}

type dashboardEntry struct {
	url, nodeID, created string
	started              time.Time
	pending              bool
	data                 dashboardSnapshot
	history              *nodeHistoryCache
}

type dashboardCache struct {
	mu      sync.Mutex
	entries map[string]*dashboardEntry
	slots   chan struct{}
}

func newDashboardCache() *dashboardCache {
	return &dashboardCache{entries: make(map[string]*dashboardEntry), slots: make(chan struct{}, 8)}
}

var dashboard = newDashboardCache()

func dashboardNodes() []schema.ClusterNode {
	nodes := service.SERVICE.Cluster.List()
	if localNodeEnabled {
		// localNodeView collects facts synchronously, including libvirt reads.
		nodes = append([]schema.ClusterNode{{
			Name: schema.LocalNodeName, Version: schema.NewVersion(),
			Status: schema.NodeStatus{State: schema.NodeStateReady},
		}}, nodes...)
	}
	return nodes
}

// StartDashboardCache warms the monitoring page even before the first login.
func StartDashboardCache() {
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			entries := dashboard.read(dashboardNodes(), false)
			if bootstrapStore != nil {
				now := time.Now()
				samples := consoleSamples(clusterEnvironmentStore().List(""), entries, now)
				if err := bootstrapStore.SyncConsole(samples, now); err != nil {
					libstar.Warn("bootstrap console history: %v", err)
				}
			}
			<-ticker.C
		}
	}()
}

func (c *dashboardCache) invalidate(name string) {
	c.mu.Lock()
	delete(c.entries, name)
	c.mu.Unlock()
}

// Disabled and legacy nodes are excluded from totals. Unreachable and
// quarantined nodes count as missing samples and make totals incomplete.
func dashboardExcluded(node schema.ClusterNode) bool {
	return node.Disabled || node.AuthType == schema.NodeAuthLegacyBasic ||
		node.Status.State == schema.NodeStateDisabled || node.Status.State == schema.NodeStateLegacy
}

func (c *dashboardCache) entryLocked(node schema.ClusterNode) *dashboardEntry {
	entry := c.entries[node.Name]
	if entry == nil || entry.url != node.URL || entry.nodeID != node.NodeID || entry.created != node.CreatedAt {
		entry = &dashboardEntry{url: node.URL, nodeID: node.NodeID, created: node.CreatedAt, history: new(nodeHistoryCache)}
		c.entries[node.Name] = entry
	}
	return entry
}

// read copies immutable snapshots without waiting for queued or in-flight
// node calls. Each node publishes independently, so a slow node cannot hold
// back updates from other nodes.
func (c *dashboardCache) read(nodes []schema.ClusterNode, force bool) map[string]dashboardEntry {
	c.mu.Lock()
	defer c.mu.Unlock()
	current := make(map[string]dashboardEntry, len(nodes))
	for _, node := range nodes {
		if dashboardExcluded(node) || node.Status.Quarantined ||
			node.Status.State == schema.NodeStateQuarantined || node.Status.State == schema.NodeStateUnreachable {
			continue
		}
		entry := c.entryLocked(node)
		age := time.Since(entry.started)
		if !entry.pending && (age >= dashboardInterval || force && age >= 2*time.Second) {
			entry.pending = true
			go c.collect(node, entry)
		}
		current[node.Name] = *entry
	}
	for name := range c.entries {
		if _, ok := current[name]; !ok {
			delete(c.entries, name)
		}
	}
	return current
}

func (c *dashboardCache) collect(node schema.ClusterNode, entry *dashboardEntry) {
	c.slots <- struct{}{}
	defer func() { <-c.slots }()
	c.mu.Lock()
	if c.entries[node.Name] != entry {
		c.mu.Unlock()
		return
	}
	entry.started = time.Now()
	data := entry.data
	c.mu.Unlock()

	if node.Name == schema.LocalNodeName {
		now := time.Now()
		data.instances = dashboardSample[dashboardInventory]{value: collectDashboardInventory(collectLocalInstances()), at: now}
		at, items := guestUsageSnapshot()
		data.usage = dashboardSample[guestUsageList]{value: guestUsageList{At: at, Items: items}, at: now}
		data.facts = dashboardSample[schema.NodeFacts]{value: collectLocalFactsWithOptions("catalog", false), at: now}
		data.networks.update(localNetworkList())
		data.stores.update(localDatastoreList())
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		data.instances.fetch(ctx, node, "/api/v1/node/instances?view=dashboard")
		// The existing node sampler supplies all guests in one read.
		data.usage.fetch(ctx, node, "/api/instance/usage")
		data.facts.fetch(ctx, node, "/api/v1/node/facts?include=catalog")
		data.networks.fetch(ctx, node, "/api/v1/node/networks")
		data.stores.fetch(ctx, node, "/api/v1/node/datastores")
		// Older nodes may omit the optional catalog block.
		if !data.facts.failed && data.facts.value.Catalog == nil {
			var templates schema.ListTemplate
			var images schema.ListImage
			if nodeRequestJSONContext(ctx, node, http.MethodGet, "/api/v1/node/templates", nil, &templates, clusterReadTimeout) == nil &&
				nodeRequestJSONContext(ctx, node, http.MethodGet, "/api/v1/node/images", nil, &images, clusterReadTimeout) == nil {
				catalog := &schema.NodeCatalog{TemplateImages: make(map[string]string)}
				for _, item := range templates.Items {
					catalog.Templates = append(catalog.Templates, item.Name)
					catalog.TemplateImages[item.Name] = item.Image
				}
				for _, item := range images.Items {
					catalog.Images = append(catalog.Images, item.Name)
				}
				data.facts.value.Catalog = catalog
			}
		}
	}

	c.mu.Lock()
	// Invalidation detaches the entry. Never resurrect a replaced node.
	if c.entries[node.Name] == entry {
		entry.data = data
		entry.pending = false
	}
	c.mu.Unlock()
}

func (s *dashboardSample[T]) fetch(ctx context.Context, node schema.ClusterNode, path string) {
	var value T
	err := nodeRequestJSONContext(ctx, node, http.MethodGet, path, nil, &value, clusterReadTimeout)
	s.update(value, err)
}

func (s *dashboardSample[T]) update(value T, err error) {
	if err == nil {
		*s = dashboardSample[T]{value: value, at: time.Now()}
		return
	}
	s.failed = true
	if asProbeError(err).code == "node_auth" || time.Since(s.at) > dashboardMaxAge {
		var empty T
		s.value, s.at = empty, time.Time{}
	}
}
