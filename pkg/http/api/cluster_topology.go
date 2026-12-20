package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Allocate one address per selected subnet. An omitted network list joins
// every private network; explicit selections are resolved in declaration order.
func prepareEnvironmentNetwork(req schema.ClusterEnvironmentCreate, members []schema.ClusterEnvironmentMember) ([]schema.EnvironmentNetwork, error) {
	if len(req.Links) != 0 || len(req.Networks) > schema.MaxEnvironmentNetworks {
		return nil, errors.New("at most three private networks without explicit links are supported")
	}
	networks := slices.Clone(req.Networks)
	prefixes := make([]netip.Prefix, len(networks))
	names := make(map[string]bool)
	for i := range networks {
		n := &networks[i]
		n.Segments = nil
		if n.Name == "" {
			n.Name = "lab"
			if i > 0 {
				n.Name = fmt.Sprintf("lab%d", i+1)
			}
		}
		if n.Provider == "" {
			n.Provider = "vxlan-mesh"
		}
		if n.MTU == 0 {
			n.MTU = 1450
		}
		if n.Prefix == "" {
			// Include explicit prefixes in later rows before assigning this one.
			available := suggestedVXLANSubnets(networks)
			if len(available) == 0 {
				return nil, errors.New("no automatic VXLAN subnet available, specify a prefix")
			}
			n.Prefix = available[0]
		}
		if !service.ValidCatalogName(n.Name) || names[n.Name] || n.Provider != "vxlan-mesh" || n.DHCP {
			return nil, errors.New("expected uniquely named vxlan-mesh networks with DHCP disabled")
		}
		names[n.Name] = true
		if n.VNI != 0 && !schema.ValidEnvironmentVNI(n.VNI) {
			return nil, fmt.Errorf("VNI must be in %d–%d or 0 for automatic allocation", schema.MinEnvironmentVNI, schema.MaxEnvironmentVNI)
		}
		p, err := schema.EnvironmentPrefix(n.Prefix, n.MTU)
		if err != nil {
			return nil, err
		}
		for j, other := range prefixes[:i] {
			if p.Overlaps(other) {
				return nil, fmt.Errorf("networks %q and %q overlap", networks[j].Name, n.Name)
			}
			if n.VNI != 0 && networks[j].VNI == n.VNI {
				return nil, fmt.Errorf("duplicate VNI %d", n.VNI)
			}
		}
		prefixes[i] = p
	}
	selected := make([][]string, len(members))
	for i := range members {
		m := &members[i]
		for j, name := range m.Networks {
			if !names[name] || slices.Contains(m.Networks[:j], name) {
				return nil, fmt.Errorf("instance %q references an unknown or duplicate network %q", m.Name, name)
			}
		}
		selected[i] = m.Networks
		m.Networks, m.IPs, m.IP = nil, nil, ""
	}
	for i := range networks {
		n := &networks[i]
		addr := prefixes[i].Addr().Next()
		seen := make(map[string]bool)
		for j := range members {
			if len(selected[j]) > 0 && !slices.Contains(selected[j], n.Name) {
				continue
			}
			m := &members[j]
			addr = addr.Next()
			if !prefixes[i].Contains(addr.Next()) {
				return nil, fmt.Errorf("not enough instance IPs in %s", prefixes[i])
			}
			m.Networks = append(m.Networks, n.Name)
			m.IPs = append(m.IPs, addr.String())
			m.IP = m.IPs[0]
			if !seen[m.Node] {
				seen[m.Node] = true
				n.Segments = append(n.Segments, schema.EnvironmentSegment{Node: m.Node, State: "pending"})
			}
		}
		if len(n.Segments) == 0 {
			return nil, fmt.Errorf("network %q has no instances", n.Name)
		}
		if len(n.Segments) > 1 {
			endpoints := make(map[string]bool)
			for j := range n.Segments {
				seg := &n.Segments[j]
				node, ok := service.SERVICE.Cluster.Get(seg.Node)
				if !ok {
					return nil, fmt.Errorf("node %q is no longer registered", seg.Node)
				}
				local, err := clusterNodeVXLANAddress(node)
				if err != nil {
					return nil, err
				}
				if endpoints[local] {
					return nil, fmt.Errorf("node %q reuses VXLAN underlay %s", seg.Node, local)
				}
				seg.Local = local
				endpoints[local] = true
			}
		}
	}
	return networks, nil
}

const segmentsPath = "/api/v1/node/topology/segments"

func nodeSegment(record schema.ClusterEnvironmentRecord, network, index int) schema.TopologySegment {
	n := record.Networks[network]
	s := schema.TopologySegment{ID: record.TaskID, VNI: n.VNI, Prefix: n.Prefix, MTU: n.MTU, Local: n.Segments[index].Local}
	for i, peer := range n.Segments {
		if i != index {
			s.Peers = append(s.Peers, peer.Local)
		}
	}
	return s
}

func setSegmentState(name string, network, index int, state, message string) error {
	return clusterEnvironmentStore().Update(name, func(rec *schema.ClusterEnvironmentRecord) {
		s := &rec.Networks[network].Segments[index]
		s.State, s.Error = state, message
	})
}

func ensureEnvironmentSegments(record schema.ClusterEnvironmentRecord) error {
	for network, n := range record.Networks {
		for i, seg := range n.Segments {
			node, _, _, err := validateClusterEnvironmentNode(seg.Node)
			if err != nil {
				return err
			}
			if err := setSegmentState(record.Name, network, i, "creating", ""); err != nil {
				return err
			}
			spec := nodeSegment(record, network, i)
			var result schema.TopologySegment
			err = nodeRequestJSONContext(context.Background(), node, http.MethodPost, segmentsPath, spec, &result, time.Minute)
			if err == nil && (result.ID != spec.ID || result.VNI != spec.VNI) {
				err = errors.New("segment acknowledgement does not match allocation")
			}
			if err != nil {
				state := "unknown"
				if status := asProbeError(err).status; status >= 400 && status < 500 {
					state = "failed" // rejected before any changes
				}
				_ = setSegmentState(record.Name, network, i, state, err.Error())
				return fmt.Errorf("segment on %s: %w", seg.Node, err)
			}
			if err := setSegmentState(record.Name, network, i, "ready", ""); err != nil {
				return err
			}
		}
	}
	return nil
}

func removeEnvironmentSegments(record schema.ClusterEnvironmentRecord) error {
	if len(record.Networks) == 0 {
		return nil
	}
	var failures []error
	for network, n := range record.Networks {
		for i, seg := range n.Segments {
			switch seg.State {
			case "pending", "failed", "deleted":
				continue
			}
			node, ok := service.SERVICE.Cluster.Get(seg.Node)
			var err error
			if !ok {
				err = errEnvironmentNodeMissing
			} else {
				path := fmt.Sprintf("%s/%d?id=%s", segmentsPath, n.VNI, url.QueryEscape(record.TaskID))
				err = nodeRequestJSONContext(context.Background(), node, http.MethodDelete, path, nil, nil, time.Minute)
			}
			if err != nil {
				_ = setSegmentState(record.Name, network, i, "unknown", err.Error())
				failures = append(failures, fmt.Errorf("remove segment on %s: %w", seg.Node, err))
			} else if err = setSegmentState(record.Name, network, i, "deleted", ""); err != nil {
				failures = append(failures, err)
			}
		}
	}
	return errors.Join(failures...)
}
