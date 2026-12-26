package compute

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"syscall"
	"time"

	"github.com/danieldin95/lightstar/pkg/libstar"
)

// ParseAgentIPs extracts IPv4 addresses from `virsh domifaddr --source agent`
// output. The table has one interface address per line:
//
//	eth0   52:54:00:aa:bb:cc   ipv4   10.0.0.12/24
func ParseAgentIPs(out string) []string {
	ips := make([]string, 0, 2)
	seen := make(map[string]struct{}, 2)
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 || fields[2] != "ipv4" {
			continue
		}
		addr := strings.Split(fields[3], "/")[0]
		if addr == "" || addr == "127.0.0.1" || strings.HasPrefix(addr, "169.254.") {
			continue
		}
		if _, ok := seen[addr]; ok {
			continue
		}
		seen[addr] = struct{}{}
		ips = append(ips, addr)
	}
	return ips
}

// GetAgentIP asks qemu-guest-agent for the first IPv4 address.
func (d *Domain) GetAgentIP() (string, error) {
	out, err := d.run("domifaddr", d.domainRef(), "--source", "agent")
	if err != nil {
		return "", err
	}
	ips := ParseAgentIPs(out)
	if len(ips) == 0 {
		return "", libstar.NewErr("guest agent reported no IPv4 address")
	}
	return ips[0], nil
}

// GuestPing verifies that qemu-guest-agent answers inside the guest.
func (d *Domain) GuestPing() error {
	out, err := d.run("qemu-agent-command", d.domainRef(), `{"execute":"guest-ping"}`)
	if err != nil {
		return err
	}
	if strings.Contains(out, `"error"`) {
		return libstar.NewErr("guest agent error: %s", strings.TrimSpace(out))
	}
	return nil
}

// Linux with 4 KiB pages limits a single argv entry to 128 KiB including
// its terminating NUL. virsh receives the entire JSON request as one entry.
const guestExecArgLimit = 128 << 10

// Verify the complete gzip stream before executing anything. The trailing
// dot preserves final newlines across command substitution. Feeding sh over
// stdin avoids imposing the same argv limit again in the guest.
const unpackGuestScript = `script=$(gzip -dc 2>/dev/null && printf .) || {
    echo lightstar-unpack-failed >&2
    exit 74
}
printf '%s' "${script%.}" | /bin/sh -s`

func guestExecPayload(command string) ([]byte, error) {
	args := map[string]any{
		"path": "/bin/sh", "arg": []string{"-c", command}, "capture-output": true,
	}
	request := map[string]any{"execute": "guest-exec", "arguments": args}
	payload, err := json.Marshal(request)
	if err != nil || len(payload) < guestExecArgLimit {
		return payload, err
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := io.WriteString(zw, command); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	args["arg"] = []string{"-c", unpackGuestScript}
	args["input-data"] = buf.Bytes() // json.Marshal base64-encodes the QGA stdin bytes.
	payload, err = json.Marshal(request)
	if len(payload) >= guestExecArgLimit {
		return nil, syscall.E2BIG
	}
	return payload, err
}

var (
	ErrGuestExecDisabled = errors.New("guest-exec is disabled")
	ErrGuestExecUnpack   = errors.New("guest could not unpack the script")
)

// virsh can report QGA failures either as process errors or in a JSON reply.
func guestExecError(err error) error {
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "argument list too long"):
		return syscall.E2BIG
	case strings.Contains(msg, "timed out"), strings.Contains(msg, "timeout expired"):
		return context.DeadlineExceeded
	case strings.Contains(msg, "guest-exec") && strings.Contains(msg, "disabled"):
		return ErrGuestExecDisabled
	}
	return err
}

// GuestExec asks qemu-guest-agent to run a shell command as root and returns
// the guest-exec status payload. The command runs asynchronously; callers use
// the returned pid with the agent's guest-exec-status to collect its output.
func (d *Domain) GuestExec(command string) (string, error) {
	out, _, err := d.startGuestExec(command)
	return out, err
}

func (d *Domain) startGuestExec(command string) (string, int, error) {
	payload, err := guestExecPayload(command)
	if err != nil {
		return "", 0, err
	}
	out, err := d.run("qemu-agent-command", d.domainRef(), string(payload))
	if err != nil {
		return "", 0, guestExecError(err)
	}
	var reply guestExecReply
	if err := json.Unmarshal([]byte(out), &reply); err != nil {
		return "", 0, fmt.Errorf("guest-exec reply: %w", err)
	}
	if err := reply.err(); err != nil {
		return "", 0, err
	}
	if reply.Return.Pid <= 0 {
		return "", 0, libstar.NewErr("guest-exec returned no pid")
	}
	return out, reply.Return.Pid, nil
}

type guestExecReply struct {
	Return struct {
		Pid      int    `json:"pid"`
		Exited   bool   `json:"exited"`
		ExitCode int    `json:"exitcode"`
		OutData  string `json:"out-data"`
		ErrData  string `json:"err-data"`
	} `json:"return"`
	Error *struct {
		Class string `json:"class"`
		Desc  string `json:"desc"`
	} `json:"error"`
}

func (r guestExecReply) err() error {
	if r.Error != nil {
		if r.Error.Class == "CommandDisabled" {
			return ErrGuestExecDisabled
		}
		return guestExecError(libstar.NewErr("guest agent error: %s", r.Error.Desc))
	}
	return nil
}

// GuestExecWait runs a shell command through qemu-guest-agent and waits for it
// to exit, returning its captured stdout, stderr and exit code. guest-exec is
// disabled on some guest images; callers should treat the error as optional.
func (d *Domain) GuestExecWait(command string, timeout time.Duration) (stdout, stderr string, exitCode int, err error) {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	_, pid, err := d.startGuestExec(command)
	if err != nil {
		return "", "", 0, err
	}
	deadline := time.Now().Add(timeout)
	for {
		time.Sleep(25 * time.Millisecond)
		statusPayload, _ := json.Marshal(map[string]interface{}{
			"execute":   "guest-exec-status",
			"arguments": map[string]interface{}{"pid": pid},
		})
		statusOut, err := d.run("qemu-agent-command", d.domainRef(), string(statusPayload))
		if err != nil {
			return "", "", 0, guestExecError(err)
		}
		status := guestExecReply{}
		if err := json.Unmarshal([]byte(statusOut), &status); err != nil {
			return "", "", 0, libstar.NewErr("guest-exec-status reply: %v", err)
		}
		if err := status.err(); err != nil {
			return "", "", 0, err
		}
		if status.Return.Exited {
			rawOut, decodeErr := base64.StdEncoding.DecodeString(status.Return.OutData)
			if decodeErr != nil {
				return "", "", 0, libstar.NewErr("guest-exec stdout: %v", decodeErr)
			}
			rawErr, decodeErr := base64.StdEncoding.DecodeString(status.Return.ErrData)
			if decodeErr != nil {
				return "", "", 0, libstar.NewErr("guest-exec stderr: %v", decodeErr)
			}
			// Preserve exit 74 from ordinary scripts unless our wrapper reported it.
			if status.Return.ExitCode == 74 && string(rawErr) == "lightstar-unpack-failed\n" {
				return "", "", 0, ErrGuestExecUnpack
			}
			return string(rawOut), string(rawErr), status.Return.ExitCode, nil
		}
		if time.Now().After(deadline) {
			return "", "", 0, fmt.Errorf("guest-exec timed out after %s: %w", timeout, context.DeadlineExceeded)
		}
	}
}
