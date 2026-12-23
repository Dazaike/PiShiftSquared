//! A project's own settings (`settings/shell.tsx`'s `ProjectSettings`, `workspaces/project.tsx`):
//! the rail's Back to projects over General and Extensions. General reads the project's avatar
//! and name over its menu, then Project name (saved when the field loses focus), Icon (an image
//! chosen or dropped, or the custom one taken off), Color (while no image is set) and Auto-accept
//! permissions (the default, On or Off for this project); a save that fails says so under its
//! field with Retry.

mod avatar;
mod menu;

use opencode_i18n::t;
use opencode_kit::model::{Project, project_meta};
use opencode_kit::servers::ServerKey;
use opencode_ui::focus::FocusExt;
use opencode_ui::popup::PopupHost;
use rune::{Cursor, El, Icon, TextEdit, TextStyle, Tx, col, el, icon, row, text};
use rune_theme_opencode::icons as ic;
use serde_json::{Value, json};
use opencode_ui::palette::{Pal, kit};

use super::{Page, header, page, select};
use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsRequest};
use crate::{list, setting};

pub(crate) use avatar::read_icon_patch;
pub use menu::{options, options_with};

/// A project page's tab (`SettingsProjectTab`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Tab {
    #[default]
    General,
    Extensions,
}

impl Tab {
    pub const ALL: [Tab; 2] = [Tab::General, Tab::Extensions];

    pub fn id(self) -> &'static str {
        match self { Tab::General => "project-general", Tab::Extensions => "project-extensions" }
    }
    pub fn label(self) -> &'static str {
        match self {
            Tab::General => t!("settings.general.section.general"),
            Tab::Extensions => t!("settings.tab.extensions"),
        }
    }
    pub fn icon(self) -> &'static Icon {
        match self { Tab::General => &ic::FOLDER, Tab::Extensions => &ic::EXTENSIONS }
    }
}

/// A field whose last save failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Field {
    Name,
    Icon,
}

/// What the page holds for the project it shows.
#[derive(Default)]
pub struct State {
    /// The server whose project `dir` the fields were filled for.
    pub server: Option<ServerKey>,
    /// The project the fields were filled for.
    pub dir: String,
    /// The project ID matching `(server, dir)`, retained so dirty edits flush after switching away.
    pub project_id: String,
    /// The default folder basename for `(server, dir)`, used to clear an unchanged display name on flush.
    pub folder_name: String,
    pub name: TextEdit,
    pub failed: Vec<Field>,
    /// The name as last saved or read: leaving the field with another saves it.
    pub sent: String,
    /// A Projects row being renamed in place, by folder, and its field.
    pub renaming: Option<String>,
    pub rename: TextEdit,
    /// Whether the server reported `LocationNotFoundError` for the loaded project's folder
    /// (`workspaces/location.tsx:63-77`, works on both local and remote servers).
    pub missing: bool,
    pub extensions: super::project_extensions::State,
}

/// The project `dir` names.
pub fn project<'a>(s: &'a dyn SettingsHost, dir: &str) -> Option<&'a Project> { s.project_at(dir) }

fn project_by_id<'a>(s: &'a dyn SettingsHost, id: &str) -> Option<&'a Project> {
    s.projects().iter().find(|p| p.id == id)
}

fn active_project_id(s: &dyn SettingsHost) -> Option<String> {
    let dir = s.settings_pages().project.dir.as_str();
    project(s, dir).map(|x| x.id.clone())
}

/// Fills the fields for `dir`'s project on the active server, as it opens.
pub fn load(s: &mut dyn SettingsHost, dir: &str, tab: Tab) {
    let server = s.active_server_key();
    let changed = {
        let st = &s.settings_pages().project;
        st.server.as_ref() != Some(&server) || st.dir != dir
    };
    if changed {
        flush_dirty(s, true);
        let found = project(s, dir);
        let project_id = found.map(|p| p.id.clone()).unwrap_or_default();
        let folder_name = super::projects::folder_name(found.map_or(dir, |p| p.directory.as_str()));
        let meta = found.map(|p| project_meta(&p.id)).unwrap_or_default();
        let shown = if meta.name.is_empty() { folder_name.clone() } else { meta.name.clone() };
        let st = &mut s.settings_pages_mut().project;
        st.server = Some(server.clone());
        st.dir = dir.to_owned();
        st.project_id = project_id;
        st.folder_name = folder_name;
        st.name = TextEdit::new(&shown);
        st.sent = shown;
        st.failed.clear();
        st.missing = false;
    } else {
        resolve_project_id(s);
    }
    if !dir.is_empty() {
        s.spawn_job(SettingsJob::ForServer {
            server: server.clone(),
            request: SettingsRequest::CheckProjectLocation { server, dir: dir.to_owned() },
        });
    }
    if tab == Tab::Extensions {
        super::project_extensions::load(s, dir);
    }
}

/// The project's tab `tab`.
pub fn view<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal, dir: &str, tab: Tab) -> El {
    let Some(x) = project(s, dir).cloned() else {
        return page(p, "settings-project-page", header(p, t!("rune.settings.project.menu"), ""), el());
    };
    match tab {
        Tab::General => general(s, p, &x),
        Tab::Extensions => super::project_extensions::view(s, p, &x),
    }
}

const COPY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0);
const TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(16.0);
const FAILED: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0);
const HINT_CODE: TextStyle = TextStyle::new(12.0, 440.0).lh(20.0).mono();

/// `ProjectFolderMissing` (`project-folder-missing.tsx`, `project.css:105-140`): shown at the
/// top of Project › General and Project › Extensions when the project's folder is gone on disk.
pub fn folder_missing(p: &Pal, dir: &str) -> El {
    let copy = col()
        .grow(1.0).shrink().min_w(0.0).gap(2.0)
        .child(text(t!("project.settings.folderMissing.title")).font(TITLE).color(p.text).wrap())
        .child(text(dir.to_owned()).font(HINT_CODE).color(p.muted).wrap_anywhere())
        .child(text(t!("project.settings.folderMissing.description")).font(COPY).color(p.muted).wrap());
    row()
        .key("project-settings-folder-missing").role("status")
        .w_full().px(16.0).py(12.0).gap(8.0).items_start().radius(8.0)
        .fill(p.layer1).box_shadow(Pal::ring_in(p.border_muted))
        .child(icon(&ic::WARNING, 16.0).color(p.warning))
        .child(copy)
}

struct ProjectPageSlots {
    avatar: El,
    options: El,
    name_field: El,
    icon_btn: El,
    color_picker: Option<El>,
    auto_accept: El,
}

#[inline(never)]
fn build_project_page(s: &dyn SettingsHost, p: &Pal, x: &Project, slots: ProjectPageSlots) -> El {
    let title_block = col().grow(1.0).shrink().min_w(0.0).gap(4.0)
        .child(text(super::projects::name(x)).font(super::TITLE).color(p.text).truncate());
    let head = row().key("settings-tab-header").w_full().min_h(32.0).gap(16.0).center_y()
        .child(row().grow(1.0).shrink().min_w(0.0).gap(12.0).center_y().child(slots.avatar).child(title_block))
        .child(slots.options);
    let mut rows = vec![
        ("settings-project-name", setting(p, "settings-project-name", t!("project.settings.name.title"), t!("project.settings.name.description"), slots.name_field)),
        ("settings-project-icon", setting(p, "settings-project-icon", t!("dialog.project.edit.icon"), t!("project.settings.icon.description"), slots.icon_btn)),
    ];
    if let Some(colors) = slots.color_picker {
        rows.push(("settings-project-color", setting(p, "settings-project-color", t!("dialog.project.edit.color"), t!("project.settings.color.description"), colors)));
    }
    rows.push(("settings-project-auto-accept-permissions", setting(p, "settings-project-auto-accept-permissions", t!("command.permissions.autoaccept.enable"), t!("project.settings.autoAccept.description"), slots.auto_accept)));
    let card = list(p, "settings-project-list", super::rows(s, p, 20.0, rows));
    let body = col().w_full().gap(16.0).children(s.settings_pages().project.missing.then(|| folder_missing(p, &x.directory))).child(card);
    page(p, "settings-project-page", head, body)
}

fn general<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal, x: &Project) -> El {
    let st = &s.settings_pages().project;
    let folder = super::projects::folder_name(&x.directory);
    let name_failed = st.failed.contains(&Field::Name);
    let mut name_builder = rune_kit::TextInput::new(&st.name)
        .placeholder(folder)
        .label(t!("project.settings.name.title"))
        // `.project-settings-name { width: min(280px, 100%); }` inside `width: auto`
        // `[data-slot="settings-row-control"]` resolves to the `<input>`'s intrinsic width (195 px at 1x).
        .width(if crate::rows_wrap() { None } else { Some(195.0) })
        .spellcheck(s.settings().spellcheck)
        .text_style(super::NAME_REGULAR)
        .height(28.0)
        .selection_style(p.field_selection)
        .invalid(name_failed)
        .on_edit(|s: &mut H| &mut s.settings_pages_mut().project.name);
    if name_failed {
        name_builder = name_builder.description(t!("common.requestFailed"));
    }
    let mut name_input = name_builder
        .build(&kit(p))
        .key("settings-project-name-input");
    if name_failed {
        name_input = name_input.described_by("project-settings-save-failed");
    }
    let name_field = col().items_end().gap(6.0).child(name_input).children(name_failed.then(|| save_failed::<H>(p, Field::Name)));
    build_project_page(
        s,
        p,
        x,
        ProjectPageSlots {
            avatar: avatar::view(s, p, x),
            options: options(s, p, x, "settings-project-options", 28.0),
            name_field,
            icon_btn: avatar::icon_button(s, p, x),
            color_picker: x.icon.override_url.is_empty().then(|| avatar::colors::<H>(p, x)),
            auto_accept: auto_accept(s, p, x),
        },
    )
}

fn pick_project_auto_accept(s: &mut dyn SettingsHost, id: &str, _tx: &mut Tx) {
    let Some(project_id) = active_project_id(s) else { return };
    s.set_project_auto_accept(&project_id, match id { "on" => Some(true), "off" => Some(false), _ => None });
}

#[inline(never)]
fn auto_accept_options(default_on: bool) -> Vec<(String, String)> {
    let default = if default_on { t!("project.settings.autoAccept.default.on") } else { t!("project.settings.autoAccept.default.off") };
    vec![
        ("default".to_owned(), default.to_owned()),
        ("on".to_owned(), t!("project.settings.autoAccept.on").to_owned()),
        ("off".to_owned(), t!("project.settings.autoAccept.off").to_owned()),
    ]
}

fn auto_accept<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal, x: &Project) -> El {
    let options = auto_accept_options(s.settings().auto_accept);
    let current = match s.project_auto_accept(&x.id) { Some(true) => "on", Some(false) => "off", None => "default" };
    select(s, p, "settings-project-auto-accept-permissions-select", t!("command.permissions.autoaccept.enable"), options, current, pick_project_auto_accept)
}

#[inline(never)]
fn save_failed_retry_face(p: &Pal) -> El {
    text(t!("common.retry")).key("project-settings-save-retry").role("button").label_static(t!("common.retry"))
        .font(FAILED).color(p.text).radius(4.0).cursor(Cursor::Pointer).focus_default(p)
        .spans(vec![rune::Span::new(0, t!("common.retry").len()).underline(p.text)])
}

#[inline(never)]
fn save_failed_row(p: &Pal, retry: El) -> El {
    row().key("project-settings-save-failed").role("alert").gap(8.0).center_y().justify_end()
        .child(text(t!("common.requestFailed")).font(FAILED).color(p.danger)).child(retry)
}

fn save_failed<H: SettingsHost + 'static>(p: &Pal, field: Field) -> El {
    save_failed_row(p, save_failed_retry_face(p).on_press(move |s: &mut H, tx: &mut Tx| save(s, field, tx)))
}

fn has_dirty_name(st: &State, force: bool) -> bool {
    (force || !st.name.focused) && st.name.text.trim() != st.sent
}

/// Backfills `project_id` and `folder_name` once metadata arrives for `(st.server, st.dir)`
/// on the currently active server; never reads another server's project list.
fn resolve_project_id(s: &mut dyn SettingsHost) -> bool {
    {
        let st = &s.settings_pages().project;
        if st.server.is_none() {
            return false;
        }
        if !st.project_id.is_empty() {
            return true;
        }
        if st.dir.is_empty() {
            return false;
        }
    }
    let active = s.active_server_key();
    let dir = {
        let st = &s.settings_pages().project;
        if st.server.as_ref() != Some(&active) {
            return false;
        }
        st.dir.clone()
    };
    let Some(found) = project(s, &dir) else { return false };
    if found.id.is_empty() {
        return false;
    }
    let id = found.id.clone();
    let folder_name = super::projects::folder_name(&found.directory);
    let st = &mut s.settings_pages_mut().project;
    st.project_id = id;
    if !folder_name.is_empty() {
        st.folder_name = folder_name;
    }
    true
}

fn flush_dirty(s: &mut dyn SettingsHost, force: bool) {
    if !resolve_project_id(s) {
        return;
    }
    if !has_dirty_name(&s.settings_pages().project, force) {
        return;
    }
    let st = &mut s.settings_pages_mut().project;
    let Some(server) = st.server.clone() else { return };
    let typed = st.name.text.trim().to_owned();
    st.sent.clone_from(&typed);
    let id = st.project_id.clone();
    let body = json!({ "name": if typed == st.folder_name { "" } else { typed.as_str() } });
    patch(s, server, &id, Field::Name, body);
}

/// A field left with a change saves it (Desktop saves on `blur`); leaving General flushes immediately.
pub fn poll(s: &mut dyn SettingsHost, _tx: &mut Tx) -> bool {
    let open = s.settings_open();
    let force = {
        let pages = s.settings_pages();
        let st = &pages.project;
        if st.server.is_none() || (st.project_id.is_empty() && st.dir.is_empty()) {
            return false;
        }
        let force = !(open && matches!(pages.page, Page::Project(_, Tab::General)));
        if !st.project_id.is_empty() && !has_dirty_name(st, force) {
            return false;
        }
        force
    };
    flush_dirty(s, force);
    false
}

fn save(s: &mut dyn SettingsHost, field: Field, _tx: &mut Tx) {
    let (server, dir) = {
        let st = &s.settings_pages().project;
        let Some(server) = st.server.clone() else { return };
        (server, st.dir.clone())
    };
    if s.active_server_key() != server {
        return;
    }
    let Some(x) = project(s, &dir).cloned() else { return };
    let st = &s.settings_pages().project;
    let body = match field {
        Field::Name => {
            let typed = st.name.text.trim();
            json!({ "name": if typed == super::projects::folder_name(&x.directory) { "" } else { typed } })
        }
        Field::Icon => avatar::icon_patch(&x.icon.color, &x.icon.override_url),
    };
    patch(s, server, &x.id, field, body);
}

fn patch_request(s: &mut dyn SettingsHost, server: ServerKey, id: &str, field: Field, request: SettingsRequest) {
    let clear_failed = {
        let st = &s.settings_pages().project;
        st.server.as_ref() == Some(&server) && st.project_id == id && st.failed.contains(&field)
    };
    if clear_failed {
        s.settings_pages_mut().project.failed.retain(|f| *f != field);
    }
    s.spawn_job(SettingsJob::ForServer { server, request });
}

fn patch(s: &mut dyn SettingsHost, server: ServerKey, id: &str, field: Field, body: Value) {
    let request = SettingsRequest::PatchProject { server: server.clone(), id: id.to_owned(), field, body };
    patch_request(s, server, id, field, request);
}

/// Opens Settings on project `dir`'s own General page (Edit project).
pub fn edit_project(s: &mut dyn SettingsHost, dir: &str, tx: &mut Tx) {
    tx.instant();
    crate::open_settings_tx(s, Page::Project(dir.to_owned(), Tab::General), tx);
}

/// Renames project `dir` as a Projects row's field has it (`createInlineRename`).
pub fn commit_project_rename(s: &mut dyn SettingsHost, _tx: &mut Tx) {
    let (dir, typed) = {
        let st = &mut s.settings_pages_mut().project;
        let Some(dir) = st.renaming.take() else { return };
        (dir, st.rename.text.trim().to_owned())
    };
    let server = s.active_server_key();
    let Some(x) = project(s, &dir).cloned() else { return };
    if typed.is_empty() || typed == super::projects::name(&x) {
        return;
    }
    let name = if typed == super::projects::folder_name(&dir) { String::new() } else { typed };
    s.spawn_job(SettingsJob::ForServer {
        server: server.clone(),
        request: SettingsRequest::RenameProject { server, id: x.id, name },
    });
}
