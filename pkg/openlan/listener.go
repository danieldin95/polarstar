package openlan

import (
	"context"
	"errors"
	"net/netip"
	"strings"
)

func (c *Client) validateListener(value string) error {
	addr, err := netip.ParseAddrPort(value)
	if err != nil || !addr.Addr().Is4() || addr.Port() < 1024 || (!addr.Addr().IsUnspecified() && !addr.Addr().IsGlobalUnicast()) {
		return errors.New("expected :port or IPv4:port (1024-65535)")
	}
	if c.host != nil {
		if !addr.Addr().IsUnspecified() && addr.Addr() != c.host.Listen.Addr() {
			return errors.New("listen address must be the configured host IP or all IPv4 interfaces")
		}
	}
	return nil
}

// SetListener keeps the live binding for API clients that omit listen.
func (c *Client) SetListener(ctx context.Context, plan *State, value string) error {
	if plan.OpenVPN == nil {
		return errors.New("OpenVPN is disabled")
	}
	value = strings.TrimSpace(value)
	if value == "" {
		current, err := c.Read(ctx)
		if err != nil {
			return err
		}
		if current.OpenVPN == nil {
			return nil
		}
		value = current.OpenVPN.Listen
	}
	if strings.HasPrefix(value, ":") {
		value = "0.0.0.0" + value
	}
	if err := c.validateListener(value); err != nil {
		return err
	}
	plan.OpenVPN.Listen = value
	return nil
}
