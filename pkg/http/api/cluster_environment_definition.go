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
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/gorilla/mux"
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

func validateDeploymentSource(source *schema.EnvironmentDeploymentSource) error {
	if source == nil {
		return nil
	}
	repository, err := url.Parse(strings.TrimSpace(source.URL))
	if err != nil || repository.Scheme != "https" || repository.Host == "" ||
		repository.User != nil || repository.RawQuery != "" || repository.Fragment != "" {
		return errors.New("source.url must be an HTTPS Git repository without embedded credentials")
	}
	path := filepath.Clean(strings.TrimSpace(source.Path))
	if path == "." || filepath.IsAbs(path) || path == ".." || strings.HasPrefix(path, ".."+string(filepath.Separator)) {
		return errors.New("source.path must stay inside the repository")
	}
	if !strings.HasSuffix(strings.ToLower(path), ".json") {
		return errors.New("source.path must be a JSON file")
	}
	if strings.ContainsAny(source.Ref, "\x00\r\n") {
		return errors.New("source.ref contains invalid characters")
	}
	return nil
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
	delete(object, "name")
	clean, err := json.Marshal(object)
	if err != nil {
		return err
	}
	request.Parameters = clean
	return nil
}

func definitionVisible(user schema.User, owner string, write bool) bool {
	if isManagerAdmin(user) {
		return true
	}
	if user.Token != "" && write && HasScope(user, service.ScopeClusterRW) {
		return true
	}
	return normalizeResourceOwner(owner) == user.Name
}

func requestedEnvironmentDefinition(w http.ResponseWriter, r *http.Request) (schema.User,
	schema.ClusterEnvironmentDefinition, bool) {
	user, ok := authorizeClusterOwnerWrite(w, r, service.ScopeEnvRW)
	if !ok {
		return schema.User{}, schema.ClusterEnvironmentDefinition{}, false
	}
	name, _ := GetArg(r, "name")
	record, found := clusterEnvironmentDefinitionStore().Get(name)
	if !found || !definitionVisible(user, record.Owner, r.Method != http.MethodGet) {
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
	owner := user.Name
	if IsAdmin(user) || CanReadCluster(user) {
		owner = ""
	}
	items := clusterEnvironmentDefinitionStore().List(owner)
	for index := range items {
		items[index].DeploymentCount = len(environmentDeployments(items[index].Name))
	}
	ResponseJson(w, schema.ListClusterEnvironmentDefinition{Items: items, Total: len(items)})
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
	now := time.Now().UTC().Format(time.RFC3339)
	record := schema.ClusterEnvironmentDefinition{
		Name: request.Name, Owner: user.Name, Revision: 1, Source: request.Source,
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
	w.WriteHeader(http.StatusCreated)
	ResponseJson(w, record)
}

func (Cluster) EnvironmentDefinition(w http.ResponseWriter, r *http.Request) {
	_, record, ok := requestedEnvironmentDefinition(w, r)
	if ok {
		record.DeploymentCount = len(environmentDeployments(record.Name))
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
	record, err := clusterEnvironmentDefinitionStore().Replace(current.Name, request)
	if err != nil {
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	ResponseJson(w, record)
}

func environmentDeployments(name string) []schema.ClusterEnvironmentRecord {
	items := make([]schema.ClusterEnvironmentRecord, 0)
	for _, item := range clusterEnvironmentStore().List("") {
		if item.Environment == name {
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
	if len(environmentDeployments(record.Name)) > 0 {
		ErrorJson(w, http.StatusConflict, "environment_in_use", "delete the environment deployments first")
		return
	}
	if _, err := clusterEnvironmentDefinitionStore().Del(record.Name); err != nil {
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	ResponseMsg(w, 0, "success")
}

func (Cluster) CloneEnvironmentDefinition(w http.ResponseWriter, r *http.Request) {
	user, source, ok := requestedEnvironmentDefinition(w, r)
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
	copy := schema.ClusterEnvironmentDefinition{Name: request.Name, Owner: user.Name, Revision: 1,
		Source: request.Source, Parameters: request.Parameters, CreatedAt: now, UpdatedAt: now}
	if err := clusterEnvironmentDefinitionStore().Add(copy); err != nil {
		if errors.Is(err, os.ErrExist) {
			ErrorJson(w, http.StatusConflict, "already_exists", "environment already exists")
			return
		}
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	w.WriteHeader(http.StatusCreated)
	ResponseJson(w, copy)
}

var readEnvironmentDeploymentSource = readGitEnvironmentDeploymentSource

func readGitEnvironmentDeploymentSource(ctx context.Context,
	source schema.EnvironmentDeploymentSource) ([]byte, error) {
	if err := validateDeploymentSource(&source); err != nil {
		return nil, err
	}
	directory, err := os.MkdirTemp("", "polarstar-env-source-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(directory)
	args := []string{"clone", "--depth", "1"}
	if strings.TrimSpace(source.Ref) != "" {
		args = append(args, "--branch", strings.TrimSpace(source.Ref), "--single-branch")
	}
	args = append(args, strings.TrimSpace(source.URL), directory)
	command := exec.CommandContext(ctx, "git", args...)
	command.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	if out, err := command.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("clone deployment source: %w: %s", err, strings.TrimSpace(string(out)))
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

func mergeJSONObjects(base, patch []byte) ([]byte, error) {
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
	return json.Marshal(left)
}

func resolveEnvironmentDeployment(ctx context.Context, definition schema.ClusterEnvironmentDefinition,
	request schema.ClusterEnvironmentDeploymentCreate) (schema.ClusterEnvironmentCreate,
	*schema.EnvironmentDeploymentSource, error) {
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
	resolved, err := mergeJSONObjects(manifest, definition.Parameters)
	if err == nil {
		resolved, err = mergeJSONObjects(resolved, request.Overrides)
	}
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
	// A repository manifest is reusable input, not an allocation ledger. Each
	// Deployment gets its own VNI even when several runs use the same Env.
	for index := range spec.Networks {
		spec.Networks[index].VNI = 0
		spec.Networks[index].Segments = nil
	}
	return spec, source, nil
}

func (Cluster) CreateEnvironmentDeployment(w http.ResponseWriter, r *http.Request) {
	user, definition, ok := requestedEnvironmentDefinition(w, r)
	if !ok {
		return
	}
	request := schema.ClusterEnvironmentDeploymentCreate{}
	if err := GetData(r, &request); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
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
	Cluster{}.createClusterDeployment(w, r, user, spec, definition.Name, definition.Revision, source)
}

func (Cluster) EnvironmentDeployments(w http.ResponseWriter, r *http.Request) {
	_, definition, ok := requestedEnvironmentDefinition(w, r)
	if !ok {
		return
	}
	items := environmentDeployments(definition.Name)
	ResponseJson(w, map[string]interface{}{"items": items, "total": len(items)})
}

func nestedDeployment(w http.ResponseWriter, r *http.Request,
	handler func(http.ResponseWriter, *http.Request)) {
	_, definition, ok := requestedEnvironmentDefinition(w, r)
	if !ok {
		return
	}
	deployment, _ := GetArg(r, "deployment")
	record, found := clusterEnvironmentStore().Get(deployment)
	if !found || record.Environment != definition.Name {
		ErrorJson(w, http.StatusNotFound, "not_found", "deployment not found")
		return
	}
	vars := mux.Vars(r)
	vars["name"] = deployment
	handler(w, mux.SetURLVars(r, vars))
}

func (Cluster) EnvironmentDeployment(w http.ResponseWriter, r *http.Request) {
	nestedDeployment(w, r, Cluster{}.ClusterEnvironment)
}

func (Cluster) EnvironmentDeploymentLog(w http.ResponseWriter, r *http.Request) {
	nestedDeployment(w, r, Cluster{}.ClusterEnvironmentLog)
}

func (Cluster) DeleteEnvironmentDeployment(w http.ResponseWriter, r *http.Request) {
	nestedDeployment(w, r, Cluster{}.DeleteClusterEnvironment)
}

func (Cluster) RetryEnvironmentDeployment(w http.ResponseWriter, r *http.Request) {
	nestedDeployment(w, r, Cluster{}.RetryClusterEnvironment)
}

func (Cluster) RenewEnvironmentDeployment(w http.ResponseWriter, r *http.Request) {
	nestedDeployment(w, r, Cluster{}.RenewClusterEnvironment)
}
