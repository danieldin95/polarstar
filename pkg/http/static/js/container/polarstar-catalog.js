import {osFamilyOptions, selectOSFamily} from "../lib/osfamily.js";
import {bindSizePresets} from "../widget/common/sizepresets.js";
import {selectPrivateNetwork} from "../widget/common/networkchoice.js";
import {copySelection, copySelectionButton, syncSelectionCount} from "../widget/common/selection.js";
import {visibilityText, sharedReadOnly} from "../widget/common/visibility.js";
import {clearTemplatePassword, readTemplatePassword, templatePasswordFields} from "../widget/automation/templatepassword.js";
import {architectureOptions, architectureLabel} from "../lib/architecture.js";
import {Container} from "./container.js";
import {listPager, updateListPager} from "./polarstar-guests.js";
import {ClusterApi} from "../api/clusterapi.js";
import {I18N} from "../lib/i18n.js";
import {Utils} from "../lib/utils.js";
import {Alert} from "../lib/alert.js";
import {Permission} from "../lib/permission.js";
import {hideModal} from "../lib/modal.js";
import {formatTime} from "../lib/time.js";
import {CodexAuthPanel} from "../widget/common/codexauthpanel.js";
import {OwnerDialog} from "../widget/common/ownerdialog.js";

function memoryLabel(mib) {
    return mib == null ? "—" : `${mib / 1024} GiB`;
}

const TABS = [
    {id: "templates", icon: "bi-file-earmark-code", label: "guest templates"},
    {id: "images", icon: "bi-disc", label: "registered images"},
    {id: "secrets", icon: "bi-key-fill", label: "deploy keys"},
    {id: "auth", icon: "bi-shield-lock", label: "codex auth"},
    {id: "tasks", icon: "bi-list-task", label: "background tasks"},
];

const escapeHtml = (value) => $("<div>").text(value == null ? "" : String(value)).html();

// Attribute values must also escape quotes; escapeHtml only covers text nodes.
const escapeAttr = (value) => escapeHtml(value).replace(/"/g, "&quot;");

// Manager tasks (ct-*) have no node; the Task Center lists them under this
// label and deletes them through /api/v1/cluster/tasks/{id}.
const TASK_MANAGER_NODE = "PolarStar";

const MAX_TEMPLATE_INTERFACES = 8;

// Unique non-empty values in their original order; used to fold the selected
// rows into one group per source node for a single copy request.
const uniqueValues = (values) => {
    const seen = new Set();
    const result = [];
    for (const value of values || []) {
        const text = String(value == null ? "" : value);
        if (text === "" || seen.has(text)) {
            continue;
        }
        seen.add(text);
        result.push(text);
    }
    return result;
};

// The three catalog tables with a per-row action menu. The manager reaches
// each resource through its node proxy, which addresses the node-local
// singular name; the tasks feed has no row menu but can delete finished
// records through a batch.
const CATALOG_ACTIONS = {
    templates: "template",
    images: "image",
    secrets: "secret",
};

// Distribute is a per-item action: every row copies itself from the node
// that owns it to one other node. A guest template also carries the image it
// references, which the manager creates first and skips when the target
// already has it. The values are dialog title keys; the resource name is the
// tab id.
const CATALOG_DISTRIBUTE = {
    templates: "distribute template",
    images: "distribute image",
    secrets: "distribute deploy key",
};

// One "add" action per resource tab; the header button follows the active tab.
// The background tasks tab has no create action.
const CATALOG_ADD = {
    templates: {label: "add template", icon: "bi-file-earmark-plus", kind: "template"},
    images: {label: "add image", icon: "bi-plus-square", kind: "image"},
    secrets: {label: "add deploy key", icon: "bi-key", kind: "secret"},
};

// The detail dialog is read-only and open to every signed-in viewer; the tab
// decides which fields are rendered.
const CATALOG_DETAIL = {
    templates: "template details",
    images: "image details",
    secrets: "deploy key details",
    tasks: "task details",
};

function detailCard(icon, title, fields, extra = "", count = null) {
    const rows = fields.map(([label, value]) => {
        const code = ["sha256", "fingerprint", "public key", "file"].includes(label);
        const wide = code || ["interfaces", "task target"].includes(label);
        const text = value == null || value === "" ? "—" : value;
        return `<div class="res-fact${wide ? " res-fact-wide" : ""}">
            <dt>${escapeHtml(I18N.i(label))}</dt>
            <dd${code ? ' class="res-code"' : ""}>${escapeHtml(text)}</dd>
        </div>`;
    }).join("");
    return `<section class="card">
        <h6 class="card-header"><i class="bi ${icon}" aria-hidden="true"></i>${escapeHtml(I18N.i(title))}${count === null ? "" : ` (${count})`}</h6>
        <div class="card-body">${rows ? `<dl class="res-facts">${rows}</dl>` : ""}${extra}</div>
    </section>`;
}

function timestamp(value) {
    return value ? formatTime(value) : "—";
}

function detailModalHTML(title, body, actions = "") {
    return `
    <div id="catalog-detail-modal" class="modal fade" tabindex="-1" role="dialog"
         aria-hidden="true" aria-labelledby="catalog-detail-title">
        <div class="modal-dialog modal-dialog-centered modal-lg" role="document">
            <div class="modal-content">
                <div class="modal-header">
                    <h5 class="modal-title" id="catalog-detail-title">${escapeHtml(title)}</h5>
                    <button type="button" class="close" data-dismiss="modal"
                            aria-label="${escapeAttr(I18N.i("close"))}"><span aria-hidden="true">&times;</span></button>
                </div>
                <div class="modal-body" id="catalog-detail-body">${body}</div>
                <div class="modal-footer">
                    <div id="catalog-detail-actions" class="mr-auto">${actions}</div>
                    <button id="catalog-detail-close" type="button"
                            class="btn btn-outline-dark btn-sm">${escapeHtml(I18N.i("close"))}</button>
                </div>
            </div>
        </div>
    </div>`;
}

function taskDetailHTML(item) {
    const state = String(item.state || "").toLowerCase();
    const stateKey = `task state ${state}`;
    const stateLabel = state ? (I18N.i(stateKey) === stateKey ? String(item.state) : I18N.i(stateKey)) : "—";
    const progress = Math.max(0, Math.min(100, Number(item.progress) || 0));
    const tone = state === "failed" ? "bg-danger" : state === "done" ? "bg-success" : "bg-info";
    const overview = detailCard("bi-info-circle", "overview", [
        ["task id", item.id], ["node", item.node], ["user", item.user],
        ["operation", item.op], ["state", stateLabel], ["task stage", item.stage],
        ["task target", item.target],
    ]);
    const items = Array.isArray(item.items) ? item.items : [];
    const list = items.length
        ? `<ul class="pl-3 mb-0">${items.map((value) => `<li style="word-break:break-all">${escapeHtml(String(value))}</li>`).join("")}</ul>`
        : `<p class="text-muted mb-0">${escapeHtml(I18N.i("task no items"))}</p>`;
    const failure = item.error || item.errorCode
        ? `<div class="alert alert-danger mt-2 mb-0" role="alert">
                <strong>${escapeHtml(I18N.i("task failure reason"))}</strong>
                ${item.error ? `<div style="white-space:pre-wrap">${escapeHtml(String(item.error))}</div>` : ""}
                ${item.errorCode ? `<div>${escapeHtml(I18N.i("error code"))} · <code>${escapeHtml(item.errorCode)}</code></div>` : ""}
           </div>`
        : "";
    const meter = `<div class="progress mt-3" style="height:8px" role="progressbar" aria-valuenow="${progress}"
            aria-valuemin="0" aria-valuemax="100" aria-label="${escapeAttr(I18N.i("progress"))}">
            <div class="progress-bar ${tone}" style="width:${progress}%"></div>
        </div>
        <small class="text-muted">${progress}%</small>`;
    return overview + detailCard("bi-graph-up", "progress", [
        ["created at", timestamp(item.createdAt)], ["task started", timestamp(item.startedAt)],
        ["finished", timestamp(item.finishedAt)],
    ], meter + failure) + detailCard("bi-list-check", "task items", [], list, items.length);
}

// Deployments fetch one manager task without opening or filtering the catalog.
export function managerTaskDialog(api, id) {
    const modal = $(detailModalHTML(I18N.i("task details"), escapeHtml(I18N.i("loading"))));
    const body = modal.find("#catalog-detail-body");
    modal.find("#catalog-detail-close").on("click", () => hideModal(modal));
    const unavailable = () => body.attr("role", "alert").text(I18N.i("linked task unavailable"));
    api.task(id, task => {
        if (task?.id !== id) return unavailable();
        body.html(taskDetailHTML({...task, node: TASK_MANAGER_NODE}));
    }, unavailable);
    return modal;
}

// Task stages are the manager's resource pass names plus "done"; unknown
// stages stay readable instead of showing the i18n key.
function distributeStageLabel(stage, state) {
    const value = String(stage || "").toLowerCase();
    if (!value) {
        return state === "running" ? I18N.i("distribute in progress") : "—";
    }
    const key = `distribute stage ${value}`;
    const label = I18N.i(key);
    return label === key ? value : label;
}

// One task item looks like "secret/deploy-a: created" or
// "image/ubuntu: skipped (already exists)"; the status word after the first
// colon is what the summary counts.
function distributeItemStatus(item) {
    const match = String(item || "").match(/(?:^|:\s*)(created|skipped|failed)\b/i);
    return match ? match[1].toLowerCase() : "";
}

// Distribution resolves a named network to a local bridge on each node.
// Preserve NIC order and compare raw bridges only for unnamed networks.
function templateNetworkIdentity(nic) {
    return [nic.network || "", nic.network ? "" : nic.source, nic.model || "virtio",
        nic.type, nic.vlan, nic.hostDev, nic.address, nic.ipaddr, nic.device];
}

// A group is a display shortcut. Keep different permissions, specifications
// and image contents separate even when their names match.
function catalogIdentity(tab, item) {
    const fields = [item.name, item.owner, !!item.public, item.sharedTo];
    if (tab === "secrets") {
        fields.push(item.type, item.fingerprint || item.publicKey);
    } else {
        fields.push(item.arch, item.osFamily || "", item.defaultUser || "");
        if (tab === "images") fields.push((item.sha256 || "").trim().toLowerCase(), item.size, item.format);
        else fields.push(item.image, item.version, item.defaultCpu, item.defaultMem, item.minDisk,
            !!item.consolePasswordSet, (item.interfaces || []).map(templateNetworkIdentity));
    }
    return JSON.stringify(fields);
}

// Keep the original node rows for detail, permission checks and all writes.
export class Catalog extends Container {
    constructor(props) {
        super(props);
        this.current = "#index";
        // Catalog writes require a cluster write or an owner-scoped catalog /
        // image scope; the API limits owner-scoped tokens to their resources.
        this.writer = Permission.canWriteCatalog();
        // A manager guest password session manages its own catalog resources
        // (create/manage/delete), while task-history actions stay writer-only.
        this.ownerSelf = Permission.canManageOwnCatalog();
        this.manage = this.writer || this.ownerSelf;
        // Codex auth is per account: env:rw / catalog:rw / admin tokens manage
        // their own credentials, while switching the owner (and managing
        // another account's auth) needs an administrator identity.
        this.authWriter = Permission.canWriteCodexAuth();
        this.authCanSwitchOwner = Permission.canManageOtherCodexAuth();
        this.api = new ClusterApi({silent: true});
        this.tabs = TABS.filter((tab) =>
            (tab.id !== "tasks" || Permission.canReadEnvironments() || Permission.canReadResources()) &&
            (tab.id !== "auth" || Permission.canReadCodexAuth()));
        this.tab = this.queryTab();
        this.linkedTask = this.queryTask(this.tab);
        this.authPanel = null;
        this.items = [];
        this.errors = [];
        this.partial = false;
        this.needle = this.linkedTask.toLowerCase();
        this.page = 1;
        this.pageSize = 10;
        this.seq = 0;
        this.alive = true;
        this.onHash = () => this.syncRoute();
        // The selection feeds the batch bar. Rows are keyed by owning node and
        // resource name (task id on the tasks tab), so a reload, a tab switch
        // or a filter change can never act on a row that is no longer listed.
        this.selection = new Map();
        this.pageRows = [];
        this.batchBusy = false;
        // Catalog distribute dialog state: the rows being copied, the node
        // list and the poll timer of the one manager task that carries the
        // whole copy. The copy runs on the manager, so the dialog only follows
        // it and closing the dialog never cancels it. distributeStarted marks
        // that a request was sent so the close handler refreshes the table and
        // the rail counters.
        this.distributeTarget = null;
        this.distributeNodes = [];
        this.distributeDatastores = [];
        this.distributeDatastoreSeq = 0;
        this.distributeJob = 0;
        this.distributeTimer = 0;
        this.distributeStarted = false;
        // Row actions (distribute / download / delete) are cluster writes:
        // only a writer on one of the three resource tabs renders them.
        // removeTarget is the row waiting for the (possibly forced) delete
        // confirmation.
        this.removeTarget = null;
        this.removeBusy = false;
        // "Add" dialogs (image/template/deploy key) and the read-only detail
        // dialog. addNodes is shared by the three dialogs and filtered to
        // enabled nodes; addBusy guards a submit.
        this.addNodes = [];
        this.addBusy = false;
        this.imageDatastoreSeq = 0;
        this.imageFileSeq = 0;
        this.addCreated = false;
        this.templateNetworks = [];
        this.templateNetworkSeq = 0;
        this.templateImageSeq = 0;
        this.secretResultName = "";
        this.detailItem = null;
        this.render();
        this.loading();
    }

    queryTab() {
        const value = String(new URLSearchParams((window.location.hash.split("?")[1] || "")).get("tab") || "").toLowerCase();
        return this.tabs.some((tab) => tab.id === value) ? value : this.tabs[0].id;
    }

    queryTask(tab) {
        if (tab !== "tasks") return "";
        return new URLSearchParams(window.location.hash.split("?")[1]).get("task") || "";
    }

    hashFor(tab) {
        return `#/catalog?tab=${encodeURIComponent(tab || this.tab)}`;
    }

    loading() {
        this.title(I18N.i("catalog"));
        window.addEventListener("hashchange", this.onHash);
        $(this.id("#catalog-tabs")).on("click", ".devices-tab", (e) => {
            e.preventDefault();
            const tab = String($(e.currentTarget).attr("data-tab") || "");
            if (tab && tab !== this.tab) {
                window.location.hash = this.hashFor(tab);
            }
        });
        $(this.id("#catalog-refresh")).off("click").on("click", () => this.load());
        $(this.id("#catalog-page-prev")).on("click", e => {
            if (!e.currentTarget.classList.contains("disabled")) this.changePage(this.page - 1);
        });
        $(this.id("#catalog-page-next")).on("click", e => {
            if (!e.currentTarget.classList.contains("disabled")) this.changePage(this.page + 1);
        });
        $(this.id("#catalog-page-size")).on("change", event => {
            this.pageSize = Number(event.currentTarget.value) || 10;
            this.changePage(1);
        });
        $(this.id("#catalog-filter")).off("input").on("input", (e) => {
            this.needle = String($(e.currentTarget).val() || "").trim().toLowerCase();
            this.changePage(1);
        });
        // Resource detail is read-only and open to every signed-in viewer. The
        // dialog is rebuilt into #catalog-detail-host on each open, so its
        // handlers are delegated from that stable host.
        $(this.id("#catalog-body"))
            .on("click.polarstar", "[data-catalog-expand]", e => this.toggleGroup($(e.currentTarget)))
            .off("click.polarstar", ".js-catalog-detail")
            .on("click.polarstar", ".js-catalog-detail", (e) => {
                e.preventDefault();
                const row = $(e.currentTarget).closest("tr");
                const key = this.tab === "tasks"
                    ? String(row.attr("data-id") || "")
                    : String(row.attr("data-name") || "");
                this.openDetail(String(row.attr("data-node") || ""), key);
            });
        $(this.id("#catalog-detail-host"))
            .off("click.polarstar", "#catalog-detail-close")
            .on("click.polarstar", "#catalog-detail-close", () => this.closeDetail())
            .off("click.polarstar", "[data-detail-action=clone]")
            .on("click.polarstar", "[data-detail-action=clone]", () => this.onDetailAction("clone"))
            .off("click.polarstar", "[data-detail-action=distribute]")
            .on("click.polarstar", "[data-detail-action=distribute]", (e) => {
                e.preventDefault();
                this.onDetailAction("distribute");
            })
            .off("click.polarstar", "[data-detail-action=delete]")
            .on("click.polarstar", "[data-detail-action=delete]", (e) => {
                e.preventDefault();
                this.onDetailAction("delete");
            })
            .off("click.polarstar", "[data-detail-action=owner]")
            .on("click.polarstar", "[data-detail-action=owner]", (e) => {
                e.preventDefault();
                this.onDetailAction("owner");
            });
        if (this.manage) {
            $(this.id("#catalog-body")).add(this.id("#catalog-detail-host"))
                .off("click.polarstar", "[data-private-key-download]")
                .on("click.polarstar", "[data-private-key-download]", e => {
                    const {name, node} = e.currentTarget.dataset;
                    if (!window.confirm(`${name} · ${node}\n${I18N.i("confirm private key download")}`)) return;
                    const link = document.createElement("a");
                    link.href = `/api/v1/cluster/secrets/${encodeURIComponent(name)}/private-key?node=${encodeURIComponent(node)}`;
                    link.download = name + ".pem";
                    link.click();
                });
            // The per-tab Add button is re-rendered on every load, so the click
            // is delegated from its stable container.
            $(this.id("#catalog-add"))
                .off("click.polarstar", "#catalog-add-button")
                .on("click.polarstar", "#catalog-add-button", (e) => {
                    e.preventDefault();
                    this.openAdd();
                });
            this.bindAddImage();
            this.bindAddTemplate();
            this.bindAddSecret();
            // Selection and the batch bar are delegated from the stable page
            // card: the table head and body are replaced on every load.
            $(this.id("#catalog-page-card"))
                .on("click.polarstar", "[data-copy-selection]", () =>
                    copySelection(Array.from(this.selection.values(), item => item.id)))
                .off("change.polarstar", "#catalog-select-all")
                .on("change.polarstar", "#catalog-select-all", (e) => {
                    this.selectPage($(e.currentTarget).prop("checked"));
                })
                .off("change.polarstar", ".js-select")
                .on("change.polarstar", ".js-select", (e) => {
                    this.toggleSelect(e.currentTarget);
                })
                .off("click.polarstar", "#catalog-batch-buttons [data-batch-action]")
                .on("click.polarstar", "#catalog-batch-buttons [data-batch-action]", (e) => {
                    e.preventDefault();
                    this.startBatch(String($(e.currentTarget).attr("data-batch-action") || ""));
                })
                .off("click.polarstar", "#catalog-batch-clear")
                .on("click.polarstar", "#catalog-batch-clear", (e) => {
                    e.preventDefault();
                    this.clearSelection();
                });
            $(this.id("#catalog-distribute-submit")).off("click.polarstar").on("click.polarstar", () => this.submitDistribute());
            $(this.id("#catalog-distribute-close")).off("click.polarstar").on("click.polarstar", () => this.closeDistribute());
            $(this.id("#catalog-distribute-target"))
                .off("change.polarstar")
                .on("change.polarstar", (e) => {
                    this.fillDistributeDatastores($(e.currentTarget).val(), "");
                });
            $(this.id("#catalog-distribute-modal"))
                .off("hidden.bs.modal.polarstar")
                .on("hidden.bs.modal.polarstar", () => this.afterDistributeClosed());
            // Row actions are delegated: the table body is replaced on every
            // load and tab switch.
            $(this.id("#catalog-body"))
                .off("click.polarstar", "[data-action=clone]")
                .on("click.polarstar", "[data-action=clone]", (e) => {
                    const row = $(e.currentTarget).closest("tr");
                    const item = this.detailItemFor(row.attr("data-node"), row.attr("data-name"));
                    if (item) this.openAddTemplate(item);
                })
                .off("click.polarstar", "[data-action=distribute]")
                .on("click.polarstar", "[data-action=distribute]", (e) => {
                    e.preventDefault();
                    const row = $(e.currentTarget).closest("tr");
                    this.openDistribute(String(row.attr("data-node") || ""), String(row.attr("data-name") || ""));
                })
                .off("click.polarstar", "[data-action=delete]")
                .on("click.polarstar", "[data-action=delete]", (e) => {
                    e.preventDefault();
                    const row = $(e.currentTarget).closest("tr");
                    this.openRemove(String(row.attr("data-node") || ""), String(row.attr("data-name") || ""));
                });
        $(this.id("#catalog-body"))
            .off("click.polarstar", "[data-action=owner]")
            .on("click.polarstar", "[data-action=owner]", (e) => {
                e.preventDefault();
                const row = $(e.currentTarget).closest("tr");
                const node = String(row.attr("data-node") || "");
                const name = String(row.attr("data-name") || "");
                const resource = this.tab === "templates" ? "template" :
                    this.tab === "images" ? "image" : "secret";
                this.openOwner(node, name, resource);
            });
            $(this.id("#catalog-remove-cancel")).off("click.polarstar").on("click.polarstar", () => this.closeRemove());
            $(this.id("#catalog-remove-force")).off("change.polarstar").on("change.polarstar", () => {
                $(this.id("#catalog-remove-submit")).prop("disabled", this.removeBusy ||
                    !$(this.id("#catalog-remove-force")).prop("checked"));
            });
            $(this.id("#catalog-remove-submit")).off("click.polarstar").on("click.polarstar", () => this.submitRemove());
            $(this.id("#catalog-remove-modal"))
                .off("hidden.bs.modal.polarstar")
                .on("hidden.bs.modal.polarstar", () => {
                    this.removeTarget = null;
                    this.removeBusy = false;
                });
        }
        this.load();
    }

    syncRoute() {
        if (!this.alive) {
            return;
        }
        const tab = this.queryTab();
        const linkedTask = this.queryTask(tab);
        if (tab === this.tab && linkedTask === this.linkedTask) return;
        if (this.linkedTask) this.closeDetail();
        this.tab = tab;
        this.linkedTask = linkedTask;
        this.page = 1;
        this.needle = linkedTask.toLowerCase();
        this.selection.clear();
        $(this.id("#catalog-filter")).val(linkedTask);
        this.load();
    }

    load() {
        const seq = ++this.seq;
        this.items = [];
        this.catalogNodes = new Set();
        this.errors = [];
        this.partial = false;
        // A reload changes the rows under the selection; never carry a batch
        // across it.
        this.clearSelection();
        this.renderTabs();
        if (this.tab === "auth") {
            this.showAuth();
            return;
        }
        this.hideAuth();
        if (this.linkedTask) $(this.id("#catalog-filter")).val(this.linkedTask);
        this.renderTable(I18N.i("loading"));
        const done = (resp) => {
            if (!this.alive || seq !== this.seq) {
                return;
            }
            resp = resp || {};
            this.items = Array.isArray(resp.items) ? resp.items : [];
            this.errors = Array.isArray(resp.errors) ? resp.errors : [];
            this.partial = !!(resp.metadata && resp.metadata.partial);
            if (this.tab !== "tasks" && !this.partial && !resp.metadata?.stale && !this.errors.length) {
                this.catalogNodes = new Set((resp.metadata?.nodes || []).map(n => n.node));
            }
            this.renderBanner();
            this.renderTable();
            if (this.linkedTask) this.openLinkedTask();
        };
        const fail = (err) => {
            if (!this.alive || seq !== this.seq) {
                return;
            }
            this.items = [];
            this.partial = true;
            this.errors = [{node: "", code: "node_error", message: ClusterApi.reason(err || {})}];
            this.renderBanner();
            this.renderTable();
        };
        if (this.tab === "tasks") this.loadCatalogTasks(done, fail);
        else this.loadCatalogRows(this.tab, done, fail);
    }

    loadCatalogRows(resource, done, fail, options = {}) {
        const seq = this.seq;
        this.api.catalogRows(resource, done, fail, options, () => this.alive && seq === this.seq);
    }

    // The auth tab is not an aggregated node catalog: credentials live in the
    // manager's encrypted catalog and are written to guests before bootstrap.
    // The table/filter are hidden while it is active; the panel itself loads
    // the status on every switch or header refresh.
    showAuth() {
        this.renderBanner();
        $(this.id("#catalog-filter-wrap")).addClass("d-none");
        $(this.id("#catalog-table")).addClass("d-none");
        $(this.id("#catalog-pager")).addClass("d-none");
        const selector = this.id("#catalog-auth-panel");
        $(selector).removeClass("d-none");
        if (!this.authPanel) {
            this.authPanel = new CodexAuthPanel({
                parent: selector,
                writer: this.authWriter,
                canSwitchOwner: this.authCanSwitchOwner,
            });
        } else {
            // The account list may have changed while another tab was shown.
            this.authPanel.loadOwners();
            this.authPanel.load();
        }
    }

    hideAuth() {
        $(this.id("#catalog-filter-wrap")).removeClass("d-none");
        $(this.id("#catalog-table")).removeClass("d-none");
        $(this.id("#catalog-auth-panel")).addClass("d-none");
    }

    // The Task Center combines node tasks with the manager's own ct- tasks
    // (catalog distribute, cluster environment create, …). Manager tasks are
    // listed first and tagged with TASK_MANAGER_NODE so selection/deletion can
    // route each row to the right endpoint.
    loadCatalogTasks(done, fail) {
        const state = {node: null, nodeErr: null, manager: null, managerErr: null, left: 2};
        const finish = () => {
            if (--state.left > 0) {
                return;
            }
            if (state.nodeErr && state.managerErr) {
                fail(state.nodeErr);
                return;
            }
            const tagged = (items) => (Array.isArray(items) ? items : [])
                .filter((item) => item && item.id)
                .map((item) => Object.assign({}, item, {node: TASK_MANAGER_NODE}));
            if (state.nodeErr) {
                done({
                    items: tagged(state.manager && state.manager.items),
                    errors: [{node: "", code: "node_error", message: ClusterApi.reason(state.nodeErr)}],
                    metadata: {partial: true},
                });
                return;
            }
            const resp = state.node || {};
            const items = tagged(state.manager && state.manager.items)
                .concat(Array.isArray(resp.items) ? resp.items : []);
            const errors = Array.isArray(resp.errors) ? resp.errors.slice() : [];
            let partial = !!(resp.metadata && resp.metadata.partial);
            if (state.managerErr) {
                partial = true;
                errors.push({
                    node: TASK_MANAGER_NODE,
                    code: "node_error",
                    message: ClusterApi.reason(state.managerErr),
                });
            }
            done({
                items: items,
                errors: errors,
                metadata: Object.assign({}, resp.metadata || {}, {partial: partial, total: items.length}),
            });
        };
        if (Permission.canReadCluster()) {
            this.loadCatalogRows("nodeTasks", (resp) => {
                state.node = resp || {};
                finish();
            }, (err) => {
                state.nodeErr = err || {};
                finish();
            });
        } else {
            // Resource tokens default to the manager task history.
            finish();
        }
        this.api.clusterTasks((resp) => {
            state.manager = resp || {};
            finish();
        }, (err) => {
            state.managerErr = err || {};
            finish();
        });
    }

    // ---- catalog distribute ----------------------------------------------
    // Distribute copies the selected rows (deploy keys, images or templates)
    // from the nodes that own them to one other node. A selection may span
    // source nodes, so the request carries one group per source and the manager
    // copies all of them inside a single cluster task: the dialog submits once
    // and then only mirrors that task's progress, and the task keeps running
    // after the dialog is closed.

    openDistribute(node, name) {
        const item = this.detailItemFor(node, name);
        if (!item) {
            return;
        }
        this.openDistributeItems([item]);
    }

    openDistributeBatch(items) {
        this.openDistributeItems(items);
    }

    // openDistributeItems is also the reopen entry point: Bootstrap queues a
    // show behind a running hide transition, so the state is rebuilt first.
    openDistributeItems(items) {
        if (!this.manage || !CATALOG_DISTRIBUTE[this.tab]) {
            return;
        }
        const list = (Array.isArray(items) ? items : []).filter((item) => item && item.node && item.name);
        if (list.length === 0) {
            return;
        }
        this.distributeTarget = {tab: this.tab, items: list};
        this.distributeStarted = false;
        this.distributeJob += 1;
        this.distributeNodes = [];
        this.distributeDatastores = [];
        this.distributeDatastoreSeq += 1;
        this.stopDistributePolling();
        this.distributeError("");
        $(this.id("#catalog-distribute-title")).text(I18N.i(CATALOG_DISTRIBUTE[this.tab]));
        $(this.id("#catalog-distribute-item")).html(this.distributeItemHTML(list));
        $(this.id("#catalog-distribute-datastore-group")).toggleClass("d-none", this.tab === "secrets");
        $(this.id("#catalog-distribute-form")).removeClass("d-none");
        $(this.id("#catalog-distribute-progress")).addClass("d-none");
        $(this.id("#catalog-distribute-summary")).addClass("d-none").removeClass("alert-success alert-warning").text("");
        $(this.id("#catalog-distribute-items")).empty();
        $(this.id("#catalog-distribute-task")).text("—").removeAttr("title");
        $(this.id("#catalog-distribute-bar")).css("width", "0%").attr("aria-valuenow", "0")
            .removeClass("bg-danger").addClass("bg-info");
        $(this.id("#catalog-distribute-stage")).text("—");
        $(this.id("#catalog-distribute-percent")).text("0%");
        $(this.id("#catalog-distribute-datastore")).empty()
            .append(new Option(I18N.i("distribute datastore auto"), ""));
        $(this.id("#catalog-distribute-submit")).removeClass("d-none").prop("disabled", true);
        $(this.id("#catalog-distribute-close")).prop("disabled", false);
        $(this.id("#catalog-distribute-target")).empty()
            .append(new Option(I18N.i("loading nodes"), ""));
        this.showCatalogModal(this.id("#catalog-distribute-modal"), () => this.openDistributeItems(list));
        this.loadDistributeNodes();
        if (this.tab !== "secrets") {
            this.loadDistributeDatastores();
        }
    }

    // The source nodes are fixed to the selected rows, so the dialog only
    // summarises them; a guest template additionally names the images it
    // carries over.
    distributeItemHTML(items) {
        const tab = this.distributeTarget ? this.distributeTarget.tab : this.tab;
        const label = tab === "templates" ? "template"
            : tab === "images" ? "image" : "deploy key";
        const sources = uniqueValues(items.map((item) => item.node));
        const names = items.map((item) => item.name);
        const rows = items.length === 1 ? [
            [I18N.i(label), String(names[0] || "")],
            [I18N.i("source node"), String(sources[0] || "")],
        ] : [
            [I18N.i(label), `${items.length} × ${names.slice(0, 3).join(", ")}${names.length > 3 ? " …" : ""}`],
            [I18N.i("source node"), sources.join(", ")],
        ];
        const html = rows.map(([key, value]) => `<dt class="col-sm-4">${escapeHtml(key)}</dt>
            <dd class="col-sm-8" style="word-break:break-all">${escapeHtml(value)}</dd>`).join("");
        const images = tab === "templates"
            ? uniqueValues(items.map((item) => String(item.image || "").trim()).filter(Boolean)) : [];
        if (images.length === 0) {
            return `<dl class="row small mb-0">${html}</dl>`;
        }
        const hint = items.length === 1
            ? I18N.i("distribute template dependency")
                .replace("{name}", String(items[0].name || ""))
                .replace("{image}", images[0])
            : I18N.i("distribute template batch dependency")
                .replace("{count}", String(images.length));
        return `<dl class="row small mb-1">${html}
            <dt class="col-sm-4">${escapeHtml(I18N.i("image"))}</dt>
            <dd class="col-sm-8" style="word-break:break-all">${escapeHtml(images.join(", "))}</dd></dl>
        <p class="text-muted small mb-0">${escapeHtml(hint)}</p>`;
    }

    // The target list comes from the manager's node registry and excludes
    // every node that owns one of the selected rows.
    loadDistributeNodes() {
        const sources = this.distributeTarget ? this.distributeTarget.items.map((item) => item.node) : [];
        this.api.nodes((resp) => {
            if (!this.alive || !this.distributeTarget) {
                return;
            }
            const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
            this.distributeNodes = items.filter((node) => node && node.name && node.disabled !== true)
                .map((node) => ({
                    name: String(node.name),
                    state: node.status && node.status.state ? String(node.status.state) : "",
                }));
            this.fillDistributeTargets(sources, "");
        }, (err) => {
            if (!this.alive || !this.distributeTarget) {
                return;
            }
            this.distributeNodes = [];
            this.fillDistributeTargets(sources, "");
            this.distributeError(ClusterApi.reason(err || {}));
        });
    }

    distributeNodeLabel(node) {
        return node.state ? `${node.name} · ${node.state}` : node.name;
    }

    fillDistributeTargets(sourceNames, preferred) {
        const target = $(this.id("#catalog-distribute-target"));
        target.empty();
        const sources = uniqueValues(Array.isArray(sourceNames) ? sourceNames : [sourceNames]);
        const others = this.distributeNodes.filter((node) => sources.indexOf(node.name) < 0);
        for (const node of others) {
            target.append(new Option(this.distributeNodeLabel(node), node.name));
        }
        if (others.length === 0) {
            target.append(new Option(I18N.i("distribute wait nodes"), ""));
            this.distributeSubmitEnabled(false);
            return;
        }
        const names = others.map((node) => node.name);
        target.val(names.indexOf(preferred) >= 0 ? preferred : names[0]);
        this.fillDistributeDatastores(target.val(), "");
        this.distributeSubmitEnabled(true);
    }

    // The datastore picker follows the selected target node. The empty choice
    // keeps the manager's automatic rule (same-name datastore first, then the
    // first available one), so a node with no directory datastore still works.
    loadDistributeDatastores() {
        const seq = ++this.distributeDatastoreSeq;
        this.api.datastores((resp) => {
            if (!this.alive || seq !== this.distributeDatastoreSeq) {
                return;
            }
            this.distributeDatastores = (resp && Array.isArray(resp.items)) ? resp.items : [];
            this.fillDistributeDatastores(
                String($(this.id("#catalog-distribute-target")).val() || ""),
                String($(this.id("#catalog-distribute-datastore")).val() || ""));
        }, () => {
            if (!this.alive || seq !== this.distributeDatastoreSeq) {
                return;
            }
            this.distributeDatastores = [];
            this.fillDistributeDatastores("", "");
        });
    }

    fillDistributeDatastores(nodeName, preferred) {
        const select = $(this.id("#catalog-distribute-datastore"));
        select.empty().append(new Option(I18N.i("distribute datastore auto"), ""));
        const node = String(nodeName || "");
        const names = [];
        for (const item of this.distributeDatastores) {
            if (!item || String(item.node || "") !== node) {
                continue;
            }
            const name = String(item.name || "").trim();
            if (!name || names.indexOf(name) >= 0) {
                continue;
            }
            names.push(name);
            select.append(new Option(name, name));
        }
        const wanted = String(preferred || "");
        select.val(names.indexOf(wanted) >= 0 ? wanted : "");
    }

    distributeSubmitEnabled(enabled) {
        const submit = $(this.id("#catalog-distribute-submit"));
        if (submit.hasClass("d-none")) {
            return;
        }
        submit.prop("disabled", !enabled);
    }

    distributeError(message) {
        const box = $(this.id("#catalog-distribute-error"));
        if (!message) {
            box.addClass("d-none").text("");
            return;
        }
        box.removeClass("d-none").text(String(message));
    }

    // distributeGroupBody selects exactly the rows of one source node: the
    // manager copies only the names listed, and a template also lists the
    // images so the target can create it.
    distributeGroupBody(rows) {
        const tab = this.distributeTarget ? this.distributeTarget.tab : "";
        const names = {};
        const resources = [];
        const images = tab === "templates"
            ? uniqueValues(rows.map((item) => String(item.image || "").trim()).filter(Boolean)) : [];
        if (images.length) {
            resources.push("images");
            names.images = images;
        }
        resources.push(tab);
        names[tab] = uniqueValues(rows.map((item) => String(item.name || "")));
        return {source: String(rows[0].node || ""), resources: resources, names: names};
    }

    // A selection may mix source nodes. The manager takes one group per source
    // and copies all of them inside a single cluster task, so the whole
    // distribute is one request and one task to follow. The datastore only
    // applies when image bytes are copied.
    distributeRequestBody(target) {
        const tab = this.distributeTarget ? this.distributeTarget.tab : "";
        const items = this.distributeTarget ? this.distributeTarget.items : [];
        const body = {
            target: target,
            groups: this.distributeGroups(items).map((group) => this.distributeGroupBody(group.items)),
        };
        if (tab === "images" || tab === "templates") {
            const datastore = String($(this.id("#catalog-distribute-datastore")).val() || "").trim();
            if (datastore) {
                body.datastore = datastore;
            }
        }
        return body;
    }

    // One entry per source node, in the order the rows were selected.
    distributeGroups(items) {
        const groups = new Map();
        for (const item of items) {
            const source = String(item.node || "");
            if (!groups.has(source)) {
                groups.set(source, []);
            }
            groups.get(source).push(item);
        }
        return Array.from(groups.entries()).map(([source, rows]) => ({source: source, items: rows}));
    }

    // Submitting answers as soon as the manager has accepted the task (202);
    // the copy itself continues on the manager. Close stays enabled so the
    // operator can leave the dialog, the page or the browser: the task keeps
    // running and is visible in the Task Center. The poll below only mirrors
    // its progress while the dialog is open.
    submitDistribute() {
        const target = this.distributeTarget;
        if (!this.manage || !target || target.items.length === 0) {
            return;
        }
        const sources = uniqueValues(target.items.map((item) => item.node));
        const destination = String($(this.id("#catalog-distribute-target")).val() || "");
        if (sources.length === 0 || !destination || sources.indexOf(destination) >= 0) {
            this.distributeError(I18N.i("distribute select target"));
            return;
        }
        this.distributeError("");
        // The request is about to leave, so a close from here on refreshes the
        // catalog: the manager may already be copying even when the reply has
        // not arrived yet.
        this.distributeStarted = true;
        this.distributeJob += 1;
        this.stopDistributePolling();
        $(this.id("#catalog-distribute-form")).addClass("d-none");
        $(this.id("#catalog-distribute-progress")).removeClass("d-none");
        $(this.id("#catalog-distribute-stage")).text(I18N.i("distribute in progress"));
        $(this.id("#catalog-distribute-percent")).text("0%");
        $(this.id("#catalog-distribute-bar")).css("width", "0%").attr("aria-valuenow", "0");
        $(this.id("#catalog-distribute-submit")).prop("disabled", true);
        $(this.id("#catalog-distribute-items")).empty();
        $(this.id("#catalog-distribute-summary")).addClass("d-none").text("");
        const job = this.distributeJob;
        this.copyCatalog(this.distributeRequestBody(destination)).then((resp) => {
            if (!this.distributeActive(job)) {
                return;
            }
            const taskId = String((resp && resp.taskId) || "");
            if (!taskId) {
                this.distributeFormError(I18N.i("failed"));
                return;
            }
            $(this.id("#catalog-distribute-task")).text(taskId);
            this.followDistributeTask(taskId, job);
        }, (err) => {
            if (!this.distributeActive(job)) {
                return;
            }
            // The request is rejected before a task exists (bad target, bad
            // datastore, node gate), so the form comes back with the message.
            this.distributeFormError(this.distributeReason(err));
        });
    }

    copyCatalog(body) {
        return new Promise((resolve, reject) => {
            this.api.copyCatalog(body, (resp) => resolve(resp || {}),
                (err) => reject(err || {}));
        });
    }

    // A rejected request puts the form back so the operator can fix the
    // selection, keeping the server message visible.
    distributeFormError(message) {
        $(this.id("#catalog-distribute-progress")).addClass("d-none");
        $(this.id("#catalog-distribute-form")).removeClass("d-none");
        $(this.id("#catalog-distribute-submit")).prop("disabled", false);
        $(this.id("#catalog-distribute-close")).prop("disabled", false);
        this.distributeError(message);
    }

    distributeReason(err) {
        return ClusterApi.reason(err || {});
    }

    distributeActive(job) {
        return this.alive && this.distributeJob === job;
    }

    // One poll per second while the dialog is open, purely informational: the
    // task is not tied to this request, so stopping the poll (closing the
    // dialog) leaves the copy running.
    followDistributeTask(taskId, job) {
        const tick = () => {
            if (!this.distributeActive(job)) {
                return;
            }
            this.api.task(taskId, (task) => {
                if (!this.distributeActive(job)) {
                    return;
                }
                task = task || {};
                this.renderDistributeTask(task);
                const state = String(task.state || "").toLowerCase();
                if (state === "done" || state === "failed") {
                    this.stopDistributePolling();
                    this.renderDistributeSummary(Array.isArray(task.items) ? task.items : [], task);
                    this.finishDistribute();
                    return;
                }
                this.distributeTimer = window.setTimeout(tick, 1000);
            }, (err) => {
                if (!this.distributeActive(job)) {
                    return;
                }
                this.stopDistributePolling();
                this.distributeError(this.distributeReason(err));
            });
        };
        tick();
    }

    stopDistributePolling() {
        if (this.distributeTimer) {
            window.clearTimeout(this.distributeTimer);
            this.distributeTimer = 0;
        }
    }

    renderDistributeTask(task) {
        const state = String(task.state || "").toLowerCase();
        const percent = Math.max(0, Math.min(100, Number(task.progress) || 0));
        $(this.id("#catalog-distribute-stage")).text(distributeStageLabel(task.stage, state));
        $(this.id("#catalog-distribute-percent")).text(`${percent}%`);
        $(this.id("#catalog-distribute-bar"))
            .css("width", `${percent}%`)
            .attr("aria-valuenow", String(percent))
            .toggleClass("bg-danger", state === "failed")
            .toggleClass("bg-info", state !== "failed");
        if (task.target) {
            $(this.id("#catalog-distribute-task")).attr("title", String(task.target));
        }
        this.renderDistributeItems(Array.isArray(task.items) ? task.items : []);
    }

    // Items are data, not markup: escape before injecting and colour the status
    // badge from the same status word the summary counts.
    renderDistributeItems(items) {
        const box = $(this.id("#catalog-distribute-items"));
        if (!items || items.length === 0) {
            box.empty();
            return;
        }
        box.html(items.map((item) => {
            const text = String(item == null ? "" : item);
            const status = distributeItemStatus(text);
            const tone = status === "failed" ? "badge-danger"
                : status === "skipped" ? "badge-secondary" : "badge-success";
            const badge = status ? `<span class="badge ${tone} mr-2">${escapeHtml(I18N.i(status))}</span>` : "";
            return `<div class="d-flex align-items-start mb-1">${badge}
                <span class="text-truncate" title="${escapeHtml(text)}">${escapeHtml(text)}</span></div>`;
        }).join(""));
    }

    distributeCounts(items) {
        const counts = {created: 0, skipped: 0, failed: 0};
        for (const item of items || []) {
            const status = distributeItemStatus(item);
            if (status) {
                counts[status] += 1;
            }
        }
        return counts;
    }

    renderDistributeSummary(items, task) {
        const counts = this.distributeCounts(items);
        const state = String((task && task.state) || "").toLowerCase();
        const text = I18N.i("distribute result")
            .replace("{created}", String(counts.created))
            .replace("{skipped}", String(counts.skipped))
            .replace("{failed}", String(counts.failed));
        const bad = state === "failed" || counts.failed > 0;
        const box = $(this.id("#catalog-distribute-summary"));
        box.removeClass("d-none alert-success alert-warning")
            .addClass(bad ? "alert-warning" : "alert-success")
            .text(text);
        if (bad && task && task.errorCode) {
            box.attr("title", String(task.errorCode));
        } else {
            box.removeAttr("title");
        }
    }

    finishDistribute() {
        // The task reached a terminal state (the bar reports task.progress, so
        // the settle below only covers a task that ended without 100).
        $(this.id("#catalog-distribute-bar")).css("width", "100%").attr("aria-valuenow", "100");
        $(this.id("#catalog-distribute-percent")).text("100%");
        $(this.id("#catalog-distribute-submit")).addClass("d-none").prop("disabled", false);
        $(this.id("#catalog-distribute-close")).prop("disabled", false);
    }

    closeDistribute() {
        this.distributeJob += 1;
        this.stopDistributePolling();
        hideModal($(this.id("#catalog-distribute-modal")));
    }

    // Closing the dialog (Close button, X or programmatic hide) only stops the
    // progress mirror: the manager task keeps running. Once a task was
    // submitted the close handler refreshes the aggregated table and the rail
    // counters so the catalog state is visible everywhere.
    afterDistributeClosed() {
        this.distributeJob += 1;
        this.stopDistributePolling();
        this.distributeTarget = null;
        if (!this.distributeStarted) {
            return;
        }
        this.distributeStarted = false;
        document.dispatchEvent(new Event("polarstar:stats"));
        this.load();
    }

    // ---- catalog row selection and batch actions -------------------------
    // Guests select their own catalog entries. Task selection only copies IDs.
    selectable() {
        return this.manage && this.tab !== "auth";
    }

    // A guest password session sees only actions on resources it owns; public
    // or administrator-owned rows stay read-only. Administrator and token
    // views keep their existing API-enforced action surface.
    ownedByViewer(item) {
        if (sharedReadOnly(item)) return false;
        if (!this.ownerSelf) {
            return true;
        }
        return !!item && String(item.owner || "") === String($("hyper").attr("user") || "");
    }

    batchDefinitions() {
        const distribute = {
            action: "distribute", label: "distribute", icon: "bi-arrow-left-right",
            filter: () => true,
        };
        const remove = {
            action: "delete", label: "delete", icon: "bi-trash", danger: true,
            filter: () => true,
        };
        switch (this.tab) {
        case "templates":
            return [distribute, remove];
        case "images":
            return [{
                action: "download", label: "download", icon: "bi-download",
                filter: () => true, refresh: false,
                run: (item, done) => this.downloadLater(this.imageDownloadHref(item.node, item.name),
                    `${item.name}.img`, done),
            }, distribute, remove];
        case "secrets":
            return [{
                action: "download", label: "download public key", icon: "bi-key",
                filter: () => true, refresh: false,
                run: (item, done) => this.downloadLater(this.secretPublicKeyHref(item.node, item.name),
                    `${item.name}.pub`, done),
            }, distribute, remove];
        case "tasks":
            return this.writer ? [{
                action: "delete", label: "delete", icon: "bi-trash", danger: true,
                filter: (item) => ["done", "failed"].includes(item.state),
            }] : [];
        default:
            return [];
        }
    }

    batchDefinition(action) {
        return this.batchDefinitions().find((def) => def.action === action) || null;
    }

    batchButtonsHTML() {
        if (this.ownerSelf && this.tab === "tasks") return copySelectionButton("copy ids");
        return this.batchDefinitions().map((def) => {
            const tone = def.danger ? "btn-outline-danger" : "btn-outline-dark";
            return `<button type="button" class="btn ${tone} btn-sm" data-batch-action="${def.action}" disabled>
                        <i class="bi ${def.icon}" aria-hidden="true"></i>${I18N.i(def.label)}
                    </button>`;
        }).join("");
    }

    // The buttons follow the active tab, so the bar has to be re-rendered with
    // the tabs while the table is being loaded.
    renderBatchBar() {
        const buttons = $(this.id("#catalog-batch-buttons"));
        if (buttons.length === 0) {
            return;
        }
        buttons.html(this.batchButtonsHTML());
        this.updateBatchBar();
    }

    rowKey(item) {
        const name = this.tab === "tasks" ? item.id : item.name;
        return `${item.node || ""}\u0000${name}`;
    }

    // Resolve checkboxes against page data so collapsed and expanded groups
    // target the same copies. Only individual copies enter the batch.
    selectionItems(row, copyIndex) {
        const items = copyIndex == null ? (row.copies || [row]) : [row.copies[copyIndex]];
        return items.filter(item => this.tab === "tasks"
            ? this.ownerSelf || ["done", "failed"].includes(item.state)
            : this.ownedByViewer(item));
    }

    checkboxItems(input) {
        return this.selectionItems(this.pageRows[input.dataset.row], input.dataset.copy);
    }

    setSelected(items, checked) {
        for (const item of items) {
            const key = this.rowKey(item);
            if (checked) this.selection.set(key, item);
            else this.selection.delete(key);
        }
        this.updateBatchBar();
    }

    toggleSelect(input) {
        if (!input.disabled) this.setSelected(this.checkboxItems(input), input.checked);
    }

    selectPage(checked) {
        this.setSelected(this.pageRows.flatMap(row => this.selectionItems(row)), checked);
    }

    clearSelection() {
        this.selection.clear();
        this.updateBatchBar();
    }

    eligibleBatchItems(def) {
        const items = Array.from(this.selection.values());
        if (!def || typeof def.filter !== "function") {
            return {items: items, skipped: 0};
        }
        const eligible = items.filter((item) => def.filter(item));
        return {items: eligible, skipped: items.length - eligible.length};
    }

    updateBatchBar() {
        const box = $(this.id("#catalog-batch-bar"));
        if (box.length === 0) {
            return;
        }
        const count = this.selection.size;
        box.toggleClass("d-none", count === 0);
        $(this.id("#catalog-batch-count")).text(
            I18N.i("selected count").replace("{count}", String(count)));
        $(this.id("#catalog-batch-buttons")).find("[data-batch-action]").each((_, element) => {
            const button = $(element);
            const def = this.batchDefinition(String(button.attr("data-batch-action") || ""));
            const eligible = this.eligibleBatchItems(def).items.length;
            button.prop("disabled", this.batchBusy || count === 0 || eligible === 0);
        });
        let total = 0;
        $(this.id("#catalog-body")).find(".js-select").each((_, input) => {
            const items = this.checkboxItems(input);
            const selected = items.filter(item => this.selection.has(this.rowKey(item))).length;
            syncSelectionCount($(input), selected, items.length);
            if (input.dataset.copy == null) total += items.length;
        });
        syncSelectionCount($(this.id("#catalog-select-all")), count, total);
    }

    // The confirmation names the batch by count and the first few rows, so the
    // operator can recognise the target without a wall of text.
    batchName(items) {
        const labels = items.map((item) => item.name || item.id || "—");
        const shown = labels.slice(0, 3).join(", ");
        const rest = labels.length > 3 ? ` +${labels.length - 3}` : "";
        return `${labels.length} × ${shown}${rest}`;
    }

    startBatch(action) {
        const def = this.batchDefinition(action);
        if (!def || this.batchBusy || this.selection.size === 0) {
            return;
        }
        const {items, skipped} = this.eligibleBatchItems(def);
        if (items.length === 0) {
            Alert.warn(this.api.tasks, I18N.i("no eligible rows selected"));
            return;
        }
        // Distribute owns its dialog (one upload request, one manager task)
        // and deletion asks once for the whole batch, so neither goes through
        // runBatch.
        if (action === "distribute") {
            this.openDistributeBatch(items);
            return;
        }
        if (action === "delete") {
            this.openRemoveBatch(items);
            return;
        }
        this.runBatch(def, items, skipped);
    }

    // A batch asks once, then runs sequentially: a slow node should not be
    // asked for the same operation ten times at once.
    runBatch(def, items, skipped) {
        this.batchBusy = true;
        this.updateBatchBar();
        let ok = 0;
        let failed = 0;
        let firstError = "";
        const next = (index) => {
            if (!this.alive) {
                return;
            }
            if (index >= items.length) {
                this.batchBusy = false;
                let message = I18N.i("batch result")
                    .replace("{ok}", String(ok))
                    .replace("{failed}", String(failed));
                if (skipped > 0) {
                    message += ` · ${I18N.i("batch skipped").replace("{count}", String(skipped))}`;
                }
                if (failed === 0) {
                    Alert.success(this.api.tasks, message);
                } else {
                    Alert.warn(this.api.tasks, `${message}${firstError ? `: ${firstError}` : ""}`);
                }
                if (ok > 0 && this.tab !== "tasks" && def.refresh !== false) {
                    document.dispatchEvent(new Event("polarstar:stats"));
                }
                this.clearSelection();
                if (def.refresh === false) {
                    this.updateBatchBar();
                } else {
                    this.load();
                }
                return;
            }
            def.run(items[index], () => {
                ok += 1;
                next(index + 1);
            }, (err, reason) => {
                failed += 1;
                if (!firstError) {
                    firstError = reason || ClusterApi.reason(err || {});
                }
                next(index + 1);
            });
        };
        next(0);
    }

    // Multiple downloads are started one after another so the browser does not
    // drop all but the first; the row-level anchors stay the direct path.
    downloadLater(href, filename, done) {
        window.setTimeout(() => {
            if (!this.alive) {
                return;
            }
            const anchor = $("<a>").attr("href", href).attr("download", filename)
                .appendTo(document.body);
            anchor[0].click();
            anchor.remove();
            done();
        }, 250);
    }

    // ---- catalog batch removal -------------------------------------------
    // Never force an unmarked row in a mixed batch. References can change
    // between loading the list and clicking Remove.

    openRemoveBatch(items) {
        const resource = this.resourceName();
        const kind = this.tab === "tasks" ? "task" : "resource";
        const allowed = kind === "task" ? this.writer : this.manage;
        if (!allowed || items.length === 0 || (kind === "resource" && !resource)) {
            return;
        }
        this.removeTarget = {
            batch: true, kind, resource,
            items: items.map((item) => ({
                node: item.node, name: item.name, id: item.id, state: item.state, protected: !!item.protected,
            })),
        };
        $(this.id("#catalog-remove-error")).addClass("d-none").text("");
        $(this.id("#catalog-remove-title")).text(I18N.i("remove"));
        $(this.id("#catalog-remove-prompt")).text(I18N.i("are you sure you want to remove"));
        $(this.id("#catalog-remove-name")).text(this.batchName(items));
        $(this.id("#catalog-remove-hint")).text(I18N.i(kind === "task" ? "task delete hint" : "catalog remove hint"));
        $(this.id("#catalog-remove-submit"))
            .removeClass("d-none").prop("disabled", false).text(I18N.i("remove"));
        this.setForceRequired(kind === "resource" && items.some((item) => item.protected));
        this.showCatalogModal(this.id("#catalog-remove-modal"), () => this.openRemoveBatch(items));
    }

    submitRemoveBatch(target) {
        if (this.removeBusy) {
            return;
        }
        this.removeBusy = true;
        $(this.id("#catalog-remove-submit")).prop("disabled", true);
        const conflicts = [];
        let {ok = 0, failed = 0, firstError = ""} = target.previous || {};
        const next = (index) => {
            if (!this.alive) {
                return;
            }
            if (index >= target.items.length) {
                this.finishRemoveBatch(target, conflicts, ok, failed, firstError);
                return;
            }
            const item = target.items[index];
            const passed = () => {
                ok += 1;
                next(index + 1);
            };
            const failedItem = (err, reason) => {
                const code = this.removeErrorCode(err);
                if (target.kind === "resource" && !item.protected &&
                    Number(err && err.status) === 409 && (code === "in_use" || code === "protected")) {
                    conflicts.push(item);
                } else {
                    failed += 1;
                    if (!firstError) {
                        firstError = `${item.name || item.id}: ${reason || I18N.i("failed")}`;
                    }
                }
                next(index + 1);
            };
            if (target.kind === "task") {
                this.deleteNodeTask(item, passed, failedItem);
                return;
            }
            this.deleteCatalogResource({
                node: item.node, name: item.name, resource: target.resource, force: target.force && item.protected,
            }, failedItem, passed);
        };
        next(0);
    }

    finishRemoveBatch(target, conflicts, ok, failed, firstError) {
        this.removeBusy = false;
        if (conflicts.length > 0) {
            this.removeTarget = {
                batch: true, kind: target.kind, resource: target.resource,
                items: conflicts.map((item) => ({...item, protected: true})),
                previous: {ok, failed, firstError},
            };
            $(this.id("#catalog-remove-name")).text(this.batchName(conflicts));
            this.setForceRequired(true);
            return;
        }
        this.removeTarget = null;
        hideModal($(this.id("#catalog-remove-modal")));
        if (ok > 0 || failed > 0) {
            let message = I18N.i("batch result")
                .replace("{ok}", String(ok))
                .replace("{failed}", String(failed));
            if (failed === 0) {
                Alert.success(this.api.tasks, message);
            } else {
                Alert.warn(this.api.tasks, `${message}${firstError ? `: ${firstError}` : ""}`);
            }
        }
        if (ok > 0 && target.kind === "resource") {
            document.dispatchEvent(new Event("polarstar:stats"));
        }
        this.clearSelection();
        this.load();
    }

    deleteNodeTask(item, done, fail) {
        const id = String((item && item.id) || "");
        const suffix = id.indexOf("ct-") === 0
            ? `/cluster/tasks/${encodeURIComponent(id)}`
            : `/nodes/${encodeURIComponent(item.node)}/proxy/api/v1/task/${encodeURIComponent(id)}`;
        this.api.request("DELETE", suffix, undefined, () => {
            if (this.alive) {
                done();
            }
        }, (err) => {
            if (this.alive) {
                fail(err || {}, ClusterApi.reason(err || {}));
            }
        });
    }

    // ---- catalog row actions ---------------------------------------------
    // Downloads and deletes are cluster writes: they are rendered only for a
    // writer on the three resource tabs. Both use the manager's node proxy, so
    // the browser never talks to the node directly and the manager keeps its
    // service-token authority on the node.

    actionable() {
        return this.manage && CATALOG_ACTIONS[this.tab] !== undefined;
    }

    // The three resource tabs render a clickable name that opens the read-only
    // detail dialog for every viewer, writer or not.
    detailable() {
        return CATALOG_DETAIL[this.tab] !== undefined;
    }

    resourceName() {
        return CATALOG_ACTIONS[this.tab] || "";
    }

    proxyURL(node, resource, name) {
        return `/api/v1/nodes/${encodeURIComponent(node)}/proxy/api/v1/${resource}/${encodeURIComponent(name)}`;
    }

    // The image file and the deploy key public key are streamed by the manager
    // proxy as attachments; the row menu points a plain anchor at them so the
    // browser downloads the file instead of the page fetching it.
    imageDownloadHref(node, name) {
        return `/api/v1/nodes/${encodeURIComponent(node)}/proxy/api/v1/node/images/${encodeURIComponent(name)}/data`;
    }

    secretPublicKeyHref(node, name) {
        return `/api/v1/nodes/${encodeURIComponent(node)}/proxy/api/v1/secret/${encodeURIComponent(name)}/public-key`;
    }

    privateKeyButton(item, dropdown = false) {
        if (this.tab !== "secrets" || item?.type !== "ssh_deploy_key") return "";
        const user = $("hyper").attr("user");
        if (!Permission.has("admin") && !(this.ownerSelf && user && user === item.owner)) return "";
        return `<button type="button" class="${dropdown ? "dropdown-item" : "btn btn-outline-dark btn-sm"}"
                data-private-key-download data-node="${escapeAttr(item.node)}" data-name="${escapeAttr(item.name)}">
            <i class="bi bi-key-fill" aria-hidden="true"></i>${escapeHtml(I18N.i("download private key"))}</button>`;
    }

    rowActionsHTML(item) {
        const node = String((item && item.node) || "");
        const name = String((item && item.name) || "");
        if (!node || !name) return "—";
        if (!this.ownedByViewer(item)) return "—";
        const items = [];
        if (this.tab === "images") {
            items.push(`<a class="dropdown-item" data-action="download"
                    href="${escapeAttr(this.imageDownloadHref(node, name))}"
                    download="${escapeAttr(name)}">
                <i class="bi bi-download" aria-hidden="true"></i>${escapeHtml(I18N.i("download"))}
            </a>`);
        }
        if (this.tab === "secrets") {
            items.push(`<a class="dropdown-item" data-action="download-public-key"
                    href="${escapeAttr(this.secretPublicKeyHref(node, name))}"
                    download="${escapeAttr(name + ".pub")}">
                <i class="bi bi-key" aria-hidden="true"></i>${escapeHtml(I18N.i("download public key"))}
            </a>`);
        }
        if (this.tab === "secrets") items.push(this.privateKeyButton(item, true));
        if (this.tab === "templates") {
            items.push(`<button type="button" class="dropdown-item" data-action="clone">
                <i class="bi bi-copy" aria-hidden="true"></i>${escapeHtml(I18N.i("clone template"))}
            </button>`);
        }
        items.push(`<button type="button" class="dropdown-item" data-action="distribute">
            <i class="bi bi-arrow-left-right" aria-hidden="true"></i>${escapeHtml(I18N.i("distribute"))}
        </button>`);
        items.push(`<button type="button" class="dropdown-item" data-action="owner">
            <i class="bi bi-person-badge" aria-hidden="true"></i>${escapeHtml(I18N.i("set owner"))}
        </button>`);
        items.push(`<button type="button" class="dropdown-item text-danger" data-action="delete">
            <i class="bi bi-trash" aria-hidden="true"></i>${escapeHtml(I18N.i("delete"))}
        </button>`);
        return `<div class="table-row-actions">
            <button type="button" class="btn btn-outline-dark btn-sm table-row-more"
                    aria-haspopup="true" aria-expanded="false"
                    title="${escapeAttr(I18N.i("actions"))}" aria-label="${escapeAttr(I18N.i("actions"))}">
                <i class="bi bi-three-dots" aria-hidden="true"></i>
            </button>
            <div class="table-row-menu" hidden>${items.join("")}</div>
        </div>`;
    }

    // ---- catalog row removal ---------------------------------------------
    // Every new confirmation, including a late server conflict, starts unchecked.
    setForceRequired(required, reason = "") {
        this.removeTarget.requiresForce = !!required;
        this.removeTarget.force = false;
        $(this.id("#catalog-remove-force")).prop("checked", false).prop("disabled", false);
        $(this.id("#catalog-remove-force-group")).toggleClass("d-none", !required);
        $(this.id("#catalog-remove-submit")).prop("disabled", !!required);
        if (!required) return;
        $(this.id("#catalog-remove-error")).addClass("d-none").text("");
        $(this.id("#catalog-remove-title")).text(I18N.i("force remove"));
        $(this.id("#catalog-remove-prompt")).text(I18N.i("force remove prompt"));
        $(this.id("#catalog-remove-hint")).text([I18N.i("force remove hint"), reason].filter(Boolean).join(" "));
        $(this.id("#catalog-remove-submit")).text(I18N.i("force remove"));
    }

    removeErrorCode(err) {
        const body = err && err.responseJSON;
        return body && body.error && body.error.code ? String(body.error.code) : "";
    }

    openRemove(node, name) {
        const resource = this.resourceName();
        if (!this.manage || !resource || !node || !name) {
            return;
        }
        this.removeTarget = {node: node, name: name, resource: resource, force: false};
        $(this.id("#catalog-remove-error")).addClass("d-none").text("");
        $(this.id("#catalog-remove-title")).text(I18N.i("remove"));
        $(this.id("#catalog-remove-prompt")).text(I18N.i("are you sure you want to remove"));
        $(this.id("#catalog-remove-name")).text(name);
        $(this.id("#catalog-remove-hint")).text(I18N.i("catalog remove hint"));
        $(this.id("#catalog-remove-submit"))
            .removeClass("d-none").prop("disabled", false).text(I18N.i("remove"));
        this.setForceRequired(this.detailItemFor(node, name)?.protected);
        this.showRemoveModal(node, name);
    }

    // Bootstrap ignores show() while the same dialog's hide transition is
    // still running; queue the open behind the pending hidden event so a
    // dialog reopened right after a create/close still appears. reopen is the
    // entry method, which re-applies the dialog state before showing.
    showCatalogModal(selector, reopen) {
        const modal = $(selector);
        const instance = modal.data("bs.modal");
        if (instance && instance._isTransitioning) {
            if (!instance._isShown) {
                modal.one("hidden.bs.modal.polarstar-open", reopen);
            }
            return;
        }
        modal.modal("show");
    }

    // Bootstrap ignores show() while a previous hide transition is still
    // running; queue the open behind the pending hidden event so a second row
    // action right after a successful delete still gets its dialog.
    showRemoveModal(node, name) {
        const modal = $(this.id("#catalog-remove-modal"));
        const instance = modal.data("bs.modal");
        if (instance && instance._isTransitioning) {
            if (!instance._isShown) {
                modal.one("hidden.bs.modal.polarstar-open", () => this.openRemove(node, name));
            }
            return;
        }
        modal.modal("show");
    }

    closeRemove() {
        this.removeBusy = false;
        hideModal($(this.id("#catalog-remove-modal")));
    }

    submitRemove() {
        const target = this.removeTarget;
        if (!target || this.removeBusy) {
            return;
        }
        if (target.requiresForce && !$(this.id("#catalog-remove-force")).prop("checked")) {
            return;
        }
        target.force = !!target.requiresForce;
        $(this.id("#catalog-remove-force")).prop("disabled", true);
        if (target.batch) {
            this.submitRemoveBatch(target);
            return;
        }
        this.removeBusy = true;
        $(this.id("#catalog-remove-submit")).prop("disabled", true);
        this.deleteCatalogResource(target, (err, reason) => {
            this.removeBusy = false;
            const code = this.removeErrorCode(err);
            if (!target.force && Number(err && err.status) === 409 &&
                (code === "in_use" || code === "protected")) {
                this.setForceRequired(true, reason);
                return;
            }
            if (target.requiresForce) this.setForceRequired(true);
            else $(this.id("#catalog-remove-submit")).prop("disabled", false);
            $(this.id("#catalog-remove-error")).removeClass("d-none").text(reason || I18N.i("failed"));
        }, () => {
            this.removeBusy = false;
            this.removeTarget = null;
            hideModal($(this.id("#catalog-remove-modal")));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.load();
        });
    }

    // Force is scoped to the current confirmation and resource.
    deleteCatalogResource(target, fail, done) {
        const query = target.force ? "?force=true" : "";
        const suffix = `/nodes/${encodeURIComponent(target.node)}/proxy/api/v1/` +
            `${target.resource}/${encodeURIComponent(target.name)}${query}`;
        this.api.request("DELETE", suffix, undefined, () => {
            if (this.alive) {
                done();
            }
        }, (err) => {
            if (this.alive) {
                fail(err || {}, ClusterApi.reason(err || {}));
            }
        });
    }

    openLinkedTask() {
        const id = this.linkedTask;
        const clearLink = () => {
            if (!this.alive || this.linkedTask !== id || this.queryTask(this.tab) !== id) return;
            this.linkedTask = "";
            window.history.replaceState(null, "", this.hashFor("tasks"));
        };
        // Never open an unrelated node task with the same ID.
        if (!this.detailItemFor(TASK_MANAGER_NODE, id)) {
            clearLink();
            Alert.warn(this.api.tasks, I18N.i("linked task unavailable"));
            return;
        }
        this.openDetail(TASK_MANAGER_NODE, id);
        $(this.id("#catalog-detail-modal")).one("hidden.bs.modal", clearLink);
    }

    // ---- catalog detail (read-only) --------------------------------------
    // The aggregated list item already carries every field the dialog shows
    // (image sha256/osFamily, template interfaces, deploy key public key), so
    // opening a detail needs no extra request and works for a read-only guest.

    detailItemFor(node, key) {
        const byId = this.tab === "tasks";
        return this.items.find((item) => String((item && item.node) || "") === node &&
            String((item && (byId ? item.id : item.name)) || "") === key) || null;
    }

    // A fresh modal element per open avoids Bootstrap 4's stale transition
    // state when one detail is opened right after another was closed (the
    // pending hide of the old element cannot hide the new one).
    openDetail(node, key) {
        if (!this.detailable() || !node || !key) {
            return;
        }
        const item = this.detailItemFor(node, key);
        if (!item) {
            return;
        }
        this.detailItem = item;
        $(".modal-backdrop").remove();
        $("body").removeClass("modal-open").css("padding-right", "");
        const host = $(this.id("#catalog-detail-host"));
        if (host.length === 0) {
            return;
        }
        const actions = this.manage ? this.detailActionsHTML(item) : "";
        host.html(detailModalHTML(I18N.i(CATALOG_DETAIL[this.tab]), this.detailHTML(item), actions));
        host.find("#catalog-detail-modal").modal("show");
    }

    closeDetail() {
        this.detailItem = null;
        hideModal($(this.id("#catalog-detail-modal")));
    }

    interfacesText(interfaces) {
        const list = Array.isArray(interfaces) ? interfaces : [];
        if (list.length === 0) {
            return "—";
        }
        return list.map((item) => {
            const source = String((item && item.source) || "—");
            const model = String((item && item.model) || "virtio");
            return `${item?.network ? item.network + " · " : ""}${source} (${model})`;
        }).join(", ");
    }

    detailHTML(item) {
        if (this.tab === "tasks") return taskDetailHTML(item);
        const overview = detailCard("bi-info-circle", "overview", [
            ["name", item.name], ["node", item.node], ["owner", item.owner],
            ["visibility", visibilityText(item)],
            this.tab === "secrets" ? ["type", item.type] : ["protected", I18N.i(item.protected ? "yes" : "no")],
            ["created at", timestamp(item.createdAt)],
        ]);
        if (this.tab === "secrets") {
            return overview + detailCard("bi-key", "public key", [
                ["fingerprint", item.fingerprint], ["public key", item.publicKey],
            ]);
        }
        const os = detailCard("bi-display", "operating system", [
            ["os family", item.osFamily], ["arch", item.arch], ["default user", item.defaultUser],
            ...(this.tab === "templates" ? [["console password", I18N.i(item.consolePasswordSet ? "configured" : "not configured")]] : []),
        ]);
        if (this.tab === "images") {
            return overview + os + detailCard("bi-hdd", "image file", [
                ["datastore", item.datastore], ["format", item.format], ["size", this.bytes(item.size)],
                ["file", item.file], ["sha256", item.sha256],
            ]);
        }
        return overview + detailCard("bi-cpu", "resources", [
            ["cpu", item.defaultCpu], ["memory", memoryLabel(item.defaultMem)],
            ["min disk", item.minDisk], ["image", item.image], ["version", item.version],
            ["interfaces", this.interfacesText(item.interfaces)],
        ]) + os;
    }

    detailActionsHTML(item) {
        if (this.tab === "tasks" || !this.ownedByViewer(item)) {
            return this.privateKeyButton(item);
        }
        const actions = [];
        if (this.tab === "images") {
            actions.push(`<a class="btn btn-outline-dark btn-sm" data-detail-action="download"
                href="${escapeAttr(this.imageDownloadHref(item.node, item.name))}"
                download="${escapeAttr(item.name)}">
                <i class="bi bi-download" aria-hidden="true"></i>${escapeHtml(I18N.i("download"))}</a>`);
        }
        if (this.tab === "secrets") {
            actions.push(`<a class="btn btn-outline-dark btn-sm" data-detail-action="download-public-key"
                href="${escapeAttr(this.secretPublicKeyHref(item.node, item.name))}"
                download="${escapeAttr(item.name + ".pub")}">
                <i class="bi bi-key" aria-hidden="true"></i>${escapeHtml(I18N.i("download public key"))}</a>`);
        }
        if (this.tab === "secrets") actions.push(this.privateKeyButton(item));
        actions.push(`<button type="button" class="btn btn-outline-dark btn-sm" data-detail-action="owner">
            <i class="bi bi-person-badge" aria-hidden="true"></i>${escapeHtml(I18N.i("set owner"))}</button>`);
        if (this.tab === "templates") {
            actions.push(`<button type="button" class="btn btn-outline-dark btn-sm" data-detail-action="clone">
                <i class="bi bi-copy" aria-hidden="true"></i>${escapeHtml(I18N.i("clone template"))}
            </button>`);
        }
        actions.push(`<button type="button" class="btn btn-outline-info btn-sm" data-detail-action="distribute">
            <i class="bi bi-arrow-left-right" aria-hidden="true"></i>${escapeHtml(I18N.i("distribute"))}</button>`);
        actions.push(`<button type="button" class="btn btn-outline-danger btn-sm" data-detail-action="delete">
            <i class="bi bi-trash" aria-hidden="true"></i>${escapeHtml(I18N.i("delete"))}</button>`);
        return actions.join(" ");
    }

    // Distribute and delete both act on the row whose detail is open: close the
    // read-only dialog first so the action dialog is the only modal on screen.
    openOwner(node, name, resource) {
        const item = (this.items || []).find((entry) =>
            entry && String(entry.node) === String(node) && String(entry.name) === String(name)) || {};
        OwnerDialog.open({
            name: name,
            node: node,
            owner: item.owner || "",
            public: item.public === true, sharedTo: item.sharedTo || "",
            kind: resource, deployKey: resource === "secret" && item.type === "ssh_deploy_key",
        }, {
            onSubmit: (owner, publicValue, sharedTo, done, fail) =>
                this.api.setResourceOwner(resource, name, node, owner, publicValue, sharedTo, done, fail, item.accessVersion),
            onSuccess: () => this.load(),
            onError: (err) => Alert.danger(this.api.tasks, ClusterApi.reason(err)),
        });
    }

    onDetailAction(action) {
        const item = this.detailItem;
        if (!this.manage || !item ||
            !["delete", "distribute", "owner", "clone"].includes(action)) {
            return;
        }
        const node = String(item.node || "");
        const name = String(item.name || "");
        const resource = this.tab === "templates" ? "template" :
            this.tab === "images" ? "image" : "secret";
        this.closeDetail();
        if (action === "clone") {
            this.openAddTemplate(item);
            return;
        }
        if (action === "owner") {
            this.openOwner(node, name, resource);
            return;
        }
        if (action === "distribute") {
            this.openDistribute(node, name);
            return;
        }
        this.openRemove(node, name);
    }

    // ---- catalog create dialogs ------------------------------------------
    // Images, templates and deploy keys are created on the selected node
    // through the manager's node proxy, like the row actions.

    proxyPath(node, path) {
        return `/nodes/${encodeURIComponent(node)}/proxy/${path}`;
    }

    openAdd() {
        const spec = this.manage ? CATALOG_ADD[this.tab] : null;
        if (!spec) {
            return;
        }
        switch (spec.kind) {
        case "image":
            this.openAddImage();
            break;
        case "template":
            this.openAddTemplate();
            break;
        case "secret":
            this.openAddSecret();
            break;
        }
    }

    addError(kind, message) {
        const box = $(this.id(`#catalog-add-${kind}-error`));
        if (!message) {
            box.addClass("d-none").text("");
            return;
        }
        box.removeClass("d-none").text(String(message));
    }

    // loadAddNodes fills the shared node list used by the three create dialogs.
    // Disabled nodes are skipped and ready ones are listed first.
    loadAddNodes(kind, onDone) {
        this.api.nodes((resp) => {
            if (!this.alive) {
                return;
            }
            const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
            const ready = (node) => node.state === "ready" ? 0 : 1;
            this.addNodes = items.filter((node) => node && node.name && node.disabled !== true)
                .map((node) => ({
                    name: String(node.name),
                    state: node.status && node.status.state ? String(node.status.state) : "",
                }))
                .sort((a, b) => ready(a) - ready(b) || a.name.localeCompare(b.name));
            if (typeof onDone === "function") {
                onDone();
            }
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this.addNodes = [];
            if (typeof onDone === "function") {
                onDone();
            }
            this.addError(kind, ClusterApi.reason(err || {}));
        });
    }

    fillAddNodes(kind) {
        const select = $(this.id(`#catalog-add-${kind}-node`));
        select.empty();
        for (const node of this.addNodes) {
            select.append(new Option(node.state ? `${node.name} · ${node.state}` : node.name, node.name));
        }
        if (this.addNodes.length === 0) {
            select.append(new Option(I18N.i("no ready nodes"), ""));
        }
    }

    closeAdd(kind) {
        hideModal($(this.id(`#catalog-add-${kind}-modal`)));
        if (kind === "secret" && this.addCreated) {
            this.addCreated = false;
            document.dispatchEvent(new Event("polarstar:stats"));
            this.load();
        }
    }

    // Shared success path for image and template creation: the dialog closes,
    // the operator gets a toast and the current tab plus the rail counters are
    // refreshed.
    afterCreate(kind, missingPassword = false) {
        this.addBusy = false;
        hideModal($(this.id(`#catalog-add-${kind}-modal`)));
        const key = kind === "secret" ? "deploy key created" : `${kind} created`;
        if (missingPassword) Alert.warn(this.api.tasks, I18N.i("template password unsupported"));
        else Alert.success(this.api.tasks, I18N.i(key));
        document.dispatchEvent(new Event("polarstar:stats"));
        this.load();
    }

    // ---- add image -------------------------------------------------------

    bindAddImage() {
        $(this.id("#catalog-add-image-modal")).find("input[name=catalog-add-image-mode]")
            .off("change.polarstar").on("change.polarstar", () => this.updateAddImageMode());
        $(this.id("#catalog-add-image-node")).off("change.polarstar")
            .on("change.polarstar", () => this.loadImageDatastores());
        $(this.id("#catalog-add-image-datastore")).off("change.polarstar")
            .on("change.polarstar", () => this.resetImageFile());
        $(this.id("#catalog-add-image-path")).off("input.polarstar")
            .on("input.polarstar", () => this.updateAddImageSubmit());
        $(this.id("#catalog-add-image-browse")).off("click.polarstar").on("click.polarstar", () => {
            if ($(this.id("#catalog-add-image-browser")).hasClass("d-none")) {
                this.browseImageFiles("");
            } else {
                this.closeImageBrowser();
            }
        });
        $(this.id("#catalog-add-image-cancel")).off("click.polarstar")
            .on("click.polarstar", () => this.closeAdd("image"));
        $(this.id("#catalog-add-image-submit")).off("click.polarstar")
            .on("click.polarstar", () => this.submitAddImage());
    }

    openAddImage() {
        this.addBusy = false;
        this.addError("image", "");
        $(this.id("#catalog-add-image-upload-mode")).prop("checked", true);
        $(this.id("#catalog-add-image-os")).val("unknown");
        for (const id of ["#catalog-add-image-name", "#catalog-add-image-arch",
            "#catalog-add-image-user", "#catalog-add-image-path"]) {
            $(this.id(id)).val("");
        }
        $(this.id("#catalog-add-image-file")).val("");
        this.updateAddImageMode();
        $(this.id("#catalog-add-image-submit")).prop("disabled", true);
        $(this.id("#catalog-add-image-node")).empty().append(new Option(I18N.i("loading nodes"), ""));
        $(this.id("#catalog-add-image-datastore")).empty().append(new Option(I18N.i("select datastore"), ""));
        this.showCatalogModal(this.id("#catalog-add-image-modal"), () => this.openAddImage());
        this.loadAddNodes("image", () => {
            this.fillAddNodes("image");
            this.loadImageDatastores();
        });
    }

    addImageUploadMode() {
        return String($(this.id("#catalog-add-image-modal"))
            .find("input[name=catalog-add-image-mode]:checked").val() || "upload") === "upload";
    }

    updateAddImageMode() {
        const upload = this.addImageUploadMode();
        this.closeImageBrowser();
        $(this.id("#catalog-add-image-upload-pane")).toggleClass("d-none", !upload);
        $(this.id("#catalog-add-image-register-pane")).toggleClass("d-none", upload);
        this.updateAddImageSubmit();
    }

    updateAddImageSubmit() {
        const node = String($(this.id("#catalog-add-image-node")).val() || "");
        const datastore = String($(this.id("#catalog-add-image-datastore")).val() || "");
        const unavailable = this.addBusy || !node || !datastore;
        const needsFile = !this.addImageUploadMode() && !$(this.id("#catalog-add-image-path")).val().trim();
        $(this.id("#catalog-add-image-browse")).prop("disabled", unavailable);
        $(this.id("#catalog-add-image-submit")).prop("disabled", unavailable || needsFile);
    }

    resetImageFile() {
        this.closeImageBrowser();
        $(this.id("#catalog-add-image-path")).val("");
        this.updateAddImageSubmit();
    }

    closeImageBrowser() {
        this.imageFileSeq++;
        $(this.id("#catalog-add-image-browse")).attr("aria-expanded", "false");
        $(this.id("#catalog-add-image-browser")).addClass("d-none").empty();
    }

    browseImageFiles(directory) {
        const node = $(this.id("#catalog-add-image-node")).val();
        const datastore = $(this.id("#catalog-add-image-datastore")).val();
        if (!node || !datastore || this.addBusy || this.addImageUploadMode()) return;
        const seq = ++this.imageFileSeq;
        const browser = $(this.id("#catalog-add-image-browser")).empty().removeClass("d-none");
        $(this.id("#catalog-add-image-browse")).attr("aria-expanded", "true");
        const bar = $('<div class="d-flex align-items-center mb-2">').appendTo(browser);
        const parent = directory.split("/").slice(0, -1).join("/");
        $('<button type="button" class="btn btn-sm btn-outline-dark mr-2" data-file-up>')
            .text(I18N.i("parent directory")).prop("disabled", !directory)
            .on("click", () => this.browseImageFiles(parent)).appendTo(bar);
        $("<span class='text-truncate mr-auto'>").text("/" + directory).attr("title", "/" + directory).appendTo(bar);
        $('<button type="button" class="btn btn-sm btn-link ml-2">').text(I18N.i("refresh"))
            .on("click", () => this.browseImageFiles(directory)).appendTo(bar);
        const filter = $('<input type="search" class="form-control form-control-sm mb-1">')
            .attr({placeholder: I18N.i("search"), "aria-label": I18N.i("search")}).appendTo(browser);
        const list = $('<div class="overflow-auto" aria-live="polite">').css("max-height", "12rem")
            .text(I18N.i("loading")).appendTo(browser);
        this.api.datastoreVolumes(node, datastore, directory, (resp) => {
            if (!this.alive || seq !== this.imageFileSeq) return;
            const entries = (Array.isArray(resp?.items) ? resp.items : [])
                .filter(item => item?.name && ["dir", "file"].includes(item.type))
                .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
            const render = () => {
                const query = filter.val().trim().toLowerCase();
                list.empty();
                for (const item of entries) {
                    if (!item.name.toLowerCase().includes(query)) continue;
                    const folder = item.type === "dir";
                    const path = directory ? directory + "/" + item.name : item.name;
                    const row = $('<button type="button" class="btn btn-sm btn-link d-flex align-items-center w-100 text-left">')
                        .attr({"data-file-type": item.type, title: item.name}).appendTo(list);
                    $('<i class="bi mr-2" aria-hidden="true">').addClass(folder ? "bi-folder2-open" : "bi-file-earmark").appendTo(row);
                    $('<span class="text-truncate">').text(item.name).appendTo(row);
                    if (!folder && item.capacity) {
                        $('<small class="ml-auto pl-2 text-nowrap text-muted">').text(this.bytes(item.capacity)).appendTo(row);
                    }
                    row.on("click", () => {
                        if (folder) return this.browseImageFiles(path);
                        this.closeImageBrowser();
                        $(this.id("#catalog-add-image-path")).val(path).trigger("input").trigger("focus");
                        this.addError("image", "");
                    });
                }
                if (!list.children().length) list.text(I18N.i(query ? "no matching entries" : "empty directory"));
            };
            filter.on("input", render);
            render();
        }, err => {
            if (!this.alive || seq !== this.imageFileSeq) return;
            list.addClass("text-danger").text(ClusterApi.reason(err || {}));
        });
    }

    // The datastore dropdown is node-local; only pools that are running are
    // usable for a new image.
    loadImageDatastores() {
        const seq = ++this.imageDatastoreSeq;
        const node = String($(this.id("#catalog-add-image-node")).val() || "");
        const select = $(this.id("#catalog-add-image-datastore"));
        select.empty();
        this.resetImageFile();
        if (!node) {
            select.append(new Option(I18N.i("select datastore"), ""));
            return;
        }
        select.append(new Option(I18N.i("loading"), ""));
        const apply = (items) => {
            if (!this.alive || seq !== this.imageDatastoreSeq) {
                return;
            }
            const names = (Array.isArray(items) ? items : []).filter((item) => item && item.name &&
                ["running", "active"].indexOf(String(item.state || "").toLowerCase()) >= 0)
                .map((item) => String(item.name));
            select.empty();
            if (names.length === 0) {
                select.append(new Option(I18N.i("select datastore"), ""));
            } else {
                for (const name of names) {
                    select.append(new Option(name, name));
                }
            }
            this.updateAddImageSubmit();
        };
        const fail = (err) => {
            if (!this.alive || seq !== this.imageDatastoreSeq) {
                return;
            }
            select.empty().append(new Option(I18N.i("select datastore"), ""));
            this.addError("image", ClusterApi.reason(err || {}));
            this.updateAddImageSubmit();
        };
        // A guest password session sees only its own/public datastores. The
        // node-local legacy datastore list is not exposed through its proxy
        // (and would include private pools); use the filtered aggregate instead.
        if (Permission.isManagerGuestSession()) {
            this.api.datastores((resp) => {
                const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
                apply(items.filter((item) => item && String(item.node || "") === node));
            }, fail);
            return;
        }
        this.api.getJSON(this.proxyPath(node, "api/datastore"), (resp) => {
            if (!this.alive) {
                return;
            }
            apply((resp && Array.isArray(resp.items)) ? resp.items : []);
        }, fail);
    }

    submitAddImage() {
        if (this.addBusy) {
            return;
        }
        const node = String($(this.id("#catalog-add-image-node")).val() || "");
        const datastore = String($(this.id("#catalog-add-image-datastore")).val() || "");
        if (!node || !datastore) {
            return;
        }
        const name = String($(this.id("#catalog-add-image-name")).val() || "").trim();
        const arch = $(this.id("#catalog-add-image-arch")).val();
        const osFamily = String($(this.id("#catalog-add-image-os")).val() || "").trim();
        const defaultUser = String($(this.id("#catalog-add-image-user")).val() || "").trim();
        this.addError("image", "");
        if (this.addImageUploadMode()) {
            const input = $(this.id("#catalog-add-image-file"))[0];
            const file = input && input.files && input.files[0];
            if (!file) {
                this.addError("image", I18N.i("upload file"));
                return;
            }
            const params = new URLSearchParams();
            if (name) {
                params.set("name", name);
            }
            params.set("datastore", datastore);
            params.set("file", file.name);
            if (arch) {
                params.set("arch", arch);
            }
            if (osFamily) {
                params.set("osFamily", osFamily);
            }
            if (defaultUser) {
                params.set("defaultUser", defaultUser);
            }
            const formData = new FormData();
            formData.append("file", file, file.name);
            this.addBusy = true;
            $(this.id("#catalog-add-image-submit")).prop("disabled", true);
            $.ajax({
                url: `/api/v1${this.proxyPath(node, "api/v1/image/upload")}?${params.toString()}`,
                type: "POST",
                data: formData,
                processData: false,
                contentType: false,
                dataType: "json",
            }).done(() => {
                if (this.alive) {
                    this.afterCreate("image");
                }
            }).fail((e) => {
                if (!this.alive) {
                    return;
                }
                this.addBusy = false;
                this.updateAddImageSubmit();
                this.addError("image", ClusterApi.reason(e || {}));
            });
            return;
        }
        const file = String($(this.id("#catalog-add-image-path")).val() || "").trim();
        if (!file) {
            this.addError("image", I18N.i("select a file"));
            return;
        }
        const body = {datastore: datastore, file: file};
        if (arch) {
            body.arch = arch;
        }
        if (name) {
            body.name = name;
        }
        if (osFamily) {
            body.osFamily = osFamily;
        }
        if (defaultUser) {
            body.defaultUser = defaultUser;
        }
        this.addBusy = true;
        $(this.id("#catalog-add-image-submit")).prop("disabled", true);
        this.api.postJSON(this.proxyPath(node, "api/v1/image"), body, () => {
            if (this.alive) {
                this.afterCreate("image");
            }
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this.addBusy = false;
            this.updateAddImageSubmit();
            this.addError("image", ClusterApi.reason(err || {}));
        });
    }

    // ---- add template ----------------------------------------------------

    bindAddTemplate() {
        const modal = $(this.id("#catalog-add-template-modal"));
        bindSizePresets(modal.find("#catalog-add-template-mem"), "memory");
        bindSizePresets(modal.find("#catalog-add-template-mindisk"), "disk", modal.find("#catalog-add-template-mindisk-unit"));
        modal.find("details").off("toggle.polarstar").on("toggle.polarstar", function () {
            if (this.open) this.scrollIntoView({block: "nearest"});
        });
        modal.off(".templateSummary").on("input.templateSummary change.templateSummary",
            "details input:not([type=password]), details select", () => this.updateTemplateSummary());
        modal.off("hidden.bs.modal.password").on("hidden.bs.modal.password", () => clearTemplatePassword(modal));
        $(this.id("#catalog-add-template-image")).off("change.polarstar")
            .on("change.polarstar", () => {
                this.applyImageFamily();
                this.updateAddTemplateSubmit();
            });
        $(this.id("#catalog-add-template-os")).off("change.polarstar")
            .on("change.polarstar", () => { this.templateFamilyEdited = true; });
        $(this.id("#catalog-add-template-networks")).off("change.polarstar", "select")
            .on("change.polarstar", "select", () => this.updateAddTemplateSubmit());
        $(this.id("#catalog-add-template-node")).off("change.polarstar")
            .on("change.polarstar", () => {
                this.loadTemplateImages();
                this.loadTemplateNetworks();
            });
        $(this.id("#catalog-add-template-cancel")).off("click.polarstar")
            .on("click.polarstar", () => this.closeAdd("template"));
        $(this.id("#catalog-add-template-submit")).off("click.polarstar")
            .on("click.polarstar", () => this.submitAddTemplate());
        $(this.id("#catalog-add-template-add-network")).off("click.polarstar")
            .on("click.polarstar", () => {
                this.addTemplateNetwork().focus();
                this.updateAddTemplateSubmit();
            });
        $(this.id("#catalog-add-template-networks"))
            .off("click.polarstar", "[data-remove-template-network]")
            .on("click.polarstar", "[data-remove-template-network]", (e) => {
                const row = $(e.currentTarget).closest("[data-template-network-row]");
                const next = row.next().length ? row.next() : row.prev();
                row.remove();
                this.updateTemplateNetworkActions();
                this.updateAddTemplateSubmit();
                if (next.length) {
                    next.find("select").focus();
                }
            });
    }

    addTemplateNetwork(source) {
        const rows = $(this.id("#catalog-add-template-networks"));
        const row = $(`<div class="col-12 col-md-6 mb-2" data-template-network-row>
                <div class="input-group input-group-sm">
                    <select class="form-control" name="network"
                            aria-label="${escapeAttr(I18N.i("network interface"))}"></select>
                    <div class="input-group-append">
                        <button type="button" class="btn btn-outline-danger" data-remove-template-network
                                title="${escapeAttr(I18N.i("remove network interface"))}"
                                aria-label="${escapeAttr(I18N.i("remove network interface"))}">
                            <i class="bi bi-x-lg" aria-hidden="true"></i>
                        </button>
                    </div>
                </div>
            </div>`);
        rows.append(row);
        this.fillTemplateNetworkSelect(row.find("select"), source || "");
        this.updateTemplateNetworkActions();
        return row.find("select");
    }

    resetTemplateNetworks(interfaces = []) {
        $(this.id("#catalog-add-template-networks")).empty();
        for (const nic of interfaces?.length ? interfaces : [{}]) {
            this.addTemplateNetwork().data({model: nic.model || "virtio", originalSource: nic.source || "",
                originalNetwork: nic.network || ""});
        }
    }

    // Retain the network name as well as the node-local bridge.
    fillTemplateNetworkSelect(select, wanted, requireChoice = false, name = "") {
        const networks = Array.isArray(this.templateNetworks) ? this.templateNetworks : [];
        const matches = networks.filter((network) => name ? network.name === name : network.value === wanted);
        select.empty();
        if (networks.length === 0) {
            select.append(new Option(I18N.i("no available networks"), ""));
        } else {
            for (const network of networks) {
                const option = new Option(network.label, network.value);
                option.dataset.network = network.name;
                select.append(option);
            }
        }
        if (matches.length === 1) {
            select.prop("selectedIndex", networks.indexOf(matches[0]));
        } else if (networks.length && requireChoice) {
            select.prepend(new Option(I18N.i("choose virtual network"), "")).val("");
        } else if (networks.length > 0) {
            selectPrivateNetwork(select);
        }
    }

    loadTemplateNetworks() {
        const node = String($(this.id("#catalog-add-template-node")).val() || "");
        const seq = ++this.templateNetworkSeq;
        this.templateNetworks = [];
        this.refreshTemplateNetworks();
        if (!node) {
            return;
        }
        this.api.networksForNode(node, (resp) => {
            if (!this.alive || seq !== this.templateNetworkSeq) {
                return;
            }
            const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
            const seen = new Set();
            const networks = [];
            for (const item of items) {
                const bridge = String((item && item.bridge) || "").trim();
                if (!item || !item.name || !bridge || seen.has(item.name + "/" + bridge)) {
                    continue;
                }
                seen.add(item.name + "/" + bridge);
                const managed = item.managed === true || item.provider === "vxlan-mesh";
                const label = managed
                    ? `${item.name} · VXLAN ${item.vni || bridge}`
                    : [item.name, item.mode, item.address].filter(Boolean).join(" · ");
                networks.push({name: item.name, value: bridge, label: label});
            }
            this.templateNetworks = networks;
            this.refreshTemplateNetworks();
        }, () => {
            if (!this.alive || seq !== this.templateNetworkSeq) {
                return;
            }
            this.templateNetworks = [];
            this.refreshTemplateNetworks();
        });
    }

    refreshTemplateNetworks() {
        const sameNode = this.cloneSource?.node === $(this.id("#catalog-add-template-node")).val();
        $(this.id("#catalog-add-template-networks")).find("select").each((_, element) => {
            const source = $(element).data("originalSource");
            const name = $(element).data("originalNetwork");
            this.fillTemplateNetworkSelect($(element), sameNode ? source : "", !!(source || name), name);
        });
        this.updateAddTemplateSubmit();
    }

    updateTemplateNetworkActions() {
        const rows = $(this.id("#catalog-add-template-networks")).children();
        $(this.id("#catalog-add-template-add-network"))
            .prop("disabled", rows.length >= MAX_TEMPLATE_INTERFACES);
        rows.find("[data-remove-template-network]").prop("disabled", rows.length <= 1);
    }

    updateTemplateSummary() {
        const modal = $(this.id("#catalog-add-template-modal"));
        const field = key => modal.find("#catalog-add-template-" + key);
        const cpu = field("cpu").val();
        const memory = field("mem").val();
        const disk = field("mindisk").val();
        modal.find("[data-resource-summary]").text([
            cpu && cpu + " vCPU", memory && memory + " GiB",
            disk && I18N.i("min disk") + " " + disk + " " + field("mindisk-unit").val(),
        ].filter(Boolean).join(" · "));
        modal.find("[data-login-summary]").text([
            field("os").val() === "unknown" ? I18N.i("unknown") : field("os").find(":selected").text(),
            field("user").val().trim(),
        ].filter(Boolean).join(" · "));
    }

    openAddTemplate(original = null) {
        if (original && (this.tab !== "templates" || !this.manage || !this.ownedByViewer(original))) return;
        const modal = $(this.id("#catalog-add-template-modal"));
        clearTemplatePassword(modal);
        modal.find("details").prop("open", false);
        modal.find(".modal-body").scrollTop(0);
        this.cloneSource = original;
        ++this.templateImageSeq;
        this.addBusy = false;
        this.addError("template", "");
        const seq = ++this.templateNetworkSeq;
        this.templateNetworks = [];
        const disk = Utils.templateDiskFields(original?.minDisk);
        $(this.id("#catalog-add-template-title")).text(I18N.i(original ? "clone template" : "add template"));
        $(this.id("#catalog-add-template-name")).val(original ? original.name.slice(0, 59) + "-copy" : "");
        this.templateFamilyEdited = !!original?.osFamily;
        selectOSFamily($(this.id("#catalog-add-template-os")), original?.osFamily);
        $(this.id("#catalog-add-template-mindisk")).val(disk.value);
        $(this.id("#catalog-add-template-mindisk-unit")).val(disk.unit).trigger("change");
        $(this.id("#catalog-add-template-version")).val(original?.version || "v1");
        $(this.id("#catalog-add-template-user")).val(original?.defaultUser || "root");
        $(this.id("#catalog-add-template-cpu")).val(original?.defaultCpu || 2);
        $(this.id("#catalog-add-template-mem")).val((original?.defaultMem || 2048) / 1024).trigger("input");
        this.resetTemplateNetworks(original?.interfaces);
        $(this.id("#catalog-add-template-submit")).prop("disabled", true);
        $(this.id("#catalog-add-template-node")).empty().append(new Option(I18N.i("loading nodes"), ""));
        $(this.id("#catalog-add-template-image")).empty()
            .append(new Option(I18N.i("template needs image"), ""));
        this.showCatalogModal(this.id("#catalog-add-template-modal"), () => this.openAddTemplate(original));
        this.loadAddNodes("template", () => {
            if (seq !== this.templateNetworkSeq) return;
            this.fillAddNodes("template");
            if (original) $(this.id("#catalog-add-template-node")).val(original.node);
            this.loadTemplateImages();
            this.loadTemplateNetworks();
        });
    }

    applyImageFamily() {
        if (this.templateFamilyEdited) return;
        const option = $(this.id("#catalog-add-template-image")).find("option:selected");
        selectOSFamily($(this.id("#catalog-add-template-os")), option.data("osFamily"));
        this.updateTemplateSummary();
    }

    // Only the manager's catalog filters images by owner and visibility.
    // A direct share permits reading metadata, not using the image.
    loadTemplateImages() {
        const seq = ++this.templateImageSeq;
        const node = String($(this.id("#catalog-add-template-node")).val() || "");
        const select = $(this.id("#catalog-add-template-image"));
        select.empty();
        this.updateAddTemplateSubmit();
        if (!node) {
            select.append(new Option(I18N.i("template needs image"), ""));
            return;
        }
        this.addError("template", "");
        select.append(new Option(I18N.i("loading"), ""));
        this.loadCatalogRows("images", (resp) => {
            if (!this.alive || seq !== this.templateImageSeq) {
                return;
            }
            const images = resp.items.filter(item => item?.node === node && item.name &&
                (item.public || this.ownedByViewer(item)));
            if (resp.errors.length) this.addError("template", resp.errors[0].message);
            select.empty();
            if (images.length === 0) {
                select.append(new Option(I18N.i("template needs image"), ""));
            } else {
                for (const image of images) {
                    const option = new Option(architectureLabel(image.name, image.arch), image.name);
                    select.append($(option).data("osFamily", image.osFamily || "unknown"));
                }
                if (this.cloneSource) {
                    const wanted = node === this.cloneSource.node ? this.cloneSource.image : "";
                    if (images.some((item) => item.name === wanted)) {
                        select.val(wanted);
                    } else {
                        select.prepend(new Option(I18N.i("choose template image"), "")).val("");
                    }
                }
            }
            this.applyImageFamily();
            this.updateAddTemplateSubmit();
        }, (err) => {
            if (!this.alive || seq !== this.templateImageSeq) {
                return;
            }
            select.empty().append(new Option(I18N.i("template needs image"), ""));
            this.addError("template", ClusterApi.reason(err || {}));
            this.updateAddTemplateSubmit();
        }, {node});
    }

    updateAddTemplateSubmit() {
        const node = String($(this.id("#catalog-add-template-node")).val() || "");
        const image = String($(this.id("#catalog-add-template-image")).val() || "");
        const missing = $(this.id("#catalog-add-template-networks")).find("select").toArray()
            .some((field) => !field.value);
        $(this.id("#catalog-add-template-submit")).prop("disabled", this.addBusy || !node || !image || missing);
    }

    submitAddTemplate() {
        if (this.addBusy) {
            return;
        }
        const node = String($(this.id("#catalog-add-template-node")).val() || "");
        const image = String($(this.id("#catalog-add-template-image")).val() || "");
        const name = String($(this.id("#catalog-add-template-name")).val() || "").trim();
        if (!node || !image) {
            return;
        }
        if (!name) {
            this.addError("template", I18N.i("template name required"));
            $(this.id("#catalog-add-template-name")).trigger("focus");
            return;
        }
        const modal = $(this.id("#catalog-add-template-modal"));
        const cpu = modal.find("#catalog-add-template-cpu")[0];
        const memory = modal.find("#catalog-add-template-mem")[0];
        const disk = modal.find("#catalog-add-template-mindisk")[0];
        for (const field of [cpu, memory, disk]) {
            if (!field.validity.valid) {
                field.closest("details").open = true;
                field.reportValidity();
                return;
            }
        }
        this.addError("template", "");
        const body = {
            name: name,
            version: String($(this.id("#catalog-add-template-version")).val() || "v1").trim(),
            image: image,
            osFamily: String($(this.id("#catalog-add-template-os")).val() || "").trim(),
            defaultUser: String($(this.id("#catalog-add-template-user")).val() || "").trim(),
            defaultCpu: Number(cpu.value) || 0,
            defaultMem: Number(memory.value) * 1024,
        };
        const passwordError = readTemplatePassword(modal, body);
        if (passwordError) {
            modal.find("[data-template-login]").prop("open", true);
            this.addError("template", passwordError);
            modal.find("#template-console-password").trigger("focus");
            return;
        }
        const minDisk = String($(this.id("#catalog-add-template-mindisk")).val() || "").trim();
        const minDiskUnit = String($(this.id("#catalog-add-template-mindisk-unit")).val() || "GiB").trim() || "GiB";
        if (minDisk) {
            body.minDisk = `${minDisk}${minDiskUnit}`;
        }
        const interfaces = [];
        $(this.id("#catalog-add-template-networks"))
            .find("[data-template-network-row] select[name=network]")
            .each((index, element) => {
                const source = String($(element).val() || "").trim();
                if (source) {
                    interfaces.push({network: element.selectedOptions[0].dataset.network, source,
                        model: $(element).data("model") || "virtio"});
                }
            });
        if (!interfaces.length || interfaces.length !== $(this.id("#catalog-add-template-networks")).find("select").length) {
            this.addError("template", I18N.i("choose virtual network"));
            return;
        }
        body.interfaces = interfaces;
        this.addBusy = true;
        $(this.id("#catalog-add-template-submit")).prop("disabled", true);
        this.api.postJSON(this.proxyPath(node, "api/v1/template"), body, (created) => {
            if (this.alive) {
                this.afterCreate("template", body.consolePassword && !created?.consolePasswordSet);
            }
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this.addBusy = false;
            this.updateAddTemplateSubmit();
            this.addError("template", ClusterApi.reason(err || {}));
        });
    }

    // ---- add deploy key --------------------------------------------------

    bindAddSecret() {
        $(this.id("#catalog-add-secret-modal")).find("input[name=catalog-add-secret-mode]")
            .off("change.polarstar").on("change.polarstar", () => this.updateAddSecretMode());
        $(this.id("#catalog-add-secret-cancel")).off("click.polarstar")
            .on("click.polarstar", () => this.closeAdd("secret"));
        $(this.id("#catalog-add-secret-submit")).off("click.polarstar")
            .on("click.polarstar", () => this.submitAddSecret());
        $(this.id("#catalog-add-secret-copy")).off("click.polarstar")
            .on("click.polarstar", () => this.copySecretKey());
        $(this.id("#catalog-add-secret-download")).off("click.polarstar")
            .on("click.polarstar", () => this.downloadSecretKey());
    }

    openAddSecret() {
        this.addBusy = false;
        this.addCreated = false;
        this.secretResultName = "";
        this.addError("secret", "");
        $(this.id("#catalog-add-secret-form")).removeClass("d-none");
        $(this.id("#catalog-add-secret-result")).addClass("d-none");
        $(this.id("#catalog-add-secret-result-public")).text("—");
        $(this.id("#catalog-add-secret-result-fingerprint")).text("—");
        $(this.id("#catalog-add-secret-name")).val("");
        $(this.id("#catalog-add-secret-public")).val("");
        $(this.id("#catalog-add-secret-generate-mode")).prop("checked", true);
        $(this.id("#catalog-add-secret-submit"))
            .removeClass("d-none").prop("disabled", true);
        $(this.id("#catalog-add-secret-cancel")).text(I18N.i("cancel"));
        $(this.id("#catalog-add-secret-node")).empty().append(new Option(I18N.i("loading nodes"), ""));
        this.updateAddSecretMode();
        this.showCatalogModal(this.id("#catalog-add-secret-modal"), () => this.openAddSecret());
        this.loadAddNodes("secret", () => {
            this.fillAddNodes("secret");
            this.updateAddSecretMode();
        });
    }

    addSecretImportMode() {
        return String($(this.id("#catalog-add-secret-modal"))
            .find("input[name=catalog-add-secret-mode]:checked").val() || "generate") === "import";
    }

    updateAddSecretMode() {
        const importing = this.addSecretImportMode();
        $(this.id("#catalog-add-secret-import-pane")).toggleClass("d-none", !importing);
        $(this.id("#catalog-add-secret-submit")).prop("disabled", this.addBusy ||
            String($(this.id("#catalog-add-secret-node")).val() || "") === "");
    }

    submitAddSecret() {
        if (this.addBusy) {
            return;
        }
        const node = String($(this.id("#catalog-add-secret-node")).val() || "");
        const name = String($(this.id("#catalog-add-secret-name")).val() || "").trim();
        if (!node) {
            return;
        }
        if (!name) {
            this.addError("secret", I18N.i("name"));
            return;
        }
        const importing = this.addSecretImportMode();
        const body = {name: name, type: importing ? "ssh_public_key" : "ssh_deploy_key"};
        if (importing) {
            const publicKey = String($(this.id("#catalog-add-secret-public")).val() || "").trim();
            if (!publicKey) {
                this.addError("secret", I18N.i("public key"));
                return;
            }
            body.publicKey = publicKey;
        }
        this.addError("secret", "");
        this.addBusy = true;
        $(this.id("#catalog-add-secret-submit")).prop("disabled", true);
        this.api.postJSON(this.proxyPath(node, "api/v1/secret"), body, (resp) => {
            if (this.alive) {
                this.showSecretResult(resp || {}, name);
            }
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this.addBusy = false;
            this.updateAddSecretMode();
            this.addError("secret", ClusterApi.reason(err || {}));
        });
    }

    // The created key is shown once, with Copy and Download: generated private
    // material stays on the node, only the public half is returned.
    showSecretResult(secret, name) {
        this.addBusy = false;
        this.addCreated = true;
        this.secretResultName = String(secret.name || name || "deploy-key");
        const publicKey = String(secret.publicKey || "");
        $(this.id("#catalog-add-secret-form")).addClass("d-none");
        $(this.id("#catalog-add-secret-result")).removeClass("d-none");
        $(this.id("#catalog-add-secret-result-public")).text(publicKey || "—");
        $(this.id("#catalog-add-secret-result-fingerprint")).text(String(secret.fingerprint || "—"));
        $(this.id("#catalog-add-secret-copy")).prop("disabled", !publicKey);
        $(this.id("#catalog-add-secret-download")).prop("disabled", !publicKey);
        $(this.id("#catalog-add-secret-submit")).addClass("d-none");
        $(this.id("#catalog-add-secret-cancel")).text(I18N.i("close"));
    }

    copySecretKey() {
        const text = String($(this.id("#catalog-add-secret-result-public")).text() || "");
        if (!text || text === "—") {
            return;
        }
        const done = () => Alert.success(this.api.tasks, I18N.i("public key copied"));
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            navigator.clipboard.writeText(text).then(done).catch(() => this.copySecretFallback(text, done));
            return;
        }
        this.copySecretFallback(text, done);
    }

    copySecretFallback(text, done) {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        let copied = false;
        try {
            copied = document.execCommand("copy");
        } catch (e) {
            copied = false;
        }
        area.remove();
        if (copied) {
            done();
        }
    }

    downloadSecretKey() {
        const text = String($(this.id("#catalog-add-secret-result-public")).text() || "");
        if (!text || text === "—") {
            return;
        }
        const body = text.endsWith("\n") ? text : `${text}\n`;
        const url = URL.createObjectURL(new Blob([body], {type: "text/plain"}));
        const link = document.createElement("a");
        link.href = url;
        link.download = `${this.secretResultName || "deploy-key"}.pub`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 0);
    }

    renderTabs() {
        const tabs = $(this.id("#catalog-tabs"));
        tabs.empty();
        for (const tab of this.tabs) {
            const active = tab.id === this.tab;
            const link = $("<a>", {
                "class": `devices-tab${active ? " is-active" : ""}`,
                href: this.hashFor(tab.id),
                "data-tab": tab.id,
                role: "tab",
                "aria-selected": active ? "true" : "false",
            });
            link.append($("<i>", {"class": `bi ${tab.icon}`, "aria-hidden": "true"}));
            link.append($("<span>").text(I18N.i(tab.label)));
            tabs.append(link);
        }
        this.renderAddButton();
        this.renderBatchBar();
    }

    // The header create button follows the active tab (templates / images /
    // deploy keys); the background tasks tab and a read-only shell get none.
    renderAddButton() {
        const box = $(this.id("#catalog-add"));
        if (box.length === 0) {
            return;
        }
        const spec = this.manage ? CATALOG_ADD[this.tab] : null;
        if (!spec) {
            box.empty();
            return;
        }
        box.html(`<button id="catalog-add-button" type="button"
                class="btn btn-outline-info btn-sm flex-shrink-0 mr-2">
            <i class="bi ${spec.icon}" aria-hidden="true"></i>${escapeHtml(I18N.i(spec.label))}
        </button>`);
    }

    renderBanner() {
        const box = $(this.id("#catalog-banner"));
        box.empty();
        if (!this.partial && this.errors.length === 0) {
            box.addClass("d-none");
            return;
        }
        box.removeClass("d-none");
        const names = [];
        for (const item of this.errors) {
            const node = String(item.node || "");
            const code = String(item.code || "node_error");
            names.push(node ? `${node} · ${code}` : code);
        }
        const text = names.length ? names.join(", ") : I18N.i("partial cluster hint");
        box.html(`<div class="alert alert-warning mb-2" role="alert">
            <i class="bi bi-exclamation-triangle" aria-hidden="true"></i>
            ${escapeHtml(I18N.i("partial cluster"))}
            <span class="small d-block mt-1">${escapeHtml(text)}</span>
        </div>`);
    }

    columns() {
        const columns = this.baseColumns();
        // A writer can select rows on every tab, including the read-only task
        // feed (finished records can be deleted in a batch); the three
        // resource tables additionally render the per-row action menu.
        if (this.selectable()) {
            columns.unshift("select");
        }
        if (this.actionable()) {
            columns.push("actions");
        }
        return columns;
    }

    baseColumns() {
        switch (this.tab) {
        case "images":
            return ["node", "name", "owner", "visibility", "arch", "datastore", "file", "format", "size", "protected"];
        case "secrets":
            return ["node", "name", "owner", "visibility", "type", "fingerprint", "created"];
        case "tasks":
            return ["node", "id", "op", "target", "state", "progress", "created at"];
        default:
            return ["node", "name", "owner", "visibility", "image", "arch", "version", "cpu", "memory", "protected"];
        }
    }

    row(item) {
        const visibility = visibilityText(item);
        switch (this.tab) {
        case "images":
            return [item.node, item.name, item.owner || "—", visibility, item.arch || "—", item.datastore, item.file, item.format, this.bytes(item.size),
                item.protected ? I18N.i("yes") : I18N.i("no")];
        case "secrets":
            return [item.node, item.name, item.owner || "—", visibility, item.type, item.fingerprint, timestamp(item.createdAt)];
        case "tasks":
            return [item.node, item.id, item.op, item.target, item.state,
                `${Number(item.progress) || 0}%`, timestamp(item.createdAt)];
        default:
            return [item.node, item.name, item.owner || "—", visibility, item.image, item.arch || "—", item.version,
                item.defaultCpu == null ? "—" : item.defaultCpu,
                memoryLabel(item.defaultMem),
                item.protected ? I18N.i("yes") : I18N.i("no")];
        }
    }

    bytes(value) {
        const size = Number(value) || 0;
        if (size <= 0) {
            return "—";
        }
        const units = ["B", "KiB", "MiB", "GiB", "TiB"];
        let index = 0;
        let n = size;
        while (n >= 1024 && index < units.length - 1) {
            n /= 1024;
            index++;
        }
        return `${n.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
    }

    changePage(page) {
        this.page = page;
        this.clearSelection();
        this.renderTable();
    }

    groupRows(rows) {
        if (this.catalogNodes.size < 2) return rows;
        const groups = new Map();
        for (const item of rows) {
            const key = catalogIdentity(this.tab, item);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(item);
        }
        const grouped = new Map();
        for (const copies of groups.values()) {
            if (copies.length < 2 || (this.tab === "secrets" && copies.length !== this.catalogNodes.size)) continue;
            const nodes = new Set(copies.map(item => item.node));
            if (nodes.size !== copies.length || !copies.every(item => this.catalogNodes.has(item.node))) continue;
            for (const item of copies) grouped.set(item, copies);
        }
        return rows.flatMap(item => {
            const copies = grouped.get(item);
            if (!copies) return [item];
            return copies[0] === item ? [{copies}] : [];
        });
    }

    selectCell(index, copyIndex) {
        if (!this.selectable()) return "";
        const copy = copyIndex == null ? "" : ` data-copy="${copyIndex}"`;
        return `<td class="cell-select"><input type="checkbox" class="js-select" data-row="${index}"${copy}
                aria-label="${escapeAttr(I18N.i("select row"))}"></td>`;
    }

    renderGroup(copies, index) {
        const coverage = copies.length === this.catalogNodes.size
            ? I18N.i("resource all nodes") + " (" + copies.length + ")"
            : I18N.i("resource node count").replace("{count}", copies.length);
        const cells = copies.map(item => this.row(item));
        const values = cells[0].slice(1).map((value, i) =>
            cells.every(row => row[i + 1] === value) ? value : I18N.i("resource varies"));
        return `<tr class="catalog-group">
            ${this.selectCell(index)}
            <td class="text-nowrap"><button type="button" data-catalog-expand="${index}" aria-expanded="false"
                aria-label="${escapeAttr(I18N.i("resource view nodes") + " · " + copies[0].name)}"
                class="btn btn-link btn-sm p-0"><i class="bi bi-chevron-right" aria-hidden="true"></i>
                ${escapeHtml(coverage)}</button></td>
            ${values.map(value => `<td>${escapeHtml(value)}</td>`).join("")}
            ${this.actionable() ? "<td></td>" : ""}
        </tr>`;
    }

    toggleGroup(button) {
        const row = button.closest("tr");
        const expand = button.attr("aria-expanded") !== "true";
        button.attr("aria-expanded", String(expand)).find("i")
            .toggleClass("bi-chevron-right", !expand).toggleClass("bi-chevron-down", expand);
        if (expand) {
            const index = Number(button.attr("data-catalog-expand"));
            const {copies} = this.pageRows[index];
            const children = copies.map((item, i) => this.renderRow(item, index, i)).join("");
            row.after($(children).addClass("catalog-copy"));
        } else {
            row.nextUntil(":not(.catalog-copy)").remove();
        }
        this.updateBatchBar();
    }

    renderTable(emptyText) {
        const body = $(this.id("#catalog-body"));
        const columns = this.columns();
        const head = $(this.id("#catalog-head"));
        head.html(columns.map((column) => column === "select"
            ? `<th class="cell-select"><input id="catalog-select-all" type="checkbox"
                    aria-label="${I18N.i("select all rows")}"></th>`
            : `<th>${escapeHtml(I18N.i(column))}</th>`).join(""));
        const needle = this.needle;
        const matches = needle ? this.items.filter(item =>
            this.row(item).some(value => String(value ?? "").toLowerCase().includes(needle))) : this.items;
        const rows = this.groupRows(matches);
        if (!emptyText) {
            this.page = Math.max(1, Math.min(this.page, Math.ceil(rows.length / this.pageSize)));
        }
        updateListPager($(this.id("#catalog-pager")), rows.length, this.page, this.pageSize);
        if (rows.length === 0) {
            this.pageRows = [];
            body.html(`<tr><td colspan="${columns.length}" class="text-center text-muted py-4">
                ${escapeHtml(emptyText || I18N.i("no data to display"))}</td></tr>`);
            this.updateBatchBar();
            return;
        }
        const start = (this.page - 1) * this.pageSize;
        this.pageRows = rows.slice(start, start + this.pageSize);
        body.html(this.pageRows.map((item, index) => item.copies
            ? this.renderGroup(item.copies, index) : this.renderRow(item, index)).join(""));
        this.updateBatchBar();
    }

    // renderRow keeps the data cells shared. On a resource tab the name opens
    // the read-only detail dialog (every viewer); the selection checkbox and
    // the action menu cell are added only for a writer.
    renderRow(item, rowIndex, copyIndex) {
        const detail = this.detailable();
        const cellsHtml = this.row(item).map((value, index) => {
            const text = escapeHtml(value);
            if (index === 0) {
                return `<td class="text-nowrap"><span class="node-name">${text}</span></td>`;
            }
            if (detail && index === 1) {
                return `<td><button type="button"
                        class="btn btn-link btn-sm p-0 js-catalog-detail">${text}</button></td>`;
            }
            return `<td>${text}</td>`;
        }).join("");
        const identities = [];
        if (this.selectable() || detail) {
            identities.push(` data-node="${escapeAttr(item && item.node)}"`);
        }
        if (this.tab === "tasks" && (this.selectable() || detail)) {
            identities.push(` data-id="${escapeAttr(item && item.id)}" data-state="${escapeAttr(item && item.state)}"`);
        } else if (detail || this.selectable()) {
            identities.push(` data-name="${escapeAttr(item && item.name)}"`);
        }
        const attrs = identities.join("");
        const actions = this.actionable()
            ? `<td class="text-nowrap">${this.rowActionsHTML(item)}</td>` : "";
        return `<tr${attrs}>${this.selectCell(rowIndex, copyIndex)}${cellsHtml}${actions}</tr>`;
    }

    destroy() {
        this.alive = false;
        this.seq = 0;
        this.distributeJob += 1;
        this.stopDistributePolling();
        if (this.authPanel) {
            this.authPanel.destroy();
            this.authPanel = null;
        }
        window.removeEventListener("hashchange", this.onHash);
    }

    template() {
        return this.compile(`
        <div id="index" class="polarstar-page">
        <div id="catalog-page-card" class="card shadow">
            <div class="card-header">
                <div class="d-flex align-items-center flex-wrap">
                    <div class="page-head mr-2 flex-grow-1" style="min-width:0">
                        <span class="page-mark tone-sky"><img class="page-mark-logo" src="/static/images/catalog.svg" alt=""></span>
                        <span class="page-head-text">
                            <span class="page-head-title">{{'catalog' | i}}</span>
                            <span class="page-head-desc">{{'catalog description' | i}}</span>
                        </span>
                    </div>
                </div>
            </div>
            <div class="card-body">
                <div class="row card-body-hdl align-items-center">
                    <div class="col-auto mr-auto">
                        <div class="devices-subnav" role="tablist" id="catalog-tabs"></div>
                    </div>
                    <div class="col-auto d-flex align-items-center">
                        <div id="catalog-filter-wrap" class="list-filter mr-2">
                            <i class="bi bi-search" aria-hidden="true"></i>
                            <input id="catalog-filter" type="search" class="form-control form-control-sm"
                                   autocomplete="off" placeholder="{{'filter files' | i}}">
                        </div>
                        <button id="catalog-refresh" type="button" class="btn btn-outline-dark btn-sm">
                            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'refresh' | i}}
                        </button>
                        <span id="catalog-add" class="d-flex align-items-center flex-shrink-0 ml-2"></span>
                    </div>
                </div>
                <div id="catalog-banner" class="d-none"></div>
                <div id="catalog-auth-panel" class="d-none"></div>
                ${this.manage ? `<div id="catalog-batch-bar" class="polarstar-batch d-none" role="region"
                     aria-label="{{'batch actions' | i}}">
                    <span id="catalog-batch-count" class="polarstar-batch-count">0</span>
                    <span id="catalog-batch-buttons" class="btn-group btn-group-sm"></span>
                    <button id="catalog-batch-clear" type="button" class="btn btn-link btn-sm">
                        {{'clear selection' | i}}
                    </button>
                </div>` : ""}
                <div id="catalog-table" class="card-body-tbl">
                    <table class="table table-striped">
                        <thead><tr id="catalog-head"></tr></thead>
                        <tbody id="catalog-body"></tbody>
                    </table>
                </div>
                ${listPager("catalog-")}
            </div>
        </div>
        ${this.manage ? `<div id="catalog-distribute-modal" class="modal fade" tabindex="-1" role="dialog"
             aria-hidden="true" aria-labelledby="catalog-distribute-title">
            <div class="modal-dialog modal-dialog-centered" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title" id="catalog-distribute-title">{{'distribute' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal"
                                aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
                    </div>
                    <div class="modal-body">
                        <p class="text-muted small">{{'distribute item description' | i}}</p>
                        <div id="catalog-distribute-error" class="alert alert-danger d-none py-2" role="alert"></div>
                        <div id="catalog-distribute-form">
                            <div id="catalog-distribute-item" class="mb-3"></div>
                            <div class="form-group">
                                <label for="catalog-distribute-target">{{'target node' | i}}</label>
                                <select id="catalog-distribute-target" class="form-control form-control-sm"></select>
                            </div>
                            <div id="catalog-distribute-datastore-group" class="form-group mb-0">
                                <label for="catalog-distribute-datastore">{{'target datastore' | i}}</label>
                                <select id="catalog-distribute-datastore" class="form-control form-control-sm"></select>
                                <small class="form-text text-muted">{{'target datastore hint' | i}}</small>
                            </div>
                        </div>
                        <div id="catalog-distribute-progress" class="d-none">
                            <div class="progress" style="height:8px">
                                <div id="catalog-distribute-bar" class="progress-bar bg-info" role="progressbar"
                                     style="width:0%" aria-valuenow="0" aria-valuemin="0" aria-valuemax="100"></div>
                            </div>
                            <div class="d-flex justify-content-between align-items-center mt-1">
                                <span id="catalog-distribute-stage" class="text-muted small">—</span>
                                <span id="catalog-distribute-percent" class="text-muted small">0%</span>
                            </div>
                            <div class="mt-2 small">
                                <span class="text-muted">{{'task' | i}}</span>
                                <span id="catalog-distribute-task" class="res-code">—</span>
                            </div>
                            <p id="catalog-distribute-async" class="text-muted small mt-1 mb-0">{{'distribute async hint' | i}}</p>
                            <div id="catalog-distribute-items" class="mt-2 small"></div>
                            <div id="catalog-distribute-summary" class="alert d-none mt-2 mb-0 py-2" role="status"></div>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button id="catalog-distribute-close" type="button"
                                class="btn btn-outline-dark btn-sm">{{'close' | i}}</button>
                        <button id="catalog-distribute-submit" type="button"
                                class="btn btn-outline-info btn-sm">{{'distribute' | i}}</button>
                    </div>
                </div>
            </div>
        </div>` : ""}
        ${this.manage ? `<div id="catalog-remove-modal" class="modal fade" tabindex="-1" role="dialog"
             aria-hidden="true" aria-labelledby="catalog-remove-title">
            <div class="modal-dialog modal-dialog-centered" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title text-danger" id="catalog-remove-title">{{'remove' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal"
                                aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
                    </div>
                    <div class="modal-body">
                        <div id="catalog-remove-error" class="alert alert-danger d-none py-2" role="alert"></div>
                        <p class="text-center font-weight-normal">
                            <span id="catalog-remove-prompt"></span>
                            <span class="font-weight-bold" id="catalog-remove-name"></span>?
                        </p>
                        <p class="text-center text-muted small mb-0" id="catalog-remove-hint"></p>
                        <div class="custom-control custom-checkbox mt-3 d-none" id="catalog-remove-force-group">
                            <input type="checkbox" class="custom-control-input" id="catalog-remove-force">
                            <label class="custom-control-label text-danger" for="catalog-remove-force">{{'catalog force checkbox' | i}}</label>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button id="catalog-remove-cancel" type="button"
                                class="btn btn-outline-dark btn-sm">{{'cancel' | i}}</button>
                        <button id="catalog-remove-submit" type="button"
                                class="btn btn-danger btn-sm">{{'remove' | i}}</button>
                    </div>
                </div>
            </div>
        </div>` : ""}
        ${this.manage ? `<div id="catalog-add-image-modal" class="modal fade" tabindex="-1" role="dialog"
             aria-hidden="true" aria-labelledby="catalog-add-image-title">
            <div class="modal-dialog modal-dialog-centered" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title" id="catalog-add-image-title">{{'add image' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal"
                                aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
                    </div>
                    <div class="modal-body">
                        <div id="catalog-add-image-error" class="alert alert-danger d-none py-2" role="alert"></div>
                        <div class="form-row">
                            <div class="form-group col-md-6">
                                <label for="catalog-add-image-node">{{'node' | i}}</label>
                                <select id="catalog-add-image-node" class="form-control form-control-sm"></select>
                            </div>
                            <div class="form-group col-md-6">
                                <label for="catalog-add-image-datastore">{{'datastore' | i}}</label>
                                <select id="catalog-add-image-datastore" class="form-control form-control-sm"></select>
                            </div>
                        </div>
                        <div class="form-group">
                            <label>{{'mode' | i}}</label>
                            <div class="d-flex align-items-center">
                                <input id="catalog-add-image-upload-mode" type="radio" class="mr-2"
                                       name="catalog-add-image-mode" value="upload" checked>
                                <label class="mb-0 mr-3" for="catalog-add-image-upload-mode">{{'upload file' | i}}</label>
                                <input id="catalog-add-image-register-mode" type="radio" class="mr-2"
                                       name="catalog-add-image-mode" value="register">
                                <label class="mb-0" for="catalog-add-image-register-mode">{{'register existing file' | i}}</label>
                            </div>
                        </div>
                        <div class="form-row">
                            <div class="form-group col-md-4">
                                <label for="catalog-add-image-name">{{'name' | i}}</label>
                                <input id="catalog-add-image-name" type="text"
                                       class="form-control form-control-sm" autocomplete="off">
                            </div>
                            <div class="form-group col-md-4">
                                <label for="catalog-add-image-arch">{{'arch' | i}}</label>
                                <select id="catalog-add-image-arch" class="form-control form-control-sm">${architectureOptions}</select>
                            </div>
                            <div class="form-group col-md-4">
                                <label for="catalog-add-image-os">{{'os family' | i}}</label>
                                <select id="catalog-add-image-os" class="form-control form-control-sm">${osFamilyOptions}</select>
                            </div>
                        </div>
                        <div class="form-group">
                            <label for="catalog-add-image-user">{{'default user' | i}}</label>
                            <input id="catalog-add-image-user" type="text"
                                   class="form-control form-control-sm" autocomplete="off" placeholder="root">
                        </div>
                        <div id="catalog-add-image-upload-pane" class="form-group">
                            <label for="catalog-add-image-file">{{'upload file' | i}}</label>
                            <input id="catalog-add-image-file" type="file" class="form-control-file">
                            <small class="form-text text-muted">{{'image upload hint' | i}}</small>
                        </div>
                        <div id="catalog-add-image-register-pane" class="form-group d-none">
                            <label for="catalog-add-image-path">{{'file' | i}}</label>
                            <div class="input-group input-group-sm">
                                <input id="catalog-add-image-path" type="text"
                                       class="form-control" autocomplete="off" placeholder="images/base.qcow2">
                                <div class="input-group-append">
                                    <button id="catalog-add-image-browse" type="button" class="btn btn-file-picker"
                                            aria-controls="catalog-add-image-browser" aria-expanded="false" disabled>
                                        <i class="bi bi-folder2-open" aria-hidden="true"></i> {{'select file' | i}}
                                    </button>
                                </div>
                            </div>
                            <small class="form-text text-muted">{{'register file hint' | i}}</small>
                            <div id="catalog-add-image-browser" class="d-none mt-2 border rounded p-2"></div>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button id="catalog-add-image-cancel" type="button"
                                class="btn btn-outline-dark btn-sm">{{'cancel' | i}}</button>
                        <button id="catalog-add-image-submit" type="button"
                                class="btn btn-outline-success btn-sm" disabled>{{'create' | i}}</button>
                    </div>
                </div>
            </div>
        </div>
        <div id="catalog-add-template-modal" class="modal fade" tabindex="-1" role="dialog"
             aria-hidden="true" aria-labelledby="catalog-add-template-title">
            <div class="modal-dialog modal-dialog-centered modal-lg" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title" id="catalog-add-template-title">{{'add template' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal"
                                aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
                    </div>
                    <div class="modal-body">
                        <section class="template-section" aria-labelledby="template-basics-title">
                            <h6 id="template-basics-title" class="template-section-title">
                                <i class="bi bi-file-earmark-text" aria-hidden="true"></i>{{'template basics' | i}}
                            </h6>
                            <div class="form-row">
                                <div class="form-group col-8">
                                    <label for="catalog-add-template-name">{{'name' | i}}</label>
                                    <input id="catalog-add-template-name" type="text"
                                           class="form-control form-control-sm" autocomplete="off">
                                </div>
                                <div class="form-group col-4">
                                    <label for="catalog-add-template-version">{{'version' | i}}</label>
                                    <input id="catalog-add-template-version" type="text"
                                           class="form-control form-control-sm" autocomplete="off" placeholder="v1">
                                </div>
                                <div class="form-group col-sm-6">
                                    <label for="catalog-add-template-node">{{'node' | i}}</label>
                                    <select id="catalog-add-template-node" class="form-control form-control-sm"></select>
                                </div>
                                <div class="form-group col-sm-6">
                                    <label for="catalog-add-template-image">{{'image' | i}}</label>
                                    <select id="catalog-add-template-image" class="form-control form-control-sm"></select>
                                </div>
                            </div>
                        </section>
                        <section class="template-section" aria-labelledby="template-networks-title">
                            <div class="template-section-title">
                                <h6 id="template-networks-title">
                                    <i class="bi bi-hdd-network" aria-hidden="true"></i>{{'network interfaces' | i}}
                                </h6>
                                <button id="catalog-add-template-add-network" type="button"
                                        class="btn btn-link btn-sm ml-auto px-0">
                                    <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'add environment network' | i}}
                                </button>
                            </div>
                            <div id="catalog-add-template-networks" class="form-row"
                                 role="group" aria-labelledby="template-networks-title"></div>
                        </section>
                        <details class="template-section" data-template-resources>
                            <summary class="template-section-title">
                                <i class="bi bi-cpu" aria-hidden="true"></i>{{'default resources' | i}}
                                <span class="template-summary" data-resource-summary></span>
                                <i class="bi bi-chevron-down" aria-hidden="true"></i>
                            </summary>
                            <div class="form-row">
                                <div class="form-group col-sm-2">
                                    <label for="catalog-add-template-cpu">{{'cpu' | i}}</label>
                                    <input id="catalog-add-template-cpu" type="number" min="1" step="1"
                                           class="form-control form-control-sm">
                                </div>
                                <div class="form-group col-sm-5">
                                    <label for="catalog-add-template-mem">{{'memory gib' | i}}</label>
                                    <input id="catalog-add-template-mem" type="number" min="0.0625" step="0.0625"
                                           class="form-control form-control-sm">
                                </div>
                                <div class="form-group col-sm-5">
                                    <label for="catalog-add-template-mindisk">{{'min disk' | i}}</label>
                                    <div class="input-group">
                                        <input id="catalog-add-template-mindisk" type="number" min="0" step="any"
                                               class="form-control form-control-sm" autocomplete="off"
                                               placeholder="10">
                                        <select id="catalog-add-template-mindisk-unit" class="select-twice-md"
                                                name="minDiskUnit" aria-label="{{'disk unit' | i}}">
                                            <option value="GiB" selected>GiB</option>
                                            <option value="MiB">MiB</option>
                                            <option value="TiB">TiB</option>
                                            <option value="KiB">KiB</option>
                                            <option value="B">B</option>
                                        </select>
                                    </div>
                                </div>
                            </div>
                        </details>
                        <details class="template-section" data-template-login>
                            <summary class="template-section-title">
                                <i class="bi bi-shield-lock" aria-hidden="true"></i>{{'template system and login' | i}}
                                <span class="template-summary" data-login-summary></span>
                                <i class="bi bi-chevron-down" aria-hidden="true"></i>
                            </summary>
                            <div class="form-row">
                                <div class="form-group col-sm-6">
                                    <label for="catalog-add-template-os">{{'os family' | i}}</label>
                                    <select id="catalog-add-template-os" class="form-control form-control-sm">${osFamilyOptions}</select>
                                </div>
                                <div class="form-group col-sm-6">
                                    <label for="catalog-add-template-user">{{'default user' | i}}</label>
                                    <input id="catalog-add-template-user" type="text"
                                           class="form-control form-control-sm" autocomplete="off" placeholder="root">
                                </div>
                                ${templatePasswordFields}
                            </div>
                        </details>
                    </div>
                    <div class="modal-footer">
                        <div id="catalog-add-template-error" class="text-danger text-break mr-auto d-none" role="alert"></div>
                        <button id="catalog-add-template-cancel" type="button"
                                class="btn btn-outline-dark btn-sm">{{'cancel' | i}}</button>
                        <button id="catalog-add-template-submit" type="button"
                                class="btn btn-outline-success btn-sm" disabled>{{'create' | i}}</button>
                    </div>
                </div>
            </div>
        </div>
        <div id="catalog-add-secret-modal" class="modal fade" tabindex="-1" role="dialog"
             aria-hidden="true" aria-labelledby="catalog-add-secret-title">
            <div class="modal-dialog modal-dialog-centered" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title" id="catalog-add-secret-title">{{'add deploy key' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal"
                                aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
                    </div>
                    <div class="modal-body">
                        <div id="catalog-add-secret-error" class="alert alert-danger d-none py-2" role="alert"></div>
                        <div id="catalog-add-secret-form">
                            <div class="form-row">
                                <div class="form-group col-md-6">
                                    <label for="catalog-add-secret-node">{{'node' | i}}</label>
                                    <select id="catalog-add-secret-node" class="form-control form-control-sm"></select>
                                </div>
                                <div class="form-group col-md-6">
                                    <label for="catalog-add-secret-name">{{'name' | i}}</label>
                                    <input id="catalog-add-secret-name" type="text"
                                           class="form-control form-control-sm" autocomplete="off">
                                </div>
                            </div>
                            <div class="form-group">
                                <label>{{'type' | i}}</label>
                                <div class="d-flex align-items-center">
                                    <input id="catalog-add-secret-generate-mode" type="radio" class="mr-2"
                                           name="catalog-add-secret-mode" value="generate" checked>
                                    <label class="mb-0 mr-3" for="catalog-add-secret-generate-mode">{{'generate' | i}}</label>
                                    <input id="catalog-add-secret-import-mode" type="radio" class="mr-2"
                                           name="catalog-add-secret-mode" value="import">
                                    <label class="mb-0" for="catalog-add-secret-import-mode">{{'import public key' | i}}</label>
                                </div>
                            </div>
                            <div id="catalog-add-secret-import-pane" class="form-group d-none mb-0">
                                <label for="catalog-add-secret-public">{{'public key' | i}}</label>
                                <textarea id="catalog-add-secret-public" class="form-control form-control-sm"
                                          rows="3" placeholder="ssh-ed25519 AAAA..."></textarea>
                            </div>
                        </div>
                        <div id="catalog-add-secret-result" class="d-none">
                            <dl class="row mb-0">
                                <dt class="col-sm-4">{{'public key' | i}}</dt>
                                <dd class="col-sm-8 res-code" style="word-break:break-all"
                                    id="catalog-add-secret-result-public">—</dd>
                                <dt class="col-sm-4 mb-0">{{'fingerprint' | i}}</dt>
                                <dd class="col-sm-8 mb-0 res-code"
                                    id="catalog-add-secret-result-fingerprint">—</dd>
                            </dl>
                            <div class="mt-2">
                                <button id="catalog-add-secret-copy" type="button"
                                        class="btn btn-outline-dark btn-sm">
                                    <i class="bi bi-clipboard" aria-hidden="true"></i>{{'copy' | i}}
                                </button>
                                <button id="catalog-add-secret-download" type="button"
                                        class="btn btn-outline-dark btn-sm">
                                    <i class="bi bi-download" aria-hidden="true"></i>{{'download' | i}}
                                </button>
                            </div>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button id="catalog-add-secret-cancel" type="button"
                                class="btn btn-outline-dark btn-sm">{{'cancel' | i}}</button>
                        <button id="catalog-add-secret-submit" type="button"
                                class="btn btn-outline-success btn-sm" disabled>{{'create' | i}}</button>
                    </div>
                </div>
            </div>
        </div>` : ""}
        <div id="catalog-detail-host"></div>
        </div>`);
    }
}
