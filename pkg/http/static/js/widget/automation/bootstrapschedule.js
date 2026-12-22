import {listPager, updateListPager} from "../../container/polarstar-guests.js";
import {closeRowActionMenu} from "../common/rowactions.js";
import {I18N} from "../../lib/i18n.js";

const tr = key => I18N.i("schedule " + key);
const pad = number => String(number).padStart(2, "0");

export function openBootstrapSchedule(page, name, member, trigger) {
    if ($("#bootstrapSchedule").length) return;
    const base = "/cluster/environments/" + encodeURIComponent(name) + "/bootstrap/";
    const query = "?member=" + encodeURIComponent(member);
    const modal = $('<div id="bootstrapSchedule" class="modal" role="dialog" tabindex="-1" aria-labelledby="scheduleTitle">')
        .appendTo(page.id());
    modal.html(`
        <div class="modal-dialog modal-lg" role="document"><div class="modal-content">
            <div class="modal-header">
                <h5 class="modal-title" id="scheduleTitle"></h5>
                <button type="button" class="close" data-dismiss="modal" aria-label="${tr("close")}">×</button>
            </div>
            <div class="modal-body">
                <section class="card" aria-labelledby="scheduleSettings">
                    <div class="card-header">
                        <h6 id="scheduleSettings" class="mb-0">
                            <i class="bi bi-clock mr-1" aria-hidden="true"></i>${tr("settings")}
                        </h6>
                        <span data-refs class="small text-muted text-break"></span>
                    </div>
                    <form class="card-body">
                        <p class="text-muted small mb-2">${tr("hint")}</p>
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
                        <div class="schedule-controls mt-2">
                            <button class="btn btn-primary btn-sm" type="submit">
                                <i class="bi bi-check-lg" aria-hidden="true"></i>${tr("save")}
                            </button>
                            <button class="btn btn-outline-dark btn-sm" type="button" data-toggle-plan></button>
                            <button class="btn btn-outline-danger btn-sm" type="button" data-delete-plan>
                                <i class="bi bi-trash" aria-hidden="true"></i>${tr("delete")}
                            </button>
                            <span data-next class="small ml-auto" role="status"></span>
                        </div>
                    </form>
                </section>
                <div data-error class="text-danger small" role="alert"></div>
                <section class="card" aria-labelledby="scheduleHistory">
                    <div class="card-header">
                        <h6 id="scheduleHistory" class="mb-0">
                            <i class="bi bi-clock-history mr-1" aria-hidden="true"></i>${tr("history")}
                        </h6>
                    </div>
                    <div class="card-body">
                        <div class="row card-body-hdl align-items-center">
                            <div class="col-auto mr-auto">
                                <button class="btn btn-outline-dark btn-sm" type="button" data-run-now>
                                    <i class="bi bi-play-fill" aria-hidden="true"></i>${tr("now")}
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
                                    ${["started","commits","duration","result"].map(k=>'<th scope="col">'+tr(k)+'</th>').join("")}
                                    <th scope="col">${I18N.i("actions")}</th>
                                </tr></thead>
                                <tbody></tbody>
                            </table>
                        </div>
                        ${page.compile(listPager("schedule-"), {})}
                    </div>
                </section>
        </div></div>`);
    const find = selector => modal.find(selector);
    const field = name => find('[name="'+name+'"]');
    const weekdays = new Intl.DateTimeFormat($.i18n().locale, {weekday:"long", timeZone:"UTC"});
    for (const n of [1,2,3,4,5,6,0]) {
        field("weekday").append(new Option(weekdays.format(Date.UTC(2024,0,7+n)), n));
    }
    find("#scheduleTitle").text(tr("title")+" · "+name+" / "+member);
    const layout = () => {
        const period = field("period").val();
        find("[data-when]").each((_, el) => {
            const show = el.dataset.when === "time" ? period !== "hourly" : el.dataset.when === period;
            $(el).toggleClass("d-none", !show).find("input,select").prop("disabled", !show);
        });
    };
    let plan, timer, pending = false, closed = false, rows = [], pageNumber = 1, pageSize = 10;
    const calendar = () => {
        const period = field("period").val();
        const [hour, minute] = field("time").val().split(":").map(Number);
        return {period, hour, minute:period === "hourly" ? Number(field("minute").val()) : minute,
            weekday:Number(field("weekday").val()), day:Number(field("day").val()), zone:field("zone").val().trim()};
    };
    const localTime = (at, zone) => {
        const date = new Date(at);
        try { return date.toLocaleString(undefined, {timeZone:zone}); }
        catch { return date.toISOString(); }
    };
    let previewTimer, previewSeq = 0;
    const preview = () => {
        const seq = ++previewSeq;
        clearTimeout(previewTimer);
        find("[data-preview]").empty();
        if (!find("form")[0].checkValidity()) return;
        const c = calendar();
        previewTimer = setTimeout(() => {
            const path = base+"schedule"+query+"&preview="+encodeURIComponent(JSON.stringify(c));
            page.api.getJSON(path, data => {
                if (!closed && seq === previewSeq && data.dates) {
                    find("[data-preview]").text(tr("preview")+" "+data.dates.map(d=>localTime(d,c.zone)).join(" · "));
                }
            }, () => {
                if (!closed && seq === previewSeq) find("[data-preview]").text(tr("invalid"));
            });
        }, 250);
    };
    const renderRows = () => {
        closeRowActionMenu();
        const body = find("tbody").empty();
        const term = find("[data-search]").val().trim().toLowerCase();
        const matches = term ? rows.filter(r => [r.id,r.project,r.auto,r.state,tr(r.state),r.started,
            new Date(r.started).toLocaleString(),r.actor,r.reason].join(" ").toLowerCase().includes(term)) : rows;
        pageNumber = Math.max(1, Math.min(pageNumber, Math.ceil(matches.length / pageSize)));
        const start = (pageNumber - 1) * pageSize;
        updateListPager(find("#schedule-pager"), matches.length, pageNumber, pageSize);
        if (!matches.length) {
            const message = term ? I18N.i("no matching entries") : tr("empty");
            $("<tr>").append($('<td colspan="5" class="text-center text-muted py-3">').text(message)).appendTo(body);
        }
        for (const run of matches.slice(start, start + pageSize)) {
            const row = $("<tr>").attr("title",run.id).appendTo(body);
            const stamp = new Date(run.started);
            const elapsed = Math.max(0, Math.floor(((run.state === "running" ? Date.now() : Date.parse(run.ended)) - stamp) / 1000));
            const cell = () => $("<td>").appendTo(row);
            cell().text(stamp.toLocaleString()).append($('<div class="text-muted small">').text(tr(run.trigger)+" · "+run.actor));
            const versions = cell();
            for (const [label,sha] of [["project",run.project],["auto",run.auto]]) {
                if (sha) $("<div>").text(tr(label)+" ").append($("<code>").text(sha.slice(0,8)).attr("title",sha)).appendTo(versions);
            }
            if (!versions.children().length) versions.text("—");
            cell().text(Math.floor(elapsed/60)+":"+pad(elapsed%60));
            const tone = {passed:"success", failed:"danger", error:"danger", running:"info", timeout:"warning"}[run.state] || "secondary";
            const result = cell().append($('<span class="badge badge-'+tone+'">').text(tr(run.state)));
            const info = [run.stage, run.case == null ? "" : "case rc="+run.case, run.reason].filter(Boolean);
            if (info.length) $('<div class="small text-break">').text(info.join(" · ")).appendTo(result);
            if (run.archive && run.archive !== "complete") {
                $('<div class="small text-muted">').text(tr("archive "+run.archive)).appendTo(result);
            }
            const actions = $('<div class="table-row-actions">').appendTo(cell());
            const button = $('<button type="button" class="btn btn-outline-dark btn-sm table-row-more" aria-haspopup="true" aria-expanded="false">')
                .attr({title:tr("logs"), "aria-label":I18N.i("actions")+" · "+stamp.toLocaleString()})
                .prop("disabled", !run.files?.length)
                .append('<i class="bi bi-three-dots" aria-hidden="true"></i>').appendTo(actions);
            const menu = $('<div class="table-row-menu" hidden>').insertAfter(button);
            for (const file of run.files || []) {
                const href = "/api/v1/cluster/bootstrap/runs/"+encodeURIComponent(run.id)+"/logs/"+encodeURIComponent(file.name);
                const line = $('<div class="d-flex align-items-center">').appendTo(menu);
                $("<a>", {href, target:"_blank", rel:"noopener", title:file.sha256, class:"dropdown-item", "data-action":"view"})
                    .text(file.name).appendTo(line);
                $("<a>", {href:href+"?download=1", class:"dropdown-item", "data-action":"download",
                    title:tr("download"), "aria-label":tr("download")+" "+file.name})
                    .append('<i class="bi bi-download" aria-hidden="true"></i>').appendTo(line);
            }
        }
    };
    const request = (method, body, edit = true) => {
        if (closed || pending) return;
        pending = true;
        clearTimeout(timer);
        const done = () => {
            pending = false;
            find("form button,[data-refresh],[data-run-now]").prop("disabled",false);
        };
        if (edit) find("form button,[data-refresh],[data-run-now]").prop("disabled",true);
        const path = base + (method === "POST" ? "runs" : "schedule") + query;
        page.api.request(method, path, body, data => {
            if (closed) return;
            done();
            find("[data-error]").empty();
            if (method === "POST") return request("GET", undefined, false);
            find("[data-refs]").text(tr("project")+" · "+(data.projectRef || tr("default"))+
                (data.separateAuto ? " / "+tr("auto")+" · "+(data.autoRef || tr("default")) : ""));
            plan = data.plan;
            rows = data.runs || [];
            if (edit && plan) {
                for (const key of ["period","minute","weekday","day","zone"]) field(key).val(plan[key]);
                field("time").val(pad(plan.hour)+":"+pad(plan.minute));
            }
            layout();
            if (edit) preview();
            find("[data-toggle-plan]").toggle(!!plan).text(tr(plan?.enabled ? "pause" : "resume"));
            find("[data-delete-plan]").toggle(!!plan);
            const text = plan?.enabled ? tr("next")+" "+localTime(plan.nextAt,plan.zone)+" "+plan.zone
                : plan ? tr("paused")+" "+(plan.reason || "") : tr("none");
            find("[data-next]").text(text+(data.expiresAt ? " · "+tr("expires")+" "+new Date(data.expiresAt).toLocaleString() : ""));
            renderRows();
            const running = rows.some(r => r.state === "running");
            if (running || plan?.enabled) {
                const delay = running ? 5000 : 30000;
                const poll = () => {
                    // Leave the current file menu in place while the user is choosing a log.
                    if (find(".table-row-menu.show").length) timer = setTimeout(poll, delay);
                    else request("GET", undefined, false);
                };
                timer = setTimeout(poll, delay);
            }
        }, (_, reason) => {
            done();
            find("[data-error]").text(reason);
        });
    };
    field("period").on("change",layout);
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
    find(".modal-body,.card-body-tbl").on("scroll", closeRowActionMenu);
    modal.on("keydown", e => {
        const open = find('.table-row-more[aria-expanded="true"]');
        if (e.key === "Escape" && open.length) {
            e.stopImmediatePropagation();
            closeRowActionMenu();
            open.trigger("focus");
        }
    });
    find("form").on("input change",preview).on("submit",e=>{
        e.preventDefault();
        request("PUT",{enabled:true,...calendar()});
    });
    find("[data-toggle-plan]").on("click",()=>{
        const {period,zone,hour,minute,day,weekday} = plan;
        request("PUT",{period,zone,hour,minute,day,weekday,enabled:!plan.enabled});
    });
    find("[data-delete-plan]").on("click",()=>{if (window.confirm(tr("confirm"))) request("DELETE");});
    find("[data-run-now]").on("click",()=>{ pageNumber = 1; request("POST",{}); });
    find("[data-refresh]").on("click",()=>request("GET", undefined, false));

    modal.one("hidden.bs.modal",()=>{
        closed=true;
        closeRowActionMenu();
        clearTimeout(previewTimer);
        clearTimeout(timer);
        modal.remove();
        trigger.focus();
    });
    layout();
    find("[data-toggle-plan],[data-delete-plan]").hide();
    modal.modal("show");
    request("GET");
}
