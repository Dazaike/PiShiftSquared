// PiShift: everything the agents have running, from the bridge's `/api/processes`, in a side panel
// tab: a card per chat with its processes and background services, each with its memory and a Stop
// button, and omp's daemon at the bottom, which is shared with the terminal and left alone. The tab
// reads again every few seconds while it is shown.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const PANEL = "main";
const EVERY = 3;
const GIB = 1024 * 1024 * 1024;

const NOTE = Object.freeze({ size: 13, color: "text-weak", wrap: true, w: "full" });
const FAINT = Object.freeze({ size: 12, color: "text-faint" });
const MEMORY = Object.freeze({ size: 12, color: "text-weak", tabular: true, noWrap: true, shrink: false });
const CARD = Object.freeze({ w: "full", radius: 8, border: "border-weak", clip: true });

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Toast = ctx.GetService("Toast");
    const changed = ctx.CreateSignal();

    let data = null;
    let error = null;
    let watching = false;
    // Processes and services asked to stop, so their button can't be pressed twice.
    const stopping = {};
    let seen = "";
    let version = 0;

    function redraw() {
        const now = JSON.stringify([data, error, stopping]);
        if (now === seen) return;
        seen = now;
        version++;
        changed.Fire();
    }

    async function refresh() {
        try {
            const res = await Server.RequestAsync("GET", "/api/processes", null, { timeout: 15 });
            if (!res.ok) throw new Error(`The server answered ${res.status}`);
            data = res.json.data;
            error = null;
        } catch (e) {
            error = String((e && e.message) || e);
        }
        redraw();
    }

    async function watch() {
        if (watching) return;
        watching = true;
        do {
            await refresh();
            task.wait(EVERY);
        } while (Layout.PanelState(PANEL) === "visible");
        watching = false;
    }

    async function stop(key, target) {
        if (stopping[key]) return;
        stopping[key] = true;
        redraw();
        try {
            const res = await Server.RequestAsync("POST", "/api/processes/stop", target, { timeout: 30 });
            if (!res.ok) throw new Error(`The server answered ${res.status}`);
        } catch (e) {
            Toast.Show({ title: "Couldn't stop the process", description: String((e && e.message) || e), variant: "error" });
        }
        await refresh();
        delete stopping[key];
        redraw();
    }

    // Nothing for a process whose memory can't be read, such as an administrator's.
    const size = (bytes) => (!bytes ? "" : bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1048576))} MB`);
    const total = (processes) => processes.reduce((sum, p) => sum + p.memory, 0);

    // The arguments, without the program itself or the folders of the files they name.
    function short(command) {
        const args = command.replace(/^(?:"[^"]*"|\S+)\s*/, "");
        return (args || command).replace(/[A-Za-z]:[\\/](?:[^\\/"\s]+[\\/])+/g, "");
    }

    const divider = (key) => ui.box({ key, w: "full", h: 1, fill: "border-weak", shrink: false });

    function processRow(view, process, stoppable) {
        const key = process.unit ? `unit:${process.unit}` : `pid:${process.pid}`;
        const words = stopping[key] ? "Stopping" : "Stop";
        const command = short(process.command);
        return ui.row({ key, w: "full", minH: 44, pl: 12, pr: 8, py: 6, gap: 12, align: "center" }, [
            ui.col({ key: "words", grow: 1, shrink: true, minW: 0, gap: 3, help: process.command || undefined }, [
                ui.text(process.name, { key: "name", size: 13, color: "text-chrome", truncate: true }),
                command ? ui.text(command, { ...FAINT, key: "command", mono: true, truncate: true }) : null,
            ].filter(Boolean)),
            ui.text(size(process.memory), { ...MEMORY, key: "memory" }),
            stoppable &&
                ui.row(
                    {
                        key: "stop",
                        role: "button",
                        label: `${words} ${process.name}`,
                        h: 24,
                        px: 8,
                        center: true,
                        radius: 4,
                        shrink: false,
                        hover: "surface-hover",
                        onPress: view.Handler(() => stop(key, process.unit ? { unit: process.unit } : { pid: process.pid })),
                    },
                    [ui.text(words, { size: 13, color: "text-weak", noWrap: true })]
                ),
        ].filter(Boolean));
    }

    function section(view, key, title, processes, stoppable, note) {
        const rows = [];
        for (const process of processes) {
            rows.push(divider(`line-${rows.length}`), processRow(view, process, stoppable));
        }
        return ui.col({ ...CARD, key }, [
            ui.col({ key: "top", w: "full", px: 12, py: 10, gap: 4, fill: "surface-1" }, [
                ui.row({ key: "title", w: "full", align: "center", gap: 12 }, [
                    ui.text(title, { key: "name", size: 13, weight: "medium", color: "text-strong", truncate: true, grow: 1, shrink: true, minW: 0 }),
                    ui.text(size(total(processes)), { ...MEMORY, key: "memory" }),
                ]),
                note ? ui.text(note, { ...FAINT, key: "note", wrap: true, w: "full" }) : null,
            ].filter(Boolean)),
            ...rows,
        ]);
    }

    function body(view) {
        const children = [];
        if (error) children.push(ui.text(error, NOTE, { key: "error" }));
        if (!data) {
            if (!error) children.push(ui.text("Loading...", NOTE, { key: "loading" }));
        } else {
            const own = data.chats.flatMap((chat) => chat.processes);
            const count = own.length + data.shared.length;
            children.push(
                ui.row({ key: "total", w: "full", align: "center", gap: 12, px: 4 }, [
                    ui.text(`${count} ${count === 1 ? "process" : "processes"}`, { ...FAINT, key: "count", grow: 1 }),
                    ui.text(size(total(own) + total(data.shared)), { key: "memory", size: 13, weight: "medium", color: "text-strong", tabular: true, noWrap: true }),
                ])
            );
            if (data.chats.length === 0) {
                children.push(ui.text("Nothing is running for any chat. What the agents start shows up here.", NOTE, { key: "empty" }));
            }
            for (const chat of data.chats) {
                children.push(section(view, `chat-${chat.sessionID}`, chat.title, chat.processes, true));
            }
            if (data.shared.length) {
                children.push(
                    section(view, "shared", "Shared with the terminal", data.shared, false, "omp's daemon and its model workers. PiShift² never stops them.")
                );
            }
        }
        return ui.col({ key: "processes", w: "full", grow: 1, minH: 0, scrollY: true, px: 12, py: 12, gap: 12 }, children);
    }

    ctx.AddPanel({
        id: PANEL,
        title: "Processes",
        description: "What the agents have running",
        icon: "processes",
        order: 52,
        render: (view) => {
            // Outside the memo: coming back to the tab must start reading again.
            if (!watching) task.defer(watch);
            return view.Memo("processes", `${version}`, () => body(view));
        },
    });
});
