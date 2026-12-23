package schema

// History is one audited operation. Older records only carry the first six
// fields; the audit fields are optional so existing history.json files load
// unchanged.
type History struct {
	User   string `json:"user"`
	Date   string `json:"date"`
	Method string `json:"method"`
	Client string `json:"client"`
	Url    string `json:"url"`
	Result string `json:"result"`

	// Token-authenticated actions keep the legacy token:<name> user label.
	// Only the verified owner and public ID identify a specific credential.
	TokenOwner string `json:"tokenOwner,omitempty"`
	TokenId    string `json:"tokenId,omitempty"`

	Status int    `json:"status,omitempty"` // HTTP status code
	Action string `json:"action,omitempty"` // derived operation, e.g. instance.start
	Target string `json:"target,omitempty"` // guest UUID/name, user, datastore...

	// Node and RequestId correlate manager and node audit records. They are
	// optional so history.json files written before the cluster API load
	// unchanged.
	Node      string `json:"node,omitempty"`      // cluster node the operation targeted
	RequestId string `json:"requestId,omitempty"` // X-LightStar-Request-Id of the request
}

type ListHistory struct {
	List
	Items []History `json:"items"`
}
