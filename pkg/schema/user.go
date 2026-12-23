package schema

import "strings"

// UserQuota applies across PolarStar nodes. Each zero limit is unrestricted.
type UserQuota struct {
	VCPUs     uint32 `json:"vcpus"`
	MemoryGiB uint32 `json:"memoryGiB"`
	DiskGiB   uint32 `json:"diskGiB"`
}

type User struct {
	Type         string    `json:"type"` // admin or guest
	Name         string    `json:"name"`
	PasswordHash string    `json:"passwordHash,omitempty"`
	AuthVersion  string    `json:"authVersion,omitempty"`
	Password     string    `json:"password,omitempty"`
	Language     string    `json:"language,omitempty"`
	Instances    []string  `json:"instances"`
	Quota        UserQuota `json:"quota,omitzero"`
	Session      string    `json:"session,omitempty"`

	// Token/TokenId are transient authentication details of a request
	// authenticated by an API token. Scopes/Groups are exposed read-only to the
	// authenticated caller so the Dashboard can gate its UI; neither comes from
	// or goes to auth.json.
	Token   string   `json:"-"`
	TokenId string   `json:"-"`
	Scopes  []string `json:"scopes,omitempty"`
	Groups  []string `json:"groups,omitempty"`
}

// ScopeAttr renders the granted scopes for the server-side <hyper> element so
// the first Dashboard render already knows a token session's permissions.
func (u User) ScopeAttr() string {
	return strings.Join(u.Scopes, " ")
}

// GroupAttr renders the derived permission groups for the <hyper> element.
func (u User) GroupAttr() string {
	return strings.Join(u.Groups, " ")
}

type ListUser struct {
	List
	Items []User `json:"items"`
}
