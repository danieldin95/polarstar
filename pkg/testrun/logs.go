package testrun

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	Bootstrap  = "bootstrap.log"
	Automation = "star-auto.log"
	Report     = "ai-report.md"
)

type File struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

func (s *Store) logPath(id, name string) (string, error) {
	if !validID.MatchString(id) || name != Bootstrap && name != Automation && name != Report {
		return "", errors.New("invalid run log")
	}
	return filepath.Join(s.root, id, name), nil
}

// Only sealed and filtered logs are ever served. The private spool length
// doubles as a restart-safe cursor for each guest file.
func (s *Store) Offset(id, name string) (int64, error) {
	p, err := s.logPath(id, name)
	if err != nil {
		return 0, err
	}
	info, err := os.Stat(p + ".part")
	if os.IsNotExist(err) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

func (s *Store) Append(id, name string, data []byte) error {
	if len(data) == 0 {
		return nil
	}
	p, err := s.logPath(id, name)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return err
	}
	f, err := os.OpenFile(p+".part", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err = f.Write(data); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

var sensitive = regexp.MustCompile(`(?i)(authorization\s*[:=]|bearer\s+|(?:password|passwd|token|api[_-]?key|secret)\b["']?\s*[:=]|https?://[^/\s]+@|\blst_[a-zA-Z0-9_-]+|\bsk-[a-zA-Z0-9_-]{12,})`)

func redact(w io.Writer, r io.Reader) error {
	b := bufio.NewReaderSize(r, 256<<10)
	pem := false
	for {
		line, err := b.ReadSlice('\n')
		if len(line) > 0 {
			text := string(line)
			if strings.Contains(text, "-----BEGIN ") && strings.Contains(text, "PRIVATE KEY-----") {
				pem = true
			}
			if err == bufio.ErrBufferFull {
				for err == bufio.ErrBufferFull {
					_, err = b.ReadSlice('\n')
				}
				text = "[long line omitted]\n"
			} else if pem || sensitive.MatchString(text) {
				if strings.Contains(text, "-----END ") && strings.Contains(text, "PRIVATE KEY-----") {
					pem = false
				}
				text = "[redacted]\n"
			}
			if _, e := io.WriteString(w, text); e != nil {
				return e
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func (s *Store) sealFile(r Run, name string) (File, error) {
	p, err := s.logPath(r.ID, name)
	if err != nil {
		return File{}, err
	}
	in, err := os.Open(p + ".part")
	if err != nil && (!os.IsNotExist(err) || name != Bootstrap) {
		return File{}, err
	}
	if in != nil {
		defer in.Close()
	}
	if err = os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return File{}, err
	}
	out, err := os.OpenFile(p+".tmp", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return File{}, err
	}
	defer os.Remove(p + ".tmp")
	hash := sha256.New()
	w := io.MultiWriter(out, hash)
	if name == Bootstrap {
		_, err = fmt.Fprintf(w, "run=%s trigger=%s started=%s project=%s auto=%s\n", r.ID, r.Trigger, r.Started.Format(time.RFC3339), r.Project, r.Auto)
	}
	if err == nil && in != nil {
		err = redact(w, in)
	}
	if err == nil && name == Bootstrap {
		_, err = fmt.Fprintf(w, "\nstate=%s stage=%s reason=%s ended=%s\n", r.State, r.Stage, r.Reason, r.Ended.Format(time.RFC3339))
	}
	info, statErr := out.Stat()
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return File{}, err
	}
	if statErr != nil {
		return File{}, statErr
	}
	if err = os.Rename(p+".tmp", p); err != nil {
		return File{}, err
	}
	return File{Name: name, Size: info.Size(), SHA256: hex.EncodeToString(hash.Sum(nil))}, nil
}

func (s *Store) Finish(r Run, pause bool) error {
	if r.Archive == "" {
		r.Archive = "complete"
	}
	r.Files = nil
	for _, name := range []string{Bootstrap, Automation, Report} {
		f, err := s.sealFile(r, name)
		if os.IsNotExist(err) && (name == Report || name == Automation && r.Case == nil) {
			continue
		}
		if err != nil {
			r.Archive = "partial"
			continue
		}
		r.Files = append(r.Files, f)
	}
	if len(r.Files) == 0 {
		r.Archive = "failed"
	}
	if err := s.Update(r, pause); err != nil {
		return err
	}
	for _, name := range []string{Bootstrap, Automation, Report} {
		p, _ := s.logPath(r.ID, name)
		_ = os.Remove(p + ".part")
	}
	return nil
}

func (s *Store) Log(r Run, name string) (*os.File, error) {
	p, err := s.logPath(r.ID, name)
	if err != nil {
		return nil, err
	}
	for _, f := range r.Files {
		if f.Name == name {
			return os.Open(p)
		}
	}
	return nil, os.ErrNotExist
}

// Prune applies a per-owner budget to the newest 30 days of evidence.
// Summaries remain visible for 90 days. In-flight files never participate.
func (s *Store) Prune(now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows := slices.Collect(maps.Values(s.data.Runs))
	slices.SortFunc(rows, func(a, b Run) int { return b.Ended.Compare(a.Ended) })
	used := map[string]int64{}
	next := index{s.data.Plans, maps.Clone(s.data.Runs)}
	var remove []string
	for _, r := range rows {
		if r.State == "running" {
			continue
		}
		age := now.Sub(r.Ended)
		for _, f := range r.Files {
			used[r.Owner] += f.Size
		}
		if age > 90*24*time.Hour {
			delete(next.Runs, r.ID)
		} else if len(r.Files) > 0 && (age > 30*24*time.Hour || used[r.Owner] > 2<<30) {
			r.Archive, r.Files = "expired", nil
			next.Runs[r.ID] = r
		} else {
			continue
		}
		remove = append(remove, r.ID)
	}
	if len(remove) == 0 {
		return nil
	}
	if err := s.save(next); err != nil {
		return err
	}
	for _, id := range remove {
		if err := os.RemoveAll(filepath.Join(s.root, id)); err != nil {
			return err
		}
	}
	return nil
}
