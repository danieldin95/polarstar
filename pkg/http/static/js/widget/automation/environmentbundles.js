import {Widget} from "../widget.js";
import {ClusterBundleApi, ClusterGuestFactsApi} from "../../api/clusterapi.js";
import {GuestFactsApi, BundleApi} from "../../api/automationapi.js";
import {I18N} from "../../lib/i18n.js";
import {hideModal} from "../../lib/modal.js";
import {Permission} from "../../lib/permission.js";
import {formatShortTime} from "../../lib/time.js";
import {bundleDetailHTML, diagnosticsDialog} from "../instance/diagnostics.js";

// Each manifest and its downloads belong to the node that captured it. Keep
// results with their member even when two nodes return the same bundle ID.
export class EnvironmentBundlesWid extends Widget {
    constructor({id, name, members, writable}) {
        super({id});
        this.modal = $(id);
        this.view = $(diagnosticsDialog(this.template(members, writable)));
        this.modal.empty().append(this.view);
        this.view.find("[data-diag-title]").attr("id", "env-bundles-title")
            .text(`${I18N.i("evidence bundles")} · ${name}`);
        this.status = this.view.find("[data-diag-status]");
        this.detail = this.view.find("[data-bundle-detail]");
        this.all = this.view.find("[data-bundle-all]");
        this.targets = this.view.find("[data-bundle-target]");
        const rows = this.view.find("[data-bundle-member]");
        this.rows = members.map((member, index) => {
            const row = rows.eq(index);
            const target = {
                member, row, bundles: [],
                api: member.node === "localhost" ? new GuestFactsApi() : new ClusterGuestFactsApi(member.node),
                checked: row.find("[data-bundle-target]"),
                state: row.find("[data-bundle-state]"),
                history: row.find("[data-bundle-history]"),
            };
            row.find("[data-bundle-open]").on("click", () => this.open(target));
            target.history.on("change", () => this.open(target));
            return target;
        });
        this.all.on("change", () => {
            this.targets.prop("checked", this.all.prop("checked"));
            this.updateSelection();
        });
        this.targets.on("change", () => this.updateSelection());
        this.view.find("[data-bundle-capture]").on("click", () => this.capture());
        this.view.find("[data-diag-refresh]").on("click", () => this.load());
        this.view.find("[data-diag-close]").on("click", () => hideModal(this.modal));
    }

    template(members, writable) {
        return this.compile(`
        {{if writable}}
        <div class="diag-toolbar">
            <input type="text" class="form-control form-control-sm" data-bundle-reason
                   aria-label="{{'bundle reason' | i}}" placeholder="{{'bundle reason' | i}}" maxlength="200">
            <button type="button" class="btn btn-outline-info btn-sm" data-bundle-capture disabled>
                <i class="bi bi-camera" aria-hidden="true"></i>{{'capture evidence' | i}}
            </button>
            <span class="small text-muted" data-bundle-count></span>
        </div>
        <p class="small text-muted">{{'environment capture hint' | i}}</p>
        {{/if}}
        <div class="table-responsive">
            <table class="table table-sm table-striped diag-table">
                <thead><tr>
                    {{if writable}}<th><input type="checkbox" data-bundle-all aria-label="{{'select all rows' | i}}"></th>{{/if}}
                    <th>{{'instance' | i}}</th><th>{{'node' | i}}</th>
                    <th>{{'status' | i}}</th><th>{{'evidence bundles' | i}}</th>
                </tr></thead>
                <tbody>
                {{each members member}}
                <tr data-bundle-member="{{member.name}}">
                    {{if writable}}
                    <td><input type="checkbox" data-bundle-target checked aria-label="{{member.instanceText}}"></td>
                    {{/if}}
                    <td title="{{member.instance}}">{{member.instanceText}}
                        <div class="small text-muted">{{member.name}}</div>
                    </td>
                    <td>{{member.node}}</td>
                    <td class="small text-break" data-bundle-state></td>
                    <td>
                        <div class="input-group input-group-sm">
                            <select class="form-control" data-bundle-history aria-label="{{'bundle' | i}} · {{member.instanceText}}"></select>
                            <div class="input-group-append">
                                <button type="button" class="btn btn-outline-info" data-bundle-open disabled>{{'open' | i}}</button>
                            </div>
                        </div>
                    </td>
                </tr>
                {{/each}}
                </tbody>
            </table>
        </div>
        <div data-bundle-detail></div>`, {members, writable});
    }

    show(trigger) {
        this.modal.one("hidden.bs.modal", () => {
            if (trigger.isConnected) trigger.focus();
        });
        this.modal.modal("show");
        this.load();
    }

    updateSelection() {
        const count = this.targets.filter(":checked").length;
        this.all.prop("checked", count === this.targets.length)
            .prop("indeterminate", count > 0 && count < this.targets.length);
        this.view.find("[data-bundle-count]").text(I18N.i("selected count").replace("{count}", count));
        this.view.find("[data-bundle-capture]").prop("disabled", this.busy || !count);
    }

    setBusy(busy) {
        this.busy = busy;
        this.view.find("[data-bundle-target], [data-bundle-all], [data-bundle-reason], [data-diag-refresh]")
            .prop("disabled", busy);
        this.updateSelection();
    }

    history(target, bundles) {
        target.bundles = bundles;
        target.history.empty();
        for (const bundle of bundles) {
            target.history.append(new Option(`${formatShortTime(bundle.createdAt)} · ${bundle.id}`, bundle.id));
        }
        target.history.prop("disabled", !bundles.length);
        target.row.find("[data-bundle-open]").prop("disabled", !bundles.length);
    }

    open(target) {
        const bundle = target.bundles[target.history.prop("selectedIndex")];
        if (!bundle) return;
        // The proxy authorizes /bundle/{id}/entries for admin and owner
        // sessions. Resource tokens can inspect the instance manifest only.
        let api = null;
        if (Permission.has("admin") || Permission.isManagerGuestSession()) {
            api = target.member.node === "localhost" ? new BundleApi() : new ClusterBundleApi(target.member.node);
        }
        this.detail.html(bundleDetailHTML(bundle, api));
        this.detail.prepend($("<strong>").text(`${target.member.instanceText} · ${target.member.node}`));
        this.detail[0].scrollIntoView({block: "nearest"});
    }

    load() {
        if (this.busy) return;
        this.setBusy(true);
        this.detail.empty();
        this.status.text("");
        let pending = this.rows.length;
        const finish = () => {
            pending--;
            if (pending === 0) this.setBusy(false);
        };
        for (const target of this.rows) {
            this.history(target, []);
            target.state.removeClass("text-success text-danger").text(I18N.i("loading"));
            target.api.bundles(target.member.instance, (resp) => {
                const bundles = Array.isArray(resp?.items) ? resp.items : [];
                this.history(target, bundles);
                target.state.text(bundles.length ? formatShortTime(bundles[0].createdAt) : I18N.i("no bundles"));
                finish();
            }, (_, reason) => {
                target.state.addClass("text-danger").text(`${I18N.i("load bundles failed")}: ${reason}`);
                finish();
            });
        }
    }

    capture() {
        const targets = this.rows.filter((target) => target.checked.prop("checked"));
        if (this.busy || !targets.length) return;
        const reason = this.view.find("[data-bundle-reason]").val().trim();
        this.setBusy(true);
        this.detail.empty();
        this.status.text(I18N.i("capturing"));
        let ok = 0, failed = 0;
        const finish = () => {
            if (ok + failed !== targets.length) return;
            this.status.text(I18N.i("batch result").replace("{ok}", ok).replace("{failed}", failed));
            if (!failed) this.view.find("[data-bundle-reason]").val("");
            this.setBusy(false);
        };
        for (const target of targets) {
            target.state.removeClass("text-danger text-success").text(I18N.i("capturing"));
            const fail = (_, message) => {
                target.state.addClass("text-danger").text([I18N.i("capture failed"), message].filter(Boolean).join(": "));
                failed++;
                finish();
            };
            target.api.capture(target.member.instance, reason, (bundle) => {
                if (!bundle?.id) {
                    fail();
                    return;
                }
                this.history(target, [bundle, ...target.bundles]);
                target.state.addClass("text-success").text(I18N.i("bundle captured"));
                target.checked.prop("checked", false);
                ok++;
                finish();
            }, fail);
        }
    }
}
