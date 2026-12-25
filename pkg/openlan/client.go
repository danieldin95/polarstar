// Package openlan manages the dedicated polar network over HTTPS.
package openlan

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

type Client struct {
	http            *http.Client
	endpoint, token string
	gateway         netip.Addr
	transit         netip.Prefix
	host            *HostPolicy
}

func New(endpoint, dir, gateway, transit string) (*Client, error) {
	return NewWithCredentials(endpoint, dir, gateway, transit, "", "")
}

func NormalizeURL(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		(u.Path != "" && u.EscapedPath() != "/") || u.RawQuery != "" || u.ForceQuery ||
		strings.Contains(endpoint, "#") || strings.HasSuffix(u.Host, ":") {
		return "", errors.New("expected an OpenLAN HTTPS URL with a hostname or IP and optional port")
	}
	host, portText := strings.ToLower(u.Hostname()), u.Port()
	if strings.ContainsAny(host, ":%") || strings.HasPrefix(u.Host, "[") {
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.Is6() || ip.Zone() != "" || !strings.HasPrefix(u.Host, "[") {
			return "", errors.New("invalid OpenLAN IPv6 address")
		}
		host = ip.String()
	}
	u.Host = host
	if strings.Contains(host, ":") {
		u.Host = "[" + host + "]"
	}
	if portText != "" {
		port, err := strconv.ParseUint(portText, 10, 16)
		if err != nil || port == 0 {
			return "", errors.New("invalid OpenLAN port")
		}
		u.Host = net.JoinHostPort(host, strconv.Itoa(int(port)))
	}
	u.Path = ""
	return u.String(), nil
}

func NewWithCredentials(endpoint, dir, gateway, transit, token, caPEM string) (*Client, error) {
	return NewWithTLS(endpoint, dir, gateway, transit, token, caPEM, false)
}

func NewWithTLS(endpoint, dir, gateway, transit, token, caPEM string, insecure bool) (*Client, error) {
	endpoint, err := NormalizeURL(endpoint)
	if err != nil {
		return nil, err
	}
	if dir == "" && (gateway == "host" || token == "") {
		return nil, errors.New("provide an OpenLAN token or mount the credential directory")
	}
	var gw netip.Addr
	var segment netip.Prefix
	var host *HostPolicy
	u, _ := url.Parse(endpoint)
	serverName := u.Hostname()
	// The Switch image certificate names localhost. Keep its TLS identity
	// while pinning the actual connection to IPv4 loopback, without DNS.
	if serverName == "localhost" {
		endpoint = "https://127.0.0.1" + strings.TrimPrefix(endpoint, "https://localhost")
	}
	if gateway == "host" {
		host, err = loadHostPolicy(dir)
		if err != nil {
			return nil, err
		}
		if serverName == "127.0.0.1" {
			serverName = "localhost"
		}
	} else {
		gw, err = netip.ParseAddr(gateway)
		if err != nil || !gw.Is4() || !gw.IsPrivate() {
			return nil, errors.New("invalid OpenLAN transit gateway")
		}
		segment, err = netip.ParsePrefix(transit)
		if err != nil || !segment.Contains(gw) || segment != segment.Masked() || segment.Bits() < 16 || segment.Bits() > 29 {
			return nil, errors.New("invalid OpenLAN transit subnet")
		}
	}
	ca := []byte(caPEM)
	if caPEM == "" && dir != "" && !insecure {
		var readErr error
		ca, readErr = os.ReadFile(filepath.Join(dir, "ca.crt"))
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return nil, errors.New("cannot read OpenLAN CA")
		}
		if readErr == nil && len(ca) == 0 {
			return nil, errors.New("invalid OpenLAN CA")
		}
	}
	// A nil RootCAs uses the system trust store. An explicit CA replaces it.
	var roots *x509.CertPool
	if len(ca) > 0 {
		roots = x509.NewCertPool()
		if !roots.AppendCertsFromPEM(ca) {
			return nil, errors.New("invalid OpenLAN CA")
		}
	}
	if token == "" {
		var data []byte
		data, err = os.ReadFile(filepath.Join(dir, "token"))
		token = strings.TrimSpace(string(data))
	}
	if err != nil || token == "" || strings.ContainsAny(token, " \t\r\n") {
		return nil, errors.New("missing or invalid OpenLAN token file")
	}
	client := &http.Client{
		Transport: &http.Transport{TLSClientConfig: &tls.Config{
			RootCAs: roots, ServerName: serverName, MinVersion: tls.VersionTLS12,
			InsecureSkipVerify: insecure, // Explicit per-connection administrator setting.
		}},
		Timeout:       15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return &Client{http: client, endpoint: endpoint, token: token, gateway: gw, transit: segment, host: host}, nil
}

func (c *Client) Close() { c.http.CloseIdleConnections() }

// RemoteConsoleURL lets a browser use a remote Switch directly. A loopback
// endpoint instead needs the hostname used to reach the manager.
func (c *Client) RemoteConsoleURL() string {
	u, _ := url.Parse(c.endpoint)
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && ip.IsLoopback() {
		return ""
	}
	return c.endpoint
}

// HTTPSPort returns the Switch port without exposing the manager's loopback host.
func (c *Client) HTTPSPort() string {
	u, _ := url.Parse(c.endpoint) // validated by NormalizeURL
	if port := u.Port(); port != "" {
		return port
	}
	return "443"
}

type Route struct {
	Prefix  string `json:"prefix"`
	NextHop string `json:"nexthop"`
	Metric  int    `json:"metric"`
	FindHop string `json:"findhop,omitempty"`
}

type VPN struct {
	Listen   string `json:"listen"`
	Protocol string `json:"protocol"`
	Subnet   string `json:"subnet"`
	State    string `json:"state,omitempty"`
}

// Only project the public settings needed by Polar. Never echo the raw
// switch document, which can also contain user and tunnel configuration.
type State struct {
	BridgeAddress string  `json:"bridgeAddress,omitempty"`
	SNAT          string  `json:"snat"`
	Routes        []Route `json:"routes"`
	OpenVPN       *VPN    `json:"openvpn"`
}

var ErrNetworkMissing = errors.New("OpenLAN network polar does not exist")

func (c *Client) request(ctx context.Context, method, path string, body, out any) error {
	return c.do(ctx, method, "/api/network/polar"+path, body, out)
}

func (c *Client) do(ctx context.Context, method, path string, body, out any) error {
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			return err
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, c.endpoint+path, &buf)
	if err != nil {
		return errors.New("invalid OpenLAN request")
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	op := method + " " + path
	if err != nil {
		return fmt.Errorf("OpenLAN %s: connection, TLS or timeout error", op)
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound && method == "GET" && strings.HasPrefix(path, "/api/user/") {
		if data, err := io.ReadAll(io.LimitReader(res.Body, 256)); err == nil && strings.TrimSpace(string(data)) == strings.TrimPrefix(path, "/api/user/") {
			return errUserMissing
		}
	}
	if res.StatusCode == http.StatusNotFound && method == "GET" && path == "/api/network/polar" {
		// A generic proxy 404 is not evidence that the bridge is missing.
		if data, err := io.ReadAll(io.LimitReader(res.Body, 32)); err == nil && strings.TrimSpace(string(data)) == "polar" {
			return ErrNetworkMissing
		}
	}
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("OpenLAN %s: HTTP %d", op, res.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, 1<<20+1))
	if err != nil || len(b) > 1<<20 {
		return fmt.Errorf("OpenLAN %s: invalid response size", op)
	}
	if raw, ok := out.(*[]byte); ok {
		*raw = b
		return nil
	}
	if out != nil {
		if json.Unmarshal(b, out) == nil {
			return nil
		}
	} else {
		expected := "true"
		if path == "/api/network" || path == "/api/network/polar" || path == "/api/network/polar/snat" {
			expected = `"success"`
		}
		if strings.TrimSpace(string(b)) == expected {
			return nil
		}
	}
	return fmt.Errorf("OpenLAN %s: unexpected response", op)
}

func (c *Client) Read(ctx context.Context) (State, error) {
	state, _, err := c.ReadNetwork(ctx)
	return state, err
}

// ReadNetwork returns a client scoped to this snapshot for planning. It shares
// the original transport and leaves the configured creation defaults intact.
func (c Client) ReadNetwork(ctx context.Context) (State, *Client, error) {
	var doc struct {
		Name   string `json:"name"`
		Config *struct {
			State
			Bridge struct {
				Address string `json:"address"`
			} `json:"bridge"`
		} `json:"config"`
	}
	if err := c.request(ctx, "GET", "", nil, &doc); err != nil {
		return State{}, nil, err
	}
	if doc.Name != "polar" || doc.Config == nil || doc.Config.SNAT == "" {
		return State{}, nil, errors.New("invalid OpenLAN polar network")
	}
	doc.Config.State.BridgeAddress = doc.Config.Bridge.Address
	if c.host != nil {
		policy, err := c.host.forNetwork(doc.Config.State)
		if err != nil {
			return State{}, nil, err
		}
		c.host = policy
	}
	return doc.Config.State, &c, nil
}

// Plan is the complete desired configuration of the dedicated network.
// The Docker gateway is the first hop even for a remote LightStar subnet.
func (c *Client) Plan(prefixes []netip.Prefix, snat, subnet string) (State, error) {
	var state State
	if snat == "" && subnet != "" {
		snat = DefaultSNAT
	}
	if snat != "disable" && snat != DefaultSNAT {
		return state, errors.New("snat must be disable or openvpn")
	}
	state.SNAT = snat
	state.Routes = []Route{}
	if subnet == "" {
		if len(prefixes) != 0 || snat != "disable" {
			return State{}, errors.New("disabling OpenVPN requires empty nodes and disabled SNAT")
		}
		return state, nil
	}
	vpn, err := netip.ParsePrefix(subnet)
	if err != nil || !vpn.Addr().Is4() || !vpn.Addr().IsPrivate() || vpn != vpn.Masked() || vpn.Bits() < 16 || vpn.Bits() > 28 {
		return State{}, errors.New("expected a private IPv4 OpenVPN subnet (/16 to /28)")
	}
	state.OpenVPN = &VPN{Listen: "0.0.0.0:1194", Protocol: "tcp", Subnet: subnet}
	used := []netip.Prefix{netip.MustParsePrefix(DefaultBridge), c.transit}
	if c.host != nil {
		if vpn != c.host.VPN || vpn.Contains(c.host.Listen.Addr()) {
			return State{}, errors.New("host mode requires the pinned VPN subnet")
		}
		state.OpenVPN.Listen = c.host.Listen.String()
		used = []netip.Prefix{c.host.Bridge.Masked()}
	}
	for i, p := range append([]netip.Prefix{vpn}, prefixes...) {
		if !p.IsValid() || !p.Addr().Is4() || !p.Addr().IsPrivate() || p != p.Masked() || p.Bits() < 16 || p.Bits() > 30 {
			return State{}, errors.New("invalid Private Network prefix")
		}
		for _, other := range used {
			if p.Overlaps(other) {
				return State{}, fmt.Errorf("subnet conflict: %s and %s", p, other)
			}
		}
		used = append(used, p)
		if i != 0 {
			hop := c.nextHop(p.String())
			if hop == "" {
				return State{}, errors.New("unapproved host route")
			}
			state.Routes = append(state.Routes, Route{Prefix: p.String(), NextHop: hop, Metric: 600})
		}
	}
	return state, nil
}

func (c *Client) nextHop(prefix string) string {
	if c.host != nil {
		return c.host.nextHop(prefix)
	}
	return c.gateway.String()
}

func sameVPN(a, b *VPN) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Subnet == b.Subnet && a.Listen == b.Listen && a.Protocol == b.Protocol
}

func difference(a, b []Route) []Route {
	var delta []Route
	for _, r := range a {
		if !slices.Contains(b, r) {
			delta = append(delta, r)
		}
	}
	return delta
}

var ErrPlanChanged = errors.New("OpenLAN configuration changed, refresh and review again")

type Preview struct {
	Current  State  `json:"current"`
	Desired  State  `json:"desired"`
	Revision string `json:"revision"`
}

// Preview rechecks the switch before a write. Include the resolved prefixes
// so a private network change since confirmation also invalidates the plan.
func (c *Client) Preview(ctx context.Context, want State) (Preview, error) {
	have, live, err := c.ReadNetwork(ctx)
	if err != nil {
		return Preview{}, err
	}
	if live.host != nil {
		if have.OpenVPN != nil && (have.OpenVPN.Protocol != "tcp" || live.validateListener(have.OpenVPN.Listen) != nil) {
			return Preview{}, errors.New("existing OpenVPN listener does not match host policy")
		}
		// A Switch edit between planning and applying must not restore a
		// stale pool or the former bridge IP used for a local route.
		if want.OpenVPN != nil && want.OpenVPN.Subnet != live.host.VPN.String() {
			return Preview{}, ErrPlanChanged
		}
		for _, route := range want.Routes {
			if route.NextHop == "" || route.NextHop != live.nextHop(route.Prefix) {
				return Preview{}, ErrPlanChanged
			}
		}
	}
	if want.OpenVPN != nil {
		if err := c.validateListener(want.OpenVPN.Listen); err != nil {
			return Preview{}, err
		}
		if have.BridgeAddress != "" {
			bridge, err := netip.ParsePrefix(have.BridgeAddress)
			if err != nil || !validBridge(bridge) {
				return Preview{}, errors.New("invalid OpenLAN bridge address")
			}
			for _, r := range append(slices.Clone(want.Routes), Route{Prefix: want.OpenVPN.Subnet}) {
				p, err := netip.ParsePrefix(r.Prefix)
				if err != nil || bridge.Overlaps(p) {
					return Preview{}, errors.New("subnet overlaps the existing OpenLAN bridge")
				}
			}
		}
	}
	for _, r := range have.Routes {
		p, e := netip.ParsePrefix(r.Prefix)
		if e != nil || !p.Addr().Is4() || !p.Addr().IsPrivate() || p.Bits() < 16 || r.NextHop == "" || r.NextHop != live.nextHop(r.Prefix) || r.FindHop != "" || r.Metric != 600 {
			return Preview{}, errors.New("unmanaged route on OpenLAN polar network")
		}
	}
	slices.SortFunc(have.Routes, func(a, b Route) int { return strings.Compare(a.Prefix, b.Prefix) })
	data, err := json.Marshal([2]State{have, want})
	if err != nil {
		return Preview{}, err
	}
	return Preview{Current: have, Desired: want, Revision: fmt.Sprintf("%x", sha256.Sum256(append(data, c.endpoint...)))}, nil
}

func (c *Client) Apply(ctx context.Context, want State) (State, error) {
	return c.ApplyRevision(ctx, want, "")
}

// ApplyRevision reconciles only polar. Persist even on a retry after a failed
// save, without restarting a healthy unchanged listener.
func (c *Client) ApplyRevision(ctx context.Context, want State, revision string) (State, error) {
	preview, err := c.Preview(ctx, want)
	if err != nil {
		return State{}, err
	}
	if revision != "" && preview.Revision != revision {
		return State{}, ErrPlanChanged
	}
	have := preview.Current
	err = c.configure(ctx, have, want)
	// A replacement can be accepted even if the new bind subsequently
	// fails. Check it before persisting and restore the old listener on error.
	if err == nil && want.OpenVPN != nil && !sameVPN(have.OpenVPN, want.OpenVPN) {
		_, err = c.readBack(ctx, want)
	}
	if err != nil {
		// A failed listener refresh can leave a new route in memory with
		// an old OpenVPN push list. Restore the previous runtime state
		// before a retry can mistake that for a successful deployment.
		rollback, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		current, readErr := c.Read(rollback)
		if readErr != nil || c.configure(rollback, current, have) != nil {
			return State{}, fmt.Errorf("%w (rollback incomplete, inspect switch state)", err)
		}
		return State{}, err
	}
	if err = c.request(ctx, "PUT", "", nil, nil); err != nil {
		return State{}, err
	}
	return c.readBack(ctx, want)
}

func (c *Client) readBack(ctx context.Context, want State) (State, error) {
	got, err := c.Read(ctx)
	// OpenLAN starts its listener asynchronously after accepting the config.
	for retry := 0; err == nil && want.OpenVPN != nil && got.OpenVPN != nil && got.OpenVPN.State == "stopped"; retry++ {
		if retry == 20 {
			return State{}, errors.New("OpenVPN is still stopped after applying the configuration")
		}
		select {
		case <-ctx.Done():
			return State{}, ctx.Err()
		case <-time.After(200 * time.Millisecond):
			got, err = c.Read(ctx)
		}
	}
	if err != nil {
		return State{}, err
	}
	if got.SNAT != want.SNAT || !sameVPN(got.OpenVPN, want.OpenVPN) ||
		len(got.Routes) != len(want.Routes) || len(difference(want.Routes, got.Routes)) != 0 {
		return State{}, errors.New("OpenLAN readback differs from requested configuration")
	}
	return got, nil
}

func (c *Client) configure(ctx context.Context, have, want State) error {
	var err error
	remove, add := difference(have.Routes, want.Routes), difference(want.Routes, have.Routes)
	// Host switches predating PUT /openvpn require replacing just this
	// network's listener. Keep unchanged listeners and other networks running.
	replace := c.host != nil && have.OpenVPN != nil && want.OpenVPN != nil && !sameVPN(have.OpenVPN, want.OpenVPN)
	if have.OpenVPN != nil && (want.OpenVPN == nil || replace) {
		if err = c.request(ctx, "DELETE", "/openvpn", nil, nil); err != nil {
			return err
		}
		have.OpenVPN = nil
	}
	if have.SNAT != want.SNAT {
		if err = c.request(ctx, "POST", "/snat", map[string]string{"scope": want.SNAT}, nil); err != nil {
			return err
		}
	}
	for _, r := range remove {
		if err = c.request(ctx, "DELETE", "/route", r, nil); err != nil {
			return err
		}
	}
	for _, r := range add {
		if err = c.request(ctx, "POST", "/route", r, nil); err != nil {
			return err
		}
	}
	if want.OpenVPN != nil && (!sameVPN(have.OpenVPN, want.OpenVPN) || len(remove)+len(add) > 0 || have.OpenVPN.State == "stopped") {
		if c.host != nil && have.OpenVPN != nil {
			// The listener is unchanged. Refresh its pushed routes.
			return c.request(ctx, "POST", "/openvpn/restart", nil, nil)
		}
		method := "PUT"
		if have.OpenVPN == nil {
			method = "POST"
		}
		vpn := *want.OpenVPN
		vpn.State = ""
		if err = c.request(ctx, method, "/openvpn", vpn, nil); err != nil {
			return err
		}
	}

	return nil
}
