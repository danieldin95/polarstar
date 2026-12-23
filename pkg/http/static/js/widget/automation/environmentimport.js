import {environmentKeys, fillKeySelect, isSSHRepository} from "./environmentfields.js";
import {Widget} from "../widget.js";
import {Alert} from "../../lib/alert.js";
import {I18N} from "../../lib/i18n.js";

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
                <h5 id="env-import-title" class="modal-title">{{'import from git' | i}}</h5>
                <button class="close" type="button" data-dismiss="modal" aria-label="{{'cancel' | i}}">&times;</button>
              </div>
              <div class="modal-body">
                <div data-import-error class="alert alert-danger d-none" role="alert"></div>
                <fieldset data-import-source>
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
                  <small class="form-text text-muted">{{'git import review' | i}}</small>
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
        this.prefix.val("");
        const list = this.modal.find("#env-import-files").empty();
        this.rows = files.map((file, i) => this.renderFile(list, file, i));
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
            </fieldset>`, {index, path: file.path})).appendTo(list);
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
                if (!parameters || typeof parameters !== "object" || Array.isArray(parameters) || !Object.keys(parameters).length) {
                    throw new Error(I18N.i("invalid environment json"));
                }
                const project = parameters.project;
                this.showCredentials(row, project);
                for (const [id, repo] of [["project", project], ["auto", project?.auto]]) {
                    if (!isSSHRepository(repo?.url)) continue;
                    const secretRef = row.container.find(`[data-import-credentials="${id}"] select`).val();
                    if (secretRef) repo.auth = {type: "ssh_deploy_key", secretRef};
                    else if (id === "auto" && project.auth?.secretRef) delete repo.auth;
                    else throw new Error(I18N.i("ssh deploy key required"));
                }
                await this.request("createEnvironment", {name, parameters});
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
