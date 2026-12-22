import {I18N} from "../../lib/i18n.js";

// The bridge for "private" varies by node. Never infer it from the bridge
// name or silently attach a new interface to a different network.
export function selectPrivateNetwork(select) {
    const matches = select.find("option").filter((_, option) => option.dataset.network === "private");
    if (matches.length === 1) {
        matches.prop("selected", true);
    } else {
        select.prepend(new window.Option(I18N.i("choose virtual network"), "")).val("");
    }
}
