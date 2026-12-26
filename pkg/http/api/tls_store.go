package api

import (
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/danieldin95/lightstar/pkg/libstar"
)

// CertificateStore belongs to one listener. Readers never wait for disk I/O.
// Dashboard updates use one atomic file in the writable configuration volume,
// leaving the original (often read-only) certificate mount untouched.
type CertificateStore struct {
	crtFile, keyFile, managedFile string
	current                       atomic.Pointer[tls.Certificate]
	mu                            sync.Mutex
	digest                        [32]byte
	managed                       bool
}

type certificateInput struct {
	Certificate string `json:"certificate"`
	Key         string `json:"key"`
}

func (in certificateInput) parse() (*tls.Certificate, error) {
	rest := bytes.TrimSpace([]byte(in.Certificate))
	var leaf *x509.Certificate
	for len(rest) > 0 {
		block, tail := pem.Decode(rest)
		if !bytes.HasPrefix(rest, []byte("-----BEGIN CERTIFICATE-----")) || block == nil || block.Type != "CERTIFICATE" || len(block.Headers) != 0 || bytes.Count(rest[:len(rest)-len(tail)], []byte("-----BEGIN ")) != 1 {
			return nil, errors.New("expected a PEM certificate chain, leaf first")
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, errors.New("invalid X.509 certificate")
		}
		if leaf == nil {
			leaf = cert
		}
		rest = bytes.TrimSpace(tail)
	}
	if leaf == nil {
		return nil, errors.New("missing certificate")
	}
	key := bytes.TrimSpace([]byte(in.Key))
	block, tail := pem.Decode(key)
	if block == nil || bytes.Count(key, []byte("-----BEGIN ")) != 1 || !bytes.HasPrefix(key, []byte("-----BEGIN ")) || len(bytes.TrimSpace(tail)) > 0 || len(block.Headers) > 0 {
		return nil, errors.New("expected one unencrypted PEM private key")
	}
	switch block.Type {
	case "PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY":
	default:
		return nil, errors.New("unsupported private key format")
	}
	pair, err := tls.X509KeyPair([]byte(in.Certificate), key)
	if err != nil {
		return nil, errors.New("invalid private key or certificate/key mismatch")
	}
	pair.Leaf = leaf
	return &pair, nil
}

func validateServerPair(pair *tls.Certificate, host string, now time.Time) error {
	leaf := pair.Leaf
	if leaf.IsCA || (leaf.KeyUsage != 0 && leaf.KeyUsage&x509.KeyUsageDigitalSignature == 0) {
		return errors.New("expected a TLS server certificate with digital signature usage")
	}
	// Validate the supplied chain independently of the manager's trust
	// store. The final issuer may be a private intermediate. For a node,
	// the manager also checks trust against the configured federation CA.
	roots, intermediates := x509.NewCertPool(), x509.NewCertPool()
	last := leaf
	for _, der := range pair.Certificate[1:] {
		issuer, err := x509.ParseCertificate(der)
		if err != nil {
			return err
		}
		if last.Equal(issuer) || !bytes.Equal(last.RawIssuer, issuer.RawSubject) || last.CheckSignatureFrom(issuer) != nil {
			return errors.New("invalid certificate chain or issuer order")
		}
		intermediates.AddCert(issuer)
		last = issuer
	}
	if bytes.Equal(last.RawIssuer, last.RawSubject) {
		if err := last.CheckSignature(last.SignatureAlgorithm, last.RawTBSCertificate, last.Signature); err != nil {
			return errors.New("invalid self-signed certificate signature")
		}
	}
	roots.AddCert(last)
	_, err := leaf.Verify(x509.VerifyOptions{Roots: roots, Intermediates: intermediates, CurrentTime: now, DNSName: host})
	return err
}

func (s *CertificateStore) reload() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var in certificateInput
	data, err := os.ReadFile(s.managedFile)
	managed := err == nil
	if managed {
		if json.Unmarshal(data, &in) != nil {
			return errors.New("invalid managed TLS file")
		}
	} else {
		if !os.IsNotExist(err) || s.managed {
			return err
		}
		crt, err := os.ReadFile(s.crtFile)
		if err != nil {
			return err
		}
		key, err := os.ReadFile(s.keyFile)
		if err != nil {
			return err
		}
		in = certificateInput{string(crt), string(key)}
		data = append(crt, key...)
	}
	digest := sha256.Sum256(data)
	if s.current.Load() != nil && digest == s.digest {
		return nil
	}
	pair, err := in.parse()
	if err != nil {
		return err
	}
	if s.current.Load() != nil {
		if err := validateServerPair(pair, "", time.Now()); err != nil {
			return err
		}
		libstar.Info("Server.TLS reloaded certificate, expires %s", pair.Leaf.NotAfter)
	}
	s.current.Store(pair)
	s.digest = digest
	s.managed = managed
	return nil
}

func (s *CertificateStore) install(in certificateInput, pair *tls.Certificate) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := json.Marshal(in)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(s.managedFile), ".tls-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(f.Name(), s.managedFile); err != nil {
		return err
	}
	s.managed = true
	s.digest = sha256.Sum256(data)
	s.current.Store(pair)
	libstar.Info("Server.TLS installed certificate, expires %s", pair.Leaf.NotAfter)
	return nil
}

// WatchServerCertificate loads the initial pair synchronously. The caller
// stops the watcher when the HTTPS listener exits.
func WatchServerCertificate(server *http.Server, crt, key, dir string, interval time.Duration) (*CertificateStore, func(), error) {
	s := &CertificateStore{crtFile: crt, keyFile: key, managedFile: filepath.Join(dir, "server-tls.json")}
	if err := s.reload(); err != nil {
		return nil, nil, fmt.Errorf("load TLS certificate: %w", err)
	}
	if server.TLSConfig == nil {
		server.TLSConfig = &tls.Config{}
	}
	server.TLSConfig.GetCertificate = func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return s.current.Load(), nil }
	done := make(chan struct{})
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		var last string
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if err := s.reload(); err != nil {
					if err.Error() != last {
						libstar.Warn("Server.TLS keeping previous certificate: %v", err)
						last = err.Error()
					}
				} else {
					last = ""
				}
			}
		}
	}()
	return s, func() { close(done) }, nil
}
