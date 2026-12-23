//! Settings > Usage Tracker (PiShift's `renderUsageTrackerSection`).

use opencode_ui::focus::FocusExt;
use opencode_ui::popup::{self, Menu, MenuButton as _, PopupHost};
use rune::{El, TextEdit, Tx, col, el, icon, row, text};
use rune_kit::{Select, TextInput};
use rune_theme_opencode::icons as ic;
use serde_json::Value;

use super::{Data, Gauge, Item, Request, State, USAGE};
use crate::App;
use crate::palette::{Pal, kit};
use crate::settings::{list, pages, setting, switch};

const DESCRIPTION: &str = "Live provider quotas shown at the top right of the window.";
const PRESETS_S: [u64; 7] = [10, 30, 60, 120, 180, 300, 600];
/// The shortest custom interval.
const MIN_S: u64 = 10;

pub(crate) fn view(s: &App, p: &Pal) -> El {
    let u = s.kernel.slots.get(&USAGE);
    let body = match &u.data {
        None => {
            let retry = action(p, "usage-retry", "Retry", true).on_press(|s: &mut App, _: &mut Tx| super::send(s, Request::Get));
            let status = u.error.as_deref().unwrap_or("Loading usage data\u{2026}");
            list(p, "usage-empty", vec![setting(p, "usage-status", "Usage data", status, retry)])
        }
        Some(data) => col()
            .w_full()
            .gap(32.0)
            .child(display(s, p, u, data))
            .child(pages::section(p, "usage-quotas", Some("Quotas"), quotas(s, p, u, data))),
    };
    pages::page(p, "settings-usage-page", pages::header(p, "Usage Tracker", DESCRIPTION), body)
}

fn display(s: &App, p: &Pal, u: &State, data: &Data) -> El {
    let toggle = |key: &'static str, setting_key: &'static str, title: &str, description: &str| {
        let on = data.flag(setting_key);
        let control = switch(p, key, on).on_press(move |s: &mut App| super::set(s, setting_key, (!on).into()));
        setting(p, key, title, description, control)
    };
    let mut rows = vec![
        toggle("usage-enabled", "enabled", "Show trackers", "Show provider quota trackers at the top of the window."),
        toggle("usage-percent", "showPercent", "Show percentage", "Show the percentage used beside each tracker."),
        toggle("usage-combine", "combineAccounts", "Combine multi-account usage", "One tracker for a provider's accounts (e.g. Anthropic, OpenAI)."),
    ];
    if data.flag("combineAccounts") {
        let current = if data.settings.get("combineAccountsMax").and_then(Value::as_u64) == Some(100) { "100" } else { "200" };
        let control = select(s, p, "usage-scale", "Combined scale", options(&[("100", "Cap at 100% (average accounts)"), ("200", "Cap at 200% (sum accounts)")]), current, |s, id, _| {
            super::set(s, "combineAccountsMax", if id == "100" { 100 } else { 200 }.into());
        });
        rows.push(setting(p, "usage-scale", "Combined scale", "How usage adds up across accounts.", control));
    }
    let current = match data.word("orientation") {
        "horizontal" => "horizontal",
        "vertical" => "vertical",
        _ => "auto",
    };
    let control = select(s, p, "usage-orientation", "Orientation", options(&[("horizontal", "Horizontal"), ("vertical", "Vertical")]), current, |s, id, _| {
        super::set(s, "orientation", id.into());
    });
    rows.push(setting(p, "usage-orientation", "Orientation", "Vertical stacks the trackers two high.", control));
    let current = if data.word("iconPlacement") == "inside" { "inside" } else { "beside" };
    let control = select(s, p, "usage-icon", "Provider icon", options(&[("inside", "Inside tracker"), ("beside", "Beside tracker")]), current, |s, id, _| {
        super::set(s, "iconPlacement", id.into());
    });
    rows.push(setting(p, "usage-icon", "Provider icon", "Where each tracker shows its provider.", control));

    let interval = data.interval_ms();
    let preset = interval.filter(|ms| ms % 1000 == 0 && PRESETS_S.contains(&(ms / 1000)));
    let custom = u.custom_open || (interval.is_some() && preset.is_none());
    let current = match (custom, interval) {
        (true, _) => "custom".to_owned(),
        (false, Some(ms)) => (ms / 1000).to_string(),
        (false, None) => "manual".to_owned(),
    };
    let mut choices: Vec<(String, String)> = PRESETS_S.iter().map(|secs| (secs.to_string(), format!("{secs}s"))).collect();
    choices.extend(options(&[("manual", "Manual"), ("custom", "Custom")]));
    let control = select(s, p, "usage-interval", "Refresh interval", choices, &current, pick_interval);
    rows.push(setting(p, "usage-interval", "Refresh interval", "How often the quotas are read again.", control));
    if custom {
        let field = TextInput::new(&u.custom)
            .placeholder("60".to_owned())
            .label("Custom seconds".to_owned())
            .width(Some(96.0))
            .height(28.0)
            .selection_style(p.field_selection)
            .on_edit(|s: &mut App| &mut super::state_mut(s).custom)
            .on_submit(|s: &mut App, _: &mut Tx| commit_custom(s))
            .on_blur(|s: &mut App, _: &mut Tx| commit_custom(s))
            .build(&kit(p))
            .key("usage-custom-field");
        rows.push(setting(p, "usage-custom", "Custom seconds", &format!("At least {MIN_S} seconds."), field));
    }

    let now = s.now_minute_ms();
    let updated = if data.updated_at <= 0.0 {
        "Never updated.".to_owned()
    } else {
        match (now - data.updated_at as i64) / 60_000 {
            ..=0 => "Updated just now.".to_owned(),
            minutes => format!("Updated {minutes} min ago."),
        }
    };
    let status = u.error.as_deref().or(data.error.as_deref()).unwrap_or(&updated);
    let button = action(p, "usage-refresh-now", if u.refreshing { "Refreshing\u{2026}" } else { "Refresh live quotas" }, !u.refreshing);
    let button = if u.refreshing { button } else { button.on_press(|s: &mut App, _: &mut Tx| super::refresh(s)) };
    rows.push(setting(p, "usage-live", "Live quotas", status, button));
    list(p, "usage-display", rows)
}

fn pick_interval(s: &mut App, id: &str, _: &mut Tx) {
    let u = super::state_mut(s);
    u.custom_open = id == "custom";
    u.rev += 1;
    if u.custom_open {
        let seconds = u.data.as_ref().and_then(Data::interval_ms).unwrap_or(60_000) / 1000;
        u.custom = TextEdit::new(&seconds.to_string());
        return;
    }
    let value = id.parse::<u64>().map_or(Value::Null, |secs| (secs * 1000).into());
    super::set(s, "refreshIntervalMs", value);
}

fn commit_custom(s: &mut App) {
    let u = super::state_mut(s);
    let Some(data) = &u.data else { return };
    let Ok(typed) = u.custom.text.trim().parse::<u64>() else { return };
    let seconds = typed.clamp(MIN_S, 86_400);
    let ms = seconds * 1000;
    let same = data.interval_ms() == Some(ms);
    if seconds != typed {
        let focused = u.custom.focused;
        u.custom = TextEdit::new(&seconds.to_string());
        u.custom.focused = focused;
    }
    if !same {
        super::set(s, "refreshIntervalMs", ms.into());
    }
}

fn quotas(s: &App, p: &Pal, u: &State, data: &Data) -> El {
    if data.quotas.is_empty() {
        let none = setting(p, "usage-none", "No quotas", "No provider has reported a quota yet.", el());
        return list(p, "usage-quota-list", vec![none]);
    }
    let count = data.quotas.len();
    let rows = data.quotas.iter().enumerate().map(|(at, q)| quota(s, p, u, q, at, count)).collect();
    list(p, "usage-quota-list", rows)
}

fn quota(s: &App, p: &Pal, u: &State, q: &Item, at: usize, count: usize) -> El {
    let key = format!("usage-quota-{}-{}-{}", q.provider, q.account.as_deref().unwrap_or_default(), q.label);
    let title = format!("{} \u{b7} {}", q.provider_name, q.label);
    let description = match &q.account {
        Some(account) => format!("{account} \u{b7} {:.0}% used", q.used_percent.max(0.0)),
        None => format!("{:.0}% used", q.used_percent.max(0.0)),
    };
    let style = select(s, p, &format!("{key}-style"), "Style", options(&[("bar", "Bar"), ("circle", "Circle"), ("battery", "Battery")]), q.style.id(), move |s, id, _| {
        let style = Gauge::parse(id);
        super::edit_quotas(s, |quotas| {
            if let Some(q) = quotas.get_mut(at) {
                q.style = style;
            }
        });
    });
    let shift = |suffix: &str, label: &str, turn: f32, to: Option<usize>| {
        let b = el()
            .key(format!("{key}-{suffix}"))
            .role("button")
            .label(label.to_owned())
            .help(label.to_owned())
            .size(24.0, 24.0)
            .radius(6.0)
            .center()
            .child(icon(&ic::CHEVRON_DOWN, 16.0).color(p.icon_muted).rotate(turn));
        match to {
            Some(to) => b
                .hover(p.hover)
                .press(p.pressed)
                .focus_default(p)
                .on_press(move |s: &mut App| super::edit_quotas(s, |quotas| if at < quotas.len() && to < quotas.len() { quotas.swap(at, to) })),
            None => b.disabled(true).opacity(0.35),
        }
    };
    let on = q.enabled;
    let enabled = switch(p, &format!("{key}-enabled"), on).on_press(move |s: &mut App| {
        super::edit_quotas(s, |quotas| {
            if let Some(q) = quotas.get_mut(at) {
                q.enabled = !on;
            }
        });
    });
    let control = row()
        .gap(8.0)
        .center_y()
        .child(super::strip::provider_icon(u, p, q, 16.0))
        .child(style)
        .child(
            row()
                .child(shift("up", "Move up", std::f32::consts::PI, at.checked_sub(1)))
                .child(shift("down", "Move down", 0.0, (at + 1 < count).then_some(at + 1))),
        )
        .child(enabled);
    setting(p, &key, &title, &description, control)
}

fn options(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs.iter().map(|&(id, title)| (id.to_owned(), title.to_owned())).collect()
}

/// Desktop's `Select`, as the built-in pages' rows have it.
fn select(
    s: &App,
    p: &Pal,
    key: &str,
    label: &'static str,
    choices: Vec<(String, String)>,
    current: &str,
    pick: impl Fn(&mut App, &str, &mut Tx) + Clone + 'static,
) -> El {
    let anchor = format!("{key}-trigger");
    let open = s.popup().open_at(&anchor);
    let shown = choices.iter().find(|(id, _)| id == current).map_or("", |(_, title)| title.as_str()).to_owned();
    let current = current.to_owned();
    Select::new(key.to_owned(), &[shown.as_str()])
        .current(Some(&shown))
        .label(label.to_owned())
        .open(open)
        .trigger(&kit(p))
        .menu_button(anchor.clone(), move |s: &mut App, tx: &mut Tx| {
            let menu = Menu::picker(label, choices.clone(), &current).gap(6.0);
            let pick = pick.clone();
            popup::open(s, menu, anchor.clone(), tx, move |s: &mut App, picked, tx| {
                if let Some(id) = picked {
                    tx.instant();
                    pick(s, id, tx);
                }
            });
        })
}

/// A neutral button for a row's control.
fn action(p: &Pal, key: &'static str, label: &str, enabled: bool) -> El {
    let b = row()
        .key(key)
        .role("button")
        .label(label.to_owned())
        .h(28.0)
        .px(11.0)
        .center()
        .radius(6.0)
        .box_shadow(crate::palette::Pal::ring_in(p.border))
        .child(text(label.to_owned()).font(opencode_ui::style::UI_MED).color(p.text));
    if enabled { b.hover(p.hover).press(p.pressed).focus_default(p) } else { b.disabled(true).opacity(0.5) }
}
