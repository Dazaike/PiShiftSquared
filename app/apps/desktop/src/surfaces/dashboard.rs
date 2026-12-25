//! The Home page, laid out as Pi Desktop's: what to start, how much has been done, what's
//! changed and where one left off. Its numbers are omp's own, from the bridge's `/api/home`.

use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_kit::wire_error::WireError;
use opencode_ui::focus::FocusExt;
use rune::{Cursor, El, Icon, TextStyle, Tx, col, el, icon, row, text};
use rune_theme_opencode::icons as ic;
use serde::Deserialize;
use serde_json::Value;

use crate::palette::Pal;
use crate::pickers::PickerHost as _;
use crate::{App, Route};

mod spend;

pub(crate) static DASHBOARD: Slot<State> = Slot::new();

static PISHIFT_MARK: Icon = Icon::svg("pishift-mark", include_str!("../../assets/pishift-mark.svg"));
const TITLE: TextStyle = TextStyle::new(20.0, 600.0).lh(26.0);
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(18.0);
const STRONG: TextStyle = TextStyle::new(13.0, 600.0).lh(18.0);
const SMALL: TextStyle = TextStyle::new(11.0, 440.0).lh(15.0);
const CAPS: TextStyle = TextStyle::new(10.0, 600.0).lh(14.0).tracking(0.06);
const NUMBER: TextStyle = TextStyle::new(17.0, 600.0).lh(22.0).features("\"tnum\"");
const WIDTH: f32 = 750.0;
const RANGES: [&str; 5] = ["1y", "6mo", "3mo", "30d", "7d"];

#[derive(Deserialize)]
struct Model {
    model: String,
    messages: f64,
    tokens: f64,
}

#[derive(Deserialize)]
struct Change {
    status: String,
    path: String,
}

#[derive(Deserialize)]
struct Chat {
    id: String,
    title: String,
    directory: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stats {
    sessions: f64,
    messages: f64,
    total_tokens: f64,
    active_days: u32,
    current_streak: u32,
    longest_streak: u32,
    #[serde(default)]
    peak_hour: Option<u32>,
    #[serde(default)]
    favorite_model: Option<String>,
    heat: Vec<u32>,
    models: Vec<Model>,
    spend: spend::Spend,
    changes: Vec<Change>,
    folders: Vec<String>,
    chats: Vec<Chat>,
}

#[derive(Default)]
pub(crate) struct State {
    stats: Option<Box<Stats>>,
    error: Option<String>,
    /// An index into [`RANGES`].
    range: usize,
    by_model: bool,
    /// Whether this visit to Home has asked for the numbers.
    asked: bool,
    /// Numbers requests, so only the newest one's answer applies.
    seq: u64,
}

pub(crate) struct DashboardFeature;

impl Feature<App> for DashboardFeature {
    fn id(&self) -> &'static str {
        "feature.dashboard"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&DASHBOARD);
        builder.schedule(crate::tick::stage::REACT_SHELL, "dashboard.visit", |s, _, _| visit(s));
    }
}

/// Reads the numbers afresh each time Home is opened.
fn visit(s: &mut App) -> bool {
    let home = matches!(*s.route, Route::Home);
    let Some(state) = s.kernel.slots.try_untracked(&DASHBOARD) else { return false };
    if state.asked == home || (home && (s.live_server_ref().is_none() || crate::headless())) {
        return false;
    }
    s.kernel.slots.get_mut(&DASHBOARD).asked = home;
    if home {
        load(s);
    }
    false
}

fn load(s: &mut App) {
    let folder = s.draft_dir().to_owned();
    let state = s.kernel.slots.get_mut(&DASHBOARD);
    state.seq += 1;
    let seq = state.seq;
    let location = opencode_kit::integration::location_query(Some(&folder));
    let join = if location.is_empty() { '?' } else { '&' };
    let path = format!("/api/home{location}{join}range={}", RANGES[state.range]);
    s.job_async(move |srv| async move {
        let reply = srv.get_bytes(&path).await.map(|bytes| serde_json::from_slice(&bytes).unwrap_or(Value::Null));
        Box::new(move |s: &mut App, _: &mut Tx| apply(s, seq, reply)) as crate::jobs::Apply
    });
}

fn apply(s: &mut App, seq: u64, reply: Result<Value, WireError>) {
    let state = s.kernel.slots.get_mut(&DASHBOARD);
    if seq != state.seq {
        return;
    }
    let read = reply
        .map_err(|e| e.kind.to_string())
        .and_then(|mut v| serde_json::from_value::<Stats>(v["data"].take()).map_err(|e| format!("Unexpected reply: {e}")));
    match read {
        Ok(stats) => {
            state.stats = Some(Box::new(stats));
            state.error = None;
        }
        Err(e) => state.error = Some(e),
    }
}

fn folder_name(directory: &str) -> &str {
    directory.rsplit(['/', '\\']).find(|part| !part.is_empty()).unwrap_or("Project")
}

/// `49.6k`, `15.2B`.
fn short(n: f64) -> String {
    match n {
        n if n >= 1e9 => format!("{:.1}B", n / 1e9),
        n if n >= 1e6 => format!("{:.1}M", n / 1e6),
        n if n >= 1e3 => format!("{:.1}k", n / 1e3),
        n => format!("{n:.0}"),
    }
}

fn hour_words(hour: u32) -> String {
    let twelve = match hour % 12 {
        0 => 12,
        h => h,
    };
    format!("{twelve} {}", if hour < 12 { "AM" } else { "PM" })
}

pub(crate) fn page(s: &App, p: &Pal, panel_w: f32) -> El {
    let state = s.kernel.slots.get(&DASHBOARD);
    let width = (panel_w - 48.0).clamp(320.0, WIDTH);
    let stats = state.stats.as_deref();
    let folder = s.draft_dir().to_owned();
    let mut content = col()
        .key("dashboard-content")
        .w(width)
        .pt(48.0)
        .pb(48.0)
        .gap(20.0)
        .child(brand(p))
        .child(starts(p, &folder))
        .child(panel(p, state, stats, width));
    if let Some(stats) = stats {
        content = content.child(spend::view(p, &stats.spend, RANGES[state.range])).child(
            row()
                .key("dashboard-foot")
                .w_full()
                .gap(20.0)
                .items_start()
                .child(changes(p, stats).grow(1.0).shrink().min_w(0.0).w(0.0))
                .child(recent(p, stats).grow(1.0).shrink().min_w(0.0).w(0.0)),
        );
    }
    let viewport = col().w_full().grow(1.0).shrink().min_h(0.0).clip_soft(0.0);
    let body = col().key("dashboard-center").w_full().items_center().child(content);
    col()
        .key("home-page")
        .w_full()
        .h_full()
        .grow(1.0)
        .child(opencode_ui::scroller::scroller("dashboard").hidden(viewport, body).grow(1.0))
}

fn brand(p: &Pal) -> El {
    col()
        .key("dashboard-brand")
        .w_full()
        .items_center()
        .gap(6.0)
        .child(icon(&PISHIFT_MARK, 56.0).key("mark"))
        .child(text("PiShift²").font(TITLE).color(p.text).mt(10.0))
        .child(text("Open a workspace or pick up where you left off.").font(BODY).color(p.muted))
}

/// A bordered box.
fn card(p: &Pal) -> El {
    col().radius(8.0).border(1.0, p.border_muted).fill(p.layer1)
}

fn starts(p: &Pal, folder: &str) -> El {
    let start = |key: &'static str, glyph: &'static Icon, name: &'static str, about: String| {
        row()
            .key(key)
            .role("button")
            .label(name)
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .w(0.0)
            .h(66.0)
            .px(14.0)
            .gap(12.0)
            .center_y()
            .radius(8.0)
            .border(1.0, p.border_muted)
            .fill(p.layer1)
            .hover(p.hover)
            .press(p.pressed)
            .focus_default(p)
            .cursor(Cursor::Pointer)
            .child(icon(glyph, 16.0).color(p.icon_muted))
            .child(
                col().key("words")
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(text(name).font(STRONG).color(p.text).truncate())
                    .child(text(about).font(SMALL).color(p.faint).wrap()),
            )
    };
    let here = folder.to_owned();
    let task = folder.to_owned();
    row()
        .key("dashboard-starts")
        .w_full()
        .gap(12.0)
        .child(start("start-folder", &ic::FOLDER, "Open Folder", "Browse for a project to open".into()).on_press(|s: &mut App, _: &mut Tx| s.open_project_switcher()))
        .child(
            start("start-session", &ic::PLUS, "New Session", format!("In {}", folder_name(folder)))
                .on_press(move |s: &mut App, tx: &mut Tx| s.new_session_in(&here, tx)),
        )
        .child(
            start("start-task", &ic::EDIT, "New Task", "Plan it first in a fresh session".into())
                .border(1.0, p.border)
                .on_press(move |s: &mut App, tx: &mut Tx| {
                    s.new_session_in(&task, tx);
                    if s.selection().agent != "plan" {
                        s.toggle_plan(tx);
                    }
                }),
        )
}

/// A small switch in the stats card's header.
fn choice(p: &Pal, key: String, words: &'static str, on: bool) -> El {
    let choice = row()
        .key(key)
        .role("tab")
        .label(words)
        .checked(on)
        .h(22.0)
        .px(8.0)
        .center()
        .radius(5.0)
        .hover(p.hover)
        .focus_default(p)
        .cursor(Cursor::Pointer)
        .child(text(words).font(SMALL).color(if on { p.text } else { p.faint }));
    if on { choice.fill(p.layer2) } else { choice }
}

fn panel(p: &Pal, state: &State, stats: Option<&Stats>, width: f32) -> El {
    let tab = |key: &'static str, words: &'static str, by_model: bool| {
        choice(p, key.into(), words, state.by_model == by_model).on_press(move |s: &mut App, _: &mut Tx| {
            s.kernel.slots.get_mut(&DASHBOARD).by_model = by_model;
        })
    };
    let ranges = RANGES.iter().enumerate().map(|(i, &words)| {
        choice(p, format!("range-{words}"), words, state.range == i).on_press(move |s: &mut App, _: &mut Tx| {
            s.kernel.slots.get_mut(&DASHBOARD).range = i;
            load(s);
        })
    });
    let header = row()
        .key("stats-header")
        .w_full()
        .gap(2.0)
        .center_y()
        .child(tab("tab-overview", "Overview", false))
        .child(tab("tab-models", "Models", true))
        .child(el().key("stats-gap").grow(1.0))
        .children(ranges);
    let out = card(p).key("dashboard-stats").w_full().padding(14.0).gap(10.0).child(header);
    let Some(stats) = stats else {
        let words = state.error.clone().unwrap_or_else(|| "Loading...".into());
        return out.child(row().w_full().h(220.0).center().child(text(words).font(BODY).color(p.muted).wrap()));
    };
    let body = if state.by_model { models(p, stats) } else { overview(p, stats) };
    out.child(body).child(heat(p, &stats.heat, width - 30.0))
}

fn overview(p: &Pal, stats: &Stats) -> El {
    let tile = |name: &'static str, value: String| {
        col()
            .key(name)
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .w(0.0)
            .px(10.0)
            .py(8.0)
            .gap(2.0)
            .radius(6.0)
            .fill(p.layer2)
            .child(text(name).font(CAPS).color(p.faint).truncate())
            .child(text(value).font(NUMBER).color(p.text).truncate())
    };
    let days = |n: u32| format!("{n}d");
    let line = |key: &'static str, tiles: [El; 4]| row().key(key).w_full().gap(8.0).children(tiles);
    col()
        .key("overview")
        .w_full()
        .gap(8.0)
        .child(line(
            "overview-top",
            [
                tile("SESSIONS", short(stats.sessions)),
                tile("MESSAGES", short(stats.messages)),
                tile("TOTAL TOKENS", short(stats.total_tokens)),
                tile("ACTIVE DAYS", stats.active_days.to_string()),
            ],
        ))
        .child(line(
            "overview-under",
            [
                tile("CURRENT STREAK", days(stats.current_streak)),
                tile("LONGEST STREAK", days(stats.longest_streak)),
                tile("PEAK HOUR", stats.peak_hour.map_or_else(|| "-".into(), hour_words)),
                tile("FAVORITE MODEL", stats.favorite_model.clone().unwrap_or_else(|| "-".into())),
            ],
        ))
}

fn models(p: &Pal, stats: &Stats) -> El {
    let most = stats.models.iter().map(|m| m.messages).fold(1.0, f64::max);
    let lines = stats.models.iter().map(|m| {
        let share = (m.messages / most) as f32;
        row()
            .key(format!("model-{}", m.model))
            .w_full()
            .h(22.0)
            .gap(10.0)
            .center_y()
            .child(text(m.model.clone()).font(BODY).color(p.text).w(220.0).truncate())
            .child(
                row().grow(1.0).h(4.0).radius(2.0).fill(p.layer2)
                    .child(el().grow(share).h_full().radius(2.0).fill(p.faint))
                    .child(el().grow(1.0 - share)),
            )
            .child(row().w(110.0).justify_end().child(text(format!("{} msgs", short(m.messages))).font(SMALL).color(p.muted)))
            .child(row().w(80.0).justify_end().child(text(format!("{} tok", short(m.tokens))).font(SMALL).color(p.faint)))
    });
    col().key("models").w_full().min_h(116.0).gap(2.0).children(lines)
}

/// A square a day, a column a week; brighter the busier.
fn heat(p: &Pal, days: &[u32], width: f32) -> El {
    const GAP: f32 = 3.0;
    let weeks = days.len().div_ceil(7).max(1);
    let side = ((width - GAP * (weeks - 1) as f32) / weeks as f32).floor().max(3.0);
    let most = days.iter().copied().max().unwrap_or(0).max(1) as f32;
    let columns = days.chunks(7).enumerate().map(|(week, days)| {
        col().key(format!("week-{week}")).gap(GAP).children(days.iter().enumerate().map(|(day, &count)| {
            // A quiet day still shows against an empty one.
            let fill = if count == 0 { p.layer2 } else { p.text.alpha(0.2 + 0.7 * (count as f32 / most).sqrt()) };
            el().key(format!("day-{day}")).size(side, side).radius(2.0).fill(fill)
        }))
    });
    row().key("heat").w_full().mt(4.0).gap(GAP).justify_center().a11y_hidden().children(columns)
}

fn caps(p: &Pal, words: &'static str) -> El {
    text(words).font(CAPS).color(p.faint)
}

fn changes(p: &Pal, stats: &Stats) -> El {
    let header = row()
        .key("changes-header")
        .w_full()
        .h(34.0)
        .px(12.0)
        .center_y()
        .child(caps(p, "CHANGED FILES").grow(1.0))
        .child(text(stats.changes.len().to_string()).font(SMALL).color(p.faint));
    let rows = stats.changes.iter().take(12).map(|c| {
        row()
            .key(format!("change-{}", c.path))
            .w_full()
            .h(22.0)
            .px(12.0)
            .gap(8.0)
            .center_y()
            .child(row().w(30.0).h(15.0).center().radius(4.0).fill(p.layer2).child(text(c.status.to_uppercase()).font(CAPS).color(p.muted)))
            .child(text(c.path.clone()).font(SMALL).color(p.text).grow(1.0).shrink().min_w(0.0).truncate_head())
    });
    let body = col().key("changes-rows").w_full().pb(8.0).children(rows);
    let body = if stats.changes.is_empty() {
        body.child(row().w_full().h(30.0).px(12.0).center_y().child(text("Nothing uncommitted").font(SMALL).color(p.faint)))
    } else {
        body
    };
    card(p).key("dashboard-changes").child(header).child(body)
}

fn recent(p: &Pal, stats: &Stats) -> El {
    let entry = |key: String, glyph: &'static Icon, name: &str, under: &str, tag: Option<&'static str>| {
        row()
            .key(key)
            .role("button")
            .label(name.to_owned())
            .w_full()
            .h(44.0)
            .px(10.0)
            .gap(10.0)
            .center_y()
            .radius(8.0)
            .border(1.0, p.border_muted)
            .fill(p.layer1)
            .hover(p.hover)
            .press(p.pressed)
            .focus_default(p)
            .cursor(Cursor::Pointer)
            .child(icon(glyph, 14.0).color(p.icon_muted))
            .child(
                col().key("words")
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(text(name.to_owned()).font(BODY).color(p.text).truncate())
                    .child(text(under.to_owned()).font(SMALL).color(p.faint).truncate()),
            )
            .children(tag.map(|tag| row().h(16.0).px(6.0).center().radius(4.0).fill(p.layer2).child(text(tag).font(SMALL).color(p.muted))))
    };
    let workspaces = stats.folders.iter().enumerate().map(|(i, folder)| {
        let dir = folder.clone();
        entry(format!("workspace-{i}"), &ic::FOLDER, folder_name(folder), folder, (i == 0).then_some("last"))
            .on_press(move |s: &mut App, tx: &mut Tx| s.new_session_in(&dir, tx))
    });
    let sessions = stats.chats.iter().map(|chat| {
        let id = chat.id.clone();
        entry(format!("chat-{}", chat.id), &ic::SPEECH_BUBBLE, &chat.title, folder_name(&chat.directory), None)
            .on_press(move |s: &mut App, tx: &mut Tx| s.open(&id, tx))
    });
    col()
        .key("dashboard-recent")
        .gap(6.0)
        .child(caps(p, "RECENT WORKSPACES"))
        .children(workspaces)
        .child(caps(p, "RECENT SESSIONS").mt(10.0))
        .children(sessions)
}
