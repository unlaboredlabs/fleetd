//! What the workspace's models took and what it is worth, over time by model, and where it went. A token value is never
//! a bill: on a person's own plan nobody pays it. The part on the workspace's own keys, which providers do bill, is said
//! beside it.

use link::calls::admin::usage::{Counts, Kind as Work, Model, Tokens, Used};
use rune::{Color, El, LocalTime, Shape, col, el, row, text};

use super::chart::{self, Chart, Line, Series, dot};
use super::model::{self, As, Better, Column, all, change, hours, money, part, tokens, usd, value_of};
use super::table::{self, Cell, Head, Row, cell, head};
use super::{Headline, OUT, Paper, headlines, inks, quiet, tnum};
use crate::State as App;
use crate::kit;
use crate::screens::admin::money::grouped;
use crate::screens::admin::people::word;
use crate::screens::settings::parts::{card, note};
use crate::theme::{self, Weight, radius};
use crate::words::{self, MONTHS};

pub const TOKENS: &str = "usage.tokens";
pub const NOT_A_BILL: &str = "What these tokens are worth at the providers' published API prices. On someone's own plan nobody is billed it.";
const PEOPLE: &str = "A person's orders, agents, agent hours and merges are those of the orders they started; their messages and approvals are their own. Work that automations or the merge train started, and leads' time outside any order, belong to no one.";

/// A way to cut the value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum By {
    Model,
    Work,
    Bot,
    Person,
}

const WAYS: [(By, &str); 4] = [
    (By::Model, "By model"),
    (By::Work, "By kind of work"),
    (By::Bot, "By bot"),
    (By::Person, "By person"),
];

pub fn parts(p: &Paper) -> Vec<El> {
    let u = &p.seen.used;
    if let Some(total) = &u.total.tokens {
        return vec![lead(p, total), goes(p, total)];
    }
    // From a workspace that still counts them, or never says them.
    let of = |title: &'static str, hint: Option<&str>, heads: Vec<Head>, rows: Vec<Row>| {
        (!rows.is_empty()).then(|| {
            let (shown, button) = table::fold(p.mine, p.cx, title, rows.len());
            let rows = rows.into_iter().take(shown).collect();
            let out = card(p.cx, title).child(table::draw(p, p.inside(), title, &heads, rows));
            let out = match hint {
                Some(hint) => out.hint(hint),
                None => out,
            };
            match button {
                Some(button) => El::from(out.aside(button)),
                None => out.into(),
            }
        })
    };
    let mut out = Vec::new();
    if u.pending {
        out.push(pending(p));
    }
    out.extend(of("People", Some(PEOPLE), heads(u, true), people(p)));
    out.extend(of("Bots", None, heads(u, false), bots(p)));
    out
}

/// All of them come at once, never a part.
fn pending(p: &Paper) -> El {
    let t = p.t;
    let title = text("Adding up your token history").font(theme::md().strong()).color(t.text);
    let more = "Token value and tokens show here once every run is counted.";
    let out = col().w_full().min_h(320.0).items_center().justify_center().gap(4.0);
    let more = text(more).font(theme::sm()).color(t.quiet).wrap();
    out.role("status").label("Token value").child(title).child(more)
}

/// On the page itself, no card around it.
fn lead(p: &Paper, total: &Tokens) -> El {
    let t = p.t;
    let u = &p.seen.used;
    let was = u.previous.tokens.as_ref();
    let drawn = p.mine.view.tokens;
    let unpriced = total.unpriced.unwrap_or(0);
    let known = was.filter(|was| !model::unvalued(total) && !model::unvalued(was));
    let runs = plural(total.runs, "run");
    let without = match unpriced {
        0 => String::new(),
        n => format!(" {} have no known price: they are no part of the token value.", tokens(n)),
    };
    // All of it on the workspace's own keys: then it is what a provider bills.
    let billed = total.billed.is_some_and(|billed| billed >= total.value * 0.995);
    let mut figures = vec![
        Headline {
            label: "Token value",
            value: value_of(total, None),
            change: known.and_then(|was| change(total.value, was.value, Better::Not, As::Share)),
            under: Some(if billed { "At API prices" } else { "At API prices, not a bill" }.into()),
            hint: format!("{NOT_A_BILL} Compared {}.", p.against()),
            picks: Some((!drawn, false)),
        },
        Headline {
            label: "Tokens",
            value: tokens(all(total)),
            change: was.and_then(|was| change(all(total) as f64, all(was) as f64, Better::Not, As::Share)),
            under: Some(match unpriced {
                0 => runs.clone(),
                n => format!("{} without a known price", tokens(n)),
            }),
            hint: format!("Input, cached input and output of {runs}, {}.{without}", p.against()),
            picks: Some((drawn, true)),
        },
    ];
    if let Some(amount) = total.billed {
        let late = u.billed.filter(|at| at.0 > u.since.0).map(|at| day(at.0));
        let more = late.as_ref().map_or("", |_| " Runs before that day don't say what they ran on, so they aren't in it.");
        figures.push(Headline {
            label: "On your API keys",
            value: usd(amount, false),
            change: None,
            under: Some(match late {
                Some(day) => format!("Billed by the providers since {day}"),
                None => "Billed by the providers".into(),
            }),
            hint: format!("The part of the token value known to have run on the workspace's own API keys and endpoints, which their providers bill.{more}"),
            picks: None,
        });
    }
    col()
        .key("usage.lead")
        .w_full()
        .gap(16.0)
        .role("region")
        .label("Token value")
        .child(headlines(t, p.wide, (34.0, 42.0), figures))
        .child(chart::draw(p, p.wide, over_time(p)))
        .child(foot(p, total))
}

pub fn over_time<'a>(p: &Paper<'a>) -> Chart<'a> {
    let drawn = p.mine.view.tokens;
    let t = p.t;
    let of = &p.seen.series;
    let series = of.iter().enumerate().map(|(i, s)| Series {
        ink: inks::model(t, s.ink),
        back: p.mine.lit.is_some_and(|lit| lit != s.ink),
        values: p.seen.columns.iter().map(|c| {
            let (tokens, value) = c.parts[i];
            if drawn { tokens as f64 } else { value }
        }).collect(),
    });
    // Its value and tokens, then each model's.
    let card = move |c: &Column| {
        let mut parts: Vec<_> = of.iter().zip(&c.parts).filter(|(_, part)| part.0 > 0).collect();
        parts.sort_by(|a, b| b.1.1.total_cmp(&a.1.1).then(b.1.0.cmp(&a.1.0)));
        let whole = Line {
            ink: None,
            name: "All models".into(),
            figures: vec![usd(c.value, false), tokens(c.tokens)],
            strong: true,
        };
        let rest = parts.into_iter().map(|(s, (count, value))| Line {
            ink: Some(inks::model(t, s.ink)),
            name: s.label.clone(),
            figures: vec![
                s.none.filter(|_| *value == 0.0).map_or_else(|| usd(*value, false), Into::into),
                tokens(*count),
            ],
            strong: false,
        });
        std::iter::once(whole).chain(rest).collect()
    };
    let what = if drawn { "Tokens" } else { "Token value" };
    Chart {
        key: TOKENS,
        label: format!("{what} per {}, by model", p.per()),
        series: series.collect(),
        stacked: true,
        high: 148.0,
        most: 22.0,
        ticks: Box::new(move |most| model::ticks(most, if drawn { 1.0 } else { 0.01 })),
        tick: Box::new(move |v| if drawn { tokens(v as u64) } else { model::usd_tick(v) }),
        heads: &["Token value", "Tokens"],
        card: Box::new(card),
    }
}

/// Under the chart: the four kinds of token, and what the figures don't have.
fn foot(p: &Paper, total: &Tokens) -> El {
    let t = p.t;
    let u = &p.seen.used;
    let kinds = [
        ("Input", total.input, "Input no cache served, at the full input price"),
        ("Cache read", total.read, "Input a cache served, at a small part of the input price"),
        ("Cache write", total.write, "Input written to a cache for the next request"),
        ("Output", total.output, "What the models wrote, reasoning included"),
    ];
    let kinds = kinds.map(|(name, n, hint)| {
        let figure = text(tokens(n)).font(tnum(theme::xs())).color(t.text).nowrap();
        row().gap(8.0).child(quiet(t, name).nowrap()).child(figure).help(hint)
    });
    let missing = u.missing.filter(|n| *n > 0).map(|n| {
        let hint = "What these runs took was never recorded in full, so the figures leave out what is missing.";
        quiet(t, format!("{} without full token figures", plural(n, "run"))).help(hint)
    });
    let since = u.counted.filter(|at| at.0 > u.since.0).map(|at| {
        let local = LocalTime::at(at.0);
        let clock = match (local.hour, local.minute) {
            (0, 0) => String::new(),
            _ => format!(", {}", words::clock(at.0, p.cx.uses_24_hour_time())),
        };
        let hint = "Runs before this weren't recorded, so the first day may be only a part of one.";
        quiet(t, format!("Counted since {}{clock}", day(at.0))).help(hint)
    });
    let kinds = row().role("group").label("Tokens by kind").gap(24.0).children(kinds);
    let notes: Vec<El> = missing.into_iter().chain(since).collect();
    let out = match p.wide < 600.0 {
        true => col().gap(8.0),
        false => row().justify_between().gap(24.0),
    };
    let notes = (!notes.is_empty()).then(|| row().flex_wrap().gap(16.0).children(notes));
    out.w_full().pb(3.0).child(kinds.py(1.0)).children(notes)
}

pub fn plural(n: u64, one: &str) -> String {
    format!("{} {one}{}", grouped(n), if n == 1 { "" } else { "s" })
}

/// "Nov 3", by this computer's calendar.
pub fn day(at: i64) -> String {
    let at = LocalTime::at(at);
    format!("{} {}", MONTHS[usize::from(at.month as u8 - 1) % 12], at.day)
}

// ---- Where it goes ----

struct Slice<'a> {
    name: &'a str,
    size: f64,
    ink: Option<Color>,
}

pub fn kind(work: &Work) -> (&str, &'static str) {
    match work {
        Work::Lead => ("Leads", "Leads' turns in their chats"),
        Work::Agent => ("Agents", "Agents that write or read code"),
        Work::Review => ("Reviews", "Reviews of pull requests and screen checks"),
        Work::Helper => ("Helpers", "Short runs of fleetd's own: titles, summaries, checks"),
        Work::Other(word) => (word, ""),
    }
}

/// Four ways to cut it, each with its largest part and its whole as a strip, over the table of the one picked.
fn goes(p: &Paper, total: &Tokens) -> El {
    let t = p.t;
    let u = &p.seen.used;
    let models = u.models.as_deref().unwrap_or_default();
    let on = p.mine.view.by.unwrap_or(if models.is_empty() { By::Person } else { By::Model });
    // By tokens where nothing that ran has a known price.
    let by_tokens = model::unvalued(total);
    let size = |t: &Tokens| if by_tokens { all(t) as f64 } else { t.value };
    let whole = size(total);
    let of = |c: &Counts| c.tokens.as_ref().map_or(0.0, size);
    let slices = |by: By| -> Vec<Slice> {
        let plain = |name, size| Slice { name, size, ink: None };
        let work = u.work.iter().flatten().map(|w| plain(kind(&w.kind).0, size(&w.tokens)));
        let (mut out, sorts): (Vec<Slice>, bool) = match by {
            By::Model => (models.iter().map(|m| Slice {
                name: &m.name,
                size: size(&m.tokens),
                ink: Some(inks::model(t, p.seen.ink(&m.id))),
            }).collect(), false),
            By::Work => (work.collect(), false),
            By::Bot => (u.bots.iter().map(|b| plain(&b.name, of(&b.counts))).collect(), true),
            By::Person => {
                let people = u.people.iter().map(|m| plain(m.person.name.as_str(), of(&m.counts)));
                (people.chain([plain("No one", of(&u.nobody))]).collect(), true)
            }
        };
        if sorts {
            out.sort_by(|a, b| b.size.total_cmp(&a.size));
        }
        out
    };
    let narrow = p.wide < 600.0;
    let (gap, pad) = if narrow { (2.0, 8.0) } else { (8.0, OUT) };
    let room = p.inside() + 2.0 * pad;
    let a_row = if narrow { 2.0 } else { 4.0 };
    let each = ((room - gap * (a_row - 1.0)) / a_row).floor();
    let way = |(by, name): (By, &'static str)| {
        let slices = slices(by);
        let first = slices.iter().find(|s| s.size > 0.0);
        let largest = first.map_or("Nothing yet", |s| s.name);
        let share = first.map(|s| part(s.size, whole)).unwrap_or_default();
        let lead = text(largest.to_string()).font(theme::md().strong()).color(t.text);
        let lead = lead.truncate().min_w(0.0).shrink().help_when_truncated(largest.to_string());
        let line = row().w_full().items_baseline().justify_between().gap(8.0);
        let out = col()
            .key(format!("usage.{name}"))
            .role("button")
            .label(format!("{name}: {largest} {share}"))
            .checked(by == on)
            .focusable(true)
            .focus_ring(2.0, 0.0, t.focus)
            .on_press(move |s: &mut App| {
                let mine = &mut s.screens.admin.usage;
                (mine.view.by, mine.lit) = (Some(by), None);
            })
            .w(each)
            .gap(2.0)
            .pt(8.0)
            .px(pad)
            .pb(12.0)
            .radius(radius::SM)
            .child(quiet(t, name).nowrap())
            .child(line.child(lead).child(quiet(t, share).nowrap()))
            .child(strip(p, each - 2.0 * pad, slices));
        if by == on { out.fill(t.selected) } else { out.hover(t.hover) }
    };
    let ways = row().ml(-pad).mb(8.0).w(room).flex_wrap().gap(gap).children(WAYS.map(way));

    let (heads, rows) = match on {
        By::Model => (split(), models.iter().map(|m| of_model(p, m, total.value, "")).collect()),
        By::Work => (split(), work(p, total)),
        By::Bot => (heads(u, false), bots(p)),
        By::Person => (heads(u, true), people(p)),
    };
    let label = WAYS.iter().find(|(by, _)| *by == on).map_or("", |(_, name)| *name);
    let (shown, button) = table::fold(p.mine, p.cx, label, rows.len());
    let out = card(p.cx, "Where it goes").child(ways);
    let out = match rows.is_empty() {
        true => out.child(note(p.cx, "Nothing ran in this period.")),
        false => {
            let rows = rows.into_iter().take(shown).collect();
            out.child(table::draw(p, p.inside(), label, &heads, rows))
        }
    };
    // Its height stays without a button, so that a table with fewer rows doesn't move up.
    out.aside(row().h(28.0).items_center().children(button)).into()
}

/// The parts of a whole, side by side; those of no colour in ever lighter ink.
fn strip(p: &Paper, wide: f32, slices: Vec<Slice>) -> El {
    const INKS: [f32; 6] = [0.78, 0.52, 0.34, 0.22, 0.14, 0.09];
    let whole: f64 = slices.iter().map(|s| s.size).sum();
    let seen: Vec<_> = slices.into_iter().filter(|s| whole > 0.0 && s.size / whole > 0.004).collect();
    let sum: f64 = seen.iter().map(|s| s.size).sum();
    let room = wide - 2.0 * seen.len().saturating_sub(1) as f32;
    let last = seen.len().saturating_sub(1);
    let (mut shape, mut x) = (Shape::new(), 0.0);
    for (i, s) in seen.iter().enumerate() {
        let ink = s.ink.unwrap_or_else(|| p.t.text.alpha(INKS[i.min(INKS.len() - 1)]));
        let round = |at: usize| if i == at { 2.0 } else { 0.0 };
        let long = ((s.size / sum) as f32 * room).max(1.0);
        let corners = [round(0), round(last), round(last), round(0)];
        shape = shape.rounded_rect_corners([x, 0.0, long, 6.0], corners, ink);
        x += long + 2.0;
    }
    el().size(wide, 6.0).mt(6.0).shape(shape)
}

fn split() -> Vec<Head> {
    vec![
        head("Runs", "Turns, agents and reviews that ran."),
        head("Hours", "Their time from start to end."),
        head("Tokens", "Input, cached input and output together."),
        head("Token value", NOT_A_BILL),
    ]
}

fn kinds_line(t: &Tokens) -> String {
    let mut out = format!(
        "Input {}, cache read {}, cache write {}, output {}",
        tokens(t.input), tokens(t.read), tokens(t.write), tokens(t.output)
    );
    if let Some(billed) = t.billed {
        out += &format!(". {} of its value ran on the workspace's keys", usd(billed, false));
    }
    if t.estimated {
        out += ". Worked out from its tokens where the runner reports no value";
    }
    if let Some(n) = t.unpriced.filter(|n| *n > 0) {
        out += &format!(". {} tokens have no known price", tokens(n));
    }
    out
}

/// A token value after its part of the whole.
fn valued(t: &Tokens, whole: f64, model: Option<&str>) -> Cell {
    Cell {
        words: value_of(t, model),
        part: Some(part(t.value, whole)),
        under: None,
        hint: Some(kinds_line(t)),
    }
}

fn split_cells(t: &Tokens, whole: f64, model: Option<&str>) -> Vec<Cell> {
    let count = Cell { hint: Some(kinds_line(t)), ..cell(tokens(all(t))) };
    vec![cell(grouped(t.runs)), cell(hours(t.run_ms)), count, valued(t, whole, model)]
}

/// The row's name, cut when it is long.
fn name(p: &Paper, words: &str, quiet: bool) -> El {
    let ink = if quiet { p.t.quiet } else { p.t.text };
    let out = text(words.to_string()).font(theme::md()).color(ink);
    out.truncate().min_w(0.0).shrink().help_when_truncated(words.to_string())
}

fn of_model(p: &Paper, m: &Model, whole: f64, over: &str) -> Row {
    let ink = p.seen.ink(&m.id);
    let head = row().min_w(0.0).shrink().items_center().gap(8.0);
    let head = head.child(dot(inks::model(p.t, ink))).child(name(p, &m.name, false));
    Row {
        key: format!("{over}{}", m.id),
        name: m.name.clone(),
        head: match &m.maker {
            Some(maker) => head.help(maker.clone()),
            None => head,
        },
        cells: split_cells(&m.tokens, whole, Some(&m.id)),
        quiet: false,
        lights: Some(ink),
        under: Vec::new(),
    }
}

/// Each kind of work, that opens onto its models.
fn work(p: &Paper, total: &Tokens) -> Vec<Row> {
    let work = p.seen.used.work.iter().flatten();
    work.map(|w| {
        let (word, hint) = kind(&w.kind);
        let key = format!("usage.work.{word}");
        let models = w.models.iter().map(|m| of_model(p, m, total.value, &format!("{key}/")));
        Row {
            name: word.into(),
            head: name(p, word, false).help(hint),
            cells: split_cells(&w.tokens, total.value, None),
            quiet: false,
            lights: None,
            under: models.collect(),
            key,
        }
    }).collect()
}

// ---- People and bots ----

/// Token value first, then what they did; last, on fleetd cloud, what their time on fleetd's computers cost. There,
/// computer time takes the place of agent hours and of the agents run, which Work done keeps.
fn heads(u: &Used, people: bool) -> Vec<Head> {
    let cloud = model::on_cloud(u);
    let either = |of_people, of_bots| if people { of_people } else { of_bots };
    let mut out = Vec::new();
    if u.total.tokens.is_some() {
        out.push(head("Token value", NOT_A_BILL));
    }
    if people {
        out.push(head("Messages", "Messages they wrote to a lead."));
    }
    out.push(head("Orders", either("Orders they started.", "Orders started on it.")));
    if !cloud {
        let agents = either("Agents their orders ran: writers, readers, reviewers.", "Agents it ran, not counting its lead.");
        let hours = either("Agent hours: agents working (thinking, running tools, starting up), not waiting.", "Its agents and its lead working.");
        out.extend([head("Agents", agents), head("Hours", hours)]);
    }
    out.push(head("Merged", either("PRs their orders merged.", "PRs merged.")));
    if people {
        out.push(head("Approvals", "Approvals and secret requests they answered."));
    } else {
        let hint = "Time to merge: the median time from a request to its pull request merging.";
        out.push(head("To merge", hint));
        out.push(head("Failed", "Agents failed and orders stopped."));
    }
    if cloud {
        let hint = "Real money: what their time on fleetd's computers cost, from the workspace's credits. Under it, that time.";
        out.push(Head { apart: true, ..head("Cloud spend", hint) });
    }
    out
}

/// A figure for each of `heads`.
fn cells(u: &Used, c: &Counts, people: bool) -> Vec<Cell> {
    let cloud = model::on_cloud(u);
    let mut out = Vec::new();
    if let Some(total) = &u.total.tokens {
        out.push(c.tokens.as_ref().map_or_else(
            || Cell { under: Some("0".into()), ..Cell::default() },
            |t| Cell { under: Some(tokens(all(t))), ..valued(t, total.value, None) },
        ));
    }
    let count = |n: u64| cell(grouped(n));
    if people {
        out.push(count(c.messages));
    }
    out.push(count(c.orders));
    if !cloud {
        out.extend([count(c.agents), cell(hours(c.agent_ms))]);
    }
    out.push(count(c.merged));
    if people {
        out.push(count(c.approvals));
    } else {
        out.extend([cell(c.to_merge.map(model::wait).unwrap_or_default()), count(c.failed)]);
    }
    if cloud {
        let currency = u.currency.as_deref().unwrap_or("USD");
        out.push(Cell {
            words: money(c.spend.unwrap_or(0), currency),
            under: Some(hours(c.computer_ms.unwrap_or(0))),
            ..Cell::default()
        });
    }
    out
}

fn people(p: &Paper) -> Vec<Row> {
    let u = &p.seen.used;
    let row_of = |key: String, who: &str, picture: El, under: &str, quiet: bool, c: &Counts| {
        let one = |words: &str, font, ink| {
            text(words.to_string()).font(font).color(ink).truncate().help_when_truncated(words.to_string())
        };
        let both = col().min_w(0.0).shrink().child(one(who, theme::md().lh(17.5), p.t.text));
        let both = both.child(one(under, theme::xs().lh(16.25), p.t.quiet));
        Row {
            key,
            name: format!("{who}, {under}"),
            head: row().min_w(0.0).shrink().items_center().gap(8.0).child(picture).child(both),
            cells: cells(u, c, true),
            quiet,
            lights: None,
            under: Vec::new(),
        }
    };
    let mut out: Vec<Row> = u.people.iter().map(|m| {
        let under = if m.removed { "Removed" } else { word(&m.role) };
        let quiet = m.removed || model::idle(&m.counts);
        let picture = kit::person(p.t, &m.person.name, 22.0);
        row_of(m.person.id.clone(), &m.person.name, picture, under, quiet, &m.counts)
    }).collect();
    if !model::idle(&u.nobody) {
        let picture = el().size(22.0, 22.0).radius(radius::PILL).border(1.0, p.t.border);
        out.push(row_of("no one".into(), "No one", picture, "Automations, lead chats", true, &u.nobody));
    }
    out
}

fn bots(p: &Paper) -> Vec<Row> {
    let u = &p.seen.used;
    u.bots.iter().map(|b| {
        let gone = b.at.is_none();
        Row {
            key: b.at.as_ref().map_or("removed".into(), |at| format!("{}/{}", at.machine, at.project)),
            name: b.name.clone(),
            head: name(p, &b.name, gone),
            cells: cells(u, &b.counts, false),
            quiet: gone,
            lights: None,
            under: Vec::new(),
        }
    }).collect()
}
