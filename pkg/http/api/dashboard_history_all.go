package api

import (
	"context"
	"net/http"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/danieldin95/lightstar/pkg/metrics"
	"github.com/danieldin95/lightstar/pkg/schema"
)

const hostStep = int64(metrics.HostInterval / time.Second)

type clusterHostHistory struct {
	metrics.HostHistory
	Reporting int `json:"reporting"`
	Total     int `json:"total"`
}

// The cache lives with the dashboard entry, so node replacement or removal
// discards it. Only the first ALL query needs to transfer the whole ring.
type nodeHistoryCache struct {
	mu       sync.Mutex
	fetched  time.Time
	points   []metrics.HostPoint
	interval int64
}

func (c *nodeHistoryCache) read(ctx context.Context, node schema.ClusterNode) ([]metrics.HostPoint, int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Since(c.fetched) < time.Second {
		return c.points, c.interval
	}
	var since int64
	if n := len(c.points); n > 0 {
		since = c.points[n-1].Time
	}
	var h metrics.HostHistory
	if node.Name == schema.LocalNodeName {
		h = metrics.HOST.RawHistory(time.Now(), since)
	} else {
		path := "/api/v1/node/history?since=" + strconv.FormatInt(since, 10)
		if err := nodeRequestJSONContext(ctx, node, http.MethodGet, path, nil, &h, clusterReadTimeout); err != nil {
			return nil, 0
		}
		cfg := metrics.HostSampling{Interval: h.Interval}
		if !h.DiskIO || h.Step != h.Interval || !cfg.Valid() {
			return nil, 0
		}
	}
	first := sort.Search(len(c.points), func(i int) bool { return c.points[i].Time >= h.Start })
	old := c.points[first:]
	// Previously returned slices can still be in use by concurrent requests.
	// Append beyond their end, or copy if the final sample was corrected.
	switch {
	case len(old) == 0 || len(h.Points) == 0:
		c.points = h.Points
	case old[len(old)-1] == h.Points[0]:
		c.points = append(old, h.Points[1:]...)
	default:
		if h.Points[0].Time == since {
			old = old[: len(old)-1 : len(old)-1]
		}
		c.points = append(old, h.Points...)
	}
	c.interval = h.Interval
	c.fetched = time.Now()
	return c.points, c.interval
}

func allHostHistory(ctx context.Context, user schema.User, window time.Duration, width int) clusterHostHistory {
	ctx, cancel := context.WithTimeout(ctx, 2*clusterReadTimeout)
	defer cancel()
	var out clusterHostHistory
	var wg sync.WaitGroup
	slots := make(chan struct{}, 8)
	nodes := dashboardNodes()
	series := make([][]metrics.HostPoint, len(nodes))
	intervals := make([]int64, len(nodes))
	for i, node := range nodes {
		if dashboardExcluded(node) || !clusterNodeVisible(user, node) {
			continue
		}
		out.Total++
		if node.Status.Quarantined || node.Status.State == schema.NodeStateQuarantined || node.Status.State == schema.NodeStateUnreachable {
			continue
		}
		dashboard.mu.Lock()
		cache := dashboard.entryLocked(node).history
		dashboard.mu.Unlock()
		wg.Go(func() {
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
				series[i], intervals[i] = cache.read(ctx, node)
			case <-ctx.Done():
			}
		})
	}
	wg.Wait()
	now := time.Now()
	var step int64
	for i, points := range series {
		if len(points) == 0 {
			continue
		}
		age := now.Unix() - points[len(points)-1].Time
		if age < -intervals[i] || age > 2*intervals[i] {
			continue
		}
		first := sort.Search(len(points), func(i int) bool { return points[i].Time > now.Add(-window).Unix() })
		step = max(step, intervals[i])
		series[out.Reporting] = points[first:]
		out.Reporting++
	}
	if step == 0 {
		step = hostStep
	}
	points := sumHostHistory(series[:out.Reporting], step)
	out.HostHistory = metrics.PlotHostHistory(now, window, width, step, points)
	return out
}

func sumRate(a, b float64) float64 {
	if a < 0 || b < 0 {
		return -1
	}
	return a + b
}

func weightedUsage(a, wa, b, wb float64) float64 {
	if a < 0 || b < 0 || wa <= 0 || wb <= 0 {
		return -1
	}
	return (a*wa + b*wb) / (wa + wb)
}

func maxTemperature(a, b float64) float64 {
	if a < 0 {
		return b
	}
	if b < 0 {
		return a
	}
	return max(a, b)
}

// Align nodes to the slowest reporting interval. Use the latest reading
// from each node in each slot, then reduce peaks across complete totals.
func sumHostHistory(series [][]metrics.HostPoint, step int64) []metrics.HostPoint {
	if len(series) == 0 {
		return nil
	}
	if len(series) == 1 {
		return series[0]
	}
	points := make([]metrics.HostPoint, 0, len(series[0]))
	for index, p := range series[0] {
		slot := p.Time / step
		if index+1 < len(series[0]) && series[0][index+1].Time/step == slot {
			continue
		}
		complete := true
		for i := 1; i < len(series); i++ {
			node := series[i]
			for len(node) > 1 && node[1].Time/step <= slot {
				node = node[1:]
			}
			series[i] = node
			if len(node) == 0 || node[0].Time/step != slot {
				complete = false
				break
			}
			q := node[0]
			p.Time = max(p.Time, q.Time)
			p.CPU = weightedUsage(p.CPU, p.CPUTicks, q.CPU, q.CPUTicks)
			p.Memory = weightedUsage(p.Memory, p.MemoryMiB, q.Memory, q.MemoryMiB)
			p.Disk = weightedUsage(p.Disk, p.DiskBytes, q.Disk, q.DiskBytes)
			p.CPUTicks += q.CPUTicks
			p.MemoryMiB += q.MemoryMiB
			p.DiskBytes += q.DiskBytes
			p.RX = sumRate(p.RX, q.RX)
			p.TX = sumRate(p.TX, q.TX)
			p.DiskRead = sumRate(p.DiskRead, q.DiskRead)
			p.DiskWrite = sumRate(p.DiskWrite, q.DiskWrite)
			p.Temp = maxTemperature(p.Temp, q.Temp)
		}
		if complete {
			points = append(points, p)
		}
	}
	return points
}
