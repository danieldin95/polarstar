package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/network"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

type vxlanCallLog struct {
	mu     sync.Mutex
	events []string
}

func (l *vxlanCallLog) add(event string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.events = append(l.events, event)
}

func (l *vxlanCallLog) snapshot() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.events...)
}

// vxlanTestNode is a fake node that implements the segment, automations and
// cleanup surfaces the manager calls while creating a cross-node environment.
type vxlanTestNode struct {
	mu             sync.Mutex
	name           string
	log            *vxlanCallLog
	envs           map[string]schema.Environment
	segments       map[int]schema.TopologySegment
	multi          []schema.EnvironmentAttachment
	attachments    map[string]schema.EnvironmentAttachment
	templates      map[string]schema.Template
	failSegment    bool
	failSegmentDel bool
	failCreate     string
}

func newVXLANTestNode(t *testing.T, name string, log *vxlanCallLog) (*vxlanTestNode, *httptest.Server) {
	t.Helper()
	node := &vxlanTestNode{
		name: name, log: log,
		envs: make(map[string]schema.Environment), segments: make(map[int]schema.TopologySegment),
		attachments: make(map[string]schema.EnvironmentAttachment), templates: make(map[string]schema.Template),
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		node.log.add(node.name + " " + r.Method + " " + r.URL.RequestURI())
		node.serve(t, w, r)
	}))
	t.Cleanup(server.Close)
	return node, server
}

func (n *vxlanTestNode) serve(t *testing.T, w http.ResponseWriter, r *http.Request) {
	t.Helper()
	n.mu.Lock()
	defer n.mu.Unlock()
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/api/v1/node/facts" && len(n.templates) > 0:
		catalog := &schema.NodeCatalog{}
		for name := range n.templates {
			catalog.Templates = append(catalog.Templates, name)
		}
		writeTestJSON(t, w, schema.NodeFacts{Catalog: catalog})
	case r.Method == http.MethodGet && r.URL.Path == "/api/v1/node/templates":
		items := make([]schema.Template, 0, len(n.templates))
		for _, template := range n.templates {
			items = append(items, template)
		}
		writeTestJSON(t, w, schema.ListTemplate{Items: items, Total: len(items)})
	case r.Method == http.MethodGet && r.URL.Path == "/api/v1/node/networks":
		writeTestJSON(t, w, schema.ListNetwork{})
	case r.Method == http.MethodPost && r.URL.Path == "/api/v1/node/topology/segments":
		var spec schema.TopologySegment
		if err := json.NewDecoder(r.Body).Decode(&spec); err != nil {
			ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
			return
		}
		if err := network.ValidateSegment(spec); err != nil {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_topology", err.Error())
			return
		}
		if n.failSegment {
			ErrorJson(w, http.StatusInternalServerError, "segment_failed", "injected segment failure")
			return
		}
		n.segments[spec.VNI] = spec
		writeTestJSON(t, w, spec)
	case strings.HasPrefix(r.URL.Path, "/api/v1/node/topology/segments/"):
		vni, err := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/api/v1/node/topology/segments/"))
		if err != nil {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_topology", "invalid VNI")
			return
		}
		if r.Method == http.MethodGet {
			spec, ok := n.segments[vni]
			if !ok {
				ErrorJson(w, http.StatusNotFound, "not_found", "segment not found")
				return
			}
			writeTestJSON(t, w, spec)
			return
		}
		if r.Method == http.MethodPut {
			var spec schema.TopologySegment
			if err := json.NewDecoder(r.Body).Decode(&spec); err != nil {
				ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
				return
			}
			old, ok := n.segments[vni]
			if !ok {
				ErrorJson(w, http.StatusNotFound, "not_found", "segment not found")
				return
			}
			if spec.ID != old.ID || spec.VNI != old.VNI {
				ErrorJson(w, http.StatusConflict, "segment_conflict", "allocation differs")
				return
			}
			n.segments[vni] = spec
			writeTestJSON(t, w, spec)
			return
		}
		if n.failSegmentDel {
			ErrorJson(w, http.StatusInternalServerError, "segment_failed", "injected delete failure")
			return
		}
		id := r.URL.Query().Get("id")
		if spec, ok := n.segments[vni]; ok && spec.ID != id {
			ErrorJson(w, http.StatusConflict, "segment_conflict", "allocation differs")
			return
		}
		delete(n.segments, vni)
		writeTestJSON(t, w, map[string]string{"message": "deleted"})
	case r.Method == http.MethodPost && r.URL.Path == "/api/v1/node/automation/environments":
		var req schema.NodeEnvironmentCreate
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			ErrorJson(w, http.StatusBadRequest, "invalid_body", err.Error())
			return
		}
		if n.failCreate != "" && n.failCreate == req.Name {
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_template", "injected create failure")
			return
		}
		env := req.Environment
		if len(req.Attachments) > 0 {
			for _, a := range req.Attachments {
				if spec, ok := n.segments[a.VNI]; !ok || spec.ID != a.ID || a.IP == "" {
					t.Errorf("unverified segment: %+v", a)
				}
			}
			n.multi = req.Attachments
			env.SegmentID = req.Attachments[0].ID
		}
		if req.Attachment != nil {
			env.SegmentID = req.Attachment.ID
			n.attachments[env.Name] = *req.Attachment
		}
		env.Instance = "uuid-" + env.Name
		env.InstanceName = env.Name
		env.Owner = req.Owner
		env.CreatedAt = time.Now().Format(time.RFC3339)
		n.envs[env.Name] = env
		writeTestJSON(t, w, map[string]interface{}{
			"environment": env,
			"ssh":         map[string]string{"name": env.Name, "uuid": env.Instance},
		})
	case strings.HasPrefix(r.URL.Path, "/api/v1/node/automation/environments/"):
		name := strings.TrimPrefix(r.URL.Path, "/api/v1/node/automation/environments/")
		if r.Method == http.MethodGet {
			env, ok := n.envs[name]
			if !ok {
				ErrorJson(w, http.StatusNotFound, "not_found", "environment not found")
				return
			}
			writeTestJSON(t, w, map[string]interface{}{"environment": env})
			return
		}
		env, ok := n.envs[name]
		if !ok {
			ErrorJson(w, http.StatusNotFound, "not_found", "environment not found")
			return
		}
		if id := r.URL.Query().Get("segmentId"); id != "" && id != env.SegmentID {
			ErrorJson(w, http.StatusConflict, "segment_conflict", "member allocation has changed")
			return
		}
		delete(n.envs, name)
		writeTestJSON(t, w, map[string]string{"message": "deleted"})
	default:
		http.NotFound(w, r)
	}
}

func (n *vxlanTestNode) segment(vni int) (schema.TopologySegment, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	spec, ok := n.segments[vni]
	return spec, ok
}

func (n *vxlanTestNode) environment(name string) (schema.Environment, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	env, ok := n.envs[name]
	return env, ok
}

func (n *vxlanTestNode) attachment(name string) (schema.EnvironmentAttachment, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	a, ok := n.attachments[name]
	return a, ok
}

func (n *vxlanTestNode) counts() (envs, segments int) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return len(n.envs), len(n.segments)
}

func (n *vxlanTestNode) setTemplate(template schema.Template) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.templates[template.Name] = template
}

func (n *vxlanTestNode) clearTemplates() {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.templates = make(map[string]schema.Template)
}

func (n *vxlanTestNode) setFailure(segment, segmentDel bool, create string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.failSegment, n.failSegmentDel, n.failCreate = segment, segmentDel, create
}

func vxlanManagerFixture(t *testing.T) (*service.ClusterEnvironments, *vxlanTestNode, *vxlanTestNode, *httptest.Server, *httptest.Server, *vxlanCallLog, string) {
	t.Helper()
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	oldStore := service.SERVICE.ClusterEnvs
	t.Cleanup(func() { service.SERVICE.ClusterEnvs = oldStore })
	store := &service.ClusterEnvironments{}
	if err := store.Load(filepath.Join(t.TempDir(), "environments.json")); err != nil {
		t.Fatal(err)
	}
	service.SERVICE.ClusterEnvs = store
	log := &vxlanCallLog{}
	nodeA, serverA := newVXLANTestNode(t, "node-a", log)
	nodeB, serverB := newVXLANTestNode(t, "node-b", log)
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-a", URL: serverA.URL, Token: "tok",
		Labels: map[string]string{"vxlan-ip": "192.0.2.1"}, Capabilities: []string{schema.MultiNetworkCapability},
		Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	injectNode(t, cluster, schema.ClusterNode{
		Name: "node-b", URL: serverB.URL, Token: "tok",
		Labels: map[string]string{"vxlan-ip": "192.0.2.2"}, Capabilities: []string{schema.MultiNetworkCapability},
		Status: schema.NodeStatus{State: schema.NodeStateReady},
	})
	return store, nodeA, nodeB, serverA, serverB, log, password
}

func waitClusterEnvironment(t *testing.T, store *service.ClusterEnvironments, name string, ready func(schema.ClusterEnvironmentRecord) bool) schema.ClusterEnvironmentRecord {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		record, ok := store.Get(name)
		if ok && ready(record) {
			return record
		}
		if time.Now().After(deadline) {
			t.Fatalf("environment %s did not reach expected state: %+v", name, record)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestPrepareEnvironmentNetwork(t *testing.T) {
	cluster := clusterApiFixture(t)
	injectNode(t, cluster, schema.ClusterNode{Name: "node-a", Labels: map[string]string{"vxlan-ip": "192.0.2.1"}})
	injectNode(t, cluster, schema.ClusterNode{Name: "node-b", Labels: map[string]string{"vxlan-ip": "192.0.2.2"}})

	req := schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{Prefix: "10.88.0.0/24"}}}
	members := []schema.ClusterEnvironmentMember{
		{Name: "client", Node: "node-a"}, {Name: "server", Node: "node-b"},
	}
	networks, err := prepareEnvironmentNetwork(req, members)
	if err != nil {
		t.Fatalf("prepare network: %v", err)
	}
	if len(networks) != 1 {
		t.Fatalf("networks = %+v", networks)
	}
	network := networks[0]
	if network.Name != "lab" || network.Provider != "vxlan-mesh" || network.Prefix != "10.88.0.0/24" ||
		network.MTU != 1450 || network.VNI != 0 || network.DHCP {
		t.Fatalf("defaulted network = %+v", network)
	}
	if len(network.Segments) != 2 || network.Segments[0].Node != "node-a" || network.Segments[1].Node != "node-b" {
		t.Fatalf("segments = %+v", network.Segments)
	}
	if network.Segments[0].Local != "192.0.2.1" || network.Segments[1].Local != "192.0.2.2" {
		t.Fatalf("segment underlay addresses = %+v", network.Segments)
	}
	if members[0].IP != "10.88.0.2" || members[1].IP != "10.88.0.3" {
		t.Fatalf("member IPs = %q, %q", members[0].IP, members[1].IP)
	}
	if members[0].Networks[0] != "lab" || members[1].Networks[0] != "lab" {
		t.Fatalf("member networks = %+v", members)
	}

	// Members on one node produce a single segment without a tunnel endpoint.
	single := []schema.ClusterEnvironmentMember{{Name: "a", Node: "node-a"}, {Name: "b", Node: "node-a"}}
	singleNetworks, err := prepareEnvironmentNetwork(req, single)
	if err != nil {
		t.Fatalf("prepare single-node network: %v", err)
	}
	if len(singleNetworks[0].Segments) != 1 || singleNetworks[0].Segments[0].Local != "" {
		t.Fatalf("single-node segments = %+v", singleNetworks[0].Segments)
	}

	cases := []struct {
		name    string
		req     schema.ClusterEnvironmentCreate
		members []schema.ClusterEnvironmentMember
	}{
		{"links", schema.ClusterEnvironmentCreate{Networks: req.Networks, Links: []interface{}{map[string]string{"from": "a"}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"too many networks", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{}, {}, {}, {}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"overlap", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{Prefix: "10.77.0.0/24"}, {Prefix: "10.77.0.0/25"}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"duplicate network", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{Name: "a"}, {Name: "a"}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"unknown provider", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{Provider: "openlan"}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"dhcp", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{DHCP: true}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"bad network name", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{Name: "../lab"}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"bad VNI", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{VNI: 999}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"bad prefix", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{Prefix: "10.88.0.1/24"}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"bad MTU", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{MTU: 100}}}, []schema.ClusterEnvironmentMember{{Node: "node-a"}}},
		{"member unknown network", schema.ClusterEnvironmentCreate{Networks: req.Networks}, []schema.ClusterEnvironmentMember{{Node: "node-a", Networks: []string{"other"}}}},
		{"member references undeclared network", schema.ClusterEnvironmentCreate{}, []schema.ClusterEnvironmentMember{{Node: "node-a", Networks: []string{"lab"}}}},
		{"unknown node", req, []schema.ClusterEnvironmentMember{{Node: "node-a"}, {Node: "missing"}}},
		{"too many members", schema.ClusterEnvironmentCreate{Networks: []schema.EnvironmentNetwork{{Prefix: "10.88.0.0/29"}}},
			[]schema.ClusterEnvironmentMember{{Node: "node-a"}, {Node: "node-a"}, {Node: "node-a"}, {Node: "node-a"}, {Node: "node-a"}, {Node: "node-a"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := prepareEnvironmentNetwork(tc.req, tc.members); err == nil {
				t.Fatal("invalid topology accepted")
			}
		})
	}

	t.Run("duplicate underlay", func(t *testing.T) {
		cluster := clusterApiFixture(t)
		injectNode(t, cluster, schema.ClusterNode{Name: "node-a", Labels: map[string]string{"vxlan-ip": "192.0.2.1"}})
		injectNode(t, cluster, schema.ClusterNode{Name: "node-b", Labels: map[string]string{"vxlan-ip": "192.0.2.1"}})
		members := []schema.ClusterEnvironmentMember{{Node: "node-a"}, {Node: "node-b"}}
		if _, err := prepareEnvironmentNetwork(req, members); err == nil {
			t.Fatal("duplicate underlay accepted")
		}
	})
}

func TestClusterEnvironmentThreeNetworks(t *testing.T) {
	store, a, b, _, _, _, password := vxlanManagerFixture(t)
	router := federationRouter()
	base := "http://lightstar/api/v1/cluster/environments"
	call := func(method, path, body string) {
		w := serveAPI(router, basicRequest(method, base+path, "admin", password, body))
		if w.Code < 200 || w.Code >= 300 {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
	}
	call("POST", "", `{"name":"multi","project":{"url":"https://example.com/app.git"},"template":"ubuntu",
		"members":[{"name":"first","node":"node-a"},{"name":"second","node":"node-b","image":"rocky","networks":["lab","storage"]}],
		"networks":[{"name":"lab"},{"name":"data","vni":10000},{"name":"storage"}]}`)
	for _, name := range []string{"multi", "copy"} {
		record := waitClusterEnvironment(t, store, name, func(r schema.ClusterEnvironmentRecord) bool { return r.State != "creating" })
		if record.State != "ready" || len(record.Networks) != 3 || len(record.Members[0].IPs) != 3 || record.Members[1].Image != "rocky" ||
			len(record.Members[1].IPs) != 2 || record.Members[1].IPs[1] != "10.77.2.3" || len(record.Networks[1].Segments) != 1 {
			t.Fatalf("unexpected multi-network state: %+v", record)
		}
		expiry, err := time.Parse(time.RFC3339, record.ExpiresAt)
		if err != nil || time.Until(expiry) < 364*24*time.Hour || time.Until(expiry) > schema.MaxEnvironmentTTL {
			t.Fatal(record.ExpiresAt)
		}
		for i, node := range []*vxlanTestNode{a, b} {
			node.mu.Lock()
			if len(node.multi) != 3-i || node.multi[0].IP != record.Members[i].IP {
				t.Errorf("attachments: %+v", node.multi)
			}
			node.mu.Unlock()
		}
		if name == "multi" {
			if record.Networks[0].VNI == 10000 || record.Networks[1].VNI != 10000 {
				t.Fatalf("VNI allocation: %+v", record.Networks)
			}
			call("POST", "/multi/clone", `{"name":"copy"}`)
		}
	}
	for _, name := range []string{"multi", "copy"} {
		call("DELETE", "/"+name, "")
	}
	for _, node := range []*vxlanTestNode{a, b} {
		if guests, segments := node.counts(); guests+segments != 0 {
			t.Fatalf("leaks: %d guests %d segments", guests, segments)
		}
	}
}

func TestClusterEnvironmentVXLANLifecycle(t *testing.T) {
	store, nodeA, nodeB, _, _, log, password := vxlanManagerFixture(t)
	router := federationRouter()
	call := func(method, target, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, "http://lightstar"+target, "admin", password, body))
	}
	body := `{"name":"mesh","project":{"url":"git@example.com:acme/app.git"},"template":"ubuntu",
		"members":[{"name":"client","node":"node-a"},{"name":"server","node":"node-b"}],
		"networks":[{"name":"lab","provider":"vxlan-mesh","prefix":"10.88.0.0/24"}]}`
	w := call(http.MethodPost, "/api/v1/cluster/environments", body)
	if w.Code != http.StatusAccepted {
		t.Fatalf("create = %d %s", w.Code, w.Body.String())
	}
	var accepted struct {
		TaskID string `json:"taskId"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &accepted); err != nil {
		t.Fatal(err)
	}
	record := waitClusterEnvironment(t, store, "mesh", func(record schema.ClusterEnvironmentRecord) bool {
		return record.State == "ready"
	})
	if len(record.Networks) != 1 || record.Networks[0].VNI != schema.MinEnvironmentVNI ||
		record.Networks[0].Prefix != "10.88.0.0/24" || record.Networks[0].MTU != 1450 {
		t.Fatalf("record network = %+v", record.Networks)
	}
	if len(record.Members) != 2 || record.Members[0].IP != "10.88.0.2" ||
		record.Members[1].IP != "10.88.0.3" || record.Members[0].State != "ready" ||
		record.Members[1].State != "ready" {
		t.Fatalf("record members = %+v", record.Members)
	}
	for index, seg := range record.Networks[0].Segments {
		if seg.State != "ready" {
			t.Fatalf("segment[%d] = %+v", index, seg)
		}
	}
	specA, ok := nodeA.segment(schema.MinEnvironmentVNI)
	if !ok || specA.ID != accepted.TaskID || specA.Local != "192.0.2.1" ||
		len(specA.Peers) != 1 || specA.Peers[0] != "192.0.2.2" || specA.Prefix != "10.88.0.0/24" {
		t.Fatalf("node-a segment = %+v (found %v)", specA, ok)
	}
	specB, ok := nodeB.segment(schema.MinEnvironmentVNI)
	if !ok || specB.ID != accepted.TaskID || specB.Local != "192.0.2.2" ||
		len(specB.Peers) != 1 || specB.Peers[0] != "192.0.2.1" {
		t.Fatalf("node-b segment = %+v (found %v)", specB, ok)
	}
	envA, ok := nodeA.environment("mesh-client")
	if !ok || envA.SegmentID != accepted.TaskID || envA.Instance != "uuid-mesh-client" {
		t.Fatalf("node-a environment = %+v (found %v)", envA, ok)
	}
	attachmentA, ok := nodeA.attachment("mesh-client")
	if !ok || attachmentA.ID != accepted.TaskID || attachmentA.VNI != schema.MinEnvironmentVNI ||
		attachmentA.IP != "10.88.0.2" {
		t.Fatalf("node-a attachment = %+v (found %v)", attachmentA, ok)
	}
	attachmentB, ok := nodeB.attachment("mesh-server")
	if !ok || attachmentB.ID != accepted.TaskID || attachmentB.IP != "10.88.0.3" {
		t.Fatalf("node-b attachment = %+v (found %v)", attachmentB, ok)
	}

	w = call(http.MethodGet, "/api/v1/cluster/environments/mesh", "")
	if w.Code != http.StatusOK {
		t.Fatalf("detail = %d %s", w.Code, w.Body.String())
	}
	var detail schema.ClusterEnvironment
	if err := json.Unmarshal(w.Body.Bytes(), &detail); err != nil {
		t.Fatal(err)
	}
	if len(detail.Networks) != 1 || detail.Networks[0].VNI != schema.MinEnvironmentVNI ||
		len(detail.Members) != 2 || detail.Members[1].IP != "10.88.0.3" {
		t.Fatalf("detail = %+v", detail)
	}

	w = call(http.MethodDelete, "/api/v1/cluster/environments/mesh", "")
	if w.Code != http.StatusOK {
		t.Fatalf("delete = %d %s", w.Code, w.Body.String())
	}
	if _, ok := store.Get("mesh"); ok {
		t.Fatal("environment record was not removed")
	}
	if envs, segments := nodeA.counts(); envs != 0 || segments != 0 {
		t.Fatalf("node-a leftovers: %d environments, %d segments", envs, segments)
	}
	if envs, segments := nodeB.counts(); envs != 0 || segments != 0 {
		t.Fatalf("node-b leftovers: %d environments, %d segments", envs, segments)
	}
	events := log.snapshot()
	firstSegment, firstMember, lastMemberDelete, firstSegmentDelete := -1, -1, -1, -1
	for index, event := range events {
		switch {
		case strings.Contains(event, "POST /api/v1/node/topology/segments"):
			if firstSegment < 0 {
				firstSegment = index
			}
		case strings.Contains(event, "POST /api/v1/node/automation/environments"):
			if firstMember < 0 {
				firstMember = index
			}
		case strings.Contains(event, "DELETE /api/v1/node/automation/environments/"):
			lastMemberDelete = index
		case strings.Contains(event, "DELETE /api/v1/node/topology/segments/"):
			if firstSegmentDelete < 0 {
				firstSegmentDelete = index
			}
		}
	}
	if firstSegment < 0 || firstMember < 0 || lastMemberDelete < 0 || firstSegmentDelete < 0 {
		t.Fatalf("missing lifecycle calls: %v", events)
	}
	if firstSegment > firstMember {
		t.Fatalf("segments must be created before members: %v", events)
	}
	if lastMemberDelete > firstSegmentDelete {
		t.Fatalf("members must be deleted before segments: %v", events)
	}
}

func TestClusterEnvironmentMemberLabels(t *testing.T) {
	store, a, b, _, _, _, password := vxlanManagerFixture(t)
	router := federationRouter()
	create := func(target, body string) {
		t.Helper()
		w := serveAPI(router, basicRequest(http.MethodPost,
			"http://lightstar/api/v1/cluster/environments"+target, "admin", password, body))
		if w.Code != 202 {
			t.Fatalf("create: %d %s", w.Code, w.Body.String())
		}
	}
	create("", `{"name":"demo","node":"node-a","template":"ubuntu","project":{"url":"https://example.org/demo"},
		"members":[{"name":"control","labels":{"master":"true","nodes":"9"}},
			{"name":"cpu","node":"node-b","template":"ubuntu-b","labels":{"worker":"true"}},
			{"name":"gpu","labels":{"worker":"true","gpu":"yes"}}],
		"networks":[{"name":"lab","prefix":"10.77.0.0/24","mtu":1450}]}`)
	for _, name := range []string{"demo", "copy"} {
		if name == "copy" {
			create("/demo/clone", `{"name":"copy"}`)
		}
		record := waitClusterEnvironment(t, store, name, func(r schema.ClusterEnvironmentRecord) bool { return r.State == "ready" })
		for i, node := range []*vxlanTestNode{a, b, a} {
			member := record.Members[i]
			env, ok := node.environment(name + "-" + member.Name)
			role := []string{"master", "worker", "worker"}[i]
			if !ok || member.Labels["nodes"] != "3" || env.Labels["nodes"] != "3" ||
				env.Labels[role] != "true" || (env.Labels["gpu"] == "yes") != (i == 2) {
				t.Fatalf("member %s: %+v, node labels %+v", member.Name, member.Labels, env.Labels)
			}
		}
	}
	for _, labels := range []map[string]string{{"lightstar.io/environment": "fake"}, {"bad key": "x"}, {"a": "x\nworker=true"}} {
		if _, err := environmentLabels(labels, 3); err == nil {
			t.Fatalf("accepted invalid labels: %v", labels)
		}
	}
}

func TestClusterEnvironmentCrossNodeKubernetes(t *testing.T) {
	store, nodeA, nodeB, _, _, _, password := vxlanManagerFixture(t)
	// Match the wizard: the first member inherits the top-level node,
	// the worker overrides placement, and both run the same project entry.
	body := `{"name":"k8s-dev","node":"node-a","template":"ubuntu","clone":"linked",
		"project":{"url":"https://example.org/k8s-env.git","postCreate":"bash k8s/postcreate.sh"},
		"members":[{"name":"master","template":"ubuntu","clone":"linked"},
		           {"name":"worker","node":"node-b","template":"ubuntu-b","clone":"linked"}],
		"networks":[{"name":"lab","provider":"vxlan-mesh","prefix":"10.77.0.0/24","mtu":1450}]}`
	w := serveAPI(federationRouter(), basicRequest(http.MethodPost,
		"http://lightstar/api/v1/cluster/environments", "admin", password, body))
	if w.Code != http.StatusAccepted {
		t.Fatalf("create = %d %s", w.Code, w.Body.String())
	}
	record := waitClusterEnvironment(t, store, "k8s-dev", func(record schema.ClusterEnvironmentRecord) bool {
		return record.State == "ready"
	})
	if len(record.Networks) != 1 || len(record.Networks[0].Segments) != 2 {
		t.Fatalf("expected a private segment on both nodes, got %+v", record.Networks)
	}
	for _, want := range []struct {
		node                     *vxlanTestNode
		host, template, ip, peer string
	}{
		{nodeA, "k8s-dev-master", "ubuntu", "10.77.0.2", "192.0.2.2"},
		{nodeB, "k8s-dev-worker", "ubuntu-b", "10.77.0.3", "192.0.2.1"},
	} {
		env, ok := want.node.environment(want.host)
		if !ok || env.Template != want.template || env.Project.PostCreate != "bash k8s/postcreate.sh" {
			t.Fatalf("%s missing or wrong template/bootstrap command", want.host)
		}
		nic, ok := want.node.attachment(want.host)
		if !ok || nic.IP != want.ip || nic.VNI != record.Networks[0].VNI {
			t.Fatalf("%s attachment = %+v", want.host, nic)
		}
		seg, ok := want.node.segment(nic.VNI)
		if !ok || len(seg.Peers) != 1 || seg.Peers[0] != want.peer {
			t.Fatalf("%s segment = %+v", want.host, seg)
		}
	}
}

func TestClusterEnvironmentPrivateNetworkVNIAllocation(t *testing.T) {
	store, nodeA, _, _, _, _, password := vxlanManagerFixture(t)
	networkStore := clusterNetworkFixture(t)
	router := federationRouter()
	call := func(method, target, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, "http://lightstar"+target, "admin", password, body))
	}
	// A shared network claims the lowest VNI; an environment-private network
	// must skip it instead of waiting for the node to reject the segment.
	w := call(http.MethodPost, "/api/v1/cluster/networks",
		`{"name":"v1","provider":"vxlan-mesh","dhcp":false,"nodes":["node-a","node-b"],"subnet":"10.77.0.0/24"}`)
	if w.Code != http.StatusCreated {
		t.Fatalf("create shared network = %d %s", w.Code, w.Body.String())
	}
	shared, _ := networkStore.Get("v1")
	w = call(http.MethodPost, "/api/v1/cluster/environments",
		`{"name":"k8s-1","node":"node-a","template":"ubuntu",
		  "project":{"url":"git@example.com:acme/app.git"},
		  "networks":[{"name":"k8s-n1","prefix":"10.77.0.0/24"}]}`)
	if w.Code != http.StatusAccepted {
		t.Fatalf("create private-network environment = %d %s", w.Code, w.Body.String())
	}
	record := waitClusterEnvironment(t, store, "k8s-1", func(record schema.ClusterEnvironmentRecord) bool {
		return record.State == "ready"
	})
	privateVNI := record.Networks[0].VNI
	if privateVNI == shared.VNI || !schema.ValidEnvironmentVNI(privateVNI) {
		t.Fatalf("private environment VNI = %d, shared network VNI = %d", privateVNI, shared.VNI)
	}
	if _, ok := nodeA.segment(privateVNI); !ok {
		t.Fatalf("node-a missing private segment %d", privateVNI)
	}

	// An explicit conflicting VNI is rejected before any node work starts.
	w = call(http.MethodPost, "/api/v1/cluster/environments",
		`{"name":"k8s-2","node":"node-a","template":"ubuntu",
		  "project":{"url":"git@example.com:acme/app.git"},
		  "networks":[{"name":"k8s-n2","prefix":"10.78.0.0/24","vni":`+strconv.Itoa(shared.VNI)+`}]}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "vni_conflict") {
		t.Fatalf("create conflicting private network = %d %s", w.Code, w.Body.String())
	}

	// A record that failed on the old allocator still holds the conflicting
	// VNI. Retrying it moves the private network to a free VNI and succeeds.
	if err := store.Add(schema.ClusterEnvironmentRecord{
		Name: "k8s-old", Owner: "admin", State: "failed", Error: "segment allocation differs",
		Spec: schema.Environment{Name: "k8s-old", Template: "ubuntu", Clone: "linked",
			Project: schema.EnvironmentProject{Url: "git@example.com:acme/app.git"}},
		Members: []schema.ClusterEnvironmentMember{{Name: "k8s-old", Node: "node-a",
			Template: "ubuntu", Clone: "linked", Owner: "admin", State: "failed",
			IP: "10.78.0.2", Networks: []string{"k8s-old-net"}}},
		Networks: []schema.EnvironmentNetwork{{Name: "k8s-old-net", Owner: "admin",
			Provider: "vxlan-mesh", Prefix: "10.78.0.0/24", MTU: 1450, VNI: shared.VNI,
			Segments: []schema.EnvironmentSegment{{Node: "node-a", State: "failed"}}}},
	}); err != nil {
		t.Fatal(err)
	}
	w = call(http.MethodPost, "/api/v1/cluster/environments/k8s-old/retry", "")
	if w.Code != http.StatusAccepted {
		t.Fatalf("retry old environment = %d %s", w.Code, w.Body.String())
	}
	var accepted struct {
		TaskID string `json:"taskId"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &accepted); err != nil {
		t.Fatal(err)
	}
	record = waitClusterEnvironment(t, store, "k8s-old", func(record schema.ClusterEnvironmentRecord) bool {
		return record.State == "ready"
	})
	if record.Networks[0].VNI == shared.VNI || record.Networks[0].VNI == privateVNI ||
		!schema.ValidEnvironmentVNI(record.Networks[0].VNI) {
		t.Fatalf("retried old environment network = %+v", record.Networks[0])
	}
	moved := record.Networks[0].VNI
	if spec, ok := nodeA.segment(moved); !ok || spec.ID != accepted.TaskID {
		t.Fatalf("node-a retried segment = %+v (found %v), want id %s", spec, ok, accepted.TaskID)
	}
	if spec, ok := nodeA.segment(shared.VNI); !ok || spec.ID != shared.ID {
		t.Fatalf("shared segment changed on retry: %+v (found %v)", spec, ok)
	}
	if len(record.Members) != 1 || record.Members[0].IP != "10.78.0.2" || record.Members[0].State != "ready" {
		t.Fatalf("retried old members = %+v", record.Members)
	}
}

func TestClusterEnvironmentVXLANFailureCleanup(t *testing.T) {
	store, nodeA, nodeB, _, _, _, password := vxlanManagerFixture(t)
	router := federationRouter()
	call := func(method, target, body string) *httptest.ResponseRecorder {
		return serveAPI(router, basicRequest(method, "http://lightstar"+target, "admin", password, body))
	}
	body := `{"name":"mesh","project":{"url":"git@example.com:acme/app.git"},"template":"ubuntu",
		"members":[{"name":"client","node":"node-a"},{"name":"server","node":"node-b"}],
		"networks":[{"name":"lab","prefix":"10.88.0.0/24"}]}`

	t.Run("cleanup failure leaves partial record", func(t *testing.T) {
		nodeB.setFailure(true, false, "")
		nodeA.setFailure(false, true, "")
		w := call(http.MethodPost, "/api/v1/cluster/environments", body)
		if w.Code != http.StatusAccepted {
			t.Fatalf("create = %d %s", w.Code, w.Body.String())
		}
		record := waitClusterEnvironment(t, store, "mesh", func(record schema.ClusterEnvironmentRecord) bool {
			return record.State == "partial"
		})
		if record.Error == "" || !strings.Contains(record.Error, "cleanup") {
			t.Fatalf("partial record error = %q", record.Error)
		}
		if len(record.Networks[0].Segments) != 2 ||
			record.Networks[0].Segments[0].State != "unknown" ||
			record.Networks[0].Segments[1].State != "deleted" {
			t.Fatalf("partial segments = %+v", record.Networks[0].Segments)
		}
		if envs, _ := nodeA.counts(); envs != 0 {
			t.Fatalf("node-a environments = %d", envs)
		}

		// Once the node recovers the same delete reclaims the segment and the
		// manager record.
		nodeA.setFailure(false, false, "")
		w = call(http.MethodDelete, "/api/v1/cluster/environments/mesh", "")
		if w.Code != http.StatusOK {
			t.Fatalf("retry delete = %d %s", w.Code, w.Body.String())
		}
		if _, ok := store.Get("mesh"); ok {
			t.Fatal("partial environment record was not removed after cleanup")
		}
		if envs, segments := nodeA.counts(); envs != 0 || segments != 0 {
			t.Fatalf("node-a leftovers after retry: %d environments, %d segments", envs, segments)
		}
		nodeB.setFailure(false, false, "")
	})

	t.Run("segment failure removes created segment", func(t *testing.T) {
		nodeB.setFailure(true, false, "")
		body2 := strings.Replace(body, `"name":"mesh"`, `"name":"mesh2"`, 1)
		w := call(http.MethodPost, "/api/v1/cluster/environments", body2)
		if w.Code != http.StatusAccepted {
			t.Fatalf("create = %d %s", w.Code, w.Body.String())
		}
		record := waitClusterEnvironment(t, store, "mesh2", func(record schema.ClusterEnvironmentRecord) bool {
			return record.State == "failed"
		})
		if !strings.Contains(record.Error, "segment") {
			t.Fatalf("failed record error = %q", record.Error)
		}
		if envs, segments := nodeA.counts(); envs != 0 || segments != 0 {
			t.Fatalf("node-a leftovers after segment failure: %d environments, %d segments", envs, segments)
		}
		w = call(http.MethodDelete, "/api/v1/cluster/environments/mesh2", "")
		if w.Code != http.StatusOK {
			t.Fatalf("delete failed environment = %d %s", w.Code, w.Body.String())
		}
		nodeB.setFailure(false, false, "")
	})

	t.Run("member failure removes members and segments", func(t *testing.T) {
		nodeB.setFailure(false, false, "mesh3-server")
		body3 := strings.Replace(body, `"name":"mesh"`, `"name":"mesh3"`, 1)
		w := call(http.MethodPost, "/api/v1/cluster/environments", body3)
		if w.Code != http.StatusAccepted {
			t.Fatalf("create = %d %s", w.Code, w.Body.String())
		}
		record := waitClusterEnvironment(t, store, "mesh3", func(record schema.ClusterEnvironmentRecord) bool {
			return record.State == "failed"
		})
		if !strings.Contains(record.Error, "invalid_template") && !strings.Contains(record.Error, "missing template") &&
			!strings.Contains(record.Error, "injected") {
			t.Fatalf("failed record error = %q", record.Error)
		}
		if envs, segments := nodeA.counts(); envs != 0 || segments != 0 {
			t.Fatalf("node-a leftovers after member failure: %d environments, %d segments", envs, segments)
		}
		if envs, segments := nodeB.counts(); envs != 0 || segments != 0 {
			t.Fatalf("node-b leftovers after member failure: %d environments, %d segments", envs, segments)
		}
		w = call(http.MethodDelete, "/api/v1/cluster/environments/mesh3", "")
		if w.Code != http.StatusOK {
			t.Fatalf("delete failed environment = %d %s", w.Code, w.Body.String())
		}
		nodeB.setFailure(false, false, "")
	})
}
