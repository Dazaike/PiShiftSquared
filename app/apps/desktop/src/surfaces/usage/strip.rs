//! The strip at the sidebar's foot, under the tabs. Without a docked sidebar it sits at the window's
//! top right: in the titlebar row where the layout has one, else in the session header's actions,
//! and pinned in the panel's corner on the other pages. A narrow window has none. PiShift's
//! `usage-tracker.ts` and its styles. A sidebar row opens its provider's [`popup`].

use opencode_ui::focus::FocusExt;
use rune::{Color, El, Icon, LineCap, LoopSpec, Shape, SurfaceFit, TextStyle, Tx, col, el, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::{Art, Balance, Gauge, Item, State, Tier, USAGE, popup};
use crate::layout_state::TabLayout;
use crate::palette::Pal;
use crate::view::chrome;
use crate::{App, Route};

const ROW: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0);
const PERCENT: TextStyle = TextStyle::new(10.0, 700.0).lh(10.0).features("\"tnum\"");

/// For the titlebar's trailing items.
pub(crate) fn titlebar(s: &App, p: &Pal) -> Option<El> {
    (chrome().row_h > 0.0 && !docked(s)).then(|| strip(s, p, false)).flatten()
}

/// Under the sidebar's tabs.
pub(crate) fn sidebar(s: &App, p: &Pal) -> Option<El> {
    (chrome().layout != TabLayout::Horizontal).then(|| strip(s, p, true)).flatten()
}

/// Whether the sidebar is there to hold the strip.
fn docked(s: &App) -> bool {
    chrome().layout != TabLayout::Horizontal && !s.narrow() && *s.sidebar_open
}

/// Whether the sidebar is on screen with the strip in it, docked or peeking.
pub(super) fn in_sidebar(s: &App) -> bool {
    chrome().layout != TabLayout::Horizontal && !s.narrow() && (*s.sidebar_open || s.peek_state().shown())
}

/// For the session header's actions, in a layout without a titlebar row.
pub(crate) fn header(s: &App, p: &Pal) -> Option<El> {
    (chrome().row_h <= 0.0 && !docked(s)).then(|| strip(s, p, false)).flatten()
}

/// Pinned in the panel's top-end corner on pages without a session header.
pub(crate) fn corner(s: &App, p: &Pal) -> Option<El> {
    if chrome().row_h > 0.0 || docked(s) || s.settings_open() || matches!(*s.route, Route::Session { .. }) {
        return None;
    }
    strip(s, p, false).map(|strip| strip.pin(None, Some(10.0), Some(12.0), None))
}

/// `wide` is the sidebar's look: a headed section with one provider per row, on the sidebar's own fill.
fn strip(s: &App, p: &Pal, wide: bool) -> Option<El> {
    if s.narrow() {
        return None;
    }
    let u = s.kernel.slots.try_get(&USAGE)?;
    let gear = button(p, "usage-settings", "Usage Tracker settings", icon(&ic::SETTINGS_GEAR, 12.0).color(p.muted))
        .on_press(|s: &mut App, tx: &mut Tx| {
            tx.instant();
            super::open_settings(s);
        });
    let Some(data) = u.data.as_ref().filter(|d| d.flag("enabled") && !(d.strip.is_empty() && d.balances.is_empty())) else {
        // Hidden, its settings stay one press away; before the bridge has answered, nothing.
        return (u.data.is_some() || u.error.is_some()).then(|| row().key("usage-strip").center_y().no_window_drag().child(gear));
    };
    let vertical = data.word("orientation") == "vertical";
    let inside = data.word("iconPlacement") == "inside";
    let percent = data.flag("showPercent");
    let item = |i: usize, it: &Item| item(u, p, i, it, inside, vertical, percent);
    let mut items = row().key("usage-items").gap(2.0).center_y();
    if vertical {
        for (column, pair) in data.strip.chunks(2).enumerate() {
            let cells = pair.iter().enumerate().map(|(at, it)| item(column * 2 + at, it));
            items = items.child(col().key(format!("usage-column-{column}")).gap(1.0).children(cells));
        }
    } else {
        items = items.children(data.strip.iter().enumerate().map(|(i, it)| item(i, it)));
    }
    let balances = data.balances.iter().enumerate();
    if !wide {
        items = items.children(balances.clone().map(|(i, b)| balance_cell(p, i, b)));
    }
    let label = u.error.as_deref().or(data.error.as_deref()).unwrap_or("Refresh provider quotas");
    let mut glyph = icon(&ic::REFRESH, 12.0).color(p.muted);
    if u.refreshing {
        glyph = glyph.looping(LoopSpec::rotation(0.75));
    }
    let refresh = button(p, "usage-refresh", label, glyph);
    let refresh = if u.refreshing {
        refresh.disabled(true).opacity(0.55)
    } else {
        refresh.on_press(|s: &mut App, _: &mut Tx| super::refresh(s))
    };
    if wide {
        let header = row()
            .key("usage-header")
            .w_full()
            .h(28.0)
            .pl(8.0)
            .gap(2.0)
            .center_y()
            .child(text("Usage").font(ROW).color(p.faint).grow(1.0))
            .child(refresh)
            .child(gear);
        let lines = data.strip.iter().enumerate().map(|(i, it)| line(u, p, i, it, percent));
        let money = balances.map(|(i, b)| balance_line(p, i, b));
        let dock = col().key(popup::ANCHOR).w_full().mt(8.0).no_window_drag().child(header).children(lines).children(money);
        // Over the popup's scrim, so a press on another row switches to it.
        return Some(if u.open.is_some() { dock.raise() } else { dock });
    }
    Some(
        row()
            .key("usage-strip")
            .gap(1.0)
            .center_y()
            .no_window_drag()
            .child(items)
            .child(refresh)
            .child(gear),
    )
}

/// A balance in the titlebar or header: the provider's mark and the money left.
fn balance_cell(p: &Pal, at: usize, b: &Balance) -> El {
    row()
        .key(format!("usage-balance-{at}"))
        .role("img")
        .label(b.title.clone())
        .help(b.title.clone())
        .h(24.0)
        .px(6.0)
        .gap(5.0)
        .center_y()
        .child(icon(mark(&b.provider), 12.0).color(p.text))
        .child(text(format!("${:.2}", b.usd)).font(PERCENT).color(p.faint).a11y_hidden())
}

/// A balance's row in the sidebar, under the quota rows.
fn balance_line(p: &Pal, at: usize, b: &Balance) -> El {
    row()
        .key(format!("usage-balance-{at}"))
        .role("img")
        .label(b.title.clone())
        .help(b.title.clone())
        .w_full()
        .h(24.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .child(icon(mark(&b.provider), 14.0).color(p.text))
        .child(text("Balance").font(ROW).color(p.faint).grow(1.0).a11y_hidden())
        .child(text(format!("${:.2}", b.usd)).font(PERCENT).color(p.faint).a11y_hidden())
}

/// A provider's row in the sidebar: its mark, how much is used, and a bar across the rest.
/// Pressing it shows the provider's accounts.
fn line(u: &State, p: &Pal, at: usize, it: &Item, percent: bool) -> El {
    let open = u.open.as_deref() == Some(it.provider.as_str());
    let provider = it.provider.clone();
    let used = percent.then(|| {
        row().w(30.0).child(text(format!("{:.0}%", it.used_percent.max(0.0))).font(PERCENT).color(p.faint).a11y_hidden())
    });
    let mut line = row()
        .key(format!("usage-{at}"))
        .role("button")
        .label(format!("{}. Show {} accounts", it.title, it.provider_name))
        .has_popup(rune::HasPopup::Dialog)
        .expanded(open)
        .w_full()
        .h(24.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .hover(p.hover)
        .press(p.pressed)
        .focus_default(p)
        .cursor(rune::Cursor::Pointer)
        .on_press(move |s: &mut App, tx: &mut Tx| popup::toggle(s, &provider, tx))
        .child(provider_icon(u, p, it, 14.0))
        .children(used)
        .child(meter(p, it.fill_percent, it.tier).grow(1.0));
    // The popup says more than the tooltip, which would cover it.
    if u.open.is_none() {
        line = line.help(it.title.clone());
    }
    if open { line.fill(p.pressed) } else { line }
}

pub(super) fn meter(p: &Pal, fill_percent: f32, tier: Tier) -> El {
    let fill = (fill_percent / 100.0).clamp(0.0, 1.0);
    row()
        .key("usage-bar")
        .h(3.0)
        .radius(1.5)
        .fill(p.border)
        .clip_rounded(1.5)
        .a11y_hidden()
        .child(el().grow(fill).h_full().fill(tier_color(tier)))
        .child(el().grow(1.0 - fill))
}

fn button(p: &Pal, key: &'static str, label: &str, glyph: El) -> El {
    el().key(key)
        .role("button")
        .label(label.to_owned())
        .help(label.to_owned())
        .size(20.0, 20.0)
        .radius(7.0)
        .center()
        .hover(p.accent.alpha(0.16))
        .press(p.pressed)
        .focus_default(p)
        .child(glyph)
}

pub(super) fn tier_color(tier: Tier) -> Color {
    Color::srgb(match tier {
        Tier::Low => 0x9ece6a,
        Tier::Med => 0xe0af68,
        Tier::High => 0xf7768e,
    })
}

fn item(u: &State, p: &Pal, at: usize, it: &Item, inside: bool, vertical: bool, percent: bool) -> El {
    let mut cell = row()
        .key(format!("usage-{at}"))
        .role("img")
        .label(it.title.clone())
        .help(it.title.clone())
        .h(if vertical { 14.0 } else { 24.0 })
        .pl(if vertical { 5.0 } else { 6.0 })
        .pr(if vertical { 6.0 } else { 7.0 })
        .gap(if vertical { 4.0 } else { 5.0 })
        .radius(7.0)
        .center_y();
    if !inside {
        cell = cell.child(provider_icon(u, p, it, if vertical { 11.0 } else { 12.0 }));
    }
    if percent {
        cell = cell.child(text(format!("{:.0}%", it.used_percent.max(0.0))).font(PERCENT).color(p.faint).a11y_hidden());
    }
    cell.child(gauge(u, p, it, inside, vertical))
}

/// The bridge's icon for the provider once it has arrived, else the built-in mark.
pub(super) fn provider_icon(u: &State, p: &Pal, it: &Item, size: f32) -> El {
    let art = it.icon.as_ref().and_then(|path| u.icons.get(path));
    if let Some(Art::Ready(images)) = art {
        let image = &images[usize::from(!p.dark)];
        if image.error().is_none() {
            return el().size(size, size).pixels_fit(image.pixels(), SurfaceFit::Fit).a11y_hidden();
        }
    }
    icon(mark(&it.provider), size).color(p.text)
}

/// The mark of `provider`, or of the family its id starts with (`openai-codex`: `openai`).
fn mark(provider: &str) -> &'static Icon {
    // omp's id for NanoGPT has no hyphen; the mark's does.
    let mut id = if provider == "nanogpt" { "nano-gpt" } else { provider };
    loop {
        if let Some(mark) = opencode_ui::provider_mark::named(id) {
            return mark;
        }
        match id.rsplit_once('-') {
            Some((head, _)) => id = head,
            None => return &opencode_ui::provider_mark::CUSTOM,
        }
    }
}

fn gauge(u: &State, p: &Pal, it: &Item, inside: bool, vertical: bool) -> El {
    let color = tier_color(it.tier);
    let fill = (it.fill_percent / 100.0).clamp(0.0, 1.0);
    let (w, h, icon_size) = match (it.style, vertical) {
        (Gauge::Bar, false) => (40.0, if inside { 14.0 } else { 7.0 }, 11.0),
        (Gauge::Bar, true) => (18.0, if inside { 11.0 } else { 5.0 }, 9.0),
        (Gauge::Battery, false) => (14.0, 22.0, 10.0),
        (Gauge::Battery, true) => (10.0, 13.0, 7.0),
        (Gauge::Circle, false) => (24.0, 24.0, 12.0),
        (Gauge::Circle, true) => (13.0, 13.0, 7.0),
    };
    let mut out = el().size(w, h).a11y_hidden();
    match it.style {
        Gauge::Bar => {
            out = out.radius(h / 2.0).fill(p.border).box_shadow(crate::palette::Pal::ring_in(color.alpha(0.22)));
            if fill > 0.0 {
                out = out.child(el().absolute(0.0, 0.0).size(w * fill, h).radius(h / 2.0).fill(color));
            }
        }
        Gauge::Battery => {
            out = out
                .radius(if vertical { 3.0 } else { 4.0 })
                .fill(p.border)
                .box_shadow(crate::palette::Pal::ring_in(color.alpha(0.22)))
                .child(el().absolute((w - 6.0) / 2.0, 1.0).size(6.0, 1.5).radius(1.0).fill(color.alpha(0.8)));
            // A battery shows what remains.
            let level = (h - 5.0) * (1.0 - fill);
            if level > 0.0 {
                out = out.child(el().absolute(2.0, h - 2.0 - level).size(w - 4.0, level).radius(2.0).fill(color));
            }
        }
        Gauge::Circle => {
            let stroke = w * 3.5 / 36.0;
            let r = w * 15.0 / 36.0;
            // Clockwise from twelve o'clock.
            let ring = |turns: f32, color: Color| {
                let steps = (48.0 * turns).ceil() as usize;
                let points: Vec<[f32; 2]> = (0..=steps)
                    .map(|i| {
                        let a = std::f32::consts::TAU * turns * i as f32 / steps as f32;
                        [w / 2.0 + r * a.sin(), w / 2.0 - r * a.cos()]
                    })
                    .collect();
                Shape::new().view_box(w, w).stroke_with(points, false, stroke, LineCap::Round, color)
            };
            out = out.shape(ring(1.0, p.border));
            if fill > 0.0 {
                out = out.child(el().absolute(0.0, 0.0).size(w, h).shape(ring(fill, color)));
            }
        }
    }
    if inside {
        let at = provider_icon(u, p, it, icon_size);
        out = out.child(el().absolute((w - icon_size) / 2.0, (h - icon_size) / 2.0).size(icon_size, icon_size).child(at));
    }
    out
}
