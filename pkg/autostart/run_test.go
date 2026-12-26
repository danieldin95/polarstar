package autostart

import (
	"errors"
	"testing"

	"github.com/danieldin95/lightstar/pkg/service"
)

func TestShouldStart(t *testing.T) {
	cases := []struct {
		name    string
		seeded  bool
		saved   string
		current string
		want    bool
	}{
		{"first start after upgrade", true, "", "boot-a", false},
		{"no saved boot id", false, "", "boot-a", false},
		{"container restart", false, "boot-a", "boot-a", false},
		{"host reboot", false, "boot-a", "boot-b", true},
		{"boot id unavailable", false, "boot-a", "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := shouldStart(c.seeded, c.saved, c.current); got != c.want {
				t.Fatalf("shouldStart(%v, %q, %q) = %v, want %v",
					c.seeded, c.saved, c.current, got, c.want)
			}
		})
	}
}

func TestAuditedStart(t *testing.T) {
	old := service.SERVICE.History
	defer func() { service.SERVICE.History = old }()
	service.SERVICE.History = &service.History{}
	for _, err := range []error{nil, errors.New("unavailable")} {
		if got := auditedStart("instance", "vm", func() error { return err }); got != err {
			t.Fatal(got)
		}
	}
	rows, n := service.SERVICE.History.Query(service.HistoryFilter{Action: "instance.autostart.start", Limit: -1})
	if n != 2 || rows[0].Status != 500 || rows[1].Status != 200 || rows[1].Target != "vm" {
		t.Fatal(rows)
	}
}
