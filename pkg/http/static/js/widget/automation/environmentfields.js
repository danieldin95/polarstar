import {I18N} from "../../lib/i18n.js";

export function visibilitySelect(id) {
    return `<select id="${id}" class="form-control form-control-sm" aria-describedby="${id}-hint">
        <option value="private" selected title="{{'environment private hint' | i}}">{{'private' | i}}</option>
        <option value="public">{{'public' | i}}</option>
    </select>`;
}

const nodeOrder = new Intl.Collator(undefined, {numeric: true});

// Count distinct catalog nodes, never rows. Do not infer cluster size from
// the resources returned: some nodes may have no entries for this account.
function groupResources(response, identity, placementNodes) {
    const {items, metadata} = response || {};
    const groups = new Map();
    for (const item of items || []) {
        if (!item?.name) continue;
        const id = identity(item);
        if (!id) continue;
        if (!groups.has(id)) groups.set(id, {nodes: new Set(), items: []});
        const group = groups.get(id);
        if (item.node) group.nodes.add(String(item.node));
        group.items.push(item);
    }
    const total = new Set(metadata?.nodes?.map(n => n.node) || placementNodes || []);
    const partial = !!(metadata?.partial || metadata?.stale);
    return Array.from(groups, ([name, group]) => {
        const nodes = [...group.nodes].sort(nodeOrder.compare);
        const all = !partial && total.size === nodes.length && nodes.every(n => total.has(n));
        const summary = nodes.length <= 2 ? nodes.join(", ") : all ? I18N.i("resource all nodes")
            : I18N.i("resource node count").replace("{count}", nodes.length);
        return {name, nodes, items: group.items, partial, summary};
    });
}

export function environmentSources(response, kind, placementNodes) {
    const prefix = kind === "image" ? "image:" : "";
    return groupResources(response, item => prefix + item.name, placementNodes).map(group => {
        const {name, nodes, items, summary, partial} = group;
        const arch = [...new Set(items.map(item => item.arch).filter(Boolean))].sort().join(" / ");
        const label = [items[0].name, arch, summary].filter(Boolean).join(" · ");
        return {name, resource: items[0].name, label, nodes, partial};
    });
}

// A deploy key is referenced by name. Login keys are copied as public text,
// so their node list describes their origin, not a placement constraint.
export function environmentKeys(response, placementNodes) {
    const groups = identity => groupResources(response, identity, placementNodes);
    const projectKeys = groups(item => item.type === "ssh_deploy_key" && item.name)
        .map(({name, summary, nodes, partial}) => ({
            name, label: [name, summary].filter(Boolean).join(" · "), nodes, partial,
        }));
    projectKeys.sort((a, b) => a.name.localeCompare(b.name));
    const savedKeys = groups(item => item.type === "ssh_public_key" && item.publicKey)
        .map(({name: publicKey, items, nodes, partial, summary}) => {
            const aliases = [...new Set(items.map(item => item.name))].sort();
            const name = [aliases.join(" / "), summary].filter(Boolean).join(" · ");
            return {name, publicKey, fingerprint: items[0].fingerprint, type: "ssh_public_key", nodes, partial};
        });
    // Different public keys can share both a name and a node count.
    const counts = new Map();
    for (const key of savedKeys) counts.set(key.name, (counts.get(key.name) || 0) + 1);
    for (const key of savedKeys) {
        if (counts.get(key.name) > 1) key.name += " · " + (key.fingerprint || key.nodes[0]);
    }
    savedKeys.sort((a, b) => a.name.localeCompare(b.name));
    return {projectKeys, savedKeys};
}

// The select retains the original API value. Keep the potentially long list
// outside the native popup and insert catalog text only via textContent.
export function bindResourceNodes(select, entries, placement, anchor = select) {
    const lookup = new Map(entries.map(entry => [entry.name, entry]));
    const info = $('<div class="env-resource-nodes small mt-1" hidden>');
    anchor.next(".env-resource-nodes").remove();
    anchor.after(info);
    const update = () => {
        const entry = select.is("[data-saved-ssh-key]") ? entries[select.prop("selectedIndex")] : lookup.get(select.val());
        info.empty().prop("hidden", !entry?.nodes?.length);
        if (!entry?.nodes?.length) return;
        const details = $("<details>").appendTo(info);
        $("<summary>").text(I18N.i(entry.publicKey ? "resource key origins" : "resource view nodes")).appendTo(details);
        $("<div>").text(entry.nodes.join(", ")).appendTo(details);
        const targets = [...new Set(placement?.map((_, el) => el.value).get().filter(Boolean))];
        if (entry.partial) {
            $("<span class='text-warning'>").text(I18N.i("resource partial catalog")).prependTo(info);
        } else if (targets.length) {
            const missing = targets.filter(node => !entry.nodes.includes(node));
            const status = $("<span>").prependTo(info);
            if (missing.length) {
                status.addClass("text-warning").text(I18N.i("resource not listed").replace("{nodes}", missing.join(", ")));
            } else {
                status.addClass("text-success").text(I18N.i("resource on selected nodes"));
            }
        }
    };
    select.off("change.resourceNodes").on("change.resourceNodes", update);
    update();
}

export function formatInstanceLabels(labels, editable = false) {
    return Object.entries(labels || {})
        .filter(([key]) => !editable || (key !== "nodes" && !key.startsWith("lightstar.io/")))
        .map(([key, value]) => key + "=" + String(value).replace(/[\\,，]/g, "\\$&"))
        .join(", ");
}

// Split on unescaped commas or newlines. Keep '=' inside values intact.
export function readInstanceLabels(text) {
    const entries = new Map();
    for (const line of text.match(/(?:\\[\\,，]|[^,，\n])+/g) || []) {
        if (!line.trim()) continue;
        const split = line.indexOf("=");
        const key = line.slice(0, split).trim();
        const value = line.slice(split + 1).trim().replace(/\\([\\,，])/g, "$1");
        if (split < 1 || !/^[a-z0-9][a-z0-9._/-]{0,62}$/.test(key) ||
            key === "nodes" || key.startsWith("lightstar.io/") || entries.has(key) ||
            entries.size >= 32 || /[\r\0]/.test(value) || new TextEncoder().encode(value).length > 255) {
            return null;
        }
        entries.set(key, value);
    }
    return Object.fromEntries(entries);
}

// Match the manager's per-instance precedence. Never turn a template's
// backing image into an explicit image override: that loses its NICs.
export function instanceSource(member, base) {
    const source = member?.template || member?.image ? member : base;
    if (source?.template) return {kind: "template", value: source.template};
    if (source?.image) return {kind: "image", value: "image:" + source.image};
    return {kind: "template", value: ""};
}

export function fillSources(select, entries, kind, wanted = "", empty) {
    const prompt = entries.length ? kind + " required" : empty || (kind === "image" ? "no library images" : "no guest templates");
    select.empty().append(new Option(I18N.i(prompt), ""));
    for (const {name, label} of entries) select.append(new Option(label, name));
    select.prop("disabled", !entries.length).val(entries.some(entry => entry.name === wanted) ? wanted : "");
}

export function selectedSource(select, entries) {
    const value = select.val();
    return entries.find(entry => entry.name === value)?.resource || "";
}

export function fillKeySelect(select, placeholder, keys, placement, requested) {
    // A shared parameter may name a deploy key outside the caller's catalog.
    const current = requested === undefined ? String(select.val() || "")
        : keys.some(key => key.name === requested) ? requested : "";
    select.empty().append(new Option(placeholder, ""));
    for (const key of keys) {
        select.append(new Option(key.label, key.name));
    }
    if (current !== "") {
        // Imports can carry an explicit key name before the catalog loads.
        if (!keys.some((key) => key.name === current)) {
            select.append(new Option(current, current));
        }
        select.val(current);
    } else {
        select.val("");
    }
    select.prop("disabled", false);
    bindResourceNodes(select, keys, placement);
}

export function isSSHRepository(value) {
    const url = String(value || "").trim();
    return /^(ssh|git\+ssh|ssh\+git):\/\//i.test(url) ||
        (!url.includes("://") && /^(?:[^@\s/]+@)?(?:\[[^\]]+\]|[^:\s/]+):.+/.test(url));
}

export const DEFAULT_EXECUTION_TIMEOUT = "4h";

// Execution timeout uses the same "4h"/"2d" canonical form as the API while
// the form edits the number and hour/day unit separately.
export function executionTimeoutParts(value) {
    const match = /^([1-9]\d*)([hd])$/.exec(String(value || "").trim().toLowerCase());
    if (!match) return {value: 4, unit: "h"};
    return {value: Number(match[1]), unit: match[2]};
}

export function executionTimeoutValue(value, unit) {
    const amount = Number(value);
    const selected = String(unit || "h").toLowerCase();
    if (!Number.isInteger(amount) || amount < 1) return "";
    if (selected === "d" && amount <= 365) return `${amount}d`;
    if (selected === "h" && amount <= 365 * 24) return `${amount}h`;
    return "";
}

export function executionTimeoutText(value) {
    const {value: amount, unit} = executionTimeoutParts(value);
    return `${amount} ${I18N.i(unit === "d" ? "execution timeout days" : "execution timeout hours")}`;
}
