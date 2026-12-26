package api

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/event"
	"github.com/danieldin95/lightstar/pkg/janitor"
	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// reclaimGuestSnapshot is the single reclaim path behind the v1 delete, the label batch
// and the janitor: power off (when asked), remove the guest with the dashboard
// cleanup (disks, snapshots, autostart, port mappings, seed/console files),
// then drop its automation metadata and any environment record that still
// points at it. A guest that is already gone is treated as reclaimed, so a
// repeated sweep is idempotent.
func reclaimGuestSnapshot(name string, force bool, due *janitor.Item, uuid string) (bool, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return false, nil
	}
	if !guestOps.try(name) {
		return false, errResourceBusy
	}
	defer guestOps.release(name)
	return reclaimReservedGuest(name, force, due, uuid)
}

// The caller owns the guest name through removal and metadata cleanup.
func reclaimReservedGuest(name string, force bool, due *janitor.Item, uuid string) (bool, error) {
	if due != nil {
		if service.SERVICE.Meta == nil {
			return false, janitor.ErrSkipped
		}
		current, ok := service.SERVICE.Meta.Get(name)
		expiry, err := time.Parse(time.RFC3339, current.ExpiresAt)
		if !ok || err != nil || !expiry.Equal(due.ExpiresAt) || current.Version != due.Version {
			return false, janitor.ErrSkipped
		}
	}
	if service.SERVICE.Environments != nil {
		for _, env := range service.SERVICE.Environments.List("") {
			if env.InstanceName != name {
				continue
			}
			if !environmentOps.try(env.Name) {
				return false, errEnvironmentBusy
			}
			defer environmentOps.release(env.Name)
		}
	}
	dom, err := lookupGuest(name)
	if err != nil || dom == nil {
		return false, dropReclaimedMetadata(name)
	}
	defer dom.Free()
	if uuid != "" && dom.UUID != uuid {
		return false, service.ErrVersionConflict
	}
	active, _ := dom.IsActive()
	if active {
		if !force {
			return false, fmt.Errorf("%s is running; pass force=true to power it off first", name)
		}
		if err := dom.DestroyFlags(compute.DomainDestroyGraceful); err != nil {
			return false, fmt.Errorf("%s: power off: %w", name, err)
		}
		for i := 0; i < 20; i++ {
			if active, _ = dom.IsActive(); !active {
				break
			}
			time.Sleep(200 * time.Millisecond)
		}
		if active, _ = dom.IsActive(); active {
			return false, fmt.Errorf("%s is still running", name)
		}
	}
	if status, err := deleteInstance(dom); err != nil {
		return false, fmt.Errorf("%s (status %d): %w", name, status, err)
	}
	return true, dropReclaimedMetadata(name)
}

// dropReclaimedMetadata removes the instance metadata and any environment
// record still referencing the guest, so a reclaimed run leaves nothing that a
// list call would report.
func dropReclaimedMetadata(name string) error {
	if service.SERVICE.Meta != nil {
		if err := service.SERVICE.Meta.Del(name); err != nil {
			return err
		}
	}
	if service.SERVICE.Environments == nil {
		return nil
	}
	for _, environment := range service.SERVICE.Environments.List("") {
		if environment.InstanceName != name {
			continue
		}
		if _, err := service.SERVICE.Environments.DeleteSnapshot(environment); err != nil {
			return fmt.Errorf("reclaim %s: environment %s: %w", name, environment.Name, err)
		}
	}
	return nil
}

// instanceJanitorItems lists the guests with an expiry, oldest first handled by
// the janitor itself. A malformed expiry is skipped with a warning instead of
// reclaiming the guest early.
func instanceJanitorItems() []janitor.Item {
	if service.SERVICE.Meta == nil {
		return nil
	}
	items := make([]janitor.Item, 0, 8)
	for _, meta := range service.SERVICE.Meta.List() {
		if strings.TrimSpace(meta.ExpiresAt) == "" {
			continue
		}
		expires, err := time.Parse(time.RFC3339, meta.ExpiresAt)
		if err != nil {
			libstar.Warn("janitor: %s has an invalid expiresAt %q", meta.Name, meta.ExpiresAt)
			continue
		}
		items = append(items, janitor.Item{
			Kind: "instance", Name: meta.Name, Version: meta.Version, Labels: meta.Labels, ExpiresAt: expires,
		})
	}
	return items
}

// environmentJanitorItems lists the environments with an expiry. A guest that
// belongs to an environment is reclaimed with it, so it must not carry its own
// expiry; the environment record is the single owner of that lifetime.
func environmentJanitorItems() []janitor.Item {
	if service.SERVICE.Environments == nil {
		return nil
	}
	items := make([]janitor.Item, 0, 8)
	for _, environment := range service.SERVICE.Environments.List("") {
		if strings.TrimSpace(environment.ExpiresAt) == "" {
			continue
		}
		expires, err := time.Parse(time.RFC3339, environment.ExpiresAt)
		if err != nil {
			libstar.Warn("janitor: environment %s has an invalid expiresAt %q", environment.Name, environment.ExpiresAt)
			continue
		}
		items = append(items, janitor.Item{Kind: "environment", Name: environment.Name, Version: environment.Version, ExpiresAt: expires})
	}
	return items
}

// nodeJanitorItems is what the background sweep sees: guests and environments.
func nodeJanitorItems() []janitor.Item {
	items := instanceJanitorItems()
	return append(items, environmentJanitorItems()...)
}

// removeJanitorItem dispatches one due item to its reclaim path and publishes
// the expiry event.
func removeJanitorItem(item janitor.Item) error {
	switch item.Kind {
	case "environment":
		if service.SERVICE.Environments == nil {
			return nil
		}
		if !environmentOps.try(item.Name) {
			return errEnvironmentBusy
		}
		defer environmentOps.release(item.Name)
		environment, ok := service.SERVICE.Environments.Get(item.Name)
		expiry, err := time.Parse(time.RFC3339, environment.ExpiresAt)
		if !ok || err != nil || !expiry.Equal(item.ExpiresAt) || item.Version != environment.Version {
			return janitor.ErrSkipped
		}
		if status, code, err := deleteReservedEnvironment(environment); err != nil {
			return fmt.Errorf("%s (%d %s): %w", item.Name, status, code, err)
		}
		event.Publish(event.Event{
			Type: "environment.expired", Node: "localhost",
			Data: map[string]interface{}{
				"name":      item.Name,
				"expiresAt": item.ExpiresAt.UTC().Format(time.RFC3339),
			},
		})
		return nil
	}
	if deleted, err := reclaimGuestSnapshot(item.Name, true, &item, ""); err != nil || !deleted {
		return err
	}
	event.Publish(event.Event{
		Type: "instance.expired", Node: "localhost",
		Data: map[string]interface{}{
			"name":      item.Name,
			"labels":    item.Labels,
			"expiresAt": item.ExpiresAt.UTC().Format(time.RFC3339),
		},
	})
	return nil
}

// instanceReaper builds the sweep shared by the background janitor and the
// on-demand GC endpoints. items decides which resource kinds it looks at.
func instanceReaper(interval time.Duration, items func() []janitor.Item) janitor.Reaper {
	return janitor.Reaper{
		Interval: interval,
		Items:    items,
		Remove:   removeJanitorItem,
		OnResult: janitor.Log,
	}
}

// sweepExpiredInstance is one janitor pass for the node's guests.
func sweepExpiredInstance(now time.Time) janitor.Result {
	reaper := instanceReaper(0, instanceJanitorItems)
	reaper.Now = func() time.Time { return now }
	return reaper.Sweep()
}

// sweepExpiredEnvironments is one janitor pass restricted to environments.
func sweepExpiredEnvironments(now time.Time) janitor.Result {
	reaper := instanceReaper(0, environmentJanitorItems)
	reaper.Now = func() time.Time { return now }
	return reaper.Sweep()
}

// Only the background reaper acts as the system. On-demand GC requests
// retain the authenticated caller in HTTP history.
func auditNodeReclaim(result janitor.Result) {
	janitor.Log(result)
	record := func(item janitor.Item, status int, outcome string) {
		service.SERVICE.History.Add(&schema.History{
			User: "system", Method: "SYSTEM", Client: "janitor", Node: "localhost",
			Date: time.Now().Format(time.RFC3339), Action: item.Kind + ".expiry.reclaim", Target: item.Name,
			Status: status, Result: outcome + " expiresAt=" + item.ExpiresAt.UTC().Format(time.RFC3339),
		})
	}
	for _, item := range result.Reclaimed {
		record(item, 200, "reclaimed")
	}
	for _, failure := range result.Failed {
		record(failure.Item, 500, "failed")
	}
}

// StartNodeJanitor starts the background sweep for expired guests and
// environments. A zero interval keeps it off, so the behaviour is opt-in per
// deployment.
func StartNodeJanitor(interval time.Duration) {
	if interval <= 0 || (service.SERVICE.Meta == nil && service.SERVICE.Environments == nil) {
		return
	}
	reaper := instanceReaper(interval, nodeJanitorItems)
	reaper.OnResult = auditNodeReclaim
	go reaper.Start(nil)
}

// Delete removes one guest by UUID or name. A running guest needs ?force=true,
// which powers it off before the removal, mirroring the reclaim a run cleanup
// performs.
func (InstanceV1) Delete(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireInstanceRW(w, r); !ok {
		return
	}
	id, _ := GetArg(r, "id")
	dom := AccessInstance(w, r, id)
	if dom == nil {
		return
	}
	name, uuid := dom.Name, dom.UUID
	dom.Free()
	if _, err := reclaimGuestSnapshot(name, queryBool(r, "force"), nil, uuid); err != nil {
		if versionConflict(w, err) {
			return
		}
		if err == errEnvironmentBusy || err == errResourceBusy {
			ErrorJson(w, http.StatusConflict, "guest_busy", err.Error())
			return
		}
		ErrorJson(w, http.StatusInternalServerError, "delete_failed", err.Error())
		return
	}
	ResponseJson(w, map[string]string{"message": "deleted", "name": name})
}

// labelDeleteItem is the per-guest line of a batch reclaim.
type labelDeleteItem struct {
	Name      string `json:"name"`
	UUID      string `json:"uuid,omitempty"`
	State     string `json:"state,omitempty"`
	Lifecycle string `json:"lifecycle,omitempty"`
	ExpiresAt string `json:"expiresAt,omitempty"`
}

// Reclaim deletes the guests matching ?label=k=v,k2. It is a dry run unless
// ?confirm=true is passed, so an automation controller can inspect the set it
// is about to remove. The caller only sees the guests it may access.
func (InstanceV1) Reclaim(w http.ResponseWriter, r *http.Request) {
	user, ok := requireInstanceRW(w, r)
	if !ok {
		return
	}
	matchers, err := ParseLabelQuery(GetQueryOne(r, "label"))
	if err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_label", err.Error())
		return
	}
	if len(matchers) == 0 && !queryBool(r, "all") {
		ErrorJson(w, http.StatusBadRequest, "invalid_label",
			"a label filter is required (or all=true for every guest of the caller)")
		return
	}
	all := schema.ListInstance{Items: make([]schema.Instance, 0, 32)}
	Instance{}.GetByUser(&user, &all)
	matched := make([]labelDeleteItem, 0, len(all.Items))

	for _, inst := range all.Items {
		loadInstanceMeta(&inst)
		if len(matchers) > 0 && !MatchLabels(inst.Labels, matchers) {
			continue
		}
		matched = append(matched, labelDeleteItem{
			Name: inst.Name, UUID: inst.UUID, State: inst.State,
			Lifecycle: inst.Lifecycle, ExpiresAt: inst.ExpiresAt,
		})

	}
	sort.SliceStable(matched, func(i, j int) bool { return matched[i].Name < matched[j].Name })

	if !queryBool(r, "confirm") {
		ResponseJson(w, map[string]interface{}{
			"dryRun": true, "matched": matched, "count": len(matched),
			"hint": "pass confirm=true to delete these guests",
		})
		return
	}
	deleted := make([]string, 0, len(matched))
	failed := make([]map[string]string, 0)
	for _, guest := range matched {
		name := guest.Name
		if _, err := reclaimGuestSnapshot(name, true, nil, guest.UUID); err != nil {
			failed = append(failed, map[string]string{"name": name, "error": err.Error()})
			continue
		}
		deleted = append(deleted, name)
	}
	ResponseJson(w, map[string]interface{}{
		"dryRun": false, "matched": matched, "deleted": deleted, "failed": failed,
	})
}

// Renew extends a guest's lifetime. The new expiry is resolved from ?ttl or the
// body's ttl/expiresAt, the same rules the create path uses.
func (InstanceV1) Renew(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireInstanceRW(w, r); !ok {
		return
	}
	if service.SERVICE.Meta == nil {
		ErrorJson(w, http.StatusServiceUnavailable, "metadata_unavailable", "guest metadata store is not available")
		return
	}
	id, _ := GetArg(r, "id")
	req := struct {
		Version   string `json:"version,omitempty"`
		TTL       string `json:"ttl"`
		ExpiresAt string `json:"expiresAt"`
	}{}
	if r.Body != nil {
		_ = json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req)
	}
	ttl := strings.TrimSpace(req.TTL)
	if ttl == "" {
		ttl = strings.TrimSpace(GetQueryOne(r, "ttl"))
	}
	if strings.TrimSpace(req.ExpiresAt) == "" {
		req.ExpiresAt = strings.TrimSpace(GetQueryOne(r, "expiresAt"))
	}
	if ttl == "" && strings.TrimSpace(req.ExpiresAt) == "" {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_ttl", "ttl or expiresAt is required")
		return
	}
	expiresAt, err := schema.ResolveExpiry(time.Now(), ttl, req.ExpiresAt)
	if err != nil {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_ttl", err.Error())
		return
	}
	dom := AccessInstance(w, r, id)
	if dom == nil {
		return
	}
	defer dom.Free()
	if !beginGuestMetadata(w, id, dom) {
		return
	}
	defer releaseGuest(dom)
	name := dom.Name
	if !patchGuestMetadata(w, r, name, req.Version, func(meta *service.InstanceMeta) { meta.ExpiresAt = expiresAt }) {
		return
	}
	ResponseJson(w, map[string]string{"name": name, "expiresAt": expiresAt})
}

// GC runs one expiry sweep. It reports the due guests without touching them
// unless ?confirm=true is passed.
func (InstanceV1) GC(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireInstanceRW(w, r); !ok {
		return
	}
	now := time.Now()
	if !queryBool(r, "confirm") {
		due := janitor.Plan(now, instanceJanitorItems())
		list := make([]map[string]string, 0, len(due))
		for _, item := range due {
			list = append(list, map[string]string{
				"name": item.Name, "expiresAt": item.ExpiresAt.UTC().Format(time.RFC3339),
			})
		}
		ResponseJson(w, map[string]interface{}{
			"dryRun": true, "expired": list, "count": len(list),
			"hint": "pass confirm=true to reclaim these guests",
		})
		return
	}
	result := sweepExpiredInstance(now)
	reclaimed := make([]string, 0, len(result.Reclaimed))
	for _, item := range result.Reclaimed {
		reclaimed = append(reclaimed, item.Name)
	}
	failed := make([]map[string]string, 0, len(result.Failed))
	for _, failure := range result.Failed {
		failed = append(failed, map[string]string{"name": failure.Item.Name, "error": failure.Err.Error()})
	}
	ResponseJson(w, map[string]interface{}{
		"dryRun": false, "reclaimed": reclaimed, "failed": failed,
	})
}

// requireInstanceRW resolves the caller and enforces the instance:rw scope.
func requireInstanceRW(w http.ResponseWriter, r *http.Request) (schema.User, bool) {
	user, ok := GetUser(r)
	if !ok {
		ErrorJson(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return schema.User{}, false
	}
	if !HasScope(user, service.ScopeInstanceRW) {
		ErrorJson(w, http.StatusForbidden, "forbidden", "instance:rw scope required")
		return schema.User{}, false
	}
	return user, true
}
