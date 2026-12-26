import {listPager, updateListPager} from "../../container/polarstar-guests.js";
import {sshTarget} from "../../lib/ssh.js";
import {copyValue, localSSHURL} from "../instance/polarstarssh.js";
import {ansiToHtml} from "../../lib/ansilog.js";
import {markdownToHtml} from "../../lib/markdown.js";
import {I18N} from "../../lib/i18n.js";

const tr = key => I18N.i("schedule " + key);
const pad = number => String(number).padStart(2, "0");

export function scheduleHref(environment, name) {
    return `#/schedule/${encodeURIComponent(environment)}/${encodeURIComponent(name)}`;
}

export function scheduleResultTone(state) {
    return {passed:"success", failed:"danger", error:"danger", running:"info", timeout:"warning"}[state] || "secondary";
}

const isConsoleRun = run => run.trigger === "deployment" || run.trigger === "retry";

function workDirectory(run, projectPath) {
    if (isConsoleRun(run)) {
        const path = (projectPath || "").trim();
        return !path || /^\/(?:root|home\/[^/]+)\/repo\/?$/.test(path) ? "~/repo" : path;
    }
    if (!/^[a-f0-9]{32}$/.test(run.id)) return "";
    return run.shortWorkDir ? "/opt/psr/" + run.id.slice(0, 24) + "/work/" :
        "/var/lib/lightstar-runs/" + run.id + "/work/";
}

// A custom checkout path passes through the local shell and then the guest shell.
const shellQuote = text => "'" + text.replaceAll("'", "'\\''") + "'";

function runReason(run) {
    let code = run.reason;
    if (code === "target_changed_or_expired" && run.expiredAt) code = "deployment_expired";
    if (code === "missing_case_result" && run.case != null) code = "missing_project_revision";
    if (!code) return run.state === "unknown" ? tr("reason no reason") : "";
    if (!/^[a-z_]+$/.test(code)) return code;
    const key = "schedule reason " + code;
    const message = I18N.i(key);
    if (message === key) return code;
    if (code !== "deployment_expired") return message;
    return run.expiredAt ? message.replace("{time}", new Date(run.expiredAt).toLocaleString()) : code;
}

function resultDetails(run) {
    const details = [run.stage, run.case == null ? "" : "case rc=" + run.case, runReason(run)];
    if (isConsoleRun(run) && run.exit) details.push("bootstrap rc=" + run.exit);
    if (run.state === "unknown") {
        if (run.ended) details.push(tr("reason collection stopped").replace("{time}", new Date(run.ended).toLocaleString()));
        details.push(run.exit == null ? tr("reason no exit") : "bootstrap rc=" + run.exit);
    }
    return details.filter(Boolean).join(" · ");
}

const localTime = (at, zone) => {
    const date = new Date(at);
    try { return date.toLocaleString(undefined, {timeZone:zone}); }
    catch { return date.toISOString(); }
};

function scheduleSettings(creating = false) {
    return `
        <section class="card" aria-labelledby="scheduleSettings">
            <div class="card-header">
                <h6 id="scheduleSettings" class="mb-0">
                    <i class="bi bi-clock mr-1" aria-hidden="true"></i>${tr("settings")}
                </h6>
                <span data-refs class="small text-muted text-break"></span>
            </div>
            <form class="card-body">
                <p class="text-muted small mb-2">${tr(creating ? "create hint" : "hint")}</p>
                <div class="form-row">
                    <label class="col-12 col-sm-6 col-lg">${tr("period")}
                        <select class="form-control form-control-sm" name="period">
                            ${["hourly","daily","weekly","monthly"].map(p => '<option value="'+p+'">'+tr(p)+'</option>').join("")}
                        </select>
                    </label>
                    <label class="col-12 col-sm-6 col-lg" data-when="weekly">${tr("weekday")}
                        <select class="form-control form-control-sm" name="weekday"></select>
                    </label>
                    <label class="col-12 col-sm-6 col-lg" data-when="monthly">${tr("day")}
                        <input class="form-control form-control-sm" name="day" type="number" min="1" max="31" value="1" required>
                    </label>
                    <label class="col-12 col-sm-6 col-lg" data-when="hourly">${tr("minute")}
                        <input class="form-control form-control-sm" name="minute" type="number" min="0" max="59" value="0" required>
                    </label>
                    <label class="col-12 col-sm-6 col-lg" data-when="time">${tr("time")}
                        <input class="form-control form-control-sm" name="time" type="time" value="02:00" required>
                    </label>
                    <label class="col-12 col-sm-6 col-lg-4">${tr("zone")}
                        <input class="form-control form-control-sm" name="zone" value="Asia/Shanghai" required maxlength="100">
                    </label>
                </div>
                <div class="small mb-2" data-when="monthly">${tr("month end")}</div>
                <div data-preview class="small text-muted" aria-live="polite"></div>
                <div class="schedule-controls mt-2 ${creating ? "justify-content-end" : ""}">
                    ${creating ? `<button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">${I18N.i("cancel")}</button>` : ""}
                    <button class="btn btn-primary btn-sm" type="submit">
                        <i class="bi bi-check-lg" aria-hidden="true"></i>${tr("save")}
                    </button>
                    ${creating ? "" : `<button class="btn btn-outline-dark btn-sm" type="button" data-toggle-plan></button>
                    <button class="btn btn-outline-danger btn-sm" type="button" data-delete-plan aria-haspopup="dialog">
                        <i class="bi bi-trash" aria-hidden="true"></i>${tr("delete")}
                    </button>
                    <span data-next class="small mr-auto" role="status"></span>`}
                </div>
            </form>
        </section>`;
}

function bindCalendar(page, root, previewURL) {
    const find = selector => root.find(selector);
    const field = name => find('[name="'+name+'"]');
    const weekdays = new Intl.DateTimeFormat($.i18n().locale, {weekday:"long", timeZone:"UTC"});
    for (const n of [1,2,3,4,5,6,0]) {
        field("weekday").append(new Option(weekdays.format(Date.UTC(2024,0,7+n)), n));
    }
    const layout = () => {
        const period = field("period").val();
        find("[data-when]").each((_, el) => {
            const show = el.dataset.when === "time" ? period !== "hourly" : el.dataset.when === period;
            $(el).toggleClass("d-none", !show).find("input,select").prop("disabled", !show);
        });
    };
    const calendar = () => {
        const period = field("period").val();
        const [hour, minute] = field("time").val().split(":").map(Number);
        return {period, hour, minute:period === "hourly" ? Number(field("minute").val()) : minute,
            weekday:Number(field("weekday").val()), day:Number(field("day").val()), zone:field("zone").val().trim()};
    };
    let previewTimer, previewSeq = 0;
    const preview = () => {
        const seq = ++previewSeq;
        clearTimeout(previewTimer);
        find("[data-preview]").empty();
        if (!find("form")[0].checkValidity()) return;
        const c = calendar();
        previewTimer = setTimeout(() => {
            const path = previewURL + (previewURL.includes("?") ? "&" : "?") + "preview=" + encodeURIComponent(JSON.stringify(c));
            page.api.getJSON(path, data => {
                if (seq === previewSeq && data.dates) {
                    find("[data-preview]").text(tr("preview")+" "+data.dates.map(d=>localTime(d,c.zone)).join(" · "));
                }
            }, () => {
                if (seq === previewSeq) find("[data-preview]").text(tr("invalid"));
            });
        }, 250);
    };
    field("period").on("change", layout);
    find("form").on("input change", preview);
    find("[data-toggle-plan],[data-delete-plan]").hide();
    layout();
    const stopPreview = () => {
        clearTimeout(previewTimer);
        previewSeq++;
    };
    return {field, layout, calendar, preview, stopPreview};
}

export function mountScheduleCreator(page, root, created) {
    root.html(`
        <div data-schedule-body>
            <section class="card" aria-labelledby="scheduleTargets">
                <div class="card-header">
                    <h6 id="scheduleTargets" class="mb-0">${tr("choose deployments")}</h6>
                    <span data-target-count class="small text-muted" role="status"></span>
                </div>
                <div class="card-body">
                    <details data-target-picker>
                        <summary class="form-control form-control-sm d-flex align-items-center" aria-labelledby="scheduleTargets scheduleChoice">
                            <span id="scheduleChoice" class="text-truncate mr-auto">${I18N.i("loading")}</span>
                            <i class="bi bi-chevron-down ml-2" aria-hidden="true"></i>
                        </summary>
                        <div data-target-options>
                            <label class="d-flex align-items-center mb-0 p-2">
                                <input type="checkbox" data-all-targets class="mr-2" disabled>${tr("all targets")}
                            </label>
                            <div data-targets></div>
                        </div>
                    </details>
                    <div data-target-message class="small text-muted" role="status"></div>
                </div>
            </section>
            ${scheduleSettings(true)}
            <div data-error class="text-danger small" role="alert"></div>
        </div>`);
    const picker = root.find("[data-target-picker]");
    const choice = root.find("#scheduleChoice");
    const targets = root.find("[data-targets]");
    const all = root.find("[data-all-targets]");
    const save = root.find("[type=submit]").prop("disabled", true);
    const cancel = root.find("[data-dismiss=modal]");
    let boxes = $();
    const selected = () => boxes.filter(":checked").map((_, el) => $(el).data("view")).get();
    let busy = false;
    root.closest(".modal").on("hide.bs.modal", event => {
        if (busy && page.alive) event.preventDefault();
    });
    const update = () => {
        const items = selected();
        const count = items.length;
        all.prop({disabled:!boxes.length || busy, checked:count > 0 && count === boxes.length,
            indeterminate:count > 0 && count < boxes.length});
        const names = items.map(item => item.name).join(", ");
        choice.text(names || tr(boxes.length ? "choose deployments" : "no targets")).attr("title", names);
        root.find("[data-target-count]").text(I18N.i("selected count").replace("{count}", count));
        save.prop("disabled", busy || !count);
    };
    all.on("change", () => {
        boxes.prop("checked", all.prop("checked"));
        update();
    });
    picker.on("keydown", e => {
        if (e.key === "Escape" && picker.prop("open")) {
            e.stopPropagation();
            picker.prop("open", false).find("summary").trigger("focus");
        }
    });
    root.find("form").on("focusin", () => picker.prop("open", false));
    const path = "/cluster/bootstrap/schedules";
    page.api.bootstrapSchedules(resp => {
        if (!page.alive || !root[0].isConnected) return;
        const items = resp.items || [];
        for (const item of items) {
            const configured = item.plan || item.mixed;
            const disabled = !!configured || !item.eligible;
            const row = $('<div class="d-flex align-items-center px-2">').appendTo(targets);
            const label = $('<label class="d-flex align-items-center flex-wrap py-2 mb-0">').appendTo(row);
            $('<input type="checkbox" class="mr-2" data-target>').val(item.name).data("view", item)
                .prop("disabled", disabled).appendTo(label);
            $('<span class="text-break mr-2">').text(item.name).appendTo(label);
            const hint = configured ? tr("configured") : disabled ? tr("target " + (item.unavailable || "not_ready")) :
                item.owner+" · "+item.members.length+" "+I18N.i("instances");
            $('<small class="text-muted ml-auto">').text(hint).appendTo(label);
            if (configured) {
                $('<a class="small ml-2 text-nowrap">').attr("href", scheduleHref(item.environment, item.name))
                    .text(tr("edit plan")).appendTo(row);
            }
        }
        boxes = targets.find("[data-target]:enabled").on("change", update);
        if (!items.length) {
            picker.replaceWith($('<select class="form-control form-control-sm mb-2" disabled aria-labelledby="scheduleTargets">')
                .append(new Option(tr("no targets"))));
            root.find("[data-target-message]").text(tr("no deployments")+" ")
                .append($('<a href="#/deployments">').text(tr("view deployments")));
        } else if (!boxes.length) {
            picker.prop("open", true);
        }
        update();
    }, err => {
        if (!page.alive || !root[0].isConnected) return;
        picker.hide();
        root.find("[data-target-message]").text(tr("load failed")+" · "+page.reason(err));
    });
    const {calendar, field, layout, preview, stopPreview} = bindCalendar(page, root, path);
    field("period").val("daily");
    layout();
    preview();
    root.find("form").on("submit", e => {
        e.preventDefault();
        const deployments = selected().map(({name, version}) => ({name, version}));
        if (!deployments.length || busy) return;
        busy = true;
        all.add(boxes).add(save).add(cancel).prop("disabled", true);
        root.find("[data-error]").empty();
        page.api.postJSON(path, {...calendar(), deployments}, data => {
            busy = false;
            if (page.alive && root[0].isConnected) created(data.created);
        }, (_, reason) => {
            if (!root[0].isConnected) return;
            busy = false;
            boxes.add(cancel).prop("disabled", false);
            update();
            root.find("[data-error]").text(reason);
        });
    });
    return stopPreview;
}

// Each mount owns one deployment's requests, polling timers and log preview.
export function mountBootstrapSchedule(page, view, root, initialRun, focusHistory) {
    const name = view.name;
    const base = "/cluster/environments/" + encodeURIComponent(name) + "/bootstrap/";
    const query = "?scope=deployment";
    root.append(`
            <div data-schedule-body>
                ${scheduleSettings()}
                <div data-error class="text-danger small" role="alert"></div>
                <section class="card" aria-labelledby="scheduleHistory">
                    <div class="card-header">
                        <h6 id="scheduleHistory" class="mb-0" tabindex="-1">
                            <i class="bi bi-clock-history mr-1" aria-hidden="true"></i>${tr("history")}
                        </h6>
                    </div>
                    <div class="card-body">
                        <div class="row card-body-hdl align-items-center">
                            <div class="col-auto mr-auto schedule-controls">
                                <button class="btn btn-outline-dark btn-sm" type="button" data-run-now>
                                    <i class="bi bi-play-fill" aria-hidden="true"></i>${tr("now")}
                                </button>
                                <button class="btn btn-outline-danger btn-sm" type="button" data-delete-selected disabled aria-haspopup="dialog">
                                    <i class="bi bi-trash" aria-hidden="true"></i>${tr("delete selected")}<span></span>
                                </button>
                            </div>
                            <div class="col-auto list-toolbar-right">
                                <div class="list-filter">
                                    <i class="bi bi-search" aria-hidden="true"></i>
                                    <input type="search" class="form-control form-control-sm" data-search autocomplete="off"
                                           aria-label="${tr("filter")}" placeholder="${tr("filter")}">
                                </div>
                                <button type="button" class="btn btn-outline-dark btn-sm" data-refresh>
                                    <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>${tr("refresh")}
                                </button>
                            </div>
                        </div>
                        <div class="card-body-tbl">
                            <table class="table table-striped" aria-labelledby="scheduleHistory">
                                <thead><tr>
                                    <th class="cell-select"><input type="checkbox" data-select-runs disabled aria-label="${tr("select runs")}"></th>
                                    ${["started","commits","duration","result"].map(k=>'<th scope="col">'+tr(k)+'</th>').join("")}
                                    <th scope="col">${I18N.i("actions")}</th>
                                </tr></thead>
                                <tbody></tbody>
                            </table>
                        </div>
                        ${page.compile(listPager("schedule-"), {})}
                    </div>
                </section>
            </div>
            <dialog id="scheduleLog" data-log-view aria-labelledby="scheduleLogTitle">
                <header class="schedule-controls mb-3" data-log-toolbar>
                    <div class="mr-auto text-break" id="scheduleLogTitle">
                        <strong><i class="bi bi-terminal mr-2" aria-hidden="true"></i>${tr("logs")}</strong>
                        <div class="small text-muted" data-log-run></div>
                    </div>
                    <div class="schedule-controls flex-nowrap" data-log-actions>
                        <select class="form-control form-control-sm" data-log-file aria-label="${tr("logs")}" autofocus></select>
                        <a class="btn btn-outline-dark btn-sm text-nowrap" data-log-download download
                           aria-label="${tr("download file")}" title="${tr("download file")}">
                            <i class="bi bi-download" aria-hidden="true"></i><span class="d-none d-sm-inline">${tr("download file")}</span>
                        </a>
                    </div>
                    <button type="button" class="close" data-log-close aria-label="${I18N.i("close")}">&times;</button>
                </header>
                <div class="small text-break mb-2 d-none" data-log-reason role="status"></div>
                <div class="schedule-controls small text-muted">
                    <div class="schedule-controls mw-100 mb-2 d-none" data-log-work>
                        <span><i class="bi bi-folder2-open mr-1" aria-hidden="true"></i>${tr("workspace")}</span>
                        <span class="d-inline-flex align-items-center mw-100">
                            <code class="text-break" data-log-path></code>
                            <button type="button" class="btn btn-link btn-sm flex-shrink-0 p-0 ml-1" data-log-path-copy
                                    title="${tr("copy path")}" aria-label="${tr("copy path")}">
                                <i class="bi bi-clipboard" aria-hidden="true"></i>
                            </button>
                        </span>
                    </div>
                    <div class="schedule-controls ml-auto mb-2 d-none" data-log-connection>
                        <span data-ssh-status role="status"></span>
                        <a class="btn btn-outline-dark btn-sm text-nowrap" data-ssh-local rel="noopener">
                            <i class="bi bi-terminal" aria-hidden="true"></i>${I18N.i("open local ssh")}
                        </a>
                        <button type="button" class="btn btn-outline-dark btn-sm text-nowrap" data-log-ssh>
                            <i class="bi bi-clipboard" aria-hidden="true"></i>${tr("workspace ssh")}
                        </button>
                    </div>
                </div>
                <div class="small text-muted" data-log-status role="status"></div>
                <div class="bootstrap-log diag-log" data-log-output tabindex="0" aria-labelledby="scheduleLogTitle"></div>
            </dialog>
        <dialog id="scheduleDelete" role="alertdialog" aria-labelledby="scheduleDeleteTitle"
                aria-describedby="scheduleDeleteScope scheduleDeleteRisk scheduleDeleteHistory">
            <h5 id="scheduleDeleteTitle">
                <i class="bi bi-exclamation-triangle mr-2" aria-hidden="true"></i><span></span>
            </h5>
            <p class="text-break mb-2" id="scheduleDeleteScope"></p>
            <p id="scheduleDeleteRisk" class="mb-2"></p>
            <p id="scheduleDeleteHistory" class="small text-muted mb-0"></p>
            <div class="schedule-controls justify-content-end mt-4">
                <button type="button" class="btn btn-outline-dark btn-sm" data-cancel-delete autofocus>${I18N.i("cancel")}</button>
                <button type="button" class="btn btn-danger btn-sm" data-confirm-delete></button>
            </div>
        </dialog>`);
    const find = selector => root.find(selector);
    const deleteDialog = find("#scheduleDelete")[0];
    let planScope, runsToDelete;
    let plan, timer, pending = false, closed = false, rows = [], pageNumber = 1, pageSize = 10;
    const {field, layout, calendar, preview, stopPreview} = bindCalendar(page, root, base+"schedule"+query);
    const runsPath = "/cluster/bootstrap/runs";
    const runPath = run => runsPath + "/" + encodeURIComponent(run.id);
    const logURL = (run, file) => "/api/v1" + runPath(run) + "/logs/" + encodeURIComponent(file);
    const logDialog = find("#scheduleLog")[0];
    const logFile = find("[data-log-file]");
    const logOutput = find("[data-log-output]");
    const logStatus = find("[data-log-status]");
    const logDownload = find("[data-log-download]");
    let activeRun, live, logRequest, logTimer, lastText;
    function stopLog() {
        clearTimeout(logTimer);
        logRequest?.abort();
    }
    function displayLog(text, report) {
        if (lastText === text) return;
        lastText = text;
        const output = logOutput[0];
        const top = output.scrollTop;
        const follow = output.scrollHeight - output.clientHeight - top < 8;
        logOutput.html(report ? markdownToHtml(text) : ansiToHtml(text));
        output.scrollTop = report ? 0 : follow ? output.scrollHeight : top;
    }
    function setFiles(names, selected) {
        logFile.empty();
        for (const name of names) logFile.append(new Option(name, name));
        if (names.includes(selected)) logFile.val(selected);
        logFile.prop("disabled", !names.length);
    }
    function hasWorkspace(run) {
        if (isConsoleRun(run)) return run.currentConsole;
        // Collection can stop before the guest reports an exit code. Dispatch
        // errors, on the other hand, may occur before the guest starts.
        return ["running", "failed", "unknown"].includes(run.state) ||
            (run.exit != null && ["error", "timeout"].includes(run.state));
    }
    function canSSH(run) {
        return !!run.uuid && view.bundleMembers.some(m => m.instance === run.uuid && m.node === run.node && m.canSSH);
    }
    const local = find("[data-ssh-local]");
    const ssh = find("[data-log-ssh]");
    const sshStatus = find("[data-ssh-status]");
    let directory, sshDestination;
    function updateCommand() {
        if (!sshDestination) return;
        let command = "ssh " + sshDestination;
        if (directory) {
            const path = directory === "~/repo" || /^\/[a-zA-Z0-9_./-]+$/.test(directory) ? directory : shellQuote(directory);
            // A retained log can outlive its checkout. Keep the login usable if cd fails.
            const remote = shellQuote(`cd -P ${path}; exec "$SHELL" -i`);
            command = `ssh -t ${sshDestination} ${remote}`;
        }
        ssh.attr("title", command).prop("disabled", false);
    }
    ssh.on("click", () => copyValue(ssh.attr("title")));
    function showWorkspace(run) {
        directory = run ? workDirectory(run, view.projectPath) : "";
        if (/[\x00-\x1f\x7f]/.test(directory)) directory = "";
        find("[data-log-work]").toggleClass("d-none", !directory).find("[data-log-path]").text(directory);
        updateCommand();
    }
    function showAccess(run) {
        sshDestination = "";
        local.addClass("disabled").attr("aria-disabled", "true").removeAttr("href");
        ssh.prop("disabled", true).removeAttr("title");
        showWorkspace(hasWorkspace(run) ? run : null);
        const allowed = canSSH(run);
        find("[data-log-connection]").toggleClass("d-none", !allowed);
        if (!allowed) return;
        sshStatus.text(I18N.i("loading"));
        const unavailable = () => {
            if (!closed && activeRun === run) sshStatus.text(I18N.i("ssh access unavailable"));
        };
        page.api.instanceSSH(run.uuid, run.node, info => {
            if (closed || activeRun !== run) return;
            const {host, user, port} = sshTarget(info);
            if ((info?.uuid && info.uuid !== run.uuid) || !/^[a-z0-9:][a-z0-9.:-]*$/i.test(host) ||
                (user && !/^[a-z_][a-z0-9_.-]*$/i.test(user)) || !Number.isInteger(port) || port > 65535) return unavailable();
            sshStatus.empty();
            local.attr("href", localSSHURL(info)).removeClass("disabled").removeAttr("aria-disabled");
            sshDestination = (port === 22 ? "" : "-p " + port + " ") + (user ? user + "@" : "") + host;
            updateCommand();
        }, unavailable);
    }
    function showReason(run) {
        let text = "";
        if (run.state === "unknown") {
            text = [tr("unknown"), resultDetails(run), run.reason].filter(Boolean).join(" · ");
        } else if (run.state === "error" && run.reason) {
            text = [...new Set([runReason(run), run.reason])].join(" · ");
        }
        find("[data-log-reason]").toggleClass("d-none", !text).text(text);
    }
    function pollLog() {
        const file = logFile.val();
        const url = logURL(activeRun, file) + "?preview=1";
        logRequest = $.ajax({url, dataType:"json", timeout:15000}).done(data => {
            if (data.shortWorkDir && !activeRun.shortWorkDir && hasWorkspace(data)) {
                activeRun.shortWorkDir = true;
                showWorkspace(activeRun);
            }
            if (data.state !== "running") {
                live = false;
                showReason(data);
                if (!isConsoleRun(activeRun) && !hasWorkspace(data)) showWorkspace(null);
                const names = (data.files || []).map(f => f.name);
                setFiles(names, file);
                if (names.length) loadLog(logFile.val() === file);
                else logStatus.text(tr("log unavailable"));
                return;
            }
            logStatus.text(tr(data.text ? "live log" : "waiting log"));
            displayLog(data.text, false);
            logTimer = setTimeout(pollLog, 5000);
        }).fail((xhr, status) => {
            if (status === "abort") return;
            if (xhr.status && xhr.status < 500) {
                logStatus.text(tr("log unavailable"));
                return;
            }
            logStatus.text(tr("retry log"));
            logTimer = setTimeout(pollLog, 5000);
        });
    }
    function loadArchive() {
        const file = logFile.val();
        const report = file === "ai-report.md";
        const url = logURL(activeRun, file);
        logDownload.removeClass("d-none").attr("href", url + "?download=1");
        logOutput.toggleClass("diag-markdown", report);
        logStatus.text(I18N.i("loading"));
        // Read only a bounded slice. Full downloads always use the original file.
        const range = report ? "bytes=0-262143" : "bytes=-262144";
        logRequest = $.ajax({url, dataType:"text", headers:{Range:range}}).done((text, _, xhr) => {
            const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(xhr.getResponseHeader("Content-Range"));
            const truncated = match && (+match[1] > 0 || +match[2] + 1 < +match[3]);
            logStatus.text(truncated ? tr(report ? "report head" : "log tail") : "");
            if (!text) logStatus.text(tr("empty file"));
            displayLog(text, report);
        }).fail((xhr, status) => {
            if (status !== "abort") logStatus.text(tr(xhr.status === 416 ? "empty file" : "log unavailable"));
        });
    }
    function loadLog(keepOutput = false) {
        stopLog();
        if (!keepOutput) {
            lastText = null;
            logOutput.empty().removeClass("diag-markdown");
        }
        logStatus.text(I18N.i("loading"));
        if (live) pollLog();
        else loadArchive();
    }
    function showLogs(run, button) {
        // Give each opening a distinct identity, even when reopening the same row.
        activeRun = {...run};
        find("[data-log-run]").text([run.member, run.node, new Date(run.started).toLocaleString()].filter(Boolean).join(" · "));
        live = run.state === "running";
        showReason(run);
        showAccess(activeRun);
        logDownload.addClass("d-none").removeAttr("href");
        const names = isConsoleRun(run) ? (run.currentConsole ? ["bootstrap.log"] : []) :
            live ? ["bootstrap.log", "star-auto.log"] : (run.files || []).map(f => f.name);
        setFiles(names);
        logDialog.classList.toggle("summary-only", !names.length);
        button.focus({preventScroll:true});
        logDialog.showModal();
        logDialog.scrollTop = 0;
        if (names.length) loadLog();
        else if (isConsoleRun(run)) logStatus.text(tr("archive summary"));
        else logStatus.text(tr(run.archive === "expired" ? "archive expired" : "log unavailable"));
    }
    function closeLogs() {
        stopLog();
        const refresh = activeRun.state === "running";
        activeRun = null;
        lastText = null;
        logOutput.empty();
        logDialog.close();
        if (refresh) request("GET", undefined, false);
    }
    logFile.on("change", () => loadLog());
    find("[data-log-path-copy]").on("click", () => copyValue(find("[data-log-path]").text()));
    find("[data-log-close]").on("click", closeLogs);
    logDialog.addEventListener("cancel", e => {
        e.preventDefault();
        closeLogs();
    });
    const selectedRuns = () => find("[data-select-run]:checked").map((_, el) => $(el).data("run")).get();
    const selectAll = find("[data-select-runs]");
    function updateSelection() {
        const count = find("[data-select-run]:checked").length;
        const total = find("[data-select-run]:enabled").length;
        selectAll.prop({disabled:!total, checked:count > 0 && count === total, indeterminate:count > 0 && count < total});
        find("[data-delete-selected]").prop("disabled", !count).find("span").text(count ? " ("+count+")" : "");
    }
    selectAll.on("change", () => {
        find("[data-select-run]:enabled").prop("checked", selectAll.prop("checked"));
        updateSelection();
    });
    find("[data-delete-selected]").on("click", e => confirmDelete(e.currentTarget, selectedRuns()));
    const renderRows = () => {
        const selected = new Set(selectedRuns().map(run => run.id));
        const body = find("[data-schedule-body] tbody");
        const focusedRun = body.find("[data-log-preview]:focus").closest("tr").attr("title");
        body.empty();
        const term = find("[data-search]").val().trim().toLowerCase();
        const matches = term ? rows.filter(r => [r.id,r.member,r.node,r.project,r.auto,r.state,tr(r.state),r.started,
            new Date(r.started).toLocaleString(),r.trigger,tr(r.trigger),r.actor,r.reason,runReason(r)].join(" ").toLowerCase().includes(term)) : rows;
        pageNumber = Math.max(1, Math.min(pageNumber, Math.ceil(matches.length / pageSize)));
        const start = (pageNumber - 1) * pageSize;
        updateListPager(find("#schedule-pager"), matches.length, pageNumber, pageSize);
        if (!matches.length) {
            const message = term ? I18N.i("no matching entries") : tr("empty");
            $("<tr>").append($('<td colspan="6" class="text-center text-muted py-3">').text(message)).appendTo(body);
        }
        for (const run of matches.slice(start, start + pageSize)) {
            const row = $("<tr>").attr("title",run.id).appendTo(body);
            const stamp = new Date(run.started);
            const elapsed = Math.max(0, Math.floor(((run.state === "running" ? Date.now() : Date.parse(run.ended)) - stamp) / 1000));
            const cell = () => $("<td>").appendTo(row);
            $('<input type="checkbox" data-select-run>').data("run", run)
                .attr("aria-label", I18N.i("select row")+" · "+run.member+" · "+stamp.toLocaleString())
                .prop({disabled:run.state === "running", checked:selected.has(run.id) && run.state !== "running"})
                .on("change", updateSelection).appendTo(cell().addClass("cell-select"));
            const started = cell();
            $("<div>").addClass("font-weight-bold text-break").text([run.member, run.node].filter(Boolean).join(" · ")).appendTo(started);
            started.append($("<div>").text(stamp.toLocaleString())).append($('<div class="text-muted small">').text([tr(run.trigger),run.actor].filter(Boolean).join(" · ")));
            const versions = cell();
            for (const [label,sha] of [["project",run.project],["auto",run.auto]]) {
                if (sha) $("<div>").text(tr(label)+" ").append($("<code>").text(sha.slice(0,8)).attr("title",sha)).appendTo(versions);
            }
            if (!versions.children().length) versions.text("—");
            cell().text(Math.floor(elapsed/60)+":"+pad(elapsed%60));
            const tone = scheduleResultTone(run.state);
            const result = cell().append($('<span class="badge badge-'+tone+'">').text(tr(run.state)));
            const info = resultDetails(run);
            if (info) $('<div class="small text-break">').attr("title", run.reason || "").text(info).appendTo(result);
            if (isConsoleRun(run) && !run.currentConsole) {
                $('<div class="small text-muted">').text(tr("archive summary")).appendTo(result);
            } else if (run.archive && run.archive !== "complete") {
                $('<div class="small text-muted">').text(tr("archive "+run.archive)).appendTo(result);
            }
            const actions = cell().addClass("text-nowrap");
            const available = !!run.files?.length;
            const hasLogs = isConsoleRun(run) ? run.currentConsole : available || run.state === "running";
            const previewButton = $('<button type="button" class="btn btn-outline-dark btn-sm" data-log-preview aria-haspopup="dialog">')
                .prop("disabled", !hasLogs && !hasWorkspace(run) && !canSSH(run))
                .append('<i class="bi bi-eye" aria-hidden="true"></i>', tr("preview logs"))
                .on("click", e => showLogs(run, e.currentTarget)).appendTo(actions);
            if (run.id === focusedRun) previewButton[0].focus({preventScroll:true});
            const download = $('<a class="btn btn-outline-dark btn-sm ml-1" data-log-archive download>')
                .attr("title", tr("zip")).append('<i class="bi bi-download" aria-hidden="true"></i>', tr("download"))
                .appendTo(actions);
            if (available) download.attr("href", logURL(run, "archive.zip"));
            else download.addClass("disabled").attr("aria-disabled", "true");
            $('<button type="button" class="btn btn-outline-danger btn-sm ml-1" data-delete-run aria-haspopup="dialog">')
                .prop("disabled", run.state === "running")
                .attr({"aria-label":tr("delete run"), title:tr("delete run")})
                .append('<i class="bi bi-trash" aria-hidden="true"></i>')
                .on("click", e => confirmDelete(e.currentTarget, [run])).appendTo(actions);
        }
        updateSelection();
    };
    const request = (method, body, edit = true, path = null) => {
        if (closed || pending) return;
        pending = true;
        clearTimeout(timer);
        const done = () => {
            pending = false;
            find("form button,[data-refresh],[data-run-now]").prop("disabled",false);
        };
        if (edit) find("form button,[data-refresh],[data-run-now]").prop("disabled",true);
        const url = path || base + (method === "POST" ? "runs" : "schedule") + query;
        page.api.request(method, url, body, data => {
            if (closed) return;
            done();
            find("[data-error]").empty();
            if (method === "POST" || path) return request("GET", undefined, false);
            find("[data-refs]").text(tr("instances")+" · "+data.memberCount+" / "+tr("project")+" · "+(data.projectRef || tr("default"))+
                (data.separateAuto ? " / "+tr("auto")+" · "+(data.autoRef || tr("default")) : ""));
            planScope = tr("delete scope").replace("{count}", data.memberCount).replace("{name}", () => name);
            plan = data.plan;
            rows = data.runs || [];
            if (edit && plan) {
                for (const key of ["period","minute","weekday","day","zone"]) field(key).val(plan[key]);
                field("time").val(pad(plan.hour)+":"+pad(plan.minute));
            }
            layout();
            if (edit) preview();
            find("[data-toggle-plan]").toggle(!!plan).text(tr(plan?.enabled ? "pause" : "resume"));
            find("[data-delete-plan]").toggle(!!plan || data.mixed === true);
            const text = data.mixed ? tr("mixed") : plan?.enabled ? tr("next")+" "+localTime(plan.nextAt,plan.zone)+" "+plan.zone
                : plan ? tr("paused")+" "+(plan.reason || "") : tr("none");
            find("[data-next]").text(text+(data.expiresAt ? " · "+tr("expires")+" "+new Date(data.expiresAt).toLocaleString() : ""));
            renderRows();
            if (focusHistory) {
                focusHistory = false;
                const heading = find("#scheduleHistory")[0];
                heading.focus({preventScroll:true});
                heading.scrollIntoView({block:"start"});
            }
            if (initialRun) {
                const run = rows.find(row => row.id === initialRun);
                initialRun = null;
                if (run) showLogs(run, find("[data-refresh]")[0]);
                else find("[data-error]").text(tr("log unavailable"));
            }
            const running = rows.some(r => r.state === "running");
            if (running || plan?.enabled || data.mixed) {
                const delay = running ? 5000 : 30000;
                const poll = () => {
                    if (activeRun || deleteDialog.open) timer = setTimeout(poll, delay);
                    else request("GET", undefined, false);
                };
                timer = setTimeout(poll, delay);
            }
        }, (_, reason) => {
            if (closed) return;
            done();
            find("[data-error]").text(reason);
        }, method === "GET" || path ? undefined : view.version);
    };
    find("[data-search]").on("input", () => { pageNumber = 1; renderRows(); });
    find("#schedule-page-size").on("change", e => {
        pageSize = Number(e.target.value);
        pageNumber = 1;
        renderRows();
    });
    find("#schedule-page-prev a,#schedule-page-next a").on("click", e => {
        e.preventDefault();
        pageNumber += e.currentTarget.parentElement.id === "schedule-page-next" ? 1 : -1;
        renderRows();
        find(".card-body-hdl")[0].scrollIntoView({block:"nearest"});
    });
    find("form").on("submit",e=>{
        e.preventDefault();
        request("PUT",{enabled:true,...calendar()});
    });
    find("[data-toggle-plan]").on("click",()=>{
        const {period,zone,hour,minute,day,weekday} = plan;
        request("PUT",{period,zone,hour,minute,day,weekday,enabled:!plan.enabled});
    });
    function confirmDelete(button, runs) {
        if (pending || runs?.length === 0) return;
        runsToDelete = runs;
        const run = runs?.[0];
        const batch = runs?.length > 1;
        const scope = batch ? name+" · "+I18N.i("selected count").replace("{count}", runs.length) :
            run ? [name, run.member, run.node, new Date(run.started).toLocaleString(), run.id].join(" · ") : planScope;
        find("#scheduleDeleteScope").text(scope);
        find("#scheduleDeleteTitle span").text(tr(batch ? "confirm runs" : run ? "confirm run" : "confirm"));
        find("#scheduleDeleteRisk").text(tr(batch ? "delete runs risk" : run ? "delete run risk" : "delete risk"));
        find("#scheduleDeleteHistory").text(tr(run ? "delete run scope" : "delete history"));
        find("[data-confirm-delete]").text(tr(batch ? "delete selected" : run ? "delete run" : "delete"));
        button.focus({preventScroll: true});
        deleteDialog.showModal();
    }
    find("[data-delete-plan]").on("click", e => confirmDelete(e.currentTarget));
    // Escape dismisses only the active dialog.
    find("#scheduleDelete, #scheduleLog").on("keydown", e => {
        if (e.key === "Escape") e.stopPropagation();
    });
    find("[data-cancel-delete]").on("click", () => deleteDialog.close());
    find("[data-confirm-delete]").on("click", () => {
        if (!deleteDialog.open || pending) return;
        deleteDialog.close();
        if (!runsToDelete) return request("DELETE");
        if (runsToDelete.length === 1) return request("DELETE", undefined, true, runPath(runsToDelete[0]));
        request("DELETE", {ids:runsToDelete.map(run => run.id)}, true, runsPath);
    });
    find("[data-run-now]").on("click",()=>{ pageNumber = 1; request("POST",{}); });
    find("[data-refresh]").on("click",()=>request("GET", undefined, false));

    request("GET");
    return () => {
        closed = true;
        if (deleteDialog.open) deleteDialog.close();
        if (logDialog.open) logDialog.close();
        stopLog();
        stopPreview();
        clearTimeout(timer);
    };
}
