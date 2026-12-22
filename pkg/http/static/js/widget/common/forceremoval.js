import {afterModalHidden} from "../../lib/modal.js";
import {I18N} from "../../lib/i18n.js";
import {ConfirmActionWid} from "./confirmaction.js";

// Only the server can offer a retry, and consent applies to this item alone.
export function removeWithConfirmation(confirm, {id, code, warning, name, details}, send, done, fail) {
    const previous = $(confirm);
    send(false, done, (err) => {
        const conflict = err.responseJSON && err.responseJSON.error;
        if (err.status !== 409 || !conflict || conflict.code !== code ||
            conflict.forceAllowed !== true || !previous[0]?.isConnected) {
            fail(err);
            return;
        }
        const open = () => {
            const modal = $('<div class="modal" role="dialog" tabindex="-1">').attr("id", id);
            previous.after(modal);
            const dialog = new ConfirmActionWid({id: "#" + id, action: "remove", name: name(conflict)});
            const body = modal.find(".modal-body");
            $("<p>").addClass("text-danger").text(I18N.i(warning)).appendTo(body);
            const extra = details?.(conflict);
            if (extra) {
                $("<p>").addClass("text-break").text(extra).appendTo(body);
            }
            const label = $("<label>").addClass("mb-0").appendTo(body);
            const check = $('<input type="checkbox" class="mr-2">').appendTo(label);
            label.append(document.createTextNode(I18N.i("force remove")));
            const submit = modal.find("[name=finish-btn]").text(I18N.i("force remove")).prop("disabled", true);
            check.on("change", () => submit.prop("disabled", !check.prop("checked")));
            let force = false;
            dialog.onsubmit(() => {
                force = check.prop("checked");
                return force;
            });
            modal.one("hidden.bs.modal", () => {
                modal.remove();
                if (force) {
                    send(true, done, fail);
                } else {
                    fail(err);
                }
            });
            modal.modal("show");
        };
        afterModalHidden(previous, open);
    });
}
