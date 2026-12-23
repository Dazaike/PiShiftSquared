// PiShift: its "Usage & quotas" side panel tab, from the bridge's `/api/usage`: each provider
// account with a card per quota window. A shown tab reads again every minute; Refresh asks omp.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const PANEL = "main";
const EVERY = 60;
const NOTE = Object.freeze({ size: 13, color: "text-weak", wrap: true, w: "full" });
const FAINT = Object.freeze({ size: 12, color: "text-faint", noWrap: true });
const TIERS = { low: "status-success", med: "status-warning", high: "status-danger" };

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const App = ctx.GetService("App");
    const changed = ctx.CreateSignal();

    let data = null;
    let error = null;
    let busy = false;
    let watching = false;
    let version = 0;

    function redraw() {
        version++;
        changed.Fire();
    }

    async function read(force) {
        if (busy) return;
        busy = true;
        redraw();
        try {
            const res = force
                ? await Server.RequestAsync("POST", "/api/usage/refresh", {}, { timeout: 60 })
                : await Server.RequestAsync("GET", "/api/usage", null, { timeout: 60 });
            if (!res.ok) throw new Error(`The server answered ${res.status}`);
            data = res.json.data;
            error = data.error || null;
        } catch (e) {
            error = String((e && e.message) || e);
        }
        busy = false;
        redraw();
    }

    async function watch() {
        if (watching) return;
        watching = true;
        do {
            await read(false);
            task.wait(EVERY);
        } while (Layout.PanelState(PANEL) === "visible");
        watching = false;
    }

    function card(limit, key) {
        const color = TIERS[limit.tier];
        return ui.col({ key, w: 0, grow: 1, minW: 0, gap: 5, px: 10, py: 8, radius: 10, border: "border-weak", borderWidth: 1, help: limit.title }, [
            ui.text(`${limit.remaining}%`, { size: 15, weight: "medium", color, tabular: true, noWrap: true }),
            ui.text(limit.label, { size: 12, color: "text-chrome", truncate: true }),
            ui.row({ key: "track", w: "full", h: 4, radius: 2, fill: "border-weak" }, [
                ui.box({ key: "used", w: `${Math.min(100, Math.max(2, limit.fillPercent))}%`, h: 4, radius: 2, fill: color }),
            ]),
            ui.text(`${limit.usedPercent}% used`, FAINT),
            limit.resetsIn ? ui.text(`resets in ${limit.resetsIn}`, { ...FAINT, truncate: true }) : ui.text(" ", FAINT),
        ]);
    }

    function section(account) {
        const rows = [];
        for (let at = 0; at < account.limits.length; at += 2) {
            const pair = account.limits.slice(at, at + 2).map((limit) => card(limit, limit.title));
            // A lone last card keeps a card's width.
            if (pair.length === 1) pair.push(ui.box({ key: "space", w: 0, grow: 1 }));
            rows.push(ui.row({ key: `cards-${at}`, w: "full", gap: 8 }, pair));
        }
        return ui.col({ key: account.key, w: "full", gap: 8 }, [
            ui.row(
                { key: "name", w: "full", gap: 6, align: "center" },
                [
                    account.icon && ui.image({ src: account.icon, w: 14, h: 14, radius: 3, fit: "contain", shrink: false }),
                    ui.text(account.providerName, { size: 13, weight: "medium", color: "text-chrome", noWrap: true }),
                    ui.box({ key: "space", grow: 1 }),
                    account.account && ui.text(account.account, { ...FAINT, truncate: true, shrink: true, minW: 0 }),
                ].filter(Boolean)
            ),
            ...(rows.length ? rows : [ui.text("No rate limit on this account.", NOTE)]),
        ]);
    }

    function body(view) {
        const children = [
            ui.row({ key: "top", w: "full", align: "center", gap: 8 }, [
                ui.text("Provider quotas", { size: 13, color: "text-faint", noWrap: true }),
                ui.box({ key: "space", grow: 1 }),
                ui.row(
                    { key: "refresh", role: "button", label: "Refresh quotas", h: 24, px: 8, center: true, radius: 4, hover: "surface-hover", onPress: view.Handler(() => read(true)) },
                    [ui.text(busy ? "Refreshing" : "Refresh", { size: 13, color: "text-weak", noWrap: true })]
                ),
            ]),
        ];
        if (error) children.push(ui.text(error, NOTE, { key: "error" }));
        if (!data) {
            if (!error) children.push(ui.text("Loading...", NOTE, { key: "loading" }));
        } else if (data.sections.length === 0) {
            if (!error) children.push(ui.text("omp reported no usage quotas.", NOTE, { key: "empty" }));
        } else {
            for (const account of data.sections) children.push(section(account));
        }
        return ui.col({ key: "quota", w: "full", grow: 1, minH: 0, scrollY: true }, [ui.col({ key: "body", w: "full", gap: 16, px: 16, py: 12 }, children)]);
    }

    ctx.AddPanel({
        id: PANEL,
        title: "Usage",
        description: "Provider quotas",
        icon: "quota",
        order: 52,
        render: (view) => {
            // Outside the memo: coming back to the tab must start reading again.
            if (!watching) task.defer(watch);
            return view.Memo("quota", `${version}`, () => body(view));
        },
    });

    ctx.AddCommand({
        id: "quota",
        title: "Usage & quotas",
        description: "Open the provider quotas tab",
        slash: { name: "quota" },
        run: () => {
            const route = App.Route();
            if (route.kind === "session") Layout.OpenPanel(PANEL, { sessionId: route.sessionId });
        },
    });
});
