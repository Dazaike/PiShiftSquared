// Desktop's built-in Pairing plugin, for PiShift²: Settings > Pairing (Pair a device, phone access
// on this network, Keep screen active, the paired devices) and the Pair device command. Pair a
// device turns phone access on, then shows a link to the web app as a QR code a phone's camera
// opens. Phone access lives in the bridge (`local:/api/remote`); the display setting goes through
// the app half (`app.js`) and its `pairing` contract.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const machine = require("./machine");
const copy = require("./copy");

// Seconds between reads while the dialog waits for a device, and how old the page's may grow.
const POLL = 2;
const PAGE_STALE = 5;
// The bridge waits for the user to answer Windows' permission prompt.
const CHANGE_TIMEOUT = 300;

// `text-13-regular` as the page's alerts draw it.
const ALERT = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 20,
    color: "status-danger",
    role: "alert",
    wrap: true,
});
const ALERT_CENTER = Object.freeze({ ...ALERT, textAlign: "center" });
const NOTE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-muted", wrap: true });

function countdown(seconds) {
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Dialog = ctx.GetService("Dialog");
    const Layout = ctx.GetService("Layout");
    const Server = ctx.GetService("Server");
    const System = ctx.GetService("System");
    const Qr = ctx.GetService("Qr");
    const Contracts = ctx.GetService("Contracts");
    const live = Contracts.Use("pairing");
    const rev = ctx.CreateSignal();
    const state = machine.create();
    let copyState = copy.create();
    let copyTimer = null;
    let clockTask = null;
    let readAt = 0;
    let screenFailed = false;

    function cancel(handle) {
        if (handle != null) {
            try {
                task.cancel(handle);
            } catch {
                // Already finished or currently running.
            }
        }
    }

    // The answer's `data`, and the HTTP status.
    async function server(method, path, body, timeout) {
        const answer = await Server.RequestAsync(method, path, body ?? null, { timeout });
        const data = answer && answer.ok && answer.json ? answer.json.data : null;
        return [data ?? null, answer ? answer.status : 0];
    }

    function run(effect) {
        if (effect.type === "open-dialog") {
            Dialog.Open("pair");
        } else if (effect.type === "read") {
            readAt = System.Now();
            task.spawn(async () => {
                const [info, status] = await server("GET", "local:/api/remote", null, 30);
                // The bridge answers a paired device with 403: only the computer manages this.
                dispatch({ type: "read.done", info, elsewhere: status === 403 });
            });
        } else if (effect.type === "request") {
            task.spawn(async () => {
                const [info] = await server(effect.method, effect.path, effect.body, CHANGE_TIMEOUT);
                dispatch({ type: "change.done", attempt: effect.attempt, info });
            });
        } else if (effect.type === "code") {
            task.spawn(async () => {
                const [pairing] = await server("POST", "local:/api/pair", null, 10);
                dispatch({
                    type: "code.done",
                    attempt: effect.attempt,
                    url: pairing ? pairing.url : null,
                    expiresAt: pairing ? System.Now() + pairing.expires_in * 1000 : 0,
                });
            });
        }
    }

    function dispatch(event) {
        for (const effect of machine.step(state, event)) {
            run(effect);
        }
        if (state.dialog.status !== "code" && copyState.status !== "idle") {
            dispatchCopy({ type: "reset" });
        }
        clock();
        rev.Fire();
    }

    // Runs while the dialog is open: the countdown, and watching for the device to pair.
    function clock() {
        const open = state.dialog.status !== "closed";
        if (open && clockTask == null) {
            clockTask = task.spawn(async () => {
                let seconds = 0;
                while (true) {
                    await task.wait(1);
                    // The host can close or replace a dialog without calling `onDismiss`.
                    if (!Dialog.IsOpen("pair")) {
                        clockTask = null;
                        dispatch({ type: "dialog.closed" });
                        return;
                    }
                    dispatch({ type: "tick", now: System.Now() });
                    seconds += 1;
                    if (seconds % POLL === 0) {
                        dispatch({ type: "look" });
                    }
                }
            });
        } else if (!open && clockTask != null) {
            const running = clockTask;
            clockTask = null;
            cancel(running);
        }
    }

    function dispatchCopy(event) {
        const [nextState, effects] = copy.transition(copyState, event);
        copyState = nextState;
        for (const effect of effects) {
            if (effect.type === "cancel-timer") {
                cancel(copyTimer);
                copyTimer = null;
            } else if (effect.type === "schedule-feedback") {
                const attempt = effect.attempt;
                copyTimer = task.delay(effect.delay, () => {
                    copyTimer = null;
                    dispatchCopy({ type: "feedback.ended", attempt });
                });
            } else if (effect.type === "write") {
                const attempt = effect.attempt;
                const url = effect.url;
                task.spawn(() => {
                    let ok = false;
                    try {
                        System.CopyText(url);
                        ok = true;
                    } catch {
                        ok = false;
                    }
                    dispatchCopy({ type: ok ? "copy.succeeded" : "copy.failed", attempt });
                });
            }
        }
        rev.Fire();
    }

    live.Changed.Connect(() => {
        rev.Fire();
    });

    function info() {
        return state.remote.status === "ready" ? state.remote.info : null;
    }

    function setScreen(enabled) {
        screenFailed = live.Get().setScreen(enabled) !== true;
        rev.Fire();
    }

    // What stands between a device and this computer, with the button that asks for the way through.
    function problem(known, centered) {
        if (!known || !known.problem) {
            return [];
        }
        const out = [ui.text(I18n.T(`problem.${known.problem}`), centered ? ALERT_CENTER : ALERT)];
        if (known.problem === "firewall") {
            out.push(
                ui.row({ w: "full", justify: centered ? "center" : "start" }, [
                    ui.button({
                        key: "pairing-firewall",
                        text: I18n.T("firewall.allow"),
                        variant: "neutral",
                        disabled: state.change.status === "changing",
                        onPress: () => {
                            dispatch({ type: "allow" });
                        },
                    }),
                ])
            );
        }
        return out;
    }

    function page() {
        // Read again as the page draws, at most every few seconds.
        if (System.Now() - readAt > PAGE_STALE * 1000) {
            readAt = System.Now();
            task.delay(0, () => dispatch({ type: "look" }));
        }
        const known = info();
        const changing = state.change.status === "changing";
        const rows = [
            ui.settingsRow(
                { id: "pairing", title: I18n.T("pair.title"), description: I18n.T("pair.description") },
                ui.button({
                    key: "settings-pair-device",
                    text: I18n.T("pair.open"),
                    variant: "neutral",
                    disabled: state.remote.status === "elsewhere",
                    onPress: () => {
                        dispatch({ type: "dialog.opened" });
                    },
                })
            ),
            ui.settingsRow(
                { id: "settings-remote-access", title: I18n.T("remote.title"), description: I18n.T("remote.description") },
                ui.switch({
                    key: "remote-access-switch",
                    label: I18n.T("remote.title"),
                    checked:
                        changing && state.change.enabled !== undefined
                            ? state.change.enabled
                            : known != null && known.enabled === true,
                    disabled: !known || changing,
                    onChange: (event) => {
                        dispatch({ type: "toggled", enabled: event.checked === true });
                    },
                })
            ),
        ];
        const app = live.State() === "active" ? live.Get() : null;
        if (app) {
            rows.push(
                ui.settingsRow(
                    {
                        id: "settings-keep-screen-active",
                        title: I18n.T("screenActive.title"),
                        description: I18n.T("screenActive.description"),
                    },
                    ui.switch({
                        key: "keep-screen-active-switch",
                        label: I18n.T("screenActive.title"),
                        checked: app.screenActive === true,
                        onChange: (event) => {
                            setScreen(event.checked === true);
                        },
                    })
                )
            );
        }
        const section = [ui.settingsList({ key: "pairing-list" }, rows)];
        section.push(...problem(known, false));
        if (state.change.status === "failed") {
            section.push(ui.text(I18n.T("remote.error"), ALERT));
        }
        if (state.remote.status === "failed") {
            section.push(ui.text(I18n.T("pair.unavailable"), ALERT));
        } else if (state.remote.status === "elsewhere") {
            section.push(ui.text(I18n.T("pair.elsewhere"), NOTE));
        }
        if (screenFailed) {
            section.push(ui.text(I18n.T("screenActive.error"), ALERT));
        }
        if (known && known.devices.length > 0) {
            section.push(
                ui.text(I18n.T("devices.title"), { size: 13, weight: "medium", lineHeight: 20, color: "text-chrome" }),
                ui.settingsList(
                    { key: "pairing-devices" },
                    known.devices.map((device) =>
                        ui.settingsRow(
                            {
                                key: device.id,
                                id: `pairing-device-${device.id}`,
                                title: device.name,
                                description: I18n.T("devices.seen", {
                                    paired: I18n.Date(device.created, "monthDay"),
                                    seen: I18n.Date(device.seen, "monthDayTime"),
                                }),
                            },
                            ui.button({
                                key: `pairing-remove-${device.id}`,
                                text: I18n.T("devices.remove"),
                                variant: "ghost",
                                disabled: changing,
                                onPress: () => {
                                    dispatch({ type: "revoked", id: device.id });
                                },
                            })
                        )
                    )
                )
            );
        }
        return ui.col({ key: "pairing-section", w: "full", gap: 16 }, section);
    }

    // The code's frame, which also holds the setup's progress and its failure, so the dialog keeps
    // its size: the content width, square.
    function frame(props, children) {
        const p = {
            key: "pairing-qr-frame",
            w: "full",
            h: 368,
            radius: 6,
            fill: "surface-1",
            pad: 24,
            gap: 8,
            center: true,
            ...props,
        };
        return ui.col(p, children);
    }

    function close() {
        Dialog.Close();
        dispatch({ type: "dialog.closed" });
    }

    function retryButton(text) {
        return ui.button({
            key: "pairing-retry",
            text,
            variant: "neutral",
            onPress: () => {
                dispatch({ type: "retry" });
            },
        });
    }

    function dialogContent() {
        const d = state.dialog;
        const known = info();
        if (d.status === "code") {
            // Scanners expect dark modules on a light quiet zone, so the code keeps black on white
            // in every theme.
            const qr = Qr.Encode(d.url);
            const copyView = copy.view(copyState, d.url);
            const body = [
                frame({ fill: "bg-base", role: "img", label: I18n.T("qr") }, [
                    ui.box({ w: 320, h: 320, fill: ui.hex("#ffffff"), center: true }, [
                        ui.icon(qr.icon, { size: 288, color: ui.hex("#000000") }),
                    ]),
                ]),
                ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
                    ui.text(
                        I18n.T("expires", {
                            time: countdown(Math.max(0, Math.ceil((d.expiresAt - System.Now()) / 1000))),
                        }),
                        { size: 12, weight: "regular", lineHeight: 16, tabular: true, color: "text-muted" }
                    ),
                    ui.spacer(),
                    ui.button({
                        key: "pairing-copy-link",
                        text: I18n.T(copyView.label),
                        icon: copyView.icon,
                        variant: "neutral",
                        disabled: copyView.disabled,
                        onPress: () => {
                            dispatchCopy({ type: "copy.requested", url: d.url });
                        },
                    }),
                ]),
                ...problem(known, false),
                ui.text(I18n.T("dialog.warning"), NOTE),
            ];
            if (copyView.error) {
                body.push(ui.text(I18n.T("copy.error"), ALERT));
            }
            return body;
        }
        if (d.status === "paired") {
            return [
                frame({ gap: 12 }, [
                    ui.text(I18n.T("dialog.paired", { name: d.name }), {
                        size: 13,
                        weight: "medium",
                        lineHeight: 20,
                        color: "text-chrome",
                        textAlign: "center",
                        wrap: true,
                        role: "status",
                    }),
                    retryButton(I18n.T("dialog.another")),
                ]),
            ];
        }
        if (d.status === "failed") {
            const blocked = problem(known, true);
            return [
                frame({ gap: 12 }, [
                    ...(blocked.length > 0 ? blocked : [ui.text(I18n.T("error"), ALERT_CENTER)]),
                    retryButton(I18n.T("retry")),
                ]),
            ];
        }
        const progress = [ui.loader({ size: 20 })];
        if (state.change.status === "changing") {
            progress.push(
                ui.text(I18n.T("setup.title"), {
                    size: 13,
                    weight: "medium",
                    lineHeight: 16,
                    color: "text-chrome",
                    textAlign: "center",
                    wrap: true,
                }),
                ui.text(I18n.T("setup.description"), { ...NOTE, textAlign: "center" })
            );
        }
        return [frame({ role: "status" }, progress)];
    }

    function dialogBody() {
        return ui.col({ key: "pairing-dialog", w: "full" }, [
            ui.row({ key: "pairing-dialog-header", w: "full", pad: 16 }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                    ui.text(I18n.T("pair.title"), {
                        size: 15,
                        weight: "medium",
                        lineHeight: 20,
                        tracking: -0.13,
                        color: "text-chrome",
                    }),
                    ui.text(I18n.T("dialog.description"), {
                        size: 13,
                        weight: "regular",
                        lineHeight: 20,
                        tracking: -0.04,
                        color: "text-muted",
                        wrap: true,
                    }),
                ]),
                ui.box(
                    {
                        key: "pairing-dialog-close",
                        role: "button",
                        label: I18n.T("common.close"),
                        w: 20,
                        h: 20,
                        mt: -2,
                        mr: -2,
                        radius: 4,
                        center: true,
                        hover: "surface-hover",
                        onPress: close,
                    },
                    [ui.icon("dialog-close", { size: 16, color: "icon-weak" })]
                ),
            ]),
            ui.col({ key: "pairing-dialog-body", w: "full", gap: 16, px: 16, pb: 16 }, dialogContent()),
        ]);
    }

    function version() {
        return `${live.Generation()}|${rev.Version()}`;
    }

    ctx.AddSettingsPage({
        id: "pairing",
        icon: "pair",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            { id: "pairing", title: I18n.T("title"), keywords: "pair device qr phone remote" },
            {
                id: "settings-remote-access",
                title: I18n.T("remote.title"),
                description: I18n.T("remote.description"),
                keywords: "phone wifi lan network firewall",
            },
            {
                id: "settings-keep-screen-active",
                title: I18n.T("screenActive.title"),
                description: I18n.T("screenActive.description"),
                keywords: "display sleep awake local",
            },
        ],
        render: (v) => v.Memo("page", version(), page),
    });

    ctx.AddDialog({
        id: "pair",
        title: I18n.T("pair.title"),
        size: "normal",
        render: (v) => v.Memo("dialog", version(), dialogBody),
        onDismiss: () => {
            dispatch({ type: "dialog.closed" });
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.title"),
        group: I18n.T("command.category.server"),
        run: () => {
            Layout.OpenSettings("pairing");
        },
    });

    ctx.Disposing.Connect(() => {
        cancel(clockTask);
        clockTask = null;
        cancel(copyTimer);
        copyTimer = null;
    });
});
