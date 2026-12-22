package api

import (
	"encoding/json"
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
// Only the manager record carries the expiry, so a cluster environment is
// reclaimed by exactly one janitor.
func clusterEnvironmentJanitorItems() []janitor.Item {
	if service.SERVICE.ClusterEnvs == nil {
		return nil
	}
	records := service.SERVICE.ClusterEnvs.List("")
	items := make([]janitor.Item, 0, len(records))
	for _, record := range records {
		if strings.TrimSpace(record.ExpiresAt) == "" {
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

// removeClusterEnvironmentItem reclaims one expired managed environment: the
// node-local member and the manager record, through the manual delete path.
func removeClusterEnvironmentItem(item janitor.Item) error {
	record, ok := clusterEnvironmentStore().Get(item.Name)
	if !ok || record.Version != item.Version {
		return janitor.ErrSkipped
	}
	// The sweep may have collected this item just before a renewal.
	if expires, err := time.Parse(time.RFC3339, record.ExpiresAt); err != nil || !expires.Equal(item.ExpiresAt) {
		return janitor.ErrSkipped
	}
	if err := deleteClusterEnvironmentRecord(record); err != nil {
		return err
	}
	event.Publish(event.Event{
		Type: "environment.expired",
		Data: map[string]interface{}{"name": item.Name, "expiresAt": item.ExpiresAt.UTC().Format(time.RFC3339)},
	})
	return nil
}

// sweepExpiredClusterEnvironments is one janitor pass over the manager records.
func sweepExpiredClusterEnvironments(now time.Time) janitor.Result {
	return janitor.Reaper{
		Now:      func() time.Time { return now },
		Items:    clusterEnvironmentJanitorItems,
		Remove:   removeClusterEnvironmentItem,
		OnResult: janitor.Log,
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
		Remove:   removeClusterEnvironmentItem,
		OnResult: janitor.Log,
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
	}); err != nil {
		ErrorJson(w, http.StatusInternalServerError, "environment_store", err.Error())
		return
	}
	ResponseJson(w, map[string]string{"name": name, "expiresAt": expiresAt})
}
