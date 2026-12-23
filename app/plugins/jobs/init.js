// PiShift: the session's agent hub, from the bridge's `/api/session/:id/agents`, in two side panel
// tabs offered in the + menu. Agents lists its subagents, running or finished; each opens as a chat
// of its own. Jobs lists its background jobs and commands; each opens to its command and live
// output. A shown tab reads again every second. While anything runs, the session header counts it
// and opens the tab.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const PANEL = "main";
const JOBS = "jobs";
const EVERY = 1;
const COUNT_EVERY = 2;

const HEADING = Object.freeze({ size: 13, color: "text-faint", truncate: true });
const BODY = Object.freeze({ size: 13, lineHeight: 19.5, color: "text-weak", wrap: true, selectable: true, w: "full" });
const ROW = Object.freeze({ w: "full", minH: 28, pl: 12, pr: 8, py: 6, gap: 8, align: "center", radius: 6 });

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const changed = ctx.CreateSignal();

    // What the tabs show: a session, and the job opened in it if any.
    let session = null;
    const opened = {};
    let data = null;
    let error = null;
    let watching = false;
    // Jobs and agents asked to stop, so their button can't be pressed twice.
    const stopping = {};
    let seen = "";
    let version = 0;

    async function get(path) {
        const res = await Server.RequestAsync("GET", path, null, { timeout: 10 });
        if (!res.ok) throw new Error(`The server answered ${res.status}`);
        return res.json.data;
    }

    async function read() {
        const id = session;
        if (!id) return;
        try {
            const list = await get(`/api/session/${encodeURIComponent(id)}/agents`);
            if (id !== session) return;
            data = list;
            error = null;
        } catch (e) {
            error = String((e && e.message) || e);
        }
    }

    // Elapsed times move each second, so something running redraws even when nothing else changed.
    function redraw() {
        const running = data && (data.agents.some((a) => a.status === "running") || data.jobs.some((j) => j.status === "running"));
        const now = JSON.stringify([session, opened[session], data, error, stopping, running ? Math.floor(Date.now() / 1000) : 0]);
        if (now === seen) return;
        seen = now;
        version++;
        changed.Fire();
    }

    async function refresh() {
        await read();
        redraw();
    }

    const shown = () => Layout.PanelState(PANEL) === "visible" || Layout.PanelState(JOBS) === "visible";

    async function watch() {
        if (watching) return;
        watching = true;
        do {
            await refresh();
            task.wait(EVERY);
        } while (shown());
        watching = false;
    }

    function show(job) {
        opened[session] = job;
        redraw();
        task.defer(refresh);
    }

    async function stop(id) {
        if (stopping[id]) return;
        stopping[id] = true;
        redraw();
        try {
            const res = await Server.RequestAsync("POST", "/api/jobs/cancel", { sessionID: session, id }, { timeout: 30 });
            if (!res.ok) throw new Error(`The server answered ${res.status}`);
        } catch (e) {
            Toast.Show({ title: "Couldn't stop the job", description: String((e && e.message) || e), variant: "error" });
        }
        delete stopping[id];
        await refresh();
    }

    function span(ms) {
        const s = Math.max(0, Math.floor(ms / 1000));
        if (s < 60) return `${s}s`;
        if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
        return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    }

    const joined = (parts) => parts.filter(Boolean).join("  ·  ");
    const dot = (status) =>
        ui.box({
            key: "dot",
            w: 6,
            h: 6,
            radius: 3,
            shrink: false,
            fill: status === "running" ? "text-interactive" : status === "failed" || status === "aborted" ? "status-danger" : "icon-weak",
        });

    function button(view, key, words, onPress) {
        return ui.row(
            { key, role: "button", label: words, h: 24, px: 8, center: true, radius: 4, shrink: false, hover: "surface-hover", onPress: view.Handler(onPress) },
            [ui.text(words, { size: 13, color: "text-weak", noWrap: true })]
        );
    }

    const stopButton = (view, id) => button(view, "stop", stopping[id] ? "Stopping" : "Stop", () => stop(id));

    function lines(title, sub, tag) {
        const name = ui.text(title, { size: 13, color: "text-chrome", truncate: true });
        return ui.col({ key: "words", grow: 1, shrink: true, minW: 0, gap: 3 }, [
            tag ? ui.row({ key: "name", gap: 6, align: "center", minW: 0 }, [name, ui.text(tag, { size: 11, color: "text-interactive", noWrap: true })]) : name,
            ui.text(sub, { size: 12, color: "text-faint", truncate: true }),
        ]);
    }

    function agentRow(view, agent) {
        const running = agent.status === "running";
        const n = agent.tokens;
        const tokens = n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : n;
        // "auto" means omp picked the level for this agent's task.
        const thinking = agent.thinking && (agent.auto ? `${agent.thinking} (auto)` : agent.thinking);
        const meta = joined([agent.status, agent.model && agent.model.replace(/^claude-/, ""), thinking, n && `${tokens} tok`]);
        return ui.row({ key: `agent-${agent.name}`, w: "full", align: "center", gap: 2 }, [
            ui.row(
                { ...ROW, key: "open", grow: 1, shrink: true, minW: 0, role: "button", label: agent.name, hover: "surface-hover", onPress: view.Handler(() => Tabs.Open({ sessionId: agent.sessionID })) },
                [dot(agent.status), lines(agent.name, meta, agent.type)]
            ),
            running && stopButton(view, agent.name),
        ].filter(Boolean));
    }

    function jobRow(view, job) {
        const running = job.status === "running";
        const title = job.intent || job.command || job.label;
        return ui.row({ key: `job-${job.id}`, w: "full", align: "center", gap: 2 }, [
            ui.row(
                { ...ROW, key: "open", grow: 1, shrink: true, minW: 0, role: "button", label: title, hover: "surface-hover", onPress: view.Handler(() => show(job.id)) },
                [dot(job.status), lines(title, joined([running ? span(Date.now() - job.startTime) : job.status, lastLine(job.output) || job.command]))]
            ),
            // The turn still waits on a foreground command; the composer's Stop ends it.
            running && !job.foreground && stopButton(view, job.id),
        ].filter(Boolean));
    }

    const lastLine = (output) => output && output.trimEnd().split("\n").pop();

    function jobView(view, id) {
        const job = data.jobs.find((j) => j.id === id);
        const running = job && job.status === "running";
        const back = ui.row({ key: "top", w: "full", align: "center", gap: 4 }, [
            button(view, "back", "Back", () => show(undefined)),
            ui.box({ key: "space", grow: 1 }),
            running && !job.foreground && stopButton(view, id),
        ].filter(Boolean));
        if (!job) return [back, quiet("This command is no longer listed; its output is in the chat.")];
        const code = (key, words) => block(key, words, { mono: true, size: 12, lineHeight: 18 });
        return [
            back,
            ui.row({ key: "name", ...ROW }, [dot(job.status), lines(job.intent || "Shell command", joined([job.status, running && span(Date.now() - job.startTime)]))]),
            heading("command-heading", "Command"),
            code("command", job.command || job.label),
            heading("output-heading", "Output"),
            code("output", job.output ? job.output.trimEnd() : "No output yet."),
        ];
    }

    const heading = (key, words) => ui.row({ key, w: "full", minH: 28, pl: 12, align: "center" }, [ui.text(words, HEADING)]);
    const quiet = (words) => ui.row({ key: "quiet", w: "full", px: 12, py: 6 }, [ui.text(words, BODY)]);
    const block = (key, words, style) => ui.col({ key, w: "full", px: 12, pb: 6 }, [ui.text(words, style ? { ...BODY, ...style } : BODY)]);

    function agentsRows(view) {
        if (data.agents.length === 0) return [quiet("No subagents in this session.")];
        return data.agents.map((a) => agentRow(view, a));
    }

    function jobsRows(view) {
        const id = opened[session];
        if (id) return jobView(view, id);
        if (data.jobs.length === 0) return [quiet("No background jobs in this session.")];
        return data.jobs.map((j) => jobRow(view, j));
    }

    function panel(view, key, rows) {
        let children;
        if (error) children = [quiet(error)];
        else if (!data) children = [quiet("Loading...")];
        else children = rows(view);
        return ui.col({ key, w: "full", grow: 1, minH: 0, scrollY: true }, [
            ui.col({ key: "rows", w: "full", gap: 2, px: 8, py: 8 }, children),
        ]);
    }

    function render(view, props, memo, key, rows) {
        if (session !== props.sessionId) {
            session = props.sessionId;
            data = error = null;
            task.defer(refresh);
        }
        // Outside the memo: coming back to the tab must start reading again.
        if (!watching) task.defer(watch);
        return view.Memo(memo, `${session}:${version}`, () => panel(view, key(), rows));
    }

    // Each session's running subagents and jobs, for the header's counts.
    let counts = {};

    async function count_running() {
        for (;;) {
            let next = {};
            try {
                next = await get("/api/running");
            } catch (e) {
                // No answer, or a server without the route: nothing to count.
            }
            if (JSON.stringify(next) !== JSON.stringify(counts)) {
                counts = next;
                changed.Fire();
            }
            task.wait(COUNT_EVERY);
        }
    }

    task.defer(count_running);

    function counter(view, sessionId, panelId, count, words) {
        return ui.row(
            {
                key: panelId,
                role: "button",
                label: `${count} ${words} running`,
                help: `${count} ${words} running`,
                h: 28,
                px: 8,
                gap: 6,
                align: "center",
                radius: 6,
                shrink: false,
                hover: "surface-hover",
                onPress: view.Handler(() => Layout.OpenPanel(panelId, { sessionId })),
            },
            [
                ui.icon(panelId === PANEL ? "agents" : "jobs", { size: 14, color: "text-interactive" }),
                ui.text(`${count}`, { size: 13, color: "text-weak", tabular: true, noWrap: true }),
            ]
        );
    }

    ctx.AddSlot({
        id: "count",
        at: "session.header",
        // Before the context ring.
        order: 5,
        render: (view, props) => {
            const running = counts[props.sessionId];
            if (!running || (!running.agents && !running.jobs)) return null;
            return ui.row({ key: "running-counts", gap: 2, align: "center", shrink: false }, [
                running.agents > 0 && counter(view, props.sessionId, PANEL, running.agents, "subagents"),
                running.jobs > 0 && counter(view, props.sessionId, JOBS, running.jobs, "jobs"),
            ].filter(Boolean));
        },
    });

    ctx.AddPanel({
        id: PANEL,
        title: "Agents",
        description: "Subagents",
        icon: "agents",
        order: 50,
        render: (view, props) => render(view, props, "agents-panel", () => "agents", agentsRows),
    });

    ctx.AddPanel({
        id: JOBS,
        title: "Jobs",
        description: "Background jobs and commands",
        icon: "jobs",
        order: 51,
        render: (view, props) => render(view, props, "jobs-panel", () => (opened[session] ? `job-${opened[session]}` : "jobs"), jobsRows),
    });
});
