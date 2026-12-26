package service

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/alert"
	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// ClusterEnvironments is the manager-owned store for cluster environments.
// Node-local Automation environments stay in the node's own Environments store;
// this file only keeps the cluster metadata (owner, state, task, members).
type ClusterEnvironments struct {
	Lock  sync.RWMutex
	File  string
	Items map[string]*schema.ClusterEnvironmentRecord
}

// Load reads cluster/environments.json. A missing file means no managed
// environments yet; interrupted "creating" records are marked failed so a
// manager restart cannot leave the UI showing a phantom in-progress create.
func (e *ClusterEnvironments) Load(file string) error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	e.File = file
	e.Items = make(map[string]*schema.ClusterEnvironmentRecord)
	data, err := os.ReadFile(file)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	records := make([]*schema.ClusterEnvironmentRecord, 0, 16)
	if err := json.Unmarshal(data, &records); err != nil {
		return err
	}
	interrupted := false
	for _, record := range records {
		if record == nil || strings.TrimSpace(record.Name) == "" {
			continue
		}
		if record.State == "creating" || record.State == "deleting" {
			record.State = "failed"
			if len(record.Networks) > 0 {
				record.State = "partial"
				for i := range record.Members {
					if record.Members[i].State == "creating" {
						record.Members[i].State = "unknown"
					}
				}
			}
			record.Error = "manager restarted before the environment operation finished"
			record.UpdatedAt = time.Now().Format(time.RFC3339)
			record.Version = libstar.GenUUID()
			interrupted = true
		}
		ensureVersion(&record.Version)
		e.Items[record.Name] = record
	}
	if interrupted {
		_ = e.saveLocked()
	}
	return nil
}

func (e *ClusterEnvironments) Save() error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	return e.saveLocked()
}

func (e *ClusterEnvironments) saveLocked() error {
	if e.File == "" {
		return nil
	}
	records := make([]*schema.ClusterEnvironmentRecord, 0, len(e.Items))
	for _, record := range e.Items {
		records = append(records, record)
	}
	sort.SliceStable(records, func(i, j int) bool { return records[i].Name < records[j].Name })
	return savePrivateJSON(e.File, records)
}

var (
	ErrVNIConflict  = errors.New("environment VNI is already allocated")
	ErrVNIExhausted = errors.New("no free environment VNI")
)

// The environment record is the allocation ledger. Persisting placement and
// reservation in the same write avoids a crash window between two files.
func (e *ClusterEnvironments) allocateLocked(networks []schema.EnvironmentNetwork) error {
	if len(networks) == 0 {
		return nil
	}
	used := make(map[int]bool)
	for _, item := range e.Items {
		for _, n := range item.Networks {
			used[n.VNI] = true
		}
	}
	for i := range networks {
		n := &networks[i]
		if n.VNI == 0 {
			for id := schema.MinEnvironmentVNI; id <= schema.MaxEnvironmentVNI; id++ {
				if !used[id] {
					n.VNI = id
					break
				}
			}
		}
		if !schema.ValidEnvironmentVNI(n.VNI) {
			return ErrVNIExhausted
		}
		if used[n.VNI] {
			return ErrVNIConflict
		}
		used[n.VNI] = true
	}
	return nil
}

func cloneNetworks(networks []schema.EnvironmentNetwork) []schema.EnvironmentNetwork {
	out := slices.Clone(networks)
	for i := range out {
		out[i].Remotes = slices.Clone(out[i].Remotes)
		out[i].Segments = slices.Clone(out[i].Segments)
	}
	return out
}

func (e *ClusterEnvironments) Add(record schema.ClusterEnvironmentRecord) error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	if e.Items == nil {
		e.Items = make(map[string]*schema.ClusterEnvironmentRecord)
	}
	if _, exists := e.Items[record.Name]; exists {
		return os.ErrExist
	}
	copy := cloneDeployment(record)
	ensureVersion(&copy.Version)
	if err := e.allocateLocked(copy.Networks); err != nil {
		return err
	}
	e.Items[record.Name] = &copy
	if err := e.saveLocked(); err != nil {
		delete(e.Items, record.Name)
		return err
	}
	return nil
}

func (e *ClusterEnvironments) Get(name string) (schema.ClusterEnvironmentRecord, bool) {
	e.Lock.RLock()
	defer e.Lock.RUnlock()
	record, ok := e.Items[name]
	if !ok {
		return schema.ClusterEnvironmentRecord{}, false
	}
	copy := cloneDeployment(*record)
	copy.Owner = schema.NormalizeOwner(copy.Owner)
	return copy, true
}

func (e *ClusterEnvironments) List(owner string) []schema.ClusterEnvironmentRecord {
	e.Lock.RLock()
	defer e.Lock.RUnlock()
	out := make([]schema.ClusterEnvironmentRecord, 0, len(e.Items))
	for _, record := range e.Items {
		if owner != "" && schema.NormalizeOwner(record.Owner) != owner {
			continue
		}
		copy := cloneDeployment(*record)
		copy.Owner = schema.NormalizeOwner(copy.Owner)
		out = append(out, copy)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (e *ClusterEnvironments) Update(name string, fn func(*schema.ClusterEnvironmentRecord)) error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	record, ok := e.Items[name]
	if !ok {
		return os.ErrNotExist
	}
	return e.updateLocked(record, fn)
}

// SetVisibility applies to the authorised deployment even if its source was
// deleted. Never publish a different deployment that reused the same name.
func (e *ClusterEnvironments) SetVisibility(target schema.ClusterEnvironmentRecord, public bool, sharedTo string) error {
	e.Lock.Lock()
	defer e.Lock.Unlock()
	record, ok := e.Items[target.Name]
	if !ok || record.EnvRevision == 0 || record.Environment != target.Environment ||
		record.EnvID != target.EnvID || record.TaskID != target.TaskID || schema.NormalizeOwner(record.Owner) != target.Owner {
		return os.ErrNotExist
	}
	if record.Version != target.Version {
		return ErrVersionConflict
	}
	return e.updateLocked(record, func(item *schema.ClusterEnvironmentRecord) { item.Public, item.SharedTo = public, sharedTo })
}

func (e *ClusterEnvironments) updateLocked(record *schema.ClusterEnvironmentRecord, fn func(*schema.ClusterEnvironmentRecord)) error {
	old := *record
	next := cloneDeployment(old)
	fn(&next)
	next.UpdatedAt = time.Now().Format(time.RFC3339)
	next.Version = libstar.GenUUID()
	*record = cloneDeployment(next)
	if err := e.saveLocked(); err != nil {
		*record = old
		return err
	}
	alert.NotifyDeploymentTransition(next.Name, schema.NormalizeOwner(next.Owner), old.State, next.State, next.Error)
	return nil
}

func (e *ClusterEnvironments) Del(name string) (bool, error) {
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

// ensure the directory exists even when the file was never written before.
func (e *ClusterEnvironments) ensureDir() error {
	if e.File == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(e.File), 0700); err != nil {
		libstar.Warn("ClusterEnvironments.ensureDir %s", err)
		return err
	}
	return nil
}

// MemberOwner resolves deployments written before the instance ledger was
// populated. A node-local username or a reused guest name is never sufficient.
func (e *ClusterEnvironments) MemberOwner(node, uuid string) string {
	e.Lock.RLock()
	defer e.Lock.RUnlock()
	for _, record := range e.Items {
		for _, m := range record.Members {
			if uuid != "" && m.Node == node && m.Instance == uuid && m.State == "ready" &&
				schema.NormalizeOwner(m.Owner) == schema.NormalizeOwner(record.Owner) {
				return schema.NormalizeOwner(record.Owner)
			}
		}
	}
	return schema.DefaultOwner
}
