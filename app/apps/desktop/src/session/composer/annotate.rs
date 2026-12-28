//! The editor that marks up an attached image before it is sent. Done replaces the attachment
//! with a flattened PNG; the original and its marks stay in memory so the image can be re-edited.

use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};

use opencode_i18n::t;
use opencode_kernel::Slot;
use opencode_kit::async_task::spawn_async;
use opencode_kit::model::Attachment;
use rune::{Color, Cx, El, Phase, Shape, Transition, Tx, el, row};
use rune_kit::ButtonVariant;
use session_view::images::annotate::{self, Mark, Prim, Tool};

use crate::App;

/// Long side of the edited image; keeps the exported PNG under the inline attachment limit.
const MAX_SIDE: u32 = 2048;

#[derive(Default)]
pub(crate) struct Annotate {
    state: State,
    kept: Vec<Kept>,
}

/// What an exported attachment was made from, found again by its bytes.
struct Kept {
    result: Arc<[u8]>,
    source: Attachment,
    marks: Vec<Mark>,
}

#[derive(Default)]
enum State {
    #[default]
    Closed,
    Loading { target: Attachment, source: Attachment, marks: Vec<Mark>, job: Receiver<Job> },
    Editing { target: Attachment, source: Attachment, marks: Vec<Mark>, image: Canvas, tool: Tool, stroke: Stroke },
    Saving { target: Attachment, source: Attachment, marks: Vec<Mark>, image: Canvas, tool: Tool, job: Receiver<Job> },
}

#[derive(Clone, Copy, PartialEq)]
enum Stroke {
    Idle,
    Active,
}

struct Canvas {
    size: [u32; 2],
    rgba: Arc<[u8]>,
    pixels: rune::Pixels,
}

enum Job {
    Loaded(Result<(u32, u32, Vec<u8>), String>),
    Saved(Result<Vec<u8>, String>),
}

enum Event {
    Tool(Tool),
    Press([f32; 2]),
    Move([f32; 2]),
    Release([f32; 2], bool),
    Undo,
    Done,
    Close,
    Job(Job),
}

enum Effect {
    Export { rgba: Arc<[u8]>, size: [u32; 2], marks: Vec<Mark>, send: Sender<Job> },
    Replace { old: Attachment, new: Attachment, keep: Option<(Attachment, Vec<Mark>)> },
    Fail(String),
    FocusComposer,
}

pub(crate) static ANNOTATE: Slot<Annotate> = Slot::new();

fn step(state: &mut State, event: Event) -> Vec<Effect> {
    let mut effects = Vec::new();
    *state = match (std::mem::take(state), event) {
        (State::Closed, _) | (_, Event::Close) => State::Closed,
        (State::Loading { target, source, marks, .. }, Event::Job(Job::Loaded(loaded))) => match loaded {
            Ok((w, h, rgba)) => {
                let image = Canvas { size: [w, h], pixels: rune::Pixels::from_rgba(w, h, rgba.clone()), rgba: rgba.into() };
                State::Editing { target, source, marks, image, tool: Tool::Pen, stroke: Stroke::Idle }
            }
            Err(e) => {
                effects.push(Effect::Fail(e));
                State::Closed
            }
        },
        (State::Editing { target, source, mut marks, image, mut tool, mut stroke }, event) => match event {
            Event::Done if marks.is_empty() => {
                if !Arc::ptr_eq(&target.bytes, &source.bytes) {
                    effects.push(Effect::Replace { old: target, new: source, keep: None });
                }
                effects.push(Effect::FocusComposer);
                State::Closed
            }
            Event::Done => {
                let (send, job) = mpsc::channel();
                effects.push(Effect::Export { rgba: image.rgba.clone(), size: image.size, marks: marks.clone(), send });
                State::Saving { target, source, marks, image, tool, job }
            }
            event => {
                match event {
                    Event::Tool(next) => (tool, stroke) = (next, Stroke::Idle),
                    Event::Press(at) => {
                        annotate::press(&mut marks, tool, at);
                        stroke = Stroke::Active;
                    }
                    Event::Move(at) if stroke == Stroke::Active => annotate::moved(&mut marks, tool, at, image.size),
                    Event::Release(at, cancelled) if stroke == Stroke::Active => {
                        annotate::release(&mut marks, tool, at, cancelled);
                        stroke = Stroke::Idle;
                    }
                    Event::Undo if stroke == Stroke::Idle => {
                        marks.pop();
                    }
                    _ => {}
                }
                State::Editing { target, source, marks, image, tool, stroke }
            }
        },
        (State::Saving { target, source, marks, image, tool, .. }, Event::Job(Job::Saved(saved))) => match saved {
            Ok(png) => {
                // The same name, so an `@` mention of the image still reads right.
                let new = Attachment { mime: "image/png".into(), name: target.name.clone(), bytes: png.into(), media: None };
                effects.push(Effect::Replace { old: target, new, keep: Some((source, marks)) });
                effects.push(Effect::FocusComposer);
                State::Closed
            }
            Err(e) => {
                effects.push(Effect::Fail(e));
                State::Editing { target, source, marks, image, tool, stroke: Stroke::Idle }
            }
        },
        (state, _) => state,
    };
    effects
}

fn waker(s: &App) -> Option<rune::Waker> {
    rune::Tracked::untracked(&s.composer_ext.attach.store).waker.clone()
}

fn fail(s: &mut App, why: impl Into<String>) {
    crate::status_toast::fail(s, t!("pishift.annotate.failed"), why);
}

fn replace(s: &mut App, old: &Attachment, new: Attachment, keep: Option<(Attachment, Vec<Mark>)>) {
    let files = &mut s.composer_ext.attach.files;
    let Some(i) = files.iter().position(|f| f.name == old.name && f.media == old.media && Arc::ptr_eq(&f.bytes, &old.bytes))
    else {
        fail(s, t!("pishift.annotate.gone"));
        return;
    };
    let key = opencode_kit::prompt::inline_attachment_key(&new);
    let result = new.bytes.clone();
    files[i] = new;
    crate::session::composer::image_chips::replaced(s, opencode_kit::prompt::inline_attachment_key(old), key);
    s.kernel.slots.get_mut(&crate::mentions::MENTIONS).invalidate_cache();
    s.suggest_edited();
    if let Some((source, marks)) = keep {
        s.kernel.slots.get_mut(&ANNOTATE).kept.push(Kept { result, source, marks });
    }
}

fn dispatch(s: &mut App, event: Event, tx: &mut Tx) {
    for effect in step(&mut s.kernel.slots.get_mut(&ANNOTATE).state, event) {
        match effect {
            Effect::Export { rgba, size, marks, send } => {
                let wake = waker(s);
                // A failed spawn drops `send`, which `poll` reads as a failed job.
                let _ = spawn_async("annotate-export", async move {
                    let mut buf = rgba.to_vec();
                    annotate::paint(&mut buf, size, &annotate::prims(&marks, size));
                    let png = rune::to_png(size[0], size[1], buf).await.map_err(|e| e.to_string());
                    send.send(Job::Saved(png)).ok();
                    if let Some(wake) = wake {
                        wake();
                    }
                });
            }
            Effect::Replace { old, new, keep } => replace(s, &old, new, keep),
            Effect::Fail(why) => fail(s, why),
            Effect::FocusComposer => {
                s.focus_composer(tx);
            }
        }
    }
}

/// Opens the editor on the composer attachment whose chip id is `identity`.
pub(crate) fn open(s: &mut App, identity: &str, tx: &mut Tx) {
    let Some(target) = s.composer_ext.attach.files.iter().find(|f| session_view::images::identity(f) == identity).cloned()
    else {
        return;
    };
    let slot = s.kernel.slots.get_mut(&ANNOTATE);
    slot.kept.retain(|k| Arc::strong_count(&k.result) > 1);
    let (source, marks) = slot
        .kept
        .iter()
        .find(|k| target.media.is_none() && Arc::ptr_eq(&k.result, &target.bytes))
        .map_or_else(|| (target.clone(), Vec::new()), |k| (k.source.clone(), k.marks.clone()));
    let Some(bytes) = s.composer_ext.attach.store.bytes(&source) else {
        fail(s, "");
        return;
    };
    let (send, job) = mpsc::channel();
    let wake = waker(s);
    let _ = spawn_async("annotate-load", async move {
        let loaded = rune::decode_rgba_scaled(bytes, MAX_SIDE, rune::ImageLimits::default()).await.map_err(|e| e.to_string());
        send.send(Job::Loaded(loaded)).ok();
        if let Some(wake) = wake {
            wake();
        }
    });
    s.kernel.slots.get_mut(&ANNOTATE).state = State::Loading { target, source, marks, job };
    tx.animated();
    tx.focus("annotate-done", false);
}

pub(crate) fn is_open(s: &App) -> bool {
    !matches!(s.kernel.slots.get(&ANNOTATE).state, State::Closed)
}

/// Delivers a finished decode or export.
pub(crate) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    let (job, lost): (_, fn(String) -> Job) = match &s.kernel.slots.untracked(&ANNOTATE).state {
        State::Loading { job, .. } => (job, |e| Job::Loaded(Err(e))),
        State::Saving { job, .. } => (job, |e| Job::Saved(Err(e))),
        State::Closed | State::Editing { .. } => return false,
    };
    let job = match job.try_recv() {
        Ok(job) => job,
        Err(TryRecvError::Empty) => return false,
        Err(TryRecvError::Disconnected) => lost(String::new()),
    };
    tx.instant();
    dispatch(s, Event::Job(job), tx);
    true
}

fn color(c: [u8; 3]) -> Color {
    Color::srgb_u8(c[0], c[1], c[2])
}

fn disc(shape: Shape, center: [f32; 2], r: f32, c: [u8; 3]) -> Shape {
    shape.rounded_rect([center[0] - r, center[1] - r, r * 2.0, r * 2.0], r, color(c))
}

/// The marks as drawn over the image, at `k` points per image pixel.
fn overlay_shape(marks: &[Mark], size: [u32; 2], k: f32) -> Shape {
    let at = |p: [f32; 2]| [p[0] * k, p[1] * k];
    annotate::prims(marks, size).into_iter().fold(Shape::new(), |shape, prim| match prim {
        Prim::Stroke { points, width, color: c } => match points[..] {
            [p] => disc(shape, at(p), width * k / 2.0, c),
            _ => shape.stroke(points.into_iter().map(at).collect::<Vec<_>>(), width * k, color(c)),
        },
        Prim::Disc { center, radius, color: c } => disc(shape, at(center), radius * k, c),
        Prim::Rect { rect: [x, y, w, h], color: c } => shape.rect([x * k, y * k, w * k, h * k], color(c)),
    })
}

fn button(p: &crate::palette::Pal, key: &'static str, label: &str, variant: ButtonVariant, off: bool, event: fn() -> Event) -> El {
    opencode_ui::widgets::button(label, variant)
        .aria_disabled(off)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            tx.instant();
            dispatch(s, event(), tx);
        })
        .build(&crate::palette::kit(p))
        .key(key)
}

pub(crate) fn view(s: &App, cx: &Cx<App>) -> Vec<El> {
    let state = &s.kernel.slots.get(&ANNOTATE).state;
    if matches!(state, State::Closed) {
        return Vec::new();
    }
    let p = &crate::palette::pal(s.dark(cx));
    let [_, _, win_w, win_h] = cx.layout("zoomed").or_else(|| cx.layout("window")).unwrap_or([0.0, 0.0, 1280.0, 820.0]);
    let (tool, loading, saving) = match state {
        State::Editing { tool, .. } => (*tool, false, false),
        State::Saving { tool, .. } => (*tool, false, true),
        _ => (Tool::Pen, true, false),
    };
    let picked = |t: Tool| if t == tool { ButtonVariant::Contrast } else { ButtonVariant::Neutral };
    let done = if saving { t!("pishift.annotate.saving") } else { t!("pishift.annotate.done") };
    let toolbar = row()
        .key("annotate-toolbar")
        .absolute(0.0, 10.0)
        .w(win_w)
        .justify_center()
        .flex_wrap()
        .gap(8.0)
        .child(button(p, "annotate-pen", t!("pishift.annotate.pen"), picked(Tool::Pen), false, || Event::Tool(Tool::Pen)))
        .child(button(p, "annotate-number", t!("pishift.annotate.number"), picked(Tool::Number), false, || Event::Tool(Tool::Number)))
        .child(button(p, "annotate-blackout", t!("pishift.annotate.blackout"), picked(Tool::Blackout), false, || Event::Tool(Tool::Blackout)))
        .child(button(p, "annotate-undo", t!("pishift.annotate.undo"), ButtonVariant::Neutral, false, || Event::Undo))
        .child(button(p, "annotate-cancel", t!("pishift.annotate.cancel"), ButtonVariant::Neutral, false, || Event::Close))
        .child(button(p, "annotate-done", done, ButtonVariant::Contrast, loading || saving, || Event::Done));

    let mut stage = el()
        .key("annotate-stage")
        .absolute(0.0, 0.0)
        .size(win_w, win_h)
        .fill(p.scrim)
        .transition(Transition::none())
        .modal_tx(false, |s: &mut App, tx: &mut Tx| {
            tx.instant();
            dispatch(s, Event::Close, tx);
        })
        .on_key(|s: &mut App, ev: &rune::KeyEvent, tx: &mut Tx| {
            let undo = (ev.mods.ctrl || ev.mods.cmd) && matches!(&ev.key, rune::Key::Text(t) if t.eq_ignore_ascii_case("z"));
            if undo {
                tx.instant();
                dispatch(s, Event::Undo, tx);
            }
            undo
        })
        .child(toolbar);

    if let State::Editing { marks, image, .. } | State::Saving { marks, image, .. } = state {
        let [iw, ih] = image.size.map(|v| v as f32);
        let top = if win_w < 600.0 { 104.0 } else { 60.0 };
        let (area_w, area_h) = ((win_w - 24.0).max(1.0), (win_h - top - 16.0).max(1.0));
        let k = (area_w / iw).min(area_h / ih).min(1.0);
        let (w, h) = (iw * k, ih * k);
        let (x, y) = (12.0 + (area_w - w) / 2.0, top + (area_h - h) / 2.0);
        stage = stage
            .child(el().key("annotate-image").absolute(x, y).size(w, h).pixels_fit(&image.pixels, rune::SurfaceFit::Fill))
            .child(
                el().key("annotate-marks")
                    .absolute(x, y)
                    .size(w, h)
                    .shape(overlay_shape(marks, image.size, k))
                    .drag_threshold(0.0)
                    .on_drag(move |s: &mut App, d: &mut rune::Drag, tx: &mut Tx| {
                        let at = [(d.x / d.w * iw).clamp(0.0, iw), (d.y / d.h * ih).clamp(0.0, ih)];
                        let event = match d.phase {
                            Phase::Down => Event::Press(at),
                            Phase::Move => Event::Move(at),
                            Phase::Up => Event::Release(at, d.cancelled()),
                        };
                        tx.instant();
                        dispatch(s, event, tx);
                    }),
            );
    }
    vec![stage]
}
