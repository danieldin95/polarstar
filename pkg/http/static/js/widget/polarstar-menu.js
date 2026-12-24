// The PolarStar rail keeps its own collapsed state and aggregates one counter
// per section (cluster, guests, networks, datastores, environments, catalog).
// On the dashboard, reuse the snapshot already loaded for the page.
import {ClusterApi} from "../api/clusterapi.js";
import {I18N} from "../lib/i18n.js";
import {Permission} from "../lib/permission.js";

const COLLAPSED_KEY = "polarstar.nav-collapsed";
const STATS_INTERVAL = 30000;

let statsSeq = 0;
let hashTimer = 0;
let statsTimer = 0;

// restorePolarStarMenu applies the saved state before the shell renders. The
// inline script in polarstar.html does the same before first paint; calling it
// here also covers a module loaded without that script.
export function restorePolarStarMenu() {
    try {
        if (localStorage.getItem(COLLAPSED_KEY) === "1") {
            document.documentElement.classList.add("polarstar-collapsed");
        }
    } catch (e) {
        // Private mode: keep the rail expanded.
    }
}

export function initPolarStarMenu() {
    const root = document.documentElement;
    const button = $("#polarstar-collapse");
    const apply = (collapsed) => {
        root.classList.toggle("polarstar-collapsed", collapsed);
        const label = I18N.i(collapsed ? "expand navigation" : "collapse navigation");
        button.attr("aria-expanded", String(!collapsed))
            .attr("aria-label", label)
            .attr("title", label);
    };
    apply(root.classList.contains("polarstar-collapsed"));
    button.off("click.polarstar").on("click.polarstar", () => {
        const collapsed = !root.classList.contains("polarstar-collapsed");
        apply(collapsed);
        try {
            localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
        } catch (e) {
            // The toggle still works for this page view.
        }
    });

    refreshPolarStarStats();
    // The manager probes newly registered nodes in the background; refresh a
    // couple of times early so the badges settle without waiting for the
    // regular interval.
    window.setTimeout(refreshPolarStarStats, 2500);
    window.setTimeout(refreshPolarStarStats, 8000);
    if (statsTimer) {
        window.clearInterval(statsTimer);
    }
    statsTimer = window.setInterval(refreshPolarStarStats, STATS_INTERVAL);
    // A page action can create or delete a resource without changing the hash,
    // so pages that mutate data can ask for an immediate refresh.
    document.addEventListener("polarstar:stats", () => refreshPolarStarStats());
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
            refreshPolarStarStats();
        }
    });
}

function setStat(key, text, title) {
    const badge = $(`[data-tab-count="${key}"]`);
    if (badge.length === 0) {
        return;
    }
    badge.text(text).attr("title", title).attr("aria-label", title);
}

function unavailable(key) {
    setStat(key, "—", I18N.i("statistics unavailable"));
}

function totalOf(resp) {
    if (resp && resp.metadata && Number.isFinite(Number(resp.metadata.total))) {
        return Number(resp.metadata.total);
    }
    return resp && Array.isArray(resp.items) ? resp.items.length : 0;
}

function ratio(active, total) {
    const a = active > 99 ? "99+" : String(active);
    const t = total > 999 ? "999+" : String(total);
    return `${a}/${t}`;
}

function countText(value) {
    return value > 99 ? "99+" : String(value);
}

// refreshPolarStarStats loads the section counters in parallel. A newer
// refresh invalidates older callbacks so the badges never regress to an
// older sample while a slower request is still in flight.
export function refreshPolarStarStats() {
    const seq = ++statsSeq;
    if ($("#dashboard-body").length) return;
    const api = new ClusterApi({silent: true});
    if (Permission.canReadCluster() || Permission.canReadResources()) {
        refreshClusterStats(api, seq);
    }
    if (Permission.canReadEnvironments()) {
        refreshEnvironmentStats(api, seq);
    }
    if (Permission.canReadCatalog()) {
        refreshCatalogStats(api, seq);
    }
}

function setRatio(key, active, total, state, resource) {
    setStat(key, ratio(active, total), `${active} ${I18N.i(state)} · ${total} ${I18N.i(resource)}`);
}

function setCatalog(total) {
    setStat("catalog", countText(total),
        `${total} ${I18N.i("guest templates")} + ${I18N.i("registered images")}`);
}

function setStores(total) {
    setStat("datastores", countText(total), `${total} ${I18N.i("datastores")}`);
}

function setNodes(items) {
    setRatio("cluster", items.filter(node => node.status?.state === "ready").length, items.length, "ready", "nodes");
}

function setGuests(items) {
    setRatio("guests", items.filter(item => item.state === "running").length, items.length, "running", "guests");
}

function setEnvironments(total, runs) {
    setStat("environments", countText(total),
        `${total} ${I18N.i("env configuration")} · ${runs} ${I18N.i("project deployments")}`);
}

function setExpiryWarning(count) {
    const badge = $("[data-expiry-warning]");
    const visible = count > 0 && Permission.canReadEnvironments();
    const label = visible ? I18N.i("deployment expiry warnings") + " · " + count : "";
    badge.toggleClass("d-none", !visible).attr("title", label).attr("aria-label", label);
    badge.children("span").text(visible ? count : "");
}

export function updateDashboardStats(data) {
    ++statsSeq;
    setExpiryWarning(data?.expiryWarnings?.length);
    if (!data) {
        $("[data-tab-count]").each((_, el) => unavailable(el.dataset.tabCount));
        return;
    }
    if (Permission.canReadEnvironments()) setEnvironments(data.environments, data.attachedDeployments);
    const partial = data.metadata.partial;
    setNodes(data.nodes);
    if (Permission.canReadGuests()) {
        if (partial.instances) unavailable("guests");
        else setGuests(data.instances);
    }
    if (Permission.canReadNetworks()) {
        if (partial.networks) unavailable("networks");
        else setRatio("networks", data.activeNetworks, data.networks, "active", "networks");
    }
    if (partial.datastores) unavailable("datastores");
    else setStores(data.datastores.length);
    if (Permission.canReadCatalog()) {
        if (partial.templates || partial.images) unavailable("catalog");
        else setCatalog(data.templates + data.images);
    }
}

function refreshClusterStats(api, seq) {
    const load = (key, method, show) => {
        api[method](resp => {
            if (seq === statsSeq) show(resp.items || [], totalOf(resp));
        }, () => {
            if (seq === statsSeq) unavailable(key);
        });
    };
    load("cluster", "nodes", setNodes);
    if (Permission.canReadGuests()) load("guests", "instances", setGuests);
    if (Permission.canReadNetworks()) {
        load("networks", "networks", items =>
            setRatio("networks", items.filter(item => item.state === "active").length, items.length, "active", "networks"));
    }
    load("datastores", "datastores", (_, total) => setStores(total));
}

function refreshEnvironmentStats(api, seq) {
    api.environments((resp) => {
        if (seq !== statsSeq) {
            return;
        }
        const total = totalOf(resp);
        const runs = (resp.items || []).reduce((sum, env) => sum + (Number(env.deploymentCount) || 0), 0);
        setEnvironments(total, runs);
        setExpiryWarning(resp.expiryWarningCount);
    }, error => {
        if (seq === statsSeq) {
            if ([401, 403].includes(error?.status)) setExpiryWarning(0);
            unavailable("environments");
        }
    });
}

function refreshCatalogStats(api, seq) {
    // Catalog status is the aggregated catalog size across nodes.
    let catalogs = {done: 0, total: 0};
    const bumpCatalog = (resp) => {
        catalogs.done++;
        catalogs.total += totalOf(resp);
        if (catalogs.done === 2 && seq === statsSeq) {
            setCatalog(catalogs.total);
        }
    };
    api.templates((resp) => {
        if (seq === statsSeq) {
            bumpCatalog(resp);
        }
    }, () => {
        if (seq === statsSeq) {
            unavailable("catalog");
        }
    });
    api.images((resp) => {
        if (seq === statsSeq) {
            bumpCatalog(resp);
        }
    }, () => {
        if (seq === statsSeq) {
            unavailable("catalog");
        }
    });
}
