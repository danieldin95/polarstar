import {updateDashboardStats} from "../widget/polarstar-menu.js";
import {Container} from "./container.js";
import {ClusterApi} from "../api/clusterapi.js";
import {Permission} from "../lib/permission.js";
import {I18N} from "../lib/i18n.js";
import {formatClock, formatShortTime, formatTime} from "../lib/time.js";
import {formatRate} from "../lib/linechart.js";
import {NodeHistory} from "../widget/index/nodehistory.js";
import {nodeStateClass} from "./cluster.js";

// The manager-wide monitoring page shows cluster aggregates and per-node facts.
const REFRESH_MS = 30000;
const GUEST_USAGE_MAX_AGE_MS = 3 * REFRESH_MS;

const sizeUnits = ["B", "KiB", "MiB", "GiB", "TiB"];

function sizeText(bytes) {
    let value = Number(bytes) || 0;
    let index = 0;
    while (value >= 1024 && index < sizeUnits.length - 1) {
        value /= 1024;
        index += 1;
    }
    return `${value.toFixed(index === 0 ? 0 : 1)} ${sizeUnits[index]}`;
}

function percent(value, total) {
    if (!total) {
        return 0;
    }
    return Math.max(0, Math.min(100, Math.round(value / total * 100)));
}

function timeLeft(ms) {
    const minutes = Math.floor(ms / 60000);
    if (minutes < 1) return I18N.i("expiry under minute");
    const hours = Math.floor(minutes / 60);
    const key = hours >= 24 ? "expiry days left" : hours ? "expiry hours left" : "expiry minutes left";
    return I18N.i(key).replace("{d}", Math.floor(hours / 24)).replace("{h}", hours % 24).replace("{m}", minutes % 60);
}

function nodeStateLabel(state) {
    const key = `node state ${state}`;
    const label = I18N.i(key);
    return label === key ? (state || "—") : label;
}

const deploymentStateIcons = {
    running: "bi-play-circle-fill",
    shutoff: "bi-stop-circle",
    creating: "bi-plus-circle",
    deleting: "bi-trash",
    failed: "bi-x-circle-fill",
    mixed: "bi-arrow-left-right",
    unknown: "bi-question-circle",
    paused: "bi-pause-circle",
    crashed: "bi-exclamation-octagon-fill",
    degraded: "bi-exclamation-triangle",
    ready: "bi-check-circle-fill",
    "other states": "bi-dash-circle",
};

const deploymentStateTones = {
    running: "text-success",
    creating: "text-info",
    deleting: "text-danger",
    failed: "text-danger",
    crashed: "text-danger",
    degraded: "text-warning",
    mixed: "text-warning",
    unknown: "text-warning",
    paused: "text-warning",
    ready: "text-success",
};

function deploymentStateIcon(label) {
    return deploymentStateIcons[label] || "bi-dash-circle";
}

function deploymentStateTone(label, count) {
    return count > 0 ? deploymentStateTones[label] || "" : "";
}

// Utilization cells and card borders share the same thresholds.
function utilizationTone(value) {
    if (!Number.isFinite(value)) {
        return "";
    }
    return value > 90 ? "is-crit" : value >= 70 ? "is-warn" : value >= 50 ? "is-info" : "is-ok";
}

function utilizationText(value) {
    if (!Number.isFinite(value)) {
        return "—";
    }
    return `${Math.round(Math.min(100, Math.max(0, value)) * 10) / 10}%`;
}

function memoryUtilization(memory) {
    if (Number.isFinite(memory.usedPercent)) {
        return memory.usedPercent;
    }
    const available = memory.availableMiB ?? memory.freeMiB;
    return memory.totalMiB > 0 && Number.isFinite(available)
        ? (1 - available / memory.totalMiB) * 100
        : null;
}

function diskUtilization(storage) {
    let total = 0;
    let used = 0;
    for (const store of Array.isArray(storage) ? storage : []) {
        if (store && store.totalGiB > 0 && Number.isFinite(store.freeGiB) && store.freeGiB >= 0) {
            total += store.totalGiB;
            used += Math.max(0, store.totalGiB - store.freeGiB);
        }
    }
    return total > 0 ? used / total * 100 : null;
}

function guestUsageValues(sample) {
    const at = Number(sample?.at);
    if (sample?.state !== "running" || !Number.isFinite(at) || Math.abs(Date.now() - at * 1000) > GUEST_USAGE_MAX_AGE_MS) {
        return {};
    }
    // The sampler reports zero used memory when no guest estimate is available.
    const hasMemory = Number.isFinite(sample.memUsed) && sample.memUsed > 0 &&
        Number.isFinite(sample.memTotal) && sample.memTotal >= sample.memUsed;
    const rate = (value) => Number.isFinite(value) && value >= 0 ? formatRate(value) : "—";
    const cpuPct = Number.isFinite(sample.cpu) && sample.cpu >= 0 && sample.cpu <= 100 ? sample.cpu : null;
    const memoryPct = hasMemory ? sample.memUsed / sample.memTotal * 100 : null;
    return {
        cpu: utilizationText(cpuPct),
        cpuPct,
        memory: hasMemory ? `${sizeText(sample.memUsed * 1024)} / ${sizeText(sample.memTotal * 1024)}` : "—",
        memoryPct,
        read: rate(sample.diskRead),
        write: rate(sample.diskWrite),
    };
}

export class Dashboard extends Container {
    // {
    //    parent: "#container",
    // }
    constructor(props) {
        super(props);
        this.current = "#index";
        this.api = new ClusterApi({silent: true});
        this.trends = new NodeHistory(this.api);
        this.alive = true;
        this.seq = 0;
        this.timer = 0;
        this.certificates = props.certificates;
        this.render();
        this.loading();
    }

    loading() {
        this.title(I18N.i("dashboard"));
        $(this.id("#dashboard-refresh")).off("click").on("click", () => this.refresh(true));
        this.refresh();
    }

    schedule(delay = REFRESH_MS) {
        window.clearTimeout(this.timer);
        if (!this.alive) {
            return;
        }
        this.timer = window.setTimeout(() => {
            if (!this.alive) {
                return;
            }
            if (document.hidden) {
                this.schedule();
            } else {
                this.refresh();
            }
        }, delay);
    }

    refresh(force = false) {
        if (!this.alive) return;
        window.clearTimeout(this.timer);
        const seq = ++this.seq;
        const updated = $(this.id("#dashboard-updated"));
        if (!updated.text() || updated.text() === "—") updated.text(I18N.i("loading") + "...");
        this.api.dashboard(data => {
            if (!this.alive || seq !== this.seq) return;
            const meta = data.metadata;
            const partial = Object.keys(meta.partial).length > 0;
            const status = [];
            if (meta.capturedAt) status.push(I18N.i("updated") + " " + formatClock(new Date(meta.capturedAt)));
            if (meta.refreshing) status.push(I18N.i("dashboard refreshing"));
            if (meta.stale) status.push(I18N.i("stale cluster data"));
            if (partial && !meta.refreshing) status.push(I18N.i("dashboard incomplete"));
            updated.text(status.join(" · ") || I18N.i("updated") + " " + formatClock(new Date()));
            if (meta.capturedAt || !meta.refreshing) {
                this.renderView(this.viewModel(data));
                this.certificates?.refresh(data.nodes, force);
                updateDashboardStats(data);
            }
            this.schedule(meta.refreshing ? 1000 : REFRESH_MS);
        }, error => {
            if (!this.alive || seq !== this.seq) return;
            updated.text(I18N.i("statistics unavailable"));
            if ([401, 403].includes(error.status) || !$(this.id(".dash-kpi")).length) {
                $(this.id("#dashboard-body")).text(I18N.i("statistics unavailable"));
                this.trends.stop();
                updateDashboardStats(null);
            }
            this.schedule();
        }, force);
    }

    viewModel(data) {
        const {instances, nodes: nodeItems, datastores: datastoreItems, activeNetworks} = data;
        const partial = data.metadata.partial;
        const byNode = new Map();
        for (const guest of instances) {
            const node = String((guest && guest.node) || "");
            const state = String((guest && guest.state) || "").toLowerCase();
            if (!byNode.has(node)) {
                byNode.set(node, {total: 0, running: 0});
            }
            const counter = byNode.get(node);
            counter.total += 1;
            if (state === "running") {
                counter.running += 1;
            }
        }
        const running = instances.filter((guest) =>
            String((guest && guest.state) || "").toLowerCase() === "running");
        const eligible = new Set(nodeItems.filter(node =>
            !["disabled", "legacy"].includes(String(node.status?.state).toLowerCase())).map(node => node.name));
        const active = running.filter(guest => eligible.has(guest.node));
        const guestUsagePartial = !!partial.instances || !!partial.usage;
        const runningTotal = (field, unit) => {
            if (partial.instances || !Permission.canReadGuests() || !eligible.size ||
                active.some(guest => !(Number(guest[field]) > 0))) {
                return null;
            }
            return active.reduce((sum, guest) => sum + Number(guest[field]) * unit, 0);
        };
        const cpuRunning = runningTotal("maxCpu", 1);
        const memoryRunning = runningTotal("maxMem", 1024); // KiB to bytes

        const nodes = nodeItems.map((node) => {
            const status = (node && node.status) || {};
            const state = String(status.state || "unknown").toLowerCase();
            const cpu = node.cpu || {};
            const utilization = [
                ["cpu", cpu.utilSampledAt || cpu.utilPercent > 0 ? cpu.utilPercent : null],
                ["memory", memoryUtilization(node.memory || {})],
                ["disk", diskUtilization(node.storage)],
            ].map(([key, value]) => ({key, text: utilizationText(value), tone: utilizationTone(value)}));
            const counter = byNode.get(node.name);
            const unknown = !Permission.canReadGuests() || (!counter && partial.instances);
            return {
                name: String((node && node.name) || "—"),
                state,
                utilization, stateClass: nodeStateClass(state),
                stateLabel: nodeStateLabel(state),
                guests: unknown ? "—" : `${counter?.running || 0}/${counter?.total || 0}`,
                version: String((node && node.version && node.version.version) || "—"),
                lastSeen: status.lastSeenAt ? formatShortTime(status.lastSeenAt) : "—",
            };
        });
        const ready = nodes.filter((node) => node.state === "ready").length;
        const allNodesReady = ready > 0 && ready === nodes.length;

        let capacity = 0;
        let used = 0;
        const datastores = datastoreItems.map((store) => {
            const cap = Number(store && store.capacity) || 0;
            const available = Number(store && store.available) || 0;
            const allocatedBytes = Number(store && store.allocation) || Math.max(0, cap - available);
            capacity += cap;
            used += allocatedBytes;
            const pct = percent(allocatedBytes, cap);
            return {
                node: String((store && store.node) || ""),
                name: String((store && store.name) || "—"),
                usedText: sizeText(allocatedBytes),
                capacityText: sizeText(cap),
                pct,
                tone: utilizationTone(pct),
            };
        }).sort((a, b) => b.pct - a.pct);
        const datastorePct = percent(used, capacity);

        const capacityCard = (key, label, icon, running, get, format) => {
            const values = nodeItems.filter(node => eligible.has(node.name)).map(get);
            const complete = !partial.facts && values.length && values.every(value => Number.isFinite(value) && value > 0);
            const total = complete ? values.reduce((sum, value) => sum + value, 0) : null;
            const pct = running != null && total ? 100 * running / total : null;
            const rounded = pct == null ? null : Math.round(pct);
            return {
                label, icon, href: "#/guests", capacity: key, tone: utilizationTone(rounded),
                title: I18N.i(pct == null ? "statistics unavailable" : "running vs node total"),
                value: pct == null ? "—" : `${pct > 0 && pct < 1 ? "<1" : rounded}%`,
                meta: `${running == null ? "—" : format(running)} / ${total == null ? "—" : format(total)}`,
            };
        };

        const catalogMeta = summary => summary && I18N.i("dashboard catalog coverage")
            .replace("{names}", summary.names).replace("{nodes}", summary.nodes);
        const cards = [
            {
                label: "nodes", icon: "bi-hdd-rack", href: "#/cluster",
                healthy: allNodesReady,
                value: String(ready), suffix: `/${nodeItems.length}`,
                meta: `${ready} ${I18N.i("ready")} · ${nodeItems.length} ${I18N.i("total")}`,
            },
            {
                section: "instances", label: "guests", icon: "guest-vm-icon", href: "#/guests",
                value: String(running.length), suffix: `/${instances.length}`,
                meta: `${running.length} ${I18N.i("running")} · ${instances.length} ${I18N.i("total")}`,
            },
            capacityCard("vcpu", "vcpu", "bi-cpu", cpuRunning,
                node => Number(node.cpu?.cores) || Number(node.cpu?.threads), String),
            capacityCard("memory", "memory", "bi-stack", memoryRunning,
                node => Number(node.memory?.totalMiB) * 1024 * 1024, sizeText),
            {
                section: "datastores", label: "tab datastores", icon: "bi-hdd-stack", href: "#/datastores",
                value: `${datastorePct}%`, suffix: "",
                tone: capacity > 0 ? utilizationTone(datastorePct) : "",
                meta: `${sizeText(used)} / ${sizeText(capacity)}`,
            },
            {
                section: "networks", label: "networks", icon: "bi-diagram-3", href: "#/networks",
                value: String(activeNetworks), suffix: `/${data.networks}`,
                meta: `${activeNetworks} ${I18N.i("active")} · ${data.networks} ${I18N.i("total")}`,
            },
            {
                section: "templates", label: "guest templates", icon: "bi-file-earmark-code",
                href: "#/catalog?tab=templates",
                value: String(data.templates), suffix: "",
                meta: catalogMeta(data.templateSummary),
            },
            {
                section: "images", label: "registered images", icon: "bi-disc",
                href: "#/catalog?tab=images",
                value: String(data.images), suffix: "",
                meta: catalogMeta(data.imageSummary),
            },
        ];

        for (const card of cards) {
            if (partial[card.section]) {
                Object.assign(card, {value: "—", suffix: "", tone: "", meta: I18N.i("dashboard incomplete")});
            }
        }

        let hasMetrics = false;
        let missingMetrics = guestUsagePartial;
        const runningGuests = running.map(guest => {
            const values = guestUsageValues(guest.usage);
            const cells = ["cpu", "memory", "read", "write"].map(key => {
                const text = values[key] || "—";
                hasMetrics ||= text !== "—";
                missingMetrics ||= text === "—";
                return {key, text, tone: utilizationTone(values[key + "Pct"])};
            });
            return {
                name: guest.name || guest.uuid || "—", node: guest.node, cells,
                id: guest.uuid || guest.name || "",
                href: guest.node && guest.uuid
                    ? `#/guests/${encodeURIComponent(guest.node)}/${encodeURIComponent(guest.uuid)}` : "",
            };
        });
        const usageStatus = !hasMetrics ? I18N.i("statistics unavailable")
            : missingMetrics ? I18N.i("partial guest usage") : "";
        const counts = {running: 0, shutoff: 0, creating: 0, deleting: 0, failed: 0};
        for (const [state, count] of Object.entries(data.deployments || {})) {
            const key = Object.hasOwn(counts, state) ||
                ["mixed", "unknown", "paused", "crashed", "degraded", "ready"].includes(state) ? state : "other states";
            counts[key] = (counts[key] || 0) + count;
        }
        const deployments = Permission.canReadEnvironments() && data.deployments ? {
            available: true, total: Object.values(counts).reduce((sum, count) => sum + count, 0),
            states: Object.entries(counts).map(([label, count]) => ({
                label, count, icon: deploymentStateIcon(label), tone: deploymentStateTone(label, count),
            })),
        } : null;
        const now = Date.now();
        const expiryWarnings = (deployments && data.expiryWarnings || []).map(warning => {
            const left = Date.parse(warning.expiresAt) - now;
            const expired = warning.level === "expired" || left <= 0;
            return {
                ...warning, time: formatTime(warning.expiresAt),
                remaining: expired ? I18N.i("environment expired") : timeLeft(left),
                label: I18N.i(expired ? "environment expired" :
                    warning.level === "critical" ? "environment expiry critical" : "environment expires soon"),
                href: "#/deployments/" + encodeURIComponent(warning.environment) + "/" + encodeURIComponent(warning.deployment),
            };
        });
        const failures = deployments && data.automationFailures || [];
        const activeRuns = deployments && data.automationRunning || [];
        // The API sorts failures newest first. Keep the first run and its log
        // together, even if an older run has a more complete archive.
        const latestFailures = new Map();
        for (const run of failures) {
            const key = JSON.stringify([run.environment, run.deployment, run.node, run.uuid, run.member]);
            const latest = latestFailures.get(key);
            if (latest) latest.failureCount++;
            else latestFailures.set(key, {...run, failureCount: 1});
        }
        const automation = [...activeRuns, ...latestFailures.values()].map(run => {
            const path = encodeURIComponent(run.environment) + "/" + encodeURIComponent(run.deployment);
            const href = "#/deployments/" + path;
            const logs = run.runId ? "#/schedule/" + path : href;
            const query = new URLSearchParams(run.runId ? {run: run.runId} : {bootstrap: run.uuid});
            const status = I18N.i("schedule " + run.state);
            const grouped = run.failureCount > 1;
            const detail = [grouped && run.state !== "failed" && status,
                run.stage, run.case != null && "case rc=" + run.case,
                run.exit && "bootstrap rc=" + run.exit, !run.stage && run.reason].filter(Boolean);
            return {
                ...run, href, logs: logs + "?" + query, shortId: run.runId?.slice(0, 8),
                logStatus: ["expired", "failed", "summary"].includes(run.archive) ? I18N.i("schedule archive " + run.archive) : "",
                source: run.trigger === "automation" ? I18N.i("automation") : I18N.i("schedule " + run.trigger),
                result: grouped ? I18N.i("failed") + " ×" + run.failureCount : status,
                detail: detail.join(" · "),
                time: formatShortTime(run.at),
            };
        });
        return {cards, nodes, allNodesReady, runningGuests, guestUsagePartial, usageStatus, datastores, deployments,
            expiryWarnings, automation, failureCount: failures.length, runningCount: activeRuns.length};
    }

    renderView(view) {
        $(this.id("#dashboard-body")).html(this.compile(this.bodyTemplate, view));
        this.trends.mount($(this.id("#dashboard-trends")), view.nodes);
    }

    get bodyTemplate() {
        return `
        <section class="dash-kpis" aria-label="{{'resources' | i}}">
            {{each cards card}}
            <a class="dash-kpi{{if card.healthy}} is-healthy{{/if}}{{if card.tone}} {{card.tone}}{{/if}}" href="{{card.href}}" {{if card.capacity}}data-capacity="{{card.capacity}}" title="{{card.title}}"{{/if}}>
                <div class="dash-kpi-top">
                    <span class="dash-kpi-icon"><i class="bi {{card.icon}}" aria-hidden="true"></i></span>
                    <span class="dash-kpi-label">{{card.label | i}}</span>
                </div>
                <div class="dash-kpi-value">{{card.value}}{{if card.suffix}}<small class="text-muted ml-1">{{card.suffix}}</small>{{/if}}</div>
                {{if card.meta}}<div class="dash-kpi-meta">{{card.meta}}</div>{{/if}}
            </a>
            {{/each}}
        </section>
        <div class="dash-panels">
            {{if deployments}}
            <article class="dash-card dash-card-wide" aria-labelledby="dashboard-deployments-title">
                <a href="#/deployments" id="dashboard-deployments">
                    <span class="dash-card-title" id="dashboard-deployments-title">
                        <i class="bi bi-play-circle mr-2" aria-hidden="true"></i>{{'project deployments' | i}}
                        {{if deployments.available}}<strong class="ml-2">{{deployments.total}}</strong>{{/if}}
                    </span>
                    {{if deployments.available}}
                    {{each deployments.states state}}
                    <span class="dash-status-count{{if state.tone}} {{state.tone}}{{/if}}" data-deployment-state="{{state.label}}"
                          title="{{state.label | i}} {{state.count}}" aria-label="{{state.label | i}} {{state.count}}">
                        <i class="bi {{state.icon}}" aria-hidden="true"></i><strong>{{state.count}}</strong>
                    </span>
                    {{/each}}
                    {{else}}<span class="text-muted">{{'statistics unavailable' | i}}</span>{{/if}}
                    {{if expiryWarnings.length}}
                    <span id="dashboard-expiry-title" class="dash-status-count text-warning"
                          title="{{'deployment expiry warnings' | i}} {{expiryWarnings.length}}"
                          aria-label="{{'deployment expiry warnings' | i}} {{expiryWarnings.length}}">
                        <i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i><strong>{{expiryWarnings.length}}</strong>
                    </span>
                    {{/if}}
                    <i class="bi bi-chevron-right" aria-hidden="true"></i>
                </a>
                {{if expiryWarnings.length}}
                <ul id="dashboard-expiry" class="list-unstyled mb-0" aria-labelledby="dashboard-expiry-title">
                    {{each expiryWarnings item}}
                    <li data-expiry="{{item.level}}">
                        <div class="text-break">
                            <a class="font-weight-bold" href="{{item.href}}">{{item.deployment}}</a>
                            <div class="text-muted">{{item.environment}} · {{'owner' | i}} {{item.owner}}</div>
                        </div>
                        <strong class="deployment-expiry" data-expiry="{{item.level}}" title="{{item.label}}">
                            <i class="bi bi-exclamation-triangle mr-1" aria-hidden="true"></i>{{item.remaining}}
                        </strong>
                        <time datetime="{{item.expiresAt}}" title="{{item.expiresAt}}">{{item.time}}</time>
                    </li>
                    {{/each}}
                </ul>
                {{/if}}
            </article>
            {{/if}}
            {{if automation.length}}
            <article id="dashboard-failures" class="dash-card dash-card-wide" aria-labelledby="dashboard-failures-title">
                <div class="dash-card-head">
                    <h2 class="dash-card-title" id="dashboard-failures-title">
                        <i class="bi bi-terminal mr-2" aria-hidden="true"></i>{{'automation' | i}}
                        <span class="dash-status-count ml-3{{if failureCount}} text-danger{{/if}}" data-automation-state="failed"
                              title="{{'failed' | i}} {{failureCount}}" aria-label="{{'failed' | i}} {{failureCount}}">
                            <i class="bi bi-x-octagon-fill" aria-hidden="true"></i><strong>{{failureCount}}</strong></span>
                        <span class="dash-status-count ml-3{{if runningCount}} text-info{{/if}}" data-automation-state="running"
                              title="{{'schedule running' | i}} {{runningCount}}" aria-label="{{'schedule running' | i}} {{runningCount}}">
                            <i class="bi bi-arrow-repeat" aria-hidden="true"></i><strong>{{runningCount}}</strong></span>
                    </h2>
                    <span class="dash-card-desc">{{'dashboard automation hint' | i}}</span>
                </div>
                <ul class="list-unstyled mb-0">
                    {{each automation f}}
                    <li data-trigger="{{f.trigger}}" data-state="{{f.state}}">
                        <div class="text-break">
                            <a href="{{f.href}}" class="font-weight-bold">{{f.deployment}}</a>
                            <div class="text-muted">{{f.member}} · {{f.node}}</div>
                        </div>
                        <span><i class="bi {{if f.runId}}bi-clock{{else}}bi-terminal{{/if}} mr-1" aria-hidden="true"></i>{{f.source}}
                            {{if f.shortId}}<small class="d-block text-muted text-monospace" title="{{f.runId}}">{{f.shortId}}</small>{{/if}}
                        </span>
                        <div class="text-break">
                            <strong class="{{if f.state === 'running'}}text-info{{else}}text-danger{{/if}}">{{f.result}}</strong>
                            <div class="text-muted">{{f.detail}}</div>
                        </div>
                        <time datetime="{{f.at}}" title="{{f.at}}" class="text-muted">{{f.time}}</time>
                        {{if f.logStatus}}
                        <span class="text-muted">{{f.logStatus}}</span>
                        {{else}}
                        <a href="{{f.logs}}" class="btn btn-outline-dark btn-sm" data-failure-log>
                            <i class="bi bi-file-text" aria-hidden="true"></i>{{'logs' | i}}
                        </a>
                        {{/if}}
                    </li>
                    {{/each}}
                </ul>
            </article>
            {{/if}}
            <article id="dashboard-node-health" class="dash-card dash-card-wide{{if allNodesReady}} is-healthy{{/if}}">
                <div class="dash-card-head">
                    <div class="dash-card-heading">
                        <h2 class="dash-card-title"><i class="bi bi-hdd-rack mr-2" aria-hidden="true"></i>{{'node health' | i}}</h2>
                        <p class="dash-card-desc">{{'node health hint' | i}}</p>
                        ${this.certificates ? '<div class="tls-warning" data-tls-for="" role="status" hidden></div>' : ""}
                    </div>
                    <a class="dash-card-hint" href="#/cluster">{{'cluster' | i}}</a>
                </div>
                <div class="card-body-tbl">
                    <table class="table table-striped mb-0">
                        <thead><tr>
                            <th>{{'node' | i}}</th><th>{{'status' | i}}</th>
                            <th>{{'guests' | i}}</th>
                            <th>{{'cpu usage' | i}}</th><th>{{'memory usage' | i}}</th>
                            <th title="{{'node disk usage hint' | i}}">{{'disk usage' | i}}</th>
                            <th>{{'version' | i}}</th>
                            <th>{{'last seen' | i}}</th>
                        </tr></thead>
                        <tbody id="dashboard-nodes">
                        {{if nodes.length === 0}}
                        <tr><td colspan="8" class="text-center text-muted">{{'no data' | i}}</td></tr>
                        {{/if}}
                        {{each nodes node}}
                        <tr data-node="{{node.name}}" data-state="{{node.state}}">
                            <td class="font-weight-bold">{{node.name}}</td>
                            <td>
                                {{if node.state === 'ready'}}<i class="dash-dot up mr-1 align-middle" aria-hidden="true"></i>{{/if}}
                                <span class="{{node.stateClass}}">{{node.stateLabel}}</span>
                                ${this.certificates ? '<div class="tls-warning" data-tls-for="{{node.name}}" role="status" hidden></div>' : ""}
                            </td>
                            <td>{{node.guests}}</td>
                            {{each node.utilization cell}}
                            <td class="cell-num {{cell.tone}}" data-utilization="{{cell.key}}">{{cell.text}}</td>
                            {{/each}}
                            <td>{{node.version}}</td>
                            <td>{{node.lastSeen}}</td>
                        </tr>
                        {{/each}}
                        </tbody>
                    </table>
                </div>
            </article>
            <article id="dashboard-trends" class="dash-card dash-card-wide" aria-labelledby="dashboard-trends-title" hidden></article>
            <article id="dashboard-guest-usage" class="dash-card" aria-labelledby="dashboard-guest-usage-title">
                <div class="dash-card-head">
                    <div class="dash-card-heading">
                        <h2 id="dashboard-guest-usage-title" class="dash-card-title">
                            <span class="guest-vm-icon mr-2" aria-hidden="true"></span>{{'running guest usage' | i}}
                        </h2>
                        <p class="dash-card-desc">{{'running guest usage hint' | i}}</p>
                    </div>
                </div>
                {{if runningGuests.length}}
                <div class="card-body-tbl">
                    <table class="table table-striped mb-0" aria-labelledby="dashboard-guest-usage-title">
                        <thead><tr>
                            <th scope="col">{{'guest' | i}}</th>
                            <th scope="col">{{'cpu usage' | i}}</th>
                            <th scope="col">{{'memory' | i}}</th>
                            <th scope="col">{{'disk read' | i}}</th>
                            <th scope="col">{{'disk write' | i}}</th>
                        </tr></thead>
                        <tbody>
                        {{each runningGuests guest}}
                        <tr data-node="{{guest.node}}" data-guest="{{guest.id}}">
                            <th scope="row">
                                {{if guest.href}}<a href="{{guest.href}}">{{guest.name}}</a>
                                {{else}}{{guest.name}}{{/if}}
                                {{if guest.node}}<div class="small text-muted">{{guest.node}}</div>{{/if}}
                            </th>
                            {{each guest.cells cell}}
                            <td class="cell-num {{cell.tone}}" data-guest-usage="{{cell.key}}">{{cell.text}}</td>
                            {{/each}}
                        </tr>
                        {{/each}}
                        </tbody>
                    </table>
                </div>
                <p class="text-muted small mb-0 px-3 py-2{{if !usageStatus}} d-none{{/if}}" data-guest-usage-status role="status">{{usageStatus}}</p>
                {{else}}
                <div class="dash-card-body">
                    <p class="text-muted small mb-0">{{(guestUsagePartial ? 'statistics unavailable' : 'no running guests') | i}}</p>
                </div>
                {{/if}}
            </article>
            <article id="dashboard-datastore-usage" class="dash-card" aria-labelledby="dashboard-datastore-usage-title">
                <div class="dash-card-head">
                    <div class="dash-card-heading">
                        <h2 id="dashboard-datastore-usage-title" class="dash-card-title"><i class="bi bi-hdd-stack mr-2" aria-hidden="true"></i>{{'datastore usage' | i}}</h2>
                        <p class="dash-card-desc">{{'datastore usage hint' | i}}</p>
                    </div>
                </div>
                <div id="dashboard-datastores" class="dash-card-body">
                    {{if datastores.length === 0}}
                    <p class="text-muted small mb-0">{{'no data' | i}}</p>
                    {{/if}}
                    {{each datastores store}}
                    <div class="mb-3">
                        <div class="d-flex justify-content-between">
                            <span class="font-weight-bold">{{store.name}}</span>
                            <span class="small text-muted">{{store.node}}</span>
                        </div>
                        <div class="progress" style="height:6px">
                            <div class="progress-bar {{store.tone}}" role="progressbar"
                                 style="width:{{store.pct}}%" aria-valuenow="{{store.pct}}"
                                 aria-valuemin="0" aria-valuemax="100"></div>
                        </div>
                        <div class="d-flex justify-content-between small text-muted">
                            <span>{{store.usedText}} / {{store.capacityText}}</span>
                            <span>{{store.pct}}%</span>
                        </div>
                    </div>
                    {{/each}}
                </div>
            </article>
        </div>`;
    }

    template() {
        return this.compile(`
        <div id="index" class="polarstar-page dash-page">
        <div class="card shadow">
            <div class="card-header">
                <div class="d-flex align-items-center flex-wrap">
                    <div class="page-head mr-2">
                        <span class="page-mark tone-sky"><i class="bi bi-speedometer2" aria-hidden="true"></i></span>
                        <span class="page-head-text">
                            <span class="page-head-title">{{'dashboard' | i}}
                                <span class="text-warning ml-2 d-none" data-expiry-warning role="status">
                                    <i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i> <span></span>
                                </span>
                            </span>
                        </span>
                    </div>
                    <div class="col-auto d-flex align-items-center ml-auto">
                        <span id="dashboard-updated" class="text-muted small mr-3">—</span>
                        <button id="dashboard-refresh" type="button" class="btn btn-outline-dark btn-sm">
                            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'refresh' | i}}
                        </button>
                    </div>
                </div>
            </div>
            <div class="card-body">
                <div id="dashboard-body">
                    <section class="dash-kpis">
                        <div class="dash-kpi-skeleton"></div>
                        <div class="dash-kpi-skeleton"></div>
                        <div class="dash-kpi-skeleton"></div>
                        <div class="dash-kpi-skeleton"></div>
                    </section>
                    <div class="dash-panels">
                        <div class="dash-panel-skeleton"></div>
                        <div class="dash-panel-skeleton"></div>
                    </div>
                </div>
            </div>
        </div>
        </div>`);
    }

    destroy() {
        this.trends.stop();
        this.alive = false;
        this.seq += 1;
        window.clearTimeout(this.timer);
    }
}
