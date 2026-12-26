package api

import (
	"errors"
	"testing"

	"github.com/danieldin95/lightstar/pkg/janitor"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

func TestNodeReclaimAudit(t *testing.T) {
	old := service.SERVICE.History
	defer func() { service.SERVICE.History = old }()
	service.SERVICE.History = &service.History{}
	auditNodeReclaim(janitor.Result{
		Reclaimed: []janitor.Item{{Kind: "instance", Name: "vm"}},
		Failed:    []janitor.Failure{{Item: janitor.Item{Kind: "environment", Name: "lab"}, Err: errors.New("failed")}},
	})
	rows, n := service.SERVICE.History.Query(service.HistoryFilter{Limit: -1})
	if n != 2 || rows[0].Status != 500 || rows[0].Action != "environment.expiry.reclaim" || rows[1].Action != "instance.expiry.reclaim" || rows[1].Target != "vm" {
		t.Fatal(rows)
	}
}

func TestAuditMergedCSV(t *testing.T) {
	r := schema.History{Count: 3, FirstSeen: "2026-12-26T01:00:00Z", Date: "2026-12-26T01:00:31Z", Result: "Forbidden"}
	for _, manager := range []bool{false, true} {
		rows := (Audit{Manager: manager}).exportRows([]schema.History{r})
		if len(rows[0]) != len(rows[1]) || rows[1][len(rows[1])-4] != "×3 Forbidden [2026-12-26T01:00:00Z – 2026-12-26T01:00:31Z]" {
			t.Fatal(rows)
		}
	}
}
