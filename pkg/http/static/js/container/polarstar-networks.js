import {visibilityText, sharedReadOnly} from "../widget/common/visibility.js";
import {removeClusterNetwork} from "../widget/network/removal.js";
import {PolarStarPage, stateClass, stateLabel} from "./polarstar-guests.js";
import {I18N} from "../lib/i18n.js";
import {Alert} from "../lib/alert.js";
import {Permission} from "../lib/permission.js";
import {dnsFields, readDNS, openNetworkDNS} from "../widget/network/polarstardns.js";
import {editOpenLAN, showOpenLANLease} from "../widget/network/openlanconnection.js";
import {OwnerDialog} from "../widget/common/ownerdialog.js";

// Virtual networks aggregated across nodes. Start/stop and remove are routed by
// the manager to the owning node; a network is node-scoped, so the row carries
// its node next to the name.
export class Networks extends PolarStarPage {
    // {
    //    parent: "#container",
    // }
    constructor(props) {
        super(Object.assign({
            parent: "#container",
            title: "virtual networks",
            description: "cluster networks description",
            icon: "bi-diagram-3",
            tone: "tone-emerald",
            filter: "filter cluster networks",
            loading: "loading cluster networks",
            empty: "no cluster networks",
            failed: "failed to load cluster networks",
            count: "cluster networks count",
        }, props || {}));
        this.writer = Permission.canWriteNetworks();
        this.render();
        this.loading();
    }

    toolbar() {
        if (!this.writer) {
            return "";
        }
        return `
        <button id="create" type="button" class="btn btn-outline-info btn-sm mr-2">
            <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'create network' | i}}
        </button>`;
    }

    modals() {
        if (!this.writer) {
            return "";
        }
        return `<div id="create-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true"></div>
        <div id="dns-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true"></div>
        <div id="edit-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true"></div>`;
    }

    loading() {
        this.guestAccess = Permission.isManagerGuestSession();
        if (this.guestAccess || (Permission.isAdmin() && Permission.has("admin"))) {
            const configurable = !this.guestAccess && document.documentElement.dataset.openlanConfigurable === "true";
            this.access = $(this.compile(`
              <section id="access-network" class="card shadow mb-3" aria-labelledby="access-title">
                <div class="card-header">
                  <div class="page-head flex-wrap">
                    <span class="page-mark tone-sky"><i class="bi bi-shield-lock" aria-hidden="true"></i></span>
                    <span class="page-head-text" style="flex:1 1 14rem">
                      <span class="page-head-line">
                        <span id="access-title" class="page-head-title">{{'access network' | i}}</span>
                        {{if !guestAccess}}
                        <a id="access-console" class="small text-nowrap" target="_blank" rel="noopener noreferrer" hidden>
                          {{'ol console' | i}} <i class="bi bi-box-arrow-up-right" aria-hidden="true"></i>
                        </a>
                        {{/if}}
                      </span>
                      <span class="page-head-desc">{{'access network description' | i}}</span>
                    </span>
                    {{if configurable}}
                    <button id="access-edit" type="button" class="btn btn-sm btn-outline-dark ml-auto text-nowrap">
                      <i class="bi bi-gear" aria-hidden="true"></i>{{'ol settings' | i}}
                    </button>
                    {{/if}}
                  </div>
                </div>
                <div class="card-body mt-0 py-3">
                  <div id="access-setup" class="text-muted small py-1" role="status">{{if guestAccess}}{{'ol guest setup' | i}}{{else if configurable}}{{'ol first setup' | i}}{{else}}{{'ol setup' | i}}{{/if}}</div>
                  <div id="access-status" class="card flex-row flex-wrap align-items-center justify-content-between py-2"
                       role="status" hidden>
                  </div>
                </div>
              </section>`, {configurable, guestAccess: this.guestAccess})).insertBefore(this.id("#page-card"));
            this.access.find("#access-edit").on("click", () =>
                editOpenLAN(this, () => this.refresh(), this.missingNetwork));
        }
        super.loading();
        if (!this.writer) {
            return;
        }
        this.renderCreate();
        this.renderEdit();
        $(this.id("#create")).off("click").on("click", () => this.openCreate());
    }

    // The create dialog is rendered once; the node list and the bridge hints
    // are refreshed on every open.
    renderCreate() {
        const modal = this.formModal("#create-modal");
        modal.html(this.compile(`
        <div class="modal-dialog modal-dialog-centered" role="document">
            <div class="modal-content">
                <div class="modal-header">
                    <h7 class="modal-title page-head">
                        <span class="page-mark tone-emerald">
                            <i class="bi bi-plus-lg" aria-hidden="true"></i>
                        </span>
                        <span>{{'create network' | i}}</span>
                    </h7>
                    <button type="button" class="close" data-dismiss="modal"
                            aria-label="{{'cancel' | i}}"><span aria-hidden="true">&times;</span></button>
                </div>
                <div class="modal-body">
                    <form autocomplete="off">
                        <div class="form-group">
                            <label for="create-net-mode">{{'mode' | i}}</label>
                            <select id="create-net-mode" name="mode"
                                    class="form-control form-control-sm">
                                <option value="nat">{{'mode nat' | i}}</option>
                                <option value="bridge">{{'mode bridge' | i}}</option>
                                <option value="vxlan">{{'mode vxlan' | i}}</option>
                            </select>
                        </div>
                        <div class="form-group" data-net-single-node>
                            <label for="create-net-node">{{'node' | i}}</label>
                            <select id="create-net-node" name="node"
                                    class="form-control form-control-sm"></select>
                        </div>
                        <div class="form-group">
                            <label for="create-net-name">{{'network name' | i}}</label>
                            <input id="create-net-name" name="name" type="text"
                                   class="form-control form-control-sm" autocomplete="off" required>
                        </div>
                        <div class="form-row">
                            <div class="form-group col" data-net-bridge-field>
                                <label for="create-net-bridge">{{'bridge' | i}}</label>
                                <input id="create-net-bridge" name="bridge" type="text"
                                       class="form-control form-control-sm" list="create-net-bridges"
                                       autocomplete="off">
                                <datalist id="create-net-bridges"></datalist>
                            </div>
                        </div>
                        <div class="form-row" data-net-address-fields>
                            <div class="form-group col">
                                <label for="create-net-address">{{'address' | i}}</label>
                                <input id="create-net-address" name="address" type="text"
                                       class="form-control form-control-sm" autocomplete="off"
                                       placeholder="192.168.100.1">
                            </div>
                            <div class="form-group col-auto">
                                <label for="create-net-prefix">{{'prefix' | i}}</label>
                                <select id="create-net-prefix" name="prefix"
                                        class="form-control form-control-sm"></select>
                            </div>
                        </div>
                        <div class="form-row" data-net-address-fields>
                            <div class="form-group col">
                                <label for="create-net-range-start">{{'range start' | i}}</label>
                                <input id="create-net-range-start" name="rangeStart" type="text"
                                       class="form-control form-control-sm" autocomplete="off"
                                       placeholder="192.168.100.100">
                            </div>
                            <div class="form-group col">
                                <label for="create-net-range-end">{{'range end' | i}}</label>
                                <input id="create-net-range-end" name="rangeEnd" type="text"
                                       class="form-control form-control-sm" autocomplete="off"
                                       placeholder="192.168.100.200">
                            </div>
                        </div>
                        <div data-net-address-fields>${dnsFields("create-net")}</div>
                        <div class="d-none" data-vxlan-fields>
                            <div class="form-group">
                                <label>{{'vxlan nodes' | i}}</label>
                                <div id="create-net-vxlan-nodes" class="form-check"></div>
                            </div>
                            <div class="form-row">
                                <div class="form-group col">
                                    <label for="create-net-subnet">{{'vxlan subnet' | i}}</label>
                                    <input id="create-net-subnet" name="subnet" type="text"
                                           class="form-control form-control-sm" autocomplete="off"
                                           value="10.77.0.0/24" placeholder="10.77.0.0/24">
                                </div>
                                <div class="form-group col-auto">
                                    <label for="create-net-mtu">{{'mtu' | i}}</label>
                                    <input id="create-net-mtu" name="mtu" type="number" min="576" max="8950"
                                           class="form-control form-control-sm" value="1450">
                                </div>
                                <div class="form-group col-auto">
                                    <label for="create-net-vni">{{'vni' | i}}</label>
                                    <input id="create-net-vni" name="vni" type="number" min="10000" max="16383"
                                           class="form-control form-control-sm" placeholder="auto">
                                </div>
                            </div>
                            <div class="form-group">
                                <div class="form-check">
                                    <input class="form-check-input" type="checkbox"
                                           id="create-net-no-dhcp" name="noDhcp" checked disabled>
                                    <label class="form-check-label" for="create-net-no-dhcp">
                                        {{'vxlan no dhcp' | i}}
                                    </label>
                                </div>
                            </div>
                            <div class="form-group">
                                <label>{{'vxlan remotes' | i}}</label>
                                <div id="create-net-remotes"></div>
                                <button type="button" class="btn btn-outline-info btn-sm mt-1" data-add-remote>
                                    <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'add remote' | i}}
                                </button>
                            </div>
                        </div>
                        <small class="form-text text-muted" data-mode-hint></small>
                    </form>
                </div>
                <div class="modal-footer">
                    <button name="cancel-btn" type="button" class="btn btn-outline-dark btn-sm"
                            data-dismiss="modal">{{'cancel' | i}}</button>
                    <button name="finish-btn" type="button" class="btn btn-outline-success btn-sm" disabled>
                        {{'create' | i}}
                    </button>
                </div>
            </div>
        </div>`));
        const prefix = modal.find("[name=prefix]");
        prefix.empty();
        for (let i = 8; i <= 30; i++) {
            // Mark /24 as the default option so form.reset() keeps it.
            prefix.append(new Option(`/${i}`, String(i), i === 24, i === 24));
        }
        this.bindFormDismiss(modal);
        modal.find("[name=mode]").off("change").on("change", () => this.applyCreateMode());
        modal.find("[data-add-remote]").off("click").on("click", () => this.addRemote().focus());
        modal.find("#create-net-remotes").off("click", "[data-remove-remote]")
            .on("click", "[data-remove-remote]", (e) => {
                $(e.currentTarget).closest("[data-remote-row]").remove();
            });
        modal.find("[name=finish-btn]").off("click").on("click", () => this.submitCreate());
    }

    openCreate() {
        const modal = this.openForm("#create-modal");
        const form = modal.find("form");
        if (form.length > 0 && typeof form[0].reset === "function") {
            form[0].reset();
        }
        modal.find("[name=finish-btn]").prop("disabled", true);
        const subnet = modal.find("#create-net-subnet");
        subnet.val(this.suggestedSubnet || "10.77.0.0/24").data("automatic", this.suggestedSubnet);
        subnet.off("input.subnet").on("input.subnet", () => subnet.removeData("automatic"));
        modal.find("#create-net-remotes").empty();
        this.addRemote();
        this.applyCreateMode();
        this.loadReadyNodes(modal.find("[name=node]"), (names) => {
            if (!this.alive) {
                return;
            }
            const holder = modal.find("#create-net-vxlan-nodes").empty();
            names.forEach((name, index) => {
                const id = `create-net-vxlan-node-${index}`;
                const label = $("<label>").addClass("form-check-label mr-3").attr("for", id).text(name);
                const input = $("<input>").attr({type: "checkbox", id: id})
                    .addClass("form-check-input mr-1").val(name)
                    .prop("checked", index === 0);
                holder.append($("<div>").addClass("form-check form-check-inline").append(input, label));
            });
            this.applyCreateMode();
            modal.find("[name=finish-btn]").prop("disabled", names.length === 0);
        });
    }

    addRemote(value) {
        const row = $(`<div class="input-group input-group-sm mb-1" data-remote-row>
                <input type="text" class="form-control form-control-sm" name="remote"
                       autocomplete="off" placeholder="192.0.2.10">
                <div class="input-group-append">
                    <button type="button" class="btn btn-outline-danger" data-remove-remote
                            title="${I18N.i("remove")}" aria-label="${I18N.i("remove")}">
                        <i class="bi bi-x-lg" aria-hidden="true"></i>
                    </button>
                </div>
            </div>`).find("input");
        row.val(value || "");
        this.formModal("#create-modal").find("#create-net-remotes").append(row.closest("[data-remote-row]"));
        return row;
    }

    // Bridge mode attaches the network to an existing host bridge and keeps no
    // address; a NAT network configures its own bridge address. A VXLAN network
    // is manager-owned and spans the selected nodes.
    applyCreateMode() {
        const modal = this.formModal("#create-modal");
        const mode = String(modal.find("[name=mode]").val() || "nat");
        const bridgeMode = mode === "bridge";
        const vxlan = mode === "vxlan";
        modal.find("[data-net-address-fields] :input")
            .prop("disabled", bridgeMode || vxlan);
        modal.find("[name=address]").attr("required", (!bridgeMode && !vxlan) ? "required" : null);
        modal.find("[name=bridge]")
            .attr("required", bridgeMode ? "required" : null)
            .attr("placeholder", I18N.i(bridgeMode ? "select a bridge" : "auto bridge placeholder"));
        modal.find("[data-net-single-node]").toggleClass("d-none", vxlan);
        modal.find("[data-net-bridge-field]").toggleClass("d-none", vxlan);
        modal.find("[data-net-address-fields]").toggleClass("d-none", vxlan || bridgeMode);
        modal.find("[data-vxlan-fields]").toggleClass("d-none", !vxlan);
        modal.find("[data-mode-hint]")
            .text(I18N.i(vxlan ? "vxlan mode hint" : bridgeMode ? "bridge mode hint" : "nat mode hint"));
        this.refreshCreateBridges();
    }

    // Suggests the bridges this page already saw on the selected node.
    refreshCreateBridges() {
        const modal = this.formModal("#create-modal");
        const list = modal.find("#create-net-bridges");
        if (list.length === 0) {
            return;
        }
        const node = String(modal.find("[name=node]").val() || "");
        const seen = {};
        list.empty();
        for (const item of this.items) {
            if (!item || item.node !== node) {
                continue;
            }
            const bridge = String(item.bridge || "");
            if (bridge === "" || bridge === "—" || seen[bridge]) {
                continue;
            }
            seen[bridge] = true;
            list.append($("<option>").attr("value", bridge));
        }
    }

    submitCreate() {
        if (this.isFormBusy("#create-modal")) {
            return;
        }
        const modal = this.formModal("#create-modal");
        const form = modal.find("form");
        if (form.length > 0 && typeof form[0].reportValidity === "function" &&
            !form[0].checkValidity()) {
            form[0].reportValidity();
            return;
        }
        const node = String(modal.find("[name=node]").val() || "");
        const name = String(modal.find("[name=name]").val() || "").trim();
        const mode = String(modal.find("[name=mode]").val() || "nat");
        const bridge = String(modal.find("[name=bridge]").val() || "").trim();
        if (mode === "vxlan") {
            const nodes = modal.find("#create-net-vxlan-nodes input:checked").map((i, el) => el.value).get();
            const subnet = String(modal.find("[name=subnet]").val() || "").trim();
            const mtu = parseInt(modal.find("[name=mtu]").val(), 10);
            const vni = parseInt(modal.find("[name=vni]").val(), 10) || 0;
            const remotes = modal.find("#create-net-remotes input[name=remote]").map((i, el) =>
                String(el.value || "").trim()).get().filter((value) => value !== "");
            if (name === "" || nodes.length === 0 || subnet === "") {
                return;
            }
            this.setFormBusy("#create-modal", true);
            this.api.createNetwork({
                name: name, mode: "vxlan", provider: "vxlan-mesh", dhcp: false, nodes: nodes,
                subnet: subnet === modal.find("#create-net-subnet").data("automatic") ? undefined : subnet,
                mtu: Number.isFinite(mtu) ? mtu : 1450, vni: vni, remotes: remotes,
            }, () => {
                if (!this.alive) {
                    return;
                }
                this.setFormBusy("#create-modal", false);
                this.closeForm("#create-modal");
                Alert.success(this.api.tasks, I18N.i("network created"));
                document.dispatchEvent(new Event("polarstar:stats"));
                this.refresh();
            }, (err) => {
                if (!this.alive) {
                    return;
                }
                this.setFormBusy("#create-modal", false);
                this.alertFailure(err);
            });
            return;
        }
        if (node === "" || name === "" || (mode === "bridge" && bridge === "")) {
            return;
        }
        const body = {node: node, name: name, mode: mode, bridge: bridge};
        if (mode === "nat") {
            const {dns, domain} = readDNS(modal);
            if (dns.length) {
                body.dns = dns;
            }
            if (domain) {
                body.domain = domain;
            }
            const address = String(modal.find("[name=address]").val() || "").trim();
            const rangeStart = String(modal.find("[name=rangeStart]").val() || "").trim();
            const rangeEnd = String(modal.find("[name=rangeEnd]").val() || "").trim();
            if (address !== "") {
                body.address = address;
                // schema.Network carries the prefix as text ("24").
                body.prefix = String(modal.find("[name=prefix]").val() || "24");
                if (rangeStart !== "" && rangeEnd !== "") {
                    body.range = [{start: rangeStart, end: rangeEnd}];
                }
            }
        }
        this.setFormBusy("#create-modal", true);
        this.api.createNetwork(body, () => {
            if (!this.alive) {
                return;
            }
            this.setFormBusy("#create-modal", false);
            this.closeForm("#create-modal");
            Alert.success(this.api.tasks, I18N.i("network created"));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.refresh();
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this.setFormBusy("#create-modal", false);
            this.alertFailure(err);
        });
    }

    renderEdit() {
        const modal = this.formModal("#edit-modal");
        modal.html(this.compile(`
        <div class="modal-dialog modal-dialog-centered" role="document">
            <div class="modal-content">
                <div class="modal-header">
                    <h10 class="modal-title page-head">
                        <span class="page-mark tone-emerald">
                            <i class="bi bi-pencil" aria-hidden="true"></i>
                        </span>
                        <span>{{'edit vxlan members' | i}}</span>
                    </h10>
                    <button type="button" class="close" data-dismiss="modal"
                            aria-label="{{'cancel' | i}}"><span aria-hidden="true">&times;</span></button>
                </div>
                <div class="modal-body">
                    <div id="edit-net-error" class="alert alert-danger d-none py-2" role="alert"></div>
                    <div class="form-group">
                        <label for="edit-net-name">{{'network name' | i}}</label>
                        <input id="edit-net-name" type="text" class="form-control form-control-sm" disabled>
                    </div>
                    <div class="form-group">
                        <label>{{'vxlan nodes' | i}}</label>
                        <div id="edit-net-nodes" class="form-check"></div>
                        <small class="form-text text-muted">{{'vxlan members hint' | i}}</small>
                    </div>
                </div>
                <div class="modal-footer">
                    <button type="button" class="btn btn-outline-dark btn-sm"
                            data-dismiss="modal">{{'cancel' | i}}</button>
                    <button name="save-btn" type="button" class="btn btn-outline-success btn-sm">
                        {{'save' | i}}
                    </button>
                </div>
            </div>
        </div>`));
        this.bindFormDismiss(modal);
        modal.find("[name=save-btn]").off("click").on("click", () => this.submitEdit());
    }

    openEdit(item) {
        if (!item || !item.name || item.managed !== true) {
            return;
        }
        this.editItem = item;
        const modal = this.openForm("#edit-modal");
        modal.find("#edit-net-name").val(String(item.name));
        modal.find("#edit-net-error").addClass("d-none").text("");
        const holder = modal.find("#edit-net-nodes").empty().text(I18N.i("loading nodes"));
        const selected = new Set(Array.isArray(item.nodes) ? item.nodes : []);
        const seq = (this.editSeq || 0) + 1;
        this.editSeq = seq;
        this.api.nodes((resp) => {
            if (!this.alive || seq !== this.editSeq) {
                return;
            }
            const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
            holder.empty();
            items.forEach((node, index) => {
                if (!node || !node.name) {
                    return;
                }
                if (node.disabled === true && !selected.has(String(node.name))) {
                    return;
                }
                const name = String(node.name);
                const id = `edit-net-node-${index}`;
                const input = $("<input>").attr({type: "checkbox", id: id})
                    .addClass("form-check-input mr-1").val(name).prop("checked", selected.has(name));
                const label = $("<label>").addClass("form-check-label mr-3").attr("for", id).text(name);
                holder.append($("<div>").addClass("form-check form-check-inline").append(input, label));
            });
        }, (err) => {
            if (!this.alive || seq !== this.editSeq) {
                return;
            }
            holder.empty();
            this.setEditError(this.reason(err));
        }, this.editItem.version);
    }

    setEditError(message) {
        const box = this.formModal("#edit-modal").find("#edit-net-error");
        box.toggleClass("d-none", !message).text(message || "");
    }

    submitEdit() {
        if (!this.editItem || this.isFormBusy("#edit-modal")) {
            return;
        }
        const modal = this.formModal("#edit-modal");
        const nodes = modal.find("#edit-net-nodes input:checked").map((i, el) => el.value).get();
        if (nodes.length === 0) {
            this.setEditError(I18N.i("at least one node is required"));
            return;
        }
        this.setFormBusy("#edit-modal", true);
        this.api.updateNetwork(this.editItem.name, {nodes: nodes}, () => {
            if (!this.alive) {
                return;
            }
            this.setFormBusy("#edit-modal", false);
            this.closeForm("#edit-modal");
            Alert.success(this.api.tasks, I18N.i("network updated"));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.refresh();
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this.setFormBusy("#edit-modal", false);
            this.setEditError(this.reason(err));
        }, this.editItem.version);
    }

    headers() {
        return `${this.selectHeader()}
                            <th>{{'node' | i}}</th>
                            <th>{{'name' | i}}</th>
							<th>{{'owner' | i}}</th>
                            <th>{{'visibility' | i}}</th>
                            <th>{{'state' | i}}</th>
                            <th>{{'mode' | i}}</th>
                            <th>{{'bridge' | i}}</th>
                            <th>{{'address' | i}}</th>
                            ${this.writer ? `<th>{{'actions' | i}}</th>` : ""}`;
    }

    columnCount() {
        // select + node, name, owner, visibility, state, mode, bridge, address + actions
        return 8 + Number(this.selectable) + Number(this.writer);
    }

    fetch(done, fail) {
        this.api.networks(done, fail);
        if (!this.access || document.documentElement.dataset.openlanEnabled !== "true") return;
        const status = this.access.find("#access-status");
        const seq = this.seq;
        this.missingNetwork = false;
        const setup = this.access.find("#access-setup").prop("hidden", true);
        const consoleLink = this.access.find("#access-console").prop("hidden", true).removeAttr("href");
        status.addClass("d-flex").prop("hidden", false).text(I18N.i("loading"));
        if (this.guestAccess) {
            const row = $('<div id="access-lease" class="d-flex flex-wrap align-items-center w-100 py-1"></div>');
            showOpenLANLease(this, row.appendTo(status.empty()), {guestAccess: true});
            return;
        }
        this.api.openLAN(state => {
            if (!this.alive || seq !== this.seq) return;
            if (state.consoleURL || state.consolePort) {
                const href = state.consoleURL || `https://${location.hostname}:${state.consolePort}/`;
                consoleLink.attr("href", href).prop("hidden", false);
            }
            const vpn = state.openvpn;
            const routes = state.routes || [];
            const names = new Map(Object.entries(state.hostPolicy?.nodes || {}).map(([name, n]) => [n.prefix, name]));
            status.html(this.compile(`
              <div class="mr-4 py-1">
                <strong><a id="access-vpn" href="#/openlan" title="OpenLAN">{{network}}</a></strong> ·
                <span id="access-state" class="{{if running}}text-success{{else}}text-muted{{/if}}">{{label}}</span>
                <div id="access-pool" class="small text-muted">OpenVPN {{pool}}</div>
              </div>
              <div id="access-bridge" class="mr-3 py-1">
                <div class="small text-muted">{{'ol bridge' | i}}</div>
                <div class="small text-break">{{bridge}}</div>
              </div>
              <div id="access-routes" class="mr-3 py-1" style="min-width:0">
                <div class="small text-muted">{{'ol routes' | i}} · {{count}}</div>
                <div class="d-flex flex-wrap small" style="gap:.25rem .75rem;overflow-wrap:anywhere">
                  {{each routes route}}
                    <span>{{if route.name}}{{route.name}} · {{/if}}<span class="text-nowrap">{{route.prefix}}</span></span>
                  {{/each}}
                  {{if count > routes.length}}<span class="text-muted">+{{count - routes.length}}</span>{{/if}}
                </div>
              </div>`, {
                network: state.network || "polar", running: vpn?.state === "running", pool: vpn?.subnet || "—",
                bridge: state.bridgeAddress || state.hostPolicy?.bridge || "—",
                label: !vpn ? I18N.i("disabled") : vpn.state === "stopped" ? I18N.i("ol stopped") : stateLabel(vpn.state),
                count: routes.length,
                routes: routes.slice(0, 3).map(r => ({prefix: r.prefix, name: names.get(r.prefix)})),
            }));
            const lease = $('<div id="access-lease" class="d-flex flex-wrap align-items-center py-1"></div>');
            showOpenLANLease(this, lease.appendTo(status), {summary: true, canDownload: vpn?.state === "running"});
        }, e => {
            if (!this.alive || seq !== this.seq) return;
            const code = e.responseJSON?.error?.code;
            const missing = code === "openlan_network_missing";
            this.missingNetwork = missing;
            if (e.status === 404 && !missing) {
                status.removeClass("d-flex").prop("hidden", true);
                setup.prop("hidden", false);
                return;
            }
            const message = missing ? "ol missing" :
                code === "openlan_unavailable" ? "ol configure" : "ol unavailable";
            status.html(this.compile(`
              <span id="access-state" class="text-muted mr-2">
                {{if missing}}<strong><a id="access-vpn" href="#/openlan" title="OpenLAN">polar</a></strong> · {{/if}}
                {{message}}
              </span>
            `, {message: I18N.i(message), missing}));
        });
    }

    normalize(resp) {
        this.suggestedSubnet = resp?.suggestedSubnets?.[0] || "";
        const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
        return items.map((item) => {
            item = item || {};
            const node = item.node ? String(item.node) : "";
            const name = item.name ? String(item.name) : "";
            const owner = item.owner ? String(item.owner) : "—";
            const state = item.state ? String(item.state).toLowerCase() : "inactive";
            const address = item.address ? String(item.address) : "";
            const netmask = item.netmask ? String(item.netmask) : "";
            const mode = item.mode ? String(item.mode) : "";
            const type = item.type ? String(item.type) : "";
            const bridge = item.bridge ? String(item.bridge) : "";
            const active = state === "active";
            const managed = item.managed === true || item.provider === "vxlan-mesh";
            const segments = Array.isArray(item.segments) ? item.segments : [];
            const segmentNodes = segments.map((segment) => String(segment.node || "")).filter(Boolean);
            const nodeTitle = segmentNodes.length ? `${node} · ${segmentNodes.join(", ")}` : node;
            return {
                node,
                local: node === "localhost",
                uuid: item.uuid ? String(item.uuid) : "",
                name,
                owner,
                public: item.public === true, sharedTo: item.sharedTo || "", accessVersion: item.accessVersion, version: item.version,
                sharedReadOnly: sharedReadOnly(item),
                visibilityText: visibilityText(item),
                visibilityClass: item.public ? "badge badge-success" : item.sharedTo ? "badge badge-info" : "badge badge-secondary",
                detailHref: managed ? "" : `#/networks/${encodeURIComponent(node)}/${encodeURIComponent(name)}`,
                state,
                stateClass: stateClass(state),
                stateLabel: stateLabel(state),
                mode: mode || "—",
                modeTitle: type,
                bridge: bridge || "—",
                address: address || "—",
                addressTitle: [address, netmask].filter(Boolean).join(" / "),
                nodeTitle,
                nodes: segmentNodes,
                managed,
                canEdit: managed,
                canEditDNS: !managed && mode === "nat",
                provider: item.provider ? String(item.provider) : "",
                vni: item.vni || 0,
                active,
                canStart: !managed && !active,
                canStop: !managed && active,
                    search: [node, name, owner, item.public ? "public" : "private", visibilityText(item), mode, type, bridge, address, state, item.provider || "",
                    item.vni || "", segmentNodes.join(" "), (item.remotes || []).join(" ")]
                    .join(" ").toLowerCase(),
            };
        });
    }

    renderRows(items) {
        $(this.id("#table-body")).html(this.compile(`
            {{if (items.length === 0)}}
            <tr id="empty-row"><td colspan="${this.columnCount()}" class="text-center text-muted">
                <i class="bi bi-diagram-3" aria-hidden="true"></i>
                {{'no cluster networks' | i}}
            </td></tr>
            {{/if}}
            {{each items v}}
            <tr class="js-row" data-search="{{v.search}}" data-name="{{v.name}}"
                data-node="{{v.node}}" data-state="{{v.state}}">
                ${this.selectable ? `<td class="cell-select">{{if !v.sharedReadOnly || copyOnly}}<input class="js-select" type="checkbox"
                        aria-label="{{'select row' | i}}">{{/if}}</td>` : ""}
                <td class="cell-node-name text-nowrap" title="{{v.nodeTitle}}">
                    <span class="node-name">{{v.node}}</span>
                    {{if v.local}}<span class="node-role-badge is-local">{{'local' | i}}</span>{{/if}}
                </td>
                <td>{{if v.detailHref}}<a href="{{v.detailHref}}">{{v.name}}</a>{{else}}{{v.name}}{{/if}}</td>
				<td>{{v.owner}}</td>
                <td><span class="{{v.visibilityClass}}">{{v.visibilityText}}</span></td>
                <td><span class="{{v.stateClass}}" data-state="{{v.state}}">{{v.stateLabel}}</span></td>
                <td title="{{v.modeTitle}}">{{v.mode}}</td>
                <td>{{v.bridge}}</td>
                <td title="{{v.addressTitle}}">{{v.address}}</td>
                ${this.writer ? `<td class="text-nowrap">{{if !v.sharedReadOnly}}
                    <div class="table-row-actions">
                        <button type="button" class="btn btn-outline-dark btn-sm table-row-more"
                                aria-haspopup="true" aria-expanded="false"
                                title="{{'actions' | i}}" aria-label="{{'actions' | i}}">
                            <i class="bi bi-three-dots" aria-hidden="true"></i>
                        </button>
                        <div class="table-row-menu" hidden>
                            {{if v.canEditDNS}}
                            <button type="button" class="dropdown-item" data-action="dns">
                                <i class="bi bi-pencil" aria-hidden="true"></i>{{'edit network dns' | i}}
                            </button>
                            {{/if}}
                            {{if v.canEdit}}
                            <button type="button" class="dropdown-item" data-action="edit">
                                <i class="bi bi-pencil" aria-hidden="true"></i>{{'edit' | i}}
                            </button>
                            {{/if}}
							<button type="button" class="dropdown-item" data-action="owner"><i class="bi bi-person-badge"></i>{{'set owner' | i}}</button>
                            <button type="button" class="dropdown-item" data-action="start"
                                    {{if !v.canStart}}disabled{{/if}}>
                                <i class="bi bi-play-fill" aria-hidden="true"></i>{{'start' | i}}
                            </button>
                            <button type="button" class="dropdown-item" data-action="stop"
                                    {{if !v.canStop}}disabled{{/if}}>
                                <i class="bi bi-stop-fill" aria-hidden="true"></i>{{'stop' | i}}
                            </button>
                            <div class="dropdown-divider"></div>
                            <button type="button" class="dropdown-item text-danger" data-action="delete">
                                <i class="bi bi-trash" aria-hidden="true"></i>{{'delete' | i}}
                            </button>
                        </div>
                    </div>
                {{/if}}</td>` : ""}
            </tr>
            {{/each}}
            <tr id="filter-empty" class="d-none">
                <td colspan="${this.columnCount()}" class="text-center text-muted">{{'no matching entries' | i}}</td>
            </tr>`, {items, copyOnly: !this.writer}));
    }

    batchDefinitions() {
        if (!this.writer) return [];
        return [
            {
                action: "start", label: "start", icon: "bi-play-fill",
                filter: (item) => !item.managed && item.state !== "active",
                run: (item, done, fail) => this.api.networkAction(item.name, item.node, "start", done, fail),
            },
            {
                action: "stop", label: "stop", icon: "bi-stop-fill",
                filter: (item) => !item.managed && item.state === "active",
                run: (item, done, fail) => this.api.networkAction(item.name, item.node, "stop", done, fail),
            },
            {
                action: "delete", label: "delete", icon: "bi-trash", danger: true,
                confirm: {
                    title: "confirm delete network",
                    prompt: "are you sure you want to remove",
                    hint: "delete network warning",
                },
                run: (item, done, fail) => removeClusterNetwork(this, item.name, item.node, done, fail, item.version),
            },
        ];
    }

    onAction(button) {
        const row = button.closest("tr");
        const node = String(row.attr("data-node") || "");
        const name = String(row.attr("data-name") || "");
        const item = (this.items || []).find((entry) => entry && entry.node === node && entry.name === name) ||
            {node: node, name: name};
        const action = String(button.attr("data-action") || "");
        if (button.prop("disabled") || button.hasClass("disabled")) {
            return;
        }
        switch (action) {
        case "owner":
            OwnerDialog.open({
                name: item.name,
                node: item.node,
                owner: item.owner === "—" ? "" : item.owner,
                public: item.public === true, sharedTo: item.sharedTo || "",
                kind: "network",
            }, {
                onSubmit: (owner, publicValue, sharedTo, done, fail) =>
                    this.api.setResourceOwner("network", item.name, item.node, owner, publicValue, sharedTo, done, fail, item.accessVersion),
                onSuccess: () => this.refresh(),
                onError: (err) => Alert.danger(this.api.tasks, this.reason(err)),
            });
            break;
        case "dns":
            // The list may be cached. Load the current settings before editing.
            this.api.network(node, name, (network) => {
                if (this.alive) {
                    openNetworkDNS(this, network);
                }
            }, (err) => this.alertFailure(err));
            break;
        case "edit":
            this.openEdit(item);
            break;
        case "start":
        case "stop":
            button.prop("disabled", true);
            this.perform((done, fail) => this.api.networkAction(item.name, item.node, action, done, fail));
            break;
        case "delete":
            this.confirm({
                title: "confirm delete network",
                prompt: "are you sure you want to remove",
                name: item.name,
                hint: "delete network warning",
            }, () => this.perform((done, fail) =>
                removeClusterNetwork(this, item.name, item.node, done, fail, item.version)));
            break;
        }
    }
}
