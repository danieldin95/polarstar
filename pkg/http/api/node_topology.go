package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"strconv"

	"github.com/danieldin95/lightstar/pkg/cloudinit"
	"github.com/danieldin95/lightstar/pkg/network"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func topologyError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, network.ErrSegmentMissing):
		ErrorJson(w, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, network.ErrBridgeConflict):
		ErrorJson(w, http.StatusConflict, "segment_conflict", err.Error())
	default:
		ErrorJson(w, http.StatusInternalServerError, "segment_failed", err.Error())
	}
}

func (Node) TopologySegment(w http.ResponseWriter, r *http.Request) {
	scope := service.ScopeNodeNetworksRW
	if r.Method == http.MethodGet {
		scope = service.ScopeNodeNetworksR
	}
	if !nodeScopeAllowed(w, r, scope) {
		return
	}
	if user, _ := GetUser(r); user.Token == "" {
		ErrorJson(w, http.StatusForbidden, "forbidden", "a node service token is required")
		return
	}
	if r.Method == http.MethodPost {
		var spec schema.TopologySegment
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&spec); err != nil {
			ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
			return
		}
		if err := network.ValidateSegment(spec); err != nil {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_topology", err.Error())
			return
		}
		if err := network.HOST.EnsureSegment(spec); err != nil {
			topologyError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, spec)
		return
	}
	raw, _ := GetArg(r, "vni")
	vni, err := strconv.Atoi(raw)
	if err != nil || !schema.ValidEnvironmentVNI(vni) {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_topology", "invalid segment VNI")
		return
	}
	if r.Method == http.MethodPut {
		var spec schema.TopologySegment
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&spec); err != nil {
			ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
			return
		}
		if spec.VNI != vni {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_topology", "segment VNI does not match the path")
			return
		}
		if err := network.ValidateSegment(spec); err != nil {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_topology", err.Error())
			return
		}
		if err := network.HOST.UpdateSegment(spec); err != nil {
			topologyError(w, err)
			return
		}
		ResponseJson(w, spec)
		return
	}
	if r.Method == http.MethodDelete {
		id := r.URL.Query().Get("id")
		if id == "" {
			ErrorJson(w, http.StatusBadRequest, "invalid_topology", "allocation ID required")
			return
		}
		if err := network.HOST.DeleteSegment(vni, id, ensureUnusedBridge); err != nil {
			topologyError(w, err)
			return
		}
		ResponseJson(w, map[string]string{"message": "deleted"})
		return
	}
	spec, err := network.HOST.Segment(vni)
	if err != nil {
		topologyError(w, err)
		return
	}
	ResponseJson(w, spec)
}

type environmentOverlay struct {
	segment schema.TopologySegment
	ip      string
}

// Keep the DHCP management interface first. Reuse template NICs matching an
// allocated bridge, then match every private address by its unique MAC.
func attachEnvironmentNetworks(conf *schema.Instance, overlays []environmentOverlay) error {
	byBridge := make(map[string]int)
	nics := make([]schema.Interface, len(overlays))
	for i, item := range overlays {
		bridge := item.segment.Bridge()
		if _, found := byBridge[bridge]; found {
			return errors.New("duplicate environment bridge")
		}
		byBridge[bridge] = i
	}
	var base []schema.Interface
	for _, nic := range conf.Interfaces {
		if i, ok := byBridge[nic.Source]; ok {
			if nics[i].Source != "" {
				return errors.New("template includes the environment bridge more than once")
			}
			nics[i] = nic
		} else {
			nic.Address = ""
			base = append(base, nic)
		}
	}
	if len(base) == 0 {
		base = []schema.Interface{{Source: "virbr0", Model: "virtio"}}
	}
	used := make(map[string]bool)
	nextMAC := func() string {
		for {
			if mac := randomMAC(); !used[mac] {
				used[mac] = true
				return mac
			}
		}
	}
	base[0].Address = nextMAC()
	var config []cloudinit.OverlayNIC
	for i, item := range overlays {
		prefix, err := netip.ParsePrefix(item.segment.Prefix)
		if err != nil {
			return err
		}
		nic := &nics[i]
		nic.Source, nic.Address = item.segment.Bridge(), nextMAC()
		if nic.Model == "" {
			nic.Model = "virtio"
		}
		config = append(config, cloudinit.OverlayNIC{MAC: nic.Address, Address: fmt.Sprintf("%s/%d", item.ip, prefix.Bits()), MTU: item.segment.MTU})
	}
	conf.Interfaces = append(base, nics...)
	if conf.CloudInit == nil {
		conf.CloudInit = &schema.CloudInit{}
	}
	data, err := cloudinit.EnvironmentNetworks(base[0].Address, config)
	conf.CloudInit.NetworkConfig = data
	return err
}
