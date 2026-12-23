//! The model switcher, a popover above the model button (PiShift's `model-modal.ts`): the curated
//! models to pick from, and their editing (add, edit, hide, delete, drag to reorder).

use opencode_kit::model::ModelRef;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use opencode_ui::popover::{self as pop, MENU, cycle};
use rune::{
    Align, Color, Cursor, Drag, El, Key, KeyEvent, Phase, Side, Spring, SurfaceFit, TextEdit,
    TextStyle, Tracked, Transition, Tx, col, el, icon, row, text,
};
use rune_theme_opencode::icons as ic;

use super::chrome::{accent, accent_ink, pill};
use super::curated::Entry;
use super::view::{DROP_GAP, opens_above};
use super::{Kind, PickerHost, Pickers, menu};

const SURFACE: &str = "model-switcher";
const SCROLL: &str = "model-switcher-scroll";
const TITLE: TextStyle = TextStyle::new(12.0, 600.0).lh(16.0);
const NAME: TextStyle = TextStyle::new(12.0, 500.0).lh(16.0);
const SMALL: TextStyle = TextStyle::new(11.0, 500.0).lh(14.0);
const ROW_H: f32 = 32.0;
const EDIT_ROW_H: f32 = 36.0;
const EDIT_GAP: f32 = 4.0;
const LIST_MAX_H: f32 = 360.0;
/// The form's fields in order: element key and placeholder.
const FIELDS: [(&str, &str); 4] = [
    ("switcher-name", "Display name"),
    ("switcher-id", "Model ID"),
    ("switcher-provider", "Provider"),
    ("switcher-icon", "Icon image URL"),
];

/// The open switcher's own state, fresh each time it opens.
#[derive(Default)]
pub struct Switcher {
    editing: bool,
    form: Option<Box<Form>>,
    /// The row the arrow keys lit, by entry id.
    lit: Option<String>,
    /// Where the dragged row started.
    drag_from: Option<usize>,
}

struct Form {
    /// The id of the entry being edited; `None` adds one.
    original: Option<String>,
    fields: [TextEdit; 4],
    error: Option<&'static str>,
}

impl Pickers {
    pub(crate) fn switcher_field(&mut self, index: usize) -> Option<&mut TextEdit> {
        Tracked::untracked(&self.state).switcher.form.as_ref()?;
        self.state.switcher.form.as_mut()?.fields.get_mut(index)
    }
}

/// The model button's provider and name: the curated name alone when the model is in the list.
pub fn model_words(pk: &Pickers, m: &ModelRef) -> (Option<String>, String) {
    match pk.catalog.curated.entry_for(m) {
        Some(entry) => (None, entry.name.clone()),
        None => (pk.provider_label(m), pk.model_name(m)),
    }
}

/// `entry`'s custom icon, or its provider's mark.
pub(crate) fn entry_icon<S: PickerHost>(s: &S, p: &Pal, entry: &Entry, size: f32) -> El {
    if let Some(img) = s.pickers().catalog.curated.icon(entry) {
        return el().size(size, size).radius(4.0).clip_soft(0.0).pixels_fit(img.pixels(), SurfaceFit::Fit);
    }
    let provider = entry
        .key
        .as_deref()
        .and_then(|key| key.split_once(':'))
        .map_or(entry.provider.as_str(), |(provider, _)| provider);
    row().size(size, size).center().children(s.picker_provider_mark(p, provider))
}

pub fn layer<S: PickerHost>(s: &S, p: &Pal) -> Vec<El> {
    vec![
        pop::scrim_with::<S>("picker-dismiss", |s: &S| s.knobs(), |s: &mut S, tx| {
            s.close_picker_with(menu::CloseReason::Outside, tx);
            tx.animated();
        })
        .press_on_down()
        .press_focuses_below(),
        surface(s, p),
    ]
}

fn surface<S: PickerHost>(s: &S, p: &Pal) -> El {
    let sw = &s.pickers().switcher;
    let title = match &sw.form {
        Some(form) if form.original.is_some() => "Edit Model",
        Some(_) => "Add Model",
        None if sw.editing => "Manage Models",
        None => "Switch Model",
    };
    let editing = sw.editing;
    let edit = (sw.form.is_none() && s.pickers().catalog.curated.loaded).then(|| {
        pill(p, "switcher-edit", if editing { "Done" } else { "Edit" }, editing)
            .on_press(move |s: &mut S, tx: &mut Tx| set_editing(s, !editing, tx))
    });
    let close = action(p, "switcher-close".into(), &ic::CLOSE, "Close".into(), p.icon_muted)
        .on_press(|s: &mut S, tx: &mut Tx| close_switcher(s, tx));
    let header = row()
        .key("switcher-header")
        .w_full()
        .h(30.0)
        .pl(8.0)
        .pr(2.0)
        .gap(4.0)
        .center_y()
        .child(text(title).font(TITLE).color(p.text).grow(1.0).shrink().min_w(0.0).truncate())
        .children(edit)
        .child(close);
    let wide = editing || sw.form.is_some();
    // About how tall the list makes it, to know which way it will open.
    let shown = s.pickers().catalog.curated.entries.iter().filter(|e| editing || !e.hidden).count();
    let above = opens_above(Kind::Model.key(), 38.0 + (shown as f32 * ROW_H).min(LIST_MAX_H));
    let surface = pop::surface::<S>(p, MENU, SURFACE, title)
        .role("dialog")
        .w(if wide { 300.0 } else { 240.0 })
        .padding(4.0)
        .radius(10.0)
        .focusable(true)
        .tab_index(-1)
        .no_focus_ring()
        .on_key(|s: &mut S, ev, tx| s.picker_key(ev, tx))
        .child(header);
    let surface = match &sw.form {
        Some(form) => surface.child(form_body::<S>(p, form)),
        None => surface
            .children(editing.then(|| {
                row().key("switcher-add-row").w_full().px(8.0).py(4.0).child(
                    pill(p, "switcher-add", "+ Add Model", false)
                        .on_press(|s: &mut S, tx: &mut Tx| open_form(s, None, tx)),
                )
            }))
            .child(list(s, p, above))
            .children(s.pickers().catalog.curated.error.map(|error| {
                text(error).font(SMALL).color(p.danger).px(8.0).py(4.0)
            })),
    };
    let side = if above { Side::Top } else { Side::Bottom };
    pop::place(s.knobs(), surface, Kind::Model.key(), side, Align::Center, DROP_GAP)
        .transition(pop::motion::unroll(above))
        .enter_in_instant()
}

fn row_key(id: &str) -> String {
    format!("switcher-row-{id}")
}

fn list<S: PickerHost>(s: &S, p: &Pal, above: bool) -> El {
    let pk = s.pickers();
    let sw = &pk.switcher;
    let curated = &pk.catalog.curated;
    let current = s.selection().model;
    let current = curated.entry_for(&current).map(|e| e.id.as_str());
    let count = curated.entries.iter().filter(|e| sw.editing || !e.hidden).count();
    let rows: Vec<El> = curated
        .entries
        .iter()
        .filter(|e| sw.editing || !e.hidden)
        .enumerate()
        .map(|(at, e)| {
            let is_current = current == Some(e.id.as_str());
            let line = if sw.editing {
                edit_row(s, p, e, is_current)
            } else {
                pick_row(s, p, e, is_current, sw.lit.as_deref() == Some(e.id.as_str()))
            };
            // The rows follow each other in as the list opens, from the button's side.
            let at = if above { count.saturating_sub(at + 1) } else { at };
            line.transition(Transition::offset(-18.0, 0.0).combined(Transition::opacity()))
                .enter_delay(0.01 * at.min(10) as f32)
                .motion(Spring::new(0.16, 0.0))
        })
        .collect();
    if rows.is_empty() {
        let message = if !curated.loaded {
            "Loading models…"
        } else if curated.entries.is_empty() {
            "No models added yet. Click Edit, then + Add Model."
        } else {
            "All models are hidden. Click Edit, then the eye, to show one."
        };
        return text(message).font(SMALL).color(p.muted).wrap().padding(16.0);
    }
    let (row_h, gap) = if sw.editing { (EDIT_ROW_H, EDIT_GAP) } else { (ROW_H, 0.0) };
    let height = (rows.len() as f32 * (row_h + gap) - gap).min(LIST_MAX_H);
    // The popover around it lands its changes at once; the rows move.
    let list = col().key("switcher-list").role("listbox").w_full().gap(gap).animated_changes().children(rows);
    let viewport = col().w_full().h(height).shrink().min_h(0.0).clip_soft(0.0);
    opencode_ui::scroller::scroller(SCROLL).hidden(viewport, list)
}

fn name_text(p: &Pal, entry: &Entry) -> El {
    text(entry.name.clone()).font(NAME).color(p.text).grow(1.0).shrink().min_w(0.0).truncate()
}

fn check(p: &Pal) -> El {
    icon(&ic::CHECK, 14.0).color(accent_ink(p))
}

fn pick_row<S: PickerHost>(s: &S, p: &Pal, entry: &Entry, current: bool, lit: bool) -> El {
    let mut line = row()
        .key(row_key(&entry.id))
        .role("option")
        .label(entry.name.clone())
        .checked(current)
        .w_full()
        .h(ROW_H)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(8.0)
        .child(entry_icon(s, p, entry, 18.0))
        .child(name_text(p, entry))
        .children(current.then(|| check(p)));
    if lit {
        line = line.fill(p.row_active);
    } else if current {
        line = line.fill(accent(p).alpha(0.35));
    }
    if entry.key.is_none() {
        return line.opacity(0.4).help("Not offered by the server");
    }
    let id = entry.id.clone();
    line.cursor(Cursor::Pointer)
        .hover(p.hover)
        .press(p.pressed)
        .press_scale(0.96)
        .on_press(move |s: &mut S, tx: &mut Tx| pick(s, &id, tx))
}

fn action(p: &Pal, key: String, glyph: &'static rune::Icon, label: String, color: Color) -> El {
    row()
        .key(key)
        .role("button")
        .label(label.clone())
        .help(label)
        .size(22.0, 22.0)
        .center()
        .radius(6.0)
        .hover(p.hover)
        .press(p.pressed)
        .focus_inset(p)
        .child(icon(glyph, 14.0).color(color))
}

fn edit_row<S: PickerHost>(s: &S, p: &Pal, entry: &Entry, current: bool) -> El {
    let drag_id = entry.id.clone();
    // Only the icon and name drag, so the buttons beside them stay plain presses.
    let mut grab = row()
        .key("grab")
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .h_full()
        .gap(8.0)
        .center_y()
        .cursor(Cursor::Grab)
        .on_drag(move |s: &mut S, d: &mut Drag, tx: &mut Tx| drag(s, &drag_id, d, tx))
        .child(entry_icon(s, p, entry, 18.0))
        .child(name_text(p, entry));
    if entry.hidden {
        grab = grab.opacity(0.38);
    }
    let (eye, eye_color, eye_label) = if entry.hidden {
        (&ic::OUTLINE_EYE_SLASH, p.danger, format!("Show {} in the switcher", entry.name))
    } else {
        (&ic::OUTLINE_EYE, p.icon_muted, format!("Hide {} from the switcher", entry.name))
    };
    let id = entry.id.clone();
    let hide = action(p, format!("switcher-hide-{id}"), eye, eye_label, eye_color)
        .on_press(move |s: &mut S, _: &mut Tx| change(s, |c| c.toggle_hidden(&id)));
    let id = entry.id.clone();
    let edit = action(p, format!("switcher-edit-{id}"), &ic::EDIT, format!("Edit {}", entry.name), p.icon_muted)
        .on_press(move |s: &mut S, tx: &mut Tx| open_form(s, Some(&id), tx));
    let id = entry.id.clone();
    let delete = action(p, format!("switcher-delete-{id}"), &ic::OUTLINE_TRASH, format!("Delete {}", entry.name), p.danger)
        .on_press(move |s: &mut S, tx: &mut Tx| {
            tx.animated();
            change(s, |c| c.remove(&id));
        });
    row()
        .key(row_key(&entry.id))
        .w_full()
        .h(EDIT_ROW_H)
        .pl(8.0)
        .pr(4.0)
        .gap(2.0)
        .center_y()
        .radius(8.0)
        .border(1.0, p.border_muted)
        .child(grab)
        .children(current.then(|| check(p)))
        .child(hide)
        .child(edit)
        .child(delete)
}

fn form_body<S: PickerHost>(p: &Pal, form: &Form) -> El {
    let fields = FIELDS.iter().zip(&form.fields).enumerate().map(|(index, (&(key, label), edit))| {
        let input = pop::search_field(p, key, edit, label)
            .label_static(label)
            .on_edit_opt(move |s: &mut S| s.pickers_mut().switcher_field(index))
            .on_input_key(|s: &mut S, ev, tx| s.picker_key(ev, tx));
        row()
            .key(format!("{key}-box"))
            .w_full()
            .h(30.0)
            .px(10.0)
            .center_y()
            .radius(9.0)
            .border(1.0, if edit.focused { accent(p) } else { p.border })
            .child(input)
    });
    let save = row()
        .key("switcher-save")
        .role("button")
        .label_static("Save")
        .h(24.0)
        .px(14.0)
        .center()
        .radius(8.0)
        .fill(accent(p))
        .hover(accent(p).mix(Color::WHITE, 0.08))
        .focus_inset(p)
        .on_press(|s: &mut S, tx: &mut Tx| submit(s, tx))
        .child(text("Save").font(SMALL).color(Color::WHITE));
    let cancel = pill(p, "switcher-cancel", "Cancel", false).on_press(|s: &mut S, tx: &mut Tx| leave_form(s, tx));
    col()
        .key("switcher-form")
        .w_full()
        .padding(6.0)
        .gap(8.0)
        .children(fields)
        .children(form.error.map(|error| text(error).font(SMALL).color(p.danger)))
        .child(row().gap(6.0).center_y().child(save).child(cancel))
}

fn close_switcher<S: PickerHost>(s: &mut S, tx: &mut Tx) {
    s.close_picker_with(menu::CloseReason::Escape, tx);
    tx.animated();
}

/// Selects the entry's model the way any model pick does, then closes.
fn pick<S: PickerHost>(s: &mut S, id: &str, tx: &mut Tx) {
    let curated = &s.pickers().catalog.curated;
    let Some(key) = curated.entries.iter().find(|e| e.id == id).and_then(|e| e.key.clone()) else { return };
    if s.apply_selection_for(Kind::Model, &key) {
        s.close_picker_with(menu::CloseReason::Picked, tx);
        tx.animated();
    }
}

fn set_editing<S: PickerHost>(s: &mut S, editing: bool, tx: &mut Tx) {
    tx.animated();
    let sw = &mut s.pickers_mut().switcher;
    sw.editing = editing;
    sw.lit = None;
    tx.focus_when_shown(SURFACE, false);
}

fn open_form<S: PickerHost>(s: &mut S, id: Option<&str>, tx: &mut Tx) {
    let curated = &s.pickers().catalog.curated;
    let entry = id.and_then(|id| curated.entries.iter().find(|e| e.id == id));
    let mut fields = [
        entry.map_or("", |e| &e.name),
        entry.map_or("", |e| &e.id),
        entry.map_or("", |e| &e.provider),
        entry.and_then(|e| e.icon_url.as_deref()).unwrap_or(""),
    ]
    .map(TextEdit::new);
    fields[0].focused = true;
    let form = Form { original: id.map(str::to_owned), fields, error: None };
    tx.animated();
    s.pickers_mut().switcher.form = Some(Box::new(form));
    tx.focus_when_shown(FIELDS[0].0, false);
}

fn leave_form<S: PickerHost>(s: &mut S, tx: &mut Tx) {
    tx.animated();
    s.pickers_mut().switcher.form = None;
    tx.focus_when_shown(SURFACE, false);
}

fn submit<S: PickerHost>(s: &mut S, tx: &mut Tx) {
    let pk = s.pickers_mut();
    let Some(mut form) = pk.switcher.form.take() else { return };
    let [name, id, provider, icon_url] = &form.fields;
    let saved = pk.catalog.curated.upsert(form.original.as_deref(), &id.text, &name.text, &provider.text, &icon_url.text);
    match saved {
        Ok(()) => {
            tx.focus_when_shown(SURFACE, false);
            s.picker_curated_save();
        }
        Err(error) => {
            form.error = Some(error);
            pk.switcher.form = Some(form);
        }
    }
}

/// Edits the list and writes it to the server.
fn change<S: PickerHost>(s: &mut S, edit: impl FnOnce(&mut super::curated::Curated)) {
    edit(&mut s.pickers_mut().catalog.curated);
    s.picker_curated_save();
}

/// Drags an entry up or down the edit list, saving where it's dropped.
fn drag<S: PickerHost>(s: &mut S, id: &str, d: &mut Drag, tx: &mut Tx) {
    if d.phase == Phase::Down {
        let pk = s.pickers_mut();
        pk.switcher.drag_from = pk.catalog.curated.index_of(id);
        // A reply in flight must not reorder the list under the pointer.
        pk.catalog.curated.rev += 1;
        return;
    }
    let Some(from) = s.pickers().switcher.drag_from else { return };
    let curated = &s.pickers().catalog.curated;
    let to = if d.cancelled() {
        from
    } else {
        let at = from as f32 + d.dy / (EDIT_ROW_H + EDIT_GAP);
        (at.round().max(0.0) as usize).min(curated.entries.len().saturating_sub(1))
    };
    if curated.index_of(id) != Some(to) {
        tx.animated();
        s.pickers_mut().catalog.curated.move_to(id, to);
    }
    if d.phase == Phase::Up {
        s.pickers_mut().switcher.drag_from = None;
        if to != from {
            s.picker_curated_save();
        }
    }
}

/// ↑ ↓ and Enter pick; Enter saves the form; Escape leaves the form, then edit mode, then closes.
pub(crate) fn key<S: PickerHost>(s: &mut S, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if ev.mods != Default::default() {
        return false;
    }
    if let Some(form) = &s.pickers().switcher.form {
        if form.fields.iter().any(TextEdit::is_composing) {
            return false;
        }
        match ev.key {
            Key::Escape => leave_form(s, tx),
            // A focused button keeps its own Enter.
            Key::Enter if tx.text_focused() => submit(s, tx),
            _ => return false,
        }
        return true;
    }
    let sw = &s.pickers().switcher;
    match ev.key {
        Key::Escape if sw.editing => set_editing(s, false, tx),
        Key::Escape => close_switcher(s, tx),
        Key::Up | Key::Down if !sw.editing => {
            let ids: Vec<&str> = s
                .pickers()
                .catalog
                .curated
                .entries
                .iter()
                .filter(|e| !e.hidden && e.key.is_some())
                .map(|e| e.id.as_str())
                .collect();
            if ids.is_empty() {
                return true;
            }
            let at = ids.iter().position(|id| Some(*id) == sw.lit.as_deref());
            let next = ids[cycle(ids.len(), at, if ev.key == Key::Up { -1 } else { 1 })].to_owned();
            tx.scroll_into_view_in(SCROLL, row_key(&next));
            s.pickers_mut().switcher.lit = Some(next);
        }
        Key::Enter if !sw.editing => {
            // Without a lit row, Enter is the focused button's.
            let Some(id) = sw.lit.clone() else { return false };
            pick(s, &id, tx);
        }
        _ => return false,
    }
    true
}
