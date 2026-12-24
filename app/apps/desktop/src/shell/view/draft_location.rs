//! Where a new session starts, under the composer: Desktop's `NewSessionLocation`
//! (`new-session/view.tsx:274-463`). The project, which opens the project picker, and the
//! folder, faint at the end, cut in the middle on a separator when it doesn't fit.

use std::cell::RefCell;
use std::rc::Rc;

use opencode_kit::path;

use super::*;
use opencode_i18n::t;

/// Text-shaping invalidation key for [`PathFit`]. Pinned `rune` does not publicly expose
/// `TextSystem::text_epoch` on `Cx` or `rune::text`, so `font_epoch()` is paired with locale,
/// the system-fonts toggle, readability stamp, and sanitized display scale.
#[derive(Clone, Copy, PartialEq, Eq)]
struct PathFitKey {
    locale: &'static str,
    readability: u16,
    font_epoch: u64,
    system_fonts: bool,
    scale_bits: u32,
}

/// Pre-shaped `(threshold_w, candidate)` breakpoints for one draft directory, ordered widest-first.
struct PathFit {
    dir: String,
    key: PathFitKey,
    breakpoints: Rc<[(f32, String)]>,
    minimum: f32,
}

thread_local! {
    static PATH_FIT: RefCell<Option<Rc<PathFit>>> = const { RefCell::new(None) };
}

/// The row (`view.tsx:321`): at least 36 tall, 8 in and 6 from the end, 12 between the
/// pickers and the folder. `show_folder` is `width > 560.0`: at 560 or less the folder goes
/// (`@max-[560px]:hidden`).
pub(in crate::shell::view) fn location(s: &App, p: &Pal, show_folder: bool) -> El {
    let dir = s.draft_dir();
    let source = s.draft_branch_dir();
    let project = s.draft_project();
    let projectless = dir.is_empty() || path::is_scratch(dir);
    // Nothing chosen yet asks for a project; a temporary folder says it is in none.
    let name = if dir.is_empty() { t!("session.new.project.trigger.tooltip").to_owned() } else { project_or_dir(project, dir) };
    // Desktop's `TRIGGER`: 28 tall, 6 in and 8 from the end, 4 pt corners, muted words that
    // turn base under the pointer with the hover overlay. It opens the location dialog on its
    // projects (`view.tsx:127`).
    let button = trigger(p, "project", t!("session.new.project.trigger.tooltip"))
        .help(t!("session.new.project.trigger.tooltip"))
        .help_keys(crate::keymap::Bind::SelectProject.keycaps())
        .hover(p.hover)
        .press(p.pressed)
        .on_press(|s: &mut App, tx: &mut Tx| {
            tx.instant();
            s.open_project_switcher();
        })
        .child(if projectless { icon(&ic::FOLDER, 16.0).color(p.icon_muted) } else { crate::icons::badge(s, p, project, &name) })
        .child(text(name.clone()).font(UI).color(p.muted).group_color(p.text).truncate_fade())
        .child(icon(&ic::CHEVRON_DOWN, 16.0).color(p.icon_muted));
    let server = crate::servers::runtime::active(s);
    let pickers = row()
        .key("location-pickers")
        .shrink()
        .min_w(0.0)
        .py(6.0)
        .center_y()
        // A remote server says which one the folder of no project is on.
        .children((projectless && !server.is_sidecar()).then(|| {
            let label = crate::servers::runtime::label(server);
            row().key("projectless-server").h(28.0).px(6.0).gap(6.0).center_y().shrink().min_w(0.0)
                .child(icon(&ic::SERVER, 16.0).color(p.icon_muted))
                .child(text(label).font(UI).color(p.muted).truncate_fade())
        }))
        .child(button)
        // Leaves the project: the draft starts in a temporary folder of its own.
        .children((!projectless).then(|| {
            trigger(p, "project-clear", t!("navigation.section.noProject"))
                .px(4.0)
                .help(t!("navigation.section.noProject"))
                .hover(p.hover)
                .press(p.pressed)
                .on_press(|s: &mut App, tx: &mut Tx| {
                    tx.instant();
                    s.start_scratch(crate::start_location::Scratch::Clear, tx);
                })
                .child(icon(&ic::XMARK_SMALL, 16.0).color(p.icon_muted))
        }));
    row()
        .key("location")
        .w_full()
        .min_h(36.0)
        .pl(8.0)
        .pr(6.0)
        .gap(12.0)
        .center_y()
        .child(pickers)
        .children((show_folder && !projectless).then(|| folder(p, source)))
}

/// A picker in the row, before its look: Desktop's `TRIGGER` (`view.tsx:274-275`).
fn trigger(p: &Pal, key: &str, label: &str) -> El {
    row().key(key).role("button").label(label.to_owned()).focus_default(p).hover_group_focus().h(28.0).pl(6.0).pr(8.0).gap(6.0).center_y().radius(4.0).shrink().min_w(0.0)
}

/// The folder at the row's end, as the server names it (`view.tsx:420-460`): it keeps at
/// least half the row or its shortest cut, and shows as much of its start as fits. The path
/// reads left to right in every language, at the end of its own left-to-right box (`dir="ltr"`,
/// `view.tsx:443-454`).
fn folder(p: &Pal, dir: &str) -> El {
    let fit = path_fit(dir);
    let idx = if fit.breakpoints.len() <= 1 {
        0
    } else {
        let breakpoints = Rc::clone(&fit.breakpoints);
        rune::memo::layout_with("location-path", move |r| {
            if !r[2].is_finite() || r[2] < 0.0 {
                return 0;
            }
            let avail = r[2] - 6.0;
            if avail <= 0.0 {
                return 0;
            }
            breakpoints
                .iter()
                .position(|(threshold, _)| *threshold <= avail)
                .unwrap_or(breakpoints.len() - 1)
        })
        .unwrap_or(0)
    };
    let shown = fit.breakpoints[idx].1.clone();
    let min_cap = if fit.minimum.is_finite() && fit.minimum > 0.0 {
        fit.minimum.ceil() + 6.0
    } else {
        6.0
    };
    let min_cap_bits = min_cap.to_bits();
    let min_w = f32::from_bits(
        rune::memo::layout_with("location", move |r| {
            if !r[2].is_finite() || r[2] < 0.0 {
                return min_cap_bits;
            }
            let capped = (0.5 * r[2]).round().min(min_cap);
            (if capped == 0.0 { 0.0_f32 } else { capped }).to_bits()
        })
        .unwrap_or(min_cap_bits),
    );
    let path = row()
        .key("location-path-ltr")
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .justify_end()
        .center_y()
        .dir(rune::Direction::Ltr)
        .child(open_folder(p, dir, shown));
    row()
        .key("location-path")
        .grow(1.0)
        .shrink()
        .min_w(min_w)
        .pr(6.0)
        .justify_end()
        .center_y()
        .child(path)
}

/// The folder's words, which open it in the system's file manager.
fn open_folder(p: &Pal, dir: &str, shown: String) -> El {
    let words = text(shown).font(UI).color(p.faint).group_color(p.text).truncate_head();
    let button = row().key("location-open").shrink().min_w(0.0).center_y().child(words);
    // A browser page has no file manager to open.
    #[cfg(not(target_arch = "wasm32"))]
    let button = {
        let dir = dir.to_owned();
        button
            .role("button")
            .label(dir.clone())
            .hover_group_focus()
            .focus_default(p)
            .cursor(rune::Cursor::Pointer)
            .on_press(move |s: &mut App, _: &mut Tx| {
                let Err(e) = crate::view::location_card::reveal_target(s, &dir).and_then(|t| crate::view::location_card::reveal(&t)) else {
                    return;
                };
                crate::status_toast::fail(s, t!("common.requestFailed"), e);
            })
    };
    button
}

fn path_fit(dir: &str) -> Rc<PathFit> {
    let scale = session_view::scroller::device_scale();
    let key = PathFitKey {
        locale: opencode_i18n::locale().id(),
        readability: opencode_ui::readability::stamp(),
        font_epoch: rune::text::font_epoch(),
        system_fonts: rune::text::system_fonts_enabled(),
        scale_bits: if scale.is_finite() && scale > 0.0 { scale.to_bits() } else { 0 },
    };
    PATH_FIT.with_borrow_mut(|slot| {
        if let Some(cached) = slot.as_ref()
            && cached.key == key
            && cached.dir == dir
        {
            return Rc::clone(cached);
        }
        let built = Rc::new(build_path_fit(dir, key));
        *slot = Some(Rc::clone(&built));
        built
    })
}

fn write_candidate(buf: &mut String, parts: &[&str], lead: usize, sep: &str) {
    buf.clear();
    for &part in &parts[..lead] {
        buf.push_str(part);
        buf.push_str(sep);
    }
    buf.push('…');
    for &part in &parts[parts.len() - 2..] {
        buf.push_str(sep);
        buf.push_str(part);
    }
}

/// Desktop's `fitPath` (`view.tsx:251-272`): pre-shapes every candidate breakpoint from the full
/// path down to the shortest `lead/…/parent/leaf` cut, plus the shortest cut's width.
fn build_path_fit(value: &str, key: PathFitKey) -> PathFit {
    let sep = if value.contains('/') { "/" } else { "\\" };
    let parts: Vec<&str> = value.split(sep).collect();
    let w = |t: &str| super::narrow::text_w(t, UI);
    let first = if parts.first() == Some(&"") { 2 } else { 1 };
    let n = parts.len();
    let full_w = w(value);
    if n <= 2 + first {
        return PathFit {
            dir: value.to_owned(),
            key,
            breakpoints: Rc::from(vec![(full_w, value.to_owned())]),
            minimum: full_w,
        };
    }
    let mut breakpoints = Vec::with_capacity((n - 2 - first) + 1);
    breakpoints.push((full_w, value.to_owned()));
    let mut buf = String::with_capacity(value.len() + '…'.len_utf8());
    for lead in (first..=n - 3).rev() {
        write_candidate(&mut buf, &parts, lead, sep);
        breakpoints.push((w(&buf), buf.clone()));
    }
    let minimum = breakpoints.last().map_or(full_w, |(cand_w, _)| *cand_w);
    PathFit {
        dir: value.to_owned(),
        key,
        breakpoints: Rc::from(breakpoints),
        minimum,
    }
}
