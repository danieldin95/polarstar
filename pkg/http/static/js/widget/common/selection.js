import {I18N} from "../../lib/i18n.js";
import {Toast} from "../../lib/toast.js";
import {Utils} from "../../lib/utils.js";

// Only eligible rows on the rendered page contribute to the header state.
export function syncSelectAll(header, boxes) {
    const enabled = boxes.filter(":enabled");
    const count = enabled.filter(":checked").length;
    header.prop({
        disabled: enabled.length === 0,
        checked: count > 0 && count === enabled.length,
        indeterminate: count > 0 && count < enabled.length,
    });
}

export function copySelectionButton(label = "copy names") {
    return `<button type="button" class="btn btn-outline-dark btn-sm" data-copy-selection>
        <i class="bi bi-clipboard" aria-hidden="true"></i> ${I18N.i(label)}
    </button>`;
}

export function copySelection(values) {
    const text = Array.from(values).filter(Boolean).join("\n");
    if (!text) return;
    Utils.copyText(text).then(
        () => Toast.show("success", I18N.i("copied")),
        () => Toast.show("warning", I18N.i("copy failed")));
}
