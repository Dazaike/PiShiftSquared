//! What pressing a provider's row in the sidebar strip opens: each of that provider's accounts,
//! never combined, with its quota windows. It sits over the strip, as wide as it, so it stays in
//! the sidebar.

use rune::{Align, Cx, El, KeyEvent, Side, TextStyle, Tx, col, row, text};

use super::{Limit, Section, USAGE, strip};
use crate::App;
use crate::palette::Pal;

/// The sidebar strip's key.
pub(super) const ANCHOR: &str = "usage-dock";

const NAME: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const SMALL: TextStyle = TextStyle::new(11.0, 440.0).lh(14.0).features("\"tnum\"");

/// Opens `provider`'s popup, or closes it when it's the one showing.
pub(super) fn toggle(s: &mut App, provider: &str, tx: &mut Tx) {
    let u = super::state_mut(s);
    let open = u.open.as_deref() != Some(provider);
    u.open = open.then(|| provider.to_owned());
    u.rev += 1;
    crate::popover::motion::toggled(&s.diag.knobs, tx, open);
}

pub(super) fn close(s: &mut App) {
    let u = super::state_mut(s);
    if u.open.take().is_some() {
        u.rev += 1;
    }
}

pub(super) fn key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if ev.key != rune::Key::Escape || s.kernel.slots.untracked(&USAGE).open.is_none() {
        return false;
    }
    close(s);
    crate::popover::motion::closing(&s.diag.knobs, tx);
    true
}

/// The scrim and the popup over it.
pub(super) fn view(s: &App, cx: &mut Cx<App>) -> Vec<El> {
    let p = &crate::palette::pal(s.dark(cx));
    let u = s.kernel.slots.get(&USAGE);
    let Some(provider) = u.open.as_deref() else { return Vec::new() };
    let Some(data) = u.data.as_ref() else { return Vec::new() };
    let Some(shown) = data.strip.iter().find(|i| i.provider == provider) else { return Vec::new() };
    // The strip's own width, so the popup never reaches past the sidebar.
    let Some(width) = cx.layout_with(ANCHOR, |r| r[2]) else { return Vec::new() };

    let accounts = data.sections.iter().filter(|a| a.provider() == provider);
    let count = accounts.clone().count();
    let header = row()
        .key("usage-popup-head")
        .w_full()
        .h(32.0)
        .px(10.0)
        .gap(8.0)
        .center_y()
        .child(strip::provider_icon(u, p, shown, 14.0))
        .child(text(shown.provider_name.clone()).font(NAME).color(p.text).truncate().grow(1.0).shrink().min_w(0.0))
        .children((count > 1).then(|| text(format!("{count} accounts")).font(SMALL).color(p.faint)));
    let mut list = col().key("usage-popup-accounts").w_full().px(10.0).pb(10.0).gap(10.0);
    if let Some(error) = u.error.as_ref().or(data.error.as_ref()) {
        list = list.child(text(error.clone()).key("usage-popup-error").font(SMALL).color(p.faint).w_full());
    }
    if count == 0 {
        list = list.child(text("No account details.").key("usage-popup-empty").font(SMALL).color(p.faint));
    }
    for (at, section) in accounts.enumerate() {
        list = list.child(crate::popover::divider(p, &format!("usage-popup-line-{at}"))).child(account(p, at, section));
    }
    let scroll = session_view::scroller::scroller(format!("usage-popup-scroll-{provider}"))
        .build::<App>(p, col().w_full().shrink().min_h(0.0), list);
    let surface = crate::popover::surface::<App>(p, crate::popover::MENU, format!("usage-popup-{provider}"), format!("{} usage", shown.provider_name))
        .role("dialog")
        .w(width)
        .child(header)
        .child(scroll);

    let scrim = crate::popover::scrim::<App>("usage-popup-scrim", |s: &mut App, _: &mut Tx| close(s))
        .press_focuses_below()
        .on_secondary_press(|s: &mut App, _: rune::PointerPress, tx: &mut Tx| {
            tx.instant();
            close(s);
        });
    let popup = crate::popover::place(&s.diag.knobs, surface, ANCHOR, Side::Top, Align::Start, 6.0).anchored_margin(4.0);
    vec![scrim, popup]
}

fn account(p: &Pal, at: usize, section: &Section) -> El {
    let name = section.account.clone().unwrap_or_else(|| format!("Account {}", at + 1));
    let block = col()
        .key(format!("usage-account-{at}"))
        .role("group")
        .label(name.clone())
        .w_full()
        .gap(8.0)
        .child(text(name.clone()).help(name).font(NAME).color(p.text).w_full().min_w(0.0).truncate());
    if section.limits.is_empty() {
        return block.child(text("No rate limit on this account.").font(SMALL).color(p.faint).w_full());
    }
    block.children(section.limits.iter().enumerate().map(|(i, limit)| window(p, i, limit)))
}

fn window(p: &Pal, at: usize, limit: &Limit) -> El {
    col()
        .key(format!("usage-window-{at}"))
        .w_full()
        .gap(3.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(limit.label.clone()).help(limit.title.clone()).font(SMALL).color(p.muted).truncate().grow(1.0).shrink().min_w(0.0))
                .child(text(format!("{:.0}% used", limit.used_percent.max(0.0))).font(SMALL).color(p.text)),
        )
        .child(strip::meter(p, limit.fill_percent, limit.tier).w_full())
        .children(limit.resets_in.as_ref().map(|left| text(format!("resets in {left}")).font(SMALL).color(p.faint)))
}
