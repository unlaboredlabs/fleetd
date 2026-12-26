//! The Agents tab: the bot's agents, one row each, and folded under them what else is under way: on its repository,
//! and at the other bots.

use std::collections::{HashMap, HashSet};
use std::hash::Hash;
use std::rc::Rc;

use link::calls::agents::{Agent, Ask, Item, Lane, Role, Status, lead_id};
use link::model::{BotId, Conn};
use rune::{
    Align, Cx, El, GrowthSpec, PointerPress, ScrollSpec, Side, Tx, col, el, memo, row, text,
};

use super::look::Look;
use super::words::{self, Line, Tone};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::kit::{self, Kind, Menu, dot, empty, fold, group, item, note};
use crate::screens::{Place, go, stop, trouble};
use crate::theme::{self, QUICK, Weight, radius};

/// A line stays at least this long, s: most tool calls end sooner, and drawn as each came it would flicker.
const HOLD: f64 = 1.0;
/// How long an agent only thinks before the line says so: less is the gap between two tool calls.
const GAP: f64 = 0.6;

/// A longer model's name is cut, so that the title keeps the line; its level never is.
const MODEL: f32 = 176.0;

/// What is known of agents, by whose they are.
#[derive(Default)]
pub struct Agents {
    pub by: HashMap<BotId, Vec<Agent>>,
    /// Every bot's were read, not only one's.
    pub all: bool,
    pub failed: bool,
    /// What else is under way on a bot's repository.
    pub also: HashMap<BotId, Vec<Item>>,
    /// The line of each agent as it is shown.
    said: HashMap<String, Said>,
    pub open: HashSet<&'static str>,
}

struct Said {
    line: Line,
    at: f64,
    /// The one that waits to take its place, and since when.
    next: Option<(Line, f64)>,
}

impl Agents {
    /// Takes in a list, of one bot or of all.
    pub fn hear(&mut self, of: Option<BotId>, rows: Vec<Agent>) {
        self.failed = false;
        match of {
            Some(bot) => {
                self.by.insert(bot, rows);
            }
            None => {
                self.all = true;
                self.by.clear();
                for agent in rows {
                    self.by.entry(agent.of.bot.clone()).or_default().push(agent);
                }
            }
        }
    }

    pub fn know(&self, bot: &BotId) -> bool {
        self.all || self.by.contains_key(bot)
    }

    pub fn find(&self, bot: &BotId, id: &str) -> Option<&Agent> {
        self.by.get(bot)?.iter().find(|a| a.lane.id == id)
    }

    /// Brings the lines shown up to what the agents do. Whether one changed, and when to look again.
    pub fn settle(&mut self, now: f64, offline: impl Fn(&Lane) -> bool) -> (bool, Option<f64>) {
        let (mut changed, mut due) = (false, None::<f64>);
        let mut was = std::mem::take(&mut self.said);
        for lane in self.by.values().flatten().map(|a| &a.lane) {
            let line = words::describe(lane, offline(lane));
            let Some(mut said) = was.remove(&lane.id) else {
                let first = Said { line, at: f64::MIN, next: None };
                self.said.insert(lane.id.clone(), first);
                changed = true;
                continue;
            };
            if said.line == line {
                said.next = None;
            } else {
                let since = match said.next.take() {
                    Some((next, since)) if next == line => since,
                    _ => now,
                };
                let gap = if line.thinking { since + GAP } else { since };
                let at = gap.max(said.at + HOLD);
                if now >= at {
                    (said.line, said.at) = (line, now);
                    changed = true;
                } else {
                    said.next = Some((line, since));
                    due = Some(due.map_or(at, |d| d.min(at)));
                }
            }
            self.said.insert(lane.id.clone(), said);
        }
        (changed, due)
    }
}

/// Its machine is off, so its last word is stale. One on fleetd's computers has none of the person's.
pub fn offline(s: &App, lane: &Lane) -> bool {
    let on = lane.thread.as_ref().filter(|_| lane.sandbox.is_none());
    on.is_some_and(|on| {
        let machine = s.machines.iter().find(|m| m.id == on.machine);
        machine.is_some_and(|m| m.status == "offline")
    })
}

/// What an agent does, as it is shown.
pub fn line(s: &App, lane: &Lane) -> Line {
    let said = s.screens.panel.agents.said.get(&lane.id);
    said.map_or_else(|| words::describe(lane, offline(s, lane)), |s| s.line.clone())
}

/// A bot's agents at work or waiting, not its lead: those that wait on the person first, the newest before the older.
pub fn mine<'a>(s: &'a App, bot: &BotId) -> Vec<&'a Agent> {
    let all = s.screens.panel.agents.by.get(bot);
    let mut out: Vec<&Agent> = all
        .into_iter()
        .flatten()
        .filter(|a| a.lane.role != Role::Lead && !a.lane.status.settled())
        .collect();
    let rank = |lane: &Lane| match lane.status {
        Status::Waiting => 0,
        Status::Starting | Status::Working | Status::Stalled => 1,
        _ => 2,
    };
    out.sort_by(|a, b| {
        let key = |l: &Lane| (rank(l), l.started.map_or(i64::MIN, |t| -t.0));
        key(&a.lane).cmp(&key(&b.lane)).then_with(|| a.lane.id.cmp(&b.lane.id))
    });
    out
}

/// For the tab.
pub fn count(s: &App) -> usize {
    s.open.as_ref().map_or(0, |bot| mine(s, bot).len())
}

/// Each other bot with agents, by its name; those with one that waits on the person first.
fn others<'a>(s: &'a App, bot: &BotId) -> Vec<(&'a BotId, Vec<&'a Agent>)> {
    let bots = s.screens.panel.agents.by.keys().filter(|b| *b != bot);
    let mut out: Vec<_> = bots
        .map(|b| (b, mine(s, b)))
        .filter(|(_, agents)| !agents.is_empty())
        .collect();
    out.sort_by_key(|(id, agents)| {
        let waits = agents.iter().any(|a| a.lane.status == Status::Waiting);
        (!waits, agents[0].of.bot_title.to_lowercase(), *id)
    });
    out
}

pub fn mark(status: &Status, thinking: bool, offline: bool) -> Glyph {
    match status {
        Status::Starting | Status::Working | Status::Stalled if offline => Glyph::Paused,
        Status::Working | Status::Starting if thinking => Glyph::Thinking,
        Status::Starting | Status::Working | Status::Stalled => Glyph::Working,
        Status::Waiting => Glyph::Waiting,
        Status::Parked => Glyph::Paused,
        Status::Failed => Glyph::Failed,
        Status::Done | Status::Cancelled => Glyph::Done,
        Status::Queued | Status::Idle | Status::Other(_) => Glyph::Queued,
    }
}

/// What a row leaves for its tooltip: its role, an endpoint's whole model, whose computer, where its work is.
fn detail(lane: &Lane) -> String {
    let place = match (&lane.pr, lane.branch.as_deref()) {
        (Some(pr), _) => format!("#{} {}", pr.number, words::pr_state(&pr.state)),
        (None, Some(branch)) => words::branch(branch).into(),
        _ => String::new(),
    };
    let parts = [
        words::role(&lane.role).to_string(),
        words::whole_id(lane.model.as_deref()).unwrap_or_default().into(),
        lane.sandbox.as_ref().map_or("", |_| words::OURS).into(),
        place,
    ];
    let parts: Vec<String> = parts.into_iter().filter(|p| !p.is_empty()).collect();
    parts.join(" · ")
}

fn agent_menu(s: &App, bot: &BotId, id: &str) -> Vec<kit::Item> {
    let place = Place::Agent(bot.clone(), id.into());
    let mut out = vec![item("Open", move |s, tx| go(s, place.clone(), tx)).into()];
    let agent = s.screens.panel.agents.find(bot, id);
    let steers = agent.is_some_and(|a| {
        let l = &a.lane;
        l.task.is_some() && l.thread.is_some() && a.of.order.is_some() && !l.status.settled()
    });
    if steers {
        let place = Place::Agent(bot.clone(), id.into());
        out.push(
            item("Steer", move |s, tx| {
                go(s, place.clone(), tx);
                tx.focus(super::steer::FIELD, false);
            })
            .into(),
        );
    }
    if let Some(branch) = agent.and_then(|a| a.lane.branch.clone()) {
        out.push(item("Copy branch", move |_, tx| tx.copy(branch.clone())).into());
    }
    out
}

/// Changes with what its row shows: for a version of what the row stands in.
pub fn agent_seen(s: &App, agent: &Agent, now: i64) -> impl Hash + use<> {
    let lane = &agent.lane;
    let line = line(s, lane).at(now);
    let mark = mark(&lane.status, line.thinking, offline(s, lane)) as u8;
    let model = words::model(lane).map(|m| (m.name, m.level));
    (lane.title.clone(), mark, line, model, detail(lane))
}

/// One agent: its state as a mark, its title and the model it thinks with, and under them what it does now.
pub fn agent_row(s: &App, look: &Look, agent: &Agent) -> El {
    let lane = &agent.lane;
    let off = offline(s, lane);
    let line = line(s, lane).at(look.now);
    let mark = mark(&lane.status, line.thinking, off);
    let model = words::model(lane);
    let help = detail(lane);
    let state = (&lane.title, mark as u8, &line, &help);
    let level = model.as_ref().map(|m| (&m.name, &m.level));
    let look = *look;
    memo(format!("a.{}", lane.id), (state, level, look.env()), || {
        let t = look.t;
        let title = text(lane.title.clone())
            .font(theme::md().medium().lh(18.0))
            .color(t.text)
            .truncate()
            .min_w(0.0)
            .grow(1.0);
        let model = model.clone().map(|m| {
            let word = |w: String| text(w).font(theme::xs()).color(t.faint);
            row()
                .min_w(0.0)
                .max_w(MODEL)
                .child(word(m.name).truncate().min_w(0.0).shrink())
                .children(m.level.map(|l| word(format!("\u{a0}· {l}"))))
        });
        let color = match line.tone {
            Tone::Quiet => t.quiet,
            Tone::Loud => t.text,
            Tone::Warning => t.warning,
            Tone::Danger => t.danger,
        };
        let says = format!("{}, {}, {}", lane.title, words::state(&lane.status), line.whole());
        let (open, menu) = (agent.of.bot.clone(), agent.of.bot.clone());
        let (id, id2) = (lane.id.clone(), lane.id.clone());
        row()
            .role("link")
            .label(says)
            .help(help.clone())
            .help_side(Side::Left)
            .focusable(true)
            .w_full()
            .min_h(44.0)
            .items_start()
            .gap(10.0)
            .px(8.0)
            .py(5.0)
            .radius(radius::ROW)
            .hover_fill(t.hover)
            .hover_motion(QUICK, QUICK)
            .press(t.selected)
            .focus_ring(2.0, -2.0, t.focus)
            .transition(theme::fade())
            .on_press(move |s: &mut App, tx: &mut Tx| {
                go(s, Place::Agent(open.clone(), id.clone()), tx);
            })
            .on_secondary_press(move |s: &mut App, p: PointerPress, _: &mut Tx| {
                let (bot, id) = (menu.clone(), id2.clone());
                s.menu = Some(Menu::at(p, "The agent", move |s| agent_menu(s, &bot, &id)));
            })
            .child(row().size(16.0, 18.0).center().child(glyph(
                t,
                mark,
                &lane.id,
                4.0,
            )))
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .child(
                        row()
                            .w_full()
                            .items_center()
                            .gap(10.0)
                            .child(title)
                            .children(model),
                    )
                    .child(
                        text(line.whole())
                            .font(look.figures(theme::xs()))
                            .color(color)
                            .truncate()
                            .min_w(0.0),
                    ),
            )
    })
}

/// A bot's agents, a busy one's by the hundred: only the rows in sight are made.
fn many(key: &str, look: &Look, bot: &BotId, agents: &[&Agent]) -> El {
    let ids: Rc<[String]> = agents.iter().map(|a| a.lane.id.clone()).collect();
    let (look, bot, of) = (*look, bot.clone(), ids.clone());
    col()
        .key(key)
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows_version(&ids)
        .virtual_rows(
            ids.len(),
            45.0,
            move |_: &App, i| format!("a.{}", ids[i]).into(),
            move |s: &App, i| {
                let agent = s.screens.panel.agents.find(&bot, &of[i]);
                agent.map_or_else(el, |a| agent_row(s, &look, a))
            },
        )
}

/// "40 min", "9 h", "2 days": to come, at least a minute.
fn span(ms: i64) -> String {
    match ((ms + 59_999) / 60_000).max(1) {
        m @ ..60 => format!("{m} min"),
        m @ ..2880 => format!("{} h", m / 60),
        m => format!("{} days", m / 1440),
    }
}

/// What else is under way on the bot's repository, a person's own claims first: what it is, and whose.
fn also(s: &App, bot: &BotId, now: i64) -> Vec<(String, &'static str, String, String)> {
    let title = |key: &str| {
        let is = |b: &&link::model::Bot| format!("{}/{}", b.id.machine, b.id.project) == key;
        s.bots.iter().find(is).map(|b| b.title.clone())
    };
    let own = format!("{}/{}", bot.machine, bot.project);
    let one = |i: &Item| {
        let owner = i.owner.as_ref();
        let kind = owner.map(|o| o.kind.as_str());
        let whose = || {
            let of = i.bot.as_ref().map(|b| format!("{}/{}", b.machine, b.project));
            of.and_then(|b| title(&b)).unwrap_or("another bot".into())
        };
        let (tag, more) = match (i.kind.as_str(), i.state.as_str()) {
            ("claim", "active") => {
                if kind == Some("lead") && owner.is_some_and(|o| o.key == own) {
                    return None;
                }
                let by = owner.map_or("someone".into(), |o| {
                    let label = o.label.as_ref();
                    match o.kind.as_str() {
                        "human_session" => {
                            let label = label.map(|l| format!(" ({l})"));
                            format!("you{}", label.unwrap_or_default())
                        }
                        "lead" => format!("{}’s lead", title(&o.key).unwrap_or(o.key.clone())),
                        _ => format!("agent key {}", label.unwrap_or(&o.key)),
                    }
                });
                let until = i.until.map_or(String::new(), |t| match t.0 - now {
                    ..=0 => " · expiring now".into(),
                    left => format!(" · expires in {}", span(left)),
                });
                let tag = if kind == Some("human_session") { "You" } else { "Claim" };
                (tag, format!("held by {by}{until}"))
            }
            _ if i.bot.as_ref() == Some(bot) => return None,
            ("task", state @ ("queued" | "running" | "idle")) => {
                ("Agent", format!("{}’s agent · {state}", whose()))
            }
            ("pr", _) => ("PR", format!("open PR outside fleetd · {}", i.id)),
            ("change", state) => {
                let state = match state {
                    "queued" => "waiting for the merge train",
                    "ready" => "ready to merge",
                    "reviewing" | "rebasing" | "ci" | "merging" | "needs_rebase" | "ci_failed" => {
                        words::pr_state(state)
                    }
                    _ => return None,
                };
                ("PR", format!("{}’s PR · {state}", whose()))
            }
            _ => return None,
        };
        Some((i.id.clone(), tag, i.title.clone(), more))
    };
    let items = s.screens.panel.agents.also.get(bot);
    let mut out: Vec<_> = items.into_iter().flatten().filter_map(one).collect();
    out.sort_by_key(|(_, tag, ..)| *tag != "You");
    out
}

fn also_row(look: &Look, (id, tag, title, more): (String, &str, String, String)) -> El {
    let t = look.t;
    let mark = el().size(7.0, 7.0).radius(2.0).border(1.5, t.faint);
    let head = row()
        .w_full()
        .items_center()
        .gap(8.0)
        .child(
            text(title)
                .font(theme::md().medium().lh(18.0))
                .color(t.text)
                .truncate()
                .min_w(0.0)
                .grow(1.0),
        )
        .child(text(tag.to_string()).font(theme::xs()).color(t.quiet));
    row()
        .key(format!("also.{id}"))
        .role("listitem")
        .w_full()
        .min_h(44.0)
        .items_start()
        .gap(10.0)
        .px(8.0)
        .py(5.0)
        .child(row().size(16.0, 18.0).center().child(mark))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .child(head)
                .child(text(more).font(theme::xs()).color(t.quiet).truncate().min_w(0.0)),
        )
}

fn toggle(name: &'static str) -> impl Fn(&mut App, &mut Tx) {
    move |s, tx| {
        let open = &mut s.screens.panel.agents.open;
        if !open.remove(name) {
            open.insert(name);
        }
        tx.animated();
    }
}

/// Rows to come: nothing in them moves.
fn bones(look: &Look) -> El {
    let bar = |w: f32| {
        el().h(12.0)
            .min_w_frac(w)
            .max_w_frac(w)
            .radius(radius::XS)
            .fill(look.t.selected)
    };
    let one = |w: f32| {
        row()
            .w_full()
            .items_start()
            .gap(10.0)
            .child(
                row()
                    .size(16.0, 12.0)
                    .center()
                    .child(el().size(7.0, 7.0).radius(2.0).fill(look.t.selected)),
            )
            .child(col().grow(1.0).gap(6.0).child(bar(w)).child(bar(w - 0.2)))
    };
    col()
        .w_full()
        .role("status")
        .label("Loading agents")
        .busy(true)
        .gap(16.0)
        .px(20.0)
        .py(8.0)
        .children([0.72, 0.58, 0.64].map(one))
}

/// The one line that may stand over the rows: that they aren't live, or couldn't be read.
pub fn above(s: &App, cx: &Cx<App>, look: &Look, known: bool) -> Option<El> {
    let live = matches!(s.conn, Conn::Live { .. });
    let failed = live && s.screens.panel.agents.failed;
    if !failed && !(known && trouble::lost(s, cx)) {
        return None;
    }
    let says = if failed { "Couldn’t read the agents" } else { "Not live: reconnecting" };
    let retry = failed.then(|| {
        kit::button(cx, "panel.again", "Retry", Kind::Quiet, |s: &mut App, _: &mut Tx| {
            s.send(Ask::Again.into());
        })
        .build()
    });
    Some(
        row()
            .role(if failed { "alert" } else { "status" })
            .items_center()
            .gap(10.0)
            .min_h(32.0)
            .px(20.0)
            .child(row().size(16.0, 16.0).center().child(dot(look.t.warning, 6.0)))
            .child(text(says).font(theme::xs()).color(look.t.text))
            .children(retry),
    )
}

/// That the bot does nothing until a person acts, and where.
fn stopped(s: &App, cx: &Cx<App>, look: &Look, bot: &BotId) -> Option<El> {
    let stop = stop::of(s, bot)?;
    let words = text(format!("Stopped: {}", stop.line));
    let words = words.font(theme::xs()).color(look.t.text).align(Align::Start).wrap().min_w(0.0);
    Some(
        row()
            .key("panel.stopped")
            .role("status")
            .items_center()
            .gap(10.0)
            .min_h(32.0)
            .px(20.0)
            .child(row().size(16.0, 16.0).center().child(dot(look.t.warning, 6.0)))
            .child(col().grow(1.0).min_w(0.0).items_start().child(words).children(stop::way(s, cx, "panel.stopped.open", stop))),
    )
}

pub fn view(s: &App, cx: &mut Cx<App>, look: Look) -> El {
    let Some(bot) = &s.open else { return el() };
    let held = &s.screens.panel.agents;
    let known = held.know(bot);
    let page = col().w_full().h_full().children(above(s, cx, &look, known)).children(stopped(s, cx, &look, bot));
    if !known {
        // Bars that nothing is on its way for would read as loading that never ends.
        if held.failed {
            return page;
        }
        if !trouble::lost(s, cx) {
            return page.child(bones(&look));
        }
        let words = text("Agents show once you’re connected.");
        let words = words.font(theme::md()).color(look.t.quiet).align(Align::Start);
        return page.child(row().padding(16.0).child(words));
    }
    let agents = mine(s, bot);
    let others = others(s, bot);
    let also = also(s, bot, look.now);
    let screens = crate::screens::sessions::group(s, cx);
    if agents.is_empty() && others.is_empty() && also.is_empty() && screens.is_none() {
        let title = "No agents are working";
        let line = "The agents the lead starts show here as they work.";
        return page.child(empty(cx, title, line, Vec::new()));
    }
    let timed = agents.iter().any(|a| line(s, &a.lane).timed());
    if (timed || !also.is_empty() || held.open.contains("bots")) && s.shell.now.is_none() {
        // "· 12 min" goes on.
        let now = cx.unix_ms();
        cx.wake_at_unix((now / 60_000 + 1) * 60_000);
    }
    let mut rows = col()
        .key("panel.agents")
        .role("list")
        .label("Agents")
        .w_full()
        .focus_group()
        .focus_group_memory(true);
    rows = if agents.is_empty() {
        rows.child(note(look.t, "No agents are working."))
    } else {
        rows.child(many("panel.own", &look, bot, &agents))
    };
    rows = rows.children(screens);
    if !also.is_empty() {
        let open = held.open.contains("repo");
        rows = rows.child(fold(
            look.t,
            "panel.repo",
            "Also on this repo",
            also.len(),
            open,
            toggle("repo"),
        ));
        if open {
            rows = rows.children(also.into_iter().map(|one| also_row(&look, one)));
        }
    }
    if !others.is_empty() {
        let open = held.open.contains("bots");
        let count = others.iter().map(|(_, agents)| agents.len()).sum();
        rows = rows.child(fold(look.t, "panel.bots", "Other bots", count, open, toggle("bots")));
        if open {
            for (id, agents) in others {
                let label = group(look.t, &agents[0].of.bot_title, agents.len(), None);
                let key = format!("bot.{}/{}", id.machine, id.project);
                let own = many(&format!("{key}.own"), &look, id, &agents);
                rows = rows.child(label.key(key)).child(own);
            }
        }
    }
    page.child(
        col()
            .key("panel.scroll")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .px(12.0)
            .pb(8.0)
            .scroll(ScrollSpec { stick_bottom: false })
            .child(rows),
    )
}

/// A bot's lead, as an agent among the others.
pub fn lead<'a>(agents: &'a Agents, bot: &BotId) -> Option<&'a Lane> {
    let id = lead_id(bot);
    let all = agents.by.get(bot)?;
    all.iter().map(|a| &a.lane).find(|l| l.id == id)
}
