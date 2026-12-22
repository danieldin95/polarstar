import {removeWithConfirmation} from "../common/forceremoval.js";

export function removeNetwork(confirm, node, send, done, fail) {
    removeWithConfirmation(confirm, {
        id: "network-force-modal",
        code: "network_in_use",
        warning: "network template warning",
        name: conflict => [node, conflict.network].filter(Boolean).join(" / "),
        details: conflict => Array.isArray(conflict.templates) && conflict.templates.join(", "),
    }, send, done, fail);
}

export function removeClusterNetwork(page, name, node, done, fail, version) {
    removeNetwork(page.id("#confirm-modal"), node,
        (force, ok, error) => page.api.deleteNetwork(name, node, ok, error, force, version), done, fail);
}
