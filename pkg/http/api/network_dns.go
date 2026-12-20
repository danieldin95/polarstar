package api

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/beevik/etree"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Omitted fields are unchanged. An empty array or string explicitly clears
// the default forwarders or local domain, including across federation.
type networkDNSUpdate struct {
	DNS    []string `json:"dns"`
	Domain *string  `json:"domain,omitempty"`
}

func readNetworkDNS(w http.ResponseWriter, r *http.Request) (networkDNSUpdate, bool) {
	var body networkDNSUpdate
	if err := GetData(r, &body); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
		return body, false
	}
	if body.DNS == nil && body.Domain == nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", "dns or domain is required")
		return body, false
	}
	if body.DNS != nil {
		body.DNS = splitNetworkList(body.DNS)
		if err := validateNetworkDNS(body.DNS); err != nil {
			ErrorJson(w, http.StatusBadRequest, "invalid_dns", err.Error())
			return body, false
		}
	}
	if body.Domain != nil {
		*body.Domain = strings.TrimSpace(*body.Domain)
		if *body.Domain != "" && !networkDomainRE.MatchString(*body.Domain) {
			ErrorJson(w, http.StatusBadRequest, "invalid_dns", fmt.Sprintf("invalid DNS domain %q", *body.Domain))
			return body, false
		}
	}
	return body, true
}

// Edit only DNS. Normalizing an entire network here could create a DHCP
// range on an existing NAT network that intentionally has none.
func (body networkDNSUpdate) editXML(desc string) (string, error) {
	doc := etree.NewDocument()
	if err := doc.ReadFromString(desc); err != nil {
		return "", err
	}
	root := doc.FindElement("/network")
	if root == nil || root.FindElement("./forward[@mode='nat']") == nil || root.FindElement("./ip[@address]") == nil {
		return "", errors.New("DNS settings require a NAT network with a bridge address")
	}
	if root.FindElement("./dns[@enable='no']") != nil {
		return "", errors.New("DNS is disabled for this network")
	}
	var current []string
	for _, f := range root.FindElements("./dns/forwarder") {
		if f.SelectAttr("domain") == nil {
			current = append(current, f.SelectAttrValue("addr", ""))
		}
	}
	domain := ""
	if elem := root.FindElement("./domain"); elem != nil {
		domain = elem.SelectAttrValue("name", "")
	}
	changeDNS := body.DNS != nil && !slices.Equal(current, body.DNS)
	changeDomain := body.Domain != nil && domain != *body.Domain
	if !changeDNS && !changeDomain {
		return desc, nil
	}
	if changeDNS {
		applyNetworkDNS(root, schema.Network{DNS: body.DNS})
	}
	if changeDomain {
		applyNetworkDomain(root, schema.Network{Domain: *body.Domain})
	}
	return doc.WriteToString()
}

func (Node) UpdateNetworkDNS(w http.ResponseWriter, r *http.Request) {
	if !nodeScopeAllowed(w, r, service.ScopeNodeNetworksRW) {
		return
	}
	name, _ := GetArg(r, "name")
	body, ok := readNetworkDNS(w, r)
	if !ok {
		return
	}
	if status, err := editLocalNetwork(name, body.editXML); err != nil {
		ErrorJson(w, status, "network_dns_failed", err.Error())
		return
	}
	ResponseMsg(w, 0, "success")
}

func (Cluster) UpdateNetworkDNS(w http.ResponseWriter, r *http.Request) {
	if _, ok := authorizeCluster(w, r, service.ScopeNetworkRW); !ok {
		return
	}
	name, _ := GetArg(r, "name")
	node, ok := clusterTargetNode(w, r, "")
	if !ok {
		return
	}
	if _, ok := clusterResourceAllowed(w, r, clusterResourceNetwork, node.Name, name, ""); !ok {
		return
	}
	body, ok := readNetworkDNS(w, r)
	if !ok {
		return
	}
	if node.Name == schema.LocalNodeName {
		if status, err := editLocalNetwork(name, body.editXML); err != nil {
			ErrorJson(w, status, "network_dns_failed", err.Error())
			return
		}
	} else {
		path := "/api/v1/node/networks/" + url.PathEscape(name) + "/dns"
		if err := nodeRequestJSON(node, http.MethodPut, path, body, nil); err != nil {
			writeClusterOpError(w, err)
			return
		}
	}
	clusterCache.invalidateNode(node.Name)
	ResponseMsg(w, 0, "success")
}
