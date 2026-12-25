//! Home's spend card: what the chosen range cost, by day, model and project.

use rune::{El, col, el, row, text};
use serde::Deserialize;

use super::{BODY, CAPS, NUMBER, SMALL, caps, card, folder_name, short};
use crate::palette::Pal;

#[derive(Deserialize)]
struct Day {
    /// `YYYY-MM-DD`.
    day: String,
    cost: f64,
    tokens: f64,
}

#[derive(Deserialize)]
struct Share {
    name: String,
    cost: f64,
    tokens: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Spend {
    cost: f64,
    subagent_cost: f64,
    input_tokens: f64,
    output_tokens: f64,
    cache_read_tokens: f64,
    cache_write_tokens: f64,
    unpriced: f64,
    #[serde(default)]
    until: Option<String>,
    days: Vec<Day>,
    models: Vec<Share>,
    model_count: usize,
    projects: Vec<Share>,
    project_count: usize,
}

/// `$4,956`, `$12.40`.
fn money(n: f64) -> String {
    if n >= 1000.0 {
        let whole = format!("{n:.0}");
        let (thousands, rest) = whole.split_at(whole.len() - 3);
        format!("${thousands},{rest}")
    } else if n > 0.0 && n < 0.01 {
        "<$0.01".into()
    } else {
        format!("${n:.2}")
    }
}

/// `Dec 4` of `2026-12-04`.
fn day_words(day: &str) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let mut parts = day.split('-').skip(1).map(|part| part.parse::<usize>().unwrap_or(0));
    let month = parts.next().and_then(|m| MONTHS.get(m.wrapping_sub(1))).copied().unwrap_or("");
    format!("{month} {}", parts.next().unwrap_or(0))
}

pub(super) fn view(p: &Pal, spend: &Spend, range: &str) -> El {
    let header = row()
        .key("spend-header")
        .w_full()
        .center_y()
        .child(caps(p, "SPEND").grow(1.0))
        .child(text(format!("Last {range}")).font(SMALL).color(p.faint));
    let out = card(p).key("dashboard-spend").w_full().padding(14.0).gap(10.0).child(header);
    let tokens = spend.input_tokens + spend.output_tokens + spend.cache_read_tokens + spend.cache_write_tokens;
    if tokens == 0.0 && spend.cost == 0.0 {
        return out.child(
            row()
                .w_full()
                .h(60.0)
                .center()
                .child(text("No usage recorded in omp's stats for this range.").font(BODY).color(p.muted).wrap()),
        );
    }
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
    let tiles = row().key("spend-tiles").w_full().gap(8.0).children([
        tile("COST", money(spend.cost)),
        tile("INPUT", short(spend.input_tokens)),
        tile("OUTPUT", short(spend.output_tokens)),
        tile("CACHE READ", short(spend.cache_read_tokens)),
        tile("CACHE WRITE", short(spend.cache_write_tokens)),
    ]);
    let shares = row()
        .key("spend-shares")
        .w_full()
        .gap(20.0)
        .items_start()
        .child(table(p, "BY MODEL", &spend.models, spend.model_count, spend.cost, |name| name))
        .child(table(p, "BY PROJECT", &spend.projects, spend.project_count, spend.cost, folder_name));
    let mut note = format!(
        "List-price estimate, not a bill. Counts main sessions, subagents ({}), advisors and background calls",
        money(spend.subagent_cost)
    );
    if let Some(until) = &spend.until {
        note += &format!(", as far as omp had recorded them ({until})");
    }
    note.push('.');
    if spend.unpriced > 0.0 {
        note += &format!(" {} requests had no price and aren't in the cost.", short(spend.unpriced));
    }
    out.child(tiles)
        .child(chart(p, "cost", "COST PER DAY", &spend.days, 64.0, |d| d.cost, money))
        .child(chart(p, "tokens", "TOKENS PER DAY", &spend.days, 40.0, |d| d.tokens, short))
        .child(shares)
        .child(text(note).font(SMALL).color(p.faint).wrap())
}

/// A bar a day, the tallest the busiest; resting on one says which day and how much.
fn chart(p: &Pal, key: &'static str, name: &'static str, days: &[Day], height: f32, of: fn(&Day) -> f64, words: fn(f64) -> String) -> El {
    let most = days.iter().map(of).fold(0.0, f64::max);
    let gap = match days.len() {
        0..=31 => 3.0,
        32..=91 => 1.0,
        _ => 0.0,
    };
    let bars = days.iter().map(|d| {
        let value = of(d);
        let tall = if value > 0.0 { ((value / most) as f32 * height).max(2.0) } else { 0.0 };
        col()
            .key(d.day.clone())
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .w(0.0)
            .h_full()
            .justify_end()
            .help(format!("{}: {}", day_words(&d.day), words(value)))
            .child(el().key("bar").w_full().h(tall).fill(p.text.alpha(0.55)))
    });
    let ends = |day: Option<&Day>| text(day.map_or_else(String::new, |d| day_words(&d.day))).font(SMALL).color(p.faint);
    col()
        .key(key)
        .w_full()
        .gap(4.0)
        .child(
            row()
                .key("title")
                .w_full()
                .child(caps(p, name).grow(1.0))
                .child(text(format!("peak {}", words(most))).font(SMALL).color(p.faint)),
        )
        .child(row().key("bars").w_full().h(height).gap(gap).children(bars))
        .child(el().key("base").w_full().h(1.0).fill(p.border_muted))
        .child(
            row()
                .key("ends")
                .w_full()
                .child(ends(days.first()))
                .child(el().key("gap").grow(1.0))
                .child(ends(days.last())),
        )
}

/// The costliest of `all` names, each with its share of `total`; the rest summed in one line.
fn table(p: &Pal, name: &'static str, shares: &[Share], all: usize, total: f64, label: fn(&str) -> &str) -> El {
    let most = shares.iter().map(|s| s.cost).fold(0.0, f64::max);
    let line = |key: String, words: String, cost: f64, tokens: Option<f64>| {
        let share = if most > 0.0 { (cost / most).min(1.0) as f32 } else { 0.0 };
        col()
            .key(key)
            .w_full()
            .gap(3.0)
            .child(
                row()
                    .key("words")
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .child(text(words).font(SMALL).color(p.text).grow(1.0).shrink().min_w(0.0).truncate())
                    .children(tokens.map(|t| text(format!("{} tok", short(t))).font(SMALL).color(p.faint)))
                    .child(row().w(58.0).justify_end().child(text(money(cost)).font(SMALL).color(p.muted))),
            )
            .child(
                row()
                    .key("share")
                    .w_full()
                    .h(3.0)
                    .radius(1.5)
                    .fill(p.layer2)
                    .child(el().key("part").grow(share).h_full().radius(1.5).fill(p.faint))
                    .child(el().key("rest").grow(1.0 - share)),
            )
    };
    let rest = all.saturating_sub(shares.len());
    let others = (rest > 0).then(|| {
        let left = (total - shares.iter().map(|s| s.cost).sum::<f64>()).max(0.0);
        line("others".into(), format!("{rest} more"), left, None)
    });
    col()
        .key(name)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .w(0.0)
        .gap(7.0)
        .child(caps(p, name))
        .children(shares.iter().map(|s| line(s.name.clone(), label(&s.name).to_owned(), s.cost, Some(s.tokens)).help(s.name.clone())))
        .children(others)
}
