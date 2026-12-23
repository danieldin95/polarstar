package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"golang.org/x/crypto/bcrypt"
)

// Separate routes prevent an older node from silently ignoring the credential
// on an ordinary template create. Never put this field in schema.Template JSON.
const templateTransferPath = "/api/v1/node/automation/template-transfer/"

type templateTransferRef struct {
	Name      string `json:"name"`
	Image     string `json:"image"`
	Version   string `json:"version"`
	CreatedAt string `json:"createdAt"`
}

type templateCredential struct {
	Hash string `json:"consolePasswordHash"`
}

type templateImport struct {
	Template   templateRequest    `json:"template"`
	Credential templateCredential `json:"credential"`
}

var templateBcryptFormat = regexp.MustCompile(`^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$`)

func (c templateCredential) valid() bool {
	if !templateBcryptFormat.MatchString(c.Hash) {
		return false
	}
	_, err := bcrypt.Cost([]byte(c.Hash))
	return err == nil
}

func readTemplateTransfer(w http.ResponseWriter, r *http.Request, body any) (schema.User, bool) {
	w.Header().Set("Cache-Control", "no-store")
	user, ok := requireScope(w, r, service.ScopeAdmin)
	if !ok {
		return schema.User{}, false
	}
	if _, bearer := BearerToken(r); !bearer || r.TLS == nil || r.Header.Get("X-LightStar-Proxy-Depth") != "" {
		ErrorJson(w, http.StatusForbidden, "forbidden", "direct HTTPS with a node admin token required")
		return schema.User{}, false
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(body); err != nil {
		ErrorJson(w, http.StatusBadRequest, "invalid_body", "invalid template transfer")
		return schema.User{}, false
	}
	return user, true
}

func (NodeAutomation) TemplateExport(w http.ResponseWriter, r *http.Request) {
	var ref templateTransferRef
	if _, ok := readTemplateTransfer(w, r, &ref); !ok {
		return
	}
	var item schema.Template
	if service.SERVICE.Templates != nil {
		item, _ = service.SERVICE.Templates.Get(ref.Name)
	}
	credential := templateCredential{Hash: item.ConsolePasswordHash}
	if item.Image != ref.Image || item.Version != ref.Version || item.CreatedAt != ref.CreatedAt || !credential.valid() {
		ErrorJson(w, http.StatusConflict, "template_changed", "source template changed or password unavailable")
		return
	}
	writeJSON(w, http.StatusOK, credential)
}

func (NodeAutomation) TemplateImport(w http.ResponseWriter, r *http.Request) {
	var req templateImport
	user, ok := readTemplateTransfer(w, r, &req)
	if !ok {
		return
	}
	if req.Template.ConsolePassword != "" || !req.Credential.valid() {
		ErrorJson(w, http.StatusUnprocessableEntity, "invalid_credential", "invalid template credential")
		return
	}
	createTemplate(w, user, req.Template, []byte(req.Credential.Hash))
}

func transferPasswordTemplate(source, target schema.ClusterNode, item schema.Template, body templateRequest) error {
	if !strings.HasPrefix(source.URL, "https://") || !strings.HasPrefix(target.URL, "https://") {
		return errors.New("template console password transfer requires HTTPS on both nodes")
	}
	ref := templateTransferRef{Name: item.Name, Image: item.Image, Version: item.Version, CreatedAt: item.CreatedAt}
	req := templateImport{Template: body}
	if err := nodeRequestJSON(source, http.MethodPost, templateTransferPath+"export", ref, &req.Credential); err != nil {
		return templateTransferError("source", err)
	}
	if !req.Credential.valid() {
		return errors.New("source did not return a valid template credential")
	}
	var created schema.Template
	if err := nodeRequestJSON(target, http.MethodPost, templateTransferPath+"import", req, &created); err != nil {
		return templateTransferError("target", err)
	}
	if created.Name != item.Name || !created.ConsolePasswordSet {
		return errors.New("target did not confirm the template console password")
	}
	return nil
}

// Never include a node response body in task output. It could echo a credential.
func templateTransferError(side string, err error) error {
	switch asProbeError(err).status {
	case http.StatusNotFound, http.StatusMethodNotAllowed:
		return fmt.Errorf("upgrade LightStar on the %s node to transfer template console passwords", side)
	case http.StatusConflict:
		return fmt.Errorf("template changed or already exists on the %s node", side)
	case http.StatusUnprocessableEntity:
		return fmt.Errorf("%s node rejected the template, check the image, architecture and network", side)
	default:
		return fmt.Errorf("template console password transfer failed on the %s node", side)
	}
}
