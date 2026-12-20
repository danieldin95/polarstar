package api

import (
	"encoding/binary"
	"fmt"
	"net/netip"
	"slices"

	"github.com/danieldin95/lightstar/pkg/schema"
)

// Suggest consecutive /24s starting at 10.77.0.0, skipping every block
// touched by a shared or private mesh (including custom-sized prefixes).
// Creation recomputes this under clusterVNIReservation. The list view only
// previews the result and never reserves addresses.
func suggestedVXLANSubnets(extra []schema.EnvironmentNetwork) []string {
	type span struct{ first, last uint32 }
	var used []span
	add := func(raw string) {
		p, err := netip.ParsePrefix(raw)
		if err != nil || !p.Addr().Is4() {
			return
		}
		ip := p.Masked().Addr().As4()
		first := binary.BigEndian.Uint32(ip[:])
		last := first | (^uint32(0) >> p.Bits())
		used = append(used, span{first >> 8, last >> 8})
	}
	for _, network := range clusterNetworkStore().List() {
		add(network.Prefix)
	}
	for _, env := range clusterEnvironmentStore().List("") {
		for _, network := range env.Networks {
			add(network.Prefix)
		}
	}
	for _, network := range extra {
		add(network.Prefix)
	}
	slices.SortFunc(used, func(a, b span) int { return int(a.first) - int(b.first) })
	result := make([]string, 0, schema.MaxEnvironmentNetworks)
	for block := uint32(10<<16 | 77<<8); block < 11<<16 && len(result) < schema.MaxEnvironmentNetworks; {
		if len(used) > 0 && used[0].first <= block {
			block = max(block, used[0].last+1)
			used = used[1:]
			continue
		}
		result = append(result, fmt.Sprintf("10.%d.%d.0/24", block>>8&255, block&255))
		block++
	}
	return result
}
