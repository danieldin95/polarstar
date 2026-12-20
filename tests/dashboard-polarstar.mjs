// PolarStar dashboard: row selection and the per-page batch bar, confirmation
// dialogs, per-node request fan-out and the partial-failure summary for an
// administrator, the manager-local audit trail (rail entry, live search
// toolbar, rows-per-page pager, row action menu and the record dialog), then the
// read-only guest shell (no Users tab, no write entry, data views still
// readable and no admin-only API calls). Uses a local mock manager API with the
// repository's real page and jQuery/Bootstrap assets, so no LightStar service or
// libvirt is required.
// Node.js 22+ and Chrome/Chromium; override its path with LIGHTSTAR_TEST_CHROME
// (add LIGHTSTAR_TEST_CHROME_NO_SANDBOX=1 when the sandbox forbids Chrome's own).
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {existsSync} from "node:fs";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {dirname, extname, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../pkg/http/static");
const shell = resolve(root, "ui/polarstar.html");
const shellText = await readFile(shell, "utf8");
const chromePath = process.env.LIGHTSTAR_TEST_CHROME || [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find(existsSync);
assert(chromePath, "Set LIGHTSTAR_TEST_CHROME to a Chrome/Chromium executable");

const meta = () => ({generatedAt: new Date().toISOString(), partial: false});

// polarstar.html is a Go html/template. The mock reproduces only what the
// shell needs: the placeholders and the admin-only Users tab guard, so the
// same file can be served to an administrator or to a read-only guest.
function renderShell(role, scopes = "") {
    const admin = role === "admin";
    // Admin-only blocks (Users) are dropped for a guest; the inverse guest
    // self-service Access Tokens entry is dropped for an admin. Audit is
    // server-rendered for both and pruned by canOpenPage where needed.
    let html = shellText.replace(
        /\{\{\s*if ne \.User\.Type "admin"\s*\}\}([\s\S]*?)\{\{\s*end\s*\}\}/g,
        (_, block) => (admin ? "" : block));
    html = html.replace(
        /\{\{\s*if eq \.User\.Type "admin"\s*\}\}([\s\S]*?)\{\{\s*end\s*\}\}/g,
        (_, block) => (admin ? block : ""));
    return html
        .replaceAll("{{.User.Name}}", admin ? "admin" : "guest")
        .replaceAll("{{.User.Type}}", role)
        .replaceAll("{{.User.ScopeAttr}}", scopes)
        .replaceAll("{{.User.GroupAttr}}", "")
        .replaceAll("{{.Initial}}", admin ? "A" : "G")
        .replaceAll("{{.RoleLabel}}", admin ? "Administrator" : "Guest")
        .replaceAll("{{.RoleClass}}", admin ? "is-admin" : "is-guest")
        .replaceAll("{{.Version.Version}}", "test")
        .replace(/\{\{ if \.Version\.CommitShort \}\}([\s\S]*?)\{\{ end \}\}/, "$1")
        .replaceAll("{{.Version.CommitShort}}", "1234abcd5678");
}
let nodeBState = "ready";
const guests = [
    {node: "node-a", uuid: "g-1", name: "db-1", arch: "aarch64", state: "shutoff", maxCpu: 2, maxMem: 1024, owner: "admin"},
    {node: "node-b", uuid: "g-2", name: "web-1", state: "shutoff", maxCpu: 2, maxMem: 2048, owner: "admin"},
    {node: "node-a", uuid: "g-3", name: "cache-1", arch: "x86_64", state: "running", maxCpu: 4, maxMem: 4096, owner: "admin"},
];
const networks = [
    {node: "node-a", name: "net-a", state: "active", bridge: "virbr0", mode: "nat", type: "nat",
        address: "192.168.122.1", dns: ["192.0.2.53"], domain: "old.lan"},
    {node: "node-b", name: "net-b", state: "inactive", bridge: "virbr1", mode: "bridge", type: "bridge"},
];
const vxlanNetworks = [
    {node: "PolarStar", name: "lab", state: "active", bridge: "vr-10000", mode: "vxlan",
        type: "vxlan-mesh", provider: "vxlan-mesh", managed: true, vni: 10000, mtu: 1450,
        subnet: "10.99.0.0/24", address: "10.99.0.0/24", dhcp: false, remotes: ["192.0.2.1", "192.0.2.2"],
        segments: [{node: "node-a", local: "192.0.2.1", state: "ready"},
            {node: "node-b", local: "192.0.2.2", state: "ready"}]},
];
const datastores = [
    {node: "node-a", name: "store-a", type: "dir", state: "running", capacity: 1000, available: 400, allocation: 600},
    {node: "node-b", name: "store-b", type: "dir", state: "running", capacity: 2000, available: 1500, allocation: 500},
];
const guestOwnedEnvironment = {
    node: "node-a", name: "env-guest", managed: true, owner: "guest", template: "ubuntu-24.04",
    state: "ready", taskId: "t-guest", clone: "linked",
    project: {url: "https://github.com/acme/guest-app", ref: "main", path: "/srv/app",
        auth: {type: "ssh_deploy_key", secretRef: "ci-key"}},
    instance: "g-9", instanceName: "owned-1", createdAt: "2026-12-13T12:00:00+08:00",
    members: [{name: "env-guest", node: "node-a", template: "ubuntu-24.04",
        clone: "linked", state: "running", instance: "g-9", instanceName: "owned-1"}],
};
const environments = [
    {node: "node-a", name: "env-1", managed: true, owner: "alice", template: "ubuntu-24.04",
        expiresAt: new Date(Date.now() + 2 * 86400000).toISOString(),
        state: "ready", taskId: "t-1", clone: "linked",
        project: {url: "https://github.com/acme/repo", ref: "main", path: "/srv/app",
            auth: {type: "ssh_deploy_key", secretRef: "ci-key"}},
        instance: "g-1", instanceName: "db-1", createdAt: "2026-12-13T10:00:00+08:00",
        networks: [{name: "k8s-net", provider: "vxlan-mesh", prefix: "10.77.0.0/24",
            mtu: 1450, vni: 10001}],
        members: [{name: "env-1", node: "node-a", template: "ubuntu-24.04",
            clone: "linked", state: "shutoff", instance: "g-1", instanceName: "db-1", dataDisks: [{sizeGiB: 24}],
            networks: ["k8s-net"]},
        {name: "env-1-b", node: "node-a", template: "ubuntu-24.04",
            clone: "linked", state: "running", instance: "g-4", instanceName: "db-2", dataDisks: [{sizeGiB: 30}],
            networks: ["k8s-net"]}]},
    {node: "node-b", name: "env-2", owner: "bob", template: "rocky-9",
        project: {url: "git@github.com:acme/repo.git"}, instance: "", instanceName: "",
        createdAt: "2026-12-13T11:00:00+08:00"},
];
// A failed managed environment whose create may be retried from the detail
// page, the list row or the batch bar. The retry mock mutates this record.
const failedEnvironment = {
    managed: true, name: "env-failed", node: "node-a", owner: "bob",
    template: "ubuntu-24.04", state: "failed", taskId: "t-failed", clone: "linked",
    createdAt: "2026-12-13T12:30:00+08:00",
    error: "image ubuntu is not present on node-a",
    project: {url: "https://github.com/acme/fail"}, members: [],
};
// Catalog-backed agent credentials, stored per account. Secrets are write-only:
// status carries configured/updatedAt plus effective settings, all three
// providers stay stored and the active default selects the one used by
// bootstrap for that owner. Unknown owners start unconfigured, like the API.
const catalogAuthDefaults = {
    codex: {baseUrl: "https://api.openai.com/v1", model: "gpt-6.3-astra",
        reasoningEffort: "high", authMode: "apikey"},
    deepseek: {baseUrl: "https://api.deepseek.com/", model: "deepseek-flash",
        reasoningEffort: "high"},
    codexLb: {baseUrl: "http://codex.easystack.cn:2455/backend-api/codex",
        model: "gpt-6.3-astra", reasoningEffort: "high"},
};
const emptyCatalogAuthEntry = (key) => Object.assign(
    {configured: false, updatedAt: ""}, catalogAuthDefaults[key]);
function emptyCatalogAuthStatus() {
    return {
        active: "",
        codex: emptyCatalogAuthEntry("codex"),
        deepseek: emptyCatalogAuthEntry("deepseek"),
        codexLb: emptyCatalogAuthEntry("codexLb"),
    };
}
const catalogAuthOwners = {
    admin: emptyCatalogAuthStatus(),
    bob: emptyCatalogAuthStatus(),
    guest: emptyCatalogAuthStatus(),
};
function catalogAuthFor(owner) {
    const name = String(owner || "").trim();
    if (!catalogAuthOwners[name]) {
        catalogAuthOwners[name] = emptyCatalogAuthStatus();
    }
    return catalogAuthOwners[name];
}

// API tokens for the manager token pages. "guest-own" belongs to the guest
// shell identity; "cluster-ci" belongs to the administrator. The delete/create
// routes below mutate this list so the guest self-service page can be tested.
const managerTokens = [
    {id: "t-1", name: "cluster-ci", user: "admin", scopes: ["cluster:r"],
        groups: ["cluster-read"], createdAt: "2026-12-13T10:00:00Z"},
    {id: "t-2", name: "guest-own", user: "guest", scopes: ["catalog:r", "env:rw"],
        groups: ["env-automation"], createdAt: "2026-12-13T10:05:00Z"},
];
let nextManagerTokenId = 3;
const managerTokenScopes = {
    "cluster-read": ["cluster:r"],
    "env-automation": ["catalog:r", "env:rw"],
    "owner-admin": ["catalog:rw", "image:rw", "guest:rw", "network:rw"],
};

// Manager audit trail: 60 records, 40 attributed to node-a and 20 to node-b, so
// the server-side pager has pages and the node filter narrows the table. The
// first record is the searchable one; the last one has no request id, like a
// record written by an older node, so its copy action stays disabled.
const auditActions = ["instance.start", "instance.stop", "network.create"];
const auditRecords = Array.from({length: 60}, (_, index) => {
    const node = index < 40 ? "node-a" : "node-b";
    const status = index % 7 === 0 ? 500 : 200;
    return {
        user: ["admin", "alice", "bob"][index % 3],
        date: new Date(Date.UTC(2026, 11, 13, 10, 0, 0) - index * 60000).toISOString(),
        method: node === "node-a"
            ? (index % 2 === 0 ? "DELETE" : "POST")
            : (index % 2 === 0 ? "PUT" : "GET"),
        client: `192.168.122.${10 + index}`,
        url: `/api/v1/nodes/${node}/proxy/api/v1/cluster/instances/g-${index + 1}/action`,
        result: status >= 400 ? "node unreachable" : "success",
        status,
        action: auditActions[index % auditActions.length],
        target: index === 0 ? "db-1" : `vm-${index}`,
        node,
        requestId: index === 59 ? "" : `req-${String(index).padStart(3, "0")}`,
    };
});

// Guest password sessions read only their own trail; the mock keeps a separate
// dataset (with a different total and user) so a leak of admin rows is visible.
const guestAuditActions = ["instance.action", "instance.delete", "environment.create"];
const guestAuditNodes = ["node-a", "node-b"];
const guestAuditRecords = Array.from({length: 12}, (_, index) => ({
    user: "guest",
    date: new Date(Date.UTC(2026, 11, 13, 11, 0, 0) - index * 60000).toISOString(),
    method: index % 2 === 0 ? "POST" : "DELETE",
    client: `10.0.0.${20 + index}`,
    url: `/api/v1/cluster/instances/g-9${index % 2 === 0 ? "/action" : ""}`,
    result: "success",
    status: 200,
    action: guestAuditActions[index % guestAuditActions.length],
    target: index === 0 ? "owned-1" : `guest-vm-${index}`,
    node: guestAuditNodes[index < 8 ? 0 : 1],
    requestId: `guest-req-${String(index).padStart(3, "0")}`,
}));

// auditRows applies the manager audit filters the way the API does: the search
// matches any field and every named filter narrows the trail. Guests are forced
// to their own user in the handlers below.
function auditRows(params, records = auditRecords) {
    const q = (params.get("q") || "").trim().toLowerCase();
    const user = params.get("user") || "";
    const action = params.get("action") || "";
    const node = params.get("node") || "";
    const method = (params.get("method") || "").toUpperCase();
    const statusClass = params.get("statusClass") || "";
    const from = Date.parse(params.get("from") || "");
    const to = Date.parse(params.get("to") || "");
    return records.filter((row) => {
        if (q && !JSON.stringify(row).toLowerCase().includes(q)) return false;
        if (user && row.user !== user) return false;
        if (action && row.action !== action) return false;
        if (node && row.node !== node) return false;
        if (method && row.method !== method) return false;
        if (statusClass && Math.floor(row.status / 100) !== Number(statusClass)) return false;
        const date = Date.parse(row.date);
        if (Number.isFinite(from) && date < from) return false;
        if (Number.isFinite(to) && date > to) return false;
        return true;
    });
}

const chromeFlags = process.env.LIGHTSTAR_TEST_CHROME_NO_SANDBOX ? ["--no-sandbox"] : [];
const requests = [];
const olNodes = {
    "node-a": {prefix: "192.168.236.0/24", nexthop: "local"},
    "node-b": {prefix: "192.168.251.0/24", nexthop: "100.100.5.250"},
};
const olVPN = {listen: "100.100.5.254:1194", subnet: "192.168.232.0/24", protocol: "tcp", state: "running"};
const olState = nodes => ({snat: "openvpn", openvpn: olVPN, routes: nodes.map(name => ({
    ...olNodes[name], metric: 600, nexthop: name === "node-a" ? "192.168.231.1" : "100.100.5.250",
})), hostPolicy: {nodes: olNodes, vpn: olVPN.subnet}});
let olCurrent = olState(Object.keys(olNodes));
let olVisible = false;
let olMissing = false;
let olLease = {account:"admin@polar", exists:false, expired:false};
const olConnection = {url: "https://127.0.0.1:10000", network: "polar", bridge: "192.168.231.1/24"};
let memberLog = "booting\n".repeat(100);
const memberBundles = new Map();
let failSecondCapture = true;
const preflightRequests = [];
let preflightFailure = false;
// Catalog distribute: one POST carries the whole selection (one group per
// source node) and the manager answers 202 with a single cluster task. The mock
// reports that task running twice with a partial item list, then done, so both
// the progress view and the final created/skipped/failed summary are exercised.
// The task is not tied to the request, so the dialog may be closed mid-run.
let copyPolls = 0;
const copyRunningItems = [
    "secret/deploy-a: created",
    "image/ubuntu: skipped (already exists)",
];
const copyDoneItems = copyRunningItems.concat([
    "template/tpl: failed: image ubuntu not present on target",
]);
// Tests that assert the per-provider busy state hold an auth write/test request
// open with this many milliseconds before the mock answers it. Reset to 0 after
// the busy state has been observed.
let authHoldMs = 0;
// Minimal zip payload (an empty archive end-of-central-directory record); the
// download assertions check the request path/headers, not the archive content.
const emptyZip = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...Array(18).fill(0)]);
const mime = {".js": "text/javascript", ".css": "text/css", ".json": "application/json",
    ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".html": "text/html"};

function reply(res, value, status = 200) {
    res.writeHead(status, {"Content-Type": "application/json"});
    res.end(JSON.stringify(value));
}

const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname;
    // The guest scenario loads the same shell under /guest; its cookie keeps
    // the API handlers aligned with the shell that was rendered.
    const role = /(?:^|;\s*)polarstar-role=guest(?:;|$)/.test(req.headers.cookie || "") ? "guest" : "admin";
    const guestShell = pathname === "/guest" || pathname.startsWith("/guest/");
    // A guest-owned token session for the owner-admin preset: the guest role
    // with catalog/image/guest/network write scopes but no admin scope. It can
    // manage its own Codex auth (catalog:rw) but cannot switch accounts.
    const ownerAdminShell = pathname === "/owner-admin";
    // A guest-owned read-only token session (cluster:r): the Codex auth tab
    // stays a summary with no writer controls, download or owner selector.
    const readerShell = pathname === "/reader";
    // A guest-owned mixed fine-scope token (catalog:rw + env:rw): no complete
    // guest preset is literally held, so the self-service dialog cannot mint
    // one (the server's subset rule is literal, not rw-implies-r).
    const mixedShell = pathname === "/mixed-token";
    if (pathname === "/__requests") {
        reply(res, requests);
        return;
    }
    if (pathname === "/__auth-hold") {
        authHoldMs = Number(url.searchParams.get("ms")) || 0;
        reply(res, {holdMs: authHoldMs});
        return;
    }
    if (pathname.startsWith("/static/")) {
        const path = resolve(root, "." + pathname.slice(7));
        if (!path.startsWith(root + "/")) {
            res.writeHead(403).end();
            return;
        }
        try {
            const content = await readFile(path);
            res.writeHead(200, {"Content-Type": mime[extname(path)] || "application/octet-stream"});
            res.end(content);
        } catch {
            res.writeHead(404).end();
        }
        return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    await new Promise((done) => req.on("end", done));
    requests.push({method: req.method, path: pathname + url.search, body, role,
        contentType: req.headers["content-type"] || ""});
    if (pathname.startsWith("/api/v1/cluster/openlan/connection")) {
        if (req.method === "GET") reply(res, olConnection);
        else if (pathname.endsWith("/create")) {
            olMissing = false;
            reply(res, {connected: true});
        } else if (olMissing) reply(res, {error: {code: "openlan_network_missing"}}, 422);
        else reply(res, {connected: true});
        return;
    }
    if (pathname === "/api/v1/cluster/openlan/plan") {
        const input = JSON.parse(body);
        const desired = olState(input.nodes);
        desired.openvpn = {...olVPN, listen: input.listen.replace(/^:/, "0.0.0.0:")};
        reply(res, {current: olCurrent, desired, revision: "test-plan"});
        return;
    }
    if (pathname === "/api/v1/cluster/openlan/lease") {
        assert.equal(req.method, "GET");
        reply(res, olLease);
        return;
    }
    if (pathname === "/api/v1/cluster/openlan/lease/renew") {
        assert.equal(req.method, "POST");
        assert.deepEqual(JSON.parse(body), {leaseTime: olLease.leaseTime, renewDate:"2027-01-15"});
        olLease.leaseTime = "2027-01-15T10:00:00Z";
        olLease.renewal = {...olLease.renewal,baseDate:"2027-01-15",defaultDate:"2027-01-22"};
        reply(res, olLease);
        return;
    }
    if (pathname === "/api/v1/cluster/openlan/profile") {
        olLease = {account:"admin@polar", exists:true, expired:false, leaseTime:"2027-01-02T10:00:00Z",
            renewal: {baseDate:"2027-01-02", defaultDate:"2027-01-09", maxDate:"2028-01-01"}};
        assert.equal(req.method, "POST");
        assert.equal(req.headers["x-polarstar-profile"], "rotate");
        res.writeHead(200, {"Content-Type":"application/x-openvpn-profile"});
        res.end("client\nremote 192.0.2.1 1194\n");
        return;
    }
    if (pathname === "/api/v1/cluster/openlan") {
        if (olMissing) return reply(res, {error: {code: "openlan_network_missing"}}, 422);
        if (req.method === "PUT") olCurrent = olState(JSON.parse(body).nodes);
        reply(res, olCurrent);
        return;
    }
    // Users stay administrator-only; a guest must never probe /api/user.
    // Audit is scoped for the guest password session below (own records only),
    // and guests get a self-service /api/v1/token surface for their account.
    if (role === "guest" && pathname === "/api/user") {
        reply(res, {error: {code: "forbidden", message: "administrator access required"}}, 403);
        return;
    }
    if (pathname === "/api/v1/token" || pathname.startsWith("/api/v1/token/")) {
        const caller = role === "admin" ? "admin" : "guest";
        const guest = role !== "admin";
        if (pathname === "/api/v1/token" && req.method === "GET") {
            const filter = url.searchParams.get("user") || "";
            if (guest) {
                if (filter && filter !== caller) {
                    reply(res, {error: {code: "forbidden",
                        message: "guests may only list tokens for their own account"}}, 403);
                    return;
                }
                const items = managerTokens.filter((item) => item.user === caller);
                reply(res, {items, total: items.length});
                return;
            }
            const items = filter ? managerTokens.filter((item) => item.user === filter) : managerTokens;
            reply(res, {items, total: items.length});
            return;
        }
        if (pathname === "/api/v1/token" && req.method === "POST") {
            const payload = JSON.parse(body || "{}");
            if (guest && payload.user && payload.user !== caller) {
                reply(res, {error: {code: "forbidden",
                    message: "guests may only create tokens for their own account"}}, 403);
                return;
            }
            const owner = guest ? caller : (payload.user || caller);
            if (guest) {
                const allowed = ["cluster-read", "env-automation", "owner-admin"];
                if ((payload.scopes || []).some((scope) => !allowed.includes(scope) &&
                    !Object.values(managerTokenScopes).flat().includes(scope))) {
                    reply(res, {error: {code: "forbidden",
                        message: "guest tokens may only create a subset of their own scopes"}}, 403);
                    return;
                }
            }
            const scopes = [];
            const groups = [];
            for (const value of payload.scopes || []) {
                if (managerTokenScopes[value]) {
                    groups.push(value);
                    for (const scope of managerTokenScopes[value]) {
                        if (!scopes.includes(scope)) {
                            scopes.push(scope);
                        }
                    }
                } else if (!scopes.includes(value)) {
                    scopes.push(value);
                }
            }
            if (!scopes.length) {
                scopes.push("cluster:r");
            }
            const created = {id: "t-" + (nextManagerTokenId++), name: payload.name || "token",
                user: owner, scopes, groups, createdAt: new Date().toISOString(),
                expires: payload.expires || ""};
            managerTokens.push(created);
            reply(res, Object.assign({token: "lst_test"}, created), 201);
            return;
        }
        if (pathname.startsWith("/api/v1/token/") && req.method === "DELETE") {
            const id = decodeURIComponent(pathname.slice("/api/v1/token/".length));
            const index = managerTokens.findIndex((item) => item.id === id);
            if (index < 0) {
                reply(res, {error: {code: "not_found", message: "token not found"}}, 404);
                return;
            }
            if (guest && managerTokens[index].user !== caller) {
                reply(res, {error: {code: "forbidden",
                    message: "guests may only revoke tokens for their own account"}}, 403);
                return;
            }
            managerTokens.splice(index, 1);
            reply(res, {message: "revoked"});
            return;
        }
    }
    if (pathname.startsWith("/api/v1/catalog/auth")) {
        const keyFor = (provider) => provider === "codex" ? "codex"
            : provider === "deepseek" ? "deepseek"
                : provider === "codex-lb" ? "codexLb" : "";
        // Auth is per account: ?user= selects the owner, defaulting to the
        // caller. Only the mock's admin identity may manage another account; a
        // guest token session is scoped to itself (owner "guest").
        const caller = role === "admin" ? "admin" : "guest";
        const requestedOwner = String(url.searchParams.get("user") || "").trim();
        if (requestedOwner && requestedOwner !== caller && role !== "admin") {
            reply(res, {error: {code: "forbidden",
                message: "administrator access required for another account"}}, 403);
            return;
        }
        const owner = requestedOwner || caller;
        const status = catalogAuthFor(owner);
        // The download is a zip attachment for the stored config of one
        // provider of the selected owner; an unconfigured provider is a 404.
        const download = pathname.match(/^\/api\/v1\/catalog\/auth\/([^/]+)\/download$/);
        if (req.method === "GET" && download) {
            const provider = decodeURIComponent(download[1]);
            const key = keyFor(provider);
            if (!key) {
                reply(res, {error: {code: "not_found", message: "unknown credential"}}, 404);
                return;
            }
            if (!status[key].configured) {
                reply(res, {error: {code: "auth_not_configured",
                    message: `${provider} is not configured for ${owner}`}}, 404);
                return;
            }
            res.writeHead(200, {
                "Content-Type": "application/zip",
                "Content-Disposition": `attachment; filename="lightstar-codex-auth-${provider}.zip"`,
                "Cache-Control": "no-store",
            });
            res.end(emptyZip);
            return;
        }
        if (req.method === "GET") {
            reply(res, status);
            return;
        }
        if (authHoldMs > 0) {
            await new Promise((done) => setTimeout(done, authHoldMs));
        }
        if (req.method === "PUT" && pathname === "/api/v1/catalog/auth/active") {
            const payload = JSON.parse(body || "{}");
            const key = keyFor(payload.provider);
            if (!key || !status[key].configured) {
                reply(res, {error: {code: "invalid_active_auth",
                    message: `${payload.provider} is not configured`}}, 422);
                return;
            }
            status.active = payload.provider;
            reply(res, status);
            return;
        }
        const parts = pathname.split("/").filter(Boolean);
        const isTest = req.method === "POST" && parts[parts.length - 1] === "test";
        const provider = isTest ? parts[parts.length - 2] : parts[parts.length - 1];
        const key = keyFor(provider);
        if (!key) {
            reply(res, {error: {code: "not_found", message: "unknown credential"}}, 404);
            return;
        }
        if (isTest) {
            const payload = JSON.parse(body || "{}");
            const entry = status[key] || {};
            if (provider === "deepseek" && String(payload.baseUrl || "").includes("fail")) {
                reply(res, {error: {code: "backend_test_failed",
                    message: "deepseek backend returned HTTP 503: no accounts available"}}, 502);
                return;
            }
            if (provider === "codex" && payload.authMode === "authjson" &&
                (!payload.content && entry.authMode !== "authjson" || "apiKey" in payload || "baseUrl" in payload)) {
                reply(res, {error: {code: "invalid_backend_test_config",
                    message: "codex api key auth is required"}}, 422);
                return;
            }
            const defaults = catalogAuthDefaults[key];
            reply(res, {
                ok: true,
                provider,
                model: payload.model || entry.model || defaults.model,
                reasoningEffort: payload.reasoningEffort || entry.reasoningEffort ||
                    defaults.reasoningEffort,
                baseUrl: payload.baseUrl || entry.baseUrl || defaults.baseUrl,
                latencyMs: 12,
            });
            return;
        }
        if (req.method === "PUT") {
            const payload = JSON.parse(body || "{}");
            const defaults = catalogAuthDefaults[key];
            const current = status[key] || emptyCatalogAuthEntry(key);
            const next = Object.assign({configured: true, updatedAt: new Date().toISOString()}, defaults);
            if (key === "codex") {
                const mode = payload.authMode ||
                    (payload.apiKey && !payload.content ? "apikey" : "authjson");
                next.authMode = mode;
                next.baseUrl = mode === "apikey"
                    ? (payload.baseUrl || current.baseUrl || defaults.baseUrl) : defaults.baseUrl;
                next.model = payload.model || current.model || defaults.model;
                next.reasoningEffort = payload.reasoningEffort || current.reasoningEffort ||
                    defaults.reasoningEffort;
            } else {
                next.baseUrl = payload.baseUrl || defaults.baseUrl;
                next.model = payload.model || defaults.model;
                next.reasoningEffort = payload.reasoningEffort || defaults.reasoningEffort;
            }
            status[key] = next;
            if (!status.active || !status[status.active].configured) {
                status.active = provider;
            }
        } else if (req.method === "DELETE") {
            status[key] = emptyCatalogAuthEntry(key);
            if (status.active === provider) {
                const fallback = ["codex", "deepseek", "codexLb"].find((name) =>
                    status[name].configured);
                status.active = fallback === "codex" ? "codex"
                    : fallback === "deepseek" ? "deepseek"
                        : fallback === "codexLb" ? "codex-lb" : "";
            }
        }
        reply(res, status);
        return;
    }
    if (pathname === "/api/v1/cluster/catalog/copy" && req.method === "POST") {
        copyPolls = 0;
        const payload = JSON.parse(body || "{}");
        // An unknown target datastore is rejected before the task is created;
        // the dialog must show the manager message and keep the form usable.
        if (payload.datastore === "bad-store") {
            reply(res, {error: {code: "invalid_datastore",
                message: "datastore bad-store does not exist on node-b"}}, 422);
            return;
        }
        const groups = Array.isArray(payload.groups) ? payload.groups : [];
        reply(res, {taskId: "ct-copy-1", sources: groups.map((group) => group.source),
            target: payload.target, state: "pending"}, 202);
        return;
    }
    // Catalog create dialogs post through the manager's node proxy. The bodies
    // are asserted from the recorded request log.
    if (req.method === "POST" && pathname.startsWith("/api/v1/nodes/") &&
        pathname.includes("/proxy/api/v1/")) {
        if (pathname.endsWith("/proxy/api/v1/image/upload")) {
            reply(res, {name: "tiny", datastore: "datastore@01", file: "tiny.img",
                format: "qcow2", size: 4, sha256: "tiny-sum"}, 201);
            return;
        }
        if (pathname.endsWith("/proxy/api/v1/image")) {
            reply(res, {name: "registered", datastore: "datastore@01",
                file: "images/base.qcow2", format: "qcow2", size: 8}, 201);
            return;
        }
        if (pathname.endsWith("/proxy/api/v1/template")) {
            reply(res, {name: "tpl-new", version: "v1", image: "ubuntu"}, 201);
            return;
        }
        if (pathname.endsWith("/proxy/api/v1/secret")) {
            const payload = JSON.parse(body || "{}");
            if (payload.type === "ssh_public_key") {
                reply(res, {name: payload.name, type: "ssh_public_key",
                    publicKey: payload.publicKey, fingerprint: "SHA256:imported"}, 201);
            } else {
                reply(res, {name: payload.name, type: "ssh_deploy_key",
                    publicKey: "ssh-ed25519 AAAAGENERATED new-key", fingerprint: "SHA256:generated"}, 201);
            }
            return;
        }
    }
    // The image gains a reference after the list was loaded, while the
    // template is already marked protected when the dialog opens.
    if (req.method === "DELETE" && pathname.startsWith("/api/v1/nodes/") &&
        pathname.includes("/proxy/api/v1/")) {
        const forced = url.searchParams.get("force") === "true";
        if (!forced && pathname.endsWith("/proxy/api/v1/template/rocky-9")) {
            reply(res, {error: {code: "protected", message: "template is protected; pass force=true"}}, 409);
            return;
        }
        if (!forced && pathname.endsWith("/proxy/api/v1/image/ubuntu")) {
            reply(res, {error: {code: "in_use", message: "image is used by template ubuntu-24.04"}}, 409);
            return;
        }
        reply(res, {message: "deleted"});
        return;
    }
    if (req.method === "POST" && pathname === "/api/v1/cluster/environments/env-1/renew") {
        assert.equal(JSON.parse(body).ttl, "90d");
        environments[0].expiresAt = new Date(Date.now() + 90 * 86400000).toISOString();
        reply(res, {expiresAt: environments[0].expiresAt});
        return;
    }
    // Cluster environments: the create dialog posts the definition and the
    // manager answers 202 with the ct- task that builds the member guest. The
    // detail page follows that task; a delete while it is still running is
    // refused with 409 until the task finishes.
    if (req.method === "POST" && pathname === "/api/v1/cluster/environments") {
        const payload = JSON.parse(body || "{}");
        reply(res, {taskId: "ct-env-1", name: payload.name, state: "pending"}, 202);
        return;
    }
    if (req.method === "POST" && pathname.startsWith("/api/v1/cluster/environments/") &&
        pathname.endsWith("/clone")) {
        const source = decodeURIComponent(pathname.split("/")[5] || "");
        const payload = JSON.parse(body || "{}");
        reply(res, {taskId: "ct-clone-1", name: payload.name, source, state: "pending"}, 202);
        return;
    }
    if (req.method === "POST" && pathname.startsWith("/api/v1/cluster/environments/") &&
        pathname.endsWith("/retry")) {
        const name = decodeURIComponent(pathname.split("/")[5] || "");
        if (name === "env-failed") {
            failedEnvironment.state = "creating";
            failedEnvironment.taskId = "ct-retry-1";
            failedEnvironment.error = "";
            reply(res, {taskId: "ct-retry-1", name, state: "pending"}, 202);
            return;
        }
        reply(res, {error: {code: "environment_not_retryable",
            message: "environment is ready; only a failed environment can be retried"}}, 409);
        return;
    }
    if (req.method === "POST" && pathname === "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/export") {
        const payload = JSON.parse(body || "{}");
        reply(res, {
            name: payload.name, datastore: payload.datastore,
            file: payload.file || `${payload.name}.img`, format: "qcow2",
        }, 201);
        return;
    }
    if (req.method === "POST" && pathname.startsWith("/api/v1/nodes/") &&
        pathname.endsWith("/proxy/api/v1/environment/preflight")) {
        const node = decodeURIComponent(pathname.split("/")[4] || "");
        const payload = JSON.parse(body || "{}");
        preflightRequests.push({node, body: payload});
        if (preflightFailure) {
            reply(res, {error: {code: "project_unreachable", message: "Permission denied (publickey)"}}, 422);
        } else if (String(payload.url || "").includes("star-auto")) {
            reply(res, {ok: true, branches: ["auto-main", "dev"]});
        } else {
            reply(res, {ok: true, branches: ["main", "dev"]});
        }
        return;
    }
    if (req.method === "DELETE" && pathname === "/api/v1/cluster/environments/env-busy") {
        reply(res, {error: {code: "environment_busy",
            message: "environment operation is still running"}}, 409);
        return;
    }
    if (["/api/v1/nodes/node-b/proxy/api/v1/instance/g-local/bundle",
        "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/bundle",
        "/api/v1/nodes/node-b/proxy/api/v1/instance/g-4/bundle",
        "/api/v1/nodes/node-a/proxy/api/v1/instance/g-4/bundle",
        "/api/v1/nodes/node-a/proxy/api/v1/instance/g-9/bundle"].includes(pathname)) {
        const items = memberBundles.get(pathname) || [];
        if (req.method === "GET") {
            reply(res, {items});
            return;
        }
        if (pathname.includes("/g-4/") && failSecondCapture) {
            failSecondCapture = false;
            reply(res, {error: {message: "node <busy>"}}, 503);
            return;
        }
        const bundle = {id: "bundle-" + (items.length + 1), reason: url.searchParams.get("reason"),
            createdAt: "2026-12-14T10:00:00+08:00", snapshotId: "snapshot-1",
            entries: [{name: "console.log", size: 128, sha256: "a".repeat(64)}]};
        memberBundles.set(pathname, [bundle, ...items]);
        reply(res, bundle, 201);
        return;
    }
    if (req.method === "DELETE" && pathname === "/api/v1/cluster/networks/net-a" &&
        url.searchParams.get("force") !== "true") {
        reply(res, {error: {code: "network_in_use", network: "net-a", templates: ["dev", "qa"],
            message: "network still in use", forceAllowed: true}}, 409);
        return;
    }
    if (req.method === "PUT" && pathname === "/api/v1/cluster/networks/net-a/dns") {
        const config = JSON.parse(body);
        if (config.dns.includes("invalid")) {
            reply(res, {error: {message: "invalid DNS server"}}, 400);
            return;
        }
        Object.assign(networks[0], config);
        reply(res, {code: 0, message: "success"});
        return;
    }
    if (req.method !== "GET") {
        // One datastore and one volume removal fail so the partial-failure
        // summary can be verified on both tables.
        if (pathname.includes("/datastores/store-b")) {
            reply(res, {error: {code: "datastore_delete_failed", message: "pool is in use"}}, 500);
            return;
        }
        if (pathname.includes("/volumes/vol-2")) {
            reply(res, {error: {code: "volume_in_use", message: "volume in use"}}, 409);
            return;
        }
        reply(res, {code: 0, message: "success"});
        return;
    }
    if (pathname === "/api/v1/cluster/datastores/store-a") {
        reply(res, {name: "store-a", type: "dir", state: "running", capacity: 1000,
            available: 400, allocation: 600, uuid: "ds-a", source: "/lightstar/datastore/01", autostart: false});
        return;
    }
    if (pathname === "/api/v1/cluster/datastores/store-a/stats") {
        // The sparkline asks for 1h; the zoom dialog can ask for 6h/24h and
        // gets a coarser series, exactly like the node's downsampling.
        const range = url.searchParams.get("range") || "1h";
        const step = range === "24h" ? 300 : range === "6h" ? 60 : 30;
        const end = 1765600000;
        reply(res, {name: "store-a", capacity: 1000, used: 600, available: 400, pct: 60,
            start: end - 3600, end, step, points: [
                {t: end - 2 * step, used: 550, pct: 55},
                {t: end - step, used: 600, pct: 60},
            ]});
        return;
    }
    if (pathname === "/api/v1/cluster/datastores/store-a/volumes") {
        if (url.searchParams.get("directory") === "dir-1") {
            reply(res, {metadata: meta(), items: [
                {name: "nested.img", type: "file", capacity: 104857600, allocation: 52428800,
                    modifiedAt: "2026-12-13T08:30:00+08:00"},
            ]});
            return;
        }
        reply(res, {metadata: meta(), items: [
            {name: "dir-1", type: "dir", modifiedAt: "2026-12-12T09:00:00+08:00"},
            {name: "vol-1", type: "file", capacity: 104857600, allocation: 52428800,
                modifiedAt: "2026-12-13T10:00:00+08:00"},
            {name: "vol-2", type: "file", capacity: 209715200, allocation: 104857600,
                modifiedAt: "2026-12-13T11:15:00+08:00"},
        ]});
        return;
    }
    // The manager CSV export streams every filtered record; paging is not
    // forwarded, so the link only carries the filters.
    if (pathname === "/api/audit/export") {
        const params = new URLSearchParams(url.searchParams);
        const guest = role === "guest";
        if (guest) {
            params.set("user", "guest");
        }
        const rows = auditRows(params, guest ? guestAuditRecords : auditRecords);
        const lines = [["Date", "User", "Action", "Method", "URL", "Target", "Node",
            "RequestId", "Status", "Result", "Client"].join(",")];
        for (const row of rows) {
            lines.push([row.date, row.user, row.action, row.method, row.url, row.target,
                row.node, row.requestId, row.status, row.result, row.client].join(","));
        }
        res.writeHead(200, {"Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="audit-20261213-100000.csv"'});
        res.end(lines.join("\n") + "\n");
        return;
    }
    switch (pathname) {
    case "/api/v1/cluster/instances/g-1":
        reply(res, {
            node: "node-a", uuid: "g-1", name: "db-1", state: "shutoff",
            maxCpu: 2, maxMem: 1048576, owner: "admin", title: "database",
            type: "qemu", arch: "x86_64", createdAt: "2026-12-13T10:00:00+08:00",
            disks: [{name: "/lightstar/datastore/01/db-1.img", source: "/lightstar/datastore/01/db-1.img",
                bus: "virtio", device: "disk", format: "qcow2", addrType: "pci",
                addrBus: 0, addrSlot: 4, addrFunc: 0,
                volume: {capacity: 1073741824, allocation: 536870912}}],
            interfaces: [
                {seq: "0", address: "52:54:00:00:00:01", network: "net-a",
                    type: "network", model: "virtio", ipaddr: "192.168.122.10"},
                {seq: "1", address: "52:54:00:cf:c8:16", network: "k8s-net", source: "vr-10001",
                    type: "bridge", model: "virtio", ipaddr: "10.77.0.2"},
            ],
            graphics: [],
        });
        return;
    case "/api/v1/cluster/instances/g-9":
        reply(res, {
            node: "node-a", uuid: "g-9", name: "owned-1", state: "running",
            maxCpu: 2, maxMem: 1048576, owner: "guest", title: "owned guest",
            type: "qemu", arch: "x86_64", createdAt: "2026-12-13T10:00:00+08:00",
            disks: [], interfaces: [],
            graphics: [{type: "vnc", password: "secret"}],
        });
        return;
    case "/api/v1/cluster/instances/g-9/snapshots":
        reply(res, {metadata: meta(), items: []});
        return;
    case "/api/v1/cluster/instances/g-9/usage":
        reply(res, {items: [{cpu: 1, memUsed: 1024, memTotal: 1048576}]});
        return;
    case "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/diagnostics":
        reply(res, {errorClass: "none", envSide: false, stage: "runtime",
            detail: "guest is healthy", capturedAt: "2026-12-14T10:00:00+08:00"});
        return;
    case "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/logs":
        reply(res, {items: [{name: "console", kind: "console", size: 1234,
            sha256: "abcdef0123456789", updatedAt: "2026-12-14T10:00:00+08:00"}], notes: []});
        return;
    case "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/logs/console":
        res.writeHead(200, {"Content-Type": "text/plain"});
        res.end("boot log line\n");
        return;
    case "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/diff":
        reply(res, {equal: true, changes: [], checks: [], generatedAt: "2026-12-14T10:00:00+08:00"});
        return;
    case "/api/v1/cluster/instances/g-1/snapshots":
        reply(res, {metadata: meta(), items: [
            {name: "clean", state: "shutoff", isCurrent: true, uptime: "—"},
        ]});
        return;
    case "/api/v1/cluster/instances/g-1/usage":
        reply(res, {items: [{cpu: 12.5, memUsed: 524288, memTotal: 1048576}]});
        return;
    case "/api/v1/cluster/instances/g-3/usage": {
        const at = Math.floor(Date.now() / 1000);
        reply(res, {at, items: [{uuid: "g-3", state: "running", vcpu: 4, cpu: 23.5,
            memUsed: 1536, memTotal: 4096, diskRead: 2097152, diskWrite: 524288, at}]});
        return;
    }
    case "/api/v1/cluster/instances/g-1/ssh":
        // This node has no WebSSH link.
        reply(res, {host: "192.168.122.10", port: 22, user: "root"});
        return;
    case "/api/v1/cluster/instances/g-9/ssh":
        reply(res, {host: "192.168.122.10", port: 22, user: "root",
            command: "ssh root@192.168.122.10",
            knownHosts: "192.168.122.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA test\n",
            webssh: "/static/sshy/index.html?target=192.168.122.10%3A22&user=root"});
        return;
    case "/api/v1/cluster/networks/net-a":
        reply(res, {...networks[0], type: "", prefix: "24", netmask: "255.255.255.0",
            suggestedRange: {start: "192.168.122.2", end: "192.168.122.254"}, suggestedPool: 253,
            uuid: "net-a-uuid", autostart: true});
        return;
    case "/api/v1/cluster/networks/net-a/ports":
        reply(res, {metadata: meta(), items: [
            {domain: {name: "db-1"}, device: "vnet0", address: "52:54:00:00:00:01",
                ipaddr: "192.168.122.10", model: "virtio", type: "network", source: "virbr0"},
        ]});
        return;
    case "/api/v1/cluster/networks/net-a/leases":
        reply(res, {metadata: meta(), items: [
            {ipAddr: "192.168.122.10", mac: "52:54:00:00:00:01", hostname: "db-1", prefix: 24, type: 0},
        ]});
        return;
    case "/api/v1/cluster/networks/net-a/stats": {
        const range = url.searchParams.get("range") || "1h";
        const step = range === "24h" ? 300 : range === "6h" ? 60 : 30;
        const end = 1765600000;
        reply(res, {ports: {total: 1, active: 1}, leases: {used: 1, pool: 0},
            rx: 1024, tx: 2048, start: end - 3600, end, step, points: [
                {t: end - 2 * step, rx: 512, tx: 1024},
                {t: end - step, rx: 1024, tx: 2048},
            ]});
        return;
    }
    case "/api/v1/cluster/environments/k8s-dev":
        reply(res, {...environments[0], name: "k8s-dev", members: [
            {name: "master", node: "node-a", template: "ubuntu-24.04", labels: {master: "true", note: "x,y", nodes: "2"}},
            {name: "worker", node: "node-b", template: "rocky-9", labels: {worker: "true", nodes: "2"}},
        ]});
        return;
    case "/api/v1/cluster/environments/env-1":
        reply(res, environments[0]);
        return;
    case "/api/v1/cluster/environments/env-guest":
        reply(res, guestOwnedEnvironment);
        return;
    case "/api/v1/cluster/environments/env-1/log":
        if (url.searchParams.get("member") === "env-1-b") {
            reply(res, {name: "env-1", bootstrap: {stage: "post-create", state: "failed", exitCode: 42},
                truncated: true, log: "worker bootstrap failed"});
            return;
        }
        reply(res, {name: "env-1", bootstrap: {stage: "clone", state: "done", exitCode: 0},
            log: "\u001b[93mclone finished\u001b[0m <b>output</b>\n" + memberLog});
        return;
    case "/api/v1/cluster/environments/env-busy":
        reply(res, {managed: true, name: "env-busy", node: "node-a", owner: "alice",
            template: "ubuntu-24.04", state: "creating", taskId: "t-busy", clone: "linked",
            createdAt: "2026-12-13T12:00:00+08:00",
            project: {url: "https://github.com/acme/busy"},
            members: []});
        return;
    case "/api/v1/cluster/environments/env-failed":
        reply(res, failedEnvironment);
        return;
    case "/api/v1/cluster/tasks/t-busy":
        reply(res, {id: "t-busy", state: "running", stage: "guest", progress: 40});
        return;
    case "/api/v1/cluster/tasks/t-failed":
        reply(res, {id: "t-failed", state: "failed", stage: "guest", progress: 60,
            error: "clone failed"});
        return;
    case "/api/v1/cluster/tasks/ct-retry-1":
        reply(res, {id: "ct-retry-1", state: "running", stage: "create", progress: 20});
        return;
    case "/api/v1/cluster/tasks/t-1":
        reply(res, {id: "t-1", state: "done", progress: 100});
        return;
    case "/api/v1/cluster/tasks/ct-copy-1": {
        copyPolls += 1;
        const done = copyPolls >= 3;
        reply(res, {
            id: "ct-copy-1", op: "cluster.catalog.copy", target: "node-a -> node-b",
            state: done ? "done" : "running",
            stage: done ? "done" : "images",
            progress: done ? 100 : 40,
            errorCode: done ? "partial_failure" : "",
            items: done ? copyDoneItems : copyRunningItems,
        });
        return;
    }
    case "/api/v1/cluster/instances":
        reply(res, {
            metadata: meta(),
            // The guest password shell sees one of its own guests; the admin
            // shell keeps the same row owned by another account.
            items: role === "guest"
                ? guests.map((g) => g.uuid === "g-3" ? Object.assign({}, g, {owner: "guest"}) : g)
                : guests,
        });
        return;
    case "/api/v1/cluster/networks": {
        if (olVisible) {
            reply(res, {metadata: meta(), items: Object.entries(olNodes).map(([node, n]) => ({
                node, name: "private", mode: "nat", state: "active", address: n.prefix.replace(".0/24", ".1"),
                netmask: "255.255.255.0",
            }))});
            return;
        }
        const node = url.searchParams.get("node");
        if (!node) {
            reply(res, {metadata: meta(), suggestedSubnets: ["10.77.1.0/24"], items: networks});
            return;
        }
        const items = networks.filter((item) => item.node === node).concat(
            vxlanNetworks.filter((item) => (item.segments || []).some((segment) => segment.node === node)));
        reply(res, {metadata: meta(), items});
        return;
    }
    case "/api/v1/cluster/datastores":
        reply(res, {metadata: meta(), items: datastores});
        return;
    case "/api/v1/cluster/environments":
        reply(res, {metadata: meta(), suggestedSubnets: ["10.77.1.0/24", "10.77.2.0/24", "10.77.3.0/24"], items: role === "guest" ? environments.concat([guestOwnedEnvironment]) : environments});
        return;
    case "/api/v1/nodes":
        reply(res, {items: [
            {name: "node-a", status: {state: "ready"}, labels: {site: "lab", gpu: "a100"}},
            {name: "node-b", status: {state: nodeBState}},
        ]});
        return;
    case "/api/v1/cluster/health":
        reply(res, {});
        return;
    case "/api/v1/cluster/templates":
        reply(res, {items: [
            {node: "node-a", name: "ubuntu-24.04", image: "ubuntu", arch: "aarch64", version: "v1",
                owner: "admin", defaultCpu: 2, defaultMem: 2048, protected: false,
                osFamily: "ubuntu", defaultUser: "ubuntu", minDisk: "10GiB",
                createdAt: "2026-12-13T10:00:00+08:00",
                interfaces: [{network: "net-a", source: "old-br", model: "virtio"}, {network: "lab", source: "vr-10000", model: "virtio"}]},
            {node: "node-b", name: "rocky-9", image: "rocky", arch: "x86_64", version: "v1",
                owner: "admin", defaultCpu: 4, defaultMem: 4096, protected: true,
                osFamily: "rocky", defaultUser: "root", createdAt: "2026-12-13T11:00:00+08:00",
                interfaces: [{source: "virbr1", model: "virtio"}]},
            {node: "node-a", name: "ubuntu-24.10", image: "ubuntu", version: "v1",
                owner: "guest", defaultCpu: 2, defaultMem: 2048, protected: false,
                osFamily: "ubuntu", defaultUser: "ubuntu", minDisk: "10GiB",
                createdAt: "2026-12-13T09:00:00+08:00",
                interfaces: [{source: "virbr0", model: "virtio"}]},
        ]});
        return;
    case "/api/v1/cluster/images":
        reply(res, {items: [
            {node: "node-a", name: "ubuntu", datastore: "datastore@01", file: "ubuntu.img", arch: "aarch64",
                owner: "guest", format: "qcow2", size: 104857600, sha256: "abc123", osFamily: "ubuntu",
                defaultUser: "ubuntu", createdAt: "2026-12-13T10:00:00+08:00"},
        ]});
        return;
    case "/api/v1/cluster/secrets":
        reply(res, {items: [
            {node: "node-a", name: "ci-key", type: "ssh_deploy_key", owner: "admin", public: false,
                fingerprint: "SHA256:abc", createdAt: "2026-12-13T10:00:00+08:00",
                publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA ci-key"},
            {node: "node-a", name: "login-key", type: "ssh_public_key", owner: "guest", public: true,
                fingerprint: "SHA256:login", createdAt: "2026-12-13T10:05:00+08:00",
                publicKey: "ssh-ed25519 AAAALOGIN login@test"},
        ]});
        return;
    case "/api/v1/nodes/node-a/facts":
        reply(res, {node: "node-a", cpu: {
            arch: "aarch64", cores: 8, threads: 16, utilPercent: 28.7, utilSampledAt: new Date().toISOString()},
            memory: {totalMiB: 16384, availableMiB: 6144, usedPercent: 62.5},
            storage: [
                {name: "datastore@01", totalGiB: 500, freeGiB: 200},
                {name: "datastore@02", totalGiB: 300, freeGiB: 240},
            ],
            instances: {allocCpu: 4, allocMemMiB: 4096}});
        return;
    case "/api/v1/nodes/node-b/facts":
        reply(res, {node: "node-b", cpu: {model: "Xeon", cores: 4, threads: 8, utilPercent: 0},
            memory: {totalMiB: 8192, freeMiB: 6144},
            storage: [{name: "datastore@01", totalGiB: 1000, freeGiB: 600}],
            instances: {allocCpu: 2, allocMemMiB: 2048}});
        return;
    case "/api/v1/nodes/node-a/proxy/api/datastore":
        reply(res, {items: [
            {name: "datastore@01", state: "running"},
            {name: "stopped@01", state: "stopped"},
        ]});
        return;
    case "/api/v1/nodes/node-b/proxy/api/datastore":
        reply(res, {items: [{name: "store-b", state: "active"}]});
        return;
    case "/api/v1/nodes/node-a/proxy/api/v1/image":
        reply(res, {items: [{name: "ubuntu"}, {name: "rocky"}]});
        return;
    case "/api/v1/nodes/node-b/proxy/api/v1/image":
        reply(res, {items: []});
        return;
    case "/api/v1/nodes/node-a/proxy/api/v1/node/images/ubuntu/data":
        res.writeHead(200, {"Content-Type": "application/octet-stream",
            "Content-Disposition": 'attachment; filename="ubuntu.img"'});
        res.end("image-bytes");
        return;
    case "/api/v1/nodes/node-a/proxy/api/v1/secret/ci-key/public-key":
        res.writeHead(200, {"Content-Type": "application/octet-stream",
            "Content-Disposition": 'attachment; filename="ci-key.pub"'});
        res.end("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA test\n");
        return;
    case "/api/v1/cluster/tasks":
        reply(res, {items: [
            {id: "ct-copy-1", op: "cluster.catalog.copy", target: "node-a -> node-b",
                state: "done", progress: 100, user: "admin", stage: "done",
                createdAt: "2026-12-13T10:30:00+08:00", startedAt: "2026-12-13T10:30:01+08:00",
                finishedAt: "2026-12-13T10:30:05+08:00", items: ["image/escore: created"]},
            {id: "ct-env-1", op: "cluster.environment.create", target: "env-1",
                state: "running", progress: 50, createdAt: "2026-12-13T10:40:00+08:00"},
        ], total: 2});
        return;
    case "/api/v1/cluster/node-tasks":
        reply(res, {items: [
            {node: "node-a", id: "t-1", op: "environment.create", target: "env-1",
                state: "done", progress: 100, createdAt: "2026-12-13T10:00:00+08:00"},
            {node: "node-a", id: "t-2", op: "image.download", target: "ubuntu",
                state: "running", progress: 40, createdAt: "2026-12-13T10:10:00+08:00"},
            {node: "node-b", id: "t-3", op: "instance.create", target: "web-1",
                state: "failed", progress: 60, createdAt: "2026-12-13T10:20:00+08:00",
                error: "clone failed"},
        ]});
        return;
    case "/api/audit/meta":
        if (role === "guest") {
            reply(res, {users: ["guest"], actions: guestAuditActions, nodes: guestAuditNodes});
        } else {
            reply(res, {users: ["admin", "alice", "bob"], actions: auditActions,
                nodes: ["node-a", "node-b"]});
        }
        return;
    case "/api/audit": {
        const params = new URLSearchParams(url.searchParams);
        const guest = role === "guest";
        if (guest) {
            params.set("user", "guest");
        }
        const rows = auditRows(params, guest ? guestAuditRecords : auditRecords);
        const limit = Number(params.get("limit")) || 50;
        const offset = Number(params.get("offset")) || 0;
        const page = rows.slice(offset, offset + limit);
        reply(res, {items: page, metadata: {size: page.length, total: rows.length, offset}});
        return;
    }
    case "/api/user":
        reply(res, {items: [
            {name: "admin", type: "admin", authVersion: "v1"},
            {name: "bob", type: "guest", authVersion: "v1", instances: ["g-1"]},
        ]});
        return;
    case "/api/health":
        res.writeHead(200).end("ok");
        return;
    }
    const headers = {"Content-Type": "text/html; charset=utf-8"};
    if (guestShell || ownerAdminShell || readerShell || mixedShell) {
        headers["Set-Cookie"] = "polarstar-role=guest; Path=/";
    }
    res.writeHead(200, headers);
    res.end(renderShell(guestShell || ownerAdminShell || readerShell || mixedShell ? "guest" : role,
        pathname === "/runner" ? "catalog:r env:rw"
            : ownerAdminShell ? "catalog:rw image:rw guest:rw network:rw"
                : readerShell ? "cluster:r"
                    : mixedShell ? "catalog:rw env:rw" : ""));
});

const profile = await mkdtemp(resolve(tmpdir(), "polarstar-batch-"));
let chrome, ws;
let browserErrors = 0;
try {
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${server.address().port}/#/guests`;
    const guestUrl = `http://127.0.0.1:${server.address().port}/guest/#/guests`;
    chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", ...chromeFlags, "--no-first-run",
        "--no-default-browser-check", "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1", "--disable-background-networking",
        `--user-data-dir=${profile}`, "about:blank"], {stdio: ["ignore", "ignore", "pipe"]});
    const endpoint = await new Promise((done, fail) => {
        const timeout = setTimeout(() => fail(new Error("Chrome startup timed out")), 15000);
        let output = "";
        chrome.once("error", (error) => { clearTimeout(timeout); fail(error); });
        chrome.stderr.on("data", (chunk) => {
            output += chunk;
            const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
            if (match) { clearTimeout(timeout); done(match[1]); }
        });
    });
    ws = new WebSocket(endpoint);
    await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
    let serial = 0;
    const pending = new Map();
    ws.onmessage = ({data}) => {
        const message = JSON.parse(data);
        if (message.method === "Runtime.exceptionThrown") {
            browserErrors += 1;
            console.error("Browser error:", message.params.exceptionDetails.exception?.description ||
                message.params.exceptionDetails.text);
        }
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        clearTimeout(entry.timeout);
        if (message.error) entry.fail(new Error(JSON.stringify(message.error)));
        else entry.done(message.result);
    };
    const send = (method, params = {}, sessionId) => new Promise((done, fail) => {
        const id = ++serial;
        const timeout = setTimeout(() => { pending.delete(id); fail(new Error(method + " timed out")); }, 15000);
        pending.set(id, {done, fail, timeout});
        ws.send(JSON.stringify({id, method, params, sessionId}));
    });
    const {targetId} = await send("Target.createTarget", {url: "about:blank"});
    const {sessionId} = await send("Target.attachToTarget", {targetId, flatten: true});
    await send("Runtime.enable", {}, sessionId);
    // Config downloads open a real zip attachment; keep the files inside the
    // throwaway profile instead of the user's Downloads folder.
    await send("Page.setDownloadBehavior", {behavior: "allow",
        downloadPath: resolve(profile, "downloads")}, sessionId);
    const evaluate = async (expression) => {
        const result = await send("Runtime.evaluate", {
            expression, awaitPromise: true, returnByValue: true}, sessionId);
        if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
        return result.result.value;
    };
    const waitFor = (expression) => evaluate(`(async () => {
        const deadline = Date.now() + 10000;
        for (;;) {
            let ready = false;
            try { ready = !!(${expression}); } catch (e) { ready = false; }
            if (ready) return true;
            if (Date.now() > deadline) throw new Error('Timed out: ' + ${JSON.stringify(expression)});
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    })()`);
    const check = async (name, expression) => {
        assert.equal(await evaluate(expression), true, name);
        console.log("PASS " + name);
    };
    const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const waitRequests = async (predicate, label) => {
        const deadline = Date.now() + 10000;
        for (;;) {
            const list = await evaluate("fetch('/__requests').then((r) => r.json())");
            if (predicate(list)) return list;
            if (Date.now() > deadline) {
                throw new Error("Timed out waiting for " + label + ": " + JSON.stringify(list));
            }
            await new Promise((done) => setTimeout(done, 50));
        }
    };
    const count = (list, method, part) => list.filter((item) =>
        item.method === method && item.path.includes(part)).length;
    const toastText = "($('#lightstar-toast').text() || '')";

    await send("Emulation.setDeviceMetricsOverride",
        {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
    await send("Page.navigate", {url}, sessionId);
    await waitFor("$('#table-body .js-row').length === 3");

    await check("rail shows the signed-in administrator", `
        $('#polarstar-user').length === 1 &&
        $('#polarstar-user-name').text() === 'admin' &&
        $('#polarstar-user-role').text() === 'Administrator' &&
        $('#polarstar-user-avatar').text() === 'A' &&
        ($('#polarstar-user').attr('title') || '').includes('Signed in as: admin')`);
    await check("server-rendered sidebar identity matches the hydrated admin shell", `
        fetch('/').then((r) => r.text()).then((html) =>
            html.includes('polarstar-side-user is-admin') &&
            html.includes('id="polarstar-user-avatar" aria-hidden="true">A<') &&
            html.includes('id="polarstar-user-role">Administrator<') &&
            html.includes('Signed in as: admin (Administrator)'))`);
    await check("the admin avatar opens one account menu", `
        $('#polarstar-user-avatar').css('background-color') === 'rgba(56, 189, 248, 0.22)' &&
        $('#polarstar-user-avatar').css('color') === 'rgb(186, 230, 253)' &&
        $('#polarstar-user').attr('aria-expanded') === 'false' &&
        !$('#polarstar-account-menu').is(':visible')`);
    await click("#polarstar-user");
    await check("the account menu groups About, version and logout", `
        $('#polarstar-user').attr('aria-expanded') === 'true' &&
        $('#polarstar-show-about').is(':visible') &&
        $('#polarstar-show-about small').text() === 'test' &&
        $('#polarstar-account-menu a[href="/ui/login"]').is(':visible')`);
    await click("#polarstar-show-about");
    await check("About opens over the active page and dismisses the menu", `
        $('#polarstar-about.show').attr('aria-label') === 'About PolarStar' &&
        !$('#polarstar-account-menu').is(':visible') &&
        location.hash === '#/guests' && $('#table-body .js-row').length === 3`);
    await click("#polarstar-about .close");
    await check("closing About restores focus without leaving a backdrop", `
        document.activeElement.id === 'polarstar-user' &&
        !$('#polarstar-about').is(':visible') && !$('.modal-backdrop').length`);

    await check("bulk bar is hidden until a row is selected", `
        $('#batch-bar').hasClass('d-none') && $('#batch-count').text() === '0 selected'`);

    await click("#on-all");
    await check("select-all takes the visible page", `
        $('#table-body .js-select:checked').length === 3 &&
        $('#batch-count').text() === '3 selected' && !$('#batch-bar').hasClass('d-none')`);
    await click("#on-all");
    await check("select-all can clear the page", `
        $('#table-body .js-select:checked').length === 0 && $('#batch-bar').hasClass('d-none')`);

    await evaluate(`$('#table-body .js-select').eq(0).prop('checked', true).trigger('change');
        $('#table-body .js-select').eq(1).prop('checked', true).trigger('change')`);
    await check("actions follow the selected states", `
        $('#batch-count').text() === '2 selected' &&
        !$('[data-batch-action=start]').prop('disabled') &&
        $('[data-batch-action=shutdown]').prop('disabled') &&
        !$('[data-batch-action=delete]').prop('disabled')`);
    await check("partial selection marks the header indeterminate", `
        $('#on-all').prop('indeterminate') === true && $('#on-all').prop('checked') === false`);

    await click('[data-batch-action=start]');
    let list = await waitRequests((value) => value.filter((item) => item.method === "POST").length === 2, "two start actions");
    {
        const posts = list.filter((item) => item.method === "POST");
        assert.equal(posts.length, 2, "two start actions");
        for (const post of posts) {
            const body = JSON.parse(post.body);
            assert.equal(body.action, "start", post.path);
            assert.match(post.path, /\/cluster\/instances\/(g-1|g-2)\/action/);
            assert.ok(["node-a", "node-b"].includes(body.node), post.body);
        }
    }
    console.log("PASS bulk start posts one action per selected guest");
    await waitFor("$('#lightstar-toast').text().includes('2 succeeded, 0 failed') && $('#batch-bar').hasClass('d-none')");
    console.log("PASS bulk result summary is shown and the selection is cleared");

    await evaluate(`$('#table-body .js-select').eq(2).prop('checked', true).trigger('change')`);
    await check("force off is offered for the running guest only", `
        !$('[data-batch-action=destroy]').prop('disabled') && $('[data-batch-action=start]').prop('disabled')`);
    await click('[data-batch-action=destroy]');
    await waitFor("$('#confirm-modal').hasClass('show')");
    await check("the confirmation names the batch target", `$('#confirm-modal').text().includes('1 × cache-1')`);
    await click('#confirm-modal [name=finish-btn]');
    list = await waitRequests((value) => value.filter((item) => item.method === "POST").length === 3, "destroy action");
    {
        const hit = list.filter((item) => item.method === "POST").find((item) =>
            item.path.includes("/instances/g-3/action") && JSON.parse(item.body).action === "destroy");
        assert.ok(hit, "confirmed force off did not post destroy: " + JSON.stringify(list));
    }
    console.log("PASS confirmed force off posts the destroy action");

    await evaluate(`$('#table-body .js-select').eq(0).prop('checked', true).trigger('change')`);
    await evaluate(`$('#filter').val('db').trigger('input')`);
    await check("filtering drops the selection", `
        $('#batch-bar').hasClass('d-none') && $('#table-body .js-row').length === 1`);

    olVisible = true;
    await click('[data-tab="networks"]');
    await waitFor("$('#access-lease').text().includes('admin@polar')");
    await check("Access Network and Virtual Networks have separate panels", `
        $('#index > #access-network.card + #page-card.card').length === 1 &&
        $('#access-network > .card-header #access-title').text().trim() === 'Access Network' &&
        $('#access-network > .card-body #access-status').length === 1 &&
        $('#page-card > .card-header .page-head-title').text().trim() === 'Virtual networks' &&
        $('#page-card > .card-body #table-body').length === 1`);
    await check("Access Network explains private access and offers the first profile", `
        $('#access-network .page-head-desc').text().includes('private network') &&
        $('#access-network .page-head-desc').text().includes('OpenLAN') &&
        $('#access-status').text().includes('192.168.232.0/24') && $('#access-status').text().includes('192.168.251.0/24') &&
        $('#access-lease #ol-download:visible').text().trim() === 'Download profile' &&
        $('#access-lease').text().includes('24 hours') && !$('#access-lease time').length`);
    await check("the network name is the only link to OpenLAN", `
        $('#access-status a#access-vpn:not(.btn)').text() === 'polar' &&
        !$('#access-network').text().includes('Manage Access') &&
        Math.abs($('#access-title').offset().left - $('#page-card .page-head-title').offset().left) < 1 &&
        $('#access-vpn').attr('href') === '#/openlan' && $('[href="#/openlan"]').length === 1 &&
        !$('#access-edit,#ol-renew').length`);
    await click("#access-lease #ol-download");
    await waitFor("$('#ol-download-title').text() === 'Download profile'");
    await click("#ol-download-modal [data-dismiss]");
    const originalRoutes = olCurrent.routes;
    olCurrent.routes = originalRoutes.concat([1, 2, 3, 4].map(n => ({prefix: '10.10.' + n + '.0/24'})));
    await click("#refresh");
    await waitFor("$('#access-routes').text().includes('+3')");
    await check("narrow access summaries wrap route pairs and count the remaining routes", `(() => {
        const block = $('#access-routes').css('width', '220px')[0];
        const routes = block.querySelectorAll('.text-nowrap');
        return routes.length === 3 && routes[1].offsetTop > routes[0].offsetTop &&
            block.scrollWidth <= block.clientWidth && routes[0].parentElement.textContent === 'node-a · 192.168.236.0/24';
    })()`);
    olCurrent.routes = originalRoutes;
    olMissing = true;
    await click("#refresh");
    await waitFor("$('#access-state').text().includes('Network polar is missing')");
    await check("a missing network keeps the management link and clears stale profile actions", `
        $('#access-vpn:visible').text() === 'polar' && !$('#access-lease,#access-routes,#ol-download').length`);
    olMissing = false;
    assert.ok(!requests.some(r => r.method !== "GET" && r.path.includes("/cluster/openlan")));
    const checkAccessButtons = selector => check("dark access actions in " + selector, `(() => {
        const buttons = $('${selector}').find('button:visible, a.btn:visible').get();
        return buttons.length > 0 && buttons.every(button => {
            const rgb = getComputedStyle(button).backgroundColor.match(/\\d+/g).slice(0, 3).map(Number);
            return button.classList.contains('btn-outline-dark') && Math.max(...rgb) < 70;
        });
    })()`);
    await click("#access-vpn");
    await waitFor("$('#ol-lease').text().includes('admin@polar')");
    await checkAccessButtons("#openlan");
    await click("#ol-edit");
    await waitFor("$('#ol-url').val() === 'https://127.0.0.1:10000'");
    await check("connection settings identify polar without disclosing stored credentials", `
        $('#ol-token').val() === '' && $('#ol-token').attr('type') === 'password' &&
        $('#ol-access-fields').text().includes('polar') && $('#ol-access-fields code').text() === '192.168.231.1/24' &&
        $('#ol-access-fields').text().includes('169.254.169.254/32')`);
    await evaluate("$('#ol-token').val('test.replace')");
    olMissing = true;
    await click("#ol-test");
    await waitFor("$('#ol-create').is(':visible')");
    assert.equal(count(requests, "POST", "/connection/create"), 0);
    await checkAccessButtons("#ol-connection");
    await click("#ol-create");
    await waitFor("$('#ol-feedback').text().includes('Network created')");
    await click("#ol-save");
    await waitFor("!$('#ol-connection').length && $('#ol-form input:checked').length === 2");
    assert.equal(JSON.parse(requests.find(r => r.method === "PUT" && r.path.endsWith("/openlan/connection")).body).token, "test.replace");

    await check("OpenLAN stays under Networks without a separate sidebar entry", `
        location.hash === '#/openlan' &&
        $('#polarstar-tabs [href="#/openlan"]').length === 0 &&
        $('#polarstar-tabs .active[aria-current=page]').attr('data-tab') === 'networks'`);
    await waitFor("$('#ol-lease').text().includes('admin@polar')");
    await check("OpenLAN identifies the signed-in account before issue and links back to Networks", `
        !$('#ol-account #ol-renew').length && $('#ol-account #ol-download:visible').text().trim() === 'Download profile' &&
        !$('#ol-lease').text().includes('create your account') && $('#ol-back').attr('href') === '#/networks' &&
        $('#ol-back .bi-arrow-left').length === 1`);
    const networkHeaderLayout = () => evaluate(`(() => {
        const header = document.querySelector('#openlan .card-header, #network-detail .card-header');
        return ['a[href="#/networks"]', '.page-mark', '.page-head-title', '#ol-refresh, #refresh'].map(selector => {
            const box = header.querySelector(selector).getBoundingClientRect();
            return [Math.round(box.left), Math.round(box.top + box.height / 2)];
        });
    })()`);
    const openLANHeader = await networkHeaderLayout();
    await click("#ol-download");
    await click("#ol-download-modal [data-dismiss]");
    assert.equal(count(requests, "POST", "/cluster/openlan/profile"), 0);
    await click("#ol-download");
    await checkAccessButtons("#ol-download-modal");
    await click("#ol-issue");
    await waitFor("!$('#ol-download-modal').length");
    await waitRequests(list => count(list, "POST", "/cluster/openlan/profile") === 1, "OpenVPN download");
    await waitFor("$('#ol-lease time').attr('datetime') === '2027-01-02T10:00:00Z'");
    const checkLeaseLayout = selector => check("expiry is secondary to the account in " + selector, `(() => {
        const row = $('${selector}');
        const account = row.find('strong')[0];
        const date = row.find('time')[0];
        return account.textContent === 'admin@polar' && row.text().includes('Lease expires') &&
            date.getBoundingClientRect().top >= account.getBoundingClientRect().bottom &&
            parseFloat(getComputedStyle(date).fontSize) < parseFloat(getComputedStyle(account).fontSize);
    })()`);
    await checkLeaseLayout('#ol-lease');
    await evaluate("$('#ol-listen').val(':1194')");
    await click("#ol-renew");
    await waitFor("$('#ol-renew-modal').is(':visible')");
    await checkAccessButtons("#ol-renew-modal");
    await check("renewal starts seven days after expiry and shows the server cap", `
        $('#ol-renew-days').val() === '7' && $('#ol-renew-date').val() === '2027-01-09' &&
        $('#ol-renew-date').attr('max') === '2028-01-01' && $('#ol-renew-days').attr('max') === '364'`);
    await evaluate("$('#ol-renew-date').val('2028-01-02').trigger('input')");
    await check("date beyond the year is blocked", "$('#ol-renew-confirm').is(':disabled')");
    await evaluate("$('#ol-renew-days').val('3.5').trigger('input')");
    await check("fractional duration is blocked", "$('#ol-renew-confirm').is(':disabled')");
    await evaluate("$('#ol-renew-days').val(364).trigger('input')");
    await check("last allowed day is selectable", "$('#ol-renew-date').val()==='2028-01-01' && !$('#ol-renew-confirm').prop('disabled')");
    await click("#ol-renew-modal [data-dismiss]");
    await waitFor("!$('#ol-renew-modal').length");
    assert.equal(count(requests, "POST", "/cluster/openlan/lease/renew"), 0);
    await click("#ol-renew");
    await evaluate("$('#ol-renew-date').val('2027-01-15').trigger('input')");
    await check("choosing a custom date updates days", "$('#ol-renew-days').val() === '13'");
    await click("#ol-renew-confirm");
    await waitFor("!$('#ol-renew-modal').length && $('#ol-lease time').attr('datetime') === '2027-01-15T10:00:00Z'");
    await check("lease renewal keeps the listener edit and existing profile", `
        $('#ol-listen').val() === ':1194' && $('#ol-lease').text().includes('Lease renewed')`);
    assert.equal(count(requests, "POST", "/cluster/openlan/lease/renew"), 1);
    assert.equal(count(requests, "POST", "/cluster/openlan/profile"), 1);
    await click("#ol-preview");
    await waitFor("$('#ol-review.show').text().includes('0.0.0.0:1194') && $('#ol-review').text().includes('all IPv4')");
    await check("OpenLAN preview separates the SNAT scope and value", "$('#ol-review').text().includes('scope · openvpn')");
    await checkAccessButtons("#ol-review");
    await click("#ol-review [data-dismiss]");
    await evaluate("$('#ol-listen').val('100.100.5.254:1194')");
    await check("OpenLAN shows the two routes and locks the host settings", `
        $('#ol-body').text().includes('100.100.5.254:1194') &&
        $('#ol-form').text().includes('Direct') && $('#ol-form').text().includes('100.100.5.250') &&
        $('#ol-subnet').prop('readOnly') && $('#ol-snat').prop('disabled') &&
        $('#ol-snat').val() === 'openvpn' && $('#ol-snat option:selected').text() === 'scope · openvpn' &&
        $('.ol-overview').text().includes('scope · openvpn')`);
    await click('#ol-form input[value="node-b"]');
    await click("#ol-preview");
    await waitFor("$('#ol-review.show').text().includes('− 192.168.251.0/24')");
    await click("#ol-review [data-dismiss]");
    assert.ok(!requests.some(r => r.method === "PUT" && r.path.endsWith("/cluster/openlan")));
    await click("#ol-preview");
    await waitFor("$('#ol-review.show #ol-confirm').length === 1");
    await checkAccessButtons("#ol-review");
    await click("#ol-confirm");
    await waitFor("$('#ol-form input:checked').length === 1 && $('#ol-message').hasClass('alert-success')");
    assert.deepEqual(JSON.parse(requests.find(r => r.method === "PUT" && r.path.endsWith("/cluster/openlan")).body),
        {nodes: ["node-a"], openvpnSubnet: olVPN.subnet, listen: olVPN.listen, snat: "openvpn", revision: "test-plan"});
    olVisible = false;
    await click("#ol-back");
    await waitFor("location.hash === '#/networks' && $('#access-lease time').attr('datetime') === '2027-01-15T10:00:00Z'");
    await checkLeaseLayout('#access-lease');
    await check("issued accounts can renew from Networks without rotating the profile", `
        $('#access-lease #ol-renew').is(':visible:enabled') && !$('#ol-lease,#ol-download,#ol-edit').length`);
    olLease = {account:"admin@polar", exists:true, expired:true, leaseTime:"2020-01-01T10:00:00Z"};
    await click("#refresh");
    await waitFor("$('#access-lease .text-danger time').attr('datetime') === '2020-01-01T10:00:00Z'");
    await check("expired accounts show a warning with their expiry", `
        $('#access-lease .text-danger').text().includes('Expired')`);
    olLease = {account:"admin@polar", exists:false, expired:false};
    await click("#refresh");
    await waitFor("$('#access-lease #ol-download').is(':visible')");
    await click("#access-lease #ol-download");
    await click("#ol-issue");
    await waitFor("$('#access-lease time').attr('datetime') === '2027-01-02T10:00:00Z'");
    await check("first download updates the lease on Networks without navigating away", `
        location.hash === '#/networks' && !$('#ol-download,#ol-download-modal').length &&
        $('#access-lease #ol-renew').is(':visible:enabled')`);
    await click("#access-lease #ol-renew");
    await waitFor("$('#ol-renew-modal').is(':visible') && $('#ol-renew-days').val() === '7'");
    await evaluate("$('#ol-renew-date').val('2027-01-15').trigger('input')");
    await click("#ol-renew-confirm");
    await waitFor("!$('#ol-renew-modal').length && $('#access-lease time').attr('datetime') === '2027-01-15T10:00:00Z'");
    await check("Networks refreshes the expiry in place after renewal", `
        location.hash === '#/networks' && $('#access-lease').text().includes('Lease renewed') &&
        $('#access-lease #ol-renew').is(':enabled')`);
    assert.equal(count(requests, "POST", "/cluster/openlan/profile"), 2);
    console.log("PASS OpenLAN previews and applies only confirmed route changes");
    await waitFor("$('#table-body .js-row').length === 2 && location.hash === '#/networks'");
    await evaluate(`$('#table-body .js-select').eq(1).prop('checked', true).trigger('change')`);
    await check("network bulk actions follow the state", `
        !$('[data-batch-action=start]').prop('disabled') && $('[data-batch-action=stop]').prop('disabled')`);
    await click('[data-batch-action=start]');
    list = await waitRequests((tally) => count(tally, "POST", "/networks/net-b/action") === 1, "network start");
    {
        const hit = list.filter((item) => item.method === "POST").find((item) =>
            item.path.includes("/networks/net-b/action") && JSON.parse(item.body).action === "start");
        assert.ok(hit, "network start was not forwarded: " + JSON.stringify(list));
    }
    console.log("PASS network start is forwarded");
    await waitFor("$('#table-body .js-select:checked').length === 0");

    await evaluate(`$('#table-body .js-select').eq(0).prop('checked', true).trigger('change')`);
    await click('[data-batch-action=delete]');
    await waitFor("$('#confirm-modal').hasClass('show')");
    await click('#confirm-modal [name=finish-btn]');
    list = await waitRequests((tally) => count(tally, "DELETE", "/networks/net-a") === 1, "network delete");
    {
        const hit = list.filter((item) => item.method === "DELETE").find((item) =>
            item.path.includes("/networks/net-a?node=node-a"));
        assert.ok(hit, "network delete was not forwarded: " + JSON.stringify(list));
    }
    await waitFor("$('#network-force-modal').hasClass('show')");
    await check("batch force removal lists the node and templates and requires consent", `
        $('#network-force-modal').text().includes('node-a / net-a') &&
        $('#network-force-modal').text().includes('dev, qa') &&
        $('#network-force-modal [name=finish-btn]').prop('disabled')`);
    await click("#network-force-modal [name=cancel-btn]");
    await waitFor("$('#network-force-modal').length === 0 && $('#table-body .js-select:checked').length === 0");
    assert.equal(count(await evaluate("fetch('/__requests').then((r) => r.json())"),
        "DELETE", "/networks/net-a"), 1);
    console.log("PASS network delete is forwarded with the owning node and cancellation prevents retry");

    await evaluate("location.hash = '#/datastores'");
    await waitFor("$('#table-body .js-row').length === 2 && location.hash === '#/datastores'");
    await click("#on-all");
    await click('[data-batch-action=delete]');
    await waitFor("$('#confirm-modal').hasClass('show')");
    await check("the datastore confirmation lists both pools", `$('#confirm-modal').text().includes('2 × store-a, store-b')`);
    await click('#confirm-modal [name=finish-btn]');
    list = await waitRequests((tally) => tally.filter((item) => item.method === "DELETE").length === 3, "datastore deletes");
    {
        const paths = list.filter((item) => item.method === "DELETE").map((item) => item.path);
        assert.ok(paths.some((path) => path.includes("/datastores/store-a?node=node-a")), JSON.stringify(paths));
        assert.ok(paths.some((path) => path.includes("/datastores/store-b?node=node-b")), JSON.stringify(paths));
    }
    console.log("PASS datastore deletes are forwarded per node");
    await waitFor(`${toastText}.includes('1 succeeded, 1 failed') && ${toastText}.includes('pool is in use')`);
    console.log("PASS partial failures are summarised with the first error");

    // Datastore detail: the volume tab has its own selection and batch delete.
    await evaluate("location.hash = '#/datastores/node-a/store-a'");
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 3");
    await check("the volume batch bar starts hidden", `$('#ds-volume-batch').hasClass('d-none')`);
    await check("the volume table shows a modified date per row", `
        $('#ds-volume-head th').last().text() === 'Modified at' &&
        $('#ds-volume-body tr[data-volume="vol-1"] td').length === 6 &&
        $('#ds-volume-body tr[data-volume="vol-1"]').text().includes('2026-12-13') &&
        $('#ds-volume-body tr[data-volume="dir-1"]').text().includes('2026-12-12')`);
    // The search box narrows the loaded listing by name, type or date; a
    // filtered repaint clears the selection so a hidden row cannot be deleted.
    await evaluate("$('#ds-volume-filter').val('vol-2').trigger('input')");
    await check("volume search narrows the listing by name", `
        $('#ds-volume-body tr[data-volume]').length === 1 &&
        $('#ds-volume-body tr[data-volume="vol-2"]').length === 1`);
    await click("#ds-volume-all");
    await check("select-all only covers the visible rows", `
        $('#ds-volume-count').text() === '1 selected'`);
    await evaluate("$('#ds-volume-filter').val('2026-12-12').trigger('input')");
    await check("volume search matches the modified date and clears the selection", `
        $('#ds-volume-body tr[data-volume]').length === 1 &&
        $('#ds-volume-body tr').text().includes('dir-1') &&
        $('#ds-volume-batch').hasClass('d-none')`);
    await evaluate("$('#ds-volume-filter').val('nope').trigger('input')");
    await check("volume search shows the empty state", `
        $('#ds-volume-body tr[data-volume]').length === 0 &&
        $('#ds-volume-body').text().includes('No matching entries')`);
    await evaluate("$('#ds-volume-filter').val('').trigger('input')");
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 3 && $('#ds-volume-batch').hasClass('d-none')");
    console.log("PASS volume search narrows by name and date and clears the selection");
    await click("#ds-volume-all");
    await check("volume select-all drives the batch bar", `
        $('#ds-volume-count').text() === '3 selected' &&
        $('#ds-volume-body .js-volume-select:checked').length === 3 &&
        !$('#ds-volume-delete').prop('disabled')`);
    await click("#ds-volume-delete");
    await waitFor("$('#confirm-modal').hasClass('show')");
    await check("the volume confirmation lists the batch", `$('#confirm-modal').text().includes('3 × dir-1, vol-1, vol-2')`);
    await click('#confirm-modal [name=finish-btn]');
    list = await waitRequests((tally) => {
        const paths = tally.filter((item) => item.method === "DELETE").map((item) => item.path);
        return paths.some((path) => path.includes("/volumes/vol-1?")) &&
            paths.some((path) => path.includes("/volumes/vol-2?"));
    }, "volume deletes");
    {
        const paths = list.filter((item) => item.method === "DELETE").map((item) => item.path);
        assert.ok(paths.some((path) => path.includes("/datastores/store-a/volumes/vol-1?node=node-a")), JSON.stringify(paths));
        assert.ok(paths.some((path) => path.includes("/datastores/store-a/volumes/vol-2?node=node-a")), JSON.stringify(paths));
    }
    console.log("PASS volume deletes are forwarded per node");
    await waitFor(`${toastText}.includes('1 succeeded, 1 failed') && ${toastText}.includes('volume in use')`);
    console.log("PASS volume partial failures are summarised");
    await waitFor("$('#ds-volume-batch').hasClass('d-none')");

    // Directory volumes are navigable: open dir-1, see its child, then Up.
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 3");
    await click('#ds-volume-body .js-volume-open[data-dir="dir-1"]');
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 1 && $('#ds-volume-body').text().includes('nested.img')");
    await check("directory volume opens and lists its children", `
        $('#ds-volume-path').text().includes('dir-1') && $('#ds-volume-up').prop('disabled') === false`);
    const volumeRequests = await waitRequests(
        (items) => items.some((item) => item.path.includes("/datastores/store-a/volumes?node=node-a&directory=dir-1")),
        "directory volume listing");
    assert.ok(volumeRequests.some((item) =>
        item.path.includes("/datastores/store-a/volumes?node=node-a&directory=dir-1")), JSON.stringify(volumeRequests));
    await click("#ds-volume-up");
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 3");
    await check("Up returns to the datastore root", `
        $('#ds-volume-path').text().includes('Root') && $('#ds-volume-up').prop('disabled') === true`);
    // Clicking anywhere on the directory row (not just the name) also opens it.
    await click('#ds-volume-body tr[data-dir="dir-1"] td:nth-child(4)');
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 1 && $('#ds-volume-body').text().includes('nested.img')");
    await check("clicking the directory row opens it", `
        $('#ds-volume-path').text().includes('dir-1')`);
    console.log("PASS volume directories are browsable");

    // Environments are back as a standalone rail section; Catalog holds the
    // node-local catalog tabs.
    await evaluate("location.hash = '#/environments'");
    await waitFor("$('#table-body .js-row').length === 2 && location.hash === '#/environments'");
    await check("environment rows expose node, owner and template", `
        $('#table-body .js-row').eq(0).text().includes('node-a') &&
        $('#table-body .js-row').eq(0).text().includes('alice') &&
        $('#table-body .js-row').eq(0).text().includes('ubuntu-24.04')`);
    await check("only http(s) project URLs become links", `
        $('#table-body .js-row').eq(0).find('a[href="https://github.com/acme/repo"]').length === 1 &&
        $('#table-body .js-row').eq(1).find('a[href^="git@"]').length === 0`);
    await check("environment instance links to the guest detail route", `
        $('#table-body .js-row').eq(0).find('a[href="#/guests/node-a/g-1"]').length === 1 &&
        $('#table-body .js-row').eq(1).find('a[href^="#/guests/"]').length === 0`);
    await check("environment rows list every member instance", `
        $('#table-body .js-row').eq(0).find('a[href="#/guests/node-a/g-4"]').length === 1 &&
        $('#table-body .js-row').eq(0).text().includes('db-2') &&
        $('#table-body .js-row').eq(0).find('a[href^="#/guests/"]').length === 2`);
    await check("environments tab counts the aggregated rows", `
        $('[data-tab-count=environments]').text() === '2'`);
    await check("Environments is back in the rail", `
        $('#polarstar-tabs .polarstar-tab[data-tab=environments]').hasClass('active')`);
    await check("environments list offers multi-select for writers", `
        $('#table-body .js-select').length === 2 &&
        $('#table-body tr[data-name="env-1"] .js-select').length === 1 &&
        $('#batch-bar').hasClass('d-none')`);
    await evaluate("$('#on-all').prop('checked', true).trigger('change')");
    await waitFor("$('#batch-count').text() === '2 selected' && " +
        "!$('#batch-bar').hasClass('d-none')");
    await check("batch delete keeps only the managed environments eligible", `
        $('#table-body tr[data-name="env-2"]').attr('data-managed') === 'false' &&
        $('[data-batch-action=delete]').prop('disabled') === false`);
    await click("#batch-buttons [data-batch-action=delete]");
    await waitFor("$('#confirm-modal').hasClass('show')");
    await check("environment batch delete names only the eligible rows", `
        $('#confirm-modal').text().includes('Confirm delete environment') &&
        $('#confirm-modal').text().includes('1 × env-1') &&
        $('#confirm-modal').text().includes('manager record')`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "DELETE", "/api/v1/cluster/environments/env-1");
        await click("#confirm-modal [name=finish-btn]");
        await waitRequests((items) => count(items, "DELETE",
            "/api/v1/cluster/environments/env-1") === before + 1, "environment batch delete");
    }
    await waitFor("$('#lightstar-toast').text().includes('1 succeeded, 0 failed') && " +
        "$('#lightstar-toast').text().includes('1 skipped')");
    await check("environment batch delete clears the selection", `
        $('#batch-bar').hasClass('d-none') &&
        $('#table-body .js-select:checked').length === 0`);
    console.log("PASS environments page renders safely and links to guest detail");

    // ---- dashboard: aggregate monitoring (administrator) ------------------
    // The PolarStar dashboard is the default page and reads the same
    // aggregate lists as the management pages; no extra manager endpoint.
    await evaluate("location.hash = ''");
    await waitFor("location.hash === '#/dashboard' && $('#dashboard-body .dash-kpi').length === 8");
    await check("Dashboard is the default page and leads the rail", `
        $('#polarstar-tabs .polarstar-tab').first().attr('data-tab') === 'dashboard' &&
        $('#polarstar-tabs .polarstar-tab[data-tab=dashboard]').hasClass('active') &&
        $('#dashboard-body .dash-kpi').length === 8`);
    await check("Dashboard KPIs aggregate nodes, guests, CPU, memory, storage and catalog", `
        $('#dashboard-body .dash-kpi').eq(0).find('.dash-kpi-value').text().trim() === '2/2' &&
        $('#dashboard-body .dash-kpi').eq(1).find('.dash-kpi-value').text().trim() === '1/3' &&
        $('#dashboard-body .dash-kpi').eq(2).find('.dash-kpi-value').text().trim() === '8' &&
        $('#dashboard-body .dash-kpi').eq(3).find('.dash-kpi-value').text().trim() === '7.0 MiB' &&
        $('#dashboard-body .dash-kpi').eq(4).find('.dash-kpi-value').text().trim() === '37%' &&
        $('#dashboard-body .dash-kpi').eq(5).find('.dash-kpi-value').text().trim() === '1/2' &&
        $('#dashboard-body .dash-kpi').eq(6).find('.dash-kpi-value').text().trim() === '3' &&
        $('#dashboard-body .dash-kpi').eq(7).find('.dash-kpi-value').text().trim() === '1'`);
    await check("Dashboard panels show node health, running guest usage and datastore usage", `
        $('#dashboard-nodes tr').length === 2 &&
        $('#dashboard-nodes [data-state=ready] .st-running').length === 2 &&
        $('#dashboard-nodes').text().includes('node-a') &&
        $('#dashboard-nodes').text().includes('1/2') &&
        $('#dashboard-guest-usage tbody tr').length === 1 &&
        $('#dashboard-guest-usage tbody tr[data-guest=g-3][data-node=node-a]').length === 1 &&
        $('#dashboard-datastores').text().includes('store-a') &&
        $('#dashboard-datastores').text().includes('store-b') &&
        $('#dashboard-inventory').length === 0 &&
        !$('#dashboard-body').text().includes('Automation inventory')`);
    await waitFor("$('#dashboard-guest-usage [data-guest-usage=cpu]').text() === '23.5%'");
    await check("Dashboard shows sampled metrics on the running guest's own row", `
        $('#dashboard-guest-usage tr[data-guest=g-3] a').attr('href') === '#/guests/node-a/g-3' &&
        $('#dashboard-guest-usage tr[data-guest=g-3] [data-guest-usage]').map((_, cell) => $(cell).text())
            .get().join('|') === '23.5%|1.5 MiB / 4.0 MiB|2.00 MiB/s|512 KiB/s' &&
        $('[data-guest-usage-status]').hasClass('d-none')`);
    {
        const tally = await evaluate("fetch('/__requests').then((r) => r.json())");
        const usage = tally.filter((item) => item.path.includes("/instances/") && item.path.includes("/usage"));
        assert.deepEqual(usage.map((item) => item.path), ["/api/v1/cluster/instances/g-3/usage?node=node-a"]);
    }
    await waitFor("$('#dashboard-nodes [data-node=node-a] [data-utilization=cpu]').text() === '28.7%' && " +
        "$('#dashboard-nodes [data-node=node-b] [data-utilization=disk]').text() === '40%'");
    await check("Node health shows sampled CPU, memory usage and capacity-weighted disk usage", `
        $('#dashboard-nodes [data-node=node-a] [data-utilization]').map((_, cell) => $(cell).text())
            .get().join(',') === '28.7%,62.5%,45%' &&
        $('#dashboard-nodes [data-node=node-b] [data-utilization]').map((_, cell) => $(cell).text())
            .get().join(',') === '—,25%,40%' &&
        $('#dashboard-nodes [data-node=node-a] [data-utilization=cpu]').hasClass('is-ok') &&
        $('#dashboard-nodes [data-node=node-a] [data-utilization=memory]').hasClass('is-info') &&
        $('#dashboard-nodes [data-node=node-a] [data-utilization=disk]').hasClass('is-ok') &&
        $('#dashboard-nodes [data-node=node-b] [data-utilization=memory]').hasClass('is-ok') &&
        $('#dashboard-nodes [data-node=node-b] [data-utilization=disk]').hasClass('is-ok') &&
        $('#dashboard-guest-usage [data-guest-usage=cpu]').hasClass('is-ok') &&
        $('#dashboard-guest-usage [data-guest-usage=memory]').hasClass('is-ok')`);
    await check("Dashboard renders the updated timestamp and refresh button", `
        $('#dashboard-updated').text().includes('Updated') &&
        $('#dashboard-refresh').length === 1`);
    await check("Only the two node cards are marked healthy when all nodes are ready", `
        $('#dashboard-body .is-healthy').length === 2 &&
        $('#dashboard-body .dash-kpi[href="#/cluster"]').hasClass('is-healthy') &&
        $('#dashboard-node-health').hasClass('is-healthy') &&
        $('#dashboard-nodes [data-state=ready] .dash-dot.up').length === 2`);
    nodeBState = "degraded";
    await click("#dashboard-refresh");
    await waitFor("$('#dashboard-nodes [data-node=node-b]').attr('data-state') === 'degraded'");
    await check("A degraded node clears both healthy marks and leaves only the ready node marked", `
        $('#dashboard-body .is-healthy').length === 0 &&
        $('#dashboard-nodes [data-node=node-a] .dash-dot.up').length === 1 &&
        $('#dashboard-nodes [data-node=node-b] .dash-dot.up').length === 0 &&
        $('#dashboard-nodes [data-node=node-b] .st-paused').length === 1`);
    nodeBState = "ready";
    console.log("PASS PolarStar dashboard aggregates the cluster statistics");

    // The cluster table fills the capacity column from each node's facts; the
    // fact read is asynchronous, so wait for the allocated/total pairs.
    await evaluate("location.hash = '#/cluster'");
    await waitFor("$('#node-body .js-node-row').length === 2 && " +
        "$('#node-body tr[data-name=node-a]').text().includes('4 / 8')");
    await check("Cluster shows the reported CPU architecture beside the node name when available", `
        $('#node-body tr[data-name=node-a] .cell-node-name .node-arch').text() === 'aarch64' &&
        $('#node-body tr[data-name=node-b] .node-arch').length === 0`);
    await check("Cluster nodes show CPU, memory and disk capacity from facts", `
        $('#cluster-nodes thead th').length === 11 &&
        $('#node-body tr[data-name=node-a]').text().includes('4 / 8') &&
        $('#node-body tr[data-name=node-a]').text().includes('4 / 16 GiB') &&
        $('#node-body tr[data-name=node-a]').text().includes('360 / 800 GiB') &&
        $('#node-body tr[data-name=node-b]').text().includes('2 / 4') &&
        $('#node-body tr[data-name=node-b]').text().includes('2 / 8 GiB') &&
        $('#node-body tr[data-name=node-b]').text().includes('400 / 1000 GiB')`);
    await check("Cluster nodes show their labels", `
        $('#cluster-nodes thead th').map((i, el) => $(el).text().trim()).get().includes('Labels') &&
        $('#node-body tr[data-name=node-a] .node-labels').text().includes('site=lab') &&
        $('#node-body tr[data-name=node-a] .node-labels').text().includes('gpu=a100') &&
        $('#node-body tr[data-name=node-b] .node-labels').text().trim() === '—'`);

    // A node name opens the dedicated detail page with the same overview +
    // metric-card + fact-card layout as env detail.
    await click('#node-body tr[data-name=node-a] .js-node-detail');
    await waitFor("location.hash === '#/cluster/node-a' && " +
        "$('#node-page-title').text() === 'node-a' && " +
        "$('#node-page-body').text().includes('site=lab')");
    await check("node detail page reuses the env-detail overview and cards", `
        document.title.includes('node-a') &&
        $('#node-detail-modal').length === 0 &&
        $('#node-detail-page').length === 1 &&
        $('#node-page-body .res-overview').length === 5 &&
        $('#node-page-body .res-facts').length === 4 &&
        $('#node-page-body h3').map((i, el) => $(el).text()).get().join('|') === 'Registration|Runtime|Labels & capabilities|storage' &&
        $('#node-page-body .res-metrics .res-metric').length === 4 &&
        getComputedStyle(document.querySelector('#node-detail-page .card-body')).maxHeight === 'none' &&
        getComputedStyle(document.querySelector('#node-detail-page .res-facts')).display === 'grid' &&
        getComputedStyle(document.querySelector('#node-detail-page .res-facts')).gridTemplateColumns.split(' ').length >= 2 &&
        getComputedStyle(document.querySelector('#node-detail-page .res-facts .res-fact')).backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        $('#node-page-body .res-fact').length >= 15 &&
        $('#node-page-body').text().includes('node-a') &&
        $('#node-page-body').text().includes('site=lab') &&
        $('#node-page-body').text().includes('gpu=a100') &&
        $('#node-page-body').text().includes('aarch64') &&
        $('#node-page-body').text().includes('8 cores') &&
        $('#node-page-body').text().includes('16 threads') &&
        $('#node-page-body').text().includes('28.70%') &&
        $('#node-page-body').text().includes('62.50%') &&
        $('#node-page-body').text().includes('datastore@01: 200 / 500 GiB') &&
        $('#refresh').length === 1 &&
        $('#node-detail-page a[href="#/cluster"]').length === 1`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/nodes/node-a/facts");
        await click("#refresh");
        await waitRequests((items) => count(items, "GET", "/api/v1/nodes/node-a/facts") > before,
            "node detail refresh");
        await waitFor("location.hash === '#/cluster/node-a' && " +
            "$('#node-page-body').text().includes('site=lab') && " +
            "$('#node-page-body .res-facts').length === 4");
    }
    await evaluate("location.hash = '#/cluster'");
    await waitFor("$('#node-body .js-node-row').length === 2");

    // Node search matches labels (ANDed terms) and names, with an empty-state
    // row when nothing matches.
    await evaluate("$('#node-filter').val('gpu=a100').trigger('input')");
    await waitFor("$('#node-body .js-node-row').length === 1 && " +
        "$('#node-body').text().includes('node-a') && !$('#node-body').text().includes('node-b')");
    await evaluate("$('#node-filter').val('site=lab gpu=a100').trigger('input')");
    await waitFor("$('#node-body .js-node-row').length === 1");
    await evaluate("$('#node-filter').val('no-such-label').trigger('input')");
    await waitFor("$('#node-filter-empty').length === 1 && $('#node-body .js-node-row').length === 0");
    await evaluate("$('#node-filter').val('site=lab').trigger('input')");
    await waitFor("$('#node-body .js-node-row').length === 1");
    await evaluate("$('#node-filter').val('').trigger('input')");
    await waitFor("$('#node-body .js-node-row').length === 2");
    console.log("PASS node detail dialog and label search work");

    // Node selection feeds a batch bar: lifecycle actions ask once, then run
    // sequentially; remove reuses the remove dialog with a batch name.
    await check("node batch bar starts hidden with all actions disabled", `
        $('#node-batch-bar').hasClass('d-none') &&
        $('#node-body .js-select').length === 2`);
    await evaluate(`(() => {
        $('#node-body .js-select').each(function () {
            $(this).prop('checked', true).trigger('change');
        });
        return true;
    })()`);
    await waitFor("$('#node-batch-count').text() === '2 selected' && " +
        "!$('#node-batch-bar').hasClass('d-none')");
    await check("node batch actions follow the selected states", `
        $('#node-batch-count').text() === '2 selected' &&
        $('[data-batch-action=disable]').prop('disabled') === false &&
        $('[data-batch-action=enable]').prop('disabled') === true &&
        $('[data-batch-action=drain]').prop('disabled') === false &&
        $('[data-batch-action=remove]').prop('disabled') === false`);
    await click("#node-batch-buttons [data-batch-action=disable]");
    await waitFor("$('#lightstar-toast').text().includes('2 succeeded, 0 failed') && " +
        "$('#node-batch-bar').hasClass('d-none')");
    console.log("PASS node batch disable runs once and clears the selection");
    await waitFor("$('#node-body .js-node-row').length === 2 && $('#node-body .js-select').length === 2");

    await evaluate(`(() => {
        $('#node-body .js-select').each(function () {
            $(this).prop('checked', true).trigger('change');
        });
        return true;
    })()`);
    await waitFor("$('#node-batch-count').text() === '2 selected'");
    await click("#node-batch-buttons [data-batch-action=remove]");
    await waitFor("$('#remove-node-modal').hasClass('show') && " +
        "!$('#remove-node-modal').data('bs.modal')._isTransitioning");
    await check("node batch remove names the selection", `
        $('#remove-node-name').text().includes('2 ×') &&
        $('#remove-node-force').prop('checked') === false`);
    await click("#remove-node-submit");
    {
        const wanted = (item) => item.method === "DELETE" &&
            (item.path === "/api/v1/nodes/node-a" || item.path === "/api/v1/nodes/node-b");
        const tally = await waitRequests((items) => items.filter(wanted).length === 2,
            "batch node remove");
        assert.equal(tally.filter(wanted).length, 2);
    }
    await waitFor("$('#remove-node-modal').hasClass('show') === false && " +
        "$('#lightstar-toast').text().includes('2 succeeded, 0 failed')");
    console.log("PASS node batch remove deletes both selected nodes");

    // ---- guests: create dialog, row actions and detail (administrator) ----
    // The guests page has two write surfaces: the create dialog (a node-scoped
    // instance definition) and the per-row menu (power, ownership, deletion).
    // The detail page repeats the actions and adds the read-only device tabs.
    await evaluate("location.hash = '#/guests'");
    await waitFor("$('#table-body .js-row').length === 3 && $('#create').length === 1");
    await check("the guests toolbar offers the create dialog", `
        $('#create').text().includes('Create guest') && $('#create-modal').length === 1`);
    await check("guest architecture has its own column after the name", `
        $('#table-body').closest('table').find('thead th').eq(3).text().trim() === 'Architecture' &&
        $('#table-body tr[data-uuid=g-1] td').eq(2).text().trim() === 'db-1' &&
        $('#table-body tr[data-uuid=g-1] td').eq(3).text().trim() === 'aarch64' &&
        $('#table-body tr[data-uuid=g-2] td').eq(3).text().trim() === '—' &&
        $('#table-body tr[data-uuid=g-3] td').eq(3).text().trim() === 'x86_64' &&
        $('#table-body tr[data-uuid=g-1] td').length === 10 &&
        $('#table-body').closest('table').find('thead th').map((i, el) => $(el).text().trim()).get()
            .includes('Visibility') &&
        $('#table-body tr[data-uuid=g-1] td').eq(8).text().trim() === 'Private'`);
    await click("#create");
    await waitFor("$('#create-modal').hasClass('show') && " +
        "$('#create-guest-node option').length === 2 && " +
        "$('#create-guest-template').val() === 'ubuntu-24.04'");
    await check("the create dialog loads the ready nodes and their templates", `
        $('#create-guest-node option').map((i, el) => el.value).get().join(',') === 'node-a,node-b' &&
        $('#create-guest-template option:selected').text().includes('aarch64') &&
        $('#create-guest-node').val() === 'node-a' &&
        $('#create-guest-template').val() === 'ubuntu-24.04' &&
        $('#create-guest-cpu').val() === '2' &&
        $('#create-guest-memory').val() === '2048' &&
        $('#create-guest-start').prop('checked') === true &&
        $('#create-modal [name=finish-btn]').prop('disabled') === false`);
    await evaluate("$('#create-guest-node').val('node-b').trigger('change')");
    await waitFor("$('#create-guest-template').val() === 'rocky-9' && " +
        "$('#create-guest-cpu').val() === '4' && $('#create-guest-memory').val() === '4096'");
    await check("switching the node reloads that node's template and defaults", `
        $('#create-guest-template option').length === 1`);
    await evaluate(`$('#create-guest-name').val('web-2');
        $('#create-guest-owner').val('alice');
        $('#create-guest-cpu').val('4');
        $('#create-guest-memory').val('4096');
        $('#create-guest-start').prop('checked', true)`);
    {
        const listBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/instances");
        await click("#create-modal [name=finish-btn]");
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/instances"), "guest create");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/instances");
        assert.deepEqual(JSON.parse(post.body), {
            node: "node-b", name: "web-2", template: "rocky-9", arch: "x86_64", start: "true",
            owner: "alice", maxCpu: 4, maxMem: 4096 * 1024,
        });
        await waitRequests((items) => count(items, "GET", "/api/v1/cluster/instances") > listBefore,
            "guest list reload after create");
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Guest created')`);
    console.log("PASS create guest posts the selected node, template, owner and KiB memory");

    // The row menu hides the actions that do not apply to the row state; power
    // and owner actions go through the cluster API, not the node proxy.
    await waitFor("$('#table-body .js-row').length === 3");
    await click("#table-body tr:first-child .table-row-more");
    await waitFor("$('#table-body tr:first-child .table-row-menu').hasClass('show')");
    await check("the row menu follows the guest state", `
        $('#table-body tr:first-child [data-action=start]').prop('disabled') === false &&
        $('#table-body tr:first-child [data-action=shutdown]').prop('disabled') === true &&
        $('#table-body tr:first-child [data-action=reset]').prop('disabled') === true &&
        $('#table-body tr:first-child [data-action=owner]').prop('disabled') === false &&
        $('#table-body tr:first-child [data-action=destroy]').prop('disabled') === true &&
        $('#table-body tr:first-child [data-action=delete]').prop('disabled') === false`);
    {
        const actionBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/cluster/instances/g-1/action");
        await click("#table-body tr:first-child [data-action=start]");
        const tally = await waitRequests((items) => count(items, "POST",
            "/api/v1/cluster/instances/g-1/action") === actionBefore + 1, "guest row action");
        const post = tally.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/instances/g-1/action").pop();
        assert.deepEqual(JSON.parse(post.body), {node: "node-a", action: "start"});
    }
    await waitFor(`${toastText}.includes('Action completed')`);
    console.log("PASS the guest row menu sends the power action of the row");

    await waitFor("$('#table-body .js-row').length === 3");
    await click("#table-body tr:first-child .table-row-more");
    await waitFor("$('#table-body tr:first-child .table-row-menu').hasClass('show')");
    await click("#table-body tr:first-child [data-action=owner]");
    // Wait out the fade so the dialog is not still opening when Save is
    // clicked: Bootstrap 4 ignores hide() during the show transition.
    await waitFor("$('#owner-modal').hasClass('show') && $('#owner-users option').length === 2 && " +
        "!$('#owner-modal').data('bs.modal')._isTransitioning");
    await check("the owner dialog offers the manager accounts and visibility", `
        $('#owner-guest-name').text() === 'db-1' &&
        $('#owner-guest-node').text().includes('node-a') &&
        $('#owner-input').val() === 'admin' &&
        $('#owner-users option').map((i, el) => el.value).get().join(',') === 'admin,bob' &&
        $('#owner-visibility-private').prop('checked') === true &&
        $('#owner-visibility-public').prop('checked') === false &&
        $('.owner-visibility-option.is-checked').length === 1`);
    await evaluate("$('#owner-input').val('bob'); " +
        "$('#owner-visibility-public').prop('checked', true).trigger('change')");
    await check("the owner dialog highlights the selected visibility", `
        $('.owner-visibility-option.is-checked').length === 1 &&
        $('.owner-visibility-option.is-checked input').val() === 'public'`);
    await click("#owner-save");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "PUT" &&
            item.path === "/api/v1/cluster/instances/g-1/owner?node=node-a"), "guest owner");
        const put = tally.find((item) => item.method === "PUT" &&
            item.path === "/api/v1/cluster/instances/g-1/owner?node=node-a");
        assert.deepEqual(JSON.parse(put.body), {owner: "bob", public: true});
    }
    await waitFor("$('#owner-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Owner updated')`);
    console.log("PASS the owner dialog updates the cluster owner");

    // The detail page renders the manager's instance record: usage meters from
    // the sampler, disks and interfaces from libvirt and the live snapshots.
    await evaluate("location.hash = '#/guests/node-a/g-1'");
    await waitFor("$('#guest-title').text() === 'db-1' && $('#guest-cpu-usage').text() === '12.5%'");
    await check("guest detail shows the instance facts and usage meters", `
        document.title.includes('db-1 · node-a') &&
        $('#guest-node').text().trim() === 'node-a' &&
        $('#guest-body .card-body-hdl .node-name').length === 0 &&
        $('#guest-subtitle').text() === 'database' &&
        $('#guest-cpu-usage').text() === '12.5%' &&
        $('#guest-mem-usage').text() === '0.50 GiB / 1.00 GiB' &&
        ($('#guest-cpu-meter').attr('style') || '').includes('12.5%') &&
        $('#guest-body').text().includes('x86_64') &&
        $('#guest-body').text().includes('admin')`);
    await click("#guest-disks-tab");
    await waitFor("$('#guest-disks').hasClass('show')");
    await check("guest detail lists the disks", `
        $('#guest-disks').text().includes('db-1.img') &&
        $('#guest-disks').text().includes('virtio') &&
        $('#guest-disks').text().includes('1.00GiB') &&
        $('#guest-disks').text().includes('512.00MiB') &&
        $('#guest-disks tbody tr:first-child td').eq(3).text().trim() === 'datastore@01:/db-1.img' &&
        $('#guest-disks a[href="#/datastores/node-a/datastore%4001"]').text() === 'datastore@01' &&
        $('#guest-disks tbody tr:first-child td').eq(3).find('span').text() === ':/db-1.img' &&
        !$('#guest-disks').text().includes('/lightstar/datastore/01/')`);
    await click("#guest-interfaces-tab");
    await waitFor("$('#guest-interfaces').hasClass('show')");
    await click("#guest-detail #refresh");
    await waitFor("$('#guest-interfaces.show.active').length === 1");
    await check("refresh keeps the guest interfaces tab selected", `
        $('#guest-detail-tabs .active[aria-selected=true]').attr('id') === 'guest-interfaces-tab' &&
        $('#guest-detail-content > .active').length === 1 &&
        location.hash === '#/guests/node-a/g-1'`);
    await check("guest detail lists the interfaces", `
        $('#guest-interfaces').text().includes('52:54:00:00:00:01') &&
        $('#guest-interfaces').text().includes('192.168.122.10') &&
        $('#guest-interfaces').text().includes('net-a') &&
        $('#guest-interfaces').text().includes('52:54:00:cf:c8:16') &&
        $('#guest-interfaces').text().includes('10.77.0.2') &&
        $('#guest-interfaces').text().includes('vr-10001') &&
        $('#guest-interfaces a[href="#/networks/node-a/net-a"]').length === 1 &&
        $('#guest-interfaces [data-copy-text="10.77.0.2"]').length === 1`);
    await evaluate(`Object.defineProperty(navigator, 'clipboard', {configurable: true,
            value: {writeText: (text) => { window.__addrCopied = String(text); return Promise.resolve(); }}});
        $('#guest-interfaces [data-copy-text="192.168.122.10"]').trigger('click')`);
    await waitFor("window.__addrCopied === '192.168.122.10'");
    await check("interface addresses expose a copy action", `
        $('#guest-interfaces [data-copy-text="52:54:00:00:00:01"]').length === 1 &&
        $('#guest-interfaces [data-copy-text="192.168.122.10"]').length === 1`);
    await evaluate(`window.__diagIntervals = [];
        window.__diagTimers = [];
        window.__origSetInterval = window.setInterval;
        window.setInterval = (fn, ms) => {
            window.__diagIntervals.push(ms);
            window.__diagTimers.push({fn, ms});
            return window.__origSetInterval(fn, ms);
        }`);
    await check("less frequent guest actions are grouped behind More", `
        $('#guest-more').length === 1 &&
        $('#guest-actions [data-action=start]').closest('#guest-more-menu').length === 0 &&
        $('#guest-actions [data-action=shutdown]').closest('#guest-more-menu').length === 0 &&
        $('#guest-actions [data-action=reset]').closest('#guest-more-menu').length === 0 &&
        $('#guest-actions [data-action=console]').closest('#guest-more-menu').length === 0 &&
        $('#guest-actions [data-action=ssh]').closest('#guest-more-menu').length === 0 &&
        $('#guest-actions [data-action=owner]').closest('#guest-more-menu').length === 1 &&
        $('#guest-actions [data-action=export]').closest('#guest-more-menu').length === 1 &&
        $('#guest-actions [data-action=diagnostics]').closest('#guest-more-menu').length === 1 &&
        $('#guest-actions [data-action=destroy]').closest('#guest-more-menu').length === 1 &&
        $('#guest-actions [data-action=delete]').closest('#guest-more-menu').length === 1`);
    await click("#guest-more");
    await waitFor("$('#guest-more-menu').hasClass('show')");
    await click("#guest-more");
    await waitFor("!$('#guest-more-menu').hasClass('show')");
    await click("#guest-actions [data-action=diagnostics]");
    await waitFor("$('#guest-diagnostics-modal').hasClass('show') && " +
        "$('#guest-diagnostics-modal .diag-class').text() === 'none'");
    await check("guest diagnostics opens through the node proxy", `
        $('#guest-diagnostics-modal .diag-verdict').text().includes('guest is healthy') &&
        $('#guest-diagnostics-modal [data-diag-title]').text().includes('db-1')`);
    await click("#guest-diagnostics-modal [data-diag-tab=logs]");
    await waitFor("$('#guest-diagnostics-modal [data-pane=logs]').text().includes('console') && " +
        "$('#guest-diagnostics-modal [data-diag-log]').text().includes('boot log line')");
    await check("diagnostics logs schedule a 10 second refresh", `
        window.__diagIntervals.includes(10000)`);
    {
        const logBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/logs/console");
        await evaluate(`(() => {
            const timer = window.__diagTimers.find((item) => item.ms === 10000);
            window.__diagLoadingSeen = false;
            const pane = $('#guest-diagnostics-modal [data-pane=logs]')[0];
            window.__diagObserver = new MutationObserver(() => {
                if ($('#guest-diagnostics-modal [data-diag-log]').text().includes('Loading')) {
                    window.__diagLoadingSeen = true;
                }
            });
            window.__diagObserver.observe(pane, {subtree: true, childList: true, characterData: true});
            timer.fn();
        })()`);
        await waitRequests((items) => count(items, "GET",
            "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/logs/console") > logBefore,
            "diagnostics log auto-refresh");
        await waitFor("$('#guest-diagnostics-modal [data-diag-log]').text().includes('boot log line')");
        await check("diagnostics auto-refresh keeps the transcript without a loading flash", `
            window.__diagLoadingSeen === false &&
            $('#guest-diagnostics-modal [data-diag-log]').text().includes('boot log line')`);
        await evaluate("window.__diagObserver.disconnect()");
    }
    await click("#guest-diagnostics-modal [data-diag-tab=ssh]");
    await waitFor("$('#guest-diagnostics-modal [data-pane=ssh] [data-ssh-command]').val() === " +
        "'ssh root@192.168.122.10'");
    await check("guest diagnostics embeds read-only SSH access", `
        $('#guest-diagnostics-modal [data-pane=ssh]').text().includes('192.168.122.10') &&
        $('#guest-diagnostics-modal [data-pane=ssh] [data-ssh-command]').val() === 'ssh root@192.168.122.10' &&
        $('#guest-diagnostics-modal [data-pane=ssh] [data-ssh-local]').prop('disabled') === false &&
        $('#guest-diagnostics-modal [data-pane=ssh] [data-ssh-local]').attr('data-ssh-url') === 'ssh://root@192.168.122.10:22' &&
        $('#guest-diagnostics-modal [data-pane=ssh] [data-ssh-web]').prop('disabled') === true &&
        $('#guest-diagnostics-modal [data-pane=ssh] [data-ssh-addr-host], #guest-diagnostics-modal [data-pane=ssh] [data-ssh-add]').length === 0`);
    await click("#guest-diagnostics-modal [data-diag-close]");
    await waitFor("!$('#guest-diagnostics-modal').hasClass('show')");
    await evaluate("window.setInterval = window.__origSetInterval");
    await click("#guest-snapshots-tab");
    await waitFor("$('#guest-snapshots.show.active').length === 1");
    {
        const before = requests.length;
        await send("Page.reload", {}, sessionId);
        // Wait for the new document to request the guest before evaluating in it.
        const deadline = Date.now() + 10000;
        while (!requests.slice(before).some(r => r.path === "/api/v1/cluster/instances/g-1?node=node-a")) {
            if (Date.now() > deadline) throw new Error("Guest did not reload");
            await new Promise(resolve => setTimeout(resolve, 25));
        }
    }
    await waitFor("$('#guest-snapshots.show.active #guest-snapshot-body').text().includes('clean')");
    await check("browser reload restores the guest snapshots tab", `
        $('#guest-detail-tabs .active[aria-selected=true]').attr('id') === 'guest-snapshots-tab' &&
        $('#guest-detail-content > .active').length === 1`);
    await check("guest detail lists the snapshots", `
        $('#guest-snapshot-body').text().includes('clean') &&
        $('#guest-snapshot-body').text().includes('Current')`);
    await click("#guest-overview-tab");
    await check("guest detail offers the lifecycle actions of the guest", `
        $('#guest-actions [data-action=start]').prop('disabled') === false &&
        $('#guest-actions [data-action=shutdown]').prop('disabled') === true &&
        $('#guest-actions [data-action=delete]').prop('disabled') === false &&
        $('#guest-actions [data-action=console]').prop('disabled') === true`);
    {
        const actionBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/cluster/instances/g-1/action");
        await click("#guest-actions [data-action=start]");
        await waitRequests((items) => count(items, "POST",
            "/api/v1/cluster/instances/g-1/action") > actionBefore, "detail guest start");
    }
    await waitFor(`${toastText}.includes('Action completed')`);
    console.log("PASS guest detail renders the facts, device tabs and lifecycle actions");

    await check("guest detail offers export image for a shutoff guest", `
        $('#guest-actions [data-action=export]').length === 1`);
    await click("#guest-actions [data-action=export]");
    await waitFor("$('#guest-export-modal').hasClass('show') && " +
        "$('#exportImageDatastore option').length === 2 && " +
        "$('#exportImageDisk option').length === 1");
    await check("export dialog lists the node datastore and guest disk", `
        $('#exportImageName').val() === 'db-1' &&
        $('#exportImageDatastore option').map((i, el) => el.value).get().join(',') === ',store-a' &&
        $('#exportImageDisk option').val() === 'disk' &&
        $('#exportImageDisk option').text().includes('db-1.img')`);
    await evaluate(`$('#exportImageName').val('db-image');
        $('#exportImageDatastore').val('store-a')`);
    await click("#guest-export-modal [name=finish-btn]");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/export"), "image export");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/export");
        assert.deepEqual(JSON.parse(post.body), {
            name: "db-image", datastore: "store-a", file: "", disk: "disk",
            osFamily: "linux", defaultUser: "",
        });
    }
    await waitFor("$('#guest-export-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Image exported: db-image')`);
    console.log("PASS guest detail exports a disk as a node image");

    // A running guest with graphics gets the console and SSH entries; both open
    // the manager's shared pages with the proxied WebSocket path.
    await evaluate("window.__opened = []; window.open = (url) => { " +
        "window.__opened.push(String(url)); return null; }");
    await evaluate("location.hash = '#/guests/node-a/g-9'");
    await waitFor("$('#guest-title').text() === 'owned-1' && " +
        "$('#guest-actions [data-action=console]').length === 1");
    await check("a running guest exposes the console and SSH entry", `
        $('#guest-actions [data-action=console]').prop('disabled') === false &&
        $('#guest-actions [data-action=ssh]').length === 1 &&
        $('#guest-actions [data-action=start]').length === 1`);
    await click("#guest-actions [data-action=console]");
    await waitFor("window.__opened.length === 1");
    {
        const opened = new URL("http://mock" + await evaluate("window.__opened[0]"));
        assert.equal(opened.pathname, "/ui/console");
        assert.equal(opened.searchParams.get("node"), "node-a");
        assert.equal(opened.searchParams.get("id"), "g-9");
        assert.equal(opened.searchParams.get("type"), "vnc");
        assert.equal(opened.searchParams.get("path"),
            "api/v1/nodes/node-a/proxy/ext/ws/graphics");
        assert.equal(opened.searchParams.get("password"), "secret");
        assert.equal(opened.searchParams.get("title"), "owned-1");
    }
    await click("#guest-actions [data-action=ssh]");
    await waitRequests((items) => items.some((item) =>
        item.path === "/api/v1/cluster/instances/g-9/ssh?node=node-a"), "guest ssh bundle");
    await waitFor("$('#guest-ssh-modal').hasClass('show')");
    await check("SSH dialog offers both WebSSH and local ssh access", `
        $('#guest-ssh-command').val() === 'ssh root@192.168.122.10' &&
        $('#guest-ssh-modal').text().includes('root') &&
        $('#guest-ssh-modal [data-ssh-local]').prop('disabled') === false &&
        $('#guest-ssh-modal [data-ssh-local]').attr('data-ssh-url') === 'ssh://root@192.168.122.10:22' &&
        $('#guest-ssh-modal [data-ssh-web]').prop('disabled') === false &&
        $('#guest-ssh-known-hosts').val() === '192.168.122.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA test' &&
        $('#guest-ssh-modal [data-ssh-hostkey-fix-command]').text().includes(
            "ssh-keygen -R '192.168.122.10' && printf '%s\\\\n' '192.168.122.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA test'") &&
        $('#guest-ssh-modal [data-ssh-known-copy]').length === 1 &&
        $('#guest-ssh-modal [data-ssh-hostkey-fix]').length === 1`);
    await click("#guest-ssh-modal [data-ssh-web]");
    await waitFor("window.__opened.length === 2");
    {
        const opened = new URL("http://mock" + await evaluate("window.__opened[1]"));
        assert.equal(opened.pathname, "/static/sshy/index.html");
        assert.equal(opened.searchParams.get("target"), "192.168.122.10:22");
        assert.equal(opened.searchParams.get("node"), "node-a");
        assert.equal(opened.searchParams.get("user"), "root");
    }
    await waitFor("!($('#guest-ssh-modal').data('bs.modal') || {})._isTransitioning");
    await click("#guest-ssh-modal [data-dismiss=modal]");
    await waitFor("$('#guest-ssh-modal').hasClass('show') === false");
    console.log("PASS guest detail opens the console and SSH dialog with both access modes");

    // ---- networks: create dialog, row actions and detail (administrator) --
    // Only NAT exposes and submits address and DNS fields.
    await evaluate("location.hash = '#/networks'");
    await waitFor("$('#table-body .js-row').length === 2 && $('#create').length === 1");
    await click("#create");
    await waitFor("$('#create-modal').hasClass('show') && " +
        "$('#create-net-node option').length === 2 && " +
        "$('#create-modal [name=finish-btn]').prop('disabled') === false");
    await check("the network create dialog starts with mode before mode-specific fields", `
        $('#create-modal form').children().first().find('#create-net-mode').length === 1 &&
        $('#create-net-mode').val() === 'nat' &&
        $('#create-net-node').val() === 'node-a' &&
        $('#create-net-mode').val() === 'nat' &&
        $('#create-net-prefix').val() === '24' &&
        $('#create-net-address').prop('disabled') === false &&
        $('#create-net-bridges option').map((i, el) => el.value).get().join(',') === 'virbr0'`);
    await evaluate(`$('#create-net-name').val('net-new');
        $('#create-net-address').val('10.10.0.1');
        $('#create-net-prefix').val('24');
        $('#create-net-range-start').val('10.10.0.10');
        $('#create-net-range-end').val('10.10.0.20');
        $('#create-net-dns').val('192.0.2.53, 192.0.2.54 2001:db8::53');
        $('#create-net-domain').val(' lab.lan ')`);
    await click("#create-modal [name=finish-btn]");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks"), "network create");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks");
        assert.deepEqual(JSON.parse(post.body), {
            node: "node-a", name: "net-new", mode: "nat", bridge: "",
            address: "10.10.0.1", prefix: "24",
            range: [{start: "10.10.0.10", end: "10.10.0.20"}],
            dns: ["192.0.2.53", "192.0.2.54", "2001:db8::53"], domain: "lab.lan",
        });
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Network created')`);
    console.log("PASS create NAT network posts the address, prefix, DHCP range and DNS");

    await waitFor("$('#table-body .js-row').length === 2");
    await click("#create");
    await waitFor("$('#create-modal').hasClass('show') && " +
        "$('#create-net-node option').length === 2");
    await evaluate("$('#create-net-dns').val('192.0.2.53'); $('#create-net-mode').val('bridge').trigger('change')");
    await check("bridge mode disables the address fields and requires the bridge", `
        $('#create-net-address').prop('disabled') === true &&
        $('#create-net-prefix').prop('disabled') === true &&
        $('#create-net-range-start').prop('disabled') === true &&
        $('#create-net-range-end').prop('disabled') === true &&
        $('#create-net-dns, #create-net-domain').filter(':disabled').length === 2 &&
        $('#create-net-bridge').attr('required') === 'required'`);
    await evaluate(`$('#create-net-name').val('net-br');
        $('#create-net-bridge').val('virbr0')`);
    await click("#create-modal [name=finish-btn]");
    {
        const tally = await waitRequests((items) => items.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks").length >= 2, "bridge network create");
        const post = tally.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks").pop();
        assert.deepEqual(JSON.parse(post.body), {
            node: "node-a", name: "net-br", mode: "bridge", bridge: "virbr0",
        });
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    console.log("PASS create network in bridge mode sends only the bridge");

    await waitFor("$('#table-body .js-row').length === 2");
    await click("#create");
    await waitFor("$('#create-modal').hasClass('show') && " +
        "$('#create-net-node option').length === 2");
    await evaluate("$('#create-net-mode').val('vxlan').trigger('change')");
    await check("VXLAN mode shows nodes, subnet, MTU, VNI and remotes", `
        $('#create-modal [data-vxlan-fields]').hasClass('d-none') === false &&
        $('#create-modal [data-net-single-node]').hasClass('d-none') &&
        $('#create-net-address').prop('disabled') === true &&
        $('#create-net-subnet').val() === '10.77.1.0/24' &&
        $('#create-net-vxlan-nodes input:checked').length === 1 &&
        $('#create-net-dns, #create-net-domain').filter(':visible').length === 0 &&
        $('#create-net-no-dhcp').prop('checked') === true &&
        $('#create-net-no-dhcp').prop('disabled') === true &&
        $('#create-net-remotes input[name=remote]').length === 1`);
    await evaluate(`$('#create-net-name').val('net-vxlan');
        $('#create-net-vxlan-nodes input').eq(1).prop('checked', true);
        $('#create-net-subnet').val('10.99.0.0/24');
        $('#create-net-remotes input[name=remote]').val('192.0.2.1')`);
    await click("#create-modal [data-add-remote]");
    await evaluate("$('#create-net-remotes input[name=remote]').eq(1).val('192.0.2.2')");
    await click("#create-modal [name=finish-btn]");
    {
        const tally = await waitRequests((items) => items.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks").length >= 3, "VXLAN network create");
        const post = tally.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks").pop();
        assert.deepEqual(JSON.parse(post.body), {
            name: "net-vxlan", mode: "vxlan", provider: "vxlan-mesh", dhcp: false,
            nodes: ["node-a", "node-b"], subnet: "10.99.0.0/24",
            mtu: 1450, vni: 0, remotes: ["192.0.2.1", "192.0.2.2"],
        });
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    console.log("PASS create network in VXLAN mode sends nodes, subnet, MTU, VNI and remotes");

    await waitFor("$('#table-body [data-action=dns]').length === 1");
    await click("#table-body tr:first-child .table-row-more");
    await click("#table-body tr:first-child [data-action=dns]");
    await waitFor("$('#dns-modal').hasClass('show') && $('#edit-net-dns').val() === '192.0.2.53'");
    await check("NAT DNS editor shows the domain and warns about a restart", `
        $('#edit-net-domain').val() === 'old.lan' && $('#dns-modal').text().includes('restarts')`);
    await evaluate("$('#edit-net-dns').val('invalid')");
    await click("#dns-modal [name=finish-btn]");
    await waitFor("$('#dns-modal [data-dns-error]').text().includes('invalid DNS server')");
    await evaluate("$('#edit-net-dns').val('192.0.2.1,192.0.2.2'); $('#edit-net-domain').val('new.lan')");
    await click("#dns-modal [name=finish-btn]");
    await waitFor("!$('#dns-modal').hasClass('show')");
    const dnsRoute = "/api/v1/cluster/networks/net-a/dns?node=node-a";
    {
        const tally = await waitRequests((items) => count(items, "PUT", dnsRoute) === 2, "edit NAT DNS");
        assert.deepEqual(JSON.parse(tally.filter((item) => item.path === dnsRoute).pop().body),
            {dns: ["192.0.2.1", "192.0.2.2"], domain: "new.lan"});
    }
    await waitFor("$('#table-body .js-row').length === 2");
    await click("#table-body tr:nth-child(2) .table-row-more");
    await waitFor("$('#table-body tr:nth-child(2) .table-row-menu').hasClass('show')");
    await check("the network row menu follows the state", `
        $('#table-body tr:nth-child(2) [data-action=start]').prop('disabled') === false &&
        $('#table-body tr:nth-child(2) [data-action=stop]').prop('disabled') === true &&
        $('#table-body tr:nth-child(2) [data-action=delete]').prop('disabled') === false`);
    {
        const actionBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/cluster/networks/net-b/action");
        await click("#table-body tr:nth-child(2) [data-action=start]");
        const tally = await waitRequests((items) => count(items, "POST",
            "/api/v1/cluster/networks/net-b/action") === actionBefore + 1, "network row action");
        const post = tally.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks/net-b/action").pop();
        assert.deepEqual(JSON.parse(post.body), {node: "node-b", action: "start"});
    }
    await waitFor(`${toastText}.includes('Action completed')`);
    console.log("PASS the network row menu sends the action of the row");

    // Network detail groups the configuration, live ports, DHCP leases and the
    // traffic trend; start/stop/delete fan out to the owning node.
    await evaluate("location.hash = '#/networks/node-a/net-a'");
    await waitFor("$('#net-title').text() === 'net-a' && " +
        "$('#net-port-body').text().includes('db-1') && " +
        "$('[data-net-rx]').text() === '1.00 KiB/s' && " +
        "$('[data-net-spark-plot] .line-spark').length === 1");
    assert.deepEqual(openLANHeader, await networkHeaderLayout(), "OpenLAN and Network Detail header alignment");
    await check("network detail renders the configuration and live counters", `
        document.title.includes('net-a · node-a') &&
        $('#net-node').text().trim() === 'node-a' &&
        $('#net-body .card-body-hdl .node-name').length === 0 &&
        $('#net-subtitle').text() === 'virbr0 · nat' &&
        $('#net-state').attr('data-state') === 'active' &&
        $('#net-body').text().includes('192.168.122.1/24') &&
        $('[data-net-ports]').text() === '1' &&
        $('[data-net-leases]').text() === '1' &&
        $('[data-net-rx]').text() === '1.00 KiB/s' &&
        $('[data-net-tx]').text() === '2.00 KiB/s' &&
        $('[data-net-spark-plot] .line-spark').length === 1`);
    await check("network detail distinguishes calculated ranges from configured DHCP", `
        $('#net-body').text().includes('255.255.255.0') &&
        $('#net-body').text().includes('Linux bridge') &&
        $('#net-body').text().includes('192.168.122.2 - 192.168.122.254') &&
        $('#net-body').text().includes('DHCP range not configured') &&
        $('[data-net-leases-sub]').text().includes('Potential pool 253')`);
    await check("network detail shows updated DNS", `
        $('#net-body').text().includes('192.0.2.1, 192.0.2.2') && $('#net-body').text().includes('new.lan')`);
    await click("#net-actions [data-action=dns]");
    await waitFor("$('#dns-modal').hasClass('show') && $('#edit-net-domain').val() === 'new.lan'");
    await evaluate("$('#edit-net-dns, #edit-net-domain').val('')");
    await click("#dns-modal [name=finish-btn]");
    await waitFor("!$('#dns-modal').hasClass('show') && !$('#net-body').text().includes('new.lan') && " +
        "$('[data-net-spark-plot] .line-spark').length === 1");
    {
        const tally = await waitRequests((items) => count(items, "PUT", dnsRoute) === 3, "clear NAT DNS");
        assert.deepEqual(JSON.parse(tally.filter((item) => item.path === dnsRoute).pop().body), {dns: [], domain: ""});
    }
    // The traffic tile is a card like the bridge tile and opens the full chart:
    // axes, hover values and a 1h/6h/24h range switch that re-reads the node.
    await check("the traffic summary is a clickable card", `
        $('#net-traffic-tile').hasClass('res-metric') &&
        $('#net-traffic-tile').hasClass('res-metric-button') &&
        $('#net-traffic-tile').attr('title') === 'Click to enlarge' &&
        $('#net-traffic-tile .line-spark').length === 1`);
    await click("#net-traffic-tile");
    await waitFor("$('#metric-zoom-modal').hasClass('show') && " +
        "$('#metric-zoom-modal .line-chart-frame').length === 1");
    await check("the traffic card opens the full monitoring chart", `
        $('#metric-zoom-title').text().includes('Traffic') &&
        $('#metric-zoom-title').text().includes('net-a') &&
        $('#metric-zoom-modal .line-chart-frame svg').length === 1 &&
        $('#metric-zoom-modal .line-chart-tick').length > 4 &&
        $('#metric-zoom-modal .line-chart-line').length === 2 &&
        $('#metric-zoom-modal .modal-dialog').outerWidth() > 900 &&
        $('#metric-zoom-modal [data-metric-range]').length === 3 &&
        $('#metric-zoom-modal [data-metric-range="1h"]').hasClass('active') &&
        $('#metric-zoom-modal [data-metric-meta]').text().includes('1.00 KiB/s')`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/networks/net-a/stats");
        await click('#metric-zoom-modal [data-metric-range="24h"]');
        const tally = await waitRequests((items) => count(items,
            "GET", "/api/v1/cluster/networks/net-a/stats") > before, "24h traffic stats");
        assert.ok(tally.some((item) => item.path.includes("/networks/net-a/stats?node=node-a&range=24h")),
            JSON.stringify(tally.map((item) => item.path)));
    }
    await check("the range switch keeps the chart and marks the new range", `
        $('#metric-zoom-modal [data-metric-range="24h"]').hasClass('active') &&
        $('#metric-zoom-modal [data-metric-range="1h"]').hasClass('active') === false &&
        $('#metric-zoom-modal .line-chart-frame').length === 1 &&
        $('#metric-zoom-modal .line-chart-line').length === 2`);
    await click('#metric-zoom-modal [data-metric-close]');
    await waitFor("$('#metric-zoom-modal').length === 0");

    await click("#net-ports-tab");
    await waitFor("$('#net-ports').hasClass('show')");
    await check("network detail lists the ports", `
        $('#net-port-body').text().includes('vnet0') &&
        $('#net-port-body').text().includes('52:54:00:00:00:01') &&
        $('#net-port-body').text().includes('192.168.122.10')`);
    await evaluate(`Object.defineProperty(navigator, 'clipboard', {configurable: true,
            value: {writeText: (text) => { window.__portCopied = String(text); return Promise.resolve(); }}});
        $('#net-port-body [data-copy-text="192.168.122.10"]').trigger('click')`);
    await waitFor("window.__portCopied === '192.168.122.10'");
    await check("network port and lease addresses expose copy actions", `
        $('#net-port-body [data-copy-text="52:54:00:00:00:01"]').length === 1 &&
        $('#net-port-body [data-copy-text="192.168.122.10"]').length === 1`);
    await click("#net-leases-tab");
    await waitFor("$('#net-leases').hasClass('show')");
    await check("network detail lists the DHCP leases", `
        $('#net-lease-body').text().includes('192.168.122.10') &&
        $('#net-lease-body').text().includes('db-1') &&
        $('#net-lease-body').text().includes('IPv4')`);
    await check("network detail offers the actions of the active network", `
        $('#net-actions [data-action=start]').prop('disabled') === true &&
        $('#net-actions [data-action=stop]').prop('disabled') === false &&
        $('#net-actions [data-action=delete]').length === 1`);
    await click("#net-actions [data-action=stop]");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks/net-a/action"), "network detail stop");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/networks/net-a/action");
        assert.deepEqual(JSON.parse(post.body), {node: "node-a", action: "stop"});
    }
    await waitFor(`${toastText}.includes('Action completed') && ` +
        "$('#net-actions [data-action=delete]').length === 1");
    await click("#net-actions [data-action=delete]");
    await waitFor("$('#confirm-modal').hasClass('show')");
    await check("the network detail delete asks first", `
        $('#confirm-modal').text().includes('Confirm delete network') &&
        $('#confirm-modal').text().includes('net-a')`);
    {
        const deleteBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "DELETE", "/api/v1/cluster/networks/net-a?node=node-a");
        // Toast suppresses duplicate messages. Check this delete's success
        // independently of the preceding stop notification and its timer.
        await evaluate("$('#lightstar-toast').empty()");
        await click("#confirm-modal [name=finish-btn]");
        await waitRequests((items) => count(items, "DELETE",
            "/api/v1/cluster/networks/net-a?node=node-a") === deleteBefore + 1,
            "network detail delete");
        await waitFor("$('#network-force-modal').hasClass('show')");
        await click("#network-force-modal input[type=checkbox]");
        await click("#network-force-modal [name=finish-btn]");
        await waitRequests((items) => count(items, "DELETE",
            "/api/v1/cluster/networks/net-a?node=node-a&force=true") === 1, "forced network delete");
    }
    await waitFor(`${toastText}.includes('Action completed')`);
    console.log("PASS network detail renders ports, leases, stats and fans the actions out");

    // ---- datastores: detail overview (administrator) ----------------------
    // The manager has no datastore create: the page stays a read-only view of
    // the node pools, with capacity facts and the usage trend.
    await evaluate("location.hash = '#/datastores'");
    await waitFor("$('#table-body .js-row').length === 2");
    await check("the datastores page has no create entry", `
        $('#create').length === 0 && $('#batch-bar').length === 1`);
    await evaluate("location.hash = '#/datastores/node-a/store-a'");
    await waitFor("$('#ds-title').text() === 'store-a' && " +
        "$('#ds-body').text().includes('Usage trend') && " +
        "$('[data-ds-spark-plot] .line-spark').length === 1");
    await check("datastore detail shows capacity, usage and the trend placeholder", `
        document.title.includes('store-a · node-a') &&
        $('#ds-node').text().trim() === 'node-a' &&
        $('#ds-body .card-body-hdl .node-name').length === 0 &&
        $('#ds-subtitle').text() === 'dir' &&
        $('#ds-state').attr('data-state') === 'running' &&
        $('#ds-overview').text().includes('1000.00B') &&
        $('#ds-overview').text().includes('600.00B') &&
        $('#ds-overview').text().includes('400.00B') &&
        $('#ds-overview').text().includes('60.0%') &&
        $('[data-ds-spark-plot] .line-spark').length === 1`);
    await check("the usage trend is a clickable card in the tile row", `
        $('#ds-trend-tile').hasClass('res-metric') &&
        $('#ds-trend-tile').hasClass('res-metric-button') &&
        $('#ds-trend-tile .line-spark').length === 1 &&
        $('#ds-trend-tile .res-metric-value').text() === '60.0%'`);
    await click("#ds-trend-tile");
    await waitFor("$('#metric-zoom-modal').hasClass('show') && " +
        "$('#metric-zoom-modal .line-chart-frame').length === 1");
    await check("the usage trend card opens the full chart with axes", `
        $('#metric-zoom-title').text().includes('Usage trend') &&
        $('#metric-zoom-title').text().includes('store-a') &&
        $('#metric-zoom-modal .line-chart-frame svg').length === 1 &&
        $('#metric-zoom-modal .line-chart-tick').length > 4 &&
        $('#metric-zoom-modal [data-metric-meta]').text().includes('600 B')`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/datastores/store-a/stats");
        await click('#metric-zoom-modal [data-metric-range="6h"]');
        const tally = await waitRequests((items) => count(items,
            "GET", "/api/v1/cluster/datastores/store-a/stats") > before, "6h usage stats");
        assert.ok(tally.some((item) => item.path.includes("/datastores/store-a/stats?node=node-a&range=6h")),
            JSON.stringify(tally.map((item) => item.path)));
    }
    await click('#metric-zoom-modal [data-metric-close]');
    await waitFor("$('#metric-zoom-modal').length === 0");
    {
        const statsBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/datastores/store-a/stats");
        await click("#refresh");
        await waitRequests((items) => count(items, "GET",
            "/api/v1/cluster/datastores/store-a/stats") > statsBefore, "datastore detail refresh");
    }
    console.log("PASS datastore detail renders the pool facts and refreshes them");

    // ---- environments: create dialog, task detail and delete -------------
    // A managed environment is an asynchronous ct- task: the create dialog
    // posts the definition and the detail page shows the task, the project and
    // the member guest the manager placed.
    const beforeBootstrap = environments[0];
    const failureStatus = {state: "bootstrap_failed", bootstrap: {stage: "post-create", state: "failed", exitCode: 42}};
    environments[0] = {...beforeBootstrap, ...failureStatus, members: [
        beforeBootstrap.members[0], {...beforeBootstrap.members[1], ...failureStatus},
    ]};
    await evaluate("location.hash = '#/environments'");
    await waitFor("$('#table-body .js-row').length === 2 && $('#create').length === 1");
    await check("environment list exposes a failed bootstrap", `
        $('#table-body tr[data-name="env-1"]').attr('data-state') === 'bootstrap_failed' &&
        $('#table-body [data-environment-bootstrap]').text().includes('post-create · Failed · Exit code 42')`);
    await check("environment names link to the dedicated detail page", `
        $('#create').text().includes('Create environment') &&
        $('#table-body .js-environment-detail').length === 2 &&
        $('#table-body tr[data-name="env-1"] a.js-environment-detail').attr('href') === '#/environments/env-1' &&
        $('#table-body tr[data-name="env-2"] button.js-environment-detail').length === 1`);
    await check("only a deployed environment exposes Capture evidence", `
        $('#table-body tr[data-name="env-1"] [data-environment-bundles]').text().includes("Capture evidence") &&
        !$('#table-body tr[data-name="env-2"] [data-environment-bundles]').length`);
    {
        const start = requests.length;
        await click('#table-body tr[data-name="env-1"] [data-environment-bundles]');
        await waitFor("$('#env-bundles-modal.show [data-bundle-target]:checked:enabled').length === 2");
        assert.equal(requests.slice(start).filter(r => r.method === "POST").length, 0);
        await click("#env-bundles-modal [data-diag-close]");
        await waitFor("$('.modal-backdrop').length === 0");
    }
    const failedBootstrap = environments[0];
    const runningStatus = {state: "bootstrapping", bootstrap: {stage: "post-create", state: "running"}};
    environments[0] = {...beforeBootstrap, ...runningStatus, members: [
        beforeBootstrap.members[0], {...beforeBootstrap.members[1], ...runningStatus},
    ]};
    await click('#table-body tr[data-name="env-1"] .js-environment-detail');
    await waitFor("location.hash === '#/environments/env-1' && $('#env-title').text() === 'env-1' && " +
        "$('#env-task-state').text() === 'Completed (100%)'");
    await check("a completed create task can still be bootstrapping", `
        $('#env-state').text() === 'Bootstrapping' &&
        $('#env-body table [data-member-bootstrap]').text().includes('post-create · Running')`);
    environments[0] = failedBootstrap;
    await waitFor("$('#env-state').attr('data-state') === 'bootstrap_failed' && $('#env-task-state').text() === 'Completed (100%)'");
    await check("bootstrap failure identifies the stage without offering a create retry", `
        $('#env-state').text() === 'Bootstrap failed' &&
        $('#env-body table [data-member-bootstrap]').text().includes('post-create · Failed · Exit code 42') &&
        !$('#env-actions [data-action=retry]').length`);
    environments[0] = beforeBootstrap;
    await check("managed environment detail page shows overview-style facts and instances", `
        document.title.includes('env-1 · node-a') &&
        $('#env-node').text().trim() === 'node-a' &&
        $('#env-subtitle').text() === 'alice' &&
        !$('#env-body').hasClass('detail-kv-only') &&
        $('#env-body .res-overview .res-facts').length >= 1 &&
        getComputedStyle(document.querySelector('#environment-detail .card-body')).maxHeight === 'none' &&
        getComputedStyle(document.querySelector('#environment-detail .card-body')).overflow === 'visible' &&
        getComputedStyle(document.querySelector('#env-body .res-facts')).display === 'grid' &&
        getComputedStyle(document.querySelector('#env-body .res-facts')).gridTemplateColumns.split(' ').length >= 2 &&
        getComputedStyle(document.querySelector('#env-body .res-facts .res-fact')).backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        $('#env-body .res-fact').length >= 9 &&
        $('#env-body').text().includes('/srv/app') &&
        $('#env-body h3').map((i, el) => $(el).text()).get().includes('Instances') &&
        $('#env-body table thead th').map((i, el) => $(el).text()).get().join('|') ===
            'Name|Node|Template|Clone mode|State|Networks|Instance' &&
        $('#env-body table a[href="#/guests/node-a/g-1"]').text().trim() === 'db-1' &&
        $('#env-body table a[href="#/guests/node-a/g-4"]').text().trim() === 'db-2' &&
        $('#env-body table [data-member-log="env-1"]').length === 1 &&
        $('#env-body table [data-member-log="env-1-b"]').length === 1 &&
        $('#env-body table').text().includes('k8s-net') &&
        $('#env-body dl a[href^="#/guests/"]').length === 0 &&
        $('#env-body dl [data-member-log]').length === 0 &&
        $('#env-actions [data-action=delete]').length === 1 &&
        $('#env-actions [data-action=clone]').length === 1`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/environments/env-1");
        await click("#refresh");
        await waitRequests((items) => count(items, "GET", "/api/v1/cluster/environments/env-1") > before,
            "managed environment detail refresh");
        await waitFor("$('#env-task-state').text() === 'Completed (100%)' && " +
            "$('#env-body').text().includes('/srv/app')");
    }
    await check("environment detail page refresh keeps the task and instances", `
        location.hash === '#/environments/env-1' &&
        $('#env-body table a[href="#/guests/node-a/g-1"]').text().trim() === 'db-1' &&
        $('#env-body table a[href="#/guests/node-a/g-4"]').text().trim() === 'db-2' &&
        $('#env-body table [data-member-log="env-1-b"]').length === 1 &&
        $('#env-body table').text().includes('k8s-net') &&
        $('#env-actions [data-action=delete]').length === 1`);
    await check("near expiry is highlighted on the environment", "$('#env-body .alert-warning').text().includes('Expires within 7 days')");
    for (const width of [1440, 390]) {
        await send("Emulation.setDeviceMetricsOverride",
            {width, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
        await check("Capture evidence sits beside Renew at " + width + "px", `(() => {
            const renew = document.querySelector('#env-actions [data-action=renew]');
            const capture = document.querySelector('#env-actions [data-environment-bundles]');
            if (!renew || !capture || document.querySelectorAll('#env-body [data-environment-bundles]').length !== 1) return false;
            const a = renew.getBoundingClientRect(), b = capture.getBoundingClientRect();
            return capture.textContent.includes('Capture evidence') && a.width > 0 && b.width > 0 &&
                Math.abs(a.top - b.top) < 1 && a.right <= b.left && b.right <= window.innerWidth;
        })()`);
    }
    await send("Emulation.setDeviceMetricsOverride",
        {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
    await click("#env-actions [data-action=renew]");
    await evaluate("$('#env-renew-days').val(90)");
    await click("#env-renew button");
    await waitFor("$('#env-actions [data-action=renew]').length === 1 && !$('#env-body .alert-warning').length");
    await waitFor("$('#env-task-state').text() === 'Completed (100%)'");
    await click('#env-body table [data-member-log="env-1-b"]');
    await waitFor("$('#envLogModal.show [data-log-output]').text() === 'worker bootstrap failed'");
    await check("the selected instance opens its own log dialog outside the instance table", `
        !$('#env-body [data-log-panel], #env-body [data-log-output]').length &&
        $('#envLogModal[role=dialog]').attr('aria-labelledby') === 'envLogTitle' &&
        $('#envLogTitle').text() === 'Bootstrap log · env-1-b' &&
        $('#envLogModal [data-diag-status]').text().includes('Exit code 42') &&
        $('#envLogModal [data-diag-status]').text().includes('Showing the most recent output only')`);
    await click("#envLogModal .modal-footer [data-diag-close]");
    await check("closing the worker log returns to its instance", `
        !$('#envLogModal, .modal-backdrop').length && document.activeElement.dataset.memberLog === 'env-1-b'`);
    {
        const original = environments[0].members;
        environments[0].members = [original[0], {...original[1], node: "node-b", state: "failed", error: "agent <offline>"},
            {name: "deleted", state: "deleted", node: "node-b", instance: "g-7"},
            {name: "unplaced", state: "creating"}];
        await click("#refresh");
        await waitFor("$('#env-body table a[href=\"#/guests/node-b/g-4\"]').length === 1");
        environments[0].members = original;
        await check("instance error is escaped and shown below State in the same cell", `
            $('#env-body table tbody tr').eq(1).children('td').length === 7 &&
            $('#env-body table [data-state=failed]').next('[data-member-error]').text() === 'agent <offline>' &&
            !$('#env-body table offline').length &&
            !$('#env-body table tbody tr').first().find('[data-member-error]').length`);
        await click("#env-body [data-environment-bundles]");
        await waitFor("$('#env-bundles-modal.show [data-bundle-capture]:enabled').length === 1");
        await check("only the two deployed members are selected for evidence capture", `
            $('#env-bundles-modal [data-bundle-target]').length === 2 &&
            $('[data-bundle-target]:checked').length === 2 && $('[data-bundle-all]').prop('checked')`);
        await click("[data-bundle-all]");
        await check("capture requires at least one member", "$('[data-bundle-capture]').prop('disabled')");
        await click("[data-bundle-all]");
        const start = requests.length;
        await evaluate("$('[data-bundle-reason]').val('  test & <b>logs</b>  ')");
        await click("[data-bundle-capture]");
        await waitFor("$('#env-bundles-modal [data-diag-status]').text() === '1 succeeded, 1 failed'");
        const captures = () => requests.slice(start).filter((r) => r.method === "POST").map((r) => r.path);
        const suffix = "/bundle?reason=" + encodeURIComponent("test & <b>logs</b>");
        const first = "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1" + suffix;
        const second = "/api/v1/nodes/node-b/proxy/api/v1/instance/g-4" + suffix;
        assert.deepEqual(captures().sort(), [first, second]);
        await check("partial capture keeps successful evidence and selects only the failed member", `
            $('[data-bundle-member=env-1] [data-bundle-history]').val() === 'bundle-1' &&
            $('[data-bundle-all]').prop('indeterminate') &&
            $('[data-bundle-member=env-1-b] [data-bundle-target]').prop('checked') &&
            $('[data-bundle-member=env-1-b] [data-bundle-state]').text().includes('node <busy>')`);
        await click("[data-bundle-capture]");
        await waitFor("$('#env-bundles-modal [data-diag-status]').text() === '1 succeeded, 0 failed'");
        assert.deepEqual(captures().sort(), [first, second, second]);
        await click("[data-bundle-member=env-1-b] [data-bundle-open]");
        await check("bundle details escape reasons and use the selected node for downloads", `
            $('[data-bundle-detail]').text().includes('test & <b>logs</b>') &&
            !$('[data-bundle-detail] b').length && $('[data-bundle-detail]').text().includes('snapshot-1') &&
            $('[data-bundle-detail] a[download]').attr('href') ===
                '/api/v1/nodes/node-b/proxy/api/v1/bundle/bundle-1/entries/console.log'`);
        await click("#env-bundles-modal [data-diag-refresh]");
        await waitFor("$('#env-bundles-modal [data-diag-refresh]:enabled').length === 1");
        await click("[data-bundle-member=env-1] [data-bundle-open]");
        await check("history with identical node-local IDs resolves to the correct member", `
            $('[data-bundle-detail] a[download]').attr('href') ===
                '/api/v1/nodes/node-a/proxy/api/v1/bundle/bundle-1/entries/console.log'`);
        await click("#env-bundles-modal [data-diag-close]");
    }
    await evaluate("location.hash = '#/environments'");
    await waitFor("$('#table-body .js-row').length === 2");
    await evaluate("$('#filter').val('env-2').trigger('input')");
    await click("#table-body .js-environment-detail");
    await waitFor("$('#environment-detail-modal').hasClass('show')");
    await check("node-local environment details show the selected row without delete", `
        getComputedStyle(document.querySelector('#environment-detail-body .res-facts')).display === 'grid' &&
        $('#environment-detail-body').text().includes('git@github.com:acme/repo.git') &&
        $('#environment-detail-body a').length === 0 &&
        $('#environment-detail-modal [data-detail-action=delete]').length === 0`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/environments?");
        await click('#environment-detail-modal [data-detail-action="refresh"]');
        await waitRequests((items) => count(items, "GET", "/api/v1/cluster/environments?") > before,
            "node-local environment detail refresh");
        await waitFor("$('#environment-detail-modal').hasClass('show') && " +
            "$('#environment-detail-body').text().includes('git@github.com:acme/repo.git')");
    }
    await click("#environment-detail-modal .modal-header .close");
    await waitFor("$('#environment-detail-modal').length === 0");
    await check("closing environment details preserves the list filter", `
        $('#filter').val() === 'env-2' && $('#table-body .js-row').length === 1 &&
        $('.modal-backdrop').length === 0`);
    {
        const local = environments[1];
        Object.assign(local, {instance: "g-local", instanceName: "local-app"});
        await click("#refresh");
        await waitFor("$('#table-body tr[data-name=env-2] [data-environment-bundles]').length === 1");
        await click("#table-body tr[data-name=env-2] .js-environment-detail");
        await waitFor("$('#environment-detail-modal.show [data-detail-action=bundles]').length === 1");
        await click("#environment-detail-modal [data-detail-action=bundles]");
        await waitFor("$('#env-bundles-modal.show [data-bundle-capture]:enabled').length === 1");
        await check("node environment targets its own guest in a single dialog", `
            $('.modal-backdrop').length === 1 && $('[data-bundle-target]:checked').length === 1 &&
            $('[data-bundle-member=env-2]').text().includes("local-app")`);
        await click("#env-bundles-modal [data-bundle-capture]");
        await waitFor("$('#env-bundles-modal [data-diag-status]').text() === '1 succeeded, 0 failed'");
        assert.equal(count(requests, "POST", "/api/v1/nodes/node-b/proxy/api/v1/instance/g-local/bundle"), 1);
        await click("#env-bundles-modal [data-diag-close]");
        await waitFor("$('.modal-backdrop').length === 0");
        Object.assign(local, {instance: "", instanceName: ""});
    }
    await evaluate("$('#filter').val('').trigger('input')");
    await click("#create");
    await waitFor("$('#create-modal').hasClass('show') && " +
        "$('#create-env-node option').length === 3 && " +
        "$('#create-env-template option').length === 4 && " +
        "$('#create-env-secret option').length === 2 && " +
        "$('#create-env-auto-secret option').length === 2 && " +
        "$('#create-modal .saved-ssh-keys select option').length === 1");
    await check("the environment create dialog offers auto placement and the templates", `
        $('#create-env-node option').first().val() === '' &&
        $('#create-env-node option').first().text().includes('Auto-select node') &&
        $('#create-env-node option').map((i, el) => el.value).get().join(',') === ',node-a,node-b' &&
        $('#create-env-template option').map((i, el) => el.value).get().join(',') ===
            'rocky-9,ubuntu-24.04,ubuntu-24.10,image:ubuntu' &&
        $('#create-env-template option').first().text().includes('node-b') &&
        $('#create-env-clone').val() === 'linked'`);
    await check("the create dialog is split into cards with key dropdowns", `
        $('#create-modal .modal-body .card').length === 4 &&
        $('#create-modal .card-header').map((i, el) => $(el).text().trim()).get().join('|') ===
            'Environment|Git repository|Automation repository|Guest configuration' &&
        $('#create-env-secret option').map((i, el) => el.value).get().join(',') === ',ci-key' &&
        $('#create-env-secret option').first().text().includes('Public repository') &&
        $('#create-env-auto-secret option').map((i, el) => el.value).get().join(',') === ',ci-key' &&
        $('#create-env-auto-secret option').first().text().includes('Use the project deploy key') &&
        $('#create-env-auto-secret option').last().text().includes('ci-key · node-a') &&
        $('#create-modal .saved-ssh-keys select option').first().text().includes('login-key · node-a')`);
    await check("post-create commands are collapsed by default", `
        !$('#create-env-post-collapse').hasClass('show') &&
        $('#create-modal [data-target="#create-env-post-collapse"]').attr('aria-expanded') === 'false'`);
    await check("create environment marks each step with a labelled status icon", `
        $('#create-env-steps .env-step-status[role=img]').length === 4 &&
        [...document.querySelectorAll('#create-env-steps a')].every((link, i) => {
            const icon = link.querySelector(i < 2 ? '.bi-asterisk' : '.bi-circle');
            return icon && icon.title === (i < 2 ? 'Required' : 'Optional') &&
                icon.getAttribute('aria-label') === icon.title && !link.textContent.includes(icon.title) &&
                getComputedStyle(icon, '::before').content !== 'none';
        }) &&
        !$('#create-env-pane-basics').text().includes('bash k8s/postcreate.sh')`);
    await check("the environment create dialog is a four-step wizard", `
        $('#create-env-steps a').length === 4 &&
        $('#create-env-steps a').first().hasClass('active') &&
        !$('#create-env-pane-basics').hasClass('d-none') &&
        $('#create-env-pane-repository').hasClass('d-none') &&
        $('#create-env-pane-automation').hasClass('d-none') &&
        $('#create-env-pane-guest').hasClass('d-none') &&
        $('#env-wizard-prev').prop('disabled') === true &&
        !$('#env-wizard-next').hasClass('d-none') &&
        $('#env-wizard-submit').hasClass('d-none')`);
    await click("#env-wizard-next");
    await check("the wizard validates the current step before moving on", `
        !$('#create-env-pane-basics').hasClass('d-none') &&
        !$('[data-environment-error]').hasClass('d-none') &&
        $('[data-environment-error]').text().includes('name is required')`);
    await evaluate("$('#create-env-node').val('node-a').trigger('change')");
    await waitFor("$('#create-env-template option').length === 3 && " +
        "$('#create-env-template').val() === 'ubuntu-24.04' && " +
        "$('#create-env-secret option').length === 2 && " +
        "$('#create-modal .saved-ssh-keys select option').length === 1");
    await check("choosing a node narrows the template list to that node", `
        $('#create-env-template option').first().val() === 'ubuntu-24.04'`);
    await evaluate("$('#create-env-name').val('env-new'); $('#create-env-clone').val('full')");
    await click("#create-env-disks [data-add-disk]");
    await evaluate("$('#create-env-disks input').val(0)");
    await click("#env-wizard-next");
    await check("a zero capacity data disk blocks the next step",
        "$('[data-environment-error]').text().includes('GiB') && $('#create-env-steps a').first().hasClass('active')");
    await evaluate("$('#create-env-disks input').val(16)");
    await click("#env-wizard-next");
    await waitFor("$('#create-env-steps a').eq(1).hasClass('active') && " +
        "!$('#create-env-pane-repository').hasClass('d-none')");
    await check("step 2 keeps only the repository fields visible", `
        $('#create-env-pane-basics').hasClass('d-none') &&
        $('#create-env-pane-automation').hasClass('d-none') &&
        $('#create-env-pane-guest').hasClass('d-none') &&
        $('#env-wizard-prev').prop('disabled') === false`);
    await evaluate(`$('#create-env-project').val('git clone "ssh://zhihui.ding@review.easystack.cn:29418/easystack/ovs"').trigger('input');
        $('#create-env-path').val('/home/ubuntu/app');
        $('#create-env-secret').val('ci-key')`);
    await check("a pasted git clone command keeps only the repository URL", `
        $('#create-env-project').val() === 'ssh://zhihui.ding@review.easystack.cn:29418/easystack/ovs'`);
    await click("#create-modal [data-test-project]");
    await waitFor("$('[data-project-preflight-result]').text().includes('reachable') && " +
        "$('#create-env-ref option').length === 3");
    assert.deepEqual(preflightRequests.at(-1), {
        node: "node-a",
        body: {url: "ssh://zhihui.ding@review.easystack.cn:29418/easystack/ovs", ref: "", secretRef: "ci-key", branches: true},
    });
    await evaluate("$('#create-env-ref').val('main')");
    preflightFailure = true;
    await click("#create-modal [data-test-project]");
    await waitFor("$('[data-project-preflight-result]').text().includes('not reachable')");
    preflightFailure = false;
    await evaluate(`$('#create-env-project').val('git fetch https://example.org/app.git refs/changes/18/98518/1 && echo unexpected').trigger('input')`);
    await check("an unsupported fetch command cannot become a repository or post-create script", `
        $('#create-env-project').val() === '' && $('#create-env-ref').val() === '' && $('#create-env-post').val() === ''`);
    await evaluate(`$('#create-env-project').val('git fetch ssh://zhihui.ding@review.easystack.cn:29418/easystack/ovs refs/changes/18/98518/1 && git checkout FETCH_HEAD').trigger('input')`);
    await check("a Gerrit checkout fills the project URL and the existing branch selector", `
        $('#create-env-project').val() === 'ssh://zhihui.ding@review.easystack.cn:29418/easystack/ovs' &&
        $('#create-env-ref').val() === 'refs/changes/18/98518/1' &&
        $('#create-env-post').val() === '' && $('#create-env-secret').val() === 'ci-key'`);
    await click("#create-modal [data-test-project]");
    await waitFor("$('#create-env-ref option').length === 4");
    assert.deepEqual(preflightRequests.at(-1), {
        node: "node-a",
        body: {url: "ssh://zhihui.ding@review.easystack.cn:29418/easystack/ovs",
            ref: "refs/changes/18/98518/1", secretRef: "ci-key", branches: true},
    });
    await check("branch discovery preserves the selected Gerrit patch set", `
        $('#create-env-ref').val() === 'refs/changes/18/98518/1' &&
        $('#create-env-ref option[value=main]').length === 1`);
    await click("#env-wizard-next");
    await waitFor("$('#create-env-steps a').eq(2).hasClass('active') && " +
        "!$('#create-env-pane-automation').hasClass('d-none')");
    await evaluate(`$('#create-env-auto-url').val('git clone "ssh://zhihui.ding@review.easystack.cn:29418/easystack/star-auto"').trigger('input')`);
    await check("the automation repository also filters a clone command", `
        $('#create-env-auto-url').val() === 'ssh://zhihui.ding@review.easystack.cn:29418/easystack/star-auto'`);
    await click("#create-modal [data-test-auto]");
    await waitFor("$('[data-auto-preflight-result]').text().includes('reachable') && " +
        "$('#create-env-auto-ref option').length === 3");
    assert.deepEqual(preflightRequests.at(-1), {
        node: "node-a",
        body: {url: "ssh://zhihui.ding@review.easystack.cn:29418/easystack/star-auto", ref: "", secretRef: "ci-key", branches: true},
    });
    await evaluate("$('#create-env-auto-ref').val('auto-main')");
    await click("#env-wizard-next");
    await waitFor("$('#create-env-steps a').eq(3).hasClass('active') && " +
        "!$('#create-env-pane-guest').hasClass('d-none')");
    await check("the final step swaps Next for Create", `
        $('#env-wizard-next').hasClass('d-none') &&
        !$('#env-wizard-submit').hasClass('d-none')`);
    await evaluate(`$('#create-env-post').val('make setup');
        $('#create-env-ssh').val('');
        $('#create-modal .saved-ssh-keys button').trigger('click');
        $('#create-env-ssh').val($('#create-env-ssh').val() + '\\nssh-rsa AAAATWO')`);
    {
        const listBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/environments");
        await click("#create-modal [name=finish-btn]");
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/environments"), "environment create");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/environments");
        assert.deepEqual(JSON.parse(post.body), {
            name: "env-new", node: "node-a", template: "ubuntu-24.04", clone: "full", dataDisks: [{sizeGiB: 16}],
            project: {url: "ssh://zhihui.ding@review.easystack.cn:29418/easystack/ovs", ref: "refs/changes/18/98518/1",
                path: "/home/ubuntu/app", postCreate: "make setup",
                auth: {type: "ssh_deploy_key", secretRef: "ci-key"},
                auto: {url: "ssh://zhihui.ding@review.easystack.cn:29418/easystack/star-auto", ref: "auto-main"}},
            sshKeys: ["ssh-ed25519 AAAALOGIN login@test", "ssh-rsa AAAATWO"],
        });
        await waitRequests((items) => count(items, "GET", "/api/v1/cluster/environments") > listBefore,
            "environment list reload after create");
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Environment creation queued') && ` +
        `${toastText}.includes('ct-env-1')`);
    console.log("PASS create environment posts the definition and reports its task");

    // A second member row turns the create request into the members[] form so
    // one cluster environment can create several VMs on the same node.
    await click("#create");
    await waitFor("$('#create-modal').hasClass('show') && " +
        "$('#create-env-template option').length === 4");
    await evaluate(`$('#create-env-name').val('env-multi');
        $('#create-env-node').val('node-a').trigger('change')`);
    await waitFor("$('#create-env-template option').length === 3 && " +
        "$('#create-env-template').val() === 'ubuntu-24.04'");
    await check("environment create uses instance wording for additional rows", `
        $('#create-env-instances-label').text() === 'Instances' &&
        $('#create-env-add-member').text().trim().includes('Add instance') &&
        $('#create-env-instances-hint').text().includes('Additional instances') &&
        $('#create-env-instances-hint').text().includes('first instance')`);
    await click("#create-env-add-member");
    await evaluate("$('#create-env-members [data-env-member-row] input[name=memberName]').val('vm2')");
    await check("the create dialog adds an instance row with node templates", `
        $('#create-env-members [data-env-member-row]').length === 1 &&
        $('#create-env-members input[name=memberName]').attr('aria-label') === 'Instance name' &&
        $('#create-env-members [data-remove-member]').attr('title') === 'Remove instance' &&
        $('#create-env-members select[name=memberTemplate]').val() === 'ubuntu-24.04' &&
        $('#create-env-members select[name=memberTemplate] option').map((i, el) => el.value).get().join(',') ===
            'ubuntu-24.04,ubuntu-24.10,image:ubuntu'`);
    await check("instance rows keep the name input and selects readable on one line", `
        (() => {
            const host = document.querySelector('#create-env-members');
            const row = host.querySelector('[data-env-member-row]');
            const name = row.querySelector('input[name=memberName]');
            const controls = [
                name,
                row.querySelector('select[name=memberNode]'),
                row.querySelector('select[name=memberTemplate]'),
                row.querySelector('select[name=memberClone]'),
                row.querySelector('[data-remove-member]'),
            ];
            const box = (el) => el.getBoundingClientRect();
            const hostBox = box(host);
            const nameBox = box(name);
            const center = nameBox.top + nameBox.height / 2;
            return nameBox.width >= 110 &&
                controls.slice(1, 4).every((el) => box(el).width >= 85) &&
                controls.every((el) => box(el).left >= hostBox.left - 1 &&
                    box(el).right <= hostBox.right + 1 &&
                    Math.abs(box(el).top + box(el).height / 2 - center) <= 8) &&
                row.scrollWidth <= row.clientWidth + 1 &&
                host.scrollWidth <= host.clientWidth + 1;
        })()`);
    await click("#create-env-add-network");
    await check("new requests start without data disks", "$('#create-modal [data-disk-row]').length === 0");
    await click("#create-env-disks [data-add-disk]");
    await click("#create-env-members [data-add-disk]");
    await click("#create-env-members [data-add-disk]");
    await click("#create-env-members [data-add-disk]");
    await click("#create-env-members [data-remove-disk]");
    await evaluate("$('#create-env-members [data-disk-row] input').last().val(32)");
    await check("the default environment lifetime is 365 days", "$('#create-env-ttl').val() === '365'");
    await evaluate("$('#create-env-ttl').val(366)");
    await click("#env-wizard-next");
    await check("a lifetime over one year is rejected", "$('[data-environment-error]').text().includes('365')");
    await evaluate("$('#create-env-ttl').val(45)");
    await click("#create-env-add-network");
    await click("#create-env-add-network");
    await check("the wizard limits networks to three distinct subnets", `
        $('#create-env-add-network').prop('disabled') &&
        $('#create-env-networks [name=networkPrefix]').map((i,el) => el.value).get().join() ===
            '10.77.1.0/24,10.77.2.0/24,10.77.3.0/24' &&
        $('#create-env-networks [data-network-members] input:checked').length === 6`);
    await evaluate(`$('#create-env-networks [data-network-members]').eq(1).find('input').first().prop('checked', false);
        $('#create-env-networks [data-network-members]').eq(2).find('input').last().prop('checked', false);
        $('#create-env-members [name=memberTemplate]').val('image:ubuntu')`);
    await check("a registered image can be selected separately from the first template", `
        $('#create-env-template').val() === 'ubuntu-24.04' &&
        $('#create-env-members [name=memberTemplate]').val() === 'image:ubuntu'`);
    await evaluate("$('#create-env-networks [data-remove-network]').slice(1).trigger('click')");
    await check("environment network row defaults and add limit", `
        $('#create-env-networks [data-env-network-row]').length === 1 &&
        $('#create-env-networks input[name=networkName]').val() === 'lab' &&
        $('#create-env-networks input[name=networkPrefix]').val() === '10.77.1.0/24' &&
        $('#create-env-networks input[name=networkMtu]').val() === '1450' &&
        $('#create-env-networks input[name=networkVni]').val() === '' &&
        $('#create-env-add-network').prop('disabled') === false &&
        $('#create-env-networks [data-remove-network]').attr('title') === 'Remove network'`);
    await click("#create-env-networks [data-remove-network]");
    await waitFor("$('#create-env-networks [data-env-network-row]').length === 0 && " +
        "$('#create-env-add-network').prop('disabled') === false");
    await click("#create-env-add-network");
    await evaluate(`$('#create-env-networks input[name=networkName]').val('k8s-net');
        $('#create-env-networks input[name=networkPrefix]').val('10.77.0.0/24');
        $('#create-env-networks input[name=networkMtu]').val('1450')`);
    await click("#create-env-add-network");
    await click("#create-env-add-network");
    await evaluate(`$('#create-env-networks [data-network-members]').eq(1).find('input').first().prop('checked', false);
        $('#create-env-networks [data-network-members]').eq(2).find('input').last().prop('checked', false)`);
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-repository').hasClass('d-none')");
    await evaluate("$('#create-env-project').val('https://github.com/acme/app.git')");
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-automation').hasClass('d-none')");
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-guest').hasClass('d-none')");
    await click("#create-modal [name=finish-btn]");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/environments" &&
            JSON.parse(item.body).name === "env-multi"), "multi environment create");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/environments" &&
            JSON.parse(item.body).name === "env-multi");
        assert.deepEqual(JSON.parse(post.body), {
            name: "env-multi", ttl: "45d", node: "node-a", template: "ubuntu-24.04", clone: "linked",
            project: {url: "https://github.com/acme/app.git"},
            members: [
                {name: "env-multi", template: "ubuntu-24.04", clone: "linked", dataDisks: [{sizeGiB: 8}], networks: ["k8s-net", "lab3"]},
                {name: "vm2", image: "ubuntu", clone: "linked", dataDisks: [{sizeGiB: 8}, {sizeGiB: 32}], networks: ["k8s-net", "lab2"]},
            ],
            networks: [
                {name: "k8s-net", provider: "vxlan-mesh", prefix: "10.77.0.0/24", mtu: 1450},
                {name: "lab2", provider: "vxlan-mesh", mtu: 1450},
                {name: "lab3", provider: "vxlan-mesh", mtu: 1450},
            ],
        });
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    console.log("PASS create environment submits multiple members");

    await click("#create");
    await waitFor("$('#create-env-template option').length === 4");
    await evaluate(`$('#create-env-name').val('env-mesh');
        $('#create-env-node').val('node-a').trigger('change')`);
    await waitFor("$('#create-env-template').val() === 'ubuntu-24.04'");
    await click("#create-env-add-member");
    await evaluate(`$('#create-env-members [name=memberName]').val('server');
        $('#create-env-members [name=memberNode]').val('node-b').trigger('change')`);
    await check("members can pick their own node and templates",
        "$('#create-env-members [name=memberTemplate]').val() === 'rocky-9'");
    await evaluate("$('#create-env-project').val('https://github.com/acme/app.git')");
    await click("#create-env-steps [data-step='3']");
    await click("#create-modal [name=finish-btn]");
    {
        const mesh = (item) => item.method === "POST" && item.path === "/api/v1/cluster/environments" &&
            JSON.parse(item.body).name === "env-mesh";
        const tally = await waitRequests((items) => items.some(mesh), "cross-node environment create");
        const body = JSON.parse(tally.find(mesh).body);
        assert.equal(body.node, "node-a");
        assert.equal(body.members[1].node, "node-b");
        assert.equal(body.networks, undefined);
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    console.log("PASS create environment places members on selected nodes without an environment network");

    await click("#create");
    await waitFor("$('#create-env-template option').length === 4");
    await evaluate(`$('#create-env-name').val('k8s-dev').trigger('input');
        $('#create-env-node').val('node-a').trigger('change')`);
    await waitFor("$('#create-env-template').val() === 'ubuntu-24.04'");
    await check("the first instance inherits the environment name", `
        $('#create-env-first-name').val() === '' &&
        $('#create-env-first-name').attr('placeholder') === 'k8s-dev' &&
        $('#create-env-hostnames').text().endsWith('k8s-dev')`);
    await click("#create-env-add-member");
    await evaluate(`$('#create-env-first-name').val(' master ').trigger('input');
        $('#create-env-members [name=memberName]').val('master').trigger('input');
        $('#create-env-members [name=memberNode]').val('node-b').trigger('change')`);
    await click("#env-wizard-next");
    await check("the first name participates in duplicate validation", `
        $('[data-environment-error]').text().includes('Instance names must be unique') &&
        !$('#create-env-pane-basics').hasClass('d-none')`);
    await evaluate("$('#create-env-members [name=memberName]').val('worker').trigger('input')");
    await evaluate("$('#create-env-first-labels').val('nodes=4')");
    await click("#env-wizard-next");
    await check("node count is automatic and cannot be supplied as a label", `
        $('[data-environment-error]').text().includes('nodes') &&
        $('[data-node-count]').text() === 'nodes=2nodes=2'`);
    await evaluate("$('#create-env-first-labels').val('master=true, zone=east'); $('[name=memberLabels]').val('zone=a, zone=b')");
    await click("#env-wizard-next");
    await check("duplicate comma-separated labels are rejected on the worker",
        "$('[data-environment-error]').text().includes('worker') && !$('#create-env-pane-basics').hasClass('d-none')");
    await evaluate("$('[name=memberLabels]').val('worker=true， pool=gpu\\ntype=a=b')");
    await check("members can pick their own node and preview guest hostnames", `
        $('#create-env-members [name=memberTemplate]').val() === 'rocky-9' &&
        $('#create-env-hostnames').text().endsWith('k8s-dev-master, k8s-dev-worker')`);
    await click("#create-env-add-network");
    await evaluate(`$('#create-env-project').val('https://github.com/acme/k8s-env.git');
        $('#create-env-post').val('k8s/postcreate.sh')`);
    await click("#create-env-steps [data-step='3']");
    await click("#create-modal [name=finish-btn]");
    {
        const mesh = (item) => item.method === "POST" && item.path === "/api/v1/cluster/environments" &&
            JSON.parse(item.body).name === "k8s-dev";
        const tally = await waitRequests((items) => items.some(mesh), "cross-node environment create");
        const body = JSON.parse(tally.find(mesh).body);
        assert.equal(body.node, "node-a");
        assert.deepEqual(body.members, [
            {name: "master", template: "ubuntu-24.04", clone: "linked", labels: {master: "true", zone: "east"}},
            {name: "worker", node: "node-b", template: "rocky-9", clone: "linked", labels: {worker: "true", pool: "gpu", type: "a=b"}},
        ]);
        assert.deepEqual(body.networks, [
            {name: "lab", provider: "vxlan-mesh", mtu: 1450},
        ]);
        assert.equal(body.project.postCreate, "k8s/postcreate.sh");
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    console.log("PASS cross-node Kubernetes environment includes role names, VXLAN and post-create");

    await evaluate("location.hash = '#/environments/k8s-dev'");
    await waitFor("$('#env-title').text() === 'k8s-dev' && $('#env-actions [data-action=clone]').length === 1");
    await check("environment member labels are visible", "$('#env-body [data-member-labels]').text().includes('worker=true')");
    await click("#env-actions [data-action=clone]");
    await waitFor(`$('#create-modal').hasClass('show') && $('#create-env-first-name').val() === 'master' &&
        $('#create-env-members [name=memberName]').val() === 'worker' &&
        $('#create-env-hostnames').text().endsWith('k8s-dev-copy-master, k8s-dev-copy-worker')`);
    await check("clones keep editable labels and regenerate the instance count", `
        $('#create-env-first-labels').val() === 'master=true, note=x\\\\,y' && $('[name=memberLabels]').val() === 'worker=true'`);
    await click("#create-env-add-member");
    await check("node count tracks all three members", "$('[data-node-count]').text() === 'nodes=3nodes=3nodes=3'");
    await evaluate("$('#create-env-members [data-remove-member]').last().trigger('click')");
    await click("#create-env-members [data-remove-member]");
    await check("a named single instance keeps its hostname after removing the worker",
        "$('#create-env-hostnames').text().endsWith('k8s-dev-copy-master')");
    await click("#create-env-steps [data-step='3']");
    await click("#create-modal [name=finish-btn]");
    {
        const single = (item) => item.method === "POST" && item.path === "/api/v1/cluster/environments" &&
            JSON.parse(item.body).name === "k8s-dev-copy";
        const tally = await waitRequests((items) => items.some(single), "single named instance clone");
        assert.deepEqual(JSON.parse(tally.find(single).body).members, [
            {name: "master", template: "ubuntu-24.04", clone: "linked", labels: {master: "true", note: "x,y"}},
        ]);
    }
    await waitFor("!$('#create-modal').hasClass('show')");

    await evaluate("location.hash = '#/environments/env-1'");
    await waitFor("$('#env-title').text() === 'env-1' && " +
        "$('#env-task-state').text().includes('Completed')");
    await check("environment detail renders the task, project and members", `
        document.title.includes('env-1 · node-a') &&
        $('#env-node').text().trim() === 'node-a' &&
        $('#env-body .card-body-hdl .node-name').length === 0 &&
        $('#env-subtitle').text() === 'alice' &&
        $('#env-state').attr('data-state') === 'ready' &&
        $('#env-task-state').text() === 'Completed (100%)' &&
        $('#env-body').text().includes('https://github.com/acme/repo') &&
        $('#env-body').text().includes('/srv/app') &&
        $('#env-body').text().includes('db-1') &&
        $('#env-body .res-metrics a[href^="#/guests/"]').length === 0 &&
        !$('#env-body .res-metrics').text().includes('Instance') &&
        $('#env-body table a[href="#/guests/node-a/g-1"]').text().trim() === 'db-1' &&
        $('#env-body table a[href="#/guests/node-a/g-4"]').text().trim() === 'db-2' &&
        $('#env-actions [data-action=delete]').length === 1`);
    await evaluate("location.hash = '#/environments/env-1'");
    await waitFor("location.hash === '#/environments/env-1' && $('#env-title').text() === 'env-1' && " +
        "$('#env-actions [data-action=clone]').length === 1");
    await check("managed environment detail page offers clone", `
        $('#env-actions [data-action=clone]').length === 1 &&
        $('#environment-detail-modal').length === 0`);
    await click("#env-actions [data-action=clone]");
    await waitFor("location.hash === '#/environments' && $('#create-modal').hasClass('show') && " +
        "$('#create-env-name').val() === 'env-1-copy' && " +
        "$('#create-env-node').val() === 'node-a' && " +
        "$('#create-env-template').val() === 'ubuntu-24.04' && " +
        "$('#create-env-project').val() === 'https://github.com/acme/repo' && " +
        "$('#create-env-ref').val() === 'main' && " +
        "$('#create-env-path').val() === '/srv/app' && " +
        "$('#create-env-networks [data-env-network-row]').length === 1");
    await check("cloning restores independent disk sizes", `
        $('#create-env-disks input').val() === '24' && $('#create-env-members [data-disk-row] input').val() === '30'`);
    await evaluate("$('#create-env-members [data-disk-row] input').val(48)");
    await check("cloning opens the environment wizard pre-filled and editable", `
        $('#environment-detail-modal').length === 0 &&
        $('#create-modal').hasClass('show') &&
        $('#create-env-name').val() === 'env-1-copy' &&
        $('#create-env-node').val() === 'node-a' &&
        $('#create-env-template').val() === 'ubuntu-24.04' &&
        $('#create-env-clone').val() === 'linked' &&
        $('#create-env-project').val() === 'https://github.com/acme/repo' &&
        $('#create-env-ref').val() === 'main' &&
        $('#create-env-path').val() === '/srv/app' &&
        $('#create-env-secret').val() === 'ci-key' &&
        $('#create-env-networks input[name=networkName]').val() === 'k8s-net' &&
        $('#create-env-networks input[name=networkPrefix]').val() === '10.77.0.0/24' &&
        $('#create-env-networks input[name=networkMtu]').val() === '1450' &&
        $('#create-env-networks input[name=networkVni]').val() === '' &&
        $('#create-env-add-network').prop('disabled') === false &&
        !$('#create-env-pane-basics').hasClass('d-none')`);
    await click("#create-env-networks [data-remove-network]");
    await waitFor("$('#create-env-networks [data-env-network-row]').length === 0 && " +
        "$('#create-env-add-network').prop('disabled') === false");
    await click("#create-env-add-network");
    await evaluate(`$('#create-env-networks input[name=networkName]').val('k8s-copy-net');
        $('#create-env-networks input[name=networkPrefix]').val('10.88.0.0/24');
        $('#create-env-networks input[name=networkMtu]').val('1450')`);
    await check("clone can remove and re-add the environment network", `
        $('#create-env-networks [data-env-network-row]').length === 1 &&
        $('#create-env-networks input[name=networkName]').val() === 'k8s-copy-net' &&
        $('#create-env-networks input[name=networkVni]').val() === '' &&
        $('#create-env-add-network').prop('disabled') === false`);
    await evaluate(`$('#create-env-name').val('env-1-copy2');
        $('#create-env-clone').val('full');
        $('#create-env-project').val('https://github.com/acme/repo2');
        $('#create-env-path').val('/srv/app2')`);
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-repository').hasClass('d-none')");
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-automation').hasClass('d-none')");
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-guest').hasClass('d-none')");
    await click("#create-modal [name=finish-btn]");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/environments" &&
            JSON.parse(item.body).name === "env-1-copy2"), "environment clone");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/environments" &&
            JSON.parse(item.body).name === "env-1-copy2");
        assert.deepEqual(JSON.parse(post.body), {
            name: "env-1-copy2", node: "node-a", template: "ubuntu-24.04", clone: "full",
            project: {url: "https://github.com/acme/repo2", ref: "main", path: "/srv/app2",
                auth: {type: "ssh_deploy_key", secretRef: "ci-key"}},
            members: [
                {name: "env-1-copy2", template: "ubuntu-24.04", clone: "full", dataDisks: [{sizeGiB: 24}]},
                {name: "env-1-b", template: "ubuntu-24.04", clone: "linked", node: "node-a", dataDisks: [{sizeGiB: 48}]},
            ],
            networks: [
                {name: "k8s-copy-net", provider: "vxlan-mesh", prefix: "10.88.0.0/24", mtu: 1450},
            ],
        });
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Environment clone queued') && ` +
        `${toastText}.includes('ct-env-1')`);
    console.log("PASS environment clone opens an editable pre-filled wizard and posts the edited definition");

    // The deep-linked detail page has no wizard of its own: clone hands the
    // source definition to the Environments route and opens the same wizard.
    await evaluate("location.hash = '#/environments/env-1'");
    await waitFor("$('#env-title').text() === 'env-1' && " +
        "$('#env-actions [data-action=clone]').length === 1");
    await click("#env-actions [data-action=clone]");
    await waitFor("location.hash === '#/environments' && " +
        "$('#create-modal').hasClass('show') && " +
        "$('#create-env-name').val() === 'env-1-copy' && " +
        "$('#create-env-template').val() === 'ubuntu-24.04'");
    await check("clone from the environment detail page reuses the editable wizard", `
        $('#create-env-project').val() === 'https://github.com/acme/repo' &&
        $('#create-env-path').val() === '/srv/app'`);
    await click("#create-modal [name=cancel-btn]");
    await waitFor("$('#create-modal').hasClass('show') === false && " +
        "$('#table-body .js-environment-detail').length === 2");
    await click('#table-body tr[data-name="env-1"] .js-environment-detail');
    await waitFor("location.hash === '#/environments/env-1' && " +
        "$('#env-actions [data-action=delete]').length === 1");
    await click("#env-actions [data-action=delete]");
    await waitFor("$('#confirm-modal').hasClass('show')");
    await check("the environment delete replaces details with a confirmation", `
        $('#confirm-modal').text().includes('Confirm delete environment') &&
        $('#confirm-modal').text().includes('env-1') &&
        $('#environment-detail-modal').length === 0 && $('.modal-backdrop').length === 1`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/environments?");
        await click("#confirm-modal [name=finish-btn]");
        await waitRequests((items) => items.some((item) => item.method === "DELETE" &&
            item.path === "/api/v1/cluster/environments/env-1"), "environment delete");
        await waitRequests((items) => count(items, "GET", "/api/v1/cluster/environments?") > before,
            "environment list reload after delete");
    }
    await waitFor("location.hash === '#/environments' && $('#table-body .js-row').length === 2");
    await waitFor(`${toastText}.includes('Environment deleted')`);
    console.log("PASS environment detail shows the task and refreshes the list after delete");

    await evaluate("location.hash = '#/environments/env-busy'");
    await waitFor("$('#env-title').text() === 'env-busy' && " +
        "$('#env-task-state').text().includes('Running')");
    await check("a creating environment shows its running task", `
        $('#env-state').attr('data-state') === 'creating' &&
        $('#env-task-state').text() === 'Running · guest (40%)' &&
        $('#env-error').hasClass('d-none')`);
    await click("#env-actions [data-action=delete]");
    await waitFor("$('#confirm-modal').hasClass('show')");
    await click("#confirm-modal [name=finish-btn]");
    await waitRequests((items) => items.some((item) => item.method === "DELETE" &&
        item.path === "/api/v1/cluster/environments/env-busy"), "busy environment delete");
    await waitFor("$('#env-error').hasClass('d-none') === false && " +
        "$('#env-error').text().includes('environment operation is still running')");
    await check("a delete while creating stays on the page and explains the wait", `
        location.hash === '#/environments/env-busy' &&
        $('#env-error').text().includes('environment operation is still running') &&
        $('#env-error').text().includes('still being created') &&
        $('#env-actions [data-action=delete]').length === 1`);
    console.log("PASS a delete while the create task runs is refused in the page");

    // A failed create keeps the record error and the task error on the page.
    await evaluate("location.hash = '#/environments/env-failed'");
    await waitFor("$('#env-title').text() === 'env-failed' && " +
        "$('#env-task-state').text().includes('clone failed')");
    await check("a failed environment keeps both error sources on the page", `
        $('#env-state').attr('data-state') === 'failed' &&
        $('#env-task-state').text() === 'Failed · guest (60%) · clone failed' &&
        $('#env-body .alert-danger').text().includes('image ubuntu is not present on node-a') &&
        $('#env-actions [data-action=delete]').length === 1 &&
        $('#env-actions [data-action=retry]').length === 1`);
    console.log("PASS a failed environment shows the record and task errors");
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/cluster/environments/env-failed/retry");
        await click("#env-actions [data-action=retry]");
        await waitRequests((items) => count(items, "POST",
            "/api/v1/cluster/environments/env-failed/retry") === before + 1, "environment retry");
        await waitFor("$('#env-state').attr('data-state') === 'creating' && " +
            "$('#env-task-state').text() === 'Running · create (20%)'");
    }
    await waitFor("($('#lightstar-toast').text() || '').includes('Environment retry queued · task ct-retry-1')");
    await check("retrying a failed environment from its detail page queues a new task", `
        location.hash === '#/environments/env-failed' &&
        $('#env-state').attr('data-state') === 'creating' &&
        $('#env-task-state').text() === 'Running · create (20%)' &&
        $('#env-error').hasClass('d-none') &&
        $('#env-actions [data-action=retry]').length === 0`);
    console.log("PASS retrying a failed environment reopens its create task");

    // The list row and the batch bar offer the same retry for a failed managed
    // environment; ready rows are not retryable and node-local rows have no
    // manager record to retry.
    failedEnvironment.state = "failed";
    failedEnvironment.taskId = "t-failed";
    failedEnvironment.error = "image ubuntu is not present on node-a";
    environments.push(failedEnvironment);
    await evaluate("location.hash = '#/environments'");
    await waitFor("$('#table-body .js-row').length === 3 && " +
        "$('#table-body tr[data-name=env-failed] [data-environment-retry]').length === 1");
    await check("the environments list exposes retry on a failed managed row", `
        $('#table-body tr[data-name=env-failed]').attr('data-state') === 'failed' &&
        $('#table-body tr[data-name=env-failed] [data-environment-retry]').text().includes('Retry') &&
        $('#table-body tr[data-name=env-1] [data-environment-retry]').length === 0`);
    await evaluate("$('#on-all').prop('checked', true).trigger('change')");
    await waitFor("$('#batch-count').text() === '3 selected' && " +
        "$('[data-batch-action=retry]').prop('disabled') === false");
    await check("the batch bar retries only failed managed environments", `
        $('[data-batch-action=retry]').length === 1 &&
        $('[data-batch-action=retry]').prop('disabled') === false &&
        $('[data-batch-action=delete]').prop('disabled') === false`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/cluster/environments/env-failed/retry");
        // Drop the failed row from the list before the batch refresh so the
        // remaining two rows prove the retried record left the failed state.
        environments.splice(environments.findIndex((item) => item.name === "env-failed"), 1);
        await click("#batch-buttons [data-batch-action=retry]");
        await waitRequests((items) => count(items, "POST",
            "/api/v1/cluster/environments/env-failed/retry") === before + 1, "batch environment retry");
        await waitFor("$('#table-body .js-row').length === 2 && " +
            "$('#lightstar-toast').text().includes('1 succeeded, 0 failed') && " +
            "$('#lightstar-toast').text().includes('2 skipped')");
    }
    console.log("PASS the batch bar retries failed managed environments");

    failedEnvironment.state = "failed";
    failedEnvironment.taskId = "t-failed";
    failedEnvironment.error = "image ubuntu is not present on node-a";
    environments.push(failedEnvironment);
    await evaluate("$('#refresh').click()");
    await waitFor("$('#table-body .js-row').length === 3 && " +
        "$('#table-body tr[data-name=env-failed] [data-environment-retry]').length === 1");
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/cluster/environments/env-failed/retry");
        environments.splice(environments.findIndex((item) => item.name === "env-failed"), 1);
        await click('#table-body tr[data-name=env-failed] [data-environment-retry]');
        await waitRequests((items) => count(items, "POST",
            "/api/v1/cluster/environments/env-failed/retry") === before + 1, "list environment retry");
        await waitFor("$('#table-body .js-row').length === 2 && " +
            "($('#lightstar-toast').text() || '').includes('Environment retry queued · task ct-retry-1')");
    }
    console.log("PASS the failed row retries the environment from the list");

    // Automation is renamed Catalog; old links redirect and the first tab is
    // guest templates. Catalog is an aggregate view with a Node column and no
    // node filter.
    await evaluate("location.hash = '#/automation'");
    await waitFor("location.hash === '#/catalog' && $('#catalog-body tr').length > 0");
    await check("legacy Automation URL redirects to Catalog", `
        $('#polarstar-tabs .polarstar-tab[data-tab=catalog]').hasClass('active')`);
    await check("Catalog uses its own logo in the rail and page header", `
        $('#polarstar-tabs .polarstar-tab[data-tab=catalog] img.polarstar-tab-logo').attr('src') === '/static/images/catalog.svg' &&
        $('#catalog-page-card img.page-mark-logo').attr('src') === '/static/images/catalog.svg'`);
    await check("Catalog first submenu is guest templates, not Environments", `
        $('#catalog-tabs .devices-tab').first().attr('data-tab') === 'templates' &&
        $('#catalog-tabs .devices-tab[data-tab=environments]').length === 0`);
    await check("Catalog has no node selector and shows node per row", `
        $('#catalog-node').length === 0 &&
        $('#catalog-head th').eq(1).text().toLowerCase() === 'node' &&
        $('#catalog-body tr').first().find('td').eq(1).text().includes('node-a')`);
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=secrets]').click()");
    await waitFor("$('#catalog-body tr').length === 2 && $('#catalog-body').text().includes('ci-key')");
    await check("Catalog deploy keys aggregate across nodes", `
        $('#catalog-body tr').first().find('td').eq(1).text().includes('node-a') &&
        $('#catalog-body').text().includes('ci-key')`);
    console.log("PASS Catalog aggregates resources with node columns");

    // ---- catalog Codex credentials --------------------------------------------
    // All three providers can stay configured; the default radio selects the
    // one bootstrap uses. Settings include model and think mode, and clearing
    // goes through confirmation.
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=auth]').click()");
    await waitFor("!$('#catalog-auth-panel').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured' && " +
        "$('#catalog-auth-panel [data-auth-model=codex]').val() === 'gpt-6.3-astra' && " +
        "$('#catalog-auth-panel [data-auth-reasoning=codex]').val() === 'high' && " +
        "$('#catalog-auth-panel [data-auth-codex-mode=apikey]').prop('checked') === true && " +
        "$('#catalog-auth-panel [data-auth-owner] option').length === 2 && " +
        "$('#catalog-auth-panel [data-auth-owner]').val() === 'admin'");
    await check("Catalog has a Codex auth tab with three configurable providers and a default radio", `
        $('#catalog-tabs .devices-tab[data-tab=auth]').length === 1 &&
        $('#catalog-table').hasClass('d-none') &&
        $('#catalog-filter-wrap').hasClass('d-none') &&
        $('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'admin' &&
        $('#catalog-auth-panel [data-auth-owner]').val() === 'admin' &&
        $('#catalog-auth-panel [data-auth-owner]').attr('data-auth-owner') === 'admin' &&
        $('#catalog-auth-panel [data-auth-owner] option').map((_, el) => el.value).get().join(',') === 'admin,bob' &&
        $('#catalog-auth-panel [data-auth-owner-group]').text().includes('Codex auth account') &&
        $('#catalog-auth-panel [data-auth-owner-group]').text().includes('Each account stores its own Codex auth') &&
        $('#catalog-auth-panel [data-auth-owner-group]').text().includes('manage another account') &&
        $('#catalog-auth-panel [role=note]').first().text().includes('stored per account') &&
        $('#catalog-auth-panel [role=note]').first().text().includes('no fallback') &&
        $('#catalog-auth-panel [data-auth-active]').length === 3 &&
        $('#catalog-auth-panel [data-auth-active]:checked').length === 0 &&
        $('#catalog-auth-panel [data-auth-active]:disabled').length === 3 &&
        $('#catalog-auth-panel [data-auth-card]').length === 3 &&
        $('#catalog-auth-panel [data-auth-card]:visible').length === 3 &&
        $('#catalog-auth-panel [role=radiogroup] [data-auth-badge]').length === 3 &&
        $('#catalog-auth-panel [data-auth-card] [data-auth-badge]').length === 0 &&
        $('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-badge=codexLb]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-base-url=codex]').val() === 'https://api.openai.com/v1' &&
        $('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://api.deepseek.com/' &&
        $('#catalog-auth-panel [data-auth-base-url=codex-lb]').val() === 'http://codex.easystack.cn:2455/backend-api/codex' &&
        $('#catalog-auth-panel [data-auth-model=deepseek]').val() === 'deepseek-flash' &&
        $('#catalog-auth-panel [data-auth-model=codex-lb]').val() === 'gpt-6.3-astra' &&
        $('#catalog-auth-panel [data-auth-test]:visible').length === 3 &&
        $('#catalog-auth-panel [data-auth-test]:visible').toArray().every(el => el.textContent.trim() === "Test Access") &&
        $('#catalog-auth-panel [data-auth-card]').toArray().every((el) =>
            getComputedStyle(el).borderTopColor === 'rgb(74, 74, 74)')`);
    // Every writer card carries the download action, but until a provider is
    // stored it stays disabled and clicking it must not reach the server.
    await check("unconfigured providers show a disabled Download config action", `
        $('#catalog-auth-panel [data-auth-download]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 3 &&
        $('#catalog-auth-panel [data-auth-download][aria-disabled=true]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download][tabindex="-1"]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download]').toArray().every((el) => {
            const id = $(el).attr('data-auth-download');
            return $(el).attr('href') === '/api/v1/catalog/auth/' + id + '/download?user=admin' &&
                $(el).attr('data-auth-download-owner') === 'admin' &&
                $(el).attr('download') === 'lightstar-codex-auth-' + id + '.zip' &&
                $(el).text().includes('Download config') &&
                $(el).attr('title').includes('~/.codex') &&
                $(el).find('i.bi-download').length === 1 &&
                $(el).closest('[data-auth-card]').attr('data-auth-card') === id;
        })`);
    await check("clicking an unconfigured card's disabled download is refused", `
        (async () => {
            document.querySelector('#catalog-auth-panel [data-auth-download="codex"]').click();
            await new Promise((done) => setTimeout(done, 150));
            const list = await fetch('/__requests').then((r) => r.json());
            return list.every((item) => !item.path.includes('/download'));
        })()`);
    await evaluate("$('#catalog-auth-panel [data-auth-key=codex]').val('sk-codex-dashboard'); " +
        "$('#catalog-auth-panel [data-auth-base-url=codex]').val('https://api.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=codex]').val('gpt-6.2-sol'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=codex]').val('xhigh')");
    await click("#catalog-auth-panel [data-auth-save=\"codex\"]");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/codex?user=admin" &&
        item.body.includes('"authMode":"apikey"') &&
        item.body.includes('"apiKey":"sk-codex-dashboard"') &&
        item.body.includes('"baseUrl":"https://api.example/v1"') &&
        item.body.includes('"model":"gpt-6.2-sol"') &&
        item.body.includes('"reasoningEffort":"xhigh"')), "Codex API-key save");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-key=codex]').val() === '' && " +
        "$('#catalog-auth-panel [data-auth-active=codex]').prop('checked') === true && " +
        "!$('#catalog-auth-panel [data-auth-in-use=codex]').hasClass('d-none')");
    await check("saving Codex API-key auth keeps it as the active default without echoing the key", `
        $('#catalog-auth-panel [data-auth-card].is-active').attr('data-auth-card') === 'codex' &&
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-badge=codexLb]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-key=codex]').val() === '' &&
        $('#catalog-auth-panel').text().indexOf('sk-codex-dashboard') < 0 &&
        !$('#catalog-auth-panel [data-auth-test="codex"]').hasClass('d-none')`);
    await check("only the configured provider offers an enabled Download config action", `
        $('#catalog-auth-panel [data-auth-download="codex"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('aria-disabled') === undefined &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('tabindex') === undefined &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('href') === '/api/v1/catalog/auth/codex/download?user=admin' &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('download') === 'lightstar-codex-auth-codex.zip' &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') === true &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('aria-disabled') === 'true' &&
        $('#catalog-auth-panel [data-auth-download="codex-lb"]').hasClass('disabled') === true`);
    await click("#catalog-auth-panel [data-auth-test=\"codex\"]");
    await waitRequests((items) => items.some((item) => item.method === "POST" &&
        item.path === "/api/v1/catalog/auth/codex/test?user=admin" &&
        item.body.includes('"model":"gpt-6.2-sol"') &&
        item.body.includes('"reasoningEffort":"xhigh"')), "Codex backend test");
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=codex]').hasClass('alert-success') && " +
        "$('#catalog-auth-panel [data-auth-test-result=codex]').text().includes('gpt-6.2-sol')");
    await check("testing the Codex backend reports model, think mode and URL", `
        $('#catalog-auth-panel [data-auth-test-result=codex]').text().includes('xhigh') &&
        $('#catalog-auth-panel [data-auth-test-result=codex]').text().includes('https://api.example/v1')`);

    await evaluate("$('#catalog-auth-panel [data-auth-key=deepseek]').val('sk-ds-dashboard'); " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val('https://ds.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val('deepseek-v4-pro'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=deepseek]').val('max')");
    // Hold the save open long enough to observe the per-provider busy state:
    // the downloading provider's action is disabled, the other card's is not.
    await evaluate("fetch('/__auth-hold?ms=600')");
    await click("#catalog-auth-panel [data-auth-save=\"deepseek\"]");
    await check("the saving provider's Download config is disabled while the save is in flight", `
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('aria-disabled') === 'true' &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('tabindex') === '-1' &&
        $('#catalog-auth-panel [data-auth-download="codex"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-save="deepseek"]').prop('disabled') === true`);
    await check("clicking the download while its provider is saving is refused", `
        (async () => {
            document.querySelector('#catalog-auth-panel [data-auth-download="deepseek"]').click();
            await new Promise((done) => setTimeout(done, 80));
            const list = await fetch('/__requests').then((r) => r.json());
            return list.every((item) => !item.path.includes('/download'));
        })()`);
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/deepseek?user=admin" &&
        item.body.includes('"apiKey":"sk-ds-dashboard"') &&
        item.body.includes('"baseUrl":"https://ds.example/v1"') &&
        item.body.includes('"model":"deepseek-v4-pro"') &&
        item.body.includes('"reasoningEffort":"max"')), "DeepSeek auth save");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-active=codex]').prop('checked') === true");
    await evaluate("fetch('/__auth-hold?ms=0')");
    await check("saving DeepSeek keeps the Codex credential and the existing default", `
        $('#catalog-auth-panel [data-auth-badge=codexLb]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-key=deepseek]').val() === '' &&
        $('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://ds.example/v1' &&
        $('#catalog-auth-panel [data-auth-in-use=deepseek]').hasClass('d-none')`);

    // The download is the provider's stored config, not the form and not the
    // active provider: dirty the form, download DeepSeek while Codex is still
    // the default, and verify the one GET leaves the page and the form alone.
    const authPutsBeforeDownload = (await evaluate(
        "fetch('/__requests').then((r) => r.json())")).filter((item) =>
        item.method === "PUT" && item.path.startsWith("/api/v1/catalog/auth")).length;
    const authHashBeforeDownload = await evaluate("location.hash");
    await evaluate("$('#catalog-auth-panel [data-auth-key=codex]').val('sk-dirty-download'); " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val('https://dirty.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val('dirty-model')");
    await click('#catalog-auth-panel [data-auth-download="deepseek"]');
    {
        const list = await waitRequests((items) => items.some((item) =>
            item.method === "GET" && item.path === "/api/v1/catalog/auth/deepseek/download?user=admin"),
            "DeepSeek config download");
        const downloads = list.filter((item) => item.path.includes("/download"));
        assert.equal(downloads.length, 1, "exactly one download request");
        assert.equal(downloads[0].role, "admin");
        assert.equal(downloads[0].body, "");
        assert.equal(list.filter((item) => item.method === "PUT" &&
            item.path.startsWith("/api/v1/catalog/auth")).length, authPutsBeforeDownload,
            "the download must not save form values");
        await new Promise((done) => setTimeout(done, 100));
        assert.equal(await evaluate("location.hash"), authHashBeforeDownload,
            "the download must not navigate the page");
        assert.equal(await evaluate(
            "$('#catalog-auth-panel [data-auth-key=codex]').val()"), "sk-dirty-download");
        assert.equal(await evaluate(
            "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val()"), "https://dirty.example/v1");
        assert.equal(await evaluate(
            "$('#catalog-auth-panel [data-auth-model=deepseek]').val()"), "dirty-model");
        assert.equal(await evaluate(
            "$('#catalog-auth-panel [data-auth-badge=deepseek]').text()"), "Configured");
    }
    console.log("PASS downloading a non-default provider fetches its stored config without saving the form");
    // Restore the form to the stored DeepSeek settings for the backend test.
    await evaluate("$('#catalog-auth-panel [data-auth-key=codex]').val(''); " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val('https://ds.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val('deepseek-v4-pro')");

    // Switching the default is an active-provider operation: every download
    // waits until it finishes, even for providers that are already stored.
    await evaluate("fetch('/__auth-hold?ms=600')");
    await click("#codex-auth-active-deepseek");
    await check("switching the default disables every Download config while it is in flight", `
        $('#catalog-auth-panel [data-auth-download].disabled').length === 3 &&
        $('#catalog-auth-panel [data-auth-download][aria-disabled=true]').length === 3 &&
        $('#catalog-auth-panel [data-auth-active]:disabled').length === 3`);
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/active?user=admin" &&
        item.body.includes('"provider":"deepseek"')), "DeepSeek default switch");
    await waitFor("$('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true && " +
        "!$('#catalog-auth-panel [data-auth-in-use=deepseek]').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-in-use=codex]').hasClass('d-none')");
    await evaluate("fetch('/__auth-hold?ms=0')");
    await check("only the new default has a highlighted card and matching label", `
        $('#catalog-auth-panel [data-auth-card].is-active').length === 1 &&
        $('#catalog-auth-panel [data-auth-card=deepseek]').hasClass('is-active') &&
        $('#catalog-auth-panel [data-auth-card=deepseek]').css('border-color') !==
            $('#catalog-auth-panel [data-auth-card=codex]').css('border-color') &&
        $('#catalog-auth-panel [data-auth-active=deepseek] + label').css('color') ===
            $('#catalog-auth-panel [data-auth-card=deepseek]').css('border-color')`);
    await check("selecting DeepSeek as default keeps every provider configured", `
        $('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true &&
        $('#catalog-auth-panel [data-auth-download="codex"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('href') === '/api/v1/catalog/auth/deepseek/download?user=admin' &&
        $('#catalog-auth-panel [data-auth-download="codex-lb"]').hasClass('disabled') === true`);

    await evaluate("fetch('/__auth-hold?ms=600')");
    await click("#catalog-auth-panel [data-auth-test=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "POST" &&
        item.path === "/api/v1/catalog/auth/deepseek/test?user=admin" &&
        item.body.includes('"model":"deepseek-v4-pro"') &&
        item.body.includes('"reasoningEffort":"max"')), "DeepSeek backend test");
    await check("a provider under a backend test keeps its Download config disabled", `
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('aria-disabled') === 'true' &&
        $('#catalog-auth-panel [data-auth-download="codex"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-test="deepseek"]').prop('disabled') === true`);
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=deepseek]').hasClass('alert-success') && " +
        "$('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('deepseek-v4-pro')");
    await evaluate("fetch('/__auth-hold?ms=0')");
    await check("testing DeepSeek reports its selected model and think mode", `
        $('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('max') &&
        $('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('https://ds.example/v1')`);

    await evaluate("$('#catalog-auth-panel [data-auth-base-url=deepseek]').val('http://fail.example')");
    await click("#catalog-auth-panel [data-auth-test=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "POST" &&
        item.path === "/api/v1/catalog/auth/deepseek/test?user=admin" &&
        item.body.includes('"baseUrl":"http://fail.example"')), "DeepSeek backend test failure");
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=deepseek]').hasClass('alert-danger') && " +
        "$('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('no accounts available')");
    await check("a failing backend test shows the backend error", `
        $('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('Access test failed') &&
        $('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('HTTP 503')`);

    await evaluate("$('#catalog-auth-panel [data-auth-key=deepseek]').val(''); " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val('https://ds2.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val('deepseek-flash'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=deepseek]').val('low')");
    await click("#catalog-auth-panel [data-auth-save=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/deepseek?user=admin" &&
        item.body.includes('"apiKey":""') &&
        item.body.includes('"baseUrl":"https://ds2.example/v1"') &&
        item.body.includes('"model":"deepseek-flash"') &&
        item.body.includes('"reasoningEffort":"low"')), "DeepSeek settings update");
    await waitFor("$('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://ds2.example/v1' && " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val() === 'deepseek-flash' && " +
        "$('#catalog-auth-panel [data-auth-reasoning=deepseek]').val() === 'low'");
    await check("updating DeepSeek URL/model/think keeps the write-only key and default", `
        $('#catalog-auth-panel [data-auth-key=deepseek]').val() === '' &&
        $('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true &&
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured'`);

    await evaluate("$('#catalog-auth-panel [data-auth-key=codex-lb]').val('sk-clb-dashboard'); " +
        "$('#catalog-auth-panel [data-auth-base-url=codex-lb]').val('http://clb.example/backend-api/codex'); " +
        "$('#catalog-auth-panel [data-auth-model=codex-lb]').val('gpt-6.3-astra'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=codex-lb]').val('high')");
    await click("#catalog-auth-panel [data-auth-save=\"codex-lb\"]");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/codex-lb?user=admin" &&
        item.body.includes('"apiKey":"sk-clb-dashboard"') &&
        item.body.includes('"baseUrl":"http://clb.example/backend-api/codex"') &&
        item.body.includes('"model":"gpt-6.3-astra"')), "codex-lb auth save");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=codexLb]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true");
    await check("all three providers can be configured while DeepSeek remains the default", `
        $('#catalog-auth-panel [data-auth-key=codex-lb]').val() === '' &&
        !$('#catalog-auth-panel [data-auth-in-use=deepseek]').hasClass('d-none') &&
        $('#catalog-auth-panel [data-auth-in-use=codex-lb]').hasClass('d-none') &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 0 &&
        ['codex', 'deepseek', 'codex-lb'].every((id) =>
            $('#catalog-auth-panel [data-auth-download="' + id + '"]').attr('href') ===
                '/api/v1/catalog/auth/' + id + '/download?user=admin' &&
            $('#catalog-auth-panel [data-auth-download="' + id + '"]').attr('download') ===
                'lightstar-codex-auth-' + id + '.zip')`);

    // Auth is per account: switching the administrator's owner selector to the
    // guest loads that account's own (empty) status, and every call for it
    // carries ?user=bob. The admin's configuration stays untouched.
    await evaluate("$('#catalog-auth-panel [data-auth-owner]').val('bob').trigger('change')");
    await waitFor("$('#catalog-auth-panel [data-auth-owner]').val() === 'bob' && " +
        "$('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'bob' && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured' && " +
        "$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Not configured' && " +
        "$('#catalog-auth-panel [data-auth-badge=codexLb]').text() === 'Not configured' && " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://api.deepseek.com/' && " +
        "$('#catalog-auth-panel [data-auth-model=codex]').val() === 'gpt-6.3-astra' && " +
        "$('#catalog-auth-panel [data-auth-codex-mode=apikey]').prop('checked') === true");
    await check("switching the owner to a guest loads that account's empty auth and updates downloads", `
        $('#catalog-auth-panel [data-auth-card].is-active').length === 0 &&
        $('#catalog-auth-panel [data-auth-owner]').val() === 'bob' &&
        $('#catalog-auth-panel [data-auth-owner]').attr('data-auth-owner') === 'bob' &&
        $('#catalog-auth-panel [data-auth-active]:checked').length === 0 &&
        $('#catalog-auth-panel [data-auth-active]:disabled').length === 3 &&
        $('#catalog-auth-panel [data-auth-in-use]').toArray().every((el) => el.classList.contains('d-none')) &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 3 &&
        ['codex', 'deepseek', 'codex-lb'].every((id) =>
            $('#catalog-auth-panel [data-auth-download="' + id + '"]').attr('href') ===
                '/api/v1/catalog/auth/' + id + '/download?user=bob' &&
            $('#catalog-auth-panel [data-auth-download="' + id + '"]').attr('data-auth-download-owner') === 'bob') &&
        $('#catalog-auth-panel [data-auth-key=deepseek]').val() === '' &&
        $('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://api.deepseek.com/'`);
    await evaluate("$('#catalog-auth-panel [data-auth-key=codex]').val('sk-codex-bob'); " +
        "$('#catalog-auth-panel [data-auth-base-url=codex]').val('https://bob.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=codex]').val('gpt-6.2-sol'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=codex]').val('xhigh')");
    await click("#catalog-auth-panel [data-auth-save=\"codex\"]");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/codex?user=bob" &&
        item.body.includes('"authMode":"apikey"') &&
        item.body.includes('"apiKey":"sk-codex-bob"') &&
        item.body.includes('"baseUrl":"https://bob.example/v1"') &&
        item.body.includes('"model":"gpt-6.2-sol"') &&
        item.body.includes('"reasoningEffort":"xhigh"')), "guest Codex save");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-active=codex]').prop('checked') === true && " +
        "$('#catalog-auth-panel [data-auth-key=codex]').val() === '' && " +
        "!$('#catalog-auth-panel [data-auth-in-use=codex]').hasClass('d-none')");
    await evaluate("$('#catalog-auth-panel [data-auth-key=deepseek]').val('sk-ds-bob'); " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val('https://bob-ds.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val('deepseek-v4-pro'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=deepseek]').val('max')");
    await click("#catalog-auth-panel [data-auth-save=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/deepseek?user=bob" &&
        item.body.includes('"apiKey":"sk-ds-bob"') &&
        item.body.includes('"baseUrl":"https://bob-ds.example/v1"') &&
        item.body.includes('"model":"deepseek-v4-pro"') &&
        item.body.includes('"reasoningEffort":"max"')), "guest DeepSeek save");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-active=codex]').prop('checked') === true && " +
        "!$('#catalog-auth-panel [data-auth-in-use=codex]').hasClass('d-none')");
    await click("#catalog-auth-panel [data-auth-test=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "POST" &&
        item.path === "/api/v1/catalog/auth/deepseek/test?user=bob" &&
        item.body.includes('"model":"deepseek-v4-pro"') &&
        item.body.includes('"reasoningEffort":"max"')), "guest DeepSeek test");
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=deepseek]').hasClass('alert-success') && " +
        "$('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('deepseek-v4-pro')");
    await evaluate("$('#catalog-auth-panel [data-auth-key=codex]').val('sk-dirty-bob')");
    await click('#catalog-auth-panel [data-auth-download="deepseek"]');
    await waitRequests((items) => items.some((item) => item.method === "GET" &&
        item.path === "/api/v1/catalog/auth/deepseek/download?user=bob"), "guest DeepSeek download");
    assert.equal(await evaluate("$('#catalog-auth-panel [data-auth-key=codex]').val()"), "sk-dirty-bob",
        "the guest download must not touch the form");
    await evaluate("$('#catalog-auth-panel [data-auth-key=codex]').val('')");
    await click("#codex-auth-active-deepseek");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/active?user=bob" &&
        item.body.includes('"provider":"deepseek"')), "guest default switch");
    await waitFor("$('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true && " +
        "!$('#catalog-auth-panel [data-auth-in-use=deepseek]').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-in-use=codex]').hasClass('d-none')");
    await evaluate("$('#catalog-auth-panel [data-auth-owner]').val('admin').trigger('change')");
    await waitFor("$('#catalog-auth-panel [data-auth-owner]').val() === 'admin' && " +
        "$('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'admin' && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-badge=codexLb]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true && " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://ds2.example/v1' && " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val() === 'deepseek-flash'");
    await check("switching back to the admin owner restores the admin's own auth", `
        $('#catalog-auth-panel [data-auth-owner]').val() === 'admin' &&
        $('#catalog-auth-panel [data-auth-owner]').attr('data-auth-owner') === 'admin' &&
        $('#catalog-auth-panel [data-auth-base-url=codex]').val() === 'https://api.example/v1' &&
        $('#catalog-auth-panel [data-auth-model=codex]').val() === 'gpt-6.2-sol' &&
        $('#catalog-auth-panel [data-auth-reasoning=codex]').val() === 'xhigh' &&
        $('#catalog-auth-panel [data-auth-base-url=codex-lb]').val() === 'http://clb.example/backend-api/codex' &&
        $('#catalog-auth-panel [data-auth-codex-mode=apikey]').prop('checked') === true &&
        $('#catalog-auth-panel [data-auth-key=codex]').val() === '' &&
        $('#catalog-auth-panel [data-auth-key=deepseek]').val() === '' &&
        ['codex', 'deepseek', 'codex-lb'].every((id) =>
            $('#catalog-auth-panel [data-auth-download="' + id + '"]').attr('href') ===
                '/api/v1/catalog/auth/' + id + '/download?user=admin') &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 0 &&
        $('#catalog-auth-panel [data-auth-test="codex"]:visible').length === 1`);
    console.log("PASS Codex auth is per account: the admin manages the guest owner's credentials separately");
    await click("#catalog-auth-panel [data-auth-test=\"codex-lb\"]");
    await waitRequests((items) => items.some((item) => item.method === "POST" &&
        item.path === "/api/v1/catalog/auth/codex-lb/test?user=admin" &&
        item.body.includes('"baseUrl":"http://clb.example/backend-api/codex"')), "codex-lb backend test");
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=codex-lb]').hasClass('alert-success') && " +
        "$('#catalog-auth-panel [data-auth-test-result=codex-lb]').text().includes('gpt-6.3-astra')");
    await check("testing codex-lb reports its model and server URL", `
        $('#catalog-auth-panel [data-auth-test-result=codex-lb]').text().includes('codex-lb') &&
        $('#catalog-auth-panel [data-auth-test-result=codex-lb]').text().includes('http://clb.example/backend-api/codex')`);

    await click("#codex-auth-mode-authjson");
    await waitFor("$('#catalog-auth-panel [data-auth-codex-mode=authjson]').prop('checked') === true && " +
        "!$('#catalog-auth-panel [data-auth-codex-panel=authjson]').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-codex-panel=apikey]').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-test=codex]').is(':visible:enabled')");
    await evaluate("$('#catalog-auth-panel [data-auth-json=codex]').val('{\"auth_mode\":\"chatgpt\",\"tokens\":{}}'); " +
        "$('#catalog-auth-panel [data-auth-model=codex]').val('gpt-6.1-sol'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=codex]').val('low')");
    await evaluate(`$('[data-auth-json=codex]').val(JSON.stringify({auth_mode:"chatgpt",tokens:{access_token:"fake-session"}}))`);
    await click("#catalog-auth-panel [data-auth-test=codex]");
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=codex]').hasClass('alert-success')");
    const codexTests = () => requests.filter(r => r.path === "/api/v1/catalog/auth/codex/test?user=admin");
    assert.deepEqual(JSON.parse(codexTests().at(-1).body), {
        authMode: "authjson", content: '{"auth_mode":"chatgpt","tokens":{"access_token":"fake-session"}}',
        model: "gpt-6.1-sol", reasoningEffort: "low",
    });
    await check("Test Access leaves the unsaved Codex credential in the editor",
        "$('[data-auth-json=codex]').val().includes('fake-session')");
    await click("#catalog-auth-panel [data-auth-save=\"codex\"]");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/codex?user=admin" &&
        item.body.includes('"authMode":"authjson"') &&
        item.body.includes('"content"') &&
        item.body.includes('"model":"gpt-6.1-sol"') &&
        item.body.includes('"reasoningEffort":"low"')), "Codex auth.json save");
    await waitFor("$('#catalog-auth-panel [data-auth-model=codex]').val() === 'gpt-6.1-sol' && " +
        "$('#catalog-auth-panel [data-auth-reasoning=codex]').val() === 'low' && " +
        "$('#catalog-auth-panel [data-auth-json=codex]').val() === '' && " +
        "$('#catalog-auth-panel [data-auth-test=codex]').is(':visible:enabled')");
    await check("saving auth.json mode keeps the credential, model and think mode", `
        $('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true &&
        $('#catalog-auth-panel [data-auth-test=codex]').is(':visible:enabled')`);
    await click("#catalog-auth-panel [data-auth-test=codex]");
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=codex]').hasClass('alert-success')");
    assert.equal(JSON.parse(codexTests().at(-1).body).content, "");
    await check("auth.json mode still offers the Codex config download", `
        $('#catalog-auth-panel [data-auth-download="codex"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('aria-disabled') === undefined &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('href') === '/api/v1/catalog/auth/codex/download?user=admin' &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('download') === 'lightstar-codex-auth-codex.zip'`);

    await click("#catalog-auth-panel [data-auth-clear=\"deepseek\"]");
    await waitFor("$('#codex-auth-confirm').hasClass('show')");
    // Hold the DELETE open to observe the busy state of the clear.
    await evaluate("fetch('/__auth-hold?ms=600')");
    await click("#codex-auth-confirm [name=finish-btn]");
    await waitRequests((items) => items.some((item) => item.method === "DELETE" &&
        item.path === "/api/v1/catalog/auth/deepseek?user=admin"), "DeepSeek auth clear");
    await check("a provider being cleared keeps its Download config disabled", `
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('aria-disabled') === 'true' &&
        $('#catalog-auth-panel [data-auth-download="codex"]').hasClass('disabled') === false`);
    await waitFor("$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Not configured' && " +
        "$('#catalog-auth-panel [data-auth-active=codex]').prop('checked') === true && " +
        "!$('#catalog-auth-panel [data-auth-in-use=codex]').hasClass('d-none')");
    await evaluate("fetch('/__auth-hold?ms=0')");
    await check("clearing the active provider falls back to another configured provider", `
        $('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-badge=codexLb]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-clear=deepseek]').prop('disabled') === true &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('aria-disabled') === 'true' &&
        $('#catalog-auth-panel [data-auth-download="codex"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-download="codex-lb"]').hasClass('disabled') === false`);
    await click("#catalog-auth-panel [data-auth-clear=\"codex\"]");
    await waitFor("$('#codex-auth-confirm').hasClass('show')");
    await click("#codex-auth-confirm [name=finish-btn]");
    await waitRequests((items) => items.some((item) => item.method === "DELETE" &&
        item.path === "/api/v1/catalog/auth/codex?user=admin"), "Codex auth clear");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured' && " +
        "$('#catalog-auth-panel [data-auth-active=codex-lb]').prop('checked') === true && " +
        "!$('#catalog-auth-panel [data-auth-in-use=codex-lb]').hasClass('d-none')");
    await check("the highlight follows the fallback to codex-lb", `
        $('#catalog-auth-panel [data-auth-card].is-active').attr('data-auth-card') === 'codex-lb'`);
    await click("#catalog-auth-panel [data-auth-clear=\"codex-lb\"]");
    await waitFor("$('#codex-auth-confirm').hasClass('show')");
    await click("#codex-auth-confirm [name=finish-btn]");
    await waitRequests((items) => items.some((item) => item.method === "DELETE" &&
        item.path === "/api/v1/catalog/auth/codex-lb?user=admin"), "codex-lb auth clear");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=codexLb]').text() === 'Not configured' && " +
        "$('#catalog-auth-panel [data-auth-active]:checked').length === 0");
    await check("clearing the last provider leaves no active default and disables Clear", `
        $('#catalog-auth-panel [data-auth-card].is-active').length === 0 &&
        $('#catalog-auth-panel [data-auth-active]:disabled').length === 3 &&
        $('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-clear]:disabled').length === 3 &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 3 &&
        $('#catalog-auth-panel [data-auth-download][aria-disabled=true]').length === 3`);
    console.log("PASS Catalog configures all Codex auth providers, default, models and think modes");
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=secrets]').click()");
    await waitFor("!$('#catalog-table').hasClass('d-none') && " +
        "$('#catalog-body tr').length === 2 && $('#catalog-body').text().includes('ci-key')");

    // ---- catalog distribute (administrator) ------------------------------------
    // Distribute is a per-row action: the deploy key, image or template that
    // was clicked copies itself from the node that owns it to one other node,
    // and a guest template also carries the image it references. The dialog
    // follows the cluster task and summarises the per-item outcome before
    // closing.
    await check("the catalog page has no page-level Distribute action", `
        $('#catalog-page-card .card-header').text().indexOf('Distribute') < 0 &&
        $('#catalog-distribute-source').length === 0 &&
        $('#catalog-distribute-secrets').length === 0`);
    await click("#catalog-body tr:first-child .table-row-more");
    await waitFor("$('#catalog-body tr:first-child .table-row-menu').hasClass('show')");
    await check("a deploy key row offers Distribute next to download and delete", `
        $('#catalog-body tr:first-child [data-action=distribute]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=download-public-key]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=delete]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=distribute]').text().includes('Distribute')`);
    await click("#catalog-body tr:first-child [data-action=distribute]");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') && " +
        "$('#catalog-distribute-target option').length === 1");
    await check("the distribute dialog names the clicked deploy key and its source node", `
        $('#catalog-distribute-title').text() === 'Distribute deploy key' &&
        $('#catalog-distribute-item').text().includes('ci-key') &&
        $('#catalog-distribute-item').text().includes('node-a') &&
        $('#catalog-distribute-target option').length === 1 &&
        $('#catalog-distribute-target').val() === 'node-b' &&
        $('#catalog-distribute-datastore-group').hasClass('d-none') &&
        $('#catalog-distribute-submit').prop('disabled') === false`);
    await click("#catalog-distribute-submit");
    {
        const tally = await waitRequests((items) => items.some((item) =>
            item.method === "POST" && item.path === "/api/v1/cluster/catalog/copy"),
            "catalog copy POST");
        const post = tally.find((item) =>
            item.method === "POST" && item.path === "/api/v1/cluster/catalog/copy");
        const payload = JSON.parse(post.body);
        assert.equal(payload.target, "node-b");
        assert.equal(payload.source, undefined);
        assert.equal(payload.groups.length, 1);
        assert.equal(payload.groups[0].source, "node-a");
        assert.deepEqual(payload.groups[0].resources, ["secrets"]);
        assert.deepEqual(payload.groups[0].names, {secrets: ["ci-key"]});
        assert.equal(payload.datastore, undefined);
    }
    console.log("PASS a row distribute posts only the clicked deploy key");
    await waitFor("!$('#catalog-distribute-progress').hasClass('d-none') && " +
        "$('#catalog-distribute-items').text().includes('image/ubuntu: skipped (already exists)')");
    await check("Distribute dialog follows the running task and can be closed at any time", `
        $('#catalog-distribute-form').hasClass('d-none') &&
        $('#catalog-distribute-task').text() === 'ct-copy-1' &&
        $('#catalog-distribute-bar').attr('aria-valuenow') === '40' &&
        $('#catalog-distribute-percent').text() === '40%' &&
        $('#catalog-distribute-stage').text() === 'Images' &&
        $('#catalog-distribute-items').text().includes('secret/deploy-a: created') &&
        $('#catalog-distribute-submit').prop('disabled') === true &&
        $('#catalog-distribute-close').prop('disabled') === false &&
        $('#catalog-distribute-async').text().includes('manager task')`);
    await waitFor("!$('#catalog-distribute-summary').hasClass('d-none') && " +
        "$('#catalog-distribute-summary').text().includes('1 created')");
    await check("Distribute dialog shows the final summary and re-enables Close", `
        $('#catalog-distribute-bar').attr('aria-valuenow') === '100' &&
        $('#catalog-distribute-percent').text() === '100%' &&
        $('#catalog-distribute-stage').text() === 'Done' &&
        $('#catalog-distribute-items').text().includes('template/tpl: failed') &&
        $('#catalog-distribute-summary').hasClass('alert-warning') &&
        $('#catalog-distribute-summary').text() === '1 created · 1 skipped · 1 failed' &&
        $('#catalog-distribute-submit').hasClass('d-none') &&
        $('#catalog-distribute-close').prop('disabled') === false`);
    console.log("PASS catalog distribute renders the task items and the created/skipped/failed summary");
    await evaluate(`(() => {
        window.__catalogStats = 0;
        document.addEventListener('polarstar:stats', () => { window.__catalogStats += 1; });
        return true;
    })()`);
    const copyCloseSnapshot = await evaluate("fetch('/__requests').then((r) => r.json())");
    const secretsBeforeClose = count(copyCloseSnapshot, "GET", "/api/v1/cluster/secrets");
    await click("#catalog-distribute-close");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') === false");
    await waitRequests((tally) => count(tally, "GET", "/api/v1/cluster/secrets") > secretsBeforeClose,
        "catalog reload after the distribute dialog closed");
    await check("Closing the distribute dialog refreshes the catalog and the rail counters", `
        window.__catalogStats >= 1 && $('#catalog-body').length === 1`);
    console.log("PASS closing the distribute dialog reloads the catalog");

    // A template distribute carries the image the template references: the manager
    // creates images before templates, so the target can create the template.
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=templates]').click()");
    await waitFor("$('#catalog-tabs .devices-tab[data-tab=templates]').hasClass('is-active') && " +
        "$('#catalog-body').text().includes('ubuntu-24.04')");
    await click("#catalog-body tr:first-child .table-row-more");
    await waitFor("$('#catalog-body tr:first-child .table-row-menu').hasClass('show')");
    await click("#catalog-body tr:first-child [data-action=distribute]");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') && $('#catalog-distribute-target option').length === 1");
    await check("a template distribute names the image it carries over", `
        $('#catalog-distribute-title').text() === 'Distribute template' &&
        $('#catalog-distribute-item').text().includes('ubuntu-24.04') &&
        $('#catalog-distribute-item').text().includes('ubuntu') &&
        $('#catalog-distribute-item').text().includes('copied first') &&
        $('#catalog-distribute-datastore-group').hasClass('d-none') === false &&
        $('#catalog-distribute-target').val() === 'node-b'`);
    await click("#catalog-distribute-submit");
    {
        const wanted = (item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/catalog/copy" && item.body.includes('"templates":["ubuntu-24.04"]');
        const tally = await waitRequests((items) => items.some(wanted), "template copy POST");
        const post = tally.filter(wanted).pop();
        const payload = JSON.parse(post.body);
        assert.equal(payload.target, "node-b");
        assert.equal(payload.groups.length, 1);
        assert.equal(payload.groups[0].source, "node-a");
        assert.deepEqual(payload.groups[0].resources, ["images", "templates"]);
        assert.deepEqual(payload.groups[0].names, {images: ["ubuntu"], templates: ["ubuntu-24.04"]});
        assert.equal(payload.datastore, undefined);
    }
    await waitFor("!$('#catalog-distribute-summary').hasClass('d-none') && $('#catalog-distribute-submit').hasClass('d-none')");
    await click("#catalog-distribute-close");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') === false");
    console.log("PASS a template distribute also copies the image it references");

    // A rejected request (here 422 invalid_datastore) puts the form back with
    // the manager's message so the operator can fix the selection.
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=images]').click()");
    await waitFor("$('#catalog-tabs .devices-tab[data-tab=images]').hasClass('is-active') && " +
        "$('#catalog-body').text().includes('ubuntu.img')");
    await click("#catalog-body tr:first-child .table-row-more");
    await waitFor("$('#catalog-body tr:first-child .table-row-menu').hasClass('show')");
    await click("#catalog-body tr:first-child [data-action=distribute]");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') && " +
        "$('#catalog-distribute-target option').length === 1 && " +
        "$('#catalog-distribute-datastore option').length === 2");
    await check("an image distribute offers target datastores for the selected node", `
        $('#catalog-distribute-title').text() === 'Distribute image' &&
        $('#catalog-distribute-item').text().includes('ubuntu') &&
        $('#catalog-distribute-datastore-group').hasClass('d-none') === false &&
        $('#catalog-distribute-datastore option[value=""]').length === 1 &&
        $('#catalog-distribute-datastore option[value="store-b"]').length === 1 &&
        $('#catalog-distribute-datastore option[value="store-a"]').length === 0 &&
        $('#catalog-distribute-datastore').val() === ''`);
    await evaluate("$('#catalog-distribute-datastore').val('store-b')");
    await click("#catalog-distribute-submit");
    {
        const wanted = (item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/catalog/copy" &&
            item.body.includes('"datastore":"store-b"');
        const tally = await waitRequests((items) => items.some(wanted), "image copy POST with datastore");
        const post = tally.filter(wanted).pop();
        const payload = JSON.parse(post.body);
        assert.equal(payload.target, "node-b");
        assert.equal(payload.datastore, "store-b");
        assert.equal(payload.groups.length, 1);
        assert.equal(payload.groups[0].source, "node-a");
        assert.deepEqual(payload.groups[0].resources, ["images"]);
        assert.deepEqual(payload.groups[0].names, {images: ["ubuntu"]});
    }
    await waitFor("!$('#catalog-distribute-summary').hasClass('d-none')");
    await click("#catalog-distribute-close");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') === false");
    console.log("PASS an image distribute sends the selected target datastore");

    // A server-side rejection (for example the chosen datastore disappearing
    // between listing and submit) restores the form with the manager message.
    await click("#catalog-body tr:first-child .table-row-more");
    await waitFor("$('#catalog-body tr:first-child .table-row-menu').hasClass('show')");
    await click("#catalog-body tr:first-child [data-action=distribute]");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') && " +
        "$('#catalog-distribute-datastore option').length === 2");
    await evaluate("$('#catalog-distribute-datastore')" +
        ".append(new Option('bad-store', 'bad-store')).val('bad-store')");
    await click("#catalog-distribute-submit");
    await waitFor("!$('#catalog-distribute-error').hasClass('d-none') && " +
        "$('#catalog-distribute-error').text().includes('bad-store does not exist')");
    await check("Distribute dialog reports a rejected request and restores the form", `
        $('#catalog-distribute-form').hasClass('d-none') === false &&
        $('#catalog-distribute-progress').hasClass('d-none') &&
        $('#catalog-distribute-submit').prop('disabled') === false &&
        $('#catalog-distribute-close').prop('disabled') === false &&
        $('#catalog-distribute-error').hasClass('alert-danger')`);
    await click("#catalog-distribute-close");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') === false");
    console.log("PASS catalog distribute surfaces the server validation error in the dialog");

    // ---- catalog batch selection (administrator) -------------------------
    // The four catalog tabs select rows for a batch bar. A writer can select
    // across node and resources; the batch asks once, then runs the action for
    // each eligible row.
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=templates]').click()");
    await waitFor("$('#catalog-tabs .devices-tab[data-tab=templates]').hasClass('is-active') && " +
        "$('#catalog-body').text().includes('ubuntu-24.10')");
    await check("catalog tables lead with a selection column and a hidden batch bar", `
        $('#catalog-head th').eq(0).find('#catalog-select-all').length === 1 &&
        $('#catalog-body .js-select').length === 3 &&
        $('#catalog-batch-bar').hasClass('d-none') &&
        $('#catalog-batch-count').text() === '0 selected'`);
    await evaluate(`(() => {
        $('#catalog-body .js-select').eq(0).prop('checked', true).trigger('change');
        $('#catalog-body .js-select').eq(2).prop('checked', true).trigger('change');
        return true;
    })()`);
    await waitFor("$('#catalog-batch-count').text() === '2 selected' && " +
        "!$('#catalog-batch-bar').hasClass('d-none')");
    await check("selecting rows enables the eligible batch actions", `
        $('#catalog-batch-count').text() === '2 selected' &&
        $('[data-batch-action=distribute]').prop('disabled') === false &&
        $('[data-batch-action=delete]').prop('disabled') === false`);
    await click("#catalog-batch-buttons [data-batch-action=distribute]");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') && " +
        "$('#catalog-distribute-target option').length === 1");
    await check("a batch distribute names the selection and its shared source", `
        $('#catalog-distribute-title').text() === 'Distribute template' &&
        $('#catalog-distribute-item').text().includes('2 × ubuntu-24.04, ubuntu-24.10') &&
        $('#catalog-distribute-item').text().includes('node-a') &&
        $('#catalog-distribute-target').val() === 'node-b'`);
    await click("#catalog-distribute-submit");
    {
        const wanted = (item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/catalog/copy" &&
            item.body.includes('"templates":["ubuntu-24.04","ubuntu-24.10"]');
        const tally = await waitRequests((items) => items.some(wanted), "batch template copy POST");
        const payload = JSON.parse(tally.filter(wanted).pop().body);
        assert.equal(payload.target, "node-b");
        assert.equal(payload.groups.length, 1);
        assert.equal(payload.groups[0].source, "node-a");
        assert.deepEqual(payload.groups[0].resources, ["images", "templates"]);
        assert.deepEqual(payload.groups[0].names, {
            images: ["ubuntu"], templates: ["ubuntu-24.04", "ubuntu-24.10"],
        });
    }
    // The copy is one manager task now, so the dialog may be closed while it
    // runs: that only stops the progress mirror, never the copy itself.
    await waitFor("!$('#catalog-distribute-progress').hasClass('d-none') && " +
        "$('#catalog-distribute-submit').prop('disabled') === true");
    const templatesBeforeClose = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
        "GET", "/api/v1/cluster/templates");
    await click("#catalog-distribute-close");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') === false");
    await waitRequests((tally) => count(tally, "GET", "/api/v1/cluster/templates") > templatesBeforeClose,
        "catalog template reload after the batch distribute");
    await check("closing a running distribute leaves the manager task alone", `
        $('#catalog-distribute-modal').hasClass('show') === false &&
        $('#catalog-body').length === 1`);
    console.log("PASS a batch distribute posts one group per source node in one task and can be closed while it runs");

    await evaluate(`(() => {
        $('#catalog-body .js-select').eq(0).prop('checked', true).trigger('change');
        $('#catalog-body .js-select').eq(2).prop('checked', true).trigger('change');
        return true;
    })()`);
    await waitFor("$('#catalog-batch-count').text() === '2 selected'");
    await click("#catalog-batch-buttons [data-batch-action=delete]");
    await waitFor("$('#catalog-remove-modal').hasClass('show')");
    await check("a batch delete names the selection once", `
        $('#catalog-remove-title').text() === 'Remove' &&
        $('#catalog-remove-name').text() === '2 × ubuntu-24.04, ubuntu-24.10' &&
        $('#catalog-remove-prompt').text().includes('Are you sure you want to remove')`);
    await click("#catalog-remove-submit");
    {
        const tally = await waitRequests((items) => items.filter((item) => item.method === "DELETE" &&
            item.path.includes("/proxy/api/v1/template/ubuntu-")).length === 2,
            "batch template delete");
        const hits = tally.filter((item) => item.method === "DELETE" &&
            item.path.includes("/proxy/api/v1/template/ubuntu-"));
        assert.equal(hits[0].path, "/api/v1/nodes/node-a/proxy/api/v1/template/ubuntu-24.04");
        assert.equal(hits[1].path, "/api/v1/nodes/node-a/proxy/api/v1/template/ubuntu-24.10");
    }
    await waitFor("$('#catalog-remove-modal').hasClass('show') === false && " +
        "$('#lightstar-toast').text().includes('2 succeeded, 0 failed')");
    await waitFor("$('#catalog-batch-bar').hasClass('d-none')");
    console.log("PASS a batch delete removes every selected row and clears the selection");

    // ---- catalog row actions (administrator) -----------------------------
    // Deploy keys, images and templates can be downloaded or removed one row
    // at a time through the manager's node proxy. Deletes that the node refuses
    // (protected template, in-use image) require a second, forced confirmation.
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=secrets]').click()");
    await waitFor("$('#catalog-tabs .devices-tab[data-tab=secrets]').hasClass('is-active') && " +
        "$('#catalog-head th').last().text() === 'Actions' && " +
        "$('#catalog-body').text().includes('ci-key')");
    await check("deploy key rows offer download and delete", `
        $('#catalog-head th').last().text() === 'Actions' &&
        $('#catalog-head th').map((i, el) => $(el).text()).get().includes('Visibility') &&
        $('#catalog-body tr').first().find('.table-row-more').length === 1`);
    await check("catalog list shows each resource visibility", `
        $('#catalog-body tr').eq(0).text().includes('Private') &&
        $('#catalog-body tr').eq(1).text().includes('Public')`);
    await click("#catalog-body tr:first-child .table-row-more");
    await waitFor("$('#catalog-body tr:first-child .table-row-menu').hasClass('show')");
    await check("deploy key menu offers distribute, download and delete", `
        $('#catalog-body tr:first-child [data-action=download-public-key]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=download]').length === 0 &&
        $('#catalog-body tr:first-child [data-action=distribute]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=delete]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=download-public-key]').text().includes('Download public key')`);
    await check("deploy key download points at the node public-key route", `
        $('#catalog-body tr:first-child [data-action=download-public-key]').attr('href') ===
            '/api/v1/nodes/node-a/proxy/api/v1/secret/ci-key/public-key' &&
        $('#catalog-body tr:first-child [data-action=download-public-key]').attr('download') === 'ci-key.pub'`);
    {
        const key = await evaluate(`fetch('/api/v1/nodes/node-a/proxy/api/v1/secret/ci-key/public-key')
            .then((r) => r.text())`);
        assert.ok(String(key).includes("ssh-ed25519"), "public-key route must stream the key: " + key);
    }
    await click("#catalog-body tr:first-child [data-action=owner]");
    await waitFor("$('#owner-modal').hasClass('show') && " +
        "!$('#owner-modal').data('bs.modal')._isTransitioning");
    await check("catalog owner dialog shows the resource, owner and visibility", `
        $('#owner-guest-name').text() === 'ci-key' &&
        $('#owner-guest-node').text().includes('node-a') &&
        $('#owner-input').val() === 'admin' &&
        $('#owner-visibility-private').prop('checked') === true &&
        $('#owner-visibility-public').prop('checked') === false`);
    await evaluate("$('#owner-visibility-public').prop('checked', true).trigger('change')");
    await click("#owner-save");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "PUT" &&
            item.path === "/api/v1/cluster/secret/ci-key/owner?node=node-a"), "catalog secret owner");
        const put = tally.find((item) => item.method === "PUT" &&
            item.path === "/api/v1/cluster/secret/ci-key/owner?node=node-a");
        assert.deepEqual(JSON.parse(put.body), {owner: "admin", public: true});
    }
    await waitFor("$('#owner-modal').hasClass('show') === false");
    await click("#catalog-body tr:first-child .table-row-more");
    await waitFor("$('#catalog-body tr:first-child .table-row-menu').hasClass('show')");
    {
        const secretsBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/secrets");
        await click("#catalog-body tr:first-child [data-action=delete]");
        await waitFor("$('#catalog-remove-modal').hasClass('show')");
        await check("delete dialog names the deploy key", `
            $('#catalog-remove-title').text() === 'Remove' &&
            $('#catalog-remove-name').text() === 'ci-key' &&
            $('#catalog-remove-prompt').text().includes('Are you sure you want to remove')`);
        await click("#catalog-remove-submit");
        await waitRequests((items) => items.some((item) => item.method === "DELETE" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/secret/ci-key"),
            "deploy key delete without force");
        await waitFor("$('#catalog-remove-modal').hasClass('show') === false");
        await waitRequests((items) => count(items, "GET", "/api/v1/cluster/secrets") > secretsBefore,
            "catalog secret reload after delete");
    }
    console.log("PASS deploy key delete goes through the node proxy and reloads the tab");

    await evaluate("$('#catalog-tabs .devices-tab[data-tab=templates]').click()");
    await waitFor("$('#catalog-body').text().includes('rocky-9') && $('#catalog-head th').last().text() === 'Actions'");
    await click("#catalog-body tr:nth-child(2) .table-row-more");
    await waitFor("$('#catalog-body tr:nth-child(2) .table-row-menu').hasClass('show')");
    await check("template menu offers distribute and delete", `
        $('#catalog-body tr:nth-child(2)').text().includes('rocky-9') &&
        $('#catalog-body tr:nth-child(2) [data-action=distribute]').length === 1 &&
        $('#catalog-body tr:nth-child(2) [data-action=delete]').length === 1 &&
        $('#catalog-body tr:nth-child(2) [data-action=download]').length === 0 &&
        $('#catalog-body tr:nth-child(2) [data-action=download-public-key]').length === 0`);
    await click("#catalog-body tr:nth-child(2) [data-action=delete]");
    await waitFor("$('#catalog-remove-modal').hasClass('show')");
    await check("protected template requires an unchecked Force box before any deletion", `
        $('#catalog-remove-title').text() === 'Force remove' &&
        !$('#catalog-remove-force-group').hasClass('d-none') &&
        !$('#catalog-remove-force').prop('checked') && $('#catalog-remove-submit').prop('disabled')`);
    await evaluate("$('#catalog-remove-submit').trigger('click')");
    await click("#catalog-remove-force");
    await click("#catalog-remove-cancel");
    await waitFor("!$('#catalog-remove-modal').hasClass('show')");
    await evaluate("$('#catalog-body tr:nth-child(2) [data-action=delete]').trigger('click')");
    await waitFor("$('#catalog-remove-modal').hasClass('show') && !$('#catalog-remove-force').prop('checked')");
    await click("#catalog-remove-force");
    await click("#catalog-remove-submit");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "DELETE" &&
            item.path.endsWith("/template/rocky-9?force=true")), "forced template delete");
        const hits = tally.filter((item) => item.method === "DELETE" &&
            item.path.includes("/proxy/api/v1/template/rocky-9"));
        assert.deepEqual(hits.map((item) => item.path), ["/api/v1/nodes/node-b/proxy/api/v1/template/rocky-9?force=true"]);
    }
    await waitFor("!$('#catalog-remove-modal').hasClass('show')");
    console.log("PASS Force resets after cancellation and is required for protected template deletion");

    await evaluate("$('#catalog-body .js-select').slice(0,2).prop('checked', true).trigger('change')");
    await waitFor("$('#catalog-batch-count').text() === '2 selected'");
    await click("#catalog-batch-buttons [data-batch-action=delete]");
    await waitFor("$('#catalog-remove-modal').hasClass('show') && $('#catalog-remove-submit').prop('disabled')");
    await click("#catalog-remove-force");
    await click("#catalog-remove-submit");
    await waitFor("!$('#catalog-remove-modal').hasClass('show')");
    {
        const tally = await evaluate("fetch('/__requests').then((r) => r.json())");
        const hits = tally.filter((item) => item.method === "DELETE" && item.path.includes("/proxy/api/v1/template/"));
        assert.deepEqual(hits.slice(-2).map((item) => item.path).sort(), [
            "/api/v1/nodes/node-a/proxy/api/v1/template/ubuntu-24.04",
            "/api/v1/nodes/node-b/proxy/api/v1/template/rocky-9?force=true",
        ]);
    }
    console.log("PASS mixed batch forces only protected rows");

    await evaluate("$('#catalog-tabs .devices-tab[data-tab=images]').click()");
    await waitFor("$('#catalog-body').text().includes('ubuntu.img') && $('#catalog-head th').last().text() === 'Actions'");
    await click("#catalog-body tr:first-child .table-row-more");
    await waitFor("$('#catalog-body tr:first-child .table-row-menu').hasClass('show')");
    await check("image menu offers download, distribute and delete", `
        $('#catalog-body tr:first-child').text().includes('aarch64') &&
        $('#catalog-body tr:first-child [data-action=download]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=distribute]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=delete]').length === 1 &&
        $('#catalog-body tr:first-child [data-action=download-public-key]').length === 0`);
    await check("image download points at the node image data route", `
        $('#catalog-body tr:first-child [data-action=download]').attr('href') ===
            '/api/v1/nodes/node-a/proxy/api/v1/node/images/ubuntu/data' &&
        $('#catalog-body tr:first-child [data-action=download]').attr('download') === 'ubuntu'`);
    {
        const image = await evaluate(`fetch('/api/v1/nodes/node-a/proxy/api/v1/node/images/ubuntu/data')
            .then((r) => r.text())`);
        assert.equal(String(image), "image-bytes", "image data route must stream the file");
    }
    await click("#catalog-body tr:first-child [data-action=delete]");
    await waitFor("$('#catalog-remove-modal').hasClass('show')");
    await click("#catalog-remove-submit");
    await waitFor("$('#catalog-remove-title').text() === 'Force remove' && " +
        "$('#catalog-remove-submit').prop('disabled') === true");
    await check("an in-use image needs the force confirmation", `
        $('#catalog-remove-modal').hasClass('show') &&
        !$('#catalog-remove-force').prop('checked') &&
        $('#catalog-remove-hint').text().includes('used by template') &&
        $('#catalog-remove-submit').text() === 'Force remove'`);
    await click("#catalog-remove-force");
    await click("#catalog-remove-submit");
    {
        const tally = await waitRequests((items) => items.filter((item) => item.method === "DELETE" &&
            item.path.includes("/proxy/api/v1/image/ubuntu")).length === 2,
            "forced image delete");
        const hits = tally.filter((item) => item.method === "DELETE" &&
            item.path.includes("/proxy/api/v1/image/ubuntu"));
        assert.equal(hits[0].path, "/api/v1/nodes/node-a/proxy/api/v1/image/ubuntu",
            "the first delete must not force");
        assert.equal(hits[1].path, "/api/v1/nodes/node-a/proxy/api/v1/image/ubuntu?force=true",
            "the retry after the second confirmation must force");
    }
    await waitFor("$('#catalog-remove-modal').hasClass('show') === false");
    console.log("PASS in-use image delete retries with force after the second confirmation");

    await evaluate("$('#catalog-tabs .devices-tab[data-tab=tasks]').click()");
    await waitFor("$('#catalog-body').text().includes('environment.create') && " +
        "$('#catalog-body').text().includes('image.download') && " +
        "$('#catalog-body').text().includes('cluster.catalog.copy')");
    await check("the Task Center includes manager tasks and stays row-action free", `
        $('#catalog-head th').last().text() !== 'Actions' &&
        $('#catalog-body .table-row-more').length === 0 &&
        $('#catalog-head th').eq(0).find('#catalog-select-all').length === 1 &&
        $('#catalog-body tr').length === 5 &&
        $('#catalog-body tr').first().text().includes('PolarStar') &&
        $('#catalog-body .js-select').length === 5 &&
        $('#catalog-body .js-select:disabled').length === 2`);
    await click("#catalog-body tr:first-child .js-catalog-detail");
    await waitFor("$('#catalog-detail-modal').hasClass('show') && " +
        "$('#catalog-detail-body').text().includes('cluster.catalog.copy')");
    await check("task detail shows the full manager task record", `
        $('#catalog-detail-title').text() === 'Task details' &&
        getComputedStyle(document.querySelector('#catalog-detail-modal .modal-dialog')).width === '800px' &&
        $('#catalog-detail-body').text().includes('Task ID') &&
        $('#catalog-detail-body').text().includes('ct-copy-1') &&
        $('#catalog-detail-body').text().includes('admin') &&
        $('#catalog-detail-body').text().includes('node-a -> node-b') &&
        $('#catalog-detail-body').text().includes('image/escore: created') &&
        $('#catalog-detail-body').text().includes('100%') &&
        $('#catalog-detail-body .progress-bar').attr('style').includes('100%') &&
        $('#catalog-detail-actions').text() === ''`);
    await click("#catalog-detail-close");
    await waitFor("!$('#catalog-detail-modal').hasClass('show')");
    await evaluate("$('#catalog-select-all').prop('checked', true).trigger('change')");
    await waitFor("$('#catalog-batch-count').text() === '3 selected' && " +
        "!$('#catalog-batch-bar').hasClass('d-none')");
    await check("select-all skips the running node and manager tasks", `
        $('#catalog-body .js-select').eq(1).prop('disabled') &&
        $('#catalog-body .js-select').eq(1).prop('checked') === false &&
        $('#catalog-body .js-select').eq(3).prop('disabled') &&
        $('#catalog-body .js-select').eq(3).prop('checked') === false &&
        $('[data-batch-action=delete]').prop('disabled') === false`);
    await click("#catalog-batch-buttons [data-batch-action=delete]");
    await waitFor("$('#catalog-remove-modal').hasClass('show')");
    await check("a task batch delete keeps the records-only hint", `
        $('#catalog-remove-name').text().includes('3 ×') &&
        $('#catalog-remove-hint').text().includes('Only task records are deleted')`);
    await click("#catalog-remove-submit");
    {
        const wanted = (item) => item.method === "DELETE" &&
            (item.path === "/api/v1/nodes/node-a/proxy/api/v1/task/t-1" ||
                item.path === "/api/v1/nodes/node-b/proxy/api/v1/task/t-3" ||
                item.path === "/api/v1/cluster/tasks/ct-copy-1");
        const tally = await waitRequests((items) => items.filter(wanted).length === 3,
            "batch task delete");
        assert.equal(tally.filter(wanted).length, 3);
    }
    await waitFor("$('#catalog-remove-modal').hasClass('show') === false && " +
        "$('#lightstar-toast').text().includes('3 succeeded, 0 failed')");
    console.log("PASS finished tasks can be deleted in a batch without touching running ones");

    // ---- catalog create + detail dialogs (administrator) -----------------
    // The background-tasks tab has no create action; each resource tab shows
    // its own Add button.
    await check("the background tasks tab has no Add button", `
        $('#catalog-add-button').length === 0`);

    await evaluate("$('#catalog-tabs .devices-tab[data-tab=templates]').click()");
    await waitFor("$('#catalog-body').text().includes('ubuntu-24.04')");
    await check("templates tab shows Add template", `
        $('#catalog-add-button').length === 1 &&
        $('#catalog-add-button').text().includes('Add template')`);
    // The create entry sits on the toolbar row, next to the search box and
    // Refresh, instead of under the page title.
    await check("the Add action shares the row with search and refresh", `
        $('#catalog-add').closest('.card-body-hdl').length === 1 &&
        $('#catalog-add').parent().find('#catalog-refresh').length === 1 &&
        $('#catalog-add').parent().find('#catalog-filter').length === 1 &&
        $('#catalog-page-card .card-header #catalog-add').length === 0 &&
        $('#catalog-add').prev().attr('id') === 'catalog-refresh'`);
    await click("#catalog-add-button");
    await waitFor("$('#catalog-add-template-modal').hasClass('show') && " +
        "$('#catalog-add-template-node option').length === 2 && " +
        "$('#catalog-add-template-image option').length === 2");
    await check("Add template dialog loads nodes, images and defaults", `
        $('#catalog-add-template-node').val() === 'node-a' &&
        $('#catalog-add-template-image option').map((i, el) => el.value).get().join(',') === 'ubuntu,rocky' &&
        $('#catalog-add-template-version').val() === 'v1' &&
        $('#catalog-add-template-user').val() === 'root' &&
        $('#catalog-add-template-cpu').val() === '2' &&
        $('#catalog-add-template-mem').val() === '2048' &&
        $('#catalog-add-template-mindisk-unit').val() === 'GiB' &&
        $('#catalog-add-template-networks [data-template-network-row]').length === 1 &&
        $('#catalog-add-template-networks select[name=network]').val() === 'virbr0' &&
        $('#catalog-add-template-networks [data-remove-template-network]').prop('disabled') === true &&
        $('#catalog-add-template-submit').prop('disabled') === false`);
    // The image dropdown is node-local: a node without images cannot be used
    // as a template target until an image is registered there.
    await evaluate("$('#catalog-add-template-node').val('node-b').trigger('change')");
    await waitFor("$('#catalog-add-template-image').text().includes('Add an image to this node first')");
    await check("template image list follows the selected node", `
        $('#catalog-add-template-image').text().includes('Add an image to this node first') &&
        $('#catalog-add-template-submit').prop('disabled') === true`);
    await evaluate("$('#catalog-add-template-node').val('node-a').trigger('change')");
    await waitFor("$('#catalog-add-template-image option').length === 2 && " +
        "$('#catalog-add-template-image').val() === 'ubuntu'");
    await click("#catalog-add-template-add-network");
    await evaluate(`$('#catalog-add-template-name').val('tpl-new');
        $('#catalog-add-template-os').val('linux');
        $('#catalog-add-template-mindisk').val('10');
        $('#catalog-add-template-networks [data-template-network-row]').eq(1).find('select').val('vr-10000')`);
    await check("Add template accepts multiple network interfaces", `
        $('#catalog-add-template-networks [data-template-network-row]').length === 2 &&
        $('#catalog-add-template-networks [data-remove-template-network]').prop('disabled') === false`);
    await click("#catalog-add-template-submit");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/template"), "template create");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/template");
        assert.deepEqual(JSON.parse(post.body), {
            name: "tpl-new", version: "v1", image: "ubuntu", osFamily: "linux",
            defaultUser: "root", defaultCpu: 2, defaultMem: 2048, minDisk: "10GiB",
            interfaces: [
                {network: "net-a", source: "virbr0", model: "virtio"},
                {network: "lab", source: "vr-10000", model: "virtio"},
            ],
        });
    }
    await waitFor("$('#catalog-add-template-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Template created')`);
    console.log("PASS add template posts the node-local template payload");

    await click("#catalog-body tr:first-child .table-row-more");
    await click("#catalog-body tr:first-child [data-action=clone]");
    await waitFor("$('#catalog-add-template-modal').hasClass('show') && !$('#catalog-add-template-submit').prop('disabled')");
    await check("clone keeps the source image, settings and ordered virtual networks", `
        $('#catalog-add-template-title').text() === 'Clone template' &&
        $('#catalog-add-template-name').val() === 'ubuntu-24.04-copy' &&
        $('#catalog-add-template-user').val() === 'ubuntu' &&
        $('#catalog-add-template-mindisk').val() === '10' &&
        $('#catalog-add-template-image').val() === 'ubuntu' &&
        $('#catalog-add-template-networks select').map((_, el) => el.value).get().join(',') === 'virbr0,vr-10000'`);
    await evaluate("$('#catalog-add-template-node').val('node-b').trigger('change')");
    await waitFor("$('#catalog-add-template-networks select').first().text().includes('net-b')");
    await check("clone does not substitute networks when switching nodes", `
        $('#catalog-add-template-submit').prop('disabled') &&
        $('#catalog-add-template-networks select').first().val() === ''`);
    await evaluate("$('#catalog-add-template-node').val('node-a').trigger('change')");
    await waitFor("!$('#catalog-add-template-submit').prop('disabled')");
    await evaluate("$('#catalog-add-template-cpu').val(6)");
    await click("#catalog-add-template-submit");
    {
        const cloned = (item) => item.method === "POST" && item.path.endsWith("/proxy/api/v1/template") &&
            JSON.parse(item.body).name === "ubuntu-24.04-copy";
        const tally = await waitRequests((items) => items.some(cloned), "template clone");
        assert.deepEqual(JSON.parse(tally.find(cloned).body), {
            name: "ubuntu-24.04-copy", version: "v1", image: "ubuntu", osFamily: "ubuntu",
            defaultUser: "ubuntu", defaultCpu: 6, defaultMem: 2048, minDisk: "10GiB",
            interfaces: [{network: "net-a", source: "virbr0", model: "virtio"}, {network: "lab", source: "vr-10000", model: "virtio"}],
        });
    }
    await waitFor("!$('#catalog-add-template-modal').hasClass('show')");
    console.log("PASS clone submits edited defaults as an independent template");

    await evaluate("$('#catalog-tabs .devices-tab[data-tab=images]').click()");
    await waitFor("$('#catalog-body').text().includes('ubuntu.img')");
    await check("images tab shows Add image", `
        $('#catalog-add-button').length === 1 &&
        $('#catalog-add-button').text().includes('Add image')`);
    await click("#catalog-add-button");
    await waitFor("$('#catalog-add-image-modal').hasClass('show') && " +
        "$('#catalog-add-image-node option').length === 2 && " +
        "$('#catalog-add-image-datastore option').first().val() === 'datastore@01'");
    await check("Add image dialog loads only running datastores", `
        $('#catalog-add-image-datastore option').map((i, el) => el.value).get().join(',') === 'datastore@01' &&
        $('#catalog-add-image-upload-pane').hasClass('d-none') === false &&
        $('#catalog-add-image-register-pane').hasClass('d-none') === true &&
        $('#catalog-add-image-submit').prop('disabled') === false`);
    // The datastore dropdown is node-local; node-b exposes one active pool, so
    // the upload target follows the node selection.
    await evaluate("$('#catalog-add-image-node').val('node-b').trigger('change')");
    await waitFor("$('#catalog-add-image-datastore').val() === 'store-b'");
    await check("image datastore list follows the selected node", `
        $('#catalog-add-image-datastore option').map((i, el) => el.value).get().join(',') === 'store-b' &&
        $('#catalog-add-image-submit').prop('disabled') === false`);
    await evaluate("$('#catalog-add-image-node').val('node-a').trigger('change')");
    await waitFor("$('#catalog-add-image-datastore option').map((i, el) => el.value).get().join(',') === " +
        "'datastore@01'");
    await evaluate(`(() => {
        const input = $('#catalog-add-image-file')[0];
        const transfer = new DataTransfer();
        transfer.items.add(new File(["tiny"], "tiny.img", {type: "application/octet-stream"}));
        input.files = transfer.files;
        $('#catalog-add-image-name').val('tiny');
        $('#catalog-add-image-arch').val('aarch64');
        $('#catalog-add-image-os').val('linux');
        $('#catalog-add-image-user').val('root');
        return input.files.length === 1;
    })()`);
    await click("#catalog-add-image-submit");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path.includes("/proxy/api/v1/image/upload")), "image upload");
        const post = tally.find((item) => item.method === "POST" &&
            item.path.includes("/proxy/api/v1/image/upload"));
        const parsed = new URL("http://mock" + post.path);
        assert.equal(parsed.pathname, "/api/v1/nodes/node-a/proxy/api/v1/image/upload");
        assert.equal(parsed.searchParams.get("name"), "tiny");
        assert.equal(parsed.searchParams.get("datastore"), "datastore@01");
        assert.equal(parsed.searchParams.get("file"), "tiny.img");
        assert.equal(parsed.searchParams.get("arch"), "aarch64");
        assert.equal(parsed.searchParams.get("osFamily"), "linux");
        assert.equal(parsed.searchParams.get("defaultUser"), "root");
        assert.match(post.contentType, /multipart\/form-data; boundary=/, "multipart content type");
        assert.ok(post.body.includes('name="file"'), "multipart file part missing");
        assert.ok(post.body.includes('filename="tiny.img"'), "multipart file name missing");
    }
    await waitFor("$('#catalog-add-image-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Image created')`);
    console.log("PASS add image uploads multipart with the node/datastore query");

    await click("#catalog-add-button");
    await waitFor("$('#catalog-add-image-modal').hasClass('show') && " +
        "$('#catalog-add-image-datastore option').first().val() === 'datastore@01'");
    await evaluate("$('#catalog-add-image-register-mode').prop('checked', true).trigger('change')");
    await check("register mode swaps the file input for a datastore path", `
        $('#catalog-add-image-upload-pane').hasClass('d-none') &&
        $('#catalog-add-image-register-pane').hasClass('d-none') === false`);
    await evaluate(`$('#catalog-add-image-name').val('registered');
        $('#catalog-add-image-arch').val('x86_64');
        $('#catalog-add-image-path').val('images/base.qcow2');
        $('#catalog-add-image-os').val('linux');
        $('#catalog-add-image-user').val('ubuntu')`);
    await click("#catalog-add-image-submit");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/image"), "image register");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/image");
        assert.deepEqual(JSON.parse(post.body), {
            datastore: "datastore@01", file: "images/base.qcow2",
            name: "registered", arch: "x86_64", osFamily: "linux", defaultUser: "ubuntu",
        });
    }
    await waitFor("$('#catalog-add-image-modal').hasClass('show') === false");
    console.log("PASS add image registers an existing datastore file with JSON");

    await evaluate("$('#catalog-tabs .devices-tab[data-tab=secrets]').click()");
    await waitFor("$('#catalog-body').text().includes('ci-key')");
    await check("deploy keys tab shows Add deploy key", `
        $('#catalog-add-button').length === 1 &&
        $('#catalog-add-button').text().includes('Add deploy key')`);
    await click("#catalog-add-button");
    await waitFor("$('#catalog-add-secret-modal').hasClass('show') && " +
        "$('#catalog-add-secret-node option').length === 2");
    await check("Add deploy key dialog defaults to generating a key", `
        $('#catalog-add-secret-generate-mode').prop('checked') === true &&
        $('#catalog-add-secret-import-pane').hasClass('d-none') &&
        $('#catalog-add-secret-submit').prop('disabled') === false`);
    await evaluate("$('#catalog-add-secret-name').val('gen-key')");
    await click("#catalog-add-secret-submit");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/secret"), "deploy key generate");
        const post = tally.find((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/secret");
        assert.deepEqual(JSON.parse(post.body), {name: "gen-key", type: "ssh_deploy_key"});
    }
    await waitFor("$('#catalog-add-secret-result').hasClass('d-none') === false && " +
        "$('#catalog-add-secret-result-public').text().includes('AAAAGENERATED')");
    await check("generated deploy key shows the public key and fingerprint", `
        $('#catalog-add-secret-result-public').text().includes('ssh-ed25519 AAAAGENERATED') &&
        $('#catalog-add-secret-result-fingerprint').text() === 'SHA256:generated' &&
        $('#catalog-add-secret-submit').hasClass('d-none') &&
        $('#catalog-add-secret-copy').length === 1 &&
        $('#catalog-add-secret-download').length === 1`);
    await evaluate(`(() => {
        window.__keyCopied = null;
        const clipboard = {writeText: (text) => { window.__keyCopied = String(text); return Promise.resolve(); }};
        try {
            Object.defineProperty(navigator, 'clipboard', {value: clipboard, configurable: true});
        } catch (e) {
            navigator.clipboard.writeText = clipboard.writeText;
        }
        return true;
    })()`);
    await click("#catalog-add-secret-copy");
    await waitFor("window.__keyCopied !== null && window.__keyCopied.includes('AAAAGENERATED')");
    await waitFor(`${toastText}.includes('Public key copied')`);
    {
        const secretsBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/cluster/secrets");
        await click("#catalog-add-secret-cancel");
        await waitFor("$('#catalog-add-secret-modal').hasClass('show') === false");
        await waitRequests((items) => count(items, "GET", "/api/v1/cluster/secrets") > secretsBefore,
            "secrets reload after create");
    }
    console.log("PASS generated deploy key result can be copied and refreshes the tab");

    await click("#catalog-add-button");
    await waitFor("$('#catalog-add-secret-modal').hasClass('show') && " +
        "$('#catalog-add-secret-node option').length === 2");
    await evaluate("$('#catalog-add-secret-import-mode').prop('checked', true).trigger('change')");
    await check("import mode reveals the public key box", `
        $('#catalog-add-secret-import-pane').hasClass('d-none') === false`);
    await evaluate(`$('#catalog-add-secret-name').val('imp-key');
        $('#catalog-add-secret-public').val('ssh-ed25519 AAAAIMPORT imp-key')`);
    {
        const postBefore = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/nodes/node-a/proxy/api/v1/secret");
        await click("#catalog-add-secret-submit");
        const tally = await waitRequests((items) => count(items, "POST",
            "/api/v1/nodes/node-a/proxy/api/v1/secret") === postBefore + 1,
            "deploy key import");
        const post = tally.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/secret").pop();
        assert.deepEqual(JSON.parse(post.body), {name: "imp-key", type: "ssh_public_key",
            publicKey: "ssh-ed25519 AAAAIMPORT imp-key"});
    }
    await waitFor("$('#catalog-add-secret-result-public').text().includes('AAAAIMPORT')");
    await check("imported deploy key shows the imported public key", `
        $('#catalog-add-secret-result-fingerprint').text() === 'SHA256:imported'`);
    await click("#catalog-add-secret-cancel");
    await waitFor("$('#catalog-add-secret-modal').hasClass('show') === false");
    console.log("PASS deploy key import posts the public key");

    // ---- catalog read-only detail ----------------------------------------
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=templates]').click()");
    await waitFor("$('#catalog-body').text().includes('ubuntu-24.04')");
    await click("#catalog-body tr:nth-child(1) .js-catalog-detail");
    await waitFor("$('#catalog-detail-modal').hasClass('show')");
    await check("template detail renders centered label/value facts and interfaces", `
        $('#catalog-detail-title').text() === 'Template details' &&
        $('#catalog-detail-modal .modal-body').hasClass('detail-kv-only') &&
        getComputedStyle(document.querySelector('#catalog-detail-modal .modal-dialog')).width === '800px' &&
        getComputedStyle(document.querySelector('#catalog-detail-body dl')).display === 'grid' &&
        getComputedStyle(document.querySelector('#catalog-detail-body dl')).justifyContent === 'center' &&
        $('#catalog-detail-body').text().includes('ubuntu-24.04') &&
        $('#catalog-detail-body').text().includes('net-a · old-br') &&
        $('#catalog-detail-body').text().includes('10GiB') &&
        $('#catalog-detail-actions [data-detail-action=clone]').length === 1 &&
        $('#catalog-detail-body').text().includes('ubuntu') &&
        $('#catalog-detail-actions [data-detail-action=delete]').length === 1 &&
        $('#catalog-detail-actions [data-detail-action=download]').length === 0`);
    await click("#catalog-detail-actions [data-detail-action=clone]");
    await waitFor("!$('#catalog-detail-modal').hasClass('show') && $('#catalog-add-template-modal').hasClass('show') && " +
        "!$('#catalog-add-template-modal').data('bs.modal')._isTransitioning && !$('#catalog-add-template-submit').prop('disabled')");
    await check("template detail Clone opens an editable copy", "$('#catalog-add-template-name').val() === 'ubuntu-24.04-copy'");
    await click("#catalog-add-template-cancel");
    await waitFor("!$('#catalog-add-template-modal').hasClass('show')");

    await evaluate("$('#catalog-tabs .devices-tab[data-tab=images]').click()");
    await waitFor("$('#catalog-body').text().includes('ubuntu.img')");
    await click("#catalog-body tr:first-child .js-catalog-detail");
    await waitFor("$('#catalog-detail-modal').hasClass('show')");
    await check("image detail renders metadata with download and delete", `
        $('#catalog-detail-title').text() === 'Image details' &&
        getComputedStyle(document.querySelector('#catalog-detail-modal .modal-dialog')).width === '800px' &&
        $('#catalog-detail-body').text().includes('abc123') &&
        $('#catalog-detail-body').text().includes('100.0 MiB') &&
        $('#catalog-detail-body').text().includes('qcow2') &&
        $('#catalog-detail-actions [data-detail-action=download]').attr('href') ===
            '/api/v1/nodes/node-a/proxy/api/v1/node/images/ubuntu/data' &&
        $('#catalog-detail-actions [data-detail-action=delete]').length === 1`);
    await click("#catalog-detail-actions [data-detail-action=delete]");
    await waitFor("$('#catalog-remove-modal').hasClass('show') && " +
        "$('#catalog-detail-modal').hasClass('show') === false");
    await check("detail delete opens the remove confirmation", `
        $('#catalog-remove-name').text() === 'ubuntu' &&
        $('#catalog-remove-title').text() === 'Remove'`);
    await click("#catalog-remove-cancel");
    await waitFor("$('#catalog-remove-modal').hasClass('show') === false");

    await evaluate("$('#catalog-tabs .devices-tab[data-tab=secrets]').click()");
    await waitFor("$('#catalog-body').text().includes('ci-key')");
    await click("#catalog-body tr:first-child .js-catalog-detail");
    await waitFor("$('#catalog-detail-modal').hasClass('show')");
    await check("deploy key detail renders the key and fingerprint", `
        $('#catalog-detail-title').text() === 'Deploy key details' &&
        getComputedStyle(document.querySelector('#catalog-detail-modal .modal-dialog')).width === '800px' &&
        $('#catalog-detail-body').text().includes('SHA256:abc') &&
        $('#catalog-detail-body').text().includes('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA ci-key') &&
        $('#catalog-detail-actions [data-detail-action=download-public-key]').attr('href') ===
            '/api/v1/nodes/node-a/proxy/api/v1/secret/ci-key/public-key' &&
        $('#catalog-detail-actions [data-detail-action=delete]').length === 1`);
    await click("#catalog-detail-close");
    await waitFor("$('#catalog-detail-modal').hasClass('show') === false");
    console.log("PASS catalog detail dialog renders every resource type");

    // PolarStar user management: the manager shell shows its own users and
    // access tokens, and the manager-only cluster presets are available in the
    // token dialog.
    await evaluate("location.hash = '#/users'");
    await waitFor("$('#users-content').length === 1 && $('#users-content').text().includes('bob')");
    await check("manager users page lists accounts", `
        $('#users-content').text().includes('admin') && $('#users-content').text().includes('bob')`);
    await waitFor("$('#display-table tr.js-user-row').filter((i, el) => " +
        "$(el).find('.cell-user-name').text().trim().startsWith('bob'))" +
        ".find('.user-instance-preview').text() === 'db-1'");
    await check("manager users page shows assigned guest names instead of UUIDs", `
        $('#display-table tr.js-user-row').filter((i, el) =>
            $(el).find('.cell-user-name').text().trim().startsWith('bob'))
            .find('.user-instance-preview').attr('title') === 'db-1 (g-1)'`);
    await check("users sidebar counter reflects the manager user count", `
        $('[data-tab-count=users]').text() === '2'`);
    await evaluate("location.hash = '#/users?tab=tokens'");
    await waitFor("$('#users-content').text().includes('cluster-ci')");
    await check("manager tokens page lists cluster tokens", `
        $('#users-content').text().includes('cluster-ci')`);
    await evaluate("$('#users-content #create').click()");
    await waitFor("$('#createDialogModal').hasClass('show') && " +
        "$('#tokenOwner option').length === 2 && $('#tokenOwner').val() === 'admin'");
    await check("manager token dialog offers the automation preset with exactly two scopes", `
        $('#tokenGroup-cluster-read').length === 1 && $('#tokenGroup-cluster-write').length === 1 &&
        $('#tokenGroup-env-automation').closest('label').text().includes('Environment automation') &&
        $('#tokenGroup-env-automation').closest('label').find('small').text() === 'catalog:r, env:rw'`);
    await check("manager token dialog offers the owner-admin preset", `
        $('#tokenGroup-owner-admin').length === 1 &&
        $('#tokenGroup-owner-admin').closest('label').text().includes('Owner resources') &&
        $('#tokenGroup-owner-admin').closest('label').find('small').text() ===
            'catalog:rw, image:rw, guest:rw, network:rw'`);
    await check("manager token dialog hides node-only presets", `
        $('#tokenGroup-instance-read, #tokenGroup-node-service, #tokenGroup-catalog-read').length === 0`);
    // An administrator-owned token keeps every manager preset, including the
    // cluster write preset the API reserves for administrator owners.
    await check("admin token owner offers all four manager presets including cluster write", `
        $('#tokenOwner').val() === 'admin' &&
        $('#createDialogModal input[name="scopes"]').map((_, el) => el.value).get().join(',') ===
            'cluster-read,cluster-write,env-automation,owner-admin' &&
        ['cluster-read', 'cluster-write', 'env-automation', 'owner-admin'].every((group) =>
            !$('[data-token-group-row="' + group + '"]').hasClass('d-none') &&
            $('#tokenGroup-' + group).prop('disabled') === false) &&
        $('#tokenGroup-cluster-write').prop('checked') === false &&
        $('[data-token-guest-hint]').hasClass('d-none')`);
    // Checking cluster write and then switching to the guest owner clears the
    // box and hides the row, while the three allowed presets stay available.
    await evaluate("$('#tokenGroup-cluster-write').prop('checked', true); " +
        "$('#tokenOwner').val('bob').trigger('change')");
    await check("guest token owner hides and clears cluster write and explains the limit", `
        $('#tokenOwner').val() === 'bob' &&
        $('[data-token-group-row="cluster-write"]').hasClass('d-none') &&
        $('#tokenGroup-cluster-write').prop('checked') === false &&
        ['cluster-read', 'env-automation', 'owner-admin'].every((group) =>
            !$('[data-token-group-row="' + group + '"]').hasClass('d-none') &&
            $('#tokenGroup-' + group).prop('disabled') === false) &&
        !$('[data-token-guest-hint]').hasClass('d-none') &&
        $('[data-token-guest-hint]').text().includes('Environment automation') &&
        $('[data-token-guest-hint]').text().includes('Owner resources · read/write') &&
        $('[data-token-guest-hint]').text().includes('Cluster · read only') &&
        $('[data-token-guest-hint]').text().includes('Cluster · read/write requires an administrator')`);
    // Switching back to the administrator restores the preset; the cleared box
    // stays unchecked until it is selected again.
    await evaluate("$('#tokenOwner').val('admin').trigger('change')");
    await check("switching back to an admin owner restores the cluster write preset", `
        $('[data-token-group-row="cluster-write"]').hasClass('d-none') === false &&
        $('#tokenGroup-cluster-write').prop('disabled') === false &&
        $('#tokenGroup-cluster-write').prop('checked') === false &&
        $('[data-token-guest-hint]').hasClass('d-none')`);
    await evaluate("$('#tokenName').val('runner'); $('#tokenGroup-env-automation').click()");
    await click("#createDialogModal [name=finish-btn]");
    await waitFor("$('#tokenReveal').text().includes('env-automation')");
    const tokenPost = requests.find((item) => item.method === "POST" && item.path === "/api/v1/token");
    assert.deepEqual(JSON.parse(tokenPost.body).scopes, ["env-automation"]);
    assert.equal(JSON.parse(tokenPost.body).user, "admin");
    // A dismiss click during the reveal transition is ignored by Bootstrap, so
    // wait for the modal to settle before closing it and reopening the dialog.
    await waitFor("$('#tokenRevealModal').hasClass('show') && " +
        "!($('#tokenRevealModal').data('bs.modal') || {})._isTransitioning");
    await click("#tokenRevealModal [name=cancel-btn]");
    await waitFor("!$('#tokenRevealModal').hasClass('show') && $('.modal-backdrop').length === 0");

    // Create a guest-owned token: cluster write selected while the owner is
    // still admin must be cleared by the switch to bob and stay out of the
    // POST body; the allowed env-automation preset travels with the guest.
    await evaluate("$('#users-content #create').click()");
    await waitFor("$('#createDialogModal').hasClass('show') && " +
        "$('#tokenOwner option').length === 2 && $('#tokenOwner').val() === 'admin' && " +
        "!($('#createDialogModal').data('bs.modal') || {})._isTransitioning");
    await evaluate("$('#tokenName').val('bob-runner'); " +
        "$('#tokenGroup-cluster-write').prop('checked', true); " +
        "$('#tokenOwner').val('bob').trigger('change'); " +
        "$('#tokenGroup-env-automation').click()");
    await check("the guest token dialog keeps cluster write out of the selection", `
        $('#tokenOwner').val() === 'bob' &&
        $('[data-token-group-row="cluster-write"]').hasClass('d-none') &&
        $('#tokenGroup-cluster-write').prop('checked') === false &&
        $('#tokenGroup-env-automation').prop('checked') === true &&
        $('#tokenGroup-cluster-read').prop('checked') === false &&
        $('#tokenGroup-owner-admin').prop('checked') === false &&
        !$('[data-token-guest-hint]').hasClass('d-none')`);
    const guestPostsBefore = requests.filter((item) => item.method === "POST" &&
        item.path === "/api/v1/token").length;
    await click("#createDialogModal [name=finish-btn]");
    await waitFor("$('#tokenRevealModal').hasClass('show') && " +
        "$('#tokenReveal').text().includes('env-automation')");
    const guestPost = requests.filter((item) => item.method === "POST" &&
        item.path === "/api/v1/token")[guestPostsBefore];
    assert.ok(guestPost, "guest token create request");
    assert.equal(JSON.parse(guestPost.body).name, "bob-runner");
    assert.equal(JSON.parse(guestPost.body).user, "bob");
    assert.deepEqual(JSON.parse(guestPost.body).scopes, ["env-automation"]);
    await waitFor("$('#tokenRevealModal').hasClass('show') && " +
        "!($('#tokenRevealModal').data('bs.modal') || {})._isTransitioning");
    await click("#tokenRevealModal [name=cancel-btn]");
    await waitFor("!$('#tokenRevealModal').hasClass('show') && " +
        "!$('#createDialogModal').hasClass('show') && $('.modal-backdrop').length === 0");

    // A user-filtered Access Tokens deep link locks the dialog to that guest:
    // once the account list loads, cluster write stays hidden and the hint
    // explains why, even though the owner select cannot change.
    await evaluate("location.hash = '#/users?tab=tokens&user=bob'");
    await waitFor("$('#users-content [data-token-user-filter]').length === 1 && " +
        "$('#users-content [data-token-user-filter]').text().includes('bob')");
    await evaluate("$('#users-content #create').click()");
    await waitFor("$('#createDialogModal').hasClass('show') && " +
        "!($('#createDialogModal').data('bs.modal') || {})._isTransitioning && " +
        "$('#tokenOwner').val() === 'bob' && $('#tokenOwner').prop('disabled') === true && " +
        "!$('[data-token-guest-hint]').hasClass('d-none')");
    await check("locked guest owner filter hides cluster write and shows the hint", `
        $('#tokenOwner').val() === 'bob' && $('#tokenOwner').prop('disabled') === true &&
        $('#tokenOwner option').length === 1 &&
        $('[data-token-group-row="cluster-write"]').hasClass('d-none') &&
        $('#tokenGroup-cluster-write').prop('checked') === false &&
        $('#tokenGroup-cluster-read, #tokenGroup-env-automation, #tokenGroup-owner-admin').length === 3 &&
        !$('[data-token-guest-hint]').hasClass('d-none') &&
        $('#createDialogModal').text().includes('Cluster · read/write requires an administrator')`);
    await click("#createDialogModal [name=cancel-btn]");
    await waitFor("!$('#createDialogModal').hasClass('show') && $('.modal-backdrop').length === 0");
    console.log("PASS PolarStar users and access tokens pages");

    // ---- audit trail (administrator) -------------------------------------
    // The manager keeps its own audit trail behind the administrator-only
    // /api/audit* endpoints. The page shares the guests chrome: one filter
    // toolbar with a live search, a server-side rows-per-page pager and the
    // shared row action menu (view details / copy request ID).
    const auditCount = async (fragment) => (await evaluate(
        "fetch('/__requests').then((r) => r.json())"))
        .filter((item) => item.method === "GET" && item.path.startsWith("/api/audit?") &&
            item.path.includes(fragment)).length;
    await evaluate("location.hash = '#/audit'");
    await waitFor("$('#audit-body tr.js-audit-row').length === 10 && location.hash === '#/audit'");
    await check("Audit tab sits in the rail after Catalog and before Users", `
        $('#polarstar-tabs .polarstar-tab[data-tab=audit]').length === 1 &&
        (() => {
            const order = $('#polarstar-tabs .polarstar-tab').map((i, el) =>
                el.getAttribute('data-tab')).get();
            return order.indexOf('catalog') < order.indexOf('audit') &&
                order.indexOf('audit') < order.indexOf('users') &&
                $('#polarstar-tabs .polarstar-tab[data-tab=audit]').hasClass('active');
        })()`);
    await check("Audit page renders 10 English columns, 10 rows and the Node column", `
        document.title === 'Audit log - PolarStar' &&
        $('#audit-page-card .page-head-title').text() === 'Audit log' &&
        $('#audit-page-card thead th').map((i, el) => $(el).text()).get().join('|') ===
            'Time|User|Action|Node|Target|Method|Status|Result|Client|Actions' &&
        $('#audit-body tr.js-audit-row').length === 10 &&
        $('#audit-body tr.js-audit-row').first().attr('data-index') === '0' &&
        $('#audit-body tr.js-audit-row').first().find('.cell-audit-node').text() === 'node-a' &&
        $('#audit-body tr.js-audit-row').first().attr('data-node') === 'node-a' &&
        $('#audit-body tr.js-audit-row').first().attr('data-request-id') === 'req-000' &&
        $('#audit-q').closest('.list-filter').length === 1 &&
        $('#audit-q').attr('placeholder') === 'Search audit records' &&
        $('#audit-apply').length === 0 && $('.audit-filters').length === 0 &&
        $('#auditAdvanced').length === 1 &&
        $('#audit-advanced').text().includes('Advanced filters') &&
        $('#audit-export').text().includes('Export CSV') &&
        $('#audit-export').attr('href') === '/api/audit/export'`);
    await check("Audit toolbar, pager and total match the server metadata", `
        $('#audit-total').text() === '60 records' &&
        !$('#audit-pager').hasClass('d-none') &&
        $('#audit-pager').hasClass('polarstar-pager') &&
        $('#audit-pager-info').text() === '1–10 / 60' &&
        $('#audit-page-size').val() === '10' &&
        $('#audit-page-current').text() === '1' &&
        $('#audit-prev').hasClass('disabled') &&
        !$('#audit-next').hasClass('disabled')`);
    await check("Audit rows expose the shared row action menu", `
        $('#audit-body tr.js-audit-row').first().find('.table-row-actions').length === 1 &&
        $('#audit-body tr.js-audit-row').first().find('.table-row-more').attr('aria-expanded') === 'false' &&
        $('#audit-body tr.js-audit-row').first().find('.table-row-menu').attr('hidden') !== undefined &&
        $('#audit-body tr.js-audit-row').first().find('[data-action=detail]').text().includes('View details') &&
        $('#audit-body tr.js-audit-row').first().find('[data-action=copy-request-id]')
            .text().includes('Copy Request ID') &&
        $('#audit-body tr.js-audit-row').first().find('[data-action=copy-request-id]').prop('disabled') === false`);
    await waitFor("$('#audit-node option').length === 3 && $('#audit-user option').length === 4");
    await check("Audit advanced filters are populated from the meta endpoint", `
        $('#audit-node option').length === 3 &&
        $('#audit-user option').length === 4 &&
        $('#audit-action option').length === 4`);
    console.log("PASS audit trail renders guest-style toolbar, pager and row actions");

    // Live search: typing reloads after the debounce, without an Apply button.
    await evaluate("$('#audit-q').val('db-1').trigger('input')");
    {
        const list = await waitRequests((items) => items.some((item) => item.method === "GET" &&
            item.path.startsWith("/api/audit?") && item.path.includes("q=db-1")), "live audit search");
        const hit = list.find((item) => item.method === "GET" &&
            item.path.startsWith("/api/audit?") && item.path.includes("q=db-1"));
        assert.ok(hit.path.includes("limit=10") && hit.path.includes("offset=0"),
            "live search must restart the default page: " + hit.path);
    }
    await waitFor("$('#audit-body tr.js-audit-row').length === 1");
    await check("Live search debounces into a filtered request", `
        $('#audit-body tr.js-audit-row').length === 1 &&
        $('#audit-body').text().includes('db-1') &&
        $('#audit-total').text() === '1 records' &&
        $('#audit-pager-info').text() === '1–1 / 1' &&
        $('#audit-page-current').text() === '1' &&
        $('#audit-prev').hasClass('disabled') && $('#audit-next').hasClass('disabled') &&
        $('#audit-export').attr('href') === '/api/audit/export?q=db-1'`);
    await evaluate("$('#audit-q').val('nothing-matches').trigger('input')");
    await waitRequests((items) => items.some((item) => item.method === "GET" &&
        item.path.startsWith("/api/audit?") && item.path.includes("q=nothing-matches")), "empty audit search");
    await waitFor("$('#audit-empty').length === 1");
    await check("An empty search shows the colspan row and hides the pager", `
        $('#audit-empty td').attr('colspan') === '10' &&
        $('#audit-body').text().includes('No audit records found.') &&
        $('#audit-pager').hasClass('d-none') &&
        $('#audit-total').text() === '0 records'`);
    console.log("PASS audit live search filters and renders the empty state");

    await click("#audit-reset");
    await waitFor("$('#audit-q').val() === '' && $('#audit-body tr.js-audit-row').length === 10");
    await check("Audit reset clears the search and restores the trail", `
        $('#audit-q').val() === '' &&
        $('#audit-total').text() === '60 records' &&
        $('#audit-pager-info').text() === '1–10 / 60' &&
        $('#audit-export').attr('href') === '/api/audit/export'`);
    await click("#audit-advanced");
    await check("Audit advanced filters expand", `
        $('#auditAdvanced').hasClass('is-open') &&
        $('#audit-advanced').attr('aria-expanded') === 'true' &&
        $('#audit-advanced').text().includes('Hide advanced filters')`);
    await evaluate("$('#audit-node').val('node-a').trigger('change')");
    {
        const list = await waitRequests((items) => items.some((item) => item.method === "GET" &&
            item.path.startsWith("/api/audit?") && item.path.includes("node=node-a")), "audit node filter");
        const hit = list.find((item) => item.method === "GET" &&
            item.path.startsWith("/api/audit?") && item.path.includes("node=node-a"));
        assert.ok(hit.path.includes("limit=10") && hit.path.includes("offset=0"),
            "a filter change must restart at the first page: " + hit.path);
    }
    await waitFor("$('#audit-body tr.js-audit-row').length === 10 && $('#audit-total').text() === '40 records'");
    await check("Audit node filter narrows the rows to that node", `
        $('#audit-body tr.js-audit-row').length === 10 &&
        $('#audit-body tr.js-audit-row').toArray().every((row) =>
            row.getAttribute('data-node') === 'node-a') &&
        $('#audit-total').text() === '40 records' &&
        $('#audit-pager-info').text() === '1–10 / 40'`);
    await check("Audit CSV link carries the active filters", `
        $('#audit-export').attr('href') === '/api/audit/export?node=node-a'`);
    {
        const csv = await evaluate(`fetch($('#audit-export').attr('href')).then((r) => r.text())`);
        const lines = csv.trim().split(/\r?\n/);
        assert.equal(lines[0],
            "Date,User,Action,Method,URL,Target,Node,RequestId,Status,Result,Client",
            "manager CSV header");
        assert.equal(lines.length, 41, "CSV export must follow the active node filter");
    }
    console.log("PASS audit node filter narrows the rows and the CSV export follows it");

    await click("#audit-reset");
    await waitFor("$('#audit-node').val() === '' && $('#audit-body tr.js-audit-row').length === 10 && " +
        "$('#audit-total').text() === '60 records'");
    await check("Audit reset keeps the advanced panel open and clears its filters", `
        $('#auditAdvanced').hasClass('is-open') &&
        $('#audit-advanced').attr('aria-expanded') === 'true' &&
        $('#audit-node').val() === '' && $('#audit-q').val() === '' &&
        $('#audit-total').text() === '60 records' &&
        $('#audit-export').attr('href') === '/api/audit/export'`);
    console.log("PASS audit reset clears the filters and keeps the advanced panel open");

    // Rows per page: the guest-style select changes the server page size, and
    // the pager walks the offsets with that size.
    await evaluate("$('#audit-page-size').val('50').trigger('change')");
    await waitRequests((items) => items.some((item) => item.method === "GET" &&
        item.path.startsWith("/api/audit?") && item.path.includes("limit=50&offset=0")), "audit page size 50");
    await waitFor("$('#audit-body tr.js-audit-row').length === 50");
    await check("Audit rows per page renders 50 rows", `
        $('#audit-body tr.js-audit-row').length === 50 &&
        $('#audit-page-size').val() === '50' &&
        $('#audit-pager-info').text() === '1–50 / 60' &&
        $('#audit-page-current').text() === '1' &&
        $('#audit-prev').hasClass('disabled') && !$('#audit-next').hasClass('disabled')`);
    await click("#audit-next a.page-link");
    await waitRequests((items) => items.some((item) => item.method === "GET" &&
        item.path.startsWith("/api/audit?") && item.path.includes("limit=50&offset=50")), "audit next page");
    await waitFor("$('#audit-body tr.js-audit-row').length === 10 && $('#audit-page-current').text() === '2'");
    await check("Audit Next moves to the second page", `
        $('#audit-body tr.js-audit-row').length === 10 &&
        $('#audit-pager-info').text() === '51–60 / 60' &&
        $('#audit-page-current').text() === '2' &&
        !$('#audit-prev').hasClass('disabled') && $('#audit-next').hasClass('disabled') &&
        $('#audit-body tr.js-audit-row').last().attr('data-request-id') === '-' &&
        $('#audit-body tr.js-audit-row').last().find('[data-action=copy-request-id]').prop('disabled') === true`);
    await click("#audit-prev a.page-link");
    await waitRequests((items) => {
        const paths = items.filter((item) => item.method === "GET" &&
            item.path.startsWith("/api/audit?")).map((item) => item.path)
            .filter((path) => path.includes("limit=50"));
        return (paths[paths.length - 1] || "").includes("offset=0");
    }, "audit previous page");
    await waitFor("$('#audit-body tr.js-audit-row').length === 50 && $('#audit-page-current').text() === '1'");
    await check("Audit Prev returns to the first page", `
        $('#audit-body tr.js-audit-row').length === 50 &&
        $('#audit-pager-info').text() === '1–50 / 60' &&
        $('#audit-page-current').text() === '1' &&
        $('#audit-prev').hasClass('disabled') && !$('#audit-next').hasClass('disabled')`);
    console.log("PASS audit rows-per-page and pager send offsets 50 then 0");

    const pageTenBefore = await auditCount("limit=10&offset=0");
    await evaluate("$('#audit-page-size').val('10').trigger('change')");
    await waitRequests((items) => items.filter((item) => item.method === "GET" &&
        item.path.startsWith("/api/audit?") && item.path.includes("limit=10&offset=0")).length >
        pageTenBefore, "audit page size 10");
    await waitFor("$('#audit-body tr.js-audit-row').length === 10");
    await check("Audit rows per page returns to the default", `
        $('#audit-body tr.js-audit-row').length === 10 &&
        $('#audit-page-size').val() === '10' &&
        $('#audit-pager-info').text() === '1–10 / 60' &&
        $('#audit-page-current').text() === '1' &&
        $('#audit-prev').hasClass('disabled')`);
    await click("#audit-next a.page-link");
    await waitRequests((items) => items.some((item) => item.method === "GET" &&
        item.path.startsWith("/api/audit?") && item.path.includes("limit=10") &&
        item.path.includes("offset=10")), "audit default next page");
    await waitFor("$('#audit-body tr.js-audit-row').length === 10 && $('#audit-page-current').text() === '2'");
    await check("Audit pager at the default size sends offset 10", `
        $('#audit-body tr.js-audit-row').length === 10 &&
        $('#audit-body tr.js-audit-row').first().attr('data-request-id') === 'req-010' &&
        $('#audit-pager-info').text() === '11–20 / 60' &&
        $('#audit-page-current').text() === '2' &&
        !$('#audit-prev').hasClass('disabled') && !$('#audit-next').hasClass('disabled')`);
    await click("#audit-prev a.page-link");
    await waitRequests((items) => {
        const paths = items.filter((item) => item.method === "GET" &&
            item.path.startsWith("/api/audit?")).map((item) => item.path)
            .filter((path) => path.includes("limit=10"));
        return (paths[paths.length - 1] || "").includes("offset=0");
    }, "audit default previous page");
    await waitFor("$('#audit-body tr.js-audit-row').length === 10 && $('#audit-page-current').text() === '1'");
    console.log("PASS audit pager keeps the rows-per-page size across pages");

    await click("#audit-body tr.js-audit-row");
    await waitFor("$('#audit-detail-modal').hasClass('show')");
    await check("Audit row opens the record detail with node and request ID", `
        $('#audit-detail-modal [data-audit-detail="node"]').text() === 'node-a' &&
        $('#audit-detail-modal [data-audit-detail="requestId"]').text() === 'req-000' &&
        $('#audit-detail-modal [data-audit-detail="requestId"]').attr('title') === 'req-000' &&
        $('#audit-detail-modal [data-audit-detail="user"]').text() === 'admin' &&
        $('#audit-detail-modal [data-audit-detail="target"]').text() === 'db-1' &&
        $('#audit-detail-modal .modal-title').text() === 'Audit record'`);
    await evaluate("$('#audit-detail-modal .modal-footer [data-dismiss=modal]').click()");
    await waitFor("$('#audit-detail-modal').hasClass('show') === false");
    console.log("PASS audit row detail shows node, request ID and the full record");

    // Row action menu: the shared binder toggles it without opening the row,
    // its items open the record or copy the request id, and each action closes
    // the menu.
    await click("#audit-body tr.js-audit-row .table-row-more");
    await waitFor("!$('#audit-body tr.js-audit-row').first().find('.table-row-menu').attr('hidden')");
    await check("Audit row menu opens without opening the detail", `
        $('#audit-body tr.js-audit-row').first().find('.table-row-menu').hasClass('show') &&
        $('#audit-body tr.js-audit-row').first().find('.table-row-more').attr('aria-expanded') === 'true' &&
        $('#audit-detail-modal').hasClass('show') === false &&
        $('.table-row-menu.show').length === 1`);
    await evaluate("$('#audit-body tr.js-audit-row').first().find('[data-action=detail]').click()");
    await waitFor("$('#audit-detail-modal').hasClass('show')");
    await check("Audit row menu opens the node and request ID detail", `
        $('#audit-detail-modal [data-audit-detail="node"]').text() === 'node-a' &&
        $('#audit-detail-modal [data-audit-detail="requestId"]').text() === 'req-000' &&
        $('#audit-detail-modal .modal-title').text() === 'Audit record'`);
    await check("Audit row menu closes after an action", `
        $('.table-row-menu.show').length === 0 &&
        $('#audit-body .table-row-more[aria-expanded=true]').length === 0`);
    await evaluate("$('#audit-detail-modal .modal-footer [data-dismiss=modal]').click()");
    await waitFor("$('#audit-detail-modal').hasClass('show') === false");

    // Copy the correlation id: stub the async clipboard API and confirm the
    // row value, the toast and the closed menu.
    await evaluate(`(() => {
        window.__auditCopied = null;
        const clipboard = {writeText: (text) => {
            window.__auditCopied = String(text);
            return Promise.resolve();
        }};
        try {
            Object.defineProperty(navigator, 'clipboard', {value: clipboard, configurable: true});
        } catch (e) {
            navigator.clipboard.writeText = clipboard.writeText;
        }
        return typeof navigator.clipboard.writeText === 'function';
    })()`);
    await click("#audit-body tr.js-audit-row .table-row-more");
    await waitFor("$('#audit-body tr.js-audit-row').first().find('.table-row-menu').hasClass('show')");
    await evaluate("$('#audit-body tr.js-audit-row').first().find('[data-action=copy-request-id]').click()");
    await waitFor("window.__auditCopied !== null && window.__auditCopied === " +
        "$('#audit-body tr.js-audit-row').first().attr('data-request-id')");
    await waitFor(`${toastText}.includes('Request ID copied')`);
    await check("Audit row menu copies the request id and toasts", `
        window.__auditCopied === $('#audit-body tr.js-audit-row').first().attr('data-request-id') &&
        window.__auditCopied === 'req-000' &&
        ${toastText}.includes('Request ID copied') &&
        $('.table-row-menu.show').length === 0 &&
        $('#audit-body .table-row-more[aria-expanded=true]').length === 0`);
    console.log("PASS audit row menu copies the request id and closes");

    {
        const before = await auditCount("limit=10&offset=0");
        await click("#audit-refresh");
        await waitRequests((items) => items.filter((item) => item.method === "GET" &&
            item.path.startsWith("/api/audit?") && item.path.includes("limit=10&offset=0")).length > before,
            "audit refresh");
    }
    console.log("PASS audit refresh re-requests the current page");

    await waitFor("$('[data-tab-count=audit]').text() === '60'");
    await check("Audit rail badge counts the trail", `
        $('[data-tab-count=audit]').text() === '60'`);
    {
        const list = await evaluate("fetch('/__requests').then((r) => r.json())");
        assert.ok(list.some((item) => item.method === "GET" &&
            item.path.startsWith("/api/audit?") && item.path.includes("limit=1") &&
            item.path.includes("offset=0")), "the rail badge must probe /api/audit for its count");
    }
    console.log("PASS audit rail badge counts the trail and probes the API for its total");

    // An admin-owned automation token has no general cluster access.
    await send("Page.navigate", {url: new URL("/runner#/users", url).href}, sessionId);
    await waitFor("location.hash === '#/environments' && $('#table-body').text().includes('env-1')");
    await check("automation login opens Environments and limits navigation to its scopes", `
        $('#polarstar-tabs .polarstar-tab').map((_, el) => el.dataset.tab).get().join(',') === 'dashboard,cluster,guests,datastores,environments,catalog' &&
        !$('#polarstar-readonly').length && $('#table-body a[href^="#/guests"]').length >= 2 &&
        $('#create').length === 1`);
    await click("#create");
    await waitFor("$('#create-env-template option').length === 4 && $('#create-env-secret option').length === 2");
    await check("automation wizard uses catalog nodes and accepts a ref without proxy access", `
        $('#create-env-node option').length === 3 && $('#create-modal [data-test-project]').length === 0 &&
        $('#create-modal input[name=projectRef]').length === 1 && $('#create-modal input[name=autoRef]').length === 1`);
    await evaluate("$('#create-env-name').val('runner-job')");
    await click("#env-wizard-next");
    await evaluate(`$('#create-env-project').val('git fetch "https://example.org/app.git" refs/changes/18/98518/2').trigger('input')`);
    await check("a runner can import a patch set into the editable ref field", `
        $('#create-env-project').val() === 'https://example.org/app.git' &&
        $('#create-env-ref').val() === 'refs/changes/18/98518/2'`);
    await evaluate("$('#create-env-ref').val('ci')");
    await click("#env-wizard-next");
    await click("#env-wizard-next");
    await click("#env-wizard-submit");
    await waitFor("!$('#create-modal').hasClass('show')");
    const runnerJob = requests.findLast((item) => item.method === "POST" && item.path === "/api/v1/cluster/environments");
    assert.equal(JSON.parse(runnerJob.body).name, "runner-job");
    assert.equal(JSON.parse(runnerJob.body).project.ref, "ci");
    await evaluate("location.hash = '#/catalog'");
    await waitFor("$('#catalog-body').text().includes('ubuntu-24.04')");
    await check("automation catalog has no write actions", `
        $('#catalog-body [data-action], #catalog-batch-bar, #catalog-add-template-modal').length === 0`);
    // The runner token (an admin-owned token with catalog:r + env:rw, no admin
    // scope) now manages its own Codex auth: writer controls for the
    // signed-in owner, no owner selector, and every call is scoped to
    // ?user=admin (the admin account owns this token, but it cannot switch
    // accounts or manage another account's auth).
    await click("#catalog-tabs [data-tab=auth]");
    await waitFor("!$('#catalog-auth-panel').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-card]').length === 3 && " +
        "$('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'admin' && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured'");
    await check("runner token manages its own Codex auth without an owner selector", `
        $('#catalog-auth-panel [data-auth-card]').length === 3 &&
        $('#catalog-auth-panel [data-auth-owner]').length === 0 &&
        $('#catalog-auth-panel [data-auth-save]').length === 3 &&
        $('#catalog-auth-panel [data-auth-clear]').length === 3 &&
        $('#catalog-auth-panel [data-auth-test]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download]').toArray().every((el) =>
            $(el).attr('href') === '/api/v1/catalog/auth/' + $(el).attr('data-auth-download') +
                '/download?user=admin' &&
            $(el).attr('data-auth-download-owner') === 'admin') &&
        $('#catalog-auth-panel').text().indexOf('Read-only identity cannot change credentials') < 0`);
    await click("#catalog-tabs [data-tab=tasks]");
    await waitFor("$('#catalog-body').text().includes('cluster.environment.create')");
    const runnerRequests = requests.slice(requests.findLastIndex((item) => item.path === "/runner"));
    assert.deepEqual(runnerRequests.filter((item) => item.path.startsWith("/api/") &&
        !/^\/api\/v1\/(?:nodes(?:\?|$)|cluster\/(instances|datastores|environments|templates|images|secrets|tasks)(\?|$)|catalog\/auth(?:\/|\?|$))/.test(item.path)), []);
    console.log("PASS automation login avoids unrelated manager and node APIs");

    const memberStart = requests.length;
    environments[0].owner = "admin";
    await evaluate("location.hash = '#/environments'");
    await waitFor("$('#table-body a[href=\"#/guests/node-a/g-1\"]').length === 1");
    await click('#table-body tr[data-name="env-1"] .js-environment-detail');
    await waitFor("location.hash === '#/environments/env-1' && " +
        "$('#env-body table [data-member-log=\"env-1\"]').length === 1");
    await click("#env-body [data-environment-bundles]");
    await waitFor("$('#env-bundles-modal [data-bundle-capture]:enabled').length === 1");
    await click("#env-bundles-modal [data-bundle-capture]");
    await waitFor("$('#env-bundles-modal [data-diag-status]').text() === '2 succeeded, 0 failed'");
    assert.deepEqual(requests.slice(memberStart).filter((r) => r.method === "POST").map((r) => r.path).sort(), [
        "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/bundle",
        "/api/v1/nodes/node-a/proxy/api/v1/instance/g-4/bundle",
    ]);
    await click("#env-bundles-modal [data-diag-close]");
    console.log("PASS env-automation inherits multi-member bundle capture");
    // Drive the 10s timer ourselves so the test can check each update independently.
    await evaluate(`
        window.__setInterval = window.setInterval;
        window.__clearInterval = window.clearInterval;
        window.setInterval = (fn, ms) => {
            if (ms !== 10000) return window.__setInterval(fn, ms);
            window.__memberPoll = fn;
            return -1;
        };
        window.clearInterval = (id) => {
            if (id === -1) window.__memberPoll = null;
            else window.__clearInterval(id);
        };`);
    await click('#env-body table [data-member-log="env-1"]');
    await waitFor("$('[data-log-output]').text().includes('clone finished')");
    const logAtBottom = `(() => {
        const log = document.querySelector('#envLogModal.show .diag-dialog [data-diag-log]');
        return log && log.clientHeight > 0 && log.scrollTop > 0 &&
            Math.abs(log.scrollHeight - log.clientHeight - log.scrollTop) < 1;
    })()`;
    await check("member bootstrap opens in diagnostics at the last line with a 10s timer", `
        typeof window.__memberPoll === 'function' && $('#envLogTitle').text().includes('env-1') &&
        ${logAtBottom}`);
    await check("bootstrap log renders bright yellow on a dark background", `
        $('[data-log-output]').css('background-color') === 'rgb(13, 13, 13)' &&
        $('[data-log-output] span').css('color') === 'rgb(245, 245, 67)'`);
    await check("bootstrap log escapes guest markup", `
        $('[data-log-output]').text().includes('<b>output</b>') && $('[data-log-output] b').length === 0`);
    memberLog += "new output\n".repeat(30);
    await evaluate("$('[data-log-output]').scrollTop(0); window.__memberPoll()");
    await waitFor("$('[data-log-output]').text().includes('new output')");
    await check("member bootstrap follows new output to the bottom", logAtBottom);
    memberLog += "manual update";
    await click("#envLogModal [data-diag-refresh]");
    await waitFor("$('[data-log-output]').text().includes('manual update')");
    await check("manual refresh also follows the last line", logAtBottom);
    await click("#envLogModal [data-diag-close]");
    await check("closing the log clears its timer and restores focus", `
        !$('#envLogModal').length && window.__memberPoll === null &&
        document.activeElement.dataset.memberLog === 'env-1'`);
    await click('#env-body table [data-member-log="env-1"]');
    await waitFor("$('[data-log-output]').text().includes('manual update')");
    await click('#env-body table a[href="#/guests/node-a/g-1"]');
    await waitFor("$('#guest-actions [data-action=start]').length === 1");
    await check("leaving environment details stops the open bootstrap log", `
        window.__memberPoll === null && !$('.modal-backdrop').length && !$('body').hasClass('modal-open')`);
    await evaluate("window.setInterval = window.__setInterval; window.clearInterval = window.__clearInterval");
    await check("automation token inherits guest actions including diagnostics", `
        $('#guest-actions [data-action=delete], #guest-actions [data-action=ssh]').length === 2 &&
        $('#guest-actions [data-action=owner], #guest-actions [data-action=export], #guest-actions [data-action=console], #guest-actions [data-action=diagnostics]').length === 4`);
    await click("#guest-actions [data-action=ssh]");
    await waitFor("$('#guest-ssh-modal').hasClass('show')");
    await check("environment member gets the local SSH command without WebSSH", `
        $('#guest-ssh-command').val() === 'ssh root@192.168.122.10' &&
        $('#guest-ssh-modal [data-ssh-local]').prop('disabled') === false &&
        $('#guest-ssh-modal [data-ssh-local]').attr('data-ssh-url') === 'ssh://root@192.168.122.10:22' &&
        $('#guest-ssh-modal [data-ssh-web]').prop('disabled') === true`);
    await waitFor("!($('#guest-ssh-modal').data('bs.modal') || {})._isTransitioning");
    await click("#guest-ssh-modal [data-dismiss=modal]");
    await waitFor("$('#guest-ssh-modal').hasClass('show') === false");
    await click("#guest-actions [data-action=start]");
    await waitRequests((items) => items.slice(memberStart).some((r) =>
        r.method === "POST" && r.path === "/api/v1/cluster/instances/g-1/action"), "member start");
    const memberCalls = requests.slice(memberStart).filter((r) => r.path.startsWith("/api/"));
    assert.ok(memberCalls.some((r) => r.path === "/api/v1/cluster/environments/env-1/log?member=env-1"));
    assert.deepEqual(memberCalls.filter((r) =>
        !/^\/api\/v1\/(?:nodes(?:\?|$)|nodes\/node-a\/proxy\/api\/v1\/instance\/g-[14]\/bundle$|cluster\/(environments|tasks|templates|images|secrets|datastores|instances)([/?]|$))/.test(r.path)), []);
    environments[0].owner = "alice";
    console.log("PASS automation token tracks bootstrap and operates one environment member");

    // A guest-owned token session with the owner-admin preset (catalog:rw) now
    // manages its own Codex auth: writer controls for the signed-in owner, no
    // owner selector, and every call carries ?user=guest.
    await send("Page.navigate", {url: new URL("/owner-admin#/catalog?tab=auth", url).href}, sessionId);
    await waitFor("!$('#catalog-auth-panel').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-card]').length === 3 && " +
        "$('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'guest' && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured'");
    await check("guest owner-admin token manages its own Codex auth without an owner selector", `
        $('#catalog-auth-panel [data-auth-card]').length === 3 &&
        $('#catalog-auth-panel [data-auth-owner]').length === 0 &&
        $('#catalog-auth-panel [data-auth-save]').length === 3 &&
        $('#catalog-auth-panel [data-auth-clear]').length === 3 &&
        $('#catalog-auth-panel [data-auth-test]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('href') ===
            '/api/v1/catalog/auth/codex/download?user=guest' &&
        $('#catalog-auth-panel [data-auth-download="codex"]').attr('data-auth-download-owner') === 'guest' &&
        $('#catalog-auth-panel').text().indexOf('Read-only identity cannot change credentials') < 0`);
    await evaluate("$('#catalog-auth-panel [data-auth-key=deepseek]').val('sk-ds-guest'); " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val('https://guest.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val('deepseek-v4-pro'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=deepseek]').val('max')");
    await click("#catalog-auth-panel [data-auth-save=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/deepseek?user=guest" &&
        item.body.includes('"apiKey":"sk-ds-guest"') &&
        item.body.includes('"baseUrl":"https://guest.example/v1"') &&
        item.body.includes('"model":"deepseek-v4-pro"') &&
        item.body.includes('"reasoningEffort":"max"')), "guest owner-admin DeepSeek save");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true && " +
        "$('#catalog-auth-panel [data-auth-key=deepseek]').val() === ''");
    await click("#catalog-auth-panel [data-auth-test=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "POST" &&
        item.path === "/api/v1/catalog/auth/deepseek/test?user=guest" &&
        item.body.includes('"model":"deepseek-v4-pro"')), "guest owner-admin DeepSeek test");
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=deepseek]').hasClass('alert-success') && " +
        "$('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('deepseek-v4-pro')");
    await click('#catalog-auth-panel [data-auth-download="deepseek"]');
    await waitRequests((items) => items.some((item) => item.method === "GET" &&
        item.path === "/api/v1/catalog/auth/deepseek/download?user=guest"), "guest owner-admin DeepSeek download");
    await check("guest owner-admin token saves, tests and downloads its own auth", `
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('deepseek-v4-pro')`);
    console.log("PASS guest owner-admin token manages its own Codex auth");

    // A guest-owned read-only token (cluster:r) still sees its own Codex auth
    // status, but only as a summary: no writer controls, no download and no
    // owner selector. It reads the same guest account's stored DeepSeek auth.
    await send("Page.navigate", {url: new URL("/reader#/catalog?tab=auth", url).href}, sessionId);
    await waitFor("!$('#catalog-auth-panel').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-card]').length === 3 && " +
        "$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-summary=deepseek]').text().includes('https://guest.example/v1')");
    await check("guest token shell keeps Audit hidden", `
        $('#polarstar-tabs .polarstar-tab[data-tab=audit]').length === 0 &&
        $('[data-tab-count=audit]').length === 0`);
    await check("read-only guest token Codex auth tab shows a disabled Test action without writes", `
        $('#catalog-auth-panel [data-auth-card]').length === 3 &&
        $('#catalog-auth-panel [data-auth-card=deepseek]').hasClass('is-active') &&
        $('#catalog-auth-panel [role=radiogroup] [data-auth-badge=deepseek]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-card] [data-auth-badge]').length === 0 &&
        $('#catalog-auth-panel [data-auth-owner]').length === 0 &&
        $('#catalog-auth-panel [data-auth-download]').length === 0 &&
        $('#catalog-auth-panel [data-auth-save]').length === 0 &&
        $('#catalog-auth-panel [data-auth-clear]').length === 0 &&
        $('#catalog-auth-panel [data-auth-test]').length === 3 &&
        $('#catalog-auth-panel [data-auth-test]:not(:disabled)').length === 0 &&
        $('#catalog-auth-panel [data-auth-key]').length === 0 &&
        $('#catalog-auth-panel a[href*="/download"]').length === 0 &&
        $('#catalog-auth-panel [data-auth-summary=deepseek]').text().includes('deepseek-v4-pro') &&
        $('#catalog-auth-panel').text().includes('Read-only identity cannot change credentials')`);
    console.log("PASS read-only guest token Codex auth tab stays a summary with a disabled Test action");

    await click("#polarstar-collapse");
    await click("#polarstar-user");
    await waitFor("$('#polarstar-account-menu').is(':visible') && $('.polarstar-side').outerWidth() <= 75");
    await check("a collapsed read-only rail keeps the lock and an unclipped account menu", `
        (() => {
            const rect = document.querySelector('#polarstar-show-about').getBoundingClientRect();
            return $('#polarstar-readonly').is(':visible') && !$('.polarstar-user-text').is(':visible') &&
                !!document.elementFromPoint(rect.right - 8, rect.top + 12)?.closest('#polarstar-show-about');
        })()`);
    await click("#polarstar-show-about");
    await check("read-only About shows build details without replacing the Catalog tab", `
        location.hash === '#/catalog?tab=auth' && $('#polarstar-tabs [data-tab=catalog]').hasClass('active') &&
        $('#polarstar-about.show h2').text() === 'Build Faster. Deliver with Confidence.' &&
        $('#polarstar-about dd').eq(0).text() === 'test' &&
        $('#polarstar-about dd').eq(1).text() === '1234abcd5678'`);
    await click("#polarstar-about .close");
    await click("#polarstar-collapse");
    await evaluate("location.hash = '#/about'");
    await waitFor("$('#polarstar-about').hasClass('show') && location.hash === '#/catalog?tab=auth'");
    await click("#polarstar-about .close");

    await evaluate("location.hash = '#/environments/env-guest'");
    await waitFor("$('#env-body [data-environment-bundles]').length === 1");
    await click("#env-body [data-environment-bundles]");
    await waitFor("$('#env-bundles-modal [data-bundle-state]').text().includes('No evidence bundles')");
    await check("cluster readers can inspect bundles without capture controls", `
        !$('#env-bundles-modal [data-bundle-capture], #env-bundles-modal [data-bundle-target]').length`);
    await click("#env-bundles-modal [data-diag-close]");

    // ---- guest shell: owner-scoped env/catalog management, read-only elsewhere
    // A guest account signs in to PolarStar: Users/audit stay hidden, the guest
    // can create and manage its own environments and catalog resources, and
    // other pages remain read-only.
    await send("Page.navigate", {url: guestUrl}, sessionId);
    await waitFor("$('#table-body .js-row').length === 3");
    await check("guest shell hides Users but exposes self-service Access Tokens", `
        $('#polarstar-tabs .polarstar-tab[data-tab=users]').length === 0 &&
        $('#polarstar-tabs .polarstar-tab[data-tab=tokens]').length === 1 &&
        $('#polarstar-tabs .polarstar-tab[data-tab=tokens]').text().trim().includes('Access Tokens')`);
    await check("rail shows the signed-in guest", `
        $('#polarstar-user').length === 1 &&
        $('#polarstar-user-name').text() === 'guest' &&
        $('#polarstar-user-role').text() === 'Guest' &&
        $('#polarstar-user-avatar').text() === 'G' &&
        ($('#polarstar-user').attr('title') || '').includes('Signed in as: guest')`);
    await check("server-rendered sidebar identity matches the hydrated guest shell", `
        fetch('/guest/').then((r) => r.text()).then((html) =>
            html.includes('polarstar-side-user is-guest') &&
            html.includes('id="polarstar-user-avatar" aria-hidden="true">G<') &&
            html.includes('id="polarstar-user-role">Guest<') &&
            html.includes('Signed in as: guest (Guest)'))`);
    await check("guest avatar carries the amber tint and has the same account menu", `
        $('#polarstar-user-avatar').css('background-color') === 'rgba(251, 191, 36, 0.2)' &&
        $('#polarstar-user-avatar').css('color') === 'rgb(253, 230, 138)' &&
        $('#polarstar-user').attr('aria-controls') === 'polarstar-account-menu' &&
        $('#polarstar-account-menu #polarstar-show-about').length === 1`);
    await check("guest shell exposes owner-scoped writes without the read-only chip", `
        $('#polarstar-readonly').length === 0 &&
        !document.documentElement.classList.contains('polarstar-readonly') &&
        $('#polarstar-tabs .polarstar-tab[data-tab=users]').length === 0`);
    await check("guest guests page shows all VM actions and enables only its own guest", `
        $('#create').length === 0 && $('#batch-bar').length === 0 &&
        $('#table-body .js-select').length === 0 &&
        $('#table-body .table-row-more').length === 3 &&
        $('#table-body [data-action]').length === 18 &&
        $('#table-body [data-action]:not(:disabled)').length === 4 &&
        $('#table-body tr[data-uuid=g-3] [data-action=shutdown]').prop('disabled') === false &&
        $('#table-body tr[data-uuid=g-3] [data-action=owner]').prop('disabled') === false &&
        $('#table-body tr[data-uuid=g-3] [data-action=start]').prop('disabled') === true &&
        $('#table-body tr[data-uuid=g-1] [data-action=start]').prop('disabled') === true`);
    await check("guest guests page still renders the list and all action buttons", `
        $('#table-body .js-row').length === 3 &&
        $('#table-body').closest('table').find('thead th').eq(2).text().trim() === 'Architecture' &&
        $('#table-body').closest('table').find('thead th').last().text().trim() === 'Actions' &&
        $('#table-body tr[data-uuid=g-1] td').length === 9 &&
        $('#table-body tr[data-uuid=g-1] td').eq(7).text().trim() === 'Private' &&
        $('#table-body tr[data-uuid=g-1] td').eq(2).text().trim() === 'aarch64' &&
        $('#table-body tr[data-uuid=g-3] td').eq(2).text().trim() === 'x86_64' &&
        $('#table-body').text().includes('db-1') &&
        $('#table-body a[href="#/guests/node-a/g-1"]').length === 1 &&
        $('#filter').length === 1 && $('#pager').length === 1`);
    console.log("PASS guest guests page shows disabled VM actions and full read-only data");

    await evaluate("location.hash = '#/cluster'");
    await waitFor("$('#node-body .js-node-row').length === 2 && $('#node-body').text().includes('4 / 8')");
    await check("guest cluster page hides node writes", `
        $('#add-node').length === 0 &&
        $('#node-body .table-row-more').length === 0 &&
        $('#cluster-nodes thead th').length === 9`);
    await check("guest cluster page still renders the nodes and capacity", `
        $('#node-body .js-node-row').length === 2 &&
        $('#node-body').text().includes('node-a') &&
        $('#node-body tr[data-name=node-a] .cell-node-name .node-arch').text() === 'aarch64' &&
        $('#node-body').text().includes('4 / 8') &&
        $('#node-filter').length === 1 &&
        $('#node-body tr[data-name=node-a] .js-node-detail').length === 1`);
    await click('#node-body tr[data-name=node-a] .js-node-detail');
    await waitFor("location.hash === '#/cluster/node-a' && " +
        "$('#node-page-title').text() === 'node-a' && " +
        "$('#node-page-body').text().includes('site=lab')");
    await check("guest can open the env-style node detail page with labels and facts", `
        $('#node-detail-page').length === 1 &&
        $('#node-detail-modal').length === 0 &&
        $('#node-page-body .res-overview').length === 5 &&
        $('#node-page-body .res-facts').length === 4 &&
        $('#node-page-body h3').map((i, el) => $(el).text()).get().includes('Registration') &&
        $('#node-page-body h3').map((i, el) => $(el).text()).get().includes('storage') &&
        getComputedStyle(document.querySelector('#node-detail-page .res-facts')).display === 'grid' &&
        $('#node-page-body .res-fact').length >= 15 &&
        $('#node-page-body').text().includes('node-a') &&
        $('#node-page-body').text().includes('site=lab') &&
        $('#node-page-body').text().includes('gpu=a100') &&
        $('#node-page-body').text().includes('aarch64') &&
        $('#node-page-body').text().includes('28.70%') &&
        $('#node-page-body').text().includes('62.50%') &&
        $('#refresh').length === 1 &&
        $('#node-detail-page a[href="#/cluster"]').length === 1`);
    await evaluate("location.hash = '#/cluster'");
    await waitFor("$('#node-body .js-node-row').length === 2");
    await evaluate("$('#node-filter').val('gpu=a100').trigger('input')");
    await waitFor("$('#node-body .js-node-row').length === 1 && " +
        "$('#node-body').text().includes('node-a') && !$('#node-body').text().includes('node-b')");
    await evaluate("$('#node-filter').val('').trigger('input')");
    await waitFor("$('#node-body .js-node-row').length === 2");
    console.log("PASS guest cluster view shows node detail and label search without node writes");

    await evaluate("location.hash = '#/networks'");
    await waitFor("$('#table-body .js-row').length === 2");
    await check("guest networks page is read-only", `
        $('#access-network,#access-vpn').length === 0 && $('#ol-connection').length === 0 &&
        $('#create').length === 0 && $('#batch-bar').length === 0 &&
        $('#table-body .js-select').length === 0 &&
        $('#table-body .table-row-more').length === 0 &&
        $('#table-body').text().includes('net-a')`);
    await evaluate("location.hash = '#/networks/node-a/net-a'");
    await waitFor("$('#net-title').text() === 'net-a' && $('#net-port-body').text().includes('db-1')");
    await check("guest network detail hides start/stop/delete but shows data", `
        $('#net-actions').length === 0 &&
        $('#net-body').text().includes('virbr0') &&
        $('#net-lease-body').text().includes('192.168.122.10')`);
    console.log("PASS guest network list and detail are read-only");

    await evaluate("location.hash = '#/datastores'");
    await waitFor("$('#table-body .js-row').length === 2");
    await check("guest datastores page has no batch delete", `
        $('#batch-bar').length === 0 &&
        $('#table-body .js-select').length === 0 &&
        $('#table-body .js-row').length === 2`);
    await evaluate("location.hash = '#/datastores/node-a/store-a'");
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 3");
    await check("guest volume list has no selection column or batch bar", `
        $('#ds-volume-batch').length === 0 && $('#ds-volume-all').length === 0 &&
        $('#ds-volume-body .js-volume-select').length === 0 &&
        $('#ds-volume-body').text().includes('vol-1') &&
        $('#ds-volume-body tr[data-volume="vol-1"] td').length === 5 &&
        $('#ds-volume-body tr[data-volume="vol-1"]').text().includes('2026-12-13') &&
        $('#ds-volume-filter').length === 1`);
    await click('#ds-volume-body .js-volume-open[data-dir="dir-1"]');
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 1 && $('#ds-volume-body').text().includes('nested.img')");
    console.log("PASS guest datastore/volume views stay browsable without deletes");

    await evaluate("location.hash = '#/environments'");
    await waitFor("$('#table-body .js-row').length === 3");
    await check("guest environments page offers create and own-row selection", `
        $('#create').length === 1 && $('#create').text().includes('Create environment') &&
        $('#table-body .js-row').length === 3 &&
        $('#table-body').text().includes('env-guest') &&
        $('#table-body tr[data-name="env-guest"] .js-select').length === 1 &&
        $('#table-body tr[data-name="env-1"] .js-select').length === 0 &&
        $('#table-body tr[data-name="env-1"] .js-environment-detail').length === 1`);
    await click("#create");
    await waitFor("$('#create-modal').hasClass('show') && " +
        "$('#create-env-template option').length === 4 && " +
        "$('#create-env-secret option').length === 2");
    await evaluate("$('#create-env-name').val('env-guest-new'); " +
        "$('#create-env-node').val('node-a').trigger('change')");
    await waitFor("$('#create-env-template option').length === 3 && " +
        "$('#create-env-template').val() === 'ubuntu-24.04'");
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-repository').hasClass('d-none')");
    await evaluate("$('#create-env-project').val('https://github.com/acme/guest-app.git')");
    await check("guest environment wizard keeps the repository Test access button", `
        $('#create-modal [data-test-project]').length === 1 &&
        $('#create-modal [data-test-project]').text().includes('Test access')`);
    await click("#create-modal [data-test-project]");
    await waitRequests((items) => items.some((item) => item.method === "POST" &&
        item.path === "/api/v1/nodes/node-a/proxy/api/v1/environment/preflight"), "guest environment preflight");
    await waitFor("$('[data-project-preflight-result]').text().includes('reachable')");
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-automation').hasClass('d-none')");
    await click("#env-wizard-next");
    await waitFor("!$('#create-env-pane-guest').hasClass('d-none')");
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/cluster/environments");
        await click("#create-modal [name=finish-btn]");
        const tally = await waitRequests((items) => count(items, "POST",
            "/api/v1/cluster/environments") > before, "guest environment create");
        const post = tally.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/environments").at(-1);
        assert.equal(JSON.parse(post.body).name, "env-guest-new");
        assert.equal(JSON.parse(post.body).node, "node-a");
        assert.equal(JSON.parse(post.body).template, "ubuntu-24.04");
    }
    await waitFor("$('#create-modal').hasClass('show') === false");
    console.log("PASS guest creates its own environment from the manager wizard");
    await click('#table-body tr[data-name="env-1"] .js-environment-detail');
    await waitFor("location.hash === '#/environments/env-1' && " +
        "$('#env-body table a[href=\"#/guests/node-a/g-1\"]').length === 1");
    await check("guest environment detail hides delete for another owner but shows instances", `
        $('#env-actions').length === 0 &&
        $('#env-body').text().includes('db-1') &&
        $('#env-body').text().includes('ubuntu-24.04') &&
        $('#env-body table').text().includes('k8s-net')`);
    await click('#env-body table a[href="#/guests/node-a/g-1"]');
    await waitFor("$('#guest-title').text() === 'db-1' && $('.modal-backdrop').length === 0");
    await evaluate("location.hash = '#/environments'");
    await waitFor("$('#table-body .js-row').length === 3");
    await click('#table-body tr[data-name="env-guest"] .js-environment-detail');
    await waitFor("location.hash === '#/environments/env-guest' && " +
        "$('#env-actions [data-action=delete]').length === 1");
    await check("guest can delete its own environment", `
        $('#env-actions [data-action=delete]').length === 1`);
    await click('#env-actions [data-action=delete]');
    await waitFor("$('#confirm-modal').hasClass('show')");
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "DELETE", "/api/v1/cluster/environments/env-guest");
        await click("#confirm-modal [name=finish-btn]");
        await waitRequests((items) => count(items, "DELETE",
            "/api/v1/cluster/environments/env-guest") === before + 1, "guest environment delete");
    }
    await waitFor("$('#lightstar-toast').text().includes('Environment deleted')");
    console.log("PASS guest deletes its own environment");
    console.log("PASS guest environment views are owner-scoped");

    await evaluate("location.hash = '#/guests/node-a/g-1'");
    await waitFor("$('#guest-title').text() === 'db-1' && $('#guest-body').text().includes('db-1.img')");
    await check("guest guest detail shows all VM actions disabled for another owner", `
        $('#guest-actions').length === 1 &&
        $('#guest-actions [data-action]').length === 10 &&
        $('#guest-actions [data-action]:not(:disabled)').length === 0 &&
        $('#guest-more').length === 1 &&
        $('#guest-more').prop('disabled') === false &&
        $('#guest-actions [data-action=start]').length === 1 &&
        $('#guest-actions [data-action=shutdown]').length === 1 &&
        $('#guest-actions [data-action=reset]').length === 1 &&
        $('#guest-actions [data-action=owner]').length === 1 &&
        $('#guest-actions [data-action=destroy]').length === 1 &&
        $('#guest-actions [data-action=export]').length === 1 &&
        $('#guest-actions [data-action=delete]').length === 1 &&
        $('#guest-actions [data-action=console]').length === 1 &&
        $('#guest-actions [data-action=ssh]').length === 1 &&
        $('#guest-actions [data-action=diagnostics]').length === 1 &&
        $('#guest-body').text().includes('x86_64') &&
        $('#guest-body').text().includes('192.168.122.10')`);
    console.log("PASS guest guest detail shows all VM actions (disabled without permission)");

    // A guest password session owns one client: lifecycle, owner/visibility,
    // export and diagnostics are enabled for it; state still gates start/delete.
    await evaluate("location.hash = '#/guests/node-a/g-9'");
    await waitFor("$('#guest-title').text() === 'owned-1'");
    await check("guest owner can operate its own VM", `
        $('#guest-actions').length === 1 &&
        $('#guest-actions [data-action]').length === 10 &&
        $('#guest-more').length === 1 &&
        $('#guest-more').prop('disabled') === false &&
        $('#guest-actions [data-action=shutdown]').prop('disabled') === false &&
        $('#guest-actions [data-action=reset]').prop('disabled') === false &&
        $('#guest-actions [data-action=owner]').prop('disabled') === false &&
        $('#guest-actions [data-action=destroy]').prop('disabled') === false &&
        $('#guest-actions [data-action=export]').prop('disabled') === false &&
        $('#guest-actions [data-action=diagnostics]').prop('disabled') === false &&
        $('#guest-actions [data-action=console]').prop('disabled') === false &&
        $('#guest-actions [data-action=ssh]').prop('disabled') === false &&
        $('#guest-actions [data-action=start]').prop('disabled') === true &&
        $('#guest-actions [data-action=delete]').prop('disabled') === true`);
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "POST", "/api/v1/cluster/instances/g-9/action");
        await click("#guest-actions [data-action=shutdown]");
        const tally = await waitRequests((items) => count(items, "POST",
            "/api/v1/cluster/instances/g-9/action") > before, "guest owner VM shutdown");
        const action = tally.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/cluster/instances/g-9/action").at(-1);
        assert.equal(JSON.parse(action.body).action, "shutdown");
    }
    console.log("PASS guest owner can operate its own VM (shutdown action)");

    await evaluate("location.hash = '#/catalog'");
    await waitFor("$('#catalog-body tr').length > 0 && $('#catalog-body').text().includes('ubuntu-24.04')");
    await check("guest catalog exposes create and owner-scoped actions", `
        $('#catalog-body tr').length > 0 &&
        $('#catalog-body').text().includes('node-a') &&
        $('#catalog-refresh').length === 1 &&
        $('#catalog-add-button').length === 1 &&
        $('#catalog-add-button').text().includes('Add template') &&
        $('#catalog-distribute-modal').length === 1 &&
        $('#catalog-remove-modal').length === 1 &&
        $('#catalog-add-image-modal').length === 1 &&
        $('#catalog-add-template-modal').length === 1 &&
        $('#catalog-add-secret-modal').length === 1 &&
        $('#catalog-body tr[data-name="ubuntu-24.04"] .table-row-more').length === 0 &&
        $('#catalog-body tr[data-name="ubuntu-24.10"] .table-row-more').length === 1 &&
        $('#catalog-body tr[data-name="ubuntu-24.10"] [data-action=delete]').length === 1 &&
        $('#catalog-batch-bar').length === 0 &&
        $('#catalog-body .js-select').length === 0`);
    await check("guest catalog shows only owned rows' actions", `
        $('#catalog-body tr[data-name="ubuntu-24.04"] [data-action]').length === 0 &&
        $('#catalog-body tr[data-name="ubuntu-24.10"] [data-action=owner]').length === 1 &&
        $('#catalog-body tr[data-name="ubuntu-24.10"] [data-action=distribute]').length === 1`);
    // Owned template detail carries actions; the admin-owned template is
    // readable but has no action buttons.
    await click('#catalog-body tr[data-name="ubuntu-24.10"] .js-catalog-detail');
    await waitFor("$('#catalog-detail-modal').hasClass('show')");
    await check("guest opens its own template detail with actions", `
        $('#catalog-detail-title').text() === 'Template details' &&
        $('#catalog-detail-body').text().includes('ubuntu') &&
        $('#catalog-detail-actions [data-detail-action=owner]').length === 1 &&
        $('#catalog-detail-actions [data-detail-action=distribute]').length === 1 &&
        $('#catalog-detail-actions [data-detail-action=delete]').length === 1`);
    await click("#catalog-detail-close");
    await waitFor("$('#catalog-detail-modal').hasClass('show') === false");
    await click('#catalog-body tr[data-name="ubuntu-24.04"] .js-catalog-detail');
    await waitFor("$('#catalog-detail-modal').hasClass('show')");
    await check("guest admin-owned template detail has no actions", `
        $('#catalog-detail-title').text() === 'Template details' &&
        $('#catalog-detail-body').text().includes('ubuntu') &&
        $('#catalog-detail-actions').children().length === 0`);
    await click("#catalog-detail-close");
    await waitFor("$('#catalog-detail-modal').hasClass('show') === false");

    // A guest creates a template through the manager proxy.
    await click("#catalog-add-button");
    await waitFor("$('#catalog-add-template-modal').hasClass('show') && " +
        "$('#catalog-add-template-node option').length === 2");
    await evaluate("$('#catalog-add-template-name').val('guest-tpl-new'); " +
        "$('#catalog-add-template-node').val('node-a').trigger('change')");
    await waitFor("$('#catalog-add-template-image option').length === 2");
    await evaluate("$('#catalog-add-template-image').val('ubuntu')");
    await click("#catalog-add-template-submit");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/template"), "guest template create");
        const post = tally.filter((item) => item.method === "POST" &&
            item.path === "/api/v1/nodes/node-a/proxy/api/v1/template").at(-1);
        assert.equal(JSON.parse(post.body).name, "guest-tpl-new");
        assert.equal(JSON.parse(post.body).image, "ubuntu");
    }
    await waitFor("$('#catalog-add-template-modal').hasClass('show') === false");
    await waitFor(`${toastText}.includes('Template created')`);
    console.log("PASS guest creates a template through the manager proxy");

    // The owned row supports distribute, owner/visibility and delete.
    await click('#catalog-body tr[data-name="ubuntu-24.10"] .table-row-more');
    await waitFor(`$('#catalog-body tr[data-name="ubuntu-24.10"] .table-row-menu').hasClass('show')`);
    await click('#catalog-body tr[data-name="ubuntu-24.10"] [data-action=distribute]');
    await waitFor("$('#catalog-distribute-modal').hasClass('show') && " +
        "$('#catalog-distribute-target option').length >= 1");
    await check("guest catalog distribute dialog lists another node", `
        $('#catalog-distribute-target option').map((i, el) => el.value).get().includes('node-b')`);
    await click("#catalog-distribute-close");
    await waitFor("$('#catalog-distribute-modal').hasClass('show') === false");
    await click('#catalog-body tr[data-name="ubuntu-24.10"] .table-row-more');
    await waitFor(`$('#catalog-body tr[data-name="ubuntu-24.10"] .table-row-menu').hasClass('show')`);
    await click('#catalog-body tr[data-name="ubuntu-24.10"] [data-action=owner]');
    await waitFor("$('#owner-modal').hasClass('show')");
    await check("guest owner dialog locks the owner to itself", `
        $('#owner-input').val() === 'guest' &&
        $('#owner-input').prop('readonly') === true &&
        $('#owner-modal [data-owner-hint]').text().length > 0`);
    await evaluate("$('#owner-visibility-public').prop('checked', true).trigger('change')");
    await click("#owner-save");
    {
        const tally = await waitRequests((items) => items.some((item) => item.method === "PUT" &&
            item.path === "/api/v1/cluster/template/ubuntu-24.10/owner?node=node-a"), "guest template owner");
        const put = tally.filter((item) => item.method === "PUT" &&
            item.path === "/api/v1/cluster/template/ubuntu-24.10/owner?node=node-a").at(-1);
        assert.deepEqual(JSON.parse(put.body), {owner: "guest", public: true});
    }
    await waitFor("$('#owner-modal').hasClass('show') === false");
    await click('#catalog-body tr[data-name="ubuntu-24.10"] .table-row-more');
    await waitFor(`$('#catalog-body tr[data-name="ubuntu-24.10"] .table-row-menu').hasClass('show')`);
    await click('#catalog-body tr[data-name="ubuntu-24.10"] [data-action=delete]');
    await waitFor("$('#catalog-remove-modal').hasClass('show')");
    {
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "DELETE", "/api/v1/nodes/node-a/proxy/api/v1/template/ubuntu-24.10");
        await click("#catalog-remove-submit");
        await waitRequests((items) => count(items, "DELETE",
            "/api/v1/nodes/node-a/proxy/api/v1/template/ubuntu-24.10") === before + 1, "guest template delete");
    }
    await waitFor("$('#catalog-remove-modal').hasClass('show') === false");
    console.log("PASS guest distributes, owns and deletes its own template");

    // Images: owned row has data actions; the detail carries the action set.
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=images]').click()");
    await waitFor("$('#catalog-tabs .devices-tab[data-tab=images]').hasClass('is-active') && " +
        "$('#catalog-body').text().includes('ubuntu.img')");
    await check("guest image catalog offers data actions on its own image", `
        $('#catalog-add-button').text().includes('Add image') &&
        $('#catalog-body tr[data-name="ubuntu"] .table-row-more').length === 1 &&
        $('#catalog-body tr[data-name="ubuntu"] [data-action=download]').attr('href') ===
            '/api/v1/nodes/node-a/proxy/api/v1/node/images/ubuntu/data' &&
        $('#catalog-body tr[data-name="ubuntu"] [data-action=download-public-key]').length === 0`);
    await click('#catalog-body tr[data-name="ubuntu"] .js-catalog-detail');
    await waitFor("$('#catalog-detail-modal').hasClass('show')");
    await check("guest owns its image detail actions", `
        $('#catalog-detail-title').text() === 'Image details' &&
        $('#catalog-detail-body').text().includes('ubuntu.img') &&
        $('#catalog-detail-actions [data-detail-action=download]').length === 1 &&
        $('#catalog-detail-actions [data-detail-action=owner]').length === 1 &&
        $('#catalog-detail-actions [data-detail-action=distribute]').length === 1 &&
        $('#catalog-detail-actions [data-detail-action=delete]').length === 1`);
    await click("#catalog-detail-close");
    await waitFor("$('#catalog-detail-modal').hasClass('show') === false");

    // Secrets: the admin-owned key has no actions; the guest-owned public key
    // offers download, owner, distribute and delete.
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=secrets]').click()");
    await waitFor("$('#catalog-tabs .devices-tab[data-tab=secrets]').hasClass('is-active') && " +
        "$('#catalog-body').text().includes('ci-key')");
    await check("guest secret catalog hides actions for admin-owned keys", `
        $('#catalog-add-button').text().includes('Add deploy key') &&
        $('#catalog-body tr[data-name="ci-key"] .table-row-more').length === 0 &&
        $('#catalog-body tr[data-name="ci-key"] [data-action]').length === 0 &&
        $('#catalog-body tr[data-name="login-key"] .table-row-more').length === 1 &&
        $('#catalog-body tr[data-name="login-key"] [data-action=download-public-key]').length === 1`);
    await click('#catalog-body tr[data-name="login-key"] .js-catalog-detail');
    await waitFor("$('#catalog-detail-modal').hasClass('show')");
    await check("guest owns its deploy key detail actions", `
        $('#catalog-detail-title').text() === 'Deploy key details' &&
        $('#catalog-detail-body').text().includes('login-key') &&
        $('#catalog-detail-actions [data-detail-action=download-public-key]').length === 1 &&
        $('#catalog-detail-actions [data-detail-action=delete]').length === 1`);
    await click("#catalog-detail-close");
    await waitFor("$('#catalog-detail-modal').hasClass('show') === false");

    // Task history stays read-only for a guest password session.
    await evaluate("$('#catalog-tabs .devices-tab[data-tab=tasks]').click()");
    await waitFor("$('#catalog-tabs .devices-tab[data-tab=tasks]').hasClass('is-active')");
    await check("guest catalog task tab has no create or delete entry", `
        $('#catalog-add-button').length === 0 &&
        $('#catalog-batch-bar').length === 0 &&
        $('#catalog-body .js-select').length === 0 &&
        $('#catalog-head #catalog-select-all').length === 0 &&
        $('#catalog-body .table-row-more').length === 0`);
    console.log("PASS guest catalog is owner-scoped and task history stays read-only");

    // A guest password session manages only its own Codex auth on the manager:
    // the auth tab appears without an owner selector and the guest's saved
    // DeepSeek record is visible.
    await evaluate("$('#catalog-tabs [data-tab=auth]').click()");
    await waitFor("!$('#catalog-auth-panel').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-card]').length === 3 && " +
        "$('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'guest' && " +
        "$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured'");
    await check("guest password session manages its own Codex auth without an owner selector", `
        $('#catalog-auth-panel [data-auth-card]').length === 3 &&
        $('#catalog-auth-panel [data-auth-owner]').length === 0 &&
        $('#catalog-auth-panel [data-auth-save]').length === 3 &&
        $('#catalog-auth-panel [data-auth-clear]').length === 3 &&
        $('#catalog-auth-panel [data-auth-test]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download]').length === 3 &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('href') ===
            '/api/v1/catalog/auth/deepseek/download?user=guest' &&
        $('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://guest.example/v1' &&
        $('#catalog-auth-panel').text().indexOf('Read-only identity cannot change credentials') < 0`);
    await evaluate("$('#catalog-auth-panel [data-auth-key=deepseek]').val('sk-ds-guest-pw'); " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val('https://guest-pw.example/v1'); " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val('deepseek-v4-pro'); " +
        "$('#catalog-auth-panel [data-auth-reasoning=deepseek]').val('max')");
    await click("#catalog-auth-panel [data-auth-save=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "PUT" &&
        item.path === "/api/v1/catalog/auth/deepseek?user=guest" &&
        item.body.includes('"apiKey":"sk-ds-guest-pw"') &&
        item.body.includes('"baseUrl":"https://guest-pw.example/v1"')), "guest password DeepSeek save");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true && " +
        "$('#catalog-auth-panel [data-auth-key=deepseek]').val() === ''");
    await click("#catalog-auth-panel [data-auth-test=\"deepseek\"]");
    await waitRequests((items) => items.some((item) => item.method === "POST" &&
        item.path === "/api/v1/catalog/auth/deepseek/test?user=guest"), "guest password DeepSeek test");
    await waitFor("$('#catalog-auth-panel [data-auth-test-result=deepseek]').hasClass('alert-success') && " +
        "$('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('deepseek-v4-pro')");
    await click('#catalog-auth-panel [data-auth-download="deepseek"]');
    await waitRequests((items) => items.some((item) => item.method === "GET" &&
        item.path === "/api/v1/catalog/auth/deepseek/download?user=guest"), "guest password DeepSeek download");
    await check("guest password session saves, tests and downloads its own Codex auth", `
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') === false &&
        $('#catalog-auth-panel [data-auth-test-result=deepseek]').text().includes('deepseek-v4-pro')`);
    console.log("PASS guest password session manages its own Codex auth");

    // A hand-typed #/users is not a valid page for a guest shell: the router
    // falls back to the default dashboard instead of instantiating the users
    // page. The dashboard itself is read-only for a guest.
    await evaluate("location.hash = '#/users'");
    await waitFor("location.hash === '#/dashboard' && $('#dashboard-body .dash-kpi').length === 8");
    await waitFor("$('#dashboard-nodes [data-node=node-a] [data-utilization=cpu]').text() === '28.7%'");
    await waitFor("$('#dashboard-guest-usage [data-guest-usage=cpu]').text() === '23.5%'");
    await check("guest dashboard is read-only but shows the aggregate", `
        $('#dashboard-refresh').length === 1 &&
        $('#dashboard-nodes tr').length === 2 &&
        $('#dashboard-body [data-action]').length === 0`);
    console.log("PASS guest #/users falls back to the read-only dashboard");
    await evaluate("location.hash = '#/openlan'");
    await waitFor("location.hash === '#/dashboard'");
    await check("guest cannot open OpenLAN", `$('[data-tab="openlan"], #openlan').length === 0`);
    assert.ok(!requests.some(r => r.role === "guest" && r.path.includes("/cluster/openlan")));

    // A manager guest password session reads only its own audit trail: the
    // Audit tab appears, the badge counts its 12 records, and the page, meta
    // facets and export are scoped to the guest user.
    await check("guest shell shows the Audit tab and badge", `
        $('#polarstar-tabs .polarstar-tab[data-tab=audit]').length === 1 &&
        $('#polarstar-tabs .polarstar-tab[data-tab=audit]').text().includes('Audit') &&
        $('[data-tab-count=audit]').length === 1`);
    await waitFor("$('[data-tab-count=audit]').text() === '12'");
    await evaluate("location.hash = '#/audit'");
    await waitFor("$('#audit-body tr.js-audit-row').length === 10 && location.hash === '#/audit'");
    await waitFor("$('#audit-user option').length === 2 && $('#audit-user option').eq(1).text() === 'guest'");
    await check("guest audit shows only its own records", `
        document.title === 'Audit log - PolarStar' &&
        $('#audit-body tr.js-audit-row').length === 10 &&
        $('#audit-body tr.js-audit-row').first().find('.cell-audit-user').text() === 'guest' &&
        $('#audit-body').text().includes('owned-1') &&
        !$('#audit-body').text().includes('alice') &&
        $('#audit-total').text() === '12 records' &&
        $('#audit-user option').length === 2 &&
        $('#audit-user option').eq(1).text() === 'guest' &&
        $('#audit-export').attr('href').startsWith('/api/audit/export')`);
    console.log("PASS guest audit shows only its own records");

    // ---- guest self-service access tokens --------------------------------
    await evaluate("location.hash = '#/tokens'");
    await waitFor("$('#access-tokens').length === 1 && $('#access-tokens').text().includes('guest-own')");
    await check("guest Access Tokens page lists only its own tokens", `
        location.hash === '#/tokens' &&
        $('#access-tokens').text().includes('guest-own') &&
        !$('#access-tokens').text().includes('cluster-ci') &&
        $('#access-tokens [data-token-user-filter]').length === 0 &&
        $('#access-tokens #create').length === 1`);
    await evaluate("$('#access-tokens #create').click()");
    await waitFor("$('#createDialogModal').hasClass('show') && " +
        "$('#createDialogModal [data-owner-group]').hasClass('d-none') && " +
        "!($('#createDialogModal').data('bs.modal') || {})._isTransitioning");
    await check("guest token dialog is limited to self-service guest presets", `
        $('#createDialogModal [data-owner-group]').hasClass('d-none') &&
        $('#tokenGroup-cluster-read').length === 1 &&
        $('#tokenGroup-env-automation').length === 1 &&
        $('#tokenGroup-owner-admin').length === 1 &&
        $('#tokenGroup-cluster-write, #tokenGroup-instance-read, #tokenGroup-node-service, #tokenGroup-catalog-read').length === 0 &&
        $('#tokenGroup-env-automation').prop('checked') === true &&
        $('[data-token-self-hint]').hasClass('d-none') === false &&
        $('[data-token-guest-hint]').hasClass('d-none') === true`);
    await evaluate("$('#tokenName').val('guest-made');");
    const guestTokenPostsBefore = requests.filter((item) => item.method === "POST" &&
        item.path === "/api/v1/token").length;
    await click("#createDialogModal [name=finish-btn]");
    await waitFor("$('#tokenReveal').text().includes('env-automation')");
    const guestTokenPost = requests.filter((item) => item.method === "POST" &&
        item.path === "/api/v1/token")[guestTokenPostsBefore];
    assert.ok(guestTokenPost, "guest self token create request");
    assert.equal(JSON.parse(guestTokenPost.body).name, "guest-made");
    assert.equal(JSON.parse(guestTokenPost.body).user, "guest");
    assert.deepEqual(JSON.parse(guestTokenPost.body).scopes, ["env-automation"]);
    await waitFor("$('#tokenRevealModal').hasClass('show') && " +
        "!($('#tokenRevealModal').data('bs.modal') || {})._isTransitioning");
    await click("#tokenRevealModal [name=cancel-btn]");
    await waitFor("!$('#tokenRevealModal').hasClass('show') && $('.modal-backdrop').length === 0");
    await waitFor("$('#access-tokens').text().includes('guest-made')");
    // Revoke the token through the same row action the admin page uses.
    await evaluate("$('#access-tokens [data-select-row]').filter(function () { " +
        "return $(this).closest('tr').text().includes('guest-made'); }).prop('checked', true).trigger('change')");
    await waitFor("$('#access-tokens #more').prop('disabled') === false");
    await evaluate("$('#access-tokens #more').click()");
    await waitFor("$('#access-tokens [data-table-action]').length === 2");
    await click("#access-tokens [data-table-action=\"1\"]");
    await waitFor("$('#access-tokens #confirmActionModal').hasClass('show') && " +
        "!($('#access-tokens #confirmActionModal').data('bs.modal') || {})._isTransitioning");
    await click("#access-tokens #confirmActionModal [name=finish-btn]");
    // The loading row also lacks the revoked token. Wait for the retained row.
    await waitFor(`$('#access-tokens [data-table]').text().includes('guest-own') &&
        !$('#access-tokens [data-table]').text().includes('guest-made')`);
    const revoke = requests.findLast((item) => item.method === "DELETE" &&
        item.path.startsWith("/api/v1/token/"));
    assert.ok(revoke && revoke.path.startsWith("/api/v1/token/t-"), "guest token revoke request");
    await check("guest creates and revokes its own token", `
        $('#access-tokens [data-table]').text().includes('guest-own') &&
        !$('#access-tokens [data-table]').text().includes('cluster-ci') &&
        !$('#access-tokens [data-table]').text().includes('guest-made')`);
    console.log("PASS guest self-service access tokens list, create and revoke");

    // A guest-owned token session only offers presets its own scopes cover.
    await send("Page.navigate", {url: new URL("/owner-admin#/tokens", url).href}, sessionId);
    await waitFor("$('#access-tokens').length === 1 && $('#access-tokens').text().includes('guest-own')");
    await evaluate("$('#access-tokens #create').click()");
    await waitFor("$('#createDialogModal').hasClass('show') && " +
        "$('#tokenGroup-owner-admin').length === 1 && " +
        "!($('#createDialogModal').data('bs.modal') || {})._isTransitioning");
    await check("owner-admin guest token can only mint its own preset", `
        $('#tokenGroup-owner-admin').length === 1 &&
        $('#tokenGroup-cluster-read, #tokenGroup-env-automation, #tokenGroup-cluster-write, #tokenGroup-instance-read').length === 0 &&
        $('#tokenGroup-owner-admin').prop('checked') === true &&
        $('[data-token-self-hint]').hasClass('d-none') === false`);
    await click("#createDialogModal [name=cancel-btn]");
    await waitFor("!$('#createDialogModal').hasClass('show') && $('.modal-backdrop').length === 0");
    console.log("PASS guest token self-service only offers scope subsets");

    // A mixed fine-scope token holds no complete guest preset under the
    // literal subset rule; the dialog must offer nothing and refuse Create
    // rather than send an empty scope list.
    await send("Page.navigate", {url: new URL("/mixed-token#/tokens", url).href}, sessionId);
    await waitFor("$('#access-tokens').length === 1 && $('#access-tokens').text().includes('guest-own')");
    await evaluate("$('#access-tokens #create').click()");
    await waitFor("$('#createDialogModal').hasClass('show') && " +
        "!($('#createDialogModal').data('bs.modal') || {})._isTransitioning && " +
        "$('#createDialogModal [data-token-self-empty]').hasClass('d-none') === false");
    await check("mixed fine-scope guest token cannot mint a preset outside its literal scopes", `
        $('#createDialogModal input[name=scopes]').length === 0 &&
        $('[data-token-self-empty]').hasClass('d-none') === false &&
        $('[data-token-self-hint]').hasClass('d-none') === false &&
        $('#createDialogModal [name=finish-btn]').prop('disabled') === true`);
    await click("#createDialogModal [name=cancel-btn]");
    await waitFor("!$('#createDialogModal').hasClass('show') && $('.modal-backdrop').length === 0");
    console.log("PASS mixed fine-scope guest token cannot mint an unsupported preset");

    {
        const audit = await evaluate("fetch('/__requests').then((r) => r.json())");
        const allowedProxy = /\/proxy\/api\/v1\/(?:template|image|secret|node\/images\/|environment\/preflight)/;
        const forbidden = audit.filter((item) => item.role === "guest" &&
            (item.path.startsWith("/api/user") ||
                (item.path.includes("/proxy/") && !allowedProxy.test(item.path) &&
                    !(item.method === "GET" && item.path === "/api/v1/nodes/node-a/proxy/api/v1/instance/g-9/bundle"))));
        assert.equal(forbidden.length, 0,
            "guest shell must not call admin-only endpoints: " + JSON.stringify(forbidden));
        assert.ok(audit.some((item) => item.role === "guest" &&
            item.path.startsWith("/api/v1/cluster/instances")), "guest reads should still be issued");
        assert.ok(audit.some((item) => item.role === "guest" &&
            item.path.startsWith("/api/audit")), "guest password session should read its own audit");
    }
    console.log("PASS guest shell never calls admin-only user APIs and reads only its own audit");

    assert.equal(browserErrors, 0, "browser exceptions");
    console.log("ALL POLARSTAR DASHBOARD CHECKS PASSED");
} finally {
    try { ws?.close(); } catch {}
    try { chrome?.kill("SIGKILL"); } catch {}
    chrome?.stderr?.destroy();
    await new Promise((done) => server.close(done));
    // Chrome subprocesses can finish writing the profile after the parent exits.
    await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
}
