import {bindVisibility, readVisibility} from "../common/visibility.js";
import {Widget} from "../widget.js";
import {I18N} from "../../lib/i18n.js";
import {Utils} from "../../lib/utils.js";
import {SavedSSHKeysWid} from "./savedsshkeys.js";
import {readDataDisks, renderDataDisks} from "./environmentdisks.js";
import {bindResourceNodes, environmentKeys, fillKeySelect, formatInstanceLabels, isSSHRepository,
    environmentSources, fillSources, instanceSource, selectedSource,
    readInstanceLabels, visibilitySelect, executionTimeoutParts, executionTimeoutValue} from "./environmentfields.js";

export const DEFAULT_DEPLOYMENT_DAYS = 3;
export const DEFAULT_DEPLOYMENT_TTL = `${DEFAULT_DEPLOYMENT_DAYS}d`;

const steps = [
    {id: "basics", label: "environment basics", required: true},
    {id: "project", label: "git repository", required: true},
    {id: "auto", label: "automation repository", required: false},
    {id: "guest", label: "guest configuration", required: false},
];

function requirementMark(required) {
    const label = I18N.i(required ? "required" : "optional");
    const icon = required ? "bi-asterisk is-required" : "bi-circle";
    return `<i class="bi ${icon} env-step-status" role="img" aria-label="${label}" title="${label}"></i>`;
}

function repositoryFields(auto) {
    const id = auto ? "auto" : "project";
    return `
        <div class="form-group">
            <label for="deploy-${id}-url">{{'${auto ? "automation repo url" : "project url"}' | i}}</label>
            <input id="deploy-${id}-url" ${auto ? "" : "required"} class="form-control form-control-sm" autocomplete="off">
        </div>
        <div class="form-row">
            <div class="form-group col-sm-6">
                <label for="deploy-${id}-ref">{{'git ref' | i}}</label>
                <input id="deploy-${id}-ref" class="form-control form-control-sm" placeholder="{{'default branch' | i}}">
            </div>
            <div class="form-group col-sm-6">
                <label for="deploy-${id}-path">{{'guest path' | i}}</label>
                <input id="deploy-${id}-path" class="form-control form-control-sm">
            </div>
        </div>
        ${auto ? `<div class="form-group">
            <label for="deploy-auto-dir">{{'automation scripts dir' | i}}</label>
            <input id="deploy-auto-dir" class="form-control form-control-sm" placeholder=".star/auto">
        </div>` : ""}
        <label for="deploy-${id}-key">{{'${auto ? "automation deploy key" : "project git key"}' | i}}</label>
        <select id="deploy-${id}-key" class="form-control form-control-sm"></select>
        <small class="form-text text-muted">{{'${auto ? "automation deploy key hint" : "ssh repository key hint"}' | i}}</small>`;
}

// Each opening starts with the resolved configuration, including Git defaults.
// Submit a separate copy so subsequent Env or Git edits cannot change the run.
export class EnvironmentDeployWid extends Widget {
    constructor(props) {
        super(props);
        this.host = props.host;
        this.modal = this.host.closest(".modal");
        this.defaults = props.choices.defaults;
        this.render();
    }

    render() {
        const {api, name, choices} = this.props;
        const base = this.defaults;
        const project = base.project || {};
        const instances = (choices.members.length ? choices.members : [""]).map((name, i) => ({
            name, ...instanceSource(base.members?.[i], base),
        }));
        this.host.html(this.compile(`
        <div class="row env-wizard-layout">
          <div class="col-md-3 border-right mb-2 mb-md-0">
            <nav class="nav flex-column nav-pills env-wizard-steps">
              {{each steps step idx}}
              <button type="button" class="nav-link text-left" data-deploy-tab="{{step.id}}">
                <span>{{idx + 1}}. {{step.label | i}}{{if step.id === 'guest'}} · SSH{{/if}}</span>
                {{if step.required}}${requirementMark(true)}{{else}}${requirementMark(false)}{{/if}}
              </button>
              {{/each}}
            </nav>
          </div>
          <div class="col-md-9">
            <p class="small text-muted mb-3">{{'deployment defaults hint' | i}}</p>
            <section data-deploy-panel="basics">
              <div class="form-row">
                <div class="form-group col-sm-5">
                    <label for="environment-deploy-name">{{'deployment name' | i}}</label>
                    <input id="environment-deploy-name" required class="form-control form-control-sm" autocomplete="off">
                </div>
                <div class="form-group col-sm-4">
                    <label for="deploy-ttl">{{'deployment lifetime' | i}}</label>
                    <input id="deploy-ttl" class="form-control form-control-sm" placeholder="${DEFAULT_DEPLOYMENT_TTL}">
                </div>
                <div class="form-group col-sm-3">
                    <label for="deploy-visibility">{{'visibility' | i}}</label>
                    ${visibilitySelect("deploy-visibility")}
                </div>
              </div>
              <div class="form-row">
                <div class="form-group col-sm-6 mt-2 mb-2">
                    <label for="deploy-execution-timeout">{{'execution timeout' | i}}</label>
                    <div class="input-group">
                        <input id="deploy-execution-timeout" type="number" min="1" max="8760" step="1"
                               class="form-control form-control-sm" required aria-describedby="deploy-execution-timeout-hint">
                        <div class="input-group-append">
                            <select id="deploy-execution-timeout-unit" class="form-control form-control-sm">
                                <option value="h">{{'execution timeout hours' | i}}</option>
                                <option value="d">{{'execution timeout days' | i}}</option>
                            </select>
                        </div>
                    </div>
                    <small id="deploy-execution-timeout-hint" class="form-text text-muted">{{'execution timeout hint' | i}}</small>
                </div>
                <div id="deploy-share" class="col-sm-6"></div>
              </div>
              <small id="deploy-visibility-hint" class="form-text text-muted mb-2" hidden>{{'deployment public hint' | i}}</small>
              <div id="deployment-placement" class="d-flex align-items-center mb-1">
                <strong>{{'instance placement' | i}}</strong>
                {{if instances.length > 1}}<button type="button" class="btn btn-link btn-sm ml-auto py-0" data-deploy-auto>
                    {{'auto place all' | i}}</button>{{/if}}
              </div>
              {{each instances member idx}}
              <div class="deploy-instance py-2" data-deploy-instance>
                <div class="form-row align-items-center">
                  <label for="deploy-node-{{idx}}" class="col-sm-5 text-break mb-1">{{if member.name}}{{member.name}} · {{/if}}{{'node' | i}}</label>
                  <div class="col-sm-7">
                    <select id="deploy-node-{{idx}}" class="form-control form-control-sm" data-deploy-member="{{member.name}}">
                        <option value="">{{'auto select node' | i}}</option>
                        {{each nodes node}}<option value="{{node}}">{{node}}</option>{{/each}}
                    </select>
                  </div>
                </div>
                <div class="form-row mt-1">
                  <div class="col-sm-7">
                    <label for="deploy-template-{{idx}}" class="small mb-1">{{if member.kind === 'template'}}{{'guest template' | i}}{{else}}{{'image library' | i}}{{/if}}</label>
                    <select id="deploy-template-{{idx}}" data-deploy-source required class="form-control form-control-sm"></select>
                  </div>
                  <div class="col-sm-5">
                    <label for="deploy-clone-{{idx}}" class="small mb-1">{{'clone mode' | i}}</label>
                    <select id="deploy-clone-{{idx}}" data-deploy-clone class="form-control form-control-sm">
                        <option value="linked">{{'linked clone' | i}}</option>
                        <option value="full">{{'full clone' | i}}</option>
                    </select>
                  </div>
                </div>
                <details class="mt-2">
                    <summary class="small">{{'labels' | i}} · {{'data disks' | i}}</summary>
                    <textarea data-deploy-labels class="form-control form-control-sm mt-2" rows="1"
                        aria-label="{{'labels' | i}}" placeholder="role=db, zone=east"></textarea>
                    <div data-env-disks></div>
                </details>
              </div>
              {{/each}}
              <small class="text-muted">{{'placement hint' | i}}</small>
              {{if instances.length > 1}}<small class="d-block text-muted">{{'placement network hint' | i}}</small>{{/if}}
              {{if networks.length}}
              <strong class="d-block mt-3">{{'environment networks' | i}}</strong>
              {{each networks network idx}}
              <div class="form-row align-items-center mt-2" data-deploy-network>
                <label for="deploy-prefix-{{idx}}" class="col-sm-3 text-break mb-0">{{network.name}} · {{'prefix' | i}}</label>
                <div class="col-sm-6"><input id="deploy-prefix-{{idx}}" class="form-control form-control-sm"
                    data-deploy-prefix required aria-label="{{'prefix' | i}}" value="{{network.prefix}}"></div>
                <div class="col-sm-3 d-flex align-items-center">
                    <label class="mb-0 mr-1 text-nowrap" for="deploy-mtu-{{idx}}">MTU</label>
                    <input id="deploy-mtu-{{idx}}" type="number" class="form-control form-control-sm" placeholder="1450"
                        data-deploy-mtu value="{{network.mtu || ''}}">
                </div>
              </div>
              {{/each}}
              {{/if}}
            </section>
            <section data-deploy-panel="project">${repositoryFields(false)}</section>
            <section data-deploy-panel="auto">${repositoryFields(true)}</section>
            <section id="deployment-keys" data-deploy-panel="guest">
              <div class="form-group">
                <label for="deploy-ssh-keys">{{'guest login keys' | i}}</label>
                <textarea id="deploy-ssh-keys" name="sshKeys" rows="3" class="form-control form-control-sm"
                    placeholder="{{'ssh public keys hint' | i}}"></textarea>
              </div>
              <small class="text-muted">{{'deployment keys hint' | i}}</small>
              <div class="form-group mt-3">
                <label for="deploy-post">{{'post create command' | i}}</label>
                <textarea id="deploy-post" rows="4" class="form-control form-control-sm text-monospace"></textarea>
              </div>
            </section>
            <small class="form-text text-warning" data-deploy-keys-error></small>
          </div>
        </div>`, {instances, nodes: choices.nodes, networks: base.networks || [],
            steps}));
        const find = selector => this.host.find(selector);
        find("[data-deploy-tab]").on("click", e => this.tab(e.currentTarget.dataset.deployTab));
        this.tab("basics");
        find("#environment-deploy-name").val(name);
        find("#deploy-ttl").val(base.ttl || base.expiresAt || DEFAULT_DEPLOYMENT_TTL);
        const executionTimeout = executionTimeoutParts(base.executionTimeout);
        find("#deploy-execution-timeout").val(executionTimeout.value);
        find("#deploy-execution-timeout-unit").val(executionTimeout.unit);
        bindVisibility(this.host, "deploy");
        const placement = find("[data-deploy-member]");
        const refreshNodes = () => find("[data-deploy-source], #deploy-project-key, #deploy-auto-key")
            .trigger("change.resourceNodes");
        placement.on("change", refreshNodes);
        find("[data-deploy-auto]").on("click", () => {
            placement.val("");
            refreshNodes();
        });
        this.instances = find("[data-deploy-instance]").get().map((element, i) => {
            const row = $(element);
            const member = base.members?.[i] || base;
            const {kind, value} = instances[i];
            const clone = member.clone || base.clone || "linked";
            const labels = formatInstanceLabels(member.labels, true);
            const disks = member.dataDisks ?? base.dataDisks ?? [];
            fillSources(row.find("[data-deploy-source]"), [], kind, "", "loading");
            row.find("[data-deploy-clone]").val(clone);
            row.find("[data-deploy-labels]").val(labels);
            renderDataDisks(row.find("[data-env-disks]"), disks);
            return {row, member, kind, value, clone, labels, disks, entries: []};
        });
        const rows = this.instances;
        for (const kind of new Set(rows.map(item => item.kind))) {
            const populateSources = (response, empty) => {
                if (this.instances !== rows) return;
                const entries = environmentSources(response, kind, choices.nodes);
                for (const item of rows) {
                    if (item.kind !== kind) continue;
                    item.entries = entries;
                    const select = item.row.find("[data-deploy-source]");
                    fillSources(select, entries, kind, item.value, empty);
                    bindResourceNodes(select, entries, item.row.find("[data-deploy-member]"));
                }
            };
            const catalog = kind === "template" ? "templates" : "images";
            api.catalogRows(catalog, resp => populateSources(resp), () => populateSources(null, "load " + catalog + " failed"));
        }
        const input = find("#deploy-ssh-keys").val((base.sshKeys || []).join("\n"));
        const picker = new SavedSSHKeysWid({parent: input.parent(), input, items: []});
        find("#deploy-post").val(project.postCreate || "");
        for (const [id, repo] of [["project", project], ["auto", project.auto || {}]]) {
            for (const field of ["url", "ref", "path", "dir"]) find(`#deploy-${id}-${field}`).val(repo[field] || "");
            find(`#deploy-${id}-url`).on("input", event => {
                const input = event.currentTarget;
                const {url, ref} = Utils.repositoryInput(input.value);
                if (url !== input.value.trim()) {
                    input.value = url;
                    find(`#deploy-${id}-ref`).val(ref);
                }
            });
        }
        const keys = find("#deploy-project-key");
        const autoKeys = find("#deploy-auto-key");
        const populate = response => {
            const {projectKeys, savedKeys} = environmentKeys(response, choices.nodes);
            picker.setItems(savedKeys);
            fillKeySelect(keys, I18N.i("public repository no key"), projectKeys, placement, project.auth?.secretRef || "");
            fillKeySelect(autoKeys, I18N.i("inherit project deploy key"), projectKeys, placement, project.auto?.auth?.secretRef || "");
            updateKeyRequirements();
        };
        // The automation repository can inherit the project's deploy key.
        const mark = field => {
            const label = find(`label[for="${field.id}"]`);
            label.find(".env-step-status").remove();
            label.append(requirementMark(field.required));
        };
        find("label[for]").each((_, label) => {
            if (label.control) mark(label.control);
        });
        const updateKeyRequirements = () => {
            for (const id of ["project", "auto"]) {
                const url = Utils.repositoryURL(find(`#deploy-${id}-url`).val());
                const select = find(`#deploy-${id}-key`)[0];
                select.required = isSSHRepository(url) && (id === "project" || !keys.val());
                mark(select);
            }
        };
        find("#deploy-project-url, #deploy-auto-url, #deploy-project-key").on("input change", updateKeyRequirements);
        populate(null);
        api.catalogRows("secrets", populate, () => {
            if (input[0].isConnected) find("[data-deploy-keys-error]").text(I18N.i("load public keys failed"));
        });
    }

    tab(name) {
        this.index = steps.findIndex(step => step.id === name);
        const last = this.index === steps.length - 1;
        this.modal.find("[data-deploy-error]").addClass("d-none");
        this.modal.find("[data-deploy-prev]").prop("disabled", this.index === 0);
        this.modal.find("[data-deploy-next]").prop({hidden: last, disabled: last});
        this.modal.find("[data-deploy-submit]").prop({hidden: !last, disabled: !last});
        this.host.find("[data-deploy-tab]").each((_, el) => {
            const active = el.dataset.deployTab === name;
            $(el).toggleClass("active", active).attr("aria-pressed", String(active));
        });
        this.host.find("[data-deploy-panel]").each((_, el) => { el.hidden = el.dataset.deployPanel !== name; });
        this.host.scrollTop(0);
    }

    move(direction) {
        const target = steps[this.index + direction];
        if (!target) return;
        if (direction > 0) {
            const current = steps[this.index].id;
            if (current === "basics") this.readBasics();
            else this.readRepository(current);
        }
        this.tab(target.id);
    }

    invalid(tab, message, field) {
        this.tab(tab);
        field.closest("details").prop("open", true);
        field.trigger("focus");
        throw new Error(I18N.i(message));
    }

    readRepository(id, repo = {}) {
        const value = key => this.host.find(`#deploy-${id}-${key}`).val().trim();
        const url = Utils.repositoryURL(value("url"));
        if (!url) {
            if (id === "project") this.invalid(id, "project url required", this.host.find("#deploy-project-url"));
            return null;
        }
        const secretRef = value("key");
        if (isSSHRepository(url) && !secretRef && !(id === "auto" && this.host.find("#deploy-project-key").val())) {
            this.invalid(id, "ssh deploy key required", this.host.find(`#deploy-${id}-key`));
        }
        const result = {...repo, url, ref: value("ref"), path: value("path")};
        if (id === "auto") result.dir = value("dir");
        if (secretRef) result.auth = {type: "ssh_deploy_key", secretRef};
        else delete result.auth;
        return result;
    }

    readBasics() {
        const find = selector => this.host.find(selector);
        const name = find("#environment-deploy-name").val().trim();
        if (!name) this.invalid("basics", "deployment name required", find("#environment-deploy-name"));
        const {envId, envRevision} = this.props.choices;
        const parameters = structuredClone(this.defaults);
        const body = {name, envId, envRevision, parameters, ...readVisibility(this.host, "deploy")};
        const lifetime = find("#deploy-ttl").val().trim();
        if (/^\d{4}-\d{2}-\d{2}T/.test(lifetime)) {
            parameters.expiresAt = lifetime;
            delete parameters.ttl;
        } else {
            delete parameters.expiresAt;
            parameters.ttl = lifetime || DEFAULT_DEPLOYMENT_TTL;
        }
        const timeout = executionTimeoutValue(find("#deploy-execution-timeout").val(),
            find("#deploy-execution-timeout-unit").val());
        if (!timeout) this.invalid("basics", "invalid execution timeout", find("#deploy-execution-timeout"));
        parameters.executionTimeout = timeout;
        const memberNodes = Object.create(null);
        this.instances.forEach(({row, member, kind, entries, labels, disks, clone}, i) => {
            const target = parameters.members?.[i] || parameters;
            const node = row.find("[data-deploy-member]").val();
            if (node && member.name) memberNodes[member.name.trim()] = node;
            else if (node) body.node = node;
            const select = row.find("[data-deploy-source]");
            const source = selectedSource(select, entries);
            if (!source) this.invalid("basics", kind + " required", select);
            delete target.image;
            delete target.template;
            target[kind] = source;
            const mode = row.find("[data-deploy-clone]").val();
            if (mode !== clone) target.clone = mode;
            const field = row.find("[data-deploy-labels]");
            if (field.val() !== labels) {
                target.labels = readInstanceLabels(field.val());
                if (!target.labels) this.invalid("basics", "invalid instance labels", field);
            }
            const edited = readDataDisks(row.find("[data-env-disks]"));
            if (!edited) this.invalid("basics", "environment disks hint", row.find("[data-disk-row] input:invalid").first());
            if (JSON.stringify(edited) !== JSON.stringify(disks)) target.dataDisks = edited;
        });
        if (parameters.members?.length) {
            const kind = this.instances[0].kind;
            delete parameters.image;
            delete parameters.template;
            parameters[kind] = parameters.members[0][kind];
        }
        if (Object.keys(memberNodes).length) body.memberNodes = memberNodes;
        find("[data-deploy-network]").each((i, el) => {
            const network = parameters.networks[i];
            const prefix = $(el).find("[data-deploy-prefix]");
            network.prefix = prefix.val().trim();
            if (!network.prefix) this.invalid("basics", "invalid environment networks", prefix);
            network.mtu = Number($(el).find("[data-deploy-mtu]").val());
        });
        return body;
    }

    request() {
        const find = selector => this.host.find(selector);
        const body = this.readBasics();
        const {parameters} = body;
        const project = this.readRepository("project", parameters.project);
        const auto = this.readRepository("auto", project.auto);
        if (auto) project.auto = auto;
        else delete project.auto;
        project.postCreate = find("#deploy-post").val();
        parameters.project = project;
        const input = find("#deploy-ssh-keys");
        parameters.sshKeys = input.val().split(/\r?\n/).map(key => key.trim()).filter(Boolean);
        if (parameters.sshKeys.some(key => !/^(ssh-|ecdsa-sha2-|sk-ssh-|sk-ecdsa-)\S+\s+\S+/.test(key) || key.includes("PRIVATE KEY-----"))) {
            this.invalid("guest", "invalid deployment key", input);
        }
        return body;
    }
}
