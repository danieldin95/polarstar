package api

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

const nodeTokenSelfPath = "/api/v1/token/self"

// The token's scope is immutable. Cache only a successful scope check for
// the same endpoint, TLS client and credential. LightStar still authenticates
// every request, including expiry and revocation.
type nodeAdminCheck struct {
	endpoint string
	client   *http.Client
	digest   [sha256.Size]byte
	until    time.Time
}

var nodeAdminChecks sync.Map // registered node name -> nodeAdminCheck

func rejectNodeRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

// CheckNodeAdmin is shared by JSON, stream, reverse proxy and WebSocket calls.
func CheckNodeAdmin(ctx context.Context, node schema.ClusterNode) error {
	if err := requireNodeToken(node); err != nil {
		return err
	}
	client, err := clusterHTTPClientFor(node)
	if err != nil {
		return &probeError{code: "node_unavailable", message: err.Error()}
	}
	digest := sha256.Sum256([]byte(node.Token))
	if cached, ok := nodeAdminChecks.Load(node.Name); ok {
		check := cached.(nodeAdminCheck)
		if check.endpoint == node.URL && check.client == client && check.digest == digest && time.Now().Before(check.until) {
			return nil
		}
	}
	if err := verifyNodeAdmin(ctx, node, client); err != nil {
		return err
	}
	nodeAdminChecks.Store(node.Name, nodeAdminCheck{
		endpoint: node.URL, client: client, digest: digest, until: time.Now().Add(time.Minute),
	})
	return nil
}

func requireNodeToken(node schema.ClusterNode) error {
	if node.AuthType == schema.NodeAuthLegacyBasic || strings.TrimSpace(node.Token) == "" {
		return &probeError{code: "node_auth", message: "register a LightStar bearer token with admin scope"}
	}
	return nil
}

// Check the token using the caller's transport, including for pinned TLS.
func verifyNodeAdmin(ctx context.Context, node schema.ClusterNode, client *http.Client) error {
	token, err := readNodeToken(ctx, node, client)
	if err != nil {
		// A missing introspection endpoint must never be treated as a
		// missing resource by cleanup or retry logic.
		probe := asProbeError(err)
		return &probeError{code: probe.code, message: probe.message, legacy: probe.legacy}
	}
	if !slices.Contains(token.Scopes, service.ScopeAdmin) {
		return &probeError{code: "node_auth", message: "register a LightStar bearer token with admin scope"}
	}
	return nil
}

// The one operation permitted before management access is granted.
func readNodeToken(ctx context.Context, node schema.ClusterNode, client *http.Client) (schema.ListToken, error) {
	var token schema.ListToken
	ctx, cancel := context.WithTimeout(ctx, clusterReadTimeout)
	defer cancel()
	data, err := sendNodeRequest(ctx, node, client, http.MethodGet, nodeTokenSelfPath, nil)
	if err != nil {
		return token, err
	}
	if err := json.Unmarshal(data, &token); err != nil {
		return token, &probeError{code: "node_auth", message: "invalid node token response"}
	}
	return token, nil
}

// NodeToken reports the permission set of the service token a node is booked
// with. The node answers /api/v1/token/self with that token, so the response is
// the node's own view (name, owner, scopes and groups) and never carries the
// secret. This is what lets an operator explain a node_auth or capability_missing
// aggregation error without reading the node's token store.
//
// A node registered with legacy Basic credentials, or the in-process localhost
// node, has no service token: the manager says so instead of probing.
func (Cluster) NodeToken(w http.ResponseWriter, r *http.Request) {
	if !clusterAccessAllowed(w, r) {
		return
	}
	name, _ := GetArg(r, "node")
	// A guest password session can see node placement/detail information but
	// never the node's service-token metadata.
	if user, ok := GetUser(r); ok && isManagerGuestSession(user) {
		ErrorJson(w, http.StatusNotFound, "node_not_found", "node not found")
		return
	}
	// A node the caller cannot see through /api/v1/nodes/{node} must not
	// reveal its service token metadata here either.
	if !clusterNodeAllowed(w, r, name) {
		return
	}
	node, ok := clusterTargetNode(w, r, name)
	if !ok {
		return
	}
	if node.Name == schema.LocalNodeName {
		ErrorJson(w, http.StatusBadRequest, "no_service_token",
			"the in-process localhost view has no registered node token")
		return
	}
	if node.AuthType == schema.NodeAuthLegacyBasic || node.Legacy {
		ErrorJson(w, http.StatusConflict, "no_service_token",
			"legacy_basic node has no service token; upgrade it to use the federation surface")
		return
	}
	client, err := clusterHTTPClientFor(node)
	if err != nil {
		writeClusterOpError(w, err)
		return
	}
	token, err := readNodeToken(r.Context(), node, client)
	if err != nil {
		writeClusterOpError(w, err)
		return
	}
	ResponseJson(w, token)
}
