package api

import (
	"encoding/xml"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/danieldin95/lightstar/pkg/network"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Serialize local template binding and registration with the reference check
// and undefine, so a concurrent create cannot slip between them.
var templateNetworkChanges sync.Mutex

type networkTemplateConflict struct {
	Network   string   `json:"network"`
	Templates []string `json:"templates"`
}

func (c *networkTemplateConflict) Error() string {
	message := fmt.Sprintf("network %q is referenced by templates", c.Network)
	if len(c.Templates) > 0 {
		message += ": " + strings.Join(c.Templates, ", ")
	}
	return message + "; pass force=true to delete it"
}

// Only a template conflict permits a force retry. In particular, an active
// environment can also return network_in_use but is never forceable.
func writeNetworkConflict(w http.ResponseWriter, r *http.Request, err error) bool {
	if err == errResourceBusy {
		ErrorJson(w, http.StatusConflict, "network_busy", err.Error())
		return true
	}
	var conflict *networkTemplateConflict
	if !errors.As(err, &conflict) {
		return false
	}
	user, ok := GetUser(r)
	if !ok || !(isManagerAdmin(user) || user.Token != "" && HasScope(user, service.ScopeNodeCatalogR)) {
		conflict = &networkTemplateConflict{Network: conflict.Network}
	}
	writeJSON(w, http.StatusConflict, map[string]any{"error": map[string]any{
		"code": "network_in_use", "message": conflict.Error(), "forceAllowed": true,
		"network": conflict.Network, "templates": conflict.Templates,
	}})
	return true
}

func networkTemplateReferences(templates []schema.Template, name, bridge string) []string {
	var refs []string
	for _, tpl := range templates {
		nics := tpl.Interfaces
		if len(nics) == 0 {
			// Match applyTemplate's default for pre-interface templates.
			nics = []schema.Interface{{Source: "virbr0"}}
		}
		for _, nic := range nics {
			if nic.Type == "hostdev" {
				continue
			}
			// A named network follows its name even if its old bridge is
			// now assigned to a different network.
			n := strings.TrimSpace(nic.Network)
			if (n != "" && n == name) || (n == "" && bridge != "" && strings.TrimSpace(nic.Source) == bridge) {
				refs = append(refs, tpl.Name)
				break
			}
		}
	}
	return refs
}

func checkNetworkTemplates(net *network.Network) error {
	if service.SERVICE.Templates == nil {
		return nil
	}
	templates := service.SERVICE.Templates.List()
	if len(templates) == 0 {
		return nil
	}
	desc, err := net.GetXMLDesc(0)
	if err != nil {
		return fmt.Errorf("check network template references: %w", err)
	}
	var def network.NetworkXML
	if err := xml.Unmarshal([]byte(desc), &def); err != nil {
		return fmt.Errorf("check network template references: %w", err)
	}
	// LookupNetwork may have retained the caller's UUID if net-name failed.
	// Use the canonical name from the definition for both deletion routes.
	name := strings.TrimSpace(def.Name)
	if name == "" {
		return errors.New("check network template references: missing network name")
	}
	if refs := networkTemplateReferences(templates, name, def.Bridge.Name); len(refs) > 0 {
		return &networkTemplateConflict{Network: name, Templates: refs}
	}
	return nil
}
