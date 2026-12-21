package service

import (
	"encoding/json"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
)

// ClusterEnvironmentDefinitions persists reusable Env configuration. Runtime
// state and allocation ledgers live in ClusterEnvironments as Deployments.
type ClusterEnvironmentDefinitions struct {
	Lock  sync.RWMutex
	File  string
	Items map[string]*schema.ClusterEnvironmentDefinition
}

func (e *ClusterEnvironmentDefinitions) Load(file string) error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	e.File = file
	e.Items = make(map[string]*schema.ClusterEnvironmentDefinition)
	data, err := os.ReadFile(file)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var records []*schema.ClusterEnvironmentDefinition
	if err := json.Unmarshal(data, &records); err != nil {
		return err
	}
	for _, record := range records {
		if record == nil || strings.TrimSpace(record.Name) == "" {
			continue
		}
		if record.Revision < 1 {
			record.Revision = 1
		}
		e.Items[record.Name] = record
	}
	return nil
}

func (e *ClusterEnvironmentDefinitions) saveLocked() error {
	if e.File == "" {
		return nil
	}
	records := make([]*schema.ClusterEnvironmentDefinition, 0, len(e.Items))
	for _, record := range e.Items {
		copy := *record
		records = append(records, &copy)
	}
	sort.Slice(records, func(i, j int) bool { return records[i].Name < records[j].Name })
	return savePrivateJSON(e.File, records)
}

func (e *ClusterEnvironmentDefinitions) Save() error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	return e.saveLocked()
}

func (e *ClusterEnvironmentDefinitions) Add(record schema.ClusterEnvironmentDefinition) error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	if e.Items == nil {
		e.Items = make(map[string]*schema.ClusterEnvironmentDefinition)
	}
	if _, exists := e.Items[record.Name]; exists {
		return os.ErrExist
	}
	copy := record
	e.Items[record.Name] = &copy
	if err := e.saveLocked(); err != nil {
		delete(e.Items, record.Name)
		return err
	}
	return nil
}

func (e *ClusterEnvironmentDefinitions) Get(name string) (schema.ClusterEnvironmentDefinition, bool) {
	e.Lock.RLock()
	defer e.Lock.RUnlock()
	record, ok := e.Items[name]
	if !ok {
		return schema.ClusterEnvironmentDefinition{}, false
	}
	copy := *record
	copy.Owner = schema.NormalizeOwner(copy.Owner)
	return copy, true
}

func (e *ClusterEnvironmentDefinitions) List(owner string) []schema.ClusterEnvironmentDefinition {
	e.Lock.RLock()
	defer e.Lock.RUnlock()
	out := make([]schema.ClusterEnvironmentDefinition, 0, len(e.Items))
	for _, record := range e.Items {
		if owner != "" && schema.NormalizeOwner(record.Owner) != owner {
			continue
		}
		copy := *record
		copy.Owner = schema.NormalizeOwner(copy.Owner)
		out = append(out, copy)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (e *ClusterEnvironmentDefinitions) Replace(name string,
	request schema.ClusterEnvironmentDefinitionRequest) (schema.ClusterEnvironmentDefinition, error) {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	record, ok := e.Items[name]
	if !ok {
		return schema.ClusterEnvironmentDefinition{}, os.ErrNotExist
	}
	old := *record
	record.Source = request.Source
	record.Parameters = append(json.RawMessage(nil), request.Parameters...)
	record.Revision++
	record.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	if err := e.saveLocked(); err != nil {
		*record = old
		return schema.ClusterEnvironmentDefinition{}, err
	}
	return *record, nil
}

func (e *ClusterEnvironmentDefinitions) Del(name string) (bool, error) {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	record, ok := e.Items[name]
	if !ok {
		return false, nil
	}
	delete(e.Items, name)
	if err := e.saveLocked(); err != nil {
		e.Items[name] = record
		return false, err
	}
	return true, nil
}
