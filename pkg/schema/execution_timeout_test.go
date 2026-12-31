package schema

import (
	"testing"
	"time"
)

func TestParseExecutionTimeout(t *testing.T) {
	cases := []struct {
		value string
		want  time.Duration
	}{
		{"", DefaultExecutionTimeout},
		{"4h", 4 * time.Hour},
		{"24h", 24 * time.Hour},
		{"2d", 48 * time.Hour},
		{"365d", 365 * 24 * time.Hour},
		{"8760h", 365 * 24 * time.Hour},
	}
	for _, tc := range cases {
		got, err := ParseExecutionTimeout(tc.value)
		if err != nil || got != tc.want {
			t.Fatalf("ParseExecutionTimeout(%q) = %v, %v; want %v", tc.value, got, err, tc.want)
		}
	}
	for _, value := range []string{"0h", "-1h", "1.5h", "1m", "366d", "8761h", "soon", "2H"} {
		if _, err := ParseExecutionTimeout(value); err == nil {
			t.Fatalf("ParseExecutionTimeout(%q) accepted invalid value", value)
		}
	}
	seconds, err := ExecutionTimeoutSeconds("2d")
	if err != nil || seconds != 172800 {
		t.Fatalf("ExecutionTimeoutSeconds(2d) = %d, %v", seconds, err)
	}
}
