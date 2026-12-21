import {I18N} from "../../lib/i18n.js";

// Both dashboards use the same write-only fields. Never bind these to the
// source template, including when cloning it on a different node.
export const templatePasswordFields = `
    <div class="form-group col-12 col-md-6 mb-1">
        <label for="template-console-password">{{'console password' | i}} <small>({{'optional' | i}})</small></label>
        <input id="template-console-password" class="form-control form-control-sm" type="password"
               autocomplete="new-password" aria-describedby="template-password-hint">
    </div>
    <div class="form-group col-12 col-md-6 mb-1">
        <label for="template-console-confirm">{{'repeat new password' | i}}</label>
        <input id="template-console-confirm" class="form-control form-control-sm" type="password"
               autocomplete="new-password" aria-describedby="template-password-hint">
    </div>
    <small id="template-password-hint" class="col-12 form-text text-muted mb-3">{{'template password hint' | i}}</small>`;

export function readTemplatePassword(modal, body) {
    const value = modal.find("#template-console-password").val() || "";
    if (value !== modal.find("#template-console-confirm").val()) return I18N.i("passwords do not match");
    if (!value) return "";
    if (!value.trim() || new TextEncoder().encode(value).length > 72) return I18N.i("invalid console password");
    body.consolePassword = value;
    return "";
}

export function clearTemplatePassword(modal) {
    modal.find("#template-console-password, #template-console-confirm").val("");
}
