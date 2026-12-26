import {V1Api} from "./v1api.js";
import {GuestFactsApi, BundleApi} from "./automationapi.js";

// Cluster reads and operations are manager-local: the aggregated node view is
// always served by the dashboard that rendered the page, so these URLs must
// ignore the node= API host prefix (selecting a remote node only affects
// per-node pages).
const BASE = "/api/v1";

// Path/query segments are user controlled (guest uuid, network name, node
// name), so encode them before they reach the URL.
function segment(value) {
    return encodeURIComponent(String(value === undefined || value === null ? "" : value));
}

export class ClusterApi extends V1Api {
    // {
    //   silent: true,
    // }

    url(suffix) {
        return `${BASE}${suffix || ""}`;
    }

    myQuota(done, fail) {
        this.getJSON("/cluster/quota", done, fail);
    }

    userQuotas(done, fail) {
        this.getJSON("/cluster/quotas", done, fail);
    }

    dashboard(done, fail, refresh = false) {
        this.getJSON("/cluster/dashboard" + (refresh ? "?refresh=1" : ""), done, fail);
    }

    dashboardHistory(node, range, width, done, fail) {
        const query = new URLSearchParams(node ? {node, range, width} : {scope:"all", range, width});
        this.getJSON("/cluster/dashboard/history?" + query, done, fail);
    }

    certificate(node, method, body, done, fail) {
        const path = node ? `/nodes/${segment(node)}/certificate` : "/cluster/certificate";
        this.request(method, path, body, done, fail);
    }

    alertSettings(done, fail) {
        this.getJSON("/cluster/alerts/settings", done, fail);
    }

    updateAlertSettings(body, done, fail) {
        this.putJSON("/cluster/alerts/settings", body, done, fail);
    }

    testAlertSettings(username, done, fail) {
        const body = username ? {username} : {};
        this.postJSON("/cluster/alerts/settings/test", body, done, fail);
    }

    alertHistory(limit, done, fail) {
        this.getJSON(`/cluster/alerts?limit=${encodeURIComponent(limit || 30)}`, done, fail);
    }

    alertUsers(done, fail) {
        this.getJSON("/cluster/alerts/users", done, fail);
    }

    updateAlertUser(username, body, done, fail) {
        this.putJSON(`/cluster/alerts/users/${encodeURIComponent(username)}`, body, done, fail);
    }

    alertSubscription(done, fail) {
        this.getJSON("/cluster/alerts/subscription", done, fail);
    }

    updateAlertSubscription(body, done, fail) {
        this.putJSON("/cluster/alerts/subscription", body, done, fail);
    }

    testAlertSubscription(done, fail) {
        this.postJSON("/cluster/alerts/subscription/test", {}, done, fail);
    }

    // Registered nodes plus the built-in localhost node.
    nodes(done, fail) {
        this.getJSON("/nodes", done, fail);
    }

    // Register with the target node's write-only admin bearer token.
    addNode(body, done, fail) {
        this.postJSON("/nodes", body, done, fail);
    }

    // Omit token to keep the stored credential. The node name is immutable.
    // insecure=false is sent explicitly to turn TLS verification back on.
    updateNode(name, body, done, fail) {
        this.request("PATCH", `/nodes/${segment(name)}`, body, done, fail);
    }

    setHistoryInterval(name, interval, done, fail) {
        this.putJSON(`/nodes/${segment(name)}/history/interval`, {interval}, done, fail);
    }

    deleteNode(name, force, done, fail) {
        this.deleteJSON(`/nodes/${segment(name)}${force ? "?force=true" : ""}`, done, fail);
    }

    // Disable parks a node (no probes, excluded from aggregates) while keeping
    // its registration; enable probes it immediately.
    disableNode(name, done, fail) {
        this.postJSON(`/nodes/${segment(name)}/disable`, {}, done, fail);
    }

    enableNode(name, done, fail) {
        this.postJSON(`/nodes/${segment(name)}/enable`, {}, done, fail);
    }

    // Manager-side lifecycle actions. Reads keep working while draining;
    // maintenance and quarantine reject resource writes. All are idempotent.
    drainNode(name, done, fail) {
        this.postJSON(`/nodes/${segment(name)}/drain`, {}, done, fail);
    }

    undrainNode(name, done, fail) {
        this.postJSON(`/nodes/${segment(name)}/undrain`, {}, done, fail);
    }

    // enterMaintenance and exitMaintenance share one endpoint with an explicit
    // enabled flag so the body is unambiguous.
    maintenanceNode(name, enabled, done, fail) {
        this.postJSON(`/nodes/${segment(name)}/maintenance`, {enabled: enabled === true}, done, fail);
    }

    quarantineNode(name, done, fail) {
        this.postJSON(`/nodes/${segment(name)}/quarantine`, {}, done, fail);
    }

    releaseNode(name, done, fail) {
        this.postJSON(`/nodes/${segment(name)}/release`, {}, done, fail);
    }

    // The permission set of the service token the manager uses for one node.
    // The node answers /api/v1/token/self with that token, so the result never
    // carries the secret and is exactly what the node sees when it authorises
    // the manager's federation calls.
    nodeToken(name, done, fail) {
        this.getJSON(`/nodes/${segment(name)}/token`, done, fail);
    }

    // The node's last facts snapshot: CPU, memory, datastore capacity and the
    // allocation counters. The Cluster page uses it for the capacity column.
    nodeFacts(name, done, fail) {
        this.getJSON(`/nodes/${segment(name)}/facts`, done, fail);
    }

    // Instances across every reachable node. The manager caps limit at 1000;
    // the MVP table renders a single page, so ask for the maximum up front.
    instances(done, fail, {fresh = false} = {}) {
        this.getJSON("/cluster/instances?limit=1000" + (fresh ? "&fresh=1" : ""), done, fail);
    }

    // One guest. The manager resolves the UUID across nodes when node is
    // omitted; pass the node to pin the lookup or to resolve a node-scoped
    // name. The ?node= query is only appended when a node is known.
    instance(node, uuid, done, fail) {
        const query = node ? `?node=${segment(node)}` : "";
        this.getJSON(`/cluster/instances/${segment(uuid)}${query}`, done, fail);
    }

    // Guest detail reads: snapshots, the newest usage sample and the
    // SSH access bundle used by the cross-node console/SSH proxy.
    instanceSnapshots(uuid, node, done, fail) {
        this.getJSON(`/cluster/instances/${segment(uuid)}/snapshots?node=${segment(node)}`, done, fail);
    }

    // Device writes reuse the legacy node API through the manager. Each
    // variable path segment is encoded independently (including MACs).
    guestMutation(node, uuid, method, parts, body, done, fail) {
        const path = parts.map(segment).join("/");
        this.request(method, `/nodes/${segment(node)}/proxy/api/instance/${segment(uuid)}/${path}`,
            body, done, fail);
    }

    nodeBridges(node, done, fail) {
        this.getJSON(`/nodes/${segment(node)}/proxy/api/bridge`, done, fail);
    }

    nodeSRIOV(node, done, fail) {
        this.getJSON(`/nodes/${segment(node)}/proxy/api/sriov`, done, fail);
    }

    nodeISOs(node, store, done, fail) {
        this.getJSON(`/nodes/${segment(node)}/proxy/api/iso?datastore=${segment(store)}`, done, fail);
    }

    instanceUsage(uuid, node, done, fail) {
        this.getJSON(`/cluster/instances/${segment(uuid)}/usage?node=${segment(node)}`, done, fail);
    }

    instanceSSH(uuid, node, done, fail) {
        this.getJSON(`/cluster/instances/${segment(uuid)}/ssh?node=${segment(node)}`, done, fail);
    }

    // Power action on the node that owns the guest. The node is required
    // because names are node-scoped and the manager must not guess.
    instanceAction(uuid, node, action, done, fail) {
        this.postJSON(`/cluster/instances/${segment(uuid)}/action`,
            {node: node, action: action}, done, fail);
    }

    // Removes an inactive guest; an active guest is rejected with 409.
    deleteInstance(uuid, node, done, fail) {
        this.deleteJSON(`/cluster/instances/${segment(uuid)}?node=${segment(node)}`, done, fail);
    }

    // Exports one shut-off guest disk as a new image on the guest's node. The
    // manager proxies the long qemu-img conversion to the owning node.
    exportInstanceImage(uuid, node, body, done, fail) {
        this.postJSON(`/nodes/${segment(node)}/proxy/api/v1/instance/${segment(uuid)}/export`,
            body, done, fail);
    }

    // Updates the manager-side owner and public visibility of one guest. An
    // empty owner clears the assignment (legacy records normalize to admin).
    setInstanceOwner(uuid, node, owner, publicValue, sharedTo, done, fail, version) {
        const body = {owner: String(owner || "").trim()};
        if (version) body.version = version;
        if (typeof publicValue === "boolean") body.public = publicValue;
        if (sharedTo) body.sharedTo = sharedTo;
        this.putJSON(`/cluster/instances/${segment(uuid)}/owner?node=${segment(node)}`, body, done, fail);
    }

    setResourceOwner(resource, id, node, owner, publicValue, sharedTo, done, fail, version) {
        const query = node ? `?node=${segment(node)}` : "";
        const body = {owner: String(owner || "").trim()};
        if (version) body.version = version;
        if (typeof publicValue === "boolean") body.public = publicValue;
        if (sharedTo) body.sharedTo = sharedTo;
        this.putJSON(`/cluster/${segment(resource)}/${segment(id)}/owner${query}`, body, done, fail);
    }

    openLAN(done, fail) {
        this.getJSON("/cluster/openlan", done, fail);
    }

    openLANLease(done, fail) {
        this.getJSON("/cluster/openlan/lease", done, fail);
    }

    renewOpenLANLease(leaseTime, renewDate, done, fail) {
        this.postJSON("/cluster/openlan/lease/renew", {leaseTime, renewDate}, done, fail);
    }

    openLANConnection(done, fail) {
        this.getJSON("/cluster/openlan/connection", done, fail);
    }

    testOpenLANConnection(body, done, fail) {
        this.postJSON("/cluster/openlan/connection/test", body, done, fail);
    }

    createOpenLANNetwork(body, done, fail) {
        this.postJSON("/cluster/openlan/connection/create", body, done, fail);
    }

    saveOpenLANConnection(body, done, fail) {
        this.putJSON("/cluster/openlan/connection", body, done, fail);
    }

    applyOpenLAN(body, done, fail) {
        this.putJSON("/cluster/openlan", body, done, fail);
    }

    // Virtual networks across every reachable node.
    networks(done, fail) {
        this.getJSON("/cluster/networks", done, fail);
    }

    // Virtual networks available on one node, including manager-owned VXLAN
    // networks with a segment on that node.
    networksForNode(node, done, fail) {
        this.getJSON(`/cluster/networks?node=${segment(node)}`, done, fail);
    }

    // One network and its detail tabs (ports, DHCP leases, traffic stats).
    network(node, name, done, fail) {
        this.getJSON(`/cluster/networks/${segment(name)}?node=${segment(node)}`, done, fail);
    }

    networkPorts(node, name, done, fail) {
        this.getJSON(`/cluster/networks/${segment(name)}/ports?node=${segment(node)}`, done, fail);
    }

    networkLeases(node, name, done, fail) {
        this.getJSON(`/cluster/networks/${segment(name)}/leases?node=${segment(node)}`, done, fail);
    }

    // range selects the chart window: 1h (default) for the sparkline, 6h or
    // 24h for the zoom dialog. The node downsamples the series per range.
    networkStats(node, name, range, done, fail) {
        const query = `node=${segment(node)}` + (range ? `&range=${segment(range)}` : "");
        this.getJSON(`/cluster/networks/${segment(name)}/stats?${query}`, done, fail);
    }

    networkAction(name, node, action, done, fail) {
        this.postJSON(`/cluster/networks/${segment(name)}/action`,
            {node: node, action: action}, done, fail);
    }

    updateNetworkDNS(name, node, body, done, fail) {
        this.putJSON(`/cluster/networks/${segment(name)}/dns?node=${segment(node)}`, body, done, fail);
    }

    deleteNetwork(name, node, done, fail, force = false, version) {
        const path = `/cluster/networks/${segment(name)}?node=${segment(node)}`;
        this.deleteJSON(path + (force ? "&force=true" : ""), done, fail, version);
    }

    // Storage pools across every reachable node.
    datastores(done, fail) {
        this.getJSON("/cluster/datastores", done, fail);
    }

    // One datastore and its detail tabs (volumes, usage stats).
    datastore(node, name, done, fail) {
        this.getJSON(`/cluster/datastores/${segment(name)}?node=${segment(node)}`, done, fail);
    }

    // directory selects one nested directory inside a directory datastore;
    // omit it (or pass a function as the third argument) for the root listing.
    datastoreVolumes(node, name, directory, done, fail) {
        if (typeof directory === "function") {
            fail = done;
            done = directory;
            directory = "";
        }
        const params = new URLSearchParams();
        params.set("node", String(node));
        if (directory) {
            params.set("directory", String(directory));
        }
        this.getJSON(`/cluster/datastores/${segment(name)}/volumes?${params.toString()}`, done, fail);
    }

    // range selects the chart window: 1h (default) for the sparkline, 6h or
    // 24h for the zoom dialog. The node downsamples the series per range.
    datastoreStats(node, name, range, done, fail) {
        const query = `node=${segment(node)}` + (range ? `&range=${segment(range)}` : "");
        this.getJSON(`/cluster/datastores/${segment(name)}/stats?${query}`, done, fail);
    }

    // Removal is routed by the manager to the node that owns the pool; the
    // node enforces the datastore write scope on its service token.
    deleteDatastore(name, node, done, fail) {
        this.deleteJSON(`/cluster/datastores/${segment(name)}?node=${segment(node)}`, done, fail);
    }

    // One volume of one datastore, routed to the node that owns the pool.
    deleteVolume(name, volume, node, directory, done, fail, force = false) {
        if (typeof directory === "function") {
            fail = done;
            done = directory;
            directory = "";
        }
        const params = new URLSearchParams();
        params.set("node", String(node));
        if (directory) {
            params.set("directory", String(directory));
        }
        if (force) params.set("force", "true");
        this.deleteJSON(
            `/cluster/datastores/${segment(name)}/volumes/${segment(volume)}?${params.toString()}`,
            done, fail);
    }

    // Catalog search and resource availability both need every page.
    // Aggregated endpoints return at most 1,000 items per request.
    catalogRows(resource, done, fail, options = {}, active = () => true) {
        const items = [];
        const errors = new Map();
        let total;
        let partial = false;
        let stale = false;
        const next = () => this[resource]({...options, limit: 1000, offset: items.length}, resp => {
            if (!active()) return;
            const page = Array.isArray(resp?.items) ? resp.items : [];
            const meta = resp?.metadata || {};
            total ??= Number(meta.total) || page.length;
            partial ||= !!meta.partial || !!resp?.errors?.length;
            stale ||= !!meta.stale;
            for (const err of resp?.errors || []) errors.set(JSON.stringify(err), err);
            items.push(...page);
            if (page.length && items.length < total) {
                next();
                return;
            }
            done({items, errors: [...errors.values()], metadata: {...meta, stale, partial: partial || items.length < total}});
        }, err => {
            if (!items.length) return fail(err);
            const message = ClusterApi.reason(err || {});
            done({items, errors: [...errors.values(), {node: "", message}], metadata: {partial: true}});
        });
        next();
    }

    // Template catalog aggregated across nodes.
    templates(options, done, fail) {
        if (typeof options === "function") {
            fail = done;
            done = options;
            options = {};
        }
        this.getJSON("/cluster/templates" + this.limitQuery(options), done, fail);
    }

    // Image catalog aggregated across nodes.
    images(options, done, fail) {
        if (typeof options === "function") {
            fail = done;
            done = options;
            options = {};
        }
        this.getJSON("/cluster/images" + this.limitQuery(options), done, fail);
    }

    // Deploy keys aggregated across nodes.
    secrets(options, done, fail) {
        if (typeof options === "function") {
            fail = done;
            done = options;
            options = {};
        }
        this.getJSON("/cluster/secrets" + this.limitQuery(options), done, fail);
    }

    // Node-local background tasks aggregated across nodes.
    nodeTasks(options, done, fail) {
        if (typeof options === "function") {
            fail = done;
            done = options;
            options = {};
        }
        this.getJSON("/cluster/node-tasks" + this.limitQuery(options), done, fail);
    }

    // Distributes deploy keys, images and guest templates to another node. The
    // PolarStar Catalog sends the whole selection at once: one group per source
    // node, each listing only the rows that node owns plus the image a template
    // references.
    // The body is {target, groups: [{source,
    // resources: ["secrets","images","templates"],
    // names: {secrets: [], images: [], templates: []}}], datastore: ""}.
    // resources/names are optional (empty = every resource); datastore only
    // applies to images and an empty value lets the manager pick the target
    // node's same-name datastore, else its first available one. A single-source
    // caller may still send {source, resources, names} instead of groups.
    // The manager validates the request, then answers 202
    // {taskId, sources, target, state:"pending"} and copies everything inside
    // that one task; follow it with task(id) until its state is done or failed.
    // The task is not cancelled by the request ending, so the dialog may close.
    copyCatalog(body, done, fail) {
        this.postJSON("/cluster/catalog/copy", body, done, fail);
    }

    limitQuery(options) {
        const params = new URLSearchParams();
        if (options?.node) params.set("node", options.node);
        for (const key of ["limit", "offset"]) {
            const value = Math.trunc(Number(options?.[key]));
            if (Number.isFinite(value) && value > 0) params.set(key, String(value));
        }
        return params.toString() ? "?" + params.toString() : "";
    }

    // Reusable Env definitions. Saving one does not create guests.
    environments(options, done, fail) {
        if (typeof options === "function") {
            fail = done;
            done = options;
            options = {};
        }
        options = options || {};
        const params = new URLSearchParams();
        if (options.node) {
            params.set("node", String(options.node));
        }
        if (Number(options.limit) > 0) {
            params.set("limit", String(Math.trunc(Number(options.limit))));
        }
        if (Number(options.offset) > 0) {
            params.set("offset", String(Math.trunc(Number(options.offset))));
        }
        const query = params.toString();
        this.getJSON(`/cluster/envs${query ? "?" + query : ""}`, done, fail);
    }

    importEnvironment(source, done, fail) {
        this.postJSON("/cluster/envs/import", source, done, fail);
    }

    // Saves {name, source?, parameters}; returns 201 and no task.
    createEnvironment(body, done, fail) {
        this.postJSON("/cluster/envs", body, done, fail);
    }

    // Repository reachability test on one node. The manager proxies the node's
    // preflight endpoint so the node resolves its own deploy key.
    environmentPreflight(node, body, done, fail) {
        this.postJSON(`/nodes/${segment(node)}/proxy/api/v1/environment/preflight`, body, done, fail);
    }

    // One reusable Env definition.
    environment(name, done, fail) {
        this.getJSON(`/cluster/envs/${segment(name)}`, done, fail);
    }

    environmentLog(name, member, done, fail) {
        const query = member ? `?member=${segment(member)}` : "";
        this.getJSON(`/cluster/environments/${segment(name)}/log${query}`, done, fail);
    }

    deployments(done, fail) {
        this.getJSON("/cluster/deployments", done, fail);
    }

    bootstrapSchedules(done, fail) {
        this.getJSON("/cluster/bootstrap/schedules", done, fail);
    }

    deleteBootstrapSchedule(name, done, fail, version) {
        this.deleteJSON(`/cluster/environments/${segment(name)}/bootstrap/schedule?scope=deployment`, done, fail, version);
    }

    environmentDeployments(name, done, fail) {
        this.getJSON(`/cluster/envs/${segment(name)}/deployments`, done, fail);
    }

    setEnvironmentVisibility(name, deployment, publicValue, sharedTo, done, fail, version) {
        const run = deployment ? `/deployments/${segment(deployment)}` : "";
        const body = {public: publicValue};
        if (version) body.version = version;
        if (sharedTo) body.sharedTo = sharedTo;
        this.putJSON(`/cluster/envs/${segment(name)}${run}/visibility`, body, done, fail);
    }

    environmentPlacement(name, done, fail) {
        this.postJSON(`/cluster/envs/${segment(name)}/placement`, {}, done, fail);
    }

    createEnvironmentDeployment(name, body, done, fail) {
        this.postJSON(`/cluster/envs/${segment(name)}/deployments`, body, done, fail);
    }

    environmentDeployment(name, deployment, done, fail) {
        this.getJSON(`/cluster/envs/${segment(name)}/deployments/${segment(deployment)}`, done, fail);
    }

    deploymentPower(name, deployment, action, targets, done, fail, version) {
        this.postJSON(`/cluster/envs/${segment(name)}/deployments/${segment(deployment)}/power`,
            {action, targets}, done, fail, version);
    }

    environmentDeploymentLog(name, deployment, member, done, fail) {
        const query = member ? `?member=${segment(member)}` : "";
        this.getJSON(`/cluster/envs/${segment(name)}/deployments/${segment(deployment)}/log${query}`, done, fail);
    }

    deleteEnvironmentDeployment(name, deployment, done, fail, version) {
        this.deleteJSON(`/cluster/envs/${segment(name)}/deployments/${segment(deployment)}`, done, fail, version);
    }

    retryEnvironmentDeployment(name, deployment, done, fail, version) {
        this.postJSON(`/cluster/envs/${segment(name)}/deployments/${segment(deployment)}/retry`, {}, done, fail, version);
    }

    renewEnvironmentDeployment(name, deployment, ttl, done, fail, version) {
        this.postJSON(`/cluster/envs/${segment(name)}/deployments/${segment(deployment)}/renew`, {ttl}, done, fail, version);
    }

    // Removes the environment and its members. The manager rejects a delete
    // with 409 while the environment is still being created.
    deleteEnvironment(name, done, fail, version) {
        this.deleteJSON(`/cluster/envs/${segment(name)}`, done, fail, version);
    }

    // Copies an environment definition to a new name; the copy is a 202 task.
    cloneEnvironment(name, newName, done, fail) {
        this.postJSON(`/cluster/envs/${segment(name)}/clone`,
            {name: newName}, done, fail);
    }

    // Retries a failed managed environment with its stored definition. The
    // manager reuses the record and queues a new ct- task, returning
    // 202 {taskId, name, state:"pending"}.
    renewEnvironment(name, ttl, done, fail) {
        this.postJSON("/cluster/environments/" + segment(name) + "/renew", {ttl}, done, fail);
    }

    retryEnvironment(name, done, fail, version) {
        this.postJSON(`/cluster/environments/${segment(name)}/retry`, {}, done, fail, version);
    }

    // Cluster tasks (ct- prefix) aggregate the member stages of an environment
    // create/clone/delete operation and catalog distribute. The method cannot
    // be named tasks(): V1Api uses this.tasks for the alert container.
    clusterTasks(done, fail) {
        this.getJSON("/cluster/tasks", done, fail);
    }

    task(id, done, fail) {
        this.getJSON(`/cluster/tasks/${segment(id)}`, done, fail);
    }

    // Creates a guest on the selected node. The body follows schema.Instance:
    // maxMem is KiB (the dialog collects GiB) and start is the string
    // "true"/"false", the same wire format as /api/v1/instance. The template is
    // applied by the node, so omitted maxCpu/maxMem fall back to its defaults.
    createInstance(body, done, fail) {
        this.postJSON("/cluster/instances", body, done, fail);
    }

    // Creates a virtual network on the selected node. mode is nat or bridge;
    // prefix is the string form ("24"), matching schema.Network. VXLAN mode
    // uses provider=vxlan-mesh and must declare dhcp:false.
    createNetwork(body, done, fail) {
        this.postJSON("/cluster/networks", body, done, fail);
    }

    // Edits the participating nodes (and optional extra remotes) of a
    // manager-owned VXLAN network.
    updateNetwork(name, body, done, fail, version) {
        this.putJSON(`/cluster/networks/${segment(name)}`, body, done, fail, version);
    }

    // Manager-side node health summary; the page uses generatedAt as the
    // "updated" timestamp.
    health(done, fail) {
        this.getJSON("/cluster/health", done, fail);
    }
}

// Guest diagnostics are node-local. The manager has no copy of the guest's
// console transcript or evidence bundles, so PolarStar reads them through the
// node proxy with the node's own service token.
export class ClusterGuestFactsApi extends GuestFactsApi {
    constructor(node) {
        super({silent: true});
        this.node = String(node || "");
    }

    url(suffix) {
        return `/api/v1/nodes/${segment(this.node)}/proxy/api/v1${suffix || ""}`;
    }
}

// Evidence bundles are stored on the node that captured them; keep bundle
// looks/downloads/deletes on the same node proxy.
export class ClusterBundleApi extends BundleApi {
    constructor(node) {
        super({silent: true});
        this.node = String(node || "");
    }

    url(suffix) {
        return `/api/v1/nodes/${segment(this.node)}/proxy/api/v1${suffix || ""}`;
    }
}
