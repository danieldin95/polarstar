package api

import (
	"net/http"
	"strconv"
	"time"

	"github.com/danieldin95/lightstar/pkg/metrics"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func historyOptions(w http.ResponseWriter, r *http.Request) (time.Duration, int, bool) {
	query := r.URL.Query()
	var window time.Duration
	switch query.Get("range") {
	case "", "2h":
		window = 2 * time.Hour
	case "8h":
		window = 8 * time.Hour
	case "24h":
		window = 24 * time.Hour
	case "48h":
		window = metrics.HostRetention
	// Keep previous ranges available to cached clients during upgrades.
	case "6h":
		window = 6 * time.Hour
	case "1h":
		window = time.Hour
	case "15m":
		window = 15 * time.Minute
	default:
		ErrorJson(w, 400, "invalid_range", "range must be 15m, 1h, 2h, 6h, 8h, 24h or 48h")
		return 0, 0, false
	}
	width := 600
	if raw := query.Get("width"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 120 || n > 1000 {
			ErrorJson(w, 400, "invalid_width", "width must be between 120 and 1000")
			return 0, 0, false
		}
		width = n
	}
	return window, width, true
}

func (Node) DashboardHistory(w http.ResponseWriter, r *http.Request) {
	if !nodeScopeAllowed(w, r, service.ScopeNodeFactsR) {
		return
	}
	if window, width, ok := historyOptions(w, r); ok {
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.Query().Has("since") {
			since, err := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
			if err != nil || since < 0 {
				ErrorJson(w, 400, "invalid_since", "since must be a non-negative Unix timestamp")
				return
			}
			ResponseJson(w, metrics.HOST.RawHistory(time.Now(), since))
			return
		}
		ResponseJson(w, metrics.HOST.History(time.Now(), window, width))
	}
}

// History reads never trigger an inventory scan.
func (Cluster) DashboardHistory(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeCluster(w, r)
	if !ok {
		return
	}
	window, width, ok := historyOptions(w, r)
	if !ok {
		return
	}
	name := clusterTargetName(r, "")
	if scope := r.URL.Query().Get("scope"); scope != "" {
		if scope != "all" || name != "" {
			ErrorJson(w, 400, "invalid_scope", "specify scope=all or a single node")
			return
		}
		ResponseJson(w, allHostHistory(r.Context(), user, window, width))
		return
	}
	if name != "" && !clusterNodeAllowed(w, r, name) {
		return
	}
	node, ok := clusterTargetNode(w, r, name)
	if !ok {
		return
	}
	if node.Name == schema.LocalNodeName {
		ResponseJson(w, metrics.HOST.History(time.Now(), window, width))
		return
	}
	history, err := remoteHostHistory(r, node, window, width)
	if err != nil {
		writeDetailError(w, err)
		return
	}
	ResponseJson(w, history)
}

func remoteHostHistory(r *http.Request, node schema.ClusterNode, window time.Duration, width int) (metrics.HostHistory, error) {
	var history metrics.HostHistory
	fetch := func(span string, size int) error {
		path := "/api/v1/node/history?range=" + span + "&width=" + strconv.Itoa(size)
		return nodeRequestJSONContext(r.Context(), node, http.MethodGet, path, nil, &history, clusterReadTimeout)
	}
	span := r.URL.Query().Get("range")
	if span == "" {
		span = "2h"
	}
	err := fetch(span, width)
	if err == nil || asProbeError(err).nodeCode != "invalid_range" {
		return history, err
	}
	// Older nodes support 6h and 48h. Request the next longer window
	// at proportional resolution and trim it to the selected range.
	var fallback string
	var factor int
	switch span {
	case "2h":
		fallback, factor = "6h", 3
	case "8h", "24h":
		fallback, factor = "48h", int(metrics.HostRetention/window)
	default:
		return history, err
	}
	if err = fetch(fallback, min(factor*width, 1000)); err != nil {
		return history, err
	}
	history.Start = history.End - int64(window/time.Second)
	for len(history.Points) > 0 && history.Points[0].Time <= history.Start {
		history.Points = history.Points[1:]
	}
	if history.Latest != nil && history.Latest.Time <= history.Start {
		history.Latest = nil
	}
	return history, nil
}

func (Node) SetHistoryInterval(w http.ResponseWriter, r *http.Request) {
	if nodeScopeAllowed(w, r, service.ScopeAdmin) {
		setHistoryInterval(w, r, schema.ClusterNode{Name: schema.LocalNodeName})
	}
}

func (Cluster) SetHistoryInterval(w http.ResponseWriter, r *http.Request) {
	if !clusterAccessAllowed(w, r) {
		return
	}
	name, _ := GetArg(r, "node")
	if !clusterNodeAllowed(w, r, name) {
		return
	}
	key := managedResource{clusterResourceNode, name, name}
	if !managerOps.begin(w, key) {
		return
	}
	defer managerOps.release(key)
	node, ok := clusterTargetNode(w, r, name)
	if ok {
		setHistoryInterval(w, r, node)
	}
}

func setHistoryInterval(w http.ResponseWriter, r *http.Request, node schema.ClusterNode) {
	var cfg metrics.HostSampling
	if err := GetData(r, &cfg); err != nil || !cfg.Valid() {
		ErrorJson(w, 400, "invalid_interval", "interval must be 5, 10, 15, 30 or 60 seconds")
		return
	}
	if node.Name == schema.LocalNodeName {
		if err := metrics.HOST.SaveSampling(service.SERVICE.Path, cfg); err != nil {
			ErrorJson(w, 500, "save_failed", "could not save host sampling interval")
			return
		}
	} else {
		var updated metrics.HostSampling
		if err := nodeRequestJSONContext(r.Context(), node, http.MethodPut, "/api/v1/node/history/interval", cfg, &updated, clusterReadTimeout); err != nil {
			writeDetailError(w, err)
			return
		}
		if updated != cfg {
			ErrorJson(w, 502, "node_error", "node did not confirm sampling interval")
			return
		}
	}
	ResponseJson(w, cfg)
}
