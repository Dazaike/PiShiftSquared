//! Updates for PiShift² and omp: the bridge's `/api/updates`, polled, and a titlebar pill while
//! one is out. Its menu starts the install the user picks; nothing installs by itself. The bridge
//! installs as a job, read back until it ends.

use std::time::Duration;

use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_kit::wire_error::WireError;
use opencode_ui::popup::{Item, Menu};
use rune::{El, Tx};
use serde::Deserialize;
use serde_json::Value;

use crate::App;
use crate::palette::Pal;
use crate::plugin_host::ui::titlebar_pill::{self, DOWNLOAD, Pill};
use crate::popup::PopupAnchor;

static UPDATES: Slot<State> = Slot::new();

/// The pill's element key, after `plugin-titlebar-`.
const KEY: &str = "app.update";
const APP: &str = "PiShift²";
/// Seconds to the next read: with nothing running, while an install runs, and after a failed one.
const IDLE_S: f64 = 30.0 * 60.0;
const BUSY_S: f64 = 2.0;
const RETRY_S: f64 = 60.0;

#[derive(Clone, Copy)]
enum Target {
    App,
    Omp,
}

impl Target {
    fn id(self) -> &'static str {
        match self {
            Target::App => "app",
            Target::Omp => "omp",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Target::App => APP,
            Target::Omp => "omp",
        }
    }
}

#[derive(Default, Deserialize)]
struct Status {
    #[serde(default)]
    latest: Option<String>,
    available: bool,
    busy: bool,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Default, Deserialize)]
struct Data {
    /// Chats running now, which an app update stops.
    running: u32,
    app: Status,
    omp: Status,
}

impl Data {
    fn status(&mut self, target: Target) -> &mut Status {
        match target {
            Target::App => &mut self.app,
            Target::Omp => &mut self.omp,
        }
    }

    fn busy(&self) -> bool {
        self.app.busy || self.omp.busy
    }
}

#[derive(Clone, Copy)]
enum Poll {
    /// The next read goes at this time.
    At(f64),
    /// Waiting on the request numbered so; an older one's answer is dropped.
    InFlight(u64),
}

impl Default for Poll {
    fn default() -> Self {
        Poll::At(0.0)
    }
}

#[derive(Default)]
struct State {
    data: Data,
    poll: Poll,
    seq: u64,
    /// Moves when what the pill draws may have.
    rev: u64,
}

/// What changes the pill, for memos that don't see the slot's reads.
pub(crate) fn revision(s: &App) -> u64 {
    s.kernel.slots.try_untracked(&UPDATES).map_or(0, |u| u.rev)
}

/// Reads the state, or starts `install`'s job and takes the state it answers with.
fn send(s: &mut App, install: Option<Target>) {
    let u = s.kernel.slots.get_mut(&UPDATES);
    u.seq += 1;
    u.poll = Poll::InFlight(u.seq);
    let seq = u.seq;
    s.job_async(move |srv| async move {
        let reply = match install {
            None => srv
                .get_bytes("/api/updates")
                .await
                .map(|bytes| serde_json::from_slice(&bytes).unwrap_or(Value::Null)),
            Some(target) => srv.write("POST", &format!("/api/updates/{}", target.id()), None).await,
        };
        Box::new(move |s: &mut App, tx: &mut Tx| apply(s, tx, seq, install, reply)) as crate::jobs::Apply
    });
}

fn apply(s: &mut App, tx: &mut Tx, seq: u64, install: Option<Target>, reply: Result<Value, WireError>) {
    let now = *s.clock;
    let u = s.kernel.slots.get_mut(&UPDATES);
    if !matches!(u.poll, Poll::InFlight(current) if current == seq) {
        return;
    }
    let parsed = reply.map_err(|e| (e.status(), e.kind.to_string())).and_then(|mut v| {
        serde_json::from_value::<Data>(v["data"].take()).map_err(|e| (None, format!("Unexpected updates reply: {e}")))
    });
    let mut done = Vec::new();
    let wait = match parsed {
        Ok(mut data) => {
            for target in [Target::App, Target::Omp] {
                if u.data.status(target).busy && !data.status(target).busy {
                    done.push((target, data.status(target).error.clone()));
                }
            }
            u.data = data;
            u.rev += 1;
            if u.data.busy() { BUSY_S } else { IDLE_S }
        }
        Err((status, message)) => {
            if let Some(target) = install {
                u.data.status(target).busy = false;
                u.rev += 1;
                done.push((target, Some(message)));
                0.0
            } else if u.data.busy() {
                // The app's install takes the bridge down before it closes the window.
                BUSY_S
            } else if status == Some(404) {
                // A server without updates.
                IDLE_S
            } else {
                RETRY_S
            }
        }
    };
    u.poll = Poll::At(now + wait);
    tx.wake_after(Duration::from_secs_f64(wait));
    for (target, error) in done {
        match error {
            Some(error) => crate::status_toast::fail(s, format!("{} did not update", target.name()), error),
            None => crate::status_toast::succeed(s, format!("{} updated", target.name()), ""),
        }
    }
}

fn poll(s: &mut App, now: f64) -> bool {
    let due = s.kernel.slots.try_untracked(&UPDATES).is_some_and(|u| matches!(u.poll, Poll::At(at) if now >= at));
    // A phone may not update the computer, so its web app never asks.
    if due && !cfg!(target_arch = "wasm32") && s.live_server_ref().is_some() && !crate::headless() {
        send(s, None);
    }
    false
}

fn install(s: &mut App, target: Target) {
    let u = s.kernel.slots.get_mut(&UPDATES);
    u.data.status(target).busy = true;
    u.rev += 1;
    send(s, Some(target));
}

fn open_menu(s: &mut App, tx: &mut Tx) {
    let Some(u) = s.kernel.slots.try_untracked(&UPDATES) else { return };
    let version = |status: &Status| status.latest.clone().unwrap_or_default();
    let mut menu = Menu::new("Updates");
    if u.data.app.available {
        let stops = if u.data.running > 0 { " (running chats stop)" } else { "" };
        menu = menu.item(Item::new(Target::App.id(), format!("Update {APP} to {} and restart{stops}", version(&u.data.app))));
    }
    if u.data.omp.available {
        menu = menu.item(Item::new(Target::Omp.id(), format!("Update omp to {}", version(&u.data.omp))));
    }
    let anchor = PopupAnchor::Key(format!("plugin-titlebar-{KEY}"));
    crate::popup::open(s, menu, anchor, tx, |s: &mut App, picked: Option<&str>, _: &mut Tx| {
        match picked {
            Some("app") => install(s, Target::App),
            Some("omp") => install(s, Target::Omp),
            _ => {}
        }
    });
}

/// The pill, while an update is out or installing.
pub(crate) fn pill(s: &App, p: &Pal, vertical: bool) -> Option<El> {
    let data = &s.kernel.slots.try_untracked(&UPDATES)?.data;
    let busy = data.busy();
    if !(busy || data.app.available || data.omp.available) {
        return None;
    }
    let title = if data.app.busy {
        "Updating PiShift²"
    } else if data.omp.busy {
        "Updating omp"
    } else {
        "Update available"
    };
    let pill = Pill {
        key: KEY,
        label: if busy { "Updating" } else { "Update" }.into(),
        title: Some(title.into()),
        icon: (&DOWNLOAD).into(),
        busy,
        pressed: false,
        popover_backed: false,
        popover_open: false,
    };
    Some(titlebar_pill::view(s, p, vertical, pill, Some(open_menu)))
}

pub(crate) struct UpdatesFeature;

impl Feature<App> for UpdatesFeature {
    fn id(&self) -> &'static str {
        "feature.updates"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&UPDATES);
        builder.schedule(crate::tick::stage::REACT_SHELL, "updates.poll", |s, now, _| poll(s, now));
    }
}
