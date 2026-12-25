//! The memory browser: what omp remembers, from the bridge's `/api/memory`, searched by bank and
//! kind, and opened one at a time to read, rewrite or delete.

mod view;

use std::time::Duration;

use opencode_kernel::Slot;
use opencode_kit::client::encode_component;
use opencode_kit::wire_error::WireError;
use rune::{TextEdit, Tx};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::App;

pub(crate) use view::layer;

pub(crate) static MEMORY: Slot<State> = Slot::new();

const SEARCH: &str = "memory-search";
const SCROLL: &str = "memory-scroll";
/// Entries a page of the list holds.
const PAGE: usize = 50;
/// A change starts an omp and embeds the new text, which the bridge allows two minutes.
const CHANGE_TIMEOUT: Duration = Duration::from_secs(150);

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Memory,
    Summary,
    Fact,
    File,
}

impl Kind {
    fn wire(self) -> &'static str {
        match self {
            Kind::Memory => "memory",
            Kind::Summary => "summary",
            Kind::Fact => "fact",
            Kind::File => "file",
        }
    }
}

#[derive(Clone, Deserialize)]
struct Entry {
    id: String,
    kind: Kind,
    content: String,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    timestamp: Option<String>,
    #[serde(default)]
    summarised: bool,
}

#[derive(Deserialize, Default)]
struct Counts {
    #[serde(default)]
    memory: usize,
    #[serde(default)]
    summary: usize,
    #[serde(default)]
    fact: usize,
    #[serde(default)]
    file: usize,
}

#[derive(Deserialize)]
struct Bank {
    id: String,
    counts: Counts,
}

#[derive(Deserialize)]
struct Page {
    banks: Vec<Bank>,
    bank: String,
    kind: Kind,
    entries: Vec<Entry>,
    total: usize,
}

/// One row of the list: the entry, and its first words on one line.
struct Row {
    preview: String,
    entry: Entry,
}

#[derive(PartialEq)]
enum List {
    /// A new search, bank or kind; the rows shown are the last one's.
    Loading,
    Ready,
    /// The next page.
    More,
    Failed(String),
}

/// Where the open entry is in being read or changed.
enum Stage {
    /// Its full text is on the way; the list's preview shows meanwhile.
    Loading,
    Reading,
    Editing,
    Confirming,
    /// A save or a delete is with omp.
    Changing,
}

struct Detail {
    entry: Entry,
    stage: Stage,
    /// What went wrong with the last read or change.
    error: Option<String>,
}

struct Open {
    search: TextEdit,
    /// The row the arrows lit.
    lit: usize,
    bank: String,
    kind: Kind,
    banks: Vec<Bank>,
    rows: Vec<Row>,
    total: usize,
    list: List,
    detail: Option<Detail>,
}

#[derive(Default)]
pub(crate) struct State {
    open: Option<Box<Open>>,
    /// The text being rewritten; outside `open` so the field's binding always has it.
    edit: TextEdit,
    /// Numbers list requests, so only the newest one's answer applies.
    listed: u64,
    /// Numbers entry requests likewise.
    opened: u64,
}

fn state(s: &mut App) -> &mut State {
    s.kernel.slots.get_mut(&MEMORY)
}

fn open_mut(s: &mut App) -> Option<&mut Open> {
    state(s).open.as_deref_mut()
}

fn detail_mut(s: &mut App) -> Option<&mut Detail> {
    open_mut(s)?.detail.as_mut()
}

/// Opens the browser, or closes it if it's showing.
pub(crate) fn toggle(s: &mut App, tx: &mut Tx) {
    s.close_settings();
    tx.animated();
    let state = state(s);
    if state.open.take().is_some() {
        return;
    }
    let mut search = TextEdit::new("");
    search.focused = true;
    state.open = Some(Box::new(Open {
        search,
        lit: 0,
        bank: String::new(),
        kind: Kind::Memory,
        banks: Vec::new(),
        rows: Vec::new(),
        total: 0,
        list: List::Loading,
        detail: None,
    }));
    tx.focus_when_shown(SEARCH, false);
    load(s, 0);
}

/// Steps one level out: from editing or confirming to reading, from an entry to the list, and from
/// the list to closed.
fn back(s: &mut App, tx: &mut Tx) {
    tx.animated();
    let state = state(s);
    let Some(open) = state.open.as_deref_mut() else { return };
    match open.detail.as_mut() {
        Some(detail) if matches!(detail.stage, Stage::Editing | Stage::Confirming) => detail.stage = Stage::Reading,
        Some(_) => {
            open.detail = None;
            tx.focus_when_shown(SEARCH, false);
        }
        None => state.open = None,
    }
}

/// Lists from `offset`: 0 starts the list over.
fn load(s: &mut App, offset: usize) {
    let state = state(s);
    state.listed += 1;
    let seq = state.listed;
    let Some(open) = state.open.as_deref_mut() else { return };
    open.list = if offset == 0 { List::Loading } else { List::More };
    if offset == 0 {
        open.lit = 0;
    }
    let path = format!(
        "/api/memory?bank={}&kind={}&query={}&offset={offset}&limit={PAGE}",
        encode_component(&open.bank),
        open.kind.wire(),
        encode_component(open.search.text.trim()),
    );
    s.job_async(move |srv| async move {
        let reply = srv.get_bytes(&path).await;
        Box::new(move |s: &mut App, _: &mut Tx| listed(s, seq, offset, reply)) as crate::jobs::Apply
    });
}

/// The `data` of a bridge reply.
fn data<T: serde::de::DeserializeOwned>(reply: Result<Vec<u8>, WireError>) -> Result<T, String> {
    #[derive(Deserialize)]
    struct Body<T> {
        data: T,
    }
    let bytes = reply.map_err(|e| e.kind.to_string())?;
    serde_json::from_slice::<Body<T>>(&bytes).map(|body| body.data).map_err(|e| format!("Unexpected reply: {e}"))
}

fn listed(s: &mut App, seq: u64, offset: usize, reply: Result<Vec<u8>, WireError>) {
    let state = state(s);
    if seq != state.listed {
        return;
    }
    let Some(open) = state.open.as_deref_mut() else { return };
    let page: Page = match data(reply) {
        Ok(page) => page,
        Err(error) => {
            open.list = List::Failed(error);
            return;
        }
    };
    if offset == 0 {
        open.rows.clear();
    }
    open.rows.extend(page.entries.into_iter().map(|entry| Row { preview: preview(&entry.content), entry }));
    open.banks = page.banks;
    open.bank = page.bank;
    open.kind = page.kind;
    open.total = page.total;
    open.list = List::Ready;
}

/// The first words of a memory on one line.
fn preview(content: &str) -> String {
    let mut line = String::new();
    for word in content.split_whitespace() {
        if line.len() > 160 {
            break;
        }
        if !line.is_empty() {
            line.push(' ');
        }
        line.extend(word.chars().take(160));
    }
    line
}

fn show(s: &mut App, at: usize, tx: &mut Tx) {
    tx.animated();
    let Some(open) = open_mut(s) else { return };
    let Some(row) = open.rows.get(at) else { return };
    let entry = row.entry.clone();
    open.lit = at;
    open.detail = Some(Detail { entry, stage: Stage::Loading, error: None });
    read(s);
}

/// Reads the open entry in full.
fn read(s: &mut App) {
    let state = state(s);
    state.opened += 1;
    let seq = state.opened;
    let Some(open) = state.open.as_deref() else { return };
    let Some(detail) = &open.detail else { return };
    let path = format!(
        "/api/memory/entry?bank={}&kind={}&id={}",
        encode_component(&open.bank),
        detail.entry.kind.wire(),
        encode_component(&detail.entry.id),
    );
    s.job_async(move |srv| async move {
        let reply = srv.get_bytes(&path).await;
        Box::new(move |s: &mut App, _: &mut Tx| {
            if seq != self::state(s).opened {
                return;
            }
            let Some(detail) = detail_mut(s) else { return };
            match data(reply) {
                Ok(entry) => detail.entry = entry,
                Err(error) => detail.error = Some(error),
            }
            detail.stage = Stage::Reading;
        }) as crate::jobs::Apply
    });
}

fn edit(s: &mut App, tx: &mut Tx) {
    tx.animated();
    let state = state(s);
    let Some(detail) = state.open.as_deref_mut().and_then(|o| o.detail.as_mut()) else { return };
    detail.stage = Stage::Editing;
    detail.error = None;
    let mut text = TextEdit::new(&detail.entry.content);
    text.focused = true;
    state.edit = text;
    tx.focus_when_shown(view::EDITOR, false);
}

fn confirm(s: &mut App, tx: &mut Tx) {
    tx.animated();
    if let Some(detail) = detail_mut(s) {
        detail.stage = Stage::Confirming;
        detail.error = None;
    }
}

/// Saves the edited text, or with `delete` deletes the open entry.
fn change(s: &mut App, delete: bool) {
    let state = state(s);
    let text = state.edit.text.trim().to_owned();
    let Some(open) = state.open.as_deref_mut() else { return };
    let Some(detail) = open.detail.as_mut() else { return };
    if !delete && (text.is_empty() || text == detail.entry.content) {
        detail.stage = Stage::Reading;
        return;
    }
    detail.stage = Stage::Changing;
    detail.error = None;
    let mut body = json!({ "bank": open.bank, "kind": detail.entry.kind.wire(), "id": detail.entry.id });
    let (method, path) = if delete {
        ("POST", "/api/memory/delete")
    } else {
        body["content"] = Value::String(text);
        ("PATCH", "/api/memory/entry")
    };
    state.opened += 1;
    let seq = state.opened;
    s.job_async(move |srv| async move {
        let reply = srv.write_within(method, path, Some(body), CHANGE_TIMEOUT).await;
        Box::new(move |s: &mut App, tx: &mut Tx| changed(s, seq, delete, reply, tx)) as crate::jobs::Apply
    });
}

fn changed(s: &mut App, seq: u64, delete: bool, reply: Result<Value, WireError>, tx: &mut Tx) {
    let current = seq == state(s).opened && detail_mut(s).is_some();
    if let Err(error) = reply {
        let error = error.kind.to_string();
        match detail_mut(s).filter(|_| current) {
            Some(detail) => {
                // A failed save keeps the text that was typed.
                detail.stage = if delete { Stage::Reading } else { Stage::Editing };
                detail.error = Some(error);
            }
            None => crate::status_toast::fail(s, "Memory", &error),
        }
        return;
    }
    tx.animated();
    if let Some(open) = open_mut(s).filter(|_| current) {
        if delete {
            open.detail = None;
            tx.focus_when_shown(SEARCH, false);
        } else {
            // omp may have redacted what was saved.
            read(s);
        }
    }
    load(s, 0);
}
