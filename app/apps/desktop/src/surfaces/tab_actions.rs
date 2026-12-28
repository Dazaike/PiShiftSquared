//! What PiShift adds to a session's tab: restarting its omp, as itself or as administrator (the
//! bridge does it), and which tab the pointer is over, so its close button can slide in.

use std::collections::HashSet;
use std::time::Duration;

use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::WireError;
use rune::Tx;
use serde_json::{Value, json};

use crate::App;
use crate::session_menu::Line;

pub(crate) static TAB_ACTIONS: Slot<State> = Slot::new();

#[derive(Default)]
pub(crate) struct State {
    /// Sessions whose omp runs as administrator.
    elevated: HashSet<String>,
    asked: bool,
    /// The tab under the pointer, by its uid.
    pub(crate) hovered: Option<Box<str>>,
}

impl State {
    pub(crate) fn is_elevated(&self, id: &str) -> bool {
        self.elevated.contains(id)
    }
}

pub(crate) struct TabActionsFeature;

impl Feature<App> for TabActionsFeature {
    fn id(&self) -> &'static str {
        "feature.tab-actions"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&TAB_ACTIONS);
        builder.schedule(crate::tick::stage::REACT_SHELL, "tab-actions.elevated", |s, _, _| ask(s));
    }
}

/// Once, which sessions the bridge already runs as administrator.
fn ask(s: &mut App) -> bool {
    if s.kernel.slots.try_untracked(&TAB_ACTIONS).is_none_or(|a| a.asked) || s.live_server_ref().is_none() || crate::headless() {
        return false;
    }
    s.kernel.slots.get_mut(&TAB_ACTIONS).asked = true;
    s.job_async(move |srv| async move {
        let reply = srv.get_bytes("/api/elevated").await;
        Box::new(move |s: &mut App, _: &mut Tx| {
            let ids = reply.ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            let Some(Value::Array(ids)) = ids.map(|mut v| v["data"].take()) else { return };
            let state = s.kernel.slots.get_mut(&TAB_ACTIONS);
            state.elevated.extend(ids.iter().filter_map(|id| id.as_str().map(str::to_owned)));
        }) as crate::jobs::Apply
    });
    false
}

/// The handoff and restart rows of session `id`'s menu.
pub(crate) fn lines(s: &App, id: &str) -> Vec<Line> {
    if id.is_empty() {
        return Vec::new();
    }
    let elevated = s.kernel.slots.try_untracked(&TAB_ACTIONS).is_some_and(|a| a.elevated.contains(id));
    // Restarting ends the turn that's running; the row says so before it's picked.
    let stops = if s.session_busy(id) { " (stops the current turn)" } else { "" };
    let row = |key: &str, words: &str| Line::Extra(rune_item(key, format!("{words}{stops}")));
    let handoff = Line::Extra(rune_item("handoff", "Hand off to New Chat".to_owned()));
    let restart = row("restart", "Restart Session");
    // The web app is a phone's, which the bridge keeps away from administrator chats.
    if cfg!(target_arch = "wasm32") {
        return if elevated { Vec::new() } else { vec![handoff, restart] };
    }
    let admin = if elevated { row("restart-user", "Restart without Administrator") } else { row("restart-admin", "Restart as Administrator") };
    vec![handoff, restart, admin]
}

fn rune_item(key: &str, title: String) -> crate::popup::Item {
    crate::popup::Item::new(key, title)
}

/// Restarts session `id`'s omp; `elevated` of `None` keeps it as it is.
pub(crate) fn restart(s: &mut App, server: &ServerKey, id: &str, elevated: Option<bool>) {
    let path = format!("/api/session/{id}/restart");
    let body = elevated.map_or_else(|| json!({}), |elevated| json!({ "elevated": elevated }));
    let id = id.to_owned();
    crate::servers::runtime::with_server(s, server, move |s| {
        s.job_async(move |srv| async move {
            // Administrator waits on the Windows prompt.
            let reply = srv.write_within("POST", &path, Some(body), Duration::from_secs(200)).await;
            Box::new(move |s: &mut App, _: &mut Tx| restarted(s, id, reply)) as crate::jobs::Apply
        });
    });
}

fn restarted(s: &mut App, id: String, reply: Result<Value, WireError>) {
    match reply {
        Ok(reply) => {
            let elevated = reply["data"]["elevated"].as_bool() == Some(true);
            let state = s.kernel.slots.get_mut(&TAB_ACTIONS);
            if elevated {
                state.elevated.insert(id);
            } else {
                state.elevated.remove(&id);
            }
            let how = if elevated { "Running as administrator" } else { "Running normally" };
            crate::status_toast::succeed(s, "Session restarted", how);
        }
        Err(e) => crate::status_toast::failed_wire(s, "Restart failed", &e),
    }
}
