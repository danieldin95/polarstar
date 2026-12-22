package service

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"sync"

	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// Environments persists the project environments and the instance they own.
type Environments struct {
	Lock  sync.RWMutex
	File  string
	Items map[string]*schema.Environment `json:"environments"`
}

func (e *Environments) Load(file string) error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	e.File = file
	e.Items = make(map[string]*schema.Environment)
	data, err := os.ReadFile(file)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if err := json.Unmarshal(data, &e.Items); err != nil {
		e.Items = make(map[string]*schema.Environment)
		return err
	}
	if e.Items == nil {
		e.Items = make(map[string]*schema.Environment)
	}
	for _, v := range e.Items {
		if v != nil {
			ensureVersion(&v.Version)
		}
	}
	return nil
}

func (e *Environments) Save() error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	return e.saveLocked()
}

func (e *Environments) saveLocked() error {
	if e.File == "" {
		return nil
	}
	return savePrivateJSON(e.File, e.Items)
}

func (e *Environments) Add(environment schema.Environment) error {
	if !ValidCatalogName(environment.Name) {
		return fmt.Errorf("a valid environment name is required")
	}
	e.Lock.Lock()
	defer e.Lock.Unlock()
	if e.Items == nil {
		e.Items = make(map[string]*schema.Environment)
	}
	if _, ok := e.Items[environment.Name]; ok {
		return fmt.Errorf("environment %q already exists", environment.Name)
	}
	copy := cloneEnvironment(environment)
	ensureVersion(&copy.Version)
	e.Items[environment.Name] = &copy
	if err := e.saveLocked(); err != nil {
		delete(e.Items, environment.Name)
		return err
	}
	return nil
}

// Set replaces only the snapshot previously returned by Get. It cannot
// recreate a removed environment or update a new guest with the same name.
func (e *Environments) Set(environment schema.Environment) error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	previous := e.Items[environment.Name]
	if previous == nil || previous.Version != environment.Version || previous.Instance != environment.Instance {
		return ErrVersionConflict
	}
	next := cloneEnvironment(environment)
	next.Version = libstar.GenUUID()
	e.Items[next.Name] = &next
	if err := e.saveLocked(); err != nil {
		e.Items[next.Name] = previous
		return err
	}
	return nil
}

func (e *Environments) Get(name string) (schema.Environment, bool) {
	e.Lock.RLock()
	defer e.Lock.RUnlock()
	environment := e.Items[name]
	if environment == nil {
		return schema.Environment{}, false
	}
	copy := cloneEnvironment(*environment)
	copy.Owner = schema.NormalizeOwner(copy.Owner)
	return copy, true
}

func (e *Environments) List(owner string) []schema.Environment {
	e.Lock.RLock()
	defer e.Lock.RUnlock()
	out := make([]schema.Environment, 0, len(e.Items))
	for _, environment := range e.Items {
		if environment == nil {
			continue
		}
		if owner != "" && schema.NormalizeOwner(environment.Owner) != owner {
			continue
		}
		copy := cloneEnvironment(*environment)
		copy.Owner = schema.NormalizeOwner(copy.Owner)
		out = append(out, copy)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (e *Environments) Del(name string) (bool, error) {
	return e.delete(name, nil)
}

func (e *Environments) DeleteSnapshot(target schema.Environment) (bool, error) {
	return e.delete(target.Name, &target)
}

func (e *Environments) delete(name string, target *schema.Environment) (bool, error) {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	environment, ok := e.Items[name]
	if !ok {
		return false, nil
	}
	if target != nil && (environment.Version != target.Version || environment.Instance != target.Instance) {
		return false, ErrVersionConflict
	}
	delete(e.Items, name)
	if err := e.saveLocked(); err != nil {
		e.Items[name] = environment
		return false, err
	}
	return true, nil
}
