package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/event"
	"github.com/danieldin95/lightstar/pkg/janitor"
	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// clusterEnvironmentJanitorItems lists the managed environments with a TTL.
func clusterEnvironmentJanitorItems() []janitor.Item {
	if service.SERVICE.ClusterEnvs == nil {
		return nil
	}
	records := service.SERVICE.ClusterEnvs.List("")
	items := make([]janitor.Item, 0, len(records))
	for _, record := range records {
		if record.ExpiryStopped || strings.TrimSpace(record.ExpiresAt) == "" {
			continue
		}
		expires, err := time.Parse(time.RFC3339, record.ExpiresAt)
		if err != nil {
			libstar.Warn("janitor: cluster environment %s has an invalid expiresAt %q", record.Name, record.ExpiresAt)
			continue
		}
		items = append(items, janitor.Item{Kind: "environment", Name: record.Name, Version: record.Version, ExpiresAt: expires})
	}
	return items
}

// stopExpiredMember returns true only when the node confirms the guest is off.
// ACPI shutdown is asynchronous. A later sweep checks for completion.
func stopExpiredMember(record schema.ClusterEnvironmentRecord, member schema.ClusterEnvironmentMember) (bool, error) {
	key := managedResource{clusterResourceInstance, member.Node, member.Instance}
	if !managerOps.try(key) {
		return false, errEnvironmentBusy
	}
	defer managerOps.release(key)
	target, err := verifyEnvironmentGuest(context.Background(), record.Owner, record.Name, member, false)
	if err != nil {
		return false, err
	}
	switch target.guest.State {
	case "shutoff":
		return true, nil
	case "shutdown":
		return false, nil
	}
	if err := target.power("shutdown"); err != nil {
		return false, err
	}
	auditExpiry(record, member, "accepted", 202)
	return false, nil
}

// Serialize the expiry check and power actions with renewal and manual deletion.
func stopExpiredClusterEnvironment(item janitor.Item) error {
	if !deploymentOps.try(item.Name) {
		return janitor.ErrSkipped
	}
	defer deploymentOps.release(item.Name)
	store := clusterEnvironmentStore()
	record, ok := store.Get(item.Name)
	if !ok || record.Version != item.Version || record.ExpiryStopped || record.State == "creating" || record.State == "deleting" {
		return janitor.ErrSkipped
	}
	if expires, err := time.Parse(time.RFC3339, record.ExpiresAt); err != nil || !expires.Equal(item.ExpiresAt) {
		return janitor.ErrSkipped
	}
	var failures []error
	pending := false
	for _, member := range record.Members {
		if member.Instance == "" || member.State == "deleted" || member.State == "failed" {
			continue
		}
		off, err := stopExpiredMember(record, member)
		if err != nil {
			auditExpiry(record, member, "failed", 500)
			failures = append(failures, fmt.Errorf("%s/%s: %w", member.Node, member.Instance, err))
		}
		pending = pending || !off
	}
	if len(failures) > 0 {
		return errors.Join(failures...)
	}
	if pending {
		return janitor.ErrSkipped
	}
	if err := store.Update(item.Name, func(rec *schema.ClusterEnvironmentRecord) {
		rec.ExpiryStopped = true
	}); err != nil {
		auditExpiry(record, schema.ClusterEnvironmentMember{}, "store_failed", 500)
		return err
	}
	auditExpiry(record, schema.ClusterEnvironmentMember{}, "stopped", 200)
	event.Publish(event.Event{
		Type: "environment.expired",
		Data: map[string]interface{}{"name": item.Name, "expiresAt": item.ExpiresAt.UTC().Format(time.RFC3339)},
	})
	return nil
}

func logClusterExpiry(result janitor.Result) {
	for _, item := range result.Reclaimed {
		libstar.Info("janitor: expired deployment %s stopped", item.Name)
	}
	for _, failure := range result.Failed {
		libstar.Warn("janitor: retrying deployment %s shutdown on next sweep: %v", failure.Item.Name, failure.Err)
	}
}

// sweepExpiredClusterEnvironments is one janitor pass over the manager records.
func sweepExpiredClusterEnvironments(now time.Time) janitor.Result {
	return janitor.Reaper{
		Now:      func() time.Time { return now },
		Items:    clusterEnvironmentJanitorItems,
		Remove:   stopExpiredClusterEnvironment,
		OnResult: logClusterExpiry,
	}.Sweep()
}

// StartClusterJanitor starts the background sweep for expired managed
// environments. A zero interval keeps it off.
func StartClusterJanitor(interval time.Duration) {
	if interval <= 0 || service.SERVICE.ClusterEnvs == nil {
		return
	}
	go janitor.Reaper{
		Interval: interval,
		Items:    clusterEnvironmentJanitorItems,
		Remove:   stopExpiredClusterEnvironment,
		OnResult: logClusterExpiry,
	}.Start(nil)
}

// RenewClusterEnvironment extends the manager-owned lifetime of one environment.
func (Cluster) RenewClusterEnvironment(w http.ResponseWriter, r *http.Request) {
	_, record, ok := requestedClusterEnvironment(w, r)
	if !ok {
		return
	}
	name := record.Name
	req := struct {
		TTL       string `json:"ttl"`
		ExpiresAt string `json:"expiresAt"`
	}{}
	if r.Body != nil {
		_ = json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req)
	}
	if strings.TrimSpace(req.TTL) == "" {
		req.TTL = strings.TrimSpace(GetQueryOne(r, "ttl"))
	}
	if strings.TrimSpace(req.ExpiresAt) == "" {
		req.ExpiresAt = strings.TrimSpace(GetQueryOne(r, "expiresAt"))
	}
	if strings.TrimSpace(req.TTL) == "" && strings.TrimSpace(req.ExpiresAt) == "" {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_ttl", "ttl or expiresAt is required")
		return
	}
	expiresAt, err := schema.ResolveEnvironmentExpiry(time.Now(), req.TTL, req.ExpiresAt)
	if err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_ttl", err.Error())
		return
	}
	if !deploymentOps.try(name) {
		ErrorJson(w, http.StatusConflict, "environment_busy", errEnvironmentBusy.Error())
		return
	}
	defer deploymentOps.release(name)
	current, found := clusterEnvironmentStore().Get(name)
	if !found || current.Version != record.Version || current.TaskID != record.TaskID || current.Owner != record.Owner || current.State == "deleting" {
		ErrorJson(w, http.StatusConflict, "environment_busy", errEnvironmentBusy.Error())
		return
	}
	if old, err := time.Parse(time.RFC3339, current.ExpiresAt); err == nil {
		next, _ := time.Parse(time.RFC3339, expiresAt)
		if !next.After(old) {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_ttl", "renewal must extend the current expiry")
			return
		}
	}
	if err := clusterEnvironmentStore().Update(name, func(rec *schema.ClusterEnvironmentRecord) {
		rec.ExpiresAt = expiresAt
		rec.ExpiryStopped = false
	}); err != nil {
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	ResponseJson(w, map[string]string{"name": name, "expiresAt": expiresAt})
}
