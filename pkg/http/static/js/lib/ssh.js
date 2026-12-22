// Both SSH dialogs use the endpoint that the local client will dial.
export function sshTarget(info) {
    info = info || {};
    return {
        host: String(info.host || info.ip || "").trim(),
        port: Number(info.port) > 0 ? Number(info.port) : 22,
        user: String(info.user || "").trim(),
    };
}

// Remove only the stale entry. The user can verify the new key on reconnect.
export function hostKeyFixCommand({host, port}) {
    if (!host) {
        return "";
    }
    const endpoint = port === 22 ? host : `[${host}]:${port}`;
    return `ssh-keygen -R '${endpoint.replace(/'/g, "'\\''")}'`;
}
