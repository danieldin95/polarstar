package openlan

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
)

// HostPolicy is supplied by the operator, not the API caller. In host mode
// OpenLAN programs the real routing table, so both prefix and next hop are
// pinned even if a registered node later reports a different private network.
type HostPolicy struct {
	Bridge netip.Prefix        `json:"bridge"`
	Listen netip.AddrPort      `json:"listen"`
	VPN    netip.Prefix        `json:"vpn"`
	Nodes  map[string]HostNode `json:"nodes"`
}

type HostNode struct {
	Prefix  netip.Prefix `json:"prefix"`
	NextHop string       `json:"nexthop"`
}

func loadHostPolicy(dir string) (*HostPolicy, error) {
	data, err := os.ReadFile(filepath.Join(dir, "host.json"))
	if err != nil {
		return nil, errors.New("missing host OpenLAN policy")
	}
	p := HostPolicy{Bridge: netip.MustParsePrefix(DefaultBridge)}
	if json.Unmarshal(data, &p) != nil {
		return nil, errors.New("invalid host OpenLAN policy")
	}
	return p.validate()
}

// Resolve only Switch-owned addresses on a copy. The mounted policy still
// controls node prefixes, remote next hops and permitted host bindings.
func (p HostPolicy) forNetwork(state State) (*HostPolicy, error) {
	bridge, err := netip.ParsePrefix(state.BridgeAddress)
	if err != nil || !validBridge(bridge) {
		return nil, errors.New("invalid OpenLAN bridge address")
	}
	p.Bridge = bridge
	if state.OpenVPN != nil {
		p.VPN, err = netip.ParsePrefix(state.OpenVPN.Subnet)
		if err != nil {
			return nil, errors.New("invalid OpenVPN subnet")
		}
	}
	return p.validate()
}

func (p *HostPolicy) validate() (*HostPolicy, error) {
	if !p.Listen.Addr().Is4() || !p.Listen.Addr().IsGlobalUnicast() ||
		p.Listen.Port() < 1024 || !validBridge(p.Bridge) ||
		!p.VPN.Addr().Is4() || !p.VPN.Addr().IsPrivate() || p.VPN != p.VPN.Masked() ||
		p.VPN.Bits() < 16 || p.VPN.Bits() > 28 || p.Bridge.Overlaps(p.VPN) ||
		p.Bridge.Contains(p.Listen.Addr()) || p.VPN.Contains(p.Listen.Addr()) ||
		len(p.Nodes) == 0 || len(p.Nodes) > 64 {
		return nil, errors.New("invalid host OpenLAN policy")
	}
	used := []netip.Prefix{p.Bridge.Masked(), p.VPN}
	for name, n := range p.Nodes {
		if name == "" || !n.Prefix.IsValid() || !n.Prefix.Addr().Is4() || !n.Prefix.Addr().IsPrivate() ||
			n.Prefix.Masked() != n.Prefix || n.Prefix.Bits() < 16 || n.Prefix.Bits() > 30 || n.Prefix.Contains(p.Listen.Addr()) {
			return nil, errors.New("invalid host private prefix")
		}
		for _, other := range used {
			if other.Overlaps(n.Prefix) {
				return nil, errors.New("overlapping host private prefixes")
			}
		}
		used = append(used, n.Prefix)
	}
	for _, n := range p.Nodes {
		if n.NextHop == "local" {
			continue
		}
		ip, err := netip.ParseAddr(n.NextHop)
		if err != nil || !ip.Is4() || !ip.IsGlobalUnicast() || ip == p.Listen.Addr() {
			return nil, errors.New("invalid host next hop")
		}
		for _, prefix := range used {
			if prefix.Contains(ip) {
				return nil, errors.New("host next hop overlaps a managed prefix")
			}
		}
	}
	return p, nil
}

// The only permitted link-local bridge is the dedicated single-host default.
func validBridge(p netip.Prefix) bool {
	return p.String() == DefaultBridge || (p.Addr().Is4() && p.Addr().IsPrivate() &&
		p.Bits() >= 16 && p.Bits() <= 30 && p.Masked().Addr() != p.Addr())
}

func (p *HostPolicy) nextHop(prefix string) string {
	for _, n := range p.Nodes {
		if n.Prefix.String() == prefix {
			if n.NextHop == "local" {
				// OpenLAN publishes this prefix to clients but skips a kernel
				// route when the hop is its own bridge IP (already connected).
				return p.Bridge.Addr().String()
			}
			return n.NextHop
		}
	}
	return ""
}

// PlanNodes binds the node responses to the names selected by the operator.
func (c *Client) PlanNodes(names []string, prefixes []netip.Prefix, snat, subnet string) (State, error) {
	if len(names) != len(prefixes) {
		return State{}, errors.New("missing node prefix")
	}
	if c.host != nil {
		for i, name := range names {
			n, ok := c.host.Nodes[name]
			if !ok || n.Prefix != prefixes[i] {
				return State{}, fmt.Errorf("private network on %s does not match host policy", name)
			}
		}
	}
	return c.Plan(prefixes, snat, subnet)
}

func (c *Client) HostPolicy() *HostPolicy { return c.host }
