package openlan

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var errUserMissing = errors.New("OpenLAN user does not exist")
var vpnName = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,64}$`)
var dnsLabel = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)

type accessIdentity struct {
	Name    string `json:"name"`
	Alias   string `json:"alias"`
	Network string `json:"network"`
	Role    string `json:"role"`
	Lease   string `json:"leaseTime"`
}

// IssueProfile rotates only the requesting manager user's dedicated VPN
// identity. The password travels to the switch and the attachment, never
// into the manager registry, a URL, the audit log or a JSON response.
func (c *Client) IssueProfile(ctx context.Context, owner, public, polarHost string) ([]byte, error) {
	return c.issueProfile(ctx, owner, public, polarHost, false)
}

// IssueCompatibleProfile packages prompt and file-based authentication with
// one credential rotation for clients that cannot read inline credentials.
func (c *Client) IssueCompatibleProfile(ctx context.Context, owner, public, polarHost string) ([]byte, error) {
	return c.issueProfile(ctx, owner, public, polarHost, true)
}

// The remote host is written directly into an OpenVPN directive.
func validRemoteHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.IsGlobalUnicast() && ip.Zone() == ""
	}
	host = strings.TrimSuffix(host, ".")
	if len(host) > 253 || strings.EqualFold(host, "localhost") || strings.Trim(host, "0123456789.") == "" {
		return false
	}
	for label := range strings.SplitSeq(host, ".") {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func (c *Client) profileRemote(listen, public, polarHost string) (string, uint16, error) {
	if err := c.validateListener(listen); err != nil {
		return "", 0, err
	}
	endpoint, _ := netip.ParseAddrPort(listen)
	port := endpoint.Port()
	// Docker may publish a different port while sharing PolarStar's host.
	if public != "" {
		host, rawPort, err := net.SplitHostPort(public)
		p, parseErr := strconv.ParseUint(rawPort, 10, 16)
		if err != nil || parseErr != nil || p == 0 || (host != "" && !validRemoteHost(host)) {
			return "", 0, errors.New("invalid published OpenVPN endpoint")
		}
		port = uint16(p)
		if host != "" {
			return host, port, nil
		}
	}
	if validRemoteHost(polarHost) {
		return polarHost, port, nil
	}
	// Local access (e.g. through a tunnel) can still use the configured IP.
	if c.host != nil {
		return c.host.Listen.Addr().String(), port, nil
	}
	if endpoint.Addr().IsGlobalUnicast() {
		return endpoint.Addr().String(), port, nil
	}
	return "", 0, errors.New("set POLARSTAR_OPENLAN_PUBLIC to the published VPN host:port")
}

func (c *Client) issueProfile(ctx context.Context, owner, public, polarHost string, compatible bool) ([]byte, error) {
	if !vpnName.MatchString(owner) {
		return nil, errors.New("unsupported VPN account name")
	}
	state, err := c.Read(ctx)
	if err != nil {
		return nil, err
	}
	vpn := state.OpenVPN
	if vpn == nil || vpn.State != "running" || vpn.Protocol != "tcp" {
		return nil, errors.New("OpenVPN is not running on polar")
	}
	host, port, err := c.profileRemote(vpn.Listen, public, polarHost)
	if err != nil {
		return nil, err
	}
	var raw []byte
	if err := c.request(ctx, "GET", "/ovpn", nil, &raw); err != nil {
		return nil, err
	}
	// Use only the data blocks. Never relay script/plugin directives or the
	// loopback management endpoint substituted by the switch.
	ca, err := inlineBlock(string(raw), "ca")
	if err != nil {
		return nil, err
	}
	key, err := inlineBlock(string(raw), "tls-auth")
	if err != nil {
		return nil, err
	}
	identity, _, err := c.ownedAccount(ctx, owner)
	if err != nil {
		return nil, err
	}
	expiry, err := identity.expiry()
	if err != nil {
		return nil, err
	}
	// Download rotates credentials but must not discard time already renewed.
	if initial := time.Now().Add(leasePeriod); initial.After(expiry) {
		identity.Lease = initial.Format(leaseLayout)
	}
	id := identity.id()
	path := "/api/user/" + id
	secret := make([]byte, 24)
	if _, err := rand.Read(secret); err != nil {
		return nil, err
	}
	password := base64.RawURLEncoding.EncodeToString(secret)
	var result struct {
		Code *int `json:"code"`
	}
	payload := struct {
		accessIdentity
		Password string `json:"password"`
	}{identity, password}
	if err := c.do(ctx, "POST", "/api/user", payload, &result); err != nil {
		return nil, err
	}
	if result.Code == nil || *result.Code != 0 {
		return nil, errors.New("OpenLAN rejected the VPN account")
	}
	var actual accessIdentity
	if err := c.do(ctx, "GET", path, nil, &actual); err != nil {
		return nil, err
	}
	if actual != identity {
		return nil, errors.New("OpenLAN account verification failed")
	}
	result.Code = nil
	if err := c.do(ctx, "POST", path+"/check", map[string]string{"name": id, "password": password}, &result); err != nil {
		return nil, err
	}
	if result.Code == nil || *result.Code != 0 {
		return nil, errors.New("OpenLAN authentication failed")
	}
	base := fmt.Sprintf(`# Private OpenVPN profile. Lease at download: %s:00 (switch time).
client
dev tun
proto tcp-client
remote %s %d
pull-filter ignore "route 169.254.169.254 "
route-metric 300
resolv-retry infinite
nobind
persist-key
persist-tun
remote-cert-tls server
key-direction 1
auth-nocache
verb 3
<ca>
%s
</ca>
<tls-auth>
%s
</tls-auth>
`, identity.Lease, host, port, ca, key)
	credentials := id + "\n" + password + "\n"
	if compatible {
		return compatibleArchive(base, credentials)
	}
	return []byte(base + "<auth-user-pass>\n" + credentials + "</auth-user-pass>\n"), nil
}

func compatibleArchive(base, credentials string) ([]byte, error) {
	var buf bytes.Buffer
	archive := zip.NewWriter(&buf)
	for _, file := range []struct{ name, content string }{
		{"polar.ovpn", base + "auth-user-pass\n"},
		{"polar-auto.ovpn", base + "auth-user-pass auth.txt\n"},
		{"auth.txt", credentials},
	} {
		header := &zip.FileHeader{Name: file.name, Method: zip.Deflate}
		header.SetMode(0600)
		entry, err := archive.CreateHeader(header)
		if err != nil {
			return nil, err
		}
		if _, err := io.WriteString(entry, file.content); err != nil {
			return nil, err
		}
	}
	if err := archive.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func inlineBlock(profile, tag string) (string, error) {
	_, tail, ok := strings.Cut(profile, "<"+tag+">")
	value, _, closed := strings.Cut(tail, "</"+tag+">")
	if !ok || !closed || strings.TrimSpace(value) == "" || strings.ContainsAny(value, "<>\x00") {
		return "", errors.New("incomplete OpenLAN client profile")
	}
	return strings.TrimSpace(value), nil
}
