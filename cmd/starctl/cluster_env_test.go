package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/danieldin95/lightstar/pkg/schema"
)

func TestClusterEnvSaveThenDeploy(t *testing.T) {
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		switch requests {
		case 1:
			var request schema.ClusterEnvironmentDefinitionRequest
			if r.URL.Path != "/api/v1/cluster/envs" || json.NewDecoder(r.Body).Decode(&request) != nil ||
				request.Name != "lab" || request.Source == nil || request.Source.Path != "env.json" {
				t.Errorf("save request: %s %+v", r.URL.Path, request)
			}
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"name":"lab","revision":1}`))
		case 2:
			var request schema.ClusterEnvironmentDeploymentCreate
			if r.URL.Path != "/api/v1/cluster/envs/lab/deployments" ||
				json.NewDecoder(r.Body).Decode(&request) != nil || request.Name != "lab-1" {
				t.Errorf("deploy request: %s %+v", r.URL.Path, request)
			}
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"name":"lab-1","taskId":"ct-1","state":"pending"}`))
		}
	}))
	defer server.Close()
	common := []string{"--url", server.URL, "--token", "lst_test", "cluster", "env"}
	if code := run(append(common, "create", "--name", "lab", "--source-url",
		"https://github.com/danieldin95/polar-env.git", "--source-ref", "main",
		"--source-path", "env.json")); code != 0 {
		t.Fatalf("save exit %d", code)
	}
	if code := run(append(common, "deploy", "lab", "--name", "lab-1")); code != 0 {
		t.Fatalf("deploy exit %d", code)
	}
}
