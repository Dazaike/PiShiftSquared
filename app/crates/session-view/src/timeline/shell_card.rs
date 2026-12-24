//! A running command under the status line, as omp's terminal draws it: the script's rows with
//! the one running marked (chains, loops and their variables, what each step took), the latest
//! output and the time so far. The bridge sends it as the call's `view` (`omp-shell.ts`).

use opencode_ui::virtual_key::with_u64_key;
use rune::{El, col, el, row, text};
use serde_json::Value;

use crate::palette::Pal;
use crate::style::{TOOL_CODE, UI};

/// Rows listed at once; a longer script scrolls with the one running.
const ROWS_SHOWN: usize = 12;
/// How far one level of a block or chain indents.
const INDENT: f32 = 16.0;

#[derive(Hash)]
pub(super) struct ShellCard {
    title: String,
    rows: Vec<Row>,
    output: Option<String>,
    /// Output lines above those sent.
    earlier: u64,
    elapsed_ms: u64,
}

#[derive(Hash)]
struct Row {
    depth: u64,
    text: String,
    active: bool,
    failed: bool,
    note: Option<String>,
}

impl ShellCard {
    /// `None` until the call has a `view`: one over at once never gets one.
    pub(super) fn read(title: &str, view: &Value) -> Option<Self> {
        let rows = view["rows"]
            .as_array()?
            .iter()
            .filter_map(|row| {
                Some(Row {
                    depth: row["depth"].as_u64().unwrap_or(0),
                    text: row["text"].as_str()?.to_owned(),
                    active: row["active"].as_bool().unwrap_or(false),
                    failed: row["failed"].as_bool().unwrap_or(false),
                    note: row["note"].as_str().map(str::to_owned),
                })
            })
            .collect();
        Some(Self {
            title: title.to_owned(),
            rows,
            output: view["output"].as_str().map(str::to_owned),
            earlier: view["earlier"].as_u64().unwrap_or(0),
            elapsed_ms: view["elapsedMs"].as_u64().unwrap_or(0),
        })
    }
}

/// A line of the card's frame, with the words set into it.
fn rule(p: &Pal, key: &'static str, words: String) -> El {
    let line = |key: &'static str| el().key(key).h(1.0).fill(p.border_muted);
    let words = (!words.is_empty()).then(|| text(words).key("words").font(UI).color(p.muted).truncate_fade().shrink().min_w(0.0));
    row().key(key).w_full().gap(8.0).center_y().child(line("lead").w(12.0)).children(words).child(line("rest").grow(1.0))
}

pub(super) fn view(p: &Pal, card: &ShellCard) -> El {
    let running = card.rows.iter().position(|row| row.active).unwrap_or(0);
    let end = (running.saturating_sub(5) + ROWS_SHOWN).min(card.rows.len());
    let start = end.saturating_sub(ROWS_SHOWN);
    let note = |key: &'static str, words: String| text(words).key(key).font(UI).color(p.faint).px(12.0);
    let rows = card.rows[start..end].iter().enumerate().map(|(i, line)| {
        let (mark, ink) = if line.active {
            ("\u{25b8}", p.accent)
        } else if line.failed {
            ("\u{2715}", p.danger)
        } else {
            ("", p.faint)
        };
        let code = crate::tools::shell_code::ink(p, &line.text, if line.active { p.text } else { p.muted })
            .opacity(if line.active { 1.0 } else { crate::tools::shell_code::PREVIEW_OPACITY })
            .truncate_fade()
            .shrink()
            .min_w(0.0);
        let took = line.note.clone().map(|words| text(words).key("note").font(UI.features("\"tnum\"")).color(p.faint));
        with_u64_key("shell-row-", (start + i) as u64, |k| row().key(k))
            .w_full()
            .px(12.0)
            .center_y()
            .child(text(mark).key("mark").font(UI).color(ink).w(14.0))
            .child(el().key("indent").w(line.depth as f32 * INDENT))
            .child(code)
            .children(took.map(|took| took.ml(12.0)))
    });
    let output = card.output.clone().map(|output| {
        col()
            .key("shell-output")
            .w_full()
            .gap(4.0)
            .child(rule(p, "output-rule", "Output".to_owned()))
            .children((card.earlier > 0).then(|| note("earlier-output", format!("\u{2026} {} earlier lines", card.earlier))))
            .child(text(output).key("words").font(TOOL_CODE).color(p.muted).px(12.0).wrap_anywhere())
    });
    col()
        .key("shell-card")
        .w_full()
        .gap(4.0)
        .py(8.0)
        .radius(8.0)
        .border(1.0, p.accent.alpha(0.45))
        .fill(p.layer1)
        .child(rule(p, "title-rule", card.title.clone()))
        .children((start > 0).then(|| note("earlier", format!("\u{2026} {start} lines above"))))
        .children(rows)
        .children((end < card.rows.len()).then(|| note("later", format!("\u{2026} {} more lines", card.rows.len() - end))))
        .children(output)
        .child(rule(p, "took-rule", format!("\u{23f1} {:.1}s", card.elapsed_ms as f64 / 1000.0)))
}
