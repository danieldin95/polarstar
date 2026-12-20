package api

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/danieldin95/lightstar/pkg/network"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// Network is the portable identity. Source is the bridge local to a node.
// A bridge can belong to more than one libvirt network, so never guess a
// network name when importing a bridge-only interface.
type templateNetworks []schema.Network

func (nets templateNetworks) byBridge(bridge string) (string, error) {
	name := ""
	for _, net := range nets {
		if bridge == "" || net.Bridge != bridge || net.Name == "" {
			continue
		}
		if name != "" && name != net.Name {
			return "", fmt.Errorf("bridge %q belongs to multiple networks; specify a network name", bridge)
		}
		name = net.Name
	}
	return name, nil
}

func (nets templateNetworks) byName(name string) (schema.Network, error) {
	var match schema.Network
	for _, net := range nets {
		if net.Name != name || name == "" {
			continue
		}
		if net.Bridge == "" {
			return schema.Network{}, fmt.Errorf("network %q has no bridge", name)
		}
		if match.Bridge != "" && match.Bridge != net.Bridge {
			return schema.Network{}, fmt.Errorf("network %q maps to multiple bridges", name)
		}
		match = net
	}
	if match.Bridge == "" {
		return schema.Network{}, fmt.Errorf("network %q is not available", name)
	}
	return match, nil
}

// Manager-owned VXLAN segments are host bridges, not libvirt networks.
var templateVXLANBridge = regexp.MustCompile(`^vr-[0-9]+$`)

func bindLocalTemplateNetworks(nics []schema.Interface) error {
	var nets templateNetworks
	items, err := network.ListNetworks()
	if err != nil {
		for _, nic := range nics {
			if nic.Network != "" && !templateVXLANBridge.MatchString(nic.Source) {
				return fmt.Errorf("cannot resolve network %q: %w", nic.Network, err)
			}
		}
	} else {
		for i := range items {
			bridge, _ := items[i].GetBridgeName()
			nets = append(nets, schema.Network{Name: items[i].Name, Bridge: bridge})
			_ = items[i].Free()
		}
	}
	return nets.bindLocal(nics)
}

func (nets templateNetworks) bindLocal(nics []schema.Interface) error {
	for i := range nics {
		nic := &nics[i]
		nic.Source = strings.TrimSpace(nic.Source)
		nic.Network = strings.TrimSpace(nic.Network)
		if nic.Network != "" {
			if templateVXLANBridge.MatchString(nic.Source) {
				continue
			}
			net, err := nets.byName(nic.Network)
			if err != nil {
				return fmt.Errorf("interface %d: %w", i+1, err)
			}
			nic.Source = net.Bridge
		} else if nic.Source == "" {
			return fmt.Errorf("interface %d: network name or bridge is required", i+1)
		} else {
			// Keep raw host bridges usable. Only attach a name if unambiguous.
			nic.Network, _ = nets.byBridge(nic.Source)
		}
	}
	return nil
}
