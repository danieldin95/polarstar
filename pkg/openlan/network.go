package openlan

import (
	"context"
	"errors"
	"strings"
)

const (
	DefaultBridge = "169.254.169.254/32"
	DefaultSNAT   = "openvpn"
)

func BridgeAddress(dir, gateway string) (string, error) {
	if gateway != "host" {
		return DefaultBridge, nil
	}
	p, err := loadHostPolicy(dir)
	if err != nil {
		return "", err
	}
	return p.Bridge.String(), nil
}

// CreateNetwork creates only the dedicated polar network. A global token, if
// required by the switch, is used just for this operation and never stored.
func (c *Client) CreateNetwork(ctx context.Context, createToken string) (State, error) {
	creator := *c
	if createToken != "" {
		if strings.ContainsAny(createToken, " \t\r\n") {
			return State{}, errors.New("invalid creation token")
		}
		creator.token = createToken
	}
	if _, err := creator.Read(ctx); !errors.Is(err, ErrNetworkMissing) {
		if err != nil {
			return State{}, err
		}
		return State{}, errors.New("OpenLAN network polar already exists")
	}
	bridge := DefaultBridge
	if c.host != nil {
		bridge = c.host.Bridge.String()
	}
	body := map[string]any{"name": "polar", "config": map[string]any{
		"name": "polar", "provider": "openlan", "bridge": map[string]string{"address": bridge}, "snat": DefaultSNAT,
	}}
	if err := creator.do(ctx, "POST", "/api/network", body, nil); err != nil {
		return State{}, err
	}
	if err := creator.request(ctx, "PUT", "", nil, nil); err != nil {
		return State{}, err
	}
	state, err := c.Read(ctx)
	if err != nil {
		return State{}, err
	}
	if state.SNAT != DefaultSNAT {
		return State{}, errors.New("OpenLAN polar network did not enable OpenVPN SNAT")
	}
	return state, nil
}
