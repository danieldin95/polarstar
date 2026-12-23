import {ClusterApi} from "../../api/clusterapi.js";
import {I18N} from "../../lib/i18n.js";

const resources = [
    ["vcpus", "vcpus", 1, "vcpu", "bi-cpu"],
    ["memoryGiB", "memoryKiB", 1024 ** 2, "memory gib", "bi-stack"],
    ["diskGiB", "diskBytes", 1024 ** 3, "quota disk gib", "bi-hdd"],
];

// The server keeps native units so rounding cannot change a limit check.
export function quotaRows(quota, usage) {
    return resources.map(([field, source, unit, label, icon]) => {
        const limit = quota?.[field] || 0;
        const used = Number.isFinite(usage?.[source]) ? usage[source] / unit : null;
        const display = used == null ? (usage === undefined ? "…" : "—")
            : used > 0 && used < 0.01 ? "<0.01" : String(+used.toFixed(2));
        return {
            label: I18N.i(label), icon,
            used: display,
            limit: limit || I18N.i("quota unlimited"),
            full: limit > 0 && used >= limit,
            percent: limit && used != null ? Math.min(100, used / limit * 100) : null,
        };
    });
}

export function initMyQuota() {
    const modal = $("#polarstar-quota");
    const api = new ClusterApi({silent: true});
    const body = modal.find(".modal-body");
    const refresh = modal.find("[data-refresh]");
    let seq = 0;
    const load = () => {
        const request = ++seq;
        refresh.prop("disabled", true);
        body.text(I18N.i("loading"));
        api.myQuota(view => {
            if (request !== seq) return;
            refresh.prop("disabled", false);
            body.html(template.compile(`
                {{if !available}}<p class="text-muted" role="status">{{'quota unavailable' | i}}</p>{{/if}}
                <div class="d-flex justify-content-between text-muted small mb-2">
                    <span>{{'resources' | i}}</span><span>{{'quota used limit' | i}}</span>
                </div>
                {{each rows row}}
                <div class="mb-3">
                    <div class="d-flex justify-content-between">
                        <span><i class="bi {{row.icon}} mr-2" aria-hidden="true"></i>{{row.label}}</span>
                        <strong {{if row.full}}class="text-danger"{{/if}}>{{row.used}} / {{row.limit}}</strong>
                    </div>
                    {{if row.percent != null}}
                    <progress class="w-100" aria-hidden="true" value="{{row.percent}}" max="100"></progress>
                    {{/if}}
                </div>
                {{/each}}
                <p class="text-muted small mb-0">{{'quota usage hint' | i}}</p>
            `)({rows: quotaRows(view.quota, view.usage), available: !!view.usage}));
        }, err => {
            if (request !== seq) return;
            refresh.prop("disabled", false);
            body.text(ClusterApi.reason(err));
        });
    };
    $("#polarstar-my-quota").on("click", () => modal.modal("show"));
    refresh.on("click", load);
    modal.on("show.bs.modal", load).on("hidden.bs.modal", () => {
        seq++;
        body.empty();
        $("#polarstar-user").trigger("focus");
    });
}
