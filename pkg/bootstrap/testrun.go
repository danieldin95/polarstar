package bootstrap

import (
	"encoding/base64"
	"errors"
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"
)

const runRoot = "/var/lib/lightstar-runs"
const shortRunRoot = "/opt/psr"
const ChunkBytes = 128 << 10
const MaxLogBytes = 64 << 20

var loginName = regexp.MustCompile("^[a-zA-Z_][a-zA-Z0-9_-]*$")
var runID = regexp.MustCompile("^[a-f0-9]{32}$")
var gitSHA = regexp.MustCompile("^([a-f0-9]{40}|[a-f0-9]{64})$")

// The parent acknowledges only after acquiring the lock. Its detached child
// holds the descriptor until the runner and its EXIT hooks have finished.
const lockCommand = "set -e\ncommand -v flock >/dev/null || exit 69\nexec 9>/run/lightstar-rerun.lock\nflock -n 9 || exit 75\n"

// Call only after validating the full run ID.
func shortRunDir(id string) string {
	return path.Join(shortRunRoot, id[:24])
}

func LockedRerun(command string) string {
	return lockCommand + "(/bin/bash -e 9>&- <<'LIGHTSTAR_RETRY_BODY'\n" + command + "\nLIGHTSTAR_RETRY_BODY\n) </dev/null >/dev/null 2>&1 &\n"
}

// TestCommand stages credentials only inside a new root-owned directory. The
// guest login can write work/ and three files but cannot replace their names.
func TestCommand(cfg Config, id string) (string, error) {
	if !runID.MatchString(id) || !loginName.MatchString(cfg.User) {
		return "", errors.New("invalid run identity")
	}
	if strings.TrimSpace(cfg.PostCreate) != "" {
		return "", errors.New("scheduled tests require the default automation runner")
	}
	// Build tools resolve the physical cwd before creating Unix sockets.
	// Keep the full ID as the stable alias for SSH and log readers.  The
	// exclusive mkdir below rejects prefix collisions before staging files.
	dir := shortRunDir(id)
	cfg.runDir = dir
	cfg.RepoPath = dir + "/work/project"
	cfg.LogPath = dir + "/bootstrap.log"
	if cfg.Auto != nil {
		auto := *cfg.Auto
		auto.Path = dir + "/work/automation"
		cfg.Auto = &auto
	}
	body, err := RerunCommand(cfg)
	if err != nil {
		return "", err
	}
	return lockCommand + fmt.Sprintf(`umask 077
install -d -m 0711 %[1]s
install -d -m 0711 %[2]s
cd %[1]s
if [ -d %[3]s ]; then exit 0; fi
find %[2]s -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '%[2]s/[a-f0-9]{24}' -mtime +2 -exec rm -rf -- {} +
find . -mindepth 1 -maxdepth 1 -regextype posix-extended -regex './[a-f0-9]{32}' \( -type d -mtime +2 -o -xtype l \) -exec rm -rf -- {} +
mkdir -m 0711 %[4]s
ln -s %[4]s %[3]s
cd %[4]s
touch bootstrap.log star-auto.log case.rc ai-report.md
chown %[5]s star-auto.log case.rc ai-report.md
chgrp %[5]s bootstrap.log
chmod 0640 bootstrap.log
(
  rc=0
  timeout -k 30s 12h /bin/bash -e 9>&- <<'LIGHTSTAR_RUN_BODY' || rc=$?
%[6]s
LIGHTSTAR_RUN_BODY
  rm -f -- deploy_key auto_deploy_key codex_auth.json codex_config.toml codex_models.json
  # The runner can exit successfully even when a case failed.
  if [ "$rc" -eq 0 ] && [ -s clone.sha ] && [ "$(head -c 80 case.rc)" = 0 ]; then
    rm -rf -- work
  fi
  printf '%%s\n' "$rc" > exit.tmp
  mv exit.tmp exit.rc
) </dev/null >>bootstrap.log 2>&1 &
`, runRoot, shortRunRoot, id, dir, cfg.User, body), nil
}

// Chunk is a consistent prefix of the run files. The exit marker is read before
// the files so a final short read cannot miss output produced during polling.
type Chunk struct {
	Exit         *int   `json:"exit,omitempty"`
	Case         *int   `json:"case,omitempty"`
	Stage        string `json:"stage,omitempty"`
	Project      string `json:"project,omitempty"`
	Auto         string `json:"auto,omitempty"`
	Bootstrap    []byte `json:"bootstrap"`
	Automation   []byte `json:"automation"`
	Report       []byte `json:"report,omitempty"`
	Truncated    bool   `json:"truncated,omitempty"`
	ShortWorkDir bool   `json:"shortWorkDir,omitempty"`
}

func ReadCommand(id string, boot, auto, report int64) (string, error) {
	if !runID.MatchString(id) || boot < 0 || auto < 0 || boot > MaxLogBytes || auto > MaxLogBytes || report < 0 || report > MaxLogBytes {
		return "", errors.New("invalid run offset")
	}
	return fmt.Sprintf(`set -eu
cd %s/%s || exit 44
for f in exit.rc case.rc stage clone.sha clone-auto.sha; do
 if [ -f "$f" ] && [ ! -L "$f" ]; then head -c 80 "$f" | tr -d '\n'; fi
 echo
done
truncated=0
chunk() {
 [ -f "$1" ] && [ ! -L "$1" ] || exit 45
 size=$(wc -c < "$1")
 [ "$size" -ge "$2" ] || exit 45
 if [ "$size" -gt %d ]; then truncated=1; size=%d; fi
 count=$((size - $2))
 if [ "$count" -gt %d ]; then count=%d; fi
 if [ "$count" -gt 0 ]; then
   tail -c "+$(($2 + 1))" "$1" | head -c "$count" | base64 | tr -d '\n'
 fi
 echo
}
chunk bootstrap.log %d
chunk star-auto.log %d
# The report may be rewritten during review. Publish only the final version.
if [ -f exit.rc ] && [ -f ai-report.md ]; then chunk ai-report.md %d; else echo; fi
echo "$truncated"
# Check the actual directory, including runs started before a node upgrade.
if [ . -ef %s ]; then echo short; fi`, runRoot, id, MaxLogBytes, MaxLogBytes, ChunkBytes, ChunkBytes, boot, auto, report, shortRunDir(id)), nil
}

func ParseChunk(out string) (Chunk, error) {
	out, short := strings.CutSuffix(out, "short\n")
	f := strings.Split(out, "\n")
	bad := errors.New("invalid run data")
	if len(f) != 10 || f[9] != "" || (f[8] != "0" && f[8] != "1") {
		return Chunk{}, bad
	}
	c := Chunk{ShortWorkDir: short, Truncated: f[8] == "1", Stage: f[2], Project: f[3], Auto: f[4]}
	switch c.Stage {
	case "", "clone", "clone-auto", "post-create":
	default:
		return Chunk{}, bad
	}
	for _, sha := range []string{c.Project, c.Auto} {
		if sha != "" && !gitSHA.MatchString(sha) {
			return Chunk{}, bad
		}
	}
	for i, dest := range []**int{&c.Exit, &c.Case} {
		if f[i] == "" {
			continue
		}
		rc, err := strconv.Atoi(f[i])
		if err != nil || rc < 0 || rc > 255 {
			return Chunk{}, bad
		}
		*dest = &rc
	}
	for i, dest := range []*[]byte{&c.Bootstrap, &c.Automation, &c.Report} {
		data, err := base64.StdEncoding.DecodeString(f[5+i])
		if err != nil || len(data) > ChunkBytes {
			return Chunk{}, bad
		}
		*dest = data
	}
	return c, nil
}
