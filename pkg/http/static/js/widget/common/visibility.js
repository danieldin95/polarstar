import {I18N} from "../../lib/i18n.js";
import {Permission} from "../../lib/permission.js";

export function visibilityText(item) {
    if (item.viaParameters) return I18N.i("shared via parameters");
    if (item.public) return I18N.i("public");
    if (item.sharedTo) return I18N.i("shared to") + " · " + item.sharedTo;
    return I18N.i("private");
}

// A resource scope on a token does not grant writes to a shared row.
export function sharedReadOnly(item) {
    return (item?.viaParameters || !!item?.sharedTo) && !Permission.has("admin") &&
        item.owner !== $("hyper").attr("user");
}

let accounts;
export function accountNames(done) {
    if (!Permission.has("admin")) return;
    if (!accounts) {
        accounts = $.ajax({url: "/api/user", dataType: "json", cache: false});
        accounts.fail(() => { accounts = null; });
    }
    accounts.done(resp => done((resp?.items || []).map(item => item.name).filter(Boolean).sort()));
}

// Only administrators can enumerate accounts. Other owners can enter one
// exact account name. The API verifies membership in both cases.
export function mountShareField(host, id, owner, initial = "", hintKey = "share read only hint") {
    const field = $('<div class="form-group mt-2 mb-2" data-share-field>');
    const label = $("<label>").attr("for", id).text(I18N.i("shared to"));
    const input = $('<input type="text" autocomplete="off" maxlength="64">')
        .attr("placeholder", I18N.i("share account placeholder")).val(initial);
    const hint = $('<small class="form-text text-muted">').attr("id", id + "-hint")
        .text(I18N.i(hintKey));
    const attrs = {id, "aria-describedby": id + "-hint", "class": "form-control form-control-sm"};
    host.empty().append(field.append(label, input.attr(attrs), hint));
    accountNames(names => {
        const select = $("<select>").attr(attrs).append(new Option(I18N.i("share nobody"), ""));
        const current = String(input.val() || "").trim();
        if (current && !names.includes(current)) names.push(current);
        for (const name of names) {
            if (name !== owner) select.append(new Option(name, name));
        }
        select.val(current);
        input.replaceWith(select);
    });
}

export function bindVisibility(root, prefix, shareHint) {
    const owner = String($("hyper").attr("user") || "");
    const field = root.find("#" + prefix + "-share");
    mountShareField(field, prefix + "-shared-to", owner, "", shareHint);
    root.find("#" + prefix + "-visibility").on("change", event => {
        const isPublic = event.target.value === "public";
        root.find("#" + prefix + "-visibility-hint").prop("hidden", !isPublic);
        field.prop("hidden", isPublic);
        if (isPublic) field.find("input,select").val("");
    });
}

export function readVisibility(root, prefix) {
    const isPublic = root.find("#" + prefix + "-visibility").val() === "public";
    const sharedTo = isPublic ? "" : String(root.find("#" + prefix + "-shared-to").val() || "").trim();
    return sharedTo ? {public: false, sharedTo} : {public: isPublic};
}
