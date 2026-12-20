import {I18N} from "../../lib/i18n.js";
import {Alert} from "../../lib/alert.js";

export function dnsFields(prefix) {
    return `
        <div class="form-group">
            <label for="${prefix}-dns">{{'dns servers' | i}}</label>
            <input id="${prefix}-dns" name="dns" type="text" class="form-control form-control-sm"
                   placeholder="8.8.8.8, 1.1.1.1" autocomplete="off">
            <small class="form-text text-muted">{{'dns servers hint' | i}}</small>
        </div>
        <div class="form-group">
            <label for="${prefix}-domain">{{'dns domain' | i}}</label>
            <input id="${prefix}-domain" name="domain" type="text" class="form-control form-control-sm"
                   placeholder="lab.local" autocomplete="off">
            <small class="form-text text-muted">{{'dns domain hint' | i}}</small>
        </div>`;
}

export function readDNS(modal) {
    return {
        dns: String(modal.find("[name=dns]").val() || "").split(/[\s,;]+/).filter(Boolean),
        domain: String(modal.find("[name=domain]").val() || "").trim(),
    };
}

export function openNetworkDNS(page, item) {
    if (!page.writer || !item || item.mode !== "nat" || item.managed || page.isFormBusy("#dns-modal")) {
        return;
    }
    const {name, node} = item;
    const modal = page.formModal("#dns-modal");
    modal.html(page.compile(`
        <div class="modal-dialog modal-dialog-centered" role="document">
            <div class="modal-content">
                <div class="modal-header">
                    <h6 class="modal-title">{{'edit network dns' | i}} · {{name}} ({{node}})</h6>
                    <button type="button" class="close" data-dismiss="modal"
                            aria-label="{{'cancel' | i}}"><span aria-hidden="true">&times;</span></button>
                </div>
                <div class="modal-body">
                    <div data-dns-error class="alert alert-danger d-none py-2" role="alert"></div>
                    ${dnsFields("edit-net")}
                    <div class="alert alert-warning mb-0 py-2">{{'network restart hint' | i}}</div>
                </div>
                <div class="modal-footer">
                    <button name="cancel-btn" type="button" class="btn btn-outline-dark btn-sm"
                            data-dismiss="modal">{{'cancel' | i}}</button>
                    <button name="finish-btn" type="button" class="btn btn-outline-success btn-sm">
                        {{'save' | i}}
                    </button>
                </div>
            </div>
        </div>`, {name, node}));
    modal.find("[name=dns]").val(Array.isArray(item.dns) ? item.dns.join(", ") : "");
    modal.find("[name=domain]").val(item.domain || "");
    page.bindFormDismiss(modal);
    modal.find("[name=finish-btn]").on("click", () => {
        if (page.isFormBusy("#dns-modal")) {
            return;
        }
        page.setFormBusy("#dns-modal", true);
        page.api.updateNetworkDNS(name, node, readDNS(modal), () => {
            if (page.alive) {
                page.setFormBusy("#dns-modal", false);
                page.closeForm("#dns-modal");
                Alert.success(page.api.tasks, I18N.i("network updated"));
                page.refresh();
            }
        }, (err) => {
            if (page.alive) {
                page.setFormBusy("#dns-modal", false);
                modal.find("[data-dns-error]").removeClass("d-none").text(page.reason(err));
            }
        });
    });
    page.openForm("#dns-modal");
}
