package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"

	"time"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/danieldin95/lightstar/pkg/task"
)

// Cluster environments are manager-owned records. The
// node remains the source of truth for the guest; the manager stores the
// cluster metadata, the ct- task and the member placement.
const clusterEnvironmentCreateTimeout = 15 * time.Minute

func clusterEnvironmentStore() *service.ClusterEnvironments {
	if service.SERVICE.ClusterEnvs == nil {
		service.SERVICE.ClusterEnvs = &service.ClusterEnvironments{
			Items: make(map[string]*schema.ClusterEnvironmentRecord),
		}
	}
	return service.SERVICE.ClusterEnvs
}

// CreateClusterEnvironment creates one managed environment asynchronously. The
// node-side worker runs the git preflight and guest creation; the manager only
// owns placement, the cluster record and the ct- task.
func (Cluster) CreateClusterEnvironment(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	req := schema.ClusterEnvironmentCreate{}
	if err := GetData(r, &req); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
		return
	}
	Cluster{}.createClusterEnvironment(w, r, user, req)
}

func (Cluster) createClusterEnvironment(w http.ResponseWriter, r *http.Request, user schema.User,
	req schema.ClusterEnvironmentCreate) {
	Cluster{}.createClusterDeployment(w, r, user, req, schema.ClusterEnvironmentDefinition{}, nil, false, "")
}

func (Cluster) createClusterDeployment(w http.ResponseWriter, r *http.Request, user schema.User,
	req schema.ClusterEnvironmentCreate, definition schema.ClusterEnvironmentDefinition,
	source *schema.EnvironmentDeploymentSource, public bool, sharedTo string) {
	name := strings.TrimSpace(req.Name)
	if !deploymentOps.begin(w, name) {
		return
	}
	started := false
	defer func() {
		if !started {
			deploymentOps.release(name)
		}
	}()
	if len(req.Networks) > 0 {
		clusterVNIReservation.Lock()
		defer clusterVNIReservation.Unlock()
	}
	record, status, code, err := prepareClusterEnvironment(req, user)
	if err != nil {
		ErrorJson(w, status, code, err.Error())
		return
	}
	// Resolve repositories and placement outside the parameter reservation.
	// Recheck the authorized snapshot just before admitting the deployment.
	if definition.Name != "" {
		if !parameterOps.try(definition.Name) {
			if record.SharedNetwork != "" {
				_ = releaseClusterEnvironmentIPs(record)
			}
			ErrorJson(w, http.StatusConflict, "resource_busy", "parameters are being changed")
			return
		}
		defer parameterOps.release(definition.Name)
		current, ok := clusterEnvironmentDefinitionStore().Get(definition.Name)
		if !ok || current.ID != definition.ID || current.Version != definition.Version {
			if record.SharedNetwork != "" {
				_ = releaseClusterEnvironmentIPs(record)
			}
			versionConflict(w, service.ErrVersionConflict)
			return
		}
	}
	record.Environment = definition.Name
	record.EnvID = definition.ID
	record.EnvRevision = definition.Revision
	record.Source = source
	record.Public, record.SharedTo = public, sharedTo
	release, ok := admitMembers(w, r, record.Owner, record.Members)
	if !ok {
		if record.SharedNetwork != "" {
			_ = releaseClusterEnvironmentIPs(record)
		}
		return
	}
	defer release()
	created := task.CreatePrefix("ct-", "cluster.environment.create", user.Name)
	task.Update(created.Id, func(item *task.Task) { item.Target = record.Name })
	record.TaskID = created.Id
	if err := clusterEnvironmentStore().Add(record); err != nil {
		if record.SharedNetwork != "" {
			_ = releaseClusterEnvironmentIPs(record)
		}
		task.Update(created.Id, func(item *task.Task) {
			item.State, item.Error = task.StateFailed, err.Error()
		})
		_ = task.Delete(created.Id)
		if errors.Is(err, service.ErrVNIConflict) || errors.Is(err, service.ErrVNIExhausted) {
			code := "vni_conflict"
			if errors.Is(err, service.ErrVNIExhausted) {
				code = "vni_exhausted"
			}
			ErrorJson(w, http.StatusConflict, code, err.Error())
			return
		}
		if errors.Is(err, os.ErrExist) {
			ErrorJson(w, http.StatusConflict, "already_exists",
				"cluster environment "+record.Name+" already exists")
			return
		}
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	started = true
	go runClusterEnvironmentCreate(created.Id, record.Name, user.Name)
	w.WriteHeader(http.StatusAccepted)
	ResponseJson(w, map[string]interface{}{
		"taskId": created.Id,
		"name":   record.Name,
		"state":  task.StatePending,
	})
}

// clusterMemberEnvironmentName maps a logical member to the single-VM
// environment name on the node. A legacy single member named after its
// environment keeps the environment name; all other members are suffixed.
func clusterMemberEnvironmentName(environment, member string) string {
	environment = strings.TrimSpace(environment)
	member = strings.TrimSpace(member)
	if member == "" || member == environment {
		return environment
	}
	return environment + "-" + member
}

// validateClusterEnvironmentNode enforces that a node can host automation
// environments. The manager keeps the catalog checks best-effort because the
// node reports the precise missing-template/image error.
func validateClusterEnvironmentNode(name string) (schema.ClusterNode, int, string, error) {
	node, ok := service.SERVICE.Cluster.Get(name)
	if !ok {
		return schema.ClusterNode{}, http.StatusNotFound, "node_not_found",
			fmt.Errorf("node %q not found", name)
	}
	if node.Disabled || node.Status.Drain || node.Status.State == schema.NodeStateDraining || node.Status.Quarantined || node.Status.Maintenance ||
		node.Status.State == schema.NodeStateQuarantined ||
		node.Status.State == schema.NodeStateMaintenance ||
		node.Status.State == schema.NodeStateUnreachable {
		return schema.ClusterNode{}, http.StatusConflict, "node_not_placeable",
			fmt.Errorf("node %q is disabled, draining, quarantined, in maintenance or unreachable", name)
	}
	if node.AuthType == schema.NodeAuthLegacyBasic || node.Status.State == schema.NodeStateLegacy {
		return schema.ClusterNode{}, http.StatusConflict, "node_not_placeable",
			fmt.Errorf("node %q is legacy and cannot host automation environments", name)
	}
	return node, 0, "", nil
}

func clusterCatalogAllowed(user schema.User, kind, node, name string) bool {
	owner, public, sharedTo := clusterResourceAccess(kind, node, strings.TrimSpace(name), "", false)
	// Only a deploy key can be used through a direct share. The node still
	// checks its type. Template and image shares remain read-only.
	return clusterResourceVisibleWithPublic(user, owner, public) ||
		(kind == clusterResourceSecret && sharedWith(user, sharedTo))
}

func checkDeploymentKeys(user schema.User, node string, project schema.EnvironmentProject) error {
	refs := []string{project.Auth.SecretRef}
	if project.Auto != nil {
		refs = append(refs, project.Auto.Auth.SecretRef)
	}
	for _, ref := range refs {
		key := strings.TrimSpace(ref)
		if key != "" && !clusterCatalogAllowed(user, clusterResourceSecret, node, key) {
			return fmt.Errorf("secret %q not found", key)
		}
	}
	return nil
}

// A retry or bootstrap can deliver the current private key to an existing
// guest. Recheck the deployment owner's grants even when an admin starts it.
func checkStoredDeploymentKeys(record schema.ClusterEnvironmentRecord, node string) error {
	owner := normalizeResourceOwner(record.Owner)
	user, ok := service.Manager.Users.Get(owner)
	if !ok {
		user = schema.User{Name: owner}
	}
	return checkDeploymentKeys(user, node, record.Spec.Project)
}

// prepareClusterEnvironment validates the single or multi-member form. Every
// member is a single-VM node environment. Without an explicit shared network
// the original single-node placement rules still apply.
func prepareClusterEnvironment(req schema.ClusterEnvironmentCreate, user schema.User) (schema.ClusterEnvironmentRecord, int, string, error) {
	req.Name = strings.TrimSpace(req.Name)
	if !service.ValidCatalogName(req.Name) {
		return schema.ClusterEnvironmentRecord{}, http.StatusBadRequest, "invalid_name",
			fmt.Errorf("a valid environment name is required")
	}
	if _, exists := clusterEnvironmentStore().Get(req.Name); exists {
		return schema.ClusterEnvironmentRecord{}, http.StatusConflict, "already_exists",
			fmt.Errorf("cluster environment %s already exists", req.Name)
	}
	topTemplate := strings.TrimSpace(req.Template)
	topImage := strings.TrimSpace(req.Image)
	topClone := strings.TrimSpace(req.Clone)
	if topClone == "" {
		topClone = "linked"
	}
	if topClone != "linked" && topClone != "full" {
		return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_clone",
			fmt.Errorf("clone must be linked or full")
	}
	if strings.TrimSpace(req.Project.Url) == "" {
		return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_project",
			fmt.Errorf("project.url is required")
	}
	req.ExecutionTimeout = strings.TrimSpace(req.ExecutionTimeout)
	if _, err := schema.ParseExecutionTimeout(req.ExecutionTimeout); err != nil {
		return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_execution_timeout", err
	}
	expiresAt, err := schema.ResolveEnvironmentExpiry(time.Now(), req.TTL, req.ExpiresAt)
	if err != nil {
		return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_ttl", err
	}

	if err := schema.ValidateEnvironmentDataDisks(req.DataDisks); err != nil {
		return schema.ClusterEnvironmentRecord{}, 422, "invalid_data_disks", err
	}
	members := append([]schema.ClusterEnvironmentMember(nil), req.Members...)
	if len(members) == 0 {
		members = []schema.ClusterEnvironmentMember{{Name: req.Name, Labels: req.Labels}}
	} else if len(req.Labels) != 0 {
		return schema.ClusterEnvironmentRecord{}, 422, "invalid_labels", errors.New("use members[].labels when specifying members")
	}
	if len(members) == 1 && strings.TrimSpace(members[0].Name) == "" {
		members[0].Name = req.Name
	}
	seen := make(map[string]bool, len(members))
	explicitNode := strings.TrimSpace(req.Node)
	for index := range members {
		member := &members[index]
		member.Name = strings.TrimSpace(member.Name)
		if member.Name == "" {
			return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_member",
				fmt.Errorf("instance %d requires a name", index)
		}
		if !service.ValidCatalogName(member.Name) {
			return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_member",
				fmt.Errorf("instance %q is not a valid name", member.Name)
		}
		if seen[member.Name] {
			return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_member",
				fmt.Errorf("duplicate instance %q", member.Name)
		}
		seen[member.Name] = true
		labels, labelErr := environmentLabels(member.Labels, len(members))
		if labelErr != nil {
			return schema.ClusterEnvironmentRecord{}, 422, "invalid_labels", fmt.Errorf("instance %q: %w", member.Name, labelErr)
		}
		member.Labels = labels
		if !service.ValidCatalogName(clusterMemberEnvironmentName(req.Name, member.Name)) {
			return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_member",
				fmt.Errorf("instance %q produces an invalid environment name", member.Name)
		}
		member.Node = strings.TrimSpace(member.Node)
		member.IP = ""
		if member.Node != "" && len(req.Networks) == 0 && explicitNode == "" {
			explicitNode = member.Node
		}
		// A member may override template/image/clone/resources; otherwise it
		// inherits the environment defaults. Template wins over a derived image.
		memberTemplate := strings.TrimSpace(member.Template)
		memberImage := strings.TrimSpace(member.Image)
		if memberTemplate == "" && memberImage == "" {
			memberTemplate, memberImage = topTemplate, topImage
		}
		memberClone := strings.TrimSpace(member.Clone)
		if memberClone == "" {
			memberClone = topClone
		}
		if memberClone != "linked" && memberClone != "full" {
			return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_clone",
				fmt.Errorf("clone must be linked or full")
		}
		if memberTemplate == "" && memberImage == "" {
			return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_template",
				fmt.Errorf("instance %q requires a template or image", member.Name)
		}
		if memberTemplate != "" {
			memberImage = ""
		}
		member.Template = memberTemplate
		member.Image = memberImage
		member.Clone = memberClone
		if member.Resources == (schema.EnvironmentResources{}) {
			member.Resources = req.Resources
		}
		// Omission inherits the defaults. An explicit [] opts out.
		if member.DataDisks == nil {
			member.DataDisks = slices.Clone(req.DataDisks)
		}
		if err := schema.ValidateEnvironmentDataDisks(member.DataDisks); err != nil {
			return schema.ClusterEnvironmentRecord{}, 422, "invalid_data_disks", fmt.Errorf("instance %q: %w", member.Name, err)
		}
		member.Owner = user.Name
		member.State = "creating"
		member.Bootstrap = nil
		member.Error = ""
		member.Instance = ""
		member.InstanceName = ""
	}

	grants := sharedParameterCatalog(user)
	// Two nodes may have identically named resources with different owners.
	// Use the same grants for automatic placement and explicit selection.
	checkSources := func(node string, members []schema.ClusterEnvironmentMember) error {
		for _, m := range members {
			if m.Template != "" && !grants.canDeploy(user, clusterResourceTemplate, node, m.Template) {
				return fmt.Errorf("template %q not found", m.Template)
			}
			if m.Image != "" && !grants.canDeploy(user, clusterResourceImage, node, m.Image) {
				return fmt.Errorf("image %q not found", m.Image)
			}
		}
		return checkDeploymentKeys(user, node, req.Project)
	}
	var unplaced []schema.ClusterEnvironmentMember
	for i := range members {
		if members[i].Node == "" {
			members[i].Node = explicitNode
		}
		if members[i].Node == "" {
			unplaced = append(unplaced, members[i])
		}
	}
	if len(unplaced) > 1 && len(req.Networks) > 0 {
		// Private VXLANs allow separate placement. Share one catalog snapshot
		// per node even when the deployment has many instances.
		facts := make(placementFacts)
		for i := range members {
			if members[i].Node != "" {
				continue
			}
			name, status, code, err := facts.pick(members[i:i+1], checkSources)
			if err != nil {
				return schema.ClusterEnvironmentRecord{}, status, code, fmt.Errorf("instance %q: %w", members[i].Name, err)
			}
			members[i].Node = name
		}
	} else if len(unplaced) > 0 {
		name, status, code, err := make(placementFacts).pick(unplaced, checkSources)
		if err != nil {
			return schema.ClusterEnvironmentRecord{}, status, code, err
		}
		for i := range members {
			if members[i].Node == "" {
				members[i].Node = name
			}
		}
	}
	for _, member := range members {
		if _, status, code, err := validateClusterEnvironmentNode(member.Node); err != nil {
			return schema.ClusterEnvironmentRecord{}, status, code, err
		}
		if err := checkSources(member.Node, []schema.ClusterEnvironmentMember{member}); err != nil {
			return schema.ClusterEnvironmentRecord{}, http.StatusNotFound, "not_found", err
		}
	}
	networks, err := prepareEnvironmentNetwork(req, members)
	if err != nil {
		return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_topology", err
	}
	for _, member := range members {
		if len(member.DataDisks) > 0 || len(member.Networks) > 1 {
			node, _ := service.SERVICE.Cluster.Get(member.Node)
			if len(member.DataDisks) > 0 && !slices.Contains(node.Capabilities, schema.EnvironmentDataDisksCapability) {
				return schema.ClusterEnvironmentRecord{}, http.StatusConflict, "unsupported_data_disks", fmt.Errorf("node %q does not support environment data disks", member.Node)
			}
			if len(member.Networks) > 1 && !slices.Contains(node.Capabilities, schema.MultiNetworkCapability) {
				return schema.ClusterEnvironmentRecord{}, http.StatusConflict, "unsupported_topology", fmt.Errorf("node %q does not advertise multi-network environments", member.Node)
			}
		}
	}
	// The environment record and manager VXLAN networks are separate ledgers.
	// Reserve the private environment network's VNI against both so a create
	// cannot pick a VNI already owned by a shared network (the node would
	// reject the segment later).
	var reserved []int
	for _, n := range networks {
		if n.VNI != 0 {
			reserved = append(reserved, n.VNI)
		}
	}
	for i := range networks {
		var vni int
		if networks[i].VNI != 0 {
			vni, err = allocateClusterVXLANVNI(networks[i].VNI)
		} else {
			vni, err = allocateClusterVXLANVNI(0, reserved...)
			reserved = append(reserved, vni)
		}
		if err != nil {
			code := "vni_conflict"
			if errors.Is(err, service.ErrClusterNetworkVNIExhausted) {
				code = "vni_exhausted"
			}
			return schema.ClusterEnvironmentRecord{}, http.StatusConflict, code, err
		}
		networks[i].VNI = vni
	}
	for i := range networks {
		networks[i].Owner = user.Name
		if existing, ok := clusterNetworkStore().Get(networks[i].Name); ok && !clusterResourceVisible(user, clusterResourceOwner(clusterResourceNetwork, schema.ClusterManagerNode, existing.Name, existing.Owner)) {
			return schema.ClusterEnvironmentRecord{}, http.StatusNotFound, "not_found", fmt.Errorf("network %q not found", networks[i].Name)
		}
	}
	sharedNetwork := ""
	if len(networks) == 0 {
		sharedNetwork, err = resolveTemplateVXLANNetwork(members)
		if err != nil {
			return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "invalid_topology", err
		}
		if sharedNetwork != "" {
			network, exists := clusterNetworkStore().Get(sharedNetwork)
			if !exists || !clusterResourceVisible(user, clusterResourceOwner(clusterResourceNetwork, schema.ClusterManagerNode, sharedNetwork, network.Owner)) {
				return schema.ClusterEnvironmentRecord{}, http.StatusNotFound, "not_found", fmt.Errorf("network %q not found", sharedNetwork)
			}
			if err := allocateClusterEnvironmentIPs(req.Name, sharedNetwork, members); err != nil {
				if errors.Is(err, errResourceBusy) {
					return schema.ClusterEnvironmentRecord{}, 409, "network_busy", err
				}
				status, code := http.StatusUnprocessableEntity, "invalid_topology"
				if !errors.Is(err, service.ErrClusterNetworkIPExhausted) && !errors.Is(err, os.ErrNotExist) {
					status, code = http.StatusInternalServerError, "environment_store"
				}
				return schema.ClusterEnvironmentRecord{}, status, code, err
			}
		}
	}
	if len(networks) == 0 && sharedNetwork == "" {
		for _, member := range members[1:] {
			if member.Node != members[0].Node {
				return schema.ClusterEnvironmentRecord{}, http.StatusUnprocessableEntity, "unsupported_topology",
					fmt.Errorf("all instances must share one node unless their template selects a shared VXLAN network")
			}
		}
	}

	specTemplate := topTemplate
	specImage := topImage
	specClone := topClone
	specResources := req.Resources
	if specTemplate == "" && specImage == "" {
		specTemplate, specImage = members[0].Template, members[0].Image
	}
	if len(members) > 0 {
		if strings.TrimSpace(req.Clone) == "" {
			specClone = members[0].Clone
		}
		if req.Resources == (schema.EnvironmentResources{}) {
			specResources = members[0].Resources
		}
	}
	if specTemplate != "" {
		specImage = ""
	}
	spec := schema.Environment{
		Name:             req.Name,
		Owner:            user.Name,
		Template:         specTemplate,
		Image:            specImage,
		Clone:            specClone,
		Project:          req.Project,
		SSHKeys:          append([]string(nil), req.SSHKeys...),
		Resources:        specResources,
		ExecutionTimeout: req.ExecutionTimeout,
	}
	now := time.Now().Format(time.RFC3339)
	return schema.ClusterEnvironmentRecord{
		Name:          req.Name,
		Owner:         user.Name,
		State:         "creating",
		Spec:          spec,
		Members:       members,
		Networks:      networks,
		SharedNetwork: sharedNetwork,
		CreatedAt:     now,
		UpdatedAt:     now,
		ExpiresAt:     expiresAt,
	}, 0, "", nil
}

// Prefer native execution for the whole environment. Older nodes that cannot
// advertise a catalog or architectures remain eligible as a fallback.
const (
	placementIncompatible = iota
	placementNoCatalog
	placementUnknownArch
	placementEmulated
	placementNative
)

type placementFacts map[string]schema.NodeFacts

func pickClusterEnvironmentNode(members []schema.ClusterEnvironmentMember) (string, int, string, error) {
	return make(placementFacts).pick(members, nil)
}

func (cache placementFacts) pick(members []schema.ClusterEnvironmentMember, check func(string, []schema.ClusterEnvironmentMember) error) (string, int, string, error) {
	var denied error
	best, rank := "", placementIncompatible
	for _, node := range service.SERVICE.Cluster.List() {
		if node.Disabled || node.Status.Drain || node.Status.State == schema.NodeStateDraining || node.Status.Quarantined || node.Status.Maintenance ||
			node.Status.State == schema.NodeStateQuarantined ||
			node.Status.State == schema.NodeStateMaintenance ||
			node.AuthType == schema.NodeAuthLegacyBasic ||
			node.Status.State == schema.NodeStateLegacy ||
			node.Status.State == schema.NodeStateUnreachable {
			continue
		}
		if check != nil {
			if err := check(node.Name, members); err != nil {
				denied = err
				continue
			}
		}
		if score := cache.rank(node, members); score > rank {
			best, rank = node.Name, score
			if rank == placementNative {
				break
			}
		}
	}
	if best != "" {
		return best, 0, "", nil
	}
	if denied != nil {
		return "", http.StatusNotFound, "not_found", denied
	}
	return "", http.StatusUnprocessableEntity, "unsatisfiable_constraints",
		fmt.Errorf("no ready node can host the environment")
}

func (cache placementFacts) rank(node schema.ClusterNode, members []schema.ClusterEnvironmentMember) int {
	for _, member := range members {
		if len(member.DataDisks) > 0 && !slices.Contains(node.Capabilities, schema.EnvironmentDataDisksCapability) {
			return placementIncompatible
		}
	}
	facts, ok := cache[node.Name]
	if !ok {
		ctx, cancel := context.WithTimeout(context.Background(), clusterReadTimeout)
		defer cancel()
		if err := nodeRequestJSONContext(ctx, node, http.MethodGet,
			"/api/v1/node/facts?include=catalog", nil, &facts, clusterReadTimeout); err != nil {
			facts = schema.NodeFacts{}
		}
		cache[node.Name] = facts
	}
	if facts.Catalog == nil {
		return placementNoCatalog
	}
	rank := placementNative
	catalog := facts.Catalog
	for _, member := range members {
		name, names, arches := member.Image, catalog.Images, catalog.ImageArch
		if member.Template != "" {
			name, names, arches = member.Template, catalog.Templates, catalog.TemplateArch
		}
		if !containsString(names, name) {
			return placementIncompatible
		}
		if facts.CPU.Arch == "" || arches[name] == "" {
			rank = placementUnknownArch
			continue
		}
		switch guestDriver(facts.CPU.Arch, arches[name]) {
		case "":
			return placementIncompatible
		case "qemu":
			rank = min(rank, placementEmulated)
		}
	}
	return rank
}

func containsString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

// The create and retry handlers transfer their reservation to this worker.
func runClusterEnvironmentCreate(taskID, name, actor string) {
	defer deploymentOps.release(name)
	store := clusterEnvironmentStore()
	stage := "create"
	fail := func(code string, cause error) {
		state, message := "failed", cause.Error()
		record, ok := store.Get(name)
		if ok {
			// Never detach the network until all possibly-created guests have
			// been checked against the allocation and removed.
			if err := reclaimEnvironmentResources(record); err != nil {
				state, code = "partial", "cleanup_failed"
				message += "; cleanup: " + err.Error()
			}
		}
		_ = store.Update(name, func(rec *schema.ClusterEnvironmentRecord) {
			rec.State, rec.Error = state, message
			for i := range rec.Members {
				m := &rec.Members[i]
				if state == "partial" && (m.State == "unknown" || m.Instance != "") {
					m.State = "unknown"
				} else {
					m.State = "failed"
				}
				m.Error = message
			}
		})
		task.Update(taskID, func(item *task.Task) {
			item.State, item.Stage, item.ErrorCode, item.Error = task.StateFailed, stage, code, message
		})
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			fail("create_failed", fmt.Errorf("environment creation interrupted: %v", recovered))
		}
	}()
	record, ok := store.Get(name)
	privateOverlay := len(record.Networks) > 0
	if privateOverlay {
		stage = "network"
	}
	task.Update(taskID, func(item *task.Task) {
		item.State, item.Stage, item.StartedAt = task.StateRunning, stage, time.Now().Format(time.RFC3339)
	})
	if !ok || len(record.Members) == 0 {
		fail("environment_store", errors.New("cluster environment record is missing"))
		return
	}
	if privateOverlay {
		if err := ensureEnvironmentSegments(record); err != nil {
			fail("segment_failed", err)
			return
		}
		stage = "create"
		task.Update(taskID, func(item *task.Task) { item.Stage = stage })
	}
	// Codex auth is per account: the environment owner's snapshot is passed
	// with each node create so the guest bootstrap installs it before clone and
	// postCreate. An empty snapshot is passed as well (never nil) so an owner
	// without Codex auth gets no fallback to another account or the node.
	var catalogAuth *schema.CatalogAuthExport
	if service.Manager.CatalogAuths != nil {
		auth, snapshotErr := service.Manager.CatalogAuths.SnapshotFor(record.Owner)
		if snapshotErr != nil {
			fail("catalog_auth", snapshotErr)
			return
		}
		catalogAuth = &auth
	} else {
		// Even an unavailable manager store sends an explicit empty snapshot:
		// a manager-managed environment never falls back to the node catalog.
		empty := schema.CatalogAuthExport{}
		catalogAuth = &empty
	}
	firstCreated := schema.Environment{}
	for index, member := range record.Members {
		node, _, code, err := validateClusterEnvironmentNode(member.Node)
		if err != nil {
			fail(code, err)
			return
		}
		if err := checkStoredDeploymentKeys(record, member.Node); err != nil {
			fail("not_found", err)
			return
		}
		body := schema.NodeEnvironmentCreate{Environment: record.Spec, CatalogAuth: catalogAuth}
		body.ClusterName = name
		body.Labels = member.Labels
		body.Name = clusterMemberEnvironmentName(name, member.Name)
		body.Owner, body.Public = "", false
		body.Template = member.Template
		body.Image = member.Image
		body.Clone = member.Clone
		body.Resources = member.Resources
		body.DataDisks = member.DataDisks
		if len(member.DataDisks) > 0 && !slices.Contains(node.Capabilities, schema.EnvironmentDataDisksCapability) {
			fail("unsupported_data_disks", fmt.Errorf("node %q does not support environment data disks", member.Node))
			return
		}
		attachments, err := clusterEnvironmentAttachments(record, taskID, member)
		if err != nil {
			fail("network_not_found", err)
			return
		}
		if len(attachments) > 0 {
			if len(attachments) == 1 {
				body.Attachment = &attachments[0]
			} else {
				if !slices.Contains(node.Capabilities, schema.MultiNetworkCapability) {
					fail("unsupported_topology", fmt.Errorf("node %q lacks multi-network support", member.Node))
					return
				}
				body.Attachments = attachments
			}
			if err := store.Update(name, func(rec *schema.ClusterEnvironmentRecord) {
				rec.Members[index].State = "unknown"
			}); err != nil {
				fail("environment_store", err)
				return
			}
		}
		var result environmentCreationResult
		err = nodeRequestJSONLongContext(context.Background(), node, http.MethodPost,
			"/api/v1/node/automation/environments", body, &result, clusterEnvironmentCreateTimeout)
		if err != nil {
			code, _, _ := probeFailure(err)
			fail(code, err)
			return
		}
		created := result.Environment
		if created.Name != body.Name || !service.ValidCatalogName(created.Instance) ||
			created.InstanceName == "" || (result.SSH.UUID != "" && result.SSH.UUID != created.Instance) ||
			(len(attachments) > 0 && created.SegmentID != attachments[0].ID) {
			fail("create_failed", errors.New("node did not confirm the environment member or network attachment"))
			return
		}
		if index == 0 {
			firstCreated = created
			firstCreated.Owner, firstCreated.Public = record.Owner, false
			firstCreated.DataDisks = nil // Members retain their own resolved disk lists.
			firstCreated.Labels = nil    // Labels belong to each member, not to the shared spec.
			firstCreated.Name, firstCreated.SegmentID = name, ""
		}
		if err := store.Update(name, func(rec *schema.ClusterEnvironmentRecord) {
			rec.Members[index].Instance = created.Instance
			rec.Members[index].InstanceName = created.InstanceName
			rec.Members[index].State = "ready"
			rec.Members[index].Error = ""
		}); err != nil {
			fail("environment_store", err)
			return
		}
		// The node keeps the automation metadata, but manager views and owner
		// scoped APIs read the manager ledger. Record each created member so a
		// non-admin environment owner can see and operate its own guest.
		if created.Instance != "" {
			if err := clusterOwnerStoreSet(member.Node, schema.Instance{
				UUID: created.Instance, Name: created.InstanceName,
			}, record.Owner, actor); err != nil {
				libstar.Warn("cluster environment owner %s/%s: %s", member.Node, created.Instance, err)
			}
		}
		task.Update(taskID, func(item *task.Task) {
			item.Progress = (index + 1) * 100 / len(record.Members)
			if created.InstanceName != "" {
				item.Items = append(item.Items, created.InstanceName)
			}
		})
	}
	if err := store.Update(name, func(rec *schema.ClusterEnvironmentRecord) {
		rec.State = "ready"
		rec.Error = ""
		rec.Spec = firstCreated
	}); err != nil {
		fail("environment_store", err)
		return
	}
	task.Update(taskID, func(item *task.Task) {
		item.State, item.Stage, item.Progress = task.StateDone, "done", 100
		item.FinishedAt = time.Now().Format(time.RFC3339)
	})
}

// Nested deployment URLs retain the original environment name after deletion.
// Check the path and access against the same deployment snapshot.
func requestedClusterEnvironment(w http.ResponseWriter, r *http.Request) (schema.User, schema.ClusterEnvironmentRecord, bool) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return schema.User{}, schema.ClusterEnvironmentRecord{}, false
	}
	name, _ := GetArg(r, "name")
	deployment, nested := GetArg(r, "deployment")
	if !nested {
		deployment = name
	}
	record, found := clusterEnvironmentStore().Get(deployment)
	if !found || (nested && (record.Environment != name || record.EnvRevision == 0)) ||
		!environmentAccessible(user, record.Owner, record.Public, record.SharedTo, r.Method) {
		ErrorJson(w, http.StatusNotFound, "not_found", "cluster environment not found")
		return schema.User{}, schema.ClusterEnvironmentRecord{}, false
	}
	if r.Method == http.MethodGet {
		setVersion(w, record.Version)
	} else if !matchVersion(w, r, record.Version, "") {
		return schema.User{}, schema.ClusterEnvironmentRecord{}, false
	}
	return user, record, true
}

// ClusterEnvironment returns one managed environment record.
func (Cluster) ClusterEnvironment(w http.ResponseWriter, r *http.Request) {
	user, record, ok := requestedClusterEnvironment(w, r)
	if !ok {
		return
	}
	items := []schema.ClusterEnvironment{managedClusterEnvironmentItem(record)}
	if record.EnvRevision > 0 {
		def, found := clusterEnvironmentDefinitionStore().Get(record.Environment)
		items[0].Detached = !found || def.ID != record.EnvID || !environmentAccessible(user, def.Owner, def.Public, def.SharedTo, http.MethodGet)
	}
	// Sharing deployment status alone does not grant live guest access.
	includeIP := environmentAccessible(user, record.Owner, false, "", http.MethodGet)
	enrichEnvironmentBootstrap(r.Context(), items, clusterReadTimeout, includeIP)
	// Deployment endpoints report VM state separately from bootstrap progress.
	// Keep the legacy environments API's readiness contract for automation.
	if _, nested := GetArg(r, "deployment"); nested && (record.State == "ready" || record.State == "degraded") {
		runs := []schema.ClusterEnvironmentRecord{record}
		refreshDeploymentStates(r, runs)
		items[0].State = runs[0].State
		for i, member := range runs[0].Members {
			items[0].Members[i].State = member.State
		}
	}
	ResponseJson(w, items[0])
}

// errEnvironmentBusy and errEnvironmentNodeMissing let the delete handler map
// the shared removal onto stable error codes.
var (
	errEnvironmentBusy        = errors.New("environment operation is still running")
	errEnvironmentNodeMissing = errors.New("instance node is not registered; re-register it or clean the guest manually")
)

// A stale manual delete request must never
// release the reservation of a newer environment with the same name.
func deleteClusterEnvironmentRecord(record schema.ClusterEnvironmentRecord) error {
	if !deploymentOps.try(record.Name) {
		return errEnvironmentBusy
	}
	defer deploymentOps.release(record.Name)
	store := clusterEnvironmentStore()
	current, ok := store.Get(record.Name)
	if !ok || current.Version != record.Version || current.TaskID != record.TaskID || current.ExpiresAt != record.ExpiresAt || current.State == "creating" || current.State == "deleting" {
		return errEnvironmentBusy
	}
	// Reserve every member before any remote deletion so a concurrent
	// ownership or power action cannot interrupt cleanup midway.
	for _, member := range current.Members {
		if member.Instance == "" {
			continue
		}
		key := managedResource{clusterResourceInstance, member.Node, member.Instance}
		if !managerOps.try(key) {
			return errEnvironmentBusy
		}
		defer managerOps.release(key)
	}
	if err := reclaimEnvironmentResources(current); err != nil {
		if len(current.Networks) > 0 || current.SharedNetwork != "" {
			_ = store.Update(current.Name, func(rec *schema.ClusterEnvironmentRecord) {
				rec.State, rec.Error = "partial", err.Error()
			})
		}
		return err
	}
	_, err := store.Del(current.Name)
	return err
}

func reclaimEnvironmentResources(record schema.ClusterEnvironmentRecord) error {
	overlay := len(record.Networks) > 0 || record.SharedNetwork != ""
	expectedSegmentID, err := clusterEnvironmentSegmentID(record)
	if err != nil {
		return err
	}
	nodes := make(map[string]schema.ClusterNode, len(record.Members))
	for _, member := range record.Members {
		if _, checked := nodes[member.Node]; checked {
			continue
		}
		node, found := service.SERVICE.Cluster.Get(member.Node)
		if !found {
			return errEnvironmentNodeMissing
		}
		nodes[member.Node] = node
	}
	for _, member := range record.Members {
		node := nodes[member.Node]
		expectedName := clusterMemberEnvironmentName(record.Name, member.Name)
		path := "/api/v1/node/automation/environments/" + url.PathEscape(expectedName)
		// A failed create may never have owned the name. Even a previously
		// ready member can have been removed and replaced on the node.
		if member.Instance == "" && !(overlay && member.State == "unknown") {
			continue
		}
		if member.Owner != "" && member.Owner != normalizeResourceOwner(record.Owner) {
			return errors.New("environment member ownership has changed")
		}
		var current environmentCreationResult
		if err := nodeGetJSON(node, path, &current); err != nil {
			if probe := asProbeError(err); probe.status == http.StatusNotFound && probe.nodeCode == "not_found" {
				continue
			}
			return err
		}
		if overlay && expectedSegmentID != "" && current.Environment.SegmentID != expectedSegmentID {
			continue
		}
		if member.Instance == "" {
			// A shared segment identifies a network, not an individual
			// deployment. Only a private allocation proves which task ran.
			if record.SharedNetwork != "" || expectedSegmentID == "" {
				return errors.New("cannot confirm environment member UUID")
			}
			member.Instance = current.Environment.Instance
		}
		if member.Instance == "" || current.Environment.Name != expectedName ||
			current.Environment.Instance != member.Instance ||
			(member.InstanceName != "" && current.Environment.InstanceName != member.InstanceName) ||
			(current.SSH.UUID != "" && current.SSH.UUID != member.Instance) {
			continue
		}
		if assigned := clusterOwnerFor(member.Node, member.Instance); assigned != "" && assigned != normalizeResourceOwner(record.Owner) {
			if overlay {
				return errors.New("instance ownership has changed")
			}
			continue
		}
		query := url.Values{"instance": {member.Instance}}
		if overlay && expectedSegmentID != "" {
			query.Set("segmentId", expectedSegmentID)
		}
		path += "?" + query.Encode()
		var ignored interface{}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		err := nodeRequestJSONLongContext(ctx, node, http.MethodDelete, path, nil, &ignored, 5*time.Minute)
		cancel()
		if err != nil {
			if probe := asProbeError(err); probe.status != http.StatusNotFound || (overlay && probe.nodeCode != "not_found") {
				return err
			}
		}
		clearClusterResourceOwner(clusterResourceInstance, member.Node, member.Instance)
	}
	if len(record.Networks) > 0 {
		return removeEnvironmentSegments(record)
	}
	return releaseClusterEnvironmentIPs(record)
}

// DeleteClusterEnvironment removes the node-local member and the manager
// record. A record that is still creating is rejected instead of racing the
// create goroutine.
func (Cluster) DeleteClusterEnvironment(w http.ResponseWriter, r *http.Request) {
	_, record, ok := requestedClusterEnvironment(w, r)
	if !ok {
		return
	}
	switch err := deleteClusterEnvironmentRecord(record); {
	case err == nil:
	case errors.Is(err, errEnvironmentBusy):
		ErrorJson(w, http.StatusConflict, "environment_busy", err.Error())
		return
	case errors.Is(err, errEnvironmentNodeMissing):
		ErrorJson(w, http.StatusConflict, "node_not_found", err.Error())
		return
	default:
		writeClusterOpError(w, err)
		return
	}
	ResponseMsg(w, 0, "success")
}

// clusterEnvironmentVNIInUse reports whether a VNI is held by another
// environment record or a manager-owned shared VXLAN network.
func clusterEnvironmentVNIInUse(name string, vni int) bool {
	for _, record := range clusterEnvironmentStore().List("") {
		if record.Name == name {
			continue
		}
		for _, network := range record.Networks {
			if network.VNI == vni {
				return true
			}
		}
	}
	for _, network := range clusterNetworkStore().List() {
		if network.VNI == vni {
			return true
		}
	}
	return false
}

// RetryClusterEnvironment re-runs a failed managed environment creation from
// its stored definition. The failed attempt already released its members and
// network allocation, so the same record goes back to creating under a new
// ct- task; the environment keeps its name, owner, placement and network
// definition.
func (Cluster) RetryClusterEnvironment(w http.ResponseWriter, r *http.Request) {
	user, record, ok := requestedClusterEnvironment(w, r)
	if !ok {
		return
	}
	// Share the deletion guard: a retry must not race a delete, another retry
	// or the janitor stopping guests.
	if !deploymentOps.try(record.Name) {
		ErrorJson(w, http.StatusConflict, "environment_busy", errEnvironmentBusy.Error())
		return
	}
	started := false
	defer func() {
		if !started {
			deploymentOps.release(record.Name)
		}
	}()
	current, ok := clusterEnvironmentStore().Get(record.Name)
	if !ok {
		ErrorJson(w, http.StatusNotFound, "not_found", "cluster environment not found")
		return
	}
	if current.Version != record.Version || current.TaskID != record.TaskID {
		versionConflict(w, service.ErrVersionConflict)
		return
	}
	if current.State != "failed" {
		ErrorJson(w, http.StatusConflict, "environment_not_retryable",
			fmt.Sprintf("environment is %s; only a failed environment can be retried", current.State))
		return
	}
	if len(current.Members) == 0 {
		ErrorJson(w, http.StatusConflict, "environment_not_retryable", "environment has no members to retry")
		return
	}
	members := append([]schema.ClusterEnvironmentMember(nil), current.Members...)
	for i := range members {
		if err := checkStoredDeploymentKeys(current, members[i].Node); err != nil {
			ErrorJson(w, http.StatusNotFound, "not_found", err.Error())
			return
		}
		labels, err := environmentLabels(members[i].Labels, len(members))
		if err != nil {
			ErrorJson(w, 422, "invalid_labels", err.Error())
			return
		}
		members[i].Labels = labels
	}
	// A failed private network may still carry the VNI it picked before a
	// shared VXLAN network appeared (or another record now owns it). Move it
	// to a free VNI so the node segment can be created on retry.
	if len(current.Networks) > 0 {
		clusterVNIReservation.Lock()
		defer clusterVNIReservation.Unlock()
	}
	networks := slices.Clone(current.Networks)
	var reserved []int
	for i, n := range networks {
		if n.VNI != 0 && !clusterEnvironmentVNIInUse(current.Name, n.VNI) {
			continue
		}
		vni, err := allocateClusterVXLANVNI(0, reserved...)
		if err != nil {
			ErrorJson(w, http.StatusConflict, "vni_exhausted", err.Error())
			return
		}
		networks[i].VNI = vni
		reserved = append(reserved, vni)
	}
	release, ok := admitMembers(w, r, current.Owner, members)
	if !ok {
		return
	}
	defer release()
	// A shared VXLAN network releases the member addresses together with the
	// failed members, so reserve them again before the create task starts.
	if current.SharedNetwork != "" {
		if err := releaseClusterEnvironmentIPs(current); err != nil {
			ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
			return
		}
		if err := allocateClusterEnvironmentIPs(current.Name, current.SharedNetwork, members); err != nil {
			ErrorJson(w, http.StatusConflict, "invalid_topology", err.Error())
			return
		}
	}
	for i := range members {
		m := &members[i]
		m.Instance, m.InstanceName = "", ""
		m.State, m.Error = "creating", ""
	}
	created := task.CreatePrefix("ct-", "cluster.environment.retry", user.Name)
	task.Update(created.Id, func(item *task.Task) { item.Target = current.Name })
	err := clusterEnvironmentStore().Update(current.Name, func(rec *schema.ClusterEnvironmentRecord) {
		rec.State, rec.Error, rec.TaskID = "creating", "", created.Id
		rec.ExpiryStopped = false
		rec.Members = members
		for i := range rec.Networks {
			rec.Networks[i].VNI = networks[i].VNI
			for j := range rec.Networks[i].Segments {
				rec.Networks[i].Segments[j].State, rec.Networks[i].Segments[j].Error = "pending", ""
			}
		}
	})
	if err != nil {
		_ = task.Delete(created.Id)
		if current.SharedNetwork != "" {
			_ = releaseClusterEnvironmentIPs(current)
		}
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	started = true
	go runClusterEnvironmentCreate(created.Id, current.Name, user.Name)
	w.WriteHeader(http.StatusAccepted)
	ResponseJson(w, map[string]interface{}{
		"taskId": created.Id,
		"name":   current.Name,
		"state":  task.StatePending,
	})
}

// CloneClusterEnvironment creates a copy of a managed environment on its
// original node.
func (Cluster) CloneClusterEnvironment(w http.ResponseWriter, r *http.Request) {
	user, source, ok := requestedClusterEnvironment(w, r)
	if !ok {
		return
	}
	body := struct {
		Name string `json:"name"`
	}{}
	if err := GetData(r, &body); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
		return
	}
	req := schema.ClusterEnvironmentCreate{
		Name:             body.Name,
		Node:             "",
		Template:         source.Spec.Template,
		Image:            source.Spec.Image,
		Clone:            source.Spec.Clone,
		Project:          source.Spec.Project,
		SSHKeys:          append([]string(nil), source.Spec.SSHKeys...),
		Resources:        source.Spec.Resources,
		ExecutionTimeout: source.Spec.ExecutionTimeout,
	}
	for _, network := range source.Networks {
		network.VNI, network.Segments = 0, nil
		req.Networks = append(req.Networks, network)
	}
	if len(source.Members) > 0 {
		req.Node = source.Members[0].Node
	} else {
		req.DataDisks = source.Spec.DataDisks
	}
	for i, member := range source.Members {
		// Only the implicit first name follows the environment on clone.
		// Explicit names can identify bootstrap roles even with a single VM.
		if i == 0 && member.Name == source.Name {
			member.Name = body.Name
		}
		member.Instance, member.InstanceName = "", ""
		member.State, member.Error = "", ""
		member.IPs, member.IP = nil, ""
		if len(source.Networks) == 0 {
			member.Networks = nil
		}
		req.Members = append(req.Members, member)
	}
	if strings.TrimSpace(req.Template) != "" {
		// Node records carry the image resolved from their template. The node
		// create validation rejects template+image, so clone only the template.
		req.Image = ""
	}
	Cluster{}.createClusterEnvironment(w, r, user, req)
}

func clusterTaskVisible(user schema.User, item task.Task) bool {
	return isManagerAdmin(user) || item.User == user.Name
}

// ClusterTasks lists ct- tasks only; node tasks use a different prefix and
// live on the nodes.
func (Cluster) ClusterTasks(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeCluster(w, r, service.ScopeEnvRW, service.ScopeCatalogRW,
		service.ScopeImageRW, service.ScopeGuestRW, service.ScopeNetworkRW)
	if !ok {
		return
	}
	items := make([]task.Task, 0, 16)
	for _, item := range task.List("") {
		if !strings.HasPrefix(item.Id, "ct-") {
			continue
		}
		if !clusterTaskVisible(user, item) {
			continue
		}
		items = append(items, item)
	}
	ResponseJson(w, struct {
		Items []task.Task `json:"items"`
		Total int         `json:"total"`
	}{Items: items, Total: len(items)})
}

// ClusterTask returns one ct- task.
func (Cluster) ClusterTask(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeCluster(w, r, service.ScopeEnvRW, service.ScopeCatalogRW,
		service.ScopeImageRW, service.ScopeGuestRW, service.ScopeNetworkRW)
	if !ok {
		return
	}
	id, _ := GetArg(r, "id")
	if !strings.HasPrefix(id, "ct-") {
		ErrorJson(w, http.StatusNotFound, "not_found", "cluster task not found")
		return
	}
	item, found := task.Get(id)
	if !found {
		ErrorJson(w, http.StatusNotFound, "not_found", "cluster task not found")
		return
	}
	if !clusterTaskVisible(user, item) {
		ErrorJson(w, http.StatusForbidden, "forbidden", "task is outside the caller's permissions")
		return
	}
	ResponseJson(w, item)
}

// DeleteClusterTask removes a finished manager task (ct-*) from the task
// registry. Running tasks are refused; removing the record never cancels the
// underlying operation and leaves its resources untouched.
func (Cluster) DeleteClusterTask(w http.ResponseWriter, r *http.Request) {
	if _, ok := authorizeCluster(w, r, service.ScopeCatalogRW,
		service.ScopeImageRW, service.ScopeGuestRW, service.ScopeNetworkRW); !ok {
		return
	}
	id, _ := GetArg(r, "id")
	if !strings.HasPrefix(id, "ct-") {
		ErrorJson(w, http.StatusNotFound, "not_found", "cluster task not found")
		return
	}
	item, found := task.Get(id)
	if !found {
		ErrorJson(w, http.StatusNotFound, "not_found", "cluster task not found")
		return
	}
	user, _ := GetUser(r)
	if !isManagerAdmin(user) && item.User != user.Name {
		ErrorJson(w, http.StatusForbidden, "forbidden", "task belongs to another user")
		return
	}
	if err := task.Delete(id); err != nil {
		switch {
		case errors.Is(err, task.ErrNotFound):
			ErrorJson(w, http.StatusNotFound, "not_found", "cluster task not found")
		case errors.Is(err, task.ErrActive):
			ErrorJson(w, http.StatusConflict, "task_active", "only finished tasks can be deleted")
		default:
			ErrorJson(w, http.StatusInternalServerError, "task_store", "failed to persist task deletion")
		}
		return
	}
	ResponseJson(w, map[string]string{"message": "deleted"})
}

// managedClusterEnvironmentItem maps a manager record to the aggregated list
// shape used by the Environments page.
func managedClusterEnvironmentItem(record schema.ClusterEnvironmentRecord) schema.ClusterEnvironment {
	env := record.Spec
	env.Name = record.Name
	env.Version = record.Version
	env.Owner = normalizeResourceOwner(record.Owner)
	env.Public = record.Public
	if env.CreatedAt == "" {
		env.CreatedAt = record.CreatedAt
	}
	env.ExpiresAt = record.ExpiresAt
	node := ""
	if len(record.Members) > 0 {
		node = record.Members[0].Node
		env.Instance = record.Members[0].Instance
		env.InstanceName = record.Members[0].InstanceName
	}
	networks := record.Networks
	if record.SharedNetwork != "" {
		if shared, ok := clusterNetworkStore().Get(record.SharedNetwork); ok {
			networks = []schema.EnvironmentNetwork{clusterNetworkEnvironment(shared)}
		}
	}
	return schema.ClusterEnvironment{
		EnvRevision: record.EnvRevision, SharedTo: record.SharedTo,
		Node:        node,
		Environment: env,
		Managed:     true,
		State:       record.State,
		TaskID:      record.TaskID,
		Error:       record.Error,
		Members:     slices.Clone(record.Members),
		Networks:    networks,
	}
}

// mergeManagedClusterEnvironments appends manager-owned environments and hides
// the node-local copy of the same environment from the aggregated list.
func mergeManagedClusterEnvironments(items []schema.ClusterEnvironment) []schema.ClusterEnvironment {
	records := clusterEnvironmentStore().List("")
	if len(records) == 0 {
		return items
	}
	managed := make(map[string]bool, len(records)*2)
	for _, record := range records {
		managed[record.Name] = true
		for _, member := range record.Members {
			managed[clusterMemberEnvironmentName(record.Name, member.Name)] = true
		}
	}
	out := make([]schema.ClusterEnvironment, 0, len(items)+len(records))
	for _, item := range items {
		if managed[item.Name] {
			continue
		}
		out = append(out, item)
	}
	for _, record := range records {
		out = append(out, managedClusterEnvironmentItem(record))
	}
	return out
}
