package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/danieldin95/lightstar/pkg/alert"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
)

// ClusterAlerts exposes the manager-wide email notification configuration,
// a synchronous delivery test and the bounded delivery history. SMTP
// credentials are write-only even for administrators.
type ClusterAlerts struct{}

func authorizeClusterAlerts(w http.ResponseWriter, r *http.Request, write bool) (schema.User, bool) {
	prepareClusterRequest(w, r)
	user, ok := GetUser(r)
	if !ok {
		ErrorJson(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return schema.User{}, false
	}
	if user.Token != "" {
		allowed := HasScope(user, service.ScopeAdmin) || HasScope(user, service.ScopeClusterRW)
		if !write {
			allowed = allowed || HasScope(user, service.ScopeClusterR)
		}
		if allowed {
			return user, true
		}
		required := service.ScopeClusterRW
		if !write {
			required = service.ScopeClusterR + " or " + required
		}
		ErrorJson(w, http.StatusForbidden, "forbidden", required+" scope required")
		return schema.User{}, false
	}
	if IsAdmin(user) {
		return user, true
	}
	ErrorJson(w, http.StatusForbidden, "forbidden", "manager administrator required")
	return schema.User{}, false
}

func authorizeAlertSubscription(w http.ResponseWriter, r *http.Request) (schema.User, bool) {
	prepareClusterRequest(w, r)
	user, ok := GetUser(r)
	if !ok || user.Name == "" {
		ErrorJson(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return schema.User{}, false
	}
	return user, true
}

func (ClusterAlerts) Settings(w http.ResponseWriter, r *http.Request) {
	write := r.Method != http.MethodGet && r.Method != http.MethodHead
	if _, ok := authorizeClusterAlerts(w, r, write); !ok {
		return
	}
	if !write {
		settings, err := alert.GetSettings()
		if err != nil {
			ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
			return
		}
		ResponseJson(w, settings)
		return
	}
	var settings alert.Settings
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&settings); err != nil || decoder.Decode(new(any)) != io.EOF {
		ErrorJson(w, http.StatusBadRequest, "invalid_json", "invalid alert settings payload")
		return
	}
	updated, err := alert.UpdateSettings(settings)
	if err != nil {
		switch {
		case errors.Is(err, alert.ErrUnavailable):
			ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
		case errors.Is(err, alert.ErrInvalidSettings):
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_alert_settings", err.Error())
		default:
			ErrorJson(w, http.StatusInternalServerError, "alert_store", "cannot save alert settings")
		}
		return
	}
	ResponseJson(w, updated)
}

func (ClusterAlerts) Test(w http.ResponseWriter, r *http.Request) {
	if _, ok := authorizeClusterAlerts(w, r, true); !ok {
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
	if err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_json", "invalid test recipient payload")
		return
	}
	username := ""
	if len(bytes.TrimSpace(raw)) > 0 {
		var input struct {
			Username string `json:"username"`
		}
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF {
			ErrorJson(w, http.StatusBadRequest, "invalid_json", "invalid test recipient payload")
			return
		}
		username = strings.TrimSpace(input.Username)
	}
	if username != "" {
		err = alert.SendUserTest(username)
	} else {
		err = alert.SendTest()
	}
	if err != nil {
		switch {
		case errors.Is(err, alert.ErrUnavailable):
			ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
		case errors.Is(err, alert.ErrInvalidSettings):
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_alert_settings", err.Error())
		case errors.Is(err, alert.ErrInvalidUserSettings):
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_test_recipient", err.Error())
		default:
			ErrorJson(w, http.StatusBadGateway, "email_delivery_failed", err.Error())
		}
		return
	}
	ResponseJson(w, map[string]bool{"sent": true})
}

func (ClusterAlerts) Users(w http.ResponseWriter, r *http.Request) {
	if _, ok := authorizeClusterAlerts(w, r, true); !ok {
		return
	}
	type userItem struct {
		alert.UserSettings
		Role string `json:"role"`
	}
	items := make([]userItem, 0, 16)
	users := RequestService(r).Users
	if users != nil {
		for item := range users.List() {
			settings, err := alert.GetUserSettings(item.Name)
			if err != nil {
				ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
				return
			}
			items = append(items, userItem{UserSettings: settings, Role: item.Type})
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Username < items[j].Username })
	ResponseJson(w, map[string]any{"items": items, "total": len(items)})
}

// User updates one account's receiving email settings on behalf of an
// administrator. The subscription events are preserved when the caller only
// changes the email, and the manager identity store proves the target exists.
func (ClusterAlerts) User(w http.ResponseWriter, r *http.Request) {
	if _, ok := authorizeClusterAlerts(w, r, true); !ok {
		return
	}
	username, _ := GetArg(r, "username")
	username = strings.TrimSpace(username)
	if username == "" {
		ErrorJson(w, http.StatusBadRequest, "invalid_user", "username is required")
		return
	}
	if users := RequestService(r).Users; users == nil {
		ErrorJson(w, http.StatusServiceUnavailable, "users_unavailable", "user store is unavailable")
		return
	} else if _, exists := users.Get(username); !exists {
		ErrorJson(w, http.StatusNotFound, "user_not_found", "user not found")
		return
	}
	var input struct {
		Email   string    `json:"email"`
		Enabled *bool     `json:"enabled,omitempty"`
		Events  *[]string `json:"events,omitempty"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF {
		ErrorJson(w, http.StatusBadRequest, "invalid_json", "invalid user alert settings payload")
		return
	}
	current, err := alert.GetUserSettings(username)
	if err != nil {
		ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
		return
	}
	settings := current
	settings.Email = input.Email
	if input.Enabled != nil {
		settings.Enabled = *input.Enabled
	}
	if input.Events != nil {
		settings.Events = *input.Events
	}
	updated, err := alert.UpdateUserSettings(username, settings)
	if err != nil {
		switch {
		case errors.Is(err, alert.ErrUnavailable):
			ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
		case errors.Is(err, alert.ErrInvalidUserSettings):
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_user_alert_settings", err.Error())
		default:
			ErrorJson(w, http.StatusInternalServerError, "alert_store", "cannot save user alert settings")
		}
		return
	}
	ResponseJson(w, updated)
}

// Subscription is the account self-service endpoint. Any authenticated
// manager identity may edit only its own email and owned-resource events.
func (ClusterAlerts) Subscription(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeAlertSubscription(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		settings, err := alert.GetUserSettings(user.Name)
		if err != nil {
			ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
			return
		}
		ResponseJson(w, settings)
		return
	}
	var settings alert.UserSettings
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&settings); err != nil || decoder.Decode(new(any)) != io.EOF {
		ErrorJson(w, http.StatusBadRequest, "invalid_json", "invalid user alert settings payload")
		return
	}
	updated, err := alert.UpdateUserSettings(user.Name, settings)
	if err != nil {
		switch {
		case errors.Is(err, alert.ErrUnavailable):
			ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
		case errors.Is(err, alert.ErrInvalidUserSettings):
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_user_alert_settings", err.Error())
		default:
			ErrorJson(w, http.StatusInternalServerError, "alert_store", "cannot save user alert settings")
		}
		return
	}
	ResponseJson(w, updated)
}

func (ClusterAlerts) TestSubscription(w http.ResponseWriter, r *http.Request) {
	user, ok := authorizeAlertSubscription(w, r)
	if !ok {
		return
	}
	if err := alert.SendUserTest(user.Name); err != nil {
		switch {
		case errors.Is(err, alert.ErrUnavailable):
			ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
		case errors.Is(err, alert.ErrInvalidUserSettings), errors.Is(err, alert.ErrInvalidSettings):
			ErrorJson(w, http.StatusUnprocessableEntity, "invalid_user_alert_settings", err.Error())
		default:
			ErrorJson(w, http.StatusBadGateway, "email_delivery_failed", err.Error())
		}
		return
	}
	ResponseJson(w, map[string]bool{"sent": true})
}

func (ClusterAlerts) History(w http.ResponseWriter, r *http.Request) {
	if _, ok := authorizeClusterAlerts(w, r, false); !ok {
		return
	}
	limit := 100
	if raw := r.URL.Query().Get("limit"); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 || value > 500 {
			ErrorJson(w, http.StatusBadRequest, "invalid_limit", "limit must be between 1 and 500")
			return
		}
		limit = value
	}
	records, total, err := alert.Records(limit)
	if err != nil {
		ErrorJson(w, http.StatusServiceUnavailable, "alerts_unavailable", err.Error())
		return
	}
	ResponseJson(w, map[string]any{"items": records, "total": total})
}
