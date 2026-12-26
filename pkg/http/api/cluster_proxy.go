package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/gorilla/mux"
)

// Proxy forwards a request to one node after applying manager policy. It is the
// default write path of the multi-node design: the manager authenticates the
// caller, swaps the credential for the node's service token and copies the
// request/response without synthesizing resource logic. Typed manager
// endpoints remain for cluster-only semantics (aggregated reads, placement).
//
// Path shape: /api/v1/nodes/{node}/proxy/api/... or .../proxy/ext/...
// Idempotency-Key and X-LightStar-Request-Id are passed through unchanged so
// the node's own deduplication and audit records line up with the manager.
type proxyResourceRef struct {
	kind        string
	createdKind string
	id          string
	name        string
	collection  bool
	guestPart   string // a device or snapshot belongs to the VM, not a separate ledger entry
}

func proxyResourceRefFor(target string, r *http.Request) proxyResourceRef {
	if id, part := guestMutation(r.Method, target); part != "" {
		return proxyResourceRef{kind: clusterResourceInstance, id: id, guestPart: part}
	}
	parts := strings.Split(strings.Trim(target, "/"), "/")
	if len(parts) < 3 || parts[0] != "api" || parts[1] != "v1" {
		return proxyResourceRef{}
	}
	if parts[2] == "node" {
		if len(parts) < 4 {
			return proxyResourceRef{}
		}
		if parts[3] == "identity" || parts[3] == "facts" {
			return proxyResourceRef{kind: clusterResourceNode, id: nodeNameFromProxy(r)}
		}
		// Image data is streamed by the node API under /node/images/{name}/data;
		// map it to the image resource so owner-scoped callers (and manager
		// guest self-service) can download only images visible to them.
		if parts[3] == "images" && len(parts) >= 5 {
			return proxyResourceRef{kind: clusterResourceImage, id: parts[4], name: parts[4]}
		}
		kindByPath := map[string]string{
			"instances":    clusterResourceInstance,
			"networks":     clusterResourceNetwork,
			"datastores":   clusterResourceDatastore,
			"templates":    clusterResourceTemplate,
			"images":       clusterResourceImage,
			"environments": "environment",
		}
		kind, ok := kindByPath[parts[3]]
		if !ok {
			return proxyResourceRef{}
		}
		ref := proxyResourceRef{kind: kind, collection: len(parts) == 4}
		if ref.collection {
			ref.id = strings.TrimSpace(r.URL.Query().Get("name"))
			ref.name = ref.id
		}
		if len(parts) > 4 && parts[4] != "" {
			ref.id, ref.name = parts[4], parts[4]
		}
		return ref
	}
	kind := ""
	switch parts[2] {
	case "network":
		kind = clusterResourceNetwork
	case "datastore":
		kind = clusterResourceDatastore
	case "template":
		kind = clusterResourceTemplate
	case "image":
		kind = clusterResourceImage
	case "secret":
		kind = clusterResourceSecret
	case "environment":
		kind = "environment"
	case "instance":
		kind = "instance"
	default:
		return proxyResourceRef{}
	}
	ref := proxyResourceRef{kind: kind, collection: len(parts) == 3}
	if len(parts) > 3 && parts[3] != "" {
		ref.id = parts[3]
		ref.name = parts[3]
	}
	if kind == clusterResourceInstance && len(parts) > 4 && parts[4] == "export" {
		ref.createdKind = clusterResourceImage
	}
	// Catalog import/upload endpoints create a named resource even though
	// their URL has an action suffix. Treat them as collection writes so the
	// owner is recorded after the node confirms success.
	if (kind == clusterResourceImage && len(parts) > 3 &&
		(parts[3] == "upload" || parts[3] == "download")) ||
		(kind == clusterResourceSecret && len(parts) > 3 && parts[3] == "import") {
		ref.collection = true
		ref.id = strings.TrimSpace(r.URL.Query().Get("name"))
		ref.name = ref.id
	}
	if ref.collection {
		ref.id = strings.TrimSpace(r.URL.Query().Get("name"))
		ref.name = ref.id
	}
	return ref
}

func nodeNameFromProxy(r *http.Request) string {
	return strings.TrimSpace(mux.Vars(r)["node"])
}

func proxyOwnerGuard(w http.ResponseWriter, r *http.Request, node string, target string) (proxyResourceRef, schema.User, bool) {
	ref := proxyResourceRefFor(target, r)
	if strings.HasPrefix(target, nodeCertificatePath) {
		ErrorJson(w, http.StatusForbidden, "forbidden", "use the manager certificate endpoint")
		return ref, schema.User{}, false
	}
	if strings.Contains(target, "/bootstrap/runs/") {
		ErrorJson(w, http.StatusForbidden, "forbidden", "use the environment bootstrap API")
		return ref, schema.User{}, false
	}
	user, ok := GetUser(r)
	if !ok {
		ErrorJson(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return ref, schema.User{}, false
	}
	if strings.HasSuffix(strings.TrimSuffix(target, "/"), "/owner") && r.Method == http.MethodPut {
		ErrorJson(w, http.StatusForbidden, "forbidden", "use the manager ownership endpoint")
		return ref, schema.User{}, false
	}
	if isManagerAdmin(user) {
		return ref, user, true
	}
	// Private deploy-key material is never exposed through the generic node
	// proxy, even for an owner: public-key download is the only secret read the
	// catalog uses. Internal catalog copy reads the private key from the node
	// directly with the service token, not through this proxy. This also blocks
	// a read-only/public-secret bypass of the node handler's secret:rw scope.
	if ref.guestPart == "" && strings.HasSuffix(strings.TrimSuffix(target, "/"), "/private-key") {
		ErrorJson(w, http.StatusForbidden, "forbidden",
			"private deploy key material is not available through the node proxy")
		return ref, schema.User{}, false
	}
	// Environment preflight is a read-only POST probe for the create wizard.
	// Manager guest password sessions and tokens carrying env:rw (or
	// cluster:rw) may use it; it does not create or modify a resource.
	if isEnvironmentPreflight(target, r) &&
		(isManagerGuestSession(user) || (user.Token != "" && HasAnyScope(user, service.ScopeEnvRW, service.ScopeClusterRW))) {
		return ref, user, true
	}
	guest := isManagerGuestSession(user)
	if user.Token == "" && !guest {
		ErrorJson(w, http.StatusForbidden, "forbidden", "node proxy requires an API token or administrator session")
		return ref, schema.User{}, false
	}
	if ref.guestPart != "" {
		if !guest && !HasAnyScope(user, service.ScopeClusterRW, service.ScopeGuestRW) {
			ErrorJson(w, http.StatusForbidden, "forbidden", "guest write access required")
			return ref, schema.User{}, false
		}
		// Resolve the live owner just like lifecycle writes, including VMs
		// created by automation before the manager ledger was populated.
		_, uuid, allowed := scopedGuestTarget(w, r, user, node, ref.id)
		if !allowed {
			return ref, schema.User{}, false
		}
		if uuid != ref.id {
			ErrorJson(w, http.StatusBadRequest, "invalid_id", "use the guest UUID")
			return ref, schema.User{}, false
		}
		return ref, user, true
	}
	if guest && strings.HasPrefix(target, "/api/v1/bundle/") {
		// Evidence-bundle IDs are node-local; only the owner of the bundle's
		// instance may read/delete it through this proxy. The collection
		// /api/v1/bundle stays unavailable.
		if !guestBundleOwnerAllowed(node, target, user.Name) {
			ErrorJson(w, http.StatusNotFound, "not_found", "bundle not found")
			return ref, schema.User{}, false
		}
		return ref, user, true
	}
	if ref.kind == "" {
		ErrorJson(w, http.StatusForbidden, "forbidden", "resource ownership is required")
		return ref, schema.User{}, false
	}
	if guest {
		switch ref.kind {
		case clusterResourceTemplate, clusterResourceImage, clusterResourceSecret:
		case clusterResourceInstance:
			// Own VM material only (export image, diagnostics, logs, ...).
			// Public visibility does not grant another guest's private
			// diagnostics or console data.
			if clusterResourceOwner(clusterResourceInstance, node, ref.id, "") != user.Name {
				ErrorJson(w, http.StatusNotFound, "instance_not_found", "instance not found")
				return ref, schema.User{}, false
			}
		default:
			ErrorJson(w, http.StatusForbidden, "forbidden",
				"guest sessions may only manage their own catalog resources and guests")
			return ref, schema.User{}, false
		}
	}
	read := r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions
	if !guest {
		hasClusterAccess := (read && CanReadCluster(user)) || (!read && HasScope(user, service.ScopeClusterRW))
		if !hasClusterAccess {
			var allowedScopes []string
			if read {
				allowedScopes = resourceScopesForKind(ref.kind)
			} else {
				allowedScopes = resourceWriteScopesForKind(ref.kind)
			}
			if len(allowedScopes) == 0 || !HasAnyScope(user, allowedScopes...) {
				ErrorJson(w, http.StatusForbidden, "forbidden",
					"the token scope does not allow this "+ref.kind+" operation")
				return ref, schema.User{}, false
			}
			if !read && ref.createdKind != "" {
				createdScopes := resourceWriteScopesForKind(ref.createdKind)
				if len(createdScopes) == 0 || !HasAnyScope(user, createdScopes...) {
					ErrorJson(w, http.StatusForbidden, "forbidden",
						"the token scope does not allow creating "+ref.createdKind+" resources")
					return ref, schema.User{}, false
				}
			}
		}
	}
	if ref.kind == "environment" {
		ErrorJson(w, http.StatusForbidden, "forbidden", "use the filtered cluster environment endpoint")
		return ref, schema.User{}, false
	}
	// A collection proxy would disclose records from every owner. Typed
	// aggregate endpoints provide the filtered collection view instead. The
	// node collection handlers ignore ?name=, so a GET that names an
	// owner-visible row must not be mistaken for an item read: only a POST
	// create may pass through as a collection request.
	if ref.collection {
		if r.Method != http.MethodPost {
			ErrorJson(w, http.StatusForbidden, "forbidden", "use the filtered cluster resource endpoint")
			return ref, schema.User{}, false
		}
		return ref, user, true
	}
	fallback := ""
	if ref.kind == clusterResourceNode {
		if item, exists := service.SERVICE.Cluster.Get(node); exists {
			fallback = item.Owner
		}
	}
	if _, ok := clusterResourceAllowed(w, r, ref.kind, node, ref.id, fallback); !ok {
		return ref, schema.User{}, false
	}
	return ref, user, true
}

// ManagerGuestProxyAllowed is the shared middleware and proxy route gate.
// The proxy still checks the owner and every referenced host resource.
func ManagerGuestProxyAllowed(r *http.Request) bool {
	path := r.URL.Path
	const marker = "/proxy/"
	index := strings.Index(path, marker)
	if !strings.HasPrefix(path, "/api/v1/nodes/") || index < 0 {
		return false
	}
	target := "/" + path[index+len(marker):]
	if _, part := guestMutation(r.Method, target); part != "" {
		return true
	}
	switch {
	case strings.HasPrefix(target, "/api/v1/template"):
		return true
	case strings.HasPrefix(target, "/api/v1/image"):
		return true
	case strings.HasPrefix(target, "/api/v1/secret"):
		return true
	case strings.HasPrefix(target, "/api/v1/node/images/"):
		return true
	case strings.HasPrefix(target, "/api/v1/instance/"):
		return true
	case strings.HasPrefix(target, "/api/v1/bundle/"):
		return true
	case strings.TrimSuffix(target, "/") == "/api/v1/environment/preflight":
		return true
	}
	return false
}

// guestBundleOwnerAllowed checks an evidence bundle's instance ownership before
// a guest password session may read or delete it through the proxy. Bundle IDs
// are random and node-local; ownership is resolved through the bundle's
// instance UUID and the manager ownership ledger.
func guestBundleOwnerAllowed(node, target, user string) bool {
	parts := strings.Split(strings.Trim(target, "/"), "/")
	if len(parts) < 4 || parts[0] != "api" || parts[1] != "v1" || parts[2] != "bundle" || parts[3] == "" {
		return false
	}
	clusterNode, ok := service.SERVICE.Cluster.Get(node)
	if !ok {
		return false
	}
	bundle := struct {
		InstanceUUID string `json:"instanceUUID"`
	}{}
	if err := nodeGetJSON(clusterNode, "/api/v1/bundle/"+url.PathEscape(parts[3]), &bundle); err != nil {
		return false
	}
	if bundle.InstanceUUID == "" {
		return false
	}
	return clusterResourceOwner(clusterResourceInstance, node, bundle.InstanceUUID, "") == user
}

// isEnvironmentPreflight recognizes the manager proxy path used by the create
// wizard's Test access action.
func isEnvironmentPreflight(target string, r *http.Request) bool {
	return r.Method == http.MethodPost &&
		strings.TrimSuffix(target, "/") == "/api/v1/environment/preflight"
}

// Resource ACLs belong to the manager. Keep workload fields (including
// publicKey) intact and leave the binary image upload stream untouched.
func prepareProxyResource(w http.ResponseWriter, r *http.Request, target string, ref *proxyResourceRef, user schema.User) bool {
	if r.Method != http.MethodPost && r.Method != http.MethodPut && r.Method != http.MethodPatch {
		return true
	}
	resourceEdit := (r.Method == http.MethodPut || r.Method == http.MethodPatch) && ref.kind != "" && ref.guestPart == ""
	if !ref.collection && ref.createdKind == "" && !resourceEdit &&
		strings.TrimSuffix(target, "/") != "/api/v1/node/automation/environments" {
		return true
	}
	if r.Body == nil || r.ContentLength == 0 || strings.TrimSuffix(target, "/") == "/api/v1/image/upload" {
		return true
	}
	const maxBody = 1 << 20
	data, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil || len(data) > maxBody {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", "cannot read resource request")
		return false
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(data, &body); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", "expected a JSON resource")
		return false
	}
	changed := false
	for field, raw := range body {
		switch strings.ToLower(field) {
		case "name":
			if ref.collection {
				var name string
				if json.Unmarshal(raw, &name) == nil && strings.TrimSpace(name) != "" {
					ref.id, ref.name = strings.TrimSpace(name), strings.TrimSpace(name)
				}
			}
			continue
		case "owner":
			var owner string
			if err := json.Unmarshal(raw, &owner); err != nil {
				ErrorJson(w, http.StatusBadRequest, "invalid_body", "owner must be a string")
				return false
			}
			if owner = strings.TrimSpace(owner); !isManagerAdmin(user) && owner != "" && owner != user.Name {
				ErrorJson(w, http.StatusForbidden, "forbidden", "cannot assign another owner")
				return false
			}
		case "public", "sharedto":
		default:
			continue
		}
		delete(body, field)
		changed = true
	}
	if changed {
		data, err = json.Marshal(body)
		if err != nil {
			ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
			return false
		}
	}
	// The node sees the manager's service token. Check the actual image
	// reference against the caller's rights on this node before forwarding.
	if ref.kind == clusterResourceTemplate && ref.collection && !isManagerAdmin(user) {
		var req templateRequest
		if err := json.Unmarshal(data, &req); err != nil {
			ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
			return false
		}
		if !clusterCatalogAllowed(user, clusterResourceImage, nodeNameFromProxy(r), req.Image) {
			ErrorJson(w, http.StatusNotFound, "not_found", "image not found")
			return false
		}
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	r.ContentLength = int64(len(data))
	return true
}

func (Cluster) Proxy(w http.ResponseWriter, r *http.Request) {
	prepareClusterRequest(w, r)
	// The pass-through reaches the node with its service token, which is
	// administrator-equivalent on the node's legacy /api/* paths. A read-only
	// password guest must not inherit that authority, so reject it before the
	// node lookup and keep the proxy limited to an administrator session or an
	// API token (whose resource scopes and ownership are checked below).
	if user, ok := GetUser(r); !ok {
		ErrorJson(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	} else if user.Token == "" && !IsAdmin(user) && !isManagerGuestSession(user) {
		ErrorJson(w, http.StatusForbidden, "forbidden",
			"node proxy requires an administrator session or an API token")
		return
	} else if isManagerGuestSession(user) && !ManagerGuestProxyAllowed(r) {
		ErrorJson(w, http.StatusForbidden, "forbidden",
			"guest sessions may only manage their own catalog resources and guests")
		return
	}
	name := strings.TrimSpace(mux.Vars(r)["node"])
	node, ok := service.SERVICE.Cluster.Get(name)
	if !ok {
		ErrorJson(w, http.StatusNotFound, "node_not_found", "node not found")
		return
	}
	if node.Disabled {
		ErrorJson(w, http.StatusConflict, "node_disabled", "node is disabled")
		return
	}
	if node.Status.State == schema.NodeStateUnreachable {
		ErrorJson(w, http.StatusServiceUnavailable, "node_unavailable", "node is unreachable")
		return
	}
	if node.Status.Quarantined || node.Status.State == schema.NodeStateQuarantined {
		ErrorJson(w, http.StatusConflict, "node_quarantined", "node is quarantined")
		return
	}
	if node.Status.Maintenance && r.Method != http.MethodGet && r.Method != http.MethodHead {
		ErrorJson(w, http.StatusConflict, "node_maintenance",
			"node is in maintenance; only reads and lifecycle operations are allowed")
		return
	}
	// A proxy request must not be forwarded back into a manager proxy. The
	// manager only sets depth=1, so any incoming value is a loop.
	if strings.TrimSpace(r.Header.Get("X-LightStar-Proxy-Depth")) != "" {
		ErrorJson(w, http.StatusConflict, "proxy_loop", "nested proxy requests are not allowed")
		return
	}
	if r.Header.Get("Upgrade") != "" {
		ErrorJson(w, http.StatusBadRequest, "unsupported",
			"WebSocket paths have dedicated routes; use /api/v1/nodes/{node}/proxy/ext/ws/...")
		return
	}

	target, ok := proxyTargetPath(r.URL.Path, name)
	if !ok {
		ErrorJson(w, http.StatusBadRequest, "invalid_proxy_path",
			"proxy path must start with /api/ or /ext/")
		return
	}
	if strings.HasPrefix(target, templateTransferPath) {
		ErrorJson(w, http.StatusForbidden, "forbidden", "template transfers require a direct node connection")
		return
	}
	ref, user, ok := proxyOwnerGuard(w, r, name, target)
	if !ok {
		return
	}
	if !prepareProxyResource(w, r, target, &ref, user) {
		return
	}
	if (ref.guestPart == "disk" || ref.guestPart == "interface") && r.Method == http.MethodPost && !isManagerAdmin(user) &&
		!guestAttachmentAllowed(w, r, node, user, ref.guestPart) {
		return
	}
	if r.Method == http.MethodPost {
		// Raw node creates can return an async task without guest UUIDs. Use
		// the manager's typed endpoints for quota admission and ownership.
		p := strings.TrimSuffix(target, "/")
		guestCreate := p == "/api/instance" || p == "/api/v1/instance" || p == "/api/v1/instance/batch" || p == "/api/v1/node/instances"
		deploymentCreate := p == "/api/v1/node/automation/environments" || p == "/api/v1/environment" ||
			(strings.HasPrefix(p, "/api/v1/environment/") && strings.HasSuffix(p, "/clone"))
		if guestCreate || (deploymentCreate && userQuota(user.Name) != (schema.UserQuota{})) {
			ErrorJson(w, http.StatusForbidden, "quota_requires_manager", "use the cluster instance or deployment endpoint")
			return
		}
		if ref.guestPart == "disk" {
			release, ok := admitGuestDisk(w, r, node, ref.id, user)
			if !ok {
				return
			}
			defer release()
		}
	}
	if err := CheckNodeAdmin(r.Context(), node); err != nil {
		writeClusterOpError(w, err)
		return
	}
	if err := injectProxyRerunCatalogAuth(r, name, target); err != nil {
		// A manager-managed environment must never rerun with the node's own
		// catalog when the owner's snapshot cannot be read: fail closed rather
		// than fall back to another account's credentials.
		ErrorJson(w, http.StatusInternalServerError, "catalog_auth", err.Error())
		return
	}
	base, err := url.Parse(strings.TrimRight(node.URL, "/"))
	if err != nil {
		ErrorJson(w, http.StatusBadGateway, "node_error", err.Error())
		return
	}
	base.Path = strings.TrimRight(base.Path, "/") + target
	base.RawQuery = r.URL.RawQuery
	query := r.URL.Query()
	for key := range query {
		switch strings.ToLower(key) {
		case "owner", "public", "sharedto":
			query.Del(key)
			base.RawQuery = query.Encode()
		}
	}

	req, err := http.NewRequestWithContext(r.Context(), r.Method, base.String(), r.Body)
	if err != nil {
		ErrorJson(w, http.StatusBadGateway, "node_error", err.Error())
		return
	}
	req.ContentLength = r.ContentLength
	copyProxyRequestHeaders(req.Header, r.Header)
	req.Header.Set("Authorization", "Bearer "+node.Token)
	req.Header.Set("X-LightStar-Proxy-Depth", "1")
	requestID := strings.TrimSpace(r.Header.Get("X-LightStar-Request-Id"))
	if requestID == "" {
		requestID = fmt.Sprintf("req-%d", time.Now().UnixNano())
	}
	req.Header.Set("X-LightStar-Request-Id", requestID)

	client, err := clusterHTTPClientFor(node)
	if err != nil {
		ErrorJson(w, http.StatusBadGateway, "node_unavailable", err.Error())
		return
	}
	if ref.guestPart == "snapshot" || proxyLongWrite(r.Method, target) {
		// Snapshots and image transfers can process an entire disk before the node
		// sends response headers; the normal 60s header deadline would cut a
		// legitimate transfer.
		client, err = clusterHTTPClientLongFor(node)
		if err != nil {
			ErrorJson(w, http.StatusBadGateway, "node_unavailable", err.Error())
			return
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		probe := asProbeError(classifyNetError(err))
		status := http.StatusBadGateway
		switch probe.code {
		case "node_timeout":
			status = http.StatusGatewayTimeout
		case "node_unavailable":
			status = http.StatusServiceUnavailable
		}
		ErrorJson(w, status, probe.code, probe.message)
		return
	}
	defer resp.Body.Close()

	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 512))
		ErrorJson(w, http.StatusBadGateway, "node_auth", "node rejected the service token")
		return
	case resp.StatusCode >= http.StatusInternalServerError:
		reply, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		ErrorJson(w, http.StatusBadGateway, "node_error",
			fmt.Sprintf("node returned HTTP %d: %.200s", resp.StatusCode, strings.TrimSpace(string(reply))))
		return
	}

	copyProxyResponseHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	if r.Method != http.MethodHead {
		createdKind := ref.createdKind
		if createdKind == "" && ref.collection {
			createdKind = ref.kind
		}
		if r.Method == http.MethodPost && createdKind != "" {
			body, err := io.ReadAll(resp.Body)
			if err == nil && resp.StatusCode >= 200 && resp.StatusCode < 300 {
				id := proxyCreatedResourceID(createdKind, ref.id, body)
				if id != "" {
					setClusterResourceOwner(createdKind, name, id, ref.id, user.Name, user.Name)
				}
			}
			_, _ = w.Write(body)
		} else {
			streamResponseBody(w, resp.Body)
		}
	}
	if r.Method == http.MethodDelete && ref.guestPart == "" && ref.kind != "" && ref.id != "" &&
		resp.StatusCode >= 200 && resp.StatusCode < 300 {
		clearClusterResourceOwner(ref.kind, name, ref.id)
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		// The next aggregated read must not show pre-write state.
		clusterCache.invalidateNode(node.Name)
	}
}

// proxyCreatedResourceID extracts the stable manager-ledger key from a node
// create response. Instance creates return a UUID, while catalog and network
// creates are keyed by their requested name.
func proxyCreatedResourceID(kind, requested string, body []byte) string {
	requested = strings.TrimSpace(requested)
	var value struct {
		UUID string `json:"uuid"`
		Name string `json:"name"`
	}
	if json.Unmarshal(body, &value) == nil {
		if kind == clusterResourceInstance && strings.TrimSpace(value.UUID) != "" {
			return strings.TrimSpace(value.UUID)
		}
		if strings.TrimSpace(value.Name) != "" {
			return strings.TrimSpace(value.Name)
		}
	}
	return requested
}

// proxyRerunCatalogAuth resolves the environment owner's manager catalog
// snapshot when the proxy target is a bootstrap rerun for a manager-managed
// environment member. An empty snapshot is returned as well so a manager-owned
// environment never falls back to the node catalog. managed reports whether the
// target belongs to a manager-managed environment; a snapshot error is returned
// to the caller so the rerun fails closed instead of falling back to the node's
// per-owner catalog. Node-local environments return managed=false.
func proxyRerunCatalogAuth(nodeName, target string) (auth *schema.CatalogAuthExport, managed bool, err error) {
	parts := strings.Split(strings.Trim(target, "/"), "/")
	if len(parts) != 6 || parts[0] != "api" || parts[1] != "v1" ||
		parts[4] != "bootstrap" || parts[5] != "rerun" {
		return nil, false, nil
	}
	kind, key := parts[2], parts[3]
	if kind != "instance" && kind != "environment" {
		return nil, false, nil
	}
	for _, record := range clusterEnvironmentStore().List("") {
		for _, member := range record.Members {
			if member.Node != nodeName {
				continue
			}
			matched := false
			if kind == "instance" {
				matched = member.Instance == key || member.InstanceName == key
			} else {
				matched = record.Name == key || clusterMemberEnvironmentName(record.Name, member.Name) == key
			}
			if !matched {
				continue
			}
			if err := checkStoredDeploymentKeys(record, nodeName); err != nil {
				return nil, true, err
			}
			if service.Manager.CatalogAuths == nil {
				return nil, true, fmt.Errorf("catalog auth store is not available for environment %q", record.Name)
			}
			snapshot, snapshotErr := service.Manager.CatalogAuths.SnapshotFor(record.Owner)
			if snapshotErr != nil {
				return nil, true, fmt.Errorf("catalog auth for environment %q owner %q: %w",
					record.Name, record.Owner, snapshotErr)
			}
			return &snapshot, true, nil
		}
	}
	return nil, false, nil
}

// injectProxyRerunCatalogAuth adds the manager's catalog credentials to a
// proxied bootstrap rerun request. Requests for node-local environments are
// left untouched. A matched manager environment whose snapshot cannot be read
// returns an error so the caller fails the rerun instead of forwarding it
// without auth (which would make the node fall back to its own catalog).
func injectProxyRerunCatalogAuth(r *http.Request, nodeName, target string) error {
	if r.Method != http.MethodPost || !strings.HasSuffix(strings.TrimSuffix(target, "/"), "/bootstrap/rerun") {
		return nil
	}
	auth, managed, err := proxyRerunCatalogAuth(nodeName, target)
	if err != nil {
		return err
	}
	if !managed {
		return nil
	}
	payload := map[string]interface{}{}
	if r.Body != nil {
		data, readErr := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if readErr != nil {
			return fmt.Errorf("read rerun body: %w", readErr)
		}
		if strings.TrimSpace(string(data)) != "" {
			if decodeErr := json.Unmarshal(data, &payload); decodeErr != nil {
				return fmt.Errorf("invalid rerun body: %w", decodeErr)
			}
		}
	}
	if payload == nil {
		payload = map[string]interface{}{}
	}
	payload["catalogAuth"] = auth
	data, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("encode rerun body: %w", err)
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	r.ContentLength = int64(len(data))
	r.Header.Set("Content-Type", "application/json")
	return nil
}

// proxyTargetPath strips /api/v1/nodes/{node}/proxy from the request path and
// leaves the node-local path. Only the node's public namespaces are reachable.
func proxyTargetPath(rawPath, name string) (string, bool) {
	prefix := "/api/v1/nodes/" + name + "/proxy"
	if !strings.HasPrefix(rawPath, prefix) {
		return "", false
	}
	target := strings.TrimPrefix(rawPath, prefix)
	if !strings.HasPrefix(target, "/api/") && !strings.HasPrefix(target, "/ext/") {
		return "", false
	}
	for _, segment := range strings.Split(target, "/") {
		if segment == ".." {
			return "", false
		}
	}
	return target, true
}

var hopByHopHeaders = map[string]struct{}{
	"connection":          {},
	"proxy-connection":    {},
	"keep-alive":          {},
	"proxy-authenticate":  {},
	"proxy-authorization": {},
	"te":                  {},
	"trailer":             {},
	"transfer-encoding":   {},
	"upgrade":             {},
}

func copyProxyRequestHeaders(dst, src http.Header) {
	for key, values := range src {
		lower := strings.ToLower(key)
		if _, skip := hopByHopHeaders[lower]; skip {
			continue
		}
		switch lower {
		// The manager validates browser provenance before dispatch. The node
		// receives a new server-to-server request with its own credentials.
		case "authorization", "cookie", "host", "content-length", "origin", "referer":
			continue
		}
		if strings.HasPrefix(lower, "sec-websocket") || strings.HasPrefix(lower, "sec-fetch-") {
			continue
		}
		for _, value := range values {
			dst.Add(key, value)
		}
	}
}

func copyProxyResponseHeaders(dst, src http.Header) {
	for key, values := range src {
		lower := strings.ToLower(key)
		if _, skip := hopByHopHeaders[lower]; skip {
			continue
		}
		// Let net/http choose the framing for the streamed body.
		if lower == "content-length" || lower == "set-cookie" {
			continue
		}
		for _, value := range values {
			dst.Add(key, value)
		}
	}
}

func streamResponseBody(w http.ResponseWriter, body io.Reader) {
	flusher, _ := w.(http.Flusher)
	buf := make([]byte, 32*1024)
	for {
		n, err := body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if err == io.EOF {
			return
		}
		if err != nil {
			return
		}
	}
}

// proxyLongWrite reports whether one proxied catalog write can block on a large
// body before the node answers.
func proxyLongWrite(method, target string) bool {
	if method != http.MethodPost {
		return false
	}
	switch target {
	case "/api/v1/image", "/api/v1/image/upload", "/api/v1/image/download":
		return true
	}
	return strings.HasPrefix(target, "/api/v1/instance/") && strings.HasSuffix(target, "/export")
}
