package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/danieldin95/lightstar/pkg/openlan"
	"github.com/danieldin95/lightstar/pkg/service"
)

type openLANConnectionRequest struct {
	URL         string `json:"url"`
	Token       string `json:"token"`
	CA          string `json:"ca"`
	Insecure    *bool  `json:"insecure"`
	Reset       bool   `json:"reset"`
	CreateToken string `json:"createToken"`
}

func (Cluster) OpenLANConnection(w http.ResponseWriter, r *http.Request) {
	prepareClusterRequest(w, r)
	if !userTokenAdmin(w, r) {
		return
	}
	if !openLANLock.TryLock() {
		ErrorJson(w, 409, "openlan_busy", "OpenLAN configuration in progress")
		return
	}
	defer openLANLock.Unlock()
	registry := service.SERVICE.Cluster
	settings, err := registry.OpenLANConnection()
	if err != nil {
		ErrorJson(w, 503, "openlan_unavailable", "cannot read OpenLAN connection settings")
		return
	}
	defaultURL, _ := openlan.NormalizeURL(os.Getenv("POLARSTAR_OPENLAN_URL"))
	dir, gateway := os.Getenv("POLARSTAR_OPENLAN_DIR"), os.Getenv("POLARSTAR_OPENLAN_GATEWAY")
	if dir == "" && !settings.Manual {
		settings = service.OpenLANConnection{}
	}
	currentURL := settings.URL
	if currentURL == "" {
		currentURL = defaultURL
	}
	if r.Method == "GET" {
		if gateway == "host" && dir == "" {
			ErrorJson(w, 503, "openlan_unavailable", "host mode requires a mounted OpenLAN policy")
			return
		}
		createBridge, err := openlan.BridgeAddress(dir, gateway)
		if err != nil {
			ErrorJson(w, 503, "openlan_unavailable", err.Error())
			return
		}
		info := map[string]any{"url": currentURL, "defaultURL": defaultURL, "network": "polar", "createBridge": createBridge,
			"manual": dir == "", "insecure": settings.Insecure, "custom": settings != (service.OpenLANConnection{}), "customCA": settings.CA != ""}
		// Settings must remain editable even if the saved connection fails.
		// Only a confirmed missing network should offer creation.
		if client, err := openLANClient(settings); err == nil {
			defer client.Close()
			ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			defer cancel()
			state, err := client.Read(ctx)
			if err == nil {
				info["bridge"] = state.BridgeAddress
			} else if errors.Is(err, openlan.ErrNetworkMissing) {
				info["networkMissing"] = true
			}
		}
		ResponseJson(w, info)
		return
	}
	var body openLANConnectionRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	create := r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/create")
	if dec.Decode(&body) != nil || dec.Decode(new(any)) != io.EOF || (!create && body.CreateToken != "") {
		ErrorJson(w, 400, "invalid_body", "invalid OpenLAN connection settings")
		return
	}
	if body.Reset {
		settings = service.OpenLANConnection{}
	} else {
		endpoint, err := openlan.NormalizeURL(strings.TrimSpace(body.URL))
		if err != nil {
			ErrorJson(w, 422, "invalid_openlan_url", err.Error())
			return
		}
		token := strings.TrimSpace(body.Token)
		ca := strings.TrimSpace(body.CA)
		insecure := settings.Insecure
		if body.Insecure != nil {
			insecure = *body.Insecure
		}
		if token == "" && ((ca != "" && ca != settings.CA) || (insecure && !settings.Insecure)) {
			ErrorJson(w, 422, "openlan_token_required", "re-enter the token when changing the CA or enabling Insecure")
			return
		}
		if ca != "" {
			if strings.Contains(ca, "PRIVATE KEY") {
				ErrorJson(w, 422, "invalid_openlan_ca", "expected a CA certificate")
				return
			}
			settings.CA = ca
		}
		if token != "" {
			settings.Token = token
		}
		settings.URL = endpoint
		if endpoint == defaultURL && settings.Token == "" && settings.CA == "" {
			// Returning to the mounted URL must clear a previous URL-only override.
			settings.URL = ""
		}
		settings.Insecure = insecure
		settings.Manual = dir == ""
	}
	client, err := openLANClient(settings)
	if err != nil {
		ErrorJson(w, 422, "invalid_openlan_connection", err.Error())
		return
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(r.Context(), clusterWriteTimeout)
	defer cancel()
	state, err := client.Read(ctx)
	if create {
		if err == nil {
			ErrorJson(w, 409, "openlan_exists", "polar already exists")
			return
		}
		if errors.Is(err, openlan.ErrNetworkMissing) {
			state, err = client.CreateNetwork(ctx, strings.TrimSpace(body.CreateToken))
		}
	}
	if errors.Is(err, openlan.ErrNetworkMissing) {
		ErrorJson(w, 422, "openlan_network_missing", err.Error())
		return
	}
	if err != nil {
		ErrorJson(w, 502, "openlan_error", err.Error())
		return
	}
	if r.Method == "PUT" {
		if registry.SaveOpenLANConnection(settings) != nil {
			ErrorJson(w, 500, "openlan_save_failed", "cannot save OpenLAN connection settings")
			return
		}
	}
	ResponseJson(w, map[string]any{"connected": true, "bridge": state.BridgeAddress})
}
