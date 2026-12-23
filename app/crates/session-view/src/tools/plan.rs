//! A proposed plan in the timeline: its file as an attachment, opened in a side panel tab.

use rune::{El, Tx, col, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::Call;
use crate::TimelineHost;
use crate::focus::FocusExt;
use crate::palette::Pal;
use crate::style::{UI, UI_MED};

pub(crate) fn card<S: TimelineHost>(p: &Pal, c: &Call) -> El {
    let name = c.summary().input.input_name().unwrap_or_default().to_owned();
    let words = col()
        .child(text(name.clone()).key("name").font(UI_MED).color(p.text).truncate_fade())
        .child(text("Plan").key("kind").font(UI).color(p.faint))
        .shrink()
        .min_w(0.0);
    let card = row()
        .key("plan-card")
        .role("button")
        .label(name.clone())
        .h(48.0)
        .px(12.0)
        .gap(10.0)
        .center_y()
        .radius(8.0)
        .border(1.0, p.border_muted)
        .fill(p.layer1)
        .hover(p.hover)
        .press(p.pressed)
        .focus_default(p)
        .child(icon(&ic::FILE_DOCUMENT, 20.0).color(p.icon_muted))
        .child(words)
        .on_press(move |s: &mut S, tx: &mut Tx| s.open_plan(&name, tx));
    // The room a tool row's trigger keeps, which the timeline's rhythm measures from; the row
    // around the card keeps it as wide as its words.
    col().key(c.id.to_owned()).w_full().py(crate::style::TRIGGER_INSET).child(row().child(card))
}
