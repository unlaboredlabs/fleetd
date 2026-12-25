//! What the workspace's work came to: the credits its computers took, what its agents did, the reviews, and the work
//! that moved from a person's own plan to the workspace's key.

use link::calls::admin::usage::{Fallback, Lane, Why};
use link::calls::admin::usage::Kind as Work;
use rune::{Color, El, col, row, text};

use super::chart::{self, Chart, Series, keys, line};
use super::model::{self, As, Better, Change, Column, ago, change, hours, money, tokens, usd, wait};
use super::spent::{NOT_A_BILL, plural};
use super::table::{self, Row, cell, head};
use super::{Headline, Paper, changed, headlines, inks, quiet, tnum};
use crate::kit;
use crate::screens::admin::money::grouped;
use crate::screens::settings::parts::{card, list};
use crate::theme::{self, Weight};

pub const CLOUD: &str = "usage.cloud";
pub const ORDERS: &str = "usage.orders";
const HOURS: &str = "usage.hours";

/// Small bars: one kind, or two side by side.
fn small<'a>(key: &'static str, label: &str, most: f32, unit: f64, series: Vec<Series>) -> Chart<'a> {
    Chart {
        key,
        label: label.into(),
        series,
        stacked: false,
        high: 84.0,
        most,
        ticks: Box::new(move |most| model::ticks(most, unit)),
        tick: Box::new(|v| grouped(v as u64)),
        heads: &[],
        card: Box::new(|_| Vec::new()),
    }
}

/// In ink where the models' chart has colours.
pub fn spend_over_time<'a>(p: &Paper<'a>) -> Chart<'a> {
    let currency = p.seen.used.currency.as_deref().unwrap_or("USD");
    let series = vec![values(p, p.t.text, |c| c.spend)];
    Chart {
        tick: Box::new(move |v| money(v as u64, currency).trim_end_matches(".00").to_string()),
        card: Box::new(move |c| {
            let mut spend = line(None, "Cloud spend", money(c.spend, currency));
            spend.strong = true;
            vec![spend, line(None, "Agents working", hours(c.agent_ms))]
        }),
        ..small(CLOUD, "Cloud spend over time", 10.0, 100.0, series)
    }
}

pub fn orders_over_time<'a>(p: &Paper<'a>) -> Chart<'a> {
    let (orders, merges) = (inks::orders(p.t), inks::merges(p.t));
    let series = vec![values(p, orders, |c| c.orders), values(p, merges, |c| c.merged)];
    Chart {
        card: Box::new(move |c| vec![
            line(Some(orders), "Orders started", grouped(c.orders)),
            line(Some(merges), "PRs merged", grouped(c.merged)),
            line(None, "Failed or stopped", grouped(c.failed)),
        ]),
        ..small(ORDERS, "Orders started and PRs merged over time", 9.0, 1.0, series)
    }
}

pub fn hours_over_time<'a>(p: &Paper<'a>) -> Chart<'a> {
    let ink = inks::merges(p.t);
    let series = vec![values(p, ink, |c| c.agent_ms)];
    Chart {
        tick: Box::new(|v| hours(v as u64)),
        card: Box::new(move |c| vec![line(Some(ink), "Agents working", hours(c.agent_ms))]),
        ..small(HOURS, "Agent hours over time", 14.0, 3_600_000.0, series)
    }
}

fn versus(p: &Paper) -> String {
    format!("{}.", p.against())
}

fn values(p: &Paper, ink: Color, of: impl Fn(&Column) -> u64) -> Series {
    let values = p.seen.columns.iter().map(|c| of(c) as f64).collect();
    Series { ink, back: false, values }
}

/// What the credits paid for time on fleetd's computers.
pub fn cloud(p: &Paper) -> Option<El> {
    let u = &p.seen.used;
    if !model::on_cloud(u) {
        return None;
    }
    let currency = u.currency.as_deref().unwrap_or("USD");
    let (now, was) = (&u.total, &u.previous);
    let against = |now: Option<u64>, was: Option<u64>| {
        change(now? as f64, was? as f64, Better::Not, As::Share)
    };
    let figures = vec![
        Headline {
            label: "Real money, from your credits",
            value: money(now.spend.unwrap_or(0), currency),
            change: against(now.spend, was.spend),
            under: None,
            hint: format!("What time on fleetd's computers cost, {}", versus(p)),
            picks: None,
        },
        Headline {
            label: "Time on fleetd's computers",
            value: hours(now.computer_ms.unwrap_or(0)),
            change: against(now.computer_ms, was.computer_ms),
            under: None,
            hint: format!("Time on fleetd's computers, {}", versus(p)),
            picks: None,
        },
    ];
    let hint = "Real money: what the workspace's credits paid for time on fleetd's computers. No part of the token value.";
    let body = col().w_full().gap(12.0).pb(10.0);
    let body = body.child(headlines(p.t, p.inside(), (28.0, 34.0), figures)).child(chart::draw(p, p.inside(), spend_over_time(p)));
    Some(card(p.cx, "Cloud spend").hint(hint).child(body).into())
}

struct Tile {
    label: &'static str,
    value: String,
    change: Option<Change>,
    under: String,
    hint: String,
}

/// What runs now, six figures against the period before, and orders and merges over time; self-hosted, agent hours too
/// (on the cloud they are in the spend's card).
pub fn done(p: &Paper) -> El {
    let t = p.t;
    let u = &p.seen.used;
    let (now, was) = (&u.total, &u.previous);
    let versus = versus(p);
    let count = |now: u64, was: u64, better| change(now as f64, was as f64, better, As::Count);
    let waiting = match u.now.waiting {
        0 => "none waiting".into(),
        n => format!("{} waiting now", grouped(n)),
    };
    let took = now.to_merge.zip(was.to_merge);
    let tiles = [
        Tile {
            label: "Orders started",
            value: grouped(now.orders),
            change: count(now.orders, was.orders, Better::Up),
            under: format!("{} to leads", plural(now.messages, "message")),
            hint: format!("Orders the workspace's people, automations and the merge train started, {versus}"),
        },
        Tile {
            label: "PRs merged",
            value: grouped(now.merged),
            change: count(now.merged, was.merged, Better::Up),
            under: format!("{} run", plural(now.agents, "agent")),
            hint: format!("Pull requests merged through fleetd, {versus}"),
        },
        Tile {
            label: "Time to merge",
            value: now.to_merge.map_or("None".into(), wait),
            change: took.and_then(|(now, was)| change(now as f64, was as f64, Better::Down, As::Wait)),
            under: "median".into(),
            hint: format!("The median time from a person's request to its pull request merging, {versus}"),
        },
        Tile {
            label: "Agent hours",
            value: hours(now.agent_ms),
            change: change(now.agent_ms as f64, was.agent_ms as f64, Better::Not, As::Share),
            under: "working, not waiting".into(),
            hint: format!("Time agents spent thinking, running tools and starting up, not waiting, {versus}"),
        },
        Tile {
            label: "Approvals answered",
            value: grouped(now.approvals),
            change: count(now.approvals, was.approvals, Better::Not),
            under: waiting,
            hint: format!("Approvals and secret requests people answered, {versus}"),
        },
        Tile {
            label: "Failed or stopped",
            value: grouped(now.failed),
            change: count(now.failed, was.failed, Better::Down),
            under: "agents and orders".into(),
            hint: format!("Agents that failed, and orders stopped before they were done, {versus}"),
        },
    ];
    let each = (p.inside() - 24.0) / 3.0;
    let tile = |it: Tile| {
        let value = text(it.value).font(tnum(theme::xl().strong())).color(t.text).nowrap();
        let value = row().w_full().flex_wrap().items_baseline().gap(8.0).child(value);
        let out = col().w(each).gap(2.0).py(8.0).role("group").label(it.label).help(it.hint);
        out.child(quiet(t, it.label).nowrap())
            .child(value.children(changed(t, it.change, theme::xs())))
            .child(quiet(t, it.under).wrap())
    };
    let tiles = row().w_full().flex_wrap().gap(12.0).children(tiles.map(tile));

    let (orders, merges) = (inks::orders(t), inks::merges(t));
    let names = keys(t, &[("Orders started", orders), ("PRs merged", merges)]);
    let both = titled(p, format!("Orders and merges per {}", p.per()), Some(names), chart::draw(p, p.inside(), orders_over_time(p)));
    let time = (!model::on_cloud(u)).then(|| {
        titled(p, format!("Agent hours per {}", p.per()), None, chart::draw(p, p.inside(), hours_over_time(p)))
    });
    let charts = col().w_full().gap(24.0).child(both).children(time);
    let body = col().w_full().gap(12.0).pb(10.0).child(running(p)).child(tiles).child(charts);
    card(p.cx, "Work done").child(body).into()
}

/// What runs now, the page's one line of state.
fn running(p: &Paper) -> El {
    let (t, now) = (p.t, &p.seen.used.now);
    let mut words = format!("{} running now", plural(now.running, "agent"));
    if now.queued > 0 {
        words += &format!(", {} waiting to start", grouped(now.queued));
    }
    if now.waiting > 0 {
        words += &format!(", {} waiting for an answer", plural(now.waiting, "approval"));
    }
    let mark = kit::dot(if now.running > 0 { t.success } else { t.faint }, 8.0);
    let words = text(words).font(theme::sm()).color(t.quiet).wrap().min_w(0.0);
    row().items_center().gap(8.0).role("status").child(mark).child(words)
}

fn titled(p: &Paper, title: String, names: Option<El>, chart: El) -> El {
    let title = text(title).font(theme::md().strong()).color(p.t.text).role("heading").nowrap();
    let head = row().w_full().flex_wrap().items_baseline().justify_between().gap(16.0);
    col().w_full().gap(8.0).child(head.child(title).children(names)).child(chart)
}

/// What reviews are worth: "+" where only some have a known price.
fn cost(dollars: f64, estimated: bool, unpriced: bool) -> String {
    match (unpriced, dollars == 0.0) {
        (false, _) => usd(dollars, estimated),
        (true, true) => "Cost unknown".into(),
        (true, false) => format!("{}+", usd(dollars, estimated)),
    }
}

/// Reviews per model, where By kind of work can't say them: from a workspace too old to say what every run took, with
/// reviews the token totals don't have, or with screen checks, which that counts with them.
pub fn reviews(p: &Paper) -> Option<El> {
    let u = &p.seen.used;
    let review = u.review.as_ref().filter(|r| !r.lanes.is_empty())?;
    let earlier = review.earlier.unwrap_or(0);
    // By their hours: a review still running is a run here already, and none of theirs yet.
    let all = u.work.iter().flatten().filter(|w| w.kind == Work::Review).map(|w| w.tokens.run_ms);
    let checks = all.sum::<u64>() > review.agent_ms;
    if u.work.is_some() && earlier == 0 && !checks {
        return None;
    }
    let (title, hint) = match (earlier, checks) {
        (1.., _) => ("All reviews", format!("Every review of the period, {} of them missing from the token totals above. The rest are in the token value above too.", grouped(earlier))),
        (0, true) => ("Reviews", "Reviews of pull requests alone: By kind of work counts screen checks with them. They are in the token value above too.".into()),
        (0, false) => ("Reviews", NOT_A_BILL.into()),
    };
    let heads = [
        head("Runs", "Review runs that ended."),
        head("Hours", "Time reviewers spent working."),
        head("Tokens", "Input and output together."),
        head("Token value", NOT_A_BILL),
    ];
    let names: Vec<_> = review.lanes.iter().map(|l| (l.model.clone(), l.name.clone())).collect();
    let row_of = |l: &Lane| {
        let name = model::model_name(&l.model, &l.name, &names);
        let head = text(name.clone()).font(theme::md()).color(p.t.text);
        Row {
            key: format!("usage.lane.{}/{}", l.maker, l.model),
            head: head.truncate().min_w(0.0).shrink().help(l.maker.clone()),
            name,
            cells: vec![
                cell(grouped(l.runs)),
                cell(hours(l.agent_ms)),
                cell(tokens(l.input + l.output)),
                cell(cost(l.cost, l.estimated, l.unpriced)),
            ],
            quiet: false,
            lights: None,
            under: Vec::new(),
        }
    };
    let unpriced = review.lanes.iter().any(|l| l.unpriced);
    let whole = cost(review.cost, review.estimated, unpriced);
    let aside = format!("{whole} in {}", plural(review.runs, "run"));
    let aside = text(aside).font(tnum(theme::sm())).color(p.t.quiet).nowrap();
    let rows = review.lanes.iter().map(row_of).collect();
    let out = card(p.cx, title).hint(hint).aside(aside);
    Some(out.child(table::draw(p, p.inside(), title, &heads, rows)).into())
}

/// "Maya Chen's Claude plan hit its limit." The workspace's whole sentence for a provider this app doesn't know.
fn why(f: &Fallback) -> String {
    let plan = match f.provider.as_str() {
        "claude" => "Claude",
        "google" => "Google",
        "openai" => "ChatGPT",
        _ => return f.text.clone(),
    };
    match f.why {
        Some(Why::SignedOut) => format!("{}'s {plan} sign-in was removed.", f.person.name),
        _ => format!("{}'s {plan} plan hit its limit.", f.person.name),
    }
}

/// The last 30 days, whatever the period: a line each, newest first, with its bot and when.
pub fn moved(p: &Paper) -> Option<El> {
    let (t, u) = (p.t, &p.seen.used);
    if u.fallbacks.is_empty() {
        return None;
    }
    let one = |f: &Fallback| {
        let bot = u.bots.iter().find(|b| f.bot.is_some() && b.at == f.bot).map(|b| &b.name);
        let when = ago(u.until.0 - f.at.0);
        let when = bot.map_or_else(|| when.clone(), |bot| format!("{bot}, {when}"));
        let said = why(f);
        let words = text(said.clone()).font(theme::md()).color(t.text);
        let words = words.truncate().min_w(0.0).shrink().help_when_truncated(said);
        let start = row().grow(1.0).min_w(0.0).items_center().gap(8.0);
        let start = start.child(kit::person(t, &f.person.name, 22.0)).child(words);
        let when = text(when).font(theme::sm()).color(t.quiet).nowrap();
        row().w_full().role("listitem").items_center().gap(16.0).py(12.0).child(start).child(when)
    };
    let title = "Ran on the workspace key";
    let aside = text("Last 30 days").font(theme::sm()).color(t.quiet).nowrap();
    Some(card(p.cx, title).aside(aside).child(list(title, u.fallbacks.iter().map(one))).into())
}
