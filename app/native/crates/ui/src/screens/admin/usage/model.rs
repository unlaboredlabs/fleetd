//! What Usage draws from the workspace's figures: numbers and money as the page writes them, the changes against the
//! period before, the period's columns (a day each, a week each past a month) and the models a chart tells apart.
//! No state and no colours. The words are today's app's (src/shared/usage.ts).

use std::collections::HashMap;

use link::calls::admin::usage::{Counts, Day, Model, Tokens, Used};

use crate::screens::admin::money::grouped;
use crate::words::MONTHS;

const MIN: u64 = 60_000;
const HOUR: u64 = 60 * MIN;
const DAY: u64 = 24 * HOUR;

/// One digit after the point, and none where it would be a nought.
fn tenths(v: f64) -> String {
    let out = format!("{:.1}", (v * 10.0).round() / 10.0);
    out.strip_suffix(".0").map(str::to_string).unwrap_or(out)
}

/// Agent or computer time: "42m", "6.5h", "412h".
pub fn hours(ms: u64) -> String {
    let h = ms as f64 / HOUR as f64;
    match ms {
        0 => "0h".into(),
        _ if ms < HOUR => format!("{}m", minutes(ms).max(1)),
        _ if h < 10.0 => format!("{}h", tenths(h)),
        _ => format!("{}h", grouped(h.round() as u64)),
    }
}

fn minutes(ms: u64) -> u64 {
    (ms + MIN / 2) / MIN
}

/// A wait: "48m", "3h 10m", "2d 4h".
pub fn wait(ms: u64) -> String {
    let two = |n: u64, of: u64, big: &str, small: &str| match n % of {
        0 => format!("{}{big}", n / of),
        rest => format!("{}{big} {rest}{small}", n / of),
    };
    match ms {
        _ if ms < HOUR => format!("{}m", minutes(ms).max(1)),
        _ if ms < DAY => two(minutes(ms), 60, "h", "m"),
        _ => two((ms + HOUR / 2) / HOUR, 24, "d", "h"),
    }
}

/// "$1,240" or "€86.50": cents, whole once they are past a hundred.
pub fn money(cents: u64, currency: &str) -> String {
    let unit = match currency.to_ascii_uppercase().as_str() {
        "USD" => "$".to_string(),
        "EUR" => "€".into(),
        "GBP" => "£".into(),
        other => format!("{other}\u{a0}"),
    };
    if cents >= 10_000 {
        return format!("{unit}{}", grouped((cents + 50) / 100));
    }
    format!("{unit}{}.{:02}", cents / 100, cents % 100)
}

/// Dollars: "$1.42", "<$0.01", "$0.00", and "~" before what was worked out from the tokens.
pub fn usd(amount: f64, estimated: bool) -> String {
    let about = if estimated { "~" } else { "" };
    if amount > 0.0 && amount < 0.005 {
        return format!("{about}<$0.01");
    }
    format!("{about}{}", money((amount * 100.0).round() as u64, "usd"))
}

/// "840", "12.4k", "1.4M", "28.4B".
pub fn tokens(n: u64) -> String {
    let short = |unit: f64, name: &str| {
        let v = n as f64 / unit;
        match v < 100.0 {
            true => format!("{}{name}", tenths(v)),
            false => format!("{}{name}", v.round()),
        }
    };
    match n {
        0..1_000 => n.to_string(),
        1_000..999_500 => short(1e3, "k"),
        999_500..999_500_000 => short(1e6, "M"),
        _ => short(1e9, "B"),
    }
}

/// On an axis of dollars: "$0", "$250", "$1.5k".
pub fn usd_tick(v: f64) -> String {
    match v {
        _ if v > 0.0 && v < 1.0 => format!("${v:.2}"),
        _ if v < 1_000.0 => format!("${}", (v * 100.0).round() / 100.0),
        _ => format!("${}k", tenths(v / 1_000.0)),
    }
}

/// All four kinds together.
pub fn all(t: &Tokens) -> u64 {
    t.input + t.read + t.write + t.output
}

/// "58%", "<1%": its part of the whole; empty for none of it.
pub fn part(v: f64, whole: f64) -> String {
    match v / whole {
        _ if v <= 0.0 || whole <= 0.0 => String::new(),
        p if p < 0.01 => "<1%".into(),
        p => format!("{}%", (p * 100.0).round()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Better {
    Up,
    Down,
    /// Neither: more tokens is no news, good or bad.
    Not,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum As {
    Count,
    Share,
    Wait,
}

/// A figure against the period before. Its arrow says the way too, never its colour alone.
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    /// "↑ 12%", "↓ 40m", or for a count that was small before, "up from 3".
    pub words: String,
    /// Good news, bad, or no news.
    pub good: Option<bool>,
}

/// Under this many before, both counts are said: 1 to 133 is not "↑ 13200%".
const FEW: f64 = 10.0;

/// None where there is nothing to compare with: a time with nothing before, or a count that was and is none.
pub fn change(now: f64, before: f64, better: Better, how: As) -> Option<Change> {
    let d = now - before;
    let good = (better != Better::Not && d != 0.0).then_some((d > 0.0) == (better == Better::Up));
    let said = |words: String, good| Some(Change { words, good });
    if how == As::Count && before < FEW {
        let was = if before == 0.0 { "none".into() } else { grouped(before as u64) };
        return match d {
            _ if now == 0.0 && before == 0.0 => None,
            0.0 => said(format!("same as {was}"), good),
            _ => said(format!("{} from {was}", if d > 0.0 { "up" } else { "down" }), good),
        };
    }
    if before <= 0.0 {
        return None;
    }
    let still = match how {
        As::Wait => d.abs() < MIN as f64,
        _ => d.abs() / before < 0.005,
    };
    if still {
        return said("→ same".into(), None);
    }
    let size = match how {
        As::Wait => wait(d.abs() as u64),
        _ => format!("{}%", (d.abs() / before * 100.0).round()),
    };
    said(format!("{} {size}", if d > 0.0 { "↑" } else { "↓" }), good)
}

/// A row with nothing in the period. In the cloud, time on fleetd's computers counts too: the row of no one often holds
/// only that.
pub fn idle(c: &Counts) -> bool {
    let work = c.messages + c.orders + c.agents + c.agent_ms + c.merged + c.approvals + c.failed;
    let ran = c.tokens.as_ref().map_or(0, |t| t.runs);
    work + c.computer_ms.unwrap_or(0) + c.spend.unwrap_or(0) + ran == 0
}

/// Whether it is of fleetd cloud, with time on fleetd's computers and what that cost.
pub fn on_cloud(u: &Used) -> bool {
    u.currency.is_some() && u.total.spend.is_some()
}

/// Tokens ran and none of them has a known price: their value isn't 0, it isn't known.
pub fn unvalued(t: &Tokens) -> bool {
    t.value == 0.0 && t.unpriced.unwrap_or(0) > 0
}

/// Where a value would be: an endpoint of one's own may well have a price, and not have said what a run cost.
pub fn no_value(model: Option<&str>) -> &'static str {
    match model.is_some_and(|m| m.starts_with('@')) {
        true => "Cost unknown",
        false => "No price",
    }
}

pub fn value_of(t: &Tokens, model: Option<&str>) -> String {
    if unvalued(t) { no_value(model).into() } else { usd(t.value, false) }
}

/// A column of the charts: a day, or a week of days from the period's first.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Column {
    /// "Nov 26", or "Nov 20 to Nov 26" for a week.
    pub label: String,
    pub orders: u64,
    pub merged: u64,
    pub failed: u64,
    pub agent_ms: u64,
    pub spend: u64,
    pub tokens: u64,
    pub value: f64,
    /// Of each of the series: tokens and their value.
    pub parts: Vec<(u64, f64)>,
}

/// Past a month a column is a week: 13 of them for 90 days, rather than 90 slivers.
const WEEKLY_OVER: usize = 31;

pub fn weekly(days: &[Day]) -> bool {
    days.len() > WEEKLY_OVER
}

/// "2026-11-26" is "Nov 26".
pub fn day_label(date: &str) -> String {
    let mut parts = date.split('-').skip(1).filter_map(|p| p.parse::<usize>().ok());
    let month = parts.next().and_then(|m| MONTHS.get(m.wrapping_sub(1)));
    format!("{} {}", month.unwrap_or(&""), parts.next().unwrap_or(0))
}

pub fn columns(days: &[Day], series: &[Series]) -> Vec<Column> {
    let one = |days: &[Day]| {
        let mut out = Column {
            parts: vec![(0, 0.0); series.len()],
            ..Column::default()
        };
        if let [first, .., last] = days {
            out.label = format!("{} to {}", day_label(&first.date), day_label(&last.date));
        } else if let [day] = days {
            out.label = day_label(&day.date);
        }
        for d in days {
            out.orders += d.orders;
            out.merged += d.merged;
            out.failed += d.failed;
            out.agent_ms += d.agent_ms;
            out.spend += d.spend.unwrap_or(0);
            out.tokens += d.tokens.as_ref().map_or(0, all);
            out.value += d.tokens.as_ref().map_or(0.0, |t| t.value);
            for m in &d.models {
                let of = series.iter().position(|s| s.models.contains(&m.model));
                if let Some(part) = of.map(|i| &mut out.parts[i]) {
                    part.0 += m.tokens;
                    part.1 += m.value;
                }
            }
        }
        out
    };
    days.chunks(if weekly(days) { 7 } else { 1 }).map(one).collect()
}

/// An axis from 0: ticks 1, 2 or 5 × 10ⁿ apart and never closer than `unit`, the last at `most` or over it.
pub fn ticks(most: f64, unit: f64) -> Vec<f64> {
    let top = most.max(unit);
    let raw = top / 4.0;
    let ten = 10f64.powf((raw / unit).log10().floor());
    let step = [1.0, 2.0, 5.0, 10.0].map(|k| k * ten * unit).into_iter().find(|s| *s >= raw);
    let step = step.unwrap_or(10.0 * ten * unit).max(unit);
    let mut out = Vec::new();
    while (out.len() as f64) * step < top + step - 1e-9 {
        out.push(out.len() as f64 * step);
    }
    out
}

/// How many models a chart shows by name; the rest are one together.
const NAMED: usize = 6;
/// The colours each company's models have, in the order the charts stack them; the last is everyone else's.
const HUES: [(&str, u8); 5] = [("claude", 3), ("openai", 3), ("google", 3), ("xai", 1), ("", 1)];
/// The colour of the rest together, after all of those.
pub const OTHER: u8 = 11;

/// A company's colours, as a range of them.
fn hues(m: &Model) -> std::ops::Range<u8> {
    let company = m.company.as_deref().unwrap_or_default();
    let of = HUES.iter().position(|(name, _)| *name == company);
    let of = of.unwrap_or(HUES.len() - 1);
    let from: u8 = HUES[..of].iter().map(|h| h.1).sum();
    from..from + HUES[of].1
}

/// One model, or every other one together.
#[derive(Clone, Debug, PartialEq)]
pub struct Series {
    /// Which colour, `OTHER` for the rest together.
    pub ink: u8,
    pub label: String,
    /// The models in it, by their ids.
    pub models: Vec<String>,
    /// What stands where its value would when one of its models has no known price.
    pub none: Option<&'static str>,
}

/// The period's models in the order they stack: a company's side by side, the smaller ones together last. A model keeps
/// the colour it had in `held` (the periods seen before), so another period repaints none. What counts is its part of
/// the value or of the tokens, whichever is larger, so one without a known price has its place too.
pub fn series(models: &[Model], held: &mut HashMap<String, u8>) -> Vec<Series> {
    let value: f64 = models.iter().map(|m| m.tokens.value).sum();
    let count: u64 = models.iter().map(|m| all(&m.tokens)).sum();
    let weight = |m: &Model| {
        let value = if value > 0.0 { m.tokens.value / value } else { 0.0 };
        let count = if count > 0 { all(&m.tokens) as f64 / count as f64 } else { 0.0 };
        value.max(count)
    };
    let mut by: Vec<&Model> = models.iter().collect();
    by.sort_by(|a, b| weight(b).total_cmp(&weight(a)));
    let mut named: Vec<&Model> = Vec::new();
    for m in by {
        let of = hues(m);
        let same = named.iter().filter(|x| hues(x) == of).count();
        if named.len() < NAMED && same < of.len() {
            named.push(m);
        }
    }
    let mut taken = Vec::new();
    for m in &named {
        match held.get(&m.id) {
            Some(had) if !taken.contains(had) => taken.push(*had),
            _ => {
                held.remove(&m.id);
            }
        }
    }
    let one = |ink, label: &str, of: &[&Model]| {
        let unpriced = |m: &&Model| m.tokens.unpriced.unwrap_or(0) > 0;
        let alone = if let [m] = of { Some(m.id.as_str()) } else { None };
        Series {
            ink,
            label: label.into(),
            models: of.iter().map(|m| m.id.clone()).collect(),
            none: of.iter().any(unpriced).then(|| no_value(alone)),
        }
    };
    let mut out = Vec::new();
    for m in &named {
        let ink = *held.entry(m.id.clone()).or_insert_with(|| {
            let free = hues(m).find(|x| !taken.contains(x)).unwrap_or(hues(m).start);
            taken.push(free);
            free
        });
        out.push(one(ink, &m.name, &[m]));
    }
    out.sort_by_key(|s| s.ink);
    let rest: Vec<&Model> = models.iter().filter(|m| !named.iter().any(|x| x.id == m.id)).collect();
    match rest.as_slice() {
        [] => {}
        [m] => out.push(one(OTHER, &m.name, &rest)),
        _ => out.push(one(OTHER, "Other models", &rest)),
    }
    out
}

fn last_part(id: &str) -> &str {
    id.rsplit('/').next().filter(|p| !p.is_empty()).unwrap_or(id)
}

/// The connection and the endpoint's own id of a model a workspace added: "@ab12cd34/accounts/x/kimi" is of the first.
fn added(id: &str) -> Option<(&str, &str)> {
    id.strip_prefix('@')?.split_once('/')
}

/// What a model is called among `all` (its id and its name): one its endpoint gives no name has its id for one, and is
/// called by that id's last part, unless another of that endpoint would then look the same.
pub fn model_name(id: &str, name: &str, all: &[(String, String)]) -> String {
    let Some((on, model)) = added(id).filter(|(_, model)| *model == name) else {
        return name.into();
    };
    let short = last_part(model);
    let same = |(id, name): &(String, String)| {
        added(id).is_some_and(|(at, other)| {
            let looks = if other == name { last_part(other) } else { name };
            at == on && other != model && looks == short
        })
    };
    if all.iter().any(same) { model.into() } else { short.into() }
}

/// The figures as the page draws them.
#[derive(Debug)]
pub struct Seen {
    pub used: Used,
    pub series: Vec<Series>,
    pub columns: Vec<Column>,
}

impl Seen {
    pub fn new(mut used: Used, held: &mut HashMap<String, u8>) -> Seen {
        let models = used.models.as_deref().unwrap_or_default();
        let names: Vec<_> = models.iter().map(|m| (m.id.clone(), m.name.clone())).collect();
        let whole = used.models.iter_mut().flatten();
        let of_work = used.work.iter_mut().flatten().flat_map(|w| &mut w.models);
        for m in whole.chain(of_work) {
            m.name = model_name(&m.id, &m.name, &names);
        }
        let series = series(used.models.as_deref().unwrap_or_default(), held);
        let columns = columns(&used.days, &series);
        Seen { used, series, columns }
    }

    /// The colour of a model.
    pub fn ink(&self, model: &str) -> u8 {
        let of = self.series.iter().find(|s| s.models.iter().any(|m| m == model));
        of.map_or(OTHER, |s| s.ink)
    }
}

/// "just now", "5 min ago", "3 hours ago", "yesterday", "4 days ago", "2 weeks ago", as the app says it elsewhere.
pub fn ago(ms: i64) -> String {
    let minutes = ms.max(0) / 60_000;
    let (hours, days) = (minutes / 60, minutes / 1440);
    let of = |n: i64, one: &str| format!("{n} {one}{} ago", if n == 1 { "" } else { "s" });
    match minutes {
        ..2 => "just now".into(),
        2..60 => format!("{minutes} min ago"),
        60..1440 => of(hours, "hour"),
        1440..2880 => "yesterday".into(),
        _ if days < 14 => of(days, "day"),
        _ if days < 60 => of(days / 7, "week"),
        _ if days < 365 => of(days / 30, "month"),
        _ => of(days / 365, "year"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn figures_in_words() {
        let all = |f: fn(u64) -> String, of: &[u64]| of.iter().map(|n| f(*n)).collect::<Vec<_>>().join(" ");
        let h = HOUR;
        assert_eq!(all(hours, &[0, 1, 42 * MIN, 6 * h + h / 2, 9 * h, 412 * h, 1284 * h]), "0h 1m 42m 6.5h 9h 412h 1,284h");
        assert_eq!(all(wait, &[0, 48 * MIN, 190 * MIN, 3 * h, 52 * h, 48 * h]), "1m 48m 3h 10m 3h 2d 4h 2d");
        assert_eq!(all(tokens, &[840, 1_000, 12_400, 124_000, 1_400_000, 999_499, 999_500, 28_400_000_000]), "840 1k 12.4k 124k 1.4M 999k 1M 28.4B");
        assert_eq!((money(8650, "eur"), money(124_049, "usd"), money(5, "chf")), ("€86.50".into(), "$1,240".into(), "CHF\u{a0}0.05".into()));
        assert_eq!([(1.42, false), (0.004, true), (0.0, false), (1240.2, true)].map(|(v, e)| usd(v, e)), ["$1.42", "~<$0.01", "$0.00", "~$1,240"]);
        assert_eq!([0.0, 0.5, 2.5, 250.0, 1500.0, 2000.0].map(usd_tick), ["$0", "$0.50", "$2.5", "$250", "$1.5k", "$2k"]);
        assert_eq!([(0.0, 5.0), (0.01, 5.0), (2.9, 5.0), (1.0, 0.0)].map(|(v, of)| part(v, of)), ["", "<1%", "58%", ""]);
    }

    #[test]
    fn against_the_period_before() {
        let of = |now, before, better, how| change(now, before, better, how).map(|c| (c.words, c.good));
        let said = |words: &str, good| Some((words.to_string(), good));
        assert_eq!(of(112.0, 100.0, Better::Up, As::Count), said("↑ 12%", Some(true)));
        assert_eq!(of(133.0, 1.0, Better::Up, As::Count), said("up from 1", Some(true)));
        assert_eq!(of(4.0, 0.0, Better::Down, As::Count), said("up from none", Some(false)));
        assert_eq!(of(3.0, 3.0, Better::Up, As::Count), said("same as 3", None));
        assert_eq!(of(0.0, 0.0, Better::Up, As::Count), None);
        assert_eq!(of(5.0, 0.0, Better::Not, As::Share), None);
        assert_eq!(of(1001.0, 1000.0, Better::Up, As::Share), said("→ same", None));
        assert_eq!(of(50.0, 100.0, Better::Not, As::Share), said("↓ 50%", None));
        let (now, before) = (20.0 * MIN as f64, 60.0 * MIN as f64);
        assert_eq!(of(now, before, Better::Down, As::Wait), said("↓ 40m", Some(true)));
    }

    #[test]
    fn an_axis_has_round_steps() {
        assert_eq!(ticks(0.0, 1.0), [0.0, 1.0]);
        assert_eq!(ticks(3.0, 1.0), [0.0, 1.0, 2.0, 3.0]);
        assert_eq!(ticks(17.0, 1.0), [0.0, 5.0, 10.0, 15.0, 20.0]);
        assert_eq!(ticks(812.0, 0.01), [0.0, 500.0, 1000.0]);
        assert_eq!(ticks(7_200_000.0, 3_600_000.0), [0.0, 3_600_000.0, 7_200_000.0]);
    }

    fn none() -> Tokens {
        Tokens {
            runs: 0,
            run_ms: 0,
            input: 0,
            read: 0,
            write: 0,
            output: 0,
            value: 0.0,
            estimated: false,
            unpriced: None,
            billed: None,
        }
    }

    fn model(id: &str, company: &str, value: f64, count: u64) -> Model {
        Model {
            id: id.into(),
            name: id.into(),
            company: Some(company.into()),
            maker: None,
            tokens: Tokens { value, input: count, ..none() },
        }
    }

    #[test]
    fn a_model_keeps_its_colour() {
        let mut held = HashMap::new();
        let inks = |models: &[Model], held: &mut HashMap<String, u8>| {
            let out = series(models, held).into_iter();
            out.map(|s| (s.label, s.ink)).collect::<Vec<_>>()
        };
        let a = [model("opus", "claude", 5.0, 5), model("sonnet", "claude", 9.0, 5), model("astra", "openai", 1.0, 1)];
        assert_eq!(inks(&a, &mut held), [("sonnet".into(), 0), ("opus".into(), 1), ("astra".into(), 3)]);
        // Another period turns their order around.
        let b = [model("opus", "claude", 9.0, 5), model("haiku", "claude", 8.0, 1), model("sonnet", "claude", 1.0, 5)];
        assert_eq!(inks(&b, &mut held), [("sonnet".into(), 0), ("opus".into(), 1), ("haiku".into(), 2)]);
    }

    #[test]
    fn the_small_ones_are_one() {
        let mut held = HashMap::new();
        let mut all: Vec<Model> = (0..4).map(|i| model(&format!("c{i}"), "claude", f64::from(9 - i), 1)).collect();
        assert_eq!(series(&all, &mut held).last().map(|s| (s.label.as_str(), s.ink)), Some(("c3", OTHER)));
        // Many tokens and no price: named all the same.
        all.push(model("@ab12cd34/kimi", "@ab12cd34", 0.0, 900));
        all.last_mut().expect("kimi").tokens.unpriced = Some(900);
        all.push(model("small", "xai", 0.0, 1));
        all.push(model("smaller", "xai", 0.0, 0));
        let got = series(&all, &mut held);
        let kimi = got.iter().find(|s| s.label.ends_with("kimi")).expect("named");
        assert_eq!((kimi.ink, kimi.none), (10, Some("Cost unknown")));
        let last = got.last().expect("the rest");
        assert_eq!((last.label.as_str(), last.models.len(), last.none), ("Other models", 2, None));
    }

    #[test]
    fn past_a_month_a_column_is_a_week() {
        let day = |i: u32| Day {
            date: format!("2026-{:02}-{:02}", 11 + i / 30, i % 30 + 1),
            orders: 1,
            models: vec![link::calls::admin::usage::DayModel { model: "a".into(), tokens: 2, value: 0.5 }],
            merged: 0,
            failed: 0,
            agent_ms: 0,
            spend: None,
            tokens: None,
        };
        let of = [Series { ink: 0, label: "a".into(), models: vec!["a".into()], none: None }];
        let days: Vec<Day> = (0..32).map(day).collect();
        let weeks = columns(&days, &of);
        assert_eq!((weeks.len(), weeks[0].label.as_str(), weeks[0].orders), (5, "Nov 1 to Nov 7", 7));
        assert_eq!((weeks[0].parts[0], weeks[4].orders), ((14, 3.5), 4));
        assert_eq!(columns(&days[..30], &of)[29].label, "Nov 30");
    }

    #[test]
    fn a_nameless_model_goes_by_its_last_part() {
        let of = |id: &str, name: &str| (id.to_string(), name.to_string());
        let mut all = vec![of("@ab12cd34/accounts/x/kimi-k3", "accounts/x/kimi-k3"), of("opus", "Opus 5.6")];
        let name = |all: &[(String, String)], i: usize| model_name(&all[i].0, &all[i].1, all);
        assert_eq!((name(&all, 0).as_str(), name(&all, 1).as_str()), ("kimi-k3", "Opus 5.6"));
        all.push(of("@ab12cd34/accounts/y/kimi-k3", "accounts/y/kimi-k3"));
        assert_eq!(name(&all, 0), "accounts/x/kimi-k3");
    }

    #[test]
    fn how_long_ago() {
        let of = |minutes: i64| ago(minutes * 60_000);
        assert_eq!([of(-5), of(1), of(59)], ["just now", "just now", "59 min ago"]);
        assert_eq!([of(60), of(125), of(1500)], ["1 hour ago", "2 hours ago", "yesterday"]);
        assert_eq!([of(2 * 1440), of(14 * 1440), of(60 * 1440)], ["2 days ago", "2 weeks ago", "2 months ago"]);
        assert_eq!(of(366 * 1440), "1 year ago");
    }
}
