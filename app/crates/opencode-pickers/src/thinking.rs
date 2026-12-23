//! The thinking effort: its toolbar button, and PiShift's horizontal slider over it
//! (`thinking-menu.ts`), one stop per level the model offers.

use std::borrow::Cow;
use std::rc::Rc;

use opencode_kit::model::effort_label;
use opencode_ui::palette::Pal;
use opencode_ui::popover::{self as pop, MENU};
use rune::{
    Align, Color, Cursor, Drag, Easing, Edge, El, Key, KeyEvent, LoopSpec, Phase, Shadow, Side, Spring, SpringPair,
    TextStyle, Transition, Tx, el, row, text,
};

use super::chrome::accent;
use super::view::{DROP_GAP, opens_above};
use super::{Kind, PickerHost, menu};

const LABEL: TextStyle = TextStyle::new(9.5, 600.0).lh(12.0).tracking(0.01);
const WIDTH: f32 = 272.0;
const PAD_X: f32 = 10.0;
const TRACK_W: f32 = WIDTH - 2.0 * PAD_X;
/// The track's height, and the thumb's size.
const TRACK_H: f32 = 32.0;
const DOT: f32 = 7.0;
const LABEL_W: f32 = 48.0;
/// Upright: the track's length, the popover's side padding, and the room between names and track.
const TRACK_V: f32 = 180.0;
const PAD_V: f32 = 10.0;
const LABEL_GAP: f32 = 8.0;
/// The signal bars' width in the button.
pub const BARS_W: f32 = 14.0;

/// The slider's pointer state.
#[derive(Default)]
pub struct Slider {
    /// The level under the pointer while it's down; chosen when it lets go.
    held: Option<usize>,
    /// Whether the level last went up, while the popover is open; none until it changes.
    up: Option<bool>,
}

impl Slider {
    pub(crate) fn reopen(&mut self) {
        *self = Self::default();
    }
}

/// The stop nearest `at`, of stops `0..=last`.
fn nearest(at: f32, last: usize) -> usize {
    (at * last as f32).round() as usize
}

/// What a level is called: `off` is `Off`, `minimal` is `Min`.
pub fn label(level: &str) -> Cow<'static, str> {
    Cow::Borrowed(match level {
        "off" => "Off",
        "minimal" => "Min",
        "low" => "Low",
        "medium" => "Medium",
        "high" => "High",
        "xhigh" => "XHigh",
        "max" => "Max",
        other => return Cow::Owned(effort_label(other)),
    })
}

/// The button's words for the level shown.
pub fn button_words(level: &str) -> String {
    format!("Thinking: {}", label(level))
}

/// Four bars, lit up to the level's place among the model's levels (none for `off`).
fn bars(p: &Pal, levels: &[String], level: &str) -> El {
    let at = levels.iter().position(|l| l == level).unwrap_or(0);
    let lit = if level == "off" { 0 } else { ((at + 1) * 4).div_ceil(levels.len().max(1)) };
    el().size(BARS_W, 12.0).a11y_hidden().children((0..4).map(|i| {
        let h = 4.0 + i as f32 * 8.0 / 3.0;
        el().absolute(i as f32 * 4.0, 12.0 - h)
            .size(2.0, h)
            .radius(1.0)
            .fill(if i < lit { p.icon } else { p.icon_faint.alpha(0.5) })
            // Each bar lights a little after the one before it.
            .motion(Spring::new(0.18 + 0.1 * i as f32, 0.3))
    }))
}

/// `Thinking: <Level>` with its signal bars; `compact` leaves only the bars.
pub fn trigger<S: PickerHost>(s: &S, p: &Pal, compact: bool) -> El {
    let open = s.pickers().open() == Some(Kind::Effort);
    let level = s.shown_effort().unwrap_or_default();
    let words = button_words(&level);
    let glyph = bars(p, &s.effort_levels(), &level);
    let face = if compact {
        row().key(Kind::Effort.key()).role("button").size(28.0, 28.0).center().radius(6.0).hover(p.hover).press(p.pressed).child(glyph)
    } else {
        // Keyed by its words, so a new level rolls in over the old one.
        let content = row().gap(6.0).center_y().child(glyph).child(
            text(words.clone())
                .key(words.clone())
                .font(crate::view::BUTTON)
                .color(if open { p.text } else { p.muted })
                .truncate_fade()
                .transition(Transition::roll(Edge::Bottom)),
        );
        crate::chrome::ghost_with(p, Kind::Effort.key(), content, false, open)
    };
    crate::view::wrap(s, p, Kind::Effort, &words, face)
}

pub(crate) fn layer<S: PickerHost>(s: &S, p: &Pal) -> Vec<El> {
    let levels: Rc<[String]> = s.effort_levels().into();
    let level = s.shown_effort().unwrap_or_default();
    let selected = levels.iter().position(|l| *l == level).unwrap_or(0);
    let vertical = s.picker_effort_vertical();
    let above = opens_above(Kind::Effort.key(), if vertical { 200.0 } else { 70.0 });
    let surface = pop::surface::<S>(p, MENU, "picker-effort", Kind::Effort.choose_label()).pb(10.0);
    let surface = if vertical {
        surface.w(PAD_V + LABEL_W + LABEL_GAP + TRACK_H + PAD_V).pt(10.0).px(PAD_V).radius(20.0)
    } else {
        // The names stand above the track, this much of the padding.
        surface.w(WIDTH).pt(26.0).px(PAD_X).radius(18.0)
    };
    let surface = surface
        .focusable(true)
        .tab_index(-1)
        .no_focus_ring()
        .on_key(|s: &mut S, ev, tx| s.picker_key(ev, tx))
        .child(track::<S>(p, levels, selected, &s.pickers().effort_slider, vertical));
    let side = if above { Side::Top } else { Side::Bottom };
    vec![
        pop::scrim_with::<S>("picker-dismiss", |s: &S| s.knobs(), |s: &mut S, tx| {
            s.close_picker_with(menu::CloseReason::Outside, tx);
            tx.animated();
        })
        .press_on_down()
        .press_focuses_below(),
        // Lined up on the button's end, which stays put while its words change length.
        pop::place(s.knobs(), surface, Kind::Effort.key(), side, Align::End, DROP_GAP)
            .transition(pop::motion::drop_in(above))
            .enter_in_instant(),
    ]
}

/// Bubbles drifting along the fill, `length` long: PiShift's default fill effect. Each is how far
/// across the track it rides, its size, seconds to cross and head start, so they never line up.
fn bubbles(length: f32, vertical: bool) -> impl Iterator<Item = El> {
    const BUBBLES: [(f32, f32, f64, f64); 4] = [(5.0, 4.5, 2.2, 0.0), (21.0, 3.0, 1.7, 0.7), (12.0, 3.5, 2.7, 1.5), (17.0, 2.5, 1.9, 0.35)];
    BUBBLES.iter().enumerate().map(move |(i, &(across, size, period, delay))| {
        // A layer as long as the fill slides along it, carrying its bubble.
        let (from, to, x, y) = if vertical {
            ([0.0, 0.0], [0.0, -1.0], across, length - size)
        } else {
            ([-size / length, 0.0], [1.0, 0.0], 0.0, across)
        };
        let mut drift = LoopSpec::slide(period, from, to).easing(Easing::LINEAR);
        drift.delay = delay;
        // In step with the drift: faint at both ends, brightest half way.
        let fade = LoopSpec::opacity(period, delay, 0.0, 1.0);
        let bubble = el()
            .key("bubble")
            .absolute(x, y)
            .size(size, size)
            .radius(size / 2.0)
            .fill(Color::WHITE.alpha(0.6))
            .box_shadow(Shadow { blur: 6.0, color: Color::WHITE.alpha(0.35), ..Shadow::default() })
            .looping(fade);
        let (w, h) = if vertical { (TRACK_H, length) } else { (length, TRACK_H) };
        el().key(format!("thinking-bubble-{i}")).absolute(0.0, 0.0).size(w, h).looping(drift).a11y_hidden().child(bubble)
    })
}

/// The slider, its first level at the left, or at the bottom when `vertical`.
fn track<S: PickerHost>(p: &Pal, levels: Rc<[String]>, selected: usize, slider: &Slider, vertical: bool) -> El {
    let last = levels.len().saturating_sub(1);
    let stop = |i: usize| if last == 0 { 0.0 } else { i as f32 / last as f32 };
    // The thumb only ever rests on a stop; it glides between them.
    let current = slider.held.unwrap_or(selected);
    let length = if vertical { TRACK_V } else { TRACK_W };
    // The thumb and the dots' centres run from half a thumb in to half a thumb short of the end.
    let travel = length - TRACK_H;
    let reach = travel * stop(current);
    // A box `len` long whose near edge is `from` the first level's end, as this way up places it.
    let along = move |from: f32, len: f32| if vertical { [0.0, length - from - len] } else { [from, 0.0] };
    let sized = move |len: f32| if vertical { [TRACK_H, len] } else { [len, TRACK_H] };
    let ink = if p.dark { Color::WHITE } else { Color::BLACK };
    // PiShift's `cubic-bezier(0.34, 1.45, 0.64, 1)` over 340 ms: a glide that overshoots a little.
    let glide = Spring::new(0.34, 0.3);
    let [x, y] = along(0.0, reach + TRACK_H);
    let [w, h] = sized(reach + TRACK_H);
    let fill = el()
        .key("thinking-fill")
        .absolute(x, y)
        .size(w, h)
        .radius(TRACK_H / 2.0)
        .fill(accent(p))
        .clip_rounded(TRACK_H / 2.0)
        .motion(glide)
        .children(bubbles(reach + TRACK_H, vertical));
    let stops = levels.iter().enumerate().flat_map(|(i, level)| {
        let centre = TRACK_H / 2.0 + travel * stop(i);
        let passed = centre <= reach + TRACK_H / 2.0 + 0.5;
        let on = i == current;
        let inset = (TRACK_H - DOT) / 2.0;
        let [x, y] = along(centre - DOT / 2.0, DOT);
        let dot = el()
            .key(format!("thinking-dot-{level}"))
            .absolute(x + if vertical { inset } else { 0.0 }, y + if vertical { 0.0 } else { inset })
            .size(DOT, DOT)
            .radius(DOT / 2.0)
            .fill(if passed || on { Color::WHITE } else { ink.alpha(0.35) })
            .box_shadow(Shadow { y: 1.0, blur: 2.0, color: Color::BLACK.alpha(0.4), ..Shadow::default() })
            .scale(if on { 1.2 } else if passed { 1.1 } else { 1.0 })
            .scale_motion(Spring::new(0.26, 0.4))
            .motion(glide);
        let words = text(label(level).into_owned())
            // A new key when it becomes current, so it plays its entrance again.
            .key(if on { "on" } else { "off" })
            .font(LABEL)
            .color(if !on {
                ink.alpha(0.4)
            } else if p.dark {
                Color::WHITE
            } else {
                p.text
            });
        // The newly current name slides in from the side it came from, out of a blur.
        let words = match slider.up {
            Some(up) if on => {
                let way = if up { -1.0 } else { 1.0 };
                let (dx, dy) = if vertical { (0.0, -10.0 * way) } else { (14.0 * way, 0.0) };
                words.transition(
                    Transition::asymmetric(Transition::offset(dx, dy).combined(Transition::blur(4.0)), Transition::identity())
                        .springs(SpringPair::new(Spring::new(0.22, 0.0), Spring::NONE)),
                )
            }
            _ => words,
        };
        let lift = if on { 1.0 } else { 0.0 };
        let (x, y) = if vertical {
            (-(LABEL_W + LABEL_GAP) - lift, length - centre - 6.0)
        } else {
            (centre - LABEL_W / 2.0, -16.0 - lift)
        };
        let name = row().key(format!("thinking-label-{level}")).absolute(x, y).size(LABEL_W, 12.0).center_y().motion(Spring::new(0.2, 0.0));
        let name = if vertical { name.justify_end() } else { name.justify_center() };
        [dot, name.child(words)]
    });
    let held = slider.held.is_some();
    let [x, y] = along(reach, TRACK_H);
    let thumb = el()
        .key("thinking-thumb")
        .absolute(x, y)
        .size(TRACK_H, TRACK_H)
        .radius(TRACK_H / 2.0)
        .fill(Color::WHITE)
        .box_shadow(Shadow {
            y: if held { 4.0 } else { 2.0 },
            blur: if held { 12.0 } else { 8.0 },
            color: Color::BLACK.alpha(if held { 0.45 } else { 0.35 }),
            ..Shadow::default()
        })
        .scale(if held { 1.08 } else { 1.0 })
        .scale_motion(Spring::new(0.18, 0.4))
        .motion(glide);
    // The pointer layer over the visuals: the thumb goes to the level nearest the pointer, which
    // is chosen where it lets go.
    let value = levels.get(current).map_or_else(String::new, |l| label(l).into_owned());
    let stops_at = Rc::clone(&levels);
    let [w, h] = sized(length);
    let pointer = el()
        .key("thinking-slider")
        .role("slider")
        .label(format!("Thinking level: {value}"))
        .absolute(0.0, 0.0)
        .size(w, h)
        .cursor(Cursor::Pointer)
        .on_drag(move |s: &mut S, d: &mut Drag, tx: &mut Tx| {
            // A drag's commits land at once unless asked, which would cut every glide short.
            tx.animated();
            let slider = &mut s.pickers_mut().effort_slider;
            if d.cancelled() || last == 0 {
                slider.held = None;
                return;
            }
            let at = if vertical { 1.0 - (d.y - TRACK_H / 2.0) / (d.h - TRACK_H) } else { (d.x - TRACK_H / 2.0) / (d.w - TRACK_H) };
            let next = nearest(at.clamp(0.0, 1.0), last);
            if next != current {
                slider.up = Some(next > current);
            }
            slider.held = (d.phase != Phase::Up).then_some(next);
            if d.phase == Phase::Up {
                set(s, &stops_at[next], tx);
            }
        });
    let track = el()
        .key("thinking-track")
        .size(w, h)
        .radius(TRACK_H / 2.0)
        .fill(ink.alpha(0.06))
        .border(1.0, ink.alpha(0.08))
        // The popover around it lands its changes at once; the slider's move.
        .animated_changes()
        .child(fill)
        .children(stops)
        .child(thumb)
        .child(pointer);
    // Upright, the names stand to its left.
    if vertical { track.ml(LABEL_W + LABEL_GAP) } else { track }
}

fn set<S: PickerHost>(s: &mut S, level: &str, tx: &mut Tx) {
    if s.shown_effort().as_deref() == Some(level) && s.selection().model.variant == level {
        return;
    }
    tx.animated();
    s.apply_selection_for(Kind::Effort, level);
}

/// ← → (and ↓ ↑, Home, End) move the slider; the popover stays open.
pub(crate) fn key<S: PickerHost>(s: &mut S, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if ev.mods != Default::default() {
        return false;
    }
    let levels = s.effort_levels();
    let Some(last) = levels.len().checked_sub(1) else { return false };
    let shown = s.shown_effort();
    let at = levels.iter().position(|l| Some(l) == shown.as_ref()).unwrap_or(0);
    let next = match ev.key {
        Key::Left | Key::Down => at.saturating_sub(1),
        Key::Right | Key::Up => (at + 1).min(last),
        Key::Home => 0,
        Key::End => last,
        _ => return false,
    };
    let slider = &mut s.pickers_mut().effort_slider;
    if next != at {
        slider.up = Some(next > at);
    }
    set(s, &levels[next], tx);
    true
}
