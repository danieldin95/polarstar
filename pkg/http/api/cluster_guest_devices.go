package api

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Recognize only the node's existing device and snapshot writes. Never grant
// the node service token's other legacy instance operations to a VM owner.
func guestMutation(method, target string) (id, part string) {
	if !strings.HasPrefix(target, "/api/instance/") {
		return "", ""
	}
	p := strings.Split(strings.TrimPrefix(target, "/api/instance/"), "/")
	for _, segment := range p {
		if segment == "" || segment == "." || segment == ".." {
			return "", ""
		}
	}
	if len(p) < 2 || (p[1] != "disk" && p[1] != "interface" && p[1] != "snapshot") {
		return "", ""
	}
	if (method == http.MethodPost && len(p) == 2) ||
		(method == http.MethodDelete && len(p) == 3) ||
		(method == http.MethodPut && len(p) == 4 && p[1] == "snapshot" && p[3] == "revert") {
		return p[0], p[1]
	}
	return "", ""
}

// A VM owner can create a new disk in the VM's existing store and attach a
// visible network. Raw host bridges, VFs, datastore selection and ISO paths
// require administrator access.
func guestAttachmentAllowed(w http.ResponseWriter, r *http.Request, node schema.ClusterNode, user schema.User, part string) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
	if err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
		return false
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	switch part {
	case "disk":
		var disk schema.Disk
		if json.Unmarshal(body, &disk) != nil || disk.Source != "" || disk.Store != "" {
			break
		}
		size, err := strconv.ParseUint(disk.Size, 10, 63)
		unit := diskSizeBytes(&schema.Disk{Size: "1", SizeUnit: disk.SizeUnit})
		if err != nil || size == 0 || unit == 0 || diskSizeBytes(&disk)/unit != size {
			ErrorJson(w, http.StatusBadRequest, "invalid_size", "invalid disk size")
			return false
		}
		return true
	case "interface":
		var port schema.Interface
		if json.Unmarshal(body, &port) != nil || port.Type != "" || port.Source == "" ||
			port.Network == "" || port.Network == "." || port.Network == ".." || strings.Contains(port.Network, "/") ||
			!HasAnyScope(user, service.ScopeClusterR, service.ScopeNetworkRW) {
			break
		}
		var network schema.Network
		if err := nodeGetJSON(node, "/api/v1/node/networks/"+url.PathEscape(port.Network), &network); err != nil {
			writeDetailError(w, err)
			return false
		}
		fallback := ""
		if node.Name == schema.LocalNodeName {
			fallback = network.Owner
		}
		owner := clusterResourceOwner(clusterResourceNetwork, node.Name, network.Name, fallback)
		public := clusterResourcePublic(clusterResourceNetwork, node.Name, network.Name, network.Public)
		if network.Name == port.Network && network.Bridge == port.Source && clusterResourceVisibleWithPublic(user, owner, public) {
			return true
		}
	}
	ErrorJson(w, http.StatusForbidden, "forbidden", "guest attachment is not allowed")
	return false
}
