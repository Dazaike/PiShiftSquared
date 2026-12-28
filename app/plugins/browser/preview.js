// The agent's `preview` tool (`session.preview`): its page opens in the session's side region, and
// reloads as the session's tools change files. A window opens it when it shows the session, so a
// second window doesn't keep a hidden copy.

const RELOAD_AFTER = 0.5;

module.exports = (ctx) => {
    const Browser = ctx.GetService("Browser");
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Toast = ctx.GetService("Toast");
    const Workspace = ctx.GetService("Workspace");
    // By session: the tab showing its page, and whether a reload is due.
    const pages = {};
    // Pages asked for while their session was out of sight.
    const waiting = {};

    // Without a browser, the page's source still opens beside the chat.
    function fallback(sessionId, url, error) {
        const session = Sessions.Get(sessionId);
        if (url.startsWith("file://") && session != null) {
            const rel = Workspace.Relative(decodeURIComponent(url.replace(/^file:\/\/\/?/, "")), session.directory);
            if (rel != null) {
                Workspace.OpenFile(sessionId, rel, { preview: false });
            }
        }
        Toast.Error(`Preview unavailable: ${error}`);
    }

    async function show(sessionId, url) {
        const page = pages[sessionId];
        const tab = page != null ? Browser.Get(page.id) : null;
        if (tab != null) {
            if (page.url === url) {
                tab.Reload();
            } else {
                page.url = url;
                tab.Navigate(url);
            }
            return;
        }
        const routed = Sessions.Routed();
        if (routed == null || routed.id !== sessionId) {
            waiting[sessionId] = url;
            return;
        }
        try {
            const opened = Browser.Available() ? await Browser.OpenAsync({ url, sessionId }) : null;
            if (opened == null) {
                fallback(sessionId, url, "no browser engine on this computer");
                return;
            }
            pages[sessionId] = { id: opened.Id, url, due: false };
        } catch (error) {
            fallback(sessionId, url, String(error));
        }
    }

    Server.OnEvent("session.preview").Connect((event) => {
        const data = event.data;
        if (data && typeof data.sessionID === "string" && typeof data.url === "string") {
            delete waiting[data.sessionID];
            task.spawn(show, data.sessionID, data.url);
        }
    });

    Sessions.RoutedChanged.Connect(() => {
        const routed = Sessions.Routed();
        const url = routed != null ? waiting[routed.id] : null;
        if (url != null) {
            delete waiting[routed.id];
            task.spawn(show, routed.id, url);
        }
    });

    // Edits come in bursts: one reload after each.
    function changed(event) {
        const page = pages[event.data && event.data.sessionID];
        if (page == null || page.due) {
            return;
        }
        page.due = true;
        task.delay(RELOAD_AFTER, () => {
            page.due = false;
            const tab = Browser.Get(page.id);
            if (tab != null) {
                tab.Reload();
            }
        });
    }

    Server.OnEvent("session.tool.success").Connect(changed);
    Server.OnEvent("session.execution.succeeded").Connect(changed);
};
