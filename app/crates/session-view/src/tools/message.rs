//! A message the agent sent to another agent (omp's `write agent://<id>`).

use rune::{El, col, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::Call;
use crate::palette::Pal;
use crate::style::{UI, UI_MED};

pub(crate) fn card(p: &Pal, c: &Call) -> El {
    let input = &c.summary().input;
    let title = match input.input_name().unwrap_or_default() {
        "all" => opencode_i18n::t!("rune.session.talkedToAll").to_owned(),
        name => opencode_i18n::t!("rune.session.talkedTo", name = name),
    };
    let said = input.description().filter(|s| !s.is_empty()).map(str::to_owned);
    let words = col()
        .child(text(title.clone()).key("name").font(UI_MED).color(p.text).truncate_fade())
        .children(said.map(|said| text(said).key("said").font(UI).color(p.faint).truncate_fade()))
        .shrink()
        .min_w(0.0);
    let card = row()
        .key("message-card")
        .role("group")
        .label(title)
        .h(48.0)
        .px(12.0)
        .gap(10.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .radius(8.0)
        .border(1.0, p.border_muted)
        .fill(p.layer1)
        .child(icon(&ic::SPEECH_BUBBLE, 20.0).color(p.icon_muted))
        .child(words);
    col().key(c.id.to_owned()).w_full().py(crate::style::TRIGGER_INSET).child(row().w_full().min_w(0.0).child(card))
}
