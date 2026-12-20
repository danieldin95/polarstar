package openlan

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"strings"
	"time"
)

var errUserMissing = errors.New("OpenLAN user does not exist")
var vpnName = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,64}$`)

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
func (c *Client) IssueProfile(ctx context.Context, owner, public string) ([]byte, error) {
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
	if err := c.validateListener(vpn.Listen); err != nil {
		return nil, err
	}
	endpoint, _ := netip.ParseAddrPort(vpn.Listen)
	if c.host != nil {
		endpoint = netip.AddrPortFrom(c.host.Listen.Addr(), endpoint.Port())
	} else if public != "" {
		endpoint, err = netip.ParseAddrPort(public)
		if err != nil {
			return nil, errors.New("invalid published OpenVPN endpoint")
		}
	}
	if !endpoint.Addr().Is4() || !endpoint.Addr().IsGlobalUnicast() || endpoint.Port() == 0 {
		return nil, errors.New("set POLARSTAR_OPENLAN_PUBLIC to the published VPN IPv4:port")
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
	return []byte(fmt.Sprintf(`# Private OpenVPN profile. Lease at download: %s:00 (switch time).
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
<auth-user-pass>
%s
%s
</auth-user-pass>
`, identity.Lease, endpoint.Addr(), endpoint.Port(), ca, key, id, password)), nil
}

func inlineBlock(profile, tag string) (string, error) {
	_, tail, ok := strings.Cut(profile, "<"+tag+">")
	value, _, closed := strings.Cut(tail, "</"+tag+">")
	if !ok || !closed || strings.TrimSpace(value) == "" || strings.ContainsAny(value, "<>\x00") {
		return "", errors.New("incomplete OpenLAN client profile")
	}
	return strings.TrimSpace(value), nil
}
