package openlan

import (
	"errors"
	"testing"
	"time"
)

func TestRenewalWindow(t *testing.T) {
	now := time.Date(2028, 2, 27, 14, 37, 0, 0, time.UTC)
	active := now.AddDate(0, 0, 1)
	window := renewalWindow(active, now)
	if window == nil || window.BaseDate != "2028-02-28" || window.DefaultDate != "2028-03-06" || window.MaxDate != "2029-02-26" {
		t.Fatalf("active lease: %+v", window)
	}
	expired := now.AddDate(0, 0, -15)
	if got := renewalWindow(expired, now); got == nil || got.BaseDate != "2028-02-27" || got.DefaultDate != "2028-03-05" {
		t.Fatalf("expired lease: %+v", got)
	}
	if got := renewalWindow(now.AddDate(0, 0, 363), now); got == nil || got.DefaultDate != window.MaxDate {
		t.Fatalf("default exceeds limit: %+v", got)
	}
	if renewalWindow(time.Time{}, now) != nil || renewalWindow(now.AddDate(0, 0, 365), now) != nil {
		t.Fatal("unlimited or capped lease can be renewed")
	}
	for _, bad := range []string{"", "2028-02-28", "2028-02-30", "2028-2-29", "2029-02-27", "2028-03-01T12:00:00Z"} {
		if _, err := renewalExpiry(active, now, bad); !errors.Is(err, ErrRenewDate) {
			t.Errorf("accepted %q: %v", bad, err)
		}
	}
	if got, err := renewalExpiry(active, now, "2028-02-29"); err != nil || got != "2028-02-29T14" {
		t.Fatalf("leap day: %s, %v", got, err)
	}
	if got, err := renewalExpiry(active.Add(4*time.Hour), now, window.MaxDate); err != nil || got != "2029-02-26T14" {
		t.Fatalf("cap: %s, %v", got, err)
	}
}
