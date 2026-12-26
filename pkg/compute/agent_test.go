package compute

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/bootstrap"
)

func TestParseAgentIPs(t *testing.T) {
	out := ` Name       MAC address          Protocol     Address
-------------------------------------------------------------------------------
 eth0       52:54:00:aa:bb:cc    ipv4         10.0.0.12/24
 eth1       52:54:00:dd:ee:ff    ipv6         fe80::1/64
 lo         00:00:00:00:00:00    ipv4         127.0.0.1/8
 eth2       52:54:00:11:22:33    ipv4         169.254.1.1/16
`
	ips := ParseAgentIPs(out)
	if len(ips) != 1 || ips[0] != "10.0.0.12" {
		t.Fatalf("ParseAgentIPs = %v", ips)
	}
	if got := ParseAgentIPs(""); len(got) != 0 {
		t.Fatalf("empty output = %v", got)
	}
}

type execRequest struct {
	Execute   string `json:"execute"`
	Arguments struct {
		Path    string   `json:"path"`
		Arg     []string `json:"arg"`
		Input   []byte   `json:"input-data"`
		Capture bool     `json:"capture-output"`
	} `json:"arguments"`
}

func requestFor(t *testing.T, script string) execRequest {
	t.Helper()
	payload, err := guestExecPayload(script)
	if err != nil || len(payload) >= 128<<10 {
		t.Fatalf("request size %d: %v", len(payload), err)
	}
	var req execRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		t.Fatal(err)
	}
	a := req.Arguments
	if req.Execute != "guest-exec" || a.Path != "/bin/sh" || len(a.Arg) != 2 || a.Arg[0] != "-c" || !a.Capture {
		t.Fatal("unexpected guest-exec invocation")
	}
	return req
}

func TestGuestExecBootstrapPayload(t *testing.T) {
	// A second checkout plus the embedded model catalog pushed the JSON
	// for a manual run over MAX_ARG_STRLEN even when the script fit.
	cfg := bootstrap.Config{User: "root", RepoURL: "ssh://git@example.test/repository/project.git",
		Ref: "release-2026", DeployKey: strings.Repeat("k", 400), KnownHosts: strings.Repeat("h", 150),
		Auto:       &bootstrap.AutoRepo{URL: "https://example.test/automation.git", Ref: "main"},
		ActiveAuth: "deepseek", DeepSeekKey: "test-only",
		Labels: map[string]string{"environment": "lab"}}
	script, err := bootstrap.TestCommand(cfg, strings.Repeat("a", 32))
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(script)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("script %d bytes, JSON string %d bytes", len(script), len(encoded))
	if len(encoded) < 128<<10 {
		t.Fatal("fixture no longer exercises an oversized request")
	}
	a := requestFor(t, script).Arguments
	zr, err := gzip.NewReader(bytes.NewReader(a.Input))
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	got, err := io.ReadAll(zr)
	if err != nil || string(got) != script {
		t.Fatalf("script changed in transit: %v", err)
	}
	t.Logf("compressed stdin %d bytes", len(a.Input))
}

func TestGuestExecPayloadLimits(t *testing.T) {
	empty, _ := guestExecPayload("")
	script := strings.Repeat("x", guestExecArgLimit-len(empty)-1)
	if a := requestFor(t, script).Arguments; a.Input != nil || a.Arg[1] != script {
		t.Fatal("short command changed")
	}
	if a := requestFor(t, script+"x").Arguments; len(a.Input) == 0 {
		t.Fatal("did not reserve space for terminating NUL")
	}
	noise := make([]byte, 150000)
	rand.New(rand.NewSource(1)).Read(noise)
	if _, err := guestExecPayload(base64.StdEncoding.EncodeToString(noise)); !errors.Is(err, syscall.E2BIG) {
		t.Fatalf("incompressible payload: %v", err)
	}
}

func TestGuestExecCompressedShell(t *testing.T) {
	script := "printf 'started\\n'\n" + strings.Repeat("# filler\n", 20000) + "cat <<'END'\n$literal\nEND\nexit 75\n"
	a := requestFor(t, script).Arguments
	for _, bad := range []bool{false, true} {
		input := a.Input
		wantRC, wantOut := 75, "started\n$literal\n"
		if bad {
			input = input[:len(input)-4]
			wantRC, wantOut = 74, ""
		}
		cmd := exec.Command(a.Path, a.Arg...)
		cmd.Stdin = bytes.NewReader(input)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if bad && stderr.String() != "lightstar-unpack-failed\n" {
			t.Fatalf("unexpected unpack diagnostic: %q", stderr.String())
		}
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != wantRC || string(out) != wantOut {
			t.Fatalf("bad=%t: output %q, err %v", bad, out, err)
		}
	}
}

func TestGuestExecFailures(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	dom := NewDomainFromVir("lab", "", &HyperVisor{})
	for _, tc := range []struct {
		reply string
		want  error
	}{
		{`echo "Command guest-exec has been disabled" >&2; exit 1`, ErrGuestExecDisabled},
		{`echo '{"error":{"class":"CommandDisabled","desc":"disabled by policy"}}'`, ErrGuestExecDisabled},
		{`echo '{"return":{"pid":1}}'`, context.DeadlineExceeded},
		{`echo '{"return":{"pid":1,"exited":true,"exitcode":74,"err-data":"` + base64.StdEncoding.EncodeToString([]byte("lightstar-unpack-failed\n")) + `"}}'`, ErrGuestExecUnpack},
		{`echo "agent disconnected" >&2; exit 1`, nil},
		{`echo "bad JSON"`, nil},
	} {
		if err := os.WriteFile(filepath.Join(dir, "virsh"), []byte("#!/bin/sh\n"+tc.reply+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
		_, _, _, err := dom.GuestExecWait("echo private-marker", time.Millisecond)
		if err == nil || strings.Contains(err.Error(), "private-marker") || (tc.want != nil && !errors.Is(err, tc.want)) || (tc.want == nil && errors.Is(err, ErrGuestExecDisabled)) {
			t.Errorf("%s: got %v, want %v", tc.reply, err, tc.want)
		}
	}
}
