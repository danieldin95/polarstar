package http

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

// Owner self-service only opens specific writes and proxy operations.
func TestManagerGuestOwnerSelfServiceAllowList(t *testing.T) {
	user := schema.User{Name: "bob", Type: "guest"}
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{http.MethodPost, "/api/v1/cluster/openlan/profile", true},
		{http.MethodPost, "/api/v1/cluster/openlan/lease/renew", true},
		{http.MethodPut, "/api/v1/cluster/openlan/profile", false},
		{http.MethodPost, "/api/v1/cluster/openlan/connection/create", false},
		{http.MethodPost, "/api/v1/cluster/openlan/plan", false},
		{http.MethodPut, "/api/v1/cluster/openlan", false},
		{http.MethodPost, "/api/v1/cluster/environments", true},
		{http.MethodPost, "/api/v1/cluster/environments/lab/clone", true},
		{http.MethodPut, "/api/v1/cluster/environments/lab/bootstrap/schedule", true},
		{http.MethodDelete, "/api/v1/cluster/environments/lab/bootstrap/schedule", true},
		{http.MethodPost, "/api/v1/cluster/environments/lab/bootstrap/runs", true},
		{http.MethodDelete, "/api/v1/cluster/bootstrap/runs/run-1", true},
		{http.MethodPost, "/api/v1/cluster/bootstrap/runs/run-1", false},
		{http.MethodDelete, "/api/v1/cluster/bootstrap/runs", true},
		{http.MethodPost, "/api/v1/cluster/bootstrap/schedules", true},
		{http.MethodDelete, "/api/v1/cluster/bootstrap/schedules", false},
		{http.MethodDelete, "/api/v1/cluster/bootstrap/runs/run-1/logs/bootstrap.log", false},
		{http.MethodPut, "/api/v1/cluster/environments/lab/bootstrap/runs", false},
		{http.MethodPost, "/api/v1/cluster/environments/lab/bootstrap/other", false},
		{http.MethodPost, "/api/v1/cluster/environments/lab/retry", true},
		{http.MethodPost, "/api/v1/cluster/environments/lab/renew", true},
		{http.MethodDelete, "/api/v1/cluster/environments/lab", true},
		{http.MethodPost, "/api/v1/cluster/envs", true},
		{http.MethodPost, "/api/v1/cluster/envs/import", true},
		{http.MethodPost, "/api/v1/cluster/envs/import/other", false},
		{http.MethodPut, "/api/v1/cluster/envs/lab", true},
		{http.MethodPut, "/api/v1/cluster/envs/lab/visibility", true},
		{http.MethodPut, "/api/v1/cluster/envs/lab/deployments/run-1/visibility", true},
		{http.MethodPut, "/api/v1/cluster/envs/lab/other/run-1/visibility", false},
		{http.MethodPut, "/api/v1/cluster/envs/lab/deployments/run-1", false},
		{http.MethodDelete, "/api/v1/cluster/envs/lab", true},
		{http.MethodPost, "/api/v1/cluster/envs/lab/clone", true},
		{http.MethodPost, "/api/v1/cluster/envs/lab/placement", true},
		{http.MethodPut, "/api/v1/cluster/envs/lab/placement", false},
		{http.MethodPost, "/api/v1/cluster/envs/lab/deployments/run-1/placement", false},
		{http.MethodPost, "/api/v1/cluster/envs/lab/deployments", true},
		{http.MethodDelete, "/api/v1/cluster/envs/lab/deployments/run-1", true},
		{http.MethodPost, "/api/v1/cluster/envs/lab/deployments/run-1/retry", true},
		{http.MethodPost, "/api/v1/cluster/envs/lab/deployments/run-1/power", true},
		{http.MethodPost, "/api/v1/cluster/envs/lab/other/run-1/power", false},
		{http.MethodPost, "/api/v1/cluster/envs/lab/unknown", false},
		{http.MethodPost, "/api/v1/cluster/catalog/copy", true},
		{http.MethodPut, "/api/v1/cluster/templates/tpl/owner", true},
		{http.MethodPut, "/api/v1/cluster/images/img/owner", true},
		{http.MethodPut, "/api/v1/cluster/secrets/key/owner", true},
		{http.MethodPost, "/api/v1/nodes/node-a/proxy/api/instance/g/disk", true},
		{http.MethodDelete, "/api/v1/nodes/node-a/proxy/api/instance/g/interface/mac", true},
		{http.MethodPut, "/api/v1/nodes/node-a/proxy/api/instance/g/snapshot/name/revert", true},
		{http.MethodDelete, "/api/v1/nodes/node-a/proxy/api/instance/g", false},
		{http.MethodPut, "/api/v1/nodes/node-a/proxy/api/instance/g/snapshot/name/other", false},
		{http.MethodPost, "/api/v1/nodes/node-a/proxy/api/v1/template", true},
		{http.MethodDelete, "/api/v1/nodes/node-a/proxy/api/v1/image/img", true},
		{http.MethodGet, "/api/v1/nodes/node-a/proxy/api/v1/node/images/img/data", true},
		{http.MethodPost, "/api/v1/nodes/node-a/proxy/api/v1/environment/preflight", true},
		{http.MethodPost, "/api/v1/nodes/node-a/proxy/api/v1/instance/uuid-own/export", true},
		{http.MethodGet, "/api/v1/nodes/node-a/proxy/api/v1/instance/uuid-own/diagnostics", true},
		{http.MethodGet, "/api/v1/nodes/node-a/proxy/api/v1/bundle/b-1", true},
		{http.MethodPost, "/api/v1/cluster/instances/uuid-own/action", true},
		{http.MethodDelete, "/api/v1/cluster/instances/uuid-own", true},
		{http.MethodPut, "/api/v1/cluster/instances/uuid-own/owner", true},
		{http.MethodPost, "/api/v1/cluster/instances", false},
		{http.MethodPost, "/api/v1/cluster/instances/uuid-own/action/extra", false},
		{http.MethodGet, "/api/v1/nodes/node-a/proxy/api/v1/bundle", false},
		{http.MethodPost, "/api/v1/nodes", false},
		{http.MethodDelete, "/api/v1/cluster/tasks/ct-1", false},
		{http.MethodPut, "/api/v1/cluster/networks/net/owner", false},
		{http.MethodGet, "/api/v1/nodes/node-a/proxy/api/v1/node/identity", false},
		{http.MethodPost, "/api/v1/nodes/node-a/proxy/api/v1/instance/g/action", true},
		{http.MethodPost, "/api/v1/user", false},
	} {
		req := httptest.NewRequest(tc.method, "http://polarstar"+tc.path, nil)
		if got := managerGuestOwnerSelfService(user, req, true); got != tc.want {
			t.Errorf("%s %s = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
	// The node listener never gets manager self-service.
	req := httptest.NewRequest(http.MethodPost, "http://node/api/v1/cluster/environments", nil)
	if managerGuestOwnerSelfService(user, req, false) {
		t.Fatal("node listener manager guest self-service allowed")
	}
}
