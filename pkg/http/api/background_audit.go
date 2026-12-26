package api

import (
	"time"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/danieldin95/lightstar/pkg/testrun"
)

func auditBackground(h schema.History) {
	h.Date = time.Now().Format(time.RFC3339)
	h.Method = "SYSTEM"
	service.Manager.History.Add(&h)
}

func auditExpiry(rec schema.ClusterEnvironmentRecord, member schema.ClusterEnvironmentMember, result string, status int) {
	h := schema.History{User: "system", Client: "janitor", Action: "environment.expiry.shutdown",
		Target: rec.Name, Node: member.Node, Status: status, Result: result + " expiresAt=" + rec.ExpiresAt}
	if member.Instance != "" {
		h.Result += " instance=" + member.Instance
	}
	auditBackground(h)
}

func auditScheduledRun(r testrun.Run) {
	if r.Trigger != "scheduled" {
		return
	}
	h := schema.History{User: r.Actor.Name, TokenId: r.TokenID, Client: "scheduler", Action: "bootstrap.schedule.run",
		Target: r.Environment + "/" + r.Member, Node: r.Node, RequestId: r.ID, Result: r.State, Status: 500}
	if r.TokenID != "" {
		h.TokenOwner = r.Actor.Name
	}
	switch r.State {
	case "running":
		h.Status = 202
	case "passed":
		h.Status = 200
	case "skipped":
		h.Status = 409
	case "timeout":
		h.Status = 504
	}
	if r.Reason != "" {
		h.Result += " " + r.Reason
	}
	auditBackground(h)
}
