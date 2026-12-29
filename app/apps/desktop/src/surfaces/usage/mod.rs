//! PiShift's provider usage tracker: the bridge's `/api/usage` state, its polling and writes, and
//! provider icons. The bridge filters, orders and combines the quotas; [`strip`] draws what it
//! says, [`popup`] lists one provider's accounts and [`settings`] edits its settings.

mod popup;
pub(crate) mod settings;
pub(crate) mod strip;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use opencode_kernel::{Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::wire_error::WireError;
use rune::{Image, ImageCache, TextEdit, Tx};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::App;

pub(crate) static USAGE: Slot<State> = Slot::new();

/// How long after a failed read the next one goes.
const RETRY_S: f64 = 30.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Gauge {
    #[default]
    Bar,
    Circle,
    Battery,
}

impl Gauge {
    fn id(self) -> &'static str {
        match self {
            Self::Bar => "bar",
            Self::Circle => "circle",
            Self::Battery => "battery",
        }
    }

    fn parse(id: &str) -> Self {
        match id {
            "circle" => Self::Circle,
            "battery" => Self::Battery,
            _ => Self::Bar,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Tier {
    Low,
    Med,
    High,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    provider: String,
    provider_name: String,
    #[serde(default)]
    account: Option<String>,
    label: String,
    used_percent: f32,
    fill_percent: f32,
    tier: Tier,
    #[serde(default)]
    style: Gauge,
    #[serde(default)]
    enabled: bool,
    title: String,
    #[serde(default)]
    icon: Option<String>,
}

/// One provider account and its quota windows, uncombined.
#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Section {
    /// The provider and the account, NUL between.
    key: String,
    #[serde(default)]
    account: Option<String>,
    limits: Vec<Limit>,
}

impl Section {
    fn provider(&self) -> &str {
        self.key.split('\0').next().unwrap_or_default()
    }
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limit {
    /// The window's name, shortened; `title` is the whole of it.
    label: String,
    title: String,
    used_percent: f32,
    fill_percent: f32,
    tier: Tier,
    #[serde(default)]
    resets_in: Option<String>,
}

/// Prepaid money left with a provider, which has no quota to fill.
#[derive(Debug, PartialEq, Deserialize)]
struct Balance {
    provider: String,
    usd: f64,
    title: String,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    /// Kept whole, so keys this UI doesn't know go back to the bridge unchanged.
    settings: Map<String, Value>,
    #[serde(default)]
    strip: Vec<Item>,
    #[serde(default)]
    balances: Vec<Balance>,
    #[serde(default)]
    quotas: Vec<Item>,
    #[serde(default)]
    sections: Vec<Section>,
    #[serde(default)]
    updated_at: f64,
    #[serde(default)]
    error: Option<String>,
}

impl Data {
    fn flag(&self, key: &str) -> bool {
        self.settings.get(key).and_then(Value::as_bool).unwrap_or(false)
    }

    fn word(&self, key: &str) -> &str {
        self.settings.get(key).and_then(Value::as_str).unwrap_or_default()
    }

    /// The refresh interval in milliseconds; `None` is manual.
    fn interval_ms(&self) -> Option<u64> {
        self.settings.get("refreshIntervalMs").and_then(Value::as_f64).map(|ms| ms as u64)
    }

    fn poll_every(&self) -> Option<f64> {
        self.flag("enabled").then(|| self.interval_ms()).flatten().map(|ms| ms.max(1000) as f64 / 1000.0)
    }
}

/// When the next `GET /api/usage` goes.
#[derive(Clone, Copy, Debug, Default)]
enum Due {
    #[default]
    Now,
    At(f64),
    Never,
}

enum Art {
    Loading,
    /// The icon for dark and light themes; one image twice unless it paints in `currentColor`.
    Ready([Image; 2]),
    Failed,
}

#[derive(Default)]
pub(crate) struct State {
    data: Option<Data>,
    /// The last request's failure.
    error: Option<String>,
    /// Numbers requests, so only the newest one's answer applies.
    seq: u64,
    in_flight: bool,
    refreshing: bool,
    due: Due,
    /// Moves when what the views draw changes.
    rev: u64,
    /// The provider whose accounts the popup shows.
    open: Option<String>,
    /// Custom seconds, chosen in the interval menu or saved as a value no preset has.
    custom_open: bool,
    custom: TextEdit,
    icons: HashMap<String, Art>,
    cache: Option<ImageCache>,
}

fn state_mut(s: &mut App) -> &mut State {
    s.kernel.slots.get_mut(&USAGE)
}

/// Whether the accounts popup is up, which holds a sidebar peek open.
pub(crate) fn popup_open(s: &App) -> bool {
    s.kernel.slots.try_untracked(&USAGE).is_some_and(|u| u.open.is_some())
}

/// What changes what the views draw, for memos that don't see the slot's reads.
pub(crate) fn revision(s: &App) -> u64 {
    s.kernel.slots.try_untracked(&USAGE).map_or(0, |u| u.rev)
}

enum Request {
    Get,
    Refresh,
    Put(Value),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Get,
    Refresh,
    Put,
}

fn send(s: &mut App, request: Request) {
    if s.live_server_ref().is_none() {
        return;
    }
    let kind = match request {
        Request::Get => Kind::Get,
        Request::Refresh => Kind::Refresh,
        Request::Put(_) => Kind::Put,
    };
    let u = state_mut(s);
    u.seq += 1;
    u.in_flight = true;
    if kind == Kind::Refresh {
        u.refreshing = true;
        u.rev += 1;
    }
    let seq = u.seq;
    s.job_async(move |srv| async move {
        let reply = match request {
            Request::Get => srv
                .get_bytes("/api/usage")
                .await
                .map(|bytes| serde_json::from_slice(&bytes).unwrap_or(Value::Null)),
            Request::Refresh => srv.write("POST", "/api/usage/refresh", Some(Value::Object(Map::new()))).await,
            Request::Put(body) => srv.write("PUT", "/api/usage/settings", Some(body)).await,
        };
        Box::new(move |s: &mut App, tx: &mut Tx| apply(s, seq, kind, reply, tx)) as crate::jobs::Apply
    });
}

fn apply(s: &mut App, seq: u64, kind: Kind, reply: Result<Value, WireError>, tx: &mut Tx) {
    let now = *s.clock;
    let u = state_mut(s);
    if kind == Kind::Refresh {
        u.refreshing = false;
        u.rev += 1;
    }
    if seq != u.seq {
        // A newer request answers; a refresh's new numbers are read after it.
        if kind == Kind::Refresh {
            send(s, Request::Get);
        }
        return;
    }
    u.in_flight = false;
    let parsed = reply.map_err(|e| (e.status(), e.kind.to_string())).and_then(|mut v| {
        serde_json::from_value::<Data>(v["data"].take()).map_err(|e| (None, format!("Unexpected usage reply: {e}")))
    });
    let failed = match parsed {
        Ok(data) => {
            u.due = data.poll_every().map_or(Due::Never, |every| Due::At(now + every));
            if !u.custom.focused {
                let seconds = (data.interval_ms().unwrap_or(60_000) / 1000).to_string();
                if u.custom.text != seconds {
                    u.custom = TextEdit::new(&seconds);
                }
            }
            if u.error.take().is_some() || u.data.as_ref() != Some(&data) {
                u.data = Some(data);
                u.rev += 1;
            }
            None
        }
        Err((status, message)) => {
            u.due = match kind {
                // Read back what the bridge actually has.
                Kind::Put => Due::Now,
                // A server without the usage API isn't asked again.
                _ if status == Some(404) && u.data.is_none() => Due::Never,
                _ => Due::At(now + RETRY_S),
            };
            u.error = Some(message.clone());
            u.rev += 1;
            (kind != Kind::Get).then_some(message)
        }
    };
    match u.due {
        Due::Now => tx.wake_after(Duration::ZERO),
        Due::At(at) => tx.wake_after(Duration::from_secs_f64((at - now).max(0.0))),
        Due::Never => {}
    }
    match failed {
        Some(message) => crate::status_toast::fail(s, "Usage Tracker", &message),
        None => load_icons(s),
    }
}

fn poll(s: &mut App, now: f64) -> bool {
    let Some(u) = s.kernel.slots.try_untracked(&USAGE) else { return false };
    // The popup goes with its row: the sidebar hid, or the strip dropped the provider.
    if let Some(open) = &u.open
        && !(strip::in_sidebar(s) && u.data.as_ref().is_some_and(|d| d.flag("enabled") && d.strip.iter().any(|i| &i.provider == open)))
    {
        popup::close(s);
    }
    let Some(u) = s.kernel.slots.try_untracked(&USAGE) else { return false };
    let due = match u.due {
        Due::Now => true,
        Due::At(at) => now >= at,
        Due::Never => false,
    };
    if due && !u.in_flight && !u.refreshing && !crate::headless() {
        send(s, Request::Get);
    }
    false
}

/// Queries the providers again.
pub(crate) fn refresh(s: &mut App) {
    if !s.kernel.slots.untracked(&USAGE).refreshing {
        send(s, Request::Refresh);
    }
}

pub(crate) fn open_settings(s: &mut App) {
    popup::close(s);
    send(s, Request::Get);
    s.open_settings_at(crate::settings::pages::Page::Usage);
}

/// Sets one setting, drawn at once, and saves the settings.
fn set(s: &mut App, key: &str, value: Value) {
    let u = state_mut(s);
    let Some(data) = u.data.as_mut() else { return };
    data.settings.insert(key.to_owned(), value);
    u.rev += 1;
    let body = Value::Object(data.settings.clone());
    send(s, Request::Put(body));
}

/// Edits the quota list (order, enabled, style) and saves it as the settings' `quotas`.
fn edit_quotas(s: &mut App, edit: impl FnOnce(&mut Vec<Item>)) {
    let u = state_mut(s);
    let Some(data) = u.data.as_mut() else { return };
    edit(&mut data.quotas);
    let old = data.settings.get("quotas").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let quotas = data
        .quotas
        .iter()
        .map(|q| {
            let mut entry = old
                .iter()
                .filter_map(Value::as_object)
                .find(|o| {
                    o.get("provider").and_then(Value::as_str) == Some(&q.provider)
                        && o.get("account").and_then(Value::as_str) == q.account.as_deref()
                        && o.get("label").and_then(Value::as_str) == Some(&q.label)
                })
                .cloned()
                .unwrap_or_default();
            entry.insert("provider".into(), q.provider.clone().into());
            if let Some(account) = &q.account {
                entry.insert("account".into(), account.clone().into());
            }
            entry.insert("label".into(), q.label.clone().into());
            entry.insert("enabled".into(), q.enabled.into());
            entry.insert("style".into(), q.style.id().into());
            Value::Object(entry)
        })
        .collect::<Vec<_>>();
    data.settings.insert("quotas".into(), quotas.into());
    u.rev += 1;
    let body = Value::Object(data.settings.clone());
    send(s, Request::Put(body));
}

/// Fetches the icons the bridge names, each path once, only from this server.
fn load_icons(s: &mut App) {
    let u = state_mut(s);
    let Some(data) = &u.data else { return };
    let mut wanted = Vec::new();
    for path in data.strip.iter().chain(&data.quotas).filter_map(|i| i.icon.as_ref()) {
        if path.starts_with('/') && !path.starts_with("//") && !u.icons.contains_key(path) {
            u.icons.insert(path.clone(), Art::Loading);
            wanted.push(path.clone());
        }
    }
    for path in wanted {
        s.job_async(move |srv| async move {
            let bytes = srv.get_bytes(&path).await.ok();
            Box::new(move |s: &mut App, _: &mut Tx| decode_icon(s, path, bytes)) as crate::jobs::Apply
        });
    }
}

fn decode_icon(s: &mut App, path: String, bytes: Option<Vec<u8>>) {
    let waker: rune::Waker = (*s.waker).clone().unwrap_or_else(|| Arc::new(|| {}));
    let u = state_mut(s);
    let art = match bytes {
        Some(bytes) if !bytes.is_empty() => {
            let cache = u.cache.get_or_insert_with(|| ImageCache::new(waker));
            Art::Ready(images(cache, bytes))
        }
        _ => Art::Failed,
    };
    u.icons.insert(path, art);
    u.rev += 1;
}

/// The icon's size in points and the raster density it's decoded at.
const ICON_PT: f32 = 12.0;
const ICON_SCALE: f32 = 3.0;

fn images(cache: &ImageCache, bytes: Vec<u8>) -> [Image; 2] {
    let head = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes).trim_ascii_start();
    let svg = [&b"<svg"[..], b"<?xml", b"<!--", b"<!DOCTYPE"].iter().any(|start| head.starts_with(start));
    if !svg {
        let image = cache.load_scaled(bytes, ICON_PT, ICON_SCALE);
        return [image.clone(), image];
    }
    match std::str::from_utf8(&bytes) {
        Ok(source) if source.contains("currentColor") => ["#ededed", "#1a1a1a"]
            .map(|ink| cache.svg(source.replace("currentColor", ink).into_bytes(), ICON_PT, ICON_SCALE)),
        _ => {
            let image = cache.svg(bytes, ICON_PT, ICON_SCALE);
            [image.clone(), image]
        }
    }
}

pub(crate) struct UsageFeature;

impl Feature<App> for UsageFeature {
    fn id(&self) -> &'static str {
        "feature.usage"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&USAGE);
        builder.schedule(crate::tick::stage::REACT_SHELL, "usage.poll", |s, now, _| poll(s, now));
        builder.register_overlay(
            OverlayRegistration::<App>::new("overlay.usage")
                .with_is_open(|s| s.kernel.slots.get(&USAGE).open.is_some())
                .with_render(crate::overlays::layer::SURFACE_POPOVER, popup::view)
                .with_key(popup::key),
        );
    }
}
