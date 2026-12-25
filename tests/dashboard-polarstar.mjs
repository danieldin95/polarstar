// PolarStar dashboard: row selection and the per-page batch bar, confirmation
// dialogs, per-node request fan-out and the partial-failure summary for an
// administrator, the manager-local audit trail (account menu, live search
// toolbar, rows-per-page pager, row action menu and the record dialog), then the
// guest shell (owner-scoped writes, no Users tab and no admin-only API
// calls). Uses a local mock manager API with the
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
        .replace(/\{\{ if \.CanChangePassword \}\}([\s\S]*?)\{\{ end \}\}/g, scopes ? "" : "$1")
        .replaceAll("{{.OpenLANEnabled}}", String(admin || !scopes))
        .replaceAll("{{.OpenLANConfigurable}}", String(admin))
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
let quotaUnavailable = false;
let capacityUnavailable = false;
let dashboardCold = process.argv.includes("--dashboard-capacity");
let dashboardRefreshing = false;
let automationFailures, automationRunning, expiryWarnings;
let nodeBState = "ready";
let nodeBURL;
let nodeBReservation;
const sharedEnvironments = new Map();
const publicEnvironments = new Set(["shared/deployments/run-b"]);
let deploymentReport = "# AGREE\n\n## 验证证据\n\n" +
    "| Case | Result |\n| --- | --- |\n| 11 | `passed` |\n\n> [Verified](https://example.org/)\n\n~~~sh\nexit 0\n~~~\n\n" +
    "- case passed <unsafe>\n".repeat(90) +
    "\n最后一项证据：exit 0\n\n[查看完整 Markdown 验证报告](/repo/.star/ai-report.md)";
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
        // Exercise the seven-day warning outside the final two critical days.
        expiresAt: new Date(Date.now() + 5 * 86400000).toISOString(),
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
// status carries configured/updatedAt plus effective settings, both
// providers stay stored and the active default selects the one used by
// bootstrap for that owner. Unknown owners start unconfigured, like the API.
const catalogAuthDefaults = {
    codex: {baseUrl: "https://api.openai.com/v1", model: "gpt-6.3-astra",
        reasoningEffort: "high", authMode: "apikey"},
    deepseek: {baseUrl: "https://api.deepseek.com/", model: "deepseek-flash",
        reasoningEffort: "high"},
};
const emptyCatalogAuthEntry = (key) => Object.assign(
    {configured: false, updatedAt: ""}, catalogAuthDefaults[key]);
function emptyCatalogAuthStatus() {
    return {
        active: "",
        codex: emptyCatalogAuthEntry("codex"),
        deepseek: emptyCatalogAuthEntry("deepseek"),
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
        user: index === 0 ? "token:runner" : ["admin", "alice", "bob"][index % 3],
        ...(index === 0 ? {tokenOwner:"admin", tokenId:"1234567890abcdef"} : {}),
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
        if (user && row.user !== user && row.tokenOwner !== user) return false;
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
let bootstrapPlan = null;
const createdSchedules = new Map();
let noScheduleDeployments = false;
const bootstrapRuns = [];
const scheduleRunId = "a1b2c3d4e5f60718a1b2c3d4e5f60718";
let liveLog = "";
const olNodes = {
    "node-a": {prefix: "192.168.236.0/24", nexthop: "local"},
    "node-b": {prefix: "192.168.251.0/24", nexthop: "100.100.5.250"},
};
const olVPN = {listen: "100.100.5.254:1194", subnet: "192.168.232.0/24", protocol: "tcp", state: "running"};
const olState = nodes => ({consolePort: "10000", bridgeAddress:"192.168.231.1/24", snat: "openvpn", openvpn: olVPN, routes: nodes.map(name => ({
    ...olNodes[name], metric: 600, nexthop: name === "node-a" ? "192.168.231.1" : "100.100.5.250",
})), hostPolicy: {nodes: olNodes, vpn: olVPN.subnet}});
let olCurrent = olState(Object.keys(olNodes));
let olVisible = false;
let olMissing = false;
let olConfigured = true;
let olEnabled = true;
let olLease = {account:"admin@polar", exists:false, expired:false};
let guestLease = {account:"guest@polar", exists:false, expired:false, canDownload:true};
const olConnection = {url: "https://127.0.0.1:10000", network: "polar", createBridge: "192.168.231.1/24"};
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

function nodeFacts(name) {
    if (name === "node-a") {
        return {node: "node-a", cpu: {
            arch: "aarch64", cores: 8, threads: 16, utilPercent: 28.7, utilSampledAt: new Date().toISOString()},
            memory: {totalMiB: 16384, availableMiB: 6144, usedPercent: 62.5},
            storage: [
                {name: "datastore@01", totalGiB: 500, freeGiB: 200},
                {name: "datastore@02", totalGiB: 300, freeGiB: 240},
            ],
            instances: {allocCpu: 4, allocMemMiB: 4096}};
    }
    if (capacityUnavailable) return {node: "node-b"};
    return {node: "node-b", cpu: {model: "Xeon", cores: 4, threads: 8, utilPercent: 0},
        memory: {totalMiB: 8192, freeMiB: 6144},
        storage: [{name: "datastore@01", totalGiB: 1000, freeGiB: 600}],
        instances: {allocCpu: 2, allocMemMiB: 2048}};
}

function guestSample() {
    return {uuid: "g-3", state: "running", vcpu: 4, cpu: 23.5,
        memUsed: 1536, memTotal: 4096, diskRead: 2097152, diskWrite: 524288, at: Math.floor(Date.now() / 1000)};
}

function reply(res, value, status = 200) {
    res.writeHead(status, {"Content-Type": "application/json"});
    res.end(JSON.stringify(value));
}

function replyCatalog(res, url, data) {
    if (!process.argv.includes("--catalog-pages")) return reply(res, data);
    const tasks = url.pathname.endsWith("/node-tasks");
    const total = tasks ? 1003 : 23;
    const offset = Number(url.searchParams.get("offset"));
    const limit = Number(url.searchParams.get("limit")) || 100;
    const items = Array.from({length: total}, (_, i) => data.items[i] || {
        ...data.items[0], [tasks ? "id" : "name"]: "extra-" + (i + 1),
    }).slice(offset, offset + limit);
    reply(res, {items, metadata:{total, offset, size:items.length}});
}

const catalogNodes = process.argv.includes("--resource-nodes")
    ? Array.from({length: 11}, (_, i) => "node-" + (i + 1)) : null;
let partialCatalog = false;
let templateVariants = false;
const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname;
    if (pathname === "/ui/login" || pathname === "/node/login") {
        const file = pathname === "/ui/login" ? "polarstar-login.html" : "login.html";
        const html = await readFile(resolve(root, "ui", file), "utf8");
        res.writeHead(200, {"Content-Type": "text/html; charset=utf-8"});
        res.end(html.replace(/{{ if ne \.Error "" }}[\s\S]*?{{ end }}/, ""));
        return;
    }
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
    if (catalogNodes && /^\/api\/v1\/cluster\/(templates|images|secrets)$/.test(pathname)) {
        const items = catalogNodes.flatMap((node, i) => {
            const base = {node, owner: "admin"};
            if (pathname.endsWith("/templates")) {
                const template = {...base, name: "ubuntu", arch: "x86_64", image: "ubuntu-24.04", protected: i === 10,
                    defaultCpu: 4, defaultMem: 4096, interfaces: [{network: "private", source: "virbr" + i, model: "virtio"}]};
                if (!templateVariants || i >= 2) return [template];
                return [template, {...template, name: "subset"},
                    {...template, name: "raw", interfaces: [{source: "br" + i}]},
                    {...template, name: "memory", defaultMem: i ? 8192 : 4096},
                    {...template, name: "access", public: !!i},
                    {...template, name: "network", interfaces: [{network: "net-" + i, source: "virbr0"}]}];
            }
            if (pathname.endsWith("/images")) return [
                {...base, name: "everywhere", arch: "x86_64", sha256: "same", datastore: "ssd-" + i},
                {...base, name: "different", sha256: "digest-" + i},
                ...(i < 10 ? [{...base, name: "image-v1", arch: "x86_64", sha256: i ? "abc123" : "ABC123"}] : []),
            ];
            return [
                {...base, name: "ci-key", type: "ssh_deploy_key", fingerprint: "SHA256:ci"},
                {...base, name: "login-key", type: "ssh_public_key", publicKey: "ssh-ed25519 AAAALOGIN"},
                ...(i < 10 ? [{...base, name: "limited", type: "ssh_deploy_key"}] : []),
                ...(i < 6 ? [{...base, name: "team", type: "ssh_public_key",
                    fingerprint: "SHA256:" + (i < 3 ? "east" : "west"),
                    publicKey: "ssh-ed25519 " + (i < 3 ? "AAAAEAST" : "AAAAWEST")}] : []),
            ];
        });
        const offset = Number(url.searchParams.get("offset"));
        return reply(res, {items: items.slice(offset, offset + 6), metadata: {
            offset, total: items.length, partial: partialCatalog,
            nodes: catalogNodes.map(node => ({node, result: "ok"})),
        }});
    }
    if (pathname.startsWith("/api/v1/cluster/openlan/connection")) {
        if (req.method === "GET") reply(res, !olEnabled ? {...olConnection, manual: true, url: ""} :
            {...olConnection, networkMissing: olMissing, bridge: olConfigured && !olMissing ? olCurrent.bridgeAddress : ""});
        else if (pathname.endsWith("/create")) {
            olMissing = false;
            olCurrent.bridgeAddress = olConnection.createBridge;
            reply(res, {connected: true, bridge: olCurrent.bridgeAddress});
        } else if (olMissing) reply(res, {error: {code: "openlan_network_missing"}}, 422);
        else {
            if (req.method === "PUT") olEnabled = olConfigured = true;
            reply(res, {connected: true, bridge: olCurrent.bridgeAddress});
        }
        return;
    }
    if (pathname === "/api/v1/cluster/openlan/lease") {
        assert.equal(req.method, "GET");
        reply(res, role === "guest" ? guestLease : olLease);
        return;
    }
    if (pathname === "/api/v1/cluster/openlan/lease/renew") {
        assert.equal(req.method, "POST");
        const lease = role === "guest" ? guestLease : olLease;
        assert.deepEqual(JSON.parse(body), {leaseTime: lease.leaseTime, renewDate:"2027-01-15"});
        lease.leaseTime = "2027-01-15T10:00:00Z";
        lease.renewal = {...lease.renewal,baseDate:"2027-01-15",defaultDate:"2027-01-22"};
        reply(res, lease);
        return;
    }
    if (pathname === "/api/v1/cluster/openlan/profile") {
        const issued = {account:role+"@polar", exists:true, expired:false, leaseTime:"2027-01-02T10:00:00Z",
            client: {state:"online", address:"10.93.0.8", connectedAt:"2026-12-20T01:30:00Z"},
            renewal: {baseDate:"2027-01-02", defaultDate:"2027-01-09", maxDate:"2028-01-01"}};
        if (role === "guest") guestLease = {...issued, canDownload:true};
        else olLease = issued;
        assert.equal(req.method, "POST");
        assert.equal(req.headers["x-polarstar-profile"], "rotate");
        if (url.search === "?format=compatible") {
            res.writeHead(200, {"Content-Type":"application/zip"});
            res.end("PK\x05\x06" + "\0".repeat(18));
            return;
        }
        assert.equal(url.search, "");
        res.writeHead(200, {"Content-Type":"application/x-openvpn-profile"});
        res.end("client\nremote 192.0.2.1 1194\n");
        return;
    }
    if (pathname === "/api/v1/cluster/openlan") {
        if (!olEnabled) return reply(res, {}, 404);
        if (!olConfigured) return reply(res, {error: {code: "openlan_unavailable"}}, 503);
        if (olMissing) return reply(res, {error: {code: "openlan_network_missing"}}, 502);
        if (req.method === "PUT") {
            const input = JSON.parse(body);
            if (input.listen === "invalid") return reply(res, {error: {code: "invalid_openlan_plan", message: "Invalid listener"}}, 422);
            olCurrent = olState(input.nodes);
        }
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
        const keyFor = provider => ["codex", "deepseek"].includes(provider) ? provider : "";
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
                const fallback = ["codex", "deepseek"].find((name) =>
                    status[name].configured);
                status.active = fallback || "";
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
            const {name, image, consolePassword} = JSON.parse(body);
            reply(res, {name, version: "v1", image, consolePasswordSet: !!consolePassword}, 201);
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
    if (pathname === "/api/v1/cluster/bootstrap/schedules") {
        if (req.method === "POST") {
            const {deployments, ...calendar} = JSON.parse(body);
            assert.deepEqual(deployments.map(d => d.name), ["run-d","run-e"]);
            for (const {name} of deployments) {
                createdSchedules.set(name, {...calendar, enabled:true, nextAt:"2028-01-02T02:00:00Z"});
            }
            return reply(res, {created:deployments.length});
        }
        if (url.searchParams.has("preview")) {
            return reply(res, {dates:["2028-01-01T18:00:00Z","2028-01-02T18:00:00Z","2028-01-03T18:00:00Z"]});
        }
        if (noScheduleDeployments) return reply(res, {items:[],total:0});
        const unavailable = {pending:"not_ready", custom:"custom_runner", missing:"no_project"};
        const items = ["run-c", "run-d", "run-e", ...Object.keys(unavailable)].map(name => ({
            name, environment:"other", owner:"admin", plan:name === "run-c" ? bootstrapPlan : createdSchedules.get(name), version:"v1",
            latest:name === "run-c" && bootstrapRuns.length ? {started:bootstrapRuns[0].started, states:{running:1, passed:1}} : null,
            members:environments[0].members, eligible:!unavailable[name], unavailable:unavailable[name], runCount:name === "run-c" ? bootstrapRuns.length : 0,
            running:name === "run-c" ? bootstrapRuns.filter(r => r.state === "running").length : 0,
        }));
        return reply(res, {items, total:items.length});
    }
    if (["run-d","run-e"].some(name => pathname === "/api/v1/cluster/environments/"+name+"/bootstrap/schedule")) {
        if (url.searchParams.has("preview")) return reply(res,{dates:["2028-01-02T02:00:00Z"]});
        if (pathname.includes("run-e")) await new Promise(done => setTimeout(done, 300));
        const name = pathname.split("/").at(-3);
        if (req.method === "DELETE") {
            assert.equal(req.headers["if-match"], '"v1"');
            assert.equal(url.searchParams.get("scope"), "deployment");
            assert.ok(createdSchedules.delete(name));
        }
        return reply(res,{plan:createdSchedules.get(name),runs:[],memberCount:2});
    }
    if (req.method === "DELETE" && pathname === "/api/v1/cluster/bootstrap/runs") {
        const {ids} = JSON.parse(body);
        for (const id of ids) {
            const index = bootstrapRuns.findIndex(run => run.id === id);
            assert.ok(index >= 0 && bootstrapRuns[index].state !== "running");
            bootstrapRuns.splice(index, 1);
        }
        return reply(res, {deleted:ids.length});
    }
    if (req.method === "DELETE" && pathname.startsWith("/api/v1/cluster/bootstrap/runs/")) {
        const index = bootstrapRuns.findIndex(run => pathname === "/api/v1/cluster/bootstrap/runs/" + run.id);
        if (index < 0) return reply(res, {}, 404);
        if (bootstrapRuns[index].state === "running") return reply(res, {}, 409);
        const [run] = bootstrapRuns.splice(index, 1);
        return reply(res, {id:run.id});
    }
    if (pathname === "/api/v1/cluster/bootstrap/runs/rerun/logs/bootstrap.log") {
        assert.equal(url.searchParams.get("preview"), "1");
        return reply(res, {state:"running", text:"retry in progress"});
    }
    if (["sample", "deployment", scheduleRunId].some(id => pathname.startsWith(`/api/v1/cluster/bootstrap/runs/${id}/logs/`))) {
        const file = pathname.split("/").pop();
        if (url.searchParams.get("preview") === "1") {
            const {state, exit, files, shortWorkDir, stage, reason, expiredAt, ended} = bootstrapRuns.find(r => r.id === scheduleRunId);
            assert.ok(pathname.includes("/" + scheduleRunId + "/") && ["bootstrap.log", "star-auto.log"].includes(file));
            return reply(res, {state, exit, files, shortWorkDir, stage, reason, expiredAt, ended, text:file === "star-auto.log" ? liveLog : ""});
        }
        assert.equal(req.headers.range, file === "ai-report.md" ? "bytes=0-262143" : "bytes=-262144");
        const text = {"bootstrap.log":"boot <b>literal</b>", "star-auto.log":"case rc=7", "ai-report.md":"# Review"}[file];
        if (!text) return reply(res,{},404);
        const offset = file === "star-auto.log" ? 100 : 0;
        res.writeHead(206, {"Content-Type":"text/plain", "Content-Range":`bytes ${offset}-${offset + text.length - 1}/${offset + text.length}`});
        return res.end(text);
    }
    if (pathname.startsWith("/api/v1/cluster/environments/run-c/bootstrap/")) {
        assert.equal(url.searchParams.get("scope"), "deployment");
        assert.equal(url.searchParams.has("member"), false);
        if (url.searchParams.has("preview")) return reply(res,{dates:["2028-01-31T02:00:00Z","2028-02-29T02:00:00Z","2028-03-31T02:00:00Z"]});
        if (req.method === "PUT") bootstrapPlan = {...JSON.parse(body),nextAt:"2028-01-01T02:00:00Z"};
        if (req.method === "DELETE") bootstrapPlan = null;
        if (req.method === "POST") {
            bootstrapRuns.push({id:"sample",member:"env-1-b",node:"node-b",actor:"admin",trigger:"manual",state:"failed",case:7,
                project:"123456789abc",auto:"abcdef01234",started:"2026-12-01T10:00:00Z",ended:"2026-12-01T10:05:00Z",
                files:[{name:"bootstrap.log"},{name:"star-auto.log"},{name:"ai-report.md"}]});
            bootstrapRuns.push({...bootstrapRuns[0], id:scheduleRunId, uuid:"g-1", member:"env-1", node:"node-a",
                state:"passed", case:0, project:"99999999", files:[]});
            return reply(res,{runs:bootstrapRuns});
        }
        return reply(res,{plan:bootstrapPlan,runs:bootstrapRuns,memberCount:2});
    }
    if (req.method === "PUT" && pathname.startsWith("/api/v1/cluster/envs/") && pathname.endsWith("/visibility")) {
        const key = pathname.slice("/api/v1/cluster/envs/".length, -"/visibility".length);
        const payload = JSON.parse(body);
        if (payload.public) publicEnvironments.add(key);
        else publicEnvironments.delete(key);
        sharedEnvironments.set(key, payload.sharedTo || "");
        return reply(res, payload);
    }
    if (req.method === "POST" && pathname === "/api/v1/cluster/envs" && JSON.parse(body).name === "taken") {
        return reply(res, {error: {code: "already_exists", message: "environment already exists"}}, 409);
    }
    if (req.method === "POST" && pathname.startsWith("/api/v1/cluster/envs/")) {
        if (pathname === "/api/v1/cluster/envs/other/deployments/run-c/power") {
            const {action, targets} = JSON.parse(body);
            await new Promise(done => setTimeout(done, 150));
            return reply(res, {items:targets.map((target, i) => ({...target,
                status:i === 0 ? "submitted" : action === "shutdown" ? "busy" : "skipped"})).reverse()});
        }
        if (pathname === "/api/v1/cluster/envs/other/deployments/run-c/renew") {
            const {ttl} = JSON.parse(body);
            if (ttl === "1d") return reply(res, {error: {
                code: "invalid_ttl", message: "renewal must extend the current expiry",
            }}, 422);
            assert.equal(ttl, "90d");
            environments[0].expiresAt = new Date(Date.now() + 90 * 86400000).toISOString();
            expiryWarnings = expiryWarnings?.filter(w => w.deployment !== "run-c");
            return reply(res, {name:"run-c", expiresAt:environments[0].expiresAt});
        }
        if (pathname.endsWith("/import")) {
            const {ref, path} = JSON.parse(body);
            if (!ref) return reply(res, {files:[]});
            if (path === "env.json") return reply(res, {files:[{path,draft:{name:"env",parameters:{template:"ubuntu"}}}]});
            if (path === "env.web.json") return reply(res, {files:[{path,draft:{name:"web",parameters:{template:"web"}}}]});
            return reply(res, {files:[
                {path:"env.bad.json",error:"Invalid manifest"},
                {path:"env.json"},
                {path:"env.project.json",draft:{name:"repo-env",parameters:{template:"ubuntu", ttl:"3h",
                    project:{url:"https://example.org/demo.git"},
                    members:[{name:"db", labels:{role:"db"}}, {name:"web", dataDisks:[]}]}}},
                {path:"env.web.json"}
            ]});
        }
        if (pathname.endsWith("/placement")) {
            const members = pathname.includes("/shared/") ? ["db","web"] : [];
            return reply(res, {nodes:catalogNodes || ["node-a","node-b"], members, envRevision:3, envId:"saved-id",
                defaults:{template:"ubuntu", clone:"linked", ttl:"4h", sshKeys:["ssh-ed25519 AAAABASE"],
                    project:{url:"https://example.org/app.git", ref:"main", path:"/srv/app", postCreate:"./start",
                        auto:{url:"https://example.org/auto.git",dir:".star/auto"}},
                    members:members.map(name => ({name,labels:{role:name},dataDisks:[]})),
                    networks:[{name:"lab",prefix:"10.16.0.0/24",mtu:1400}]}});

        }
        if (pathname.endsWith("/deployments")) return reply(res, {taskId: "ct-test"}, 202);
    }
    if (pathname === "/api/v1/nodes/node-a/proxy/api/instance/g-1/snapshot" &&
        req.method === "POST" && JSON.parse(body).name === "exists") {
        return reply(res, {error: {message: "duplicate snapshot"}}, 409);
    }
    if (process.argv.includes("--node-capacity")) {
        if (req.method === "PATCH" && pathname === "/api/v1/nodes/node-b") {
            nodeBReservation = JSON.parse(body).reserved;
            return reply(res, {reserved: nodeBReservation});
        }
        if (req.method === "POST" && pathname === "/api/v1/cluster/instances") {
            const {name} = JSON.parse(body);
            if (name === "low-memory" || name === "low-disk") {
                return reply(res, {error: {code: name === "low-memory" ? "insufficient_memory" : "insufficient_disk",
                    node: "node-a", datastore: "store-a", available: "2 GiB", requested: "2 GiB",
                    reserved: "1 GiB", shortfall: "1 GiB"}}, 409);
            }
        }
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
    if (pathname === "/api/v1/cluster/datastores/store-b/volumes" && url.searchParams.get("node") === "node-b") {
        const directory = url.searchParams.get("directory");
        if (directory === "unavailable") {
            reply(res, {error: {message: "Directory unavailable"}}, 503);
        } else {
            reply(res, {items: directory ? [] : [{name: "empty", type: "dir"}, {name: "unavailable", type: "dir"}]});
        }
        return;
    }
    if (pathname === "/api/v1/cluster/datastores/datastore%4001/volumes" && url.searchParams.get("node") === "node-a") {
        const directory = url.searchParams.get("directory") || "";
        const contents = {
            "": [{name: "images", type: "dir"}, {name: "root.raw", type: "file"}],
            images: [{name: "base.qcow2", type: "file", capacity: 1073741824}, {name: "other.raw", type: "file"}],
        };
        reply(res, {items: contents[directory] || []});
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
            "RequestId", "Status", "Result", "Client", "TokenOwner", "TokenId"].join(",")];
        for (const row of rows) {
            lines.push([row.date, row.user, row.action, row.method, row.url, row.target,
                row.node, row.requestId, row.status, row.result, row.client, row.tokenOwner, row.tokenId].join(","));
        }
        res.writeHead(200, {"Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="audit-20261213-100000.csv"'});
        res.end(lines.join("\n") + "\n");
        return;
    }
    if (req.method === "GET" && (pathname.startsWith("/api/v1/cluster/envs") ||
        pathname === "/api/v1/cluster/deployments")) {
        const envs = ["shared", "other"].map((name, i) => ({
            name, owner: "admin", public: publicEnvironments.has(name), sharedTo: sharedEnvironments.get(name), revision: 3, createdAt:"2026-12-21T03:36:58Z",
            source: i ? {url:"https://example.org/env.git", path:"env.other.json"} : undefined,
            parameters: i ? {template:"ubuntu", members:[]} : {
                template:"ubuntu-24.04", ttl:"4h", dataDisks:[{sizeGiB:8}],
                project:{url:"git@example.org:app.git", ref:"main", auth:{type:"ssh_deploy_key",secretRef:"ci-key"}, postCreate:"./start"},
                members:[{name:"db",labels:{role:"db"}},{name:"web",dataDisks:[],clone:"full",labels:{role:"web"}}],
                networks:[{name:"app-net",prefix:"10.16.0.0/24",provider:"vxlan-mesh",mtu:1450}],
            }, deploymentCount: i ? 1 : 2,
        }));
        if (role === "guest" && process.argv.includes("--guest-selection")) envs[1].owner = "guest";
        const runs = ["run-a", "run-b", "run-c"].map((name, i) => ({
            ...environments[0], name, owner: "admin", environment: i === 2 ? "other" : "shared",
            public: publicEnvironments.has(`${i === 2 ? "other" : "shared"}/deployments/${name}`),
            envRevision: i + 1, spec: {},
        }));
        const [, , , , resource, env, child, run] = pathname.split("/");
        if (resource === "deployments") {
            const items = runs.map(({name, environment, envRevision, owner, public: visible, members, taskId, state}) =>
                ({name, environment, envRevision, owner, public: visible, members, taskId,
                    state: name === "run-b" ? "failed" : name === "run-c" ? "creating" : state === "ready" ? "running" : state}));
            return reply(res, {items, total: items.length});
        }
        if (!env) return reply(res, {items: envs, total: envs.length, expiryWarningCount: expiryWarnings?.length});
        if (!child) return reply(res, envs.find(item => item.name === env));
        const items = runs.filter(item => item.environment === env);
        if (!run) return reply(res, {items, total: items.length});
        if (pathname.endsWith("/log")) {
            return reply(res, {log: `${run} / ${url.searchParams.get("member")}`});
        }
        const ownTask = process.argv.includes("--deployment-search") && role === "guest" && run === "run-c";
        return reply(res, {...environments[0], name: run, owner: ownTask ? "guest" : "admin",
            public: publicEnvironments.has(`${env}/deployments/${run}`),
            envRevision: items.find(item => item.name === run)?.envRevision,
            members: environments[0].members.map((member, i) => ({
                ...member, ...(i ? {ips: ["10.77.0.3"]} : {ip: "192.168.236.141", ips: []}),
                node: i ? "node-b" : "node-a",
            }))});
    }
    switch (pathname) {
    case "/api/v1/nodes/node-a/proxy/api/bridge":
        return reply(res, [{name: "virbr0", network: "net-a"}]);
    case "/api/v1/nodes/node-a/proxy/api/sriov":
        return reply(res, {ports:[{name:"eth0", vfs:[{index:0, guest:"db-2"}, {index:1, name:"vf-free"}]}]});
    case "/api/v1/nodes/node-a/proxy/api/iso":
        return reply(res, [{path: "/store-a/disk.qcow2"}, {path: "/" + url.searchParams.get("datastore") + "/boot.iso"}]);
    case "/api/v1/cluster/instances/g-1":
        reply(res, {
            node: "node-a", uuid: "g-1", name: "db-1", state: "shutoff",
            maxCpu: 2, maxMem: 1048576, owner: "admin", title: "database",
            type: "qemu", arch: "x86_64", createdAt: "2026-12-13T10:00:00+08:00",
            disks: [{name: "/lightstar/datastore/01/db-1.img", source: "/lightstar/datastore/01/db-1.img",
                bus: "virtio", device: "vda", kind: "disk", format: "qcow2", addrType: "pci",
                addrBus: 0, addrSlot: 4, addrFunc: 0,
                volume: {capacity: 1073741824, allocation: 536870912}},
                {device: "hda", bus: "ide", source: "/store-a/rescue.iso", kind: "cdrom", format: "raw"}],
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
    case "/api/v1/nodes/node-b/proxy/api/v1/instance/g-4/logs/console":
        res.writeHead(200, {"Content-Type": "text/plain", "X-LightStar-Truncated": "true"});
        res.end("cloud-init <db-2>");
        return;
    case "/api/v1/nodes/node-b/proxy/api/v1/instance/g-4/logs/ai-report":
        res.writeHead(200, {"Content-Type": "text/markdown; charset=utf-8"});
        res.end(deploymentReport);
        return;
    case "/api/v1/nodes/node-a/proxy/api/v1/instance/g-1/logs/ai-report":
        reply(res, {error: {code: "log_not_found", message: "the guest has no AI report"}}, 404);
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
            {name: "before upgrade", state: "running", isCurrent: false, uptime: "1h"},
        ]});
        return;
    case "/api/v1/cluster/instances/g-1/usage":
        reply(res, {items: [{cpu: 12.5, memUsed: 524288, memTotal: 1048576}]});
        return;
    case "/api/v1/cluster/instances/g-3/usage": {
        const sample = guestSample();
        reply(res, {at: sample.at, items: [sample]});
        return;
    }
    case "/api/v1/cluster/instances/g-1/ssh":
        if (process.argv.includes("--bootstrap-schedule")) {
            assert.equal(url.searchParams.get("node"), "node-a");
            return reply(res, {uuid:"g-1", host:"192.168.236.141", port:2222, user:"ubuntu"});
        }
        // This node has no WebSSH link.
        reply(res, {host: "192.168.122.10", port: 22, user: "root"});
        return;
    case "/api/v1/cluster/instances/g-4/ssh":
        assert.equal(url.searchParams.get("node"), "node-b");
        reply(res, {host: "10.77.0.3", port: 2222, user: "ubuntu",
            knownHosts: "[10.77.0.3]:2222 ssh-ed25519 AAAA-test",
            webssh: "/static/sshy/index.html?target=10.77.0.3%3A2222&user=ubuntu"});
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
    case "/api/v1/cluster/tasks/ct-env-1":
        reply(res, {id:"ct-env-1",state:"done",stage:"done",progress:100});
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
    case "/api/v1/cluster/dashboard":
        if (dashboardCold) return reply(res, {
            metadata: {refreshing: true, stale: false, partial: {instances: true}},
            nodes: [], instances: [], datastores: [],
        });
        return reply(res, {
            automationFailures, automationRunning, expiryWarnings,
            metadata: {capturedAt: new Date().toISOString(), refreshing: dashboardRefreshing,
                stale: dashboardRefreshing, partial: capacityUnavailable ? {facts: true, datastores: true} : {}},
            nodes: ["node-a", "node-b"].map(name => ({
                name, status: {state: name === "node-a" ? "ready" : nodeBState}, ...nodeFacts(name),
            })),
            instances: guests.map(g => ({...g, usage: g.uuid === "g-3" ? guestSample() : undefined})),
            datastores, networks: networks.length, activeNetworks: networks.filter(n => n.state === "active").length,
            templates: 3, images: 1, environments: 2, attachedDeployments: 2, deployments: {running: 1, creating: 1, failed: 1},
        });
    case "/api/v1/cluster/instances":
        reply(res, {
            metadata: {...meta(), stale:process.argv.includes("--dashboard-capacity") && !url.searchParams.has("fresh")},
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
            {name: "node-b", url: nodeBURL, reserved: nodeBReservation, status: {state: nodeBState}},
        ]});
        return;
    case "/api/v1/cluster/health":
        reply(res, {generatedAt: "2026-12-21T14:17:04+08:00"});
        return;
    case "/api/v1/cluster/templates":
        replyCatalog(res, url, {items: [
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
        if (url.searchParams.has("node")) {
            // Split the two usable images across pages. A private share is read-only.
            const images = url.searchParams.get("node") === "node-a" ? [
                {node: "node-a", name: "ubuntu", owner: "guest", public: false, arch: "aarch64"},
                {node: "node-a", name: "rocky", owner: "admin", public: true, arch: "x86_64"},
            ] : [];
            if (role === "guest" && images.length) {
                images.push({node: "node-a", name: "shared", owner: "admin", sharedTo: "guest"});
            }
            const offset = Number(url.searchParams.get("offset"));
            reply(res, {items: images.slice(offset, offset + 1), metadata: {total: images.length, offset}});
            return;
        }
        replyCatalog(res, url, {items: [
            {node: "node-a", name: "ubuntu", datastore: "datastore@01", file: "ubuntu.img", arch: "aarch64",
                owner: "guest", format: "qcow2", size: 104857600, sha256: "abc123", osFamily: "ubuntu",
                defaultUser: "ubuntu", createdAt: "2026-12-13T10:00:00+08:00"},
        ]});
        return;
    case "/api/v1/cluster/secrets":
        if (process.argv.includes("--shared-keys")) {
            reply(res, {items: ["node-a", "node-b"].flatMap(node => [
                {node, name: "ci-key", type: "ssh_deploy_key", owner: "admin", sharedTo: "guest", publicKey: "ssh-ed25519 AAAACI"},
                {node, name: "login-key", type: "ssh_public_key", owner: "admin", public: true, publicKey: "ssh-ed25519 AAAALOGIN"},
            ])});
            return;
        }
        replyCatalog(res, url, {items: [
            {node: "node-a", name: "ci-key", type: "ssh_deploy_key", owner: "admin", public: false,
                fingerprint: "SHA256:abc", createdAt: "2026-12-13T10:00:00+08:00",
                publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA ci-key"},
            {node: "node-a", name: "login-key", type: "ssh_public_key", owner: "guest", public: true,
                fingerprint: "SHA256:login", createdAt: "2026-12-13T10:05:00+08:00",
                publicKey: "ssh-ed25519 AAAALOGIN login@test"},
        ]});
        return;
    case "/api/v1/nodes/node-a/facts":
        return reply(res, nodeFacts("node-a"));
    case "/api/v1/nodes/node-b/facts":
        return reply(res, nodeFacts("node-b"));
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
    case "/api/v1/nodes/node-b/proxy/api/v1/image":
        if (role === "guest") {
            reply(res, {error: {message: "use the filtered cluster resource endpoint"}}, 403);
            return;
        }
        reply(res, {items: pathname.includes("/node-a/") ? [{name: "ubuntu"}, {name: "rocky"}] : []});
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
        replyCatalog(res, url, {items: [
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
    case "/api/user/bob":
        return reply(res, {code: 0}, role === "admin" && req.method === "PUT" ? 200 : 403);
    case "/api/v1/cluster/quota":
    case "/api/v1/cluster/quotas": {
        const view = {name:"bob", quota:{vcpus:4, memoryGiB:8, diskGiB:100},
            usage:quotaUnavailable ? null : {vcpus:2, memoryKiB:1.5 * 1024**2, diskBytes:25 * 1024**3}};
        if (pathname.endsWith("/quota")) return reply(res, {...view, name:role});
        return reply(res, {items:[{name:"admin", quota:{}, usage:{vcpus:0, memoryKiB:0, diskBytes:0}}, view]});
    }
    case "/api/user":
        reply(res, {items: [
            {name: "admin", type: "admin", authVersion: "v1"},
            {name: "bob", type: "guest", authVersion: "v1", instances: ["g-1"], quota: {vcpus:4, memoryGiB:8, diskGiB:100}},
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
checks: try {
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
    if (process.argv.includes("--login-scene")) {
        await send("Emulation.setDeviceMetricsOverride",
            {width: 390, height: 844, deviceScaleFactor: 1, mobile: true}, sessionId);
        await send("Emulation.setEmulatedMedia", {features: [
            {name: "prefers-color-scheme", value: "dark"},
            {name: "prefers-reduced-motion", value: "reduce"},
        ]}, sessionId);
        for (const path of ["/ui/login", "/node/login"]) {
            const navigate = async () => {
                await send("Page.navigate", {url: new URL(path, url).href}, sessionId);
                await waitFor(`location.pathname === '${path}' && document.querySelector('#polarstar-theme') &&
                    document.querySelector('.login-scene')?.contentDocument?.querySelector('.north-star')`);
            };
            const checkScene = (theme, ink) => check(`${path} mobile scene follows ${theme} theme`, `
                (() => {
                    const scene = document.querySelector('.login-scene');
                    // Simulate a browser that keeps the embedded document on the system theme.
                    scene.style.colorScheme = 'dark';
                    const svg = scene.contentDocument.documentElement;
                    const style = getComputedStyle(svg);
                    return document.documentElement.dataset.theme === '${theme}' &&
                        style.color === '${ink}' && style.backgroundColor === 'rgba(0, 0, 0, 0)' &&
                        svg.querySelectorAll('.north-star').length === 1 && !svg.querySelector('.mirror, .reflection');
                })()`);
            await navigate();
            await checkScene("dark", "rgb(156, 180, 202)");
            await click("#polarstar-theme");
            await checkScene("light", "rgb(53, 75, 96)");
            await navigate();
            await checkScene("light", "rgb(53, 75, 96)");
            await click("#polarstar-theme");
            await checkScene("dark", "rgb(156, 180, 202)");
        }
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--language")) {
        const navigate = async path => send("Page.navigate", {url: new URL(path, url).href}, sessionId);
        const waitForLanguage = async locale => {
            // Reload replaces the execution context, so poll from the test process.
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) {
                const ready = await evaluate(`document.documentElement?.lang === '${locale}' &&
                    document.querySelector('#polarstar-language')?.textContent.trim()`).catch(() => false);
                if (ready) return;
                await new Promise(done => setTimeout(done, 25));
            }
            throw new Error("Language switch failed: " + locale);
        };
        const switchAccountLanguage = async locale => {
            await click("#polarstar-user");
            await waitFor("$('#polarstar-language').is(':visible')");
            await click("#polarstar-language");
            await waitForLanguage(locale);
        };
        await send("Page.addScriptToEvaluateOnNewDocument", {
            source: "Object.defineProperty(navigator, 'language', {value: 'en-GB'})",
        }, sessionId);
        await navigate("/ui/login");
        await waitFor("$('#submit').text() === 'Log in'");
        const loginFonts = () => evaluate(`[...new Set([...document.querySelectorAll(
            '#login h1 a, #login button, #login label, #login input, #login .login-tagline, #login-error'
        )].map(el => getComputedStyle(el).fontFamily))]`);
        const englishFonts = await loginFonts();
        await check("regional English loads the bundled catalog", `
            document.documentElement.lang === 'en-US' && $('#polarstar-language').text() === '简体中文' &&
            $('#login .login-tagline').text() === 'Make every test reliable. Make every deployment easy.'`);
        await check("login keeps both modes aligned and the tagline below the action", `
            (() => {
                const [password, token] = [...document.querySelectorAll('[data-login-mode]')];
                const submit = document.querySelector('#submit').getBoundingClientRect();
                const tagline = document.querySelector('.login-tagline').getBoundingClientRect();
                return Math.abs(password.offsetWidth - token.offsetWidth) <= 1 &&
                    tagline.top >= submit.bottom && tagline.bottom <= innerHeight;
            })()`);
        await evaluate("$('#name').val('tester'); $('#password').val('test'); $('#polarstar-theme').click()");
        await click("#polarstar-language");
        await waitFor("$('#submit').text() === '登录'");
        await check("login language switch keeps credentials and theme", `
            document.documentElement.lang === 'zh-CN' && document.title === '登录 - PolarStar' &&
            $('#login .login-tagline').text() === '让每一次测试变得可靠，让每一次部署变得便捷。' &&
            $('#name').val() === 'tester' && $('#password').val() === 'test' &&
            $('#polarstar-theme').attr('aria-label') === '切换主题' && $('html').attr('data-theme') === 'light'`);
        const chineseFonts = await loginFonts();
        await navigate("/ui#/guests");
        await waitFor("$('#table-body .js-row').length === 3");
        const dashboardFont = await evaluate("getComputedStyle(document.body).fontFamily");
        assert.deepEqual(englishFonts, [dashboardFont], "English login panel uses the dashboard font");
        assert.deepEqual(chineseFonts, [dashboardFont], "Chinese login panel uses the dashboard font");
        await check("manager uses login language", `
            $('[data-tab=dashboard] .polarstar-tab-label').text() === '仪表盘' &&
            $('#polarstar-language').text().trim() === 'English'`);
        await evaluate("document.cookie = 'lang=zh-CN; Path=/ui'");
        await switchAccountLanguage("en-US");
        await waitFor("$('#table-body .js-row').length === 3");
        await check("manager reload keeps route, theme and session", `
            location.hash === '#/guests' && $('#polarstar-user-name').text() === 'admin' &&
            $('[data-tab=dashboard] .polarstar-tab-label').text() === 'Dashboard' &&
            $('html').attr('data-theme') === 'light'`);
        await navigate("/guest/#/guests");
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#polarstar-language').text().trim()");
        await switchAccountLanguage("zh-CN");
        await check("guest can switch language without gaining admin tabs", `
            !$('#polarstar-tabs [data-tab=users]').length && $('#polarstar-language').text().trim() === 'English'`);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 320, height: 700, deviceScaleFactor: 1, mobile: true}, sessionId);
        await navigate("/node/login");
        await waitFor("$('#submit').text() === '登录' && document.title.includes('LightStar')");
        assert.deepEqual(await loginFonts(), [dashboardFont], "node login uses the dashboard font on mobile");
        await click("[data-login-mode=token]");
        await evaluate("$('#token').val('invalid')");
        await click("#submit");
        await click("#polarstar-language");
        await waitFor("$('#login-error').text() === 'Enter a valid access token'");
        await check("node login keeps token mode and fits a narrow screen", `
            $('#token').val() === 'invalid' && $('#token').is(':enabled') && $('#password').is(':disabled') &&
            $('#polarstar-language').text() === '简体中文' &&
            $('h1 a')[0].getBoundingClientRect().right <= $('#polarstar-language')[0].getBoundingClientRect().left &&
            document.documentElement.scrollWidth <= innerWidth`);
        // Exercise the node console's actual preferences dialog with the same cookie.
        await evaluate(`(async () => {
            const {PreferencesWid} = await import('/static/js/widget/user/preferences.js');
            $('body').append('<div class="modal" id="preferencesModal"></div>');
            new PreferencesWid({id: '#preferencesModal'});
            $('#preferencesModal').modal('show');
        })()`);
        await check("node preferences start with the active language", "$('#lang').val() === 'en-US'");
        await evaluate("$('#lang').val('zh-CN')");
        await click("#preferencesModal [name=finish-btn]");
        await waitForLanguage("zh-CN");
        await check("node language selection applies on save", "$('#submit').text() === '登录' && $.cookie('lang') === 'zh-CN'");
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--dashboard-capacity")) {
        await send("Page.navigate", {url: url.replace("#/guests", "")}, sessionId);
        await waitFor("location.hash === '#/dashboard' && $('#dashboard-updated').text().includes('Refreshing in background')");
        await check("cold cache never renders an empty inventory as zero", "!$('#dashboard-body .dash-kpi').length");
        dashboardCold = false;
        await waitFor("$('#dashboard-body [data-capacity=vcpu]').length");
    } else {
        await send("Page.navigate", {url}, sessionId);
        await waitFor("$('#table-body .js-row').length === 3");
    }
    async function checkNodeInfo() {
        await click('#node-body tr[data-name=node-a] .js-node-detail');
        await waitFor("location.hash === '#/cluster/node-a' && $('#node-page-body .node-storage').length");
        await check("node tabs sit directly inside the page body without a nested card", `
            document.title.includes('node-a') && $('#node-page-title').text() === 'node-a' &&
            $('#node-page-body > .card-tab .node-summary').length === 1 &&
            !$('#node-page-body .card, #node-detail-modal').length && $('#node-page-state').text() === 'Ready' &&
            $('#node-page-body .node-summary .res-metric').length === 3 &&
            $('#node-detail-tabs [role=tab]').toArray().map(el => el.textContent.trim()).join('|') === 'Overview|Storage|Configuration' &&
            $('#node-overview-pane.show.active .node-summary .bi').length === 3 &&
            !document.querySelector('.node-settings .res-facts').checkVisibility() &&
            $('#node-page-body .node-reserves').text().includes('20 GiB') &&
            $('.node-summary').text().includes('aarch64 · 8 cores · 16 threads') &&
            $('.node-summary').text().includes('28.70%') && $('.node-summary').text().includes('62.50%') &&
            $('.node-summary').text().includes('6 GiB / 16 GiB') &&
            $('#node-page-body .node-store-name').length === 2 &&
            $('.node-store-name:first').text() === 'datastore@01' &&
            $('.node-store-name:first').next().text() === '200 / 500 GiB' &&
            $('.node-store-name:last').next().text() === '240 / 300 GiB' &&
            $('.node-store progress:first')[0].position === 0.4 &&
            $('#node-detail-page a[href="#/cluster"]').length === 1`);
        await click(".node-storage .detail-summary-link");
        await check("storage lists the space left after each datastore reserve", `
            $('#node-storage-pane.active .node-store-detail:visible').length === 2 &&
            $('#node-storage-pane').text().includes('180 GiB') && $('#node-storage-pane').text().includes('220 GiB')`);
        await click("#node-overview-tab");
        await click(".node-reserves .detail-summary-link");
        await check("node settings retain labels and registration details", `
            $('#node-configuration-pane.active .node-settings .res-facts:visible').length === 1 &&
            $('.node-settings').text().includes('site=lab') && $('.node-settings').text().includes('gpu=a100') &&
            $('.node-settings').text().includes('Visibility')`);
        const before = count(await evaluate("fetch('/__requests').then((r) => r.json())"),
            "GET", "/api/v1/nodes/node-a/facts");
        await click("#refresh");
        await waitRequests(items => count(items, "GET", "/api/v1/nodes/node-a/facts") > before, "node refresh");
        await waitFor("$('#node-configuration-pane.active .node-settings .res-facts:visible').length");
        await send("Emulation.setDeviceMetricsOverride",
            {width: 375, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);
        await check("node configuration fits narrow screens and survives refresh", `
            $('#node-page-body')[0].scrollWidth <= $('#node-page-body')[0].clientWidth &&
            $('#node-page-body')[0].getBoundingClientRect().right <= innerWidth &&
            getComputedStyle(document.querySelector('.node-settings .res-facts')).gridTemplateColumns.split(' ').length === 1`);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
    }
    if (process.argv.includes("--node-info")) {
        await evaluate("location.hash = '#/cluster'");
        await waitFor("$('#node-body .js-node-row').length === 2");
        await checkNodeInfo();
        await send("Page.navigate", {url: guestUrl.replace("#/guests", "#/cluster")}, sessionId);
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#node-body .js-node-row').length === 2");
        await checkNodeInfo();
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--node-capacity")) {
        nodeBURL = "https://node-b.example.org";
        await evaluate("location.hash = '#/cluster'");
        await waitFor("$('#node-body tr[data-name=node-b] [data-action=edit]').length");
        await click("#add-node");
        await waitFor("$('#add-node-modal.show').length && !$('#add-node-modal').data('bs.modal')._isTransitioning");
        await check("registration defaults to 1 GiB memory and 20 GiB disk",
            "$('#add-node-memory').val() === '1' && $('#add-node-disk').val() === '20'");
        await click("#add-node-modal .modal-footer [data-dismiss=modal]");
        await waitFor("!$('.modal-backdrop').length");
        const editNode = async () => {
            await evaluate("$('#node-body tr[data-name=node-b] [data-action=edit]').trigger('click')");
            await waitFor("$('#edit-node-modal.show').length && !$('#edit-node-modal').data('bs.modal')._isTransitioning");
        };
        await editNode();
        await evaluate("$('#edit-node-memory').val('2'); $('#edit-node-disk').val('19')");
        await click("#edit-node-submit");
        await waitFor("$('#edit-node-error:visible').text().includes('20 GiB')");
        await evaluate("$('#edit-node-disk').val('35')");
        await click("#edit-node-submit");
        await waitFor("!$('.modal-backdrop').length && $('#node-body tr[data-name=node-b]').length");
        assert.deepEqual(nodeBReservation, {memMiB: 2048, diskGiB: 35});
        await editNode();
        await check("per-node reserves survive editing",
            "$('#edit-node-memory').val() === '2' && $('#edit-node-disk').val() === '35'");
        await click("#edit-node-modal .modal-footer [data-dismiss=modal]");
        await waitFor("!$('.modal-backdrop').length");
        await click("#node-body tr[data-name=node-b] .js-node-detail");
        await waitFor("$('#node-page-body').text().includes('35 GiB')");
        await evaluate("location.hash = '#/guests'");
        await waitFor("$('#table-body .js-row').length === 3");
        await click("#create");
        await waitFor("$('#create-modal.show #create-guest-template').val() === 'ubuntu-24.04' && !$('#create-modal').data('bs.modal')._isTransitioning");
        for (const [name, message] of [["low-memory", "Insufficient memory"], ["low-disk", "store-a"]]) {
            await evaluate(`$('#create-guest-name').val('${name}')`);
            await click("#create-modal [name=finish-btn]");
            await waitFor(`$('#create-modal.show [data-create-error]:visible').text().includes('${message}')`);
            await check(name + " shows the shortfall and keeps the form editable", `
                $('#create-modal [data-create-error]').text().includes('Short by 1 GiB') &&
                $('#create-guest-name').val() === '${name}' && $('#create-modal [name=finish-btn]:enabled').length === 1`);
        }
        await evaluate("import('/static/js/lib/i18n.js').then(m => m.I18N.promise('zh-CN'))");
        await click("#create-modal [name=finish-btn]");
        await waitFor("$('#create-modal [data-create-error]').text().includes('还差 1 GiB')");
        await check("Chinese resource error names the node and datastore",
            "$('#create-modal [data-create-error]').text().includes('节点 node-a 的存储 store-a 空间不足')");
        await evaluate("$('#create-guest-name').val('retry')");
        await click("#create-modal [name=finish-btn]");
        await waitFor("!$('#create-modal.show').length");
        assert.equal(browserErrors, 0);
        break checks;
    }
    async function checkDashboard() {
        // The dashboard and rail share one manager snapshot.
        await waitFor("location.hash === '#/dashboard' && $('#dashboard-body .dash-kpi').length === 8");
        await check("Dashboard is the default page and leads the rail", `
            $('#polarstar-tabs .polarstar-tab').first().attr('data-tab') === 'dashboard' &&
            $('#polarstar-tabs .polarstar-tab[data-tab=dashboard]').hasClass('active') &&
            $('#dashboard-body .dash-kpi').length === 8`);
        await checkDashboardCapacity();
        await check("Dashboard KPIs aggregate nodes, guests, CPU, memory, storage and catalog", `
            $('#dashboard-body .dash-kpi').eq(0).find('.dash-kpi-value').text().trim() === '2/2' &&
            $('#dashboard-body .dash-kpi').eq(1).find('.dash-kpi-value').text().trim() === '1/3' &&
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
            assert.deepEqual(usage, []);
            assert.ok(tally.some(item => item.path === "/api/v1/cluster/dashboard"));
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
    }

    async function checkDashboardCapacity() {
        await waitFor("$('#dashboard-body [data-capacity=vcpu]').attr('title')");
        await check("CPU and memory follow the datastore percentage and allocation layout", `
            $('[data-capacity=vcpu] .dash-kpi-value').text() === '33%' &&
            $('[data-capacity=vcpu] .dash-kpi-meta').text() === '4 / 12' &&
            $('[data-capacity=memory] .dash-kpi-value').text() === '<1%' &&
            $('[data-capacity=memory] .dash-kpi-meta').text() === '4.0 MiB / 24.0 GiB' &&
            !$('.dash-kpi[data-capacity] .dash-kpi-value small').length &&
            $('#dashboard-body .dash-kpi').eq(4).find('.dash-kpi-value').text() === '37%'`);
    }
    if (process.argv.includes("--dashboard-capacity")) {
        const waitForBorders = (vcpu, memory, storage) => waitFor(`(() => {
            const expected = {
                '[data-capacity=vcpu]': '${vcpu}',
                '[data-capacity=memory]': '${memory}',
                '[href="#/datastores"]': '${storage}',
                '[href="#/cluster"]': 'panel-border'
            };
            const swatch = $('<span>').appendTo('body');
            const matches = Object.entries(expected).every(([selector, token]) => {
                const card = $('#dashboard-body .dash-kpi').filter(selector);
                const color = swatch.css('color', 'var(--ps-' + token + ')').css('color');
                return card.css('borderTopColor') === color && card.css('borderTopStyle') === 'solid';
            });
            swatch.remove();
            return matches;
        })()`);
        await checkDashboard();
        await check("the rail shows the same counts as the dashboard", `
            $('[data-tab-count=guests]').text() === '1/3' && $('[data-tab-count=networks]').text() === '1/2' &&
            $('[data-tab-count=datastores]').text() === '2' && $('[data-tab-count=catalog]').text() === '4'`);
        await waitForBorders("ok", "ok", "ok");
        await click("#polarstar-theme");
        await waitFor("document.documentElement.dataset.theme === 'light'");
        await waitForBorders("ok", "ok", "ok");
        dashboardRefreshing = true;
        await click("#dashboard-refresh");
        await waitFor("$('#dashboard-updated').text().includes('Refreshing in background')");
        await check("a stale snapshot stays visible during background refresh",
            "$('#dashboard-updated').text().includes('Data may be stale')");
        await checkDashboardCapacity();
        const requests = await evaluate("fetch('/__requests').then(r => r.json())");
        assert.ok(requests.some(item => item.path === "/api/v1/cluster/dashboard?refresh=1"));
        assert.deepEqual(requests.filter(item =>
            /\/(facts|usage)(\?|$)|\/cluster\/(instances|deployments|datastores|networks|templates|images|envs)(\?|$)/.test(item.path)), []);
        dashboardRefreshing = false;
        guests[2].maxCpu = 18;
        guests[2].maxMem = 12 * 1024 ** 2;
        datastores[0].allocation = 900;
        datastores[1].allocation = 1800;
        // A pending refresh polls the cache until the new snapshot arrives.
        await waitFor("$('[data-capacity=vcpu] .dash-kpi-value').text() === '150%'");
        await waitForBorders("danger", "info", "warn");
        await check("CPU overcommit and memory allocation remain visible after refresh", `
            $('[data-capacity=vcpu] .dash-kpi-meta').text() === '18 / 12' &&
            $('[data-capacity=memory] .dash-kpi-value').text() === '50%' &&
            $('[data-capacity=memory] .dash-kpi-meta').text() === '12.0 GiB / 24.0 GiB'`);
        capacityUnavailable = true;
        datastores.length = 0;
        await click("#dashboard-refresh");
        await waitFor("$('[data-capacity=vcpu]').attr('title') === 'Statistics unavailable'");
        await waitForBorders("panel-border", "panel-border", "panel-border");
        await check("missing facts hide percentages and partial totals", `
            $('#dashboard-updated').text().includes('Partial data') &&
            $('[data-tab-count=datastores]').text() === '—' &&
            $('[data-capacity] .dash-kpi-value').text() === '——' &&
            $('[data-capacity=vcpu] .dash-kpi-meta').text() === '18 / —' &&
            $('[data-capacity=memory] .dash-kpi-meta').text() === '12.0 GiB / —'`);
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--user-quota")) {
        await evaluate("location.hash = '#/users'");
        await waitFor("$('#display-table .js-user-row').length === 2");
        await waitFor("$('#display-table .js-user-row:last .user-quota:first').text().includes('2 / 4')");
        await check("PolarStar displays all three per-user limits and usage", `
            $('#display-table .js-user-row:first .user-quota').toArray().every(td => td.textContent.trim() === '0 / Unlimited') &&
            $('#display-table .js-user-row:last td').slice(-3).toArray().map(td => td.textContent.trim()).join() === '2 / 4,1.5 / 8,25 / 100'`);
        await click('#display-table input[data=bob]');
        await click('#users-content #edit');
        await waitFor("$('#editUserModal.show [data-quota=diskGiB]').val() === '100'");
        await send("Emulation.setDeviceMetricsOverride", {width:375,height:800,deviceScaleFactor:1,mobile:false},sessionId);
        await check("all quota fields fit the narrow dialog", `(() => {
            const modal = document.getElementById('editUserModal');
            return modal.scrollWidth <= modal.clientWidth && [...modal.querySelectorAll('[data-quota]')].every(input =>
                input.getBoundingClientRect().right <= innerWidth);
        })()`);
        await evaluate("$('#editUserModal [data-quota=vcpus]').val('1.5')");
        await click('#editUserModal [name=finish-btn]');
        assert.equal(count(requests, "PUT", "/api/user/bob"), 0);
        await evaluate("$('#editUserModal [data-quota=vcpus]').val('6'); $('#editUserModal [data-quota=diskGiB]').val('')");
        await click('#editUserModal [name=finish-btn]');
        await waitFor("!$('#editUserModal:visible,.modal-backdrop').length");
        const edit = requests.findLast(r => r.method === "PUT" && r.path === "/api/user/bob");
        assert.deepEqual(JSON.parse(edit.body).quota, {vcpus:6, memoryGiB:8, diskGiB:0});
        await click('#users-content #create');
        await waitFor("$('#createUserModal.show [data-quota]').length === 3");
        await evaluate(`$('#userName').val('alice'); $('#userPassword,#userRepeat').val('test-password');
            $('#createUserModal [data-quota=memoryGiB]').val('12')`);
        await click('#createUserModal [name=finish-btn]');
        await waitFor("!$('#createUserModal:visible,.modal-backdrop').length");
        const create = requests.findLast(r => r.method === "POST" && r.path === "/api/user");
        assert.deepEqual(JSON.parse(create.body).quota, {vcpus:0, memoryGiB:12, diskGiB:0});
        assert.equal(browserErrors, 0);
        await evaluate("$.cookie('lang', 'zh-CN', {path:'/'})");
        await send("Page.navigate", {url:guestUrl}, sessionId);
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#table-body .js-row').length === 3");
        await click("#polarstar-user");
        await click("#polarstar-my-quota");
        await waitFor("$('#polarstar-quota.show strong').length === 3");
        const modalHeight = await evaluate("$('#polarstar-quota .modal-content')[0].offsetHeight");
        await check("quota title and each resource have an icon", `
            $('#polarstar-quota-title .bi-pie-chart').length === 1 &&
            ['bi-cpu', 'bi-stack','bi-hdd'].every(icon =>
                getComputedStyle(document.querySelector('#polarstar-quota .modal-body .' + icon), '::before').content !== 'none')`);
        await check("guest sees only own resource usage", `
            $('#polarstar-quota-title').text() === '我的配额' &&
            $('#polarstar-quota strong').toArray().map(el => el.textContent).join() === '2 / 4,1.5 / 8,25 / 100' &&
            $('#polarstar-quota progress').length === 3`);
        quotaUnavailable = true;
        await click("#polarstar-quota [data-refresh]");
        await waitFor("$('#polarstar-quota strong:first').text() === '— / 4'");
        await check("missing usage keeps limits without showing empty bars", "!$('#polarstar-quota progress').length");
        assert.equal(await evaluate("$('#polarstar-quota .modal-content')[0].offsetHeight"), modalHeight);
        quotaUnavailable = false;
        await click("#polarstar-quota [data-refresh]");
        await waitFor("$('#polarstar-quota progress').length === 3");
        await check("refreshed usage fits the mobile dialog", `
            !$('#polarstar-quota [role=status]').length &&
            $('#polarstar-quota .modal-body')[0].scrollWidth <= $('#polarstar-quota .modal-body')[0].clientWidth`);
        assert.equal(await evaluate("$('#polarstar-quota .modal-content')[0].offsetHeight"), modalHeight);
        await send("Emulation.setDeviceMetricsOverride", {width:375,height:320,deviceScaleFactor:1,mobile:false},sessionId);
        await check("on short screens only quota content scrolls", `
            $('#polarstar-quota .modal-content')[0].offsetHeight < innerHeight &&
            $('#polarstar-quota .modal-body').css('overflow-y') === 'auto' &&
            $('#polarstar-quota .modal-body')[0].scrollHeight > $('#polarstar-quota .modal-body')[0].clientHeight`);
        assert.ok(!requests.some(r => r.role === "guest" && r.path.split("?")[0] === "/api/v1/cluster/quotas"));
        assert.equal(browserErrors, 0);
        console.log("PASS create, edit, validate and clear per-user quotas");
        break checks;
    }
    if (process.argv.includes("--account-menu")) {
        const openAccount = async () => {
            await click("#polarstar-user");
            await waitFor("$('#polarstar-account-menu').is(':visible')");
            await check("account pages are absent from the rail", `
                !$('#polarstar-tabs [data-tab=users], #polarstar-tabs [data-tab=tokens], #polarstar-tabs [data-tab=audit], [data-tab-count=users], [data-tab-count=audit]').length`);
        };
        await openAccount();
        await check("admin menu offers users, tokens and audit", `
            $('#polarstar-account-menu [data-account-page]').map((_, a) => a.hash).get().join('|') === '#/users|#/users?tab=tokens|#/audit'`);
        assert.ok(!requests.some(r => r.path.split("?")[0] === "/api/user"));
        await click('#polarstar-account-menu a[href="#/users"]');
        await waitFor("$('#users-content').text().includes('bob') && !$('#polarstar-account-menu').is(':visible')");
        await openAccount();
        await click('#polarstar-account-menu a[href="#/users?tab=tokens"]');
        await waitFor("$('#users-content').text().includes('cluster-ci')");
        await check("admin tokens link opens the token tab", `
            $('#polarstar-account-menu [aria-current=page]').attr('href') === '#/users?tab=tokens'`);
        assert.ok(!requests.some(r => r.path.split("?")[0] === "/api/audit"));
        await openAccount();
        await click('[data-account-page=audit]');
        await waitFor("$('#audit-total').text() === '60 records'");
        await check("the audit link opens all admin records", "$('[data-account-page=audit]').attr('aria-current') === 'page'");
        await send("Page.navigate", {url: guestUrl}, sessionId);
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#table-body .js-row').length === 3");
        await openAccount();
        await check("guest menu offers self-service tokens and audit", `
            $('#polarstar-account-menu [data-account-page]').length === 2 &&
            $('#polarstar-account-menu a[href="#/tokens"]').text().trim() === 'Access Tokens'`);
        await click('#polarstar-account-menu a[href="#/tokens"]');
        await waitFor("$('#access-tokens').text().includes('guest-own')");
        await check("guest sees no manager tokens", "!$('#access-tokens').text().includes('cluster-ci')");
        await openAccount();
        await click('[data-account-page=audit]');
        await waitFor("$('#audit-total').text() === '12 records'");
        await check("guest audit remains owner-scoped", "!$('#audit-body').text().includes('alice')");
        await send("Page.navigate", {url: new URL("/reader#/guests", url).href}, sessionId);
        await waitFor("$('#table-body .js-row').length === 3 && !$('[data-account-page=audit]').length");
        await check("guest token cannot open audit from the account menu", "!$('#polarstar-account-menu [data-account-page=audit]').length");
        assert.ok(!requests.some(r => r.role === "guest" && r.path.split("?")[0] === "/api/user"));
        assert.equal(browserErrors, 0);
        break checks;
    }
    // Theme changes can cancel an in-flight transition and reject its finished
    // promise. Check the currently active transitions before measuring colours.
    const settle = () => waitFor("!document.getAnimations().some(animation => animation instanceof CSSTransition)");
    // Compare rendered colours instead of pinning a particular palette.
    const luminance = color => color.match(/\d+/g).slice(0, 3).reduce((sum, value, i) => {
        const channel = Number(value) / 255;
        const linear = channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
        return sum + linear * [.2126, .7152, .0722][i];
    }, 0);
    const contrast = async (selector, surface = selector) => {
        const [ink, fill] = await evaluate(`[$('${selector}').css('color'), $('${surface}').css('background-color')]`);
        const a = luminance(ink), b = luminance(fill);
        assert.ok((Math.max(a, b) + .05) / (Math.min(a, b) + .05) >= 4.5,
            `${selector} has low contrast: ${ink} on ${fill}`);
    };
    async function checkFilePicker(selector) {
        await settle();
        await check(selector + " uses a dark blue file button with white text", `(() => {
            const el = document.querySelector('${selector}');
            const button = getComputedStyle(el, el.type === 'file' ? '::file-selector-button' : null);
            return button.backgroundColor === 'rgb(30, 71, 121)' && button.color === 'rgb(255, 255, 255)';
        })()`);
    }
    async function checkImageLibrary() {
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
        await checkFilePicker("#catalog-add-image-file");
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
        await check("register mode offers the datastore file picker", `
            $('#catalog-add-image-upload-pane').hasClass('d-none') &&
            $('#catalog-add-image-register-pane').hasClass('d-none') === false &&
            $('#catalog-add-image-browse').text().includes('Select file') &&
            $('#catalog-add-image-submit').prop('disabled')`);
        await checkFilePicker("#catalog-add-image-browse");
        await click("#catalog-add-image-browse");
        await waitFor("$('#catalog-add-image-browser [data-file-type=dir]').text() === 'images'");
        await click("#catalog-add-image-browser [data-file-type=file]");
        await check("root file selection fills the relative path", "$('#catalog-add-image-path').val() === 'root.raw'");
        await evaluate("$('#catalog-add-image-node').val('node-b').trigger('change')");
        await waitFor("$('#catalog-add-image-datastore').val() === 'store-b'");
        await check("changing the node clears the selected file", `
            !$('#catalog-add-image-path').val() && $('#catalog-add-image-submit').prop('disabled')`);
        await click("#catalog-add-image-browse");
        await waitFor("$('#catalog-add-image-browser [title=empty]').length");
        await click("#catalog-add-image-browser [title=empty]");
        await waitFor("$('#catalog-add-image-browser').text().includes('This directory is empty.')");
        await click("#catalog-add-image-browser [data-file-up]");
        await waitFor("$('#catalog-add-image-browser [title=unavailable]').length");
        await click("#catalog-add-image-browser [title=unavailable]");
        await waitFor("$('#catalog-add-image-browser .text-danger').text().includes('Directory unavailable')");
        await evaluate("$('#catalog-add-image-path').val('manual.raw').trigger('input')");
        await check("manual paths still work when directory browsing fails", "!$('#catalog-add-image-submit').prop('disabled')");
        await evaluate("$('#catalog-add-image-datastore').trigger('change')");
        await check("changing the datastore clears the old path and browser", `
            !$('#catalog-add-image-path').val() && $('#catalog-add-image-browser').hasClass('d-none')`);
        await evaluate("$('#catalog-add-image-node').val('node-a').trigger('change')");
        await waitFor("$('#catalog-add-image-datastore').val() === 'datastore@01'");
        await click("#catalog-add-image-browse");
        await waitFor("$('#catalog-add-image-browser [data-file-type=dir]').length");
        await click("#catalog-add-image-browser [data-file-type=dir]");
        await waitFor("$('#catalog-add-image-browser [data-file-type=file]').length === 2");
        await click("#catalog-add-image-browser [data-file-up]");
        await waitFor("$('#catalog-add-image-browser [data-file-type=dir]').length");
        await click("#catalog-add-image-browser [data-file-type=dir]");
        await waitFor("$('#catalog-add-image-browser [data-file-type=file]').length === 2");
        await evaluate("$('#catalog-add-image-browser input').val('BASE').trigger('input')");
        await check("search filters the selected directory", "$('#catalog-add-image-browser [data-file-type=file]').length === 1");
        await click("#catalog-add-image-browser [data-file-type=file]");
        await check("nested selection closes the picker and enables registration", `
            $('#catalog-add-image-path').val() === 'images/base.qcow2' &&
            $('#catalog-add-image-browser').hasClass('d-none') && !$('#catalog-add-image-submit').prop('disabled')`);
        await evaluate(`$('#catalog-add-image-name').val('registered');
            $('#catalog-add-image-arch').val('x86_64');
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
    }

    if (process.argv.includes("--template-form")) {
        await evaluate("location.hash = '#/catalog?tab=templates'");
        await waitFor("$('#catalog-body').text().includes('ubuntu-24.04')");
        await checkTemplateForm();
        assert.equal(browserErrors, 0);
        break checks;
    }

    async function checkTemplateForm() {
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
        await waitFor("$('#catalog-add-template-networks option[value=virbr0]').length && !$('#catalog-add-template-modal').data('bs.modal')._isTransitioning");
        await check("only basics and network interfaces start expanded", `
            $('#catalog-add-template-modal .template-section').length === 4 &&
            $('#catalog-add-template-name, #catalog-add-template-networks select').filter(':visible').length === 2 &&
            !$('#catalog-add-template-modal details[open]').length &&
            $('[data-resource-summary]').text() === '2 vCPU · 2 GiB' &&
            $('[data-login-summary]').text().includes('root')`);
        await check("Add network has a transparent background", `
            $('#catalog-add-template-add-network').text().trim() === 'Add network' &&
            $('#catalog-add-template-add-network').css('background-color') === 'rgba(0, 0, 0, 0)'`);
        await check("nodes without a private network require a choice", `
            !$('#catalog-add-template-networks select').val() && $('#catalog-add-template-submit').is(':disabled')`);
        await evaluate("$('#catalog-add-template-networks select').val('virbr0').trigger('change')");
        await check("Add template dialog loads nodes, images and defaults", `
            $('#catalog-add-template-node').val() === 'node-a' &&
            $('#catalog-add-template-image option').map((i, el) => el.value).get().join(',') === 'ubuntu,rocky' &&
            $('#catalog-add-template-version').val() === 'v1' &&
            $('#catalog-add-template-user').val() === 'root' &&
            $('#template-console-password[type=password][autocomplete=new-password]').val() === '' &&
            $('#catalog-add-template-cpu').val() === '2' &&
            $('#catalog-add-template-mem').val() === '2' &&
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
        await waitFor("$('#catalog-add-template-networks option[value=virbr0]').length");
        await click("#catalog-add-template-add-network");
        await evaluate(`$('#catalog-add-template-name').val('tpl-new');
            $('#catalog-add-template-networks select').eq(0).val('virbr0').trigger('change');
            $('#catalog-add-template-networks select').eq(1).val('vr-10000').trigger('change')`);
        await click("[data-template-resources] summary");
        await click('[data-template-resources] [data-presets=disk] [data-gib="10"]');
        await evaluate("$('#catalog-add-template-mem').val('-1').trigger('input')");
        await click("[data-template-resources] summary");
        await click("#catalog-add-template-submit");
        await check("invalid memory reopens the resource section", `
            $('[data-template-resources]').prop('open') && $('#catalog-add-template-mem').is(':focus')`);
        await click('[data-template-resources] [data-presets=memory] [data-gib="2"]');
        await click("[data-template-resources] summary");
        await check("collapsed resources show the edited presets", `
            $('[data-resource-summary]').text() === '2 vCPU · 2 GiB · Min disk 10 GiB'`);
        await click("[data-template-login] summary");
        await evaluate("$('#catalog-add-template-os').val('linux').trigger('change')");
        await send("Emulation.setDeviceMetricsOverride", {width:320,height:640,deviceScaleFactor:1,mobile:false},sessionId);
        await check("expanded template settings scroll with actions in view on mobile", `(() => {
            const modal = $('#catalog-add-template-modal');
            const body = modal.find('.modal-body')[0];
            const footer = modal.find('.modal-footer')[0].getBoundingClientRect();
            return body.scrollHeight > body.clientHeight && body.scrollWidth <= body.clientWidth + 1 &&
                footer.bottom <= innerHeight && footer.right <= innerWidth;
        })()`);
        await send("Emulation.setDeviceMetricsOverride", {width:1440,height:1000,deviceScaleFactor:1,mobile:false},sessionId);
        await check("Add template accepts multiple network interfaces", `
            $('#catalog-add-template-networks [data-template-network-row]').length === 2 &&
            $('#catalog-add-template-networks [data-remove-template-network]').prop('disabled') === false`);
        await evaluate("$('#template-console-password').val(' temporary test ')");
        await click("[data-template-login] summary");
        await check("login summary shows only the OS and account", "$('[data-login-summary]').text() === 'Linux · root'");
        await click("#catalog-add-template-submit");
        await check("password validation reveals the login fields", "$('#template-console-password').is(':focus')");
        await check("a mismatched password keeps the dialog open",
            "$('#catalog-add-template-modal.show').text().includes('The passwords do not match.')");
        await evaluate("$('#template-console-confirm').val(' temporary test ')");
        await click("#catalog-add-template-submit");
        {
            const tally = await waitRequests((items) => items.some((item) => item.method === "POST" &&
                item.path === "/api/v1/nodes/node-a/proxy/api/v1/template"), "template create");
            const post = tally.find((item) => item.method === "POST" &&
                item.path === "/api/v1/nodes/node-a/proxy/api/v1/template");
            assert.deepEqual(JSON.parse(post.body), {
                name: "tpl-new", version: "v1", image: "ubuntu", osFamily: "linux", consolePassword: " temporary test ",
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
            !$('#catalog-add-template-modal details[open]').length &&
            $('[data-login-summary]').text() === 'Ubuntu · ubuntu' &&
            $('[data-resource-summary]').text() === '2 vCPU · 2 GiB · Min disk 10 GiB' &&
            $('#template-console-password').val() === '' && $('#template-console-confirm').val() === '' &&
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
        await click("[data-template-resources] summary");
        await evaluate("$('#catalog-add-template-cpu').val(6).trigger('input')");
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
    }

    async function checkTabbedToolbar(tabs, controls) {
        const positions = [];
        for (const width of [320, 375, 640, 760, 1200, 1280, 1440]) {
            await send("Emulation.setDeviceMetricsOverride",
                {width, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
            await check(controls + " align right at " + width + "px", `(() => {
                const nav = document.querySelector('${tabs}');
                const tabs = nav.getBoundingClientRect();
                const edge = nav.closest('.card-body').querySelector('.card-body-tbl').getBoundingClientRect().right;
                const toolbar = nav.closest('.card-body-hdl').querySelector('.list-toolbar-right');
                const gap = parseFloat(getComputedStyle(toolbar).columnGap);
                const boxes = Array.from(document.querySelectorAll('${controls}'), el => el.getBoundingClientRect());
                // The Git action precedes search on a single line and joins Create on mobile.
                boxes.sort((a, b) => Math.abs(a.top - b.top) < 2 ? a.left - b.left : a.top - b.top);
                return boxes.length === ${controls.split(",").length} && boxes.every((box, i) => {
                    const next = boxes[i + 1];
                    const lastOnLine = !next || next.top >= box.bottom;
                    return box.width > 0 && box.left >= tabs.left - 1 && box.right <= innerWidth &&
                        (lastOnLine ? Math.abs(box.right - edge) < 3 : Math.abs(next.left - box.right - gap) < 1) &&
                        (box.top >= tabs.bottom + 10 ||
                            (box.left >= tabs.right && box.top < tabs.bottom && box.bottom > tabs.top));
                });
            })()`);
            if (tabs === "#environment-tabs") {
                positions.push(await evaluate(`(() => {
                    const nav = document.querySelector('#environment-tabs').getBoundingClientRect();
                    const rect = selector => document.querySelector(selector).getBoundingClientRect();
                    return [innerWidth, rect('#filter').left, rect('#filter').top - nav.top,
                        rect('#refresh').left, rect('#refresh').top - nav.top,
                        rect('#page-card .card-body-tbl').top - nav.top].map(Math.round);
                })()`));
            }
        }
        return positions;
    }

    async function checkGuestTemplateImages() {
        await checkTabbedToolbar("#catalog-tabs", "#catalog-filter, #catalog-refresh, #catalog-add-button");
        const start = requests.length;
        for (const image of ["rocky", "ubuntu"]) {
            await click("#catalog-add-button");
            await waitFor("$('#catalog-add-template-modal.show').length && $('#catalog-add-template-node').val() === 'node-a'");
            if (image === "ubuntu") {
                await evaluate("$('#catalog-add-template-node').val('node-b').trigger('change')");
                await waitFor("$('#catalog-add-template-image').text().includes('Add an image to this node first')");
                await check("guest cannot submit on a node without images",
                    "!$('#catalog-add-template-image').val() && $('#catalog-add-template-submit').prop('disabled')");
                await evaluate("$('#catalog-add-template-node').val('node-a').trigger('change')");
            }
            // node-a has no default private network. Select its test bridge explicitly.
            await waitFor("$('#catalog-add-template-networks option[value=virbr0]').length");
            await evaluate("$('#catalog-add-template-networks select').val('virbr0').trigger('change')");
            await waitFor("$('#catalog-add-template-submit:enabled').length");
            await check("guest can select public and owned private images, excluding read-only shares", `
                $('#catalog-add-template-image option').map((_, el) => el.value).get().join(',') === 'ubuntu,rocky' &&
                $('#catalog-add-template-image').text().includes('aarch64')`);
            const name = "guest-tpl-" + image;
            await evaluate(`$('#catalog-add-template-name').val('${name}');
                $('#catalog-add-template-image').val('${image}').trigger('change')`);
            await click("#catalog-add-template-submit");
            await waitFor("!$('#catalog-add-template-modal').hasClass('show') && !$('.modal-backdrop').length");
            await waitFor(`${toastText}.includes('Template created')`);
            const post = requests.slice(start).find(item => item.role === "guest" && item.method === "POST" &&
                item.path === "/api/v1/nodes/node-a/proxy/api/v1/template" && JSON.parse(item.body).name === name);
            assert.ok(post, "guest submitted " + name + " to node-a");
            assert.equal(JSON.parse(post.body).image, image);
            console.log("PASS guest creates a template from " + image);
        }
        assert.ok(!requests.slice(start).some(item => item.method === "GET" &&
            item.path.split("?")[0].endsWith("/proxy/api/v1/image")), "guest must not list unfiltered node images");
        await waitFor(`$('#catalog-body tr[data-name="ubuntu-24.10"]').length`);
    }

    if (catalogNodes) {
        templateVariants = true;
        await evaluate("location.hash = '#/catalog?tab=templates'");
        await waitFor("$('#catalog-body .catalog-group').length === 2");
        await check("templates group by logical network while preserving raw bridges, specs and access", `
            $('#catalog-body .catalog-group:first').text().includes('All nodes (11)') &&
            $('#catalog-body .catalog-group:last').text().includes('2 nodes') &&
            ['raw', 'memory', 'access', 'network'].every(name => $('#catalog-body tr[data-name=' + name + ']').length === 2) &&
            $('#catalog-body .catalog-group .js-select:enabled').length === 2 &&
            !$('#catalog-body .catalog-group [data-action]').length &&
            $('#catalog-pager-info').text() === '1–10 / 10'`);
        await click("#catalog-body .catalog-group .js-select");
        await check("a collapsed template selects all its copies", `
            $('#catalog-batch-count').text() === '11 selected' &&
            $('#catalog-select-all').prop('indeterminate') && !$('#catalog-body .catalog-copy').length`);
        await click("#catalog-batch-buttons [data-batch-action=delete]");
        await waitFor("$('#catalog-remove-modal.show').length && !$('#catalog-remove-modal').data('bs.modal')._isTransitioning");
        await check("a protected copy in a collapsed group still requires confirmation", `
            $('#catalog-remove-name').text().startsWith('11 × ubuntu') &&
            $('#catalog-remove-force-group:visible').length && $('#catalog-remove-submit').prop('disabled')`);
        await click("#catalog-remove-cancel");
        await waitFor("!$('#catalog-remove-modal:visible').length");
        await click("#catalog-body [data-catalog-expand='0']");
        await check("expanding a checked group restores every checkbox",
            "$('#catalog-body .catalog-copy .js-select:checked').length === 11");
        await click("#catalog-body .catalog-copy[data-node=node-11] .js-catalog-detail");
        await waitFor("$('#catalog-detail-modal.show').length && !$('#catalog-detail-modal').data('bs.modal')._isTransitioning");
        await check("template details keep the selected node's bridge", `
            $('#catalog-detail-body').text().includes('node-11') &&
            $('#catalog-detail-body').text().includes('private · virbr10')`);
        await click("#catalog-detail-close");
        await waitFor("!$('#catalog-detail-modal:visible').length");
        templateVariants = false;
        await evaluate("location.hash = '#/catalog?tab=images'");
        await waitFor("$('#catalog-body .catalog-group:last').text().includes('image-v1')");
        await check("matching images collapse before pagination and different digests stay separate", `
            $('#catalog-body .catalog-group').length === 2 &&
            $('#catalog-body .catalog-group:first').text().includes('All nodes (11)') &&
            $('#catalog-body .catalog-group:last').text().includes('10 nodes') &&
            $('#catalog-body tr[data-name=different]').length === 8 &&
            $('#catalog-body .catalog-group').text().includes('Varies by node') &&
            $('#catalog-body .catalog-group .js-select:enabled').length === 2 &&
            !$('#catalog-body .catalog-group [data-action]').length &&
            $('#catalog-pager-info').text() === '1–10 / 13'`);
        await click("#catalog-body [data-catalog-expand]");
        await check("expanding restores all per-node controls", `
            $('#catalog-body .catalog-copy .js-select').length === 11 &&
            $('#catalog-body .catalog-copy[data-node=node-11] [data-action=delete]').length === 1`);
        await click("#catalog-body .catalog-copy[data-node=node-11] .js-select");
        await click("#catalog-body [data-catalog-expand]");
        await check("a collapsed partial group retains selection and both mixed states", `
            !$('#catalog-body .catalog-copy').length && $('#catalog-batch-count').text() === '1 selected' &&
            $('#catalog-body .catalog-group:first .js-select').prop('indeterminate') &&
            $('#catalog-select-all').prop('indeterminate')`);
        await click("#catalog-batch-buttons [data-batch-action=distribute]");
        await waitFor("$('#catalog-distribute-modal.show').length && !$('#catalog-distribute-modal').data('bs.modal')._isTransitioning");
        await check("the collapsed selection targets only the chosen image and node", `
            $('#catalog-distribute-item dd').toArray().map(el => el.textContent).join(',') === 'everywhere,node-11'`);
        await click("#catalog-distribute-close");
        await waitFor("!$('#catalog-distribute-modal:visible').length");
        await click("#catalog-body [data-catalog-expand]");
        await check("reopening restores only the chosen node", `
            $('#catalog-body .catalog-copy .js-select:checked').length === 1 &&
            $('#catalog-body .catalog-copy[data-node=node-11] .js-select').prop('checked')`);
        await click("#catalog-select-all");
        await check("select all includes collapsed groups once and skips other pages", `
            $('#catalog-batch-count').text() === '29 selected' &&
            $('#catalog-select-all').prop('checked') && !$('#catalog-body .js-select:not(:checked)').length`);
        await click("#catalog-body .catalog-group .js-select");
        await check("unchecking a group clears just its copies", `
            $('#catalog-batch-count').text() === '18 selected' &&
            !$('#catalog-body .catalog-copy .js-select:checked').length && $('#catalog-select-all').prop('indeterminate')`);
        await click("#catalog-batch-clear");
        await check("clear resets all states", `
            !$('#catalog-body :checked, #catalog-batch-bar:visible').length &&
            !$('#catalog-select-all').prop('indeterminate')`);
        await click("#catalog-body .catalog-group .js-select");
        await evaluate("$('#catalog-filter').val('node-11').trigger('input')");
        await check("node search returns just the matching copies", `
            $('#catalog-body tr').length === 2 && $('#catalog-body [data-node=node-11]').length >= 2 &&
            !$('#catalog-body .catalog-group, #catalog-batch-bar:visible, #catalog-body :checked').length`);
        partialCatalog = true;
        await evaluate("$('#catalog-filter').val('everywhere').trigger('input')");
        await click("#catalog-refresh");
        await waitFor("$('#catalog-body tr[data-name=everywhere]').length === 10");
        await check("partial catalogs never claim all nodes", "!$('#catalog-body .catalog-group').length");
        partialCatalog = false;
        await evaluate("location.hash = '#/catalog?tab=secrets'");
        await waitFor("$('#catalog-body .catalog-group').length === 2");
        await click("#catalog-body [data-catalog-expand='0']");
        await click("#catalog-body [data-catalog-expand='1']");
        await click("#catalog-body [data-catalog-expand='0']");
        await check("key groups expand independently", "$('#catalog-body .catalog-copy').length === 11");
        await click("#catalog-select-all");
        await click("#catalog-body [data-catalog-expand='1']");
        await check("key groups stay selected after collapse", `
            $('#catalog-body .catalog-group .js-select:checked').length === 2 &&
            $('#catalog-select-all').prop('checked') && $('#catalog-batch-count').text() === '30 selected'`);
        await click("#catalog-select-all");
        await check("header deselects collapsed keys", "!$('#catalog-body :checked, #catalog-batch-bar:visible').length");

        await evaluate("location.hash = '#/environments'");
        await waitFor("$('#create:visible').length && $('#create-env-name').length");
        await click("#create");
        await waitFor("$('#create-env-secret option[value=limited]').length && $('#create-env-template option').length === 4");
        await check("create uses node counts and omits long lists", `
            $('#create-env-secret option[value=limited]').text() === 'limited · 10 nodes' &&
            $('#create-env-template option[value=ubuntu]').text() === 'ubuntu · x86_64 · All nodes' &&
            $('#create-env-template option[value="image:image-v1"]').text().endsWith('10 nodes')`);
        await click("#create-env-add-member");
        await check("extra members have their own node disclosure",
            "$('#create-env-members .env-resource-nodes summary').length === 1");
        await waitFor("$('#create-modal').hasClass('show') && !$('#create-modal').data('bs.modal')._isTransitioning");
        await evaluate("$('#create-modal').modal('hide')");
        await waitFor("!$('.modal-backdrop').length");
        await evaluate("location.hash = '#/environments/shared'");
        await waitFor("$('#env-actions [data-action=deploy]').length");
        await click("#env-actions [data-action=deploy]");
        await waitFor("$('#deploy-project-key option[value=limited]').length && $('#deploy-template-0 option').length === 4");
        await check("deploy updates the default without duplicating it", `
            $('#deploy-template-0 option:selected').text() === 'ubuntu · x86_64 · All nodes' &&
            $('#deploy-auto-key option[value=ci-key]').text() === 'ci-key · All nodes' &&
            $('#deployment-keys [data-saved-ssh-key] option:selected').text() === 'login-key · All nodes'`);
        await evaluate(`$('#deploy-template-0').val('image:image-v1').trigger('change');
            $('#deploy-project-key').val('limited').trigger('change');
            $('#deploy-node-0').val('node-11').trigger('change')`);
        await check("image and key warn for the absent node", `
            ['#deploy-template-0','#deploy-project-key'].every(s =>
                $(s).next().find('.text-warning').text().includes('node-11'))`);
        await evaluate("$('#deploy-node-0').val('node-10').trigger('change')");
        await click("#deploy-template-0 + .env-resource-nodes summary");
        await check("switching nodes updates status and exposes the full sorted list", `
            $('#deploy-template-0').next().find('.text-success').length === 1 &&
            $('#deploy-template-0').next().find('details[open] div').text() === '${catalogNodes.slice(0, 10).join(", ")}'`);
        await click("[data-deploy-auto]");
        await check("automatic placement clears node-specific messages",
            "!$('.env-resource-nodes .text-success,.env-resource-nodes .text-warning').length");
        await click("[data-deploy-tab=guest]");
        await evaluate(`$('#deployment-keys [data-saved-ssh-key]').val('team · 3 nodes · SHA256:west').trigger('change')`);
        await click("#deployment-keys [data-add-saved-key]");
        await check("same-name SSH keys keep separate identities and origins", `
            $('#deploy-ssh-keys').val().endsWith('ssh-ed25519 AAAAWEST') &&
            $('#deployment-keys .env-resource-nodes details div').text() === 'node-4, node-5, node-6'`);
        await send("Page.navigate", {url: guestUrl.replace("#/guests", "#/catalog?tab=templates")}, sessionId);
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#catalog-body .catalog-group').length");
        await check("read-only groups cannot be selected", `
            $('#catalog-body .catalog-group .js-select:disabled').length === 1 &&
            $('#catalog-select-all').prop('disabled') && !$('#catalog-batch-bar:visible').length`);
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--shared-keys")) {
        await send("Page.navigate", {url: guestUrl.replace("#/guests", "#/catalog?tab=secrets")}, sessionId);
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#catalog-body tr[data-name=ci-key]').length === 2");
        await check("shared keys have no private download or management actions",
            "!$('#catalog-body tr[data-name=ci-key] [data-private-key-download], #catalog-body tr[data-name=ci-key] [data-action]').length");
        await click("#catalog-body tr[data-name=ci-key]:first-child .js-catalog-detail");
        await waitFor("$('#catalog-detail-modal.show').length");
        await check("the recipient cannot download a private key from details",
            "!$('#catalog-detail-modal [data-private-key-download]').length");
        await click("#catalog-detail-close");
        await waitFor("!$('#catalog-detail-modal:visible').length");
        await evaluate("location.hash = '#/environments'");
        await waitFor("$('#create:visible').length && $('#create-env-name').length");
        await click("#create");
        await waitFor("$('#create-modal.show #create-env-secret option[value=ci-key]').length");
        await check("both repository selectors list the shared deploy key on both nodes", `
            $('#create-env-secret, #create-env-auto-secret').find('option[value=ci-key]').toArray()
                .filter(o => o.text === 'ci-key · node-a, node-b').length === 2`);
        await check("one saved login key lists both nodes", `
            $('#create-modal [data-saved-ssh-key] option').length === 1 &&
            $('#create-modal [data-saved-ssh-key]').val() === 'login-key · node-a, node-b'`);
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--diagnostic-tabs")) {
        const checkActive = async (label, selector) => {
            for (const theme of ["dark", "light"]) {
                await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
                await check(label + " has a deep blue underline in " + theme, `(() => {
                    const active = document.querySelector('${selector}');
                    const tabs = active.closest('.diag-tabs');
                    const style = getComputedStyle(active);
                    const expected = document.createElement('span');
                    expected.style.color = 'var(${theme === "light" ? "--ps-link" : "--ps-primary"})';
                    tabs.append(expected);
                    const blue = getComputedStyle(expected).color;
                    expected.remove();
                    return active.classList.contains('active') && style.borderBottomWidth === '2px' &&
                        style.borderBottomColor === blue && tabs.querySelectorAll('.active').length === 1 &&
                        Array.from(tabs.querySelectorAll('.diag-tab:not(.active)')).every(tab =>
                            getComputedStyle(tab).borderBottomColor === 'rgba(0, 0, 0, 0)');
                })()`);
            }
        };
        await evaluate("location.hash = '#/deployments/other/run-c'");
        await waitFor("$('#deployment-instances [data-member-log=env-1-b]').length");
        await click("#deployment-instances [data-member-log=env-1-b]");
        await waitFor("$('#envLogModal.show [data-log-output]').text().includes('cloud-init')");
        await checkActive("Console log", "#envLogModal [data-member-view=console]");
        await click("#envLogModal [data-member-view=bootstrap]");
        await checkActive("Bootstrap log", "#envLogModal [data-member-view=bootstrap]");
        await click("#envLogModal [data-member-view=ai-report]");
        await checkActive("AI report", "#envLogModal [data-member-view=ai-report]");
        await click("#envLogModal [data-diag-close]");
        await waitFor("!$('#envLogModal').length");
        await evaluate("location.hash = '#/guests/node-a/g-1'");
        await waitFor("$('#guest-actions [data-action=diagnostics]').length");
        await click("#guest-actions [data-action=diagnostics]");
        await waitFor("$('#guest-diagnostics-modal.show [data-diag-tab=verdict].active').length");
        await checkActive("Diagnostics verdict", "#guest-diagnostics-modal [data-diag-tab=verdict]");
        await click("#guest-diagnostics-modal [data-diag-tab=logs]");
        await checkActive("Diagnostics logs", "#guest-diagnostics-modal [data-diag-tab=logs]");
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--environment-overviews")) {
        await evaluate("location.hash = '#/environments/shared'");
        await waitFor("$('#env-parameters [data-summary-size]:first').text().includes('2 vCPU')");
        await check("parameters preview the inherited disk, explicit opt-out, template and repository", `
            $('#env-parameters .detail-summary-row').eq(0).text().includes('8 GiB') &&
            $('#env-parameters .detail-summary-row').eq(1).text().includes('None') &&
            ['ubuntu-24.04','git@example.org:app.git','app-net','10.16.0.0/24'].every(x => $('#env-parameters').text().includes(x)) &&
            !$('#env-parameters').text().includes('Deployments')`);
        for (const tab of ['instances', 'networks', 'project']) {
            await click('[data-detail-tab=env-' + tab + '-tab]');
            await waitFor(`$('#env-${tab}-pane.active:visible').length && $('#env-${tab}-tab:focus').length`);
            await click('#env-overview-tab');
        }
        await evaluate("location.hash = '#/deployments/other/run-c'");
        await waitFor("$('#deployment-status .detail-summary-row').length");
        await check("the deployment overview shows actual placement, state, networks and expiry", `
            $('#deployment-status .detail-summary-row .res-state').length === 2 &&
            ['db-1', 'db-2', 'node-a', 'node-b', '10.77.0.3', 'k8s-net', '10.77.0.0/24'].every(x =>
                $('#deployment-status .detail-summary-grid').text().includes(x)) &&
            $('#deployment-status [data-expiry=soon]').length === 1`);
        await click('#deployment-status [data-detail-tab=env-instances-tab]');
        await evaluate("$('#deployment-search').val('db-2').trigger('input')");
        await click('#env-overview-tab');
        await click('#deployment-status [data-detail-tab=env-instances-tab]');
        await check("returning from the overview preserves search", "$('#deployment-search').val() === 'db-2'");
        environments[0].members.push(...Array.from({length: 4}, (_, i) => ({
            name: 'member-' + i, instance: 'g-' + (i + 10), instanceName:'long'.repeat(40), node:'node-a', state:'ready'
        })));
        await click('#env-overview-tab');
        await click('#refresh');
        await waitFor("$('#deployment-status .detail-summary-more:visible').length");
        await send("Emulation.setDeviceMetricsOverride", {width:375, height:800, deviceScaleFactor:1, mobile:false}, sessionId);
        await check("large deployments keep four preview rows and fit a narrow screen", `
            $('#deployment-status .detail-summary-group:first .detail-summary-row').length === 4 &&
            $('#deployment-status .detail-summary-row').toArray().every(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth)`);
        await click('.detail-summary-more');
        await check("view all opens all six instances", "$('#env-instances-pane.active #deployment-instances tbody tr').length === 6");
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--deployment-search")) {
        environments[0].taskId = "ct-env-1";
        await evaluate("location.hash = '#/deployments/other/run-c'");
        await waitFor("$('#env-task-state').text() === 'Completed · done (100%)'");
        await check("overview is the default deployment tab", `
            $('#deployment-status:visible').length === 1 && !$('#deployment-instances:visible').length`);
        await click("#env-instances-tab");
        await check("instance search sits between the tabs and the table", `
            $('#env-instances-pane.active #deployment-search:visible').length === 1 &&
            $('#env-detail-tabs')[0].getBoundingClientRect().bottom <= $('#deployment-search')[0].getBoundingClientRect().top &&
            $('#deployment-search')[0].getBoundingClientRect().bottom <= $('#deployment-instances table')[0].getBoundingClientRect().top`);
        const search = text => evaluate(`$('#deployment-search').val(${JSON.stringify(text)}).trigger('input')`);
        for (const term of ["DB-2", "node-b", "10.77.0.3", "running", "g-4"]) {
            await search(term);
            await check("filter instances by " + term, `
                $('#deployment-instances tbody tr:visible').length === 1 &&
                $('#deployment-instances tbody tr:visible a').text() === 'db-2'`);
        }
        await click("[data-log-all]");
        await check("select all targets only visible search results", `
            $('[data-log-select]:checked').length === 1 && $('[data-log-select]:checked').is(':visible')`);
        await click("#refresh");
        await waitFor("$('#deployment-search').val() === 'g-4' && $('[data-log-select]:checked').length === 1");
        await search("db-1");
        await check("filtering out a selected guest clears it", `
            !$('[data-log-select]:checked, [data-log-batch]:visible').length`);
        await send("Emulation.setDeviceMetricsOverride", {width:375, height:800, deviceScaleFactor:1, mobile:false}, sessionId);
        await search("nothing-matches");
        await evaluate("$('#deployment-instances').scrollLeft(1000)");
        await check("no matches remains visible in a scrolled table and disables select all", `(() => {
            const table = $('#deployment-instances')[0];
            const bounds = table.getBoundingClientRect();
            const message = $('[data-member-empty] [role=status]')[0];
            const rect = message.getBoundingClientRect();
            return table.scrollLeft > 0 && rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right &&
                message.textContent === 'No matching instances' && $('[data-log-all]').prop('disabled');
        })()`);
        await click("[data-clear-search]");
        await check("clearing search restores all instances and focuses the search box", `
            $('#deployment-search').is(':focus') && !$('#deployment-search').val() && !$('[data-member-empty]:visible').length &&
            $('#deployment-instances tbody tr:visible').length === 2 && $('[data-log-all]').is(':enabled')`);
        await send("Emulation.setDeviceMetricsOverride", {width:1440, height:1000, deviceScaleFactor:1, mobile:false}, sessionId);
        await waitFor("$('#env-task-state').text().includes('100%')");
        await search("db-2");
        await click("[data-log-all]");
        const openTask = async (trigger, hash) => {
            await click(trigger);
            await waitFor("$('#catalog-detail-modal.show #catalog-detail-body').text().includes('ct-env-1')");
            await check("the manager task opens in place on " + hash, `
                location.hash === ${JSON.stringify(hash)} && !$('#catalog-filter').length &&
                $('#catalog-detail-body').text().includes('PolarStar') &&
                $('#catalog-detail-body [role=progressbar]').attr('aria-valuenow') === '100'`);
            await click("#catalog-detail-close");
            await waitFor("!$('#catalog-detail-modal, .modal-backdrop').length");
            assert.equal(await evaluate("location.hash"), hash);
        };
        await click("#env-overview-tab");
        await openTask("#env-task-state", "#/deployments/other/run-c");
        await check("closing the dialog keeps the filter, selection and focus", `
            $('#deployment-search').val() === 'db-2' && $('[data-log-select]:checked').length === 1 &&
            document.activeElement === $('[data-deployment-task]')[0]`);
        await evaluate("location.hash = '#/deployments'");
        await waitFor("$('#table-body [data-deployment-task]').length === 3");
        await openTask("#table-body [data-deployment-task]", "#/deployments");
        await evaluate("location.hash = '#/environments/shared'");
        await waitFor("$('#env-parameters').length");
        await check("parameters omit deployment tasks", "!$('[data-deployment-task]').length");
        await send("Page.navigate", {url: new URL("/guest/#/deployments/other/run-c", url).href}, sessionId);
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#env-task-state').text().includes('100%')");
        await openTask("#env-task-state", "#/deployments/other/run-c");
        await evaluate("location.hash = '#/deployments/shared/run-a'");
        await waitFor("$('#env-title').text() === 'run-a' && $('#env-task-state').length");
        await check("guest cannot open another owner's task", "!$('[data-deployment-task]').length");
        await click("#env-instances-tab");
        environments[0].members = [];
        await click("#refresh");
        await waitFor("$('[data-member-empty]:visible').length && !$('#deployment-instances tbody tr').length");
        await check("an empty deployment has its own message and no irrelevant actions", `
            $('[data-member-empty] [role=status]').text() === 'This deployment has no instances yet.' &&
            !$('[data-clear-search]:visible, [data-log-all], [data-log-batch]').length`);
        await search("db");
        await check("a search in an empty deployment explains that there are no instances", `
            $('[data-member-empty] [role=status]').text() === 'This deployment has no instances yet.' &&
            $('[data-clear-search]').is(':visible')`);
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--deployment-power")) {
        environments[0].state = "running";
        environments[0].members.forEach(m => m.state = "running");
        await evaluate("location.hash = '#/deployments'");
        await waitFor("$('#table-body [data-name=run-a] [data-state=running]').length");
        environments[0].state = "shutoff";
        environments[0].members.forEach(m => m.state = "shutoff");
        await waitFor("$('#table-body [data-name=run-a] [data-state=shutoff]').length");
        console.log("PASS deployment list follows VM shutdown without manual refresh");
        environments[0].members.push({name:"gone", instance:"g-7", state:"deleted"});
        const power = () => requests.filter(r => r.path.endsWith("/run-c/power") && r.method === "POST");
        await evaluate("location.hash = '#/deployments/other/run-c'");
        await waitFor("$('[data-log-select]').length === 2");
        await click("#env-instances-tab");
        await click("[data-log-select]");
        await check("all three power actions appear alongside log download above the table", `
            $('.deployment-toolbar:has([data-log-batch]:visible) + #deployment-instances').length === 1 &&
            $('[data-member-power]:visible:enabled').length === 3 && $('[data-download-logs]:enabled').length === 1`);
        await send("Emulation.setDeviceMetricsOverride", {width:1024, height:800, deviceScaleFactor:1, mobile:false}, sessionId);
        await check("instance search is right-aligned beside the batch buttons", `(() => {
            const search = document.querySelector('#deployment-search').getBoundingClientRect();
            const toolbar = document.querySelector('.deployment-toolbar').getBoundingClientRect();
            return Math.abs(toolbar.right - search.right) < 2 &&
                [...document.querySelectorAll('[data-member-power], [data-download-logs]')].every(button => {
                    const rect = button.getBoundingClientRect();
                    return rect.right < search.left && Math.abs(rect.top + rect.height/2 - search.top - search.height/2) < 2;
                });
        })()`);
        await send("Emulation.setDeviceMetricsOverride", {width:1440, height:1000, deviceScaleFactor:1, mobile:false}, sessionId);
        const choose = async action => {
            await click('[data-member-power="' + action + '"]');
            await waitFor("$('#confirm-modal.show').length && !$('#confirm-modal').data('bs.modal')._isTransitioning");
        };
        await choose("reboot");
        await check("confirmation identifies only the selected instance and node", `
            $('#confirm-modal').text().includes('db-1 (node-a)') && !$('#confirm-modal').text().includes('db-2')`);
        await click("#confirm-modal [name=cancel-btn]");
        await waitFor("!$('.modal-backdrop').length");
        assert.equal(power().length, 0);
        const targets = [{node:"node-a",instance:"g-1"},{node:"node-b",instance:"g-4"}];
        for (const action of ["start","shutdown","reboot"]) {
            if (action === "shutdown") await click("[data-log-all]");
            await choose(action);
            await click("#confirm-modal [name=finish-btn]");
            await check("selection locks while " + action + " runs", `
                !$('[data-log-select]:enabled, [data-member-power]:enabled, [data-download-logs]:enabled').length`);
            await waitFor("!$('.modal-backdrop').length && $('[data-log-summary]').text().includes('submitted')");
            assert.deepEqual(JSON.parse(power().at(-1).body), {action, targets:action === "start" ? targets.slice(0,1) : targets});
            if (action === "shutdown") await check("partial failure results match node and UUID", `
                $('[data-power-result]').eq(0).text().includes('Shutdown requested') &&
                $('[data-power-result]').eq(1).text().includes('busy') && $('[data-log-summary]').text().includes('1 failed')`);
        }
        assert.equal(power().length, 3);
        await check("skip results keep the original selection", `
            $('[data-log-summary]').text().includes('1 skipped') && $('[data-log-select]:checked').length === 2`);
        environments[0].state = "mixed";
        environments[0].members[0].state = "running";
        await waitFor("$('#env-state[data-state=mixed]').length");
        await check("power changes update member states while keeping the tab and selection", `
            $('#deployment-instances:visible [data-state=running]').length === 1 &&
            $('#deployment-instances [data-state=shutoff]').length === 1 && $('[data-log-select]:checked').length === 2`);
        environments[0].expiresAt = new Date(Date.now() - 60000).toISOString();
        await click("#refresh");
        await waitFor("$('[data-member-power=shutdown]:enabled').length");
        await check("expired deployments retain shutdown and download only", `
            $('[data-member-power]:disabled').length === 2 && $('[data-download-logs]').is(':enabled')`);
        await send("Page.navigate", {url:new URL("/reader#/deployments/shared/run-a",url).href},sessionId);
        await waitFor("$('#env-title').text() === 'run-a' && $('[data-log-select]').length");
        await click("#env-instances-tab");
        await click("[data-log-select]");
        await check("read-only users may download logs without power controls", `
            !$('[data-member-power]').length && $('[data-download-logs]').is(':visible')`);
        assert.equal(browserErrors,0);
        break checks;
    }
    if (process.argv.includes("--deployment-logs")) {
        environments[0].project.auto = {url: "https://example.org/automation.git", ref: "qa", dir: "ops"};
        environments[0].members.push({name:"gone", instance:"g-7", state:"deleted"});
        await evaluate("location.hash = '#/deployments/other/run-c'");
        await waitFor("$('#deployment-instances [data-member-log]').length === 2");
        await click("#env-project-tab");
        await check("the project tab combines deployment and automation fields with the inherited key", `
            $('#env-project:visible').length === 1 &&
            $('#env-project dl').length === 2 && $('#env-project h4').text() === 'Automation repository' &&
            $('#env-project dl:first').text().includes('/srv/app') &&
            ['https://example.org/automation.git','qa','ops','ci-key'].every(s => $('#env-project dl:last').text().includes(s)) &&
            !$('#env-body > .card > .card-header:contains("Automation repository")').length`);
        await click("#env-instances-tab");
        await check("only accessible instances can be selected and the batch bar starts hidden", `
            $('[data-log-select]').length === 2 && !$('#deployment-instances tr:last input').length &&
            !$('[data-log-batch]').is(':visible') && $('[data-download-logs]').is(':disabled')`);
        await click("[data-log-select]");
        await check("selection reveals actions between the heading and the scrolling instance table", `
            $('.deployment-toolbar:has([data-log-batch]:visible) + #deployment-instances').length === 1 &&
            $('[data-log-batch] [data-log-count]').text() === '1 selected' &&
            $('[data-download-logs]')[0].getBoundingClientRect().bottom <=
                $('#deployment-instances')[0].getBoundingClientRect().top &&
            $('[data-log-all]').prop('indeterminate') && $('[data-download-logs]').is(':enabled')`);
        await click("[data-log-clear]");
        await check("clearing selection hides the bar and focuses the header checkbox", `
            !$('[data-log-batch]:visible, [data-log-select]:checked').length &&
            $('[data-log-all]:focus').length === 1 && !$('[data-log-all]').prop('indeterminate')`);
        await click("[data-log-select]");
        await click("#refresh");
        await waitFor("$('[data-log-select]:checked').length === 1");
        await click("[data-download-logs]");
        const archive = resolve(profile, "downloads", "run-c-logs.zip");
        const requests = await waitRequests(() => existsSync(archive), "single instance ZIP");
        const single = await readFile(archive);
        assert.ok(single.includes("1-db-1/bootstrap.log") && single.includes("1-db-1/console.log") &&
            !single.includes("db-2/") && !single.includes("ai-report.md") &&
            !requests.some(r => r.path.includes("/g-4/logs/") || r.path.includes("member=env-1-b")));
        console.log("PASS refresh keeps the selection and the ZIP excludes unselected instances");
        await rm(archive);
        await click("[data-log-all]");
        await check("select all skips deleted instances", `
            $('[data-log-select]:checked').length === 2 && $('[data-log-count]').text() === '2 selected'`);
        await click("[data-download-logs]");
        await waitRequests(() => existsSync(archive), "multiple instance ZIP");
        const zip = await readFile(archive);
        for (const entry of ["1-db-1/console.log", "1-db-1/bootstrap.log", "2-db-2/console.log",
            "2-db-2/bootstrap.log", "2-db-2/ai-report.md", "notes.txt"]) assert.ok(zip.includes(entry), entry);
        await check("partial results keep available logs and identify the ZIP notes", `
            $('[data-log-summary]').text().includes('notes.txt') && $('[data-download-logs]').is(':enabled')`);
        await send("Emulation.setDeviceMetricsOverride", {width:375, height:800, deviceScaleFactor:1, mobile:false}, sessionId);
        await evaluate("$('#deployment-instances').scrollLeft(1000)");
        await check("the action bar stays above the table on a narrow screen after scrolling", `
            $('#deployment-instances').scrollLeft() > 0 &&
            $('[data-log-batch]')[0].getBoundingClientRect().bottom <=
                $('#deployment-instances')[0].getBoundingClientRect().top &&
            $('#env-project, [data-log-batch], [data-log-clear], [data-download-logs], [data-log-summary]').toArray().every(el =>
                el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth)`);
        await rm(archive);
        await send("Network.enable", {}, sessionId);
        await send("Network.setBlockedURLs", {urls:["*/instance/*/logs/*", "*/deployments/run-c/log*"]}, sessionId);
        await click("[data-download-logs]");
        await waitFor("$('[data-log-summary]').text() === 'Download failed'");
        assert.ok(!existsSync(archive));
        await check("failed downloads preserve selections for retry", `
            $('[data-download-logs]').is(':enabled') && $('[data-log-select]:checked').length === 2`);
        await click("[data-log-all]");
        await check("unchecking all hides the action bar", `
            !$('[data-log-select]:checked, [data-log-batch]:visible').length && $('[data-download-logs]').is(':disabled')`);
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--dashboard-expiry")) {
        expiryWarnings = ["expired", "critical", "soon"].map((level,i) => ({
            level, owner:"admin", deployment:["run-a","run-b","run-c"][i], environment:i === 2 ? "other" : "shared",
            expiresAt:new Date(Date.now() + [-12, 26, 120][i] * 3600000).toISOString(),
        }));
        await evaluate("document.dispatchEvent(new Event('polarstar:stats'))");
        await waitFor("$('#polarstar-tabs [data-expiry-warning]:visible').text().trim() === '3'");
        await check("dashboard navigation warns while another section is open", `
            !$('#dashboard-body').length && $('#polarstar-tabs [data-expiry-warning] .bi-exclamation-triangle-fill:visible').length === 1`);
        await evaluate("location.hash = '#/dashboard'");
        await waitFor("$('#dashboard-expiry li').length === 3");
        await check("dashboard marks all expiry levels, times, owners and links", `
            $('[data-expiry-warning]:visible').length === 2 &&
            $('.page-head-title [data-expiry-warning]').text().trim() === '3' &&
            $('#dashboard-expiry li').map((_, row) => row.dataset.expiry).get().join(',') === 'expired,critical,soon' &&
            $('#dashboard-expiry li:first strong').text().trim() === 'Expired' &&
            $('#dashboard-expiry li[data-expiry=critical] strong').attr('title') === 'Expires within 2 days' &&
            $('#dashboard-expiry li:last time').attr('datetime') === '${expiryWarnings[2].expiresAt}' &&
            $('#dashboard-expiry li:last').text().includes('Owner admin') &&
            $('#dashboard-expiry li:last a').attr('href') === '#/deployments/other/run-c'`);
        await click('#polarstar-collapse');
        await check("collapsed navigation retains the warning count", `
            $('#polarstar-tabs [data-expiry-warning]:visible').text().trim() === '3'`);
        await click('#polarstar-collapse');
        await send("Emulation.setDeviceMetricsOverride", {width:375, height:812, deviceScaleFactor:1, mobile:false}, sessionId);
        await check("expiry warnings fit on mobile", `
            [...document.querySelectorAll('#dashboard-expiry li, #dashboard-expiry .dash-card-head, .page-head-title')]
                .every(el => el.scrollWidth <= el.clientWidth + 1)`);
        await send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
        await click("#dashboard-expiry li:last-child a");
        await waitFor("$('#env-actions [data-action=renew]').length");
        await click("#env-actions [data-action=renew]");
        await waitFor("$('#env-renew-days').is(':visible')");
        await evaluate("$('#env-renew-days').val('90'); $('#env-renew').trigger('submit')");
        await waitFor("$('#polarstar-tabs [data-expiry-warning]').text().trim() === '2'");
        await evaluate("location.hash = '#/dashboard'");
        await waitFor("$('#dashboard-expiry li').length === 2");
        await check("renewal updates both counts and removes only the renewed row", `
            $('#dashboard-expiry-title strong').text() === '2' && !$('#dashboard-expiry').text().includes('run-c')`);
        expiryWarnings = [];
        await click("#dashboard-refresh");
        await waitFor("!$('#dashboard-expiry').length");
        await check("the last warning clears both badges", `!$('[data-expiry-warning]:visible').length`);
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--dashboard-failures")) {
        const failed = {environment:"other", deployment:"run-c", node:"node-a", member:"env-1",
            uuid:"g-1", trigger:"scheduled", state:"failed", case:2, exit:0, runId:scheduleRunId,
            stage:"post-create", at:"2026-12-24T03:27:13Z"};
        bootstrapRuns.push({id:scheduleRunId, member:"env-1", uuid:"g-1", node:"node-a", state:"failed",
            trigger:"scheduled", case:2, exit:0, started:"2026-12-24T02:00:00Z", ended:failed.at,
            files:[{name:"bootstrap.log"},{name:"star-auto.log"}]});
        const retries = ["b", "c"].map((prefix, i) => ({...failed, trigger:"manual",
            runId:prefix.repeat(32), case:7+i, at:`2026-12-24T0${2-i}:27:13Z`}));
        automationFailures = [failed, ...retries, {...failed, at:"2026-12-24T00:27:13Z", node:"node-b", member:"env-1-b", uuid:"g-4", trigger:"automation",
            runId:undefined, state:"error", case:undefined, exit:9, stage:"clone"}];
        automationRunning = [{...failed, trigger:"manual", state:"running", runId:"sample", case:undefined, exit:undefined}];
        await evaluate("location.hash = '#/dashboard'");
        await waitFor("$('#dashboard-failures li').length === 3");
        await check("running retries and failures are counted separately from deployment power states", `
            $('[data-automation-state=failed] strong').text() === '4' &&
            $('[data-automation-state=running] strong').text() === '1' &&
            $('#dashboard-failures li:first').is('[data-state=running]') &&
            $('#dashboard-failures li:first .text-info').text() === 'Running' &&
            $('#dashboard-failures li:first [data-failure-log]').attr('href').endsWith('?run=sample') &&
            $('#dashboard-failures [data-trigger=scheduled]').text().includes('case rc=2') &&
            $('#dashboard-failures [data-trigger=automation]').text().includes('bootstrap rc=9') &&
            $('#dashboard-deployments [data-deployment-state=failed] strong').text() === '1'`);
        await check("manual and scheduled failures share one row linking only to the newest failure", `
            $('#dashboard-failures [data-state=failed]').length === 1 &&
            $('#dashboard-failures [data-state=failed] strong').text() === 'Failed ×3' &&
            $('#dashboard-failures [data-state=failed] time').attr('datetime') === '${failed.at}' &&
            $('#dashboard-failures [data-state=failed] [data-failure-log]').attr('href').endsWith('?run=${scheduleRunId}') &&
            $('#dashboard-failures [data-state=failed]').text().includes('${scheduleRunId.slice(0, 8)}')`);
        await send("Emulation.setDeviceMetricsOverride", {width:375, height:812, deviceScaleFactor:1, mobile:false}, sessionId);
        await check("failure details and log links fit a narrow screen", `
            [...document.querySelectorAll('#dashboard-failures li')].every(el => el.scrollWidth <= el.clientWidth + 1) &&
            $('#dashboard-failures-title')[0].scrollWidth <= $('#dashboard-failures .dash-card-head')[0].clientWidth &&
            $('#dashboard-failures [data-failure-log]:visible').length === 3`);
        await send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
        await click('#dashboard-failures [data-trigger=scheduled] [data-failure-log]');
        await waitFor("$('#bootstrapSchedule [data-log-output]').text().includes('boot <b>literal</b>')");
        await check("the link selects the failed run and its workspace",
            `$('#bootstrapSchedule [data-log-path]').text().includes('${scheduleRunId}')`);
        await evaluate("location.hash = '#/dashboard'");
        await waitFor("$('#dashboard-failures li').length === 3");
        await click('#dashboard-failures [data-trigger=automation] [data-failure-log]');
        await waitFor("$('#envLogModal [data-log-output]').text().includes('run-c / env-1-b')");
        await check("the link opens the correct member bootstrap log", "$('#envLogModal [data-member-view=bootstrap]').hasClass('active')");
        automationFailures = [{...failed, archive:"expired"}, ...retries,
            {...failed, uuid:"g-4", member:"env-1-b", archive:"failed", runId:"d".repeat(32)}];
        await evaluate("location.hash = '#/dashboard'");
        await waitFor("$('#dashboard-failures li').length === 3");
        await check("expired latest logs never fall back to an older failure", `
            $('#dashboard-failures [data-state=failed] strong:first').text() === 'Failed ×3' &&
            $('#dashboard-failures [data-state=failed]').text().includes('Logs expired') &&
            $('#dashboard-failures [data-state=failed]').text().includes('Archive failed') &&
            !$('#dashboard-failures [data-state=failed] [data-failure-log]').length`);
        await evaluate("location.hash = '#/deployments/other/run-c'");
        await waitFor("$('#env-actions [data-action=schedule]').length");
        automationFailures = [];
        automationRunning = [{...automationRunning[0], runId:scheduleRunId}];
        bootstrapRuns.splice(0, 1, {...bootstrapRuns[0],id:"sample"},
            {id:scheduleRunId, member:"env-1", uuid:"g-1", node:"node-a", state:"running", trigger:"manual", started:failed.at});
        await evaluate("location.hash = '#/dashboard'");
        await waitFor("$('#dashboard-failures li').length === 1");
        await check("automation remains visible with only a live run", `
            $('[data-automation-state=failed] strong').text() === '0' &&
            $('[data-automation-state=running] strong').text() === '1' &&
            !$('#dashboard-failures .text-danger').length`);
        await click('#dashboard-failures [data-state=running] [data-failure-log]');
        await waitFor("$('#bootstrapSchedule [data-log-status]').text().includes('Waiting for log output')");
        liveLog = "active automation output";
        await evaluate("$('#bootstrapSchedule [data-log-file]').val('star-auto.log').trigger('change')");
        await waitFor("$('#bootstrapSchedule [data-log-output]').text().includes('active automation output')");
        await check("the running row opens its live preview",
            `$('#bootstrapSchedule [data-log-path]').text().includes('${scheduleRunId}')`);
        automationRunning = [];
        await evaluate("location.hash = '#/dashboard'");
        await waitFor("$('#dashboard-deployments').length && !$('#dashboard-failures').length");
        environments[0].project.path = "/root/repo";
        bootstrapRuns.push(
            {...failed, id:"first", trigger:"deployment", started:failed.at, ended:failed.at},
            {...failed, id:"rerun", trigger:"retry", state:"running", started:failed.at, currentConsole:true},
            {...failed, id:"deployment", member:"env-1-b", node:"node-b", uuid:"g-4",
                trigger:"deployment", started:failed.at, ended:failed.at, currentConsole:true});
        await evaluate("location.hash = '#/schedule/other/run-c?history'");
        await waitFor("$('#bootstrapSchedule [data-select-run]').length === 5");
        await check("history distinguishes all four sources and only offers the latest console", `
            ['Deployment','Retry','Scheduled','Manual'].every(label => $('#bootstrapSchedule tbody').text().includes(label)) &&
            $('#bootstrapSchedule tr[title=first]').text().includes('Summary only') &&
            $('#bootstrapSchedule tr[title=first] [data-log-preview]').is(':disabled') &&
            !$('#bootstrapSchedule tr[title=rerun] [data-log-archive][href]').length &&
            !$('#bootstrapSchedule tbody').text().includes('undefined')`);
        await click('#bootstrapSchedule tr[title=deployment] [data-log-preview]');
        await waitFor("$('#bootstrapSchedule [data-log-output]').text() === 'boot <b>literal</b>'");
        await check("deployment shows its checkout in the schedule preview", `
            location.hash === '#/schedule/other/run-c?history' && !$('#envLogModal').length &&
            $('#bootstrapSchedule [data-log-view]').is(':visible') &&
            $('#scheduleLogTitle').text().includes('env-1-b · node-b') &&
            $('#bootstrapSchedule [data-log-file] option').length === 1 &&
            $('#bootstrapSchedule [data-log-file]').val() === 'bootstrap.log' &&
            $('#bootstrapSchedule [data-log-download]').attr('href').endsWith('/deployment/logs/bootstrap.log?download=1') &&
            $('#bootstrapSchedule [data-log-path]:visible').text() === '~/repo' &&
            !$('#bootstrapSchedule [data-log-output] b').length`);
        await waitFor("$('#bootstrapSchedule [data-log-ssh]:visible').length");
        await evaluate(`Object.defineProperty(navigator, "clipboard", {configurable:true, value:{
            writeText: async text => { window.copiedRunText = text; }
        }})`);
        await click("#bootstrapSchedule [data-log-path-copy]");
        assert.equal(await evaluate("window.copiedRunText"), "~/repo");
        await click("#bootstrapSchedule [data-log-ssh]");
        assert.equal(await evaluate("window.copiedRunText"), `ssh -t -p 2222 ubuntu@10.77.0.3 'cd -P ~/repo && exec "$SHELL" -i'`);
        await click('#bootstrapSchedule [data-log-back]');
        await check("deployment returns focus to Preview", "$('#bootstrapSchedule tr[title=deployment] [data-log-preview]').is(':focus')");
        await evaluate("$('#bootstrapSchedule [data-search]').val('retry').trigger('input')");
        await check("filter by trigger", `$('#schedule-pager-info').text() === '1–1 / 1'`);
        await click('#bootstrapSchedule tr[title=rerun] [data-log-preview]');
        await waitFor("$('#bootstrapSchedule [data-log-output]').text() === 'retry in progress'");
        await check("live retry shares the preview without offering archive files", `
            $('#bootstrapSchedule [data-log-file] option').length === 1 &&
            $('#bootstrapSchedule [data-log-path]:visible').text() === '~/repo' &&
            !$('#bootstrapSchedule [data-log-download]:visible').length`);
        await evaluate("$('#bootstrapSchedule [data-log-file]').trigger($.Event('keydown',{key:'Escape'}))");
        await waitFor("$('#bootstrapSchedule [data-search]:visible').val() === 'retry'");
        await evaluate("location.hash = '#/dashboard'");
        await waitFor("$('#dashboard-deployments').length");
        environments[0].project.path = "/srv/qa builds/app";
        await evaluate("location.hash = '#/schedule/other/run-c?history'");
        await waitFor("$('#bootstrapSchedule tr[title=deployment] [data-log-preview]').length");
        await click('#bootstrapSchedule tr[title=deployment] [data-log-preview]');
        await waitFor("$('#bootstrapSchedule [data-log-ssh]:visible').length");
        await click("#bootstrapSchedule [data-log-path-copy]");
        assert.equal(await evaluate("window.copiedRunText"), "/srv/qa builds/app");
        await click("#bootstrapSchedule [data-log-ssh]");
        assert.equal(await evaluate("window.copiedRunText"),
            String.raw`ssh -t -p 2222 ubuntu@10.77.0.3 'cd -P '\''/srv/qa builds/app'\'' && exec "$SHELL" -i'`);
        console.log("PASS custom deployment directory is preserved and quoted for SSH");
        assert.equal(browserErrors, 0);
        break checks;
    }
    if (process.argv.includes("--bootstrap-schedule")) {
        await evaluate("location.hash = '#/deployments/other/run-c'");
        await waitFor("$('#env-actions [data-action=schedule]').length");
        await check("one Schedule button follows Renew for the deployment", `
            $('#env-actions [data-action=renew] + [data-action=schedule]').length === 1 &&
            !$('#deployment-instances [data-schedule-member], #deployment-instances [data-action=schedule]').length &&
            $('[data-action=renew]')[0].offsetTop === $('[data-action=schedule]')[0].offsetTop`);
        await check("Deployed instances shows live and allocated IPs in the correct rows", `
            $('#deployment-instances tbody tr').map((_, row) => $(row).children('.res-code').text().trim()).get().join('|')
                === '192.168.236.141|10.77.0.3'`);
        await send("Emulation.setDeviceMetricsOverride", {width:390, height:844, deviceScaleFactor:1, mobile:false}, sessionId);
        await check("Schedule stays beside Renew on mobile", `
            $('#env-actions [data-action=schedule]')[0].offsetTop === $('#env-actions [data-action=renew]')[0].offsetTop &&
            $('#env-actions [data-action=schedule]')[0].getBoundingClientRect().right <= innerWidth`);
        await send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
        await click("#env-actions [data-action=schedule]");
        await waitFor("$('#bootstrapSchedule [data-next]').text().includes('No schedule')");
        const checkDeleteHidden = async action => {
            const state = await evaluate(`(() => {
                const dialog = document.querySelector('#scheduleDelete');
                return {open: dialog.open, visible: dialog.getClientRects().length > 0};
            })()`);
            assert.deepEqual(state, {open: false, visible: false}, "delete warning hidden " + action);
        };
        await checkDeleteHidden("when Schedule opens");
        await evaluate("$('#bootstrapSchedule [name=period]').val('monthly').trigger('change'); $('#bootstrapSchedule [name=day]').val(31)");
        await click("#bootstrapSchedule [type=submit]");
        await waitFor("$('#bootstrapSchedule [data-next]').text().includes('Next run')");
        await waitFor("$('#bootstrapSchedule [data-preview]').text().includes('Next three runs')");
        await checkDeleteHidden("with a saved schedule");
        assert.equal(bootstrapPlan.day,31);
        assert.equal(bootstrapPlan.period,"monthly");
        await check("deployment shortcut opens the schedule detail route", `
            location.hash === '#/schedule/other/run-c' && !$('.modal.show,.modal-backdrop').length &&
            $('#schedule-detail').attr('href') === '#/deployments/other/run-c'`);
        await click("#schedule-back");
        await waitFor("$('#table-body [data-schedule-detail]').length === 1");
        await check("Schedule lists plans before Project Deployments", `
            location.hash === '#/schedule' && $('#polarstar-tabs [data-tab=environments]').hasClass('active') &&
            $('#environment-tabs .is-active[data-tab=schedule] + [data-tab=deployments]').length === 1 &&
            $('#table-body [data-schedule-detail]').attr('href') === '#/schedule/other/run-c' &&
            $('#table-body').text().includes('Monthly') && !$('#bootstrapSchedule').length`);
        await click("#table-body [data-schedule-detail]");
        await waitFor("$('#bootstrapSchedule [name=period]').val() === 'monthly'");
        await check("clicking a schedule opens its settings and history on a separate page", `
            location.hash === '#/schedule/other/run-c' && $('#scheduleSettings:visible,#scheduleHistory:visible').length === 2 &&
            !$('#table-body,.modal.show,.modal-backdrop').length`);
        await evaluate("history.back()");
        await waitFor("$('#table-body [data-schedule-detail]').length === 1");
        await click("#schedule-create");
        await waitFor("$('#bootstrapSchedule [data-target]:enabled').length === 2");
        await waitFor("$('#bootstrapSchedule [data-preview]').text().includes('Next three runs')");
        const creatorHeight = await evaluate("$('#schedule-create-modal .modal-content').outerHeight()");
        await click("#bootstrapSchedule summary");
        await check("expanding the deployment picker keeps the creator height", `
            $('#schedule-create-modal .modal-content').outerHeight() === ${creatorHeight}`);
        await evaluate("$('#bootstrapSchedule [name=period]').val('monthly').trigger('change')");
        await waitFor("$('#bootstrapSchedule [data-preview]').text().includes('Next three runs')");
        await check("monthly settings and the preview keep the creator height", `
            $('#schedule-create-modal .modal-content').outerHeight() === ${creatorHeight}`);
        await send("Emulation.setDeviceMetricsOverride", {width:390, height:420, deviceScaleFactor:1, mobile:false}, sessionId);
        await check("the creator fits a short screen and scrolls to its actions", `(() => {
            const body = document.querySelector('#schedule-create-modal .modal-body');
            const frame = body.parentElement.getBoundingClientRect();
            body.scrollTop = body.scrollHeight;
            const save = body.querySelector('[type=submit]').getBoundingClientRect();
            return frame.top >= 0 && frame.bottom <= innerHeight && body.scrollTop > 0 &&
                save.top >= body.getBoundingClientRect().top && save.bottom <= frame.bottom;
        })()`);
        await send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
        await check("deployment picker explains unavailable choices and links to existing plans", `
            $('[data-target-picker]').prop('open') && $('[data-target]:disabled').length === 4 &&
            $('[data-targets]').text().includes('Custom post-create command') &&
            $('[data-targets]').text().includes('No project repository') &&
            $('[data-targets]').text().includes('Instances not ready') &&
            $('[data-targets] a').attr('href') === '#/schedule/other/run-c'`);
        await check("batch creation excludes configured and unavailable deployments", `
            location.hash === '#/schedule' && $('#schedule-create-modal.show').length === 1 &&
            $('#bootstrapSchedule [type=submit]').prop('disabled') &&
            $('#bootstrapSchedule [data-target]:enabled').map((_,el) => el.value).get().join(',') === 'run-d,run-e'`);
        await click("#bootstrapSchedule [data-target]:enabled");
        await click("#bootstrapSchedule [data-dismiss=modal]");
        await waitFor("!$('#schedule-create-modal,.modal-backdrop').length");
        await check("cancel keeps the list and restores focus", "$('#schedule-create').is(':focus') && $('#table-body .js-select').length === 1");
        noScheduleDeployments = true;
        await click("#schedule-create");
        await waitFor("$('#bootstrapSchedule [data-preview]').text().includes('Next three runs')");
        await check("an empty deployment list still offers schedule settings and a preview", `
            $('#bootstrapSchedule [name=period]').val() === 'daily' && $('#bootstrapSchedule [name=time]').val() === '02:00' &&
            $('#bootstrapSchedule [name=zone]').val() === 'Asia/Shanghai' &&
            $('[data-target-message] a').attr('href') === '#/deployments' && $('#bootstrapSchedule [type=submit]:disabled').length === 1`);
        await click("#bootstrapSchedule [data-dismiss=modal]");
        noScheduleDeployments = false;
        await click("#schedule-create");
        await waitFor("$('#bootstrapSchedule [data-target]:enabled').length === 2");
        await click("#bootstrapSchedule summary");
        await check("reopening the creator starts with no selection", "!$('[data-target]:checked').length");
        await click("#bootstrapSchedule [data-target]:enabled");
        await check("partial deployment selection", "$('[data-all-targets]').prop('indeterminate')");
        await click("#bootstrapSchedule [data-all-targets]");
        await check("select all updates the dropdown without checking disabled choices", `
            $('#scheduleChoice').text() === 'run-d, run-e' && !$('[data-target]:disabled:checked').length`);
        await evaluate("$('#bootstrapSchedule [name=period]').val('daily').trigger('change')");
        await click("#bootstrapSchedule [type=submit]");
        await waitFor("$('#table-body [data-schedule-detail]').length === 3 && !$('#schedule-create-modal,.modal-backdrop').length");
        await check("batch creation refreshes the schedule list", `
            location.hash === '#/schedule' && $('#table-body tr[data-name=run-d]').text().includes('Daily') &&
            $('#table-body tr[data-name=run-e]').text().includes('Daily')`);
        await click("#schedule-create");
        await waitFor("$('[data-target-picker]').prop('open') && $('[data-targets] a').length === 3");
        await evaluate("$('#bootstrapSchedule [name=period]').val('weekly').trigger('change')");
        await waitFor("$('#bootstrapSchedule [data-preview]').text().includes('Next three runs')");
        await check("when all targets are unavailable the calendar remains editable and cannot be saved", `
            $('#bootstrapSchedule [name=weekday]:visible').length === 1 && !$('#bootstrapSchedule [data-target]:enabled').length &&
            $('#bootstrapSchedule [type=submit]').prop('disabled') && $('[data-all-targets]').prop('disabled')`);
        await click("#bootstrapSchedule [data-dismiss=modal]");
        await click("#table-body tr[data-name=run-d] .js-select");
        await check("partial selection shows the schedule batch bar", `
            $('#on-all').prop('indeterminate') && $('#batch-bar:visible [data-batch-action=delete]:enabled').length === 1`);
        await click("#on-all");
        await check("all three schedules can be selected", "$('#table-body .js-select:checked').length === 3");
        await evaluate("$('#filter').val('run-e').trigger('input')");
        await check("filtering drops hidden schedule selections", "!$('#batch-bar:visible,.js-select:checked').length");
        await evaluate("$('#filter').val('').trigger('input')");
        await click("#table-body tr[data-name=run-e] [data-schedule-detail]");
        await waitFor("$('#scheduleSettings').length");
        await evaluate("location.hash = '#/schedule/other/run-c'");
        await waitFor("$('#bootstrapSchedule [name=period]').val() === 'monthly'");
        await new Promise(done => setTimeout(done, 400));
        await check("late requests cannot change the active schedule", `
            $('#bootstrapSchedule [name=period]').val() === 'monthly' && $('#scheduleTitle').text() === 'Schedule · run-c'`);
        await click("#schedule-detail");
        await waitFor("$('#env-actions [data-action=schedule]').length");
        await click("#env-actions [data-action=schedule]");
        await waitFor("$('#bootstrapSchedule [data-delete-plan]').is(':visible')");
        await checkDeleteHidden("when reopening an existing schedule");
        await click("#bootstrapSchedule [data-toggle-plan]");
        await waitFor("$('#bootstrapSchedule [data-next]').text().includes('Paused')");
        assert.equal(bootstrapPlan.enabled, false);
        await click("#bootstrapSchedule [data-toggle-plan]");
        await waitFor("$('#bootstrapSchedule [data-next]').text().includes('Next run')");
        assert.equal(bootstrapPlan.enabled, true);
        await click("#bootstrapSchedule [data-run-now]");
        await waitFor("$('#bootstrapSchedule tbody').text().includes('case rc=7')");
        await check("the deployment history names both instances", `
            $('#scheduleTitle').text() === 'Schedule · run-c' &&
            $('#bootstrapSchedule [data-refs]').text().includes('All instances · 2') &&
            $('#bootstrapSchedule tbody').text().includes('env-1-b · node-b') &&
            $('#bootstrapSchedule tbody').text().includes('env-1 · node-a')`);
        await check("manual test history retains versions, result and log downloads", `
            $('#bootstrapSchedule tbody').text().includes("12345678") &&
            $('#bootstrapSchedule tbody').text().includes("abcdef01") &&
            $('#bootstrapSchedule tbody [data-log-preview]:enabled').length === 1 &&
            $('#bootstrapSchedule tbody [data-log-archive][download]').first().attr('href') ===
                '/api/v1/cluster/bootstrap/runs/sample/logs/archive.zip'`);
        await check("settings and history use cards with the guest list toolbar and pager", `
            $('#bootstrapSchedule form').text().includes('separate directory') &&
            $('#bootstrapSchedule [data-schedule-body] > .card').length === 2 &&
            $('#bootstrapSchedule .card-body-hdl [data-run-now]').length === 1 &&
            $('#bootstrapSchedule .list-toolbar-right .list-filter [data-search]').length === 1 &&
            $('#bootstrapSchedule .list-toolbar-right [data-refresh]').length === 1 &&
            $('#bootstrapSchedule .card-body-tbl .table-striped').length === 1 &&
            $('#schedule-pager-info').text() === '1–2 / 2'`);
        await click("#bootstrapSchedule [data-log-preview]");
        await waitFor("$('#bootstrapSchedule [data-log-output]').text().includes('boot <b>literal</b>')");
        const logToolbarFits = `(() => {
            const header = document.querySelector('#bootstrapSchedule [data-log-toolbar]');
            const boxes = ['[data-log-back]', '[data-log-file]', '[data-log-download]']
                .map(selector => header.querySelector(selector).getBoundingClientRect());
            const center = box => box.top + box.height / 2;
            const minFileWidth = innerWidth >= 576 ? 180 : innerWidth >= 390 ? 160 : 110;
            return boxes[1].width >= minFileWidth &&
                Math.abs(header.getBoundingClientRect().right - boxes[2].right) < 2 &&
                header.scrollWidth <= header.clientWidth + 1 && boxes.every((box, i) =>
                box.width > 0 && Math.abs(center(box) - center(boxes[0])) < 2 &&
                (!i || boxes[i - 1].right <= box.left));
        })()`;
        await check("log selector and download align right of Run history", logToolbarFits);
        for (const width of [576, 390, 320]) {
            await send("Emulation.setDeviceMetricsOverride", {width, height:844, deviceScaleFactor:1, mobile:false}, sessionId);
            await check("log selector stays readable beside Run history at " + width, logToolbarFits);
        }
        await check("log preview keeps the detail navigation without schedule status", `
            $('#schedule-back').is(':visible') && $('#schedule-detail').is(':visible') &&
            !$('#bootstrapSchedule [data-next]').is(':visible')`);
        await send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
        await check("log preview escapes guest output and offers all three files", `
            !$('#bootstrapSchedule [data-log-output] b').length &&
            $('#bootstrapSchedule [data-log-file] option').length === 3 &&
            $('#bootstrapSchedule [data-log-download]').attr('href').endsWith('bootstrap.log?download=1')`);
        await evaluate("$('#bootstrapSchedule [data-log-file]').val('star-auto.log').trigger('change')");
        await waitFor("$('#bootstrapSchedule [data-log-output]').text().includes('case rc=7')");
        await check("large logs show a tail notice and link to the full file", `
            $('#bootstrapSchedule [data-log-status]').text().includes('last 256 KiB') &&
            $('#bootstrapSchedule [data-log-download]').attr('href').endsWith('star-auto.log?download=1')`);
        await evaluate("$('#bootstrapSchedule [data-log-file]').val('ai-report.md').trigger('change')");
        await waitFor("$('#bootstrapSchedule [data-log-output]').text().includes('Review')");
        await check("report preview switches the download and clears the tail notice", `
            !$('#bootstrapSchedule [data-log-status]').text() &&
            $('#bootstrapSchedule [data-log-download]').attr('href').endsWith('ai-report.md?download=1')`);
        await evaluate("$('#bootstrapSchedule [data-log-file]').trigger($.Event('keydown',{key:'Escape',which:27}))");
        await check("Escape returns to the same run in history", `
            $('#bootstrapSchedule [data-log-preview]:focus').length === 1 &&
            !$('#bootstrapSchedule [data-log-view]:visible, #bootstrapSchedule [data-log-actions]:visible').length`);
        await click("#bootstrapSchedule [data-log-preview]");
        await click("#bootstrapSchedule [data-log-back]");
        const second = bootstrapRuns[1];
        second.state = "running";
        delete second.files;
        await click("#bootstrapSchedule [data-refresh]");
        await waitFor("$('#bootstrapSchedule tbody [data-log-preview]:enabled').length === 2");
        await check("running rows allow preview without an archive", `
            !$('#bootstrapSchedule tr[title="${scheduleRunId}"] [data-log-archive][href]').length`);
        await check("only finished runs can be deleted", `
            $('#bootstrapSchedule tr[title="${scheduleRunId}"] [data-delete-run]:disabled').length === 1 &&
            $('#bootstrapSchedule tr[title=sample] [data-delete-run]:enabled').length === 1`);
        await click(`#bootstrapSchedule tr[title="${scheduleRunId}"] [data-log-preview]`);
        await waitFor("$('#bootstrapSchedule [data-log-status]').text().includes('Waiting for log output')");
        await waitFor("$('#bootstrapSchedule [data-log-ssh]:visible').length");
        await evaluate(`Object.defineProperty(navigator, "clipboard", {configurable:true, value:{
            writeText: async text => { window.copiedRunText = text; }
        }})`);
        await click("#bootstrapSchedule [data-log-ssh]");
        await check("legacy runs use the full ID for SSH and log history", `
            $('#bootstrapSchedule [data-log-path]').text() === '/var/lib/lightstar-runs/${scheduleRunId}/work/' &&
            window.copiedRunText.includes('/var/lib/lightstar-runs/${scheduleRunId}/work/')`);
        second.shortWorkDir = true;
        await evaluate("$('#bootstrapSchedule [data-log-file]').trigger('change')");
        const workDir = "/opt/psr/" + scheduleRunId.slice(0, 24) + "/work/";
        const workCommand = `ssh -t -p 2222 ubuntu@192.168.236.141 'cd -P ${workDir} && exec "$SHELL" -i'`;
        const workspaceVisible = `
            $('#bootstrapSchedule [data-log-path]:visible').text() === '${workDir}' &&
            $('#bootstrapSchedule [data-log-path] + [data-log-path-copy]:visible .bi-clipboard').length === 1 &&
            $('#bootstrapSchedule [data-ssh-local]:visible').attr('href') === 'ssh://ubuntu@192.168.236.141:2222' &&
            $('#bootstrapSchedule [data-log-ssh]:visible').attr('title') === ${JSON.stringify(workCommand)}`;
        await waitFor(workspaceVisible);
        await click("#bootstrapSchedule [data-log-ssh]");
        await check("running preview offers local SSH and the short workspace command", workspaceVisible);
        assert.equal(await evaluate("window.copiedRunText"), workCommand);
        console.log("PASS live preview copies the local SSH command for this VM and run directory");
        await click("#bootstrapSchedule [data-log-path-copy]");
        assert.equal(await evaluate("window.copiedRunText"), workDir);
        console.log("PASS the copy icon beside the workspace copies only the directory path");
        await check("live logs start with two choices and no downloads", `
            $('#bootstrapSchedule [data-log-file] option').length === 2 &&
            $('#bootstrapSchedule [data-log-file]').outerWidth() >= 180 &&
            !$('#bootstrapSchedule [data-log-download][href], #bootstrapSchedule [data-log-download]:visible').length`);
        liveLog = "test <b>literal</b>\n" + "step\n".repeat(150);
        await evaluate("$('#bootstrapSchedule [data-log-file]').val('star-auto.log').trigger('change')");
        await waitFor("$('#bootstrapSchedule [data-log-output]').text().includes('test <b>literal</b>')");
        await check("live log follows output and escapes markup", `
            !$('#bootstrapSchedule [data-log-output] b').length && $('#bootstrapSchedule [data-log-output]').scrollTop() > 0`);
        await evaluate("$('#bootstrapSchedule [data-log-output]').scrollTop(30)");
        liveLog += "next step\n";
        await waitFor("$('#bootstrapSchedule [data-log-output]').text().includes('next step')");
        await check("refresh preserves scroll position when reading earlier output", `
            $('#bootstrapSchedule [data-log-output]').scrollTop() === 30`);
        second.state = "failed";
        second.exit = 0;
        second.files = bootstrapRuns[0].files;
        await waitFor("$('#bootstrapSchedule [data-log-output]').text().includes('case rc=7')");
        await check("case failure keeps both SSH actions in the live preview", workspaceVisible);
        await check("completion keeps the selected log and unlocks the archived files", `
            $('#bootstrapSchedule [data-log-file]').val() === 'star-auto.log' &&
            $('#bootstrapSchedule [data-log-file] option').length === 3 &&
            $('#bootstrapSchedule [data-log-download]:visible').attr('href').endsWith('/${scheduleRunId}/logs/star-auto.log?download=1')`);
        await click("#bootstrapSchedule [data-log-back]");
        await waitFor(`$('#bootstrapSchedule tr[title="${scheduleRunId}"] [data-log-archive][href]').length`);
        const previewRun = `#bootstrapSchedule tr[title="${scheduleRunId}"] [data-log-preview]`;
        await click(previewRun);
        await waitFor(workspaceVisible);
        await evaluate("window.copiedRunText = null");
        await click("#bootstrapSchedule [data-log-path-copy]");
        assert.equal(await evaluate("window.copiedRunText"), workDir);
        await click("#bootstrapSchedule [data-log-ssh]");
        assert.equal(await evaluate("window.copiedRunText"), workCommand);
        await click("#bootstrapSchedule [data-log-back]");
        second.state = "error";
        delete second.exit;
        await click("#bootstrapSchedule [data-refresh]");
        await waitFor("$('#bootstrapSchedule tbody').text().includes('Execution error')");
        await click(previewRun);
        await check("dispatch errors with only an archive have no guest workspace", `
            !$('#bootstrapSchedule [data-log-work]:visible, #bootstrapSchedule [data-ssh-local][href]').length`);
        await click("#bootstrapSchedule [data-log-back]");
        second.exit = 9;
        delete second.files;
        await click("#bootstrapSchedule [data-refresh]");
        await waitFor(`!$('#bootstrapSchedule tr[title="${scheduleRunId}"] [data-log-archive][href]').length`);
        await click(previewRun);
        await waitFor(workspaceVisible);
        await check("failed bootstrap without logs still offers SSH without a download", `
            $('#bootstrapSchedule [data-log-file]').is(':disabled') &&
            !$('#bootstrapSchedule [data-log-download]:visible').length`);
        await click("#bootstrapSchedule [data-log-back]");
        second.state = "running";
        delete second.exit;
        await click("#bootstrapSchedule [data-refresh]");
        await waitFor("$('#bootstrapSchedule tbody').text().includes('Running')");
        await click(previewRun);
        await waitFor(workspaceVisible);
        Object.assign(second, {state:"unknown", stage:"post-create", reason:"deployment_expired",
            expiredAt:"2026-12-01T10:04:56Z", files:bootstrapRuns[0].files});
        delete second.case;
        await evaluate("$('#bootstrapSchedule [data-log-file]').val('star-auto.log').trigger('change')");
        await waitFor("$('#bootstrapSchedule [data-log-download]:visible').length");
        await check("unconfirmed completion without an exit code keeps workspace and SSH", workspaceVisible);
        await check("live preview explains the missing result and shows both timestamps", `
            $('#bootstrapSchedule [data-log-reason]:visible').text().includes('Environment expired at ' + new Date('${second.expiredAt}').toLocaleString()) &&
            $('#bootstrapSchedule [data-log-reason]').text().includes('Collection ended at ' + new Date('${second.ended}').toLocaleString()) &&
            $('#bootstrapSchedule [data-log-reason]').text().includes('No bootstrap exit code') &&
            $('#bootstrapSchedule [data-log-reason]').text().includes('post-create')`);
        second.reason = "target_changed_or_expired";
        await click("#bootstrapSchedule [data-log-back]");
        await waitFor("$('#bootstrapSchedule tbody').text().includes('Unconfirmed')");
        await check("history explains verified legacy expiry and preserves its reason code", `
            $('#bootstrapSchedule tbody [title=target_changed_or_expired]').text().includes('Environment expired at ' + new Date('${second.expiredAt}').toLocaleString())`);
        await click(previewRun);
        await waitFor(workspaceVisible);
        await click("#bootstrapSchedule [data-log-ssh]");
        assert.equal(await evaluate("window.copiedRunText"), workCommand);
        await check("unconfirmed history opens the short directory and SSH actions", workspaceVisible);
        await click("#bootstrapSchedule [data-log-back]");
        delete second.files;
        delete second.expiredAt;
        second.reason = "log_unavailable";
        await click("#bootstrapSchedule [data-refresh]");
        await waitFor(`!$('#bootstrapSchedule tr[title="${scheduleRunId}"] [data-log-archive][href]').length`);
        await click(previewRun);
        await waitFor(workspaceVisible);
        await check("unconfirmed preview explains node collection failure without logs", `
            $('#bootstrapSchedule [data-log-reason]:visible').text().includes('over 5 minutes') &&
            !$('#bootstrapSchedule [data-log-reason]').text().includes('expired')`);
        await check("unconfirmed history allows workspace access without logs", `
            $('#bootstrapSchedule [data-log-file]').is(':disabled') &&
            !$('#bootstrapSchedule [data-log-download]:visible').length`);
        await click("#bootstrapSchedule [data-log-back]");
        second.state = "running";
        delete second.reason;
        await click("#bootstrapSchedule [data-refresh]");
        await waitFor("$('#bootstrapSchedule tbody').text().includes('Running')");
        await click(previewRun);
        await waitFor(workspaceVisible);
        second.state = "passed";
        second.exit = 0;
        second.files = bootstrapRuns[0].files;
        await evaluate("$('#bootstrapSchedule [data-log-file]').val('star-auto.log').trigger('change')");
        await waitFor("$('#bootstrapSchedule [data-log-download]:visible').length");
        await check("success removes previous unconfirmed details", `!$('#bootstrapSchedule [data-log-reason]').text()`);
        await check("success removes the workspace and both SSH actions", `
            !$('#bootstrapSchedule [data-log-work]:visible, #bootstrapSchedule [data-log-ssh][title], #bootstrapSchedule [data-ssh-local][href]').length`);
        await click("#bootstrapSchedule [data-log-back]");
        await waitFor(`$('#bootstrapSchedule tr[title="${scheduleRunId}"] [data-log-archive][href]').length`);
        bootstrapRuns.push(...Array.from({length:9}, (_, i) => ({
            ...bootstrapRuns[0], id:"older-"+i, project:"fedcba"+i, state:"passed", case:0, files:[], archive:"expired",
        })));
        await click("#bootstrapSchedule [data-refresh]");
        await waitFor("$('#schedule-pager-info').text() === '1–10 / 11'");
        await click("#schedule-page-next a");
        await check("next page shows the last run and disables unavailable logs", `
            $('#schedule-pager-info').text() === '11–11 / 11' &&
            $('#bootstrapSchedule tbody tr').length === 1 && $('#bootstrapSchedule [data-log-preview]:disabled').length === 1 &&
            !$('#bootstrapSchedule [data-log-archive][href]').length`);
        await evaluate("$('#bootstrapSchedule [data-search]').val('node-a').trigger('input')");
        await check("filter history by instance node", `
            $('#bootstrapSchedule tbody tr').length === 1 && $('#bootstrapSchedule tbody').text().includes('env-1 · node-a')`);
        await evaluate("$('#bootstrapSchedule [data-search]').val('12345678').trigger('input')");
        await check("commit filter resets pagination", `
            $('#schedule-pager-info').text() === '1–1 / 1' && $('#bootstrapSchedule tbody').text().includes('case rc=7')`);
        await evaluate("$('#bootstrapSchedule [data-search]').val('not-a-commit').trigger('input')");
        await check("an empty filter result differs from an empty history", `
            $('#bootstrapSchedule tbody').text().includes('No matching entries') && !$('#schedule-pager:visible').length`);
        await evaluate("$('#bootstrapSchedule [data-search]').val('').trigger('input'); $('#schedule-page-size').val('5').trigger('change')");
        await check("history respects the selected page size", "$('#schedule-pager-info').text() === '1–5 / 11'");
        await send("Emulation.setDeviceMetricsOverride", {width:390, height:844, deviceScaleFactor:1, mobile:false}, sessionId);
        await check("small screens keep scrolling inside the history table", `(() => {
            const body = document.querySelector('#bootstrapSchedule [data-schedule-body]');
            const table = body.querySelector('.card-body-tbl');
            return body.scrollWidth <= body.clientWidth + 1 && table.scrollWidth > table.clientWidth;
        })()`);
        for (const [width, height] of [[390, 844], [800, 360], [1440, 900]]) {
            await send("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor:1, mobile:false}, sessionId);
            await check("Schedule detail navigation fits at " + width, `(() => {
                const links = document.querySelectorAll('#schedule-back,#schedule-detail');
                return links.length === 2 && [...links].every(el => el.getBoundingClientRect().right <= innerWidth) &&
                    $('#bootstrapSchedule [data-next]:visible').text().includes('Next run');
            })()`);
            await evaluate("$('#bootstrapSchedule [data-delete-plan]')[0].scrollIntoView({block:'nearest'})");
            await click("#bootstrapSchedule [data-delete-plan]");
            await check("delete warning fits and sits higher on tall screens at " + width, `(() => {
                const rect = document.querySelector('#scheduleDelete').getBoundingClientRect();
                const center = (rect.top + rect.bottom) / 2;
                return Math.abs((rect.left + rect.right) / 2 - document.documentElement.clientWidth / 2) < 1 &&
                    rect.top >= 12 && rect.bottom <= innerHeight - 12 &&
                    (innerHeight < 500 || (center > innerHeight * .3 && center < innerHeight * .43));
            })()`);
            await click("#scheduleDelete [data-cancel-delete]");
        }
        await send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
        const deletions = () => requests.filter(r => r.method === "DELETE" &&
            r.path.endsWith("/run-c/bootstrap/schedule?scope=deployment")).length;
        await click("#bootstrapSchedule tr[title=sample] [data-delete-run]");
        await check("run deletion identifies the record and warns about its archives", `
            $('#scheduleDelete[open] [data-cancel-delete]').is(':focus') &&
            $('#scheduleDeleteScope').text().includes('env-1-b · node-b') &&
            $('#scheduleDeleteScope').text().includes('sample') &&
            $('#scheduleDeleteRisk').text().includes('archived logs and AI report')`);
        await click("#scheduleDelete [data-cancel-delete]");
        assert.equal(bootstrapRuns.length, 11);
        await click("#bootstrapSchedule [data-delete-plan]");
        await check("schedule deletion warns about every instance and focuses Cancel", `
            $('#scheduleDelete[open]').is(':visible') && $('#scheduleDelete [data-cancel-delete]').is(':focus') &&
            $('#scheduleDeleteScope').text().includes('run-c') && $('#scheduleDeleteScope').text().includes('2 total') &&
            $('#scheduleDeleteRisk').text().includes('cannot be undone') &&
            $('#scheduleDeleteHistory').text().includes('existing logs will be retained')`);
        await click("#scheduleDelete [data-cancel-delete]");
        await checkDeleteHidden("after Cancel");
        await check("cancel preserves the schedule and history", `
            $('#bootstrapSchedule [data-delete-plan]').is(':focus') && !$('#scheduleDelete[open]').length &&
            $('#schedule-pager-info').text() === '1–5 / 11'`);
        await click("#bootstrapSchedule [data-delete-plan]");
        for (const type of ["keyDown", "keyUp"]) {
            await send("Input.dispatchKeyEvent", {type, key:"Escape", code:"Escape", windowsVirtualKeyCode:27}, sessionId);
        }
        await waitFor("!$('#scheduleDelete[open]').length && $('#bootstrapSchedule').length");
        await checkDeleteHidden("after Escape");
        assert.equal(deletions(), 0);
        await click("#bootstrapSchedule [data-delete-plan]");
        await click("#scheduleDelete [data-confirm-delete]");
        await waitFor("$('#bootstrapSchedule [data-next]').text().includes('No schedule')");
        await checkDeleteHidden("after deletion");
        assert.equal(deletions(), 1);
        await check("deleting a schedule preserves run history", "$('#bootstrapSchedule tbody').text().includes('case rc=7')");
        await evaluate("$('#bootstrapSchedule [data-search]').val('12345678').trigger('input')");
        await click("#bootstrapSchedule tr[title=sample] [data-delete-run]");
        await click("#scheduleDelete [data-confirm-delete]");
        await waitFor("$('#bootstrapSchedule tbody').text().includes('No matching entries')");
        await evaluate("$('#bootstrapSchedule [data-search]').val('').trigger('input')");
        await check("deleting a record refreshes history and keeps other runs", `
            !$('#bootstrapSchedule tr[title=sample]').length && $('#schedule-pager-info').text() === '1–5 / 10'`);
        assert.equal(bootstrapRuns.length, 10);
        assert.equal(deletions(), 1);
        bootstrapRuns[0].state = "running";
        await click("#schedule-back");
        await waitFor("$('#table-body tr[data-name=run-c]').text().includes('No schedule')");
        await check("schedule rows show the latest results and link to retained history", `
            $('#table-body tr[data-name=run-c] [data-schedule-history]').text() === '10' &&
            $('[data-latest]').text().includes('Passed') && $('[data-latest]').text().includes('Running') &&
            $('#table-body tr[data-name=run-c] .js-select').prop('disabled')`);
        await click("#on-all");
        await check("select all ignores deployments with only history", "$('.js-select:checked').length === 2 && $('#on-all').prop('checked')");
        await click("#batch-buttons [data-batch-action=delete]");
        await waitFor("$('#confirm-modal.show').length && !$('#confirm-modal').data('bs.modal')._isTransitioning");
        await check("batch confirmation names both schedules and preserves history", `
            $('#confirm-modal').text().includes('run-d') && $('#confirm-modal').text().includes('run-e') &&
            !$('#confirm-modal').text().includes('run-c') && $('#confirm-modal').text().includes('existing logs will be retained')`);
        await click("#confirm-modal [name=cancel-btn]");
        await waitFor("!$('.modal-backdrop').length");
        assert.equal(createdSchedules.size, 2);
        await click("#batch-buttons [data-batch-action=delete]");
        await waitFor("$('#confirm-modal.show').length && !$('#confirm-modal').data('bs.modal')._isTransitioning");
        await click("#confirm-modal [name=finish-btn]");
        await waitFor("$('#table-body tr').length === 1 && $('#on-all').prop('disabled') && !$('.modal-backdrop').length");
        assert.equal(createdSchedules.size, 0);
        assert.equal(deletions(), 1);
        await click("#table-body tr[data-name=run-c] [data-schedule-history]");
        await waitFor("$('#bootstrapSchedule [data-select-run]').length === 10");
        await check("history shortcut focuses the history heading", "$('#scheduleHistory').is(':focus')");
        await evaluate("$('#schedule-page-size').val('5').trigger('change')");
        await click("#bootstrapSchedule [data-select-runs]");
        await check("select all skips running rows and stays on the current page", `
            $('[data-select-run]:disabled').length === 1 && $('[data-select-run]:checked').length === 4`);
        await click("#bootstrapSchedule [data-delete-selected]");
        await check("confirmation names the deployment and selected count", `
            $('#scheduleDeleteScope').text().includes('run-c') && $('#scheduleDeleteScope').text().includes('4 selected')`);
        await click("#scheduleDelete [data-cancel-delete]");
        assert.equal(bootstrapRuns.length,10);
        await click("#schedule-page-next a");
        await check("changing page drops hidden selections", "$('[data-delete-selected]').prop('disabled') && !$('[data-select-run]:checked').length");
        await click("#bootstrapSchedule [data-select-runs]");
        await click("#bootstrapSchedule [data-delete-selected]");
        await click("#scheduleDelete [data-confirm-delete]");
        await waitFor("$('#schedule-pager-info').text() === '1–5 / 5'");
        assert.equal(bootstrapRuns.length,5);
        assert.equal(bootstrapRuns[0].state,"running");
        await check("batch deletion leaves selection empty", "$('[data-delete-selected]').prop('disabled')");
        await click("#bootstrapSchedule [data-log-preview]");
        await waitFor("$('#bootstrapSchedule [data-log-view]:visible').length");
        await click("#schedule-back");
        await waitFor("$('#environment-tabs [data-tab=deployments]').length");
        await click("#environment-tabs [data-tab=deployments]");
        await waitFor("!$('#bootstrapSchedule').length && $('#table-body tr').length > 0");
        await send("Page.navigate", {url:new URL("/reader#/schedule",url).href},sessionId);
        await waitFor("location.hash === '#/dashboard' && $('#dashboard-deployments').length");
        await evaluate("location.hash = '#/deployments'");
        await waitFor("$('#environment-tabs [data-tab=deployments]').length");
        await check("read-only tokens have no schedule tab", "!$('#environment-tabs [data-tab=schedule]').length");
        assert.equal(browserErrors,0);
        break checks;
    }
    if (process.argv.includes("--guest-template-images")) {
        await send("Page.navigate", {url: guestUrl.replace("#/guests", "#/catalog")}, sessionId);
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#catalog-add-button').length");
        await checkGuestTemplateImages();
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--image-library")) {
        await evaluate("location.hash = '#/catalog'");
        await waitFor("$('#catalog-tabs .devices-tab[data-tab=images]').length");
        await checkImageLibrary();
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--guest-selection")) {
        await send("Page.navigate", {url: guestUrl}, sessionId);
        await waitFor("$('#polarstar-user-name').text() === 'guest' && $('#table-body tr[data-uuid=g-3] .js-select').length");
        await click("#on-all");
        await check("guest selects and operates only owned VMs", `
            $('#table-body .js-select:checked').length === 1 &&
            $('#table-body tr[data-uuid=g-3] .js-select').prop('checked') &&
            $('#batch-buttons [data-batch-action=shutdown]:enabled').length === 1 &&
            $('#batch-buttons [data-batch-action=delete]:disabled').length === 1 && !$('#create').length`);
        await click("#batch-clear");
        await check("clear resets VM selection", "!$('#on-all:checked,#batch-bar:visible').length");
        await click("#on-all");
        await click("#batch-buttons [data-batch-action=shutdown]");
        const actions = await waitRequests(items => count(items, "POST", "/instances/g-3/action") === 1,
            "guest batch shutdown");
        await waitFor("!$('#batch-bar:visible').length");
        assert.deepEqual(actions.filter(item => item.method === "POST" && item.path.endsWith("/action"))
            .map(item => [item.path, JSON.parse(item.body).action]),
            [["/api/v1/cluster/instances/g-3/action", "shutdown"]]);

        await evaluate(`Object.defineProperty(navigator, "clipboard", {configurable: true,
            value: {writeText: async text => { window.__selectionText = text; }}}); true`);
        const verifyCopy = async (bar, boxes) => {
            await evaluate("window.__selectionText = null");
            await click(bar + " [data-copy-selection]");
            await check(bar + " copies the selected values", `
                window.__selectionText === $('${boxes}:checked').closest('tr').map((i, row) =>
                    row.dataset.name || row.dataset.volume || row.dataset.id).get().join('\\n')`);
        };

        for (const [route, body, all, bar] of [
            ["cluster", "#node-body", "#node-select-all", "#node-batch-bar"],
            ["networks", "#table-body", "#on-all", "#batch-bar"],
            ["datastores", "#table-body", "#on-all", "#batch-bar"],
            ["deployments", "#table-body", "#on-all", "#batch-bar"],
            ["datastores/node-a/store-a?tab=volumes", "#ds-volume-body", "#ds-volume-all", "#ds-volume-batch"],
        ]) {
            await evaluate(`location.hash = '#/${route}'`);
            const boxes = body + " input[type=checkbox]";
            await waitFor(`$('${boxes}:visible').length >= 2 && $('${bar} [data-copy-selection]').length`);
            await click(boxes);
            await check(route + " supports partial selection", `$('${all}').prop('indeterminate') === true`);
            await click(all);
            await check(route + " allows select-all and copy without writes", `
                $('${boxes}:checked').length === $('${boxes}').length &&
                $('${bar}:visible').length === 1 && !$('${bar} [data-batch-action], #ds-volume-delete').length`);
            await verifyCopy(bar, boxes);
            await click(all);
            await check(route + " clears selection", `!$('${boxes}:checked, ${bar}:visible').length`);
        }
        await evaluate("location.hash = '#/environments'");
        await waitFor("$('#table-body tr[data-name=other] .js-select').length === 1");
        await click("#on-all");
        await check("environment selection excludes other accounts", `
            $('#table-body .js-select:checked').length === 1 &&
            !$('#table-body tr[data-name=shared] .js-select').length`);
        await click('#table-body a[href="#/environments/other"]');
        await waitFor("$('#env-title').text() === 'other' && $('#env-parameters').length");
        await check("guests can clone their own private parameters", `
            $('#env-parameters .badge').text() === 'Private' && $('#env-actions [data-action=clone]').is(':visible')`);

        await evaluate("location.hash = '#/catalog'");
        await waitFor("$('#catalog-tabs [data-tab=templates]').length");
        for (const [tab, owned] of [["templates", "ubuntu-24.10"], ["images", "ubuntu"], ["secrets", "login-key"]]) {
            await click(`#catalog-tabs [data-tab=${tab}]`);
            await waitFor(`$('#catalog-body tr[data-name="${owned}"] .js-select:enabled').length === 1`);
            await click("#catalog-select-all");
            await check(tab + " select-all targets owned entries only", `
                $('#catalog-body .js-select:checked').length === 1 &&
                $('#catalog-body tr[data-name="${owned}"] .js-select').prop('checked') &&
                $('#catalog-batch-buttons [data-batch-action=delete]:enabled').length === 1`);
            await click("#catalog-batch-clear");
        }
        await click("#catalog-tabs [data-tab=tasks]");
        await waitFor("$('#catalog-body tr[data-id] .js-select:enabled').length");
        await click("#catalog-select-all");
        await check("guest task selection has no delete", `
            $('#catalog-batch-bar [data-copy-selection]').length === 1 && !$('#catalog-batch-buttons [data-batch-action]').length`);
        await verifyCopy("#catalog-batch-bar", "#catalog-body .js-select");
        await send("Page.navigate", {url: new URL("/reader#/catalog?tab=images", url).href}, sessionId);
        await waitFor("$('#catalog-body tr[data-name=ubuntu]').length");
        await check("read-only tokens keep their read-only catalog", "!$('#catalog-select-all,#catalog-batch-bar').length");
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--theme")) {
        const checkTableFrame = (theme, container) => check(
            theme + " " + container + " insets the table and closes the final row", `(() => {
                const table = document.querySelector('${container} .card-body-tbl > .table');
                const frame = table.parentElement.getBoundingClientRect();
                const card = table.closest('.card, .dash-card');
                const outer = card.getBoundingClientRect();
                const header = card.querySelector('.card-header, .dash-card-head').getBoundingClientRect();
                const box = table.getBoundingClientRect();
                const first = table.rows[0].cells[0];
                const last = $(table).find('tbody tr:visible').last()[0].lastElementChild;
                const start = first.getBoundingClientRect(), end = last.getBoundingClientRect();
                const style = getComputedStyle(first);
                return Math.min(frame.left - outer.left, outer.right - frame.right,
                    frame.top - header.bottom, outer.bottom - frame.bottom) >= 8 &&
                    start.top === box.top && start.left === box.left &&
                    Math.abs(end.bottom - box.bottom) <= 1 && end.right === box.right &&
                    getComputedStyle(table).borderBottom === '1px solid ' + style.borderBottomColor &&
                    style.borderRightWidth === '1px' && style.borderBottomWidth === '1px';
            })()`);
        await check("the console starts dark", `
            document.documentElement.dataset.theme === 'dark' &&
            $('#polarstar-theme .bi-sun').is(':visible')`);
        const canvas = await evaluate("$('body').css('background-color')");
        assert.ok(luminance(canvas) < .008, "dark theme keeps the near-black canvas");
        await click("#table-body .js-select");
        for (const theme of ["dark", "light"]) {
            if (theme === "light") await click("#polarstar-theme");
            await settle();
            await checkTableFrame(theme, "#page-card");
            await contrast("#page-card .page-head-desc", "#page-card > .card-header");
            await contrast("#page-card thead th");
            await contrast("#filter");
            await check(theme + " row menus are borderless without changing Refresh", `
                $('#table-body .table-row-more').css('border-top-width') === '0px' &&
                $('#refresh').css('border-top-width') === '1px'`);
            await click("#table-body .table-row-more");
            await check(theme + " expanded row menu stays borderless", `
                $('#table-body .table-row-menu.show:visible').length === 1 &&
                $('#table-body .table-row-more[aria-expanded=true]').css('border-top-width') === '0px'`);
            await click("#table-body .table-row-more");
            await check(theme + " actions distinguish primary, secondary, destructive and disabled buttons", `
                $('#table-body .js-select:checked').length === 1 &&
                $('[data-batch-action=shutdown]').is(':disabled') &&
                new Set(['#create', '#refresh', '[data-batch-action=delete]', '[data-batch-action=shutdown]']
                    .map(s => $(s).css('background-color'))).size === 4`);
            for (const selector of ["#create", "#refresh", "[data-batch-action=delete]"]) {
                await contrast(selector);
            }
        }
        await evaluate("location.hash = '#/guests/node-a/g-9'");
        await waitFor("$('#guest-more:visible').length");
        for (const theme of ["light", "dark"]) {
            if (theme === "dark") await click("#polarstar-theme");
            await settle();
            await check(theme + " guest More has no frame or resting fill", `
                $('#guest-more').css('border-top-width') === '0px' &&
                $('#guest-more').css('background-color') === 'rgba(0, 0, 0, 0)'`);
            await click("#guest-more");
            await check(theme + " guest More opens without a border", `
                $('#guest-more-menu.show:visible').length === 1 &&
                $('#guest-more').css('border-top-width') === '0px'`);
            await click("#guest-more");
        }
        await click("#polarstar-theme");
        await click("#polarstar-collapse");
        await click("#polarstar-tabs [data-tab=dashboard]");
        await waitFor("$('#dashboard-nodes .is-info').length && $('#dashboard-guest-usage .is-ok').length");
        await check("light theme follows navigation with the rail collapsed", `
            $('html').hasClass('polarstar-collapsed') && $('#polarstar-theme .bi-moon').is(':visible') &&
            localStorage.getItem('polarstar.theme') === 'light'`);
        await evaluate("window.beforeThemeReload = true");
        await send("Page.reload", {}, sessionId);
        await waitFor("!window.beforeThemeReload && $('#dashboard-nodes .is-info').length && $('#dashboard-guest-usage .is-ok').length");
        await check("the desktop refresh action fits beside the Dashboard heading", `
            $('#dashboard-refresh').offset().top < $('.page-head').offset().top + $('.page-head').outerHeight()`);
        for (const theme of ["light", "dark"]) {
            if (theme === "dark") await click("#polarstar-theme");
            await settle();
            await checkTableFrame(theme, "#dashboard-node-health");
            await checkTableFrame(theme, "#dashboard-guest-usage");
            await check(theme + " dashboard keeps the metrics and matches storage bars to the usage scale", `
                $('html').css('color-scheme') === '${theme}' &&
                $('#dashboard-body .dash-kpi').length === 8 &&
                ['.is-info', '.is-ok'].every(tone =>
                    $('#dashboard-datastores .progress-bar' + tone).css('background-color') ===
                    $('#dashboard-nodes ' + tone).css('color'))`);
            for (const selector of [".dash-kpi-label", ".dash-kpi-value", ".dash-kpi-meta"]) {
                await contrast(selector, ".dash-kpi");
            }
            await contrast("#dashboard-nodes .is-ok", "#dashboard-node-health");
            await contrast("#dashboard-nodes .is-info", "#dashboard-node-health");
            await contrast("#dashboard-guest-usage a", "#dashboard-guest-usage");
            await contrast("#dashboard-refresh");
        }
        await click("#polarstar-user");
        await click("#polarstar-account-menu [data-account-page=audit]");
        await waitFor("$('#audit-body tr.js-audit-row').length");
        for (const theme of ["dark", "light"]) {
            if (theme === "light") {
                await send("Emulation.setDeviceMetricsOverride",
                    {width: 375, height: 720, deviceScaleFactor: 1, mobile: false}, sessionId);
                await click("#polarstar-theme");
            }
            await click("#audit-body tr.js-audit-row");
            await waitFor("$('#audit-detail-modal.show').length");
            await settle();
            await check(theme + " audit record groups operation, request and outcome in separate cards", `(() => {
                const cards = $('#audit-detail-modal .modal-body > section.card');
                const fields = cards.toArray().map(card => [...card.querySelectorAll('[data-audit-detail]')]
                    .map(el => el.dataset.auditDetail).join(','));
                return cards.length === 3 && cards.toArray().every(card => getComputedStyle(card).borderTopWidth === '1px') &&
                    cards.find('.card-header').map((_, el) => el.textContent.trim()).get().join('|') ===
                        'Operation|Request details|Outcome' &&
                    fields.join('|') === 'date,user,tokenId,action,target,node|method,url,requestId,client|status,result' &&
                    cards.find('[data-audit-detail=tokenId]:visible').text() === '1234567890abcdef' &&
                    cards.find('[data-audit-detail=user]').text() === 'admin · token:runner' &&
                    $('#audit-body .cell-audit-user').first().text().includes('1234567890abcdef') &&
                    cards.find('[data-audit-method]').text() === 'DELETE' &&
                    cards.find('[data-audit-status].is-fail').text() === '500' &&
                    cards.find('[data-audit-detail=requestId]').text() === 'req-000';
            })()`);
            await check(theme + " audit cards adapt to the viewport and wrap long values", `(() => {
                const body = document.querySelector('#audit-detail-modal .modal-body');
                for (const field of ['url', 'requestId', 'result']) {
                    body.querySelector('[data-audit-detail=' + field + ']').textContent = 'x'.repeat(250);
                }
                const cards = [...body.querySelectorAll('.card')];
                const [operation, request, result] = cards.map(card => card.getBoundingClientRect());
                return (innerWidth < 500 ? request.top >= operation.bottom :
                    request.left >= operation.right && request.top === operation.top) &&
                    result.top >= request.bottom && result.width >= operation.width &&
                    cards.every(card => card.scrollWidth <= card.clientWidth && card.scrollHeight <= card.clientHeight) &&
                    body.scrollWidth <= body.clientWidth && result.right <= innerWidth &&
                    $('#audit-detail-modal .modal-footer button')[0].getBoundingClientRect().bottom <= innerHeight;
            })()`);
            await click("#audit-detail-modal .modal-footer [data-dismiss=modal]");
            await waitFor("!$('#audit-detail-modal:visible, .modal-backdrop').length");
        }
        await click("#polarstar-theme");
        await send("Emulation.setDeviceMetricsOverride",
            {width: 390, height: 844, deviceScaleFactor: 1, mobile: true}, sessionId);
        await evaluate("void Object.defineProperty(window, 'localStorage', {get() { throw new Error('blocked'); }})");
        await click("#polarstar-theme");
        await check("the narrow console can switch themes without storage", `
            $('html').css('color-scheme') === 'light' && $('#polarstar-theme').is(':visible') &&
            document.documentElement.scrollWidth <= innerWidth`);
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--catalog-pages")) {
        for (const [tab, text, sections] of [
            ["templates", "net-a · old-br", "Overview|Resources|Operating system"],
            ["images", "abc123", "Overview|Operating system|Image file"],
            ["secrets", "ssh-ed25519", "Overview|Public key"],
            ["tasks", "image/escore: created", "Overview|Progress|Task items (1)"],
        ]) {
            const total = tab === "tasks" ? 1005 : 23;
            await evaluate(`location.hash = '#/catalog?tab=${tab}'`);
            await waitFor(`$('#catalog-tabs [data-tab=${tab}]').hasClass('is-active') &&
                $('#catalog-pager-info').text() === '1–10 / ${total}' && $('#catalog-body tr').length === 10`);
            if (tab === "tasks") await checkTabbedToolbar("#catalog-tabs", "#catalog-filter, #catalog-refresh");
            await click("#catalog-body tr:first-child .js-catalog-detail");
            await waitFor("$('#catalog-detail-modal.show').length && !$('#catalog-detail-modal').data('bs.modal')._isTransitioning");
            await check(tab + " detail groups the record into cards", `
                $('#catalog-detail-body > .card > .card-header').toArray().map(el => el.textContent).join('|') === '${sections}' &&
                $('#catalog-detail-body > .card').toArray().every(el =>
                    parseFloat(getComputedStyle(el).borderTopWidth) > 0 && el.querySelector('.card-body')) &&
                $('#catalog-detail-body').text().includes('${text}')`);
            await check(tab + " detail has equal space below the header and above the footer", `(() => {
                const body = document.querySelector('#catalog-detail-body');
                const header = body.previousElementSibling.getBoundingClientRect();
                const footer = body.nextElementSibling.getBoundingClientRect();
                const top = body.firstElementChild.getBoundingClientRect().top - header.bottom;
                body.scrollTop = body.scrollHeight;
                const bottom = footer.top - body.lastElementChild.getBoundingClientRect().bottom;
                body.scrollTop = 0;
                return top > 0 && Math.abs(top - bottom) < 1;
            })()`);
            await click("#catalog-detail-close");
            await waitFor("!$('#catalog-detail-modal').is(':visible')");
            await click("#catalog-select-all");
            await check(tab + " selects only eligible rows on this page",
                "$('#catalog-body .js-select:checked').length === $('#catalog-body .js-select:enabled').length && $('#catalog-batch-bar').is(':visible')");
            await click("#catalog-page-next a");
            await check(tab + " clears hidden selections on page change", `
                $('#catalog-pager-info').text() === '11–20 / ${total}' &&
                !$('#catalog-batch-bar:visible,#catalog-body :checked,#catalog-select-all:checked').length`);
            await click("#catalog-refresh");
            await waitFor(`$('#catalog-pager:visible #catalog-pager-info').text() === '11–20 / ${total}'`);
            await click("#catalog-page-prev a");
            await evaluate("$('#catalog-page-size').val(20).trigger('change')");
            await check(tab + " changes page size", "$('#catalog-body tr').length === 20");
            await click("#catalog-page-next a");
            if (tab !== "tasks") await check(tab + " shows a partial last page",
                "$('#catalog-body tr').length === 3 && $('#catalog-page-next').hasClass('disabled')");
            await evaluate(`$('#catalog-filter').val('extra-${tab === "tasks" ? 1003 : 23}').trigger('input')`);
            await check(tab + " filters all pages and resets the position",
                "$('#catalog-pager-info').text() === '1–1 / 1' && $('#catalog-body tr').length === 1");
            await evaluate("$('#catalog-filter').val('no-match').trigger('input')");
            await check(tab + " hides pagination on an empty search", "!$('#catalog-pager:visible').length");
            await evaluate("$('#catalog-filter').val('').trigger('input'); $('#catalog-page-size').val(10).trigger('change')");
            await click("#catalog-page-next a");
        }
        catalogAuthOwners.admin.codex.configured = true;
        catalogAuthOwners.admin.active = "codex";
        await click("#catalog-tabs [data-tab=auth]");
        await waitFor("$('#catalog-auth-panel').is(':visible') && !$('#catalog-pager:visible').length");
        await waitFor("$('[data-auth-test]:enabled').length === 2 && $('[data-auth-model=codex]').val()");
        await check("Codex starts with API Key checked before status loads", `
            $('#codex-auth-mode-apikey').prop('defaultChecked') && $('#codex-auth-mode-apikey').is(':checked')`);
        await waitFor("$('#codex-auth-owner option[value=bob]').length");
        catalogAuthOwners.bob.codex.authMode = "authjson";
        await evaluate("$('#codex-auth-owner').val('bob').trigger('change')");
        await waitFor("$('[data-auth-badge=codex]').text() === 'Not configured'");
        await check("an unconfigured account defaults to API Key even with stale mode metadata", `
            $('#codex-auth-mode-apikey:checked').length === 1 && $('[data-auth-key=codex]').is(':visible')`);
        catalogAuthOwners.admin.codex.authMode = "authjson";
        await evaluate("$('#codex-auth-owner').val('admin').trigger('change')");
        await waitFor("$('#codex-auth-mode-authjson:checked').length");
        await checkFilePicker("[data-auth-browse]");
        await check("ChatGPT session copies explain refresh failures", `
            $('#codex-session-note:visible').text().includes('401') &&
            $('#codex-session-note').text().includes('refresh token')`);
        await click("[data-auth-codex-panel=authjson] details:first-of-type summary");
        await check("session help covers separate sign-ins and automated runs", `
            $('[data-auth-codex-panel=authjson] details[open] li:visible').length === 3 &&
            $('[data-auth-codex-panel=authjson] details').text().includes('API key')`);
        await click("[data-local-login] summary");
        await check("local login uses a separate directory and keeps existing credentials", `(() => {
            const steps = $('[data-local-login] pre:visible').text();
            return steps.includes('mkdir -m 700 "$HOME/.codex-local" &&') &&
                steps.includes('export CODEX_HOME=') && steps.includes('codex login status') &&
                !steps.includes('codex logout') && !steps.includes('rm ');
        })()`);
        await click("#codex-auth-mode-apikey");
        await check("API keys hide session guidance", "!$('#codex-session-note').is(':visible')");
        await check("active Codex card and In use badge have borders without a background tint", `(() => {
            const active = $('[data-auth-card=codex].is-active');
            const other = $('[data-auth-card=deepseek]');
            const badge = active.find('[data-auth-in-use]:visible');
            return active.css('border-color') !== other.css('border-color') &&
                active.css('background-color') === other.css('background-color') &&
                active.children('.card-body').css('background-color') === other.children('.card-body').css('background-color') &&
                badge.css('background-color') === 'rgba(0, 0, 0, 0)' && badge.css('border-style') === 'solid';
        })()`);
        await check("both provider tests identify the manager before testing", `
            $('[data-auth-test]:visible').toArray().every(el =>
                el.innerText.includes('Test Access') &&
                document.getElementById(el.getAttribute('aria-describedby')).innerText.includes('PolarStar · ' + location.host))`);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 768, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
        await check("test locations stay within narrow provider cards", `
            $('[data-auth-test]').toArray().every(button => {
                const card = button.closest('[data-auth-card]').getBoundingClientRect();
                return button.scrollWidth <= button.clientWidth &&
                    document.getElementById(button.getAttribute('aria-describedby')).getBoundingClientRect().right <= card.right;
            })`);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
        for (const provider of ["codex", "deepseek"]) {
            await evaluate(`$('[data-auth-key="${provider}"]').val('mock-key')`);
            if (provider === "deepseek") await evaluate("$('[data-auth-base-url=deepseek]').val('https://fail.example')");
            const result = `$('[data-auth-test-result="${provider}"]')`;
            await evaluate(`$('[data-auth-test="${provider}"]').trigger('click')`);
            await waitFor(`${result}.hasClass('alert-${provider === "deepseek" ? "danger" : "success"}')`);
            await check(provider + " names the manager in its result", `
                ${result}.text().includes('PolarStar · ' + location.host) && !${result}.text().includes('mock-key')`);
        }
        await send("Page.navigate", {url: new URL("/reader#/catalog?tab=auth", url).href}, sessionId);
        await waitFor("$('[data-auth-test]:disabled:visible').length === 2");
        await check("read-only test buttons identify the manager and stay disabled", `
            $('[data-auth-test]').toArray().every(el => el.disabled &&
                document.getElementById(el.getAttribute('aria-describedby')).innerText.includes(location.host))`);
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--guest-devices")) {
        await evaluate("location.hash = '#/guests/node-a/g-1'");
        await waitFor("$('#guest-snapshot-body').text().includes('clean')");
        const modal = "#guest-device-modal";
        const base = "/api/v1/nodes/node-a/proxy/api/instance/g-1/";
        const open = async (action, dialog = modal) => {
            await waitFor(`$('[data-guest-action="${action}"]:visible:enabled').length`);
            await click(`[data-guest-action="${action}"]`);
            await waitFor(`$('${dialog}').hasClass('show') && !$('${dialog}').data('bs.modal')._isTransitioning`);
        };
        const finish = async (tab, method, path, dialog = modal) => {
            await evaluate("window.oldBody = document.querySelector('#guest-snapshot-body')");
            await click(dialog + " [name=finish-btn]");
            await waitFor(`!window.oldBody.isConnected && $('#guest-${tab}.show.active').length &&
                $('#guest-snapshot-body').text().includes('clean') && !$('.modal-backdrop').length`);
            const list = await evaluate("fetch('/__requests').then(r => r.json())");
            const last = list.filter(r => r.path.startsWith(base)).at(-1);
            assert.equal(last.method, method);
            assert.equal(decodeURIComponent(last.path), base + path);
            console.log("PASS " + method + " " + path + " refreshes the active tab");
            return last.body && JSON.parse(last.body);
        };
        const confirm = async (action, tab, method, path) => {
            await open(action, "#confirm-modal");
            await check(action + " identifies target and warns before submission",
                "$('#confirm-modal .font-weight-bold').text().length > 0 && $('#confirm-modal .small').text().length > 0");
            await finish(tab, method, path, "#confirm-modal");
        };
        await click("#guest-disks-tab");
        await check("device tables have select-all checkboxes instead of action columns", `
            $('#guest-detail-content .js-select-all').length === 3 &&
            !$('#guest-detail-content thead').text().includes('Actions') &&
            !$('#guest-detail-content tbody [data-guest-action]').length &&
            $('#guest-detail-content .js-select').length === 6 &&
            !$('[data-guest-action^=remove-]:enabled').length`);
        await open("disk");
        await check("occupied targets and PCI slots are excluded",
            "$('#guest-device-modal [name=seq]').val() === '2' && !$('#guest-device-modal [name=seq] option[value=4]').length");
        await evaluate("$('#guest-device-modal [name=size]').val('24')");
        assert.deepEqual(await finish("disks", "POST", "disk"), {bus:"virtio", size:"24", sizeUnit:"GiB", seq:"2"});
        await open("cdrom");
        await waitFor("$('#guest-device-modal [name=source]').val() === '/store-a/boot.iso'");
        await check("ISO inventory excludes other nodes and ordinary disk images", `
            $('#guest-device-modal [name=datastore] option').length === 1 &&
            $('#guest-device-modal [name=source] option').length === 1`);
        assert.deepEqual(await finish("disks", "POST", "disk"), {source:"/store-a/boot.iso", datastore:"store-a", seq:"2"});
        await click('#guest-disks .js-select[value=hda]');
        await check("one disk enables its toolbar and marks the header indeterminate", `
            $('#guest-disks .js-select-all').prop('indeterminate') &&
            $('[data-guest-action=remove-disk]').is(':enabled') &&
            $('[data-guest-action=remove-interface]').is(':disabled')`);
        await open("remove-disk", "#confirm-modal");
        await check("CD-ROM selection warns only about the selected medium", `
            $('#confirm-modal .font-weight-bold').text().includes('hda') &&
            !$('#confirm-modal .font-weight-bold').text().includes('vda') &&
            $('#confirm-modal .small').text().includes('ISO')`);
        await finish("disks", "DELETE", "disk/hda", "#confirm-modal");
        await check("refresh clears device selection", `
            !$('#guest-disks :checked').length && $('[data-guest-action=remove-disk]').is(':disabled')`);
        await click("#guest-disks .js-select[value=vda]");
        await open("remove-disk", "#confirm-modal");
        await click("#confirm-modal [name=cancel-btn]");
        await waitFor("!$('.modal-backdrop').length");
        await check("cancel sends no disk removal", `fetch('/__requests').then(r => r.json()).then(list =>
            !list.some(r => r.method === "DELETE" && r.path.endsWith("/disk/vda")))`);
        await confirm("remove-disk", "disks", "DELETE", "disk/vda");
        await click("#guest-interfaces-tab");
        await open("interface");
        await waitFor("$('#guest-device-modal [data-bridge-source]').val() === 'virbr0'");
        assert.deepEqual(await finish("interfaces", "POST", "interface"),
            {source:"virbr0", model:"virtio", seq:"2", network:"net-a"});
        await open("interface");
        await evaluate("$('#guest-device-modal [name=type]').val('hostdev').trigger('change')");
        await waitFor("$('#guest-device-modal [data-sriov-source]').val() === 'vf-free'");
        assert.equal((await finish("interfaces", "POST", "interface")).type, "hostdev");
        await click("#guest-interfaces .js-select-all");
        await check("select all includes both interfaces", "$('#guest-interfaces .js-select:checked').length === 2");
        await open("remove-interface", "#confirm-modal");
        await check("one confirmation lists both selected MACs", `
            $('#confirm-modal .font-weight-bold').text().includes('52:54:00:00:00:01') &&
            $('#confirm-modal .font-weight-bold').text().includes('52:54:00:cf:c8:16')`);
        await finish("interfaces", "DELETE", "interface/52:54:00:cf:c8:16", "#confirm-modal");
        assert.deepEqual(requests.filter(r => r.method === "DELETE" && r.path.startsWith(base + "interface/"))
            .map(r => decodeURIComponent(r.path.slice(base.length))),
            ["interface/52:54:00:00:00:01", "interface/52:54:00:cf:c8:16"]);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 375, height: 820, deviceScaleFactor: 1, mobile: false}, sessionId);
        await click("#guest-snapshots-tab");
        await waitFor("$('#guest-snapshots.show.active').length");
        await check("narrow guest view keeps controls inside the page and scrolls the table", `
            document.documentElement.scrollWidth <= window.innerWidth &&
            $('#guest-snapshots .card-body-tbl').get(0).scrollWidth > $('#guest-snapshots .card-body-tbl').innerWidth()`);
        await open("snapshot");
        await evaluate("$('#guest-device-modal [name=name]').val('../bad')");
        await click(modal + " [name=finish-btn]");
        await check("invalid snapshot stays in the form", "$('#guest-device-modal [role=alert]:visible').length === 1");
        await evaluate("$('#guest-device-modal [name=name]').val('exists')");
        await click(modal + " [name=finish-btn]");
        await waitFor("$('#guest-device-modal [role=alert]:visible').text() === 'duplicate snapshot'");
        await evaluate("$('#guest-device-modal [name=name]').val('before upgrade')");
        assert.deepEqual(await finish("snapshots", "POST", "snapshot"), {name:"before upgrade"});
        await click("#guest-snapshots .js-select-all");
        await check("multiple snapshots allow removal and disable revert", `
            $('[data-guest-action=remove-snapshot]').is(':enabled') &&
            $('[data-guest-action=revert-snapshot]').is(':disabled')`);
        await click("#guest-snapshots .js-select-all");
        await check("clearing all disables both snapshot actions", `
            !$('#guest-snapshots :checked').length && $('[data-guest-action=remove-snapshot]').is(':disabled') &&
            $('[data-guest-action=revert-snapshot]').is(':disabled')`);
        await click("#guest-snapshots .js-select[value=clean]");
        await confirm("revert-snapshot", "snapshots", "PUT", "snapshot/clean/revert");
        await click('#guest-snapshots .js-select[value="before upgrade"]');
        await confirm("remove-snapshot", "snapshots", "DELETE", "snapshot/before upgrade");
        await send("Emulation.setDeviceMetricsOverride",
            {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
        await send("Page.navigate", {url: new URL("/guest#/guests/node-a/g-1", url).href}, sessionId);
        await waitFor("$('hyper').attr('role') === 'guest' && $('#guest-snapshot-body').text().includes('clean')");
        await check("non-owner cannot select devices or change a visible guest", `
            $('[data-guest-action]').length > 0 && !$('[data-guest-action]:enabled').length &&
            !$('#guest-detail-content input:enabled').length`);
        await evaluate("location.hash = '#/guests/node-a/g-9'");
        await waitFor("$('#guest-title').text() === 'owned-1'");
        await check("owner can manage devices without raw ISO access",
            "$('[data-guest-action]:enabled').length === 3 && !$('[data-guest-action=cdrom]').length");
        await click("#guest-interfaces-tab");
        await open("interface");
        await check("owner sees only visible networks on this node and no host VF controls",
            "!$('#guest-device-modal [name=type]').length && $('#guest-device-modal [data-bridge-source] option').length === 1");
        await click(modal + " [name=finish-btn]");
        const ownerPort = "/api/v1/nodes/node-a/proxy/api/instance/g-9/interface";
        const list = await waitRequests(items => items.some(r => r.path === ownerPort), "owner interface");
        assert.deepEqual(JSON.parse(list.find(r => r.path === ownerPort).body),
            {model:"virtio", source:"virbr0", network:"net-a", seq:"1"});
        await waitFor("!$('.modal-backdrop').length && $('#guest-interfaces.show.active').length");
        await send("Page.navigate", {url: new URL("/reader#/guests/node-a/g-9", url).href}, sessionId);
        await waitFor("$('hyper').attr('scopes') === 'cluster:r' && $('#guest-snapshot-body').length");
        await check("read-only token has no device writes or selection", `
            !$('[data-guest-action]').length && !$('#guest-detail-content input:checkbox').length`);
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--detail-tabs")) {
        for (const [path, ready, refresh = "#refresh"] of [
            ["openlan", "#ol-lease", "#ol-refresh"],
            ["cluster/node-a", "#node-page-body .res-metric"],
            ["guests/node-a/g-9", "#guest-actions"],
            ["networks/node-a/net-a", "#net-overview"],
            ["datastores/node-a/store-a", "#ds-overview"],
            ["deployments/other/run-c", "#deployment-status"],
            ["environments/shared", "#env-parameters"],
        ]) {
            await evaluate(`location.hash = '#/${path}'`);
            await waitFor(`$('${ready}').length && $('${refresh}:visible').length`);
            if (path === "openlan") {
                await check("OpenLAN groups overview, account, routes and settings into cards", `
                    $('#ol-body > .card .ol-overview').length === 1 &&
                    $('#ol-account.card > #ol-lease').length === 1 &&
                    $('#ol-form > .card > .card-body-tbl > table').length === 1 &&
                    $('#ol-form > .card > .card-body #ol-apply').length === 1`);
            }
            for (const width of [375, 768, 1440]) {
                await send("Emulation.setDeviceMetricsOverride",
                    {width, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
                await check(`${path} aligns Refresh with the body at ${width}px`, `(() => {
                    const button = document.querySelector('${refresh}');
                    const body = button.closest('.card-header').nextElementSibling;
                    const right = body.getBoundingClientRect().right - parseFloat(getComputedStyle(body).paddingRight);
                    const box = button.getBoundingClientRect();
                    return box.right <= innerWidth && Math.abs(box.right - right) < 1;
                })()`);
            }
        }
        for (const [route, id] of [
            ["cluster/node-a", "node-storage"],
            ["guests/node-a/g-9", "guest-disks"],
            ["deployments/other/run-c", "env-instances"],
            ["environments/shared", "env-networks"],
        ]) {
            const tab = "#" + id + "-tab";
            await evaluate(`location.hash = '#/${route}'`);
            await waitFor(`$('${tab}:visible').length`);
            await click(tab);
            const active = `$('${tab}.active[aria-selected=true]').length &&
                document.getElementById($('${tab}').attr('aria-controls')).classList.contains('active')`;
            await waitFor(active);
            await send("Page.reload", {}, sessionId);
            await new Promise(done => setTimeout(done, 250));
            await waitFor(active);
            await check(route + " restores its selected tab and pane after reload", `
                location.hash === '#/${route}' &&
                document.getElementById($('${tab}').attr('aria-controls')).getClientRects().length > 0`);
        }
        const listFrame = selector => evaluate(`(() => {
            const frame = document.querySelector('${selector} > .card-body-tbl');
            const card = frame.closest('.card');
            const table = frame.querySelector('table');
            const box = frame.getBoundingClientRect(), outer = card.getBoundingClientRect();
            const borders = el => [getComputedStyle(el).border, getComputedStyle(el).borderRadius];
            return [outer.height, box.left - outer.left, outer.right - box.right,
                borders(card), borders(frame), getComputedStyle(table).borderBottom,
                table.rows[0].cells[0].getBoundingClientRect().width];
        })()`);
        await evaluate("location.hash = '#/networks'");
        await waitFor("$('#page-card #table-body .js-row').length === 2");
        await waitFor("$('#access-status #access-lease #ol-download').is(':visible')");
        await check("Access Network separates the summary from the panel with equal vertical insets", `(() => {
            const panel = document.querySelector('#access-network');
            const summary = panel.querySelector('#access-status');
            const body = summary.parentElement.getBoundingClientRect();
            const box = summary.getBoundingClientRect();
            const top = box.top - panel.querySelector('.card-header').getBoundingClientRect().bottom;
            return top >= 12 && Math.abs(top - (body.bottom - box.bottom)) < 1 &&
                getComputedStyle(summary).backgroundColor !== getComputedStyle(panel).backgroundColor;
        })()`);
        const networkFrame = await listFrame("#page-card > .card-body");
        for (const [path, prefix, tabs] of [
            ["datastores/node-a/store-a", "ds", ["volumes"]],
            ["networks/node-a/net-a", "net", ["ports", "leases"]],
        ]) {
            await evaluate(`location.hash = '#/${path}'`);
            await waitFor(`$('#${prefix}-overview.show.active').length`);
            for (const tab of tabs) {
                const pane = "#" + prefix + "-" + tab;
                await click(pane + "-tab");
                await waitFor(`$('${pane}.show.active').length && location.hash.endsWith('?tab=${tab}')`);
                if (tab === "volumes") {
                    await waitFor("$('#ds-volume-body tr[data-volume]').length === 3");
                    assert.deepEqual(await listFrame("#ds-volumes"), networkFrame,
                        "Volumes and Networks share card height, gutters, borders and selection width");
                    await check("volume navigation and search sit above the table and batch actions", `(() => {
                        const table = $('#ds-volumes > .card-body-tbl > .table')[0];
                        const toolbar = $('#ds-volumes > #ds-volume-path-bar.card-body-hdl')[0];
                        return toolbar.querySelectorAll('#ds-volume-up, #ds-volume-path, #ds-volume-filter').length === 3 &&
                            toolbar.nextElementSibling.id === 'ds-volume-batch' &&
                            toolbar.getBoundingClientRect().bottom < table.parentElement.getBoundingClientRect().top &&
                            getComputedStyle(table).borderBottomStyle === 'solid';
                    })()`);
                    await send("Emulation.setDeviceMetricsOverride",
                        {width: 375, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);
                    await check("scrolling a narrow volume table keeps its toolbar in place", `(() => {
                        const frame = $('#ds-volumes > .card-body-tbl')[0];
                        const filter = $('#ds-volume-filter')[0];
                        const before = filter.getBoundingClientRect();
                        frame.scrollLeft = 100;
                        return frame.scrollLeft > 0 && filter.getBoundingClientRect().left === before.left &&
                            before.left >= 0 && before.right <= innerWidth;
                    })()`);
                    await send("Emulation.setDeviceMetricsOverride",
                        {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
                }
                await click("#refresh");
                await waitFor(`$('${pane}.show.active').length`);
                await check(tab + " survives a detail refresh", `$('${pane}-tab.active').length === 1`);
                await send("Page.reload", {}, sessionId);
                await new Promise(done => setTimeout(done, 250));
                await waitFor(`$('${pane}.show.active').length`);
                await check(tab + " survives a browser reload", `$('${pane}-tab.active').length === 1`);
            }
            await click("#" + prefix + "-overview-tab");
            await waitFor(`location.hash === '#/${path}' && $('#${prefix}-overview.show.active').length`);
        }
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--list-layout")) {
        const cardHeight = "$('#page-card').outerHeight()";
        const initial = await evaluate(cardHeight);
        for (let i = 4; i <= 21; i++) {
            guests.push({...guests[0], name: "test-" + i, uuid: "g-" + i});
        }
        await click("#refresh");
        await waitFor("$('#table-body .js-row').length === 10");
        assert.equal(await evaluate(cardHeight), initial);
        await check("a page of ten guests fits without a vertical table scrollbar", `
            $('#page-card .card-body-tbl')[0].scrollHeight <= $('#page-card .card-body-tbl')[0].clientHeight`);
        await evaluate("$('#filter').val('no-match').trigger('input')");
        await waitFor("!$('#table-body .js-row').length && !$('#pager:visible').length");
        assert.equal(await evaluate(cardHeight), initial, "empty searches keep the page height");
        await evaluate("$('#filter').val('').trigger('input'); $('#page-size').val('20').trigger('change')");
        await waitFor("$('#table-body .js-row').length === 20");
        await check("larger pages expand without clipping the last row", `
            ${cardHeight} > ${initial} &&
            $('#table-body .js-row:last')[0].getBoundingClientRect().bottom <= $('#pager')[0].getBoundingClientRect().top`);
        await click("#page-next a");
        await waitFor("$('#table-body .js-row').length === 1");
        assert.equal(await evaluate(cardHeight), initial, "a short last page keeps the minimum height");
        await click("#polarstar-tabs [data-tab=cluster]");
        await waitFor("$('#cluster-updated').text().includes('Updated')");
        for (const width of [375, 768, 1440]) {
            await send("Emulation.setDeviceMetricsOverride",
                {width, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
            await check("node toolbar keeps the timestamp on one line at " + width + "px", `(() => {
                const stamp = document.querySelector('#cluster-updated');
                const range = document.createRange();
                range.selectNodeContents(stamp);
                const toolbar = stamp.closest('.list-toolbar-right');
                return range.getClientRects().length === 1 &&
                    toolbar.scrollWidth <= toolbar.clientWidth &&
                    toolbar.getBoundingClientRect().right <= innerWidth;
            })()`);
        }
        for (const [route, selector] of [
            ["cluster", "#node-body .js-node-row"], ["networks", "#table-body [data-name=net-a]"],
            ["datastores", "#table-body .js-row"], ["environments", "#table-body [data-name=shared]"],
            ["deployments", "#table-body [data-name=run-a]"], ["catalog", "#catalog-body tr"],
            ["audit", "#audit-body .js-audit-row"], ["users", "#display-table .js-user-row"],
            ["users?tab=tokens", "#users-content [data-select-row]"],
        ]) {
            await evaluate(`location.hash = '#/${route}'`);
            await waitFor(`$('${selector}').length > 0`);
            await check(route + " uses the shared list height", `(() => {
                const table = $('${selector}').closest('.card-body-tbl')[0];
                return table.closest('.card').offsetHeight === ${initial} &&
                    table.clientHeight >= 10 * 50 + table.querySelector('thead').offsetHeight &&
                    getComputedStyle(table.closest('.card-body')).maxHeight === 'none';
            })()`);
        }
        await send("Page.navigate", {url: new URL("/guest/#/tokens", url).href}, sessionId);
        await waitFor("$('#access-tokens').text().includes('guest-own')");
        await check("self-service tokens use the shared height", `$('#access-tokens .card').outerHeight() === ${initial}`);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 375, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);
        await click("#polarstar-tabs [data-tab=guests]");
        await waitFor("$('#table-body .js-row').length === 10");
        await check("narrow lists keep horizontal scrolling inside the table", `(() => {
            const table = document.querySelector('#page-card .card-body-tbl');
            return table.getBoundingClientRect().right <= innerWidth && table.scrollWidth > table.clientWidth &&
                table.clientHeight >= table.scrollHeight;
        })()`);
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    if (process.argv.includes("--env-menu")) {
        await check("Cluster follows Datastores at the end of the sidebar", `
            $('#polarstar-tabs [data-tab]').map((_, el) => el.dataset.tab).get().join(',') ===
                'dashboard,environments,catalog,guests,networks,datastores,cluster'`);
        await check("only the active VM logo is in color on the guests page", `
            $('[data-tab=guests] img').css('filter') === 'none' &&
            $('[data-tab=catalog] img').css('filter').includes('grayscale')`);
        await click("#polarstar-tabs [data-tab=dashboard]");
        await waitFor("$('#dashboard-deployments').is(':visible')");
        await check("Dashboard counts visible project deployments by state", `
            $('#dashboard-deployments .dash-card-title strong').text() === '3' &&
            ['running','shutoff','failed','creating','deleting'].map(key =>
                $('#dashboard-deployments [data-deployment-state='+key+'] strong').text()).join(',') === '1,0,1,1,0'`);
        await click("#dashboard-deployments");
        await waitFor("$('#table-body tr[data-environment=shared]').length === 2");
        const environmentHeader = await evaluate("$('#page-card .page-head').first().text().trim()");
        await check("both tabs describe Environment", `
            $('#page-card .page-head-title').text().trim() === 'Environment' &&
            $('#page-card .page-head-desc').text().includes('instances, networks and Git repositories')`);
        await check("the Environment entry remains active for the project deployments tab", `
            $('#polarstar-tabs [data-tab=environments]').attr('aria-current') === 'page' &&
            !$('#polarstar-tabs [data-tab=deployments],#env-submenu').length &&
            $('#environment-tabs .devices-tab').first().is('[data-tab=schedule]') &&
            $('#environment-tabs [data-tab=schedule] + .is-active[data-tab=deployments]').length &&
            $('#environment-tabs .devices-tab.is-active').text().trim() === 'Project Deployments'`);
        const checkEnvironmentTab = () => check("the selected dark Environment tab uses a neutral underline", `
            $('#environment-tabs .is-active').css('border-bottom-color') === $('#refresh').css('border-bottom-color') &&
            $('#environment-tabs .is-active .bi').css('color') === $('#refresh').css('color')`);
        await checkEnvironmentTab();
        const deploymentsLayout = await checkTabbedToolbar("#environment-tabs", "#filter, #refresh, #add-deployment");
        const publish = async (trigger, name, path) => {
            await click(trigger);
            await waitFor("$('#owner-modal.show').length && !$('#owner-modal').data('bs.modal')._isTransitioning");
            await check("visibility changes keep the owner fixed for " + name, `
                $('#owner-guest-name').text() === '${name}' && $('#owner-input').prop('readonly') &&
                $('#owner-visibility-private').prop('checked') && $('#owner-input').val() === 'admin'`);
            await evaluate("$('#owner-visibility-public').prop('checked', true).trigger('change')");
            await click("#owner-save");
            await waitFor("!$('#owner-modal:visible,.modal-backdrop').length");
            await waitFor(`${toastText}.includes('Visibility updated')`);
            await click('#lightstar-toast [data-text="Visibility updated"] .lstar-toast-close');
            const put = requests.findLast(r => r.method === "PUT" && r.path.endsWith("/visibility"));
            assert.equal(put.path, "/api/v1/cluster/envs/" + path + "/visibility");
            assert.deepEqual(JSON.parse(put.body), {public: true});
        };
        await check("deployment visibility is separate for each run", `
            $('#page-card thead').text().includes('Visibility') &&
            $('#table-body [data-name=run-a] .badge').text() === 'Private' &&
            $('#table-body [data-name=run-b] .badge').text() === 'Public'`);
        await evaluate("$('#filter').val('public').trigger('input')");
        await check("deployment search includes visibility", `
            $('#table-body .js-row').length === 1 && $('#table-body [data-name=run-b]').length === 1`);
        await evaluate("$('#filter').val('').trigger('input')");
        await click("#environment-tabs [data-tab=environments]");
        await waitFor("$('#table-body tr[data-name=shared]').length === 1");
        await check("parameters list shows visibility and omits deployment counts", `
            $('#page-card thead th').length === 10 && $('#page-card thead').text().includes('Visibility') &&
            !$('#page-card thead').text().includes('Deployments') &&
            $('#table-body [data-name=shared] td').length === 10 &&
            $('#table-body [data-name=shared] .badge').text() === 'Private'`);
        const shareRow = "#table-body [data-name=shared] [data-action=visibility]";
        await click(shareRow);
        await waitFor("$('#owner-modal.show select#owner-shared-to:visible option').length === 2 && !$('#owner-modal').data('bs.modal')._isTransitioning");
        await check("Private can grant only one other account read access", `
            !$('#owner-shared-to').prop('multiple') && !$('#owner-shared-to').val() &&
            !$('#owner-shared-to option[value=admin]').length && $('#owner-shared-to option[value=bob]').length &&
            $('#owner-share').text().includes('view')`);
        await evaluate("$('#owner-shared-to').val('bob').trigger('change')");
        await click("#owner-save");
        await waitFor("!$('#owner-modal:visible,.modal-backdrop').length && $('#table-body [data-name=shared] .badge').text().includes('bob')");
        assert.deepEqual(JSON.parse(requests.findLast(r => r.path.endsWith("/visibility")).body),
            {public: false, sharedTo: "bob"});
        await click('#lightstar-toast [data-text="Visibility updated"] .lstar-toast-close');
        await click(shareRow);
        await waitFor("$('#owner-modal.show #owner-shared-to').val() === 'bob' && !$('#owner-modal').data('bs.modal')._isTransitioning");
        await evaluate("$('#owner-visibility-public').prop('checked',true).trigger('change')");
        await check("switching to public hides and clears the recipient", `
            !$('#owner-shared-to').is(':visible') && !$('#owner-shared-to').val()`);
        await evaluate("$('#owner-visibility-private').prop('checked',true).trigger('change')");
        await click("#owner-save");
        await waitFor("!$('#owner-modal:visible,.modal-backdrop').length && $('#table-body [data-name=shared] .badge').text() === 'Private'");
        assert.deepEqual(JSON.parse(requests.findLast(r => r.path.endsWith("/visibility")).body), {public:false});
        await click('#lightstar-toast [data-text="Visibility updated"] .lstar-toast-close');
        await publish(shareRow, "shared", "shared");
        await waitFor("$('#table-body [data-name=shared] .badge').text() === 'Public'");
        await checkEnvironmentTab();
        await check("dark parameter actions match Refresh", `
            $('#create').css('background-color') === $('#refresh').css('background-color')`);
        await click("#polarstar-theme");
        await waitFor("$('#create').css('background-color') !== $('#refresh').css('background-color')");
        await click("#polarstar-theme");
        await waitFor("$('#create').css('background-color') === $('#refresh').css('background-color')");
        assert.equal(await evaluate("$('#page-card .page-head').first().text().trim()"), environmentHeader);
        await check("Environment Parameters use Catalog-style tabs and show the owner and template", `
            $('#environment-tabs.devices-subnav .devices-tab.is-active').text().trim() === 'Environment Parameters' &&
            $('#table-body tr[data-name=shared]').text().includes('admin') &&
            $('#table-body tr[data-name=shared]').text().includes('ubuntu')`);
        await check("the list includes instance names and counts",
            "$('#table-body tr[data-name=shared] [data-env-instances]').text().trim().replace(/\\s+/g,' ') === '2 db, web'");
        const checkCreatePosition = () => check("Git import precedes search or shares a row with Create", `(() => {
            const rect = id => document.getElementById(id).getBoundingClientRect();
            const git = rect('env-import');
            const create = rect('create');
            return git.right <= rect('filter').left ||
                (git.top >= rect('refresh').bottom && git.right <= create.left && git.top === create.top);
        })()`);
        const parametersLayout = await checkTabbedToolbar("#environment-tabs", "#filter, #refresh, #env-import, #create");
        assert.deepEqual(parametersLayout, deploymentsLayout, "Environment tabs keep search, refresh and table aligned");
        await checkCreatePosition();
        await click("#env-import");
        await check("Git import starts with a root scan on the default branch", `
            !$('#env-import-all').is(':visible') && !$('#env-import-ref').val() &&
            !$('[data-import-json]').is(':visible') && $('#env-import-modal').text().includes('env.json') &&
            $('#env-import-modal').text().includes('env.<project>.json')`);
        await evaluate("$('#env-import-url').val('https://example.org/repo.git')");
        await click("#env-import-modal [type=submit]");
        await waitFor("$('[data-import-error]:visible').length && $('#env-import-ref:enabled').length");
        await check("no matches leaves the repository editable", "$('[data-import-error]').text().includes('repository root')");
        await evaluate("$('#env-import-ref').val('lab')");
        await click("#env-import-modal [type=submit]");
        await waitFor("$('#env-import-files [data-import-row]').length === 4");
        assert.deepEqual(JSON.parse(requests.findLast(r => r.path.endsWith('/envs/import')).body),
            {url:"https://example.org/repo.git",ref:"lab"});
        assert.equal(count(requests, "POST", "/cluster/envs/import"), 2);
        await check("env.json has a default name before its draft loads", `
            $('label[for=env-import-check-1]').text() === 'env.json' &&
            $('#env-import-check-1 ~ [data-import-name]').attr('placeholder') === 'env'`);
        await check("every file has a checkbox and invalid manifests are disabled", `
            $('[data-import-check]').length === 4 && !$('[data-import-check]:checked').length &&
            $('[data-import-row]').first().text().includes('Invalid manifest') &&
            $('#env-import-check-0').is(':disabled') && $('#env-import-modal [type=submit]').is(':disabled')`);
        await click("#env-import-all");
        await check("select all includes only eligible files", `
            $('[data-import-check]:checked').length === 3 && $('[data-import-count]').text() === '3 selected'`);
        await click("#env-import-all");
        await check("clearing the selection disables import", "$('#env-import-modal [type=submit]').is(':disabled')");
        await click("#env-import-check-2");
        await check("a partial selection marks the header checkbox indeterminate", "$('#env-import-all').prop('indeterminate')");
        await click("#env-import-check-2 ~ [data-import-edit]");
        await waitFor("$('#env-import-json-2:visible').length");
        const draft = await evaluate("JSON.parse($('#env-import-json-2').val())");
        assert.equal(draft.members[0].labels.role,"db");
        const sshDraft = {...draft, project:{url:"git@example.org:demo.git"}};
        await evaluate(`$('#env-import-json-2').val(${JSON.stringify(JSON.stringify(sshDraft))}).trigger('input')`);
        await waitFor("$('#import-key-2:visible option[value=ci-key]').length === 1");
        await click("#env-import-modal [type=submit]");
        await waitFor("$('#env-import-check-2 ~ [data-import-status]').text().includes('deploy key')");
        await check("switching imported parameters to SSH exposes the deploy key selector",
            "$('#import-key-2').is(':visible') && !$('#import-key-2').val()");
        await evaluate("$('#env-import-json-2').val('[]').trigger('input')");
        await click("#env-import-modal [type=submit]");
        await waitFor("$('[data-import-error]:visible').length === 1 && $('#env-import-modal [type=submit]:enabled').length");
        const imported = () => requests.filter(r => r.method === "POST" && r.path.endsWith("/cluster/envs"))
            .map(r => JSON.parse(r.body));
        assert.equal(imported().length, 0);
        draft.ttl = "5h";
        await evaluate(`$('#env-import-json-2').val(${JSON.stringify(JSON.stringify(draft))}).trigger('input');
            $('#env-import-check-2 ~ [data-import-name]').val('taken')`);
        await click("#env-import-check-2 ~ [data-import-edit]");
        await click("#env-import-check-3");
        await click("#env-import-modal [type=submit]");
        await waitFor("$('#env-import-check-3:disabled').length && $('#env-import-modal [type=submit]:enabled').length");
        await check("a conflict keeps the failed item selected while the next file imports", `
            $('#env-import-check-2:checked').length && $('[data-import-check]:checked').length === 1 &&
            $('#env-import-check-2 ~ [data-import-status]').text() === 'environment already exists' &&
            $('#env-import-check-3 ~ [data-import-status]').text() === 'Imported'`);
        assert.deepEqual(imported(), [{name:"taken",parameters:draft},{name:"web",parameters:{template:"web"}}]);
        await evaluate(`$('#env-import-prefix').val('team-').trigger('input');
            $('#env-import-check-2 ~ [data-import-name]').val('custom-lab').trigger('input')`);
        await check("prefix previews a rename without changing an already imported row", `
            $('#env-import-check-2 ~ [data-import-preview]:visible').text() === 'Import as team-custom-lab' &&
            $('#env-import-check-3 ~ [data-import-name]').val() === 'web' &&
            !$('#env-import-check-3 ~ [data-import-preview]').is(':visible')`);
        await evaluate("$('#env-import-prefix').val('x'.repeat(60)).trigger('input')");
        await click("#env-import-modal [type=submit]");
        await waitFor("$('#env-import-check-2 ~ [data-import-status]').text().includes('64')");
        assert.equal(imported().length, 2, "overlong combined name is rejected before saving");
        await evaluate("$('#env-import-prefix').val('lab-').trigger('input')");
        await click("#env-import-check-1");
        await click("#env-import-check-1 ~ [data-import-edit]");
        await waitFor("$('#env-import-json-1:visible').length");
        await check("changing the prefix updates both lazy and edited names exactly once", `
            $('#env-import-check-1 ~ [data-import-preview]').text() === 'Import as lab-env' &&
            $('#env-import-check-2 ~ [data-import-preview]').text() === 'Import as lab-custom-lab'`);
        await click("#env-import-modal [type=submit]");
        await waitFor("!$('#env-import-modal').length && $('#table-body tr[data-name=shared]').length");
        assert.deepEqual(imported().slice(2), [
            {name:"lab-env",parameters:{template:"ubuntu"}}, {name:"lab-custom-lab",parameters:draft},
        ]);
        assert.equal(count(requests,"POST","/deployments"),0);
        console.log("PASS retry preserves edits and excludes successful and unselected files");
        await click("#on-all");
        await check("the batch export action is labelled Export parameters",
            "$('[data-batch-action=export]').text().trim() === 'Export parameters'");
        await click('[data-batch-action="export"]');
        const batchFile = resolve(profile, "downloads", "environments.json");
        await waitRequests(() => existsSync(batchFile), "environment parameter export");
        const exported = JSON.parse(await readFile(batchFile, "utf8"));
        const sharedDraft = exported.find(item => item.name === "shared");
        const linkedDraft = exported.find(item => item.name === "other");
        assert.equal(exported.length, 2);
        assert.deepEqual(Object.keys(sharedDraft).sort(), ["name", "parameters"]);
        assert.deepEqual(sharedDraft.parameters.members[1].dataDisks, []);
        assert.equal(sharedDraft.parameters.project.auth.secretRef, "ci-key");
        assert.equal(linkedDraft.source.path, "env.other.json");
        await click("#env-import");
        await waitFor("$('#env-import-local:visible').length");
        await evaluate(`(() => {
            const data = new DataTransfer();
            data.items.add(new File([${JSON.stringify(JSON.stringify(exported))}], 'environments.json'));
            data.items.add(new File(['{"template":"test","public":true,"node":"old","members":[{"name":"a","node":"old"}]}'], 'env.raw.json'));
            data.items.add(new File(['{'], 'broken.json'));
            data.items.add(new File(['{"project":{"url":"https://user:pass@example.org/app"}}'], 'unsafe.json'));
            const input = document.querySelector('#env-import-input');
            input.files = data.files;
            input.dispatchEvent(new Event('change'));
        })()`);
        await waitFor("$('#env-import-files [data-import-row]').length === 5");
        await check("local JSON import previews valid definitions and rejects invalid or sensitive files", `
            $('[data-import-check]:checked').length === 3 &&
            $('#env-import-check-3:disabled,#env-import-check-4:disabled').length === 2 &&
            $('#env-import-files').text().includes('env.other.json') && !$('#env-import-files').text().includes('user:pass')`);
        assert.equal(imported().length, 4);
        await evaluate("$('#env-import-prefix').val('copy-').trigger('input')");
        await click("#env-import-modal [type=submit]");
        await waitFor("!$('#env-import-modal').length && $('#table-body tr[data-name=shared]').length");
        assert.deepEqual(imported().slice(4), [
            ...exported.map(item => ({...item, name: "copy-" + item.name})),
            {name: "copy-raw", parameters: {template: "test", members: [{name: "a"}]}},
        ]);
        assert.equal(count(requests, "POST", "/deployments"), 0);
        console.log("PASS local JSON round trip preserves Git sources and overrides without deploying");
        await click("#create");
        await waitFor("$('#create-modal.show #create-env-project-node:enabled option').length === 3");
        await click("#create-env-steps [data-step='1']");
        await evaluate("$('#create-env-project').val('https://example.org/app').trigger('input')");
        await click("#create-modal [data-test-project]");
        await check("multiple remote workers require a choice before testing", `
            !$('#create-env-project-node').val() &&
            $('[data-test-project]').text().trim() === 'Test access' &&
            $('[data-project-preflight-result]').text().includes('Select a test node')`);
        assert.equal(preflightRequests.length, 0);
        await click("#create-modal [name=cancel-btn]");
        await waitFor("!$('#create-modal:visible,.modal-backdrop').length");
        nodeBURL = "https://127.0.0.1:10010";
        await click("#create");
        await waitFor("$('#create-modal.show #create-env-template:enabled option').length > 0");
        await click("#create-env-add-member");
        await check("saving parameters does not ask for placement", `
            $('#create-modal [data-env-member-row]').length === 1 &&
            !$('#create-env-node,#create-modal [name=memberNode]').length`);
        await check("new parameters default to private with no reader", `
            $('#create-env-visibility').val() === 'private' && !$('#create-env-shared-to').val() &&
            $('#create-env-shared-to option[value=bob]').length === 1`);
        await evaluate(`$('#create-env-visibility').val('public').trigger('change');
            $('#create-env-name').val('auto-lab').trigger('input');
            $('#create-modal [name=memberName]').val('worker').trigger('input')`);
        await check("the parameter wizard explains public access", "$('#create-env-visibility-hint').is(':visible')");
        await click("#env-wizard-next");
        await waitFor("$('#create-env-project').is(':visible')");
        await check("Create Environment starts the repository step with Project URL and has no manifest fields", `
            $('#create-env-pane-repository input:visible').first().is('#create-env-project') &&
            !$('#create-modal [name=sourceUrl], #create-modal [name=sourceRef], #create-modal [name=sourcePath]').length`);
        const projectURL = "ssh://user@review.example.org:29418/team/app";
        const patchRef = "refs/changes/18/98518/1";
        await evaluate("document.querySelector('#create-env-project').focus()");
        await send("Input.insertText", {text: `git fetch "${projectURL}" ${patchRef} && git checkout FETCH_HEAD`}, sessionId);
        await check("a copied Gerrit checkout fills the project URL and patch set", `
            $('#create-env-project').val() === '${projectURL}' && $('#create-env-ref').val() === '${patchRef}' &&
            !$('#create-env-post').val()`);
        await click("#env-wizard-next");
        await check("the create wizard requires a deploy key for SSH", `
            !$('#create-env-pane-repository').hasClass('d-none') && $('[data-environment-error]:not(.d-none)').text().includes('deploy key')`);
        await waitFor("$('#create-env-secret option[value=ci-key]').length");
        await evaluate("$('#create-env-secret').val('ci-key').trigger('change')");
        await waitFor("$('#create-env-project-node').val() === 'node-b'");
        await check("the test node defaults to the manager host across ports and resets on reopen", `
            $('#create-env-project-node:visible option').length === 2 &&
            $('[data-test-project]').text().trim() === 'Test access (node-b)' &&
            $('#create-env-auto-node').val() === 'node-b' && !$('[data-project-preflight-result]').text()`);
        preflightFailure = true;
        await click("#create-modal [data-test-project]");
        await waitFor("$('[data-project-preflight-result]').text().includes('not reachable (node-b)')");
        assert.equal(preflightRequests.at(-1).node, "node-b");
        preflightFailure = false;
        await evaluate(`$('#create-modal [data-test-project]').trigger('click');
            $('#create-env-project-node').val('node-a').trigger('change');`);
        await waitFor("$.active === 0");
        await check("switching nodes discards late results and preserves the Gerrit ref", `
            !$('#create-env-ref option[value=main]').length && $('#create-env-ref').val() === '${patchRef}' &&
            $('[data-test-project], [data-test-auto]').toArray().every(el => el.textContent.trim() === 'Test access (node-a)') &&
            !$('[data-project-preflight-result]').text() && $('#create-env-auto-node').val() === 'node-a'`);
        await click("#create-modal [data-test-project]");
        await waitFor("$('#create-env-ref option[value=main]').length");
        assert.equal(preflightRequests.at(-1).node, "node-a");
        assert.deepEqual(preflightRequests.at(-1).body, {url: projectURL, ref: patchRef, secretRef: "ci-key", branches: true});
        await click("#env-wizard-next");
        await evaluate("document.querySelector('#create-env-auto-url').focus()");
        await send("Input.insertText", {text: 'git clone "https://review.example.org/team/auto"'}, sessionId);
        await click("#create-modal [data-test-auto]");
        await waitFor("$('[data-auto-preflight-result]').text().includes('reachable. (node-a)')");
        assert.equal(preflightRequests.at(-1).node, "node-a");
        await evaluate("$('#create-env-auto-node').val('node-b').trigger('change')");
        await check("changing the automation test node clears both branch lists and results", `
            $('#create-env-project-node').val() === 'node-b' && $('#create-env-ref').val() === '${patchRef}' &&
            $('[data-test-project], [data-test-auto]').toArray().every(el => el.textContent.trim() === 'Test access (node-b)') &&
            !$('#create-env-ref option[value=main], #create-env-auto-ref option[value=main]').length &&
            !$('[data-project-preflight-result], [data-auto-preflight-result]').text()`);
        nodeBURL = undefined;
        await click("#env-wizard-next");
        await click("#env-wizard-submit");
        await waitFor("!$('#create-modal').is(':visible')");
        const saved = JSON.parse(requests.findLast(r => r.method === "POST" && r.path.endsWith("/cluster/envs")).body);
        assert.equal(saved.public, true);
        assert.ok(!("public" in saved.parameters));
        assert.ok(!("source" in saved));
        assert.deepEqual(saved.parameters.project, {
            url: projectURL, ref: patchRef, auth: {type: "ssh_deploy_key", secretRef: "ci-key"},
            auto: {url: "https://review.example.org/team/auto"},
        });
        assert.equal(saved.parameters.members.length, 2);
        assert.ok(!("node" in saved.parameters) && saved.parameters.members.every(member => !("node" in member)));
        await waitFor(`$('#table-body a[href="#/environments/shared"]').length === 1`);
        await click('#table-body a[href="#/environments/shared"]');
        await waitFor("$('#env-actions [data-action=deploy]').length");
        await check("the detail export action is labelled Export parameters",
            "$('#env-actions [data-action=export]').text().trim() === 'Export parameters'");
        await click("#env-actions [data-action=export]");
        const singleFile = resolve(profile, "downloads", "env.shared.json");
        await waitRequests(() => existsSync(singleFile), "single environment export");
        assert.deepEqual(JSON.parse(await readFile(singleFile, "utf8")), sharedDraft);
        assert.equal(count(requests, "GET", "/envs/shared/deployments"), 0);
        await check("public parameters show their own visibility without deployments", `
            $('#env-parameters .badge').text() === 'Public' && $('#env-actions [data-action=visibility]').length &&
            $('#env-parameters .res-metric').length === 3 && !$('#env-body').text().includes('Deployments')`);
        await check("dark Deploy and Clone are neutral and Delete stays distinct", `
            ['deploy', 'clone'].every(action => $('#env-actions [data-action='+action+']').css('background-color') ===
                $('#refresh').css('background-color')) &&
            $('#env-actions [data-action=delete]').css('background-color') !== $('#refresh').css('background-color')`);
        await waitFor("$('#env-parameter-instances [data-instance-size]').first().text().includes('2 vCPU')");
        await check("template resources show memory, image and minimum disk", `
            ['2 GiB','ubuntu','10GiB'].every(x => $('#env-parameter-instances [data-instance-size]').first().text().includes(x))`);
        await check("parameter details have only the relevant guest-style tabs", `
            $('#env-detail-tabs [role=tab]').toArray().map(el => el.textContent.trim()).join('|') ===
                'Overview|Instances|Networks|Project' &&
            $('#env-overview-pane.active #env-parameters:visible').length && !$('#env-detail-content .card').length`);
        await click("#env-networks-tab");
        await click("#refresh");
        await waitFor("$('#env-networks-tab[aria-selected=true]').length && $('#env-parameter-networks:visible').length");
        await check("only the selected parameter pane is visible", "$('#env-detail-content [role=tabpanel]:visible').length === 1");
        await check("configuration details show lifetime, disk inheritance and networks without a runtime task", `
            $('#env-subtitle').text() === 'Environment Parameters' &&
            $('#env-parameters').text().includes('4h') && !$('#env-task-state').length &&
            $('#env-parameter-instances tbody tr').length === 2 &&
            ['8 GiB','role=db','Linked clone','app-net'].every(x => $('#env-parameter-instances tbody tr:first').text().includes(x)) &&
            ['None','Full clone'].every(x => $('#env-parameter-instances tbody tr:last').text().includes(x)) &&
            ['10.16.0.0/24','1450','vxlan-mesh'].every(x => $('#env-parameter-networks').text().includes(x)) &&
            $('#env-body').text().includes('~/repo') && !$('#env-body .res-overview').text().includes('—')`);
        const openPlacement = async () => {
            await click("#env-actions [data-action=deploy]");
            await waitFor("$('#environment-deploy-modal.show [data-deploy-next]:visible:enabled').length === 1");
        };
        const deploy = async () => {
            await waitFor("$('#environment-deploy-modal [data-deploy-submit]:visible:enabled').length");
            await click("#environment-deploy-modal [data-deploy-submit]");
            await waitFor("!$('#environment-deploy-modal').is(':visible') && $('#env-actions [data-action=deploy]').length");
            return JSON.parse(requests.findLast(r => r.method === "POST" && r.path.endsWith("/deployments")).body);
        };
        await openPlacement();
        assert.equal(count(requests, "GET", "/envs/shared/deployments"), 1);
        await check("a deployment from public parameters defaults to private with no reader", `
            $('#deploy-visibility').val() === 'private' && !$('#deploy-shared-to').val() &&
            $('#deploy-shared-to option[value=bob]').length === 1`);
        await check("Deploy starts with Previous disabled and Next visible", `
            $('[data-deploy-prev]').is(':disabled') && $('[data-deploy-next]').is(':visible') &&
            !$('[data-deploy-submit]').is(':visible') && $('[data-deploy-tab=basics]').hasClass('active')`);
        await check("Deploy keeps step and field markers without a separate legend", `
            $('[data-deploy-tab] .is-required').length === 2 &&
            $('[data-deploy-tab] .bi-circle').length === 2 &&
            !$('[data-deploy-legend]').length &&
            $('label[for=environment-deploy-name] .is-required').length === 1 &&
            $('label[for=deploy-template-0] .is-required').length === 1 &&
            $('label[for=deploy-node-0] .bi-circle').length === 1`);
        await check("automatic placement is the default for every instance", `
            $('[data-deploy-member]').length === 2 &&
            $('[data-deploy-member]').toArray().every(s => s.value === '' && s.options.length === 3)`);
        await check("deployment opens a copy of all resolved defaults", `
            $('#deploy-ttl').val() === '4h' && $('#deploy-template-0').val() === 'ubuntu' &&
            $('#deploy-project-ref').val() === 'main' && $('#deploy-auto-dir').val() === '.star/auto' &&
            $('#deploy-post').val() === './start' && $('#deploy-ssh-keys').val() === 'ssh-ed25519 AAAABASE'`);
        await evaluate("$('#deploy-ttl').val('8h'); $('#deploy-node-1').val('node-a')");
        await click("[data-deploy-reset]");
        await check("reset restores the copy and clears placement", "$('#deploy-ttl').val() === '4h' && !$('#deploy-node-1').val()");
        await evaluate(`$('#deploy-visibility').val('public').trigger('change');
            $('#deploy-node-0').val('node-b'); $('#deploy-node-1').val('node-a');
            $('#deploy-ttl').val('6h'); $('#deploy-clone-0').val('full'); $('#deploy-prefix-0').val('10.17.0.0/24')`);
        await check("the deployment wizard explains public access", "$('#deploy-visibility-hint').is(':visible')");
        await click("[data-deploy-next]");
        await check("Next opens the repository step without submitting", `
            $('[data-deploy-panel=project]').is(':visible') && $('[data-deploy-prev]').is(':enabled') &&
            $('label[for=deploy-project-key] .bi-circle').length === 1`);
        await evaluate(`$('#deploy-project-url').val('git fetch ${projectURL} ${patchRef} && git checkout FETCH_HEAD').trigger('input')`);
        await check("a Gerrit checkout replaces the deployment's default branch", `
            $('#deploy-project-url').val() === '${projectURL}' && $('#deploy-project-ref').val() === '${patchRef}'`);
        await check("SSH makes the deploy key required", `
            $('#deploy-project-key').prop('required') && $('label[for=deploy-project-key] .is-required').length === 1`);
        await click("[data-deploy-next]");
        await check("deploy blocks SSH repositories until a deploy key is selected",
            "$('[data-deploy-error]:visible').text().includes('deploy key')");
        await waitFor("$('#deploy-project-key option[value=ci-key]').length");
        await evaluate("$('#deploy-project-key').val('ci-key').trigger('change')");
        await click("[data-deploy-next]");
        await evaluate("$('#deploy-auto-ref').val('release')");
        await click("[data-deploy-prev]");
        await check("Previous keeps the repository URL and selected key", `
            $('[data-deploy-panel=project]').is(':visible') && $('#deploy-project-ref').val() === '${patchRef}' &&
            $('#deploy-project-key').val() === 'ci-key'`);
        await click("[data-deploy-next]");
        await click("[data-deploy-next]");
        await check("only the last step shows Deploy", `
            $('[data-deploy-submit]').is(':visible') && !$('[data-deploy-next]').is(':visible') &&
            $('[data-deploy-panel=guest]').is(':visible') && $('#deploy-auto-ref').val() === 'release'`);
        await waitFor("$('[data-deploy-submit]:enabled').length");
        await settle();
        await check("dark deployment confirmation uses the Previous button palette", `
            $('[data-deploy-submit]').css('background-color') === $('[data-deploy-prev]').css('background-color')`);
        assert.equal(count(requests, "POST", "/deployments"), 0);
        await check("saved login keys are separate from Git deploy keys", `
            $('#deployment-keys [data-saved-ssh-key] option').length === 1 &&
            $('#deployment-keys [data-saved-ssh-key]').val() === 'login-key · node-a'`);
        await click("#deployment-keys [data-add-saved-key]");
        await click("#deployment-keys [data-add-saved-key]");
        await evaluate("$('#deploy-post').val('./custom')");
        const firstRun = await deploy();
        assert.equal(firstRun.public, true);
        assert.ok(!("public" in firstRun.parameters));
        assert.deepEqual(firstRun.memberNodes,{db:"node-b",web:"node-a"});
        assert.equal(firstRun.name,"shared-1");
        assert.equal(firstRun.envId,"saved-id");
        assert.equal(firstRun.envRevision,3);
        assert.equal(firstRun.parameters.ttl,"6h");
        assert.equal(firstRun.parameters.project.url, projectURL);
        assert.equal(firstRun.parameters.project.ref, patchRef);
        assert.equal(firstRun.parameters.project.auto.ref,"release");
        assert.equal(firstRun.parameters.project.postCreate,"./custom");
        assert.equal(firstRun.parameters.project.auth.secretRef,"ci-key");
        assert.equal(firstRun.parameters.members[0].clone,"full");
        assert.deepEqual(firstRun.parameters.members[0].dataDisks,[]);
        assert.equal(firstRun.parameters.networks[0].prefix,"10.17.0.0/24");
        assert.deepEqual(firstRun.parameters.sshKeys,["ssh-ed25519 AAAABASE","ssh-ed25519 AAAALOGIN login@test"]);
        await openPlacement();
        await check("new deployments restore the original copy and forget previous placement", `
            $('[data-deploy-member]').toArray().every(s => !s.value) && $('#deploy-ttl').val() === '4h' &&
            $('#deploy-ssh-keys').val() === 'ssh-ed25519 AAAABASE' && !$('#deploy-project-key').val()`);
        await evaluate("$('#deploy-node-0').val('node-b')");
        await click("[data-deploy-auto]");
        await click('[data-deploy-tab="guest"]');
        const nextRun = await deploy();
        assert.equal(nextRun.public, false);
        assert.equal(nextRun.memberNodes, undefined);
        assert.equal(nextRun.parameters.project.ref, "main");
        assert.equal(nextRun.parameters.members[0].clone, undefined);
        assert.deepEqual(nextRun.parameters.sshKeys, ["ssh-ed25519 AAAABASE"]);
        await click("#polarstar-tabs [data-tab=environments]");
        await waitFor("location.hash === '#/deployments' && $('#add-deployment:visible').length");
        const runsBefore = count(requests, "POST", "/deployments");
        await click("#add-deployment");
        await waitFor("$('#deploy-environment:enabled option[value=shared]').length");
        await check("Add Deployment requires selecting saved parameters before editing", `
            !$('#deploy-environment').val() && $('#select-parameters-modal [type=submit]').prop('disabled') &&
            !$('#environment-deploy-modal').length`);
        await click("#select-parameters-modal [data-dismiss=modal]");
        await waitFor("!$('#select-parameters-modal,.modal-backdrop').length");
        await click("#add-deployment");
        await waitFor("$('#deploy-environment:enabled option[value=shared]').length");
        await evaluate("$('#deploy-environment').val('shared').trigger('change')");
        await click("#select-parameters-modal [type=submit]");
        await waitFor("$('#environment-deploy-modal.show #environment-deploy-name').val() === 'shared-1'");
        await check("the selected environment opens as an editable copy", `
            $('#env-deploy-title').text().includes('shared') && $('#deploy-ttl').val() === '4h' &&
            $('[data-deploy-member]').length === 2 && $('#deploy-project-ref').val() === 'main'`);
        await evaluate("$('#deploy-ttl').val('8h'); $('#environment-deploy-name').val('from-list')");
        await click('[data-deploy-tab="guest"]');
        assert.equal(count(requests, "POST", "/deployments"), runsBefore);
        await click("#environment-deploy-modal [data-deploy-submit]");
        await waitFor("!$('#environment-deploy-modal,.modal-backdrop').length");
        assert.equal(count(requests, "POST", "/deployments"), runsBefore + 1);
        const fromList = requests.findLast(r => r.method === "POST" && r.path.endsWith("/deployments"));
        assert.equal(fromList.path, "/api/v1/cluster/envs/shared/deployments");
        const copy = JSON.parse(fromList.body);
        assert.equal(copy.name, "from-list");
        assert.equal(copy.parameters.ttl, "8h");
        assert.equal(copy.envId, "saved-id");
        assert.equal(copy.envRevision, 3);
        await waitFor("$('#table-body tr[data-environment=shared]').length === 2");
        await check("inactive Guest VM and Catalog logos are muted", `
            $('.polarstar-tab-logo').filter((_, img) => getComputedStyle(img).filter.includes('grayscale')).length === 2`);
        await check("project deployments omit the Env column and keep deployment and instance links", `
            $('#page-card thead th').length === 8 &&
            $('#table-body tr[data-name=run-c] td').length === 8 &&
            !$('#table-body a[href^="#/environments/"]').length &&
            $('#table-body a[href="#/deployments/other/run-c"]').text() === 'run-c' &&
            $('#table-body tr[data-name=run-a]').text().includes('node-a') &&
            $('#table-body tr[data-name=run-a] a[href="#/guests/node-a/g-4"]').text().includes('db-2')`);
        await evaluate("$('#filter').val('no-such-run').trigger('input')");
        await check("the empty deployment row spans all eight columns",
            "$('#table-body td').attr('colspan') === '8'");
        await evaluate("$('#filter').val('other').trigger('input')");
        await waitFor("$('#table-body .js-row').length === 1");
        await click('#table-body a[href="#/deployments/other/run-c"]');
        await waitFor("$('#env-title').text() === 'run-c' && $('#env-subtitle a').length");
        await publish("#env-actions [data-action=visibility]", "run-c", "other/deployments/run-c");
        await waitFor("$('#deployment-status .badge').text() === 'Public'");
        await waitFor("$('#env-task-state').text() === 'Completed (100%)'");
        await check("deployment details lead with runtime data and identify the source revision", `
            $('#env-subtitle').text() === 'Deployment · other · v3' &&
            !$('#env-parameters,#env-body [data-deployment]').length &&
            $('#env-detail-tabs [role=tab]').toArray().map(el => el.textContent.trim()).join('|') ===
                'Overview|Instances|Networks|Project' && $('#deployment-status:visible').length &&
            ['t-1','2 / 2','node-a, node-b'].every(v => $('#deployment-status').text().includes(v))`);
        await click("#env-instances-tab");
        await check("deployment rows expose actual placement, IP, state and bootstrap logs", `
            $('#deployment-instances a[href="#/guests/node-b/g-4"]').text() === 'db-2' &&
            $('#deployment-instances [data-member-log]').length === 2 &&
            $('#deployment-instances [data-member-log]').first().text().trim() === 'Bootstrap logs' &&
            $('#deployment-instances tr:last [data-state=running]').length === 1 &&
            ['10.77.0.3','node-b','k8s-net','30 GiB'].every(v => $('#deployment-instances tr:last').text().includes(v)) &&
            $('#env-body').text().includes('10001')`);
        await click('#deployment-instances [data-member-log="env-1-b"]');
        await waitFor("$('#envLogModal.show [data-log-output]').text() === 'cloud-init <db-2>'");
        await check("deployment logs default to the selected instance's console and escape guest text", `
            $('#envLogModal [data-member-view=console]').attr('aria-pressed') === 'true' &&
            !$('#envLogModal db-2').length && $('#envLogModal [data-diag-status]').text().includes('most recent')`);
        await click("#envLogModal [data-member-view=bootstrap]");
        await waitFor("$('#envLogModal.show [data-log-output]').text() === 'run-c / env-1-b'");
        await check("Bootstrap logs identifies the selected instance",
            "$('#envLogTitle').text() === 'Bootstrap logs · env-1-b'");
        await click("#envLogModal [data-member-view=ai-report]");
        await waitFor("$('#envLogModal [data-log-output] h1').text() === 'AGREE'");
        await check("the selected guest's complete AI report opens at the top in the log viewer", `
            $('#envLogModal [data-member-view=ai-report][aria-pressed=true]').text() === 'AI report' &&
            $('#envLogModal [data-log-output]').scrollTop() === 0 &&
            $('#envLogModal [data-log-output] li').length === 90 &&
            $('#envLogModal [data-log-output]').text().includes('最后一项证据：exit 0') &&
            $('#envLogModal [data-log-output]').text().includes('<unsafe>') &&
            !$('#envLogModal unsafe').length &&
            $('#envLogModal [data-log-output] a').length === 1 &&
            $('#envLogModal [data-log-output] a').attr('href') === 'https://example.org/'`);
        const reportBox = "#envLogModal [data-log-output]";
        const checkReportContrast = async () => {
            for (const part of ["h1", "th", "td", "blockquote", "a", ".md-link-local"]) {
                await contrast(reportBox + " " + part, reportBox);
            }
            await contrast(reportBox + " td code");
            await contrast(reportBox + " pre code", reportBox + " pre");
        };
        await checkReportContrast();
        await click("#polarstar-theme");
        await settle();
        await checkReportContrast();
        console.log("PASS report tables, quotes and code stay readable in both themes");
        await evaluate("$('#envLogModal [data-log-output]').scrollTop(100)");
        deploymentReport += "\n\nUpdated evidence";
        await click("#envLogModal [data-diag-refresh]");
        await waitFor("$('#envLogModal [data-log-output]').text().includes('Updated evidence')");
        await check("report refresh preserves the reading position",
            "$('#envLogModal [data-log-output]').scrollTop() === 100");
        await click("#envLogModal [data-report-source] input");
        await check("the read-only text box contains the entire original Markdown", `
            $('#envLogModal textarea[readonly]:visible').val() === ${JSON.stringify(deploymentReport)} &&
            !$('#envLogModal [data-log-output]').is(':visible')`);
        await contrast("#envLogModal [data-report-text]");
        await click("#envLogModal [data-report-source] input");
        deploymentReport = "[查看完整 Markdown 验证报告](/repo/.star/ai-report.md)";
        await click("#envLogModal [data-diag-refresh]");
        await waitFor("$('#envLogModal [data-log-output]').text().includes('Only a link was saved')");
        await check("a legacy link-only report explains that the body is missing",
            "!$('#envLogModal [data-log-output] a, #envLogModal [data-log-output] h1').length");
        await click("#envLogModal [data-report-source] input");
        await click("#envLogModal [data-member-view=console]");
        await waitFor("$('#envLogModal [data-log-output]').text() === 'cloud-init <db-2>'");
        await contrast(reportBox);
        await click("#polarstar-theme");
        await settle();
        await check("the console returns to the transcript layout", `
            !$('#envLogModal .diag-markdown, #envLogModal textarea:visible, #envLogModal [data-report-source]:visible').length &&
            $('#envLogModal [data-log-output]').is(':visible')`);
        await click("#envLogModal [data-diag-close]");
        await click('#deployment-instances [data-member-log="env-1"]');
        await waitFor("$('#envLogModal [data-log-output]').text().includes('boot log line')");
        await click("#envLogModal [data-member-view=ai-report]");
        await waitFor("$('#envLogModal [data-log-output]').text().includes('No AI report yet')");
        await check("an absent report never shows the other guest's evidence",
            "!$('#envLogModal [data-log-output]').text().includes('AGREE') && $('#envLogModal [data-diag-refresh]').is(':enabled')");
        await click("#envLogModal [data-diag-close]");
        await check("SSH access is inside the log detail only", "!$('#deployment-instances [data-member-ssh], #guest-ssh-modal').length");
        await click("#deployment-instances tr:last-child [data-member-log]");
        await click("#envLogModal [data-member-view=ssh]");
        await waitFor("$('#envLogModal.show [data-member-ssh] [data-ssh-command]').is(':visible')");
        await send("Emulation.setDeviceMetricsOverride",
            {width: 375, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);
        await check("SSH actions fit the log detail on mobile", `
            $('#envLogModal [data-ssh-command]').width() > 100 &&
            $('#envLogModal [data-member-ssh] button').toArray().every(el => el.getBoundingClientRect().right <= innerWidth)`);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
        await check("host key repair only removes the old endpoint", `
            $('#envLogModal [data-ssh-hostkey-fix-command]').text() === "ssh-keygen -R '[10.77.0.3]:2222'"`);
        await check("SSH access uses the selected instance and its node", `
            !$('#envLogModal [data-log-output]').is(':visible') && $('.modal-backdrop').length === 1 &&
            $('#envLogModal [data-ssh-command]').val() === 'ssh -p 2222 ubuntu@10.77.0.3' &&
            $('[data-ssh-local]').attr('data-ssh-url') === 'ssh://ubuntu@10.77.0.3:2222' &&
            (() => {
                const saved = window.open;
                let target;
                window.open = url => target = new URL(url, location.href);
                try { $('[data-ssh-web]').click(); } finally { window.open = saved; }
                return target?.searchParams.get('node') === 'node-b' && target.searchParams.get('target') === '10.77.0.3:2222';
            })()`);
        await click("#envLogModal [data-member-view=console]");
        await waitFor("$('#envLogModal [data-log-output]:visible').text() === 'cloud-init <db-2>'");
        await check("leaving SSH removes its controls", "!$('#envLogModal [data-ssh-command]').length");
        await click("#envLogModal [data-diag-close]");
        await waitFor("!$('.modal-backdrop').length");
        await check("deployment actions are separate from configuration actions", `
            $('#env-actions [data-action=renew]').length === 1 &&
            !$('#env-actions [data-action=clone],#env-actions [data-action=deploy]').length`);
        await check("dark deployment actions match Refresh", `
            ['[data-action=renew]', '[data-member-log]'].every(selector =>
                $(selector).css('background-color') === $('#refresh').css('background-color'))`);
        const checkExpiry = () => check("only the expiry card shows the seven-day warning", `
            !$('#env-body .alert-warning').length &&
            $('#deployment-status [data-expiry=soon] .res-metric-label').text().trim() === 'Expires within 7 days' &&
            $('#deployment-status [data-expiry=soon]').attr('title').includes('Renew before expiry') &&
            $('#deployment-status [data-expiry=soon]').css('border-top-style') === 'solid' &&
            $('#deployment-status [data-expiry=soon]').css('border-top-color') !==
                $('#deployment-status [data-expiry=soon]').css('color')`);
        await checkExpiry();
        await click("#polarstar-theme");
        await settle();
        await checkExpiry();
        await check("light Bootstrap logs use the normal button palette", `
            $('html').attr('data-theme') === 'light' && $('#deployment-instances button').toArray().every(button =>
                ['color', 'background-color', 'border-color'].every(prop => $(button).css(prop) === $('#refresh').css(prop)))`);
        await click("#polarstar-theme");
        await send("Emulation.setDeviceMetricsOverride",
            {width: 375, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);
        await check("deployment status fits on mobile and instances scroll inside the card", `
            $('#deployment-status .res-metric').toArray().every(el => el.getBoundingClientRect().right <= innerWidth) &&
            $('#deployment-instances').css('overflow-x') === 'auto' &&
            $('#deployment-instances')[0].scrollWidth > $('#deployment-instances')[0].clientWidth &&
            $('#deployment-instances')[0].getBoundingClientRect().right <= innerWidth`);
        const renewPath = "/cluster/envs/other/deployments/run-c/renew";
        await click("#env-actions [data-action=renew]");
        await waitFor("$('#env-renew-modal.show #env-renew-days:focus').length");
        await check("renewal opens in a mobile dialog with the deployment and current expiry", `
            !$('#env-body #env-renew').length &&
            $('#env-renew-title').text() === 'Renew deployment · run-c' &&
            $('#env-renew-modal').text().includes($('#deployment-status .res-metric-value:last').text()) &&
            $('#env-renew-modal [type=submit]')[0].getBoundingClientRect().right <= innerWidth`);
        await click("#env-renew .modal-footer [data-dismiss]");
        await waitFor("!$('#env-renew-modal, .modal-backdrop').length && $('#env-actions [data-action=renew]:focus').length");
        assert.equal(count(requests, "POST", renewPath), 0);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
        await click("#env-actions [data-action=renew]");
        await check("renewal accepts only whole days between 1 and 365", `
            $('#env-renew-days').val() === '365' &&
            [0,1.5,366].every(n => !$('#env-renew-days').val(n)[0].checkValidity())`);
        await evaluate("$('#env-renew-days').val(1)");
        await click("#env-renew [type=submit]");
        await waitFor("$('#env-renew-error:visible').text().includes('extend the current expiry')");
        await check("a rejected renewal remains editable inside the dialog", `
            $('#env-renew-days:enabled').val() === '1' && !$('#env-error:visible').length`);
        await evaluate("$('#env-renew-days').val(90).trigger('input')");
        await click("#env-renew [type=submit]");
        await waitFor("!$('#env-renew-modal,.modal-backdrop').length && $('#deployment-status [data-expiry=\"\"]').length");
        assert.equal(count(requests, "POST", renewPath), 2);
        await check("renewal clears the expiry border and closes the dialog", `
            $('#env-title').text() === 'run-c' && !document.body.classList.contains('modal-open') &&
            $('#deployment-status [data-expiry]').css('border-top-style') === 'none'`);
        await click('#env-actions [data-action=delete]');
        await waitFor("$('#confirm-modal.show').text().includes('run-c')");
        await click('#confirm-modal [name=cancel-btn]');
        await waitFor("!$('#confirm-modal').is(':visible')");
        await check("cancel keeps the deployment and the configuration", `
            $('#env-title').text() === 'run-c' && $('#env-subtitle a').text() === 'other'`);
        await click("#env-subtitle a");
        await waitFor("$('#env-title').text() === 'other' && $('#env-parameters').length");
        await check("the source link opens parameters without deployment history", `
            $('[data-tab=environments]').attr('aria-current') === 'page' &&
            !$('#env-body a[href^="#/deployments/"]').length`);
        await click("#env-actions [data-action=clone]");
        await waitFor("$('#environment-clone-modal.show').is(':visible')");
        await check("cloning a manifest-backed environment uses the server copy", `
            $('#env-clone-source').val() === 'other' && $('#env-clone-name').val() === 'other-copy'`);
        await click("#environment-clone-submit");
        await waitFor("!$('#environment-clone-modal:visible,.modal-backdrop').length");
        assert.equal(count(requests, "POST", "/cluster/envs/other/clone"), 1);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 375, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);
        await click("#env-instances-tab");
        await check("detail tabs fit the viewport while wide tables scroll inside them", `
            $('#env-detail-tabs [role=tab]').length === 2 &&
            $('#env-detail-tabs [role=tab], #env-detail-content').toArray().every(el => el.getBoundingClientRect().right <= innerWidth) &&
            $('#env-parameter-instances').css('overflow-x') === 'auto' &&
            $('#env-parameter-instances')[0].scrollWidth > $('#env-parameter-instances')[0].clientWidth`);
        await openPlacement();
        await check("Previous and Next stay in view on a narrow display", `
            $('#environment-deploy-modal .modal-footer .btn:visible').length === 4 &&
            $('#environment-deploy-modal .modal-footer .btn:visible').toArray().every(button => {
                const box = button.getBoundingClientRect();
                return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
            })`);
        await evaluate("$('#deploy-node-0').val('node-b')");
        for (let i = 0; i < 3; i++) await click("[data-deploy-next]");
        const singleRun = await deploy();
        assert.equal(singleRun.name, "other-1");
        assert.equal(singleRun.node, "node-b");
        assert.equal(singleRun.parameters.template, "ubuntu");
        await click("[data-tab=catalog]");
        await waitFor("$('[data-tab=catalog]').hasClass('active')");
        await check("Catalog regains color when selected", `
            $('[data-tab=catalog] img').css('filter') === 'none' &&
            $('[data-tab=guests] img').css('filter').includes('grayscale')`);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 375, height: 800, deviceScaleFactor: 1, mobile: false}, sessionId);
        await click("#polarstar-tabs [data-tab=environments]");
        await waitFor("$('#environment-tabs a:visible').length === 3");
        await check("the sidebar opens deployments first on mobile", `
            $('#environment-tabs .is-active').is('[data-tab=deployments]') && $('#add-deployment').is(':visible') &&
            $('#add-deployment')[0].getBoundingClientRect().right <= innerWidth`);
        await click("#add-deployment");
        await waitFor("$('#deploy-environment:enabled option[value=other]').length");
        await check("parameter selection fits on mobile", `
            $('#select-parameters-modal select, #select-parameters-modal button').toArray().every(el =>
                el.getBoundingClientRect().right <= innerWidth)`);
        await evaluate("$('#deploy-environment').val('other').trigger('change')");
        await click("#select-parameters-modal [type=submit]");
        await waitFor("$('#environment-deploy-name').val() === 'other-1'");
        await click("#environment-deploy-modal .modal-footer [data-dismiss=modal]");
        await waitFor("!$('#environment-deploy-modal,.modal-backdrop').length");
        await click("#environment-tabs [data-tab=environments]");
        await waitFor("$('#create:visible').length");
        await checkCreatePosition();
        await check("narrow navigation shows all entries inside the viewport", `
            $('#environment-tabs a:visible').length === 3 &&
            $('#environment-tabs a, #env-import, #create').toArray().every(a => a.getBoundingClientRect().right <= innerWidth)`);
        await send("Emulation.setDeviceMetricsOverride",
            {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
        await send("Page.navigate", {url: new URL("/reader#/deployments/shared/run-a", url).href}, sessionId);
        await waitFor("$('#env-title').text() === 'run-a' && $('#env-subtitle a').length");
        await check("a read-only deep link selects Environments without write actions", `
            $('#polarstar-tabs [data-tab=environments]').attr('aria-current') === 'page' &&
            $('#env-subtitle').text() === 'Deployment · shared · v1' &&
            !$('#env-actions, [data-member-ssh]').length`);
        await click("#deployment-instances [data-member-log]");
        await waitFor("$('#envLogModal.show').length");
        await check("read-only logs omit SSH access", "!$('#envLogModal [data-member-view=ssh], #envLogModal [data-member-ssh]').length");
        await click("#envLogModal [data-diag-close]");
        await click("#polarstar-tabs [data-tab=environments]");
        await waitFor("$('#table-body tr[data-environment=shared]').length");
        await check("read-only users cannot add deployments", "!$('#add-deployment').length");
        await send("Page.navigate", {url: new URL("/reader#/environments", url).href}, sessionId);
        await waitFor("$('#table-body tr[data-name=shared]').length");
        await check("read-only users cannot import parameters or change visibility", `
            !$('#env-import, #table-body [data-action=visibility]').length &&
            $('#page-card thead th').length === 9 && $('#table-body [data-name=shared] .badge').text() === 'Public'`);
        await send("Page.navigate", {url: new URL("/reader#/environments/shared", url).href}, sessionId);
        await waitFor("$('#env-title').text() === 'shared' && $('#env-parameter-instances').length");
        await check("read-only users cannot clone or deploy public parameters", "!$('#env-actions').length");
        await send("Page.navigate", {url: new URL("/guest#/deployments/other/run-c", url).href}, sessionId);
        await waitFor("$('#deployment-status .badge').text() === 'Public'");
        await check("a public run grants no guest access or write controls", `
            !$('#env-actions,[data-member-log],[data-member-ssh],[data-environment-bundles],#deployment-instances a,[data-download-logs],[data-log-select],[data-log-all]').length`);
        sharedEnvironments.set("other", "guest");
        await send("Page.navigate", {url: new URL("/guest#/environments/other", url).href}, sessionId);
        await waitFor("$('#env-title').text() === 'other' && $('#env-parameter-instances').length");
        await check("a private share grants no clone, deployment or edit actions", "!$('#env-actions').length");
        sharedEnvironments.delete("other");
        publicEnvironments.add("other");
        await click("#refresh");
        await waitFor("$('#env-actions [data-action=clone]').is(':visible')");
        await click("#env-actions [data-action=clone]");
        await waitFor("$('#environment-clone-modal.show').is(':visible')");
        await click("#environment-clone-submit");
        await waitFor("!$('#environment-clone-modal:visible,.modal-backdrop').length");
        const manifestClone = requests.findLast(r => r.role === "guest" && r.method === "POST" && r.path.endsWith("/envs/other/clone"));
        assert.deepEqual(JSON.parse(manifestClone.body), {name: "other-copy"});
        publicEnvironments.delete("other");
        sharedEnvironments.set("other", "guest");
        await send("Page.navigate", {url: new URL("/guest#/environments/shared", url).href}, sessionId);
        await waitFor("$('#env-title').text() === 'shared' && $('#env-parameter-instances').length");
        await check("guests can deploy and clone another owner's public parameters without managing them", `
            $('#env-actions [data-action]').length === 3 && $('#env-actions [data-action=export]').is(':visible') &&
            $('#env-actions [data-action=deploy]').is(':visible') &&
            $('#env-actions [data-action=clone]').is(':visible')`);
        await openPlacement();
        await check("guest deployment from public parameters starts private", `
            $('#deploy-visibility').val() === 'private' && !$('#deploy-shared-to').val()`);
        await click("#environment-deploy-modal .modal-footer [data-dismiss=modal]");
        await waitFor("!$('#environment-deploy-modal,.modal-backdrop').length");
        await click("#env-actions [data-action=clone]");
        await waitFor("$('#create-modal.show #create-env-template:enabled').val() === 'ubuntu-24.04'");
        await check("cloning public parameters opens a private copy for the guest", `
            $('#create-env-name').val() === 'shared-copy' && $('#create-env-visibility').val() === 'private' &&
            !$('#create-env-shared-to').val() && $('#create-env-project').val() === 'git@example.org:app.git'`);
        await click('#create-env-steps [data-step="3"]');
        await click("#env-wizard-submit");
        await waitFor("!$('#create-modal:visible,.modal-backdrop').length");
        const guestCopy = JSON.parse(requests.findLast(r => r.role === "guest" && r.method === "POST" && r.path.endsWith("/cluster/envs")).body);
        assert.equal(guestCopy.name, "shared-copy");
        assert.equal(guestCopy.public, false);
        assert.equal(guestCopy.parameters.members.length, 2);
        await send("Page.navigate", {url: new URL("/guest#/deployments", url).href}, sessionId);
        await waitFor("$('#add-deployment').is(':visible')");
        await click("#add-deployment");
        await waitFor("$('#deploy-environment:enabled option[value=shared]').length");
        await check("the guest picker includes public parameters and excludes private shares", `
            !$('#deploy-environment option[value=other]').length && $('#deploy-environment option[value=shared]').length === 1`);
        await evaluate("$('#deploy-environment').val('shared').trigger('change')");
        await click("#select-parameters-modal [type=submit]");
        await waitFor("$('#environment-deploy-modal.show #deploy-ttl').val() === '4h'");
        await click('[data-deploy-tab="guest"]');
        await click("#environment-deploy-modal [data-deploy-submit]");
        await waitFor("!$('#environment-deploy-modal,.modal-backdrop').length");
        const guestRun = requests.findLast(r => r.role === "guest" && r.method === "POST" && r.path.endsWith("/deployments"));
        assert.equal(guestRun.path, "/api/v1/cluster/envs/shared/deployments");
        assert.equal(JSON.parse(guestRun.body).public, false);
        publicEnvironments.delete("shared");
        await click("#add-deployment");
        await waitFor("$('#select-parameters-modal [data-select-empty]').is(':visible')");
        await check("revoking public access removes the option and shows the empty link", `
            !$('#deploy-environment option[value=shared], #deploy-environment option[value=other]').length &&
            $('#select-parameters-modal [type=submit]').prop('disabled')`);
        await click("#select-parameters-modal [data-select-empty]");
        await waitFor("location.hash === '#/environments' && $('#create:visible').length && !$('.modal-backdrop').length");
        nodeBState = "unreachable";
        await click("#create");
        await waitFor("$('#create-env-project-node:enabled').val() === 'node-a'");
        await check("a guest can share with one named account without a user directory request", `
            $('#create-env-shared-to').is('input[type=text]') && !$('#create-env-shared-to').prop('multiple')`);
        assert.ok(!requests.some(r => r.role === "guest" && r.path.split("?")[0] === "/api/user"));
        await check("a guest can test on the only ready node", `
            $('#create-env-project-node option').length === 1 && $('#create-env-auto-node').val() === 'node-a' &&
            $('#create-modal [data-test-project]').text().trim() === 'Test access (node-a)'`);
        nodeBState = "ready";
        await send("Page.navigate", {url: new URL("/runner#/environments", url).href}, sessionId);
        await waitFor("$('#create:visible').length && !$('#create-modal.show').length");
        await click("#create");
        await waitFor("$('#create-modal.show input[name=projectRef]').length");
        await check("scoped tokens keep manual refs without a test node", `
            !$('#create-modal [data-preflight-node], #create-modal [data-test-project], #create-modal [data-test-auto]').length`);
        await send("Page.navigate", {url: new URL("/owner-admin#/deployments", url).href}, sessionId);
        await waitFor("location.hash === '#/dashboard' && $('#polarstar-tabs').length");
        await check("users without Env read access see neither deployment stats nor navigation", `
            !$('#dashboard-deployments, [data-tab=deployments], [data-tab=environments]').length`);
        guests[0].sharedTo = "guest";
        await send("Page.navigate", {url:new URL("/owner-admin#/guests", url).href}, sessionId);
        await waitFor("$('#table-body [data-uuid=g-1]').length");
        await check("a guest write token cannot select or operate a shared VM", `
            $('#table-body [data-uuid=g-1]').text().includes('Shared to · guest') &&
            !$('#table-body [data-uuid=g-1] .js-select, #table-body [data-uuid=g-1] [data-action]:enabled').length &&
            $('#table-body [data-uuid=g-3] .js-select').length === 1`);
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
    await waitFor("$('[data-tab=guests] img.polarstar-tab-logo').prop('naturalWidth') > 0");
    await check("the Guests rail entry and page header share the VM logo", `
        $('[data-tab=guests] img').attr('src') === '/static/images/guest-vm.svg' &&
        $('#page-card .page-mark .guest-vm-icon:visible').css('background-image').includes('/images/guest-vm.svg')`);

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
    olEnabled = false;
    await evaluate("document.documentElement.dataset.openlanEnabled = 'false'");
    await click('[data-tab="networks"]');
    await waitFor("$('#access-setup').text().includes('Connection settings') && $('#table-body .js-row').length > 0");
    await check("disabled deployments show a plain setup hint inside Access Network", `
        $('#access-network > .card-header #access-title').text().trim() === 'Access Network' &&
        $('#access-network > .card-body > #access-setup.text-muted:visible:not(.alert)').length === 1 &&
        $('#access-network').next().is('#page-card') &&
        !$('#access-status:visible,#access-console:visible,#access-vpn').length &&
        $('#access-edit:visible').text().trim() === 'Connection settings' &&
        $('#access-setup').css('background-color') === 'rgba(0, 0, 0, 0)' &&
        $('#access-setup').css('border-top-width') === '0px'`);
    await evaluate("location.hash = '#/openlan'");
    await waitFor("$('#ol-message').text().includes('Connection settings') && $('#ol-edit:visible').length && !$('#ol-refresh:visible').length");
    await check("the direct OpenLAN setup hint uses plain text", "$('#ol-message.text-muted:not(.alert)').length === 1");
    assert.ok(!requests.some(r => r.path.includes("/cluster/openlan")));
    await click("#ol-back");
    await waitFor("$('#access-edit:visible').length");
    await click("#access-edit");
    await waitFor("$('#ol-ca:visible').length && $('#ol-token').prop('required')");
    await check("OpenLAN test and save identify the manager", `
        $('#ol-connection .modal-footer [data-test-source]:visible').text().includes('PolarStar · ' + location.host)`);
    await click("#ol-save");
    await waitFor("$('#ol-feedback').text().includes('API URL and token')");
    await check("CA is optional and TLS verification is on by default",
        "!$('#ol-insecure:checked').length && !$('#ol-ca').prop('required') && !$('#ol-ca').prop('disabled')");
    assert.equal(count(requests, "PUT", "/openlan/connection"), 0);
    await evaluate(`$('#ol-url').val('https://100.100.5.254:10000'); $('#ol-token').val('test.first')`);
    await click("#ol-test");
    await waitFor("$('#ol-feedback').text().includes('Connected to polar')");
    assert.deepEqual(JSON.parse(requests.findLast(r => r.path.endsWith("/openlan/connection/test")).body),
        {url: "https://100.100.5.254:10000", token: "test.first", ca: "", insecure: false});
    await evaluate("$('#ol-ca').val('unused CA')");
    await click("#ol-insecure");
    await check("Insecure disables CA entry", "$('#ol-ca').prop('disabled')");
    await check("testing the first connection does not enable access", "$('#access-setup').is(':visible') && !$('#access-lease').length");
    await click("#ol-save");
    await waitFor("$('#access-lease').text().includes('admin@polar')");
    assert.deepEqual(JSON.parse(requests.find(r => r.method === "PUT" && r.path.endsWith("/openlan/connection")).body),
        {url: "https://100.100.5.254:10000", token: "test.first", ca: "", insecure: true});
    const afterSetup = requests.length;
    await check("Access Network and Virtual Networks have separate panels", `
        !$('#access-setup:visible').length &&
        $('#index > #access-network.card + #page-card.card').length === 1 &&
        $('#access-network > .card-header #access-title').text().trim() === 'Access Network' &&
        $('#access-network > .card-body #access-status.card').length === 1 &&
        $('#page-card > .card-header .page-head-title').text().trim() === 'Virtual networks' &&
        $('#page-card > .card-body #table-body').length === 1`);
    await check("Access Network explains private access and offers the first profile", `
        $('#access-network .page-head-desc').text().includes('private network') &&
        $('#access-network .page-head-desc').text().includes('OpenLAN') &&
        $('#access-status').text().includes('192.168.232.0/24') && $('#access-status').text().includes('192.168.251.0/24') &&
        $('#access-lease #ol-download:visible').text().trim() === 'Download profile' &&
        $('#access-lease').text().includes('24 hours') && !$('#access-lease time').length`);
    await check("Access Network shows the bridge in its own column next to published routes", `
        $('#access-status > #access-bridge + #access-routes').length === 1 &&
        $('#access-bridge').text().includes('Current bridge address') &&
        $('#access-bridge').text().includes('192.168.231.1/24') &&
        $('#access-bridge').offset().left < $('#access-routes').offset().left`);
    await check("OpenLAN Web Console opens separately while polar links to the internal page", `
        $('#access-console:visible').text().includes('OpenLAN Web Console') &&
        $('#access-console').prop('href') === 'https://' + location.hostname + ':10000/' &&
        $('#access-console').attr('target') === '_blank' && $('#access-console').attr('rel') === 'noopener noreferrer' &&
        $('#access-status a#access-vpn:not(.btn)').text() === 'polar' &&
        !$('#access-network').text().includes('Manage Access') &&
        Math.abs($('#access-title').offset().left - $('#page-card .page-head-title').offset().left) < 1 &&
        parseFloat($('#access-status').css('padding-left')) ===
            parseFloat($('#page-card thead th').first().css('padding-left')) &&
        $('#access-vpn').attr('href') === '#/openlan' && $('[href="#/openlan"]').length === 1 &&
        $('#access-edit:visible').length === 1 && !$('#ol-renew').length`);
    await click("#access-lease #ol-download");
    await waitFor("$('#ol-download-title').text() === 'Download profile'");
    await click("#ol-download-modal [data-dismiss]");
    const originalRoutes = olCurrent.routes;
    olCurrent.consoleURL = "https://console.example.org/openlan/";
    olCurrent.routes = originalRoutes.concat([1, 2, 3, 4].map(n => ({prefix: '10.10.' + n + '.0/24'})));
    await click("#refresh");
    await waitFor("$('#access-routes').text().includes('+3')");
    await check("an explicit console URL overrides the manager hostname and port",
        "$('#access-console').prop('href') === 'https://console.example.org/openlan/'");
    await check("narrow access summaries wrap route pairs and count the remaining routes", `(() => {
        const block = $('#access-routes').css('width', '220px')[0];
        const routes = block.querySelectorAll('.text-nowrap');
        return routes.length === 3 && routes[1].offsetTop > routes[0].offsetTop &&
            block.scrollWidth <= block.clientWidth && routes[0].parentElement.textContent === 'node-a · 192.168.236.0/24';
    })()`);
    olCurrent.routes = originalRoutes;
    delete olCurrent.consoleURL;
    olMissing = true;
    await click("#refresh");
    await waitFor("$('#access-state').text().includes('Network polar is missing')");
    await check("a missing network keeps the management link and clears stale profile actions", `
        $('#access-vpn:visible').text() === 'polar' && !$('#access-console[href],#access-lease,#access-bridge,#access-routes,#ol-download').length`);
    olMissing = false;
    assert.ok(!requests.slice(afterSetup).some(r => r.method !== "GET" && r.path.includes("/cluster/openlan")));
    const checkAccessButtons = selector => check("dark access actions in " + selector, `(() => {
        const buttons = $('${selector}').find('button:visible, a.btn:visible').get();
        return buttons.length > 0 && buttons.every(button => {
            const rgb = getComputedStyle(button).backgroundColor.match(/\\d+/g).slice(0, 3).map(Number);
            return button.classList.contains('btn-outline-dark') && Math.max(...rgb) < 70;
        });
    })()`);
    await click("#access-vpn");
    await waitFor("$('#ol-lease').text().includes('admin@polar')");
    await check("current bridge address is a separate overview item", `
        $('.ol-overview > div').length === 5 &&
        $('.ol-overview > div:contains("Current bridge address") strong').text() === '192.168.231.1/24' &&
        !$('.ol-overview').prev().text().includes('192.168.231.1/24')`);
    await checkAccessButtons("#openlan");
    olCurrent.bridgeAddress = "169.254.169.254/32";
    await click("#ol-edit");
    await waitFor("$('#ol-url').val() === 'https://127.0.0.1:10000'");
    await check("connection settings identify polar without disclosing stored credentials", `
        $('#ol-token').val() === '' && $('#ol-token').attr('type') === 'password' &&
        $('#ol-access-fields').text().includes('polar') && $('#ol-current-bridge:visible code').text() === '169.254.169.254/32' &&
        !$('#ol-access-fields').text().includes('192.168.231.1/24') && !$('#ol-create-box:visible').length`);
    await evaluate("$('#ol-url').val('https://switch.example.org:10000').trigger('input')");
    await check("a URL-only change explains token reuse", "$('#ol-reuse-token:visible').length === 1 && !$('#ol-token').prop('required')");
    await click("#ol-test");
    await waitFor("$('#ol-feedback').text().includes('Connected to polar')");
    assert.deepEqual(JSON.parse(requests.findLast(r => r.path.endsWith("/openlan/connection/test")).body),
        {url: "https://switch.example.org:10000", token: "", ca: "", insecure: false});
    await evaluate("$('#ol-token').val('test.replace').trigger('input')");
    await check("an explicit replacement clears the reuse notice", "!$('#ol-reuse-token:visible').length");
    await check("editing connection details clears the previous bridge", "!$('#ol-current-bridge:visible').length");
    olMissing = true;
    await click("#ol-test");
    await waitFor("$('#ol-create').is(':visible')");
    await check("only a missing network offers the creation address",
        "!$('#ol-current-bridge:visible').length && $('#ol-create').text().includes('192.168.231.1/24')");
    assert.equal(count(requests, "POST", "/connection/create"), 0);
    await checkAccessButtons("#ol-connection");
    await click("#ol-create");
    await waitFor("$('#ol-feedback').text().includes('Network created')");
    await check("the created network shows its verified bridge", "$('#ol-current-bridge:visible code').text() === '192.168.231.1/24'");
    await click("#ol-save");
    await waitFor("!$('#ol-connection').length && $('#ol-form input:checked').length === 2");
    assert.equal(JSON.parse(requests.findLast(r => r.method === "PUT" && r.path.endsWith("/openlan/connection")).body).token, "test.replace");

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
    await click("#ol-compatible");
    await click("#ol-download-modal [data-dismiss]");
    assert.equal(count(requests, "POST", "/cluster/openlan/profile"), 0);
    await click("#ol-download");
    await checkAccessButtons("#ol-download-modal");
    await check("reopening the download dialog defaults to Inline", `
        $('#ol-inline:checked').length === 1 && $('label[for=ol-inline]').text().includes('polar.ovpn')`);
    await click("#ol-issue");
    await waitFor("!$('#ol-download-modal').length");
    await waitRequests(list => count(list, "POST", "/cluster/openlan/profile") === 1 &&
        existsSync(resolve(profile, "downloads", "polar.ovpn")), "inline OpenVPN download");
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
    await check("OpenLAN shows the current client beside the account", `
        $('#ol-lease [data-vpn-login]').text().includes('OpenVPN client connected') &&
        $('#ol-lease [data-vpn-session]').text().includes('10.93.0.8')`);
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
    await check("OpenLAN offers Apply without a preview dialog", `
        $('#ol-apply:enabled').text().trim() === 'Apply' && !$('#ol-preview,#ol-review').length &&
        $('#ol-listen-hint').text().includes('all IPv4')`);
    await evaluate("$('#ol-enabled').val('off').trigger('change')");
    await check("disabling OpenVPN warns about disconnection inline",
        "$('#ol-stop-hint:visible').length === 1 && $('#ol-apply').is(':enabled')");
    await evaluate("$('#ol-enabled').val('on').trigger('change')");
    const openLANWrites = () => requests.filter(r => r.method === "PUT" && r.path.endsWith("/cluster/openlan"));
    assert.equal(openLANWrites().length, 0);
    await evaluate("$('#ol-listen').val('invalid')");
    await click("#ol-apply");
    await waitFor("$('#ol-message.alert-danger').length && $('#ol-apply').is(':enabled')");
    await check("failed apply keeps the edits and restores host policy locks", `
        $('#ol-listen').val() === 'invalid' && $('#ol-listen').is(':enabled') &&
        $('#ol-edit,#ol-refresh').filter(':enabled').length === 2 && $('#ol-snat').is(':disabled') &&
        !$('#ol-stop-hint:visible').length`);
    await evaluate("$('#ol-listen').val('100.100.5.254:1194')");
    await check("OpenLAN shows the two routes and locks the host settings", `
        $('#ol-body').text().includes('100.100.5.254:1194') &&
        $('#ol-form').text().includes('Direct') && $('#ol-form').text().includes('100.100.5.250') &&
        $('#ol-subnet').prop('readOnly') && $('#ol-snat').prop('disabled') &&
        $('#ol-snat').val() === 'openvpn' && $('#ol-snat option:selected').text() === 'scope · openvpn' &&
        $('.ol-overview').text().includes('scope · openvpn')`);
    await click('#ol-form input[value="node-b"]');
    const beforeApply = openLANWrites().length;
    await click("#ol-apply");
    await waitFor("$('#ol-form input:checked').length === 1 && $('#ol-message').hasClass('alert-success')");
    assert.equal(count(requests, "POST", "/cluster/openlan/plan"), 0);
    assert.equal(openLANWrites().length, beforeApply + 1);
    assert.deepEqual(JSON.parse(openLANWrites().at(-1).body),
        {nodes: ["node-a"], openvpnSubnet: olVPN.subnet, listen: olVPN.listen, snat: "openvpn"});
    olVisible = false;
    await click("#ol-back");
    await waitFor("location.hash === '#/networks' && $('#access-lease time').attr('datetime') === '2027-01-15T10:00:00Z'");
    await checkLeaseLayout('#access-lease');
    await check("Access Network shows the account's VPN address and local login time", `
        $('#access-lease [data-vpn-login].text-success').text().includes('OpenVPN client connected') &&
        $('#access-lease [data-vpn-session]').text().includes('10.93.0.8') &&
        $('#access-lease [data-vpn-session]').text().includes('Connected since') &&
        $('#access-lease [data-vpn-session]').text().includes('2026-12-')`);
    olLease.client = {state: "offline"};
    await click("#refresh");
    await waitFor("$('#access-lease [data-vpn-login]').text().includes('OpenVPN client disconnected')");
    await check("the client can be offline while the server is running",
        "$('#access-state').hasClass('text-success') && !$('#access-lease [data-vpn-session]').length");
    olLease.client = {state: "unknown"};
    await click("#refresh");
    await waitFor("$('#access-lease [data-vpn-login]').text().includes('status unknown')");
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
    await click("#ol-compatible");
    await check("compatible download explains both sign-in options", `
        $('#ol-compatible:checked').length === 1 &&
        ['polar.zip', 'polar.ovpn', 'polar-auto.ovpn', 'auth.txt'].every(name =>
            $('label[for=ol-compatible]').text().includes(name))`);
    await click("#ol-issue");
    await waitRequests(list => count(list, "POST", "/cluster/openlan/profile?format=compatible") === 1 &&
        existsSync(resolve(profile, "downloads", "polar.zip")), "compatible OpenVPN download");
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
    olEnabled = false;
    await click("#refresh");
    await waitFor("$('#access-network .card-body #access-setup').is(':visible')");
    await check("a disabled endpoint leaves only the setup hint in the panel", `
        !$('#access-status:visible,#access-console:visible,#access-lease').length`);
    olEnabled = true;
    olConfigured = false;
    const leaseRequests = count(requests, "GET", "/cluster/openlan/lease");
    await click("#refresh");
    await waitFor("$('#access-state').text().includes('Enter or check the OpenLAN connection settings')");
    await check("incomplete settings replace cached access details with a setup action", `
        $('#access-edit').is(':visible') && !$('#access-vpn,#access-console[href],#access-pool,#access-lease,#access-routes').length`);
    assert.equal(count(requests, "GET", "/cluster/openlan/lease"), leaseRequests);
    await click("#access-edit");
    await waitFor("$('#ol-url').val() === 'https://127.0.0.1:10000'");
    await check("unavailable settings show neither a stale bridge nor creation actions",
        "!$('#ol-current-bridge:visible,#ol-create-box:visible').length && $('#ol-test').is(':enabled')");
    await evaluate("$('#ol-token').val('test.setup')");
    await click("#ol-save");
    await waitFor("!$('#ol-connection').length && $('#access-console:visible').length && $('#access-lease time').length");
    console.log("PASS OpenLAN applies route changes directly");
    if (process.argv.includes("--openlan")) {
        await send("Page.navigate", {url: guestUrl.replace("#/guests", "#/networks")}, sessionId);
        await waitFor("$('#access-lease #ol-download').is(':visible') && $('#access-lease').text().includes('guest@polar')");
        await check("guest Access Network exposes only the signed-in account", `
            $('#access-title').text() === 'Access Network' && !$('#access-lease').text().includes('admin@polar') &&
            !$('#access-edit,#access-console,#access-vpn,#access-bridge,#access-routes,#ol-renew,#create').length`);
        await click("#ol-download");
        await check("the default download explains password reset and renewal", `
            $('#ol-inline').is(':checked') && $('#ol-download-modal .text-warning').text().includes('resets your VPN password') &&
            $('#ol-download-modal').text().includes('cancel and select Renew') && $('#ol-issue').text().includes('new password')`);
        await click("#ol-compatible");
        await click("#ol-issue");
        await waitFor("$('#access-lease #ol-renew').is(':visible:enabled') && !$('#ol-download-modal').length");
        await check("guest can download again and view the personal VPN address", `
            $('#ol-download').is(':visible') && $('#access-lease [data-vpn-session]').text().includes('10.93.0.8')`);
        await click("#ol-renew");
        await evaluate("$('#ol-renew-date').val('2027-01-15').trigger('input')");
        await click("#ol-renew-confirm");
        await waitFor("$('#access-lease time').attr('datetime') === '2027-01-15T10:00:00Z'");
        guestLease.canDownload = false;
        await click("#refresh");
        await waitFor("$('#access-lease').text().includes('Contact your administrator') && !$('#ol-download').length");
        await evaluate("location.hash = '#/openlan'");
        await waitFor("location.hash === '#/dashboard'");
        const guestVPN = requests.filter(r => r.role === "guest" && r.path.includes("/cluster/openlan"));
        assert.deepEqual(guestVPN.filter(r => r.method === "POST").map(r => r.path), [
            "/api/v1/cluster/openlan/profile?format=compatible", "/api/v1/cluster/openlan/lease/renew"]);
        assert.ok(guestVPN.every(r => r.method === "POST" || r.path === "/api/v1/cluster/openlan/lease"));
        await send("Page.navigate", {url: new URL("/owner-admin#/networks", url).href}, sessionId);
        await waitFor("$('#table-body .js-row').length > 0 && location.hash === '#/networks'");
        await check("scoped tokens do not inherit password-only VPN access", "!$('#access-network').length");
        assert.equal(browserErrors, 0, "browser exceptions");
        break checks;
    }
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
    await evaluate("location.hash = '#/datastores/node-a/store-a?tab=volumes'");
    await waitFor("$('#ds-volumes.show.active #ds-volume-body tr[data-volume]').length === 3");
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
    await waitFor(`${toastText}.includes('2 succeeded, 1 failed') && ${toastText}.includes('volume in use')`);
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
    await evaluate("location.hash = ''");
    await checkDashboard();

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

    await checkNodeInfo();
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
        $('#create-guest-memory').val() === '2' &&
        $('#create-guest-start').prop('checked') === true &&
        $('#create-modal [name=finish-btn]').prop('disabled') === false`);
    await evaluate("$('#create-guest-node').val('node-b').trigger('change')");
    await waitFor("$('#create-guest-template').val() === 'rocky-9' && " +
        "$('#create-guest-cpu').val() === '4' && $('#create-guest-memory').val() === '4'");
    await check("switching the node reloads that node's template and defaults", `
        $('#create-guest-template option').length === 1`);
    await evaluate(`$('#create-guest-name').val('web-2');
        $('#create-guest-owner').val('alice');
        $('#create-guest-cpu').val('4');
        $('#create-guest-memory').val('4');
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
        $('#guest-disks tbody tr:first-child td').eq(4).text().trim() === 'datastore@01:/db-1.img' &&
        $('#guest-disks a[href="#/datastores/node-a/datastore%4001"]').text() === 'datastore@01' &&
        $('#guest-disks tbody tr:first-child td').eq(4).find('span').text() === ':/db-1.img' &&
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
        $('#guest-ssh-modal [data-ssh-hostkey-fix-command]').text() === "ssh-keygen -R '192.168.122.10'" &&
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
        $('#create').text().includes('Create Environment') &&
        $('#table-body .js-environment-detail').length === 2 &&
        $('#table-body tr[data-name="env-1"] a.js-environment-detail').attr('href') === '#/environments/env-1' &&
        $('#table-body tr[data-name="env-2"] button.js-environment-detail').length === 1`);
    await check("environment names have no capture action", `
        !$('#table-body [data-environment-bundles]').length &&
        $('#table-body tr[data-name="env-1"] .js-environment-detail').closest('td').text().trim() === 'env-1'`);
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
        $('#env-instances-tab').text().trim() === 'Instances' &&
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
    await check("near expiry appears on the expiry card", "$('#env-body [data-expiry=soon]').text().includes('Expires within 7 days')");
    for (const width of [1440, 390]) {
        await send("Emulation.setDeviceMetricsOverride",
            {width, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
        await check("Schedule stays beside Renew and Capture evidence remains accessible at " + width + "px", `(() => {
            const renew = document.querySelector('#env-actions [data-action=renew]');
            const capture = document.querySelector('#env-actions [data-environment-bundles]');
            if (!renew || !capture || document.querySelectorAll('#env-body [data-environment-bundles]').length !== 1) return false;
            const schedule = document.querySelector('#env-actions [data-action=schedule]');
            const a = renew.getBoundingClientRect(), b = schedule.getBoundingClientRect(), c = capture.getBoundingClientRect();
            return capture.textContent.includes('Capture evidence') && c.width > 0 && c.right <= window.innerWidth &&
                a.width > 0 && b.width > 0 && Math.abs(a.top - b.top) < 1 && a.right <= b.left && b.right <= window.innerWidth;
        })()`);
    }
    await send("Emulation.setDeviceMetricsOverride",
        {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false}, sessionId);
    await click("#env-actions [data-action=renew]");
    await evaluate("$('#env-renew-days').val(90)");
    await click("#env-renew [type=submit]");
    await waitFor("$('#env-actions [data-action=renew]').length === 1 && !$('#env-body [data-expiry=soon]').length");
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
        await waitFor("$('#table-body tr[data-name=env-2]').text().includes('local-app')");
        await check("node-local capture stays in the details dialog",
            "!$('#table-body [data-environment-bundles]').length");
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
    // Both providers can stay configured; the default radio selects the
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
    await check("Catalog has a Codex auth tab with two configurable providers and a default radio", `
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
        $('#catalog-auth-panel [data-auth-active]').length === 2 &&
        $('#catalog-auth-panel [data-auth-active]:checked').length === 0 &&
        $('#catalog-auth-panel [data-auth-active]:disabled').length === 2 &&
        $('#catalog-auth-panel [data-auth-card]').length === 2 &&
        $('#catalog-auth-panel [data-auth-card]:visible').length === 2 &&
        $('#catalog-auth-panel [role=radiogroup] [data-auth-badge]').length === 2 &&
        $('#catalog-auth-panel [data-auth-card] [data-auth-badge]').length === 0 &&
        $('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-base-url=codex]').val() === 'https://api.openai.com/v1' &&
        $('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://api.deepseek.com/' &&
        $('#catalog-auth-panel [data-auth-model=deepseek]').val() === 'deepseek-flash' &&
        $('#catalog-auth-panel [data-auth-test]:visible').length === 2 &&
        $('#catalog-auth-panel [data-auth-test]:visible').toArray().every(el =>
            el.textContent.includes("Test Access") && el.textContent.includes('PolarStar · ' + location.host)) &&
        $('#catalog-auth-panel [data-auth-card]').toArray().every((el) =>
            getComputedStyle(el).borderTopColor === 'rgb(74, 74, 74)')`);
    // Every writer card carries the download action, but until a provider is
    // stored it stays disabled and clicking it must not reach the server.
    await check("unconfigured providers show a disabled Download config action", `
        $('#catalog-auth-panel [data-auth-download]').length === 2 &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 2 &&
        $('#catalog-auth-panel [data-auth-download][aria-disabled=true]').length === 2 &&
        $('#catalog-auth-panel [data-auth-download][tabindex="-1"]').length === 2 &&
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
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('aria-disabled') === 'true'`);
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
        $('#catalog-auth-panel [data-auth-download].disabled').length === 2 &&
        $('#catalog-auth-panel [data-auth-download][aria-disabled=true]').length === 2 &&
        $('#catalog-auth-panel [data-auth-active]:disabled').length === 2`);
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
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('href') === '/api/v1/catalog/auth/deepseek/download?user=admin'`);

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

    await check("both providers can be configured while DeepSeek remains the default", `
        !$('#catalog-auth-panel [data-auth-in-use=deepseek]').hasClass('d-none') &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 0 &&
        ['codex', 'deepseek'].every((id) =>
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
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://api.deepseek.com/' && " +
        "$('#catalog-auth-panel [data-auth-model=codex]').val() === 'gpt-6.3-astra' && " +
        "$('#catalog-auth-panel [data-auth-codex-mode=apikey]').prop('checked') === true");
    await check("switching the owner to a guest loads that account's empty auth and updates downloads", `
        $('#catalog-auth-panel [data-auth-card].is-active').length === 0 &&
        $('#catalog-auth-panel [data-auth-owner]').val() === 'bob' &&
        $('#catalog-auth-panel [data-auth-owner]').attr('data-auth-owner') === 'bob' &&
        $('#catalog-auth-panel [data-auth-active]:checked').length === 0 &&
        $('#catalog-auth-panel [data-auth-active]:disabled').length === 2 &&
        $('#catalog-auth-panel [data-auth-in-use]').toArray().every((el) => el.classList.contains('d-none')) &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 2 &&
        ['codex', 'deepseek'].every((id) =>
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
        "$('#catalog-auth-panel [data-auth-active=deepseek]').prop('checked') === true && " +
        "$('#catalog-auth-panel [data-auth-base-url=deepseek]').val() === 'https://ds2.example/v1' && " +
        "$('#catalog-auth-panel [data-auth-model=deepseek]').val() === 'deepseek-flash'");
    await check("switching back to the admin owner restores the admin's own auth", `
        $('#catalog-auth-panel [data-auth-owner]').val() === 'admin' &&
        $('#catalog-auth-panel [data-auth-owner]').attr('data-auth-owner') === 'admin' &&
        $('#catalog-auth-panel [data-auth-base-url=codex]').val() === 'https://api.example/v1' &&
        $('#catalog-auth-panel [data-auth-model=codex]').val() === 'gpt-6.2-sol' &&
        $('#catalog-auth-panel [data-auth-reasoning=codex]').val() === 'xhigh' &&
        $('#catalog-auth-panel [data-auth-codex-mode=apikey]').prop('checked') === true &&
        $('#catalog-auth-panel [data-auth-key=codex]').val() === '' &&
        $('#catalog-auth-panel [data-auth-key=deepseek]').val() === '' &&
        ['codex', 'deepseek'].every((id) =>
            $('#catalog-auth-panel [data-auth-download="' + id + '"]').attr('href') ===
                '/api/v1/catalog/auth/' + id + '/download?user=admin') &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 0 &&
        $('#catalog-auth-panel [data-auth-test="codex"]:visible').length === 1`);
    console.log("PASS Codex auth is per account: the admin manages the guest owner's credentials separately");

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
        $('#catalog-auth-panel [data-auth-clear=deepseek]').prop('disabled') === true &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').hasClass('disabled') &&
        $('#catalog-auth-panel [data-auth-download="deepseek"]').attr('aria-disabled') === 'true' &&
        $('#catalog-auth-panel [data-auth-download="codex"]').hasClass('disabled') === false`);
    await click("#catalog-auth-panel [data-auth-clear=\"codex\"]");
    await waitFor("$('#codex-auth-confirm').hasClass('show')");
    await click("#codex-auth-confirm [name=finish-btn]");
    await waitRequests((items) => items.some((item) => item.method === "DELETE" &&
        item.path === "/api/v1/catalog/auth/codex?user=admin"), "Codex auth clear");
    await waitFor("$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured' && " +
        "$('#catalog-auth-panel [data-auth-active]:checked').length === 0");
    await check("clearing the last provider leaves no active default and disables Clear", `
        $('#catalog-auth-panel [data-auth-card].is-active').length === 0 &&
        $('#catalog-auth-panel [data-auth-active]:disabled').length === 2 &&
        $('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Not configured' &&
        $('#catalog-auth-panel [data-auth-clear]:disabled').length === 2 &&
        $('#catalog-auth-panel [data-auth-download].disabled').length === 2 &&
        $('#catalog-auth-panel [data-auth-download][aria-disabled=true]').length === 2`);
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
    await checkTemplateForm();

    await checkImageLibrary();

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
    await check("template detail renders grouped facts and interfaces", `
        $('#catalog-detail-title').text() === 'Template details' &&
        $('#catalog-detail-body > .card').length === 3 &&
        getComputedStyle(document.querySelector('#catalog-detail-modal .modal-dialog')).width === '800px' &&
        getComputedStyle(document.querySelector('#catalog-detail-body dl')).display === 'grid' &&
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
    await check("user management is in the account menu", `
        !$('[data-tab-count=users]').length && $('#polarstar-account-menu a[href="#/users"]').length === 1`);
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
    await check("Audit is active in the account menu", `
        !$('#polarstar-tabs [data-tab=audit]').length &&
        $('#polarstar-account-menu [data-account-page=audit]').attr('aria-current') === 'page'`);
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
            "Date,User,Action,Method,URL,Target,Node,RequestId,Status,Result,Client,TokenOwner,TokenId",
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
        $('#audit-detail-modal [data-audit-detail="user"]').text() === 'admin · token:runner' &&
        $('#audit-detail-modal [data-audit-detail="tokenId"]').text() === '1234567890abcdef' &&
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

    // An admin-owned automation token has no general cluster access.
    await send("Page.navigate", {url: new URL("/runner#/users", url).href}, sessionId);
    await waitFor("location.hash === '#/environments' && $('#table-body').text().includes('env-1')");
    await check("automation login opens Environments and limits navigation to its scopes", `
        $('#polarstar-tabs .polarstar-tab').map((_, el) => el.dataset.tab).get().join(',') === 'dashboard,environments,catalog,guests,datastores,cluster' &&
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
        "$('#catalog-auth-panel [data-auth-card]').length === 2 && " +
        "$('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'admin' && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured'");
    await check("runner token manages its own Codex auth without an owner selector", `
        $('#catalog-auth-panel [data-auth-card]').length === 2 &&
        $('#catalog-auth-panel [data-auth-owner]').length === 0 &&
        $('#catalog-auth-panel [data-auth-save]').length === 2 &&
        $('#catalog-auth-panel [data-auth-clear]').length === 2 &&
        $('#catalog-auth-panel [data-auth-test]').length === 2 &&
        $('#catalog-auth-panel [data-auth-download]').length === 2 &&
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
        "$('#catalog-auth-panel [data-auth-card]').length === 2 && " +
        "$('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'guest' && " +
        "$('#catalog-auth-panel [data-auth-badge=codex]').text() === 'Not configured'");
    await check("guest owner-admin token manages its own Codex auth without an owner selector", `
        $('#catalog-auth-panel [data-auth-card]').length === 2 &&
        $('#catalog-auth-panel [data-auth-owner]').length === 0 &&
        $('#catalog-auth-panel [data-auth-save]').length === 2 &&
        $('#catalog-auth-panel [data-auth-clear]').length === 2 &&
        $('#catalog-auth-panel [data-auth-test]').length === 2 &&
        $('#catalog-auth-panel [data-auth-download]').length === 2 &&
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
        "$('#catalog-auth-panel [data-auth-card]').length === 2 && " +
        "$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured' && " +
        "$('#catalog-auth-panel [data-auth-summary=deepseek]').text().includes('https://guest.example/v1')");
    await check("guest token shell keeps Audit hidden", `
        $('#polarstar-tabs .polarstar-tab[data-tab=audit]').length === 0 &&
        $('[data-tab-count=audit]').length === 0`);
    await check("read-only guest token Codex auth tab shows a disabled Test action without writes", `
        $('#catalog-auth-panel [data-auth-card]').length === 2 &&
        $('#catalog-auth-panel [data-auth-card=deepseek]').hasClass('is-active') &&
        $('#catalog-auth-panel [role=radiogroup] [data-auth-badge=deepseek]').text() === 'Configured' &&
        $('#catalog-auth-panel [data-auth-card] [data-auth-badge]').length === 0 &&
        $('#catalog-auth-panel [data-auth-owner]').length === 0 &&
        $('#catalog-auth-panel [data-auth-download]').length === 0 &&
        $('#catalog-auth-panel [data-auth-save]').length === 0 &&
        $('#catalog-auth-panel [data-auth-clear]').length === 0 &&
        $('#catalog-auth-panel [data-auth-test]').length === 2 &&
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
        $('#polarstar-about.show h2').text() === 'Make every test reliable. Make every deployment easy.' &&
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
        $('#polarstar-tabs .polarstar-tab[data-tab=tokens]').length === 0 &&
        $('#polarstar-account-menu [data-account-page=tokens]').text().trim().includes('Access Tokens')`);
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
        $('#polarstar-account-menu #polarstar-show-about').length === 1 &&
        $('#polarstar-account-menu #polarstar-change-password').length === 1`);
    await check("guest shell exposes owner-scoped writes without the read-only chip", `
        $('#polarstar-readonly').length === 0 &&
        !document.documentElement.classList.contains('polarstar-readonly') &&
        $('#polarstar-tabs .polarstar-tab[data-tab=users]').length === 0`);
    await check("guest guests page shows all VM actions and enables only its own guest", `
        $('#create').length === 0 && $('#batch-bar').length === 1 &&
        $('#table-body .js-select').length === 1 &&
        $('#table-body .table-row-more').length === 3 &&
        $('#table-body [data-action]').length === 18 &&
        $('#table-body [data-action]:not(:disabled)').length === 4 &&
        $('#table-body tr[data-uuid=g-3] [data-action=shutdown]').prop('disabled') === false &&
        $('#table-body tr[data-uuid=g-3] [data-action=owner]').prop('disabled') === false &&
        $('#table-body tr[data-uuid=g-3] [data-action=start]').prop('disabled') === true &&
        $('#table-body tr[data-uuid=g-1] [data-action=start]').prop('disabled') === true`);
    await check("guest guests page still renders the list and all action buttons", `
        $('#table-body .js-row').length === 3 &&
        $('#table-body').closest('table').find('thead th').eq(3).text().trim() === 'Architecture' &&
        $('#table-body').closest('table').find('thead th').last().text().trim() === 'Actions' &&
        $('#table-body tr[data-uuid=g-1] td').length === 10 &&
        $('#table-body tr[data-uuid=g-1] td').eq(8).text().trim() === 'Private' &&
        $('#table-body tr[data-uuid=g-1] td').eq(3).text().trim() === 'aarch64' &&
        $('#table-body tr[data-uuid=g-3] td').eq(3).text().trim() === 'x86_64' &&
        $('#table-body').text().includes('db-1') &&
        $('#table-body a[href="#/guests/node-a/g-1"]').length === 1 &&
        $('#filter').length === 1 && $('#pager').length === 1`);
    console.log("PASS guest guests page shows disabled VM actions and full read-only data");

    await evaluate("location.hash = '#/cluster'");
    await waitFor("$('#node-body .js-node-row').length === 2 && $('#node-body').text().includes('4 / 8')");
    await check("guest cluster page hides node writes", `
        $('#add-node').length === 0 &&
        $('#node-body .table-row-more').length === 0 &&
        $('#cluster-nodes thead th').length === 10 && !$('#node-batch-buttons [data-batch-action]').length`);
    await check("guest cluster page still renders the nodes and capacity", `
        $('#node-body .js-node-row').length === 2 &&
        $('#node-body').text().includes('node-a') &&
        $('#node-body tr[data-name=node-a] .cell-node-name .node-arch').text() === 'aarch64' &&
        $('#node-body').text().includes('4 / 8') &&
        $('#node-filter').length === 1 &&
        $('#node-body tr[data-name=node-a] .js-node-detail').length === 1`);
    await checkNodeInfo();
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
    await waitFor("$('#access-lease').text().includes('guest@polar')");
    await check("guest networks page offers personal VPN access and read-only virtual networks", `
        $('#access-network').is(':visible') && !$('#access-edit,#access-vpn,#access-console,#ol-connection').length &&
        $('#create').length === 0 && $('#batch-bar').length === 1 &&
        $('#table-body .js-select').length === 2 && !$('#batch-buttons [data-batch-action]').length &&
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
        $('#batch-bar').length === 1 &&
        $('#table-body .js-select').length === 2 && !$('#batch-buttons [data-batch-action]').length &&
        $('#table-body .js-row').length === 2`);
    await evaluate("location.hash = '#/datastores/node-a/store-a'");
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 3");
    await check("guest volume selection cannot delete", `
        !$('#ds-volume-delete').length && $('#ds-volume-all').length === 1 &&
        $('#ds-volume-body .js-volume-select').length === 3 &&
        $('#ds-volume-body').text().includes('vol-1') &&
        $('#ds-volume-body tr[data-volume="vol-1"] td').length === 6 &&
        $('#ds-volume-body tr[data-volume="vol-1"]').text().includes('2026-12-13') &&
        $('#ds-volume-filter').length === 1`);
    await click('#ds-volume-body .js-volume-open[data-dir="dir-1"]');
    await waitFor("$('#ds-volume-body tr[data-volume]').length === 1 && $('#ds-volume-body').text().includes('nested.img')");
    console.log("PASS guest datastore/volume views stay browsable without deletes");

    await evaluate("location.hash = '#/environments'");
    await waitFor("$('#table-body .js-row').length === 3");
    await check("guest environments page offers create and own-row selection", `
        $('#create').length === 1 && $('#create').text().includes('Create Environment') &&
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
        $('#catalog-batch-bar').length === 1 &&
        $('#catalog-body .js-select:enabled').length === 1`);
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

    await checkGuestTemplateImages();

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
        $('#catalog-batch-bar').length === 1 &&
        !$('#catalog-batch-buttons [data-batch-action]').length &&
        $('#catalog-head #catalog-select-all').length === 1 &&
        $('#catalog-body .table-row-more').length === 0`);
    console.log("PASS guest catalog is owner-scoped and task history stays read-only");

    // A guest password session manages only its own Codex auth on the manager:
    // the auth tab appears without an owner selector and the guest's saved
    // DeepSeek record is visible.
    await evaluate("$('#catalog-tabs [data-tab=auth]').click()");
    await waitFor("!$('#catalog-auth-panel').hasClass('d-none') && " +
        "$('#catalog-auth-panel [data-auth-card]').length === 2 && " +
        "$('#catalog-auth-panel [data-auth-current-owner]').attr('data-auth-current-owner') === 'guest' && " +
        "$('#catalog-auth-panel [data-auth-badge=deepseek]').text() === 'Configured'");
    await check("guest password session manages its own Codex auth without an owner selector", `
        $('#catalog-auth-panel [data-auth-card]').length === 2 &&
        $('#catalog-auth-panel [data-auth-owner]').length === 0 &&
        $('#catalog-auth-panel [data-auth-save]').length === 2 &&
        $('#catalog-auth-panel [data-auth-clear]').length === 2 &&
        $('#catalog-auth-panel [data-auth-test]').length === 2 &&
        $('#catalog-auth-panel [data-auth-download]').length === 2 &&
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
    assert.ok(!requests.some(r => r.role === "guest" && r.path.includes("/cluster/openlan") &&
        r.path !== "/api/v1/cluster/openlan/lease"));

    await check("guest shell shows Audit in the account menu", `
        !$('#polarstar-tabs [data-tab=audit], [data-tab-count=audit]').length &&
        $('#polarstar-account-menu [data-account-page=audit]').text().includes('Audit')`);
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
