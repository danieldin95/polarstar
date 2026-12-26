import {ClusterApi} from "../api/clusterapi.js";
import {Permission} from "../lib/permission.js";
import {I18N} from "../lib/i18n.js";

const day = 86400000;
const t = key => I18N.i(key);

export function initCertificates() {
    const trigger = $("#tls-toggle");
    if (!trigger.length || location.protocol !== "https:" || !Permission.isAdmin() || !Permission.has("admin")) {
        trigger.remove();
        return;
    }
    const modal = $(template.compile(certificateDialog())({})).appendTo(document.body);
    const certificates = new Certificates(modal, new ClusterApi({silent: true}));
    trigger.removeClass("d-none").on("click", () => certificates.open(null, $("#polarstar-user")));
    modal.on("hide.bs.modal", () => {
        certificates.name = null;
        certificates.clear();
    });
    modal.on("hidden.bs.modal", () => certificates.returnFocus?.trigger("focus"));
    $(window).on("hashchange pagehide", () => modal.modal("hide"));
    return certificates;
}

function certificateDialog() {
    return `
    <div id="polarstar-certificates" class="modal" tabindex="-1" role="dialog" aria-modal="true"
         aria-hidden="true" aria-labelledby="tls-title">
      <div class="modal-dialog modal-dialog-centered" role="document">
       <div class="modal-content">
        <div class="modal-header">
          <h5 class="modal-title" id="tls-title"><i class="bi bi-shield-lock mr-2" aria-hidden="true"></i>{{'tls manage' | i}} · <span id="tls-target"></span></h5>
          <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
        </div>
        <div id="tls-panel" class="modal-body">
          <section class="card tls-card" aria-labelledby="tls-current-title">
            <h6 class="card-header" id="tls-current-title">
              <i class="bi bi-shield-check mr-2" aria-hidden="true"></i>{{'tls current' | i}}
            </h6>
            <div class="card-body" id="tls-current"></div>
          </section>
          <section class="card tls-card" aria-labelledby="tls-replacement-title">
            <h6 class="card-header" id="tls-replacement-title">
              <i class="bi bi-arrow-repeat mr-2" aria-hidden="true"></i>{{'tls replacement' | i}}
            </h6>
            <div class="card-body">
              <div id="tls-preview"></div>
              <p class="small text-muted" id="tls-hint">{{'tls hint' | i}}</p>
              <div id="tls-pin-group" class="form-group" hidden>
                <label for="tls-pin">{{'tls pin' | i}}</label>
                <input type="text" id="tls-pin" class="form-control text-monospace small" spellcheck="false"
                       autocomplete="off" aria-describedby="tls-pin-help" placeholder="SHA-256">
                <small id="tls-pin-help" class="form-text text-muted">{{'tls pin help' | i}}</small>
              </div>
              <div class="form-group">
                <label for="tls-crt">{{'tls chain' | i}}</label>
                <input type="file" class="form-control-file mb-2" aria-label="{{'tls chain' | i}}" data-pem="crt">
                <textarea id="tls-crt" class="form-control text-monospace small" rows="3" spellcheck="false" autocomplete="off" placeholder="-----BEGIN CERTIFICATE-----"></textarea>
              </div>
              <div class="form-group mb-0">
                <label for="tls-key">{{'tls key' | i}}</label>
                <input type="file" class="form-control-file mb-2" aria-label="{{'tls key' | i}}" data-pem="key">
                <textarea id="tls-key" class="form-control text-monospace small" rows="3" spellcheck="false" autocomplete="off" placeholder="-----BEGIN PRIVATE KEY-----"></textarea>
              </div>
              <div id="tls-result" role="status"></div>
            </div>
          </section>
        </div>
        <div class="modal-footer">
          <button id="tls-check" type="button" class="btn btn-outline-info btn-sm">{{'tls check' | i}}</button>
          <button id="tls-install" type="button" class="btn btn-info btn-sm" disabled>{{'tls install' | i}}</button>
        </div>
       </div>
      </div>
    </div>`;
}

function describe(box, info) {
    box.empty();
    if (!info || info.error) {
        box.text(info?.error || "—");
        return;
    }
    const list = $("<dl class='row small'></dl>").appendTo(box);
    const fields = [
        ["tls subject", info.subject], ["tls issuer", info.issuer], ["SAN", info.names?.join(", ")],
        ["tls validity", [info.notBefore, info.notAfter].map(v => new Date(v).toLocaleString()).join(" – ")],
        ["tls serial", info.serial], ["tls algorithm", info.algorithm], ["SHA-256", info.fingerprint],
    ];
    for (const [name, value] of fields) {
        $("<dt class='col-sm-3'></dt>").text(name.startsWith("tls ") ? t(name) : name).appendTo(list);
        $("<dd class='col-sm-9 text-break'></dd>").text(value || "—").appendTo(list);
    }
    if (info.warning) $("<p class='text-danger text-break'></p>").text(info.warning).appendTo(box);
}

class Certificates {
    constructor(root, api) {
        this.modal = root;
        this.api = api;
        this.name = null;
        this.q = selector => root.find(selector);
        this.info = new Map();
        this.revision = 0;
        this.reads = new Map();
        const q = this.q;
        q("#tls-panel textarea, #tls-pin").on("input", () => this.invalidate());
        q("[data-pem]").on("change", async e => {
            const input = e.currentTarget;
            const file = input.files[0];
            const field = q("#tls-" + input.dataset.pem);
            field.val("");
            this.invalidate();
            if (!file) return;
            try {
                if (file.size > 131072) throw new Error();
                const text = await file.text();
                if (input.files[0] === file) field.val(text).trigger("input");
            } catch {
                if (input.files[0] === file) q("#tls-result").addClass("text-danger").text(t("tls file error"));
            }
        });
        q("#tls-check").on("click", () => this.submit(false));
        q("#tls-install").on("click", () => this.submit(true));
    }

    // Bind each opening to the service that owns the action. An invalid node
    // must never fall back to the manager's certificate endpoint.
    open(node, returnFocus) {
        if (node !== null && (!node?.name || node.local || node.disabled || node.quarantined)) return;
        this.clear();
        this.returnFocus = returnFocus;
        this.name = node === null ? "" : node.name;
        this.q("#tls-target").text(node === null ? "PolarStar" : "LightStar · " + node.name);
        const reason = node?.legacy ? "tls node requirements"
            : node?.maintenance || node?.state === "maintenance" ? "tls node maintenance" : "";
        this.readOnly = !!reason;
        this.q("#tls-pin-group").prop("hidden", this.readOnly || !node?.insecure);
        this.q("#tls-hint").text(t(reason || "tls hint"));
        this.q("#tls-panel :input, #tls-check").prop("disabled", this.readOnly);
        this.q("#tls-current").text(t("loading") + "…");
        this.modal.modal("show");
        this.q("#tls-panel").scrollTop(0);
        this.read(this.name);
    }

    read(name) {
        const receive = info => {
            if (this.reads.get(name) !== receive) return;
            this.reads.delete(name);
            this.info.set(name, info);
            this.renderWarnings();
            if (name === this.name) {
                describe(this.q("#tls-current"), info);
                if (!this.readOnly && info.requiresFingerprint) this.q("#tls-pin-group").prop("hidden", false);
            }
        };
        this.reads.set(name, receive);
        this.api.certificate(name, "GET", undefined, receive, (_, error) => receive({error}));
    }

    invalidate() {
        this.revision++;
        this.q("#tls-result").removeClass("text-success text-danger").empty();
        this.q("#tls-preview").empty();
        this.q("#tls-install").prop("disabled", true);
    }

    clear() {
        this.q("#tls-panel textarea, #tls-panel input").val("");
        this.invalidate();
    }

    renderWarnings() {
        $("#dashboard-node-health [data-tls-for]").each((_, element) => {
            const node = element.dataset.tlsFor;
            const info = this.info.get(node);
            const days = Math.ceil((Date.parse(info?.notAfter) - Date.now()) / day);
            let status = "";
            if (info?.error) status = t("tls unavailable");
            else if (days <= 0) status = t("tls expired");
            else if (days <= 30) status = t("tls remaining").replace("{days}", days);
            else if (info?.warning || Date.parse(info?.notBefore) > Date.now()) status = t("tls verify warning");
            element.hidden = !status;
            element.classList.toggle("is-urgent", days <= 7);
            element.textContent = status && !node ? "PolarStar · " + status : status;
        });
    }

    refresh(nodes, force) {
        const names = ["", ...nodes.filter(n => n.name && !n.disabled && n.name !== "localhost").map(n => n.name)];
        const signature = JSON.stringify(names);
        this.renderWarnings();
        if (!force && signature === this.signature && Date.now() - this.updated < 300000) return;
        this.signature = signature;
        this.updated = Date.now();
        for (const key of this.info.keys()) if (!names.includes(key)) this.info.delete(key);
        for (const name of names) this.read(name);
    }

    submit(install) {
        const q = this.q;
        const name = this.name;
        if (name === null || this.readOnly || q(install ? "#tls-install" : "#tls-check").prop("disabled")) return;
        const body = {certificate: q("#tls-crt").val(), key: q("#tls-key").val()};
        this.invalidate();
        if (name && !q("#tls-pin-group").prop("hidden")) {
            const pin = q("#tls-pin").val().trim().replaceAll(":", "").toUpperCase();
            if (!/^[0-9A-F]{64}$/.test(pin) || pin !== this.info.get(name)?.fingerprint) {
                q("#tls-result").addClass("text-danger").text(t("tls pin mismatch"));
                q("#tls-pin").trigger("focus");
                return;
            }
            body.currentFingerprint = pin;
        }
        const revision = this.revision;
        q("#tls-result").text(t("loading") + "…");
        q("#tls-panel :input, #tls-check").prop("disabled", true);
        const finish = () => {
            if (revision !== this.revision) return false;
            q("#tls-panel :input, #tls-check").prop("disabled", false);
            return true;
        };
        this.api.certificate(name, install ? "PUT" : "POST", body, info => {
            if (install) {
                this.reads.delete(name);
                this.info.set(name, info);
                this.renderWarnings();
                if (this.name === name) describe(q("#tls-current"), info);
            }
            if (!finish()) return;
            if (install) {
                this.clear();
            } else {
                describe(q("#tls-preview"), info);
                q("#tls-install").prop("disabled", false);
            }
            q("#tls-result").addClass("text-success").text(t(install ? "tls installed" : "tls valid"));
        }, (_, error) => {
            if (finish()) q("#tls-result").addClass("text-danger").text(error);
        });
    }
}
