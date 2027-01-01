import {ClusterApi} from "../../api/clusterapi.js";
import {Alert} from "../../lib/alert.js";
import {I18N} from "../../lib/i18n.js";

const USER_EVENTS = [
    ["node.unreachable", "node unreachable alert", "alert-event-user-node-down"],
    ["node.recovered", "node recovered alert", "alert-event-user-node-up"],
    ["node.temperature", "node temperature alert", "alert-event-user-node-temperature"],
    ["deployment.failed", "deployment failed alert", "alert-event-user-deploy-fail"],
    ["deployment.recovered", "deployment recovered alert", "alert-event-user-deploy-up"],
    ["automation.failed", "automation failed alert", "alert-event-user-automation"],
];

// Personal alert email settings live in the manager account menu. A guest can
// edit only their own address and owned-resource events; SMTP remains an
// administrator setting.
export function initUserEmailAlerts() {
    const modal = $("#polarstar-email-alerts-modal");
    if (!modal.length) {
        return;
    }
    const api = new ClusterApi({silent: true});
    const body = modal.find("[data-form]");
    const message = modal.find("[data-message]");
    const save = modal.find("[data-save]");
    const test = modal.find("[data-test]");
    let seq = 0;
    let busy = false;

    body.html(template.compile(`
        <section class="card alert-settings-card">
            <div class="card-header">
                <span class="alert-card-title">
                    <svg width="16" height="16" aria-hidden="true" focusable="false"><use href="#mail-alert-icon"/></svg>
                    <span>{{'personal alert settings' | i}}</span>
                </span>
            </div>
            <div class="card-body">
                <p id="polarstar-email-alerts-desc" class="small text-muted mb-3">{{'personal alert description' | i}}</p>
                <div class="form-group">
                    <label for="polarstar-alert-email">{{'alert email address' | i}}</label>
                    <input id="polarstar-alert-email" type="email" class="form-control form-control-sm"
                           autocomplete="email" placeholder="you@example.com">
                    <small class="form-text text-muted">{{'alert email hint' | i}}</small>
                </div>
                <div class="form-group mb-3">
                    <label class="alert-check alert-switch">
                        <input id="polarstar-alert-enabled" type="checkbox" role="switch">
                        <span class="alert-switch-control" aria-hidden="true"></span>
                        <span>{{'enabled' | i}}</span>
                    </label>
                </div>
                <fieldset class="form-group mb-3">
                    <legend class="col-form-label">{{'alert events' | i}}</legend>
                    ${USER_EVENTS.map(([value, label, id]) => `
                    <div class="mb-2"><label class="alert-check alert-checkbox">
                        <input id="${id}" type="checkbox" value="${value}" data-user-alert-event>
                        <span>{{'${label}' | i}}</span>
                    </label></div>`).join("")}
                </fieldset>
                <p class="small text-muted mb-0"><i class="bi bi-server mr-1" aria-hidden="true"></i>{{'personal alert smtp hint' | i}}</p>
            </div>
        </section>`, {}));

    const setMessage = (text = "", kind = "danger") => {
        message.attr("class", `alert alert-${kind} py-2 ${text ? "" : "d-none"}`).text(text);
    };
    const setBusy = (value) => {
        busy = value;
        save.prop("disabled", value);
        test.prop("disabled", value);
    };
    const selectedEvents = () => {
        const values = [];
        modal.find("[data-user-alert-event]:checked").each(function () {
            values.push(String($(this).val()));
        });
        return values;
    };
    const read = () => ({
        email: String(modal.find("#polarstar-alert-email").val() || "").trim(),
        enabled: modal.find("#polarstar-alert-enabled").prop("checked") === true,
        events: selectedEvents(),
    });
    const fill = (settings) => {
        settings = settings || {};
        modal.find("#polarstar-alert-email").val(settings.email || "");
        modal.find("#polarstar-alert-enabled").prop("checked", settings.enabled === true);
        const selected = new Set(Array.isArray(settings.events) ? settings.events : []);
        modal.find("[data-user-alert-event]").each(function () {
            $(this).prop("checked", selected.has($(this).val()));
        });
    };
    const load = () => {
        if (busy) {
            return;
        }
        const request = ++seq;
        setMessage(I18N.i("loading"), "info");
        setBusy(true);
        api.alertSubscription((settings) => {
            if (request !== seq) {
                return;
            }
            fill(settings);
            setBusy(false);
            setMessage();
        }, (err) => {
            if (request !== seq) {
                return;
            }
            setBusy(false);
            setMessage(ClusterApi.reason(err));
        });
    };
    const persist = (testAfter) => {
        if (busy) {
            return;
        }
        const input = read();
        if (input.enabled && (!input.email || input.events.length === 0)) {
            setMessage(I18N.i("personal alert settings incomplete"));
            return;
        }
        setBusy(true);
        setMessage(I18N.i(testAfter ? "saving and testing email" : "saving"), "info");
        api.updateAlertSubscription(input, (settings) => {
            fill(settings);
            if (!testAfter) {
                setBusy(false);
                setMessage(I18N.i("personal alert settings saved"), "success");
                Alert.success("tasks", I18N.i("personal alert settings saved"));
                modal.modal("hide");
                return;
            }
            api.testAlertSubscription(() => {
                setBusy(false);
                setMessage(I18N.i("test email sent"), "success");
                Alert.success("tasks", I18N.i("test email sent"));
            }, (err) => {
                setBusy(false);
                setMessage(ClusterApi.reason(err));
            });
        }, (err) => {
            setBusy(false);
            setMessage(ClusterApi.reason(err));
        });
    };

    $("#polarstar-email-alerts").on("click", () => modal.modal("show"));
    save.on("click", () => persist(false));
    test.on("click", () => persist(true));
    modal.on("show.bs.modal", load).on("hidden.bs.modal", () => {
        seq++;
        busy = false;
        save.prop("disabled", false);
        test.prop("disabled", false);
        setMessage();
        $("#polarstar-user").trigger("focus");
    });
}
