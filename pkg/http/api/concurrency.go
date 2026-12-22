package api

import (
	"errors"
	"net/http"
	"strings"
	"sync"

	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/service"
)

// An operation spans validation, external side effects and the final store
// commit. Contenders fail immediately, so nested reservations never block.
type operationSet[K comparable] struct{ busy sync.Map }

func (s *operationSet[K]) try(key K) bool {
	_, busy := s.busy.LoadOrStore(key, struct{}{})
	return !busy
}

func (s *operationSet[K]) release(key K) { s.busy.Delete(key) }

func (s *operationSet[K]) begin(w http.ResponseWriter, key K) bool {
	if s.try(key) {
		return true
	}
	ErrorJson(w, http.StatusConflict, "resource_busy", errResourceBusy.Error())
	return false
}

type managedResource struct{ kind, node, id string }

var (
	errResourceBusy = errors.New("resource operation in progress")
	guestUUIDOps    operationSet[string]
	deploymentOps   operationSet[string]
	parameterOps    operationSet[string]
	environmentOps  operationSet[string]
	guestOps        operationSet[string]
	managerOps      operationSet[managedResource]
	volumeOps       operationSet[string]
	nodeNetworkOps  operationSet[string]
)

func versionConflict(w http.ResponseWriter, err error) bool {
	if !errors.Is(err, service.ErrVersionConflict) {
		return false
	}
	ErrorJson(w, http.StatusConflict, "version_conflict", err.Error())
	return true
}

// Versions are opaque. Older clients may omit the precondition. Store-level
// checks still protect the interval between authorization and commit.
func matchVersion(w http.ResponseWriter, r *http.Request, version, expected string) bool {
	header := strings.TrimSpace(r.Header.Get("If-Match"))
	if header != "" && header != "*" && header != version && header != `"`+version+`"` ||
		expected != "" && expected != version {
		versionConflict(w, service.ErrVersionConflict)
		return false
	}
	return true
}

func setVersion(w http.ResponseWriter, version string) {
	if version != "" {
		w.Header().Set("ETag", `"`+version+`"`)
	}
}

// Existing guests may be addressed by name or UUID. Reserve both identities
// so that a creation (which only knows the name) also conflicts.
func tryGuest(dom *compute.Domain) bool {
	if !guestOps.try(dom.Name) {
		return false
	}
	if dom.UUID != "" && !guestUUIDOps.try(dom.UUID) {
		guestOps.release(dom.Name)
		return false
	}
	return true
}

func releaseGuest(dom *compute.Domain) {
	if dom.UUID != "" {
		guestUUIDOps.release(dom.UUID)
	}
	guestOps.release(dom.Name)
}

func beginGuest(w http.ResponseWriter, dom *compute.Domain) bool {
	if !tryGuest(dom) {
		ErrorJson(w, http.StatusConflict, "guest_busy", errResourceBusy.Error())
		return false
	}
	return true
}

// Metadata is indexed by name. Verify that a lookup performed before taking
// the reservation still points to the same domain.
func beginGuestMetadata(w http.ResponseWriter, id string, dom *compute.Domain) bool {
	if !beginGuest(w, dom) {
		return false
	}
	current, err := lookupGuest(id)
	if current != nil {
		defer current.Free()
	}
	if err != nil || current == nil || current.Name != dom.Name || current.UUID != dom.UUID {
		releaseGuest(dom)
		versionConflict(w, service.ErrVersionConflict)
		return false
	}
	return true
}

// The guest reservation covers both the identity check and the metadata write.
func patchGuestMetadata(w http.ResponseWriter, r *http.Request, name, expected string, patch func(*service.InstanceMeta)) bool {
	store := service.SERVICE.Meta
	current, _ := store.Get(name)
	if !matchVersion(w, r, current.Version, expected) {
		return false
	}
	if err := store.UpdateIfVersion(name, current.Version, patch); err != nil {
		if !versionConflict(w, err) {
			ErrorJson(w, http.StatusInternalServerError, "metadata_error", err.Error())
		}
		return false
	}
	saved, _ := store.Get(name)
	setVersion(w, saved.Version)
	return true
}
