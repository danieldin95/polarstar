import {ClusterGuestFactsApi} from "../../api/clusterapi.js";
import {CheckboxWid} from "../../lib/checkbox.js";
import {I18N} from "../../lib/i18n.js";

const safeName = value => value.replace(/[^a-zA-Z0-9_.-]/g, "_");
const sources = ["console", "bootstrap", "ai-report"];

// Use the same permission checks as the three tabs of the member log dialog.
function readLog(page, member, source) {
    return new Promise((resolve, reject) => {
        if (source === "bootstrap") {
            page.api.environmentDeploymentLog(page.environment, page.name, member.name,
                resp => resolve({text: resp.log, truncated: resp.truncated}), reject);
            return;
        }
        if (!member.node) return reject();
        const api = new ClusterGuestFactsApi(member.node);
        api.log(member.instance, source, 4 * 1024 * 1024, (text, _, xhr) =>
            resolve({text, truncated: xhr.getResponseHeader("X-LightStar-Truncated") === "true"}), reject);
    });
}

export class DeploymentActions {
    constructor(page) {
        this.page = page;
        this.selected = new Set();
        this.results = new Map();
        this.query = "";
        this.busy = false;
        this.message = "";
    }

    bind(view) {
        const root = $(this.page.id("#env-body"));
        this.search = root.find("#deployment-search").val(this.query);
        const rows = root.find("#deployment-instances tbody tr");
        const empty = root.find("[data-member-empty]");
        const reset = empty.find("[data-clear-search]");
        const terms = view.members.map(m => [m.name, m.instanceText, m.instance, m.labelsText, m.ip, m.node,
            m.state, m.stateLabel, m.networksText, m.template, m.image].join(" ").toLowerCase());
        const filter = () => {
            this.query = this.search.val() || "";
            const needle = this.query.trim().toLowerCase();
            rows.each((i, row) => {
                const hidden = !terms[i].includes(needle);
                $(row).toggleClass("d-none", hidden);
                if (hidden) $(row).find("[data-log-select]").prop("checked", false);
            });
            empty.toggleClass("d-none", rows.not(".d-none").length > 0);
            reset.toggleClass("d-none", !needle);
            this.rows.first().trigger("change");
        };
        this.rows = root.find("[data-log-select]");
        this.search.on("input", filter);
        reset.on("click", () => this.search.val("").trigger("input").trigger("focus"));
        if (!view.canSelectMembers) {
            this.selected.clear();
            this.results.clear();
            filter();
            return;
        }
        this.bar = root.find("[data-log-batch]");
        this.power = this.bar.find("[data-member-power]");
        this.expired = view.expiryState === "expired";
        this.button = this.bar.find("[data-download-logs]");
        this.clear = this.bar.find("[data-log-clear]");
        this.all = root.find("[data-log-all]");
        // Provisioning polls replace the table. Restore by node and UUID, never row number.
        const previous = this.selected;
        let restoring = true;
        new CheckboxWid({
            one: this.rows, all: this.all,
            change: ({store}) => {
                this.selected = new Set(store);
                if (restoring) return;
                this.results.clear();
                this.message = "";
                this.render();
            },
        });
        this.rows.filter((_, row) => previous.has(row.getAttribute("data"))).prop("checked", true);
        filter();
        restoring = false;
        this.render();
        this.clear.on("click", () => {
            this.all.prop("checked", false).trigger("change").trigger("focus");
        });
        const selected = () => view.members.filter(m => this.selected.has(m.instanceHref));
        this.button.on("click", () => this.download(selected()));
        this.power.on("click", event => {
            const action = event.currentTarget.dataset.memberPower;
            const members = selected();
            if (this.busy || !members.length) return;
            this.page.confirm({
                title: {start: "start instance", shutdown: "shutdown guest", reboot: "reboot"}[action],
                prompt: "power " + action + " prompt",
                name: members.map(m => `${m.instanceText} (${m.node})`).join(", "),
                hint: "power " + action + " hint",
            }, () => {
                if (this.page.view === view && !this.busy) this.runPower(action, members, view.version);
            });
        });
    }

    render() {
        this.bar.toggleClass("d-none", !this.selected.size);
        this.rows.add(this.search).add(this.clear).prop("disabled", this.busy);
        this.all.prop("disabled", this.busy || !this.rows.filter((_, el) => !el.closest("tr").classList.contains("d-none")).length);
        this.button.add(this.power).prop("disabled", this.busy || !this.selected.size);
        if (this.expired) {
            this.power.not('[data-member-power="shutdown"]').prop("disabled", true)
                .attr("title", I18N.i("power expired"));
        }
        this.rows.each((_, row) => {
            const result = this.results.get(row.getAttribute("data"));
            const cell = $(row).closest("tr").find("[data-power-result]");
            cell.text(result?.text || "").toggleClass("text-danger", !!result?.failed);
        });
        this.bar.find("[data-log-count]").text(I18N.i("selected count").replace("{count}", this.selected.size));
        this.bar.find("[data-log-summary]").text(this.message);
    }

    runPower(action, members, version) {
        this.busy = true;
        this.message = I18N.i("power pending");
        this.results.clear();
        this.render();
        const page = this.page;
        const targets = members.map(({node, instance}) => ({node, instance}));
        const finish = message => {
            this.busy = false;
            this.message = message;
            if (page.alive) this.render();
        };
        page.api.deploymentPower(page.environment, page.name, action, targets, resp => {
            let submitted = 0, skipped = 0;
            for (const member of members) {
                const item = resp.items.find(i => i.node === member.node && i.instance === member.instance);
                const status = item?.status || "failed";
                if (status === "submitted") submitted++;
                if (status === "skipped") skipped++;
                const failed = status !== "submitted" && status !== "skipped";
                const label = status === "submitted" ? "power " + action + " submitted" : "power " + status;
                const text = [I18N.i(label), item?.state && I18N.i(item.state)].filter(Boolean).join(" · ");
                this.results.set(member.instanceHref, {text, failed});
            }
            finish(I18N.i("power summary").replace("{ok}", submitted).replace("{skipped}", skipped)
                .replace("{failed}", members.length - submitted - skipped));
            if (submitted) document.dispatchEvent(new Event("polarstar:stats"));
        }, err => finish(page.reason(err)), version);
    }

    async download(members) {
        if (this.busy || !members.length) return;
        this.busy = true;
        this.results.clear();
        this.message = I18N.i("waiting for the download task");
        this.render();
        const notes = [];
        let count = 0;
        let failed = false;
        // Feed one instance at a time to the ZIP writer, including partial successes.
        const page = this.page;
        async function* files() {
            for (const [index, member] of members.entries()) {
                if (!page.alive) return;
                const folder = (index + 1) + "-" + safeName(member.instanceText || member.name);
                const results = await Promise.allSettled(sources.map(source => readLog(page, member, source)));
                for (const [i, result] of results.entries()) {
                    const name = folder + "/" + (sources[i] === "ai-report" ? "ai-report.md" : sources[i] + ".log");
                    if (result.status === "rejected") {
                        failed = true;
                        notes.push(name + ": " + I18N.i(sources[i] + " log unavailable"));
                    } else if (!result.value.text) {
                        notes.push(name + ": " + I18N.i("log empty"));
                    } else {
                        if (result.value.truncated) notes.push(name + ": " + I18N.i("log truncated"));
                        count++;
                        yield {name, input: result.value.text};
                    }
                }
            }
            if (notes.length) yield {name: "notes.txt", input: notes.join("\n") + "\n"};
        }
        try {
            const {downloadZip} = await import("../../../asset/client-zip-2.6.0/index.js");
            // Older browsers can still store the files in a ZIP without DEFLATE.
            let compress = false;
            try {
                new CompressionStream("deflate-raw");
                compress = true;
            } catch { /* unsupported format */ }
            const blob = await downloadZip(files(), {compress}).blob();
            if (!page.alive) return;
            if (!count) {
                this.message = I18N.i(failed ? "download failed" : "no logs");
                return;
            }
            const link = document.createElement("a");
            link.href = URL.createObjectURL(blob);
            link.download = safeName(page.name) + "-logs.zip";
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 60000);
            this.message = notes.length ? I18N.i("partial log download") : "";
        } catch {
            this.message = I18N.i("download failed");
        } finally {
            this.busy = false;
            if (page.alive) this.render();
        }
    }
}
