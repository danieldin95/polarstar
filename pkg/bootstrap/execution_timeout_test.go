package bootstrap

import (
	"strings"
	"testing"
)

func TestExecutionTimeoutExportsCaseTimeout(t *testing.T) {
	cfg := Config{
		User:             "ubuntu",
		RepoURL:          "https://example.org/app.git",
		RepoPath:         "/home/ubuntu/repo",
		ExecutionTimeout: "2d",
	}
	data, err := UserData(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(flatten(t, data), "export LIGHTSTAR_TIMEOUT_CASE=172800") {
		t.Fatalf("user-data missing execution timeout export:\n%s", data)
	}
	rerun, err := RerunCommand(cfg)
	if err != nil || !strings.Contains(rerun, "export LIGHTSTAR_TIMEOUT_CASE=172800") {
		t.Fatalf("rerun missing execution timeout export: %v\n%s", err, rerun)
	}

	cfg.ExecutionTimeout = ""
	data, err = UserData(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(flatten(t, data), "LIGHTSTAR_TIMEOUT_CASE=") {
		t.Fatalf("default execution timeout should keep the runner default:\n%s", data)
	}

	cfg.ExecutionTimeout = "soon"
	if _, err := UserData(cfg); err == nil {
		t.Fatal("invalid execution timeout was accepted")
	}
}
