//! `ui.ansi`: a read-only screen of ANSI text, such as omp's terminal in PiShift's Terminal panel. The
//! lines go through a VT core sized to hold them all, and are drawn as the live terminal's rows are.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;

use opencode_ui::palette::Pal;
use rune::{Color, El, GridRow, el};
use rune_knobs::Knobs;
use rustc_hash::FxHashMap;
use terminal::{TerminalTheme, VtCore};

use super::metrics::{cell_metrics_at, cell_tracking, terminal_font_style};
use super::rows::grid_row;

/// Screens whose shaped rows are kept: a long chat's parts that are in view, and some to scroll back to.
const KEPT: usize = 128;
/// The columns a screen may have; fewer than omp draws in or more than any pane holds is a mistake.
const COLS: std::ops::RangeInclusive<u16> = 10..=500;

#[derive(Default)]
struct Screens {
    rows: FxHashMap<u64, Vec<Rc<GridRow>>>,
    order: VecDeque<u64>,
}

thread_local! {
    /// The same `GridRow`s are handed back while a screen is unchanged, so they are shaped once.
    static SCREENS: RefCell<Screens> = RefCell::new(Screens::default());
}

/// The columns that fit `width` points of the terminal's font at `scale` device pixels a point.
pub fn ansi_cols(knobs: &Knobs, width: f32, scale: f32) -> u16 {
    let (choice, style) = terminal_font_style(knobs);
    let (cell_w, _) = cell_metrics_at(choice, style, scale);
    ((width / cell_w).floor() as u16).clamp(*COLS.start(), *COLS.end())
}

/// `content`'s lines on a grid `cols` wide, on the terminal's dark background (the colors omp's theme
/// picks are made for one).
pub fn ansi_screen(knobs: &Knobs, p: &Pal, content: &str, cols: u16, scale: f32) -> El {
    let cols = cols.clamp(*COLS.start(), *COLS.end());
    let (choice, style) = terminal_font_style(knobs);
    let (cell_w, cell_h) = cell_metrics_at(choice, style, scale);
    let style = style.tracking(cell_tracking(choice, style, scale)).lh(cell_h);
    let theme = TerminalTheme::opencode_dark();
    let background: Color = theme.bg.to_rune();

    let mut hasher = DefaultHasher::new();
    (content, cols, choice, cell_w.to_bits(), cell_h.to_bits(), scale.to_bits(), rune::text::font_epoch()).hash(&mut hasher);
    p.dark.hash(&mut hasher);
    let key = hasher.finish();

    let rows = SCREENS.with_borrow_mut(|screens| {
        if let Some(rows) = screens.rows.get(&key) {
            return rows.clone();
        }
        let rows: Vec<Rc<GridRow>> = draw(content, cols, theme)
            .iter()
            .map(|row| Rc::new(grid_row(row, p, cell_w, cell_h, scale, style).0))
            .collect();
        screens.rows.insert(key, rows.clone());
        screens.order.push_back(key);
        while screens.order.len() > KEPT {
            if let Some(old) = screens.order.pop_front() {
                screens.rows.remove(&old);
            }
        }
        rows
    });
    el().w_full().fill(background).child(rune::grid(cols, cell_w, cell_h, rows))
}

/// The screen a terminal shows after `content`, one row for each of its lines.
fn draw(content: &str, cols: u16, theme: TerminalTheme) -> Vec<std::sync::Arc<terminal::TerminalRow>> {
    if content.is_empty() {
        return Vec::new();
    }
    let lines = u16::try_from(content.split('\n').count()).unwrap_or(u16::MAX);
    let Ok(mut core) = VtCore::new(cols, lines, 0, theme) else {
        return Vec::new();
    };
    // No autowrap, so a line measured wider than the grid is cut instead of pushing the first rows out;
    // grapheme clusters take the width omp gave them, as in Windows Terminal.
    core.feed(b"\x1b[?7l\x1b[?2027h");
    for (i, line) in content.split('\n').take(usize::from(lines)).enumerate() {
        if i > 0 {
            core.feed(b"\r\n");
        }
        core.feed(line.as_bytes());
    }
    core.snapshot().screen_rows.clone()
}
