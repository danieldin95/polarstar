package service

import (
	"encoding/json"
	"net"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/alert"
	"github.com/danieldin95/lightstar/pkg/schema"
)

// maxHistoryEntries bounds history.json. Audit records are append-only from
// the API, so the oldest entries are dropped once the bound is reached.
const maxHistoryEntries = 20000

type History struct {
	Lock    sync.RWMutex
	File    string
	History []*schema.History `json:"history"`

	dirty bool
}

func (h *History) Save() error {
	h.Lock.Lock()
	defer h.Lock.Unlock()
	if !h.dirty || h.File == "" {
		return nil
	}
	// History carries user and client information; keep the file owner-only.
	if err := savePrivateJSON(h.File, h.History); err != nil {
		return err
	}
	h.dirty = false
	return nil
}

func (h *History) Load(file string) error {
	h.Lock.Lock()
	defer h.Lock.Unlock()
	h.File = file
	h.History = nil
	h.dirty = false
	data, err := os.ReadFile(file)
	if err != nil {
		// A fresh installation has no history yet.
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if err := json.Unmarshal(data, &h.History); err != nil {
		h.History = nil
		return err
	}
	return nil
}

// Bound work under the write lock even when every request has a unique path.
const denialScanLimit = 512
const denialWindow = time.Minute

func mergeableDenial(r *schema.History) bool {
	if r.Client == "" || r.Count != 0 {
		return false
	}
	switch r.Action {
	case "auth.login", "auth.unauthorized", "access.denied", "access.origin_denied",
		"access.rate_limited", "access.method_not_allowed", "access.not_found",
		"cluster.console", "cluster.ssh", "console.open", "ssh.open":
		switch r.Status {
		case 400, 401, 403, 404, 405, 429:
			return true
		}
	}
	return false
}

func denialKey(r schema.History) schema.History {
	if host, _, err := net.SplitHostPort(r.Client); err == nil {
		r.Client = host
	}
	r.Date, r.RequestId, r.FirstSeen, r.FirstRequestId, r.Count = "", "", "", "", 0
	return r
}

// Replace the row rather than mutating pointers previously returned by List.
// The first request anchors the window so a sustained flood still leaves a trail.
func (h *History) mergeDenial(r *schema.History) bool {
	now, err := time.Parse(time.RFC3339, r.Date)
	if err != nil {
		return false
	}
	key := denialKey(*r)
	for i := len(h.History) - 1; i >= 0 && i >= len(h.History)-denialScanLimit; i-- {
		prev := h.History[i]
		if prev == nil || prev.Action != r.Action || prev.Url != r.Url || denialKey(*prev) != key {
			continue
		}
		first := prev.FirstSeen
		if first == "" {
			first = prev.Date
		}
		start, err := time.Parse(time.RFC3339, first)
		if err != nil || now.Before(start) || now.Sub(start) >= denialWindow {
			return false
		}
		last, err := time.Parse(time.RFC3339, prev.Date)
		if err != nil || now.Before(last) {
			return false
		}
		merged := *r
		merged.FirstSeen = first
		merged.FirstRequestId = prev.FirstRequestId
		if prev.Count == 0 {
			merged.FirstRequestId = prev.RequestId
		}
		merged.Count = max(1, prev.Count) + 1
		copy(h.History[i:], h.History[i+1:])
		h.History[len(h.History)-1] = &merged
		return true
	}
	return false
}

func (h *History) Add(obj *schema.History) {
	if obj == nil {
		return
	}
	denial := mergeableDenial(obj)
	h.Lock.Lock()
	if !denial || !h.mergeDenial(obj) {
		h.History = append(h.History, obj)
		if len(h.History) > maxHistoryEntries {
			h.History = append([]*schema.History(nil), h.History[len(h.History)-maxHistoryEntries:]...)
		}
	}
	h.dirty = true
	h.Lock.Unlock()

	// Count each denied request, including those merged into an audit row.
	// Normal browser redirects and missing resources are audit-only.
	if denial && obj.Status != 404 && !(obj.Action == "auth.unauthorized" && obj.Result == "Login required") {
		alert.NotifyAccessDenied(obj.Action, obj.Client, obj.Status)
	}
}

func (h *History) List(user string) <-chan *schema.History {
	c := make(chan *schema.History, 128)
	go func() {
		h.Lock.RLock()
		defer h.Lock.RUnlock()

		for _, h := range h.History {
			if user == "" || user == h.User {
				c <- h
			}
		}
		c <- nil //Finish channel by nil.
	}()
	return c
}

// HistoryFilter selects audit records. Zero values mean "no filter"; a
// negative Limit returns every match (used by the CSV export).
type HistoryFilter struct {
	User        string
	Action      string
	Method      string
	Result      string
	Search      string
	Node        string // cluster node the record targeted; exact match
	StatusClass int    // 2, 3, 4 or 5; 0 means any
	From        time.Time
	To          time.Time
	Limit       int
	Offset      int
}

func (f HistoryFilter) matches(record *schema.History) bool {
	if record == nil {
		return false
	}
	if f.User != "" && record.User != f.User && record.TokenOwner != f.User {
		return false
	}
	if f.Action != "" && record.Action != f.Action {
		return false
	}
	if f.Node != "" && record.Node != f.Node {
		return false
	}
	if f.Method != "" && !strings.EqualFold(record.Method, f.Method) {
		return false
	}
	if f.StatusClass != 0 && record.Status/100 != f.StatusClass {
		return false
	}
	if f.Result != "" && !strings.Contains(strings.ToLower(record.Result), strings.ToLower(f.Result)) {
		return false
	}
	if !f.From.IsZero() || !f.To.IsZero() {
		date, err := time.Parse(time.RFC3339, record.Date)
		if err != nil {
			return false
		}
		if !f.From.IsZero() && date.Before(f.From) {
			return false
		}
		// A date range includes a group when its interval overlaps the range.
		if !f.To.IsZero() && date.After(f.To) {
			first, err := time.Parse(time.RFC3339, record.FirstSeen)
			if err != nil || first.After(f.To) {
				return false
			}
		}
	}
	if f.Search != "" {
		haystack := strings.ToLower(strings.Join([]string{
			record.User, record.TokenOwner, record.TokenId, record.Action, record.Method,
			record.Url, record.Target, record.Result, record.Client,
			record.Node, record.RequestId, record.FirstRequestId,
		}, " "))
		if !strings.Contains(haystack, strings.ToLower(f.Search)) {
			return false
		}
	}
	return true
}

// Query returns matching records newest first and the total match count before
// paging.
func (h *History) Query(filter HistoryFilter) ([]schema.History, int) {
	h.Lock.RLock()
	defer h.Lock.RUnlock()

	matched := make([]schema.History, 0, 64)
	for i := len(h.History) - 1; i >= 0; i-- {
		record := h.History[i]
		if filter.matches(record) {
			matched = append(matched, *record)
		}
	}
	total := len(matched)
	if filter.Limit < 0 {
		return matched, total
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}
	if offset > total {
		return []schema.History{}, total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	return matched[offset:end], total
}

// Facets returns the distinct filter values currently present in the audit
// log: users, actions and the cluster nodes records were attributed to.
func (h *History) Facets() (users, actions, nodes []string) {
	h.Lock.RLock()
	defer h.Lock.RUnlock()

	uniqueUsers := make(map[string]struct{})
	uniqueActions := make(map[string]struct{})
	uniqueNodes := make(map[string]struct{})
	for _, record := range h.History {
		if record == nil {
			continue
		}
		if record.User != "" {
			uniqueUsers[record.User] = struct{}{}
		}
		if record.TokenOwner != "" {
			uniqueUsers[record.TokenOwner] = struct{}{}
		}
		if record.Action != "" {
			uniqueActions[record.Action] = struct{}{}
		}
		if record.Node != "" {
			uniqueNodes[record.Node] = struct{}{}
		}
	}
	return sortedKeys(uniqueUsers), sortedKeys(uniqueActions), sortedKeys(uniqueNodes)
}

func sortedKeys(values map[string]struct{}) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
