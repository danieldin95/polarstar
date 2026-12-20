package openlan

import (
	"context"
	"errors"
	"strings"
	"time"
)

const (
	leaseLayout      = "2006-01-02T15" // Switch local time, with hour precision.
	leasePeriod      = 24 * time.Hour
	defaultRenewDays = 7
	maxLeaseDays     = 365
)

var ErrRenewDate = errors.New("choose a later OpenLAN expiry date within 365 days of today")
var ErrLeaseChanged = errors.New("VPN lease changed, refresh before renewing")

// Lease is the only projection of an OpenLAN account exposed to the dashboard.
type Lease struct {
	Account   string   `json:"account"`
	Exists    bool     `json:"exists"`
	LeaseTime string   `json:"leaseTime,omitempty"`
	Expired   bool     `json:"expired"`
	Renewal   *Renewal `json:"renewal,omitempty"`
}

// Dates use the switch's calendar. Never derive the cap from the existing
// expiry, otherwise successive renewals could extend access indefinitely.
type Renewal struct {
	BaseDate    string `json:"baseDate"`
	DefaultDate string `json:"defaultDate"`
	MaxDate     string `json:"maxDate"`
}

func renewalWindow(expiry, now time.Time) *Renewal {
	if expiry.IsZero() {
		return nil
	}
	if now.After(expiry) {
		expiry = now
	}
	base := expiry.Format(time.DateOnly)
	limit := now.AddDate(0, 0, maxLeaseDays).Format(time.DateOnly)
	if base >= limit {
		return nil
	}
	return &Renewal{BaseDate: base, DefaultDate: min(expiry.AddDate(0, 0, defaultRenewDays).Format(time.DateOnly), limit), MaxDate: limit}
}

func renewalExpiry(expiry, now time.Time, date string) (string, error) {
	window := renewalWindow(expiry, now)
	if window == nil || date <= window.BaseDate || date > window.MaxDate {
		return "", ErrRenewDate
	}
	day, err := time.ParseInLocation(time.DateOnly, date, now.Location())
	if err != nil || day.Format(time.DateOnly) != date {
		return "", ErrRenewDate
	}
	if now.After(expiry) {
		expiry = now
	}
	// Keep the lease hour, except at the upper bound where even a partial
	// extra day would exceed the one-year limit.
	next := time.Date(day.Year(), day.Month(), day.Day(), expiry.Hour(), 0, 0, 0, now.Location())
	if limit := now.AddDate(0, 0, maxLeaseDays); next.After(limit) {
		next = limit
	}
	return next.Format(leaseLayout), nil
}

func (a accessIdentity) id() string { return a.Name + "@" + a.Network }

// ownedAccount never takes an OpenLAN ID from the caller. A missing user can
// be created only by the explicit profile issuance flow.
func (c *Client) ownedAccount(ctx context.Context, owner string) (accessIdentity, bool, error) {
	if !vpnName.MatchString(owner) {
		return accessIdentity{}, false, errors.New("unsupported VPN account name")
	}
	want := accessIdentity{Name: owner, Alias: "polarstar-" + strings.ToLower(owner), Network: "polar", Role: "access-user"}
	var got accessIdentity
	err := c.do(ctx, "GET", "/api/user/"+want.id(), nil, &got)
	if errors.Is(err, errUserMissing) {
		return want, false, nil
	}
	if err != nil {
		return accessIdentity{}, false, err
	}
	want.Lease = got.Lease
	if got != want {
		return accessIdentity{}, false, errors.New("VPN account exists outside PolarStar management")
	}
	return got, true, nil
}

func (a accessIdentity) expiry() (time.Time, error) {
	if a.Lease == "" {
		return time.Time{}, nil
	}
	t, err := time.ParseInLocation(leaseLayout, a.Lease, time.Local)
	if err != nil {
		return time.Time{}, errors.New("invalid OpenLAN lease time")
	}
	if t.Year() < 2000 {
		return time.Time{}, nil
	}
	return t, nil
}

func (c *Client) CurrentLease(ctx context.Context, owner string) (Lease, error) {
	account, exists, err := c.ownedAccount(ctx, owner)
	if err != nil {
		return Lease{}, err
	}
	return account.status(exists)
}

func (account accessIdentity) status(exists bool) (Lease, error) {
	expiry, err := account.expiry()
	if err != nil {
		return Lease{}, err
	}
	status := Lease{Account: account.id(), Exists: exists}
	if !expiry.IsZero() {
		status.LeaseTime = expiry.Format(time.RFC3339)
		now := time.Now()
		status.Expired = !expiry.After(now)
		status.Renewal = renewalWindow(expiry, now)
	}
	return status, nil
}

// RenewLease compares the displayed expiry under the manager's OpenLAN lock.
// Never send a password, role or alias on renewal.
func (c *Client) RenewLease(ctx context.Context, owner, expected, date string) (Lease, error) {
	account, exists, err := c.ownedAccount(ctx, owner)
	if err != nil {
		return Lease{}, err
	}
	expiry, err := account.expiry()
	if err != nil {
		return Lease{}, err
	}
	if !exists || expiry.IsZero() || expiry.Format(time.RFC3339) != expected {
		return Lease{}, ErrLeaseChanged
	}
	next, err := renewalExpiry(expiry, time.Now(), date)
	if err != nil {
		return Lease{}, err
	}
	var result struct {
		Code *int `json:"code"`
	}
	body := map[string]string{"name": account.Name, "network": account.Network, "leaseTime": next}
	if err := c.do(ctx, "POST", "/api/user/"+account.id(), body, &result); err != nil {
		return Lease{}, err
	}
	if result.Code == nil || *result.Code != 0 {
		return Lease{}, errors.New("OpenLAN rejected the lease renewal")
	}
	actual, found, err := c.ownedAccount(ctx, owner)
	if err != nil {
		return Lease{}, err
	}
	if !found || actual.Lease != next {
		return Lease{}, errors.New("OpenLAN lease verification failed")
	}
	return actual.status(true)
}
