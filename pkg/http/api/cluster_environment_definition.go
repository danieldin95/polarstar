package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

const maxEnvironmentManifestSize = 1 << 20

func clusterEnvironmentDefinitionStore() *service.ClusterEnvironmentDefinitions {
	if service.SERVICE.ClusterEnvDefs == nil {
		service.SERVICE.ClusterEnvDefs = &service.ClusterEnvironmentDefinitions{
			Items: make(map[string]*schema.ClusterEnvironmentDefinition),
		}
	}
	return service.SERVICE.ClusterEnvDefs
}

func validateEnvironmentRepository(source *schema.EnvironmentDeploymentSource) error {
	repository, err := url.Parse(strings.TrimSpace(source.URL))
	if err != nil || repository.Scheme != "https" || repository.Host == "" ||
		repository.User != nil || repository.RawQuery != "" || repository.Fragment != "" {
		return errors.New("source.url must be an HTTPS Git repository without embedded credentials")
	}
	if strings.ContainsAny(source.Ref, "\x00\r\n") {
		return errors.New("source.ref contains invalid characters")
	}
	return nil
}

var scpRepository = regexp.MustCompile(`^(?:[^@/\s]+@)?(\[[^\]]+\]|[^:/\s]+):(.+)$`)

func sshRepository(raw string) bool {
	raw = strings.TrimSpace(raw)
	if !strings.Contains(raw, "://") {
		return scpRepository.MatchString(raw)
	}
	scheme, _, _ := strings.Cut(strings.ToLower(raw), "://")
	return scheme == "ssh" || scheme == "git+ssh" || scheme == "ssh+git"
}

func validateProjectKeys(project schema.EnvironmentProject) error {
	valid := func(auth schema.EnvironmentAuth) bool {
		return auth.Type == "ssh_deploy_key" && strings.TrimSpace(auth.SecretRef) != ""
	}
	if sshRepository(project.Url) && !valid(project.Auth) {
		return errors.New("project SSH repository requires a deploy key")
	}
	if auto := project.Auto; auto != nil && sshRepository(auto.Url) && !valid(auto.Auth) &&
		!(auto.Auth.Type == "" && valid(project.Auth)) {
		return errors.New("automation SSH repository requires a deploy key")
	}
	return nil
}

// Git import uses HTTPS. Keep the project host and path, drop SSH usernames
// and SSH ports, and reuse a custom HTTPS port on the import host.
func importedProjectURL(raw string, repository *url.URL) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	if !strings.Contains(raw, "://") {
		if match := scpRepository.FindStringSubmatch(raw); match != nil {
			raw = "ssh://" + match[1] + "/" + strings.TrimLeft(match[2], "/")
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.Path == "" || u.RawQuery != "" || u.Fragment != "" ||
		(!sshRepository(raw) && u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "git") {
		return "", errors.New("expected a Git project URL with a host and path")
	}
	if u.Scheme != "https" {
		if strings.EqualFold(u.Hostname(), repository.Hostname()) {
			u.Host = repository.Host
		} else if sshRepository(raw) || u.Scheme == "git" || u.Port() == "80" {
			if strings.Contains(u.Hostname(), ":") {
				u.Host = "[" + strings.Trim(u.Hostname(), "[]") + "]"
			} else {
				u.Host = u.Hostname()
			}
		}
	}
	u.Scheme, u.User = "https", nil
	return u.String(), nil
}

func validateDeploymentSource(source *schema.EnvironmentDeploymentSource) error {
	if source == nil {
		return nil
	}
	if err := validateEnvironmentRepository(source); err != nil {
		return err
	}
	path := filepath.Clean(strings.TrimSpace(source.Path))
	if path == "." || filepath.IsAbs(path) || path == ".." || strings.HasPrefix(path, ".."+string(filepath.Separator)) {
		return errors.New("source.path must stay inside the repository")
	}
	if !strings.HasSuffix(strings.ToLower(path), ".json") {
		return errors.New("source.path must be a JSON file")
	}
	return nil
}

// Node selection belongs to a deployment, including for older definitions
// and repository manifests that still carry a previous assignment.
func clearEnvironmentPlacement(params map[string]any) {
	delete(params, "node")
	members, _ := params["members"].([]any)
	for _, raw := range members {
		member, _ := raw.(map[string]any)
		delete(member, "node")
	}
}

func validateDefinitionRequest(request *schema.ClusterEnvironmentDefinitionRequest) error {
	request.Name = strings.TrimSpace(request.Name)
	if !service.ValidCatalogName(request.Name) {
		return errors.New("a valid environment name is required")
	}
	if err := validateDeploymentSource(request.Source); err != nil {
		return err
	}
	if len(bytes.TrimSpace(request.Parameters)) == 0 {
		request.Parameters = json.RawMessage(`{}`)
	}
	var object map[string]interface{}
	decoder := json.NewDecoder(io.LimitReader(bytes.NewReader(request.Parameters), maxEnvironmentManifestSize))
	decoder.UseNumber()
	if err := decoder.Decode(&object); err != nil || object == nil {
		return errors.New("parameters must be a JSON object")
	}
	if request.Source == nil {
		var input struct {
			Project schema.EnvironmentProject `json:"project"`
		}
		if err := json.Unmarshal(request.Parameters, &input); err != nil {
			return err
		}
		if err := validateProjectKeys(input.Project); err != nil {
			return err
		}
	}
	var timeout struct {
		ExecutionTimeout string `json:"executionTimeout"`
	}
	if err := json.Unmarshal(request.Parameters, &timeout); err == nil {
		if _, err := schema.ParseExecutionTimeout(timeout.ExecutionTimeout); err != nil {
			return err
		}
	}
	delete(object, "name")
	clearEnvironmentPlacement(object)
	clean, err := json.Marshal(object)
	if err != nil {
		return err
	}
	request.Parameters = clean
	return nil
}

// Sharing adds read access only. Cluster-wide scopes retain their existing
// access even when the owner has not shared the record.
func environmentAccessible(user schema.User, owner string, public bool, sharedTo, method string) bool {
	read := method == http.MethodGet
	if isManagerAdmin(user) || (read && (public || sharedWith(user, sharedTo))) {
		return true
	}
	if user.Token != "" && (HasScope(user, service.ScopeClusterRW) || (read && CanReadCluster(user))) {
		return true
	}
	return normalizeResourceOwner(owner) == user.Name
}

func requestedEnvironmentDefinition(w http.ResponseWriter, r *http.Request) (schema.User,
	schema.ClusterEnvironmentDefinition, bool) {
	return lookupEnvironmentDefinition(w, r, false)
}

// Cloning, placement and deployment can use a public definition without
// granting write access to it. A private share only permits reading it.
func requestedEnvironmentSource(w http.ResponseWriter, r *http.Request) (schema.User,
	schema.ClusterEnvironmentDefinition, bool) {
	return lookupEnvironmentDefinition(w, r, true)
}

func lookupEnvironmentDefinition(w http.ResponseWriter, r *http.Request, allowPublicSource bool) (schema.User,
	schema.ClusterEnvironmentDefinition, bool) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return schema.User{}, schema.ClusterEnvironmentDefinition{}, false
	}
	name, _ := GetArg(r, "name")
	record, found := clusterEnvironmentDefinitionStore().Get(name)
	allowed := (allowPublicSource && record.Public) ||
		environmentAccessible(user, record.Owner, record.Public, record.SharedTo, r.Method)
	if !found || !allowed {
		ErrorJson(w, http.StatusNotFound, "not_found", "environment not found")
		return schema.User{}, schema.ClusterEnvironmentDefinition{}, false
	}
	return user, record, true
}

// EnvironmentDefinitions lists reusable configuration, never node-local
// runtime environments.
func (Cluster) EnvironmentDefinitions(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	items := visibleDefinitions(user)
	counts := make(map[[2]string]int)
	now := time.Now()
	warnings := 0
	for _, record := range visibleDeployments(user) {
		counts[[2]string{record.Environment, record.EnvID}]++
		if _, level := deploymentWarning(record.ExpiresAt, now); level != "" {
			warnings++
		}
	}
	for index := range items {
		items[index].DeploymentCount = counts[[2]string{items[index].Name, items[index].ID}]
	}
	ResponseJson(w, schema.ListClusterEnvironmentDefinition{Items: items, Total: len(items), ExpiryWarningCount: warnings})
}

func visibleDefinitions(user schema.User) []schema.ClusterEnvironmentDefinition {
	records := clusterEnvironmentDefinitionStore().List("")
	items := records[:0]
	for _, record := range records {
		if environmentAccessible(user, record.Owner, record.Public, record.SharedTo, http.MethodGet) {
			items = append(items, record)
		}
	}
	return items
}

func visibleDeployments(user schema.User) []schema.ClusterEnvironmentRecord {
	records := clusterEnvironmentStore().List("")
	runs := records[:0]
	for _, record := range records {
		if record.EnvRevision > 0 && environmentAccessible(user, record.Owner, record.Public, record.SharedTo, http.MethodGet) {
			runs = append(runs, record)
		}
	}
	return runs
}

// A deployment remains visible independently of its source. Only link back
// to a definition the caller can read and whose original ID still matches.
func (Cluster) Deployments(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	visible := make(map[string]string)
	for _, def := range visibleDefinitions(user) {
		visible[def.Name] = def.ID
	}
	type summary struct {
		Version     string                            `json:"version,omitempty"`
		Detached    bool                              `json:"detached,omitempty"`
		Name        string                            `json:"name"`
		Environment string                            `json:"environment"`
		EnvRevision int                               `json:"envRevision"`
		State       string                            `json:"state"`
		Owner       string                            `json:"owner"`
		Public      bool                              `json:"public"`
		SharedTo    string                            `json:"sharedTo,omitempty"`
		TaskID      string                            `json:"taskId,omitempty"`
		Members     []schema.ClusterEnvironmentMember `json:"members,omitempty"`
		UpdatedAt   string                            `json:"updatedAt,omitempty"`
	}
	runs := visibleDeployments(user)
	refreshDeploymentStates(r, runs)
	items := make([]summary, 0, len(runs))
	for _, record := range runs {
		id, found := visible[record.Environment]
		items = append(items, summary{
			Version: record.Version, Detached: !found || id != record.EnvID,
			Name: record.Name, Environment: record.Environment, EnvRevision: record.EnvRevision,
			State: record.State, Owner: record.Owner, Public: record.Public, SharedTo: record.SharedTo, TaskID: record.TaskID,
			Members: record.Members, UpdatedAt: record.UpdatedAt,
		})
	}
	ResponseJson(w, map[string]interface{}{"items": items, "total": len(items)})
}

type environmentImportFile struct {
	Path  string                                      `json:"path"`
	Draft *schema.ClusterEnvironmentDefinitionRequest `json:"draft,omitempty"`
	Error string                                      `json:"error,omitempty"`
}

// ImportEnvironmentDefinition scans a single checkout. Only the selected
// draft is submitted to the create endpoint after review.
func (Cluster) ImportEnvironmentDefinition(w http.ResponseWriter, r *http.Request) {
	if _, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW); !ok {
		return
	}
	var source schema.EnvironmentDeploymentSource
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if err := GetData(r, &source); err != nil {
		ErrorJson(w, 400, "invalid_body", "expected a repository URL and optional ref")
		return
	}
	source.URL, source.Ref = strings.TrimSpace(source.URL), strings.TrimSpace(source.Ref)
	if err := validateEnvironmentRepository(&source); err != nil {
		ErrorJson(w, 422, "invalid_source", err.Error())
		return
	}
	if source.Path != "" && !isEnvironmentManifest(source.Path) {
		ErrorJson(w, 422, "invalid_source", "expected env.json or env.<project>.json in the repository root")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	directory, err := cloneEnvironmentRepository(ctx, source)
	if err != nil {
		ErrorJson(w, 422, "environment_import_failed", "cannot clone repository, check repository access and branch or tag")
		return
	}
	defer os.RemoveAll(directory)
	repository, _ := url.Parse(source.URL)
	entries, err := os.ReadDir(directory)
	if err != nil {
		ErrorJson(w, 422, "environment_import_failed", "cannot list repository files")
		return
	}
	// Always list all matches, but bound the total amount of JSON loaded
	// in one response. Remaining drafts can be requested by filename.
	remaining := int64(16 * maxEnvironmentManifestSize)
	files := make([]environmentImportFile, 0)
	for _, entry := range entries {
		if ctx.Err() != nil {
			ErrorJson(w, 408, "environment_import_failed", "repository scan timed out")
			return
		}
		name := entry.Name()
		if !isEnvironmentManifest(name) || (source.Path != "" && source.Path != name) || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		file := environmentImportFile{Path: name}
		switch {
		case info.Size() > maxEnvironmentManifestSize:
			file.Error = "environment manifest exceeds 1 MiB"
		case info.Size() <= remaining:
			remaining -= info.Size()
			data, err := os.ReadFile(filepath.Join(directory, name))
			if err != nil {
				file.Error = "cannot read environment manifest"
				break
			}
			draft, err := importedEnvironment(data, repository)
			if err != nil {
				file.Error = err.Error()
				break
			}
			if draft.Name == "" {
				draft.Name = strings.TrimPrefix(strings.TrimSuffix(name, ".json"), "env.")
			}
			file.Draft = &draft
		}
		files = append(files, file)
	}
	ResponseJson(w, map[string]any{"files": files})
}

func isEnvironmentManifest(name string) bool {
	if name == "env.json" {
		return true
	}
	return filepath.Base(name) == name && strings.HasPrefix(name, "env.") &&
		strings.HasSuffix(name, ".json") && len(name) > len("env..json")
}

func importedEnvironment(data []byte, repository *url.URL) (schema.ClusterEnvironmentDefinitionRequest, error) {
	var draft schema.ClusterEnvironmentDefinitionRequest
	var envelope struct {
		Name       string          `json:"name"`
		Parameters json.RawMessage `json:"parameters"`
	}
	if len(data) > maxEnvironmentManifestSize || json.Unmarshal(data, &envelope) != nil {
		return draft, errors.New("expected an environment JSON document up to 1 MiB")
	}
	if envelope.Parameters != nil {
		data = envelope.Parameters
	}
	var spec schema.ClusterEnvironmentCreate
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&spec); err != nil {
		return draft, fmt.Errorf("invalid environment manifest: %w", err)
	}
	// Preserve omitted fields and explicit empty arrays, which have different
	// inheritance semantics for instance disks and networks.
	var params map[string]any
	decoder = json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&params); err != nil || params == nil {
		return draft, errors.New("expected an environment parameters object")
	}
	delete(params, "name")
	clearEnvironmentPlacement(params)
	if project, ok := params["project"].(map[string]any); ok && spec.Project.Url != "" {
		httpsURL, err := importedProjectURL(spec.Project.Url, repository)
		if err != nil {
			return draft, err
		}
		project["url"] = httpsURL
		// Preserve an automation repository's inherited SSH key when the
		// project itself switches to HTTPS.
		if auto, ok := project["auto"].(map[string]any); ok && spec.Project.Auto != nil &&
			sshRepository(spec.Project.Auto.Url) && spec.Project.Auto.Auth.Type == "" && spec.Project.Auth.SecretRef != "" {
			auto["auth"] = project["auth"]
		}
		delete(project, "auth")
	}
	networks, _ := params["networks"].([]any)
	for _, raw := range networks {
		network, _ := raw.(map[string]any)
		delete(network, "vni")
		delete(network, "segments")
	}
	if len(params) == 0 {
		return draft, errors.New("no environment parameters found")
	}
	clean, err := json.Marshal(params)
	if err != nil || bytes.Contains(clean, []byte("PRIVATE KEY-----")) {
		return draft, errors.New("use a secret reference instead of a private key")
	}
	draft.Name = strings.TrimSpace(envelope.Name)
	draft.Parameters = clean
	return draft, nil
}

// CreateEnvironmentDefinition saves parameters without allocating resources.
func (Cluster) CreateEnvironmentDefinition(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return
	}
	request := schema.ClusterEnvironmentDefinitionRequest{}
	if err := GetData(r, &request); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
		return
	}
	if err := validateDefinitionRequest(&request); err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_environment", err.Error())
		return
	}
	if !validateShare(w, user.Name, request.Public != nil && *request.Public, request.SharedTo) {
		return
	}
	now := time.Now().UTC().Format(time.RFC3339)
	record := schema.ClusterEnvironmentDefinition{
		Version:  libstar.GenUUID(),
		SharedTo: request.SharedTo,
		ID:       libstar.GenUUID(), Name: request.Name, Owner: user.Name, Revision: 1, Source: request.Source,
		Public:     request.Public != nil && *request.Public,
		Parameters: append(json.RawMessage(nil), request.Parameters...), CreatedAt: now, UpdatedAt: now,
	}
	if err := clusterEnvironmentDefinitionStore().Add(record); err != nil {
		if errors.Is(err, os.ErrExist) {
			ErrorJson(w, http.StatusConflict, "already_exists", "environment already exists")
			return
		}
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	setVersion(w, record.Version)
	w.WriteHeader(http.StatusCreated)
	ResponseJson(w, record)
}

func (Cluster) EnvironmentDefinition(w http.ResponseWriter, r *http.Request) {
	user, record, ok := requestedEnvironmentDefinition(w, r)
	if ok {
		setVersion(w, record.Version)
		record.DeploymentCount = len(environmentDeployments(user, record))
		ResponseJson(w, record)
	}
}

func (Cluster) UpdateEnvironmentDefinition(w http.ResponseWriter, r *http.Request) {
	_, current, ok := requestedEnvironmentDefinition(w, r)
	if !ok {
		return
	}
	request := schema.ClusterEnvironmentDefinitionRequest{Name: current.Name}
	if err := GetData(r, &request); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
		return
	}
	request.Name = current.Name
	if err := validateDefinitionRequest(&request); err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_environment", err.Error())
		return
	}
	if !validateShare(w, current.Owner, request.Public != nil && *request.Public, request.SharedTo) {
		return
	}
	if !matchVersion(w, r, current.Version, request.Version) || !parameterOps.begin(w, current.Name) {
		return
	}
	defer parameterOps.release(current.Name)
	record, err := clusterEnvironmentDefinitionStore().Replace(current, request)
	if err != nil {
		if versionConflict(w, err) {
			return
		}
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	setVersion(w, record.Version)
	ResponseJson(w, record)
}

func environmentDeployments(user schema.User, def schema.ClusterEnvironmentDefinition) []schema.ClusterEnvironmentRecord {
	items := make([]schema.ClusterEnvironmentRecord, 0)
	for _, item := range clusterEnvironmentStore().List("") {
		if item.Environment == def.Name && item.EnvID == def.ID && item.EnvRevision > 0 &&
			environmentAccessible(user, item.Owner, item.Public, item.SharedTo, http.MethodGet) {
			items = append(items, item)
		}
	}
	return items
}

func (Cluster) DeleteEnvironmentDefinition(w http.ResponseWriter, r *http.Request) {
	_, record, ok := requestedEnvironmentDefinition(w, r)
	if !ok {
		return
	}
	if !matchVersion(w, r, record.Version, "") || !parameterOps.begin(w, record.Name) {
		return
	}
	defer parameterOps.release(record.Name)
	if _, err := clusterEnvironmentDefinitionStore().Del(record); err != nil {
		if versionConflict(w, err) {
			return
		}
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	ResponseMsg(w, 0, "success")
}

func (Cluster) CloneEnvironmentDefinition(w http.ResponseWriter, r *http.Request) {
	user, source, ok := requestedEnvironmentSource(w, r)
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
	request := schema.ClusterEnvironmentDefinitionRequest{
		Name: body.Name, Source: source.Source,
		Parameters: append(json.RawMessage(nil), source.Parameters...),
	}
	if err := validateDefinitionRequest(&request); err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_environment", err.Error())
		return
	}
	now := time.Now().UTC().Format(time.RFC3339)
	copy := schema.ClusterEnvironmentDefinition{Version: libstar.GenUUID(), ID: libstar.GenUUID(), Name: request.Name, Owner: user.Name, Revision: 1,
		Source: request.Source, Parameters: request.Parameters, CreatedAt: now, UpdatedAt: now}
	if err := clusterEnvironmentDefinitionStore().Add(copy); err != nil {
		if errors.Is(err, os.ErrExist) {
			ErrorJson(w, http.StatusConflict, "already_exists", "environment already exists")
			return
		}
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	setVersion(w, copy.Version)
	w.WriteHeader(http.StatusCreated)
	ResponseJson(w, copy)
}

func cloneEnvironmentRepository(ctx context.Context, source schema.EnvironmentDeploymentSource) (string, error) {
	directory, err := os.MkdirTemp("", "polarstar-env-source-")
	if err != nil {
		return "", err
	}
	args := []string{"clone", "--depth", "1"}
	if strings.TrimSpace(source.Ref) != "" {
		args = append(args, "--branch", strings.TrimSpace(source.Ref), "--single-branch")
	}
	args = append(args, strings.TrimSpace(source.URL), directory)
	command := exec.CommandContext(ctx, "git", args...)
	command.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	if out, err := command.CombinedOutput(); err != nil {
		os.RemoveAll(directory)
		return "", fmt.Errorf("clone deployment source: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return directory, nil
}

var readEnvironmentDeploymentSource = readGitEnvironmentDeploymentSource

func readGitEnvironmentDeploymentSource(ctx context.Context,
	source schema.EnvironmentDeploymentSource) ([]byte, error) {
	if err := validateDeploymentSource(&source); err != nil {
		return nil, err
	}
	directory, err := cloneEnvironmentRepository(ctx, source)
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(directory)
	directory, err = filepath.EvalSymlinks(directory)
	if err != nil {
		return nil, err
	}
	path := filepath.Join(directory, filepath.Clean(source.Path))
	path, err = filepath.EvalSymlinks(path)
	if err != nil {
		return nil, fmt.Errorf("resolve deployment manifest: %w", err)
	}
	relative, err := filepath.Rel(directory, path)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return nil, errors.New("deployment manifest resolves outside the repository")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("read deployment manifest: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() > maxEnvironmentManifestSize {
		return nil, errors.New("deployment manifest is not a regular JSON file or is too large")
	}
	return os.ReadFile(path)
}

func mergeEnvironmentParameters(base, patch, overrides []byte) ([]byte, error) {
	var left, right map[string]interface{}
	if len(bytes.TrimSpace(base)) == 0 {
		base = []byte(`{}`)
	}
	if len(bytes.TrimSpace(patch)) == 0 {
		patch = []byte(`{}`)
	}
	if err := json.Unmarshal(base, &left); err != nil || left == nil {
		return nil, errors.New("deployment manifest must be a JSON object")
	}
	if err := json.Unmarshal(patch, &right); err != nil || right == nil {
		return nil, errors.New("environment parameters and overrides must be JSON objects")
	}
	var merge func(map[string]interface{}, map[string]interface{})
	merge = func(dst, src map[string]interface{}) {
		for key, value := range src {
			if value == nil {
				delete(dst, key)
				continue
			}
			child, childOK := value.(map[string]interface{})
			current, currentOK := dst[key].(map[string]interface{})
			if childOK && currentOK {
				merge(current, child)
				continue
			}
			dst[key] = value
		}
	}
	merge(left, right)
	clearEnvironmentPlacement(left)
	if len(overrides) != 0 {
		var changes map[string]any
		if err := json.Unmarshal(overrides, &changes); err != nil || changes == nil {
			return nil, errors.New("deployment overrides must be a JSON object")
		}
		merge(left, changes)
	}
	return json.Marshal(left)
}

func resolveEnvironmentDeployment(ctx context.Context, definition schema.ClusterEnvironmentDefinition,
	request schema.ClusterEnvironmentDeploymentCreate) (schema.ClusterEnvironmentCreate,
	*schema.EnvironmentDeploymentSource, error) {
	if request.Parameters != nil {
		if request.Source != nil || request.Overrides != nil || len(request.Parameters) > maxEnvironmentManifestSize {
			return schema.ClusterEnvironmentCreate{}, nil, errors.New("provide a complete parameter snapshot up to 1 MiB without source or overrides")
		}
		definition.Parameters = request.Parameters
		definition.Source = nil
	}
	source := request.Source
	if source == nil {
		source = definition.Source
	}
	manifest := []byte(`{}`)
	var err error
	if source != nil {
		manifest, err = readEnvironmentDeploymentSource(ctx, *source)
		if err != nil {
			return schema.ClusterEnvironmentCreate{}, nil, err
		}
	}
	resolved, err := mergeEnvironmentParameters(manifest, definition.Parameters, request.Overrides)
	if err != nil {
		return schema.ClusterEnvironmentCreate{}, nil, err
	}
	var spec schema.ClusterEnvironmentCreate
	decoder := json.NewDecoder(io.LimitReader(bytes.NewReader(resolved), maxEnvironmentManifestSize))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&spec); err != nil {
		return schema.ClusterEnvironmentCreate{}, nil, fmt.Errorf("invalid resolved deployment: %w", err)
	}
	spec.Name = strings.TrimSpace(request.Name)
	if request.Node != "" {
		spec.Node = strings.TrimSpace(request.Node)
	}
	for _, key := range spec.SSHKeys {
		key = strings.TrimSpace(key)
		if key != "" && (!validSSHPublicKey(key) || strings.ContainsAny(key, "\r\n") || strings.Contains(key, "PRIVATE KEY-----")) {
			return schema.ClusterEnvironmentCreate{}, nil, errors.New("invalid SSH public key")
		}
	}
	if len(request.MemberNodes) > 0 {
		assigned := 0
		for i := range spec.Members {
			member := &spec.Members[i]
			if node, ok := request.MemberNodes[strings.TrimSpace(member.Name)]; ok {
				member.Node = strings.TrimSpace(node)
				assigned++
			}
		}
		if assigned != len(request.MemberNodes) {
			return schema.ClusterEnvironmentCreate{}, nil, errors.New("placement refers to an unknown instance")
		}
	}
	// A repository manifest is reusable input, not an allocation ledger. Each
	// Deployment gets its own VNI even when several runs use the same Env.
	for index := range spec.Networks {
		spec.Networks[index].VNI = 0
		spec.Networks[index].Segments = nil
	}
	return spec, source, nil
}

// Deployment overrides replace the members array as a whole. Preserve an
// explicit empty disk list (opt out of inheritance) when editing another field.
type deploymentMemberDefaults struct {
	Name      string                       `json:"name"`
	Template  string                       `json:"template,omitempty"`
	Image     string                       `json:"image,omitempty"`
	Clone     string                       `json:"clone,omitempty"`
	Labels    map[string]string            `json:"labels,omitempty"`
	Resources schema.EnvironmentResources  `json:"resources"`
	DataDisks []schema.EnvironmentDataDisk `json:"dataDisks"`
	Networks  []string                     `json:"networks"`
}

// EnvironmentPlacement returns editable defaults from the resolved manifest.
// It neither allocates resources nor reads any private key from the catalog.
func (Cluster) EnvironmentPlacement(w http.ResponseWriter, r *http.Request) {
	user, definition, ok := requestedEnvironmentSource(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	spec, _, err := resolveEnvironmentDeployment(ctx, definition, schema.ClusterEnvironmentDeploymentCreate{})
	if err != nil {
		ErrorJson(w, 422, "invalid_deployment", err.Error())
		return
	}
	members := make([]string, 0, len(spec.Members))
	instances := make([]deploymentMemberDefaults, 0, len(spec.Members))
	for _, member := range spec.Members {
		members = append(members, strings.TrimSpace(member.Name))
		instances = append(instances, deploymentMemberDefaults{
			Name: member.Name, Template: member.Template, Image: member.Image, Clone: member.Clone,
			Labels: member.Labels, Resources: member.Resources, DataDisks: member.DataDisks, Networks: member.Networks,
		})
	}
	nodes := []string{}
	for _, node := range service.SERVICE.Cluster.List() {
		if node.Status.State != schema.NodeStateReady || !clusterNodePlacementVisible(user, node) {
			continue
		}
		if _, _, _, err := validateClusterEnvironmentNode(node.Name); err == nil {
			nodes = append(nodes, node.Name)
		}
	}
	ResponseJson(w, map[string]any{
		"members": members, "nodes": nodes, "envId": definition.ID, "envRevision": definition.Revision,
		"defaults": map[string]any{
			"template": spec.Template, "image": spec.Image, "clone": spec.Clone,
			"ttl": spec.TTL, "expiresAt": spec.ExpiresAt, "executionTimeout": spec.ExecutionTimeout,
			"project": spec.Project, "sshKeys": spec.SSHKeys, "labels": spec.Labels, "dataDisks": spec.DataDisks,
			"members": instances, "networks": spec.Networks, "resources": spec.Resources, "links": spec.Links,
		},
	})
}

func (Cluster) CreateEnvironmentDeployment(w http.ResponseWriter, r *http.Request) {
	user, definition, ok := requestedEnvironmentSource(w, r)
	if !ok {
		return
	}
	request := schema.ClusterEnvironmentDeploymentCreate{}
	if err := GetData(r, &request); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
		return
	}
	if !validateShare(w, user.Name, request.Public, request.SharedTo) {
		return
	}
	request.Name = strings.TrimSpace(request.Name)
	if !service.ValidCatalogName(request.Name) {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_name", "a valid deployment name is required")
		return
	}
	if request.Source != nil {
		if err := validateDeploymentSource(request.Source); err != nil {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_source", err.Error())
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	spec, source, err := resolveEnvironmentDeployment(ctx, definition, request)
	if err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_deployment", err.Error())
		return
	}
	if err := validateProjectKeys(spec.Project); err != nil {
		ErrorJson(w, 422, "invalid_auth", err.Error())
		return
	}
	if request.Parameters != nil && request.EnvRevision != 0 {
		if request.EnvID != definition.ID || request.EnvRevision < 1 || request.EnvRevision > definition.Revision {
			ErrorJson(w, 409, "invalid_revision", "the source environment has been replaced")
			return
		}
		definition.Revision = request.EnvRevision
	}
	Cluster{}.createClusterDeployment(w, r, user, spec, definition, source, request.Public, request.SharedTo)
}

func (Cluster) EnvironmentDeployments(w http.ResponseWriter, r *http.Request) {
	user, definition, ok := requestedEnvironmentDefinition(w, r)
	if !ok {
		return
	}
	items := environmentDeployments(user, definition)
	refreshDeploymentStates(r, items)
	ResponseJson(w, map[string]interface{}{"items": items, "total": len(items)})
}

// SetEnvironmentVisibility updates the selected parameter set or deployment
// without replacing its configuration or changing ownership.
func (Cluster) SetEnvironmentVisibility(w http.ResponseWriter, r *http.Request) {
	var owner, version, name string
	guard := &parameterOps
	var save func(bool, string) error
	if _, nested := GetArg(r, "deployment"); nested {
		_, record, ok := requestedClusterEnvironment(w, r)
		if !ok {
			return
		}
		owner, version, name = record.Owner, record.Version, record.Name
		guard = &deploymentOps
		save = func(public bool, sharedTo string) error {
			return clusterEnvironmentStore().SetVisibility(record, public, sharedTo)
		}
	} else {
		_, definition, ok := requestedEnvironmentDefinition(w, r)
		if !ok {
			return
		}
		owner, version, name = definition.Owner, definition.Version, definition.Name
		save = func(public bool, sharedTo string) error {
			return clusterEnvironmentDefinitionStore().SetVisibility(definition, public, sharedTo)
		}
	}
	var body struct {
		Version  string `json:"version,omitempty"`
		Public   *bool  `json:"public"`
		SharedTo string `json:"sharedTo,omitempty"`
	}
	if err := GetData(r, &body); err != nil || body.Public == nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", "public must be a boolean")
		return
	}
	if !validateShare(w, owner, *body.Public, body.SharedTo) {
		return
	}
	if !matchVersion(w, r, version, body.Version) || !guard.begin(w, name) {
		return
	}
	defer guard.release(name)
	if err := save(*body.Public, body.SharedTo); err != nil {
		if versionConflict(w, err) {
			return
		}
		if errors.Is(err, os.ErrNotExist) {
			ErrorJson(w, http.StatusNotFound, "not_found", "environment or deployment not found")
			return
		}
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	body.Version = ""
	ResponseJson(w, body)
}
