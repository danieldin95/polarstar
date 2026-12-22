import {ConfirmActionWid} from "../common/confirmaction.js";
import {removeWithConfirmation} from "../common/forceremoval.js";
import {Alert} from "../../lib/alert.js";
import {I18N} from "../../lib/i18n.js";

export function removeVolume(confirm, path, send, done, fail) {
    removeWithConfirmation(confirm, {
        id: "volume-force-modal",
        code: "volume_image_referenced",
        warning: "volume image warning",
        name: () => path,
    }, send, done, fail);
}

export function confirmVolumeRemoval(id, api) {
    const names = Array.from(api.uuids);
    const dialog = new ConfirmActionWid({id, action: "remove", name: names.join(", ")});
    $("<p>").addClass("text-danger").text(I18N.i("delete volume warning")).appendTo(dialog.view.find(".modal-body"));
    const next = () => {
        if (!names.length || !$(id)[0]?.isConnected) return;
        const name = names.shift();
        removeVolume(id, [api.directory, name].filter(Boolean).join("/"),
            (force, ok, fail) => api.deleteVolume(name, force, ok, fail),
            (resp) => {
                Alert.success(api.tasks, `remove ${name} ${resp.message}`);
                next();
            }, (err) => {
                Alert.danger(api.tasks, `${name}: ${err.responseJSON?.error?.message || err.responseText}`);
                next();
            });
    };
    dialog.onsubmit(next);
}
