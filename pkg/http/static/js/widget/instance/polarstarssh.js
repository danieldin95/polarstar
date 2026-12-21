import {Toast} from "../../lib/toast.js";
import {Utils} from "../../lib/utils.js";
import {Alert} from "../../lib/alert.js";
import {I18N} from "../../lib/i18n.js";

export function copyValue(value) {
    const text = String(value || "");
    if (!text || text === "—" || text === "-") {
        return;
    }
    Utils.copyText(text).then(
        () => Toast.show("success", I18N.i("copied")),
        () => Toast.show("warning", I18N.i("copy failed")));
}

// openSSH resolves the node-computed SSH target, then offers both access
// modes: WebSSH through the manager proxy, and the local ssh program via
// the ssh:// URL scheme. The command stays visible/copyable as fallback.
export function openSSH(page, uuid, node) {
    const modal = $(page.id("#guest-ssh-modal"));
    if (modal.data("loading") || modal.hasClass("show")) return;
    modal.data("loading", true);
    page.api.instanceSSH(uuid, node, (info) => {
        modal.removeData("loading");
        if (!page.alive) {
            return;
        }
        showSSH(page, info || {}, node);
    }, (err) => {
        modal.removeData("loading");
        if (page.alive) {
            Alert.danger(page.api.tasks, page.reason(err));
        }
    });
}

// sshTarget normalizes the SSH bundle coordinates so both the direct
// launcher and the command fallback agree on host/port/user.
function sshTarget(info) {
    info = info || {};
    return {
        host: String(info.host || info.ip || "").trim(),
        port: Number(info.port) > 0 ? Number(info.port) : 22,
        user: String(info.user || "").trim(),
    };
}

// sshCommand builds the shell command shown in the SSH dialog. The node
// bundle already carries command/directCommand; the fallback covers
// manager endpoints that only return the target coordinates.
function sshCommand(info) {
    const target = sshTarget(info);
    if (!target.host) {
        return String((info && (info.command || info.directCommand)) || "");
    }
    const host = target.host.includes(":") ? `[${target.host}]` : target.host;
    const user = target.user ? `${target.user}@` : "";
    const port = target.port === 22 ? "" : `-p ${target.port} `;
    return `ssh ${port}${user}${host}`;
}

// knownHostsHost is the known_hosts host field for the endpoint a client
// dials. OpenSSH brackets the host only when the port is not 22.
function knownHostsHost(target) {
    if (!target || !target.host) {
        return "";
    }
    return target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
}

// hostKeyFixCommand repairs a stale known_hosts entry: ssh-keygen -R drops
// the old keys for the endpoint and the keys the guest currently offers are
// appended, so a rebuilt guest at a reused address reconnects cleanly.
function hostKeyFixCommand(target, knownHosts) {
    const host = knownHostsHost(target);
    const lines = String(knownHosts || "").trim().split("\n").filter(Boolean);
    if (!host || lines.length === 0) {
        return "";
    }
    const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";
    return `ssh-keygen -R ${quote(host)} && printf '%s\\n' ${lines.map(quote).join(" ")} >> ~/.ssh/known_hosts`;
}

// localSSHURL builds the standard ssh:// URL the browser hands to the local SSH
// client. userinfo is percent-encoded and IPv6 hosts are bracketed.
function localSSHURL(info) {
    const target = sshTarget(info);
    if (!target.host) {
        return "";
    }
    const host = target.host.includes(":")
        ? `[${target.host.replace(/^\[|\]$/g, "")}]` : target.host;
    const user = target.user ? `${encodeURIComponent(target.user)}@` : "";
    return `ssh://${user}${host}:${target.port}`;
}

// sshWebLink keeps the node-computed WebSSH link but adds node=<name> so
// the browser socket goes through the manager's authenticated node proxy.
export function sshWebLink(info, node) {
    let link = String((info && info.webssh) || "");
    if (!link) {
        return "";
    }
    try {
        const url = new URL(link, window.location.href);
        if (node) {
            url.searchParams.set("node", node);
        }
        return `${url.pathname}${url.search}${url.hash}`;
    } catch (e) {
        return "";
    }
}

// showSSH renders the PolarStar SSH dialog with both access modes.
function showSSH(page, info, node) {
    const target = sshTarget(info);
    const command = String(info.command || info.directCommand || "") || sshCommand(info);
    const webssh = sshWebLink(info, node);
    const sshURL = localSSHURL(info);
    if (!target.host && !command && !webssh) {
        Alert.danger(page.api.tasks, I18N.i("ssh access unavailable"));
        return;
    }
    const knownHosts = String(info.knownHosts || "").trim();
    const fixCommand = hostKeyFixCommand(target, knownHosts);
    const knownHostsBlock = knownHosts === "" ? "" : `
                <div class="form-group mb-2">
                    <label class="col-form-label-sm">known_hosts</label>
                    <textarea id="guest-ssh-known-hosts" class="form-control form-control-sm" rows="3"
                              readonly></textarea>
                    <div class="mt-1">
                        <button type="button" class="btn btn-outline-info btn-sm mr-2" data-ssh-known-copy>
                            <i class="bi bi-clipboard" aria-hidden="true"></i>{{'copy' | i}}
                        </button>
                        ${fixCommand === "" ? "" : `<button type="button" class="btn btn-outline-warning btn-sm"
                                data-ssh-hostkey-fix>
                            <i class="bi bi-shield-exclamation" aria-hidden="true"></i>{{'copy host key fix' | i}}
                        </button>`}
                    </div>
                    ${fixCommand === "" ? "" : `<pre class="mt-2 mb-0 small text-muted"
                            data-ssh-hostkey-fix-command></pre>`}
                    <small class="form-text text-muted">{{'known hosts hint' | i}}</small>
                </div>`;
    const modal = $(page.id("#guest-ssh-modal"));
    modal.html(page.compile(`
    <div class="modal-dialog modal-dialog-centered" role="document">
        <div class="modal-content">
            <div class="modal-header">
                <h5 class="modal-title page-head">
                    <span class="page-mark tone-sky"><i class="bi bi-terminal" aria-hidden="true"></i></span>
                    <span>{{'ssh access' | i}}</span>
                </h5>
                <button type="button" class="close" data-dismiss="modal"
                        aria-label="{{'cancel' | i}}"><span aria-hidden="true">&times;</span></button>
            </div>
            <div class="modal-body">
                <div class="text-muted small mb-2">
                    <span class="mr-3">{{'user' | i}}: <b data-ssh-user></b></span>
                    <span class="mr-3">{{'host' | i}}: <code data-ssh-host></code></span>
                    <span>{{'port' | i}}: <b data-ssh-port></b></span>
                </div>
                <div class="form-group mb-2">
                    <label class="col-form-label-sm">{{'ssh command' | i}}</label>
                    <div class="input-group input-group-sm">
                        <input id="guest-ssh-command" type="text" class="form-control" readonly>
                        <div class="input-group-append">
                            <button type="button" class="btn btn-outline-info" data-ssh-copy>
                                <i class="bi bi-clipboard" aria-hidden="true"></i>{{'copy' | i}}
                            </button>
                        </div>
                    </div>
                </div>
                ${knownHostsBlock}
                <div class="d-flex flex-wrap align-items-center">
                    <button type="button" class="btn btn-outline-dark btn-sm mr-2" data-ssh-local
                            title="{{'ssh direct hint' | i}}">
                        <i class="bi bi-terminal" aria-hidden="true"></i>{{'open local ssh' | i}}
                    </button>
                    <button type="button" class="btn btn-outline-dark btn-sm" data-ssh-web>
                        <i class="bi bi-window-stack" aria-hidden="true"></i>{{'open webssh' | i}}
                    </button>
                </div>
                <small class="form-text text-muted">{{'ssh direct hint' | i}}</small>
            </div>
            <div class="modal-footer">
                <button type="button" class="btn btn-outline-dark btn-sm" data-dismiss="modal">
                    {{'cancel' | i}}
                </button>
            </div>
        </div>
    </div>`));
    modal.find("[data-ssh-user]").text(target.user || "—");
    modal.find("[data-ssh-host]").text(target.host || "—");
    modal.find("[data-ssh-port]").text(target.port);
    modal.find("#guest-ssh-command").val(command);
    modal.find("#guest-ssh-known-hosts").val(knownHosts);
    modal.find("[data-ssh-hostkey-fix-command]").text(fixCommand);
    modal.find("[data-ssh-known-copy]").off("click").on("click", () => copyValue(knownHosts));
    modal.find("[data-ssh-hostkey-fix]").off("click").on("click", () => copyValue(fixCommand));
    const local = modal.find("[data-ssh-local]");
    local.prop("disabled", !sshURL).attr("data-ssh-url", sshURL);
    local.off("click").on("click", () => {
        if (!sshURL) {
            return;
        }
        // A synthetic link click is the reliable way to hand a custom URL
        // scheme to the operating system from a user gesture.
        const link = document.createElement("a");
        link.href = sshURL;
        link.rel = "noopener";
        document.body.appendChild(link);
        link.click();
        link.remove();
    });
    const web = modal.find("[data-ssh-web]");
    web.prop("disabled", !webssh);
    web.off("click").on("click", () => {
        if (webssh) {
            window.open(webssh, "_blank", "noopener");
        }
    });
    modal.find("[data-ssh-copy]").off("click").on("click", () => copyValue(command));
    page.openModal(modal);
}
