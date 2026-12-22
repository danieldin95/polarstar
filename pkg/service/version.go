package service

import (
	"errors"
	"maps"
	"slices"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// Version tokens identify a saved snapshot, including across delete/recreate.
// They are independent of the parameter revision used by deployments.
var ErrVersionConflict = errors.New("resource changed, reload and retry")

func ensureVersion(v *string) {
	if *v == "" {
		*v = libstar.GenUUID()
	}
}

func clonePtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneDefinition(v schema.ClusterEnvironmentDefinition) schema.ClusterEnvironmentDefinition {
	v.Source = clonePtr(v.Source)
	v.Parameters = slices.Clone(v.Parameters)
	return v
}

func cloneEnvironment(v schema.Environment) schema.Environment {
	v.Labels = maps.Clone(v.Labels)
	v.DataDisks = slices.Clone(v.DataDisks)
	v.SSHKeys = slices.Clone(v.SSHKeys)
	v.Project.Auto = clonePtr(v.Project.Auto)
	return v
}

func cloneDeployment(v schema.ClusterEnvironmentRecord) schema.ClusterEnvironmentRecord {
	v.Source = clonePtr(v.Source)
	v.Spec = cloneEnvironment(v.Spec)
	v.Networks = cloneNetworks(v.Networks)
	v.Members = slices.Clone(v.Members)
	for i := range v.Members {
		m := &v.Members[i]
		m.Bootstrap = clonePtr(m.Bootstrap)
		m.Labels = maps.Clone(m.Labels)
		m.IPs = slices.Clone(m.IPs)
		m.Networks = slices.Clone(m.Networks)
		m.DataDisks = slices.Clone(m.DataDisks)
	}
	return v
}

func cloneNode(v schema.ClusterNode) schema.ClusterNode {
	v.Labels = maps.Clone(v.Labels)
	v.Capabilities = slices.Clone(v.Capabilities)
	v.Instances = clonePtr(v.Instances)
	return v
}

func cloneNodeFacts(v schema.NodeFacts) schema.NodeFacts {
	v.Labels = maps.Clone(v.Labels)
	v.Capabilities = slices.Clone(v.Capabilities)
	v.Storage = slices.Clone(v.Storage)
	v.Secrets = slices.Clone(v.Secrets)
	if v.Network != nil {
		v.Network = clonePtr(v.Network)
		v.Network.Nics = slices.Clone(v.Network.Nics)
		v.Network.Bridges = slices.Clone(v.Network.Bridges)
	}
	if v.Catalog != nil {
		v.Catalog = clonePtr(v.Catalog)
		v.Catalog.Images = slices.Clone(v.Catalog.Images)
		v.Catalog.Templates = slices.Clone(v.Catalog.Templates)
		v.Catalog.ImageArch = maps.Clone(v.Catalog.ImageArch)
		v.Catalog.TemplateArch = maps.Clone(v.Catalog.TemplateArch)
	}
	return v
}
