//! The short fade a page gets when the main view switches to it: another tab, a new session, Home,
//! Automations, or in and out of Settings.
//!
//! The switches commit with `Tx::settle` to land the timeline, which also lands any element
//! transition, and keying a wrapper by the page would remount the timeline and composer. So the
//! view notes what it shows and binds a fresh [`Tween`] to elements that stay mounted: it runs on
//! the render clock, whatever the commit, and asks for no frames once it ends.

use std::cell::RefCell;
use std::time::Duration;

use opencode_kernel::Slot;
use rune::{El, Tween};

use crate::{App, Route};

const FADE: Duration = Duration::from_millis(160);
/// Points a new page rises as it fades in.
const RISE: f32 = 4.0;
/// Not quite 0: Rune counts a fully transparent subtree as out of view.
const FROM: f32 = 0.01;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Settings,
    Home,
    Automations,
    Draft,
    Session,
}

#[derive(Default)]
struct Motion {
    /// The page on screen and, for a draft or session, its id.
    shown: Option<(Kind, String)>,
    page_fade: Option<Tween<f32>>,
    page_rise: Option<Tween<[f32; 2]>>,
    /// Between two sessions only the header and timeline fade: the composer stays put.
    conversation_fade: Option<Tween<f32>>,
}

#[derive(Default)]
pub(crate) struct ViewMotion(RefCell<Motion>);

pub(crate) static VIEW_MOTION: Slot<ViewMotion> = Slot::new();

/// Starts a fade when this view pass shows another page than the last one did.
pub(super) fn note(s: &App) {
    let Some(slot) = s.kernel.slots.try_untracked(&VIEW_MOTION) else { return };
    let (kind, id) = if s.settings_open() {
        (Kind::Settings, "")
    } else {
        match &*s.route {
            Route::Home if s.home_shown() => (Kind::Home, ""),
            // Passing through on the way to a tab.
            Route::Home => return,
            Route::Automations => (Kind::Automations, ""),
            Route::Draft(id) => (Kind::Draft, id.as_str()),
            // While the last session is held, or the next one still loads, nothing new is up yet.
            Route::Session { id, .. } => match s.displayed_session(id) {
                Some(shown) if !s.loading_session(shown) => (Kind::Session, shown),
                _ => return,
            },
        }
    };
    let mut m = slot.0.borrow_mut();
    if m.shown.as_ref().is_some_and(|(k, i)| *k == kind && i == id) {
        return;
    }
    // The window's first page shows whole.
    let Some((was, _)) = m.shown.replace((kind, id.to_owned())) else { return };
    // Sending a draft's first prompt moves it into its session on its own motion (`draft_handoff`).
    if kind == Kind::Session {
        let starts = rune::Tracked::untracked(&s.queue.starts);
        if starts.has(id) || (was == Kind::Draft && starts.header_launching(id)) {
            return;
        }
    }
    if opencode_ui::style::settled_software() {
        (m.page_fade, m.page_rise, m.conversation_fade) = (None, None, None);
        return;
    }
    if was == Kind::Session && kind == Kind::Session {
        m.conversation_fade = Some(Tween::linear(FROM, 1.0, FADE));
    } else {
        m.page_fade = Some(Tween::linear(FROM, 1.0, FADE));
        m.page_rise = (!*s.appearance_state.reduced_motion).then(|| Tween::linear([0.0, RISE], [0.0, 0.0], FADE));
    }
}

/// The whole page (`panel-body`).
pub(super) fn page(s: &App, el: El) -> El {
    let Some(slot) = s.kernel.slots.try_untracked(&VIEW_MOTION) else { return el };
    let m = slot.0.borrow();
    let el = match &m.page_fade {
        Some(fade) => el.live_opacity(fade),
        None => el,
    };
    match &m.page_rise {
        Some(rise) => el.live_offset(rise),
        None => el,
    }
}

/// A session's header and timeline.
pub(super) fn conversation(s: &App, el: El) -> El {
    let Some(slot) = s.kernel.slots.try_untracked(&VIEW_MOTION) else { return el };
    match &slot.0.borrow().conversation_fade {
        Some(fade) => el.live_opacity(fade),
        None => el,
    }
}
