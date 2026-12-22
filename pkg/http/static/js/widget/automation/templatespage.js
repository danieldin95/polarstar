import {osFamilyOptions, selectOSFamily} from "../../lib/osfamily.js";
import {bindSizePresets} from "../common/sizepresets.js";
import {selectPrivateNetwork} from "../common/networkchoice.js";
import {clearTemplatePassword, readTemplatePassword, templatePasswordFields} from "./templatepassword.js";
import {architectureLabel} from "../../lib/architecture.js";
import {AutomationPage} from "./page.js";
import {I18N} from "../../lib/i18n.js";
import {Option} from "../option.js";
import {FormModalWid} from "../form/formmodal.js";
import {BridgeApi} from "../../api/bridgeapi.js";
import {TemplateCatalogApi, ImageCatalogApi, InstanceCreateApi} from "../../api/automationapi.js";
import {TemplateInstantiateWid} from "./templateinstantiate.js";
import {Location} from "../../lib/location.js";
import {Utils} from "../../lib/utils.js";

const maxTemplateInterfaces = 8;
const templateNetworkLabel = (nic) => [nic.network, nic.source].filter(Boolean).join(" · ");

class TemplateCreateWid extends FormModalWid {
    constructor(props) {
        super(props);
        this.bridges = [];
        this.render();
        this.loading();
        bindSizePresets(this.view.find("#templateMem"), "memory");
        bindSizePresets(this.view.find("#templateMinDisk"), "disk", this.view.find("[name=minDiskUnit]"));
        this.view.find("#templateFamily").on("change", () => { this.familyEdited = true; });
        this.view.find("#templateImage").on("change", () => {
            if (!this.familyEdited) {
                selectOSFamily(this.view.find("#templateFamily"), this.view.find("#templateImage option:selected").data("osFamily"));
            }
        });
        this.container().on("hidden.bs.modal.password", () => clearTemplatePassword(this.view));
        this.networkRows = this.view.find("[data-template-networks]");
        this.addNetworkButton = this.view.find("[data-add-network]");
        this.addNetworkButton.on("click", () => this.addNetwork().focus());
        this.networkRows.on("click", "[data-remove-network]", (e) => {
            const row = $(e.currentTarget).closest("[data-network-row]");
            const nextRow = row.next().length ? row.next() : row.prev();
            row.remove();
            this.updateNetworkActions();
            nextRow.find("select").focus();
        });
    }

    reset(images, bridges, source = null) {
        this.bridges = bridges;
        this.view.find("form")[0].reset();
        this.view.find(".page-head-title").text(I18N.i(source ? "clone template" : "new guest template"));
        this.familyEdited = !!source?.osFamily;
        this.view.find("#templateMem, #templateMinDisk").trigger("input");
        this.networkRows.empty();
        for (const nic of source?.interfaces?.length ? source.interfaces : [{}]) {
            this.addNetwork(nic);
        }
        const selector = this.view.find("select[name='image']");
        selector.empty();
        for (const image of images) {
            const option = new window.Option(architectureLabel(image.name, image.arch), image.name);
            selector.append($(option).data("osFamily", image.osFamily || "unknown"));
        }
        if (!images.length) {
            selector.append(Option(I18N.i("no registered images"), ""));
        } else if (source) {
            this.selectSource(selector, source.image, "choose template image");
        }
        selectOSFamily(this.view.find("#templateFamily"), source?.osFamily || selector.find("option:selected").data("osFamily"));
        if (!source) return;

        // A source can be protected just because guests reference it.
        // Leave the new template's manual protection at its unchecked default.
        const disk = Utils.templateDiskFields(source.minDisk);
        this.view.find("#templateName").val(source.name.slice(0, 59) + "-copy");
        this.view.find("#templateVersion").val(source.version || "v1");
        this.view.find("#templateCpu").val(source.defaultCpu || 2);
        this.view.find("#templateMem").val((source.defaultMem || 2048) / 1024).trigger("input");
        this.view.find("#templateUser").val(source.defaultUser || "");
        this.view.find("#templateMinDisk").val(disk.value);
        this.view.find("[name=minDiskUnit]").val(disk.unit).trigger("change");
    }

    selectSource(selector, value, prompt) {
        selector.val(value);
        if (!selector.val()) {
            selector.prepend(Option(I18N.i(prompt), "")).val("");
        }
    }

    addNetwork(nic = {}) {
        const row = $(this.compile(`
            <div class="col-12 col-md-6 mb-2" data-network-row>
                <div class="input-group input-group-sm">
                    <select class="form-control" name="network" aria-label="{{'network interface' | i}}"></select>
                    <div class="input-group-append">
                        <button type="button" class="btn btn-outline-danger" data-remove-network
                                title="{{'remove network interface' | i}}" aria-label="{{'remove network interface' | i}}">
                            <i class="bi bi-x-lg" aria-hidden="true"></i>
                        </button>
                    </div>
                </div>
            </div>`));
        const selector = row.find("select").data("model", nic.model || "virtio");
        // The bridge list is admin-only. Preserve the source for writers who
        // cannot enumerate bridges, instead of changing every NIC to virbr0.
        const bridges = this.bridges.length ? this.bridges : [{name: nic.source || "virbr0", network: nic.network}];
        for (const bridge of bridges) {
            const network = bridge.network || (bridge.name === nic.source && /^vr-\d+$/.test(bridge.name) && nic.network);
            const label = network ? `${network} #${bridge.name}` : bridge.name;
            selector.append($("<option>").val(bridge.name).text(label).attr("data-network", network || ""));
        }
        if (nic.network) {
            const matches = selector.find("option").filter((_, option) => option.dataset.network === nic.network);
            if (matches.length === 1) {
                matches.prop("selected", true);
            } else {
                selector.prepend(Option(I18N.i("choose virtual network"), "")).val("");
            }
        } else if (nic.source) {
            this.selectSource(selector, nic.source, "choose virtual network");
        } else {
            selectPrivateNetwork(selector);
        }
        this.networkRows.append(row);
        this.updateNetworkActions();
        return selector;
    }

    updateNetworkActions() {
        const count = this.networkRows.children().length;
        this.addNetworkButton.prop("disabled", count >= maxTemplateInterfaces);
        this.networkRows.find("[data-remove-network]").prop("disabled", count <= 1);
    }

    data() {
        const values = Object.fromEntries(new FormData(this.view.find("form")[0]));
        const interfaces = this.networkRows.find("select").toArray().map((field) => ({
            network: field.selectedOptions[0]?.dataset.network || undefined,
            source: field.value, model: $(field).data("model"),
        }));
        // The form asks for GiB; the API stores memory in MiB and the minimum
        // disk as a "<n><unit>" string whose unit defaults to GiB.
        const memG = parseFloat(values.defaultMem);
        const diskValue = parseFloat(values.minDisk);
        const diskUnit = values.minDiskUnit || "GiB";
        return {
            name: (values.name || "").trim(),
            image: values.image || "",
            interfaces: interfaces,
            version: (values.version || "v1").trim(),
            defaultCpu: parseInt(values.defaultCpu || "2", 10),
            defaultMem: Number.isFinite(memG) && memG > 0 ? Math.round(memG * 1024) : 2048,
            defaultUser: (values.defaultUser || "").trim(),
            osFamily: values.osFamily || "",
            minDisk: Number.isFinite(diskValue) && diskValue > 0 ? `${diskValue}${diskUnit}` : "",
            protected: values.protected === "on",
        };
    }

    template() {
        return this.compile(`
        <div class="modal-dialog modal-dialog-centered create-modal create-modal-scrollable modal-lg" role="document">
        <div class="modal-content">
            <div class="modal-header">
                <h7 class="page-head">
                    <span class="page-mark tone-sky"><i class="bi bi-file-earmark-code" aria-hidden="true"></i></span>
                    <span class="page-head-text">
                        <span class="page-head-title">{{'new guest template' | i}}</span>
                    </span>
                </h7>
            </div>
            <div class="modal-body">
                <form>
                <section class="card" aria-labelledby="tplBasicsHeading">
                    <h2 class="card-header" id="tplBasicsHeading">{{'template basics' | i}}</h2>
                    <div class="card-body">
                <div class="form-row">
                    <div class="form-group col-12 col-md-6">
                        <label for="templateName" class="col-form-label-sm">{{'template name' | i}}</label>
                        <input type="text" class="form-control form-control-sm" id="templateName"
                               name="name" value="" placeholder="ubuntu-24.04"/>
                    </div>
                    <div class="form-group col-12 col-md-6">
                        <label for="templateImage" class="col-form-label-sm">{{'image' | i}}</label>
                        <select class="select-lg" id="templateImage" name="image"></select>
                    </div>
                    <div class="form-group col-12 col-md-4">
                        <label for="templateVersion" class="col-form-label-sm">{{'version' | i}}</label>
                        <input type="text" class="form-control form-control-sm" id="templateVersion"
                               name="version" value="v1"/>
                    </div>
                </div>
                    </div>
                </section>
                <section class="card" aria-labelledby="tplDefaultsHeading">
                    <h2 class="card-header" id="tplDefaultsHeading">{{'default resources' | i}}</h2>
                    <div class="card-body">
                <div class="form-row">
                    <div class="form-group col-12 col-md-4">
                        <label for="templateCpu" class="col-form-label-sm">{{'cpu' | i}}</label>
                        <input type="number" min="1" class="form-control form-control-sm" id="templateCpu"
                               name="defaultCpu" value="2"/>
                    </div>
                    <div class="form-group col-12 col-md-4">
                        <label for="templateMem" class="col-form-label-sm">{{'memory gib' | i}}</label>
                        <input type="number" min="0" step="any" class="form-control form-control-sm" id="templateMem"
                               name="defaultMem" value="2"/>
                    </div>
                    <div class="form-group col-12 col-md-4">
                        <label for="templateUser" class="col-form-label-sm">{{'initial user' | i}}</label>
                        <input type="text" class="form-control form-control-sm" id="templateUser"
                               name="defaultUser" value="" placeholder="ubuntu"/>
                    </div>
                    ${templatePasswordFields}
                    <div class="form-group col-12 col-md-4">
                        <label for="templateFamily" class="col-form-label-sm">{{'operating system' | i}}</label>
                        <select class="select-lg" id="templateFamily" name="osFamily">${osFamilyOptions}</select>
                    </div>
                    <div class="form-group col-12 col-md-4">
                        <label for="templateMinDisk" class="col-form-label-sm">{{'minimum disk' | i}}</label>
                        <div class="input-group">
                            <input type="number" min="0" step="any" class="form-control form-control-sm" id="templateMinDisk"
                                   name="minDisk" value="10" placeholder="10"/>
                            <select class="select-twice-md" name="minDiskUnit" aria-label="{{'disk unit' | i}}">
                                <option value="GiB" selected>GiB</option>
                                <option value="MiB">MiB</option>
                                <option value="TiB">TiB</option>
                                <option value="KiB">KiB</option>
                                <option value="B">B</option>
                            </select>
                        </div>
                    </div>
                </div>
                    </div>
                </section>
                <section class="card" aria-labelledby="tplNetworksHeading">
                    <h2 class="card-header" id="tplNetworksHeading">{{'network interfaces' | i}}</h2>
                    <div class="card-body">
                    <div class="form-group col-12">
                        <div class="d-flex flex-wrap align-items-center justify-content-between mb-2">
                            <span id="templateNetworksLabel" class="col-form-label-sm">{{'network interfaces' | i}}</span>
                            <button type="button" class="btn btn-outline-info btn-sm" data-add-network>
                                <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'add network interface' | i}}
                            </button>
                        </div>
                        <div class="form-row" data-template-networks role="group" aria-labelledby="templateNetworksLabel"></div>
                    </div>
                    <div class="form-group col-12">
                        <label class="d-inline-flex align-items-center mb-0" for="templateProtected">
                            <input type="checkbox" class="mr-2" id="templateProtected" name="protected">
                            <span>{{'protected template' | i}}</span>
                        </label>
                    </div>
                    </div>
                </section>
                </form>
            </div>
            <div class="modal-footer">
                <button type="button" name="cancel-btn" class="btn btn-outline-dark btn-sm">
                    <i class="bi bi-x-lg" aria-hidden="true"></i>{{'cancel' | i}}
                </button>
                <button type="button" name="finish-btn" class="btn btn-outline-success btn-sm">
                    <i class="bi bi-check-lg" aria-hidden="true"></i>{{'create' | i}}
                </button>
            </div>
        </div>
        </div>`);
    }
}

export class TemplatesPage extends AutomationPage {
    constructor(props) {
        super(props);
        this.columns = 9;
        this.api = new TemplateCatalogApi();
        this.images = [];
        this.bridges = [];
        this.items = [];
        this.render();
        this.loading();
    }

    template() {
        return this.layout({
            icon: "bi-file-earmark-code",
            title: I18N.i("guest templates"),
            description: I18N.i("template description"),
            createLabel: this.can("template:rw") ? I18N.i("new guest template") : "",
            head: `
                <th>${I18N.i("name")}</th>
                <th>${I18N.i("version")}</th>
                <th>${I18N.i("image")}</th>
                <th>${I18N.i("initial user")}</th>
                <th>${I18N.i("cpu")}</th>
                <th>${I18N.i("memory")}</th>
                <th>${I18N.i("network")}</th>
                <th>${I18N.i("protected")}</th>`,
            table: {columns: this.columns},
            modals: `<div id="instantiateModal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true"></div>`,
        });
    }

    tableActions() {
        const actions = [];
        if (this.can("instance:rw")) {
            actions.push({
                label: "instantiate template",
                icon: "bi-plus-lg",
                enabled: (items) => items.length === 1,
                run: ([item]) => this.instantiate(item.name),
            });
        }
        if (this.can("template:rw")) {
            actions.push({
                label: "clone template",
                icon: "bi-copy",
                enabled: (items) => items.length === 1,
                run: ([item]) => this.cloneTemplate(item),
            });
            actions.push(this.removalAction({success: "template deleted", canForce: true, divider: true}));
        }
        return actions;
    }

    loading() {
        this.createWid = new TemplateCreateWid({id: this.createModal});
        this.q("#create").on("click", () => this.createWid.reset(this.images, this.bridges));
        this.createWid.onsubmit(() => {
            const data = this.createWid.data();
            if (!data.name) {
                this.fail(null, I18N.i("template name required"));
                return false;
            }
            if (!data.image) {
                this.fail(null, I18N.i("image required"));
                return false;
            }
            if (data.interfaces.some((nic) => !nic.source)) {
                this.fail(null, I18N.i("choose virtual network"));
                return false;
            }
            const passwordError = readTemplatePassword(this.createWid.view, data);
            if (passwordError) {
                this.fail(null, passwordError);
                return false;
            }
            const submit = this.createWid.view.find("[name=finish-btn]");
            submit.prop("disabled", true);
            this.api.create(data, () => {
                submit.prop("disabled", false);
                this.createWid.hide();
                this.done(I18N.i("template created"));
                this.refresh();
            }, (e, reason) => {
                submit.prop("disabled", false);
                this.fail(e, reason);
            });
            return false;
        });
        this.q("#refresh").on("click", () => this.refresh());
        this.refresh();
    }

    cloneTemplate(item) {
        this.createWid.reset(this.images, this.bridges, item);
        this.q("#createDialogModal").modal("show");
    }

    async refresh() {
        this.renderRows(this.loadingRow(this.columns));
        // Load choices before enabling the form. A late bridge response must
        // never reset a clone the user is already editing.
        if (this.can("template:rw")) {
            this.q("#create").prop("disabled", true);
            [this.images, this.bridges] = await Promise.all([
                new Promise((resolve) => new ImageCatalogApi().list(
                    (list) => resolve(list?.items || []), () => resolve([]))),
                new Promise((resolve) => new BridgeApi({silent: true}).list(
                    (list) => resolve(list?.resp || []), () => resolve([]))),
            ]);
            this.q("#create").prop("disabled", false);
        }
        this.api.list((list) => {
            this.items = (list && list.items) || [];
            this.renderTable();
        }, (e, reason) => {
            this.renderRows(this.emptyRow(this.columns, I18N.i("load templates failed")));
            this.fail(e, reason);
        });
    }

    detailTitle() {
        return I18N.i("template details");
    }

    detailActions(item) {
        const actions = [];
        if (this.can("instance:rw")) {
            actions.push({
                label: "create a instance",
                icon: "bi-plus-lg",
                tone: "success",
                run: () => this.instantiate(item.name),
            });
        }
        if (this.can("template:rw")) {
            actions.push({
                label: "clone template",
                icon: "bi-copy",
                run: () => this.cloneTemplate(item),
            });
        }
        return actions;
    }

    detailFields(item) {
        const networks = (item.interfaces || []).map(templateNetworkLabel).filter(Boolean);
        return [
            ["name", this.esc(item.name)],
            ["version", this.esc(item.version || "v1")],
            ["image", this.esc(item.image)],
            ["arch", this.esc(item.arch || "—")],
            ["operating system", this.esc(item.osFamily || "-")],
            ["initial user", this.esc(item.defaultUser || "-")],
            ["console password", I18N.i(item.consolePasswordSet ? "configured" : "not configured")],
            ["cpu", this.esc(item.defaultCpu || 0)],
            ["memory", this.esc(Utils.memInG(item.defaultMem))],
            ["minimum disk", this.esc(Utils.diskInG(item.minDisk) || "-")],
            ["network interfaces", networks.length
                ? networks.map((source) => `<code>${this.esc(source)}</code>`).join(", ") : "-"],
            ["protected", item.protected
                ? `<span class="badge badge-warning">${I18N.i("protected")}</span>` : "-"],
            ["created", this.timestamp(item.createdAt) || "-"],
        ];
    }

    renderTable() {
        if (this.items.length === 0) {
            this.renderRows(this.emptyRow(this.columns, I18N.i("no guest templates")));
            return;
        }
        let html = "";
        for (const [index, item] of this.items.entries()) {
            const networkSources = (item.interfaces || []).map(templateNetworkLabel).filter(Boolean).join(", ");
            html += `
            <tr data-detail="${index}">
                ${this.rowSelection(index, item.name)}
                <td class="font-weight-bold">${this.esc(item.name)}</td>
                <td>${this.esc(item.version || "v1")}</td>
                <td>${this.esc(architectureLabel(item.image, item.arch))}</td>
                <td>${this.esc(item.defaultUser || "-")}</td>
                <td>${this.esc(item.defaultCpu || 0)}</td>
                <td>${this.esc(Utils.memInG(item.defaultMem))}</td>
                <td>${this.esc(networkSources || "-")}</td>
                <td>${item.protected ? `<span class="badge badge-warning">${I18N.i("protected")}</span>` : "-"}</td>
            </tr>`;
        }
        this.renderRows(html);
    }

    // Template instantiation uses its own dialog, not the generic Create Guest
    // wizard: template/image/CPU/memory are fixed by the template. Creation
    // runs as a background task so the Dashboard can follow progress and the
    // stored task keeps the result (including a failed libvirt create).
    instantiate(name) {
        const template = this.items.find((item) => item.name === name);
        if (!template) {
            return;
        }
        const modal = this.parent + " #instantiateModal";
        const wid = new TemplateInstantiateWid({id: modal, template: template});
        // Keep the dialog open until the task is accepted so validation and
        // service errors stay next to the form.
        wid.onsubmit(() => {
            if (wid.pending) {
                return false;
            }
            const data = wid.data();
            if (!data.name) {
                wid.showError(I18N.i("guest name required"));
                return false;
            }
            wid.showError("");
            wid.setBusy(true);
            const sshKeys = String(data.sshKeys || "").split(/\r?\n/)
                .map((key) => key.trim()).filter(Boolean);
            new InstanceCreateApi().createAsync({
                name: data.name,
                template: data.template,
                clone: data.clone,
                cloudInit: {hostname: data.hostname, user: data.cloudUser, sshKeys: sshKeys},
            }, (resp) => {
                wid.setBusy(false);
                if (!this.view[0].isConnected) return;
                const taskId = resp && resp.taskId;
                if (taskId) {
                    // Open the task before leaving the tab, like New Environment.
                    this.q("#instantiateModal").one("hidden.bs.modal.instantiate", () => {
                        const query = new URLSearchParams(Location.query());
                        query.set("tab", "tasks");
                        query.set("task", taskId);
                        Location.href("#/automation?" + query.toString());
                    });
                    this.done(I18N.i("guest creation task started"));
                }
                wid.hide();
                if (!taskId) {
                    this.refresh();
                }
            }, (e, reason) => {
                wid.setBusy(false);
                wid.showError(reason || I18N.i("request failed"));
            });
            return false;
        });
        this.q("#instantiateModal").modal("show");
    }
}
