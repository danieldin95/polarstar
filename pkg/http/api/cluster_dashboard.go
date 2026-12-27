package api

import (
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/metrics"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

type dashboardMeta struct {
	CapturedAt string          `json:"capturedAt,omitempty"`
	Refreshing bool            `json:"refreshing"`
	Stale      bool            `json:"stale"`
	Partial    map[string]bool `json:"partial"`
	oldest     time.Time
}

// The oldest contributing sample determines the time shown on the page.
// Never turn a missing inventory into a valid zero or an expired sample
// into a fresh reading.
func (s dashboardSample[T]) read(meta *dashboardMeta, section string) T {
	age := time.Since(s.at)
	if s.at.IsZero() || age > dashboardMaxAge {
		meta.Partial[section] = true
		var empty T
		return empty
	}
	if s.failed || age > 2*dashboardInterval {
		meta.Stale = true
	}
	if meta.oldest.IsZero() || s.at.Before(meta.oldest) {
		meta.oldest = s.at
		meta.CapturedAt = s.at.UTC().Format(time.RFC3339)
	}
	return s.value
}

type dashboardNode struct {
	Name    string               `json:"name"`
	Status  schema.NodeStatus    `json:"status"`
	Version schema.Version       `json:"version"`
	CPU     schema.NodeCPU       `json:"cpu"`
	Memory  schema.NodeMemory    `json:"memory"`
	Storage []schema.NodeStorage `json:"storage,omitempty"`
}

type dashboardGuest struct {
	Node   string              `json:"node"`
	UUID   string              `json:"uuid"`
	Name   string              `json:"name"`
	State  string              `json:"state"`
	MaxCPU uint                `json:"maxCpu"`
	MaxMem uint64              `json:"maxMem"`
	Usage  *metrics.GuestUsage `json:"usage,omitempty"`
}

type dashboardStore struct {
	Node       string `json:"node"`
	Name       string `json:"name"`
	Capacity   uint64 `json:"capacity"`
	Allocation uint64 `json:"allocation"`
	Available  uint64 `json:"available"`
}

type dashboardExpiry struct {
	Environment string    `json:"environment"`
	Deployment  string    `json:"deployment"`
	Owner       string    `json:"owner"`
	ExpiresAt   time.Time `json:"expiresAt"`
	Level       string    `json:"level"`
}

// Match the deployment page's rolling windows. An expired deployment remains
// visible after shutdown until it is renewed or removed.
func deploymentWarning(deadline string, now time.Time) (time.Time, string) {
	if deadline == "" {
		return time.Time{}, ""
	}
	at, err := time.Parse(time.RFC3339, deadline)
	if err != nil {
		return time.Time{}, ""
	}
	switch remaining := at.Sub(now); {
	case remaining <= 0:
		return at, "expired"
	case remaining <= 48*time.Hour:
		return at, "critical"
	case remaining <= 7*24*time.Hour:
		return at, "soon"
	default:
		return at, ""
	}
}

// Count names and node coverage only after applying the caller's visibility.
// Same-name entries need not have identical content on different nodes.
type dashboardCatalogSummary struct {
	Names int `json:"names"`
	Nodes int `json:"nodes"`
}

func (summary *dashboardCatalogSummary) addNode(names []string, seen map[string]bool, visible func(string) bool) int {
	count := 0
	for _, name := range names {
		if name != "" && visible(name) {
			count++
			seen[name] = true
		}
	}
	if count > 0 {
		summary.Nodes++
		summary.Names = len(seen)
	}
	return count
}

type dashboardView struct {
	Metadata            dashboardMeta           `json:"metadata"`
	Nodes               []dashboardNode         `json:"nodes"`
	Instances           []dashboardGuest        `json:"instances"`
	Datastores          []dashboardStore        `json:"datastores"`
	Networks            int                     `json:"networks"`
	ActiveNetworks      int                     `json:"activeNetworks"`
	Templates           int                     `json:"templates"`
	Images              int                     `json:"images"`
	TemplateSummary     dashboardCatalogSummary `json:"templateSummary"`
	ImageSummary        dashboardCatalogSummary `json:"imageSummary"`
	Environments        int                     `json:"environments"`
	AttachedDeployments int                     `json:"attachedDeployments"`
	Deployments         map[string]int          `json:"deployments"`

	ExpiryWarnings     []dashboardExpiry `json:"expiryWarnings,omitempty"`
	AutomationFailures []dashboardRun    `json:"automationFailures,omitempty"`
	AutomationRunning  []dashboardRun    `json:"automationRunning,omitempty"`
}

func dashboardVisible(user schema.User, kind, node, id string) bool {
	if isManagerAdmin(user) {
		return true
	}
	owner, public, shared := clusterResourceAccess(kind, node, id, "", false)
	return clusterResourceReadable(user, owner, public, shared)
}

func (view *dashboardView) addGuests(user schema.User, node string, instances []schema.Instance, usage guestUsageList) {
	samples := make(map[string]*metrics.GuestUsage, len(usage.Items))
	for i := range usage.Items {
		item := &usage.Items[i]
		if item.UUID != "" && item.State == "running" {
			samples[item.UUID] = item
		}
	}
	for _, vm := range instances {
		if !dashboardVisible(user, clusterResourceInstance, node, vm.UUID) {
			continue
		}
		row := dashboardGuest{Node: node, UUID: vm.UUID, Name: vm.Name, State: vm.State, MaxCPU: vm.MaxCpu, MaxMem: vm.MaxMem}
		if sample := samples[vm.UUID]; vm.State == "running" && sample != nil && (sample.Name == "" || sample.Name == vm.Name) {
			copy := *sample
			if copy.At == 0 {
				copy.At = usage.At
			}
			row.Usage = &copy
		}
		view.Instances = append(view.Instances, row)
	}
}

func (view *dashboardView) addNetwork(state string) {
	view.Networks++
	if state == "active" {
		view.ActiveNetworks++
	}
}

// Dashboard serves only memory snapshots. Filter the entire inventory before
// counting, without pagination or a per-guest network request.
func (Cluster) Dashboard(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeCluster(w, r)
	if !ok {
		return
	}
	nodes := dashboardNodes()
	entries := dashboard.read(nodes, isTruthy(r.URL.Query().Get("refresh")))
	view := dashboardView{Nodes: []dashboardNode{}, Instances: []dashboardGuest{}, Datastores: []dashboardStore{}}
	meta := &view.Metadata
	meta.Partial = make(map[string]bool)
	cluster := CanReadCluster(user)
	guests := cluster || HasScope(user, service.ScopeGuestRW)
	networks := cluster || HasScope(user, service.ScopeNetworkRW)
	deployments := cluster || HasScope(user, service.ScopeEnvRW)
	catalog := cluster || HasScope(user, service.ScopeCatalogR)
	images := catalog || HasScope(user, service.ScopeImageR)
	grants := sharedParameterCatalog(user)
	templateNames, imageNames := make(map[string]bool), make(map[string]bool)
	inventory := make(map[string][]schema.Instance)
	results := make(map[dashboardMember]automationResult)
	for _, node := range nodes {
		entry := entries[node.Name]
		data := entry.data
		meta.Refreshing = meta.Refreshing || entry.pending
		skip := dashboardExcluded(node)
		visible := clusterNodePlacementVisible(user, node)
		var facts schema.NodeFacts
		if !skip && (visible || images) {
			facts = data.facts.read(meta, "facts")
		}
		if visible {
			row := dashboardNode{Name: node.Name, Status: node.Status, Version: node.Version}
			if !skip {
				row.CPU, row.Memory, row.Storage = facts.CPU, facts.Memory, facts.Storage
				if node.Name == schema.LocalNodeName {
					row.Status.LastSeenAt = facts.CollectedAt
				}
			}
			view.Nodes = append(view.Nodes, row)
		}
		if skip {
			continue
		}
		if guests || deployments {
			sample := data.instances.read(meta, "instances")
			items := sample.Items
			inventory[node.Name] = items
			if deployments && len(sample.Automation) != 0 {
				for _, vm := range items {
					if result, ok := sample.Automation[vm.UUID]; ok {
						// Identified runs are already counted by the schedule store.
						// Keep the old path for legacy nodes and truncated transcripts.
						history := sample.History[vm.UUID]
						if bootstrapStore != nil && len(history) > 0 && history[len(history)-1].Current {
							continue
						}
						results[dashboardMember{node.Name, vm.UUID, vm.Name, vm.Labels[EnvironmentLabel]}] = result
					}
				}
			}
			if guests {
				view.addGuests(user, node.Name, items, data.usage.read(meta, "usage"))
			}
		}
		if networks {
			for _, item := range data.networks.read(meta, "networks").Items {
				if dashboardVisible(user, clusterResourceNetwork, node.Name, item.Name) {
					view.addNetwork(item.State)
				}
			}
		}
		for _, item := range data.stores.read(meta, "datastores").Items {
			if dashboardVisible(user, clusterResourceDatastore, node.Name, item.Name) {
				view.Datastores = append(view.Datastores, dashboardStore{node.Name, item.Name, item.Capacity, item.Allocation, item.Available})
			}
		}
		if facts.Catalog == nil {
			if catalog {
				meta.Partial["templates"] = true
			}
			if images {
				meta.Partial["images"] = true
			}
			continue
		}
		if catalog {
			view.Templates += view.TemplateSummary.addNode(facts.Catalog.Templates, templateNames, func(name string) bool {
				owner, public, shared := clusterResourceAccess(clusterResourceTemplate, node.Name, name, "", false)
				return clusterResourceReadable(user, owner, public, shared) || grants.reads(owner, clusterResourceTemplate, name)
			})
		}
		if images {
			backing := grants.backingImages(node.Name, facts.Catalog.TemplateImages)
			view.Images += view.ImageSummary.addNode(facts.Catalog.Images, imageNames, func(name string) bool {
				owner, public, shared := clusterResourceAccess(clusterResourceImage, node.Name, name, "", false)
				return clusterResourceReadable(user, owner, public, shared) || grants.reads(owner, clusterResourceImage, name) || backing[name] == owner
			})
		}
	}
	if networks && service.SERVICE.ClusterNetworks != nil {
		for _, record := range service.SERVICE.ClusterNetworks.List() {
			item := clusterNetworkView(record)
			if clusterResourceReadable(user, item.Owner, item.Public, item.SharedTo) {
				view.addNetwork(item.State)
			}
		}
	}
	if deployments {
		view.Deployments = make(map[string]int)
		definitions := make(map[string]string)
		for _, def := range visibleDefinitions(user) {
			definitions[def.Name] = def.ID
		}
		view.Environments = len(definitions)
		runs := visibleDeployments(user)
		view.AutomationFailures, view.AutomationRunning = dashboardAutomation(user, runs, results, bootstrapStore)
		resolveDeploymentStates(r, runs, inventory)
		now := time.Now()
		for _, run := range runs {
			view.Deployments[run.State]++
			if at, level := deploymentWarning(run.ExpiresAt, now); level != "" {
				view.ExpiryWarnings = append(view.ExpiryWarnings, dashboardExpiry{
					Environment: run.Environment, Deployment: run.Name, Owner: normalizeResourceOwner(run.Owner),
					ExpiresAt: at, Level: level,
				})
			}
			if id, found := definitions[run.Environment]; found && id == run.EnvID {
				view.AttachedDeployments++
			}
		}
		slices.SortFunc(view.ExpiryWarnings, func(a, b dashboardExpiry) int {
			if order := a.ExpiresAt.Compare(b.ExpiresAt); order != 0 {
				return order
			}
			return strings.Compare(a.Deployment, b.Deployment)
		})
	}
	ResponseJson(w, view)
}
