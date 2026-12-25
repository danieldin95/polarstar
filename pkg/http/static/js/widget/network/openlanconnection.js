import {I18N} from "../../lib/i18n.js";
import {formatTime} from "../../lib/time.js";

// Connection settings remain reachable even when the current token is expired.
// Only the operator's input ever populates the two password fields.
export function editOpenLAN(page, saved) {
    const parent = $(page.parent);
    if (parent.find("#ol-connection").length) return;
    const modal = $('<div id="ol-connection" class="modal" role="dialog" tabindex="-1" aria-labelledby="ol-title"></div>')
        .appendTo(parent);
    modal.html(page.compile(`
        <div class="modal-dialog modal-dialog-centered modal-lg" role="document">
          <div class="modal-content">
            <div class="modal-header">
              <strong id="ol-title"><i class="bi bi-shield-lock mr-2"></i>OpenLAN · {{'ol settings' | i}}</strong>
              <button type="button" class="btn btn-sm btn-outline-dark" data-dismiss="modal" aria-label="{{'cancel' | i}}"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
            </div>
            <div class="modal-body">
              <div id="ol-access-fields"></div>
              <div id="ol-feedback" role="status" class="small">{{'loading' | i}}</div>
            </div>
            <div class="modal-footer">
              <small class="mr-auto text-muted text-break" data-test-source></small>
              <button class="btn btn-sm btn-outline-dark" data-dismiss="modal">{{'cancel' | i}}</button>
              <button id="ol-test" class="btn btn-sm btn-outline-dark" disabled>{{'ol test' | i}}</button>
              <button id="ol-save" class="btn btn-sm btn-outline-dark" disabled>{{'ol test save' | i}}</button>
            </div>
          </div>
        </div>`));
    modal.find("[data-test-source]").text(`${I18N.i("repository test node")} · PolarStar · ${location.host}`);
    const message = (text, tone = "muted") => modal.find("#ol-feedback").attr("class", "small text-" + tone).text(text);
    const failure = (e, reason) => e.status === 404 ? message(I18N.i("ol setup")) : message(reason, "danger");
    modal.one("hidden.bs.modal", () => {
        modal.find(":input").val("");
        modal.modal("dispose").remove();
    }).modal({backdrop: "static", keyboard: false});
    page.api.openLANConnection(info => {
        if (!modal[0].isConnected) return;
        const first = info.manual && !info.custom;
        modal.find("#ol-access-fields").html(page.compile(`
          <p>{{'ol belongs' | i}} <strong>{{network}}</strong>
            <span id="ol-current-bridge" hidden> · {{'ol bridge' | i}} <code></code></span>
          </p>
          {{if manual}}<p class="small text-muted mb-1">{{'ol isolated setup' | i}}</p>{{/if}}
          <div class="form-group">
            <label for="ol-url">OpenLAN API URL</label>
            <input type="url" id="ol-url" class="form-control form-control-sm" autocomplete="off"
                value="{{url}}" placeholder="https://openlan.example.org:10000">
            <small class="text-muted">{{'ol url hint' | i}}</small>
          </div>
          <div class="form-group">
            <label for="ol-token">Token · network-admin</label>
            <input id="ol-token" class="form-control form-control-sm" type="password"
                autocomplete="new-password" {{if first}}required{{else}}placeholder="{{'ol keep' | i}}"{{/if}}>
            <small id="ol-reuse-token" class="text-warning" role="status" hidden>{{'ol reuse token' | i}}</small>
          </div>
          <div class="form-group">
            <label class="mb-0"><input type="checkbox" id="ol-insecure" {{if insecure}}checked{{/if}}> {{'ol insecure' | i}}</label>
            <small class="d-block text-muted">{{'ol insecure hint' | i}}</small>
          </div>
          <details class="mb-3" {{if first}}open{{/if}}>
            <summary>CA · PEM · {{'optional' | i}}{{if customCA}} · {{'ol customized' | i}}{{/if}}</summary>
            <textarea class="form-control form-control-sm mt-2" rows="3" id="ol-ca" aria-label="CA PEM"
                spellcheck="false" autocomplete="off" placeholder="{{'ol ca hint' | i}}"></textarea>
          </details>
          {{if custom && !manual}}
            <label class="mb-3"><input id="ol-reset" type="checkbox"> {{'ol reset' | i}} · {{defaultURL}}</label>
          {{/if}}
          <div id="ol-create-box" class="alert alert-warning" hidden>
            <strong>{{'ol create hint' | i}}</strong>
            <p class="small mb-2">{{'ol elevated' | i}}</p>
            <label for="ol-once">{{'ol temporary' | i}}</label>
            <input type="password" id="ol-once" class="form-control form-control-sm mb-2" autocomplete="new-password">
            <button type="button" id="ol-create" class="btn btn-sm btn-outline-dark">
                {{'ol create' | i}} · {{network}} · <span></span>
            </button>
          </div>`, {...info, first}));
        const showNetwork = ({bridge, networkMissing} = {}) => {
            modal.find("#ol-current-bridge").prop("hidden", !bridge).find("code").text(bridge || "");
            modal.find("#ol-create-box").prop("hidden", !networkMissing);
            modal.find("#ol-create span").text(networkMissing ? info.createBridge : "");
        };
        showNetwork(info);
        const reset = () => modal.find("#ol-reset").is(":checked");
        const insecure = () => modal.find("#ol-insecure").is(":checked");
        const input = id => modal.find(id).val().trim();
        let busy = false;
        const lock = active => {
            busy = active;
            modal.find(":input").prop("disabled", active);
            modal.find("#ol-url,#ol-token,#ol-insecure").prop("disabled", active || reset());
            modal.find("#ol-ca").prop("disabled", active || reset() || insecure());
        };
        lock(false);
        message("");
        modal.find("#ol-url,#ol-token,#ol-ca,#ol-insecure,#ol-reset").on("input change", () => {
            lock(false);
            showNetwork();
            const url = input("#ol-url");
            const reuse = !first && !reset() && url && url !== info.url && !input("#ol-token") &&
                !(insecure() && !info.insecure) && (insecure() || !input("#ol-ca"));
            modal.find("#ol-reuse-token").prop("hidden", !reuse);
            modal.find("#ol-once").val("");
            message("");
        });
        modal.find("#ol-test,#ol-save,#ol-create").on("click", e => {
            if (busy) return;
            const action = e.currentTarget.id;
            const body = reset() ? {reset: true} :
                {url: input("#ol-url"), token: input("#ol-token"), insecure: insecure(), ca: insecure() ? "" : input("#ol-ca")};
            if (first && (!body.url || !body.token)) {
                message(I18N.i("ol credentials required"), "danger");
                return;
            }
            if (action === "ol-create") body.createToken = input("#ol-once");
            const call = {"ol-test":"testOpenLANConnection", "ol-save":"saveOpenLANConnection",
                "ol-create":"createOpenLANNetwork"}[action];
            lock(true);
            message(I18N.i("loading"));
            page.api[call](body, result => {
                if (!modal[0].isConnected) return;
                if (action === "ol-save") {
                    document.documentElement.dataset.openlanEnabled = "true";
                    modal.modal("hide");
                    saved();
                    return;
                }
                lock(false);
                showNetwork(result);
                modal.find("#ol-once").val("");
                message(I18N.i(action === "ol-create" ? "ol created" : "ol tested"), "success");
            }, (err, reason) => {
                if (!modal[0].isConnected) return;
                lock(false);
                modal.find("#ol-once").val("");
                const code = err.responseJSON?.error?.code;
                showNetwork({networkMissing: code === "openlan_network_missing"});
                if (code === "openlan_network_missing") {
                    message("");
                } else if (code === "openlan_token_required") {
                    message(I18N.i("ol token required"), "danger");
                } else {
                    failure(err, reason);
                }
            });
        });
    }, failure);
}

// Date-only arithmetic must not gain or lose an hour at a browser DST change.
// The server sets the base and the limit using the Switch's calendar.
function renewOpenLANLease(page, lease, expires, done, failed) {
    const parent = $(page.parent);
    if (parent.find("#ol-renew-modal").length) return;
    const {baseDate, defaultDate, maxDate} = lease.renewal;
    const day = 86400000;
    const base = Date.parse(baseDate);
    const toDate = n => new Date(base + n * day).toISOString().slice(0, 10);
    const toDays = value => (Date.parse(value) - base) / day;
    const dialog = $('<div class="modal" id="ol-renew-modal" role="dialog" tabindex="-1" aria-labelledby="ol-renew-title"></div>')
        .appendTo(parent);
    dialog.html(page.compile(`
      <div class="modal-dialog modal-dialog-centered" role="document">
        <form class="modal-content" novalidate>
          <div class="modal-header">
            <strong id="ol-renew-title"><i class="bi bi-calendar-plus mr-2" aria-hidden="true"></i>{{'ol renew title' | i}}</strong>
            <button type="button" class="btn btn-sm btn-outline-dark" data-dismiss="modal" aria-label="{{'cancel' | i}}"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
          </div>
          <div class="modal-body">
            <div class="d-flex flex-wrap justify-content-between mb-3">
              <div class="mr-3"><div class="small text-muted">{{'ol account' | i}}</div><strong>{{account}}</strong></div>
              <div><div class="small text-muted">{{if expired}}{{'ol expired' | i}}{{else}}{{'ol lease' | i}}{{/if}}</div>{{expires}}</div>
            </div>
            <div class="form-row">
              <div class="form-group col-sm-5">
                <label for="ol-renew-days">{{'ol renew days' | i}}</label>
                <input type="number" id="ol-renew-days" class="form-control" min="1" max="{{maxDays}}"
                       step="1" value="{{days}}" required aria-describedby="ol-renew-range">
              </div>
              <div class="form-group col-sm-7">
                <label for="ol-renew-date">{{'ol renew date' | i}}</label>
                <input type="date" id="ol-renew-date" class="form-control" min="{{minDate}}" max="{{maxDate}}"
                       value="{{defaultDate}}" required aria-describedby="ol-renew-range">
              </div>
            </div>
            <div id="ol-renew-range" class="small text-muted">{{'ol renew range' | i}} {{minDate}} – {{maxDate}}</div>
            <div class="small text-muted">{{'ol keep profile' | i}}</div>
            <div id="ol-renew-error" class="small text-danger mt-1" role="alert"></div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-sm btn-outline-dark" data-dismiss="modal">{{'cancel' | i}}</button>
            <button type="submit" class="btn btn-sm btn-outline-dark" id="ol-renew-confirm">{{'ol renew confirm' | i}}</button>
          </div>
        </form>
      </div>`, {account: lease.account, expired: lease.expired, expires, defaultDate, maxDate,
          minDate: toDate(1), days: toDays(defaultDate), maxDays: toDays(maxDate)}));
    const days = dialog.find("#ol-renew-days")[0];
    const date = dialog.find("#ol-renew-date")[0];
    const submit = dialog.find("#ol-renew-confirm");
    const message = dialog.find("#ol-renew-error");
    let pending = false;
    const validate = () => {
        const valid = days.validity.valid && date.validity.valid && days.valueAsNumber === toDays(date.value);
        submit.prop("disabled", pending || !valid);
        message.text(valid ? "" : I18N.i("ol renew invalid"));
        return valid;
    };
    $(days).on("input change", () => {
        date.value = days.validity.valid ? toDate(days.valueAsNumber) : "";
        validate();
    });
    $(date).on("input change", () => {
        days.value = date.validity.valid ? toDays(date.value) : "";
        validate();
    });
    dialog.find("form").on("submit", e => {
        e.preventDefault();
        if (pending || !validate()) return;
        pending = true;
        dialog.find(":input").prop("disabled", true);
        page.api.renewOpenLANLease(lease.leaseTime, date.value, result => {
            dialog.modal("hide");
            done(result);
        }, (e, reason) => {
            if (e.responseJSON?.error?.code === "openlan_lease_changed") {
                dialog.modal("hide");
                failed(e, reason);
                return;
            }
            pending = false;
            dialog.find(":input").prop("disabled", false);
            message.text(e.status === 422 ? I18N.i("ol renew invalid") : reason);
        });
    });
    dialog.one("hidden.bs.modal", () => dialog.modal("dispose").remove())
        .modal({backdrop: "static", keyboard: false});
}


// Keep unsaved route and listener edits when the account changes.
export function showOpenLANLease(page, row, options = {}) {
    if (!row.length) return;
    const {summary = false, guestAccess = false} = options;
    let canDownload = options.canDownload === true;
    const request = {};
    const current = () => row[0].isConnected && row.data("leaseRequest") === request;
    const refresh = () => {
        if (current()) showOpenLANLease(page, row, options);
    };
    const addDownload = () => {
        if (!canDownload) return;
        $(page.compile(`
          <button type="button" class="btn btn-sm btn-outline-dark text-nowrap my-1" id="ol-download">
            <i class="bi bi-download" aria-hidden="true"></i> {{'ol download' | i}}
          </button>`)).on("click", () => {
            if (!page.busy) downloadOpenVPN(page, refresh);
        }).appendTo(row);
    };
    row.data("leaseRequest", request).text(I18N.i("loading"));
    const failed = (e, reason) => {
        if (!current()) return;
        const changed = e.responseJSON?.error?.code === "openlan_lease_changed";
        if (summary && !changed) {
            row.text(I18N.i("ol account") + " · " + I18N.i("ol unavailable"));
            return;
        }
        row.empty().append($("<span class='text-danger mr-2'>").text(changed ? I18N.i("ol lease changed") : reason));
        $("<button type='button' class='btn btn-sm btn-outline-dark'>").text(I18N.i("refresh"))
            .on("click", refresh).appendTo(row);
        if (!summary) addDownload();
    };
    const render = (lease, renewed = false) => {
        if (!current()) return;
        if (guestAccess) canDownload = lease.canDownload === true;
        const client = lease.client;
        const online = client?.state === "online";
        const login = online ? "ol client online" : client?.state === "offline" ? "ol client offline" : "ol client unknown";
        const expires = lease.leaseTime && new Intl.DateTimeFormat($.i18n().locale, {
            year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
            hourCycle: "h23", timeZoneName: "shortOffset",
        }).format(new Date(lease.leaseTime));
        row.html(page.compile(`
          <div class="mr-auto py-1 pr-4" style="min-width:0">
            <div class="d-flex flex-wrap align-items-baseline mb-1">
              <span class="small text-muted mr-2"><i class="bi bi-person mr-1" aria-hidden="true"></i>{{'ol account' | i}}</span>
              <strong class="text-break">{{account}}</strong>
              {{if exists}}
              <span data-vpn-login class="small ml-2 {{if online}}text-success{{else}}text-muted{{/if}}">
                <i class="bi bi-circle-fill" aria-hidden="true"></i> {{login}}
              </span>
              {{/if}}
            </div>
            {{if online}}
            <div class="small text-muted text-break" data-vpn-session>
              {{if client.address}}<span class="mr-2">VPN IP · {{client.address}}</span>{{/if}}
              {{if connectedAt}}{{'ol connected at' | i}} · {{connectedAt}}{{/if}}
            </div>
            {{/if}}
            {{if guestAccess && !canDownload}}<div class="small text-muted">{{'ol guest setup' | i}}</div>{{/if}}
            <div class="small {{if expired}}text-danger{{else}}text-muted{{/if}}">
              {{if expires}}
                {{if expired}}{{'ol expired' | i}}{{else}}{{'ol lease' | i}}{{/if}} ·
                <time datetime="{{leaseTime}}">{{expires}}</time>
              {{else if exists}}
                {{'ol no expiry' | i}}
              {{else if canDownload}}
                {{'ol initial lease' | i}}
              {{else}}
                {{'ol not issued' | i}}
              {{/if}}
            </div>
            {{if expires && !renewal}}<div class="small text-muted">{{'ol renew capped' | i}}</div>{{/if}}
            {{if renewed}}<div class="small text-success">{{'ol renewed' | i}}</div>{{/if}}
          </div>
          {{if exists}}
          <button type="button" id="ol-renew" class="btn btn-sm btn-outline-dark text-nowrap my-1 {{if !summary}}mr-2{{/if}}"
                  {{if !renewal}}disabled{{/if}} title="{{hint}}">
            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i> {{'ol renew' | i}}
          </button>
          {{/if}}`, {...lease, expires, renewed, summary, guestAccess, canDownload, online, login: I18N.i(login),
              connectedAt: formatTime(client?.connectedAt), hint: I18N.i(lease.renewal ? "ol keep profile" :
              expires ? "ol renew capped" : "ol no expiry")}));
        if (!summary || !lease.exists) addDownload();
        if (lease.renewal) {
            row.find("#ol-renew").on("click", () =>
                renewOpenLANLease(page, lease, expires, result => render(result, true), failed));
        }
    };
    page.api.openLANLease(render, failed);
}


// A profile contains a newly generated password. Only a confirmed POST
// rotates it. Never put credentials in a link, local storage or a toast.
function downloadOpenVPN(page, onDownloaded) {
    const parent = $(page.parent);
    if (parent.find("#ol-download-modal").length) return;
    const dialog = $('<div class="modal" id="ol-download-modal" role="dialog" tabindex="-1" aria-labelledby="ol-download-title"></div>')
        .appendTo(parent);
    dialog.html(page.compile(`
      <div class="modal-dialog modal-dialog-centered" role="document">
        <div class="modal-content">
          <div class="modal-header"><strong id="ol-download-title">{{'ol download' | i}}</strong></div>
          <div class="modal-body">
            <fieldset class="mb-3">
              <legend class="h6">{{'ol profile format' | i}}</legend>
              <div class="form-check mb-2">
                <input class="form-check-input" type="radio" name="ol-format" id="ol-inline" value="inline" checked>
                <label class="form-check-label" for="ol-inline">
                  <strong>{{'ol inline' | i}}</strong> · polar.ovpn
                  <span class="d-block small text-muted">{{'ol inline hint' | i}}</span>
                </label>
              </div>
              <div class="form-check">
                <input class="form-check-input" type="radio" name="ol-format" id="ol-compatible" value="compatible">
                <label class="form-check-label" for="ol-compatible">
                  <strong>{{'ol compatible' | i}}</strong> · polar.zip
                  <span class="d-block small text-muted">{{'ol compatible hint' | i}}</span>
                </label>
              </div>
            </fieldset>
            <p class="text-warning font-weight-bold">{{'ol rotate' | i}}</p>
            <p>{{'ol renewal hint' | i}}</p>
            <p class="mb-0 small">{{'ol protect' | i}}</p>
            <div id="ol-download-error" class="text-danger mt-2" role="alert"></div>
          </div>
          <div class="modal-footer">
            <button class="btn btn-sm btn-outline-dark" data-dismiss="modal">{{'cancel' | i}}</button>
            <button class="btn btn-sm btn-outline-dark" id="ol-issue"><i class="bi bi-download"></i> {{'ol issue' | i}}</button>
          </div>
        </div>
      </div>`));
    dialog.one("hidden.bs.modal", () => dialog.modal("dispose").remove())
        .modal({backdrop: "static", keyboard: false});
    dialog.find("#ol-issue").on("click", async () => {
        const compatible = dialog.find("#ol-compatible").is(":checked");
        const path = "/cluster/openlan/profile" + (compatible ? "?format=compatible" : "");
        const type = compatible ? "application/zip" : "application/x-openvpn-profile";
        const download = compatible ? "polar.zip" : "polar.ovpn";
        dialog.find("button, input").prop("disabled", true);
        try {
            const response = await fetch(page.api.url(path), {
                method: "POST", headers: {"X-PolarStar-Profile": "rotate"}, cache: "no-store", redirect: "error",
            });
            if (!response.ok || response.headers.get("Content-Type")?.split(";")[0].trim() !== type) {
                const data = await response.json().catch(() => ({}));
                throw new Error(data.error?.message || I18N.i("ol unavailable"));
            }
            const href = URL.createObjectURL(await response.blob());
            const link = $("<a>").attr({href, download}).appendTo(document.body);
            link[0].click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(href), 30000);
            dialog.modal("hide");
            onDownloaded();
        } catch (err) {
            dialog.find("#ol-download-error").text(err.message);
            dialog.find("button, input").prop("disabled", false);
        }
    });
}
