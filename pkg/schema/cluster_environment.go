package schema

import "encoding/json"

// EnvironmentDeploymentSource points at a deployment definition stored in a
// Git repository. Path is relative to the repository root and must contain a
// JSON ClusterEnvironmentCreate document.
type EnvironmentDeploymentSource struct {
	URL  string `json:"url"`
	Ref  string `json:"ref,omitempty"`
	Path string `json:"path"`
}

// ClusterEnvironmentDefinition is reusable configuration. Saving or cloning a
// definition never creates guests or reserves network resources. Deployments
// take an immutable snapshot of one revision when they are started.
type ClusterEnvironmentDefinition struct {
	Version         string                       `json:"version,omitempty"`
	ID              string                       `json:"id,omitempty"`
	Name            string                       `json:"name"`
	Owner           string                       `json:"owner"`
	Public          bool                         `json:"public"`
	SharedTo        string                       `json:"sharedTo,omitempty"`
	Revision        int                          `json:"revision"`
	Source          *EnvironmentDeploymentSource `json:"source,omitempty"`
	Parameters      json.RawMessage              `json:"parameters"`
	CreatedAt       string                       `json:"createdAt,omitempty"`
	UpdatedAt       string                       `json:"updatedAt,omitempty"`
	DeploymentCount int                          `json:"deploymentCount"`
}

type ListClusterEnvironmentDefinition struct {
	ExpiryWarningCount int                            `json:"expiryWarningCount,omitempty"`
	Items              []ClusterEnvironmentDefinition `json:"items"`
	Total              int                            `json:"total"`
}

// ClusterEnvironmentDefinitionRequest creates or replaces a reusable Env.
// Parameters intentionally allow a partial deployment spec: fields supplied by
// a repository manifest are merged first when a Deployment is created.
type ClusterEnvironmentDefinitionRequest struct {
	Version    string                       `json:"version,omitempty"`
	Name       string                       `json:"name"`
	Public     *bool                        `json:"public,omitempty"`
	SharedTo   string                       `json:"sharedTo,omitempty"`
	Source     *EnvironmentDeploymentSource `json:"source,omitempty"`
	Parameters json.RawMessage              `json:"parameters"`
}

// ClusterEnvironmentDeploymentCreate materialises one Deployment from an Env.
// Source overrides the Env's default source. Overrides uses JSON Merge Patch
// semantics; objects merge recursively and arrays replace the base value.
type ClusterEnvironmentDeploymentCreate struct {
	Node     string `json:"node,omitempty"`
	Public   bool   `json:"public,omitempty"`
	SharedTo string `json:"sharedTo,omitempty"`
	// Parameters is a complete editable snapshot. When present it replaces
	// both the stored parameters and repository source for this deployment.
	Parameters  json.RawMessage              `json:"parameters,omitempty"`
	EnvID       string                       `json:"envId,omitempty"`
	EnvRevision int                          `json:"envRevision,omitempty"`
	Name        string                       `json:"name"`
	Source      *EnvironmentDeploymentSource `json:"source,omitempty"`
	Overrides   json.RawMessage              `json:"overrides,omitempty"`
	// MemberNodes assigns instances without replacing the members array.
	MemberNodes map[string]string `json:"memberNodes,omitempty"`
}

// ClusterEnvironmentMember is one virtual machine of a cluster environment.
// A member is materialised as its own single-VM environment on the node, named
// <environment>-<member> (or just <environment> for the legacy single member).
type ClusterEnvironmentMember struct {
	Bootstrap    *BootstrapStatus      `json:"bootstrap,omitempty"` // Live response only.
	Name         string                `json:"name"`
	Labels       map[string]string     `json:"labels,omitempty"`
	IP           string                `json:"ip,omitempty"`
	IPs          []string              `json:"ips,omitempty"` // Same order as Networks. IP stays the primary address.
	Networks     []string              `json:"networks,omitempty"`
	Node         string                `json:"node,omitempty"`
	Template     string                `json:"template,omitempty"`
	Image        string                `json:"image,omitempty"`
	Clone        string                `json:"clone,omitempty"`
	Resources    EnvironmentResources  `json:"resources,omitempty"`
	DataDisks    []EnvironmentDataDisk `json:"dataDisks,omitempty"`
	Instance     string                `json:"instance,omitempty"`
	InstanceName string                `json:"instanceName,omitempty"`
	Owner        string                `json:"owner,omitempty"`
	State        string                `json:"state,omitempty"`
	Error        string                `json:"error,omitempty"`
}

// ClusterEnvironmentRecord is the manager-owned record of one cluster
// environment. The node remains the source of truth for the guest; this record
// is the cluster metadata (owner, state, task and member placement).
type ClusterEnvironmentRecord struct {
	Version       string                       `json:"version,omitempty"`
	EnvID         string                       `json:"envId,omitempty"`
	Name          string                       `json:"name"`
	Environment   string                       `json:"environment,omitempty"`
	EnvRevision   int                          `json:"envRevision,omitempty"`
	Source        *EnvironmentDeploymentSource `json:"source,omitempty"`
	Owner         string                       `json:"owner"`
	Public        bool                         `json:"public"`
	SharedTo      string                       `json:"sharedTo,omitempty"`
	State         string                       `json:"state"`
	TaskID        string                       `json:"taskId,omitempty"`
	Error         string                       `json:"error,omitempty"`
	Spec          Environment                  `json:"spec"`
	Members       []ClusterEnvironmentMember   `json:"members,omitempty"`
	Networks      []EnvironmentNetwork         `json:"networks,omitempty"`
	SharedNetwork string                       `json:"sharedNetwork,omitempty"`
	CreatedAt     string                       `json:"createdAt,omitempty"`
	UpdatedAt     string                       `json:"updatedAt,omitempty"`
	// Only the manager tracks the lease. Confirmation survives restarts until renewal.
	ExpiresAt     string `json:"expiresAt,omitempty"`
	ExpiryStopped bool   `json:"expiryStopped,omitempty"`
}

// ClusterEnvironmentCreate is the environment create request. Flat fields are
// accepted for compatibility with the single-VM environment API; Members joins
// several single-VM environments into one cluster environment.
type ClusterEnvironmentCreate struct {
	Labels    map[string]string          `json:"labels,omitempty"` // Flat single-instance form.
	Links     []interface{}              `json:"links,omitempty"`
	Name      string                     `json:"name"`
	Node      string                     `json:"node,omitempty"`
	Template  string                     `json:"template,omitempty"`
	Image     string                     `json:"image,omitempty"`
	Clone     string                     `json:"clone,omitempty"`
	Project   EnvironmentProject         `json:"project"`
	SSHKeys   []string                   `json:"sshKeys,omitempty"`
	Resources EnvironmentResources       `json:"resources,omitempty"`
	DataDisks []EnvironmentDataDisk      `json:"dataDisks,omitempty"`
	Members   []ClusterEnvironmentMember `json:"members,omitempty"`
	Networks  []EnvironmentNetwork       `json:"networks,omitempty"`
	// TTL ("2h") or an absolute ExpiresAt bounds the environment; setting both
	// is rejected. Expiry stops the guests and retains the deployment.
	TTL       string `json:"ttl,omitempty"`
	ExpiresAt string `json:"expiresAt,omitempty"`
	// ExecutionTimeout bounds the case automation stage ("4h", "2d"). Empty
	// keeps the runner's four-hour default.
	ExecutionTimeout string `json:"executionTimeout,omitempty"`
}
