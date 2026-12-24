//! The cards of what goes on elsewhere: a pull request, an agent, a running page. Each says what the workspace says of
//! it now, read as its card shows; until then, or without an answer, what its message knows.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::hash::{Hash, Hasher};

use link::blocks::Block;
use link::calls::agents::Agent;
use link::calls::blocks::{Ask, Heard, Link, Task, TaskState, Way};
use link::model::{Message, Trouble};
use rune::{Cx, El, Tx, col, el, row, text};

use super::cards::card;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Button, Kind, Toast};
use crate::screens::chat::Look;
use crate::screens::panel;
use crate::screens::pulls::{self, words};
use crate::screens::{self, Place};
use crate::theme::{self, Theme, Weight, radius};
use crate::words::{clock, day, weekday};

/// The machine whose name is a service's.
const OURS: &str = "hosted";

#[derive(Default)]
pub struct State {
    /// The agents on show: none is one that the workspace doesn't have any more.
    tasks: HashMap<String, Result<Option<Task>, ()>>,
    links: Option<Vec<Link>>,
    /// The pages whose links were wanted since those were read: one that isn't there may be newer.
    sought: BTreeSet<String>,
    /// Those that came with, or are missing in, an answer to that: one that is missing has ended.
    settled: BTreeSet<String>,
    pages: BTreeMap<String, Page>,
    /// Good once: opened at the next tick.
    to: Option<String>,
}

/// What came of opening a running page.
#[derive(Default)]
struct Page {
    busy: bool,
    /// Nothing answers on its port: whether it can be started again, and why it didn't.
    stopped: Option<(bool, Option<String>)>,
}

pub fn heard(s: &mut App, heard: Heard) {
    let live = &mut s.screens.blocks.live;
    match heard {
        Heard::Task(id, got) => {
            live.tasks.insert(id, got.map_err(|_| ()));
        }
        Heard::Links(links) => {
            live.links = Some(links);
            live.settled.append(&mut live.sought);
        }
        Heard::Opened(name, way) => {
            let page = live.pages.entry(name).or_default();
            page.busy = false;
            match way {
                Ok(Way::To(url)) => {
                    page.stopped = None;
                    live.to = Some(url);
                }
                Ok(Way::Stopped { restartable, why }) => page.stopped = Some((restartable, why)),
                Err(why) => didnt_open(s, why),
            }
        }
    }
}

fn didnt_open(s: &mut App, why: Trouble) {
    s.toast = Some(Toast::new("The preview didn’t open", why.message).bad());
}

/// Another chat is on show.
pub fn leave(s: &mut App) {
    let was = std::mem::take(&mut s.screens.blocks.live);
    if !was.tasks.is_empty() || was.links.is_some() || !was.sought.is_empty() {
        s.send(Ask::Leave.into());
    }
}

/// Opens the page whose address came. Whether to draw again.
pub fn tick(s: &mut App, tx: &mut Tx) -> bool {
    let Some(url) = s.screens.blocks.live.to.take() else {
        return false;
    };
    let Err(why) = tx.open_url(&url) else {
        return false;
    };
    s.toast = Some(Toast::new("The preview didn’t open", why.to_string()).bad());
    true
}

/// Changes with what these cards say in a message: for the version of the row it stands in.
pub fn seen(s: &App, m: &Message, l: &Look) -> u64 {
    let mut h = std::hash::DefaultHasher::new();
    for block in m.parts.iter().filter_map(|p| p.block.as_ref()) {
        match block {
            Block::Pr { repo, number, .. } => pull_says(s, repo, *number).hash(&mut h),
            Block::Agent { id, thread } => match at_work(s, id, *thread) {
                Some(agent) => panel::agent_seen(s, agent, hub_clock(s, l)).hash(&mut h),
                None => agent_says(s, id, *thread).hash(&mut h),
            },
            Block::Preview { name, port, label } => {
                preview_says(s, name, *port, label, l).hash(&mut h)
            }
            _ => {}
        }
    }
    h.finish()
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum Mark {
    Plain,
    Failed,
    NeedsYou,
}

#[derive(Hash)]
enum Pull {
    Coming,
    Failed,
    Read {
        title: String,
        facts: Vec<(String, Mark)>,
        size: Option<(u32, u32)>,
        url: String,
    },
}

fn pull_says(s: &App, repo: &str, number: u64) -> Pull {
    let one = match pulls::known(s, repo, number as u32) {
        None => return Pull::Coming,
        Some(Err(_)) => return Pull::Failed,
        Some(Ok(one)) => one,
    };
    let r = &one.row;
    let fact = |says: String, tone| {
        let mark = match tone {
            words::Tone::Failed => Mark::Failed,
            words::Tone::NeedsYou => Mark::NeedsYou,
            _ => Mark::Plain,
        };
        (says, mark)
    };
    let of = |hint: words::Hint| fact(hint.text, hint.tone);
    let review = words::open(r)
        .then(|| words::reviews(r, None))
        .flatten()
        .map(of);
    let checks = r.checks.as_ref().and_then(words::checks_word).map(of);
    let stand = words::stands(r);
    let stand = fact(stand.word, stand.tone);
    // A review that waits for a person leads: the state's word would say the same. So would it of checks that failed.
    let facts = match review {
        review if stand.0 == "checks failed" && checks.is_some() => vec![checks, review],
        Some(review) if review.1 == Mark::NeedsYou => vec![Some(review), checks],
        review => vec![Some(stand), checks, review],
    };
    Pull::Read {
        title: words::title(r).into_owned(),
        facts: facts.into_iter().flatten().collect(),
        size: one.added.zip(one.removed),
        url: r.url.clone(),
    }
}

/// Where a pull request is on its way to main, its checks, its review and its size: one line, a dot between each. Only
/// a failure takes a colour, and what waits for you.
fn facts(t: &Theme, facts: Vec<(String, Mark)>, size: Option<(u32, u32)>) -> El {
    const DOT: f32 = 13.0;
    let font = theme::xs().features("'tnum' 1");
    let said = |says: String, color| text(says).font(font).color(color);
    let one = |words: El| {
        let dot = row()
            .w(DOT)
            .justify_center()
            .a11y_hidden()
            .child(said("·".into(), t.faint));
        row().max_w_full().child(dot).child(words)
    };
    let facts = facts.into_iter().map(|(says, mark)| {
        let color = match mark {
            Mark::Plain => t.quiet,
            Mark::Failed => t.danger,
            Mark::NeedsYou => t.warning,
        };
        one(said(says, color).wrap().min_w(0.0))
    });
    let size = size.map(|(added, removed)| {
        let added = said(format!("+{}", words::stat(added)), t.success);
        let removed = said(format!("−{}", words::stat(removed)), t.danger);
        one(row().gap(3.0).child(added).child(removed))
    });
    // The dot that starts each line is over the edge.
    let line = row().flex_wrap().ml(-DOT).children(facts).children(size);
    el().w_full().clip_x().child(line)
}

/// Which pull request: its repository and number, the title its message has, and whether it stands for its changes.
pub type Which<'a> = (&'a str, u64, &'a str, bool);

pub fn pull(s: &App, id: &str, (repo, number, title, changes): Which, l: &Look) -> El {
    let t = l.t;
    let quiet = |says: &str| text(says.to_string()).font(theme::xs()).color(t.quiet);
    let (read, line, url) = match pull_says(s, repo, number) {
        Pull::Coming => (None, quiet("Reading the PR…"), None),
        Pull::Failed => (None, quiet("Couldn’t read this PR just now."), None),
        Pull::Read {
            title,
            facts: all,
            size,
            url,
        } => (Some(title), facts(t, all, size), Some(url)),
    };
    let title = read.or_else(|| Some(title.to_string()).filter(|t| !t.is_empty()));
    let title = title.unwrap_or_else(|| format!("Pull request {number}"));
    let tile = row()
        .center()
        .size(32.0, 32.0)
        .radius(radius::SM)
        .fill(t.hover);
    let tile = tile.child(icon(&icons::GIT_PULL_REQUEST, 16.0, t.text));
    let site = words::host(repo);
    let path = if site == "GitHub" {
        repo
    } else {
        repo.split_once('/').map_or(repo, |r| r.1)
    };
    let path = text(format!("{path} #{number}"))
        .font(theme::xs().features("'tnum' 1"))
        .color(t.quiet);
    let names = col()
        .grow(1.0)
        .min_w(0.0)
        .child(
            text(title)
                .font(theme::md().strong())
                .color(t.text)
                .truncate(),
        )
        .child(path.truncate());
    let place = s
        .open
        .clone()
        .map(|bot| Place::Pull(bot, repo.into(), number))
        .filter(screens::has);
    let inside = place.map(|place| {
        let says = if changes { "Open changes" } else { "Open" };
        let go = move |s: &mut App, tx: &mut Tx| screens::go(s, place.clone(), tx);
        Button::new(t, l.still, format!("{id}.open"), says, Kind::Primary, go).build()
    });
    let out = url.map(|url| {
        let out = move |_: &mut App, tx: &mut Tx| screens::chat::prose::open(&url, tx);
        Button::new(t, l.still, format!("{id}.out"), site, Kind::Quiet, out).build()
    });
    let (of, n) = (repo.to_string(), number as u32);
    card(t)
        .on_mount(move |s: &mut App, _: &mut Tx| pulls::want(s, &of, n))
        .child(
            row()
                .w_full()
                .items_center()
                .gap(12.0)
                .child(tile)
                .child(names),
        )
        .child(line)
        .child(
            row()
                .w_full()
                .flex_wrap()
                .gap(8.0)
                .pt(4.0)
                .children(inside)
                .children(out),
        )
}

fn at_work<'a>(s: &'a App, id: &str, thread: bool) -> Option<&'a Agent> {
    let of = Some(id);
    if thread {
        panel::at_work(s, None, of)
    } else {
        panel::at_work(s, of, None)
    }
}

/// What the hub's times are by.
fn hub_clock(s: &App, l: &Look) -> i64 {
    s.shell.now.unwrap_or(l.now + s.screens.panel.ahead)
}

/// While an agent on a card waits, how long it does goes on.
pub fn minutes(s: &App, cx: &mut Cx<App>) {
    let waits = |b: &Block| match b {
        Block::Agent { id, thread } => {
            at_work(s, id, *thread).is_some_and(|a| panel::line(s, &a.lane).since.is_some())
        }
        _ => false,
    };
    let mut parts = s.messages.iter().flat_map(|m| &m.parts);
    if s.shell.now.is_none() && parts.any(|p| p.block.as_ref().is_some_and(waits)) {
        let now = cx.unix_ms();
        cx.wake_at_unix((now / 60_000 + 1) * 60_000);
    }
}

/// Its title, and how it goes; nothing while that is read.
fn agent_says(s: &App, id: &str, thread: bool) -> (Option<String>, &'static str) {
    if thread {
        let title = panel::of_thread(s, id).map(String::from);
        let says = if title.is_some() {
            "Finished."
        } else {
            "Not running now."
        };
        return (title, says);
    }
    let task = match s.screens.blocks.live.tasks.get(id) {
        None => return (None, ""),
        Some(Err(())) => return (None, "Its state can’t be read now."),
        Some(Ok(None)) => return (None, "It’s no longer in this workspace."),
        Some(Ok(Some(task))) => task,
    };
    let says = match task.state {
        TaskState::Queued => "Queued.",
        TaskState::Running => "Running.",
        TaskState::Waiting => "Waiting for an answer.",
        TaskState::Paused => "Paused.",
        TaskState::Done => "Finished.",
        TaskState::Failed => "Failed.",
        TaskState::Cancelled => "Cancelled.",
        TaskState::Other => "",
    };
    (Some(task.title.clone()).filter(|t| !t.is_empty()), says)
}

pub fn agent(s: &App, id: &str, task: &str, thread: bool, l: &Look) -> El {
    let t = l.t;
    if let Some(agent) = at_work(s, task, thread) {
        let look = panel::Look {
            t,
            still: l.still,
            now: hub_clock(s, l),
            h24: l.h24,
        };
        // The row brings its own room: its words stand where the card's stand once it is over. Its key is its own, so
        // that the card is new then, and asks.
        let row = panel::agent_row(s, &look, agent);
        return card(t).key(format!("{id}.live")).px(5.0).py(8.0).child(row);
    }
    let (title, says) = agent_says(s, task, thread);
    let title = title.unwrap_or_else(|| "An agent".into());
    // The state's line stands while it is read: the card doesn't grow.
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .child(
            text(title.clone())
                .font(theme::sm())
                .color(t.text)
                .truncate(),
        )
        .child(text(says).font(theme::xs()).color(t.quiet).min_h(17.0));
    let glyph = row()
        .h(18.0)
        .items_center()
        .child(icon(&icons::BOT, 16.0, t.quiet));
    let out = card(t).child(
        row()
            .w_full()
            .gap(12.0)
            .items_start()
            .child(glyph)
            .child(words),
    );
    if thread {
        return out;
    }
    let of = task.to_string();
    let out = out.on_mount(move |s: &mut App, _: &mut Tx| {
        if !s.screens.blocks.live.tasks.contains_key(&of) {
            s.send(Ask::Task(of.clone()).into());
        }
    });
    let place = s
        .open
        .clone()
        .map(|bot| Place::Agent(bot, task.into()))
        .filter(screens::has);
    let Some(place) = place else { return out };
    out.key(format!("{id}.open"))
        .hover(t.hover)
        .role("button")
        .label(format!("Open {title}. {says}"))
        .focusable(true)
        .on_press(move |s: &mut App, tx: &mut Tx| screens::go(s, place.clone(), tx))
}

#[derive(Hash)]
struct Preview {
    title: String,
    meta: String,
    stopped: bool,
    more: Option<String>,
    button: &'static str,
    busy: bool,
    ended: bool,
    restart: bool,
}

fn preview_says(s: &App, name: &str, port: u32, label: &str, l: &Look) -> Preview {
    let live = &s.screens.blocks.live;
    let link = live
        .links
        .as_ref()
        .and_then(|all| all.iter().find(|l| l.name == name));
    let ended = link.is_none() && live.settled.contains(name);
    let page = live.pages.get(name);
    let busy = page.is_some_and(|p| p.busy);
    let stopped = page.and_then(|p| p.stopped.as_ref()).filter(|_| !ended);
    let port = link.map_or(port, |l| l.port);
    let label = Some(label).filter(|l| !l.is_empty());
    let title = match label.or_else(|| link?.label.as_deref()) {
        Some(label) => label.into(),
        None if port > 0 => format!("Preview of port {port}"),
        None => "Preview".into(),
    };
    let meta = match link {
        _ if ended => "This link has ended".into(),
        _ if stopped.is_some() => "Preview stopped".into(),
        Some(link) => {
            let on = match link.machine.as_str() {
                OURS => format!("Port {port}"),
                id => {
                    let known = s.machines.iter().find(|m| m.id == id);
                    format!("{}:{port}", known.map_or(id, |m| &m.name))
                }
            };
            let (at, now) = (link.until.0, l.now);
            let time = clock(at, l.h24);
            match day(at) == day(now) {
                true => format!("{on} · ends {time}"),
                _ => format!("{on} · ends {} {time}", weekday(at)),
            }
        }
        None if port > 0 => format!("Port {port}"),
        None => "Share link".into(),
    };
    let more = match stopped {
        Some((_, Some(why))) => Some(why.clone()),
        Some((false, None)) => Some("Ask the agent to share it again".into()),
        Some((true, None)) => None,
        None => link
            .filter(|l| l.machine == OURS)
            .map(|_| "Its computer keeps running up to 2\u{a0}h after the agent finishes. Renew to keep it longer.".into()),
    };
    let restart = stopped.is_some_and(|s| s.0);
    let button = match (restart, busy) {
        (true, true) => "Restarting…",
        (true, _) => "Restart",
        (_, true) => "Opening…",
        _ => "Open preview",
    };
    Preview {
        title,
        meta,
        stopped: stopped.is_some(),
        more,
        button,
        busy,
        ended,
        restart,
    }
}

pub fn preview(s: &App, id: &str, (name, port, label): (&str, u32, &str), l: &Look) -> El {
    let t = l.t;
    let p = preview_says(s, name, port, label, l);
    let xs = |says: String, color| {
        text(says)
            .font(theme::xs().features("'tnum' 1"))
            .color(color)
            .wrap()
    };
    let glyph = row()
        .center()
        .size(40.0, 40.0)
        .radius(radius::MD)
        .fill(t.accent.alpha(0.14));
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(1.0)
        .child(text(p.title).font(theme::sm()).color(t.text).truncate())
        .child(xs(p.meta, if p.stopped { t.warning } else { t.quiet }).role("status"))
        .children(p.more.map(|m| xs(m, t.quiet)));
    let (of, restart) = (name.to_string(), p.restart);
    let open = move |s: &mut App, _: &mut Tx| {
        s.screens
            .blocks
            .live
            .pages
            .entry(of.clone())
            .or_default()
            .busy = true;
        s.send(
            Ask::Open {
                name: of.clone(),
                restart,
            }
            .into(),
        );
    };
    let button = Button::new(
        t,
        l.still,
        format!("{id}.open"),
        p.button,
        Kind::Secondary,
        open,
    );
    let of = name.to_string();
    row()
        .w_full()
        .max_w(460.0)
        .padding(9.0)
        .gap(12.0)
        .items_center()
        .radius(radius::CARD)
        .border(1.0, t.hairline)
        .fill(t.raised)
        .on_mount(move |s: &mut App, _: &mut Tx| {
            s.screens.blocks.live.sought.insert(of.clone());
            s.send(Ask::Links.into());
        })
        .child(glyph.child(icon(&icons::MONITOR_PLAY, 20.0, t.accent)))
        .child(words)
        .child(button.disabled(p.busy || p.ended).build())
}
