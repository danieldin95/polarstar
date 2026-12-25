package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"

	"github.com/danieldin95/lightstar/pkg/openlan"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Serialize reads and applies because a switch update spans several API calls.
var openLANLock sync.Mutex
var errOpenLANNotConfigured = errors.New("OpenLAN connection not configured")

type openLANRequest struct {
	Nodes         []string `json:"nodes"`
	SNAT          string   `json:"snat"`
	OpenVPNSubnet *string  `json:"openvpnSubnet"`
	Listen        string   `json:"listen,omitempty"`
	Revision      string   `json:"revision,omitempty"`
}

func (Cluster) OpenLAN(w http.ResponseWriter, r *http.Request) {
	prepareClusterRequest(w, r)
	if !userTokenAdmin(w, r) {
		return
	}
	if !openLANLock.TryLock() {
		ErrorJson(w, 409, "openlan_busy", "OpenLAN configuration in progress")
		return
	}
	defer openLANLock.Unlock()
	client, err := newOpenLANClient()
	if err != nil {
		openLANClientError(w, err)
		return
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(r.Context(), clusterWriteTimeout)
	defer cancel()
	var state openlan.State
	if r.Method == http.MethodGet || client.HostPolicy() != nil {
		state, client, err = client.ReadNetwork(ctx)
	}
	if err == nil && r.Method != http.MethodGet {
		var body openLANRequest
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
		dec.DisallowUnknownFields()
		if dec.Decode(&body) != nil || dec.Decode(new(any)) != io.EOF || body.Nodes == nil || len(body.Nodes) > 64 || body.OpenVPNSubnet == nil {
			ErrorJson(w, 400, "invalid_body", "expected nodes (up to 64) and openvpnSubnet")
			return
		}
		nodes := make([]schema.ClusterNode, 0, len(body.Nodes))
		for _, name := range body.Nodes {
			if strings.TrimSpace(name) == "" || name == schema.LocalNodeName {
				ErrorJson(w, 400, "invalid_node", "expected a registered LightStar node")
				return
			}
			node, ok := clusterTargetNode(w, r, name)
			if !ok {
				return
			}
			nodes = append(nodes, node)
		}
		plan, planErr := planOpenLAN(ctx, client, nodes, body.SNAT, *body.OpenVPNSubnet)
		if planErr == nil && plan.OpenVPN != nil {
			planErr = client.SetListener(ctx, &plan, body.Listen)
		}
		if planErr != nil {
			ErrorJson(w, 422, "invalid_openlan_plan", planErr.Error())
			return
		}
		if r.Method == http.MethodPost {
			preview, previewErr := client.Preview(ctx, plan)
			if errors.Is(previewErr, openlan.ErrPlanChanged) {
				ErrorJson(w, 409, "openlan_changed", previewErr.Error())
				return
			}
			if previewErr != nil {
				ErrorJson(w, 502, "openlan_error", previewErr.Error())
				return
			}
			ResponseJson(w, preview)
			return
		}
		state, err = client.ApplyRevision(ctx, plan, body.Revision)
		if errors.Is(err, openlan.ErrPlanChanged) {
			ErrorJson(w, 409, "openlan_changed", err.Error())
			return
		}
	}
	if errors.Is(err, openlan.ErrNetworkMissing) {
		ErrorJson(w, 502, "openlan_network_missing", err.Error())
		return
	}
	if err != nil {
		ErrorJson(w, 502, "openlan_error", err.Error())
		return
	}
	ResponseJson(w, struct {
		openlan.State
		HostPolicy  *openlan.HostPolicy `json:"hostPolicy,omitempty"`
		Network     string              `json:"network"`
		ConsoleURL  string              `json:"consoleURL,omitempty"`
		ConsolePort string              `json:"consolePort"`
	}{state, client.HostPolicy(), "polar", openLANConsoleURL(client), client.HTTPSPort()})
}

// The browser may reach the Switch through a different HTTPS origin. Never
// pass embedded credentials or a query string through to the dashboard.
func openLANConsoleURL(client *openlan.Client) string {
	u, err := url.Parse(strings.TrimSpace(os.Getenv("POLARSTAR_OPENLAN_CONSOLE_URL")))
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return client.RemoteConsoleURL()
	}
	return u.String()
}

func newOpenLANClient() (*openlan.Client, error) {
	settings, err := service.SERVICE.Cluster.OpenLANConnection()
	if err != nil {
		return nil, errors.New("cannot read OpenLAN connection settings")
	}
	if os.Getenv("POLARSTAR_OPENLAN_DIR") == "" && !settings.Manual {
		return nil, errOpenLANNotConfigured
	}
	return openLANClient(settings)
}

func openLANClientError(w http.ResponseWriter, err error) {
	if errors.Is(err, errOpenLANNotConfigured) {
		ErrorJson(w, 404, "openlan_not_configured", err.Error())
		return
	}
	ErrorJson(w, 503, "openlan_unavailable", err.Error())
}

func (Cluster) OpenLANLease(w http.ResponseWriter, r *http.Request) {
	withOpenLANUser(w, r, func(ctx context.Context, client *openlan.Client, user schema.User) {
		var lease openlan.Lease
		var err error
		if r.Method == http.MethodPost {
			var input struct {
				LeaseTime string `json:"leaseTime"`
				RenewDate string `json:"renewDate"`
			}
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
			dec.DisallowUnknownFields()
			if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF || input.LeaseTime == "" || input.RenewDate == "" {
				ErrorJson(w, 400, "invalid_body", "expected the current leaseTime and renewDate")
				return
			}
			lease, err = client.RenewLease(ctx, user.Name, input.LeaseTime, input.RenewDate)
		} else {
			lease, err = client.CurrentLease(ctx, user.Name)
		}
		if errors.Is(err, openlan.ErrRenewDate) {
			ErrorJson(w, 422, "openlan_invalid_renew_date", err.Error())
			return
		}
		if errors.Is(err, openlan.ErrLeaseChanged) {
			ErrorJson(w, 409, "openlan_lease_changed", err.Error())
			return
		}
		if err != nil {
			ErrorJson(w, 502, "openlan_lease_error", err.Error())
			return
		}
		if lease.Exists {
			lease.Client = client.ClientStatus(ctx, lease.Account)
		}
		if isManagerGuestSession(user) {
			// Guests need download availability without the switch configuration,
			// console URL or published routes. Keep the lease if the probe fails.
			state, err := client.Read(ctx)
			vpn := state.OpenVPN
			ResponseJson(w, struct {
				openlan.Lease
				CanDownload bool `json:"canDownload"`
			}{lease, err == nil && vpn != nil && vpn.State == "running" && vpn.Protocol == "tcp"})
			return
		}
		ResponseJson(w, lease)
	})
}

// CanUseOpenLANAccount permits only self-service. Switch management remains
// behind userTokenAdmin and resource-scoped tokens get no VPN credentials.
func CanUseOpenLANAccount(user schema.User) bool {
	return isManagerGuestSession(user) || (IsAdmin(user) && HasScope(user, service.ScopeAdmin))
}

func withOpenLANUser(w http.ResponseWriter, r *http.Request, action func(context.Context, *openlan.Client, schema.User)) {
	prepareClusterRequest(w, r)
	user, ok := GetUser(r)
	if !ok {
		ErrorJson(w, 401, "unauthorized", "authentication required")
		return
	}
	if !CanUseOpenLANAccount(user) {
		ErrorJson(w, 403, "forbidden", "VPN account access denied")
		return
	}
	if !openLANLock.TryLock() {
		ErrorJson(w, 409, "openlan_busy", "OpenLAN configuration in progress")
		return
	}
	defer openLANLock.Unlock()
	client, err := newOpenLANClient()
	if err != nil {
		openLANClientError(w, err)
		return
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(r.Context(), clusterWriteTimeout)
	defer cancel()
	action(ctx, client, user)
}

func (Cluster) OpenLANProfile(w http.ResponseWriter, r *http.Request) {
	withOpenLANUser(w, r, func(ctx context.Context, client *openlan.Client, user schema.User) {
		if r.Header.Get("X-PolarStar-Profile") != "rotate" {
			ErrorJson(w, 400, "confirmation_required", "confirm VPN credential rotation")
			return
		}
		// Reject ambiguous formats before issuing a new password.
		query, err := url.ParseQuery(r.URL.RawQuery)
		format := query.Get("format")
		if err != nil || len(query["format"]) > 1 || (format != "" && format != "inline" && format != "compatible") {
			ErrorJson(w, 400, "invalid_profile_format", "profile format must be inline or compatible")
			return
		}
		issue := client.IssueProfile
		contentType, filename := "application/x-openvpn-profile", "polar.ovpn"
		if format == "compatible" {
			issue = client.IssueCompatibleProfile
			contentType, filename = "application/zip", "polar.zip"
		}
		// Use the manager's request host without its HTTPS port. A reverse
		// proxy should preserve Host rather than relying on forwarded headers.
		polarHost := (&url.URL{Host: r.Host}).Hostname()
		profile, err := issue(ctx, user.Name, os.Getenv("POLARSTAR_OPENLAN_PUBLIC"), polarHost)
		if err != nil {
			ErrorJson(w, 502, "openlan_profile_error", err.Error())
			return
		}
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`"`)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_, _ = w.Write(profile)
	})
}

func openLANClient(settings service.OpenLANConnection) (*openlan.Client, error) {
	if settings.URL == "" {
		settings.URL = os.Getenv("POLARSTAR_OPENLAN_URL")
	}
	dir := os.Getenv("POLARSTAR_OPENLAN_DIR")
	gateway, transit := os.Getenv("POLARSTAR_OPENLAN_GATEWAY"), os.Getenv("POLARSTAR_OPENLAN_TRANSIT")
	if dir == "" && gateway == "" && transit == "" {
		// Match the isolated Switch compose defaults. Host mode still requires
		// a mounted policy and cannot be selected by the browser.
		gateway, transit = "172.31.255.1", "172.31.255.0/29"
	}
	return openlan.NewWithTLS(settings.URL, dir, gateway, transit, settings.Token, settings.CA, settings.Insecure)
}

func planOpenLAN(ctx context.Context, client *openlan.Client, nodes []schema.ClusterNode, snat, subnet string) (openlan.State, error) {
	var names []string
	var prefixes []netip.Prefix
	for _, node := range nodes {
		var network schema.Network
		if ctx.Err() != nil || nodeGetJSON(node, "/api/v1/node/networks/private", &network) != nil {
			return openlan.State{}, fmt.Errorf("cannot read private network on %s", node.Name)
		}
		ip, ipErr := netip.ParseAddr(network.Address)
		bits, bitsErr := parseNetworkPrefix(network.Prefix, network.Netmask)
		if network.Name != "private" || network.Mode != "nat" || network.State != "active" ||
			(network.Prefix == "" && network.Netmask == "") || bitsErr != nil || ipErr != nil || !ip.Is4() {
			return openlan.State{}, fmt.Errorf("%s needs an active IPv4 NAT network named private", node.Name)
		}
		names = append(names, node.Name)
		prefixes = append(prefixes, netip.PrefixFrom(ip, bits).Masked())
	}
	return client.PlanNodes(names, prefixes, snat, subnet)
}

// RunHostOpenLAN is a local operator entry point for the standalone binary.
// It reads the same registry, scoped token and pinned policy as the API.
func RunHostOpenLAN(op string) (openlan.State, error) {
	client, err := newOpenLANClient()
	if err != nil {
		return openlan.State{}, err
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), clusterWriteTimeout)
	defer cancel()
	state, client, err := client.ReadNetwork(ctx)
	if err != nil || op == "status" {
		return state, err
	}
	policy := client.HostPolicy()
	if policy == nil || (op != "plan" && op != "apply") {
		return openlan.State{}, fmt.Errorf("expected status, plan or apply with host policy")
	}
	names := make([]string, 0, len(policy.Nodes))
	for name := range policy.Nodes {
		names = append(names, name)
	}
	sort.Strings(names)
	nodes := make([]schema.ClusterNode, 0, len(names))
	for _, name := range names {
		node, ok := service.SERVICE.Cluster.Get(name)
		if !ok || node.Disabled || node.Status.Maintenance || node.Status.Quarantined || node.Status.State == schema.NodeStateMaintenance || node.Status.State == schema.NodeStateQuarantined {
			return openlan.State{}, fmt.Errorf("node %s missing or unavailable", name)
		}
		nodes = append(nodes, node)
	}
	plan, err := planOpenLAN(ctx, client, nodes, openlan.DefaultSNAT, policy.VPN.String())
	if err == nil {
		err = client.SetListener(ctx, &plan, "")
	}
	if err != nil || op == "plan" {
		return plan, err
	}
	return client.Apply(ctx, plan)
}
