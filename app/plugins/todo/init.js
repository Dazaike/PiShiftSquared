// PiShift: omp's to-do list for the session on screen, at the sidebar's foot above Usage, from the
// bridge's `/api/session/:id/todo`. It is read on switching sessions and when the session's tools or
// runs end; nothing polls. The header folds it.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const EVENTS = ["session.tool.success", "session.execution.", "session.revert."];

module.exports = plugin.defineWindow((ctx) => {
    const App = ctx.GetService("App");
    const Server = ctx.GetService("Server");
    const collapsed = ctx.GetService("Store").Value("collapsed", false);
    const changed = ctx.CreateSignal();

    // The session on screen and its list's phases.
    let session = null;
    let phases = [];
    let reading = false;
    let stale = false;

    async function read() {
        if (reading) {
            stale = true;
            return;
        }
        reading = true;
        do {
            stale = false;
            const id = session;
            if (!id) break;
            let next = [];
            try {
                const res = await Server.RequestAsync("GET", `/api/session/${encodeURIComponent(id)}/todo`, null, { timeout: 10 });
                if (res.ok) next = res.json.data;
            } catch (e) {
                // No answer, or a server without the route: no list to show.
            }
            if (id !== session) stale = true;
            else if (JSON.stringify(next) !== JSON.stringify(phases)) {
                phases = next;
                changed.Fire();
            }
        } while (stale);
        reading = false;
    }

    function open(route) {
        const id = route.kind === "session" ? route.sessionId : null;
        if (id === session) return false;
        session = id;
        phases = [];
        task.defer(read);
        return true;
    }

    App.RouteChanged.Connect((route) => {
        if (open(route)) changed.Fire();
    });
    for (const prefix of EVENTS) {
        Server.OnEvent(prefix).Connect((event) => {
            if (event.data.sessionID === session) task.defer(read);
        });
    }

    function mark(status) {
        const box = { key: "mark", w: 12, h: 12, radius: 3, shrink: false, center: true };
        if (status === "completed") return ui.box(box, [ui.icon("check-small", { size: 14, color: "text-faint" })]);
        if (status === "in_progress") return ui.box(box, [ui.box({ w: 8, h: 8, radius: 4, fill: "text-interactive" })]);
        if (status === "abandoned") return ui.box(box, [ui.box({ w: 8, h: 1, fill: "icon-weak" })]);
        return ui.box({ ...box, border: "icon-weak", borderWidth: 1 });
    }

    function row(item, key) {
        const color = item.status === "in_progress" ? "text-chrome" : item.status === "pending" ? "text-weak" : "text-faint";
        return ui.row(
            {
                key,
                w: "full",
                h: 24,
                px: 8,
                gap: 8,
                align: "center",
                radius: 6,
                shrink: false,
                help: item.content,
                label: `${item.status.replace("_", " ")}: ${item.content}`,
                hover: "surface-hover",
                fill: item.status === "in_progress" ? "surface-hover" : undefined,
            },
            [
                mark(item.status),
                ui.rich([{ text: item.content, strike: item.status === "abandoned" }], { size: 13, color, truncate: true, grow: 1, shrink: true, minW: 0 }),
            ]
        );
    }

    function section(view) {
        const tasks = phases.flatMap((phase) => phase.tasks);
        if (tasks.length === 0) return null;
        const folded = collapsed.Get();
        const done = tasks.filter((item) => item.status === "completed").length;
        const total = tasks.filter((item) => item.status !== "abandoned").length;
        const header = ui.row(
            {
                key: "header",
                w: "full",
                h: 28,
                px: 8,
                gap: 6,
                align: "center",
                radius: 6,
                role: "button",
                label: folded ? "Show to-do list" : "Hide to-do list",
                hover: "surface-hover",
                onPress: view.Handler(() => {
                    collapsed.Set(!collapsed.Get());
                    changed.Fire();
                }),
            },
            [
                ui.text("To-do", { size: 13, color: "text-faint", noWrap: true }),
                ui.icon(folded ? "chevron-right" : "chevron-down", { size: 12, color: "text-faint" }),
                ui.box({ key: "space", grow: 1 }),
                ui.text(`${done}/${total}`, { size: 11, color: "text-faint", tabular: true, noWrap: true }),
            ]
        );
        const rows = [];
        phases.forEach((phase, at) => {
            if (phases.length > 1) {
                rows.push(
                    ui.row({ key: `phase-${at}`, w: "full", h: 22, px: 8, align: "center", shrink: false }, [
                        ui.text(phase.name, { size: 11, color: "text-faint", truncate: true, help: phase.name }),
                    ])
                );
            }
            phase.tasks.forEach((item, index) => rows.push(row(item, `task-${at}-${index}`)));
        });
        return ui.col({ key: "todo", w: "full" }, [
            header,
            !folded && ui.col({ key: "tasks", w: "full", maxH: 200, scrollY: true }, rows),
        ].filter(Boolean));
    }

    ctx.AddSlot({
        id: "list",
        at: "sidebar.footer",
        // Last of the footers, next to Usage.
        order: 100,
        render: (view) => {
            open(App.Route());
            return section(view);
        },
    });
});
