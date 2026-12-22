import {afterModalHidden} from "../../lib/modal.js";
import {I18N} from "../../lib/i18n.js";
import {ConfirmActionWid} from "../common/confirmaction.js";

// A force decision belongs to one network, even when deleting a selection.
// The server never offers it for other conflicts such as active environments.
export function removeNetwork(confirm, node, send, done, fail) {
    const previous = $(confirm);
    send(false, done, (err) => {
        const conflict = err.responseJSON && err.responseJSON.error;
        if (err.status !== 409 || !conflict || conflict.code !== "network_in_use" ||
            conflict.forceAllowed !== true || !previous[0]?.isConnected) {
            fail(err);
            return;
        }
        const open = () => {
            const id = "network-force-modal";
            const modal = $('<div class="modal" role="dialog" tabindex="-1">').attr("id", id);
            previous.after(modal);
            const name = [node, conflict.network].filter(Boolean).join(" / ");
            const dialog = new ConfirmActionWid({id: "#" + id, action: "remove", name});
            const body = modal.find(".modal-body");
            $("<p>").addClass("text-danger").text(I18N.i("network template warning")).appendTo(body);
            if (Array.isArray(conflict.templates)) {
                $("<p>").addClass("text-break").text(conflict.templates.join(", ")).appendTo(body);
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

export function removeClusterNetwork(page, name, node, done, fail, version) {
    removeNetwork(page.id("#confirm-modal"), node,
        (force, ok, error) => page.api.deleteNetwork(name, node, ok, error, force, version), done, fail);
}
