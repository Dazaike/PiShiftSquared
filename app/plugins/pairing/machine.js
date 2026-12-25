// Settings > Pairing as explicit state: what the bridge last said about phone access, the one
// change in flight, and the Pair a device dialog. `step` changes the state and returns the effects
// for the caller to run; answers and timers come back as events.
//
//   remote: unread | ready {info} | failed | elsewhere (this window is not on the computer itself)
//   change: idle | changing {attempt, enabled?} | failed
//   dialog: closed | opening | coding {attempt} | code {url, expiresAt, known} | paired {name} | failed
//
// `info` is the bridge's `GET /api/remote`: `{enabled, url?, problem?, devices}`.

const machine = {};

const REMOTE = "local:/api/remote";

machine.create = function () {
    return { attempts: 0, remote: { status: "unread" }, change: { status: "idle" }, dialog: { status: "closed" } };
};

function change(s, out, method, path, body, enabled) {
    s.attempts += 1;
    s.change = { status: "changing", attempt: s.attempts, enabled };
    out.push({ type: "request", attempt: s.attempts, method, path, body });
}

// Takes the dialog as far as what is known allows.
function settle(s, out) {
    const d = s.dialog;
    const remote = s.remote;
    if (d.status === "code") {
        if (remote.status !== "ready") {
            return out;
        }
        const info = remote.info;
        const added = info.devices.find((device) => !d.known.includes(device.id));
        if (added) {
            s.dialog = { status: "paired", name: added.name };
        } else if (!info.url || !d.url.startsWith(info.url)) {
            // The network changed under the code.
            s.dialog = { status: "opening" };
            return settle(s, out);
        }
        return out;
    }
    if (d.status !== "opening") {
        return out;
    }
    if (remote.status === "failed" || remote.status === "elsewhere") {
        s.dialog = { status: "failed" };
    } else if (remote.status === "ready") {
        const info = remote.info;
        if (info.enabled && info.url && info.problem !== "no-web-app") {
            s.attempts += 1;
            s.dialog = { status: "coding", attempt: s.attempts };
            out.push({ type: "code", attempt: s.attempts });
        } else if (info.enabled || s.change.status === "failed") {
            s.dialog = { status: "failed" };
        } else if (s.change.status === "idle") {
            // Pairing a device is asking for phone access.
            change(s, out, "PUT", REMOTE, { enabled: true }, true);
        }
    }
    return out;
}

machine.step = function (s, e) {
    const out = [];
    const d = s.dialog;
    switch (e.type) {
        case "look":
            out.push({ type: "read" });
            return out;
        case "read.done":
            // A change in flight answers with something newer.
            if (s.change.status === "changing") {
                return out;
            }
            if (e.info) {
                s.remote = { status: "ready", info: e.info };
            } else {
                s.remote = { status: e.elsewhere ? "elsewhere" : "failed" };
            }
            return settle(s, out);
        case "toggled":
            if (s.change.status !== "changing" && s.remote.status === "ready") {
                change(s, out, "PUT", REMOTE, { enabled: e.enabled }, e.enabled);
            }
            return out;
        case "allow":
            if (s.change.status !== "changing") {
                change(s, out, "POST", `${REMOTE}/firewall`);
            }
            return out;
        case "revoked":
            if (s.change.status !== "changing") {
                change(s, out, "DELETE", `${REMOTE}/device/${e.id}`);
            }
            return out;
        case "change.done":
            if (s.change.status !== "changing" || s.change.attempt !== e.attempt) {
                return out;
            }
            s.change = { status: e.info ? "idle" : "failed" };
            if (e.info) {
                s.remote = { status: "ready", info: e.info };
            }
            return settle(s, out);
        case "dialog.opened":
            if (d.status !== "closed") {
                return out;
            }
            out.push({ type: "open-dialog" });
        // falls through
        case "retry":
            if (s.change.status === "failed") {
                s.change = { status: "idle" };
            }
            s.dialog = { status: "opening" };
            out.push({ type: "read" });
            return out;
        case "dialog.closed":
            s.dialog = { status: "closed" };
            return out;
        case "code.done":
            if (d.status !== "coding" || d.attempt !== e.attempt) {
                return out;
            }
            s.dialog =
                e.url && s.remote.status === "ready"
                    ? {
                          status: "code",
                          url: e.url,
                          expiresAt: e.expiresAt,
                          known: s.remote.info.devices.map((device) => device.id),
                      }
                    : { status: "failed" };
            return out;
        case "tick":
            // Codes are single-use and short-lived, so the link is replaced when it expires.
            if (d.status === "code" && e.now >= d.expiresAt) {
                s.dialog = { status: "opening" };
                out.push({ type: "read" });
            }
            return out;
        default:
            return out;
    }
};

module.exports = machine;
