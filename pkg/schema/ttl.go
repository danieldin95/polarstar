package schema

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// MaxTTL bounds a lifetime request so a typo cannot pin a guest forever.
const MaxTTL = 30 * 24 * time.Hour

// ResolveExpiry turns a create/renew request into an absolute RFC3339 expiry.
// TTL ("30m") is relative to now; ExpiresAt is an absolute time. Both empty
// means "no expiry". Setting both is ambiguous and rejected.
func ResolveExpiry(now time.Time, ttl, expiresAt string) (string, error) {
	return resolveExpiry(now, ttl, expiresAt, MaxTTL)
}

const MaxEnvironmentTTL = 365 * 24 * time.Hour

// ResolveEnvironmentExpiry bounds both relative and absolute environment leases.
// A manager-owned guest never gets a second lease on the node.
func ResolveEnvironmentExpiry(now time.Time, ttl, expiresAt string) (string, error) {
	ttl = strings.TrimSpace(ttl)
	if ttl == "" && strings.TrimSpace(expiresAt) == "" {
		return now.Add(MaxEnvironmentTTL).UTC().Format(time.RFC3339), nil
	}
	if strings.HasSuffix(ttl, "d") {
		days, err := strconv.Atoi(strings.TrimSuffix(ttl, "d"))
		if err != nil || days < 1 || days > 365 {
			return "", fmt.Errorf("environment ttl must be between 1 and 365 days")
		}
		ttl = fmt.Sprintf("%dh", days*24)
	}
	return resolveExpiry(now, ttl, expiresAt, MaxEnvironmentTTL)
}

func resolveExpiry(now time.Time, ttl, expiresAt string, limit time.Duration) (string, error) {
	ttl = strings.TrimSpace(ttl)
	expiresAt = strings.TrimSpace(expiresAt)
	if ttl != "" && expiresAt != "" {
		return "", fmt.Errorf("set ttl or expiresAt, not both")
	}
	if ttl != "" {
		duration, err := time.ParseDuration(ttl)
		if err != nil {
			return "", fmt.Errorf("ttl must be a duration such as 30m or 2h")
		}
		if duration <= 0 {
			return "", fmt.Errorf("ttl must be positive")
		}
		if duration > limit {
			return "", fmt.Errorf("ttl must not exceed %s", limit)
		}
		return now.Add(duration).UTC().Format(time.RFC3339), nil
	}
	if expiresAt != "" {
		expiry, err := time.Parse(time.RFC3339, expiresAt)
		if err != nil {
			return "", fmt.Errorf("expiresAt must be an RFC3339 timestamp")
		}
		if !expiry.After(now) {
			return "", fmt.Errorf("expiresAt must be in the future")
		}
		if limit == MaxEnvironmentTTL && expiry.After(now.Add(limit)) {
			return "", fmt.Errorf("expiresAt must be within 365 days")
		}
		return expiry.UTC().Format(time.RFC3339), nil
	}
	return "", nil
}
