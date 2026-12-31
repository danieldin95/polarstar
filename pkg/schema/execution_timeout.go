package schema

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// DefaultExecutionTimeout is the case-stage timeout when no override is set.
const DefaultExecutionTimeout = 4 * time.Hour

// MaxExecutionTimeout bounds an execution timeout request so a typo cannot
// keep a bootstrap task running indefinitely.
const MaxExecutionTimeout = 365 * 24 * time.Hour

// ParseExecutionTimeout parses the user-facing execution timeout ("4h", "2d").
// An empty value keeps the historical four-hour default.
func ParseExecutionTimeout(value string) (time.Duration, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return DefaultExecutionTimeout, nil
	}
	var unit time.Duration
	var limit int
	switch {
	case strings.HasSuffix(value, "d"):
		unit, limit = 24*time.Hour, 365
	case strings.HasSuffix(value, "h"):
		unit, limit = time.Hour, 365*24
	default:
		return 0, fmt.Errorf("execution timeout must use hours (h) or days (d), for example 4h or 2d")
	}
	amount, err := strconv.Atoi(value[:len(value)-1])
	if err != nil || amount < 1 || amount > limit {
		if unit == 24*time.Hour {
			return 0, fmt.Errorf("execution timeout must be between 1 and 365 days")
		}
		return 0, fmt.Errorf("execution timeout must be between 1 and %d hours", limit)
	}
	return time.Duration(amount) * unit, nil
}

// ExecutionTimeoutSeconds returns the case-stage timeout for LIGHTSTAR_TIMEOUT_CASE.
func ExecutionTimeoutSeconds(value string) (int64, error) {
	duration, err := ParseExecutionTimeout(value)
	if err != nil {
		return 0, err
	}
	return int64(duration / time.Second), nil
}
