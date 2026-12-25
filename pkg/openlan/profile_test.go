package openlan

import (
	"net/netip"
	"testing"
)

func TestProfileRemote(t *testing.T) {
	host := Client{host: &HostPolicy{Listen: netip.MustParseAddrPort("100.100.5.254:1194")}}
	bridge := Client{}
	for _, tc := range []struct {
		client                              *Client
		listen, public, polarHost, wantHost string
		wantPort                            uint16
	}{
		{&host, "100.100.5.254:1194", "", "polar.example.org", "polar.example.org", 1194},
		{&host, "0.0.0.0:18004", "", "192.0.2.10", "192.0.2.10", 18004},
		{&host, "0.0.0.0:18004", "", "localhost", "100.100.5.254", 18004},
		{&bridge, "0.0.0.0:1194", ":21194", "polar.example.org", "polar.example.org", 21194},
		{&bridge, "0.0.0.0:1194", "192.0.2.2:443", "polar.example.org", "192.0.2.2", 443},
		{&bridge, "192.0.2.3:1194", "", "127.0.0.1", "192.0.2.3", 1194},
	} {
		got, port, err := tc.client.profileRemote(tc.listen, tc.public, tc.polarHost)
		if err != nil || got != tc.wantHost || port != tc.wantPort {
			t.Errorf("profileRemote(%q, %q, %q) = %q, %d, %v", tc.listen, tc.public, tc.polarHost, got, port, err)
		}
	}
	if _, _, err := host.profileRemote("192.0.2.1:1194", "", "polar.example.org"); err == nil {
		t.Error("accepted listener outside host policy")
	}
	for _, name := range []string{"", "0.0.0.0", "127.0.0.1", "localhost", "polar 443", "polar\nup /unsafe", "bad..host", "user@host", "-option"} {
		if _, _, err := bridge.profileRemote("0.0.0.0:1194", "", name); err == nil {
			t.Errorf("accepted unsafe or unusable host %q", name)
		}
	}
	for _, public := range []string{":0", ":65536", "0.0.0.0:1194", "bad host:1194"} {
		if _, _, err := bridge.profileRemote("0.0.0.0:1194", public, "polar.example.org"); err == nil {
			t.Errorf("ignored invalid published endpoint %q", public)
		}
	}
}
