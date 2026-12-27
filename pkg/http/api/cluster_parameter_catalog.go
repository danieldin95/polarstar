package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// Derive access for this request only. Never replace an explicit catalog ACL.
// A definition may delegate only resources its owner owns on the target node.
// A direct share grants read access. Public parameters also allow deployment.
type parameterResource struct{ owner, kind, name string }
type parameterCatalog map[parameterResource]bool

func sharedParameterCatalog(user schema.User) parameterCatalog {
	store := service.SERVICE.ClusterEnvDefs
	if store == nil || isManagerAdmin(user) || user.Name == "" {
		return nil
	}
	grants := make(parameterCatalog)
	for _, def := range store.List("") {
		if def.Owner == user.Name || (!def.Public && !sharedWith(user, def.SharedTo)) {
			continue
		}
		// Only the saved parameters can delegate access, never a mutable
		// external manifest, a deployment override, or a caller's copy.
		var spec schema.ClusterEnvironmentCreate
		if json.Unmarshal(def.Parameters, &spec) != nil {
			continue
		}
		add := func(kind, name string) {
			if name = strings.TrimSpace(name); name == "" {
				return
			}
			ref := parameterResource{def.Owner, kind, name}
			grants[ref] = grants[ref] || def.Public
		}
		source := func(template, image string) {
			if strings.TrimSpace(template) != "" {
				add(clusterResourceTemplate, template)
			} else {
				add(clusterResourceImage, image)
			}
		}
		if len(spec.Members) == 0 {
			source(spec.Template, spec.Image)
		}
		for _, m := range spec.Members {
			if strings.TrimSpace(m.Template) == "" && strings.TrimSpace(m.Image) == "" {
				source(spec.Template, spec.Image)
			} else {
				source(m.Template, m.Image)
			}
		}
		for _, key := range spec.SSHKeys {
			add("ssh_public_key", key)
		}
	}
	return grants
}

func (g parameterCatalog) reads(owner, kind, name string) bool {
	_, ok := g[parameterResource{owner, kind, strings.TrimSpace(name)}]
	return ok
}

func (g parameterCatalog) canDeploy(user schema.User, kind, node, name string) bool {
	owner, public, _ := clusterResourceAccess(kind, node, name, "", false)
	return clusterResourceVisibleWithPublic(user, owner, public) || g[parameterResource{owner, kind, name}]
}

// An image behind a template is shared only on that template's node and
// only when both records belong to the account sharing the parameters.
func (g parameterCatalog) backingImages(node string, templates map[string]string) map[string]string {
	if len(g) == 0 {
		return nil
	}
	images := make(map[string]string)
	for name, image := range templates {
		owner := clusterResourceOwner(clusterResourceTemplate, node, name, "")
		if image != "" && g.reads(owner, clusterResourceTemplate, name) && owner == clusterResourceOwner(clusterResourceImage, node, image, "") {
			images[image] = owner
		}
	}
	return images
}

func (g parameterCatalog) nodeImages(ctx context.Context, node schema.ClusterNode) map[string]string {
	for ref := range g {
		if ref.kind != clusterResourceTemplate || clusterResourceOwner(ref.kind, node.Name, ref.name, "") != ref.owner {
			continue
		}
		var list schema.ListTemplate
		if node.Name == schema.LocalNodeName {
			list = localCatalogTemplates()
		} else if err := nodeRequestJSONContext(ctx, node, http.MethodGet, "/api/v1/node/templates", nil, &list, clusterReadTimeout); err != nil {
			return nil
		}
		templates := make(map[string]string, len(list.Items))
		for _, t := range list.Items {
			templates[t.Name] = t.Image
		}
		return g.backingImages(node.Name, templates)
	}
	return nil
}
