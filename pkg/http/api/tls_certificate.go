package api

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/gorilla/mux"
)

const nodeCertificatePath = "/api/v1/node/certificate"

type certificateInfo struct {
	Subject             string    `json:"subject"`
	Issuer              string    `json:"issuer"`
	Serial              string    `json:"serial"`
	Names               []string  `json:"names"`
	NotBefore           time.Time `json:"notBefore"`
	NotAfter            time.Time `json:"notAfter"`
	Fingerprint         string    `json:"fingerprint"`
	Algorithm           string    `json:"algorithm"`
	Warning             string    `json:"warning,omitempty"`
	RequiresFingerprint bool      `json:"requiresFingerprint,omitempty"`
}

// Only for nodes already registered without CA/hostname verification. The
// administrator supplies the current leaf fingerprint out of band. Check it
// on every handshake, including reconnects between token lookup and PUT.
func pinnedNodeTLS(fingerprint string) (*tls.Config, error) {
	raw, err := hex.DecodeString(strings.ReplaceAll(strings.TrimSpace(fingerprint), ":", ""))
	if err != nil || len(raw) != sha256.Size {
		return nil, errors.New("expected the current certificate's SHA-256 fingerprint")
	}
	want := [sha256.Size]byte(raw)
	return &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true, // Exact leaf authentication in VerifyConnection.
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 || sha256.Sum256(cs.PeerCertificates[0].Raw) != want {
				return errors.New("node certificate fingerprint mismatch")
			}
			return nil
		},
	}, nil
}

func describeCertificate(leaf *x509.Certificate) certificateInfo {
	names := append([]string{}, leaf.DNSNames...)
	for _, ip := range leaf.IPAddresses {
		names = append(names, ip.String())
	}
	return certificateInfo{
		Subject: leaf.Subject.String(), Issuer: leaf.Issuer.String(),
		Serial: leaf.SerialNumber.Text(16), Names: names,
		NotBefore: leaf.NotBefore, NotAfter: leaf.NotAfter,
		Fingerprint: fmt.Sprintf("%X", sha256.Sum256(leaf.Raw)),
		Algorithm:   leaf.PublicKeyAlgorithm.String() + " / " + leaf.SignatureAlgorithm.String(),
	}
}

func probeNodeCertificate(ctx context.Context, u *url.URL, cfg *tls.Config) (certificateInfo, error) {
	port := u.Port()
	if port == "" {
		port = "443"
	}
	ctx, cancel := context.WithTimeout(ctx, clusterReadTimeout)
	defer cancel()
	d := tls.Dialer{Config: cfg}
	conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort(u.Hostname(), port))
	if err != nil {
		return certificateInfo{}, err
	}
	defer conn.Close()
	return describeCertificate(conn.(*tls.Conn).ConnectionState().PeerCertificates[0]), nil
}

// Only GET may display an expired or untrusted certificate from a failed
// handshake. No HTTP request or credentials are sent.
func inspectNodeCertificate(ctx context.Context, u *url.URL, cfg *tls.Config) (certificateInfo, error) {
	info, err := probeNodeCertificate(ctx, u, cfg)
	if err != nil {
		var verification *tls.CertificateVerificationError
		if errors.As(err, &verification) && len(verification.UnverifiedCertificates) > 0 {
			info := describeCertificate(verification.UnverifiedCertificates[0])
			info.Warning = verification.Err.Error()
			return info, nil
		}
	}
	return info, err
}

func (s *CertificateStore) Router(router *mux.Router, manager bool) {
	if manager {
		router.HandleFunc("/api/v1/cluster/certificate", s.handleCertificate).Methods("GET", "POST", "PUT")
		router.HandleFunc("/api/v1/nodes/{node}/certificate", s.handleCertificate).Methods("GET", "POST", "PUT")
	} else {
		router.HandleFunc(nodeCertificatePath, s.handleCertificate).Methods("GET", "PUT")
	}
}

// POST previews a replacement locally. PUT repeats validation before writing.
func (s *CertificateStore) handleCertificate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !nodeScopeAllowed(w, r, service.ScopeAdmin) {
		return
	}
	if r.TLS == nil {
		ErrorJson(w, 403, "https_required", "HTTPS required")
		return
	}
	host := (&url.URL{Host: r.Host}).Hostname()
	var node schema.ClusterNode
	var cfg *tls.Config
	var requireFingerprint bool
	var target *url.URL
	name, remote := GetArg(r, "node")
	if remote {
		if !clusterNodeAllowed(w, r, name) {
			return
		}
		var targetErr *clusterTargetError
		node, targetErr = remoteTargetNode(name, r.Method)
		if targetErr != nil {
			ErrorJson(w, targetErr.status, targetErr.code, targetErr.message)
			return
		}
		u, err := url.Parse(node.URL)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
			ErrorJson(w, 422, "https_required", "node requires HTTPS")
			return
		}
		host = u.Hostname()
		target = u
		clusterTLS.RLock()
		ca := clusterTLS.caFile
		requireFingerprint = clusterTLS.insecure || node.Insecure
		clusterTLS.RUnlock()
		cfg, err = buildClusterTLSConfig(ca, false)
		if err != nil {
			ErrorJson(w, 422, "invalid_ca", "cannot load cluster CA")
			return
		}
		if r.Method == "GET" {
			info, err := inspectNodeCertificate(r.Context(), u, cfg)
			if err != nil {
				ErrorJson(w, 502, "tls_probe_failed", "node TLS handshake failed")
				return
			}
			info.RequiresFingerprint = requireFingerprint
			ResponseJson(w, info)
			return
		}
		if err := requireNodeToken(node); err != nil {
			ErrorJson(w, 409, "node_auth", err.Error())
			return
		}
	}
	if r.Method == "GET" {
		leaf := s.current.Load().Leaf
		info := describeCertificate(leaf)
		if err := leaf.VerifyHostname(host); err != nil {
			info.Warning = err.Error()
		}
		ResponseJson(w, info)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 128<<10)
	var request struct {
		certificateInput
		CurrentFingerprint string `json:"currentFingerprint"`
	}
	if err := GetData(r, &request); err != nil || host == "" {
		ErrorJson(w, 400, "invalid_body", "expected a PEM certificate and key (128 KiB maximum)")
		return
	}
	in := request.certificateInput
	if requireFingerprint && request.CurrentFingerprint == "" {
		ErrorJson(w, 409, "insecure_node", "provide the current node certificate SHA-256 fingerprint from a trusted source")
		return
	}
	pair, err := in.parse()
	if err == nil {
		err = validateServerPair(pair, host, time.Now())
	}
	if err == nil && remote && (!requireFingerprint || cfg.RootCAs != nil) {
		chain := x509.NewCertPool()
		for _, der := range pair.Certificate[1:] {
			cert, _ := x509.ParseCertificate(der)
			chain.AddCert(cert)
		}
		_, err = pair.Leaf.Verify(x509.VerifyOptions{DNSName: host, Roots: cfg.RootCAs, Intermediates: chain})
	}
	if err != nil {
		ErrorJson(w, 422, "invalid_certificate", err.Error())
		return
	}
	info := describeCertificate(pair.Leaf)
	if requireFingerprint {
		cfg, err = pinnedNodeTLS(request.CurrentFingerprint)
		if err != nil {
			ErrorJson(w, 422, "invalid_fingerprint", err.Error())
			return
		}
		if r.Method == "POST" {
			if _, err := probeNodeCertificate(r.Context(), target, cfg); err != nil {
				ErrorJson(w, 409, "node_identity_unverified", "cannot verify the current node certificate fingerprint")
				return
			}
		}
	}
	if r.Method == "POST" {
		ResponseJson(w, info)
		return
	}
	if remote {
		// Never send private material over an insecure federation connection,
		// including an existing connection from the shared client pool.
		client := &http.Client{Transport: clusterTransport(cfg, clusterWriteTimeout), CheckRedirect: rejectNodeRedirect}
		defer client.CloseIdleConnections()
		payload, err := json.Marshal(in)
		if err != nil {
			ErrorJson(w, 400, "invalid_body", "invalid certificate input")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), clusterWriteTimeout)
		defer cancel()
		if err := verifyNodeAdmin(ctx, node, client); err != nil {
			ErrorJson(w, 502, "node_identity_unverified", "check node TLS trust, current fingerprint and admin token")
			return
		}
		raw, err := sendNodeRequest(ctx, node, client, http.MethodPut, nodeCertificatePath, payload)
		var installed certificateInfo
		if err == nil {
			err = json.Unmarshal(raw, &installed)
		}
		if err != nil || installed.Fingerprint != info.Fingerprint {
			ErrorJson(w, 502, "certificate_install_failed", "check node TLS trust, admin token and certificate update support")
			return
		}
	} else if err := s.install(in, pair); err != nil {
		ErrorJson(w, 500, "certificate_save_failed", "cannot persist certificate in configuration directory")
		return
	}
	ResponseJson(w, info)
}
