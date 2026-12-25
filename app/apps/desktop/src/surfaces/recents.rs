//! PiShift's Recent Chats and Recent Folders, and every folder's chats together, from the bridge's
//! `/api/recent`, in the dialog session search opens in. PiShift's `recent-chats-modal.ts` and
//! `recent-folders-modal.ts`.

use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_kit::wire_error::WireError;
use opencode_ui::dialog as dlg;
use opencode_ui::focus::FocusExt;
use rune::{Cursor, Cx, El, Icon, Key, KeyEvent, TextEdit, TextStyle, Tx, col, el, icon, row, text};
use rune_theme_opencode::icons as ic;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::palette::Pal;
use crate::{App, Route};

pub(crate) static RECENTS: Slot<State> = Slot::new();

const UI: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const SCROLL: &str = "recents-scroll";
const SEARCH: &str = "recents-search";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum View {
    /// The current folder's chats.
    Chats,
    Folders,
    /// Every folder's chats.
    All,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Chat {
    id: String,
    #[serde(default)]
    omp_id: String,
    title: String,
    directory: String,
    /// Epoch milliseconds.
    updated: f64,
}

struct Open {
    view: View,
    /// The folder `View::Chats` lists, and the one marked current.
    folder: String,
    search: TextEdit,
    /// The row the arrows lit, and the search it was lit under.
    lit: Option<(usize, String)>,
    chats: Vec<Chat>,
    folders: Vec<String>,
    loading: bool,
    error: Option<String>,
}

#[derive(Default)]
pub(crate) struct State {
    open: Option<Box<Open>>,
    /// Numbers requests, so only the newest one's answer applies.
    seq: u64,
}

pub(crate) struct RecentsFeature;

impl Feature<App> for RecentsFeature {
    fn id(&self) -> &'static str {
        "feature.recents"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&RECENTS);
        // The memory browser, the other dialog of this kind; `kernel.rs` is at its line cap.
        builder.register_slot(&crate::surfaces::memory::MEMORY);
    }
}

fn open_mut(s: &mut App) -> Option<&mut Open> {
    s.kernel.slots.get_mut(&RECENTS).open.as_deref_mut()
}

/// The folder being worked in: the session's, else the one a new session would start in.
fn current_folder(s: &App) -> String {
    let session = match &*s.route {
        Route::Session { id, .. } => s.session(id).map(|i| i.directory.clone()).filter(|d| !d.is_empty()),
        _ => None,
    };
    session.unwrap_or_else(|| s.draft_dir().to_owned())
}

/// Opens `view`, or closes it if it's the one showing.
pub(crate) fn toggle(s: &mut App, view: View, tx: &mut Tx) {
    s.close_settings();
    tx.animated();
    let folder = current_folder(s);
    let state = s.kernel.slots.get_mut(&RECENTS);
    if state.open.as_ref().is_some_and(|o| o.view == view) {
        state.open = None;
        return;
    }
    let mut search = TextEdit::new("");
    search.focused = true;
    state.open = Some(Box::new(Open {
        view,
        folder,
        search,
        lit: None,
        chats: Vec::new(),
        folders: Vec::new(),
        loading: true,
        error: None,
    }));
    tx.focus_when_shown(SEARCH, false);
    load(s);
}

fn close(s: &mut App, tx: &mut Tx) {
    tx.animated();
    s.kernel.slots.get_mut(&RECENTS).open = None;
}

/// Reads what the open view lists; with `change`, posts that first and lists what it leaves.
fn request(s: &mut App, change: Option<(&'static str, Value)>) {
    let state = s.kernel.slots.get_mut(&RECENTS);
    let Some(view) = state.open.as_ref().map(|o| o.view) else { return };
    state.seq += 1;
    let seq = state.seq;
    s.job_async(move |srv| async move {
        let reply = match change {
            Some((path, body)) => srv.write("POST", path, Some(body)).await,
            None => {
                let path = if view == View::Folders { "/api/recent/folders" } else { "/api/recent/chats" };
                srv.get_bytes(path).await.map(|bytes| serde_json::from_slice(&bytes).unwrap_or(Value::Null))
            }
        };
        Box::new(move |s: &mut App, _: &mut Tx| apply(s, seq, reply)) as crate::jobs::Apply
    });
}

fn load(s: &mut App) {
    request(s, None);
}

fn apply(s: &mut App, seq: u64, reply: Result<Value, WireError>) {
    let state = s.kernel.slots.get_mut(&RECENTS);
    if seq != state.seq {
        return;
    }
    let Some(open) = state.open.as_deref_mut() else { return };
    open.loading = false;
    let data = reply.map_err(|e| e.kind.to_string()).map(|mut v| v["data"].take());
    let read = data.and_then(|data| {
        if open.view == View::Folders {
            serde_json::from_value(data).map(|folders| open.folders = folders)
        } else {
            serde_json::from_value(data).map(|chats| open.chats = chats)
        }
        .map_err(|e| format!("Unexpected reply: {e}"))
    });
    open.error = read.err();
}

/// A folder's own name.
fn folder_name(directory: &str) -> &str {
    directory.rsplit(['/', '\\']).find(|part| !part.is_empty()).unwrap_or("Project")
}

/// Folders compare by path, whatever its case or slashes.
fn folder_key(directory: &str) -> String {
    directory.trim_end_matches(['/', '\\']).replace('\\', "/").to_lowercase()
}

/// PiShift's `formatRelativeTime`.
fn ago(now_ms: f64, then_ms: f64) -> String {
    let minutes = ((now_ms - then_ms) / 60_000.0).max(0.0) as u64;
    let (hours, days) = (minutes / 60, minutes / (60 * 24));
    match () {
        () if minutes < 1 => "Just now".into(),
        () if hours < 1 => format!("{minutes}m ago"),
        () if days < 1 => format!("{hours}h ago"),
        () if days < 7 => format!("{days}d ago"),
        () if days < 30 => format!("{}w ago", days / 7),
        () => format!("{}mo ago", days / 30),
    }
}

/// The chats the open view shows, newest first.
fn chats(open: &Open) -> impl Iterator<Item = &Chat> {
    let folder = (open.view == View::Chats).then(|| folder_key(&open.folder));
    let query = open.search.text.trim().to_lowercase();
    open.chats.iter().filter(move |c| {
        folder.as_ref().is_none_or(|folder| folder_key(&c.directory) == *folder)
            && (query.is_empty() || c.title.to_lowercase().contains(&query) || c.directory.to_lowercase().contains(&query) || c.omp_id.contains(&query))
    })
}

fn folders(open: &Open) -> impl Iterator<Item = &String> {
    let query = open.search.text.trim().to_lowercase();
    open.folders.iter().filter(move |f| query.is_empty() || f.to_lowercase().contains(&query))
}

/// A row of the dialog, in the order the arrows walk them.
#[derive(Clone, Copy)]
enum Item<'a> {
    Chat(&'a Chat),
    Folder(&'a str),
    NewChat,
    BrowseAll,
    OpenFolder,
    ClearFolders,
}

/// The dialog's rows under their headings. A search lists only what it finds.
fn sections(open: &Open) -> Vec<(String, Vec<Item<'_>>)> {
    let searching = !open.search.text.trim().is_empty();
    let (heading, found, actions) = match open.view {
        View::Folders => {
            let found: Vec<_> = folders(open).map(|f| Item::Folder(f)).collect();
            let mut actions = vec![Item::OpenFolder];
            if !open.folders.is_empty() {
                actions.push(Item::ClearFolders);
            }
            ("Recent folders".to_owned(), found, actions)
        }
        View::Chats => (
            format!("Recent chats in {}", folder_name(&open.folder)),
            chats(open).map(Item::Chat).collect(),
            vec![Item::NewChat, Item::BrowseAll],
        ),
        View::All => ("All chats".to_owned(), chats(open).map(Item::Chat).collect(), Vec::new()),
    };
    let mut out = Vec::new();
    if !found.is_empty() {
        out.push((heading, found));
    }
    if !searching && !actions.is_empty() {
        out.push(("Actions".to_owned(), actions));
    }
    out
}

/// The lit row: the one the arrows left, while the search it was lit under stands, else the first.
fn lit(open: &Open) -> usize {
    open.lit.as_ref().filter(|(_, query)| *query == open.search.text).map_or(0, |(at, _)| *at)
}

/// What picking a row does, holding nothing of the list it came from.
enum Act {
    Chat(String),
    /// A new chat in this folder.
    Folder(String),
    BrowseAll,
    OpenFolder,
    ClearFolders,
}

fn act_of(open: &Open, item: Item<'_>) -> Act {
    match item {
        Item::Chat(chat) => Act::Chat(chat.id.clone()),
        Item::Folder(folder) => Act::Folder(folder.to_owned()),
        Item::NewChat => Act::Folder(open.folder.clone()),
        Item::BrowseAll => Act::BrowseAll,
        Item::OpenFolder => Act::OpenFolder,
        Item::ClearFolders => Act::ClearFolders,
    }
}

fn pick(s: &mut App, act: &Act, tx: &mut Tx) {
    match act {
        Act::Chat(id) => {
            close(s, tx);
            s.open(id, tx);
        }
        Act::Folder(directory) => {
            close(s, tx);
            s.new_session_in(directory, tx);
        }
        Act::BrowseAll => {
            tx.animated();
            let Some(open) = open_mut(s) else { return };
            open.view = View::All;
            open.lit = None;
        }
        Act::OpenFolder => {
            close(s, tx);
            s.open_project_switcher();
        }
        Act::ClearFolders => request(s, Some(("/api/recent/folders/clear", json!({})))),
    }
}

fn key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let Some(open) = s.kernel.slots.untracked(&RECENTS).open.as_deref() else { return false };
    let items: Vec<Item> = sections(open).into_iter().flat_map(|(_, items)| items).collect();
    let rows = items.len();
    let at = lit(open);
    match ev.key {
        Key::Escape => close(s, tx),
        Key::Down | Key::Up => {
            if rows == 0 {
                return true;
            }
            let next = if ev.key == Key::Down { (at + 1) % rows } else { (at + rows - 1) % rows };
            let query = open.search.text.clone();
            tx.scroll_into_view_in(SCROLL, format!("recents-row-{next}"));
            if let Some(open) = open_mut(s) {
                open.lit = Some((next, query));
            }
        }
        Key::Enter => {
            let Some(&item) = items.get(at) else { return true };
            let act = act_of(open, item);
            drop(items);
            pick(s, &act, tx);
        }
        _ => return false,
    }
    true
}

pub(crate) fn layer(s: &App, p: &Pal, cx: &Cx<App>) -> Vec<El> {
    let Some(open) = s.kernel.slots.get(&RECENTS).open.as_deref() else { return Vec::new() };
    let win = cx.layout_size("window").or_else(|| cx.layout_size("zoomed")).unwrap_or([1280.0, 820.0]);
    let size = dlg::DialogSize::Large;
    let (label, placeholder) = match open.view {
        View::Chats => ("Recent chats", "Search chats in this folder"),
        View::Folders => ("Recent folders", "Search recent folders"),
        View::All => ("All chats", "Search all chats"),
    };
    let input = dlg::compact_search_field(&open.search, p, SEARCH, placeholder)
        .label(placeholder)
        .on_edit_opt(|s: &mut App| open_mut(s).map(|o| &mut o.search))
        .on_input_key(|s: &mut App, ev, tx| key(s, ev, tx));
    let search = dlg::compact_search_row("recents-field", dlg::COMPACT_SEARCH_ROW, dlg::compact_search_icon(p), input, None);
    let (results, content_h) = results(s, p, open);
    let scroll_h = content_h.min(size.height(win[1]) - dlg::COMPACT_HEAD_H).max(0.0);
    let viewport = col().w_full().h(scroll_h).role("listbox").label(label);
    let scroll = opencode_ui::scroller::scroller(SCROLL).bar(opencode_ui::scroller::Bar::MenuScroll).build::<App>(p, viewport, results);
    let card = dlg::CompactCard { dialog: "recents", label, search: "recents-search-pad", divider: "recents-divider" };
    let dialog = dlg::compact_dialog_card(p, card, [size.width(win[0]), dlg::COMPACT_HEAD_H + scroll_h], search, None, scroll)
        .modal_tx(true, |s: &mut App, tx: &mut Tx| close(s, tx));
    dlg::compact_modal_layer("recents-scrim", p, size, win, dialog).into()
}

/// The list under the search field, and its height.
fn results(s: &App, p: &Pal, open: &Open) -> (El, f32) {
    let out = dlg::compact_results_col("recents-results");
    if open.loading {
        return (out.child(note(p, "Loading...".into())), dlg::COMPACT_EMPTY_H);
    }
    if let Some(error) = &open.error {
        return (out.child(note(p, error.clone())), dlg::COMPACT_EMPTY_H);
    }
    let sections = sections(open);
    if sections.is_empty() {
        let words = format!("Nothing matching \"{}\"", open.search.text.trim());
        return (out.child(note(p, words)), dlg::COMPACT_EMPTY_H);
    }
    let now = s.now_minute_ms() as f64;
    let active = match &*s.route {
        Route::Session { id, .. } => Some(id.as_str()),
        _ => None,
    };
    let at = lit(open);
    let mut children = Vec::new();
    let mut height = 6.0;
    let mut index = 0;
    // A list with nothing to show says so above its actions.
    let empty = match open.view {
        View::Chats if chats(open).next().is_none() => Some("No previous chats in this folder"),
        View::Folders if open.folders.is_empty() => Some("No recent folders yet"),
        View::All if open.chats.is_empty() => Some("No previous chats"),
        _ => None,
    };
    if let Some(words) = empty {
        children.push(note(p, words.into()).h(56.0));
        height += 56.0 + dlg::COMPACT_ROW_GAP;
    }
    for (heading, items) in sections {
        children.push(
            row()
                .key(format!("recents-heading-{heading}"))
                .w_full()
                .h(dlg::COMPACT_SECTION_H)
                .px(8.0)
                .pt(10.0)
                .pb(2.0)
                .center_y()
                .child(text(heading).font(dlg::COMPACT_SECTION_STYLE).color(p.faint).truncate()),
        );
        height += dlg::COMPACT_SECTION_H + dlg::COMPACT_ROW_GAP;
        for item in items {
            children.push(entry(p, open, now, active, index, item, index == at));
            height += dlg::COMPACT_ROW_H + dlg::COMPACT_ROW_GAP;
            index += 1;
        }
    }
    (out.children(children), height)
}

fn note(p: &Pal, words: String) -> El {
    row().key("recents-note").w_full().h(dlg::COMPACT_EMPTY_H - 6.0).px(16.0).center().child(text(words).font(UI).color(p.muted).wrap())
}

/// One row: its mark, its words, and what sits at its end.
fn entry(p: &Pal, open: &Open, now: f64, active: Option<&str>, at: usize, item: Item<'_>, lit: bool) -> El {
    let (glyph, title, detail): (&Icon, &str, &str) = match item {
        Item::Chat(chat) => (&ic::SPEECH_BUBBLE, &chat.title, if open.view == View::All { folder_name(&chat.directory) } else { "" }),
        Item::Folder(folder) => (&ic::FOLDER, folder_name(folder), folder),
        Item::NewChat => (&ic::PLUS_SMALL, "New chat", folder_name(&open.folder)),
        Item::BrowseAll => (&ic::MAGNIFYING_GLASS, "Browse all chats", ""),
        Item::OpenFolder => (&ic::FOLDER_ADD_LEFT, "Open folder...", ""),
        Item::ClearFolders => (&ic::OUTLINE_TRASH, "Clear recent folders", ""),
    };
    let meta = |words: String| text(words).font(dlg::COMPACT_TIME_STYLE).color(p.faint);
    let mut line = row()
        .key(format!("recents-row-{at}"))
        .role("option")
        .label(title.to_owned())
        .focus_selected(lit)
        .w_full()
        .h(dlg::COMPACT_ROW_H)
        .pl(8.0)
        .pr(6.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .hover_group_focus()
        .hover(p.hover)
        .focus_default(p)
        .cursor(Cursor::Pointer)
        .child(icon(glyph, 16.0).color(p.icon_muted))
        .child(text(title.to_owned()).font(UI).color(p.text).shrink().min_w(0.0).truncate())
        .child(el().key("detail").grow(1.0).shrink().min_w(0.0).child(text(detail.to_owned()).font(UI).color(p.faint).truncate()));
    if lit {
        line = line.fill(p.hover);
    }
    line = match item {
        Item::Chat(chat) => line
            .children((active == Some(chat.id.as_str())).then(|| meta("Active".into())))
            .child(meta(ago(now, chat.updated))),
        Item::Folder(folder) => {
            let current = folder_key(folder) == folder_key(&open.folder);
            line.children(current.then(|| meta("Current".into()))).child(folder_actions(p, folder))
        }
        _ => line,
    };
    let act = act_of(open, item);
    line.on_press(move |s: &mut App, tx: &mut Tx| pick(s, &act, tx))
}

/// The buttons a folder's row shows under the pointer.
fn folder_actions(p: &Pal, folder: &str) -> El {
    let button = |key: &'static str, glyph: &'static Icon, label: &'static str| {
        row()
            .key(key)
            .role("button")
            .label(label)
            .help(label)
            .size(22.0, 22.0)
            .center()
            .radius(6.0)
            .hover(p.hover)
            .press(p.pressed)
            .focus_default(p)
            .child(icon(glyph, 14.0).color(p.icon_muted))
    };
    let mut actions = row().key("actions").gap(2.0).group_opacity(0.0, 1.0);
    // A browser page has no file manager to show it in.
    #[cfg(not(target_arch = "wasm32"))]
    {
        let shown = folder.to_owned();
        actions = actions.child(button("recents-folder-show", &ic::OUTLINE_EYE, "Show in File Explorer").on_press(move |s: &mut App, _: &mut Tx| {
            let shown = crate::view::location_card::reveal_target(s, &shown).and_then(|t| crate::view::location_card::reveal(&t));
            if let Err(e) = shown {
                crate::status_toast::fail(s, "Recent folders", &e);
            }
        }));
    }
    let gone = folder.to_owned();
    actions.child(button("recents-folder-remove", &ic::CLOSE, "Remove from recent folders").on_press(move |s: &mut App, _: &mut Tx| {
        request(s, Some(("/api/recent/folders/remove", json!({ "directory": gone }))));
    }))
}
