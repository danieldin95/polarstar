import {environmentKeys, fillKeySelect, isSSHRepository} from "./environmentfields.js";
import {Widget} from "../widget.js";
import {Alert} from "../../lib/alert.js";
import {I18N} from "../../lib/i18n.js";

// Keep the original parameter document, including explicit empty arrays. The
// display model fills defaults and loses the distinction between [] and unset.
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const maxBatchBytes = 16 * 1024 * 1024;
const parameterFields = ["template", "image", "clone", "labels", "links", "project", "sshKeys",
    "resources", "dataDisks", "members", "networks", "ttl", "expiresAt"];

function portableDefinition(item, fallback = "") {
    const invalid = () => { throw new Error(I18N.i("invalid environment json")); };
    if (!isObject(item)) invalid();
    const raw = Object.hasOwn(item, "parameters") ? item.parameters : item;
    if (!isObject(raw) || item.spec || item.deployment) invalid();
    const parameters = structuredClone(Object.fromEntries(parameterFields
        .filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]])));
    const name = (typeof item.name === "string" && item.name.trim()) || fallback;
    const draft = {name, parameters};
    if (item.source != null) {
        const {url, ref, path} = item.source;
        if (typeof url !== "string" || !url || typeof path !== "string" || !path ||
            (ref !== undefined && typeof ref !== "string")) invalid();
        draft.source = {url, ref, path};
    } else if (!Object.keys(parameters).length) invalid();
    for (const [field, omit] of [
        ["members", ["node", "owner", "instance", "instanceName", "state", "error", "bootstrap"]],
        ["networks", ["owner", "public", "vni", "segments", "remotes"]],
    ]) {
        if (parameters[field] === undefined) continue;
        if (!Array.isArray(parameters[field])) invalid();
        for (const entry of parameters[field]) {
            if (!isObject(entry)) invalid();
            for (const key of omit) delete entry[key];
        }
    }
    for (const repo of [draft.source, parameters.project, parameters.project?.auto]) {
        if (repo === undefined) continue;
        if (!isObject(repo) || (repo.url !== undefined && typeof repo.url !== "string")) invalid();
        const url = repo.url?.trim() || "";
        if (/^https?:\/\/[^/]*@|^\w+:\/\/[^/]*:[^/]*@|[?&](?:access_token|token|password)=/i.test(url)) {
            throw new Error(I18N.i("environment file credentials"));
        }
        if (repo.auth) {
            const {type, secretRef} = repo.auth;
            repo.auth = {type, secretRef};
        }
    }
    if (/PRIVATE KEY-----|"(password|token|privateKey|accessToken)"\s*:/i.test(JSON.stringify(draft))) {
        throw new Error(I18N.i("environment file credentials"));
    }
    return draft;
}

export function exportEnvironmentFiles(records, tasks) {
    if (!records.length) return;
    try {
        const drafts = records.map(item => portableDefinition(item));
        const single = drafts.length === 1;
        const body = JSON.stringify(single ? drafts[0] : drafts, null, 2) + "\n";
        const file = new Blob([body], {type: "application/json"});
        if (file.size > maxBatchBytes) throw new Error(I18N.i("environment file limit"));
        const link = document.createElement("a");
        link.download = single ? `env.${drafts[0].name}.json` : "environments.json";
        link.href = URL.createObjectURL(file);
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (err) {
        Alert.danger(tasks, err.message);
    }
}

export class EnvironmentImportWid extends Widget {
    constructor(props) {
        super(props);
        this.api = props.api;
        this.rows = [];
        this.modal = $(this.compile(`
        <div id="env-import-modal" class="modal" role="dialog" tabindex="-1" aria-labelledby="env-import-title">
          <div class="modal-dialog modal-dialog-centered modal-lg" role="document">
            <form class="modal-content">
              <div class="modal-header">
                <h5 id="env-import-title" class="modal-title">{{'import environment parameters' | i}}</h5>
                <button class="close" type="button" data-dismiss="modal" aria-label="{{'cancel' | i}}">&times;</button>
              </div>
              <div class="modal-body">
                <div data-import-error class="alert alert-danger d-none" role="alert"></div>
                <fieldset data-import-source>
                  <div class="mb-3 pb-3 border-bottom">
                    <button type="button" id="env-import-local" class="btn btn-sm btn-outline-dark">
                      <i class="bi bi-upload" aria-hidden="true"></i>{{'choose environment json' | i}}
                    </button>
                    <input id="env-import-input" type="file" accept=".json,application/json" multiple hidden>
                    <small class="form-text text-muted">{{'local import hint' | i}}</small>
                  </div>
                  <h6>{{'import from git' | i}}</h6>
                  <div class="form-group">
                    <label for="env-import-url">{{'git repository' | i}}</label>
                    <input id="env-import-url" type="url" required pattern="https://.+" class="form-control form-control-sm"
                        placeholder="https://git.example.org/team/environments.git" autocomplete="off">
                  </div>
                  <div class="form-group">
                    <label for="env-import-ref">{{'git branch or tag' | i}}</label>
                    <input id="env-import-ref" class="form-control form-control-sm" placeholder="{{'default branch' | i}}">
                  </div>
                  <small class="text-muted">{{'git import hint' | i}}</small>
                </fieldset>
                <fieldset data-import-review hidden disabled>
                  <div class="form-group mb-2">
                    <label for="env-import-prefix">{{'import name prefix' | i}}</label>
                    <input id="env-import-prefix" class="form-control form-control-sm" maxlength="63"
                        placeholder="team-" autocomplete="off" aria-describedby="env-import-naming">
                    <small id="env-import-naming" class="form-text text-muted">{{'import naming hint' | i}}</small>
                  </div>
                  <div class="env-import-grid env-import-head">
                    <input type="checkbox" id="env-import-all" aria-label="{{'select all rows' | i}}">
                    <label for="env-import-all">{{'environment file' | i}}</label>
                    <span>{{'environment name' | i}}</span>
                    <small data-import-count aria-live="polite"></small>
                  </div>
                  <div id="env-import-files"></div>
                  <small class="form-text text-muted" data-import-hint></small>
                </fieldset>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-sm btn-outline-dark mr-auto" data-import-back hidden>{{'previous' | i}}</button>
                <button type="button" class="btn btn-sm btn-outline-dark" data-dismiss="modal">{{'cancel' | i}}</button>
                <button type="submit" class="btn btn-sm btn-outline-info">{{'scan repository' | i}}</button>
              </div>
            </form>
          </div>
        </div>`)).appendTo($(this.id));
        this.error = this.modal.find("[data-import-error]");
        this.source = this.modal.find("[data-import-source]");
        const input = this.modal.find("#env-import-input");
        this.modal.find("#env-import-local").on("click", () => input[0].click());
        input.on("change", () => {
            const files = Array.from(input[0].files);
            input.val("");
            if (files.length) this.run(() => this.readLocal(files));
        });
        this.review = this.modal.find("[data-import-review]");
        this.prefix = this.modal.find("#env-import-prefix");
        this.prefix.on("input", () => this.eligible().forEach(row => this.previewName(row)));
        this.all = this.modal.find("#env-import-all");
        this.submit = this.modal.find("[type=submit]");
        this.back = this.modal.find("[data-import-back]");
        this.all.on("change", () => {
            this.eligible().forEach(row => row.check.prop("checked", this.all.prop("checked")));
            this.updateSelection();
        });
        this.back.on("click", () => this.step(false));
        this.modal.find("form").on("submit", event => {
            event.preventDefault();
            if (this.submit.prop("disabled")) return;
            this.error.addClass("d-none");
            this.run(() => this.review.prop("hidden") ? this.scan() : this.saveSelected());
        });
    }

    show() {
        this.modal.one("hidden.bs.modal", () => this.modal.modal("dispose").remove())
            .modal({backdrop: "static", keyboard: false});
        this.modal.find("#env-import-url").trigger("focus");
    }

    step(reviewing) {
        this.error.addClass("d-none");
        this.source.prop({hidden: reviewing, disabled: reviewing});
        this.review.prop({hidden: !reviewing, disabled: !reviewing});
        this.back.prop("hidden", !reviewing);
        this.updateSelection();
        this.modal.find(reviewing ? "#env-import-all" : "#env-import-url").trigger("focus");
    }

    eligible() {
        return this.rows.filter(row => !row.container.prop("disabled"));
    }

    updateSelection() {
        const available = this.eligible();
        const count = available.filter(row => row.check.prop("checked")).length;
        this.all.prop({disabled: !available.length, checked: count > 0 && count === available.length,
            indeterminate: count > 0 && count < available.length});
        this.modal.find("[data-import-count]").text(I18N.i("selected count").replace("{count}", count));
        const scanning = this.review.prop("hidden");
        this.submit.prop("disabled", this.busy || (!scanning && !count))
            .text(I18N.i(this.busy ? "loading" : scanning ? "scan repository" : "import selected"));
    }

    async run(action) {
        if (this.busy) return;
        this.busy = true;
        this.modal.find("[data-dismiss], [data-import-back]").prop("disabled", true);
        this.source.add(this.review).prop("disabled", true);
        this.updateSelection();
        try {
            await action();
        } catch (err) {
            this.error.removeClass("d-none").text(err.message);
        } finally {
            this.busy = false;
            this.modal.find("[data-dismiss], [data-import-back]").prop("disabled", false);
            this.source.prop("disabled", this.source.prop("hidden"));
            this.review.prop("disabled", this.review.prop("hidden"));
            this.updateSelection();
        }
    }

    request(method, body) {
        return new Promise((resolve, reject) => {
            this.api[method](body, resolve, (_, message) => reject(new Error(message)));
        });
    }

    async scan() {
        this.repository = {
            url: this.modal.find("#env-import-url").val().trim(),
            ref: this.modal.find("#env-import-ref").val().trim() || undefined,
        };
        const {files} = await this.request("importEnvironment", this.repository);
        if (!files.length) throw new Error(I18N.i("no environment files"));
        this.reviewFiles(files, false);
    }

    async readLocal(files) {
        if (files.reduce((sum, file) => sum + file.size, 0) > maxBatchBytes) {
            throw new Error(I18N.i("environment file limit"));
        }
        const rows = [];
        for (const file of files) {
            let items;
            try {
                const data = JSON.parse(await file.text());
                items = Array.isArray(data) ? data : [data];
            } catch {
                items = [];
            }
            if (!items.length) {
                rows.push({path: file.name, error: I18N.i("invalid environment json")});
                continue;
            }
            if (rows.length + items.length > 1000) throw new Error(I18N.i("environment file limit"));
            const fallback = file.name.replace(/\.json$/i, "").replace(/^env\./, "");
            items.forEach((item, i) => {
                const path = items.length === 1 ? file.name : `${file.name} [${i + 1}]`;
                try {
                    const name = items.length === 1 ? fallback : `${fallback}-${i + 1}`;
                    rows.push({path, draft: portableDefinition(item, name)});
                } catch (err) {
                    rows.push({path, error: err.message});
                }
            });
        }
        this.reviewFiles(rows, true);
    }

    reviewFiles(files, local) {
        this.local = local;
        this.review.find("[data-import-hint]").text(I18N.i(local ? "local import review" : "git import review"));
        this.prefix.val("");
        const list = this.modal.find("#env-import-files").empty();
        this.rows = files.map((file, i) => this.renderFile(list, file, i));
        if (local) this.eligible().forEach(row => row.check.prop("checked", true));
        list.scrollTop(0);
        this.step(true);
    }

    renderFile(list, file, index) {
        const container = $(this.compile(`
            <fieldset class="env-import-grid" data-import-row>
              <input type="checkbox" id="env-import-check-{{index}}" data-import-check>
              <label for="env-import-check-{{index}}">{{path}}</label>
              <input class="form-control form-control-sm" data-import-name maxlength="64" autocomplete="off"
                  aria-label="{{'environment name' | i}} · {{path}}">
              <button type="button" class="btn btn-sm btn-outline-dark" data-import-edit
                  aria-controls="env-import-json-{{index}}" aria-expanded="false">{{'edit' | i}} JSON</button>
              <small data-import-preview hidden class="text-muted"></small>
              {{if source}}<small class="text-muted text-break" style="grid-column:2/-1">{{source.url}} · {{source.path}} {{source.ref}}</small>{{/if}}
              <textarea id="env-import-json-{{index}}" hidden data-import-json rows="8" spellcheck="false"
                  class="form-control form-control-sm text-monospace" aria-label="{{path}} · JSON"></textarea>
              <div data-import-credentials="project" hidden>
                <label for="import-key-{{index}}">{{'project git key' | i}}</label>
                <select id="import-key-{{index}}" class="form-control form-control-sm"></select>
              </div>
              <div data-import-credentials="auto" hidden>
                <label for="import-auto-key-{{index}}">{{'automation deploy key' | i}}</label>
                <select id="import-auto-key-{{index}}" class="form-control form-control-sm"></select>
              </div>
              <small data-import-status role="status" class="text-danger"></small>
            </fieldset>`, {index, path: file.path, source: file.draft?.source})).appendTo(list);
        const row = {container, file, check: container.find("[data-import-check]"),
            name: container.find("[data-import-name]"), preview: container.find("[data-import-preview]"),
            editor: container.find("[data-import-json]"),
            edit: container.find("[data-import-edit]"), status: container.find("[data-import-status]")};
        row.check.on("change", () => this.updateSelection());
        const defaultName = file.path.replace(/\.json$/, "").replace(/^env\./, "");
        row.name.val(file.draft?.name || "").attr("placeholder", defaultName);
        row.name.on("input", () => this.previewName(row));
        row.edit.on("click", () => this.run(async () => {
            try {
                await this.loadFile(row);
                const open = row.editor.prop("hidden");
                row.editor.prop("hidden", !open);
                row.edit.attr("aria-expanded", String(open));
            } catch (err) {
                row.status.text(err.message);
            }
        }));
        row.editor.on("input", () => {
            let project;
            try { project = JSON.parse(row.editor.val())?.project; } catch { return; }
            this.showCredentials(row, project);
        });
        if (file.error) {
            container.prop("disabled", true);
            row.status.text(file.error);
        }
        this.showCredentials(row, file.draft?.parameters?.project);
        return row;
    }

    importName(row) {
        const name = row.name.val().trim();
        return name ? this.prefix.val().trim() + name : "";
    }

    previewName(row) {
        const prefix = this.prefix.val().trim();
        // A path-only scan result may still supply its own name when loaded.
        const name = this.importName(row) || (!row.file.draft ? prefix + "…" : "");
        row.preview.prop("hidden", !prefix || !name)
            .text(I18N.i("import final name").replace("{name}", () => name));
    }

    showCredentials(row, project) {
        for (const [id, repo] of [["project", project], ["auto", project?.auto]]) {
            const ssh = isSSHRepository(repo?.url);
            const box = row.container.find(`[data-import-credentials="${id}"]`).prop("hidden", !ssh);
            const select = box.find("select");
            if (!ssh || select.children().length) continue;
            const current = repo.auth?.secretRef;
            if (current) select.append(new Option(current, current));
            const placeholder = I18N.i(id === "auto" && isSSHRepository(project.url) ?
                "inherit project deploy key" : "choose deploy key");
            fillKeySelect(select, placeholder, []);
            this.keyRequest ??= this.request("catalogRows", "secrets").then(resp => environmentKeys(resp).projectKeys);
            this.keyRequest.then(keys => fillKeySelect(select, placeholder, keys))
                .catch(() => row.status.text(I18N.i("load deploy keys failed")));
        }
    }

    // A large repository may have more files than the scan can inline.
    async loadFile(row) {
        if (row.loaded) return;
        if (!row.file.draft) {
            const {files} = await this.request("importEnvironment", {...this.repository, path: row.file.path});
            const file = files.find(item => item.path === row.file.path);
            if (!file?.draft) throw new Error(file?.error || I18N.i("environment file unavailable"));
            row.file = file;
            if (!row.name.val()) row.name.val(file.draft.name);
            this.previewName(row);
        }
        row.editor.val(JSON.stringify(row.file.draft.parameters, null, 2));
        this.showCredentials(row, row.file.draft.parameters.project);
        row.loaded = true;
    }

    async saveSelected() {
        const selected = this.eligible().filter(row => row.check.prop("checked"));
        let saved = 0;
        for (const row of selected) {
            if (!this.modal[0].isConnected) break;
            row.status.text("");
            try {
                await this.loadFile(row);
                const name = this.importName(row);
                if (!name) throw new Error(I18N.i("environment name required"));
                if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name)) {
                    throw new Error(I18N.i("invalid import name"));
                }
                let parameters;
                try {
                    parameters = JSON.parse(row.editor.val());
                } catch {
                    throw new Error(I18N.i("invalid environment json"));
                }
                const source = row.file.draft.source;
                if (!isObject(parameters) || (!source && !Object.keys(parameters).length)) {
                    throw new Error(I18N.i("invalid environment json"));
                }
                const project = parameters.project;
                this.showCredentials(row, project);
                for (const [id, repo] of [["project", project], ["auto", project?.auto]]) {
                    if (!isSSHRepository(repo?.url)) continue;
                    const secretRef = row.container.find(`[data-import-credentials="${id}"] select`).val();
                    if (secretRef) repo.auth = {type: "ssh_deploy_key", secretRef};
                    else if (id === "auto" && project.auth?.secretRef) delete repo.auth;
                    else if (!source) throw new Error(I18N.i("ssh deploy key required"));
                }
                const draft = {name, parameters, source};
                await this.request("createEnvironment", this.local ? portableDefinition(draft) : draft);
                row.name.val(name);
                row.preview.prop("hidden", true);
                row.check.prop("checked", false);
                row.container.prop("disabled", true);
                row.status.removeClass("text-danger").addClass("text-success").text(I18N.i("environment imported"));
                saved++;
            } catch (err) {
                row.status.text(err.message);
            }
        }
        if (saved) this.props.onSaved();
        if (saved === selected.length) {
            this.modal.modal("hide");
            Alert.success(this.api.tasks, I18N.i("environments imported").replace("{count}", saved));
        } else {
            this.error.removeClass("d-none").text(I18N.i("environment import failed").replace("{count}", selected.length - saved));
        }
    }
}
