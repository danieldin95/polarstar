package api

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/gorilla/mux"
)

func testServerPair(t *testing.T, serial int64) certificateInput {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{Subject: pkix.Name{CommonName: "localhost"}, SerialNumber: big.NewInt(serial), DNSNames: []string{"localhost"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return certificateInput{string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: raw}))}
}

func testCertificateListener(t *testing.T, dir string, in certificateInput, manager bool) (*CertificateStore, *httptest.Server) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "crt"), []byte(in.Certificate), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "key"), []byte(in.Key), 0600); err != nil {
		t.Fatal(err)
	}
	router := mux.NewRouter()
	router.HandleFunc(nodeTokenSelfPath, func(w http.ResponseWriter, r *http.Request) {
		ResponseJson(w, schema.ListToken{Scopes: []string{"admin"}})
	})
	server := httptest.NewUnstartedServer(router)
	store, stop, err := WatchServerCertificate(server.Config, filepath.Join(dir, "crt"), filepath.Join(dir, "key"), dir, 20*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	store.Router(router, manager)
	// httptest.StartTLS injects its own default certificate. ServeTLS matches
	// production, including handshakes without an SNI extension.
	done := make(chan error, 1)
	go func() { done <- server.Config.ServeTLS(server.Listener, "", "") }()
	t.Cleanup(func() { server.Config.Close(); <-done; stop() })
	server.URL = "https://" + server.Listener.Addr().String()
	return store, server
}

func TestTLSCertificateRotation(t *testing.T) {
	password := v1Fixture(t)
	for _, manager := range []bool{true, false} {
		path := nodeCertificatePath
		if manager {
			path = "/api/v1/cluster/certificate"
		}
		dir := t.TempDir()
		first, next := testServerPair(t, 1), testServerPair(t, 2)
		store, server := testCertificateListener(t, dir, first, manager)
		pool := x509.NewCertPool()
		pool.AppendCertsFromPEM([]byte(first.Certificate + next.Certificate))
		transport := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool}, DisableKeepAlives: true}
		client := http.Client{Transport: transport, Timeout: 3 * time.Second}
		call := func(method string, in certificateInput, code int, serial int64) {
			t.Helper()
			body, _ := json.Marshal(in)
			req, _ := http.NewRequest(method, server.URL+path, bytes.NewReader(body))
			req.SetBasicAuth("admin", password)
			res, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			raw, _ := io.ReadAll(res.Body)
			if res.StatusCode != code || res.TLS.PeerCertificates[0].SerialNumber.Int64() != serial || bytes.Contains(raw, []byte("PRIVATE KEY")) {
				t.Fatalf("%s status=%d serial=%s", path, res.StatusCode, res.TLS.PeerCertificates[0].SerialNumber)
			}
		}
		call("GET", certificateInput{}, 200, 1)
		call("PUT", certificateInput{next.Certificate, first.Key}, 422, 1)
		if manager {
			call("POST", next, 200, 1)
		}
		call("PUT", next, 200, 1)
		call("GET", certificateInput{}, 200, 2)
		meta, err := os.Stat(store.managedFile)
		if err != nil || meta.Mode().Perm() != 0600 {
			t.Fatal("missing or unsafe persisted pair")
		}
		restarted := &CertificateStore{managedFile: store.managedFile}
		if err := restarted.reload(); err != nil || restarted.current.Load().Leaf.SerialNumber.Int64() != 2 {
			t.Fatal("restart lost certificate", err)
		}
	}
}

func TestTLSCertificateFiles(t *testing.T) {
	store, _ := testCertificateListener(t, t.TempDir(), testServerPair(t, 1), true)
	in := testServerPair(t, 2)
	if err := os.WriteFile(store.crtFile, []byte(in.Certificate), 0600); err != nil {
		t.Fatal(err)
	}
	if store.reload() == nil || store.current.Load().Leaf.SerialNumber.Int64() != 1 {
		t.Fatal("partial update replaced live pair")
	}
	if err := os.WriteFile(store.keyFile, []byte(in.Key), 0600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for store.current.Load().Leaf.SerialNumber.Int64() != 2 {
		if time.Now().After(deadline) {
			t.Fatal("file reload timed out")
		}
		time.Sleep(10 * time.Millisecond)
	}
	pair := store.current.Load()
	if validateServerPair(pair, "wrong.example", time.Now()) == nil || validateServerPair(pair, "localhost", time.Now().Add(time.Hour*2)) == nil || validateServerPair(pair, "localhost", time.Now().Add(-time.Hour*2)) == nil {
		t.Fatal("accepted wrong host or invalid dates")
	}
}

func TestTLSCertificateFederation(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	token := createToken(t, v1Router(), password, `{"name":"tls-admin","scopes":["admin"]}`)
	first, next := testServerPair(t, 1), testServerPair(t, 2)
	nodeStore, node := testCertificateListener(t, t.TempDir(), first, false)
	ca := filepath.Join(t.TempDir(), "ca.crt")
	if err := os.WriteFile(ca, []byte(first.Certificate+next.Certificate), 0600); err != nil {
		t.Fatal(err)
	}
	SetClusterTLS(ca, false)
	t.Cleanup(func() { SetClusterTLS("", false) })
	router := mux.NewRouter()
	(&CertificateStore{}).Router(router, true)
	send := func(user, pass, method string, code int) {
		t.Helper()
		body, _ := json.Marshal(next)
		req := httptest.NewRequest(method, "https://localhost/api/v1/nodes/test/certificate", bytes.NewReader(body))
		req.SetBasicAuth(user, pass)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != code || strings.Contains(w.Body.String(), "PRIVATE KEY") {
			t.Fatalf("%s status=%d want=%d", method, w.Code, code)
		}
	}
	registered := schema.ClusterNode{Name: "test", URL: node.URL, Token: token.Token, Insecure: true}
	injectNode(t, cluster, registered)
	send("bob", "bob-secret", "PUT", 403)
	send("admin", password, "GET", 200)
	send("admin", password, "PUT", 409)
	registered.Insecure = false
	injectNode(t, cluster, registered)
	send("admin", password, "POST", 200)
	if nodeStore.current.Load().Leaf.SerialNumber.Int64() != 1 {
		t.Fatal("preview changed certificate")
	}
	send("admin", password, "PUT", 200)
	if nodeStore.current.Load().Leaf.SerialNumber.Int64() != 2 {
		t.Fatal("node did not rotate")
	}
}

func TestTLSCertificatePinnedRotation(t *testing.T) {
	password := v1Fixture(t)
	cluster := clusterApiFixture(t)
	token := createToken(t, v1Router(), password, `{"name":"tls-pin","scopes":["admin"]}`)
	store, node := testCertificateListener(t, t.TempDir(), testServerPair(t, 1), false)
	registered := schema.ClusterNode{Name: "test", URL: node.URL, Token: token.Token, Insecure: true}
	injectNode(t, cluster, registered)
	SetClusterTLS("", false)
	t.Cleanup(func() { SetClusterTLS("", false) })
	router := mux.NewRouter()
	(&CertificateStore{}).Router(router, true)
	next := testServerPair(t, 2)
	call := func(method, pin string, code int) {
		t.Helper()
		body, _ := json.Marshal(map[string]string{
			"certificate": next.Certificate, "key": next.Key, "currentFingerprint": pin,
		})
		req := httptest.NewRequest(method, "https://localhost/api/v1/nodes/test/certificate", bytes.NewReader(body))
		req.SetBasicAuth("admin", password)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != code || strings.Contains(w.Body.String(), "PRIVATE KEY") {
			t.Fatalf("%s status=%d want=%d", method, w.Code, code)
		}
		if method == "GET" && !strings.Contains(w.Body.String(), `"requiresFingerprint":true`) {
			t.Fatal("missing pin requirement")
		}
	}
	pin := describeCertificate(store.current.Load().Leaf).Fingerprint
	call("GET", "", 200)
	call("POST", "", 409)
	call("PUT", "invalid", 422)
	call("POST", strings.Repeat("00", 32), 409)
	call("POST", strings.ToLower(pin[:2]+":"+pin[2:]), 200)
	// Neither token introspection nor the private key may reach another peer.
	unexpected := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("unexpected HTTP request before fingerprint match: %s", r.URL.Path)
		w.WriteHeader(http.StatusForbidden)
	}))
	defer unexpected.Close()
	registered.URL = unexpected.URL
	injectNode(t, cluster, registered)
	call("PUT", pin, 502)
	registered.URL = node.URL
	injectNode(t, cluster, registered)
	// Another operator changes the active certificate after validation.
	other := testServerPair(t, 3)
	pair, err := other.parse()
	if err != nil {
		t.Fatal(err)
	}
	if err := store.install(other, pair); err != nil {
		t.Fatal(err)
	}
	call("PUT", pin, 502)
	if store.current.Load().Leaf.SerialNumber.Int64() != 3 {
		t.Fatal("stale fingerprint allowed replacement")
	}
	pin = describeCertificate(pair.Leaf).Fingerprint
	registered.Insecure = false
	injectNode(t, cluster, registered)
	// A pin cannot override normal CA checks for a verified node.
	call("PUT", pin, 422)
	SetClusterTLS("", true)
	call("GET", "", 200)
	call("PUT", "", 409)
	call("POST", pin, 200)
	call("PUT", pin, 200)
	if store.current.Load().Leaf.SerialNumber.Int64() != 2 {
		t.Fatal("pinned node did not rotate")
	}
	data, err := os.ReadFile(store.managedFile)
	if err != nil || bytes.Contains(data, []byte(pin)) {
		t.Fatal("unexpected persisted certificate data", err)
	}
}

func TestTLSCertificateInvalidInput(t *testing.T) {
	valid := testServerPair(t, 10)
	for _, input := range []certificateInput{
		{},
		{valid.Certificate, valid.Key + valid.Key},
		{valid.Certificate + valid.Key, valid.Key},
		{valid.Certificate, "invalid"},
		{valid.Certificate, testServerPair(t, 11).Key},
		{valid.Certificate + valid.Certificate, valid.Key},
		{valid.Certificate + testServerPair(t, 12).Certificate, valid.Key},
	} {
		pair, err := input.parse()
		if err == nil && validateServerPair(pair, "localhost", time.Now()) == nil {
			t.Fatal("accepted invalid key or chain")
		}
	}
}

func TestTLSCertificateWriteFailure(t *testing.T) {
	store, _ := testCertificateListener(t, t.TempDir(), testServerPair(t, 1), true)
	in := testServerPair(t, 2)
	pair, err := in.parse()
	if err != nil {
		t.Fatal(err)
	}
	// A directory at the destination makes rename fail even under root.
	if err := os.Mkdir(store.managedFile, 0700); err != nil {
		t.Fatal(err)
	}
	if store.install(in, pair) == nil || store.current.Load().Leaf.SerialNumber.Int64() != 1 {
		t.Fatal("failed persistence changed the live certificate")
	}
}
