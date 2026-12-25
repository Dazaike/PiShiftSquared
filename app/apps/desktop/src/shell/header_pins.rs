//! The session header's actions in the user's order: New tab launchers and `/` commands pinned
//! beside Session details, and drag to reorder them, the built-in triggers and plugins'
//! `session.header` slots.
//!
//! One list of action ids persists globally under `"header.actions"`. An id starting `pin:` is a
//! pinned launcher, `cmd:` a pinned command; an action the list doesn't name sits after its
//! neighbour in the default order.

use std::cell::RefCell;
use std::hash::{Hash, Hasher};
use std::rc::Rc;

use opencode_i18n::t;
use opencode_kernel::{KernelBuilder, Slot};
use rune::{Drag, El, Phase, PointerPress, Tx, icon, row, text};
use rustc_hash::FxHashMap;

use opencode_feature_composer_input::slash::{Item as SlashItem, SlashHost, parse_slash, slash_list_shared};

use crate::App;
use crate::shell::navigation::pin_drag::{Effect, Event, PinDrag};
use crate::palette::Pal;
use crate::panels::{Launch, PanelLauncherDesc, PanelsHost, SessionPane};
use crate::popup::{Item, Menu};

static HEADER_ORDER: Slot<HeaderOrder> = Slot::new();
static HEADER_DRAG: Slot<PinDrag> = Slot::new();
static HEADER_LIVE: Slot<HeaderLive> = Slot::new();

const GLOBAL: &str = "opencode.global.dat";
const KEY: &str = "header.actions";
const PIN: &str = "pin:";
const CMD: &str = "cmd:";
/// Session details' action id: a new pin goes beside it.
pub(crate) const DETAILS: &str = "details";
/// The gap between header actions (`header.rs`).
const GAP: f32 = 8.0;

#[derive(Default)]
pub(crate) struct HeaderOrder(Vec<String>);

/// What the last header build showed, read when a drag lifts (no redraw on report).
#[derive(Default)]
pub(crate) struct HeaderLive {
    shown: RefCell<Vec<String>>,
    /// Each action's left edge and width.
    rects: RefCell<FxHashMap<String, [f32; 2]>>,
}

pub(crate) fn register(b: &mut KernelBuilder<App>) {
    b.register_slot(&HEADER_ORDER);
    b.register_slot(&HEADER_DRAG);
    b.register_slot(&HEADER_LIVE);
}

pub(crate) fn restore(s: &mut App) {
    let order = crate::storage::json(GLOBAL, KEY).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
    s.kernel.slots.get_mut(&HEADER_ORDER).0 = order;
}

fn write(s: &mut App, order: Vec<String>) {
    if s.persists() {
        crate::storage::set_json(GLOBAL, KEY, &serde_json::Value::from(order.clone()));
    }
    s.kernel.slots.get_mut(&HEADER_ORDER).0 = order;
    // The New tab rows draw their pin state and are memoized on the side region.
    let _ = s.side_mut();
}

fn pin_id(plugin: &str, id: &str) -> String {
    format!("{PIN}{plugin}:{id}")
}

pub(crate) fn is_pinned(s: &App, plugin: &str, id: &str) -> bool {
    s.kernel.slots.get(&HEADER_ORDER).0.iter().any(|a| {
        a.strip_prefix(PIN).and_then(|a| a.strip_prefix(plugin)).and_then(|a| a.strip_prefix(':')) == Some(id)
    })
}

pub(crate) fn toggle(s: &mut App, plugin: &str, id: &str, tx: &mut Tx) {
    toggle_action(s, pin_id(plugin, id), tx);
}

pub(crate) fn is_command_pinned(s: &App, id: &str) -> bool {
    s.kernel.slots.get(&HEADER_ORDER).0.iter().any(|a| a.strip_prefix(CMD) == Some(id))
}

/// Pins or unpins the `/` command `id`, its id in the slash list.
pub(crate) fn toggle_command(s: &mut App, id: &str, tx: &mut Tx) {
    toggle_action(s, format!("{CMD}{id}"), tx);
}

fn toggle_action(s: &mut App, action: String, tx: &mut Tx) {
    let mut order = s.kernel.slots.get(&HEADER_ORDER).0.clone();
    if let Some(at) = order.iter().position(|a| *a == action) {
        order.remove(at);
    } else if let Some(details) = order.iter().position(|a| a == DETAILS) {
        let pins = order[details + 1..].iter().take_while(|a| a.starts_with(PIN) || a.starts_with(CMD)).count();
        order.insert(details + 1 + pins, action);
    } else {
        order.push(action);
    }
    tx.animated();
    write(s, order);
}

/// `stored` with every action of `present` it doesn't name put after its predecessor in `present`.
fn merged(stored: &[String], present: &[&str]) -> Vec<String> {
    let mut full = stored.to_vec();
    for (i, id) in present.iter().enumerate() {
        if full.iter().any(|a| a == id) {
            continue;
        }
        let after = present[..i].iter().rev().find_map(|prev| full.iter().position(|a| a == prev));
        full.insert(after.map_or(0, |at| at + 1), (*id).to_owned());
    }
    full
}

/// The pinned launchers the routed session offers, in pin order.
fn pinned(s: &App) -> Vec<(&'static str, PanelLauncherDesc, Launch)> {
    let order = &s.kernel.slots.get(&HEADER_ORDER).0;
    if !order.iter().any(|a| a.starts_with(PIN)) {
        return Vec::new();
    }
    let Some(region) = crate::panels::resolve_side_region(s) else { return Vec::new() };
    order
        .iter()
        .filter_map(|a| a.strip_prefix(PIN)?.split_once(':'))
        .filter_map(|(plugin, id)| region.launchers.iter().find(|(p, d, _)| *p == plugin && d.id == id).cloned())
        .collect()
}

/// The pinned commands the composer's folder offers, in pin order. A pin whose command isn't
/// listed (another folder's, or the list still loading) stays stored and draws nothing.
fn pinned_commands(s: &App) -> Vec<SlashItem> {
    let order = &s.kernel.slots.get(&HEADER_ORDER).0;
    if !order.iter().any(|a| a.starts_with(CMD)) || !s.has_composer() {
        return Vec::new();
    }
    let list = slash_list_shared(s);
    order
        .iter()
        .filter_map(|a| a.strip_prefix(CMD))
        .filter_map(|id| list.iter().find(|c| c.id == id).cloned())
        .collect()
}

/// Everything the header's memo must see change for the order, the pins and a drag.
pub(crate) fn stamp(s: &App) -> u64 {
    let mut h = rustc_hash::FxHasher::default();
    (s.kernel.slots.version(&HEADER_ORDER), s.kernel.slots.version(&HEADER_DRAG)).hash(&mut h);
    for (plugin, desc, _) in pinned(s) {
        (plugin, desc.id, desc.title).hash(&mut h);
    }
    for item in pinned_commands(s) {
        (item.id, item.name, item.description).hash(&mut h);
    }
    h.finish()
}

/// The pinned launchers' buttons and command chips, each with its action id.
pub(crate) fn pin_buttons(s: &App, p: &Pal) -> Vec<(String, El)> {
    let launchers = pinned(s).into_iter().map(|(plugin, desc, launch)| {
        let id = desc.id;
        let action = pin_id(plugin, id);
        let menu_action = action.clone();
        let button = row()
            .role("button")
            .label(desc.title.clone())
            .help(desc.title.clone())
            .size(28.0, 28.0)
            .center()
            .radius(6.0)
            .hover(p.hover)
            .press(p.pressed)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                launch.run(s, id, SessionPane::Side, tx);
            })
            .on_hover_change(move |s: &mut App, inside, tx: &mut Tx| {
                if inside {
                    launch.hover(s, id, tx);
                }
            })
            .on_secondary_press(move |s: &mut App, press: PointerPress, tx: &mut Tx| {
                unpin_menu(s, menu_action.clone(), press, tx);
            })
            .child(icon(&desc.icon, 16.0).color(p.icon_muted));
        (action, button)
    });
    let commands = pinned_commands(s).into_iter().map(|item| {
        let action = format!("{CMD}{}", item.id);
        let menu_action = action.clone();
        let slash = format!("/{}", item.name);
        let help = if item.description.is_empty() { slash.clone() } else { format!("{slash} — {}", item.description) };
        let label = item.name.strip_prefix("skill:").unwrap_or(&item.name).to_owned();
        let id = item.id;
        let chip = row()
            .role("button")
            .label(slash)
            .help(help)
            .h(28.0)
            .max_w(120.0)
            .px(8.0)
            .center()
            .radius(6.0)
            .border(0.5, p.border)
            .hover(p.hover)
            .press(p.pressed)
            .on_press(move |s: &mut App, tx: &mut Tx| run_command_pin(s, &id, tx))
            .on_secondary_press(move |s: &mut App, press: PointerPress, tx: &mut Tx| {
                unpin_menu(s, menu_action.clone(), press, tx);
            })
            .child(text(label).font(opencode_ui::style::UI).color(p.muted).truncate());
        (action, chip)
    });
    launchers.chain(commands).collect()
}

/// The right-click menu of a pinned header action.
fn unpin_menu(s: &mut App, action: String, press: PointerPress, tx: &mut Tx) {
    let menu = Menu::new(t!("sidebar.recent.unpin")).min_width(160.0).item(Item::new("unpin", t!("sidebar.recent.unpin")));
    tx.instant();
    crate::popup::open(s, menu, press, tx, move |s: &mut App, picked, tx| {
        if picked.is_some() && s.kernel.slots.get(&HEADER_ORDER).0.contains(&action) {
            toggle_action(s, action.clone(), tx);
        }
    });
}

/// A command chip's click: an app command that takes no words runs; one that takes them is
/// typed as `/name ` for the words to follow; a server command or skill runs at once.
fn run_command_pin(s: &mut App, id: &str, tx: &mut Tx) {
    let Some(item) = slash_list_shared(s).iter().find(|c| c.id == id).cloned() else { return };
    match item.builtin {
        Some(command) if !item.args => s.run_builtin_command(command, tx),
        Some(_) => {
            let typed = parse_slash(s.composer.text.trim_start());
            if typed.is_none_or(|(name, _)| name != item.name) {
                s.pick_command(&item.id, true, tx);
            }
            tx.focus("prompt", false);
        }
        None => s.run_pinned_command(&item.name, tx),
    }
}

/// `actions`, given in their default order, in the user's order and draggable along the header.
pub(crate) fn arrange(s: &App, actions: Vec<(String, El)>) -> Vec<El> {
    let present: Vec<&str> = actions.iter().map(|(id, _)| id.as_str()).collect();
    let order = merged(&s.kernel.slots.get(&HEADER_ORDER).0, &present);
    drop(present);
    let mut by_id: FxHashMap<String, El> = actions.into_iter().collect();
    let shown: Vec<(String, El)> = order.into_iter().filter_map(|id| by_id.remove(&id).map(|el| (id, el))).collect();
    s.kernel.slots.untracked(&HEADER_LIVE).shown.replace(shown.iter().map(|(id, _)| id.clone()).collect());
    let drag = s.kernel.slots.get(&HEADER_DRAG);
    shown
        .into_iter()
        .map(|(id, el)| {
            let (offset, lifted) = (drag.offset_gapped(&id, GAP), drag.lifted(&id));
            let id: Rc<str> = id.into();
            let rect_id = id.clone();
            let item = row()
                .key(format!("header-action-{id}"))
                .on_layout_tx(move |s: &mut App, rect: [f32; 4], tx: &mut Tx| {
                    tx.live_only();
                    note_rect(s, &rect_id, rect);
                })
                .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| on_drag(s, &id, d, tx))
                // A press that travels sideways is taken from the button, which then doesn't click.
                .claims_drag_axis(true)
                .offset(offset, 0.0)
                .child(el);
            if lifted {
                item.raise().offset_motion(rune::Anim::INSTANT)
            } else {
                item.offset_motion(crate::view::sidebar::row_motion::GLIDE)
            }
        })
        .collect()
}

fn note_rect(s: &App, id: &str, rect: [f32; 4]) {
    if !rect.iter().all(|v| v.is_finite()) || matches!(s.kernel.slots.untracked(&HEADER_DRAG), PinDrag::Lifted { .. }) {
        return;
    }
    s.kernel.slots.untracked(&HEADER_LIVE).rects.borrow_mut().insert(id.to_owned(), [rect[0], rect[2]]);
}

/// The shown actions with their left edges and widths, left to right.
fn lift_rows(s: &App) -> Vec<(String, [f32; 2])> {
    let live = s.kernel.slots.untracked(&HEADER_LIVE);
    let rects = live.rects.borrow();
    let mut rows: Vec<(String, [f32; 2])> = live.shown.borrow().iter().filter_map(|id| Some((id.clone(), *rects.get(id)?))).collect();
    rows.sort_by(|a, b| a.1[0].total_cmp(&b.1[0]));
    rows
}

fn on_drag(s: &mut App, id: &str, d: &mut Drag, tx: &mut Tx) {
    if tx.button() != rune::PointerButton::Primary {
        return;
    }
    let event = match d.phase {
        Phase::Down => Event::Down { uid: id, touch: session_view::style::touch_controls() },
        Phase::Move => {
            let rows = match s.kernel.slots.untracked(&HEADER_DRAG) {
                PinDrag::Pressed { .. } => lift_rows(s),
                PinDrag::Lifted { .. } => Vec::new(),
                PinDrag::Idle | PinDrag::Dropped { .. } => return,
            };
            // The machine moves along one axis; here that is x.
            let effect = s.kernel.slots.get_mut(&HEADER_DRAG).step(Event::Move { dx: 0.0, dy: d.dx, rows: &rows });
            if effect == Effect::Redraw {
                tx.animated();
            }
            return;
        }
        Phase::Up => Event::Up { cancelled: d.cancelled() },
    };
    match s.kernel.slots.get_mut(&HEADER_DRAG).step(event) {
        Effect::Redraw => tx.animated(),
        Effect::Reorder { mut uids } => {
            // The machine's rows run left to right.
            if d.rtl {
                uids.reverse();
            }
            let stored = &s.kernel.slots.get(&HEADER_ORDER).0;
            let present: Vec<&str> = uids.iter().map(String::as_str).collect();
            let mut full = merged(stored, &present);
            // Actions not shown now keep their places.
            let mut next = uids.iter();
            for slot in full.iter_mut().filter(|a| uids.contains(a)) {
                if let Some(id) = next.next() {
                    slot.clone_from(id);
                }
            }
            tx.animated();
            write(s, full);
        }
        Effect::None | Effect::Swallow => {}
    }
}
