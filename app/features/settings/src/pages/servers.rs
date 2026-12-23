//! The servers behind Settings' per-server pages: which one they show ([`Scope`]), the switcher
//! while there's more than one, and the view shown instead of a page whose server can't be
//! reached.

pub mod inventory;
pub mod switcher;
pub mod unavailable;

use opencode_i18n::t;
use opencode_kit::servers::ServerKey;
use opencode_servers::health::{Health, Indicator, indicator};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::popup::PopupHost;
use opencode_ui::widgets;
use rune::{El, el, icon, row};
use rune_theme_opencode::icons as ic;

use crate::host::SettingsHost;

/// Settings' own server (`SettingsSurface.server`): the one its per-server pages show, which
/// the switcher changes inside Settings alone, and the Retry of the page shown while it can't be
/// reached with its timer.
pub struct Scope {
    pub key: ServerKey,
    pub retry: opencode_servers::settings::Retry,
    pub wait: unavailable::Wait,
}

impl Default for Scope {
    fn default() -> Scope {
        Scope {
            key: ServerKey::sidecar(),
            retry: opencode_servers::settings::Retry::new(ServerKey::sidecar()),
            wait: unavailable::Wait::Off,
        }
    }
}

/// Desktop's `ServerHealthIndicator` drawn for `health`.
pub fn status_indicator(p: &Pal, health: Option<&Health>) -> El {
    status_mark(p, indicator(health))
}

/// The health mark itself: 6 wide and 14 tall, or 16 for incompatible warning.
pub fn status_mark(p: &Pal, ind: Indicator) -> El {
    let dot = |color| el().size(6.0, 6.0).my(3.5).radius(3.0).fill(color);
    let slot = || row().w(6.0).h(14.0).center().role("status");
    match ind {
        Indicator::Healthy => dot(widgets::status_ink(p, "connected")),
        Indicator::Unreachable => dot(widgets::status_ink(p, "failed")),
        Indicator::Unknown => dot(p.icon_faint),
        Indicator::Auth => slot().label_static(t!("server.status.authentication")).child(icon(&ic::LOCK, 12.0).color(p.icon_muted)),
        Indicator::Connecting => slot().label_static(t!("server.status.connecting")).child(rune_kit::Loader::new().size(12.0).build(&kit(p))),
        Indicator::Incompatible => icon(&ic::WARNING, 16.0).color(p.v1_icon_warning),
    }
}

/// Desktop's `SettingsServerSwitcher` on a per-server page's header ([`switcher::view`]).
pub fn switcher<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    switcher::view(s, p)
}
