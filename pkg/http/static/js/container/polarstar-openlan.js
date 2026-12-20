import {Container} from "./container.js";
import {ClusterApi} from "../api/clusterapi.js";
import {I18N} from "../lib/i18n.js";
import {editOpenLAN, showOpenLANLease} from "../widget/network/openlanconnection.js";

// Used only to match a displayed network with a pushed route. The manager
// resolves each selected node again for both the preview and the write.
function prefixOf(network) {
    const octets = String(network.address || "").split(".");
    let bits = Number(network.prefix);
    if (!bits && network.netmask) {
        const mask = network.netmask.split(".").map(n => Number(n).toString(2).padStart(8, "0")).join("");
        if (/^1+0+$/.test(mask) && mask.length === 32) bits = mask.indexOf("0");
    }
    if (!Number.isInteger(bits) || bits < 16 || bits > 30 || octets.length !== 4 ||
        octets.some(n => !/^\d+$/.test(n) || Number(n) > 255)) return "";
    return octets.map((n, i) => Number(n) & (255 << Math.min(8, Math.max(0, (i+1)*8-bits))))
        .join(".") + "/" + bits;
}

function snatLabel(mode) {
    return mode === "disable" ? I18N.i("disabled") : mode === "openvpn" ? "scope · openvpn" : mode;
}

function routeText(route) {
    return route.prefix + " → " + route.nexthop + " · " + route.metric;
}

export class OpenLAN extends Container {
    constructor(props) {
        super(props);
        this.title("OpenLAN");
        this.api = new ClusterApi({silent: true});
        this.root = $(this.parent).html(this.compile(`
        <div id="openlan" class="polarstar-page">
          <div class="card shadow">
            <div class="card-header">
              <div class="row align-items-center">
                <div class="col-auto mr-2">
                  <a class="btn btn-outline-dark btn-sm" href="#/networks" id="ol-back">
                    <i class="bi bi-arrow-left" aria-hidden="true"></i>{{'tab networks' | i}}
                  </a>
                </div>
                <div class="col" style="min-width: 7rem">
                  <div class="page-head">
                    <span class="page-mark tone-emerald"><i class="bi bi-shield-lock" aria-hidden="true"></i></span>
                    <span class="page-head-text">
                      <span class="page-head-line">
                        <span class="page-head-title">OpenLAN</span>
                      </span>
                      <span class="page-head-desc">{{'ol description' | i}}</span>
                    </span>
                  </div>
                </div>
                <div class="col-auto">
                  <button id="ol-edit" type="button" class="btn btn-outline-dark btn-sm">
                    <i class="bi bi-gear" aria-hidden="true"></i>{{'ol settings' | i}}
                  </button>
                  <button id="ol-refresh" type="button" class="btn btn-outline-dark btn-sm">
                    <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'refresh' | i}}
                  </button>
                </div>
              </div>
            </div>
            <div class="card-body">
              <div id="ol-message" role="status"></div>
              <div id="ol-body"></div>
              <div id="ol-review" class="modal" tabindex="-1" role="dialog" aria-labelledby="ol-review-title"></div>
            </div>
          </div>
        </div>`)).find("#openlan");
        this.root.find("#ol-refresh").on("click", () => this.load());
        this.root.find("#ol-edit").on("click", () => {
            if (!this.busy) editOpenLAN(this, () => this.load(true), this.missingNetwork);
        });
        this.load();
    }

    destroy() {
        this.root.find("#ol-review.show").modal("hide");
        this.dead = true;
    }

    message(text, type = "info") {
        this.root.find("#ol-message").attr("class", text ? "alert alert-" + type : "").text(text);
    }

    load(saved = false) {
        this.missingNetwork = false;
        const refresh = this.root.find("#ol-refresh,#ol-edit").prop("disabled", true);
        this.root.find("#ol-body").empty();
        this.message(I18N.i("loading"));
        this.api.openLAN(state => {
            if (this.dead) return;
            const show = (items, partial) => {
                if (this.dead) return;
                refresh.prop("disabled", false);
                this.message(partial ? I18N.i("ol partial") : saved ? I18N.i("ol saved") : "",
                    partial ? "warning" : "success");
                this.show(state, items, partial);
            };
            this.api.networks(resp => show(resp.items || [], !!resp.metadata?.partial || !!resp.errors?.length),
                () => show([], true));
        }, (e, reason) => {
            if (this.dead) return;
            refresh.prop("disabled", false);
            this.missingNetwork = e.responseJSON?.error?.code === "openlan_network_missing";
            this.message(this.missingNetwork ? I18N.i("ol missing") : e.status === 404 ? I18N.i("ol setup") : reason, "warning");
        });
    }

    show(state, items, partial) {
        const host = state.hostPolicy;
        const vpn = state.openvpn;
        const routes = state.routes || [];
        const networks = new Map(items.filter(n => n.name === "private" && !n.managed).map(n => [n.node, n]));
        const names = host ? Object.keys(host.nodes) : [...networks.keys()];
        const rows = names.sort().map(name => {
            const network = networks.get(name);
            const prefix = network && prefixOf(network);
            const pinned = host?.nodes[name];
            const subnet = pinned?.prefix || prefix;
            const route = routes.find(r => r.prefix === subnet);
            const ready = !!prefix && prefix === subnet && network.mode === "nat" && network.state === "active";
            const local = pinned?.nexthop === "local";
            return {name, subnet: subnet || "—", ready, selected: !!route,
                link: network ? "#/networks/" + encodeURIComponent(name) + "/private" : "",
                via: local ? I18N.i("ol direct") : route?.nexthop || pinned?.nexthop || "—",
                metric: route?.metric || "—"};
        });
        const unknown = routes.filter(r => !rows.some(row => row.subnet === r.prefix));
        const incomplete = partial || unknown.length > 0 || rows.some(r => r.selected && !r.ready);
        const stats = [
            {icon: "bi-broadcast", label: "OpenVPN", value: !vpn ? I18N.i("disabled") :
                vpn.state === "running" ? I18N.i("running") : vpn.state === "stopped" ? I18N.i("ol stopped") : vpn.state || "—",
                active: vpn?.state === "running"},
            {icon: "bi-hdd-network", label: I18N.i("ol listener"), value: vpn ? vpn.listen + " / TCP" : "—"},
            {icon: "bi-diagram-3", label: I18N.i("ol pool"), value: vpn?.subnet || "—"},
            {icon: "bi-signpost-2", label: "SNAT", value: snatLabel(state.snat)},
        ];
        const form = this.root.find("#ol-body").html(this.compile(`
          <div class="mb-3 d-flex align-items-center flex-wrap">
            <div class="mr-auto">{{'ol belongs' | i}} <strong>{{network}}</strong>
            {{if bridge}} · {{'ol bridge' | i}} <code>{{bridge}}</code>{{/if}}
            <div class="small text-muted">{{'ol bridge hint' | i}}</div></div>
            {{if !vpn}}<button id="ol-create-vpn" type="button" class="btn btn-sm btn-outline-dark ml-2">{{'ol create vpn' | i}}</button>{{/if}}
          </div>
          <div class="row mx-0 mb-4 rounded ol-overview">
            {{each stats stat}}
            <div class="col-12 col-sm-6 col-xl-3 py-3">
              <div class="small text-muted mb-1"><i class="bi {{stat.icon}} mr-1"></i>{{stat.label}}</div>
              <strong class="{{if stat.active}}text-success{{/if}}">{{stat.value}}</strong>
            </div>
            {{/each}}
          </div>
          <section id="ol-account" class="d-flex align-items-center flex-wrap mb-4" aria-label="{{'ol account' | i}}">
            <div id="ol-lease" class="d-flex align-items-center flex-wrap flex-grow-1" role="status"></div>
          </section>
          <form id="ol-form">
            <div class="d-flex align-items-center flex-wrap mb-2">
              <strong class="mr-auto">{{'ol routes' | i}} · {{count}}</strong>
              <span class="text-muted small">{{if host}}{{'ol pinned' | i}}{{else}}{{'ol isolated' | i}}{{/if}}</span>
            </div>
            <div class="table-responsive">
              <table class="table table-hover table-sm">
                <thead><tr><th>{{'ol push' | i}}</th><th>{{'node' | i}}</th><th>{{'ol private' | i}}</th>
                  <th>{{'ol next' | i}}</th><th>Metric</th><th>{{'status' | i}}</th></tr></thead>
                <tbody>
                {{each rows row}}
                  <tr>
                    <td><input name="node" type="checkbox" value="{{row.name}}" aria-label="{{row.name}}"
                      {{if row.selected}}checked{{/if}} {{if !row.ready}}disabled{{/if}}></td>
                    <td>{{if row.link}}<a href="{{row.link}}">{{row.name}}</a>{{else}}{{row.name}}{{/if}}</td>
                    <td class="text-monospace">{{row.subnet}}</td><td>{{row.via}}</td><td>{{row.metric}}</td>
                    <td>{{if !row.ready}}<span class="text-warning">{{'ol mismatch' | i}}</span>
                        {{else if row.selected}}<span class="text-success">{{'ol published' | i}}</span>
                        {{else}}<span class="text-muted">{{'ol available' | i}}</span>{{/if}}</td>
                  </tr>
                {{/each}}
                {{each unknown route}}
                  <tr><td>—</td><td>—</td><td>{{route.prefix}}</td><td>{{route.nexthop}}</td><td>{{route.metric}}</td>
                    <td class="text-warning">{{'ol unmatched' | i}}</td></tr>
                {{/each}}
                {{if !rows.length && !unknown.length}}
                  <tr><td colspan="6" class="text-muted text-center py-3">{{'ol empty' | i}}</td></tr>
                {{/if}}
                </tbody>
              </table>
            </div>
            {{if incomplete}}<p class="text-warning">{{'ol blocked' | i}}</p>{{/if}}
            <div class="form-row align-items-end">
              <div class="form-group col-lg-2"><label for="ol-enabled">OpenVPN</label>
                <select id="ol-enabled" class="form-control form-control-sm">
                  <option value="on">{{'enabled' | i}}</option><option value="off" {{if !vpn}}selected{{/if}}>{{'disabled' | i}}</option>
                </select>
              </div>
              <div class="form-group col-lg-3"><label for="ol-listen">{{'ol listener' | i}}</label>
                <input id="ol-listen" value="{{listen}}" class="form-control form-control-sm" placeholder=":1194"
                    autocomplete="off" required aria-describedby="ol-listen-hint">
              </div>
              <div class="form-group col-lg-3"><label for="ol-subnet">{{'ol pool' | i}}</label>
                <input id="ol-subnet" value="{{subnet}}" class="form-control form-control-sm" placeholder="10.93.0.0/24"
                  {{if host}}readonly{{/if}} required>
              </div>
              <div class="form-group col-lg-2"><label for="ol-snat">SNAT</label>
                <select id="ol-snat" class="form-control form-control-sm">
                  <option value="disable">{{'disabled' | i}}</option>
                  <option value="openvpn" {{if switchSNAT}}selected{{/if}}>{{openvpnScope}}</option>
                </select>
              </div>
              <div class="form-group col-lg-2">
                <button id="ol-preview" class="btn btn-sm btn-outline-dark btn-block" type="submit">
                  <i class="bi bi-eye"></i> {{'ol preview' | i}}
                </button>
              </div>
            </div>
            <p class="small text-muted mb-1" id="ol-listen-hint">{{'ol bind hint' | i}}</p>
            <p class="small text-muted mb-0"><i class="bi bi-key mr-1"></i>{{'ol ssh' | i}}</p>
          </form>`, {host, vpn, rows, stats, network: state.network || "polar", bridge: state.bridgeAddress || host?.bridge,
            count: routes.length, unknown, incomplete, openvpnScope: snatLabel("openvpn"),
            listen: (vpn?.listen || host?.listen || ":1194").replace(/^0\.0\.0\.0:/, ":"),
            subnet: host?.vpn || vpn?.subnet || "", switchSNAT: !vpn || state.snat === "openvpn"})).find("form");
        showOpenLANLease(this, this.root.find("#ol-lease"), {canDownload: vpn?.state === "running"});
        const enabled = () => form.find("#ol-enabled").val() === "on";
        const toggle = () => {
            form.find("[name=node]").each((i, el) => { el.disabled = !enabled() || !rows[i].ready; });
            form.find("#ol-subnet,#ol-listen").prop("disabled", !enabled());
            form.find("#ol-snat").prop("disabled", !enabled() || !!host);
            form.find("#ol-preview").prop("disabled", incomplete || (!enabled() && !vpn && !routes.length));
        };
        form.find("#ol-enabled").on("change", toggle);
        this.root.find("#ol-create-vpn").on("click", () => {
            if (this.busy) return;
            form.find("#ol-enabled").val("on").trigger("change");
            form.find(host ? "#ol-preview" : "#ol-subnet").trigger("focus");
        });
        toggle();
        form.on("submit", e => {
            e.preventDefault();
            if (incomplete || this.busy) return;
            const body = {
                nodes: enabled() ? form.find("[name=node]:checked").map((_, el) => el.value).get() : [],
                openvpnSubnet: enabled() ? form.find("#ol-subnet").val().trim() : "",
                listen: enabled() ? form.find("#ol-listen").val().trim() : "",
                snat: enabled() ? form.find("#ol-snat").val() : "disable",
            };
            if (enabled() && (!body.openvpnSubnet || !body.listen)) return;
            this.busy = true;
            form.find(":input").prop("disabled", true);
            this.root.find("#ol-refresh").prop("disabled", true);
            this.message(I18N.i("ol checking"));
            const unlock = () => {
                this.busy = false;
                form.find(":input").prop("disabled", false);
                this.root.find("#ol-refresh").prop("disabled", false);
                toggle();
            };
            this.api.previewOpenLAN(body, plan => {
                if (this.dead) return;
                this.message("");
                this.review(body, plan, unlock);
            }, (_, reason) => {
                if (this.dead) return;
                unlock();
                this.message(reason, "danger");
            });
        });
    }

    review(body, plan, unlock) {
        const current = plan.current, desired = plan.desired;
        const before = (current.routes || []).map(routeText);
        const after = (desired.routes || []).map(routeText);
        const added = after.filter(item => !before.includes(item));
        const removed = before.filter(item => !after.includes(item));
        const endpoint = v => v ? v.listen + " · " + v.subnet : I18N.i("disabled");
        const dialog = this.root.find("#ol-review");
        dialog.html(this.compile(`
          <div class="modal-dialog modal-dialog-centered modal-lg" role="document">
            <div class="modal-content">
              <div class="modal-header"><strong id="ol-review-title">{{'ol review' | i}}</strong></div>
              <div class="modal-body">
                <div class="table-responsive"><table class="table table-sm">
                  <thead><tr><th></th><th>{{'ol current' | i}}</th><th>{{'ol desired' | i}}</th></tr></thead>
                  <tbody>
                    <tr><th>OpenVPN</th><td>{{oldVPN}}</td><td>{{newVPN}}</td></tr>
                    <tr><th>SNAT</th><td>{{oldSNAT}}</td><td>{{newSNAT}}</td></tr>
                  </tbody>
                </table></div>
                {{each added route}}<div class="text-success">+ {{route}}</div>{{/each}}
                {{each removed route}}<div class="text-danger">− {{route}}</div>{{/each}}
                {{if !removed.length && !added.length}}<div class="text-muted">{{'ol unchanged' | i}}</div>{{/if}}
                {{if all}}<p class="mt-3 text-warning">{{'ol wildcard' | i}}</p>{{/if}}
                {{if stop}}<p class="mt-3 text-danger">{{'ol stop' | i}}</p>
                {{else if restart}}<p class="mt-3 text-warning">{{'ol restart' | i}}</p>{{/if}}
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-sm btn-outline-dark" data-dismiss="modal">{{'cancel' | i}}</button>
                <button type="button" id="ol-confirm" class="btn btn-sm btn-outline-dark">
                  {{'apply' | i}}
                </button>
              </div>
            </div>
          </div>`, {oldVPN: endpoint(current.openvpn), newVPN: endpoint(desired.openvpn),
            oldSNAT: snatLabel(current.snat), newSNAT: snatLabel(desired.snat), added, removed,
            all: desired.openvpn?.listen?.startsWith("0.0.0.0:"),
            stop: !desired.openvpn, restart: current.openvpn && (added.length || removed.length ||
                endpoint(current.openvpn) !== endpoint(desired.openvpn))}));
        let applying = false;
        dialog.one("hidden.bs.modal", () => { if (!applying) unlock(); });
        dialog.find("#ol-confirm").prop("disabled", !plan.revision).one("click", () => {
            applying = true;
            dialog.modal("hide");
            this.message(I18N.i("ol applying"));
            this.api.applyOpenLAN({...body, revision: plan.revision}, () => {
                if (this.dead) return;
                this.busy = false;
                this.load(true);
            }, (e, reason) => {
                if (this.dead) return;
                this.root.find("#ol-refresh").prop("disabled", false);
                this.busy = false;
                this.message(e.responseJSON?.error?.code === "openlan_changed" ? I18N.i("ol changed") : reason, "danger");
            });
        });
        dialog.modal("show");
    }
}
