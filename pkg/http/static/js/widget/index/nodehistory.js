import {I18N} from "../../lib/i18n.js";
import {bindChartHover, formatRate, lineChart} from "../../lib/linechart.js";
import {formatClock, formatTime} from "../../lib/time.js";
import {escapeHtml} from "../datastore/usagecard.js";

const ranges = {"2h":7200, "8h":28800, "24h":86400, "48h":172800};
const charts = [
    {id:"network", title:"node bandwidth", icon:"arrow-down-up", series:[
        {key:"rx", label:"receive", color:"#14b8a6"}, {key:"tx", label:"transmit", color:"#f59e0b"},
    ]},
    {id:"cpu", title:"cpu usage", icon:"cpu", series:[{key:"cpu", color:"#38a5f6"}]},
    {id:"memory", title:"memory usage", icon:"stack", series:[{key:"memory", color:"#a78bfa"}]},
    {id:"temperature", title:"host temperature", icon:"thermometer", series:[{key:"temp", color:"#ef4444"}]},
    {id:"disk", title:"disk usage", icon:"hdd", series:[{key:"disk", color:"#20b486"}]},
    {id:"io", title:"disk i/o", icon:"hdd-stack", series:[
        {key:"diskRead", label:"disk read", color:"#38a5f6"}, {key:"diskWrite", label:"disk write", color:"#f59e0b"},
    ]},
];
const tr = key => escapeHtml(I18N.i(key));
const percent = value => Number(value.toFixed(1)) + "%";
const celsius = value => Number(value.toFixed(1)) + "°C";
function bandwidth(bytes) {
    let value = bytes * 8;
    const units = ["bit/s", "kbit/s", "Mbit/s", "Gbit/s", "Tbit/s"];
    let unit = 0;
    while (value >= 1000 && unit < units.length - 1) {
        value /= 1000;
        unit++;
    }
    return Number(value.toFixed(value < 10 ? 2 : 1)) + " " + units[unit];
}

function panel({id, title, icon, series}) {
    return `<section data-trend="${id}" aria-labelledby="trend-${id}">
        <div class="trend-heading">
            <h3 id="trend-${id}"><i class="bi bi-${icon} mr-2" aria-hidden="true"></i>${tr(title)}</h3>
            <div class="trend-values">${series.map(s => `<span><i style="background:${s.color}"></i>
                ${s.label ? tr(s.label) : ""} <b data-reading="${s.key}">—</b></span>`).join("")}</div>
        </div>
        <div class="trend-plot"></div>
    </section>`;
}

// Refresh host samples independently of the slower dashboard inventory.
export class NodeHistory {
    constructor(api) {
        this.api = api;
        this.range = "2h";
        this.node = "";
        this.seq = 0;
    }

    stop() {
        clearTimeout(this.timer);
        this.seq++;
    }

    mount(root, nodes) {
        this.stop();
        const choices = nodes.filter(n => !["disabled","legacy","quarantined"].includes(n.state));
        const members = JSON.stringify(choices.map(n => [n.name, n.state]));
        if (members !== this.members) this.history = null;
        this.members = members;
        if (!choices.length) return;
        if (!choices.some(n => n.name === this.node)) this.node = "";
        this.root = root.prop("hidden", false).html(`
            <div class="dash-card-head flex-wrap">
                <div class="dash-card-heading">
                    <h2 class="dash-card-title" id="dashboard-trends-title"><i class="bi bi-graph-up mr-2" aria-hidden="true"></i>${tr("node trends")}</h2>
                    <p class="dash-card-desc mb-0" data-trend-status role="status"></p>
                </div>
                <div class="trend-selectors">
                    <select class="form-control form-control-sm" data-trend-node aria-label="${tr("node")}"></select>
                    <select class="form-control form-control-sm" data-trend-range aria-label="${tr("time range")}"></select>
                </div>
            </div>
            <div class="trend-grid">${charts.map(panel).join("")}</div>`);
        const node = root.find("[data-trend-node]");
        const range = root.find("[data-trend-range]");
        node.append(new Option("ALL", ""));
        for (const n of choices) node.append(new Option(n.name, n.name));
        for (const key of Object.keys(ranges)) range.append(new Option(I18N.i("node range " + key), key));
        node.val(this.node);
        range.val(this.range);
        node.add(range).on("change", () => {
            this.node = node.val();
            this.range = range.val();
            this.history = null;
            this.draw();
            this.refresh();
        });
        this.draw(this.history);
        this.refresh();
    }

    refresh() {
        this.stop();
        const seq = this.seq;
        const schedule = () => {
            this.timer = setTimeout(() => document.hidden ? schedule() : this.refresh(), (this.history?.interval || 10) * 1000);
        };
        const width = Math.min(1000, Math.max(180, Math.floor(this.root.find(".trend-plot").first().width())));
        this.api.dashboardHistory(this.node, this.range, width, data => {
            if (seq !== this.seq) return;
            this.history = data;
            this.draw(data);
            schedule();
        }, error => {
            if (seq !== this.seq) return;
            this.history = null;
            this.draw(null, "node history unavailable");
            if (![401, 403, 404].includes(error.status)) schedule();
        });
    }

    draw(data, message = "loading") {
        const points = data?.points || [];
        const latest = data?.latest;
        const stale = latest && data.end - latest.t > data.interval * 2;
        const status = data ? [I18N.i("node sample interval").replace("{seconds}", data.interval)] : [];
        if (!this.node && data) {
            status.push(I18N.i("nodes") + " " + data.reporting + "/" + data.total);
            if (data.reporting < data.total) status.push(I18N.i("dashboard incomplete"));
        }
        if (!points.length) status.push(I18N.i(data ? "node sampling" : message));
        if (data?.step > data?.interval) status.push(I18N.i("node peak interval").replace("{seconds}", data.step));
        if (latest) status.push(I18N.i("updated") + " " + formatClock(latest.t));
        if (stale) status.push(I18N.i("stale cluster data"));
        this.root.find("[data-trend-status]").text(status.join(" · "));
        for (const chart of charts) {
            const {id, series, title} = chart;
            const root = this.root.find('[data-trend="' + id + '"]');
            const plot = root.find(".trend-plot");
            const temperature = id === "temperature";
            const rate = id === "network" || id === "io";
            const format = temperature ? celsius : id === "io" ? formatRate : rate ? bandwidth : percent;
            const valid = v => (id !== "io" || data?.diskIO) && Number.isFinite(v) && v >= 0 && (rate || temperature || v <= 100);
            const samples = points.filter(p => series.every(s => valid(p[s.key])));
            for (const s of series) {
                const value = latest?.[s.key];
                root.find('[data-reading="' + s.key + '"]').text(!stale && valid(value) ? format(value) : "—");
            }
            if (!data) {
                plot.empty().append($('<div class="line-chart-empty">').text(I18N.i(message === "loading" ? message : "unavailable")));
                continue;
            }
            const width = Math.round(Math.max(320, plot.width()));
            const span = ranges[this.range];
            let divisions = 4;
            if (span >= 86400 && width < 620) divisions = width < 400 ? 1 : 2;
            const opts = {
                width, height: 176, hover:true, leftFormat:format, leftMax:rate || temperature ? 0 : 100,
                leftNice: id === "io" ? "rate" : undefined, pad:{left:rate ? 81 : 46},
                fixedWindow:true, start:data.end - span, end:data.end, xTickStep:span / divisions,
                maxGap:1.5 * data.interval, bucketSeconds:data.step > data.interval ? data.step : 0,
                empty:I18N.i("no data"),
                tip: p => `<div class="line-chart-tip-time">${escapeHtml(formatTime(p.t))}</div>` +
                    series.map(s => `<div class="line-chart-tip-row"><i style="background:${s.color}"></i>
                        <span>${tr(s.label || title)}</span><b>${format(p[s.key])}</b></div>`).join(""),
            };
            plot.html(lineChart(samples, series, opts));
            bindChartHover(plot.find(".line-chart-frame")[0], samples, series, opts);
        }
    }
}
