import {bindDetailTabs, detailTabs} from "../widget/common/detailtabs.js";
import {copySelection, copySelectionButton, syncSelectAll} from "../widget/common/selection.js";
import {Container} from "./container.js";
import {Permission} from "../lib/permission.js";
import {I18N} from "../lib/i18n.js";
import {Alert} from "../lib/alert.js";
import {ClusterApi} from "../api/clusterapi.js";
import {formatClock, formatShortTime} from "../lib/time.js";

// Node states are coloured with the same semantic classes the instance tables
// use (see .st-* in main.css), so the cluster view matches the rest of the
// dashboard without adding new styles. The lifecycle states reuse the existing
// paused/crashed classes because they share the same "writes are blocked"
// meaning.
const NODE_STATE_CLASS = {
    ready: "st-running",
    degraded: "st-paused",
    unreachable: "st-crashed",
    legacy: "st-shutdown",
    disabled: "st-inactive",
    draining: "st-paused",
    maintenance: "st-blocked",
    quarantined: "st-crashed",
    unknown: "st-unknown",
};

export function nodeStateClass(state) {
    return NODE_STATE_CLASS[state] || NODE_STATE_CLASS.unknown;
}

function nodeUptime(facts) {
    const seconds = facts.uptimeSeconds;
    return Number.isSafeInteger(seconds) && seconds >= 0 ? template.defaults.imports.prettyTime(seconds) : "—";
}

// Manager-side lifecycle actions confirm before they run; power-style actions
// (disable/enable) keep their one-click behaviour.
const NODE_LIFECYCLE_ACTIONS = {
    drain: "drain node",
    undrain: "undrain node",
    "maintenance-enter": "enter maintenance",
    "maintenance-exit": "exit maintenance",
    quarantine: "quarantine node",
    release: "release node",
};

// Success toast per manager action; the lifecycle words stay in the i18n files.
const NODE_ACTION_DONE = {
    drain: "node drained",
    undrain: "node undrained",
    "maintenance-enter": "node maintenance entered",
    "maintenance-exit": "node maintenance exited",
    quarantine: "node quarantined",
    release: "node released",
    disable: "node disabled",
    enable: "node enabled",
};

function formatPercent(value) {
    if (value == null || String(value).trim() === "") {
        return "—";
    }
    const pct = Number(value);
    return Number.isFinite(pct) ? `${pct.toFixed(2)}%` : "—";
}

function reservationFields(mode) {
    return `<div class="form-row">
        <div class="form-group col-sm-6 mb-1">
            <label for="${mode}-node-memory">{{'node reserve memory' | i}} (GiB)</label>
            <input id="${mode}-node-memory" type="number" min="1" step="any" required class="form-control">
        </div>
        <div class="form-group col-sm-6 mb-1">
            <label for="${mode}-node-disk">{{'node reserve disk' | i}} (GiB)</label>
            <input id="${mode}-node-disk" type="number" min="20" step="1" required class="form-control">
        </div>
    </div>
    <small class="form-text text-muted mb-3">{{'node reserve hint' | i}}</small>`;
}

export function normalizeNode(node) {
            node = node || {};
            const status = node.status || {};
            const version = node.version || {};
            const stats = node.instances || {};
            const name = node.name ? String(node.name) : "";
            const url = node.url ? String(node.url) : "";
            const local = name === "localhost" || url === "";
            const legacy = node.legacy === true || node.authType === "legacy_basic";
            const authType = legacy ? "legacy_basic" : "service_token";
            // The manager may keep the probe state in status.state and carry
            // the lifecycle flags separately; the lifecycle flag wins.
            let state = String(status.state || "unknown").toLowerCase();
            if (status.quarantined === true) {
                state = "quarantined";
            } else if (status.maintenance === true) {
                state = "maintenance";
            } else if (status.drain === true) {
                state = "draining";
            }
            const key = `node state ${state}`;
            const label = I18N.i(key);
            const lastSeen = status.lastSeenAt ? formatShortTime(status.lastSeenAt) : "";
            return {
                name,
                url,
                local,
                owner: node.owner ? String(node.owner) : "",
                public: node.public === true,
                capabilities: Array.isArray(node.capabilities) ? node.capabilities.map(String) : [],
                state,
                stateClass: nodeStateClass(state),
                // Keep unknown future states readable instead of showing the key.
                stateLabel: label === key ? state : label,
                stateMessage: status.message ? String(status.message) : "",
                nodeId: node.nodeId ? String(node.nodeId) : "",
                disabled: node.disabled === true,
                legacy,
                authType,
                authLabel: local ? "—" : (legacy ? I18N.i("auth legacy basic") : I18N.i("auth service token")),
                insecure: node.insecure === true,
                // legacy Basic user name is readable; the password never is.
                username: node.username ? String(node.username) : "",
                drain: status.drain === true,
                maintenance: status.maintenance === true,
                quarantined: status.quarantined === true,
                role: node.role ? String(node.role) : "",
                tenant: node.tenant ? String(node.tenant) : "",
                memoryGiB: Math.max(1, (Number(node.reserved?.memMiB) || 0) / 1024),
                diskGiB: Math.max(20, Number(node.reserved?.diskGiB) || 0),
                labels: node.labels || {},
                labelsText: Object.entries(node.labels || {}).sort().map(([k, v]) => `${k}=${v}`).join("\n"),
                version: version.version ? String(version.version) : "",
                versionDetail: [version.commitShort, version.date].filter(Boolean).join(" · "),
                running: Number(stats.running) || 0,
                total: Number(stats.total) || 0,
                lastSeen: lastSeen || "—",
                lastSeenRaw: status.lastSeenAt ? String(status.lastSeenAt) : "",
                detailHref: name ? `#/cluster/${encodeURIComponent(name)}` : "",
            };
}

// The Cluster page is the node registry and health view. Guest details live on
// the Guests page, so this page intentionally does not aggregate instances.
export class Cluster extends Container {
    // {
    //    parent: "#container",
    // }
    constructor(props) {
        super(props);
        // Guests and cluster:r tokens browse the node registry read-only: the
        // server allows their GET/HEAD requests, so the page renders the same
        // data without any write entry (add, edit, token, lifecycle, remove).
        this.writer = Permission.canWriteCluster();
        this.selectable = this.writer || Permission.isManagerGuestSession();
        this.alive = true;
        this.current = "#index";
        this.api = new ClusterApi({silent: true});
        this.nodes = [];
        // Architecture and capacity come from each node's facts after the
        // registry renders so a slow or legacy node never blocks the table.
        this.facts = new Map();
        this.updatedAt = "";
        this.nodesLoaded = false;
        this.nodeFilter = "";
        this.detailNode = "";
        this.editNodeName = "";
        this.removeNodeName = "";
        // Guest sessions can copy selected node names without registry writes.
        this.selection = new Set();
        this.batchBusy = false;
        this.removeNodes = [];
        this.confirmNodeName = "";
        this.confirmNodes = [];
        this.alertUsers = [];
        // Any in-flight refresh older than this sequence number is discarded.
        this.seq = 0;

        this.render();
        this.loading();
    }

    // The actions column only exists for a cluster writer; a read-only shell
    // renders the same registry without the per-node action menu.
    columnCount() {
        // select + node/labels/auth/id/state/version/instances/capacity/uptime/last seen + actions
        return 10 + Number(this.selectable) + Number(this.writer);
    }

    loading() {
        this.title(I18N.i("cluster"));

        $(this.id("#refresh")).off("click").on("click", () => this.refresh());
        $(this.id("#add-node")).off("click").on("click", () => this.openAddNode());
        $(this.id("#alert-settings")).off("click").on("click", () => this.openAlertSettings());
        $(this.id("#alert-settings-save")).off("click").on("click", () => this.saveAlertSettings(false));
        $(this.id("#alert-settings-test")).off("click").on("click", () => this.saveAlertSettings(true));
        $(this.id("#alert-smtp-password")).off("input.polarstar").on("input.polarstar", (e) => {
            if (String($(e.currentTarget).val() || "") !== "") {
                $(this.id("#alert-clear-password")).prop("checked", false);
            }
        });
        $(this.id("#alert-user-manage")).off("change.polarstar").on("change.polarstar", () => this.fillAlertUserEmail());
        $(this.id("#alert-user-email-save")).off("click.polarstar").on("click.polarstar", () => this.saveAlertUserEmail());
        $(this.id("#alert-settings-modal")).off("hidden.bs.modal.polarstar").on("hidden.bs.modal.polarstar", () => {
            $(this.id("#alert-smtp-password")).val("");
        });
        $(this.id("#add-node-submit")).off("click").on("click", () => this.submitAddNode());
        $(this.id("#edit-node-submit")).off("click").on("click", () => this.submitEditNode());
        $(this.id("#remove-node-submit")).off("click").on("click", () => this.submitRemoveNode());
        $(this.id("#node-confirm-submit")).off("click").on("click", () => this.submitNodeConfirm());
        $(this.id("#node-body"))
            .off("click.polarstar", "[data-action]")
            .on("click.polarstar", "[data-action]", (e) => {
                e.preventDefault();
                this.onNodeAction($(e.currentTarget));
            })
            .off("click.polarstar", ".js-node-detail")
            .on("click.polarstar", ".js-node-detail", (e) => {
                // Node names link to the dedicated detail page (like
                // environments/guests/datastores); keep the dialog methods for
                // compatibility with any existing openNodeDetail() callers.
                if ($(e.currentTarget).is("a")) {
                    return;
                }
                e.preventDefault();
                this.openNodeDetail(String($(e.currentTarget).closest("tr").attr("data-name") || ""));
            });
        $(this.id("#node-filter")).off("input.polarstar").on("input.polarstar", (e) => {
            this.nodeFilter = String($(e.currentTarget).val() || "");
            this.clearSelection();
            this.renderNodes();
        });
        $(this.id("#node-detail-refresh")).off("click.polarstar").on("click.polarstar", () => this.refreshNodeDetail());
        $(this.id("#node-detail-modal")).off("hidden.bs.modal.polarstar").on("hidden.bs.modal.polarstar", () => {
            this.detailNode = "";
        });
        // Selection and the batch bar are delegated from the stable card: the
        // table head and body are replaced on every refresh.
        $(this.id("#cluster-nodes"))
            .on("click.polarstar", "[data-copy-selection]", () => copySelection(this.selection))
            .off("change.polarstar", "#node-select-all")
            .on("change.polarstar", "#node-select-all", (e) => {
                this.selectPage($(e.currentTarget).prop("checked"));
            })
            .off("change.polarstar", ".js-select")
            .on("change.polarstar", ".js-select", (e) => {
                this.toggleSelect($(e.currentTarget));
            })
            .off("click.polarstar", "#node-batch-buttons [data-batch-action]")
            .on("click.polarstar", "#node-batch-buttons [data-batch-action]", (e) => {
                e.preventDefault();
                this.startBatch(String($(e.currentTarget).attr("data-batch-action") || ""));
            })
            .off("click.polarstar", "#node-batch-clear")
            .on("click.polarstar", "#node-batch-clear", (e) => {
                e.preventDefault();
                this.clearSelection();
            });

        this.refresh();
    }

    readReservation(mode, fail) {
        const memMiB = Number($(this.id(`#${mode}-node-memory`)).val()) * 1024;
        const diskGiB = Number($(this.id(`#${mode}-node-disk`)).val());
        if (!Number.isSafeInteger(memMiB) || memMiB < 1024 ||
            !Number.isSafeInteger(diskGiB) || diskGiB < 20) {
            fail(I18N.i("node reserve invalid"));
            return null;
        }
        return {memMiB, diskGiB};
    }

    openAddNode() {
        $(this.id("#add-node-error")).addClass("d-none").text("");
        $(this.id("#add-node-name, #add-node-url, #add-node-token, #add-node-labels"))
            .val("");
        $(this.id("#add-node-memory")).val(1);
        $(this.id("#add-node-disk")).val(20);
        $(this.id("#add-node-insecure")).prop("checked", false);
        $(this.id("#add-node-submit")).prop("disabled", false);
        $(this.id("#add-node-modal")).modal("show");
    }

    submitAddNode() {
        const name = String($(this.id("#add-node-name")).val() || "").trim();
        const url = String($(this.id("#add-node-url")).val() || "").trim();
        const token = String($(this.id("#add-node-token")).val() || "").trim();
        const insecure = $(this.id("#add-node-insecure")).prop("checked") === true;
        const parsed = this.parseNodeLabels($(this.id("#add-node-labels")).val());
        const fail = (message) => {
            $(this.id("#add-node-error")).text(message).removeClass("d-none");
            $(this.id("#add-node-submit")).prop("disabled", false);
        };
        if (!name) {
            fail(I18N.i("node name"));
            return;
        }
        if (!url) {
            fail(I18N.i("node address"));
            return;
        }
        if (parsed.error) {
            fail(parsed.error);
            return;
        }
        if (!token) {
            fail(I18N.i("auth service token"));
            return;
        }
        const reserved = this.readReservation("add", fail);
        if (!reserved) {
            return;
        }
        const body = {name, url, token, authType: "service_token", reserved};
        if (insecure) {
            body.insecure = true;
        }
        if (Object.keys(parsed.labels).length > 0) {
            body.labels = parsed.labels;
        }
        $(this.id("#add-node-submit")).prop("disabled", true);
        this.api.addNode(body, () => {
            $(this.id("#add-node-modal")).modal("hide");
            Alert.success("tasks", I18N.i("node created"));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.refresh();
        }, (err) => {
            fail(ClusterApi.reason(err));
        });
    }

    alertMessage(text, kind = "danger") {
        const target = $(this.id("#alert-settings-message"));
        target.attr("class", `alert alert-${kind} py-2 ${text ? "" : "d-none"}`).text(text || "");
    }

    openAlertSettings() {
        if (!this.writer) {
            return;
        }
        $(this.id("#alert-smtp-password")).val("").attr("placeholder", I18N.i("SMTP password"));
        $(this.id("#alert-clear-password")).prop("checked", false).closest(".form-group").addClass("d-none");
        $(this.id("#alert-settings-save, #alert-settings-test")).prop("disabled", false);
        this.alertMessage("");
        $(this.id("#alert-settings-modal")).modal("show");
        this.loadAlertSettings();
        this.loadAlertUsers();
        this.loadAlertHistory();
    }

    loadAlertSettings() {
        this.api.alertSettings((settings) => {
            if (!this.alive) {
                return;
            }
            settings = settings || {};
            $(this.id("#alert-enabled")).prop("checked", settings.enabled === true);
            $(this.id("#alert-smtp-host")).val(settings.host || "");
            $(this.id("#alert-smtp-port")).val(settings.port || 587);
            $(this.id("#alert-smtp-security")).val(settings.security || "starttls");
            $(this.id("#alert-smtp-username")).val(settings.username || "");
            $(this.id("#alert-smtp-password")).val("").attr("placeholder",
                I18N.i(settings.passwordSet ? "leave blank to keep password" : "SMTP password"));
            $(this.id("#alert-clear-password")).prop("checked", false).closest(".form-group")
                .toggleClass("d-none", settings.passwordSet !== true);
            $(this.id("#alert-from")).val(settings.from || "");
            $(this.id("#alert-recipients")).val((settings.recipients || []).join("\n"));
            $(this.id("#alert-public-url")).val(settings.publicUrl || "");
            $(this.id("#alert-cooldown")).val(settings.cooldownMinutes || 30);
            $(this.id("#alert-temperature-threshold")).val(settings.temperatureThresholdC || 80);
            const selected = new Set(Array.isArray(settings.events) ? settings.events : []);
            $(this.id("#alert-settings-modal [data-alert-event]")).each(function () {
                $(this).prop("checked", selected.has($(this).val()));
            });
        }, (err) => {
            if (this.alive) {
                this.alertMessage(ClusterApi.reason(err));
            }
        });
    }

    loadAlertUsers() {
        this.api.alertUsers((resp) => {
            if (!this.alive) {
                return;
            }
            this.alertUsers = (resp?.items || []).filter(item => item && item.username).map(item => ({
                username: String(item.username),
                email: String(item.email || ""),
                enabled: item.enabled === true,
                events: Array.isArray(item.events) ? item.events.map(String) : [],
                role: String(item.role || "guest"),
            }));
            this.renderAlertTestUsers();
            const manage = $(this.id("#alert-user-manage"));
            const previous = String(manage.val() || "");
            manage.empty().append(new Option(I18N.i("select guest user"), ""));
            for (const item of this.alertUsers) {
                if (item.role !== "guest") {
                    continue;
                }
                manage.append(new Option(item.email ? `${item.username} — ${item.email}` : item.username,
                    item.username));
            }
            if (previous && manage.find(`option[value="${previous}"]`).length) {
                manage.val(previous);
            }
            this.fillAlertUserEmail();
        }, () => {
            // Global delivery testing remains available if the user list fails.
            this.renderAlertTestUsers();
            this.fillAlertUserEmail();
        });
    }

    renderAlertTestUsers() {
        const select = $(this.id("#alert-test-user"));
        const previous = String(select.val() || "");
        select.empty().append($("<option>", {value: ""}).text(I18N.i("default recipients")));
        for (const item of this.alertUsers || []) {
            if (!item.email) {
                continue;
            }
            select.append(new Option(`${item.username} — ${item.email}`, item.username));
        }
        if (previous && select.find(`option[value="${previous}"]`).length) {
            select.val(previous);
        }
    }

    setAlertUserMessage(text = "", kind = "danger") {
        const message = $(this.id("#alert-user-email-message"));
        message.attr("class", `small mt-2 ${text ? "text-" + kind : "d-none"}`).text(text);
    }

    fillAlertUserEmail() {
        const username = String($(this.id("#alert-user-manage")).val() || "");
        const item = (this.alertUsers || []).find(user => user.username === username);
        const active = !!item;
        $(this.id("#alert-user-email")).prop("disabled", !active).val(item?.email || "");
        $(this.id("#alert-user-email-enabled")).prop("disabled", !active)
            .prop("checked", item?.enabled === true);
        $(this.id("#alert-user-email-save")).prop("disabled", !active);
        this.setAlertUserMessage();
    }

    saveAlertUserEmail() {
        if (this._alertUserBusy) {
            return;
        }
        const username = String($(this.id("#alert-user-manage")).val() || "");
        const item = (this.alertUsers || []).find(user => user.username === username);
        if (!item) {
            return;
        }
        const email = String($(this.id("#alert-user-email")).val() || "").trim();
        const enabled = $(this.id("#alert-user-email-enabled")).prop("checked") === true;
        if (enabled && !email) {
            this.setAlertUserMessage(I18N.i("alert email required"));
            return;
        }
        this._alertUserBusy = true;
        const button = $(this.id("#alert-user-email-save"));
        button.prop("disabled", true);
        this.setAlertUserMessage(I18N.i("saving"), "muted");
        const events = enabled ? ["deployment.failed", "deployment.recovered", "automation.failed"] : item.events;
        this.api.updateAlertUser(username, {email, enabled, events}, (updated) => {
            if (!this.alive) {
                return;
            }
            this._alertUserBusy = false;
            item.email = String(updated.email || "");
            item.enabled = updated.enabled === true;
            item.events = Array.isArray(updated.events) ? updated.events.map(String) : item.events;
            this.renderAlertTestUsers();
            $(this.id("#alert-user-email")).val(item.email);
            $(this.id("#alert-user-email-enabled")).prop("checked", item.enabled);
            button.prop("disabled", false);
            this.setAlertUserMessage(I18N.i("user alert email saved"), "success");
            Alert.success("tasks", I18N.i("user alert email saved"));
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this._alertUserBusy = false;
            button.prop("disabled", false);
            this.setAlertUserMessage(ClusterApi.reason(err));
        });
    }

    readAlertSettings() {
        const recipients = String($(this.id("#alert-recipients")).val() || "")
            .split(/[\n,;]+/).map(value => value.trim()).filter(Boolean);
        const events = [];
        $(this.id("#alert-settings-modal [data-alert-event]:checked")).each(function () {
            events.push(String($(this).val()));
        });
        return {
            enabled: $(this.id("#alert-enabled")).prop("checked") === true,
            host: String($(this.id("#alert-smtp-host")).val() || "").trim(),
            port: Number($(this.id("#alert-smtp-port")).val() || 587),
            security: String($(this.id("#alert-smtp-security")).val() || "starttls"),
            username: String($(this.id("#alert-smtp-username")).val() || "").trim(),
            password: String($(this.id("#alert-smtp-password")).val() || ""),
            clearPassword: $(this.id("#alert-clear-password")).prop("checked") === true,
            from: String($(this.id("#alert-from")).val() || "").trim(),
            recipients,
            publicUrl: String($(this.id("#alert-public-url")).val() || "").trim(),
            cooldownMinutes: Number($(this.id("#alert-cooldown")).val() || 30),
            temperatureThresholdC: Number($(this.id("#alert-temperature-threshold")).val() || 80),
            events,
        };
    }

    saveAlertSettings(testAfter) {
        if (this._alertsBusy) {
            return;
        }
        const body = this.readAlertSettings();
        if (body.enabled && (!body.host || !body.from || body.events.length === 0)) {
            this.alertMessage(I18N.i("alert settings incomplete"));
            return;
        }
        this._alertsBusy = true;
        const testUsername = String($(this.id("#alert-test-user")).val() || "");
        this.alertMessage(testAfter ? I18N.i("saving and testing email") : I18N.i("saving"), "info");
        $(this.id("#alert-settings-save, #alert-settings-test")).prop("disabled", true);
        this.api.updateAlertSettings(body, (settings) => {
            if (!this.alive) {
                return;
            }
            $(this.id("#alert-smtp-password")).val("").attr("placeholder",
                I18N.i(settings?.passwordSet ? "leave blank to keep password" : "SMTP password"));
            $(this.id("#alert-clear-password")).prop("checked", false).closest(".form-group")
                .toggleClass("d-none", settings?.passwordSet !== true);
            if (!testAfter) {
                this._alertsBusy = false;
                $(this.id("#alert-settings-save, #alert-settings-test")).prop("disabled", false);
                this.alertMessage(I18N.i("alert settings saved"), "success");
                Alert.success("tasks", I18N.i("alert settings saved"));
                $(this.id("#alert-settings-modal")).modal("hide");
                return;
            }
            this.api.testAlertSettings(testUsername, () => {
                if (!this.alive) {
                    return;
                }
                this._alertsBusy = false;
                $(this.id("#alert-settings-save, #alert-settings-test")).prop("disabled", false);
                this.alertMessage(I18N.i("test email sent"), "success");
                Alert.success("tasks", I18N.i("test email sent"));
                this.loadAlertHistory();
            }, (err) => {
                if (!this.alive) {
                    return;
                }
                this._alertsBusy = false;
                $(this.id("#alert-settings-save, #alert-settings-test")).prop("disabled", false);
                this.alertMessage(ClusterApi.reason(err));
                this.loadAlertHistory();
            });
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this._alertsBusy = false;
            $(this.id("#alert-settings-save, #alert-settings-test")).prop("disabled", false);
            this.alertMessage(ClusterApi.reason(err));
        });
    }

    loadAlertHistory() {
        const body = $(this.id("#alert-history-body"));
        body.html(`<tr><td colspan="5" class="text-center text-muted">${I18N.i("loading")}</td></tr>`);
        this.api.alertHistory(30, (resp) => {
            if (!this.alive) {
                return;
            }
            const rows = resp?.items || [];
            body.empty();
            if (rows.length === 0) {
                body.append($("<tr>").append($("<td>", {colspan: 5, "class": "text-center text-muted"})
                    .text(I18N.i("no alert history"))));
                return;
            }
            for (const record of rows) {
                const status = String(record.status || "—");
                const tone = status === "sent" ? "text-success" : status === "failed" ? "text-danger" : "text-muted";
                const statusLabels = {queued: I18N.i("queued"), sent: I18N.i("sent"), failed: I18N.i("failed")};
                const statusCell = $("<td>").append($("<span>", {"class": tone}).text(statusLabels[status] || status));
                if (record.lastError) {
                    statusCell.append($("<div>", {"class": "small text-danger text-break"}).text(record.lastError));
                }
                body.append($("<tr>")
                    .append($("<td>", {"class": "text-nowrap"}).text(formatShortTime(record.occurredAt)))
                    .append($("<td>").text(record.subject || record.type || "—"))
                    .append($("<td>").text(record.resource || record.node || "—"))
                    .append(statusCell)
                    .append($("<td>").text(String(record.attempts || 0))));
            }
        }, (err) => {
            if (!this.alive) {
                return;
            }
            body.empty().append($("<tr>").append($("<td>", {colspan: 5, "class": "text-center text-danger"})
                .text(ClusterApi.reason(err))));
        });
    }

    destroy() {
        this.alive = false;
        this.seq = 0;
    }

    refresh() {
        const seq = ++this.seq;
        this.facts.clear();
        this.nodesLoaded = false;
        this.clearSelection();
        this.updatedAt = "";
        $(this.id("#cluster-updated")).text("").removeAttr("title");
        $(this.id("#node-body")).html(
            `<tr><td colspan="${this.columnCount()}" class="text-center text-muted">${I18N.i("loading nodes")}</td></tr>`);

        this.api.nodes((resp) => {
            if (seq !== this.seq) {
                return;
            }
            this.nodes = this.normalizeNodes(resp);
            this.nodesLoaded = true;
            this.renderNodes();
            this.updateSummary();
            this.loadNodeFacts(seq);
        }, (err) => {
            if (seq !== this.seq) {
                return;
            }
            this.nodes = [];
            this.nodesLoaded = false;
            this.updateSummary();
            this.renderTableError("#node-body", this.columnCount(), I18N.i("failed to load cluster nodes"), err);
        });

        // Health only supplies the freshness timestamp; per-node state is
        // already in the nodes response.
        this.api.health((resp) => {
            if (seq !== this.seq) {
                return;
            }
            if (resp && resp.generatedAt) {
                this.updatedAt = String(resp.generatedAt);
                this.renderUpdated();
            }
        }, () => {
        });
    }

    normalizeNodes(resp) {
        const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
        return items.map(normalizeNode);
    }

    // Facts are per node; fetch them after the registry is visible so a slow
    // or legacy node never delays the table. A failed facts read leaves the
    // capacity cells as a dash.
    loadNodeFacts(seq) {
        const pending = this.nodes.map((node) => new Promise((resolve) => {
            this.api.nodeFacts(node.name, (resp) => {
                if (seq === this.seq) {
                    this.facts.set(node.name, resp || {});
                }
                resolve();
            }, () => resolve());
        }));
        Promise.all(pending).then(() => {
            if (seq === this.seq) {
                this.renderNodes();
            }
        });
    }

    formatGiB(value) {
        const number = Number(value) || 0;
        return number >= 100 ? String(Math.round(number)) : String(+number.toFixed(1));
    }

    nodeFactsView(name) {
        const facts = this.facts.get(name) || {};
        const cpu = facts.cpu || {};
        const cores = Number(cpu.cores) || Number(cpu.threads) || 0;
        const allocCpu = Number(facts.instances && facts.instances.allocCpu) || 0;
        const memTotal = (Number(facts.memory && facts.memory.totalMiB) || 0) / 1024;
        const allocMem = (Number(facts.instances && facts.instances.allocMemMiB) || 0) / 1024;
        let diskTotal = 0;
        let diskFree = 0;
        for (const store of Array.isArray(facts.storage) ? facts.storage : []) {
            diskTotal += Number(store && store.totalGiB) || 0;
            diskFree += Number(store && store.freeGiB) || 0;
        }
        return {
            arch: cpu.arch || "",
            uptime: nodeUptime(facts),
            capacityCpu: cores ? `${allocCpu} / ${cores}` : "—",
            capacityMem: memTotal ? `${this.formatGiB(allocMem)} / ${this.formatGiB(memTotal)} GiB` : "—",
            capacityDisk: diskTotal ? `${this.formatGiB(diskTotal - diskFree)} / ${this.formatGiB(diskTotal)} GiB` : "—",
        };
    }

    // ---- node selection and batch actions --------------------------------
    selectedNodes() {
        return this.nodes.filter((node) => this.selection.has(node.name));
    }

    batchDefinitions() {
        if (!this.writer) return [];
        return [
            {
                action: "enable", label: "enable", icon: "bi-play-circle",
                filter: (node) => node.disabled,
            },
            {
                action: "disable", label: "disable", icon: "bi-pause-circle",
                filter: (node) => !node.disabled,
            },
            {
                action: "undrain", label: "undrain node", icon: "bi-box-arrow-up",
                filter: (node) => node.drain,
            },
            {
                action: "drain", label: "drain node", icon: "bi-box-arrow-down",
                filter: (node) => !node.drain && !node.maintenance && !node.quarantined && !node.disabled,
            },
            {
                action: "maintenance-enter", label: "enter maintenance", icon: "bi-tools",
                filter: (node) => !node.maintenance,
            },
            {
                action: "maintenance-exit", label: "exit maintenance", icon: "bi-check2-circle",
                filter: (node) => node.maintenance,
            },
            {
                action: "quarantine", label: "quarantine", icon: "bi-shield-exclamation",
                filter: (node) => !node.quarantined,
            },
            {
                action: "release", label: "release", icon: "bi-shield-check",
                filter: (node) => node.quarantined,
            },
            {
                action: "remove", label: "remove node", icon: "bi-trash", danger: true,
                filter: () => true,
            },
        ];
    }

    batchDefinition(action) {
        return this.batchDefinitions().find((def) => def.action === action) || null;
    }

    batchButtonsHTML() {
        if (!this.writer) return copySelectionButton();
        return this.batchDefinitions().map((def) => {
            const tone = def.danger ? "btn-outline-danger" : "btn-outline-dark";
            return `<button type="button" class="btn ${tone} btn-sm" data-batch-action="${def.action}" disabled>
                        <i class="bi ${def.icon}" aria-hidden="true"></i>${I18N.i(def.label)}
                    </button>`;
        }).join("");
    }

    toggleSelect(input) {
        const name = String(input.attr("data-name") || "");
        if (!name) {
            return;
        }
        if (input.prop("checked")) {
            this.selection.add(name);
        } else {
            this.selection.delete(name);
        }
        this.updateBatchBar();
    }

    selectPage(checked) {
        $(this.id("#node-body")).find(".js-select").each((_, element) => {
            const input = $(element);
            const name = String(input.attr("data-name") || "");
            if (!name) {
                return;
            }
            input.prop("checked", !!checked);
            if (checked) {
                this.selection.add(name);
            } else {
                this.selection.delete(name);
            }
        });
        this.updateBatchBar();
    }

    clearSelection() {
        this.selection.clear();
        $(this.id("#node-select-all")).prop({checked: false, indeterminate: false});
        $(this.id("#node-body")).find(".js-select").prop("checked", false);
        this.updateBatchBar();
    }

    eligibleBatchNodes(def) {
        const nodes = this.selectedNodes();
        if (!def || typeof def.filter !== "function") {
            return {nodes, skipped: 0};
        }
        const eligible = nodes.filter((node) => def.filter(node));
        return {nodes: eligible, skipped: nodes.length - eligible.length};
    }

    updateBatchBar() {
        const box = $(this.id("#node-batch-bar"));
        if (box.length === 0) {
            return;
        }
        const count = this.selection.size;
        box.toggleClass("d-none", count === 0);
        $(this.id("#node-batch-count")).text(
            I18N.i("selected count").replace("{count}", String(count)));
        $(this.id("#node-batch-buttons")).find("[data-batch-action]").each((_, element) => {
            const button = $(element);
            const def = this.batchDefinition(String(button.attr("data-batch-action") || ""));
            const eligible = this.eligibleBatchNodes(def).nodes.length;
            button.prop("disabled", this.batchBusy || count === 0 || eligible === 0);
        });
        syncSelectAll($(this.id("#node-select-all")), $(this.id("#node-body")).find(".js-select"));
    }

    batchName(nodes) {
        const names = nodes.map((node) => node.name);
        const shown = names.slice(0, 3).join(", ");
        return `${names.length} × ${shown}${names.length > 3 ? ` +${names.length - 3}` : ""}`;
    }

    startBatch(action) {
        const def = this.batchDefinition(action);
        if (!def || this.batchBusy || this.selection.size === 0) {
            return;
        }
        const {nodes, skipped} = this.eligibleBatchNodes(def);
        if (nodes.length === 0) {
            Alert.warn("tasks", I18N.i("no eligible rows selected"));
            return;
        }
        if (action === "remove") {
            this.openRemoveBatch(nodes);
            return;
        }
        if (NODE_LIFECYCLE_ACTIONS[action]) {
            this.openNodeBatchConfirm(nodes, action);
            return;
        }
        this.runNodeBatch(nodes, (node) => this.nodeActionRequest(node.name, action), skipped);
    }

    // A batch asks once, then runs sequentially; a partial failure keeps the
    // successful operations and reports the counts with the first error.
    runNodeBatch(nodes, requestFor, skipped) {
        this.batchBusy = true;
        this.updateBatchBar();
        let ok = 0;
        let failed = 0;
        let firstError = "";
        const next = (index) => {
            if (!this.alive) {
                return;
            }
            if (index >= nodes.length) {
                this.batchBusy = false;
                let message = I18N.i("batch result")
                    .replace("{ok}", String(ok))
                    .replace("{failed}", String(failed));
                if (skipped > 0) {
                    message += ` · ${I18N.i("batch skipped").replace("{count}", String(skipped))}`;
                }
                if (failed === 0) {
                    Alert.success("tasks", message);
                } else {
                    Alert.warn("tasks", `${message}${firstError ? `: ${firstError}` : ""}`);
                }
                if (ok > 0) {
                    document.dispatchEvent(new Event("polarstar:stats"));
                }
                this.clearSelection();
                this.refresh();
                return;
            }
            const request = requestFor(nodes[index]);
            if (typeof request !== "function") {
                failed += 1;
                next(index + 1);
                return;
            }
            request(() => {
                ok += 1;
                next(index + 1);
            }, (err) => {
                failed += 1;
                if (!firstError) {
                    firstError = ClusterApi.reason(err || {});
                }
                next(index + 1);
            });
        };
        next(0);
    }

    // Node search matches node names, ownership/placement metadata and every
    // label as key=value; whitespace-separated terms are ANDed so a label
    // query such as "site=lab gpu=a100" narrows the table.
    nodeFilterTerms() {
        return String(this.nodeFilter || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    }

    nodeMatchesFilter(node, terms) {
        if (terms.length === 0) {
            return true;
        }
        const labels = Object.entries(node.labels || {}).map(([key, value]) => `${key}=${value}`).join(" ");
        const haystack = [node.name, node.owner, node.role, node.tenant, node.url, node.nodeId,
            node.stateLabel, node.authLabel, node.version, node.arch, labels]
            .filter(Boolean).join(" ").toLowerCase();
        return terms.every((term) => haystack.indexOf(term) >= 0);
    }

    renderNodes() {
        const terms = this.nodeFilterTerms();
        const visible = this.nodes.filter((node) => this.nodeMatchesFilter(node, terms));
        if (this.nodes.length === 0) {
            $(this.id("#node-body")).html(this.compile(`
                <tr><td colspan="${this.columnCount()}" class="text-center text-muted">
                    <i class="bi bi-hdd-rack" aria-hidden="true"></i>
                    {{'no cluster nodes' | i}}
                </td></tr>`));
            this.updateBatchBar();
            return;
        }
        if (visible.length === 0) {
            $(this.id("#node-body")).html(this.compile(`
                <tr id="node-filter-empty"><td colspan="${this.columnCount()}" class="text-center text-muted">
                    {{'no matching entries' | i}}
                </td></tr>`));
            this.updateBatchBar();
            return;
        }
        const items = visible.map(node => ({
            ...node, ...this.nodeFactsView(node.name),
            showCertificate: !!this.props.certificates && !node.local && /^https:\/\//i.test(node.url),
        }));
        $(this.id("#node-body")).html(this.compile(`
            {{each items v}}
            <tr class="js-node-row" data-name="{{v.name}}">
                ${this.selectable ? `<td class="cell-select"><input type="checkbox" class="js-select"
                        data-name="{{v.name}}" aria-label="{{'select row' | i}}"></td>` : ""}
                <td class="cell-node-name">
                    <a class="btn btn-link btn-sm p-0 js-node-detail"
                       href="{{v.detailHref}}" title="{{'node details' | i}}">
                        <span class="node-name">{{v.name}}</span>
                    </a>
                    {{if v.local}}<span class="node-role-badge is-local">{{'local' | i}}</span>{{/if}}
                    {{if v.arch}}<span class="node-role-badge node-arch" title="{{'arch' | i}}">{{v.arch}}</span>{{/if}}
                    {{if v.url}}<span class="node-url" title="{{v.url}}">{{v.url}}</span>{{/if}}
                </td>
                <td class="node-labels">
                    {{if v.labelsText}}<span class="node-labels-text" title="{{v.labelsText}}">{{v.labelsText}}</span>{{else}}—{{/if}}
                </td>
                <td>
                    <span title="{{v.authLabel}}">{{v.authLabel}}</span>
                    {{if v.insecure}}<span class="node-role-badge ml-2" title="{{'insecure hint' | i}}">{{'insecure' | i}}</span>{{/if}}
                </td>
                <td class="res-code" title="{{v.nodeId}}">{{v.nodeId || '—'}}</td>
                <td>
                    <span class="{{v.stateClass}}" data-state="{{v.state}}" title="{{v.stateMessage}}">{{v.stateLabel}}</span>
                </td>
                <td>
                    <span title="{{v.versionDetail}}">{{v.version || '—'}}</span>
                </td>
                <td class="cell-num">
                    <span title="{{v.running}} {{'running' | i}} / {{v.total}} {{'total' | i}}">
                        <b>{{v.running}}</b>/{{v.total}}
                    </span>
                </td>
                <td class="cell-capacity" title="{{'capacity hint' | i}}">
                    <span class="capacity-line"><i class="bi bi-cpu" aria-hidden="true"></i><span class="capacity-value">{{v.capacityCpu}}</span></span>
                    <span class="capacity-line"><i class="bi bi-memory" aria-hidden="true"></i><span class="capacity-value">{{v.capacityMem}}</span></span>
                    <span class="capacity-line"><i class="bi bi-hdd" aria-hidden="true"></i><span class="capacity-value">{{v.capacityDisk}}</span></span>
                </td>
                <td class="cell-uptime text-nowrap">{{v.uptime}}</td>
                <td>
                    <span title="{{v.lastSeenRaw}}">{{v.lastSeen}}</span>
                </td>
                {{if writer}}
                <td class="text-nowrap">
                    <div class="table-row-actions">
                        <button type="button" class="btn btn-outline-dark btn-sm table-row-more"
                                aria-haspopup="true" aria-expanded="false"
                                title="{{'actions' | i}}" aria-label="{{'actions' | i}}">
                            <i class="bi bi-three-dots" aria-hidden="true"></i>
                        </button>
                        <div class="table-row-menu" hidden>
                            <button type="button" class="dropdown-item" data-action="details">
                                <i class="bi bi-info-circle" aria-hidden="true"></i>{{'details' | i}}
                            </button>
                            <button type="button" class="dropdown-item" data-action="edit">
                                <i class="bi bi-pencil" aria-hidden="true"></i>{{'edit' | i}}
                            </button>
                            {{if v.showCertificate}}
                            <button type="button" class="dropdown-item" data-action="certificate"
                                    aria-haspopup="dialog" aria-controls="polarstar-certificates"
                                    {{if v.disabled || v.quarantined || v.state === 'quarantined'}}disabled{{/if}}>
                                <i class="bi bi-shield-lock" aria-hidden="true"></i>{{'tls manage' | i}}
                            </button>
                            {{/if}}
                            <button type="button" class="dropdown-item" data-action="token">
                                <i class="bi bi-key" aria-hidden="true"></i>{{'token permissions' | i}}
                            </button>
                            <div class="dropdown-divider"></div>
                            <button type="button" class="dropdown-item" data-action="drain"
                                    {{if v.drain || v.maintenance || v.quarantined}}disabled{{/if}}>
                                <i class="bi bi-box-arrow-down" aria-hidden="true"></i>{{'drain' | i}}
                            </button>
                            <button type="button" class="dropdown-item" data-action="undrain"
                                    {{if !v.drain}}disabled{{/if}}>
                                <i class="bi bi-box-arrow-up" aria-hidden="true"></i>{{'undrain' | i}}
                            </button>
                            <button type="button" class="dropdown-item" data-action="maintenance-enter"
                                    {{if v.maintenance}}disabled{{/if}}>
                                <i class="bi bi-tools" aria-hidden="true"></i>{{'enter maintenance' | i}}
                            </button>
                            <button type="button" class="dropdown-item" data-action="maintenance-exit"
                                    {{if !v.maintenance}}disabled{{/if}}>
                                <i class="bi bi-check2-circle" aria-hidden="true"></i>{{'exit maintenance' | i}}
                            </button>
                            <button type="button" class="dropdown-item" data-action="quarantine"
                                    {{if v.quarantined}}disabled{{/if}}>
                                <i class="bi bi-shield-exclamation" aria-hidden="true"></i>{{'quarantine' | i}}
                            </button>
                            <button type="button" class="dropdown-item" data-action="release"
                                    {{if !v.quarantined}}disabled{{/if}}>
                                <i class="bi bi-shield-check" aria-hidden="true"></i>{{'release' | i}}
                            </button>
                            <div class="dropdown-divider"></div>
                            <button type="button" class="dropdown-item" data-action="disable"
                                    {{if v.disabled}}disabled{{/if}}>
                                <i class="bi bi-pause-circle" aria-hidden="true"></i>{{'disable' | i}}
                            </button>
                            <button type="button" class="dropdown-item" data-action="enable"
                                    {{if !v.disabled}}disabled{{/if}}>
                                <i class="bi bi-play-circle" aria-hidden="true"></i>{{'enable' | i}}
                            </button>
                            <div class="dropdown-divider"></div>
                            <button type="button" class="dropdown-item text-danger" data-action="remove">
                                <i class="bi bi-trash" aria-hidden="true"></i>{{'remove' | i}}
                            </button>
                        </div>
                    </div>
                </td>
                {{/if}}
            </tr>
            {{/each}}`, {items: items, writer: this.writer}));
        this.updateBatchBar();
    }

    renderUpdated() {
        const el = $(this.id("#cluster-updated"));
        if (!this.updatedAt) {
            el.text("").removeAttr("title");
            return;
        }
        el.text(`${I18N.i("updated")} ${formatClock(this.updatedAt)}`)
            .attr("title", this.updatedAt);
    }

    updateSummary() {
        const el = $(this.id("#cluster-summary"));
        if (!this.nodesLoaded) {
            el.text("—");
            return;
        }
        let running = 0;
        let total = 0;
        for (const node of this.nodes) {
            running += node.running;
            total += node.total;
        }
        el.text(I18N.i("cluster summary")
            .replace("{nodes}", String(this.nodes.length))
            .replace("{running}", String(running))
            .replace("{total}", String(total)));
    }

    renderTableError(target, cols, label, err) {
        err = err || {};
        const detail = ClusterApi.reason(err);
        // Stale sessions fail every request at once; Alert fires one toast.
        if (Alert.isAuthFailure(`${(err && err.status) || ""} ${(err && err.statusText) || ""} ${detail}`)) {
            Alert.danger("tasks", detail);
        }
        const cell = $("<td>").attr("colspan", cols).addClass("text-center");
        cell.append(
            $("<span>").addClass("text-danger")
                .append($("<i>").addClass("bi bi-exclamation-triangle").attr("aria-hidden", "true"))
                .append(document.createTextNode(` ${label}`))
        );
        if (detail) {
            cell.append($("<code>").text(detail));
        }
        $(this.id(target)).empty().append($("<tr>").append(cell));
    }

    nodeByName(name) {
        return this.nodes.find((node) => node.name === name) || null;
    }

    openNodeDetail(name) {
        const node = this.nodeByName(name);
        if (!node) {
            return;
        }
        this.detailNode = name;
        this.renderNodeDetail(node);
        $(this.id("#node-detail-modal")).modal("show");
        // The table's capacity cells may arrive before facts; opening the detail
        // fetches a missing snapshot so the modal is complete without blocking
        // the registry table.
        if (!this.facts.has(name)) {
            this.api.nodeFacts(name, (resp) => {
                this.facts.set(name, resp || {});
                const current = this.nodeByName(name);
                if (current && this.detailNode === name) {
                    this.renderNodeDetail(current);
                }
                this.renderNodes();
            }, () => {
            });
        }
    }

    // Refresh the open detail dialog from the registry and the node's latest
    // facts, matching the environment detail dialog's Refresh/Close footer.
    refreshNodeDetail() {
        const name = this.detailNode;
        if (!name) {
            return;
        }
        const button = $(this.id("#node-detail-refresh"));
        button.prop("disabled", true).find("i").attr("class", "spinner-border spinner-border-sm");
        const finish = () => {
            button.prop("disabled", false).find("i").attr("class", "bi bi-arrow-clockwise");
        };
        this.api.nodes((resp) => {
            this.nodes = this.normalizeNodes(resp);
            this.api.nodeFacts(name, (facts) => {
                this.facts.set(name, facts || {});
                const node = this.nodeByName(name);
                if (node && this.detailNode === name) {
                    this.renderNodeDetail(node);
                }
                this.renderNodes();
                this.updateSummary();
                finish();
            }, () => {
                this.renderNodes();
                finish();
            });
        }, () => {
            finish();
        });
    }

    renderNodeDetail(node) {
        const body = $(this.id("#node-detail-body")).empty();
        const facts = this.facts.get(node.name) || {};
        const cpu = facts.cpu || {};
        const mem = facts.memory || {};
        const alloc = facts.instances || {};
        const storage = Array.isArray(facts.storage) ? facts.storage : [];
        const labelItems = Object.entries(node.labels || {}).sort()
            .map(([key, value]) => `${key}=${value}`);
        const capabilityItems = Array.isArray(node.capabilities) ? node.capabilities : [];
        const dl = $("<dl>").addClass("row mb-0");
        body.append(dl);
        const addRow = (label, value) => {
            const dd = $("<dd>").addClass("col-sm-8").attr("style", "overflow-wrap:anywhere");
            if (value && value.jquery) {
                dd.append(value);
            } else {
                dd.text(value == null || value === "" ? "—" : String(value));
            }
            dl.append($("<dt>").addClass("col-sm-4").text(I18N.i(label)), dd);
        };
        const state = $("<span>").addClass(node.stateClass).attr("data-state", node.state).text(node.stateLabel);
        if (node.stateMessage) {
            state.append(document.createTextNode(` · ${node.stateMessage}`));
        }
        let url = "—";
        if (node.url) {
            url = $("<a>").attr({href: node.url, target: "_blank", rel: "noopener noreferrer"}).text(node.url);
        }
        addRow("node", node.name);
        addRow("node id", node.nodeId);
        addRow("status", state);
        addRow("url", url);
        addRow("owner", node.owner || "—");
        addRow("visibility", I18N.i(node.public ? "public" : "private"));
        addRow("auth type", node.authLabel);
        addRow("username", node.username);
        addRow("insecure", I18N.i(node.insecure ? "yes" : "no"));
        addRow("role", node.role);
        addRow("tenant", node.tenant);
        addRow("version", node.version);
        addRow("commit", node.versionDetail);
        addRow("host uptime", nodeUptime(facts));
        addRow("last seen", node.lastSeen);
        addRow("labels", labelItems.join(", "));
        addRow("capabilities", capabilityItems.join(", "));
        const cores = Number(cpu.cores) || Number(cpu.threads) || 0;
        const threads = Number(cpu.threads) || 0;
        const cpuBits = [];
        if (cpu.arch) {
            cpuBits.push(String(cpu.arch));
        }
        if (cpu.model) {
            cpuBits.push(String(cpu.model));
        }
        if (cores) {
            cpuBits.push(`${cores} ${I18N.i("cores")}` + (threads ? ` / ${threads} ${I18N.i("threads")}` : ""));
        }
        if (cpu.utilPercent != null) {
            cpuBits.push(formatPercent(cpu.utilPercent));
        }
        const memBits = [];
        if (mem.usedPercent != null) {
            memBits.push(formatPercent(mem.usedPercent));
        }
        if (mem.totalMiB) {
            memBits.push(`${Number(mem.availableMiB) || 0} ${I18N.i("available")} / ${Number(mem.totalMiB)} MiB`);
        }
        const instanceBits = [`${node.running} ${I18N.i("running")} / ${node.total} ${I18N.i("total")}`];
        if (alloc.allocCpu != null) {
            instanceBits.push(`${alloc.allocCpu} ${I18N.i("cpu")}`);
        }
        if (alloc.allocMemMiB != null) {
            instanceBits.push(`${alloc.allocMemMiB} MiB ${I18N.i("memory")}`);
        }
        const storageText = storage.map((store) => {
            const name = String(store.name || "—");
            const free = Number(store.freeGiB) || 0;
            const total = Number(store.totalGiB) || 0;
            return `${name}: ${free} / ${total} GiB`;
        }).join("; ");
        addRow("cpu", cpuBits.join(" · "));
        addRow("memory", memBits.join(" · "));
        addRow("instances", instanceBits.join(" · "));
        addRow("storage", storageText);
    }

    onNodeAction(button) {
        if (!this.writer) {
            return;
        }
        const name = String(button.closest("tr").attr("data-name") || "");
        if (!name || button.prop("disabled") || button.hasClass("disabled")) {
            return;
        }
        const action = String(button.attr("data-action") || "");
        switch (action) {
        case "details":
            window.location.hash = `#/cluster/${encodeURIComponent(name)}`;
            break;
        case "edit":
            this.openEditNode(name);
            break;
        case "certificate": {
            const node = this.nodeByName(name);
            if (node) this.props.certificates?.open(node, button.closest("tr").find(".table-row-more"));
            break;
        }
        case "token":
            this.openNodeToken(name);
            break;
        case "remove":
            this.openRemoveNode(name);
            break;
        case "disable":
        case "enable":
            button.prop("disabled", true);
            this.runNodeAction(name, action);
            break;
        case "drain":
        case "undrain":
        case "maintenance-enter":
        case "maintenance-exit":
        case "quarantine":
        case "release":
            this.openNodeConfirm(name, action);
            break;
        }
    }

    // Lifecycle changes are manager-side state; ask first and show the same
    // one-line prompt for every action.
    openNodeConfirm(name, action) {
        if (!NODE_LIFECYCLE_ACTIONS[action]) {
            return;
        }
        this.confirmNodeName = name;
        this.confirmNodes = [];
        this.confirmNodeAction = action;
        $(this.id("#node-confirm-prompt")).text(I18N.i(NODE_LIFECYCLE_ACTIONS[action]));
        $(this.id("#node-confirm-name")).text(name);
        $(this.id("#node-confirm-hint")).text(I18N.i("node lifecycle hint"));
        $(this.id("#node-confirm-submit")).prop("disabled", false);
        $(this.id("#node-confirm-modal")).modal("show");
    }

    // The batch lifecycle action names the count and the first few nodes; the
    // same dialog and confirmation wording is reused.
    openNodeBatchConfirm(nodes, action) {
        if (!NODE_LIFECYCLE_ACTIONS[action]) {
            return;
        }
        this.confirmNodeName = "";
        this.confirmNodes = nodes.slice();
        this.confirmNodeAction = action;
        $(this.id("#node-confirm-prompt")).text(I18N.i(NODE_LIFECYCLE_ACTIONS[action]));
        $(this.id("#node-confirm-name")).text(this.batchName(nodes));
        $(this.id("#node-confirm-hint")).text(I18N.i("node lifecycle hint"));
        $(this.id("#node-confirm-submit")).prop("disabled", false);
        $(this.id("#node-confirm-modal")).modal("show");
    }

    submitNodeConfirm() {
        const action = this.confirmNodeAction;
        const batch = this.confirmNodes.slice();
        const name = this.confirmNodeName;
        if (!action || (!name && batch.length === 0)) {
            return;
        }
        $(this.id("#node-confirm-submit")).prop("disabled", true);
        $(this.id("#node-confirm-modal")).modal("hide");
        if (batch.length > 0) {
            this.runNodeBatch(batch, (node) => this.nodeActionRequest(node.name, action), 0);
            return;
        }
        this.runNodeAction(name, action);
    }

    nodeActionRequest(name, action) {
        switch (action) {
        case "drain":
            return (done, fail) => this.api.drainNode(name, done, fail);
        case "undrain":
            return (done, fail) => this.api.undrainNode(name, done, fail);
        case "maintenance-enter":
            return (done, fail) => this.api.maintenanceNode(name, true, done, fail);
        case "maintenance-exit":
            return (done, fail) => this.api.maintenanceNode(name, false, done, fail);
        case "quarantine":
            return (done, fail) => this.api.quarantineNode(name, done, fail);
        case "release":
            return (done, fail) => this.api.releaseNode(name, done, fail);
        case "disable":
            return (done, fail) => this.api.disableNode(name, done, fail);
        case "enable":
            return (done, fail) => this.api.enableNode(name, done, fail);
        }
        return null;
    }

    runNodeAction(name, action) {
        const request = this.nodeActionRequest(name, action);
        if (!request) {
            return;
        }
        request(() => {
            Alert.success("tasks", I18N.i(NODE_ACTION_DONE[action] || "node updated"));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.refresh();
        }, (err) => {
            Alert.danger("tasks", ClusterApi.reason(err));
            this.refresh();
        });
    }

    openEditNode(name) {
        const node = this.nodeByName(name);
        if (!node) {
            return;
        }
        this.editNodeName = name;
        $(this.id("#edit-node-error")).addClass("d-none").text("");
        $(this.id("#edit-node-memory")).val(node.memoryGiB);
        $(this.id("#edit-node-disk")).val(node.diskGiB);
        $(this.id("#edit-node-url")).val(node.url || "");
        $(this.id("#edit-node-token")).val("");
        $(this.id("#edit-node-insecure")).prop("checked", node.insecure === true);
        $(this.id("#edit-node-labels")).val(node.labelsText || "");
        $(this.id("#edit-node-role")).val(node.role || "");
        $(this.id("#edit-node-tenant")).val(node.tenant || "");
        $(this.id("#edit-node-submit")).prop("disabled", false);
        $(this.id("#edit-node-modal")).modal("show");
    }

    parseNodeLabels(value) {
        const labels = {};
        const lines = String(value || "").split(/\r?\n/);
        for (const line of lines) {
            const text = line.trim();
            if (!text) {
                continue;
            }
            const at = text.indexOf("=");
            if (at <= 0) {
                return {error: `invalid label line: ${text}`};
            }
            labels[text.slice(0, at).trim()] = text.slice(at + 1).trim();
        }
        return {labels};
    }

    sortedPairs(object) {
        return Object.entries(object || {}).sort(([a], [b]) => a.localeCompare(b));
    }

    submitEditNode() {
        const name = this.editNodeName;
        const node = this.nodeByName(name) || {};
        const url = String($(this.id("#edit-node-url")).val() || "").trim();
        const token = String($(this.id("#edit-node-token")).val() || "").trim();
        const insecure = $(this.id("#edit-node-insecure")).prop("checked") === true;
        const role = String($(this.id("#edit-node-role")).val() || "").trim();
        const tenant = String($(this.id("#edit-node-tenant")).val() || "").trim();
        const parsed = this.parseNodeLabels($(this.id("#edit-node-labels")).val());
        const fail = (message) => {
            $(this.id("#edit-node-error")).text(message).removeClass("d-none");
            $(this.id("#edit-node-submit")).prop("disabled", false);
        };
        if (!url) {
            fail(I18N.i("node address"));
            return;
        }
        if (parsed.error) {
            fail(parsed.error);
            return;
        }
        const reserved = this.readReservation("edit", fail);
        if (!reserved) {
            return;
        }
        const body = {};
        if (reserved.memMiB !== node.memoryGiB * 1024 || reserved.diskGiB !== node.diskGiB) {
            body.reserved = reserved;
        }
        if (url !== (node.url || "")) {
            body.url = url;
        }
        if (node.legacy && !token) {
            fail(I18N.i("auth service token"));
            return;
        }
        if (token) {
            body.authType = "service_token";
            body.token = token;
        }
        // insecure is tri-state in the API: absent keeps it, so send the
        // explicit checked value only when the checkbox actually changed.
        if (insecure !== (node.insecure === true)) {
            body.insecure = insecure;
        }
        if (role && role !== (node.role || "")) {
            body.role = role;
        }
        if (tenant && tenant !== (node.tenant || "")) {
            body.tenant = tenant;
        }
        const currentLabels = JSON.stringify(this.sortedPairs(node.labels));
        const nextLabels = JSON.stringify(this.sortedPairs(parsed.labels));
        if (currentLabels !== nextLabels) {
            body.labels = parsed.labels;
        }
        if (Object.keys(body).length === 0) {
            fail(I18N.i("no changes to save"));
            return;
        }
        $(this.id("#edit-node-submit")).prop("disabled", true);
        this.api.updateNode(name, body, () => {
            $(this.id("#edit-node-modal")).modal("hide");
            Alert.success("tasks", I18N.i("node updated"));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.refresh();
        }, (err) => {
            fail(ClusterApi.reason(err));
        });
    }

    openRemoveNode(name) {
        const node = this.nodeByName(name);
        if (!node) {
            return;
        }
        this.removeNodeName = name;
        this.removeNodes = [];
        $(this.id("#remove-node-name")).text(name);
        $(this.id("#remove-node-force")).prop("checked", false);
        $(this.id("#remove-node-submit")).prop("disabled", false);
        $(this.id("#remove-node-modal")).modal("show");
    }

    openRemoveBatch(nodes) {
        if (!this.writer || nodes.length === 0) {
            return;
        }
        this.removeNodeName = "";
        this.removeNodes = nodes.slice();
        $(this.id("#remove-node-name")).text(this.batchName(nodes));
        $(this.id("#remove-node-force")).prop("checked", false);
        $(this.id("#remove-node-submit")).prop("disabled", false);
        $(this.id("#remove-node-modal")).modal("show");
    }

    submitRemoveNode() {
        const batch = this.removeNodes.slice();
        const name = this.removeNodeName;
        if (!name && batch.length === 0) {
            return;
        }
        $(this.id("#remove-node-submit")).prop("disabled", true);
        const force = $(this.id("#remove-node-force")).prop("checked") === true;
        if (batch.length > 0) {
            $(this.id("#remove-node-modal")).modal("hide");
            this.runNodeBatch(batch, (node) => (done, fail) =>
                this.api.deleteNode(node.name, force, done, fail), 0);
            return;
        }
        this.api.deleteNode(name, force, () => {
            $(this.id("#remove-node-modal")).modal("hide");
            Alert.success("tasks", I18N.i("node removed"));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.refresh();
        }, (err) => {
            Alert.danger("tasks", ClusterApi.reason(err));
            $(this.id("#remove-node-submit")).prop("disabled", false);
        });
    }

    // Show the registered token scopes even when the admin check fails.
    openNodeToken(name) {
        $(this.id("#node-token-name")).text(name);
        $(this.id("#node-token-token-name")).text("—");
        $(this.id("#node-token-user")).text("—");
        $(this.id("#node-token-expires")).text("—");
        $(this.id("#node-token-groups")).empty();
        $(this.id("#node-token-scopes")).empty();
        $(this.id("#node-token-error")).addClass("d-none").text("");
        $(this.id("#node-token-body")).addClass("d-none");
        $(this.id("#node-token-loading")).removeClass("d-none");
        $(this.id("#node-token-modal")).modal("show");
        this.api.nodeToken(name, (resp) => {
            resp = resp || {};
            $(this.id("#node-token-token-name")).text(String(resp.name || "—"));
            $(this.id("#node-token-user")).text(String(resp.user || "—"));
            $(this.id("#node-token-expires")).text(String(resp.expires || "—"));
            this.renderTokenBadges("#node-token-groups", resp.groups, "badge-info");
            this.renderTokenBadges("#node-token-scopes", resp.scopes, "badge-secondary");
            $(this.id("#node-token-loading")).addClass("d-none");
            $(this.id("#node-token-body")).removeClass("d-none");
        }, (err) => {
            $(this.id("#node-token-loading")).addClass("d-none");
            $(this.id("#node-token-error")).removeClass("d-none").text(ClusterApi.reason(err));
        });
    }

    // Permission lists are rendered as text: the node's answer is data, not
    // markup.
    renderTokenBadges(selector, values, tone) {
        const target = $(this.id(selector));
        target.empty();
        const list = Array.isArray(values) ? values : [];
        if (list.length === 0) {
            target.append($("<span>").addClass("text-muted").text("—"));
            return;
        }
        for (const value of list) {
            target.append($("<span>").addClass(`badge ${tone} mr-1`).text(String(value)));
        }
    }

    template(v) {
        return this.compile(`
        <div id="index" class="cluster-page">
        <div id="cluster-nodes" class="card shadow">
            <div class="card-header">
                <button class="btn btn-link btn-block btn-sm page-head" type="button">
                    <span class="page-mark tone-violet"><i class="bi bi-hdd-rack" aria-hidden="true"></i></span>
                    <span class="page-head-text">
                        <span class="page-head-title">{{'cluster' | i}}</span>
                        <span class="page-head-desc">{{'cluster description' | i}}</span>
                    </span>
                </button>
            </div>
            <div class="card-body">
                <div class="row card-body-hdl">
                    <div class="col-auto mr-auto">
                        <span id="cluster-summary" class="text-muted">—</span>
                    </div>
                    <div class="col-auto list-toolbar-right mw-100 flex-wrap">
                        <div class="input-group input-group-sm node-filter-group" style="flex: 1 1 12rem; width: 17rem">
                            <div class="input-group-prepend">
                                <span class="input-group-text"><i class="bi bi-search" aria-hidden="true"></i></span>
                            </div>
                            <input id="node-filter" type="search" class="form-control form-control-sm"
                                   autocomplete="off" placeholder="{{'filter cluster nodes' | i}}"
                                   aria-label="{{'filter cluster nodes' | i}}">
                        </div>
                        <span id="cluster-updated" class="text-muted text-nowrap"></span>
                        <div class="d-flex">
                            ${this.writer ? `<button id="alert-settings" type="button" class="btn btn-outline-dark btn-sm mr-2">
                                <i class="bi bi-envelope" aria-hidden="true"></i>{{'email alerts' | i}}
                            </button>` : ""}
                            ${this.writer ? `<button id="add-node" type="button" class="btn btn-outline-info btn-sm mr-2">
                                <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'add' | i}} {{'node' | i}}
                            </button>` : ""}
                            <button id="refresh" type="button" class="btn btn-outline-dark btn-sm">
                                <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'refresh' | i}}
                            </button>
                        </div>
                    </div>
                </div>
                ${this.selectable ? `<div id="node-batch-bar" class="polarstar-batch d-none" role="region"
                     aria-label="{{'batch actions' | i}}">
                    <span id="node-batch-count" class="polarstar-batch-count">0</span>
                    <span id="node-batch-buttons" class="btn-group btn-group-sm">
                        ${this.batchButtonsHTML()}
                    </span>
                    <button id="node-batch-clear" type="button" class="btn btn-link btn-sm">
                        {{'clear selection' | i}}
                    </button>
                </div>` : ""}
                <div class="card-body-tbl">
                        <table class="table table-striped">
                        <thead>
                        <tr>
                            ${this.selectable ? `<th class="cell-select"><input id="node-select-all" type="checkbox"
                                    aria-label="{{'select all rows' | i}}" disabled></th>` : ""}
                            <th>{{'node name' | i}}</th>
                            <th>{{'labels' | i}}</th>
                            <th>{{'auth type' | i}}</th>
                            <th>{{'node id' | i}}</th>
                            <th>{{'status' | i}}</th>
                            <th>{{'version' | i}}</th>
                            <th>{{'instances' | i}}</th>
                            <th>{{'capacity' | i}}</th>
                            <th>{{'host uptime' | i}}</th>
                            <th>{{'last seen' | i}}</th>
                            ${this.writer ? `<th>{{'actions' | i}}</th>` : ""}
                        </tr>
                        </thead>
                        <tbody id="node-body">
                        <tr><td colspan="${this.columnCount()}" class="text-center text-muted">{{'loading nodes' | i}}</td></tr>
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
        ${this.writer ? `<div id="alert-settings-modal" class="modal fade" tabindex="-1" role="dialog"
             aria-labelledby="alert-settings-title" aria-hidden="true">
            <div class="modal-dialog modal-lg" role="document">
                <div class="modal-content" style="max-height:calc(100vh - 3rem);overflow-y:auto">
                    <div class="modal-header">
                        <div class="page-head">
                            <span class="page-mark tone-sky"><i class="bi bi-envelope" aria-hidden="true"></i></span>
                            <span class="page-head-text">
                                <span class="page-head-title" id="alert-settings-title">{{'email alert settings' | i}}</span>
                                <span class="page-head-desc">{{'email alert description' | i}}</span>
                            </span>
                        </div>
                        <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}">
                            <span aria-hidden="true">&times;</span>
                        </button>
                    </div>
                    <div class="modal-body">
                        <div id="alert-settings-message" class="alert py-2 d-none" role="status"></div>
                        <section class="card alert-settings-card">
                            <div class="card-header">
                                <i class="bi bi-sliders" aria-hidden="true"></i>
                                <span>{{'email sending' | i}}</span>
                            </div>
                            <div class="card-body">
                                <div class="form-group mb-3">
                                    <label class="alert-check alert-switch">
                                        <input id="alert-enabled" type="checkbox" role="switch">
                                        <span class="alert-switch-control" aria-hidden="true"></span>
                                        <span>{{'enabled' | i}}</span>
                                    </label>
                                </div>
                                <div class="form-row">
                                    <div class="form-group col-md-8">
                                        <label for="alert-smtp-host">{{'SMTP server' | i}}</label>
                                        <input id="alert-smtp-host" type="text" class="form-control form-control-sm"
                                               autocomplete="off" placeholder="smtp.example.com">
                                    </div>
                                    <div class="form-group col-md-4">
                                        <label for="alert-smtp-port">{{'SMTP port' | i}}</label>
                                        <input id="alert-smtp-port" type="number" min="1" max="65535"
                                               class="form-control form-control-sm" placeholder="587">
                                    </div>
                                </div>
                                <div class="form-row">
                                    <div class="form-group col-md-4">
                                        <label for="alert-smtp-security">{{'SMTP security' | i}}</label>
                                        <select id="alert-smtp-security" class="form-control form-control-sm">
                                            <option value="starttls">STARTTLS</option>
                                            <option value="tls">TLS</option>
                                            <option value="none">{{'none' | i}}</option>
                                        </select>
                                    </div>
                                    <div class="form-group col-md-4">
                                        <label for="alert-smtp-username">{{'username' | i}}</label>
                                        <input id="alert-smtp-username" type="text" class="form-control form-control-sm"
                                               autocomplete="off">
                                    </div>
                                    <div class="form-group col-md-4">
                                        <label for="alert-smtp-password">{{'SMTP password' | i}}</label>
                                        <input id="alert-smtp-password" type="password" class="form-control form-control-sm"
                                               autocomplete="new-password">
                                    </div>
                                </div>
                                <div class="form-group d-none">
                                    <label class="alert-check alert-checkbox">
                                        <input id="alert-clear-password" type="checkbox">
                                        <span>{{'clear saved password' | i}}</span>
                                    </label>
                                </div>
                                <div class="form-row">
                                    <div class="form-group col-md-8">
                                        <label for="alert-from">{{'sender address' | i}}</label>
                                        <input id="alert-from" type="email" class="form-control form-control-sm"
                                               autocomplete="off" placeholder="polarstar@example.com">
                                    </div>
                                    <div class="form-group col-md-4">
                                        <label for="alert-cooldown">{{'cooldown minutes' | i}}</label>
                                        <input id="alert-cooldown" type="number" min="1" max="10080"
                                               class="form-control form-control-sm">
                                    </div>
                                </div>
                                <div class="form-row">
                                    <div class="form-group col-md-4">
                                        <label for="alert-temperature-threshold">{{'temperature threshold' | i}}</label>
                                        <input id="alert-temperature-threshold" type="number" min="30" max="125" step="0.5"
                                               class="form-control form-control-sm" placeholder="80">
                                        <small class="form-text text-muted">{{'temperature threshold hint' | i}}</small>
                                    </div>
                                </div>
                                <div class="form-group">
                                    <label for="alert-public-url">{{'dashboard URL' | i}}</label>
                                    <input id="alert-public-url" type="url" class="form-control form-control-sm"
                                           autocomplete="off" placeholder="https://polarstar.example.com">
                                </div>
                            </div>
                        </section>
                        <section class="card alert-settings-card">
                            <div class="card-header">
                                <i class="bi bi-inbox" aria-hidden="true"></i>
                                <span>{{'email receiving' | i}}</span>
                            </div>
                            <div class="card-body">
                                <p class="small text-muted">{{'email receiving description' | i}}</p>
                                <div class="form-group">
                                    <label for="alert-recipients">{{'alert global recipients' | i}}</label>
                                    <textarea id="alert-recipients" class="form-control form-control-sm" rows="2"
                                              placeholder="oncall@example.com"></textarea>
                                    <small class="form-text text-muted">{{'recipients hint' | i}}</small>
                                </div>
                                <div class="form-group">
                                    <label for="alert-test-user">{{'test recipient' | i}}</label>
                                    <select id="alert-test-user" class="form-control form-control-sm">
                                        <option value="">{{'default recipients' | i}}</option>
                                    </select>
                                    <small class="form-text text-muted">{{'test recipient hint' | i}}</small>
                                </div>
                                <div class="alert-user-email-editor">
                                    <label for="alert-user-manage">{{'admin user email settings' | i}}</label>
                                    <div class="form-row align-items-center">
                                        <div class="form-group col-md-4">
                                            <select id="alert-user-manage" class="form-control form-control-sm">
                                                <option value="">{{'select guest user' | i}}</option>
                                            </select>
                                        </div>
                                        <div class="form-group col-md-4">
                                            <input id="alert-user-email" type="email" class="form-control form-control-sm"
                                                   autocomplete="off" placeholder="guest@example.com"
                                                   aria-label="{{'alert email address' | i}}" disabled>
                                        </div>
                                        <div class="form-group col-md-4">
                                            <div class="alert-user-email-actions">
                                                <label class="alert-check alert-switch mb-0">
                                                    <input id="alert-user-email-enabled" type="checkbox" role="switch" disabled>
                                                    <span class="alert-switch-control" aria-hidden="true"></span>
                                                    <span>{{'enabled' | i}}</span>
                                                </label>
                                                <button id="alert-user-email-save" type="button"
                                                        class="btn btn-outline-info btn-sm" disabled>{{'save email' | i}}</button>
                                            </div>
                                        </div>
                                    </div>
                                    <div id="alert-user-email-message" class="small mt-2 d-none" role="status"></div>
                                    <small class="form-text text-muted">{{'admin user email hint' | i}}</small>
                                </div>
                                <fieldset class="form-group mb-0">
                                    <legend class="col-form-label">{{'alert events' | i}}</legend>
                                    <div class="row mx-0">
                                        <div class="col-md-6 mb-2"><label class="alert-check alert-checkbox">
                                            <input id="alert-event-node-down" type="checkbox"
                                                   value="node.unreachable" data-alert-event>
                                            <span>{{'node unreachable alert' | i}}</span>
                                        </label></div>
                                        <div class="col-md-6 mb-2"><label class="alert-check alert-checkbox">
                                            <input id="alert-event-node-up" type="checkbox"
                                                   value="node.recovered" data-alert-event>
                                            <span>{{'node recovered alert' | i}}</span>
                                        </label></div>
                                        <div class="col-md-6 mb-2"><label class="alert-check alert-checkbox">
                                            <input id="alert-event-node-temperature" type="checkbox"
                                                   value="node.temperature" data-alert-event>
                                            <span>{{'node temperature alert' | i}}</span>
                                        </label></div>
                                        <div class="col-md-6 mb-2"><label class="alert-check alert-checkbox">
                                            <input id="alert-event-deploy-fail" type="checkbox"
                                                   value="deployment.failed" data-alert-event>
                                            <span>{{'deployment failed alert' | i}}</span>
                                        </label></div>
                                        <div class="col-md-6 mb-2"><label class="alert-check alert-checkbox">
                                            <input id="alert-event-deploy-up" type="checkbox"
                                                   value="deployment.recovered" data-alert-event>
                                            <span>{{'deployment recovered alert' | i}}</span>
                                        </label></div>
                                        <div class="col-md-6 mb-2"><label class="alert-check alert-checkbox">
                                            <input id="alert-event-automation" type="checkbox"
                                                   value="automation.failed" data-alert-event>
                                            <span>{{'automation failed alert' | i}}</span>
                                        </label></div>
                                        <div class="col-md-6 mb-2"><label class="alert-check alert-checkbox">
                                            <input id="alert-event-access-denied" type="checkbox"
                                                   value="security.access_denied" data-alert-event>
                                            <span>{{'access denied alert' | i}}</span>
                                        </label></div>
                                    </div>
                                </fieldset>
                            </div>
                        </section>
                        <section class="card alert-settings-card alert-history-card">
                            <div class="card-header">
                                <span class="alert-card-title">
                                    <i class="bi bi-clock-history" aria-hidden="true"></i>
                                    <span>{{'delivery history' | i}}</span>
                                </span>
                                <span class="small text-muted">{{'latest 30 deliveries' | i}}</span>
                            </div>
                            <div class="card-body">
                                <div class="table-responsive" style="max-height:18rem;overflow-y:auto">
                                    <table class="table table-sm table-hover mb-0">
                                        <thead><tr>
                                            <th>{{'time' | i}}</th><th>{{'subject' | i}}</th><th>{{'resource' | i}}</th>
                                            <th>{{'status' | i}}</th><th>{{'attempts' | i}}</th>
                                        </tr></thead>
                                        <tbody id="alert-history-body"></tbody>
                                    </table>
                                </div>
                            </div>
                        </section>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-outline-dark btn-sm mr-auto" data-dismiss="modal">{{'close' | i}}</button>
                        <button id="alert-settings-test" type="button" class="btn btn-outline-info btn-sm">
                            <i class="bi bi-send" aria-hidden="true"></i>{{'test email' | i}}
                        </button>
                        <button id="alert-settings-save" type="button" class="btn btn-outline-info btn-sm">
                            <i class="bi bi-check-lg" aria-hidden="true"></i>{{'save' | i}}
                        </button>
                    </div>
                </div>
            </div>
        </div>` : ""}
        <div id="add-node-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true">
            <div class="modal-dialog" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">{{'add' | i}} {{'node' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}">
                            <span aria-hidden="true">&times;</span>
                        </button>
                    </div>
                    <div class="modal-body">
                        <div id="add-node-error" class="alert alert-danger d-none py-2" role="alert"></div>
                        <div class="form-group">
                            <label for="add-node-name">{{'node name' | i}}</label>
                            <input id="add-node-name" type="text" class="form-control" autocomplete="off"
                                   placeholder="node-a">
                        </div>
                        <div class="form-group">
                            <label for="add-node-url">{{'node address' | i}}</label>
                            <input id="add-node-url" type="text" class="form-control" autocomplete="off"
                                   placeholder="https://10.0.0.11:10010">
                            <small class="form-text text-muted">{{'node address' | i}}</small>
                        </div>
                        <div id="add-node-token-group" class="form-group">
                            <label for="add-node-token">{{'auth service token' | i}}</label>
                            <input id="add-node-token" type="password" class="form-control"
                                   autocomplete="new-password" placeholder="lst_...">
                        </div>
                        <div class="form-group d-flex align-items-center">
                            <input id="add-node-insecure" type="checkbox" class="mr-2">
                            <label for="add-node-insecure" class="mb-0">{{'insecure' | i}}</label>
                            <small class="form-text text-muted ml-2 mb-0">{{'insecure hint' | i}}</small>
                        </div>
                        ${reservationFields("add")}
                        <div class="form-group">
                            <label for="add-node-labels">{{'labels' | i}}</label>
                            <textarea id="add-node-labels" class="form-control" rows="2"
                                      placeholder="site=lab"></textarea>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">{{'cancel' | i}}</button>
                        <button id="add-node-submit" type="button" class="btn btn-outline-info btn-sm">{{'add' | i}}</button>
                    </div>
                </div>
            </div>
        </div>
        <div id="edit-node-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true">
            <div class="modal-dialog" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">{{'edit node' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}">
                            <span aria-hidden="true">&times;</span>
                        </button>
                    </div>
                    <div class="modal-body">
                        <div id="edit-node-error" class="alert alert-danger d-none py-2" role="alert"></div>
                        <div class="form-group">
                            <label for="edit-node-url">{{'node address' | i}}</label>
                            <input id="edit-node-url" type="text" class="form-control" autocomplete="off"
                                   placeholder="https://10.0.0.11:10010">
                        </div>
                        <div id="edit-node-token-group" class="form-group">
                            <label for="edit-node-token">{{'auth service token' | i}}</label>
                            <input id="edit-node-token" type="password" class="form-control"
                                   autocomplete="new-password" placeholder="lst_...">
                            <small class="form-text text-muted">{{'leave blank to keep token' | i}}</small>
                        </div>
                        <div class="form-group d-flex align-items-center">
                            <input id="edit-node-insecure" type="checkbox" class="mr-2">
                            <label for="edit-node-insecure" class="mb-0">{{'insecure' | i}}</label>
                            <small class="form-text text-muted ml-2 mb-0">{{'insecure hint' | i}}</small>
                        </div>
                        <div class="form-row">
                            <div class="form-group col">
                                <label for="edit-node-role">{{'role' | i}}</label>
                                <input id="edit-node-role" type="text" class="form-control" autocomplete="off">
                            </div>
                            <div class="form-group col">
                                <label for="edit-node-tenant">{{'tenant' | i}}</label>
                                <input id="edit-node-tenant" type="text" class="form-control" autocomplete="off">
                            </div>
                        </div>
                        ${reservationFields("edit")}
                        <div class="form-group">
                            <label for="edit-node-labels">{{'labels' | i}}</label>
                            <textarea id="edit-node-labels" class="form-control" rows="3"
                                      placeholder="site=lab"></textarea>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">{{'cancel' | i}}</button>
                        <button id="edit-node-submit" type="button" class="btn btn-outline-info btn-sm">{{'save' | i}}</button>
                    </div>
                </div>
            </div>
        </div>
        <div id="remove-node-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true">
            <div class="modal-dialog modal-dialog-centered" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title text-danger">{{'confirm remove node' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}">
                            <span aria-hidden="true">&times;</span>
                        </button>
                    </div>
                    <div class="modal-body">
                        <p class="text-center font-weight-normal">
                            {{'remove node' | i}} <span class="font-weight-bold" id="remove-node-name"></span>?
                        </p>
                        <p class="text-center text-muted small mb-0">{{'remove node warning' | i}}</p>
                        <div class="form-check text-left mt-3">
                            <input class="form-check-input" type="checkbox" id="remove-node-force">
                            <label class="form-check-label small" for="remove-node-force">{{'force unregister' | i}}</label>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">{{'cancel' | i}}</button>
                        <button id="remove-node-submit" type="button" class="btn btn-danger btn-sm">{{'remove' | i}}</button>
                    </div>
                </div>
            </div>
        </div>
        <div id="node-token-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true">
            <div class="modal-dialog modal-dialog-centered" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">{{'token permissions' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}">
                            <span aria-hidden="true">&times;</span>
                        </button>
                    </div>
                    <div class="modal-body">
                        <p class="text-muted small">{{'token permissions hint' | i}}</p>
                        <dl id="node-token-body" class="row mb-0 d-none">
                            <dt class="col-sm-4">{{'node' | i}}</dt>
                            <dd class="col-sm-8" id="node-token-name">—</dd>
                            <dt class="col-sm-4">{{'token name' | i}}</dt>
                            <dd class="col-sm-8 res-code" id="node-token-token-name">—</dd>
                            <dt class="col-sm-4">{{'token owner' | i}}</dt>
                            <dd class="col-sm-8" id="node-token-user">—</dd>
                            <dt class="col-sm-4">{{'token expires' | i}}</dt>
                            <dd class="col-sm-8" id="node-token-expires">—</dd>
                            <dt class="col-sm-4">{{'token groups' | i}}</dt>
                            <dd class="col-sm-8" id="node-token-groups">—</dd>
                            <dt class="col-sm-4 mb-0">{{'token scopes' | i}}</dt>
                            <dd class="col-sm-8 mb-0" id="node-token-scopes">—</dd>
                        </dl>
                        <div id="node-token-loading" class="text-center text-muted small d-none">
                            {{'loading' | i}}
                        </div>
                        <div id="node-token-error" class="alert alert-danger d-none py-2 mb-0" role="alert"></div>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">{{'close' | i}}</button>
                    </div>
                </div>
            </div>
        </div>
        <div id="node-detail-modal" class="modal fade" tabindex="-1" role="dialog"
             aria-hidden="true" aria-labelledby="node-detail-title">
            <div class="modal-dialog modal-dialog-centered modal-lg" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title" id="node-detail-title">{{'node details' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal"
                                aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
                    </div>
                    <div class="modal-body detail-kv-only" id="node-detail-body"></div>
                    <div class="modal-footer">
                        <button id="node-detail-refresh" type="button" class="btn btn-outline-dark btn-sm">
                            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'refresh' | i}}
                        </button>
                        <button id="node-detail-close" type="button" class="btn btn-outline-dark btn-sm"
                                data-dismiss="modal">{{'close' | i}}</button>
                    </div>
                </div>
            </div>
        </div>
        <div id="node-confirm-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true">
            <div class="modal-dialog modal-dialog-centered" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title text-danger">{{'confirm node action' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}">
                            <span aria-hidden="true">&times;</span>
                        </button>
                    </div>
                    <div class="modal-body">
                        <p class="text-center font-weight-normal">
                            <span id="node-confirm-prompt"></span>
                            <span class="font-weight-bold" id="node-confirm-name"></span>?
                        </p>
                        <p class="text-center text-muted small mb-0" id="node-confirm-hint"></p>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">{{'cancel' | i}}</button>
                        <button id="node-confirm-submit" type="button" class="btn btn-danger btn-sm">{{'confirm' | i}}</button>
                    </div>
                </div>
            </div>
        </div>
        </div>`);
    }
}

const NODE_STORAGE_EMPTY = `
    <p class="text-muted my-3">{{if storageReported}}{{'no datastores' | i}}{{else}}{{'unavailable' | i}}{{/if}}</p>`;

const NODE_RESERVES = `
    <div class="detail-summary-row">
        <span>{{'node reserve memory' | i}}</span><strong>{{memoryGiB}} GiB</strong>
    </div>
    <div class="detail-summary-row">
        <span>{{'node reserve disk' | i}}</span><strong>{{diskGiB}} GiB</strong>
    </div>`;

const NODE_OVERVIEW = `
    <div class="res-overview">
        <div class="res-metrics node-summary">
            <div class="res-metric">
                <span class="res-metric-label"><i class="bi bi-hdd-stack" aria-hidden="true"></i> {{'instances' | i}}</span>
                <span class="res-metric-value">{{running}} / {{total}} <small>{{'running' | i}}</small></span>
                <span class="res-metric-sub">{{allocSub}}</span>
            </div>
            <div class="res-metric">
                <span class="res-metric-label"><i class="bi bi-cpu" aria-hidden="true"></i> {{'cpu' | i}}</span>
                <span class="res-metric-value">{{cpuValue}}</span>
                <span class="res-metric-sub">{{cpuSub}}</span>
            </div>
            <div class="res-metric">
                <span class="res-metric-label"><i class="bi bi-stack" aria-hidden="true"></i> {{'memory' | i}}</span>
                <span class="res-metric-value">{{memValue}}</span>
                <span class="res-metric-sub">{{memSub}}</span>
            </div>
        </div>
        <div class="detail-summary-grid">
            <div class="node-storage">
                <button type="button" class="detail-summary-link" data-detail-tab="node-storage-tab">
                    <i class="bi bi-hdd" aria-hidden="true"></i>{{'node storage' | i}}
                    {{if storageReported}}<span class="detail-summary-count">{{storage.length}}</span>{{/if}}
                    {{if storage.length}}<small class="ml-auto">{{'available' | i}} / {{'total' | i}}</small>{{/if}}
                    <i class="bi bi-chevron-right {{if !storage.length}}ml-auto{{/if}}" aria-hidden="true"></i>
                </button>
                {{if storage.length}}
                <dl class="mb-0">
                    {{each storagePreview store}}
                    <div class="node-store">
                        <dt class="node-store-name">{{store.name || '—'}}</dt>
                        <dd>{{store.freeGiB != null ? store.freeGiB : '—'}} / {{store.totalGiB != null ? store.totalGiB : '—'}} GiB</dd>
                        {{if store.totalGiB > 0 && store.freeGiB != null}}
                        <progress aria-hidden="true" max="{{store.totalGiB}}" value="{{store.freeGiB}}"></progress>
                        {{/if}}
                    </div>
                    {{/each}}
                </dl>
                {{if storage.length > storagePreview.length}}
                <button type="button" class="detail-summary-more" data-detail-tab="node-storage-tab">
                    {{'view all datastores' | i}}<i class="bi bi-arrow-right" aria-hidden="true"></i>
                </button>
                {{/if}}
                {{else}}${NODE_STORAGE_EMPTY}{{/if}}
            </div>
            <div class="node-reserves">
                <button type="button" class="detail-summary-link" data-detail-tab="node-configuration-tab">
                    <i class="bi bi-sliders" aria-hidden="true"></i>{{'resource reserves' | i}}
                    <i class="bi bi-chevron-right ml-auto" aria-hidden="true"></i>
                </button>
                ${NODE_RESERVES}
                {{if afterReserve}}
                <div class="detail-summary-row">
                    <span>{{'memory after reserve' | i}}</span><strong>{{afterReserve}}</strong>
                </div>
                {{/if}}
            </div>
        </div>
        <dl class="res-facts detail-summary-meta">
            {{if owner}}<div class="res-fact"><dt>{{'owner' | i}}</dt><dd>{{owner}}</dd></div>{{/if}}
            <div class="res-fact"><dt>{{'visibility' | i}}</dt><dd><span class="badge {{visibilityClass}}">{{visibilityText}}</span></dd></div>
            <div class="res-fact"><dt>{{'host uptime' | i}}</dt><dd>{{uptime}}</dd></div>
            <div class="res-fact"><dt>{{'last seen' | i}}</dt><dd title="{{lastSeenRaw}}">{{lastSeen}}</dd></div>
            {{if version}}<div class="res-fact"><dt>{{'version' | i}}</dt><dd>{{version}}</dd></div>{{/if}}
        </dl>
    </div>`;

const NODE_STORAGE = `
    {{if storage.length}}
    {{each storage store}}
    <div class="node-store-detail">
        <h3>
            <i class="bi bi-hdd mr-2" aria-hidden="true"></i>{{store.name || '—'}}
            {{if store.poolState}}<small class="ml-2">{{store.poolState}}</small>{{/if}}
            {{if store.path}}<small class="d-block mt-1">{{store.path}}</small>{{/if}}
        </h3>
        <dl class="res-facts">
            <div class="res-fact"><dt>{{'total' | i}}</dt><dd>{{store.totalGiB != null ? store.totalGiB : '—'}} GiB</dd></div>
            <div class="res-fact"><dt>{{'available' | i}}</dt><dd>{{store.freeGiB != null ? store.freeGiB : '—'}} GiB</dd></div>
            <div class="res-fact"><dt>{{'disk after reserve' | i}}</dt><dd>{{store.afterReserve}}</dd></div>
            <div class="res-fact"><dt>{{'node reserve disk' | i}}</dt><dd>{{diskGiB}} GiB</dd></div>
        </dl>
    </div>
    {{/each}}
    {{else}}${NODE_STORAGE_EMPTY}{{/if}}`;

const NODE_CONFIGURATION = `
    <div class="node-settings">
        {{if historyInterval}}
        <h3><i class="bi bi-graph-up mr-2" aria-hidden="true"></i>{{'node trends' | i}}</h3>
        <div class="d-flex flex-wrap align-items-center mb-3">
            {{if canSetInterval}}
            <label class="mr-3 mb-1" for="node-sample-interval">{{'node sampling interval' | i}}</label>
            <select class="form-control form-control-sm w-auto mr-2 mb-1" id="node-sample-interval">
                {{each intervals seconds}}<option value="{{seconds}}">{{seconds}} s</option>{{/each}}
            </select>
            <button class="btn btn-outline-info btn-sm mb-1" type="button" id="node-sample-save" disabled>{{'save' | i}}</button>
            {{else}}
            <span>{{'node sampling interval' | i}} · {{historyInterval}} s</span>
            {{/if}}
        </div>
        {{/if}}
        <h3><i class="bi bi-sliders mr-2" aria-hidden="true"></i>{{'resource reserves' | i}}</h3>
        ${NODE_RESERVES}
        <h3><i class="bi bi-hdd-rack mr-2" aria-hidden="true"></i>{{'node configuration details' | i}}</h3>
        <dl class="res-facts">
            {{if cpuModel}}<div class="res-fact"><dt>{{'cpu' | i}}</dt><dd>{{cpuModel}}</dd></div>{{/if}}
            {{if nodeId}}<div class="res-fact"><dt>{{'node id' | i}}</dt><dd>{{nodeId}}</dd></div>{{/if}}
            {{if url}}<div class="res-fact">
                <dt>{{'url' | i}}</dt>
                <dd>{{if urlHref}}<a href="{{urlHref}}" target="_blank" rel="noopener noreferrer">{{url}}</a>{{else}}{{url}}{{/if}}</dd>
            </div>{{/if}}
            <div class="res-fact"><dt>{{'last seen' | i}}</dt><dd title="{{lastSeenRaw}}">{{lastSeen}}</dd></div>
            {{if owner}}<div class="res-fact"><dt>{{'owner' | i}}</dt><dd>{{owner}}</dd></div>{{/if}}
            <div class="res-fact"><dt>{{'visibility' | i}}</dt><dd>{{visibilityText}}</dd></div>
            {{if !local}}
            <div class="res-fact"><dt>{{'auth type' | i}}</dt><dd>{{authLabel}}</dd></div>
            <div class="res-fact"><dt>{{'insecure' | i}}</dt><dd>{{insecureText}}</dd></div>
            {{/if}}
            {{if username}}<div class="res-fact"><dt>{{'username' | i}}</dt><dd>{{username}}</dd></div>{{/if}}
            {{if role}}<div class="res-fact"><dt>{{'role' | i}}</dt><dd>{{role}}</dd></div>{{/if}}
            {{if tenant}}<div class="res-fact"><dt>{{'tenant' | i}}</dt><dd>{{tenant}}</dd></div>{{/if}}
            {{if version}}<div class="res-fact"><dt>{{'version' | i}}</dt><dd>{{version}}</dd></div>{{/if}}
            {{if versionDetail}}<div class="res-fact"><dt>{{'commit' | i}}</dt><dd>{{versionDetail}}</dd></div>{{/if}}
            {{if labelsValue}}<div class="res-fact"><dt>{{'labels' | i}}</dt><dd>{{labelsValue}}</dd></div>{{/if}}
            {{if capabilitiesValue}}<div class="res-fact res-fact-wide"><dt>{{'capabilities' | i}}</dt><dd>{{capabilitiesValue}}</dd></div>{{/if}}
        </dl>
    </div>`;

export class NodeDetail extends Container {
    // {
    //    parent: "#container",
    //    name: "node-a",
    // }
    constructor(props) {
        super(props);
        this.name = String(props.name || "");
        this.current = "#index";
        this.api = new ClusterApi({silent: true});
        this.alive = true;
        this.seq = 0;
        this.node = null;
        this.facts = {};
        this.render();
        this.loading();
    }

    render() {
        $(this.parent).html(this.compile(`
        <div id="index">
        <div id="node-detail-page" class="card shadow">
            <div class="card-header">
                <div class="row align-items-center">
                    <div class="col-auto mr-2">
                        <a class="btn btn-outline-dark btn-sm" href="#/cluster">
                            <i class="bi bi-arrow-left" aria-hidden="true"></i>{{'cluster' | i}}
                        </a>
                    </div>
                    <div class="col-12 col-md-auto order-1 order-md-0 mr-auto">
                        <div class="page-head">
                            <span class="page-mark tone-sky"><i class="bi bi-hdd-rack" aria-hidden="true"></i></span>
                            <span class="page-head-text">
                                <span class="page-head-title" id="node-page-title" title="{{name}}">{{name}}</span>
                                <span class="page-head-desc" id="node-page-subtitle">{{'node details' | i}}</span>
                            </span>
                        </div>
                    </div>
                    <div class="col-auto ml-auto">
                        <span id="node-page-state" class="res-state st-unknown">—</span>
                        <button id="refresh" type="button" class="btn btn-outline-dark btn-sm">
                            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'refresh' | i}}
                        </button>
                    </div>
                </div>
            </div>
            <section id="node-page-body" class="card-body" aria-label="{{'node details' | i}}"></section>
        </div>
        </div>`, {name: this.name}));
    }

    loading() {
        this.title(I18N.i("node details"));
        $(this.id("#refresh")).off("click").on("click", () => this.refresh());
        this.refresh();
    }

    refresh() {
        const seq = ++this.seq;
        $(this.id("#node-page-state")).attr("class", "res-state st-unknown").text("—");
        $(this.id("#node-page-body")).html(`<div class="text-center text-muted py-4">
            <span class="spinner-border spinner-border-sm mr-2" role="status" aria-hidden="true"></span>
            ${I18N.i("loading")}</div>`);
        this.api.nodes((resp) => {
            if (!this.alive || seq !== this.seq) {
                return;
            }
            const node = this.normalizeNodes(resp).find((item) => item.name === this.name);
            if (!node) {
                this.renderError("node not found");
                return;
            }
            this.node = node;
            this.api.nodeFacts(node.name, (facts) => {
                if (!this.alive || seq !== this.seq) {
                    return;
                }
                this.facts = facts || {};
                this.apply(node, this.facts);
            }, () => {
                if (!this.alive || seq !== this.seq) {
                    return;
                }
                this.facts = {};
                this.apply(node, {});
            });
        }, (err) => {
            if (!this.alive || seq !== this.seq) {
                return;
            }
            this.renderError(ClusterApi.reason(err || {}));
        });
    }

    normalizeNodes(resp) {
        const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
        return items.map(normalizeNode);
    }

    apply(node, facts) {
        this.node = node;
        this.facts = facts || {};
        this.title(node.name);
        $(this.id("#node-page-title")).text(node.name);
        const subtitle = node.role || (node.local ? I18N.i("local") : node.url) || I18N.i("node details");
        $(this.id("#node-page-subtitle")).attr("title", subtitle).text(subtitle);
        $(this.id("#node-page-state")).attr("class", `res-state ${node.stateClass}`)
            .attr("data-state", node.state).text(node.stateLabel);
        const cpu = this.facts.cpu || {};
        const mem = this.facts.memory || {};
        const alloc = this.facts.instances || {};
        const storage = Array.isArray(this.facts.storage) ? this.facts.storage : [];
        const cores = Number(cpu.cores) || Number(cpu.threads) || 0;
        const threads = Number(cpu.threads) || 0;
        const cpuBits = [];
        if (cpu.arch) {
            cpuBits.push(cpu.arch);
        }
        if (cores) {
            cpuBits.push(`${cores} ${I18N.i("cores")}`);
        }
        if (threads) {
            cpuBits.push(`${threads} ${I18N.i("threads")}`);
        }
        const memorySize = mib => mib < 1024 ? `${mib} MiB` : `${+(mib / 1024).toFixed(2)} GiB`;
        const available = mem.availableMiB ?? mem.freeMiB;
        const hasMemory = available != null && mem.totalMiB > 0;
        const used = mem.usedPercent ?? (hasMemory ? 100 * (1 - available / mem.totalMiB) : null);
        const allocBits = [];
        if (alloc.allocCpu != null) {
            allocBits.push(`${alloc.allocCpu} vCPU`);
        }
        if (alloc.allocMemMiB != null) {
            allocBits.push(memorySize(alloc.allocMemMiB));
        }
        const labelItems = Object.entries(node.labels).sort().map(([key, value]) => `${key}=${value}`);
        const view = Object.assign({}, node, {
            uptime: nodeUptime(this.facts),
            running: alloc.running ?? node.running,
            total: alloc.total ?? node.total,
            cpuValue: formatPercent(cpu.utilPercent),
            cpuSub: cpuBits.join(" · "),
            memValue: formatPercent(used),
            memSub: hasMemory ? `${I18N.i("available")} ${memorySize(available)} / ${memorySize(mem.totalMiB)}` : "",
            allocSub: allocBits.join(" · "),
            historyInterval: this.facts.historyInterval,
            intervals: [5, 10, 15, 30, 60],
            canSetInterval: Permission.canWriteCluster() && !node.legacy && !node.disabled &&
                !["maintenance", "quarantined", "disabled"].includes(node.state),
            cpuModel: cpu.model || "",
            afterReserve: hasMemory ? memorySize(Math.max(0, available - node.memoryGiB * 1024)) : "",
            storagePreview: storage.slice(0, 3),
            labelsValue: labelItems.join(", "),
            capabilitiesValue: node.capabilities.join(", "),
            storage: storage.map(store => ({
                ...store,
                afterReserve: store.freeGiB == null ? "—" : Math.max(0, store.freeGiB - node.diskGiB) + " GiB",
            })),
            storageReported: Array.isArray(this.facts.storage),
            urlHref: /^https?:\/\//i.test(node.url) ? node.url : "",
            visibilityClass: node.public ? "badge-success" : "badge-secondary",
            visibilityText: node.public ? I18N.i("public") : I18N.i("private"),
            insecureText: I18N.i(node.insecure ? "yes" : "no"),
        });
        $(this.id("#node-page-body")).html(this.compile(this.detailTemplate, view));
        bindDetailTabs($(this.id("#node-detail-tabs")));
        const select = $(this.id("#node-sample-interval"));
        if (!select.length) return;
        const save = $(this.id("#node-sample-save"));
        const sync = () => save.prop("disabled", Number(select.val()) === this.facts.historyInterval);
        select.val(view.historyInterval).on("change", sync);
        save.on("click", () => {
            const seq = this.seq;
            select.add(save).prop("disabled", true);
            this.api.setHistoryInterval(node.name, Number(select.val()), result => {
                if (!this.alive || seq !== this.seq) return;
                this.facts.historyInterval = result.interval;
                select.prop("disabled", false).val(result.interval);
                sync();
                Alert.success("tasks", I18N.i("node updated"));
            }, error => {
                if (!this.alive || seq !== this.seq) return;
                select.prop("disabled", false);
                sync();
                Alert.danger("tasks", ClusterApi.reason(error));
            });
        });
    }

    renderError(message) {
        $(this.id("#node-page-state")).attr("class", "res-state st-crashed").text(I18N.i("failed"));
        $(this.id("#node-page-body")).html(this.compile(`
            <div class="alert alert-danger mb-0" role="alert">
                <i class="bi bi-exclamation-triangle" aria-hidden="true"></i>
                {{'failed to load cluster nodes' | i}}
                <span class="text-muted small d-block mt-1">{{reason}}</span>
            </div>`, {reason: String(message || "")}));
    }

    get detailTemplate() {
        return `
        {{if stateMessage}}<p class="small text-muted text-break">{{stateMessage}}</p>{{/if}}
        ${detailTabs("node", [
            ["overview", NODE_OVERVIEW],
            ["storage", NODE_STORAGE, "node storage"],
            ["configuration", NODE_CONFIGURATION, "node configuration"],
        ])}`;
    }

    destroy() {
        this.alive = false;
        this.seq = 0;
    }
}
