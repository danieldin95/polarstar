import {bindDetailTabs, detailTabs} from "../widget/common/detailtabs.js";
import {mountBootstrapSchedule, mountScheduleCreator, scheduleHref, scheduleResultTone} from "../widget/automation/bootstrapschedule.js";
import {managerTaskDialog} from "./polarstar-catalog.js";
import {DeploymentActions} from "../widget/automation/deploymentlogs.js";
import {visibilityText as formatVisibility, bindVisibility, readVisibility} from "../widget/common/visibility.js";
import {embeddedSSH} from "../widget/instance/polarstarssh.js";
import {DEFAULT_DEPLOYMENT_DAYS, DEFAULT_DEPLOYMENT_TTL, EnvironmentDeployWid} from "../widget/automation/environmentdeploy.js";
import {bindResourceNodes, environmentSources, isSSHRepository, environmentKeys, environmentSource, fillKeySelect, formatInstanceLabels, IMAGE_PREFIX,
    readInstanceLabels, sourceLabel, visibilitySelect} from "../widget/automation/environmentfields.js";
import {readDataDisks, renderDataDisks} from "../widget/automation/environmentdisks.js";
import {PolarStarPage, stateClass, stateLabel} from "./polarstar-guests.js";
import {ClusterApi, ClusterGuestFactsApi} from "../api/clusterapi.js";
import {Alert} from "../lib/alert.js";
import {I18N} from "../lib/i18n.js";
import {Permission} from "../lib/permission.js";
import {hideModal} from "../lib/modal.js";
import {formatShortTime, formatTime} from "../lib/time.js";
import {Utils} from "../lib/utils.js";
import {ansiToHtml} from "../lib/ansilog.js";
import {markdownToHtml} from "../lib/markdown.js";
import {diagnosticsDialog, LOG_REFRESH_MS} from "../widget/instance/diagnostics.js";
import {EnvironmentImportWid, exportEnvironmentFiles} from "../widget/automation/environmentimport.js";
import {EnvironmentBundlesWid} from "../widget/automation/environmentbundles.js";
import {SavedSSHKeysWid} from "../widget/automation/savedsshkeys.js";
import {OwnerDialog} from "../widget/common/ownerdialog.js";

// Map provisioning and bootstrap states onto the shared guest status classes.
function environmentStateClass(state) {
    const value = String(state || "").toLowerCase();
    switch (value) {
    case "mixed":
        return "st-degraded";
    case "configured":
    case "ready":
        return "st-active";
    case "bootstrap_failed":
    case "failed":
    case "error":
        return "st-crashed";
    case "bootstrapping":
    case "creating":
    case "pending":
    case "deleting":
        return "st-building";
    default:
        return stateClass(value);
    }
}

function environmentStateLabel(state) {
    const value = String(state || "").toLowerCase();
    switch (value) {
    case "creating":
        return I18N.i("creating");
    case "deleting":
        return I18N.i("deleting");
    case "configured":
        return I18N.i("configured");
    default:
        return stateLabel(value);
    }
}

// Cluster task states are the same catalogue the task pages use; unknown
// values stay readable and are shown verbatim.
function taskStateLabel(state) {
    const value = String(state || "").toLowerCase();
    const key = `task state ${value}`;
    const text = I18N.i(key);
    return text === key ? String(state || "") : text;
}

function bootstrapProgress(bootstrap) {
    if (!bootstrap) return "";
    if (bootstrap.state === "pending") return I18N.i("bootstrap not started");
    if (bootstrap.state === "unknown") return "";
    const parts = [bootstrap.stage, taskStateLabel(bootstrap.state)];
    if (bootstrap.state === "failed") {
        parts.push(I18N.i("bootstrap exit code") + " " + bootstrap.exitCode);
    }
    return parts.filter(Boolean).join(" · ");
}

// Unique non-empty values in their original order (member node names).
function uniqueValues(values) {
    const seen = new Set();
    const result = [];
    for (const value of values) {
        const text = String(value || "");
        if (text === "" || seen.has(text)) {
            continue;
        }
        seen.add(text);
        result.push(text);
    }
    return result;
}

// The detail page and the Environments list are two routes of the same module.
// Cloning from the detail page sends the source definition to the list, where
// the shared create wizard can open pre-filled and editable.
let pendingEnvironmentClone = null;
const MAX_ENV_NETWORKS = 3;
function environmentMember(member, canReadGuest, owner) {
    member = member || {};
    const node = member.node ? String(member.node) : "";
    const instance = member.instance ? String(member.instance) : "";
    const state = member.state ? String(member.state).toLowerCase() : "";
    return {
        name: member.name ? String(member.name) : "",
        labels: member.labels || {},
        labelsText: formatInstanceLabels(member.labels),
        ip: member.ips?.length ? member.ips.join(", ") : member.ip || "",
        node,
        template: member.template ? String(member.template) : "",
        image: member.image ? String(member.image) : "",
        clone: member.clone ? String(member.clone) : "",
        dataDisks: member.dataDisks || [],
        dataDisksText: (member.dataDisks || []).map((d) => d.sizeGiB + " GiB").join(", "),
        resources: member.resources && typeof member.resources === "object" ? {...member.resources} : null,
        networksText: Array.isArray(member.networks) ? member.networks.map((net) => String(net)).join(", ") : "",
        instance,
        instanceName: member.instanceName ? String(member.instanceName) : "",
        networks: Array.isArray(member.networks) ? member.networks.map((net) => String(net)) : [],
        canSSH: Boolean(node && (Permission.canWriteGuests() || (Permission.isManagerGuestSession() &&
            (member.owner || owner) && (member.owner || owner) === $("hyper").attr("user")))),
        instanceHref: instance && state !== "deleted" && canReadGuest
            ? `#/guests/${encodeURIComponent(node)}/${encodeURIComponent(instance)}`
            : "",
        instanceText: member.instanceName ? String(member.instanceName) : instance,
        state,
        stateClass: environmentStateClass(state),
        stateLabel: environmentStateLabel(state),
        bootstrapText: bootstrapProgress(member.bootstrap),
        error: member.error ? String(member.error) : "",
    };
}

function instanceSize(cpu, memory) {
    const mib = memory || 2048;
    return `${cpu || 2} vCPU · ${mib % 1024 ? mib + " MiB" : (mib / 1024) + " GiB"}`;
}

// A template name can refer to distinct specifications on different nodes.
// Group equivalent entries without choosing a node for the environment.
function templateVariants(items) {
    const variants = new Map();
    for (const template of items) {
        const spec = instanceSize(template.defaultCpu, template.defaultMem);
        const disk = template.minDisk ? `${I18N.i("minimum disk")} ${template.minDisk}` : "";
        const source = [template.image, template.arch, disk].filter(Boolean).join(" · ");
        const key = JSON.stringify([spec, source]);
        if (!variants.has(key)) variants.set(key, {spec, source, nodes: []});
        if (template.node) variants.get(key).nodes.push(template.node);
    }
    return [...variants.values()];
}

// Show configuration defaults separately from allocated resources. In
// particular, a member with dataDisks: [] opts out of the shared disks.
function parameterDetails(item) {
    const fromGit = I18N.i("from git manifest");
    const networks = (item.networks || []).map((net, index) => ({
        name: net.name || (index ? `lab${index + 1}` : "lab"),
        provider: net.provider || "vxlan-mesh",
        prefix: net.prefix || I18N.i("automatic subnet"),
        mtu: net.mtu || 1450,
    }));
    const entries = item.members?.length ? item.members : (item.source && !item.members ? [] : [{}]);
    const rows = entries.map(member => {
        const direct = member.template || member.image;
        const template = direct ? member.template : item.template;
        const image = direct ? member.image : item.image;
        const clone = member.clone || item.clone;
        const disks = member.dataDisks ?? item.dataDisks;
        const resources = Object.keys(member.resources || {}).length ? member.resources : item.resources || {};
        const labels = item.members?.length ? member.labels : item.labels;
        return {
            name: member.name || I18N.i("deployment name"),
            template,
            source: template || (image ? sourceLabel(IMAGE_PREFIX + image) :
                I18N.i(item.source ? "from git manifest" : "select at deployment")),
            clone: !clone && item.source ? fromGit : I18N.i(clone === "full" ? "full clone" : "linked clone"),
            labels: formatInstanceLabels(labels),
            resources: template ? I18N.i("from template") : image ? instanceSize(resources.cpu, resources.mem) :
                (item.source ? fromGit : I18N.i("select at deployment")),
            disks: disks?.length ? disks.map(disk => disk.sizeGiB + " GiB").join(", ") :
                (disks == null && item.source ? fromGit : I18N.i("none")),
            networks: member.networks?.length ? member.networks.join(", ") :
                networks.map(net => net.name).join(", ") || (item.source ? fromGit : I18N.i("default network")),
        };
    });
    return {
        rows, networks,
        names: entries.map(member => member.name).filter(Boolean).join(", "),
        sources: uniqueValues(rows.map(row => row.source)).join(", ") || fromGit,
        lifetime: item.ttl || item.expiresAt || (item.source ? fromGit : DEFAULT_DEPLOYMENT_TTL),
        sshCount: item.sshKeys?.length || 0,
    };
}

function deploymentExpiry(remaining) {
    const day = 86400000;
    if (remaining <= 0) return {expiryState: "expired", expiryLabel: I18N.i("environment expired")};
    if (remaining <= 2 * day) return {expiryState: "critical", expiryLabel: I18N.i("environment expiry critical")};
    if (remaining <= 7 * day) return {expiryState: "soon", expiryLabel: I18N.i("environment expires soon")};
    return {expiryState: "", expiryLabel: I18N.i("expires")};
}

// normalizeEnvironment folds the manager's managed record (with its members)
// and the node-local aggregated item into one view model shared by the list and
// the detail views. Node names and UUIDs are URL-encoded before they become
// links, and only http(s) project URLs become anchors.
function normalizeEnvironment(item) {
    item = item || {};
    const record = item;
    if (item.parameters && typeof item.parameters === "object") {
        item = Object.assign({}, item.parameters, {
            name: item.name,
            owner: item.owner,
            public: item.public === true, sharedTo: item.sharedTo || "", version: item.version,
            deployment: false,
            revision: item.revision,
            source: item.source || null,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            state: "configured",
            managed: true,
            definition: true,
        });
    } else if (item.spec && typeof item.spec === "object") {
        item = Object.assign({}, item.spec, item, {
            managed: true,
            deployment: true,
        });
    }
    const managed = item.managed === true;
    const owner = item.owner ? String(item.owner) : "";
    const writable = Permission.canWriteEnvironments(owner);
    const canUseParameters = item.definition === true && Permission.canUseEnvironmentParameters(item);
    const visibility = item.public === true ? "public" : "private";
    const visibilityText = formatVisibility(item);
    // Public deployment access alone grants no guest, log or evidence access.
    const canReadGuest = Permission.canReadGuests() && (writable || Permission.has("cluster:r"));
    const members = (Array.isArray(item.members) ? item.members : [])
        .map((member) => environmentMember(member, canReadGuest, item.owner));
    const first = members[0] || {};
    const nodes = uniqueValues(members.map(member => member.node));
    if (!nodes.length && item.node) nodes.push(item.node);
    const node = nodes.join(", ");
    const name = item.name ? String(item.name) : "";
    const environment = item.deployment ? String(item.environment || "") : "";
    const envHref = item.detached ? "" : `#/environments/${encodeURIComponent(environment || name)}`;
    const detailHref = environment
        ? `#/deployments/${encodeURIComponent(environment)}/${encodeURIComponent(name)}` : envHref;
    const networks = Array.isArray(item.networks) ? item.networks : [];
    const template = item.template ? String(item.template) : (item.image ? String(item.image) : "");
    const project = item.project || {};
    const projectURL = project.url ? String(project.url) : "";
    const projectRef = project.ref ? String(project.ref) : "";
    const projectHref = /^https?:\/\//i.test(projectURL) ? projectURL : "";
    const projectText = projectURL
        ? `${projectURL}${projectRef ? ` @ ${projectRef}` : ""}`
        : "—";
    const instance = item.instance ? String(item.instance) : (first.instance || "");
    const instanceName = item.instanceName ? String(item.instanceName) : (first.instanceName || "");
    const instanceNode = first.node || node;
    const instanceHref = instance && first.state !== "deleted" && canReadGuest
        ? `#/guests/${encodeURIComponent(instanceNode)}/${encodeURIComponent(instance)}`
        : "";
    const instanceText = instanceName || instance || "—";
    // One entry per member instance so every view can link each guest. The
    // old single instanceText/instanceHref stay for callers that only need the
    // primary record. A node-local environment has no members, so its
    // record-level guest is the whole list; an environment with neither still
    // gets a placeholder entry so templates never need a separate branch.
    const instances = members
        .filter((member) => member.instance !== "" || member.instanceName !== "")
        .map((member) => ({
            member: member.name,
            text: member.instanceText || member.instance || "—",
            href: member.instanceHref,
            title: member.instance,
            log: managed && Boolean(member.instanceHref),
        }));
    if (instances.length === 0) {
        instances.push({
            member: "",
            text: instanceText,
            href: instanceHref,
            title: instance,
            log: false,
        });
    }
    const expiry = Date.parse(item.expiresAt);
    const createdAt = item.createdAt ? String(item.createdAt) : "";
    const state = (item.state ? String(item.state) : (first.state || "")).toLowerCase();
    // Aggregated node environments have a single guest on the record.
    // Never substitute a primary guest for a missing managed member list.
    const bundleMembers = (managed ? members : [environmentMember(item, canReadGuest)])
        .filter((member) => member.instance && member.node && member.state !== "deleted");
    const ownerSession = Permission.isManagerGuestSession() && owner === $("hyper").attr("user");
    const canCapture = bundleMembers.length > 0 && writable && (Permission.canWriteGuests() || ownerSession);
    const canReadBundles = bundleMembers.length > 0 && (canCapture || Permission.has("cluster:r"));
    const taskID = item.taskId ? String(item.taskId) : "";
    const error = item.error ? String(item.error) : (first.error || "");
    return {
        members, bundleMembers, canCapture, canReadBundles,
        canPower: writable && (Permission.has("admin") || owner === $("hyper").attr("user")) &&
            (Permission.canWriteGuests() || ownerSession) && !["creating", "deleting", "failed", "partial"].includes(state),
        canSelectMembers: managed && item.deployment && members.some(member => member.instanceHref),
        canSchedule: managed && bundleMembers.length > 0 && Permission.canManageSchedules() &&
            (Permission.has("admin") || owner === $("hyper").attr("user")),
        nodeCount: nodes.length,
        allocatedCount: members.filter(member => member.instance && member.state !== "deleted").length,
        labels: item.labels || {},
        networks,
        network: networks[0] || null,
        detailHref, environment, envHref,
        scheduleHref: scheduleHref(environment, name),
        managed,
        definition: item.definition === true,
        parameters: item.definition ? parameterDetails(item) : null,
        deployment: item.deployment === true,
        revision: Number(item.revision || item.envRevision) || 0,
        source: item.source || null,
        writable,
        canUseParameters,
        exportRecord: canUseParameters ? record : null,
        canClone: item.definition ? canUseParameters : managed && writable && !item.deployment,
        public: item.public === true, sharedTo: item.sharedTo || "", version: item.version,
        visibilityText,
        visibilityClass: item.public ? "badge badge-success" : item.sharedTo ? "badge badge-info" : "badge badge-secondary",
        name,
        node: node || "—",
        local: node === "localhost",
        owner: owner || "—",
        template: template || "—",
        image: item.image ? String(item.image) : "",
        clone: item.clone ? String(item.clone) : "",
        dataDisks: item.dataDisks || [],
        resources: item.resources && typeof item.resources === "object" ? {...item.resources} : null,
        sshKeys: Array.isArray(item.sshKeys) ? item.sshKeys.map((key) => String(key)) : [],
        projectURL,
        projectRef,
        projectPath: project.path ? String(project.path) : "",
        postCreate: project.postCreate ? String(project.postCreate) : "",
        secretRef: project.auth && project.auth.secretRef ? String(project.auth.secretRef) : "",
        autoURL: project.auto && project.auto.url ? String(project.auto.url) : "",
        autoRef: project.auto && project.auto.ref ? String(project.auto.ref) : "",
        autoPath: project.auto && project.auto.path ? String(project.auto.path) : "",
        autoDir: project.auto && project.auto.dir ? String(project.auto.dir) : "",
        autoSecretRef: project.auto && project.auto.auth && project.auto.auth.secretRef
            ? String(project.auto.auth.secretRef) : "",
        projectHref,
        projectText,
        projectTitle: projectURL,
        instance,
        instanceName,
        instances,
        instanceHref,
        instanceText,
        instanceTitle: instance,
        state,
        stateClass: environmentStateClass(state),
        stateLabel: state ? environmentStateLabel(state) : "—",
        bootstrapText: bootstrapProgress(item.bootstrap),
        bootstrapFailed: item.bootstrap?.state === "failed",
        bootstrapUnknown: item.bootstrap?.state === "unknown",
        taskID,
        canOpenTask: !!taskID && (Permission.has("admin") || owner === $("hyper").attr("user")),
        error,
        expiresAt: Number.isFinite(expiry) ? formatTime(expiry) : "",
        ...deploymentExpiry(managed ? expiry - Date.now() : NaN),
        createdAt,
        createdText: createdAt ? (item.deployment ? formatTime(createdAt) : formatShortTime(createdAt)) : "—",
        updatedAt: item.updatedAt ? String(item.updatedAt) : createdAt,
        updatedText: item.updatedAt ? formatShortTime(String(item.updatedAt)) : (createdAt ? formatShortTime(createdAt) : "—"),
        // Filter the list by any member's guest name/UUID and networks, not
        // only the primary record-level instance.
        search: [node, name, environment, owner, visibility, visibilityText, template, projectURL, projectRef,
            instanceName, instance, state, taskID,
            ...instances.flatMap((entry) => [entry.text, entry.title]),
            ...networks.map((net) => net.name),
            ...members.flatMap(member => [member.name, member.template, member.image, member.labelsText, ...member.networks])]
            .join(" ").toLowerCase(),
    };
}

const BUNDLES_MODAL = `<div id="env-bundles-modal" class="modal detail-modal" tabindex="-1" role="dialog"
    aria-labelledby="env-bundles-title" aria-hidden="true"></div>`;

const VISIBILITY_CELL = `
    <td class="text-nowrap">
        <span class="{{v.visibilityClass}}">{{v.visibilityText}}</span>
        {{if v.writable}}
        <button type="button" data-action="visibility" class="btn btn-link btn-sm p-0 ml-1"
                aria-haspopup="dialog" aria-label="{{'set visibility' | i}} · {{v.name}}" title="{{'set visibility' | i}}">
            <i class="bi bi-pencil" aria-hidden="true"></i>
        </button>
        {{/if}}
    </td>`;

const BUNDLES_LABEL = `{{if canCapture}}
    <i class="bi bi-camera" aria-hidden="true"></i>{{'capture evidence' | i}}
    {{else}}<i class="bi bi-archive" aria-hidden="true"></i>{{'evidence bundles' | i}}{{/if}}`;

function expiryNotice(row) {
    return `{{if ${row}.expiryState}}<div class="small deployment-expiry" data-expiry="{{${row}.expiryState}}"
        title="{{${row}.expiresAt}}">{{${row}.expiryLabel}}</div>{{/if}}`;
}

const EXPIRY_METRIC_TEMPLATE = `
    <div class="res-metric" data-expiry="{{expiryState}}"
         {{if expiryState}}title="{{'environment ttl hint' | i}}"{{/if}}>
        <span class="res-metric-label"><i class="bi bi-calendar-event" aria-hidden="true"></i>{{expiryLabel}}</span>
        <span class="res-metric-value">{{expiresAt}}</span>
    </div>`;

const OWNER_FACTS = `
    <div class="res-fact"><dt>{{'owner' | i}}</dt><dd>{{owner}}</dd></div>
    <div class="res-fact"><dt>{{'visibility' | i}}</dt><dd><span class="{{visibilityClass}}">{{visibilityText}}</span></dd></div>`;

// Keep the overview bounded for large deployments. The section headings
// open the full panes without discarding the instance filter or selection.
function overviewSections(view) {
    const definition = view.definition;
    const instances = definition ? view.parameters.rows : view.members;
    const networks = definition ? view.parameters.networks : view.networks;
    const project = view.projectURL || view.postCreate || view.autoURL;
    return {
        instances: instances.slice(0, 4),
        instanceCount: instances.length,
        networks: networks.slice(0, 3),
        networkCount: networks.length,
        project: !!project,
        repository: view.projectURL || view.autoURL,
        ref: view.projectURL ? view.projectRef : view.autoRef,
    };
}

const ENVIRONMENT_SUMMARY = `
    <div class="detail-summary-grid">
        {{if summary.instanceCount}}
        <div class="detail-summary-group">
            <button type="button" class="detail-summary-link" data-detail-tab="env-instances-tab">
                <i class="bi bi-hdd-stack" aria-hidden="true"></i>
                {{if definition}}{{'instance specifications' | i}}{{else}}{{'instance placement' | i}}{{/if}}
                <span class="detail-summary-count">{{summary.instanceCount}}</span>
                <i class="bi bi-chevron-right ml-auto" aria-hidden="true"></i>
            </button>
            {{each summary.instances row index}}
            <div class="detail-summary-row">
                {{if definition}}
                <div><strong>{{row.name}}</strong><small>{{row.source}}</small></div>
                <div class="text-right">
                    <span data-summary-size="{{index}}">{{row.resources}}</span>
                    <small>{{'data disks' | i}} · {{row.disks}}</small>
                </div>
                {{else}}
                <div>
                    <strong>{{row.instanceName || row.name || row.instance}}</strong>
                    {{if row.ip}}<small>{{row.ip}}</small>{{/if}}
                </div>
                <div class="text-right">
                    {{if row.state}}<span class="res-state {{row.stateClass}}">{{row.stateLabel}}</span>{{/if}}
                    {{if row.node}}<small>{{row.node}}</small>{{/if}}
                </div>
                {{/if}}
            </div>
            {{/each}}
            {{if summary.instanceCount > summary.instances.length}}
            <button type="button" class="detail-summary-more" data-detail-tab="env-instances-tab">{{'view all instances' | i}}
                <i class="bi bi-arrow-right" aria-hidden="true"></i>
            </button>
            {{/if}}
        </div>
        {{else if !definition}}
        <p class="text-muted mb-0">{{'no environment instances' | i}}</p>
        {{/if}}
        {{if summary.networkCount || summary.project}}
        <div class="detail-summary-group">
            {{if summary.networkCount}}
            <button type="button" class="detail-summary-link" data-detail-tab="env-networks-tab">
                <i class="bi bi-diagram-3" aria-hidden="true"></i>{{'networks' | i}}
                <span class="detail-summary-count">{{summary.networkCount}}</span>
                <i class="bi bi-chevron-right ml-auto" aria-hidden="true"></i>
            </button>
            {{each summary.networks net}}
            <div class="detail-summary-row">
                <div><strong>{{net.name}}</strong>{{if net.provider}}<small>{{net.provider}}</small>{{/if}}</div>
                {{if net.prefix}}<span class="res-code">{{net.prefix}}</span>{{/if}}
            </div>
            {{/each}}
            {{/if}}
            {{if summary.project}}
            <button type="button" class="detail-summary-link" data-detail-tab="env-project-tab">
                <i class="bi bi-code-slash" aria-hidden="true"></i>{{'project' | i}}
                <i class="bi bi-chevron-right ml-auto" aria-hidden="true"></i>
            </button>
            <div class="detail-summary-row">
                <div>
                    {{if summary.repository}}
                    <strong>{{summary.repository}}</strong>
                    <small><i class="bi bi-diagram-2 mr-1" aria-hidden="true"></i>{{if summary.ref}}{{summary.ref}}{{else}}{{'default branch' | i}}{{/if}}</small>
                    {{else}}{{'post create command' | i}}{{/if}}
                </div>
            </div>
            {{/if}}
        </div>
        {{/if}}
    </div>`;

const PARAMETERS_OVERVIEW = `
    <div class="card-body res-overview" id="env-parameters">
        <div class="res-metrics">
            <div class="res-metric">
                <span class="res-metric-label"><i class="bi bi-layers" aria-hidden="true"></i> {{'revision' | i}}</span>
                <span class="res-metric-value">v{{revision}}</span>
            </div>
            <div class="res-metric">
                <span class="res-metric-label"><i class="bi bi-hdd-stack" aria-hidden="true"></i> {{'instances' | i}}</span>
                <span class="res-metric-value">{{if parameters.rows.length}}{{parameters.rows.length}}{{else}}{{'from git manifest' | i}}{{/if}}</span>
            </div>
            {{if expiresAt}}
            ${EXPIRY_METRIC_TEMPLATE}
            {{else}}
            <div class="res-metric">
                <span class="res-metric-label"><i class="bi bi-clock" aria-hidden="true"></i> {{'environment lifetime' | i}}</span>
                <span class="res-metric-value">{{parameters.lifetime}}</span>
            </div>
            {{/if}}
        </div>
        ${ENVIRONMENT_SUMMARY}
        <dl class="res-facts detail-summary-meta">
            ${OWNER_FACTS}
            {{if createdAt}}<div class="res-fact"><dt>{{'created at' | i}}</dt><dd title="{{createdAt}}">{{createdText}}</dd></div>{{/if}}
            {{if updatedAt && updatedAt !== createdAt}}<div class="res-fact"><dt>{{'updated at' | i}}</dt><dd title="{{updatedAt}}">{{updatedText}}</dd></div>{{/if}}
            <div class="res-fact"><dt>{{'ssh public keys' | i}}</dt><dd>{{parameters.sshCount}}</dd></div>
            {{if source}}
            <div class="res-fact res-fact-wide"><dt>{{'deployment source url' | i}}</dt><dd>{{source.url}}</dd></div>
            <div class="res-fact"><dt>{{'deployment source path' | i}}</dt><dd>{{source.path}}</dd></div>
            <div class="res-fact"><dt>{{'git ref' | i}}</dt><dd>{{if source.ref}}{{source.ref}}{{else}}{{'default branch' | i}}{{/if}}</dd></div>
            {{/if}}
        </dl>
    </div>`;

const PARAMETERS_INSTANCES = `
    <div class="card-body card-body-tbl" id="env-parameter-instances">
        <table class="table table-striped">
            <thead><tr><th>{{'name' | i}}</th><th>{{'template or image' | i}}</th><th>{{'resources' | i}}</th>
                <th>{{'clone mode' | i}}</th><th>{{'data disks' | i}}</th><th>{{'networks' | i}}</th></tr></thead>
            <tbody>
            {{each parameters.rows row}}
                <tr>
                    <td>{{row.name}}{{if row.labels}}<div class="small text-muted text-break" data-member-labels>{{row.labels}}</div>{{/if}}</td>
                    <td>{{row.source}}</td>
                    <td data-instance-size>{{row.resources}}</td>
                    <td>{{row.clone}}</td><td>{{row.disks}}</td><td>{{row.networks}}</td>
                </tr>
            {{/each}}
            </tbody>
        </table>
    </div>`;

const PARAMETERS_NETWORKS = `
    <div class="card-body res-overview" id="env-parameter-networks">
        {{each parameters.networks net}}
        <dl class="res-facts">
            <div class="res-fact"><dt>{{'name' | i}}</dt><dd>{{net.name}}</dd></div>
            <div class="res-fact"><dt>{{'network type' | i}}</dt><dd>{{net.provider}}</dd></div>
            <div class="res-fact"><dt>{{'prefix' | i}}</dt><dd>{{net.prefix}}</dd></div>
            <div class="res-fact"><dt>MTU</dt><dd>{{net.mtu}}</dd></div>
        </dl>
        {{/each}}
    </div>`;

const DEPLOYMENT_STATUS = `
    <div id="deployment-status" class="card-body res-overview">
        <div class="res-metrics">
            {{if taskID}}
            {{if canOpenTask}}
            <button type="button" class="res-metric res-metric-button" data-deployment-task="{{taskID}}" aria-haspopup="dialog">
            {{else}}
            <div class="res-metric">
            {{/if}}
                <span class="res-metric-label"><i class="bi bi-list-check" aria-hidden="true"></i> {{'task' | i}}
                    {{if canOpenTask}}<i class="bi bi-info-circle" aria-hidden="true"></i>{{/if}}
                </span>
                <span class="res-metric-value res-code">{{taskID}}</span>
                <span class="res-metric-sub" id="env-task-state"></span>
            {{if canOpenTask}}</button>{{else}}</div>{{/if}}
            {{/if}}
            <div class="res-metric">
                <span class="res-metric-label"><i class="bi bi-hdd-stack" aria-hidden="true"></i> {{'deployed instances' | i}}</span>
                <span class="res-metric-value">{{allocatedCount}} / {{members.length}}</span>
            </div>
            <div class="res-metric">
                <span class="res-metric-label"><i class="bi bi-server" aria-hidden="true"></i> {{'nodes' | i}}</span>
                <span class="res-metric-value">{{nodeCount}}</span>
                {{if nodeCount}}<span class="res-metric-sub">{{node}}</span>{{/if}}
            </div>
            {{if expiresAt}}
            ${EXPIRY_METRIC_TEMPLATE}
            {{/if}}
        </div>
        {{if error}}<div class="alert alert-danger mb-0 text-break" role="alert">{{error}}</div>{{/if}}
        {{if bootstrapFailed}}
        <div class="alert alert-danger mb-0 text-break" role="alert">{{'bootstrap_failed' | i}} · {{bootstrapText}}</div>
        {{else if bootstrapUnknown}}
        <div class="small text-muted">{{'bootstrap_unknown' | i}}</div>
        {{/if}}
        ${ENVIRONMENT_SUMMARY}
        <dl class="res-facts detail-summary-meta">
            ${OWNER_FACTS}
            {{if createdAt}}<div class="res-fact"><dt>{{'created at' | i}}</dt><dd title="{{createdAt}}">{{createdText}}</dd></div>{{/if}}
            {{if revision}}<div class="res-fact"><dt>{{'revision' | i}}</dt><dd>v{{revision}}</dd></div>{{/if}}
        </dl>
    </div>`;

const DEPLOYMENT_MEMBERS = `
    <div class="deployment-toolbar">
        {{if canSelectMembers}}
        <div class="polarstar-batch d-none" data-log-batch role="region" aria-label="{{'batch actions' | i}}">
            <span class="polarstar-batch-count" data-log-count></span>
            {{if canPower}}
            <div class="btn-group btn-group-sm" role="group" aria-label="{{'power actions' | i}}">
                <button class="btn btn-outline-dark" type="button" data-member-power="start" aria-haspopup="dialog" disabled>
                    <i class="bi bi-play-fill" aria-hidden="true"></i>{{'start instance' | i}}
                </button>
                <button class="btn btn-outline-dark" type="button" data-member-power="shutdown" aria-haspopup="dialog" disabled>
                    <i class="bi bi-stop-fill" aria-hidden="true"></i>{{'shutdown guest' | i}}
                </button>
                <button class="btn btn-outline-dark" type="button" data-member-power="reboot" aria-haspopup="dialog" disabled>
                    <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'reboot' | i}}
                </button>
            </div>
            {{/if}}
            <button class="btn btn-outline-dark btn-sm" type="button" data-download-logs disabled>
                <i class="bi bi-download" aria-hidden="true"></i>{{'download logs' | i}}
            </button>
            <button class="btn btn-link btn-sm" type="button" data-log-clear>{{'clear selection' | i}}</button>
            <span class="small text-muted" role="status" data-log-summary></span>
        </div>
        {{/if}}
        <div class="list-filter deployment-filter">
            <i class="bi bi-search" aria-hidden="true"></i>
            <input type="search" id="deployment-search" class="form-control form-control-sm"
                   aria-label="{{'filter instances' | i}}" placeholder="{{'filter instances' | i}}">
        </div>
    </div>
    <div class="card-body card-body-tbl" id="deployment-instances">
        <table class="table table-striped">
            <thead><tr>
                {{if canSelectMembers}}
                <th class="cell-select"><input type="checkbox" data-log-all aria-label="{{'select all rows' | i}}"></th>
                {{/if}}
                <th>{{'instance' | i}}</th><th>{{'state' | i}}</th><th>{{'node' | i}}</th>
                <th>{{'ip address' | i}}</th><th>{{'networks' | i}}</th>
                <th>{{'template or image' | i}}</th><th>{{'actions' | i}}</th>
            </tr></thead>
            <tbody>
            {{each members member index}}
            <tr>
                {{if canSelectMembers}}
                <td class="cell-select">
                    {{if member.instanceHref}}
                    <input type="checkbox" data-log-select data="{{member.instanceHref}}"
                           aria-label="{{'select row' | i}} · {{member.instanceText || member.name}}">
                    {{/if}}
                </td>
                {{/if}}
                <td>
                    {{if member.instanceHref}}
                    <a href="{{member.instanceHref}}" title="{{member.instance}}">{{member.instanceText}}</a>
                    {{else}}{{member.instanceText || member.name}}{{/if}}
                    {{if member.instanceText && member.instanceText !== member.name}}
                    <div class="small text-muted">{{member.name}}</div>
                    {{/if}}
                    {{if member.labelsText}}<div class="small text-break" data-member-labels>{{member.labelsText}}</div>{{/if}}
                </td>
                <td>
                    {{if member.state}}<span class="res-state {{member.stateClass}}" data-state="{{member.state}}">{{member.stateLabel}}</span>{{/if}}
                    {{if canPower}}<div class="small text-break" data-power-result></div>{{/if}}
                    {{if member.bootstrapText}}<div class="small text-muted mt-1" data-member-bootstrap>{{member.bootstrapText}}</div>{{/if}}
                    {{if member.error}}<div class="text-danger small text-break mt-1" data-member-error>{{member.error}}</div>{{/if}}
                </td>
                <td class="cell-node-name text-nowrap"><span class="node-name">{{member.node}}</span></td>
                <td class="res-code">{{member.ip || '—'}}</td>
                <td>{{member.networksText || '—'}}</td>
                <td>{{member.template || member.image}}
                    {{if member.clone}}<div class="small text-muted">{{'clone mode' | i}} · {{member.clone}}</div>{{/if}}
                    {{if member.dataDisksText}}<div class="small text-muted">{{'data disk' | i}} · {{member.dataDisksText}}</div>{{/if}}
                </td>
                <td class="text-nowrap">
                    {{if member.instanceHref && managed}}
                    <button type="button" class="btn btn-outline-dark btn-sm"
                            data-member-log="{{member.name}}" data-member-index="{{index}}" aria-haspopup="dialog">
                        <i class="bi bi-file-text" aria-hidden="true"></i>{{'bootstrap logs' | i}}
                    </button>
                    {{/if}}
                </td>
            </tr>
            {{/each}}
            </tbody>
        </table>
        <div class="d-none" data-member-empty>
            <i class="bi {{if members.length}}bi-search{{else}}bi-inbox{{/if}}" aria-hidden="true"></i>
            <span role="status">{{if members.length}}{{'no instance matches' | i}}{{else}}{{'no environment instances' | i}}{{/if}}</span>
            <button type="button" class="btn btn-outline-dark btn-sm" data-clear-search>{{'clear instance search' | i}}</button>
        </div>
    </div>`;

const DEPLOYMENT_NETWORKS = `
    <div class="card-body res-overview deployment-networks">
        {{each networks net}}
        <dl class="res-facts">
            <div class="res-fact"><dt>{{'name' | i}}</dt><dd>{{net.name}}</dd></div>
            {{if net.provider}}<div class="res-fact"><dt>{{'network type' | i}}</dt><dd>{{net.provider}}</dd></div>{{/if}}
            {{if net.prefix}}<div class="res-fact"><dt>{{'prefix' | i}}</dt><dd>{{net.prefix}}</dd></div>{{/if}}
            {{if net.vni}}<div class="res-fact"><dt>VXLAN VNI</dt><dd>{{net.vni}}</dd></div>{{/if}}
            {{if net.mtu}}<div class="res-fact"><dt>MTU</dt><dd>{{net.mtu}}</dd></div>{{/if}}
        </dl>
        {{/each}}
    </div>`;

const ENVIRONMENT_PROJECT = `
    <div id="env-project" class="card-body res-overview">
        {{if projectURL || postCreate}}
        <dl class="res-facts">
            <div class="res-fact">
                <dt>{{'project url' | i}}</dt>
                <dd>
                    {{if projectHref}}
                    <a href="{{projectHref}}" target="_blank" rel="noopener noreferrer">{{projectURL}}</a>
                    {{else}}{{if projectURL}}{{projectURL}}{{else}}{{'from git manifest' | i}}{{/if}}{{/if}}
                </dd>
            </div>
            <div class="res-fact"><dt>{{'git ref' | i}}</dt><dd>{{if projectRef}}{{projectRef}}{{else}}{{'default branch' | i}}{{/if}}</dd></div>
            <div class="res-fact"><dt>{{'guest path' | i}}</dt><dd>{{projectPath || '~/repo'}}</dd></div>
            <div class="res-fact"><dt>{{'deploy key' | i}}</dt><dd>{{if secretRef}}{{secretRef}}{{else}}{{'none' | i}}{{/if}}</dd></div>
            {{if postCreate}}
            <div class="res-fact res-fact-wide">
                <dt>{{'post create command' | i}}</dt>
                <dd><pre class="res-code small mb-0">{{postCreate}}</pre></dd>
            </div>
            {{/if}}
        </dl>
        {{/if}}
        {{if autoURL}}
        <h4 class="h6 mb-0"><i class="bi bi-terminal mr-2" aria-hidden="true"></i>{{'automation repository' | i}}</h4>
        <dl class="res-facts">
            <div class="res-fact"><dt>{{'automation repo url' | i}}</dt><dd>{{autoURL}}</dd></div>
            <div class="res-fact"><dt>{{'automation git ref' | i}}</dt><dd>{{if autoRef}}{{autoRef}}{{else}}{{'default branch' | i}}{{/if}}</dd></div>
            <div class="res-fact"><dt>{{'automation guest path' | i}}</dt><dd>{{autoPath || '~/star-auto'}}</dd></div>
            <div class="res-fact"><dt>{{'automation scripts dir' | i}}</dt><dd>{{autoDir || '.star/auto'}}</dd></div>
            <div class="res-fact"><dt>{{'automation deploy key' | i}}</dt><dd>{{if autoSecretRef || secretRef}}{{autoSecretRef || secretRef}}{{else}}{{'none' | i}}{{/if}}</dd></div>
        </dl>
        {{/if}}
    </div>`;


// Only render tabs for sections available on this resource. Tab IDs and
// template fragments are static, all resource data goes through compile().
function environmentDetailTabs(view) {
    const tabs = [];
    if (view.definition) {
        tabs.push(["overview", PARAMETERS_OVERVIEW]);
        if (view.parameters.rows.length) tabs.push(["instances", PARAMETERS_INSTANCES]);
        if (view.parameters.networks.length) tabs.push(["networks", PARAMETERS_NETWORKS]);
    } else {
        tabs.push(["overview", DEPLOYMENT_STATUS], ["instances", DEPLOYMENT_MEMBERS]);
        if (view.networks.length) tabs.push(["networks", DEPLOYMENT_NETWORKS]);
    }
    if (view.projectURL || view.postCreate || view.autoURL) tabs.push(["project", ENVIRONMENT_PROJECT]);

    return detailTabs("env", tabs);
}

function environmentTabs(active) {
    const tabs = [["deployments", "bi-play-circle", "project deployments"], ["environments", "bi-sliders", "env configuration"]];
    if (Permission.canManageSchedules()) tabs.unshift(["schedule", "bi-clock", "schedule title"]);
    return `<div id="environment-tabs" class="devices-subnav px-0 d-inline-flex align-middle" role="tablist">
        ${tabs.map(([id, icon, label]) => `
            <a class="devices-tab${active === id ? " is-active" : ""}" href="#/${id}" data-tab="${id}"
               role="tab" aria-selected="${active === id}">
                <i class="bi ${icon}" aria-hidden="true"></i><span>{{'${label}' | i}}</span>
            </a>`).join("")}
    </div>`;
}

class EnvironmentPage extends PolarStarPage {
    constructor(props) {
        super(props);
        this.writer = Permission.canWriteEnvironments();
        this.canCreate = this.writer;
    }

    // Poll only the active route, with at most one background read at a time.
    // Leave forms, selections and in-flight power or log actions undisturbed.
    trackDeploymentState(seq, read, update) {
        const current = () => this.alive && seq === this.seq;
        const busy = () => document.hidden || $(".modal.show").length || this.deploymentActions?.busy ||
            this.selection?.size || $(this.id("#deployment-search")).is(":focus");
        const schedule = () => {
            if (current()) this.stateTimer = window.setTimeout(poll, 5000);
        };
        const poll = () => {
            if (!current()) return;
            if (busy()) return schedule();
            read(value => {
                if (current() && !busy()) update(value);
                schedule();
            }, schedule);
        };
        window.clearTimeout(this.stateTimer);
        schedule();
    }

    fetchDeploymentList(read, done, fail) {
        const seq = this.seq;
        read(resp => {
            done(resp);
            if (!this.alive || seq !== this.seq) return;
            let previous = JSON.stringify(resp.items);
            this.trackDeploymentState(seq, read, next => {
                const snapshot = JSON.stringify(next.items);
                if (snapshot === previous) return;
                previous = snapshot;
                this.items = this.normalize(next);
                this.renderPage();
                this.renderSummary(this.items);
            });
        }, fail);
    }

    bindTaskDialog() {
        $(this.id()).on("click", "[data-deployment-task]", event => {
            const trigger = event.currentTarget;
            if (this.formModal("#catalog-detail-modal").length) return;
            const modal = managerTaskDialog(this.api, trigger.dataset.deploymentTask).appendTo(this.id());
            modal.one("hidden.bs.modal", () => {
                modal.modal("dispose").remove();
                if (this.alive && trigger.isConnected) trigger.focus({preventScroll: true});
            });
            this.openModal(modal);
        });
    }

    destroy() {
        window.clearTimeout(this.stateTimer);
        super.destroy();
        OwnerDialog.close();
        hideModal(this.formModal("#catalog-detail-modal"));
        hideModal(this.formModal("#env-import-modal"));
        hideModal(this.formModal("#select-parameters-modal"));
        hideModal(this.formModal("#environment-deploy-modal"));
        hideModal(this.formModal("#envLogModal"));
        hideModal(this.formModal("#env-bundles-modal"));
    }

    onAction(button) {
        if (button.attr("data-action") === "visibility") {
            const name = button.closest("tr").attr("data-name");
            this.openVisibility(this.items.find(item => item.name === name));
        }
    }

    openVisibility(item) {
        if (!item?.writable) return;
        const kind = item.deployment ? "deployment" : "env configuration";
        OwnerDialog.open({kind, name: item.name, owner: item.owner, public: item.public, sharedTo: item.sharedTo}, {
            visibilityOnly: true,
            privateHint: "environment private hint",
            publicHint: item.deployment ? "deployment public hint" : "parameters public hint",
            onSubmit: (_, publicValue, sharedTo, done, fail) => this.api.setEnvironmentVisibility(
                item.environment || item.name, item.deployment ? item.name : "", publicValue, sharedTo, done, fail, item.version),
            onSuccess: () => {
                if (!this.alive) return;
                Alert.success(this.api.tasks, I18N.i("visibility updated"));
                this.refresh();
            },
            onError: err => Alert.danger(this.api.tasks, this.reason(err)),
        });
    }

    openBundles(item, trigger) {
        if (!this.alive || !item?.canReadBundles) return;
        const dialog = new EnvironmentBundlesWid({
            id: this.id("#env-bundles-modal"), name: item.name,
            members: item.bundleMembers, writable: item.canCapture,
        });
        dialog.show(trigger);
    }

    bindMemberLogs(root, name) {
        root.find("[data-member-log]").on("click", (e) => {
            this.openMemberLog(name, e.currentTarget);
        });
    }

    openMemberLog(name, trigger, bootstrap = false) {
        if (this.formModal("#envLogModal").length) {
            return;
        }
        const member = trigger.dataset.memberLog;
        const guest = this.environment && this.view?.members[trigger.dataset.memberIndex];
        const guestApi = guest?.node && guest.instanceHref ? new ClusterGuestFactsApi(guest.node) : null;
        const canSSH = guestApi && guest.canSSH;
        const tabs = guestApi ? `
            <div class="diag-tabs" role="group" aria-label="${I18N.i("logs")}">
                <button type="button" class="diag-tab active" data-member-view="console" aria-pressed="true">${I18N.i("console log")}</button>
                <button type="button" class="diag-tab" data-member-view="bootstrap" aria-pressed="false">${I18N.i("bootstrap log")}</button>
                <button type="button" class="diag-tab" data-member-view="ai-report" aria-pressed="false">${I18N.i("ai-report")}</button>
                ${canSSH ? `<button type="button" class="diag-tab" data-member-view="ssh" aria-pressed="false">${I18N.i("ssh access")}</button>` : ""}
                <label class="ml-auto mb-0 align-self-center small d-none" data-report-source>
                    <input type="checkbox"> ${I18N.i("markdown source")}
                </label>
            </div>` : "";
        const modal = $(`<div id="envLogModal" class="modal detail-modal" tabindex="-1" role="dialog"
                            aria-labelledby="envLogTitle" aria-hidden="true"></div>`)
            .html(diagnosticsDialog(`${tabs}
                ${canSSH ? '<div class="d-none overflow-auto" data-member-ssh></div>' : ""}
                <div class="bootstrap-log diag-log mb-0" data-diag-log data-log-output tabindex="0" aria-labelledby="envLogTitle"></div>
                <textarea class="bootstrap-log diag-log mb-0 d-none" data-report-text readonly
                          aria-label="${I18N.i("markdown source")}"></textarea>`))
            .appendTo(this.id());
        modal.find("[data-diag-title]").attr("id", "envLogTitle")
            .text(`${I18N.i(this.environment ? "bootstrap logs" : "bootstrap log")} · ${member || name}`);
        const status = modal.find("[data-diag-status]").text(I18N.i("loading"));
        const reportError = $('<div id="envReportError" role="tooltip" class="small rounded shadow p-2"></div>')
            .insertAfter(status);
        const setStatus = (message, detail = "") => {
            // Polling can repeat the same error while the user is reading it.
            if (status.text() === message && reportError.text() === detail) return;
            status.text(message).attr({
                tabindex: detail ? "0" : null,
                "aria-describedby": detail ? "envReportError" : null,
            });
            reportError.text(detail);
        };
        const output = modal.find("[data-log-output]");
        const raw = modal.find("[data-report-text]");
        const sourceToggle = modal.find("[data-report-source]");
        const checkbox = sourceToggle.find("input");
        const showSource = (enabled) => {
            checkbox.prop("checked", enabled);
            output.toggleClass("d-none", enabled);
            raw.toggleClass("d-none", !enabled);
        };
        checkbox.on("change", () => showSource(checkbox.prop("checked")));
        const refresh = modal.find("[data-diag-refresh]");
        const readBootstrap = this.environment
            ? this.api.environmentDeploymentLog.bind(this.api, this.environment)
            : this.api.environmentLog.bind(this.api);
        const sshPane = modal.find("[data-member-ssh]");
        let ssh;
        let source = guestApi && !bootstrap ? "console" : "bootstrap";
        let previous;
        let sequence = 0;
        const poll = () => {
            if (source === "ssh" || !modal[0].isConnected || refresh.prop("disabled")) return;
            refresh.prop("disabled", true);
            const request = ++sequence;
            const report = source === "ai-report";
            const current = () => modal[0].isConnected && request === sequence;
            const show = (text, progress, truncated) => {
                if (!current()) return;
                refresh.prop("disabled", false);
                setStatus([progress, truncated && I18N.i(source + " log truncated")].filter(Boolean).join(" · "));
                if (text === previous) return;
                previous = text;
                if (report) {
                    const position = raw.scrollTop();
                    raw.val(text).scrollTop(position);
                    sourceToggle.toggleClass("d-none", !text);
                    if (!text) showSource(false);
                }
                const scrollTop = output[0].scrollTop;
                if (!text) {
                    output.text(I18N.i(source + " log empty"));
                } else if (report) {
                    output.html(markdownToHtml(text));
                    // Older runners could replace the report with a link to itself.
                    const link = output.find(".md-link-local").first();
                    if (link.length && link.text() === output.text().trim()) {
                        output.prepend($("<p>").text(I18N.i("ai-report link only")));
                    }
                } else {
                    output.html(ansiToHtml(text));
                }
                output[0].scrollTop = report ? scrollTop : output[0].scrollHeight;
            };
            const fail = err => {
                if (!current()) return;
                let error = err.responseJSON?.error;
                if (report && !error) {
                    // The log client requests text, including for JSON errors.
                    try { error = JSON.parse(err.responseText).error; } catch (_) { /* plain text */ }
                }
                if (report && err.status === 404 && error?.code === "log_not_found") {
                    show("");
                    return;
                }
                refresh.prop("disabled", false);
                const summary = I18N.i(source + " log unavailable");
                const reason = error?.message || this.reason(err);
                const full = reason ? `${summary}: ${reason}` : summary;
                if (report && reason) {
                    const disconnected = /QEMU guest agent is not connected/i.test(reason);
                    setStatus(disconnected ? I18N.i("qemu guest agent disconnected") : summary, full);
                } else {
                    setStatus(full);
                }
            };
            if (source !== "bootstrap") {
                guestApi.log(guest.instance, source, 0, (text, _, xhr) =>
                    show(text, "", xhr.getResponseHeader("X-LightStar-Truncated") === "true"), fail);
            } else {
                // Keep the environment-scoped reader independent of node proxy access.
                readBootstrap(name, member, resp =>
                    show(resp.log || "", bootstrapProgress(resp.bootstrap), resp.truncated), fail);
            }
        };
        const buttons = modal.find("[data-member-view]");
        if (bootstrap) {
            buttons.removeClass("active").attr("aria-pressed", "false")
                .filter('[data-member-view="bootstrap"]').addClass("active").attr("aria-pressed", "true");
        }
        buttons.on("click", event => {
            const button = event.currentTarget;
            if (source === button.dataset.memberView) return;
            source = button.dataset.memberView;
            buttons.removeClass("active").attr("aria-pressed", "false");
            $(button).addClass("active").attr("aria-pressed", "true");
            previous = undefined;
            sourceToggle.addClass("d-none");
            showSource(false);
            raw.val("");
            output.empty().toggleClass("diag-markdown", source === "ai-report").scrollTop(0);
            refresh.prop("disabled", false);
            sshPane.toggleClass("d-none", source !== "ssh");
            if (source === "ssh") {
                ++sequence;
                output.addClass("d-none");
                setStatus("");
                ssh = embeddedSSH(this.id("#envLogModal [data-member-ssh]"), this.api, guest.instance, guest.node);
                ssh.refresh();
                return;
            }
            ssh?.destroy();
            ssh = null;
            sshPane.empty();
            setStatus(I18N.i("loading"));
            poll();
        });
        refresh.on("click", () => ssh ? ssh.refresh() : poll());
        modal.find("[data-diag-close]").on("click", () => hideModal(modal));
        const timer = window.setInterval(poll, LOG_REFRESH_MS);
        modal.one("hidden.bs.modal", () => {
            window.clearInterval(timer);
            ssh?.destroy();
            modal.remove();
            if (this.alive && trigger.isConnected) {
                trigger.focus({preventScroll: true});
            }
        });
        this.openModal(modal);
        poll();
    }

    // The record already has a task ID. The task endpoint adds live progress.
    loadTask(taskID, state) {
        if (!taskID) {
            return;
        }
        this.api.task(taskID, (task) => {
            if (!this.alive || !task) {
                return;
            }
            const parts = [];
            if (task.state) {
                parts.push(taskStateLabel(task.state));
            }
            if (task.stage) {
                parts.push(String(task.stage));
            }
            let text = parts.join(" · ");
            const progress = Number(task.progress) || 0;
            if (progress > 0) {
                text += ` (${progress}%)`;
            }
            if (task.error) {
                text += ` · ${String(task.error)}`;
            }
            state.text(text || "—");
        }, () => {
            // The environment record still provides the task ID and state.
        });
    }

    confirmDelete(name, onDeleted, showError, environment = this.environment, version = this.view?.version) {
        const remove = environment
            ? this.api.deleteEnvironmentDeployment.bind(this.api, environment)
            : this.api.deleteEnvironment.bind(this.api);
        this.confirm({
            title: environment ? "confirm delete deployment" : "confirm delete environment",
            prompt: "are you sure you want to delete",
            name,
            hint: environment ? "delete deployment warning" : "delete environment warning",
        }, () => {
            remove(name, () => {
                if (!this.alive) {
                    return;
                }
                Alert.success(this.api.tasks, I18N.i(environment ? "deployment deleted" : "environment deleted"));
                document.dispatchEvent(new Event("polarstar:stats"));
                onDeleted();
            }, (err) => {
                if (!this.alive) {
                    return;
                }
                let message = this.reason(err);
                if (Number(err && err.status) === 409 && err.responseJSON?.error?.code !== "version_conflict") {
                    message = I18N.i(environment ? "delete environment while creating" : "environment in use");
                }
                if (showError) {
                    showError(message);
                }
                Alert.danger(this.api.tasks, message);
            }, version);
        });
    }

    // Retry a failed managed environment from its stored definition. The
    // button stays disabled until the manager answers; callers refresh their
    // view on success and surface the error on failure.
    retryEnvironment(name, button, onQueued, onError, version = this.view?.version) {
        if (!name || !button) {
            return;
        }
        button.prop("disabled", true);
        const retry = this.environment
            ? this.api.retryEnvironmentDeployment.bind(this.api, this.environment)
            : this.api.retryEnvironment.bind(this.api);
        retry(name, (resp) => {
            if (!this.alive) {
                return;
            }
            const task = resp && resp.taskId ? String(resp.taskId) : "—";
            Alert.success(this.api.tasks, I18N.i("environment retry queued").replace("{task}", task));
            if (onQueued) {
                onQueued(resp);
            }
        }, (err) => {
            if (!this.alive) {
                return;
            }
            button.prop("disabled", false);
            const message = this.reason(err || {});
            if (onError) {
                onError(message);
            } else {
                Alert.danger(this.api.tasks, message);
            }
        }, version);
    }

    // Both entry points edit a fresh copy of the selected environment.
    openDeployment(environment, deployments) {
        if (!this.alive || !this.canCreate || this.formModal("#environment-deploy-modal").length) return;
        const existing = new Set(deployments.map(run => run.name));
        let index = 1;
        while (existing.has(`${environment}-${index}`)) index++;
        const name = `${environment}-${index}`;
        const modal = $(this.compile(`
        <div id="environment-deploy-modal" class="modal" tabindex="-1" role="dialog" aria-labelledby="env-deploy-title" aria-hidden="true">
            <div class="modal-dialog modal-dialog-centered modal-lg create-modal create-modal-scrollable environment-create-modal" role="document"><div class="modal-content">
                <div class="modal-header"><h5 class="modal-title text-break" id="env-deploy-title">{{'create deployment' | i}} · {{environment}}</h5>
                    <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}"><span>&times;</span></button></div>
                <div class="alert alert-danger mx-3 mt-3 mb-0 d-none" role="alert" data-deploy-error></div>
                <div class="modal-body" data-deploy-form></div>
                <div class="modal-footer">
                    <button type="button" class="btn btn-outline-dark btn-sm mr-auto" data-deploy-reset>{{'reset' | i}}</button>
                    <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">{{'cancel' | i}}</button>
                    <button type="button" class="btn btn-outline-dark btn-sm" data-deploy-prev disabled>
                        <i class="bi bi-chevron-left" aria-hidden="true"></i>{{'previous step' | i}}
                    </button>
                    <button type="button" class="btn btn-outline-info btn-sm" data-deploy-next disabled>
                        {{'next step' | i}}<i class="bi bi-chevron-right" aria-hidden="true"></i>
                    </button>
                    <button type="button" class="btn btn-outline-success btn-sm" data-deploy-submit hidden disabled>{{'deploy' | i}}</button>
                </div>
            </div></div>
        </div>`, {environment})).appendTo(this.id());
        const host = modal.find("[data-deploy-form]").text(I18N.i("loading nodes"));
        const error = modal.find("[data-deploy-error]");
        const reset = modal.find("[data-deploy-reset]").prop("disabled", true);
        this.bindFormDismiss(modal);
        modal.one("hidden.bs.modal", () => modal.modal("dispose").remove());
        this.openModal(modal);
        let form;
        this.api.environmentPlacement(environment, choices => {
            if (!this.alive || !modal[0].isConnected) return;
            form = new EnvironmentDeployWid({host, name, api: this.api, choices});
            reset.prop("disabled", false);
            modal.find("#environment-deploy-name").trigger("focus").select();
        }, err => {
            if (!this.alive || !modal[0].isConnected) return;
            host.empty();
            error.removeClass("d-none").text(this.reason(err));
        });
        modal.on("input change", ":input", () => error.addClass("d-none"));
        reset.on("click", () => {
            error.addClass("d-none");
            form.render();
        });
        modal.find("[data-deploy-prev], [data-deploy-next], [data-deploy-submit]").on("click", event => {
            const button = event.currentTarget;
            if (!form || button.disabled || button.hidden) return;
            error.addClass("d-none").text("");
            let body;
            try {
                if (button.hasAttribute("data-deploy-prev")) return form.move(-1);
                if (button.hasAttribute("data-deploy-next")) return form.move(1);
                body = form.request();
            } catch (err) {
                error.removeClass("d-none").text(err.message);
                return;
            }
            const controls = modal.find(":input:enabled").prop("disabled", true);
            modal.on("hide.bs.modal.saving", e => {
                if (this.alive) e.preventDefault();
            });
            this.api.createEnvironmentDeployment(environment, body, resp => {
                if (!this.alive) return;
                modal.off(".saving");
                hideModal(modal);
                Alert.success(this.api.tasks, I18N.i("deployment queued").replace("{task}", resp?.taskId || "—"));
                document.dispatchEvent(new Event("polarstar:stats"));
                this.refresh();
            }, err => {
                if (!this.alive || !modal[0].isConnected) return;
                modal.off(".saving");
                controls.prop("disabled", false);
                error.removeClass("d-none").text(this.reason(err));
            });
        });
    }

    cloneModalHTML() {
        return `
        <div id="environment-clone-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true">
            <div class="modal-dialog modal-dialog-centered" role="document">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">{{'clone environment' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal"
                                aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
                    </div>
                    <div class="modal-body">
                        <div class="alert alert-danger d-none py-2" role="alert" data-clone-error></div>
                        <div class="form-group">
                            <label for="env-clone-source">{{'source' | i}}</label>
                            <input id="env-clone-source" type="text"
                                   class="form-control form-control-sm" readonly>
                        </div>
                        <div class="form-group mb-0">
                            <label for="env-clone-name">{{'environment name' | i}}</label>
                            <input id="env-clone-name" type="text" name="name"
                                   class="form-control form-control-sm" autocomplete="off"
                                   placeholder="env-copy">
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button type="button" name="cancel-btn" class="btn btn-outline-dark btn-sm"
                                data-dismiss="modal">{{'cancel' | i}}</button>
                        <button type="button" id="environment-clone-submit" name="finish-btn"
                                class="btn btn-outline-success btn-sm">{{'clone environment' | i}}</button>
                    </div>
                </div>
            </div>
        </div>`;
    }

    bindCloneModal() {
        if (!this.writer) {
            return;
        }
        const cloneModal = this.formModal("#environment-clone-modal");
        if (!cloneModal.length) {
            return;
        }
        this.bindFormDismiss(cloneModal);
        cloneModal.find("#environment-clone-submit")
            .off("click.polarstar").on("click.polarstar", () => this.submitClone());
        cloneModal.find("#env-clone-name")
            .off("keydown.polarstar").on("keydown.polarstar", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    this.submitClone();
                }
            });
        cloneModal.off("hidden.bs.modal.polarstar").on("hidden.bs.modal.polarstar", () => {
            this.cloneSource = "";
            cloneModal.find("[data-clone-error]").addClass("d-none").text("");
        });
    }

    // Server-side cloning retains the entire definition, including any Git
    // manifest source that the create wizard cannot represent.
    openClone(item) {
        if (!item?.canClone) {
            return;
        }
        const modal = this.formModal("#environment-clone-modal");
        if (!modal.length) {
            return;
        }
        this.cloneSource = item.name;
        modal.find("[data-clone-error]").addClass("d-none").text("");
        modal.find("#env-clone-source").val(item.name);
        modal.find("#env-clone-name").val(`${item.name}-copy`);
        this.setFormBusy("#environment-clone-modal", false);
        this.openModal(modal);
        modal.find("#env-clone-name").trigger("focus").select();
    }

    submitClone() {
        if (!this.cloneSource || this.isFormBusy("#environment-clone-modal")) {
            return;
        }
        const modal = this.formModal("#environment-clone-modal");
        const name = String(modal.find("#env-clone-name").val() || "").trim();
        const errorBox = modal.find("[data-clone-error]");
        errorBox.addClass("d-none").text("");
        if (!name) {
            errorBox.removeClass("d-none").text(I18N.i("environment name required"));
            return;
        }
        this.setFormBusy("#environment-clone-modal", true);
        this.api.cloneEnvironment(this.cloneSource, name, (resp) => {
            if (!this.alive) {
                return;
            }
            this.setFormBusy("#environment-clone-modal", false);
            this.closeForm("#environment-clone-modal");
            Alert.success(this.api.tasks, I18N.i("environment saved"));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.refresh();
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this.setFormBusy("#environment-clone-modal", false);
            errorBox.removeClass("d-none").text(this.reason(err));
        });
    }
}

// Automation environments aggregated across nodes: a guest template plus a git
// project. The manager can delete managed environments from their details.
export class Environments extends EnvironmentPage {
    // {
    //    parent: "#container",
    // }
    constructor(props) {
        super(Object.assign({
            parent: "#container",
            title: "environment",
            description: "cluster environments description",
            icon: "bi-box-seam",
            tone: "tone-amber",
            filter: "filter cluster environments",
            loading: "loading cluster environments",
            empty: "no cluster environments",
            failed: "failed to load cluster environments",
            count: "cluster environments count",
        }, props || {}));
        this.secretSeq = 0;
        this.sshKeyPicker = null;
        this.createStep = 0;
        this.createTemplates = [];
        this.preflightSeq = {project: 0, auto: 0};
        this.pendingClone = null;
        this.cloneResources = null;
        this.createFromClone = false;
        this.cloneSelectionApplied = false;
        this.cloneSecretsApplied = false;
        this.render();
        this.loading();
        if (pendingEnvironmentClone) {
            const source = pendingEnvironmentClone;
            pendingEnvironmentClone = null;
            this.openCreate(source);
        }
    }

    toolbar() {
        return environmentTabs("environments");
    }

    rightToolbar() {
        if (!this.canCreate) return "";
        return `<div class="env-toolbar-actions">
            <button id="env-import" type="button" class="btn btn-outline-dark btn-sm">
                <i class="bi bi-upload" aria-hidden="true"></i>{{'import' | i}}
            </button>
            <button id="create" type="button" class="btn btn-outline-info btn-sm">
                <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'create environment' | i}}
            </button>
        </div>`;
    }

    modals() {
        const create = this.canCreate
            ? '<div id="create-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true"></div>'
            : "";
        const clone = this.writer ? this.cloneModalHTML() : "";
        return `
        <div id="environment-detail-host"></div>
        ${BUNDLES_MODAL}
        ${clone}
        ${create}`;
    }

    loading() {
        super.loading();
        $(this.id("#table-body"))
            .off("click.polarstar", ".js-environment-detail")
            .on("click.polarstar", ".js-environment-detail", (e) => {
                const trigger = $(e.currentTarget);
                // Managed environments use the same dedicated detail page as
                // guests and datastores; only node-local rows (no manager
                // record endpoint) keep the lightweight dialog.
                if (trigger.is("a")) {
                    return;
                }
                const row = trigger.closest("tr");
                const item = this.items.find((item) =>
                    item.node === row.attr("data-node") && item.name === row.attr("data-name"));
                if (item) {
                    this.openDetail(item, trigger);
                }
            });
        $(this.id("#table-body"))
            .off("click.polarstar", "[data-environment-retry]")
            .on("click.polarstar", "[data-environment-retry]", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const button = $(e.currentTarget);
                const name = String(button.attr("data-environment-retry") || "");
                this.retryEnvironment(name, button, () => this.refresh(), undefined, this.items.find(item => item.name === name)?.version);
            });
        if (!this.writer) {
            return;
        }
        if (this.canCreate) {
            this.renderCreate();
            $(this.id("#env-import")).on("click", () => this.openImport());
            $(this.id("#create")).off("click").on("click", () => this.openCreate());
        }
        this.bindCloneModal();
    }

    destroy() {
        super.destroy();
        const modal = this.formModal("#environment-detail-modal");
        const instance = modal.data("bs.modal");
        if (instance && instance._isShown) {
            // A member link can change the route while Bootstrap traps focus.
            $(document).off("focusin.bs.modal");
            $(window).off("resize.bs.modal");
        }
    }

    headers() {
        return `${this.selectHeader()}
                            <th>{{'revision' | i}}</th>
                            <th>{{'name' | i}}</th>
                            <th>{{'state' | i}}</th>
                            <th>{{'owner' | i}}</th>
                            <th>{{'visibility' | i}}</th>
                            <th>{{'instances' | i}}</th>
                            <th>{{'template or image' | i}}</th>
                            <th>{{'project' | i}}</th>
                            <th>{{'updated at' | i}}</th>`;
    }

    columnCount() {
        return 9 + (this.writer ? 1 : 0);
    }

    // Batch delete only applies to manager-owned environments that are not in
    // the middle of a create/delete task; node-local rows are skipped.
    batchDefinitions() {
        if (!this.writer) {
            return [];
        }
        return [{
            action: "export", label: "export environment parameters", icon: "bi-download",
            filter: item => !!item.exportRecord,
        }, {
            action: "delete", label: "delete", icon: "bi-trash", danger: true,
            filter: (item) => item.managed === true &&
                item.state !== "creating" && item.state !== "deleting",
            run: (item, done, fail) => {
                this.api.deleteEnvironment(item.name, () => done(), (err) => fail(err), item.version);
            },
            confirm: {
                title: "confirm delete environment",
                prompt: "are you sure you want to delete",
                hint: "delete environment warning",
            },
        }];
    }

    rowValue(row) {
        const value = super.rowValue(row);
        value.managed = row.attr("data-managed") === "true";
        value.exportRecord = this.items.find(item => item.name === value.name)?.exportRecord;
        return value;
    }

    runBatch(def, items, skipped) {
        if (def.action === "export") {
            exportEnvironmentFiles(items.map(item => item.exportRecord), this.api.tasks);
            return;
        }
        super.runBatch(def, items, skipped);
    }

    fetch(done, fail) {
        // The aggregated list is small; request the manager maximum in one
        // page and let the shared pager/filter slice it client-side.
        this.api.environments({limit: 1000}, done, fail);
    }

    normalize(resp) {
        this.suggestedSubnets = resp?.suggestedSubnets;
        const items = (resp && Array.isArray(resp.items)) ? resp.items : [];
        return items.map(normalizeEnvironment);
    }

    renderRows(items) {
        $(this.id("#table-body")).html(this.compile(`
            {{if (items.length === 0)}}
            <tr id="empty-row"><td colspan="{{columnCount}}" class="text-center text-muted">
                <i class="bi bi-box-seam" aria-hidden="true"></i>
                {{'no cluster environments' | i}}
            </td></tr>
            {{/if}}
            {{each items v}}
            <tr class="js-row" data-search="{{v.search}}" data-node="{{v.node}}" data-name="{{v.name}}"
                data-state="{{v.state}}" data-managed="{{v.managed ? 'true' : 'false'}}">
                {{if writer}}
                <td class="cell-select">{{if v.writable}}<input class="js-select" type="checkbox"
                    aria-label="{{'select row' | i}}">{{/if}}</td>
                {{/if}}
                <td class="text-nowrap">v{{v.revision}}</td>
                <td>
                    {{if v.name}}
                    {{if v.managed}}
                    <a class="js-environment-detail" href="{{v.detailHref}}">{{v.name}}</a>
                    {{else}}
                    <button type="button" class="btn btn-link btn-sm p-0 js-environment-detail">{{v.name}}</button>
                    {{/if}}
                    {{/if}}
                </td>
                <td class="text-nowrap">
                    {{if v.state}}
                    <span class="{{v.stateClass}}" data-state="{{v.state}}"
                          {{if v.error}}title="{{v.error}}"{{/if}}>{{v.stateLabel}}</span>
                    {{if v.bootstrapText && v.state !== 'ready'}}
                    <div class="small text-muted" data-environment-bootstrap>{{v.bootstrapText}}</div>
                    {{/if}}
                    {{else}}—{{/if}}
                </td>
                <td>{{v.owner}}</td>
                ${VISIBILITY_CELL}
                <td data-env-instances>
                    {{if v.parameters && v.parameters.rows.length}}
                    {{v.parameters.rows.length}}
                    {{if v.parameters.names}}<div class="small text-muted env-summary" title="{{v.parameters.names}}">{{v.parameters.names}}</div>{{/if}}
                    {{else if v.source}}{{'from git manifest' | i}}{{else}}{{v.members.length}}{{/if}}
                </td>
                <td><div class="env-summary" title="{{v.parameters ? v.parameters.sources : v.template}}">{{v.parameters ? v.parameters.sources : v.template}}</div></td>
                <td>
                    {{if v.projectHref}}
                    <a href="{{v.projectHref}}" target="_blank" rel="noopener noreferrer"
                       title="{{v.projectTitle}}">{{v.projectText}}</a>
                    {{else}}
                    <span title="{{v.projectTitle}}">{{v.projectText}}</span>
                    {{/if}}
                </td>
                <td class="text-nowrap" title="{{v.updatedAt}}">{{v.updatedText}}</td>
            </tr>
            {{/each}}
            <tr id="filter-empty" class="d-none">
                <td colspan="{{columnCount}}" class="text-center text-muted">{{'no matching entries' | i}}</td>
            </tr>`, {items: items, writer: this.writer, columnCount: this.columnCount()}));
    }

    // Cloning opens the same create wizard pre-filled from the source, so every
    // copied field (name, template, members, project, deploy keys and
    // post-create commands) stays editable before the copy is submitted.
    openClone(item) {
        if (!item?.canClone) {
            return;
        }
        if (this.canCreate && !item.source && item.template && item.template !== "—") {
            this.openCreate(item);
            return;
        }
        super.openClone(item);
    }

    openDetail(item, trigger) {
        const host = $(this.id("#environment-detail-host"));
        if (host.children().length) {
            return;
        }
        const state = {item, trigger, seq: 0, refreshing: false};
        const canDelete = item.writable && item.managed;
        host.html(this.detailModalHTML(item, canDelete));
        const modal = host.children();
        modal.one("hidden.bs.modal", () => {
            modal.remove();
            state.seq++;
            if (this.alive) {
                trigger.trigger("focus");
            }
        });
        this.bindFormDismiss(modal);
        this.bindDetailActions(modal, state);
        this.openModal(modal);
        this.bindMemberLogs(modal, item.name);
        this.loadTask(item.taskID, modal.find("[data-environment-task-state]"));
    }

    // Clone and delete close this dialog first; refresh reloads the detail
    // definition, state and members in place so a live environment stays open.
    bindDetailActions(modal, state) {
        modal.off("click.envdetail", "[data-detail-action]")
            .on("click.envdetail", "[data-detail-action]", (event) => {
                const action = $(event.currentTarget).attr("data-detail-action");
                if (action === "refresh") {
                    event.preventDefault();
                    this.refreshDetail(modal, state);
                    return;
                }
                if (action === "bundles") {
                    modal.one("hidden.bs.modal", () => this.openBundles(state.item, state.trigger[0]));
                    hideModal(modal);
                } else if (action === "clone") {
                    modal.one("hidden.bs.modal", () => {
                        if (this.alive) {
                            this.openClone(state.item);
                        }
                    });
                    hideModal(modal);
                } else if (action === "delete") {
                    modal.one("hidden.bs.modal", () => {
                        if (this.alive) {
                            this.confirmDelete(state.item.name, () => this.refresh(), undefined, this.environment, state.item.version);
                        }
                    });
                    hideModal(modal);
                }
            });
    }

    refreshDetail(modal, state) {
        if (!state.item || state.refreshing) {
            return;
        }
        const name = state.item.name;
        const managed = state.item.managed;
        const node = state.item.node;
        state.refreshing = true;
        const seq = ++state.seq;
        const button = modal.find("[data-detail-action=refresh]");
        const errorBox = modal.find("[data-detail-refresh-error]");
        button.prop("disabled", true).find("i").attr("class", "spinner-border spinner-border-sm");
        errorBox.addClass("d-none").text("");
        const finish = () => {
            state.refreshing = false;
        };
        const apply = (fresh) => {
            if (!this.alive || !modal[0].isConnected || seq !== state.seq) {
                finish();
                return;
            }
            state.item = fresh;
            const canDelete = fresh.writable && fresh.managed;
            modal.find(".modal-dialog").html(this.detailContentHTML(fresh, canDelete));
            this.bindFormDismiss(modal);
            this.bindMemberLogs(modal, fresh.name);
            this.loadTask(fresh.taskID, modal.find("[data-environment-task-state]"));
            finish();
        };
        const fail = (err) => {
            if (!this.alive || !modal[0].isConnected || seq !== state.seq) {
                finish();
                return;
            }
            button.prop("disabled", false).find("i").attr("class", "bi bi-arrow-clockwise");
            errorBox.removeClass("d-none")
                .text(`${I18N.i("failed to load cluster environments")}: ${this.reason(err || {})}`);
            finish();
        };
        if (managed) {
            this.api.environment(name, (resp) => apply(normalizeEnvironment(resp)), fail);
            return;
        }
        // Node-local environments are only listed by the aggregate endpoint.
        this.api.environments({limit: 1000}, (resp) => {
            const items = ((resp && Array.isArray(resp.items)) ? resp.items : []).map(normalizeEnvironment);
            const found = items.find((entry) => entry.name === name && entry.node === node);
            if (!found) {
                fail({responseJSON: {error: {message: I18N.i("no cluster environments")}}});
                return;
            }
            apply(found);
        }, fail);
    }

    detailModalHTML(item, canDelete) {
        return `
        <div id="environment-detail-modal" class="modal fade" tabindex="-1" role="dialog"
             aria-hidden="true" aria-labelledby="environment-detail-title">
            <div class="modal-dialog modal-dialog-centered modal-lg" role="document">
                ${this.detailContentHTML(item, canDelete)}
            </div>
        </div>`;
    }

    detailContentHTML(item, canDelete) {
        const facts = [
            {label: "node", value: item.node},
            {label: "name", value: item.name},
            {label: "state", value: item.stateLabel, state: item.state, stateClass: item.stateClass},
            {label: "owner", value: item.owner},
            {label: "template", value: item.template},
            {label: "image", value: item.image},
            {label: "clone mode", value: item.clone},
            {label: "project url", value: item.projectURL, href: item.projectHref, external: true},
            {label: "git ref", value: item.projectRef},
            {label: "guest path", value: item.projectPath},
            {label: "deploy key", value: item.secretRef},
        ];
        // Managed environments list every member (links, state and bootstrap
        // log) in the Members table below; an extra Instance row would repeat
        // the same names. Node-local environments have no member table, so the
        // single instance link stays in the facts.
        if (!item.managed) {
            facts.push({label: "instance", value: item.instanceText, href: item.instanceHref, instances: item.instances});
        }
        facts.push({label: "created at", value: item.createdAt});
        return this.compile(`
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title" id="environment-detail-title">{{'environment details' | i}}</h5>
                        <button type="button" class="close" data-dismiss="modal"
                                aria-label="{{'close' | i}}"><span aria-hidden="true">&times;</span></button>
                    </div>
                    <div class="modal-body" id="environment-detail-body">
                        <div class="alert alert-danger d-none" data-detail-refresh-error role="alert"></div>
                        {{if error}}<div class="alert alert-danger" role="alert">{{error}}</div>{{/if}}
                        <div class="res-overview">
                            <dl class="res-facts">
                                {{each facts fact}}
                                <div class="res-fact">
                                    <dt>{{fact.label | i}}</dt>
                                    <dd>
                                        {{if fact.instances}}
                                        {{each fact.instances inst idx}}
                                        {{if idx > 0}}, {{/if}}
                                        {{if inst.href}}
                                        <a href="{{inst.href}}" title="{{inst.title}}">{{inst.text}}</a>
                                        {{else}}{{inst.text || '—'}}{{/if}}
                                        {{if inst.log}}
                                        <button type="button" class="btn btn-link btn-sm p-0 ml-1"
                                                data-member-log="{{inst.member}}" title="{{'view bootstrap log' | i}}"
                                                aria-label="{{'view bootstrap log' | i}}" aria-haspopup="dialog">
                                            <i class="bi bi-file-text" aria-hidden="true"></i>
                                        </button>
                                        {{/if}}
                                        {{/each}}
                                        {{else if fact.href}}
                                        <a href="{{fact.href}}" {{if fact.external}}target="_blank" rel="noopener noreferrer"{{/if}}>{{fact.value}}</a>
                                        {{else if fact.state}}
                                        <span class="{{fact.stateClass}}" data-state="{{fact.state}}">{{fact.value}}</span>
                                        {{else}}{{fact.value || '—'}}{{/if}}
                                    </dd>
                                </div>
                                {{/each}}
                                {{if taskID}}
                                <div class="res-fact">
                                    <dt>{{'task' | i}}</dt>
                                    <dd>
                                        <code>{{taskID}}</code>
                                        <span class="text-muted small ml-2" data-environment-task-state></span>
                                    </dd>
                                </div>
                                {{/if}}
                                {{if postCreate}}
                                <div class="res-fact res-fact-wide">
                                    <dt>{{'post create command' | i}}</dt>
                                    <dd><pre class="res-code small mb-0">{{postCreate}}</pre></dd>
                                </div>
                                {{/if}}
                            </dl>
                        </div>
                        {{if managed}}
                        ${DEPLOYMENT_MEMBERS_TEMPLATE}
                        {{/if}}
                    </div>
                    <div class="modal-footer">
                        {{if canReadBundles}}
                        <button type="button" class="btn btn-outline-info btn-sm mr-auto" data-detail-action="bundles">
                            ${BUNDLES_LABEL}
                        </button>
                        {{/if}}
                        {{if canClone}}
                        <button type="button" class="btn btn-outline-info btn-sm{{if !canDelete}} mr-auto{{/if}}"
                                data-detail-action="clone">
                            <i class="bi bi-files" aria-hidden="true"></i>{{'clone environment' | i}}
                        </button>
                        {{/if}}
                        {{if canDelete}}
                        <button type="button" class="btn btn-outline-danger btn-sm{{if !canClone}} mr-auto{{/if}}"
                                data-detail-action="delete">
                            <i class="bi bi-trash" aria-hidden="true"></i>{{'delete' | i}}
                        </button>
                        {{/if}}
                        <button type="button" class="btn btn-outline-dark btn-sm" data-detail-action="refresh">
                            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'refresh' | i}}
                        </button>
                        <button id="environment-detail-close" type="button" class="btn btn-outline-dark btn-sm"
                                data-dismiss="modal">{{'close' | i}}</button>
                    </div>
                </div>`, {...item, canDelete, facts});
    }

    openImport() {
        if (!this.canCreate || this.formModal("#env-import-modal").length) return;
        new EnvironmentImportWid({
            id: this.id("#page-card"), api: this.api,
            onSaved: () => {
                if (!this.alive) return;
                document.dispatchEvent(new Event("polarstar:stats"));
                this.refresh();
            },
        }).show();
    }

    // ---- create dialog ----------------------------------------------------
    // The dialog is rendered once and only its selects are refreshed on every
    // open, so the field bindings cannot stack.
    renderCreate() {
        const modal = this.formModal("#create-modal");
        const canTest = Permission.canWriteCluster() || Permission.isManagerGuestSession();
        const testNode = kind => canTest ? `
            <div class="form-group col-md-6 mb-0">
                <label for="create-env-${kind}-node" class="col-form-label-sm">{{'repository test node' | i}}</label>
                <select id="create-env-${kind}-node" data-preflight-node class="form-control form-control-sm"
                        aria-describedby="create-env-${kind}-node-hint"></select>
                <small id="create-env-${kind}-node-hint" class="form-text text-muted mb-0">{{'repository test node hint' | i}}</small>
            </div>` : "";
        modal.html(this.compile(`
        <div class="modal-dialog modal-dialog-centered modal-lg create-modal create-modal-scrollable environment-create-modal" role="document">
            <div class="modal-content">
                <div class="modal-header">
                    <h7 class="modal-title page-head">
                        <span class="page-mark tone-amber"><i class="bi bi-plus-lg" aria-hidden="true"></i></span>
                        <span>{{'create environment' | i}}</span>
                    </h7>
                    <button type="button" class="close" data-dismiss="modal"
                            aria-label="{{'cancel' | i}}"><span aria-hidden="true">&times;</span></button>
                </div>
                <div class="alert alert-danger mx-3 mt-3 mb-0 d-none" data-environment-error
                     role="alert"></div>
                <div class="modal-body">
                    <div class="row env-wizard-layout">
                        <div class="col-md-3 border-right mb-2 mb-md-0">
                            <ul id="create-env-steps" class="nav flex-column nav-pills env-wizard-steps" role="tablist">
                                <li class="nav-item">
                                    <a class="nav-link" href="#" data-step="0" data-target="#create-env-pane-basics">
                                        <span>1. {{'environment basics' | i}}</span>
                                        <i class="bi bi-asterisk env-step-status is-required" role="img"
                                           title="{{'required' | i}}" aria-label="{{'required' | i}}"></i>
                                    </a>
                                </li>
                                <li class="nav-item">
                                    <a class="nav-link" href="#" data-step="1" data-target="#create-env-pane-repository">
                                        <span>2. {{'git repository' | i}}</span>
                                        <i class="bi bi-asterisk env-step-status is-required" role="img"
                                           title="{{'required' | i}}" aria-label="{{'required' | i}}"></i>
                                    </a>
                                </li>
                                <li class="nav-item">
                                    <a class="nav-link" href="#" data-step="2" data-target="#create-env-pane-automation">
                                        <span>3. {{'automation repository' | i}}</span>
                                        <i class="bi bi-circle env-step-status" role="img"
                                           title="{{'optional' | i}}" aria-label="{{'optional' | i}}"></i>
                                    </a>
                                </li>
                                <li class="nav-item">
                                    <a class="nav-link" href="#" data-step="3" data-target="#create-env-pane-guest">
                                        <span>4. {{'guest configuration' | i}}</span>
                                        <i class="bi bi-circle env-step-status" role="img"
                                           title="{{'optional' | i}}" aria-label="{{'optional' | i}}"></i>
                                    </a>
                                </li>
                            </ul>
                        </div>
                        <div class="col-md-9">
                    <form id="create-env-form" autocomplete="off">
                        <div id="create-env-pane-basics" class="d-none">
                            <section class="card" aria-labelledby="create-env-basics-heading">
                                <h2 class="card-header" id="create-env-basics-heading">{{'environment basics' | i}}</h2>
                                <div class="card-body">
                                    <div class="form-row">
                                        <div class="form-group col-md-4">
                                            <label for="create-env-name" class="col-form-label-sm">{{'environment name' | i}}</label>
                                            <input id="create-env-name" name="name" type="text"
                                                   class="form-control form-control-sm" autocomplete="off" required>
                                        </div>
                                        <div class="form-group col-md-4">
                                            <label for="create-env-first-name" class="col-form-label-sm">{{'first instance name' | i}}</label>
                                            <input id="create-env-first-name" name="firstMemberName" type="text"
                                                   class="form-control form-control-sm" autocomplete="off"
                                                   aria-describedby="create-env-instances-hint create-env-hostnames">
                                        </div>
                                        <div class="form-group col-md-4">
                                            <label for="create-env-ttl" class="col-form-label-sm">{{'environment ttl days' | i}}</label>
                                            <input type="number" min="1" max="365" required value="${DEFAULT_DEPLOYMENT_DAYS}" id="create-env-ttl"
                                                   class="form-control form-control-sm" aria-describedby="env-ttl-hint">
                                        </div>
                                    </div>
                                    <small class="form-text text-muted mb-2 mt-0" id="env-ttl-hint">{{'environment ttl hint' | i}}</small>
                                    <div class="form-row">
                                        <div class="form-group col-md-5 mb-0">
                                            <label for="create-env-template" class="col-form-label-sm">{{'template or image' | i}}</label>
                                            <select id="create-env-template" name="template"
                                                    class="form-control form-control-sm" required></select>
                                        </div>
                                        <div class="form-group col-md-4 mb-0">
                                            <label for="create-env-clone" class="col-form-label-sm">{{'clone mode' | i}}</label>
                                            <select id="create-env-clone" name="clone"
                                                    class="form-control form-control-sm">
                                                <option value="linked" selected>{{'linked clone' | i}}</option>
                                                <option value="full">{{'full clone' | i}}</option>
                                            </select>
                                        </div>
                                        <div class="form-group col-md-3 mb-0">
                                            <label for="create-env-visibility" class="col-form-label-sm">{{'visibility' | i}}</label>
                                            ${visibilitySelect("create-env-visibility")}
                                        </div>
                                    </div>
                                    <div id="create-env-share"></div>
                                    <small id="create-env-visibility-hint" class="form-text text-muted" hidden>{{'parameters public hint' | i}}</small>
                                    <small class="form-text text-muted">{{'placement at deployment' | i}}</small>
                                    <div class="form-group mb-0 mt-2">
                                        <label for="create-env-first-labels" class="col-form-label-sm">{{'first instance labels' | i}}</label>
                                        <div class="input-group input-group-sm">
                                            <textarea id="create-env-first-labels" name="firstMemberLabels" rows="1" spellcheck="false"
                                                      class="form-control" placeholder="master=true, zone=east" aria-describedby="env-labels-hint"></textarea>
                                            <div class="input-group-append"><span class="input-group-text" data-node-count></span></div>
                                        </div>
                                        <small id="env-labels-hint" class="form-text text-muted">{{'environment labels hint' | i}}</small>
                                    </div>
                                    <div id="create-env-disks" data-env-disks></div>
                                    <small class="form-text text-muted">{{'environment disks hint' | i}}</small>
                                    <div class="form-group mb-0 mt-3">
                                        <div class="d-flex align-items-center justify-content-between mb-1">
                                            <label id="create-env-instances-label" class="mb-0">{{'environment instances' | i}}</label>
                                            <button id="create-env-add-member" type="button"
                                                    class="btn btn-outline-info btn-sm">
                                                <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'add environment instance' | i}}
                                            </button>
                                        </div>
                                        <div id="create-env-members" class="form-row"></div>
                                        <small id="create-env-hostnames" class="form-text text-break" aria-live="polite"></small>
                                        <small id="create-env-instances-hint" class="form-text text-muted mb-0">{{'environment instances hint' | i}}</small>
                                    </div>
                                    <div class="form-group mb-0 mt-3">
                                        <div class="d-flex align-items-center justify-content-between mb-1">
                                            <label id="create-env-networks-label" class="mb-0">{{'environment networks' | i}}</label>
                                            <button id="create-env-add-network" type="button"
                                                    class="btn btn-outline-info btn-sm">
                                                <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'add environment network' | i}}
                                            </button>
                                        </div>
                                        <div id="create-env-networks" class="form-row"></div>
                                        <small id="create-env-networks-hint" class="form-text text-muted mb-0">{{'environment networks hint' | i}}</small>
                                    </div>
                                </div>
                            </section>
                        </div>
                        <div id="create-env-pane-repository" class="d-none">
                            <section class="card" aria-labelledby="create-env-repo-heading">
                                <h2 class="card-header" id="create-env-repo-heading">{{'git repository' | i}}</h2>
                                <div class="card-body">
                                    <div class="form-group">
                                        <label for="create-env-project" class="col-form-label-sm">{{'project url' | i}}</label>
                                        <div class="input-group input-group-sm">
                                            <input id="create-env-project" name="projectUrl" type="text"
                                                   class="form-control form-control-sm" autocomplete="off"
                                                   placeholder="git@github.com:acme/app.git">
                                            <div class="input-group-append">
                                                <button type="button" class="btn btn-outline-info" data-test-project>
                                                    <i class="bi bi-plug" aria-hidden="true"></i>{{'test access' | i}}<span data-test-node-label></span>
                                                </button>
                                            </div>
                                        </div>
                                        <div class="form-text mb-0 d-none" data-project-preflight-result role="status" aria-live="polite"></div>
                                    </div>
                                    <div class="form-row">
                                        <div class="form-group col-md-6">
                                            <label for="create-env-ref" class="col-form-label-sm">{{'git ref' | i}}</label>
                                            <select id="create-env-ref" name="projectRef"
                                                    class="form-control form-control-sm">
                                                <option value="">{{'default branch' | i}}</option>
                                            </select>
                                            <small class="form-text text-muted mb-0">{{'git ref hint' | i}}</small>
                                        </div>
                                        <div class="form-group col-md-6">
                                            <label for="create-env-path" class="col-form-label-sm">{{'guest path' | i}}</label>
                                            <input id="create-env-path" name="projectPath" type="text"
                                                   class="form-control form-control-sm" autocomplete="off"
                                                   placeholder="/home/ubuntu/repo">
                                        </div>
                                    </div>
                                    <div class="form-row">
                                        <div class="form-group col-md-6 mb-0">
                                            <label for="create-env-secret" class="col-form-label-sm">{{'deploy key' | i}}</label>
                                            <select id="create-env-secret" name="secretRef"
                                                    class="form-control form-control-sm">
                                                <option value="">{{'public repository no key' | i}}</option>
                                            </select>
                                            <small class="form-text text-muted mb-0">{{'ssh repository key hint' | i}}</small>
                                        </div>
                                        ${testNode("project")}
                                    </div>
                                </div>
                            </section>
                        </div>
                        <div id="create-env-pane-automation" class="d-none">
                            <section class="card" aria-labelledby="create-env-auto-heading">
                                <h2 class="card-header" id="create-env-auto-heading">{{'automation repository' | i}}</h2>
                                <div class="card-body">
                                    <div class="form-group">
                                        <label for="create-env-auto-url" class="col-form-label-sm">{{'automation repo url' | i}}</label>
                                        <div class="input-group input-group-sm">
                                            <input id="create-env-auto-url" name="autoUrl" type="text"
                                                   class="form-control form-control-sm" autocomplete="off"
                                                   placeholder="git@github.com:acme/star-auto.git">
                                            <div class="input-group-append">
                                                <button type="button" class="btn btn-outline-info" data-test-auto>
                                                    <i class="bi bi-plug" aria-hidden="true"></i>{{'test access' | i}}<span data-test-node-label></span>
                                                </button>
                                            </div>
                                        </div>
                                        <div class="form-text text-muted mb-0">{{'automation repository hint' | i}}</div>
                                        <div class="form-text mb-0 d-none" data-auto-preflight-result role="status" aria-live="polite"></div>
                                    </div>
                                    <div class="form-row">
                                        <div class="form-group col-md-4">
                                            <label for="create-env-auto-ref" class="col-form-label-sm">{{'automation git ref' | i}}</label>
                                            <select id="create-env-auto-ref" name="autoRef"
                                                    class="form-control form-control-sm">
                                                <option value="">{{'default branch' | i}}</option>
                                            </select>
                                        </div>
                                        <div class="form-group col-md-4">
                                            <label for="create-env-auto-path" class="col-form-label-sm">{{'automation guest path' | i}}</label>
                                            <input id="create-env-auto-path" name="autoPath" type="text"
                                                   class="form-control form-control-sm" autocomplete="off"
                                                   placeholder="/home/ubuntu/star-auto">
                                        </div>
                                        <div class="form-group col-md-4">
                                            <label for="create-env-auto-dir" class="col-form-label-sm">{{'automation scripts dir' | i}}</label>
                                            <input id="create-env-auto-dir" name="autoDir" type="text"
                                                   class="form-control form-control-sm" autocomplete="off"
                                                   placeholder=".star/auto">
                                        </div>
                                    </div>
                                    <div class="form-row">
                                        <div class="form-group col-md-6 mb-0">
                                            <label for="create-env-auto-secret" class="col-form-label-sm">{{'automation deploy key' | i}}</label>
                                            <select id="create-env-auto-secret" name="autoSecretRef"
                                                    class="form-control form-control-sm">
                                                <option value="">{{'inherit project deploy key' | i}}</option>
                                            </select>
                                            <small class="form-text text-muted mb-0">{{'automation deploy key hint' | i}}</small>
                                        </div>
                                        ${testNode("auto")}
                                    </div>
                                </div>
                            </section>
                        </div>
                        <div id="create-env-pane-guest" class="d-none">
                            <section class="card" aria-labelledby="create-env-guest-heading">
                                <h2 class="card-header" id="create-env-guest-heading">{{'guest configuration' | i}}</h2>
                                <div class="card-body">
                                    <div class="form-group">
                                        <button type="button" class="btn btn-link btn-sm p-0 text-left"
                                                data-toggle="collapse" data-target="#create-env-post-collapse"
                                                aria-expanded="false" aria-controls="create-env-post-collapse">
                                            <i class="bi bi-chevron-right" aria-hidden="true"></i>{{'post create command' | i}}
                                        </button>
                                        <div class="collapse" id="create-env-post-collapse">
                                            <div class="pt-2">
                                                <textarea id="create-env-post" name="postCreate" rows="3"
                                                          class="form-control form-control-sm"
                                                          aria-describedby="create-env-post-hint"></textarea>
                                                <small class="form-text text-muted" id="create-env-post-hint">{{'post create commands hint' | i}}</small>
                                            </div>
                                        </div>
                                    </div>
                                    <div class="form-group mb-0">
                                        <label for="create-env-ssh" class="col-form-label-sm">{{'ssh public keys' | i}}</label>
                                        <textarea id="create-env-ssh" name="sshKeys" rows="2"
                                                  class="form-control form-control-sm"
                                                  placeholder="{{'ssh public keys hint' | i}}"></textarea>
                                    </div>
                                </div>
                            </section>
                        </div>
                    </form>
                        </div>
                    </div>
                </div>
                <div class="modal-footer">
                    <button name="cancel-btn" type="button" class="btn btn-outline-dark btn-sm"
                            data-dismiss="modal">{{'cancel' | i}}</button>
                    <button id="env-wizard-prev" type="button" class="btn btn-outline-dark btn-sm">
                        <i class="bi bi-chevron-left" aria-hidden="true"></i>{{'previous step' | i}}
                    </button>
                    <button id="env-wizard-next" type="button" class="btn btn-outline-info btn-sm">
                        {{'next step' | i}}<i class="bi bi-chevron-right" aria-hidden="true"></i>
                    </button>
                    <button id="env-wizard-submit" name="finish-btn" type="button" class="btn btn-outline-success btn-sm">
                        {{'create' | i}}
                    </button>
                </div>
            </div>
        </div>`));
        this.bindFormDismiss(modal);
        modal.off("hidden.bs.modal.polarstar").on("hidden.bs.modal.polarstar", () => {
            this.clearCloneDraft();
        });
        const sshInput = modal.find("textarea[name=sshKeys]");
        this.sshKeyPicker = new SavedSSHKeysWid({parent: sshInput.parent(), input: sshInput, items: []});
        modal.find("#create-env-steps a").off("click").on("click", (e) => {
            e.preventDefault();
            this.showCreateStep(Number($(e.currentTarget).attr("data-step")) || 0);
        });
        modal.find("#env-wizard-prev").off("click").on("click", () => {
            if (this.createStep > 0) {
                this.showCreateStep(this.createStep - 1);
            }
        });
        modal.find("#env-wizard-next").off("click").on("click", () => {
            if (this.validateCreateStep(this.createStep)) {
                this.showCreateStep(this.createStep + 1);
            }
        });
        modal.find("#env-wizard-submit").off("click").on("click", () => this.submitCreate());
        modal.find("#create-env-add-member").off("click").on("click", () => this.addCreateMember());
        modal.on("input", "[name=name], [name=firstMemberName], [name=memberName]", () => this.updateCreateHostnames());
        modal.find("#create-env-members").off("click", "[data-remove-member]")
            .on("click", "[data-remove-member]", (e) => {
                $(e.currentTarget).closest("[data-env-member-row]").remove();
                this.updateCreateHostnames();
            });
        modal.find("#create-env-add-network").off("click").on("click", () => this.addCreateNetwork());
        bindVisibility(modal, "create-env");
        modal.find("#create-env-networks").off("click", "[data-remove-network]")
            .on("click", "[data-remove-network]", (e) => {
                $(e.currentTarget).closest("[data-env-network-row]").remove();
                this.updateCreateNetworkActions();
            });
        if (canTest) {
            // Administrators and manager guest password sessions can run the
            // repository preflight through the manager proxy. Scoped env:rw
            // tokens keep the ref-input fallback to avoid changing their
            // existing wizard contract (the backend still accepts their
            // preflight if a caller invokes it directly).
            modal.find("[data-test-project]").off("click").on("click", () => this.testCreateRepository("project"));
            modal.find("[data-test-auto]").off("click").on("click", () => this.testCreateRepository("auto"));
            modal.find("[data-preflight-node]").on("change", e => {
                this.setPreflightNode(modal, e.target.value);
                this.clearRepositoryTest("project");
                this.clearRepositoryTest("auto");
            });
            modal.find("[name=secretRef]").on("change", () => {
                this.clearRepositoryTest("project");
                if (!modal.find("[name=autoSecretRef]").val()) this.clearRepositoryTest("auto");
            });
            modal.find("[name=autoSecretRef]").on("change", () => this.clearRepositoryTest("auto"));
        } else {
            // Listing branches uses the node proxy. Read-only viewers can
            // still specify a ref directly and creation performs the preflight.
            modal.find("[data-test-project], [data-test-auto]").closest(".input-group-append").remove();
            modal.find("select[name=projectRef], select[name=autoRef]").each((_, select) => {
                $(select).next("small").remove();
                $(select).replaceWith($("<input>", {
                    id: select.id, name: select.name, class: select.className,
                    type: "text", placeholder: I18N.i("default branch"),
                }));
            });
        }
        modal.find("input[name=projectUrl], input[name=autoUrl]").off("input.branches").on("input.branches", (e) => {
            const input = $(e.currentTarget);
            const auto = e.currentTarget.name === "autoUrl";
            const {url, ref} = Utils.repositoryInput(input.val());
            if (url !== input.val().trim()) {
                input.val(url);
            }
            this.clearRepositoryTest(auto ? "auto" : "project", ref);
        });
        this.showCreateStep(0);
    }

    // The create dialog is a four-step wizard. Steps switch in place so the
    // dialog keeps one height, and each step shows only its own card instead of
    // the whole form. The footer exposes Previous/Next and swaps Next for
    // Create on the final step.
    showCreateStep(pos) {
        const modal = this.formModal("#create-modal");
        const links = modal.find("#create-env-steps a");
        if (links.length === 0) {
            return;
        }
        const last = links.length - 1;
        pos = Math.max(0, Math.min(last, Number(pos) || 0));
        this.createStep = pos;
        links.each((i, el) => {
            const link = $(el);
            const active = i === pos;
            link.toggleClass("active", active).attr("aria-selected", active ? "true" : "false");
            modal.find(link.attr("data-target")).toggleClass("d-none", !active);
        });
        modal.find("#env-wizard-prev").prop("disabled", pos === 0);
        modal.find("#env-wizard-next").toggleClass("d-none", pos === last);
        modal.find("#env-wizard-submit").toggleClass("d-none", pos !== last);
        this.showCreateError("");
        modal.find(".modal-body").scrollTop(0);
    }

    showCreateError(message) {
        const box = this.formModal("#create-modal").find("[data-environment-error]");
        box.toggleClass("d-none", !message).text(message || "");
    }

    fillMemberTemplates() {
        const names = this.createTemplates.map(item => item.name);
        const modal = this.formModal("#create-modal");
        modal.find("[data-env-member-row]").each((i, el) => {
            const row = $(el);
            const select = row.find("[name=memberTemplate]");
            const current = select.val();
            select.empty();
            for (const {name, label} of this.createTemplates) {
                select.append(new Option(label, name));
            }
            if (names.includes(current)) {
                select.val(current);
            } else if (!names.length) {
                select.append(new Option(I18N.i("no available templates"), ""));
            }
            select.prop("disabled", !names.length);
            bindResourceNodes(select, this.createTemplates, null, row.find(".env-member-row"));
        });
    }

    // ensureOption keeps a copied value selectable even when the node catalog
    // no longer lists it; the server still validates the submitted request.
    ensureOption(select, value) {
        if (!select || !select.length || !value) {
            return;
        }
        const present = select.find("option").filter((i, el) => String(el.value) === String(value)).length > 0;
        if (!present) {
            select.append(new Option(String(value), String(value)));
        }
        select.val(String(value)).trigger("change.resourceNodes");
    }

    // Reuse the first free default after a row is removed. Clones always
    // request fresh VNIs, even when copying the same addresses.
    addCreateNetwork(network = null) {
        const modal = this.formModal("#create-modal");
        const rows = modal.find("#create-env-networks");
        if (rows.children().length >= MAX_ENV_NETWORKS) return;
        const current = this.readCreateNetworks();
        let index = current.length;
        const labName = () => index ? "lab" + (index + 1) : "lab";
        while (current.some((n) => n.name === labName())) index++;
        const suggestions = this.suggestedSubnets || ["10.77.0.0/24", "10.77.1.0/24", "10.77.2.0/24"];
        const prefix = suggestions.find((cidr) => !current.some((n) => n.prefix === cidr));
        const row = $(`<div class="col-12 mb-2" data-env-network-row>
                <div class="env-network-row">
                    <input type="text" class="form-control form-control-sm env-network-name"
                           name="networkName" autocomplete="off" placeholder="k8s-net"
                           aria-label="${I18N.i("network name")}">
                    <input type="text" class="form-control form-control-sm env-network-prefix"
                           name="networkPrefix" autocomplete="off" placeholder="10.77.0.0/24"
                           aria-label="${I18N.i("prefix")}">
                    <input type="number" class="form-control form-control-sm env-network-mtu"
                           name="networkMtu" value="1450" aria-label="${I18N.i("mtu")}">
                    <input type="number" class="form-control form-control-sm env-network-vni"
                           name="networkVni" placeholder="${I18N.i("auto allocate")}"
                           aria-label="${I18N.i("vni")}">
                    <button type="button" class="btn btn-outline-danger btn-sm env-network-remove"
                            data-remove-network title="${I18N.i("remove environment network")}"
                            aria-label="${I18N.i("remove environment network")}">
                        <i class="bi bi-x-lg" aria-hidden="true"></i>
                    </button>
                </div>
            </div>`);
        row.find("input[name=networkName]").val(network && network.name ? String(network.name) : labName());
        const field = row.find("input[name=networkPrefix]").val(network?.prefix || prefix || "");
        if (!network?.prefix && this.suggestedSubnets && prefix) {
            field.data("automatic", prefix).on("input", () => field.removeData("automatic"));
        }
        row.find("input[name=networkMtu]").val(network && network.mtu ? String(network.mtu) : "1450");
        row.append($("<div>", {class: "small d-flex flex-wrap mt-1", "data-network-members": ""}));
        rows.append(row);
        this.updateCreateNetworkActions();
        return row;
    }

    updateCreateNetworkActions() {
        const modal = this.formModal("#create-modal");
        const count = modal.find("#create-env-networks [data-env-network-row]").length;
        modal.find("#create-env-add-network").prop("disabled", count >= MAX_ENV_NETWORKS);
        this.updateNetworkMembers();
    }

    updateNetworkMembers() {
        const modal = this.formModal("#create-modal");
        const inputs = modal.find("[name=firstMemberName], [name=memberName]").get();
        modal.find("[data-network-members]").each((_, el) => {
            const saved = new Map($(el).find("input").get().map((box) => [box.member, box.checked]));
            $(el).empty().toggleClass("d-none", inputs.length === 1);
            inputs.forEach((input, index) => {
                const label = input.value.trim() || input.placeholder || "vm" + (index + 1);
                const box = $("<input>", {type: "checkbox", class: "mr-1"})[0];
                box.member = input;
                box.checked = inputs.length === 1 || (saved.get(input) ?? true);
                $("<label>", {class: "mr-3 mb-0 d-flex align-items-center"})
                    .append(box, document.createTextNode(label)).appendTo(el);
            });
        });
    }

    readCreateNetworks(submit = false) {
        const modal = this.formModal("#create-modal");
        const networks = [];
        modal.find("#create-env-networks [data-env-network-row]").each((i, el) => {
            const row = $(el);
            const name = String(row.find("input[name=networkName]").val() || "").trim();
            const prefix = String(row.find("input[name=networkPrefix]").val() || "").trim();
            const mtu = Number(row.find("input[name=networkMtu]").val()) || 0;
            const vni = Number(row.find("input[name=networkVni]").val()) || 0;
            if (name === "" && prefix === "" && mtu === 0 && vni === 0) {
                return;
            }
            const network = {name: name, provider: "vxlan-mesh", prefix: prefix, mtu: mtu};
            if (submit && row.find("input[name=networkPrefix]").data("automatic") === prefix) {
                delete network.prefix;
            }
            if (vni > 0) {
                network.vni = vni;
            }
            networks.push(network);
        });
        return networks;
    }

    addCreateMember(member = null) {
        const modal = this.formModal("#create-modal");
        const rows = modal.find("#create-env-members");
        const seq = rows.children().length + 2;
        // One member per full-width row. The old half-width input-group let
        // the template/clone selects squeeze the name input to a few
        // pixels; the flex row keeps the name readable and wraps on narrow
        // dialogs.
        const row = $(`<div class="col-12 mb-2" data-env-member-row>
                <div class="env-member-row">
                    <input type="text" class="form-control form-control-sm env-member-name"
                           name="memberName" autocomplete="off"
                           placeholder="vm${seq}" aria-label="${I18N.i("instance name")}">
                    <select class="form-control form-control-sm env-member-template" name="memberTemplate"
                            aria-label="${I18N.i("template or image")}"></select>
                    <select class="form-control form-control-sm env-member-clone" name="memberClone"
                            aria-label="${I18N.i("clone mode")}">
                        <option value="linked" selected>${I18N.i("linked clone")}</option>
                        <option value="full">${I18N.i("full clone")}</option>
                    </select>
                    <button type="button" class="btn btn-outline-danger btn-sm env-member-remove"
                            data-remove-member
                            title="${I18N.i("remove environment instance")}" aria-label="${I18N.i("remove environment instance")}">
                        <i class="bi bi-x-lg" aria-hidden="true"></i>
                    </button>
                </div>
                <div class="input-group input-group-sm mt-1">
                    <div class="input-group-prepend"><span class="input-group-text">${I18N.i("labels")}</span></div>
                    <textarea name="memberLabels" rows="1" spellcheck="false" class="form-control"
                              aria-label="${I18N.i("labels")}" aria-describedby="env-labels-hint" placeholder="worker=true, zone=west"></textarea>
                    <div class="input-group-append"><span class="input-group-text" data-node-count></span></div>
                </div>
                <div data-env-disks></div>
            </div>`);
        renderDataDisks(row.find("[data-env-disks]"), member?.dataDisks);
        row.find("select[name=memberClone]").val(String(modal.find("select[name=clone]").val() || "linked"));
        if (member) {
            row.find("input[name=memberName]").val(String(member.name || ""));
            row.find("[name=memberLabels]").val(formatInstanceLabels(member.labels, true));
            row.find("select[name=memberClone]").val(member.clone === "full" ? "full" : "linked");
            if (member.resources && typeof member.resources === "object") {
                row.data("resources", {...member.resources});
            }
        }
        rows.append(row);
        this.fillMemberTemplates();
        const select = row.find("select[name=memberTemplate]");
        const wanted = member && (member.template || member.image)
            ? member.template || IMAGE_PREFIX + member.image
            : String(modal.find("select[name=template]").val() || "");
        if (wanted && (member || select.find("option").toArray().some((option) => option.value === wanted))) {
            this.ensureOption(select, wanted);
        }
        this.updateCreateHostnames();
        if (!member) {
            row.find("input[name=memberName]").trigger("focus");
        }
    }

    updateCreateHostnames() {
        const modal = this.formModal("#create-modal");
        const name = modal.find("[name=name]").val().trim();
        modal.find("[name=firstMemberName]").attr("placeholder", name || I18N.i("environment name"));
        modal.find("[data-node-count]").text("nodes=" + (1 + modal.find("[data-env-member-row]").length));
        this.updateNetworkMembers();
        const hosts = this.readCreateMembers(name).filter((member) => member.name)
            .map((member) => member.name === name ? name : `${name}-${member.name}`);
        modal.find("#create-env-hostnames").text(name ? `${I18N.i("guest hostnames")} · ${hosts.join(", ")}` : "");
    }

    readCreateMembers(name) {
        const modal = this.formModal("#create-modal");
        const members = [{
            name: modal.find("[name=firstMemberName]").val().trim() || name,
            ...environmentSource(modal.find("[name=template]").val() || ""),
            clone: modal.find("[name=clone]").val() || "linked",
        }];
        modal.find("#create-env-members [data-env-member-row]").each((i, el) => {
            const row = $(el);
            const member = {
                name: String(row.find("input[name=memberName]").val() || "").trim(),
                ...environmentSource(String(row.find("select[name=memberTemplate]").val() || "").trim()),
                clone: String(row.find("select[name=memberClone]").val() || "linked"),
            };
            const resources = row.data("resources");
            if (resources && typeof resources === "object" && Object.keys(resources).length > 0) {
                member.resources = resources;
            }
            members.push(member);
        });
        modal.find("[data-env-disks]").each((index, el) => {
            const disks = readDataDisks($(el));
            if (disks === null || disks.length) members[index].dataDisks = disks;
        });
        modal.find("[name=firstMemberLabels], [name=memberLabels]").each((index, field) => {
            const labels = readInstanceLabels(field.value);
            if (labels === null || Object.keys(labels).length) members[index].labels = labels;
        });
        const rows = modal.find("[data-env-network-row]");
        if (rows.length) {
            members.forEach((member, index) => {
                const selection = rows.get().filter((row) => $(row).find("[data-network-members] input").eq(index).prop("checked"));
                if (selection.length !== rows.length) {
                    member.networks = selection.map((row) => $(row).find("[name=networkName]").val().trim());
                }
            });
        }
        return members;
    }

    createMemberError(members) {
        if (!this.formModal("#create-modal").find("#create-env-ttl")[0].checkValidity()) {
            return I18N.i("invalid environment days");
        }
        const networks = this.readCreateNetworks();
        if (members.some((m) => m.networks?.length === 0) ||
            networks.some((n) => !members.some((m) => !m.networks || m.networks.includes(n.name)))) {
            return I18N.i("empty network selection");
        }
        if (networks.some((n) => !n.name || !n.prefix) ||
            new Set(networks.map((n) => n.name)).size !== networks.length ||
            new Set(networks.map((n) => n.prefix)).size !== networks.length) {
            return I18N.i("invalid environment networks");
        }
        const seen = new Set();
        for (const member of members) {
            if (member.dataDisks === null) {
                return (member.name || I18N.i("instance name")) + " · " + I18N.i("environment disks hint");
            }
            if (member.labels === null) {
                return (member.name || I18N.i("instance name")) + " · " + I18N.i("invalid instance labels");
            }
            if (member.name === "") {
                return I18N.i("instance name required");
            }
            if (seen.has(member.name)) {
                return I18N.i("duplicate instance name");
            }
            seen.add(member.name);
            if (!member.template && !member.image) {
                return I18N.i("template required");
            }
        }
        return "";
    }

    validateCreateStep(pos) {
        const modal = this.formModal("#create-modal");
        const value = (name) => String(modal.find(`[name=${name}]`).val() || "").trim();
        if (pos === 0) {
            if (value("name") === "") {
                this.showCreateError(I18N.i("environment name required"));
                modal.find("[name=name]").focus();
                return false;
            }
            const error = value("template") !== ""
                ? this.createMemberError(this.readCreateMembers(value("name"))) : "";
            if (error) {
                this.showCreateError(error);
                return false;
            }
        }
        if ((pos === 1 && isSSHRepository(Utils.repositoryURL(value("projectUrl"))) && !value("secretRef")) ||
            (pos === 2 && isSSHRepository(Utils.repositoryURL(value("autoUrl"))) && !value("autoSecretRef") && !value("secretRef"))) {
            this.showCreateError(I18N.i("ssh deploy key required"));
            return false;
        }
        this.showCreateError("");
        return true;
    }

    clearCloneDraft() {
        this.pendingClone = null;
        this.cloneResources = null;
        this.createFromClone = false;
        this.cloneSelectionApplied = false;
        this.cloneSecretsApplied = false;
    }

    // Clone opens the normal create wizard with every source field filled in.
    // The fields stay editable; submitting posts the edited definition.
    openCreate(source = null) {
        const modal = this.openForm("#create-modal");
        const form = modal.find("form");
        if (form.length > 0 && typeof form[0].reset === "function") {
            form[0].reset();
        }
        modal.find("#create-env-shared-to").val("");
        modal.find("#create-env-visibility").val("private").trigger("change");
        modal.find("[data-environment-error]").addClass("d-none").text("");
        this.createTemplates = [];
        modal.find(".env-resource-nodes").remove();
        modal.find("#create-env-members").empty();
        modal.find("#create-env-networks").empty();
        this.updateCreateNetworkActions();
        const postCollapse = modal.find("#create-env-post-collapse");
        if (typeof postCollapse.collapse === "function") {
            postCollapse.collapse("hide");
        } else {
            postCollapse.removeClass("show");
        }
        modal.find("[data-target='#create-env-post-collapse']").attr("aria-expanded", "false");
        this.fillMemberTemplates();
        modal.find("[name=template]").prop("disabled", true).empty()
            .append(new Option(I18N.i("select template"), ""));
        this.showCreateStep(0);
        modal.find("select[name=secretRef]").empty()
            .append(new Option(I18N.i("public repository no key"), ""));
        modal.find("select[name=autoSecretRef]").empty()
            .append(new Option(I18N.i("inherit project deploy key"), ""));
        this.clearRepositoryTest("project", "");
        this.clearRepositoryTest("auto", "");
        if (this.sshKeyPicker) {
            this.sshKeyPicker.setItems([]);
        }
        renderDataDisks(modal.find("#create-env-disks"), source?.members?.[0]?.dataDisks ?? source?.dataDisks);
        this.pendingClone = source || null;
        this.cloneResources = source && source.resources && typeof source.resources === "object" &&
            Object.keys(source.resources).length > 0 ? {...source.resources} : null;
        this.createFromClone = Boolean(source);
        this.cloneSelectionApplied = false;
        this.cloneSecretsApplied = false;
        if (source) {
            this.applyCloneFields(modal);
            // Apply the copied deploy key before the async node/key lists load.
            // The key list may be filtered, slow or fail; the cloned selection
            // must still reach the submit payload.
            this.applyCloneSecrets();
        }
        this.updateCreateHostnames();
        this.loadCreateTemplates();
        this.loadCreateSecrets();
        this.loadPreflightNodes(modal);
    }

    // Text fields and repository URLs can be placed immediately. Template,
    // members and deploy keys are filled as their async option lists arrive.
    applyCloneFields(modal) {
        const source = this.pendingClone;
        if (!source) {
            return;
        }
        modal.find("[name=name]").val(`${source.name}-copy`);
        const first = (source.members || [])[0];
        modal.find("[name=firstMemberName]").val(first && first.name !== source.name ? first.name : "");
        modal.find("[name=firstMemberLabels]").val(formatInstanceLabels(first?.labels || source.labels, true));
        modal.find("[name=clone]").val(source.clone === "full" ? "full" : "linked");
        modal.find("[name=projectUrl]").val(source.projectURL || "");
        modal.find("[name=projectPath]").val(source.projectPath || "");
        modal.find("[name=postCreate]").val(source.postCreate || "");
        modal.find("[name=autoUrl]").val(source.autoURL || "");
        modal.find("[name=autoPath]").val(source.autoPath || "");
        modal.find("[name=autoDir]").val(source.autoDir || "");
        modal.find("[name=sshKeys]").val((source.sshKeys || []).join("\n"));
        const sourceNetworks = Array.isArray(source.networks) ? source.networks : [];
        sourceNetworks.forEach((network) => this.addCreateNetwork(network));
        this.resetCreateBranches("projectRef", source.projectRef || "");
        this.resetCreateBranches("autoRef", source.autoRef || "");
    }

    applyCloneSelection(modal) {
        const source = this.pendingClone;
        if (!source || this.cloneSelectionApplied) {
            return;
        }
        this.cloneSelectionApplied = true;
        const template = modal.find("[name=template]");
        if (source.template && source.template !== "—") {
            const first = (source.members || [])[0];
            const value = first?.image && !first.template ? IMAGE_PREFIX + first.image : first?.template || source.template;
            this.ensureOption(template, value);
            template.prop("disabled", false);
        }
        this.fillMemberTemplates();
        for (const member of (source.members || []).slice(1)) {
            this.addCreateMember(member);
        }
        this.updateCreateHostnames();
        modal.find("[data-env-network-row]").each((i, row) => {
            const name = source.networks[i].name;
            $(row).find("[data-network-members] input").each((j, box) => {
                const selection = source.members[j]?.networks;
                box.checked = !selection?.length || selection.includes(name);
            });
        });
    }

    applyCloneSecrets() {
        const source = this.pendingClone;
        if (!source || this.cloneSecretsApplied) {
            return;
        }
        const modal = this.formModal("#create-modal");
        if (!modal.length) {
            return;
        }
        this.cloneSecretsApplied = true;
        if (source.secretRef) {
            this.ensureOption(modal.find("select[name=secretRef]"), source.secretRef);
        }
        if (source.autoSecretRef) {
            this.ensureOption(modal.find("select[name=autoSecretRef]"), source.autoSecretRef);
        }
    }

    // Deploy keys and saved login public keys live on the nodes; the manager's
    // aggregated secret list shows where each key is available. The dropdowns
    // keep the free-text fallback semantics: an empty deploy key means a public
    // repository (project) or the project deploy key (automation repository).
    loadCreateSecrets() {
        const modal = this.formModal("#create-modal");
        const seq = ++this.secretSeq;
        modal.find("select[name=secretRef], select[name=autoSecretRef]").prop("disabled", true);
        this.api.catalogRows("secrets", (resp) => {
            if (!this.alive || seq !== this.secretSeq) {
                return;
            }
            this.populateCreateSecrets(resp);
        }, (err) => {
            if (!this.alive || seq !== this.secretSeq) {
                return;
            }
            this.populateCreateSecrets(null);
            this.alertFailure(err);
        });
    }

    populateCreateSecrets(response) {
        const modal = this.formModal("#create-modal");
        const {projectKeys, savedKeys} = environmentKeys(response);
        fillKeySelect(modal.find("select[name=secretRef]"),
            I18N.i("public repository no key"), projectKeys);
        fillKeySelect(modal.find("select[name=autoSecretRef]"),
            I18N.i("inherit project deploy key"), projectKeys);

        if (this.sshKeyPicker) {
            this.sshKeyPicker.setItems(savedKeys);
        }
        this.applyCloneSecrets();
    }

    // Sources are shared by name across the node catalogs. Placement is deferred.
    loadCreateTemplates() {
        const modal = this.formModal("#create-modal");
        const select = modal.find("[name=template]");
        const seq = ++this.templateSeq;
        select.prop("disabled", true).empty()
            .append(new Option(I18N.i("loading templates"), ""));
        const renderSources = (resp, images) => {
            if (!this.alive || seq !== this.templateSeq) {
                return;
            }
            const templates = environmentSources(resp).sort((a, b) => a.name.localeCompare(b.name));
            this.createTemplates = templates.concat(environmentSources(images, IMAGE_PREFIX));
            select.empty();
            for (const {name, label} of this.createTemplates) {
                select.append(new Option(label, name));
            }
            if (!this.createTemplates.length) {
                select.append(new Option(I18N.i("no available templates"), ""));
            }
            select.prop("disabled", !this.createTemplates.length);
            bindResourceNodes(select, this.createTemplates);
            this.fillMemberTemplates();
            this.applyCloneSelection(modal);
            this.applyCloneSecrets();
        };
        this.api.catalogRows("templates", (resp) => {
            if (!this.alive || seq !== this.templateSeq) return;
            this.api.catalogRows("images", (images) => renderSources(resp, images), () => renderSources(resp, null));
        }, (err) => {
            if (!this.alive || seq !== this.templateSeq) {
                return;
            }
            this.createTemplates = [];
            select.empty().append(new Option(I18N.i("failed to load templates"), ""));
            this.fillMemberTemplates();
            this.alertFailure(err);
        });
    }

    resetCreateBranches(name, ref = "") {
        const field = this.formModal("#create-modal").find(`[name=${name}]`);
        if (field.is("select")) {
            field.empty().append(new Option(I18N.i("default branch"), ""));
            if (ref) {
                field.append(new Option(ref, ref));
            }
        }
        field.val(ref);
    }

    setCreateBranches(name, branches) {
        const select = this.formModal("#create-modal").find(`select[name=${name}]`);
        const current = String(select.val() || "");
        this.resetCreateBranches(name);
        const seen = new Set([""]);
        for (const branch of Array.isArray(branches) ? branches : []) {
            const value = String(branch || "").trim();
            if (value === "" || seen.has(value)) {
                continue;
            }
            seen.add(value);
            select.append(new Option(value, value));
        }
        if (current !== "" && !seen.has(current)) {
            select.append(new Option(current, current));
        }
        select.val(current);
    }

    setPreflightNode(modal, node) {
        modal.find("[data-preflight-node]").val(node);
        modal.find("[data-test-node-label]").text(node ? ` (${node})` : "");
    }

    // Repository checks are independent of the template and deployment.
    // A manager and its local worker commonly use different ports.
    loadPreflightNodes(modal) {
        const selects = modal.find("[data-preflight-node]");
        if (!selects.length) return;
        this.setPreflightNode(modal, "");
        this.loadReadyNodes(selects, (names, ready) => {
            if (!names.length) return;
            if (names.length === 1) return this.setPreflightNode(modal, names[0]);
            const local = ready.filter(node => {
                try {
                    return new URL(node.url).hostname === location.hostname;
                } catch {
                    return false;
                }
            });
            if (local.length === 1) {
                this.setPreflightNode(modal, local[0].name);
            } else {
                selects.prepend(new Option(I18N.i("select repository test node"), "")).val("");
            }
        });
    }

    // Invalidate pending responses too, even if the user switches back to
    // the same node. Keep the chosen ref but discard discovered branches.
    clearRepositoryTest(kind, ref) {
        const modal = this.formModal("#create-modal");
        this.preflightSeq[kind]++;
        modal.find(`[data-test-${kind}]`).prop("disabled", false);
        modal.find(`[data-${kind}-preflight-result]`).addClass("d-none").text("");
        const name = kind === "auto" ? "autoRef" : "projectRef";
        this.resetCreateBranches(name, ref ?? modal.find(`[name=${name}]`).val());
    }

    testCreateRepository(kind) {
        const auto = kind === "auto";
        const modal = this.formModal("#create-modal");
        const url = Utils.repositoryURL(modal.find(`[name=${auto ? "autoUrl" : "projectUrl"}]`).val());
        const result = modal.find(auto ? "[data-auto-preflight-result]" : "[data-project-preflight-result]");
        const button = modal.find(auto ? "[data-test-auto]" : "[data-test-project]");
        const show = (state, text) => {
            result.removeClass("d-none text-muted text-success text-danger")
                .addClass(state === true ? "text-success" : state === false ? "text-danger" : "text-muted")
                .text(text || "");
        };
        if (url === "") {
            show(false, I18N.i("repository url required"));
            return;
        }
        const select = modal.find(`#create-env-${kind}-node`);
        const node = select.val();
        if (!node) {
            show(false, select.prop("disabled") ? select.find(":selected").text() : I18N.i("select repository test node"));
            select.trigger("focus");
            return;
        }
        let secretRef = String(modal.find(`[name=${auto ? "autoSecretRef" : "secretRef"}]`).val() || "").trim();
        if (auto && secretRef === "") {
            secretRef = String(modal.find("[name=secretRef]").val() || "").trim();
        }
        if (isSSHRepository(url) && !secretRef) {
            show(false, I18N.i("ssh deploy key required"));
            return;
        }
        const body = {
            url: url,
            ref: String(modal.find(`[name=${auto ? "autoRef" : "projectRef"}]`).val() || "").trim(),
            secretRef: secretRef,
            branches: true,
        };
        const seq = ++this.preflightSeq[kind];
        button.prop("disabled", true);
        show(null, `${I18N.i("testing")} (${node})`);
        this.api.environmentPreflight(node, body, (resp) => {
            if (!this.alive || seq !== this.preflightSeq[kind]) {
                return;
            }
            button.prop("disabled", false);
            this.setCreateBranches(auto ? "autoRef" : "projectRef", resp && resp.branches);
            show(true, `${I18N.i("project reachable")} (${node})`);
        }, (e, reason) => {
            if (!this.alive || seq !== this.preflightSeq[kind]) {
                return;
            }
            button.prop("disabled", false);
            show(false, `${I18N.i("project unreachable")} (${node}) · ${reason || I18N.i("request failed")}`);
        });
    }

    submitCreate() {
        if (this.isFormBusy("#create-modal")) {
            return;
        }
        const modal = this.formModal("#create-modal");
        const name = String(modal.find("[name=name]").val() || "").trim();
        const template = String(modal.find("[name=template]").val() || "");
        const projectURL = Utils.repositoryURL(modal.find("[name=projectUrl]").val());
        if (name === "") {
            this.showCreateStep(0);
            this.showCreateError(I18N.i("environment name required"));
            return;
        }
        const members = this.readCreateMembers(name);
        const error = template !== "" ? this.createMemberError(members) : "";
        if (error) {
            this.showCreateStep(0);
            this.showCreateError(error);
            return;
        }
        const form = modal.find("form");
        if (form.length > 0 && typeof form[0].checkValidity === "function" &&
            !form[0].checkValidity()) {
            form[0].reportValidity();
            return;
        }
        for (const step of [1, 2]) {
            if (!this.validateCreateStep(step)) {
                this.showCreateStep(step);
                this.showCreateError(I18N.i("ssh deploy key required"));
                return;
            }
        }
        const project = {url: projectURL};
        const ref = String(modal.find("[name=projectRef]").val() || "").trim();
        if (ref !== "") {
            project.ref = ref;
        }
        const repoPath = String(modal.find("[name=projectPath]").val() || "").trim();
        if (repoPath !== "") {
            project.path = repoPath;
        }
        const postCreate = String(modal.find("[name=postCreate]").val() || "").trim();
        if (postCreate !== "") {
            project.postCreate = postCreate;
        }
        const secretRef = String(modal.find("[name=secretRef]").val() || "").trim();
        if (secretRef !== "") {
            project.auth = {type: "ssh_deploy_key", secretRef: secretRef};
        }
        const autoURL = Utils.repositoryURL(modal.find("[name=autoUrl]").val());
        if (autoURL !== "") {
            project.auto = {url: autoURL};
            const autoRef = String(modal.find("[name=autoRef]").val() || "").trim();
            if (autoRef !== "") project.auto.ref = autoRef;
            const autoPath = String(modal.find("[name=autoPath]").val() || "").trim();
            if (autoPath !== "") project.auto.path = autoPath;
            const autoDir = String(modal.find("[name=autoDir]").val() || "").trim();
            if (autoDir !== "") project.auto.dir = autoDir;
            const autoSecret = String(modal.find("[name=autoSecretRef]").val() || "").trim();
            if (autoSecret !== "") {
                project.auto.auth = {type: "ssh_deploy_key", secretRef: autoSecret};
            }
        }
        const sshKeys = String(modal.find("[name=sshKeys]").val() || "")
            .split(/\r?\n/)
            .map((key) => key.trim())
            .filter(Boolean);
        const cloneMode = String(modal.find("[name=clone]").val() || "linked");
        const body = {clone: cloneMode};
        if (template !== "") Object.assign(body, environmentSource(template));
        if (projectURL !== "") body.project = project;
        const days = Number(modal.find("#create-env-ttl").val());
        if (days !== DEFAULT_DEPLOYMENT_DAYS) {
            body.ttl = days + "d";
        }
        if (members.length > 1 || members[0].name !== name) {
            body.members = members;
        } else {
            if (members[0].labels) body.labels = members[0].labels;
            if (members[0].dataDisks) body.dataDisks = members[0].dataDisks;
        }
        if (sshKeys.length > 0) {
            body.sshKeys = sshKeys;
        }
        if (this.cloneResources) {
            body.resources = {...this.cloneResources};
        }
        const networks = this.readCreateNetworks(true);
        if (networks.length > 0) {
            body.networks = networks;
        }
        const errorBox = modal.find("[data-environment-error]");
        errorBox.addClass("d-none").text("");
        this.setFormBusy("#create-modal", true);
        this.api.createEnvironment({name, ...readVisibility(modal, "create-env"), parameters: body}, (resp) => {
            if (!this.alive) {
                return;
            }
            this.setFormBusy("#create-modal", false);
            this.clearCloneDraft();
            this.closeForm("#create-modal");
            resp = resp || {};
            Alert.success(this.api.tasks, I18N.i("environment saved"));
            document.dispatchEvent(new Event("polarstar:stats"));
            this.refresh();
        }, (err) => {
            if (!this.alive) {
                return;
            }
            this.setFormBusy("#create-modal", false);
            errorBox.removeClass("d-none").text(this.reason(err));
            this.alertFailure(err);
        });
    }
}

export class Schedules extends EnvironmentPage {
    constructor(props) {
        super({...props, title: "schedule title", description: "schedule description",
            icon: "bi-clock", tone: "tone-amber", filter: "schedule search",
            loading: "loading", empty: "schedule empty list", failed: "schedule load failed",
            count: "schedule count"});
        this.render();
        this.loading();
    }

    loading() {
        super.loading();
        $(this.id("#schedule-create")).on("click", () => this.openCreator());
    }

    batchDefinitions() {
        return [{
            action: "delete", label: "schedule delete", icon: "bi-trash", danger: true,
            run: (item, done, fail) => this.api.deleteBootstrapSchedule(item.name, done, fail, item.version),
            confirm: {
                title: "schedule confirm",
                prompt: "schedule delete prompt",
                hint: "schedule delete history",
            },
        }];
    }

    rowValue(row) {
        return {...super.rowValue(row), version:row.attr("data-version")};
    }

    openCreator() {
        if (this.formModal("#schedule-create-modal").length) return;
        const modal = $(this.compile(`
            <div id="schedule-create-modal" class="modal" role="dialog" tabindex="-1" aria-labelledby="schedule-create-title">
                <div class="modal-dialog modal-dialog-centered modal-lg create-modal create-modal-scrollable" role="document">
                    <div class="modal-content">
                        <div class="modal-header">
                            <h5 class="modal-title" id="schedule-create-title">{{'schedule create' | i}}</h5>
                            <button class="close" type="button" data-dismiss="modal" aria-label="{{'cancel' | i}}">
                                <span aria-hidden="true">&times;</span>
                            </button>
                        </div>
                        <div class="modal-body" id="bootstrapSchedule"><div role="status">{{'loading' | i}}</div></div>
                    </div>
                </div>
            </div>`, {})).appendTo(this.id());
        const root = modal.find("#bootstrapSchedule");
        const dispose = mountScheduleCreator(this, root, count => {
            hideModal(modal);
            Alert.success(this.api.tasks, I18N.i("schedule created").replace("{count}", count));
            this.refresh();
        });
        modal.one("hidden.bs.modal", () => {
            dispose();
            modal.modal("dispose").remove();
            if (this.alive) $(this.id("#schedule-create")).trigger("focus");
        });
        this.openModal(modal);
    }

    destroy() {
        super.destroy();
        hideModal(this.formModal("#schedule-create-modal"));
    }

    toolbar() {
        return environmentTabs("schedule");
    }

    rightToolbar() {
        return `<div class="env-toolbar-actions">
            <button type="button" id="schedule-create" aria-haspopup="dialog" class="btn btn-outline-info btn-sm">
                <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'schedule create' | i}}
            </button>
        </div>`;
    }

    fetch(done, fail) {
        this.fetchDeploymentList((ok, error) => this.api.bootstrapSchedules(ok, error), done, fail);
    }

    normalize(resp) {
        return super.normalize(resp).filter(item => item.plan || item.mixed || item.runCount).map(item => {
            const view = normalizeEnvironment({...item, deployment:true, managed:true});
            const plan = item.plan;
            const label = I18N.i(item.mixed ? "schedule different" : !plan ? "schedule none" :
                plan.enabled ? "enabled" : "schedule paused");
            const period = plan ? I18N.i("schedule " + plan.period) : "—";
            const results = Object.entries(item.latest?.states || {}).map(([state, count]) => ({
                label:I18N.i("schedule " + state), count, tone:scheduleResultTone(state),
            }));
            return {...view, label, period, hasPlan:!!plan || item.mixed, runCount:item.runCount,
                running:item.running > (item.latest?.states.running || 0) ? item.running : 0,
                results, started:item.latest ? formatShortTime(item.latest.started) : "—", startedAt:item.latest?.started,
                tone:item.mixed ? "warning" : plan?.enabled ? "success" : "secondary",
                next:plan?.enabled ? formatShortTime(plan.nextAt) : "—", nextAt:plan?.enabled ? plan.nextAt : "",
                search:[view.search, label, period, ...results.map(result => result.label)].join(" ")};
        }).filter(view => view.canSchedule);
    }

    headers() {
        return `${this.selectHeader()}<th>{{'schedule title' | i}}</th><th>{{'state' | i}}</th>
            <th>{{'schedule period' | i}}</th><th>{{'schedule next' | i}}</th>
            <th>{{'schedule latest' | i}}</th><th>{{'schedule history' | i}}</th>
            <th>{{'instances' | i}}</th><th>{{'owner' | i}}</th>`;
    }

    columnCount() {
        return 9;
    }

    renderRows(items) {
        $(this.id("#table-body")).html(this.compile(`
            {{each items v}}
            <tr class="js-row" data-name="{{v.name}}" data-version="{{v.version}}">
                <td class="cell-select"><input type="checkbox" class="js-select" {{if !v.hasPlan}}disabled{{/if}}
                    aria-label="{{'select row' | i}} {{v.name}}"></td>
                <td><a href="{{v.scheduleHref}}" data-schedule-detail>{{v.name}}</a></td>
                <td><span class="badge badge-{{v.tone}}">{{v.label}}</span></td>
                <td>{{v.period}}</td><td class="text-nowrap" title="{{v.nextAt}}">{{v.next}}</td>
                <td class="text-nowrap" data-latest title="{{v.startedAt}}">
                    <div>{{v.started}}</div>
                    {{each v.results result}}<span class="badge badge-{{result.tone}} mr-1">{{result.label}} · {{result.count}}</span>{{/each}}
                </td>
                <td>{{if v.runCount}}<a href="{{v.scheduleHref}}?history" data-schedule-history
                    aria-label="{{v.name}} · {{'schedule history' | i}} · {{v.runCount}}">{{v.runCount}}</a>{{else}}0{{/if}}
                    {{if v.running}}<span class="badge badge-info">{{'schedule running' | i}} · {{v.running}}</span>{{/if}}</td>
                <td>{{v.members.length}}</td><td>{{v.owner}}</td>
            </tr>
            {{/each}}`, {items}));
    }
}

export class ScheduleDetail extends EnvironmentPage {
    constructor(props) {
        super(props);
        this.heading = I18N.i("schedule title")+" · "+props.name;
        this.title(this.heading);
        this.render();
        this.root = $(this.id("#bootstrapSchedule"));
        this.status = $(this.id("#schedule-status"));
        this.loadSchedule();
    }

    template() {
        return this.compile(`
        <div id="index" class="polarstar-page">
            <div id="schedule-page" class="card shadow">
                <div class="card-header d-flex align-items-center flex-wrap">
                    <a class="btn btn-outline-dark btn-sm mr-3" href="#/schedule" id="schedule-back">
                        <i class="bi bi-arrow-left" aria-hidden="true"></i>{{'schedule title' | i}}
                    </a>
                    <h5 class="mb-0 mr-auto text-break" id="scheduleTitle">{{heading}}</h5>
                    <a id="schedule-detail" hidden>{{'schedule view deployment' | i}} <i class="bi bi-arrow-up-right" aria-hidden="true"></i></a>
                </div>
                <div class="card-body">
                    <div id="schedule-status" role="status" class="small">{{'loading' | i}}</div>
                    <div id="bootstrapSchedule"></div>
                </div>
            </div>
        </div>`, {heading:this.heading});
    }

    loadSchedule() {
        const {environment, name, run} = this.props;
        this.api.environmentDeployment(environment, name, resp => {
            if (!this.alive) return;
            const view = normalizeEnvironment({...resp, environment, deployment:true, managed:true});
            if (!view.canSchedule) {
                this.status.text(I18N.i("schedule unavailable"));
                return;
            }
            this.status.empty();
            $(this.id("#schedule-detail")).attr("href", view.detailHref).prop("hidden", false);
            this.disposeSchedule = mountBootstrapSchedule(this, view, this.root, run, this.props.history);
        }, err => this.loadError(err));
    }

    loadError(err) {
        if (this.alive) this.status.text(I18N.i("schedule load failed")+" · "+this.reason(err));
    }

    destroy() {
        this.disposeSchedule?.();
        super.destroy();
    }
}

// The deployment list can start a run without enabling row or batch actions.
export class Deployments extends EnvironmentPage {
    constructor(props) {
        super({...props, title: "environment", description: "cluster environments description",
            icon: "bi-box-seam", tone: "tone-amber", filter: "filter deployments",
            loading: "loading", empty: "no deployments", failed: "failed to load deployments",
            count: "deployments count"});
        this.writer = false;
        this.render();
        this.loading();
    }

    toolbar() {
        return environmentTabs("deployments");
    }

    rightToolbar() {
        if (!this.canCreate) return "";
        return `<div class="env-toolbar-actions">
            <button type="button" id="add-deployment" class="btn btn-outline-info btn-sm" aria-haspopup="dialog">
                <i class="bi bi-plus-lg" aria-hidden="true"></i>{{'add deployment' | i}}
            </button>
        </div>`;
    }

    loading() {
        super.loading();
        this.bindTaskDialog();
        $(this.id("#add-deployment")).on("click", () => this.selectParameters());
    }

    selectParameters() {
        if (!this.canCreate || this.formModal("#select-parameters-modal").length) return;
        const modal = $(this.compile(`
        <div id="select-parameters-modal" class="modal" tabindex="-1" role="dialog" aria-labelledby="select-parameters-title">
          <div class="modal-dialog modal-dialog-centered" role="document">
            <form class="modal-content">
              <div class="modal-header">
                <h5 id="select-parameters-title" class="modal-title">{{'add deployment' | i}}</h5>
                <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}">&times;</button>
              </div>
              <div class="modal-body">
                <label for="deploy-environment">{{'env configuration' | i}}</label>
                <select id="deploy-environment" class="form-control form-control-sm" required disabled>
                  <option value="">{{'loading' | i}}</option>
                </select>
                <small class="form-text text-muted" data-select-hint>{{'deployment defaults hint' | i}}</small>
                <a href="#/environments" class="small" data-select-empty hidden>{{'env configuration' | i}}</a>
                <div class="text-danger mt-2" role="alert" data-select-error></div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">{{'cancel' | i}}</button>
                <button type="submit" class="btn btn-outline-info btn-sm" disabled>{{'next step' | i}}</button>
              </div>
            </form>
          </div>
        </div>`)).appendTo(this.id());
        const select = modal.find("#deploy-environment");
        const next = modal.find("[type=submit]");
        select.on("change", () => next.prop("disabled", !select.val()));
        modal.find("form").on("submit", event => {
            event.preventDefault();
            const environment = select.val();
            if (!environment || next.prop("disabled")) return;
            modal.one("hidden.bs.modal", () => this.openDeployment(environment, this.items));
            hideModal(modal);
        });
        modal.one("hidden.bs.modal", () => modal.modal("dispose").remove());
        this.openModal(modal);
        this.api.environments(resp => {
            if (!this.alive || !modal[0].isConnected) return;
            const items = (resp.items || []).filter(item => Permission.canUseEnvironmentParameters(item));
            modal.find("[data-select-hint]").prop("hidden", !items.length);
            modal.find("[data-select-empty]").prop("hidden", !!items.length);
            select.empty().append(new Option(I18N.i(items.length ? "select environment parameters" : "no cluster environments"), ""));
            for (const item of items) select.append(new Option(item.name, item.name));
            select.prop("disabled", !items.length).trigger("focus");
        }, err => {
            if (!this.alive || !modal[0].isConnected) return;
            select.empty();
            modal.find("[data-select-error]").text(this.reason(err));
        });
    }

    fetch(done, fail) {
        this.fetchDeploymentList((ok, error) => this.api.deployments(ok, error), done, fail);
    }

    normalize(resp) {
        return super.normalize(resp).map(item => normalizeEnvironment({...item, deployment: true, managed: true}));
    }

    headers() {
        return `${this.selectHeader()}<th>{{'name' | i}}</th><th>{{'state' | i}}</th>
            <th>{{'owner' | i}}</th><th>{{'visibility' | i}}</th><th>{{'node' | i}}</th>
            <th>{{'instance' | i}}</th><th>{{'task' | i}}</th><th>{{'updated at' | i}}</th>`;
    }

    columnCount() {
        return 8 + Number(this.selectable);
    }

    rowKey(row) {
        return JSON.stringify([row.attr("data-environment"), row.attr("data-name")]);
    }

    renderRows(items) {
        $(this.id("#table-body")).html(this.compile(`
            {{each items v}}
            <tr class="js-row" data-name="{{v.name}}" data-environment="{{v.environment}}">
                ${this.selectable ? `<td class="cell-select"><input class="js-select" type="checkbox"
                    aria-label="{{'select row' | i}}"></td>` : ""}
                <td><a href="{{v.detailHref}}">{{v.name}}</a></td>
                <td><span class="{{v.stateClass}}" data-state="{{v.state}}">{{v.stateLabel}}</span>
                    ${expiryNotice("v")}</td>
                <td>{{v.owner}}</td>${VISIBILITY_CELL}<td>{{v.node}}</td>
                <td>{{each v.instances inst idx}}{{if idx}}, {{/if}}
                    {{if inst.href}}<a href="{{inst.href}}">{{inst.text}}</a>{{else}}{{inst.text}}{{/if}}
                {{/each}}</td>
                <td>{{if v.canOpenTask}}<button type="button" class="btn btn-link btn-sm p-0 res-code"
                        data-deployment-task="{{v.taskID}}" aria-haspopup="dialog">{{v.taskID}}</button>
                    {{else}}<code>{{v.taskID || '—'}}</code>{{/if}}</td>
                <td class="text-nowrap" title="{{v.updatedAt}}">{{v.updatedText}}</td>
            </tr>
            {{/each}}`, {items}));
    }
}

export class EnvironmentDetail extends EnvironmentPage {
    // {
    //    parent: "#container",
    //    name: "env-1",
    // }
    constructor(props) {
        super(Object.assign({}, props, {
            parent: "#container",
            title: props.environment ? "deployment" : "env configuration",
            description: "cluster environments description",
            icon: "bi-box-seam",
            tone: "tone-amber",
            loading: "loading",
            empty: "no cluster environments",
            failed: "failed to load cluster environments",
            count: "cluster environments count",
            filter: "filter cluster environments",
        }));
        this.name = String(props.name || "");
        this.environment = props.environment || "";
        this.logLink = new URLSearchParams(window.location.hash.split("?")[1]);
        this.api = new ClusterApi({silent: true});
        this.deploymentActions = new DeploymentActions(this);
        this.view = null;
        this.render();
        this.loading();
    }

    loading() {
        this.bindTaskDialog();
        this.title(I18N.i(this.environment ? "deployment" : "env configuration"));
        $(this.id("#refresh")).off("click").on("click", () => this.refresh());
        this.bindCloneModal();
        this.refresh();
    }

    // The detail route has no create wizard; hand the source definition to the
    // Environments route so the copy opens in the same editable wizard.
    openClone(item) {
        if (!item?.canClone) {
            return;
        }
        if (this.canCreate && !item.source && item.template && item.template !== "—") {
            pendingEnvironmentClone = item;
            window.location.hash = "#/environments";
            return;
        }
        super.openClone(item);
    }

    template() {
        return this.compile(`
        <div id="index">
        <div id="environment-detail" class="card shadow" data-detail-kind="{{if isDeployment}}deployment{{else}}parameters{{/if}}">
            <div class="card-header">
                <div class="row align-items-center">
                    <div class="col-auto mr-2">
                        <a class="btn btn-outline-dark btn-sm" href="{{backHref}}">
                            <i class="bi bi-arrow-left" aria-hidden="true"></i>{{backLabel | i}}
                        </a>
                    </div>
                    <div class="col-auto mr-auto">
                        <div class="page-head">
                            {{if isDeployment}}
                            <span class="page-mark tone-emerald"><i class="bi bi-play-circle" aria-hidden="true"></i></span>
                            {{else}}
                            <span class="page-mark tone-amber"><i class="bi bi-sliders" aria-hidden="true"></i></span>
                            {{/if}}
                            <span class="page-head-text">
                                <span class="page-head-line">
                                    <span class="page-head-title" id="env-title">{{name}}</span>
                                </span>
                                <span class="page-head-desc" id="env-subtitle">{{if isDeployment}}{{'deployment' | i}}{{else}}{{'env configuration' | i}}{{/if}}</span>
                            </span>
                        </div>
                    </div>
                    <div class="col-auto">
                        <span id="env-state" class="res-state st-unknown">—</span>
                        <button id="refresh" type="button" class="btn btn-outline-dark btn-sm">
                            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>{{'refresh' | i}}
                        </button>
                    </div>
                </div>
            </div>
            <div id="env-body" class="card-body"></div>
        </div>
        ${BUNDLES_MODAL}
        <div id="confirm-modal" class="modal fade" tabindex="-1" role="dialog" aria-hidden="true"></div>
        ${this.writer ? this.cloneModalHTML() : ""}
        </div>`, {name: this.name, isDeployment: Boolean(this.environment), backHref: this.environment ? "#/deployments" : "#/environments",
            backLabel: this.environment ? "project deployments" : "env configuration"});
    }

    destroy() {
        super.destroy();
        hideModal(this.formModal("#env-renew-modal"));
    }

    readDeployment(done, fail) {
        this.api.environmentDeployment(this.environment, this.name, (resp) =>
            done(normalizeEnvironment({...resp, deployment: true, environment: this.environment})), fail);
    }

    refresh() {
        const seq = ++this.seq;
        this.view = null;
        $(this.id("#env-state")).attr("class", "res-state st-unknown").text("—");
        $(this.id("#env-body")).html(`<div class="text-center text-muted py-4">
            <span class="spinner-border spinner-border-sm mr-2" role="status" aria-hidden="true"></span>
            ${I18N.i("loading")}</div>`);
        if (this.environment) {
            this.readDeployment((view) => {
                if (!this.alive || seq !== this.seq) return;
                this.view = view;
                this.apply(view);
                this.openLinkedLog(view);
                this.trackDeploymentState(seq, (ok, fail) => this.readDeployment(ok, fail), next => {
                    if (JSON.stringify(next) === JSON.stringify(this.view)) return;
                    this.view = next;
                    this.apply(next);
                });
            }, (err) => {
                if (this.alive && seq === this.seq) this.renderError(err);
            });
            return;
        }
        this.api.environment(this.name, (resp) => {
            if (!this.alive || seq !== this.seq) {
                return;
            }
            this.view = normalizeEnvironment(resp);
            this.apply(this.view);
        }, (err) => {
            if (!this.alive || seq !== this.seq) {
                return;
            }
            this.renderError(err);
        });
    }

    openLinkedLog(view) {
        if (!this.logLink) return;
        const run = this.logLink.get("run");
        const uuid = this.logLink.get("bootstrap");
        this.logLink = null;
        if (run && view.canSchedule) {
            window.location.replace(view.scheduleHref+"?run="+encodeURIComponent(run));
        } else if (uuid) {
            const index = view.members.findIndex(member => member.instance === uuid);
            const button = $(this.id(`#env-body [data-member-log][data-member-index="${index}"]`))[0];
            if (button) this.openMemberLog(view.name, button, true);
        }
    }

    renderError(err) {
        const reason = this.reason(err || {});
        $(this.id("#env-state")).attr("class", "res-state st-crashed").text(I18N.i("failed"));
        $(this.id("#env-body")).html(this.compile(`
            <div class="alert alert-danger mb-0" role="alert">
                <i class="bi bi-exclamation-triangle" aria-hidden="true"></i>
                {{'failed to load cluster environments' | i}}
                <span class="text-muted small d-block mt-1">{{reason}}</span>
            </div>`, {reason: String(reason)}));
    }

    apply(view) {
        const name = view.name || this.name;
        const kind = I18N.i(view.definition ? "env configuration" : "deployment");
        this.title(`${name} · ${kind}`);
        $(this.id("#env-title")).text(name);
        const subtitle = $(this.id("#env-subtitle")).text(kind);
        if (this.environment) {
            const source = view.envHref ? $("<a>", {href: view.envHref}).text(this.environment)
                : document.createTextNode(this.environment);
            subtitle.append(" · ", source);
            if (view.revision) subtitle.append(` · v${view.revision}`);
        }
        $(this.id("#env-state")).attr("class", `res-state ${view.stateClass}`)
            .attr("data-state", view.state).text(view.stateLabel);
        const body = $(this.id("#env-body"));
        body.html(this.compile(this.detailTemplate(view), {...view, summary: overviewSections(view)}));
        bindDetailTabs(body.find("#env-detail-tabs"));
        $(this.id("[data-environment-bundles]")).on("click", (event) =>
            this.openBundles(view, event.currentTarget));
        this.bindMemberLogs($(this.id("#env-body")), name);
        this.deploymentActions.bind(view);
        this.bindActions();
        if (view.definition) this.loadInstanceSizes(view);
        else if (view.canOpenTask) {
            this.loadTask(view.taskID, $(this.id("#env-task-state")));
        }
    }

    loadInstanceSizes(view) {
        const rows = view.parameters.rows;
        if (!Permission.canReadCatalog() || !rows.some(row => row.template)) return;
        const cells = $(this.id("#env-parameter-instances [data-instance-size]"));
        this.api.templates({limit: 1000}, resp => {
            if (!this.alive || this.view !== view) return;
            const templates = new Map();
            for (const entry of resp.items || []) {
                if (!templates.has(entry.name)) templates.set(entry.name, []);
                templates.get(entry.name).push(entry);
            }
            rows.forEach((row, index) => {
                const entries = templates.get(row.template);
                if (!entries?.length) return;
                const variants = templateVariants(entries);
                const sizes = uniqueValues(variants.map(variant => variant.spec));
                $(this.id(`[data-summary-size="${index}"]`)).text(sizes.length === 1 ? sizes[0] : I18N.i("varies by node"));
                const cell = cells.eq(index).empty();
                for (const variant of variants) {
                    const nodes = variants.length > 1 ? variant.nodes.join(", ") : "";
                    $("<div>").text([nodes, variant.spec].filter(Boolean).join(" · ")).appendTo(cell);
                    if (variant.source) $("<div>", {class:"small text-muted"}).text(variant.source).appendTo(cell);
                }
            });
        }, () => {
            // Keep the template reference when catalog access is unavailable.
        });
    }

    detailTemplate(view) {
        return `
        {{if writable || canUseParameters || canReadBundles}}
        <div class="card-body-hdl" {{if writable || canUseParameters}}id="env-actions"{{/if}}>
            {{if deployment && writable}}
            <span class="text-nowrap">
                <button data-action="renew" type="button" class="btn btn-outline-info btn-sm" aria-haspopup="dialog">
                    <i class="bi bi-calendar-plus" aria-hidden="true"></i>{{'renew environment' | i}}
                </button>
                {{if canSchedule}}
                <a data-action="schedule" class="btn btn-outline-info btn-sm" href="{{scheduleHref}}">
                    <i class="bi bi-clock" aria-hidden="true"></i>{{'schedule title' | i}}
                </a>
                {{/if}}
            </span>
            {{/if}}
            {{if canReadBundles}}
            <button type="button" class="btn btn-outline-info btn-sm" data-environment-bundles aria-haspopup="dialog">
                ${BUNDLES_LABEL}
            </button>
            {{/if}}
            {{if writable}}
                <button data-action="visibility" type="button" class="btn btn-outline-info btn-sm" aria-haspopup="dialog">
                    <i class="bi bi-eye" aria-hidden="true"></i>{{'set visibility' | i}}
                </button>
            {{/if}}
            {{if canUseParameters}}
                <button data-action="deploy" type="button" class="btn btn-outline-success btn-sm">
                    <i class="bi bi-play-fill" aria-hidden="true"></i>{{'deploy' | i}}
                </button>
                <button data-action="clone" type="button" class="btn btn-outline-info btn-sm">
                    <i class="bi bi-files" aria-hidden="true"></i>{{'clone environment' | i}}
                </button>
                <button data-action="export" type="button" class="btn btn-outline-dark btn-sm">
                    <i class="bi bi-download" aria-hidden="true"></i>{{'export environment parameters' | i}}
                </button>
            {{/if}}
            {{if writable}}
                {{if deployment && state === 'failed'}}
                <button data-action="retry" type="button" class="btn btn-outline-warning btn-sm">
                    <i class="bi bi-arrow-repeat" aria-hidden="true"></i>{{'retry' | i}}
                </button>
                {{/if}}
                <button data-action="delete" type="button" class="btn btn-outline-danger btn-sm">
                    <i class="bi bi-trash" aria-hidden="true"></i>{{'delete' | i}}
                </button>
            {{/if}}
        </div>
        {{/if}}
        <div id="env-error" class="alert alert-danger d-none" role="alert"></div>
        ${environmentDetailTabs(view)}`;
    }

    openRenew(trigger) {
        if (!this.view?.deployment || !this.view.writable || this.formModal("#env-renew-modal").length) return;
        const modal = $(this.compile(`
            <div id="env-renew-modal" class="modal" tabindex="-1" role="dialog"
                 aria-labelledby="env-renew-title" aria-modal="true">
                <div class="modal-dialog modal-dialog-centered" role="document">
                    <form id="env-renew" class="modal-content">
                        <div class="modal-header">
                            <h5 id="env-renew-title" class="modal-title text-break">{{'renew deployment' | i}} · {{name}}</h5>
                            <button type="button" class="close" data-dismiss="modal" aria-label="{{'close' | i}}">
                                <span aria-hidden="true">&times;</span>
                            </button>
                        </div>
                        <div class="modal-body">
                            {{if expiresAt}}<p class="text-muted">{{'expires' | i}} · {{expiresAt}}</p>{{/if}}
                            <label for="env-renew-days">{{'environment ttl days' | i}}</label>
                            <input id="env-renew-days" type="number" class="form-control" min="1" max="365"
                                   step="1" value="365" required aria-describedby="env-renew-hint">
                            <small id="env-renew-hint" class="form-text text-muted">{{'renew from today' | i}}</small>
                            <div id="env-renew-error" class="alert alert-danger mt-3 mb-0 d-none" role="alert"></div>
                        </div>
                        <div class="modal-footer">
                            <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">{{'cancel' | i}}</button>
                            <button type="submit" class="btn btn-outline-info btn-sm">{{'renew environment' | i}}</button>
                        </div>
                    </form>
                </div>
            </div>`, this.view)).appendTo(this.id());
        const days = modal.find("#env-renew-days");
        const error = modal.find("#env-renew-error");
        const controls = modal.find(":input");
        modal.one("shown.bs.modal", () => days.trigger("focus").select());
        modal.on("hide.bs.modal", event => {
            if (this.alive && days.prop("disabled")) event.preventDefault();
        });
        modal.one("hidden.bs.modal", () => {
            modal.remove();
            if (this.alive && trigger.isConnected) trigger.focus({preventScroll: true});
        });
        days.on("input", () => error.addClass("d-none").text(""));
        const version = this.view?.version;
        modal.find("form").on("submit", event => {
            event.preventDefault();
            if (days.prop("disabled") || !days[0].reportValidity()) return;
            controls.prop("disabled", true);
            error.addClass("d-none").text("");
            this.api.renewEnvironmentDeployment(this.environment, this.name, days[0].valueAsNumber + "d", () => {
                if (!this.alive) return;
                controls.prop("disabled", false);
                hideModal(modal);
                Alert.success(this.api.tasks, I18N.i("deployment renewed"));
                document.dispatchEvent(new Event("polarstar:stats"));
                this.refresh();
            }, err => {
                if (!this.alive) return;
                controls.prop("disabled", false);
                error.removeClass("d-none").text(this.reason(err));
                days.trigger("focus").select();
            }, version);
        });
        this.openModal(modal);
    }

    bindActions() {
        $(this.id("#env-actions"))
            .off("click.polarstar", "[data-action]")
            .on("click.polarstar", "[data-action]", (e) => {
                if (e.currentTarget.matches("a[href]")) return;
                e.preventDefault();
                this.onAction($(e.currentTarget));
            });
    }

    onAction(button) {
        const action = String(button.attr("data-action") || "");
        if (action === "export" && this.view?.exportRecord) {
            exportEnvironmentFiles([this.view.exportRecord], this.api.tasks);
            return;
        }
        if (action === "visibility") {
            this.openVisibility(this.view);
            return;
        }
        if (action === "renew") {
            this.openRenew(button[0]);
            return;
        }
        if (action === "deploy") {
            // Only the deployment form needs existing names to suggest an unused one.
            button.prop("disabled", true);
            $(this.id("#env-error")).addClass("d-none").text("");
            this.api.environmentDeployments(this.name, resp => {
                if (!this.alive || !button[0].isConnected) return;
                button.prop("disabled", false);
                this.openDeployment(this.name, resp.items || []);
            }, err => {
                if (!this.alive || !button[0].isConnected) return;
                button.prop("disabled", false);
                $(this.id("#env-error")).removeClass("d-none").text(this.reason(err));
            });
            return;
        }
        if (action === "clone") {
            this.openClone(this.view);
            return;
        }
        if (action === "retry") {
            const name = this.view ? (this.view.name || this.name) : this.name;
            this.retryEnvironment(name, button, () => {
                $(this.id("#env-error")).addClass("d-none").text("");
                this.refresh();
            }, (message) => {
                $(this.id("#env-error")).removeClass("d-none").text(message);
            });
            return;
        }
        if (action !== "delete") {
            return;
        }
        const name = this.view ? (this.view.name || this.name) : this.name;
        this.confirmDelete(name, () => {
            window.location.hash = this.environment ? "#/deployments" : "#/environments";
        }, (message) => {
            $(this.id("#env-error")).removeClass("d-none").text(message);
        });
    }
}
