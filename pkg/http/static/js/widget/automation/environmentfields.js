import {I18N} from "../../lib/i18n.js";

export function visibilitySelect(id) {
    return `<select id="${id}" class="form-control form-control-sm" aria-describedby="${id}-hint">
        <option value="private" selected title="{{'environment private hint' | i}}">{{'private' | i}}</option>
        <option value="public">{{'public' | i}}</option>
    </select>`;
}

// Both dialogs use the manager's catalog. Login keys contain public text,
// while repository deploy keys must be referenced by name.
export function environmentKeys(secrets) {
    const items = (Array.isArray(secrets) ? secrets : [])
        .filter((item) => item && item.name);
    const deployKeys = new Map();
    for (const item of items) {
        if (String(item.type || "") !== "ssh_deploy_key") {
            continue;
        }
        const name = String(item.name);
        const nodes = deployKeys.get(name) || [];
        if (item.node) {
            nodes.push(String(item.node));
        }
        deployKeys.set(name, nodes);
    }
    const projectKeys = [];
    for (const [name, nodes] of deployKeys) {
        const suffix = nodes.length ? ` · ${nodes.join(", ")}` : "";
        projectKeys.push({name, label: `${name}${suffix}`});
    }
    projectKeys.sort((a, b) => a.label.localeCompare(b.label));
    const savedKeys = [];
    const seen = new Set();
    for (const item of items) {
        if (String(item.type || "") !== "ssh_public_key" || !item.publicKey) {
            continue;
        }
        const publicKey = String(item.publicKey);
        if (seen.has(publicKey)) {
            continue;
        }
        seen.add(publicKey);
        let label = String(item.name);
        if (item.node) {
            label = `${label} · ${String(item.node)}`;
        }
        savedKeys.push({name: label, publicKey, type: "ssh_public_key"});
    }
    savedKeys.sort((a, b) => a.name.localeCompare(b.name));
    return {projectKeys, savedKeys};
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

export const IMAGE_PREFIX = "image:";

export function environmentSource(value) {
    return value.startsWith(IMAGE_PREFIX) ? {image: value.slice(IMAGE_PREFIX.length)} : {template: value};
}

export function sourceLabel(value) {
    return value.startsWith(IMAGE_PREFIX) ? I18N.i("image") + " · " + value.slice(IMAGE_PREFIX.length) : value;
}

export function fillKeySelect(select, placeholder, keys) {
    const current = String(select.val() || "");
    select.empty().append(new Option(placeholder, ""));
    for (const key of keys) {
        select.append(new Option(key.label, key.name));
    }
    if (current !== "") {
        // Keep a copied or selected key even when the refreshed catalog no
        // longer lists it (for example while a cloned environment loads or
        // the node filter narrows). The server still validates the name.
        if (!keys.some((key) => key.name === current)) {
            select.append(new Option(current, current));
        }
        select.val(current);
    } else {
        select.val("");
    }
    select.prop("disabled", false);
}

export function isSSHRepository(value) {
    const url = String(value || "").trim();
    return /^(ssh|git\+ssh|ssh\+git):\/\//i.test(url) ||
        (!url.includes("://") && /^(?:[^@\s/]+@)?(?:\[[^\]]+\]|[^:\s/]+):.+/.test(url));
}
