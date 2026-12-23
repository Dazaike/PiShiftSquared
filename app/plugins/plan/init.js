// PiShift: a plan file in a side panel tab, from the bridge's `/api/session/:id/plan/:name`, one
// tab per file. A plan up for approval opens its tab; its attachment in the chat opens it again.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const NOTE = Object.freeze({ size: 13, color: "text-weak", wrap: true, w: "full" });

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();
    // Each plan read so far, by `${session}\n${file name}`.
    const plans = {};
    let version = 0;

    function redraw() {
        version++;
        changed.Fire();
    }

    async function read(session, name) {
        const key = `${session}\n${name}`;
        const plan = plans[key] || (plans[key] = { text: null, error: null, request: 0 });
        const request = ++plan.request;
        let text = plan.text;
        let error = null;
        try {
            const res = await Server.RequestAsync("GET", `/api/session/${encodeURIComponent(session)}/plan/${encodeURIComponent(name)}`, null, { timeout: 10 });
            if (!res.ok) throw new Error(`The server answered ${res.status}`);
            text = res.json.data.text;
        } catch (e) {
            error = String((e && e.message) || e);
        }
        if (request !== plan.request) return;
        plan.text = text;
        plan.error = error;
        redraw();
    }

    // A refined plan comes back under the same file name, so a new form always reads again.
    Server.OnEvent("form.created").Connect((event) => {
        const form = event.data && event.data.form;
        const name = form && form.metadata && form.metadata.plan;
        if (!name) return;
        task.spawn(read, form.sessionID, name);
        Layout.OpenPanel("main", { sessionId: form.sessionID, instance: name });
    });

    function body(view, session, name, plan) {
        const children = [];
        if (plan && plan.error) {
            children.push(
                ui.text(plan.error, NOTE, { key: "error" }),
                ui.row({ key: "actions" }, [
                    ui.button({
                        key: "retry",
                        text: "Retry",
                        variant: "outline",
                        size: "small",
                        onPress: view.Handler(() => {
                            plan.error = null;
                            redraw();
                            task.spawn(read, session, name);
                        }),
                    }),
                ])
            );
        }
        if (plan && plan.text !== null) {
            children.push(ui.markdown({ key: "text", source: plan.text, w: "full" }));
        } else if (!plan || !plan.error) {
            children.push(ui.text("Loading...", NOTE, { key: "loading" }));
        }
        return ui.col({ key: `plan-${name}`, w: "full", grow: 1, minH: 0, scrollY: true, px: 16, py: 12, gap: 12 }, children);
    }

    ctx.AddPanel({
        id: "main",
        title: "Plan",
        icon: "file-document",
        launcher: false,
        list: (session, open) => open.map((name) => ({ instance: name, title: name })),
        render: (view, props) => {
            const name = props.instance;
            if (!name) return null;
            const session = props.sessionId;
            const key = `${session}\n${name}`;
            if (!plans[key]) {
                plans[key] = { text: null, error: null, request: 0 };
                task.defer(read, session, name);
            }
            return view.Memo(`plan-${name}`, `${session}:${version}`, () => body(view, session, name, plans[key]));
        },
    });
});
