package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/metrics"
	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestDashboardHistory(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	clusterOwnersFixture(t)
	router := federationRouter()
	node := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/node/history" || r.URL.Query().Get("range") != "6h" || r.URL.Query().Get("width") != "420" || len(r.URL.Query()) != 2 {
			t.Errorf("unexpected node request %s", r.URL)
		}
		writeTestJSON(t, w, metrics.HostHistory{Interval: 5, Step: 60, Latest: &metrics.HostPoint{CPU: 23.5}})
	}))
	defer node.Close()
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: node.URL})
	injectNode(t, cluster, schema.ClusterNode{Name: "disabled", Disabled: true, URL: node.URL})
	get := func(path string, status int) metrics.HostHistory {
		t.Helper()
		resp := serveAPI(router, basicRequest("GET", path, "admin", password, ""))
		if resp.Code != status {
			t.Fatalf("%s status %d, want %d: %s", path, resp.Code, status, resp.Body)
		}
		var h metrics.HostHistory
		if status == 200 && (resp.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(resp.Body.Bytes(), &h) != nil) {
			t.Fatal("invalid history response")
		}
		return h
	}
	const path = "/api/v1/cluster/dashboard/history"
	if local := get("/api/v1/node/history", 200); local.End-local.Start != 7200 || local.Interval != 10 || local.Points == nil {
		t.Fatalf("defaults %+v", local)
	}
	if h := get(path+"?node=a&range=6h&width=420&ignored=1", 200); h.Latest == nil || h.Latest.CPU != 23.5 {
		t.Fatalf("wrong remote series %+v", h)
	}
	for _, hours := range []int64{2, 8, 24, 48} {
		span := strconv.FormatInt(hours, 10) + "h"
		h := get("/api/v1/node/history?range="+span, 200)
		if h.End-h.Start != hours*3600 || h.Interval != 10 {
			t.Fatalf("wrong %s window %+v", span, h)
		}
	}
	old := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("range") {
		case "2h", "8h", "24h":
			ErrorJson(w, 400, "invalid_range", "old node")
		case "48h":
			writeTestJSON(t, w, metrics.HostHistory{Start: 0, End: 172800, Interval: 5, Step: 180, Points: []metrics.HostPoint{{Time: 600}, {Time: 100000}, {Time: 172700}}})
		case "6h":
			writeTestJSON(t, w, metrics.HostHistory{Start: 0, End: 21600, Interval: 5, Step: 25, Points: []metrics.HostPoint{{Time: 100}, {Time: 21590}}})
		default:
			t.Errorf("unexpected window %v", r.URL)
		}
	}))
	defer old.Close()
	injectNode(t, cluster, schema.ClusterNode{Name: "old", URL: old.URL})
	if h := get(path+"?node=old", 200); h.End-h.Start != 7200 || len(h.Points) != 1 || h.Points[0].Time != 21590 || h.DiskIO {
		t.Fatalf("bad 2h fallback %+v", h)
	}
	for _, hours := range []int{8, 24} {
		h := get(path+"?node=old&range="+strconv.Itoa(hours)+"h", 200)
		if h.End-h.Start != int64(hours)*3600 || len(h.Points) != 1+hours/24 || h.Points[0].Time <= h.Start {
			t.Fatalf("bad %dh fallback %+v", hours, h)
		}
	}
	get(path, 400)
	get(path+"?scope=all&node=a", 400)
	get(path+"?scope=invalid", 400)
	get("/api/v1/node/history?since=-1", 400)
	get(path+"?node=a&range=49h", 400)
	get(path+"?node=a&width=1001", 400)
	get(path+"?node=disabled", 409)
	get(path+"?node=unknown", 404)
	if resp := serveAPI(router, basicRequest("GET", "/api/v1/node/history", "bob", "bob-secret", "")); resp.Code != 403 {
		t.Fatalf("guest node access %d", resp.Code)
	}
}

func TestDashboardHistoryAll(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	clusterOwnersFixture(t)
	old := localNodeEnabled
	SetLocalNodeEnabled(false)
	t.Cleanup(func() { SetLocalNodeEnabled(old) })
	router := federationRouter()
	end := time.Now().Unix() / hostStep * hostStep
	a := metrics.HostPoint{Time: end, CPU: 20, CPUTicks: 100, Memory: 40, MemoryMiB: 300, Disk: 80, DiskBytes: 10, RX: 11, TX: 21, DiskRead: 51, DiskWrite: 71, Temp: 42}
	b := metrics.HostPoint{Time: end, CPU: 80, CPUTicks: 300, Memory: 80, MemoryMiB: 100, Disk: 20, DiskBytes: 20, RX: 12, TX: 22, DiskRead: 52, DiskWrite: 72, Temp: 77}
	for name, p := range map[string]metrics.HostPoint{"all": a, "second": b} {
		server := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/node/history" || r.URL.Query().Get("since") != "0" {
				t.Errorf("unexpected raw history request %s", r.URL)
			}
			writeTestJSON(t, w, metrics.HostHistory{DiskIO: true, Start: end, End: end, Interval: hostStep, Step: hostStep, Points: []metrics.HostPoint{p}})
		}))
		defer server.Close()
		injectNode(t, cluster, schema.ClusterNode{Name: name, URL: server.URL})
		t.Cleanup(func() { dashboard.invalidate(name) })
	}
	injectNode(t, cluster, schema.ClusterNode{Name: "disabled", Disabled: true})
	injectNode(t, cluster, schema.ClusterNode{Name: "offline", Status: schema.NodeStatus{State: schema.NodeStateUnreachable}})
	resp := serveAPI(router, basicRequest("GET", "/api/v1/cluster/dashboard/history?scope=all&range=24h", "admin", password, ""))
	var h clusterHostHistory
	if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &h) != nil || h.Total != 3 || h.Reporting != 2 || h.Latest == nil || len(h.Points) != 1 || h.End-h.Start != 86400 || h.Interval != 10 {
		t.Fatalf("wrong node coverage %d %s", resp.Code, resp.Body)
	}
	if p := h.Latest; p.CPU != 65 || p.Memory != 50 || p.Disk != 40 || p.RX != 23 || p.TX != 43 || p.DiskRead != 103 || p.DiskWrite != 143 || p.Temp != 77 || p.CPUTicks != 0 {
		t.Fatalf("wrong combined values %+v", p)
	}
}

func TestDashboardHistoryAlignedPeaks(t *testing.T) {
	end := time.Unix(1800000000, 0)
	var a, b []metrics.HostPoint
	for i := 180; i > 0; i-- {
		at := end.Unix() - int64(i)*hostStep
		x, y := float64(i%2)*100, float64(1-i%2)*100
		a = append(a, metrics.HostPoint{Time: at, DiskRead: x, RX: y, DiskWrite: 1})
		if i == 2 {
			continue
		}
		b = append(b, metrics.HostPoint{Time: at + 3, DiskRead: y, RX: x, DiskWrite: -1})
	}
	points := sumHostHistory([][]metrics.HostPoint{a, b}, hostStep)
	if len(points) != 179 {
		t.Fatalf("incomplete slots counted: %d", len(points))
	}
	h := metrics.PlotHostHistory(end, 2*time.Hour, 120, hostStep, points)
	if h.Step <= hostStep || len(h.Points) == 0 {
		t.Fatal("expected peak buckets")
	}
	for _, p := range h.Points {
		if p.DiskRead != 100 || p.RX != 100 || p.DiskWrite != -1 {
			t.Fatalf("incorrect peak or unavailable rate %+v", p)
		}
	}
}

func TestDashboardHistoryIncremental(t *testing.T) {
	var calls atomic.Int32
	server := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var points []metrics.HostPoint
		var since int64
		switch calls.Add(1) {
		case 1:
			points = []metrics.HostPoint{{Time: 5}, {Time: 10, Disk: -1}}
		case 2:
			since = 10
			points = []metrics.HostPoint{{Time: 10, Disk: 40}, {Time: 15}}
		case 3:
			since = 15
			points = []metrics.HostPoint{{Time: 20}}
		default:
			t.Error("unexpected call")
			return
		}
		if r.URL.Query().Get("since") != strconv.FormatInt(since, 10) {
			t.Errorf("bad cursor %s", r.URL)
		}
		writeTestJSON(t, w, metrics.HostHistory{DiskIO: true, Interval: hostStep, Step: hostStep, Start: points[0].Time, End: points[len(points)-1].Time, Points: points})
	}))
	defer server.Close()
	cache := new(nodeHistoryCache)
	node := schema.ClusterNode{Name: "test", URL: server.URL, Token: "lst_remote_service_token"}
	first, _ := cache.read(context.Background(), node)
	cache.fetched = time.Time{}
	second, _ := cache.read(context.Background(), node)
	cache.fetched = time.Time{}
	third, _ := cache.read(context.Background(), node)
	if len(first) != 2 || first[1].Disk != -1 || len(second) != 2 || second[0].Disk != 40 || second[1].Time != 15 || len(third) != 1 || third[0].Time != 20 {
		t.Fatalf("unexpected series %v %v %v", first, second, third)
	}
}

func TestSetNodeHistoryInterval(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	clusterOwnersFixture(t)
	var calls atomic.Int32
	var received atomic.Int64
	var reply atomic.Int64
	reply.Store(30)
	node := adminNodeServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/node/history/interval" || r.Method != http.MethodPut {
			t.Errorf("unexpected node request %s %s", r.Method, r.URL)
			ErrorJson(w, 404, "not_found", "not found")
			return
		}
		calls.Add(1)
		var cfg metrics.HostSampling
		if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
			t.Errorf("decode interval: %v", err)
			ErrorJson(w, 400, "invalid_interval", "invalid interval")
			return
		}
		received.Store(cfg.Interval)
		writeTestJSON(t, w, metrics.HostSampling{Interval: reply.Load()})
	}))
	defer node.Close()
	injectNode(t, cluster, schema.ClusterNode{Name: "a", URL: node.URL})
	router := federationRouter()
	path := "/api/v1/nodes/a/history/interval"

	resp := serveAPI(router, basicRequest(http.MethodPut, path, "admin", password, `{"interval":30}`))
	var got metrics.HostSampling
	if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &got) != nil || got.Interval != 30 {
		t.Fatalf("set interval: %d %s", resp.Code, resp.Body)
	}
	if calls.Load() != 1 || received.Load() != 30 {
		t.Fatalf("remote interval calls=%d received=%d", calls.Load(), received.Load())
	}

	if resp = serveAPI(router, basicRequest(http.MethodPut, path, "admin", password, `{"interval":7}`)); resp.Code != 400 {
		t.Fatalf("invalid interval status %d: %s", resp.Code, resp.Body)
	}
	if calls.Load() != 1 {
		t.Fatal("invalid interval reached the node")
	}
	reply.Store(60)
	if resp = serveAPI(router, basicRequest(http.MethodPut, path, "admin", password, `{"interval":30}`)); resp.Code != 502 {
		t.Fatalf("mismatched reply status %d: %s", resp.Code, resp.Body)
	}
	if resp = serveAPI(router, basicRequest(http.MethodPut, path, "bob", "bob-secret", `{"interval":30}`)); resp.Code != 403 {
		t.Fatalf("guest write status %d: %s", resp.Code, resp.Body)
	}
}
