// PiShift: the chat as omp's terminal draws it, live while a turn streams, in a side panel tab titled
// Terminal. The bridge's `/api/session/:id/terminal` has the chat's omp paint it at this pane's width
// and returns the parts that changed; `ui.ansi` draws each on a terminal grid. Read only.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const PANEL = "main";
// Seconds between two reads while the screen keeps changing.
const EVERY = 0.25;
// `ui.ansi`'s own background, around the grid too.
const BACKGROUND = "#191515";
const EVENTS = ["session.terminal.updated", "session.execution."];

const NOTE = Object.freeze({ mono: true, size: 12, color: "#8b8b8b", wrap: true, w: "full" });

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();
    // Each session this tab has shown. `cols`: what the pane fits, 0 until it is measured.
    // `stale`: something happened since the last read.
    const sessions = {};
    let version = 0;

    const shown = (id) => Layout.PanelState(PANEL, id) === "visible";

    function redraw() {
        version++;
        changed.Fire();
    }

    async function read(id) {
        const log = sessions[id];
        const cols = log.cols;
        let data = null;
        let error = null;
        try {
            const res = await Server.RequestAsync("GET", `/api/session/${encodeURIComponent(id)}/terminal?cols=${cols}&since=${log.since}`, null, { timeout: 30 });
            if (!res.ok) throw new Error((res.json && res.json.message) || `The server answered ${res.status}`);
            data = res.json.data;
        } catch (e) {
            error = String((e && e.message) || e);
        }
        // Resized while reading: the next read asks anew.
        if (log.cols !== cols) return;
        if (data && data.version !== log.since) {
            const parts = {};
            for (const part of data.parts) parts[part.id] = { text: part.text, version: data.version };
            const kept = {};
            for (const key of data.order) kept[key] = parts[key] || log.parts[key];
            log.parts = kept;
            log.order = data.order;
            log.since = data.version;
        } else if (error === log.error) return;
        log.error = error;
        redraw();
    }

    async function follow(id) {
        const log = sessions[id];
        if (log.following) return;
        log.following = true;
        do {
            log.stale = false;
            await read(id);
            task.wait(EVERY);
        } while (log.stale && shown(id));
        log.following = false;
    }

    // A tab out of sight only notes that it is behind; showing it reads.
    function touched(event) {
        const id = event.data && event.data.sessionID;
        const log = sessions[id];
        if (!log) return;
        log.stale = true;
        if (log.cols && !log.following && shown(id)) task.spawn(follow, id);
    }

    for (const prefix of EVENTS) Server.OnEvent(prefix).Connect(touched);

    // The pane fits another width: the whole screen is drawn anew at it.
    function fit(id, cols) {
        const log = sessions[id];
        if (log.cols === cols) return;
        log.cols = cols;
        log.since = 0;
        log.order = [];
        log.parts = {};
        log.stale = true;
        redraw();
        if (!log.following) task.spawn(follow, id);
    }

    function body(id, log) {
        // Takes no room: it only says how many columns the pane fits.
        const probe = { key: "probe", w: "full", content: "", onCols: (e) => fit(id, e.cols) };
        if (log.cols) probe.cols = log.cols;
        const children = [ui.ansi(probe)];
        if (log.error) children.push(ui.text(log.error, NOTE, { key: "error" }));
        else if (log.order.length === 0) children.push(ui.text("Starting omp...", NOTE, { key: "loading" }));
        const rows = ui.virtualList({
            key: "parts",
            w: "full",
            scrollY: false,
            count: log.order.length,
            version: log.cols,
            rowVersions: log.order.map((key) => `${key}@${log.parts[key].version}`),
            rowKey: (i) => log.order[i],
            estimatedRowHeight: 320,
            renderRow: (i) => ui.ansi({ w: "full", cols: log.cols, content: log.parts[log.order[i]].text }),
        });
        children.push(ui.col({ key: "screen", w: "full", grow: 1, minH: 0, scrollY: true, stickBottom: true }, [rows]));
        return ui.col({ key: "terminal", w: "full", grow: 1, minH: 0, fill: BACKGROUND, px: 10, py: 6 }, children);
    }

    ctx.AddPanel({
        id: PANEL,
        title: "Terminal",
        description: "The chat as omp's terminal shows it",
        icon: "shelllog",
        order: 49,
        render: (view, props) => {
            const id = props.sessionId;
            const log = sessions[id] || (sessions[id] = { cols: 0, since: 0, order: [], parts: {}, error: null, stale: true, following: false });
            // Outside the memo: coming back to the tab must read what it missed.
            if (log.cols && log.stale && !log.following) task.defer(follow, id);
            return view.Memo("terminal", `${id}:${version}`, () => body(id, log));
        },
    });
});
