//! The column of short lines in the chat's left gutter: one per loaded prompt, its first line on
//! hover, a press scrolling the timeline to it.

use std::rc::Rc;

use opencode_kit::model::Message;
use opencode_ui::virtual_key::with_prefixed_key;
use session_view::TimelineHost as _;

use super::*;

/// The gutter the lines need beside the column.
const GUTTER_MIN: f32 = 32.0;
const WIDTH: f32 = 24.0;
const PITCH: f32 = 12.0;
const LINE_W: f32 = 14.0;
const LINE_H: f32 = 2.0;
const LABEL_CHARS: usize = 120;

/// `None` when turned off, with fewer than two prompts, in a narrow window, or where the gutter
/// is too thin.
pub(super) fn mount(s: &App, p: &Pal, shown: &str, content_w: f32) -> Option<El> {
    if !s.settings.message_lines || s.narrow() {
        return None;
    }
    let [width, _] = rune::memo::layout_size("timeline-area")?;
    if (width - content_w) / 2.0 < GUTTER_MIN {
        return None;
    }
    let list = crate::message_nav::prompt_list(s, shown);
    if list.len() < 2 {
        return None;
    }
    let inputs = (shown, list.len(), list.first().map(|e| e.0.as_str()), list.last().map(|e| e.0.as_str()), p.theme, p.generation);
    Some(with_prefixed_key("prompt-rail-", shown, |key| {
        rune::region_with(key, inputs, || rail(s, p, shown, &list))
    }))
}

fn rail(s: &App, p: &Pal, shown: &str, list: &[(String, String)]) -> El {
    let messages = s.transcript(shown).map_or(&[][..], |t| &t.messages);
    let mut at = messages.iter();
    let session: Rc<str> = shown.into();
    let lines = list.iter().map(|(id, _)| {
        // Both run top to bottom, so one pass over the transcript finds every prompt's text.
        let label = at
            .find_map(|m| match m {
                Message::User { id: mid, text } if mid == id => Some(first_line(&text.prefix(800))),
                _ => None,
            })
            .unwrap_or_default();
        let (session, id) = (Rc::clone(&session), id.clone());
        with_prefixed_key("prompt-line-", &id.clone(), |k| row().key(k))
            .role("button")
            .label(label.clone())
            .help(label)
            .w(WIDTH)
            .h(PITCH)
            .min_h(2.0 * LINE_H)
            .shrink()
            .center()
            .radius(6.0)
            .focus_default(p)
            .hover(p.hover)
            .press(p.pressed)
            .on_press(move |app: &mut App, tx: &mut Tx| {
                let server = crate::servers::runtime::active(app).clone();
                crate::plugin_host::services::timeline::scroll_to_message(app, server, session.to_string(), id.clone(), true, tx);
            })
            .child(el().size(LINE_W, LINE_H).shrink().radius(LINE_H / 2.0).fill(p.muted).a11y_hidden())
    });
    col()
        .pin(Some(4.0), Some(session_view::style::HEADER_H), None, Some(0.0))
        .w(WIDTH)
        .justify_center()
        .children(lines)
}

fn first_line(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default();
    match line.char_indices().nth(LABEL_CHARS) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line.to_owned(),
    }
}
