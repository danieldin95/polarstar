// PolarStar dashboard entry: a standalone shell that renders the cluster
// monitoring overview and the guest/network/datastore/environment management
// pages. It shares the static assets with the node dashboard but not its
// navigation or page graph. The section lives in the hash (#/dashboard,
// #/cluster, #/guests, #/networks, #/datastores, #/environments, #/catalog,
// #/audit, #/users, #/tokens) so a reload keeps it and a link can point at a page.
// Guests also have a detail view at #/guests/<node>/<uuid>; the sidebar is
// rendered by polarstar.html, this module only marks the active entry and
// translates its label.
import {I18N} from "./lib/i18n.js";
import {Template} from "./lib/template.js";
import {Permission} from "./lib/permission.js";
import {Role} from "./lib/role.js";
import {Container} from "./container/container.js";
import {Dashboard} from "./container/polarstar-dashboard.js";
import {Cluster, NodeDetail} from "./container/cluster.js";
import {Guests} from "./container/polarstar-guests.js";
import {GuestDetail} from "./container/polarstar-guest-detail.js";
import {NetworkDetail} from "./container/polarstar-network-detail.js";
import {DataStoreDetail} from "./container/polarstar-datastore-detail.js";
import {Networks} from "./container/polarstar-networks.js";
import {OpenLAN} from "./container/polarstar-openlan.js";
import {DataStores} from "./container/polarstar-datastores.js";
import {Environments, Schedules, ScheduleDetail, Deployments, EnvironmentDetail} from "./container/polarstar-environments.js";
import {Catalog} from "./container/polarstar-catalog.js";
import {Audit} from "./container/polarstar-audit.js";
import {Users} from "./container/users.js";
import {AccessTokens} from "./container/access-tokens.js";
import {initPolarStarMenu, restorePolarStarMenu} from "./widget/polarstar-menu.js";
import {bindRowActionMenus} from "./widget/common/rowactions.js";
import {initCertificates} from "./widget/certificates.js";
import {initMyQuota} from "./widget/user/quota.js";
import {initUserEmailAlerts} from "./widget/user/emailalerts.js";
import {ChangePasswordWid} from "./widget/user/changepassword.js";

const PAGES = {
    dashboard: Dashboard,
    cluster: Cluster,
    guests: Guests,
    networks: Networks,
    openlan: OpenLAN,
    datastores: DataStores,
    environments: Environments,
    schedule: Schedules,
    deployments: Deployments,
    catalog: Catalog,
    audit: Audit,
    users: Users,
    tokens: AccessTokens,
};

function canOpenPage(page) {
    if (page === "tokens") {
        // Guest self-service access tokens live on the manager only; the node
        // shell has no such page and administrators use the Users page.
        return Permission.canManageOwnTokens();
    }
    if (page === "schedule") {
        return Permission.canManageSchedules();
    }
    if (page === "environments" || page === "deployments") {
        return Permission.canReadEnvironments();
    }
    if (page === "catalog") {
        return Permission.canReadCatalog();
    }
    if (page === "guests") {
        return Permission.canReadGuests();
    }
    if (page === "networks") {
        return Permission.canReadNetworks();
    }
    if (page === "openlan") {
        return Permission.isAdmin() && Permission.has("admin");
    }
    if (page === "datastores") {
        return Permission.canReadDatastores();
    }
    if (page === "audit") {
        return Permission.canReadAudit();
    }
    if (page === "users") {
        return Role.isAdmin() && Permission.canReadCluster();
    }
    return Permission.canReadCluster() || Permission.canReadResources();
}

function defaultPage() {
    if (!Permission.canReadCluster() && Permission.canReadEnvironments()) {
        return "environments";
    }
    if (Permission.canReadCluster() || Permission.canReadResources()) {
        return "dashboard";
    }
    return "catalog";
}

// Navigation labels reuse the page names where the catalog already has them
// and the short form otherwise.
const TAB_LABELS = {
    dashboard: "dashboard",
    cluster: "cluster",
    guests: "guests",
    networks: "tab networks",
    datastores: "tab datastores",
    environments: "environments",
    catalog: "catalog",
};

// #/guests and #/guests?x=1 both name the guests list; #/guests/<node>/<uuid>
// names one guest. Unknown values are reported as empty so the caller can fall
// back to the default page.
function parseRoute() {
    const raw = String(window.location.hash || "").replace(/^#/, "").split("?")[0];
    const parts = raw.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
    const page = parts.length > 0 ? parts[0].toLowerCase() : "";
    return {page, parts: parts.slice(1)};
}

// resolveRoute maps a parsed hash to a page constructor key and its props.
// Each management list has one detail route: guests/<node>/<uuid>,
// networks/<node>/<name>, datastores/<node>/<name> and
// environments/<name> (the manager records an environment by name).
function resolveRoute(route) {
    const page = route && PAGES[route.page] && canOpenPage(route.page) ? route.page : "";
    if (!page) {
        return null;
    }
    const parts = route.parts || [];
    if (parts.length === 0) {
        return {page, view: "list", parts: []};
    }
    if (page === "schedule" && parts.length === 2) {
        return {page, view: "schedule-detail", parts};
    }
    if (parts.length === 1 && parts[0] && page === "environments") {
        return {page, view: "environment-detail", parts};
    }
    if (parts.length === 1 && parts[0] && page === "cluster") {
        return {page, view: "node-detail", parts};
    }
    if (parts.length === 2 && parts[0] && parts[1]) {
        if (page === "deployments") {
            return {page, view: "deployment-detail", parts};
        }
        if (page === "guests") {
            return {page, view: "guest-detail", parts};
        }
        if (page === "networks") {
            return {page, view: "network-detail", parts};
        }
        if (page === "datastores") {
            return {page, view: "datastore-detail", parts};
        }
    }
    return null;
}

// renderSidebarUser fills the rail's signed-in identity block from the shell's
// <hyper> element. The server renders the name/type as a fallback; this adds
// the initial avatar, translated role label and the "signed in as" tooltip,
// keeping the collapsed rail's avatar informative via its title.
function renderSidebarUser() {
    const block = $("#polarstar-user");
    if (block.length === 0) {
        return;
    }
    const name = String($("hyper").attr("user") || "").trim();
    const admin = Role.isAdmin();
    const role = admin ? I18N.i("administrator") : I18N.i("guest role");
    const signedIn = I18N.i("signed in as");
    block.toggleClass("is-admin", admin).toggleClass("is-guest", !admin);
    block.attr("title", `${signedIn}: ${name || "—"} (${role})`);
    block.attr("aria-label", `${signedIn}: ${name || "—"} (${role})`);
    block.find(".polarstar-user-avatar").text(name ? name.slice(0, 1).toUpperCase() : "?");
    block.find(".polarstar-user-name").text(name || "—");
    block.find(".polarstar-user-role").text(role);
}

// applyReadOnlyShell marks the document and the rail when the signed-in
// identity may read the cluster but not write it (a guest password session or a
// cluster:r token). The pages themselves hide every write entry; this only adds
// the visible read-only marker and the CSS fallback for the selection column.
function applyReadOnlyShell() {
    const readOnly = !Permission.canWriteAnyResource();
    document.documentElement.classList.toggle("polarstar-readonly", readOnly);
    if (!readOnly) {
        return;
    }
    const identity = $("#polarstar-user .polarstar-user-text");
    if (identity.length === 0 || $("#polarstar-readonly").length > 0) {
        return;
    }
    const chip = $("<span>", {id: "polarstar-readonly", "class": "polarstar-readonly-chip"})
        .attr("title", I18N.i("read only hint"))
        .attr("aria-label", I18N.i("read only hint"))
        .append($("<i>", {"class": "bi bi-lock-fill", "aria-hidden": "true"}))
        .append($("<span>").text(I18N.i("read only")));
    identity.after(chip);
}

export class PolarStarRouter {
    // {
    //   parent: "#container",
    // }
    constructor(props) {
        this.parent = props.parent;
        this.certificates = props.certificates;
        this.page = null;
        this.shown = "";
        window.addEventListener("hashchange", () => this.navigate());
    }

    // activate normalizes the hash, rebuilds the page container and marks the
    // matching navigation entry. The previous page is destroyed first so late
    // API callbacks cannot write into the table that replaced it.
    activate(route) {
        // Automation was renamed to Catalog. Keep old links working; the hash
        // query (tab/node) is preserved.
        if (route && route.page === "automation") {
            const raw = window.location.hash.includes("?")
                ? window.location.hash.slice(window.location.hash.indexOf("?"))
                : "";
            const params = new URLSearchParams(raw.replace(/^\?/, ""));
            // The short-lived Automation > Environments URL goes back to the
            // restored standalone Environments page; other old links map to
            // the renamed Catalog page.
            const next = params.get("tab") === "environments"
                ? "#/environments"
                : "#/catalog" + raw;
            window.history.replaceState(null, "", next);
            route = parseRoute();
        }
        const createSchedule = route?.page === "schedule" && route.parts?.length === 1 && route.parts[0] === "create";
        if (createSchedule) {
            window.history.replaceState(null, "", "#/schedule");
            route = parseRoute();
        }
        let resolved = resolveRoute(route);
        if (!resolved) {
            const page = defaultPage();
            window.history.replaceState(null, "", `#/${page}`);
            resolved = resolveRoute({page, parts: []});
            if (!resolved) {
                return;
            }
        }
        // The users page switches between "users" and "access tokens" via the
        // hash query; include it in the identity so a tab change re-creates
        // the page instead of being treated as the same list view.
        const key = resolved.view === "schedule-detail" ? window.location.hash : resolved.view === "list"
            ? (resolved.page === "users" ? `users:${window.location.hash}` : resolved.page)
            : `${resolved.page}/${resolved.parts.join("/")}`;
        if (key === this.shown) {
            if (createSchedule && resolved.page === "schedule") this.page.openCreator();
            return;
        }
        // A dialog left open by the previous page would keep its body backdrop.
        $(".modal-backdrop").remove();
        $("body").removeClass("modal-open").css("padding-right", "");
        if (this.page && typeof this.page.destroy === "function") {
            this.page.destroy();
        }
        this.shown = key;
        if (resolved.view === "guest-detail") {
            this.page = new GuestDetail({
                parent: this.parent,
                node: resolved.parts[0],
                uuid: resolved.parts[1],
            });
        } else if (resolved.view === "network-detail") {
            this.page = new NetworkDetail({
                parent: this.parent,
                node: resolved.parts[0],
                name: resolved.parts[1],
            });
        } else if (resolved.view === "datastore-detail") {
            this.page = new DataStoreDetail({
                parent: this.parent,
                node: resolved.parts[0],
                name: resolved.parts[1],
            });
        } else if (resolved.view === "schedule-detail") {
            const query = new URLSearchParams(window.location.hash.split("?")[1]);
            this.page = new ScheduleDetail({
                parent: this.parent,
                environment: resolved.parts[0],
                name: resolved.parts[1],
                run: query.get("run"),
                history: query.has("history"),
            });
        } else if (resolved.view === "deployment-detail") {
            this.page = new EnvironmentDetail({
                parent: this.parent,
                environment: resolved.parts[0],
                name: resolved.parts[1],
            });
        } else if (resolved.view === "environment-detail") {
            this.page = new EnvironmentDetail({
                parent: this.parent,
                name: resolved.parts[0],
            });
        } else if (resolved.view === "node-detail") {
            this.page = new NodeDetail({
                parent: this.parent,
                name: resolved.parts[0],
            });
        } else {
            this.page = new PAGES[resolved.page]({parent: this.parent, certificates: this.certificates});
            if (createSchedule && resolved.page === "schedule") this.page.openCreator();
        }
        const activeTab = {openlan: "networks", schedule: "environments", deployments: "environments"}[resolved.page] || resolved.page;
        $("#polarstar-tabs [data-tab]").each(function () {
            const tab = $(this);
            const active = tab.attr("data-tab") === activeTab;
            tab.toggleClass("active", active);
            if (active) {
                tab.attr("aria-current", "page");
            } else {
                tab.removeAttr("aria-current");
            }
        });
        const accountHref = resolved.page === "users" && this.page.tab === "tokens"
            ? "#/users?tab=tokens" : `#/${resolved.page}`;
        $("#polarstar-account-menu [data-account-page]").each(function () {
            $(this).attr("aria-current", this.hash === accountHref ? "page" : null);
        });
        window.scrollTo(0, 0);
    }

    navigate() {
        const route = parseRoute();
        // Preserve bookmarks from when About was a standalone page.
        if (route.page === "about" && !route.parts.length) {
            window.history.replaceState(null, "", this.lastHash || `#/${defaultPage()}`);
            if (!this.page) {
                this.activate(parseRoute());
            }
            $("#polarstar-about").modal("show");
        } else {
            $("#polarstar-about.show").modal("hide");
            this.activate(route);
        }
        this.lastHash = window.location.hash;
    }
}

function initPasswordChange() {
    const modal = $("#polarstar-password");
    if (!modal.length) return;
    const dialog = new ChangePasswordWid({id: "#polarstar-password"});
    const username = $("hyper").attr("user");
    const form = modal.find("form")[0];
    const error = $('<div class="text-danger small" role="alert">').appendTo(form);
    $('<p class="text-muted small mb-0">').text(I18N.i("change password signs out")).appendTo(form);
    const controls = modal.find("input, button");
    let busy = false;
    $("#polarstar-change-password").on("click", () => modal.modal("show"));
    modal.on("shown.bs.modal", () => form.elements.old.focus());
    modal.on("hide.bs.modal", (e) => {
        if (busy) e.preventDefault();
    });
    modal.on("hidden.bs.modal", () => {
        form.reset();
        error.empty();
        $("#polarstar-user").trigger("focus");
    });
    $(form).on("submit", () => dialog.submit());
    dialog.onsubmit(() => {
        if (busy) return false;
        const {old, new: password, repeat} = form.elements;
        if (!old.value || !password.value || !repeat.value) {
            error.text(I18N.i("password required"));
        } else if (password.value !== repeat.value) {
            error.text(I18N.i("passwords do not match"));
        } else if (new TextEncoder().encode(password.value).length > 72) {
            error.text(I18N.i("password too long"));
        } else {
            busy = true;
            controls.prop("disabled", true);
            error.empty();
            $.ajax({
                url: "/api/user/" + encodeURIComponent(username) + "/password",
                method: "PUT",
                contentType: "application/json",
                dataType: "json",
                timeout: 15000,
                data: JSON.stringify({old: old.value, new: password.value}),
            }).done(() => {
                form.reset();
                window.location.replace("/ui/login");
            }).fail((xhr) => {
                busy = false;
                controls.prop("disabled", false);
                if (xhr.status === 401) {
                    window.location.replace("/ui/login");
                    return;
                }
                const wrong = xhr.status === 400 && xhr.responseText.trim() === "invalid password";
                error.text(I18N.i(wrong ? "incorrect current password" : "password change failed"));
                old.value = "";
                old.focus();
            });
        }
        return false;
    });
}

$(function () {
    I18N.promise().then(function () {
        // Registers the shared art-template imports (i18n and byte formatters).
        new Template();
        Container.alias("PolarStar");

        // Replace only the label: the icon markup stays part of the shell.
        $("#polarstar-tabs [data-tab]").each(function () {
            const tab = $(this);
            if (!canOpenPage(tab.attr("data-tab"))) {
                tab.remove();
                return;
            }
            const key = TAB_LABELS[tab.attr("data-tab")];
            if (key) {
                tab.find(".polarstar-tab-label").text(I18N.i(key));
            }
        });

        $("#polarstar-account-menu [data-account-page]").each(function () {
            if (!canOpenPage(this.dataset.accountPage)) this.remove();
        });
        if (!$("#polarstar-account-menu [data-account-page]").length) {
            $("#polarstar-account-menu [data-account-divider]").remove();
        }
        restorePolarStarMenu();
        $("[data-i18n]").i18n();
        I18N.bindLanguageSwitch($("#polarstar-language"));
        initPasswordChange();
        initMyQuota();
        initUserEmailAlerts();
        $("#polarstar-show-about").on("click", () => $("#polarstar-about").modal("show"));
        $("#polarstar-about").on("hidden.bs.modal", () => $("#polarstar-user").trigger("focus"));
        renderSidebarUser();
        applyReadOnlyShell();
        bindRowActionMenus();
        new PolarStarRouter({parent: "#container", certificates: initCertificates()}).navigate();
        initPolarStarMenu();
    });
});
