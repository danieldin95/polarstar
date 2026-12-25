package bootstrap

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestScheduledSocketPaths(t *testing.T) {
	const id = "0123456789abcdef0123456789abcdef"
	cmd, err := TestCommand(Config{User: "tester", RepoURL: "file:///repo"}, id)
	if err != nil {
		t.Fatal(err)
	}
	project := "/opt/psr/" + id[:24] + "/work/project"
	if !strings.Contains(cmd, project) {
		t.Fatalf("missing short checkout %s", project)
	}
	for _, want := range []string{"runner.v2", "runner.pid", "signal_exit 143", "setsid /bin/bash runner.sh"} {
		if !strings.Contains(cmd, want) {
			t.Fatalf("detached runner missing %q", want)
		}
	}
	for _, socket := range []string{
		"013/reject.sock", "015/workaround.sock",
		"017/dpdkvhostclient0", "019/dpdkvhostuser0",
	} {
		p := project + "/tests/system-dpdk-testsuite.dir/" + socket
		if len(p) >= 108 { // Linux sockaddr_un.sun_path includes the NUL.
			t.Errorf("socket path too long (%d bytes): %s", len(p), p)
		}
	}
}

func TestFreshTestCommand(t *testing.T) {
	// Use real local clones and the actual post-create runner. Replace privileged
	// guest setup and paths, so this test also works without libvirt or root.
	dir := t.TempDir()
	project, auto, bin := dir+"/app", dir+"/auto", dir+"/bin"
	for _, d := range []string{project, auto, bin} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	write := func(name, data string) {
		t.Helper()
		if err := os.WriteFile(name, []byte(data), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for name, script := range map[string]string{
		"timeout": `if [ "$1" = "-k" ]; then shift 2; fi
shift; exec "$@"`,
		"install": `while [ "$#" -gt 1 ]; do shift; done; mkdir -p "$1"`,
		"chgrp":   "exit 0", "flock": "exit 0", "chown": "exit 0",
		"su": `while [ "$#" -gt 1 ]; do shift; done; exec /bin/bash -c "$1"`,
	} {
		write(bin+"/"+name, "#!/bin/sh\n"+script+"\n")
	}
	// The guest uses GNU find.  Exercise retention when available.
	findVersion, _ := exec.Command("find", "--version").Output()
	gnuFind := strings.Contains(string(findVersion), "GNU findutils")
	if !gnuFind {
		write(bin+"/find", "#!/bin/sh\nexit 0\n")
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("HOME", dir)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	git := func(repo string, args ...string) string {
		t.Helper()
		c := exec.Command("git", args...)
		c.Dir = repo
		data, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %s", err, data)
		}
		return strings.TrimSpace(string(data))
	}
	for _, repo := range []string{project, auto} {
		git(repo, "init", "-q", "-b", "main")
	}
	cfg := Config{User: "tester", RepoURL: "file://" + project, Ref: "main", RepoPath: dir + "/user-checkout",
		Auto: &AutoRepo{URL: "file://" + auto, Ref: "main", Path: dir + "/user-auto"}}
	if err := os.Mkdir(project+"/.star", 0700); err != nil {
		t.Fatal(err)
	}
	write(project+"/.star/ai-report.md", "stale checkout report")
	for n := 1; n <= 5; n++ {
		t.Setenv("LIGHTSTAR_ANALYZE", "1")
		switch n {
		case 1:
			write(bin+"/codex", "#!/bin/sh\ncat >/dev/null\necho '# AGREE' >.star/ai-report.md\n")
		case 2:
			write(bin+"/codex", "#!/bin/sh\ncat >/dev/null\necho '401 Unauthorized' >&2\nexit 1\n")
		case 3:
			t.Setenv("LIGHTSTAR_ANALYZE", "0")
		case 4:
			write(auto+"/10-prepare.sh", "exit 9\n")
		case 5:
			t.Setenv("LIGHTSTAR_ANALYZE", "0")
			write(auto+"/10-prepare.sh", "exit 0\n")
		}
		write(project+"/version", fmt.Sprintf("project-%d\n", n))
		if n == 5 {
			write(auto+"/30-case.sh", "sleep 30\n")
		} else {
			write(auto+"/30-case.sh", fmt.Sprintf("cat version; echo script-%d; exit %d\n", n, 7*(n-1)))
		}
		for _, repo := range []string{project, auto} {
			git(repo, "add", ".")
			git(repo, "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "fixture")
		}
		id := fmt.Sprintf("%024x%08x", n, n)
		cmd, err := TestCommand(cfg, id)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(cmd, cfg.RepoPath) || strings.Contains(cmd, cfg.Auto.Path) || strings.Contains(cmd, "reusing the existing") {
			t.Fatal("existing checkout referenced")
		}
		cmd = strings.NewReplacer(runRoot, dir+"/runs", shortRunRoot, dir+"/psr",
			"/home/tester", dir+"/home", "/run/lightstar-rerun.lock", dir+"/lock").Replace(cmd)
		proc := exec.Command("/bin/sh", "-c", cmd)
		proc.Dir = dir
		if out, err := proc.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		work := filepath.Join(dir, "runs", id)
		target, err := os.Readlink(work)
		if err != nil || target != dir+"/psr/"+id[:24] {
			t.Fatalf("run alias %s -> %s: %v", work, target, err)
		}
		read := func(name string) string {
			data, _ := os.ReadFile(filepath.Join(work, name))
			return strings.TrimSpace(string(data))
		}
		if n == 5 {
			until := time.Now().Add(10 * time.Second)
			for (read("runner.pid") == "" || read("env") == "") && time.Now().Before(until) {
				time.Sleep(20 * time.Millisecond)
			}
			fields := strings.Fields(read("runner.pid"))
			if len(fields) == 0 {
				t.Fatal("runner PID was not published")
			}
			pid, err := strconv.Atoi(fields[0])
			if err != nil {
				t.Fatal(err)
			}
			if err := syscall.Kill(pid, syscall.SIGTERM); err != nil {
				t.Fatal(err)
			}
		}
		until := time.Now().Add(10 * time.Second)
		for (read("exit.rc") == "" || read("runner.pid") != "") && time.Now().Before(until) {
			time.Sleep(20 * time.Millisecond)
		}
		if !strings.Contains(read("env"), "BOOT_REPO="+target+"/work/project\n") ||
			!strings.Contains(read("env"), "BOOT_AUTO="+target+"/work/automation\n") {
			t.Fatalf("runner used a long path: %s", read("env"))
		}
		if n == 1 {
			if out, err := exec.Command("/bin/sh", "-c", cmd).CombinedOutput(); err != nil {
				t.Fatalf("duplicate dispatch: %v: %s", err, out)
			}
			otherID := id[:24] + "ffffffff"
			collision := strings.ReplaceAll(cmd, id, otherID)
			if err := exec.Command("/bin/sh", "-c", collision).Run(); err == nil {
				t.Fatal("different full ID reused a checkout with the same prefix")
			}
			if _, err := os.Lstat(filepath.Join(dir, "runs", otherID)); !os.IsNotExist(err) {
				t.Fatal("prefix collision exposed another run's files")
			}
			if gnuFind {
				old := time.Now().Add(-4 * 24 * time.Hour)
				if err := os.Chtimes(target, old, old); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := os.Stat(work + "/work"); !os.IsNotExist(err) {
				t.Fatal("successful run retained its temporary checkout")
			}
		} else if n < 5 && (read("work/project/version") != fmt.Sprintf("project-%d", n) ||
			!strings.Contains(read("work/automation/30-case.sh"), fmt.Sprintf("script-%d", n))) {
			t.Fatalf("run %d lost its failed checkout: %s", n, read("bootstrap.log"))
		}
		if n == 2 && gnuFind {
			first := filepath.Join(dir, "runs", fmt.Sprintf("%024x%08x", 1, 1))
			if _, err := os.Lstat(first); !os.IsNotExist(err) {
				t.Fatal("expired run or its alias was retained")
			}
		}
		if n == 4 {
			if read("exit.rc") != "9" || read("case.rc") != "" {
				t.Fatalf("unexpected prepare failure result: %s", read("bootstrap.log"))
			}
			continue
		}
		if n == 5 {
			if read("exit.rc") != "143" || read("case.rc") != "" || read("runner.pid") != "" {
				t.Fatalf("terminated runner did not finalize: exit=%q case=%q pid=%q log=%s",
					read("exit.rc"), read("case.rc"), read("runner.pid"), read("bootstrap.log"))
			}
			continue
		}
		if read("exit.rc") != "0" || read("case.rc") != fmt.Sprint(7*(n-1)) || read("clone.sha") != git(project, "rev-parse", "HEAD") ||
			read("clone-auto.sha") != git(auto, "rev-parse", "HEAD") || !strings.Contains(read("star-auto.log"), fmt.Sprintf("project-%d\nscript-%d", n, n)) {
			t.Fatalf("run %d failed: %s\n%s", n, read("bootstrap.log"), read("star-auto.log"))
		}
		readCmd, err := ReadCommand(id, 0, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command("/bin/sh", "-c", strings.NewReplacer(runRoot, dir+"/runs", shortRunRoot, dir+"/psr").Replace(readCmd)).Output()
		if err != nil {
			t.Fatal(err)
		}
		chunk, err := ParseChunk(string(out))
		if err != nil || !chunk.ShortWorkDir || chunk.Runner != "exited" || chunk.Case == nil || *chunk.Case != 7*(n-1) || chunk.Exit == nil || *chunk.Exit != 0 || chunk.Truncated || strings.TrimSpace(string(chunk.Automation)) != read("star-auto.log") {
			t.Fatal("guest log chunk", err, string(out))
		}
		report := string(chunk.Report)
		if strings.Contains(report, "stale checkout") || n == 1 && report != "# AGREE\n" ||
			n == 2 && !strings.Contains(report, "UNCONFIRMED") || n == 3 && report != "" {
			t.Fatalf("run %d report = %q, bootstrap log = %s", n, report, read("bootstrap.log"))
		}
	}
}

func TestRunLogProtocol(t *testing.T) {
	if _, err := ReadCommand("../id", 0, 0, 0); err == nil {
		t.Fatal("invalid ID accepted")
	}
	if _, err := ReadCommand(strings.Repeat("a", 32), -1, 0, 0); err == nil {
		t.Fatal("invalid offset accepted")
	}
	c, err := ParseChunk("\n\nclone\n\n\nunknown\nYWJj\n\n\n0\n")
	if err != nil || c.Exit != nil || c.Case != nil || c.Runner != "unknown" || string(c.Bootstrap) != "abc" {
		t.Fatal(c, err)
	}
	if _, err := ParseChunk("0\n0\npost-create\n\n\nYWJj\n"); err == nil {
		t.Fatal("partial data accepted")
	}
}

func TestRunLogRunnerState(t *testing.T) {
	root := t.TempDir()
	id := strings.Repeat("c", 32)
	dir := filepath.Join(root, id)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	pidLine := fmt.Sprintf("%d ", os.Getpid())
	if boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id"); err == nil {
		if raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", os.Getpid())); err == nil {
			fields := strings.Fields(string(raw))
			if len(fields) > 21 {
				pidLine = fmt.Sprintf("%d %s %s", os.Getpid(), strings.TrimSpace(string(boot)), fields[21])
			}
		}
	}
	for name, content := range map[string]string{
		"bootstrap.log": "", "star-auto.log": "", "runner.v2": "2\n",
		"runner.pid": pidLine + "\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	read := func() Chunk {
		t.Helper()
		cmd, err := ReadCommand(id, 0, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command("/bin/sh", "-c", strings.ReplaceAll(cmd, runRoot, root)).Output()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		chunk, err := ParseChunk(string(out))
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return chunk
	}
	if got := read().Runner; got != "running" {
		t.Fatalf("live runner = %q", got)
	}
	if err := os.WriteFile(dir+"/runner.pid", []byte("99999999 \n"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := read().Runner; got != "exited" {
		t.Fatalf("dead runner = %q", got)
	}
	if err := os.Remove(dir + "/runner.v2"); err != nil {
		t.Fatal(err)
	}
	if got := read().Runner; got != "unknown" {
		t.Fatalf("legacy runner = %q", got)
	}
}

func TestRunLogOffsetsAndLimit(t *testing.T) {
	root := t.TempDir()
	id := strings.Repeat("4", 32)
	dir := filepath.Join(root, id)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{"bootstrap.log": "boot", "star-auto.log": "line1\nline2\n", "exit.rc": "0", "case.rc": "17"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Truncate(dir+"/bootstrap.log", MaxLogBytes+1024); err != nil {
		t.Fatal(err)
	}
	fetch := func(offset int64) Chunk {
		cmd, err := ReadCommand(id, offset, 6, 0)
		if err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command("/bin/sh", "-c", strings.ReplaceAll(cmd, runRoot, root)).Output()
		if err != nil {
			t.Fatal(err)
		}
		part, err := ParseChunk(string(out))
		if err != nil {
			t.Fatal(err)
		}
		return part
	}
	partial := fetch(MaxLogBytes - 100)
	if !partial.Truncated || partial.ShortWorkDir || len(partial.Bootstrap) != 100 || string(partial.Automation) != "line2\n" || partial.Case == nil || *partial.Case != 17 {
		t.Fatal(partial)
	}
	if c := fetch(MaxLogBytes); len(c.Bootstrap) != 0 || !c.Truncated || c.Exit == nil {
		t.Fatal(c)
	}
}

func TestAIReportPublishedAfterExit(t *testing.T) {
	root := t.TempDir()
	id := strings.Repeat("b", 32)
	dir := filepath.Join(root, id)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	report := strings.Repeat("r", ChunkBytes) + "\n报告结论\n"
	for name, content := range map[string]string{"bootstrap.log": "", "star-auto.log": "", "ai-report.md": report} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	read := func(offset int64) Chunk {
		t.Helper()
		cmd, err := ReadCommand(id, 0, 0, offset)
		if err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command("/bin/sh", "-c", strings.ReplaceAll(cmd, runRoot, root)).Output()
		if err != nil {
			t.Fatal(err)
		}
		c, err := ParseChunk(string(out))
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	if c := read(0); len(c.Report) != 0 {
		t.Fatal("exposed report before review finished")
	}
	if err := os.WriteFile(filepath.Join(dir, "exit.rc"), []byte("0"), 0600); err != nil {
		t.Fatal(err)
	}
	first, second := read(0), read(ChunkBytes)
	if len(first.Report) != ChunkBytes || string(first.Report)+string(second.Report) != report {
		t.Fatal("report was truncated or duplicated")
	}
}
