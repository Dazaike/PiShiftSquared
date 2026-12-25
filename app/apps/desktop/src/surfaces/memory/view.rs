//! The memory browser's dialog: a searchable list, and one entry read, rewritten or deleted.

use opencode_ui::dialog as dlg;
use opencode_ui::focus::FocusExt;
use opencode_ui::widgets::danger_surface;
use rune::{Cx, El, Key, KeyEvent, TextStyle, Tx, col, el, row, text};
use rune_kit::{ButtonVariant, Kit, TextArea};

use super::{Detail, Kind, List, MEMORY, Open, SCROLL, SEARCH, Stage, back, change, confirm, edit, load, open_mut, show, state};
use crate::App;
use crate::palette::{Pal, kit};
use crate::widgets::button;

pub(super) const EDITOR: &str = "memory-editor";
const UI: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(19.0);
const NOTE: TextStyle = TextStyle::new(12.0, 440.0).lh(16.0);
const ROW_H: f32 = 44.0;
/// The bank and kind chips, or the open entry's own line.
const SECTION_H: f32 = 32.0;
const FOOTER_H: f32 = 52.0;
/// Characters of an entry drawn; a whole transcript would stall the frame.
const SHOWN: usize = 20_000;

pub(crate) fn layer(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let Some(open) = s.kernel.slots.get(&MEMORY).open.as_deref() else { return Vec::new() };
    let win = cx.layout_size("window").or_else(|| cx.layout_size("zoomed")).unwrap_or([1280.0, 820.0]);
    let size = dlg::DialogSize::Large;
    let height = size.height(win[1]);
    let body_h = (height - dlg::COMPACT_HEAD_H - SECTION_H).max(0.0);
    let (head, section, body, footer) = match &open.detail {
        None => (search(p, open), chips(p, open), scroll(p, body_h, list(p, open)), None),
        Some(detail) => {
            let body_h = (body_h - FOOTER_H).max(0.0);
            let k = kit(p);
            let body = match detail.stage {
                Stage::Editing => editor(s, &k, body_h),
                _ => scroll(p, body_h, reading(p, detail)),
            };
            (title(p, detail), about(p, open, detail), body, Some(footer(p, &k, detail)))
        }
    };
    let card = dlg::CompactCard { dialog: "memory", label: "Memory", search: "memory-search-pad", divider: "memory-divider" };
    let dialog = dlg::compact_dialog_card(p, card, [size.width(win[0]), height], head, Some(section), body)
        .children(footer)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| back(s, tx));
    dlg::compact_modal_layer("memory-scrim", p, size, win, dialog).into()
}

fn scroll(p: &Pal, height: f32, content: El) -> El {
    let viewport = col().w_full().h(height).label("Memory");
    opencode_ui::scroller::scroller(SCROLL).bar(opencode_ui::scroller::Bar::MenuScroll).build::<App>(p, viewport, content)
}

fn search(p: &Pal, open: &Open) -> El {
    let placeholder = "Search memory";
    let input = dlg::compact_search_field(&open.search, p, SEARCH, placeholder)
        .label(placeholder)
        .on_edit_opt(|s: &mut App| open_mut(s).map(|o| &mut o.search))
        .on_input_change(|s: &mut App, _: &mut Tx| load(s, 0))
        .on_input_key(|s: &mut App, ev, tx| key(s, ev, tx));
    dlg::compact_search_row("memory-field", dlg::COMPACT_SEARCH_ROW, dlg::compact_search_icon(p), input, None)
}

fn key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let Some(open) = s.kernel.slots.untracked(&MEMORY).open.as_deref() else { return false };
    let (rows, at) = (open.rows.len(), open.lit);
    match ev.key {
        Key::Escape => back(s, tx),
        Key::Down | Key::Up => {
            if rows == 0 {
                return true;
            }
            let next = if ev.key == Key::Down { (at + 1) % rows } else { (at + rows - 1) % rows };
            tx.scroll_into_view_in(SCROLL, format!("memory-row-{next}"));
            if let Some(open) = open_mut(s) {
                open.lit = next;
            }
        }
        Key::Enter => show(s, at, tx),
        _ => return false,
    }
    true
}

fn chip(p: &Pal, key: String, label: String, on: bool) -> El {
    let chip = row()
        .key(key)
        .role("button")
        .label(label.clone())
        .h(24.0)
        .px(8.0)
        .center()
        .radius(6.0)
        .hover(p.hover)
        .press(p.pressed)
        .focus_default(p)
        .child(text(label).font(UI).color(if on { p.text } else { p.muted }));
    if on { chip.fill(p.pressed) } else { chip }
}

/// Which bank, when there is more than one, and which kind of memory in it.
fn chips(p: &Pal, open: &Open) -> El {
    let mut line = row().key("memory-chips").w_full().h(SECTION_H).px(8.0).gap(4.0).center_y().clip_soft(0.0);
    if open.banks.len() > 1 {
        for bank in &open.banks {
            let id = bank.id.clone();
            let name = if bank.id == "files" { "Files".to_owned() } else { bank.id.clone() };
            let chip = chip(p, format!("memory-bank-{}", bank.id), name, bank.id == open.bank);
            line = line.child(chip.on_press(move |s: &mut App, _: &mut Tx| {
                if let Some(open) = open_mut(s) {
                    // The `files` bank has a single kind; leaving it goes back to memories.
                    if id == "files" {
                        open.kind = Kind::File;
                    } else if open.kind == Kind::File {
                        open.kind = Kind::Memory;
                    }
                    open.bank = id.clone();
                    load(s, 0);
                }
            }));
        }
        line = line.child(el().key("memory-chips-gap").grow(1.0));
    }
    let Some(bank) = open.banks.iter().find(|b| b.id == open.bank) else { return line };
    let kinds = if open.kind == Kind::File {
        vec![(Kind::File, "Files", bank.counts.file)]
    } else {
        vec![
            (Kind::Memory, "Memories", bank.counts.memory),
            (Kind::Summary, "Summaries", bank.counts.summary),
            (Kind::Fact, "Facts", bank.counts.fact),
        ]
    };
    for (kind, name, count) in kinds {
        let chip = chip(p, format!("memory-kind-{}", kind.wire()), format!("{name} {count}"), kind == open.kind);
        line = line.child(chip.on_press(move |s: &mut App, _: &mut Tx| {
            if let Some(open) = open_mut(s) {
                open.kind = kind;
                load(s, 0);
            }
        }));
    }
    line
}

fn note(p: &Pal, words: String) -> El {
    row().key("memory-note").w_full().h(dlg::COMPACT_EMPTY_H).px(16.0).center().child(text(words).font(UI).color(p.muted).wrap())
}

/// An entry's day and where it came from.
fn meta(source: Option<&str>, timestamp: Option<&str>) -> String {
    let day = timestamp.and_then(|t| t.get(..10));
    match (day, source) {
        (Some(day), Some(source)) => format!("{day} · {source}"),
        (day, source) => day.or(source).unwrap_or_default().to_owned(),
    }
}

fn list(p: &Pal, open: &Open) -> El {
    let out = dlg::compact_results_col("memory-results");
    if let List::Failed(error) = &open.list {
        return out.child(note(p, error.clone()));
    }
    if open.rows.is_empty() {
        let query = open.search.text.trim();
        let words = match () {
            () if open.list == List::Loading => "Loading...".to_owned(),
            () if query.is_empty() => "Nothing remembered here yet".to_owned(),
            () => format!("Nothing matching \"{query}\""),
        };
        return out.child(note(p, words));
    }
    let rows = open.rows.iter().enumerate().map(|(at, item)| {
        let lit = at == open.lit;
        let line = col()
            .key(format!("memory-row-{at}"))
            .role("button")
            .label(item.preview.clone())
            .focus_selected(lit)
            .w_full()
            .h(ROW_H)
            .px(8.0)
            .pt(5.0)
            .gap(2.0)
            .radius(6.0)
            .hover(p.hover)
            .focus_default(p)
            .child(text(item.preview.clone()).font(UI).color(p.text).w_full().truncate())
            .child(text(meta(item.entry.source.as_deref(), item.entry.timestamp.as_deref())).font(dlg::COMPACT_TIME_STYLE).color(p.faint).truncate())
            .on_press(move |s: &mut App, tx: &mut Tx| show(s, at, tx));
        if lit { line.fill(p.hover) } else { line }
    });
    let loaded = open.rows.len();
    let more = (loaded < open.total).then(|| {
        let words = if open.list == List::More { "Loading...".to_owned() } else { format!("Load more ({loaded} of {})", open.total) };
        chip(p, "memory-more".to_owned(), words, false).w_full().h(dlg::COMPACT_ROW_H).on_press(move |s: &mut App, _: &mut Tx| {
            if open_mut(s).is_some_and(|o| o.list == List::Ready) {
                load(s, loaded);
            }
        })
    });
    out.children(rows).children(more)
}

fn title(p: &Pal, detail: &Detail) -> El {
    let name = match detail.entry.kind {
        Kind::Memory => "Memory",
        Kind::Summary => "Summary",
        Kind::Fact => "Fact",
        Kind::File => "Memory file",
    };
    let back_button = dlg::dialog_back_button(p, "memory-back").on_press(|s: &mut App, tx: &mut Tx| back(s, tx));
    row().key("memory-title").h(28.0).gap(6.0).center_y().child(back_button).child(text(name).font(dlg::TITLE).color(p.text))
}

fn about(p: &Pal, open: &Open, detail: &Detail) -> El {
    let mut words = meta(detail.entry.source.as_deref(), detail.entry.timestamp.as_deref());
    if open.banks.len() > 1 {
        words = format!("{} · {words}", open.bank);
    }
    row().key("memory-about").w_full().h(SECTION_H).px(14.0).center_y().child(text(words).font(NOTE).color(p.faint).truncate())
}

fn reading(p: &Pal, detail: &Detail) -> El {
    let content = &detail.entry.content;
    let cut = content.char_indices().nth(SHOWN).map(|(at, _)| at);
    let shown = cut.map_or(content.as_str(), |at| &content[..at]);
    let more = cut.map(|at| text(format!("... {} more characters", content[at..].chars().count())).font(NOTE).color(p.faint));
    col().key("memory-content").w_full().px(14.0).pb(12.0).gap(8.0).child(text(shown.to_owned()).font(BODY).color(p.text).wrap().w_full()).children(more)
}

fn editor(s: &App, k: &Kit, height: f32) -> El {
    let area = TextArea::new(&s.kernel.slots.get(&MEMORY).edit)
        .width(None)
        .auto_grow(8, usize::MAX)
        .max_height(height - 8.0)
        .return_inserts_newline(true)
        .label("Memory text")
        .on_edit(|s: &mut App| &mut state(s).edit)
        .on_submit(|s: &mut App, _: &mut Tx| change(s, false))
        .on_key_preview(|s: &mut App, ev: &KeyEvent, tx: &mut Tx| {
            if ev.key != Key::Escape {
                return false;
            }
            back(s, tx);
            true
        })
        .build(k)
        .key(EDITOR);
    col().key("memory-edit").w_full().h(height).px(12.0).child(area)
}

/// The open entry's buttons, or what is being asked or done.
fn footer(p: &Pal, k: &Kit, detail: &Detail) -> El {
    let neutral = |key: &'static str, label: &'static str| button(label, ButtonVariant::Neutral).build(k).key(key);
    let delete = || danger_surface(p, button("Delete", ButtonVariant::Danger).build(k).key("memory-delete"));
    let (words, buttons): (&str, Vec<El>) = match (&detail.stage, detail.entry.kind) {
        (Stage::Loading, _) => ("Loading...", Vec::new()),
        (Stage::Changing, _) => ("Waiting for omp...", Vec::new()),
        (Stage::Editing, _) => (
            "Ctrl+Enter saves",
            vec![
                neutral("memory-cancel", "Cancel").on_press(|s: &mut App, tx: &mut Tx| back(s, tx)),
                button("Save", ButtonVariant::Contrast).build(k).key("memory-save").on_press(|s: &mut App, _: &mut Tx| change(s, false)),
            ],
        ),
        (Stage::Confirming, kind) => (
            match (kind, detail.entry.summarised) {
                (Kind::Summary, _) => "Delete this summary? omp stops recalling it.",
                (_, true) => "Delete this memory? This can't be undone. A summary made from it may still quote it.",
                _ => "Delete this memory? This can't be undone.",
            },
            vec![
                neutral("memory-cancel", "Cancel").on_press(|s: &mut App, tx: &mut Tx| back(s, tx)),
                delete().on_press(|s: &mut App, _: &mut Tx| change(s, true)),
            ],
        ),
        (Stage::Reading, Kind::Memory) => (
            "",
            vec![
                delete().on_press(|s: &mut App, tx: &mut Tx| confirm(s, tx)),
                neutral("memory-edit-button", "Edit").on_press(|s: &mut App, tx: &mut Tx| edit(s, tx)),
            ],
        ),
        (Stage::Reading, Kind::Summary) => ("omp keeps summaries as written.", vec![delete().on_press(|s: &mut App, tx: &mut Tx| confirm(s, tx))]),
        (Stage::Reading, Kind::Fact | Kind::File) => ("Read-only", Vec::new()),
    };
    let (words, color) = match &detail.error {
        Some(error) => (error.clone(), p.danger),
        None => (words.to_owned(), p.muted),
    };
    row()
        .key("memory-footer")
        .w_full()
        .h(FOOTER_H)
        .px(14.0)
        .gap(8.0)
        .center_y()
        .child(el().key("memory-footer-note").grow(1.0).shrink().min_w(0.0).child(text(words).font(NOTE).color(color).wrap()))
        .children(buttons)
}
