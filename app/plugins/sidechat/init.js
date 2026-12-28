// PiShift: another chat beside the open one, in a side panel tab. Each tab is one chat (its instance
// id is the session's id); `pick` is the tab that chooses one. The newest messages are read from the
// server again as its events arrive, and the field at the bottom sends to that chat.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const PANEL = "main";
const PICK = "pick";
// The newest messages shown, and the most chats the picker lists.
const LIMIT = 40;
const CHOICES = 40;
// Seconds between two reads while the chat keeps changing.
const EVERY = 0.3;
const EVENTS = ["session.", "permission.", "form."];

const NOTE = Object.freeze({ size: 13, lineHeight: 20, color: "text-muted", wrap: true, w: "full" });
const FAILED = Object.freeze({ size: 13, lineHeight: 20, color: "status-danger", wrap: true, selectable: true, w: "full" });
const PROMPT = Object.freeze({ size: 14, lineHeight: 21, color: "text-chrome", wrap: true, selectable: true, dir: "auto" });
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 20, truncate: true, grow: 1, shrink: true, minW: 0 });
const TOOL_NAME = Object.freeze({ size: 12, weight: "medium", lineHeight: 18, color: "text-muted", noWrap: true });
const TOOL_DETAIL = Object.freeze({ size: 12, lineHeight: 18, color: "text-faint", truncate: true, shrink: true, minW: 0 });
const CHOICE = Object.freeze({ role: "button", w: "full", px: 10, py: 6, radius: 6, hover: "surface-hover", press: "surface-press" });
const TOOLS = Object.freeze({
    read: "Read",
    edit: "Edit",
    patch: "Edit",
    write: "Write",
    shell: "Shell",
    grep: "Search",
    glob: "Find",
    subagent: "Subagent",
    websearch: "Web search",
    question: "Question",
    todo: "Todo",
});

function toolRow(part, key) {
    const input = (part.state && part.state.input) || {};
    const detail = typeof input === "string" ? "" : input.path || input.command || input.description || input.pattern || input.query || "";
    const status = part.state && part.state.status;
    const name = TOOLS[part.name] || part.name;
    return ui.row({ key, w: "full", gap: 8, minW: 0 }, [
        ui.text(status === "error" ? `${name} failed` : status === "completed" ? name : `${name}\u2026`, TOOL_NAME),
        ui.text(String(detail).split("\n")[0], TOOL_DETAIL),
    ]);
}

function message(m) {
    if (m.type === "user") {
        const files = m.files && m.files.length ? [ui.text(`${m.files.length} attached`, NOTE)] : [];
        return ui.row({ key: m.id, w: "full", justify: "end" }, [
            ui.row({ w: "90%", justify: "end" }, [
                ui.col({ shrink: true, px: 12, py: 8, radius: 10, fill: "surface-2", gap: 4 }, [ui.text(m.text, PROMPT), ...files]),
            ]),
        ]);
    }
    if (m.type === "assistant") {
        const parts = [];
        (m.content || []).forEach((part, i) => {
            if (part.type === "text" && part.text) {
                parts.push(ui.markdown({ key: `text-${i}`, source: part.text, w: "full" }));
            } else if (part.type === "tool") {
                parts.push(toolRow(part, `tool-${i}`));
            }
        });
        if (m.error) {
            parts.push(ui.text(m.error.message, FAILED));
        }
        return parts.length ? ui.col({ key: m.id, w: "full", gap: 8 }, parts) : null;
    }
    if (m.type === "shell") {
        return ui.text(`$ ${m.command}`, NOTE, { key: m.id });
    }
    if (m.type === "compaction") {
        return ui.text(m.status === "running" ? "Compacting\u2026" : "Context compacted", NOTE, { key: m.id });
    }
    return null;
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Sessions = ctx.GetService("Sessions");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const changed = ctx.CreateSignal();
    let version = 0;
    // By session id, each chat a tab has shown. `host`: the session whose side region drew it last.
    // `stale`: something happened since the last read.
    const chats = {};

    function redraw() {
        version++;
        changed.Fire();
    }

    const path = (id, tail) => `/api/session/${encodeURIComponent(id)}/${tail}`;

    async function get(url) {
        const res = await Server.RequestAsync("GET", url, null, { timeout: 30 });
        if (!res.ok) {
            throw new Error((res.json && res.json.message) || `The server answered ${res.status}`);
        }
        return res.json.data;
    }

    async function read(id) {
        const chat = chats[id];
        try {
            const newest = await get(path(id, `message?order=desc&limit=${LIMIT}`));
            const session = Sessions.Get(id);
            // Only a turn under way can be waiting on the user.
            chat.waiting = session != null && session.busy && ((await get(path(id, "permission"))).length > 0 || (await get(path(id, "form"))).length > 0);
            chat.messages = newest.reverse();
            chat.error = null;
        } catch (e) {
            chat.error = String((e && e.message) || e);
        }
        redraw();
    }

    async function follow(id) {
        const chat = chats[id];
        if (chat.following) {
            return;
        }
        chat.following = true;
        do {
            chat.stale = false;
            await read(id);
            task.wait(EVERY);
        } while (chat.stale && Layout.PanelState(id, chat.host) === "visible");
        chat.following = false;
    }

    // A tab out of sight only notes that it is behind; showing it reads.
    function touched(event) {
        const id = event.data && (event.data.sessionID || (event.data.form && event.data.form.sessionID));
        const chat = chats[id];
        if (!chat) {
            return;
        }
        chat.stale = true;
        if (!chat.following && Layout.PanelState(id, chat.host) === "visible") {
            task.spawn(follow, id);
        }
    }

    for (const prefix of EVENTS) {
        Server.OnEvent(prefix).Connect(touched);
    }

    function chatOf(id) {
        let chat = chats[id];
        if (!chat) {
            const editor = ctx.CreateEditor("");
            chat = chats[id] = { messages: null, error: null, waiting: false, stale: true, following: false, sending: false, host: id, editor };
            editor.KeyPressed.Connect((key) => {
                if (key === "Enter") {
                    task.spawn(send, id);
                }
            });
        }
        return chat;
    }

    async function send(id) {
        const chat = chats[id];
        const text = chat.editor.Text().trim();
        if (text === "" || chat.sending) {
            return;
        }
        chat.sending = true;
        redraw();
        try {
            const res = await Server.RequestAsync("POST", path(id, "prompt"), { text }, { timeout: 60 });
            if (res.ok) {
                chat.editor.SetText("");
            } else {
                Toast.Error((res.json && res.json.message) || `The server answered ${res.status}`);
            }
        } catch (e) {
            Toast.Error(String((e && e.message) || e));
        }
        chat.sending = false;
        redraw();
    }

    const open = (instance, sessionId) => Layout.OpenPanel(PANEL, { instance, sessionId });

    function picker(host) {
        const list = Sessions.List()
            .filter((s) => !s.parentId && s.id !== host)
            .sort((a, b) => (b.updated || 0) - (a.updated || 0))
            .slice(0, CHOICES);
        const rows = list.map((s) =>
            ui.col(
                CHOICE,
                {
                    key: s.id,
                    label: s.title,
                    onPress: () => {
                        open(s.id, host);
                        Layout.ClosePanel(PANEL, { instance: PICK, sessionId: host });
                    },
                },
                [ui.text(s.title || "Untitled chat", TITLE), ui.text(s.directory, TOOL_DETAIL)],
            ),
        );
        const body = rows.length ? rows : [ui.text("No other chats yet.", NOTE)];
        return ui.col({ key: "pick", w: "full", h: "full", fill: "bg-base" }, [
            ui.text("Open a chat beside this one", NOTE, { px: 14, pt: 12, pb: 4 }),
            ui.col({ key: "choices", w: "full", grow: 1, minH: 0, scrollY: true, px: 4, pb: 12, gap: 2 }, body),
        ]);
    }

    function header(id, title, host) {
        return ui.row({ key: "header", w: "full", px: 12, py: 6, gap: 6, align: "center", shrink: false }, [
            ui.text(title, TITLE),
            ui.button({ key: "change", text: "Change", variant: "ghost", size: "small", onPress: () => open(PICK, host) }),
            ui.button({ key: "open", text: "Open", variant: "ghost", size: "small", help: "Open as the main chat", onPress: () => Tabs.Open({ sessionId: id }) }),
        ]);
    }

    function view(id, chat, session, host) {
        const body = [];
        if (chat.error) {
            body.push(ui.text(chat.error, FAILED, { key: "error" }));
        }
        if (chat.messages == null) {
            body.push(ui.text("Loading\u2026", NOTE, { key: "loading" }));
        } else {
            if (chat.messages.length === LIMIT) {
                body.push(ui.text("Open this chat for earlier messages.", NOTE, { key: "earlier" }));
            }
            for (const m of chat.messages) {
                const node = message(m);
                if (node) {
                    body.push(node);
                }
            }
        }
        const busy = session != null && session.busy;
        if (chat.waiting) {
            body.push(ui.text("Waiting for your answer. Press Open to reply.", NOTE, { key: "waiting" }));
        } else if (busy) {
            body.push(ui.shimmer("Working", { size: 13, weight: "medium", lineHeight: 16, key: "working" }));
        }
        const foot = [
            ui.field({ key: "reply", editor: chat.editor, multiline: true, keys: ["Enter"], placeholder: "Message this chat", readOnly: chat.sending, w: "full", grow: 1 }),
        ];
        if (busy) {
            foot.push(
                ui.button({ key: "stop", text: "Stop", variant: "ghost", size: "small", onPress: () => task.spawn(() => Server.RequestAsync("POST", path(id, "interrupt"), null, { timeout: 30 })) }),
            );
        }
        return ui.col({ key: "sidechat", w: "full", h: "full", fill: "bg-base" }, [
            header(id, (session && session.title) || "Chat", host),
            ui.col({ key: "messages", w: "full", grow: 1, minH: 0, scrollY: true, stickBottom: true, px: 14, py: 12, gap: 16 }, body),
            ui.row({ key: "foot", w: "full", px: 10, py: 8, gap: 6, align: "end", shrink: false }, foot),
        ]);
    }

    ctx.AddPanel({
        id: PANEL,
        title: "Side chat",
        icon: "comment",
        width: 480,
        launcher: false,
        list: (session, instances) =>
            instances.map((instance) => {
                const chat = instance === PICK ? null : Sessions.Get(instance);
                return { instance, title: (chat && chat.title) || "Side chat" };
            }),
        render: (v, props) => {
            const id = props.instance;
            if (!id || id === PICK) {
                return picker(props.sessionId);
            }
            const chat = chatOf(id);
            chat.host = props.sessionId;
            // Outside the memo: coming back to the tab must read what it missed.
            if (chat.stale && !chat.following) {
                task.defer(follow, id);
            }
            const session = Sessions.Get(id);
            return v.Memo(`sidechat-${id}`, `${version}:${session ? session.version : 0}`, () => view(id, chat, session, props.sessionId));
        },
    });

    ctx.AddMenuItem({
        menu: "session.panel",
        id: "open",
        title: "Side chat",
        icon: "comment",
        order: 48,
        description: "Another chat beside this one",
        when: (sessionId) => Sessions.Get(sessionId) != null,
        run: (sessionId) => open(PICK, sessionId),
    });

    ctx.AddMenuItem({
        menu: "session.row",
        id: "beside",
        title: "Open in side chat",
        icon: "comment",
        when: (sessionId) => Sessions.Routed() != null && Sessions.Routed().id !== sessionId,
        run: (sessionId) => open(sessionId, Sessions.Routed().id),
    });
});
