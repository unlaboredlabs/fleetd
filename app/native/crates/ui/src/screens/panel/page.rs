//! What lies over the list of agents: one agent's page, at work or finished, or an order's.

use link::calls::agents::{self, Agent, Ask, Lane, OrderPage, Role, Status, Task, Thread};
use link::calls::plan::refs;
use link::conn::CallError;
use link::model::{BotId, Conn, Message};
use rune::{Cx, El, ScrollSpec, Tx, col, el, row, text};

use super::feed::{self, Feed};
use super::look::Look;
use super::words::{self, Line, Tone};
use super::{finished, list, order, steer, told};
use crate::State as App;
use crate::glyph::glyph;
use crate::icons;
use crate::kit::Selects as _;
use crate::kit::{Button, Kind, Toast, empty};
use crate::screens::chat::markdown::{self, Block};
use crate::screens::{Place, go, plan, sessions};
use crate::theme::{self, QUICK, Weight, radius};

type Got<T> = Option<Result<Box<T>, CallError>>;

pub struct Page {
    /// An agent's, by its place in the list or by its work; or an order's.
    pub id: String,
    pub order: bool,
    pub task: Got<Task>,
    /// The order, or the one the agent works for.
    pub about: Got<OrderPage>,
    /// Counted up each time that is read.
    pub reads: u64,
    pub feed: Feed,
    /// Whose steps the feed holds.
    pub thread: Option<Thread>,
    /// Its report, as the message it is drawn by.
    pub report: Message,
    /// The words of its parts, as they are set.
    pub words: Vec<Vec<Block>>,
    /// The file whose changes are open.
    pub file: Option<String>,
    /// The agent as the list last had it: one that ends leaves the list at once.
    seen: Option<Agent>,
}

impl Page {
    fn new(id: String, order: bool) -> Page {
        Page {
            id,
            order,
            task: None,
            about: None,
            reads: 0,
            feed: Feed::default(),
            thread: None,
            report: Message::default(),
            words: Vec::new(),
            file: None,
            seen: None,
        }
    }

    /// What a run of its agent is called by.
    fn task_id(&self) -> Option<&str> {
        let known = self.seen.as_ref().and_then(|a| a.lane.task.as_deref());
        known.or_else(|| Some(&*self.id).filter(|id| super::is_id(id, 'T')))
    }
}

/// Opens an agent's or an order's page over the list.
pub fn open(s: &mut App, id: String, order: bool) {
    let same = s.screens.panel.page.as_ref().is_some_and(|p| p.id == id && p.order == order);
    if !same {
        s.screens.panel.page = Some(Page::new(id, order));
    }
    if let Some(task) = super::agent(s).map(String::from)
        && let Some(steer) = s.screens.panel.steers.get_mut(&task)
    {
        steer.opened();
    }
}

fn find<'a>(s: &'a App, id: &str) -> Option<&'a Agent> {
    let all = s.screens.panel.agents.by.get(s.open.as_ref()?)?;
    let by_id = all.iter().find(|a| a.lane.id == id);
    by_id.or_else(|| all.iter().find(|a| a.lane.task.as_deref() == Some(id)))
}

/// The page's agent while it is at work.
fn live(s: &App) -> Option<&Agent> {
    let page = s.screens.panel.page.as_ref().filter(|p| !p.order)?;
    let agent = find(s, &page.id)?;
    let over = agent.lane.status.settled() || agent.lane.task.as_ref().is_some_and(|t| s.screens.panel.stopped.contains(t));
    (!over).then_some(agent)
}

fn known(s: &App) -> bool {
    s.open.as_ref().is_some_and(|bot| s.screens.panel.agents.know(bot))
}

/// The run of the agent whose page is open.
pub fn agent(s: &App) -> Option<&str> {
    let page = s.screens.panel.page.as_ref().filter(|p| !p.order)?;
    let listed = find(s, &page.id).and_then(|a| a.lane.task.as_deref());
    listed.or_else(|| page.task_id())
}

/// Where the steps on show are read.
pub fn thread(s: &App) -> Option<Thread> {
    s.screens.panel.page.as_ref()?.thread.clone()
}

/// What the link is to read for the page.
fn wanted(s: &App) -> Option<agents::Page> {
    let page = s.screens.panel.page.as_ref()?;
    if page.order {
        return Some(agents::Page::Order(page.id.clone()));
    }
    if !known(s) {
        return None;
    }
    if let Some(a) = live(s) {
        // The list says all there is of one at work.
        return Some(agents::Page::Agent {
            task: None,
            order: a.of.order.clone(),
            thread: a.lane.thread.clone(),
        });
    }
    let task = page.task.as_ref().and_then(|t| t.as_ref().ok()).map(|t| &t.of);
    let seen = page.seen.as_ref();
    Some(agents::Page::Agent {
        task: agent(s).map(String::from),
        order: task.map(|t| t.order.clone()).or_else(|| seen?.of.order.clone()),
        thread: task.and_then(|t| t.thread.clone()).or_else(|| seen?.lane.thread.clone()),
    })
}

/// Has the link read what is on show, and lays the steps out when something around them changed.
pub fn tick(s: &mut App, on: bool) -> bool {
    let want = wanted(s).filter(|_| on);
    if s.screens.panel.reads != want {
        s.screens.panel.reads.clone_from(&want);
        s.send(Ask::Open(want.clone()).into());
    }
    let seen = live(s).cloned();
    let over = seen.is_none();
    let me = agent(s).unwrap_or_default().to_string();
    let version = plan::version(s);
    let Some(page) = &mut s.screens.panel.page else {
        return false;
    };
    if let Some(agent) = seen
        && page.seen.as_ref() != Some(&agent)
    {
        page.seen = Some(agent);
    }
    if let Some(agents::Page::Agent { thread, .. }) = want
        && page.thread != thread
    {
        page.thread = thread;
        page.feed = Feed::default();
    }
    if !page.feed.stale(version, over) {
        return false;
    }
    let mut feed = std::mem::take(&mut page.feed);
    let report = match &page.task {
        Some(Ok(task)) if over => task.of.result.as_ref().map(|r| r.tail.clone()),
        _ => None,
    };
    feed.lay(plan::letters_of(s, &me), &me, version, over, report.as_deref());
    // The report's too: read anew, since a name that is set stands where its id was.
    let mut words = match &s.screens.panel.page {
        Some(Page { task: Some(Ok(task)), .. }) if over => finished::read(task),
        _ => Vec::new(),
    };
    let told = report.as_deref().into_iter().flat_map(refs::asks);
    let ids = feed.ids().chain(told).filter(|id| super::name(s, id).is_none());
    let ids: Vec<String> = ids.map(String::from).collect();
    words.iter_mut().for_each(|part| markdown::name(part, &|id| super::name(s, id)));
    if !ids.is_empty() {
        plan::names(s, ids);
    }
    if let Some(page) = &mut s.screens.panel.page {
        page.feed = feed;
        page.words = words;
    }
    true
}

pub fn heard_task(s: &mut App, id: &str, got: Result<Box<Task>, CallError>) {
    let mine = agent(s) == Some(id);
    let Some(page) = s.screens.panel.page.as_mut().filter(|_| mine) else {
        return;
    };
    match got {
        // What was read before still holds.
        Err(_) if matches!(page.task, Some(Ok(_))) => {}
        got => {
            if let Ok(task) = &got {
                page.report = Message {
                    id: format!("report.{id}"),
                    parts: task.report.clone(),
                    ..Message::default()
                };
                page.feed.unlay();
            }
            page.task = Some(got);
        }
    }
}

pub fn heard_order(s: &mut App, id: &str, mut got: Result<Box<OrderPage>, CallError>) {
    let mine = match &s.screens.panel.reads {
        Some(agents::Page::Order(of)) => of == id,
        Some(agents::Page::Agent { order, .. }) => order.as_deref() == Some(id),
        None => false,
    };
    if let Ok(page) = &mut got {
        super::order::sort(page);
        let titles = &mut s.screens.panel.orders;
        titles.insert(page.order.id.clone(), page.order.title.clone());
    }
    let Some(page) = s.screens.panel.page.as_mut().filter(|_| mine) else {
        return;
    };
    if got.is_ok() || !matches!(page.about, Some(Ok(_))) {
        page.about = Some(got);
        page.reads += 1;
    }
}

/// Ends an agent: no question first, and its page says so as soon as the hub does.
pub fn stop(s: &mut App, task: &str) {
    if s.screens.panel.stopping.insert(task.into()) {
        s.send(Ask::Stop(task.into()).into());
    }
}

pub fn stopped(s: &mut App, task: &str, failed: Option<CallError>) {
    s.screens.panel.stopping.remove(task);
    match failed {
        None => {
            s.screens.panel.stopped.insert(task.into());
        }
        Some(e) => {
            let title = super::name(s, task).unwrap_or_else(|| "the agent".into());
            s.toast = Some(Toast::new(format!("Couldn’t stop {title}"), e.message).bad());
        }
    }
}

pub fn view(s: &App, cx: &mut Cx<App>, look: Look) -> El {
    let Some(page) = &s.screens.panel.page else {
        return el();
    };
    let back = Button::new(look.t, look.still, "page.back", "All agents", Kind::Quiet, |s: &mut App, tx: &mut Tx| {
        s.screens.panel.page = None;
        tx.instant();
    });
    let back = row().w_full().px(8.0).pt(4.0).child(back.icon(&icons::CHEVRON_LEFT).build());
    let body = if page.order {
        order::view(s, cx, &look, page)
    } else if let Some(agent) = live(s) {
        work(s, cx, look, page, agent)
    } else if known(s) || page.task.is_some() {
        finished::view(s, cx, look, page)
    } else if matches!(s.conn, Conn::Live { .. } | Conn::Starting) {
        el().busy(true)
    } else {
        note(&look, "This agent shows once you’re connected.").padding(16.0)
    };
    col()
        .key(format!("page.{}", page.id))
        .w_full()
        .h_full()
        .children(list::above(s, cx, &look, true))
        .child(back)
        .child(col().w_full().grow(1.0).min_h(0.0).child(body))
}

pub fn note(look: &Look, words: &str) -> El {
    text(words.to_string()).font(theme::sm()).color(look.t.quiet).wrap()
}

/// What an agent thinks with, on a faint wash of its role's colour.
pub fn pill(look: &Look, lane: &Lane) -> Option<El> {
    let t = look.t;
    let model = words::model(lane)?;
    let ink = match lane.role {
        Role::Implementer => t.role_implementer,
        Role::Reviewer => t.role_reviewer,
        Role::Verifier | Role::Qa => t.role_verifier,
        Role::Lead => t.role_lead,
        Role::Reader | Role::Other(_) => t.quiet,
    };
    let whole = words::whole_id(lane.model.as_deref());
    let help = [Some(words::role(&lane.role)), whole].into_iter().flatten().collect::<Vec<_>>();
    Some(
        row()
            .h(18.0)
            .px(8.0)
            .items_center()
            .min_w(0.0)
            .radius(radius::PILL)
            .fill(ink.alpha(0.1))
            .help(help.join(", "))
            .child(text(model.whole()).font(theme::xs()).color(ink).truncate().min_w(0.0)),
    )
}

/// The order an agent works for, which opens it, and the computer it has.
pub fn origin(s: &App, look: &Look, bot: &BotId, id: Option<&str>, size: Option<&str>) -> Option<El> {
    let t = look.t;
    let title = id.and_then(|id| Some((id, s.screens.panel.orders.get(id)?)));
    let size = size.filter(|s| !s.is_empty()).map(words::computer);
    if title.is_none() && size.is_none() {
        return None;
    }
    let link = title.map(|(id, title)| {
        let place = Place::Order(bot.clone(), id.into());
        row()
            .key("page.order")
            .role("link")
            .label(format!("The order {title}"))
            .focusable(true)
            .min_w(0.0)
            .shrink()
            .radius(radius::XS)
            .focus_ring(2.0, 2.0, t.focus)
            .hover_group()
            .on_press(move |s: &mut App, tx: &mut Tx| go(s, place.clone(), tx))
            .child(
                text(title.clone())
                    .font(theme::xs())
                    .color(t.quiet)
                    .group_color(t.text)
                    .hover_motion(QUICK, QUICK)
                    .truncate()
                    .min_w(0.0)
                    .help_when_truncated(title.clone()),
            )
    });
    let size = size.map(|size| text(size).font(theme::xs()).color(t.quiet).nowrap());
    // Under each other: beside it, a long title would be left a few letters.
    Some(col().w_full().gap(2.0).children(link.map(|l| row().w_full().min_w(0.0).child(l))).children(size))
}

/// The bar of a page's words and buttons over what scrolls.
pub fn head(look: &Look) -> El {
    col()
        .w_full()
        .gap(8.0)
        .px(16.0)
        .py(12.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], look.t.hairline)
}

pub fn title(look: &Look, words: &str) -> El {
    text(words.to_string())
        .font(theme::md().strong())
        .color(look.t.text)
        .wrap()
        .wrap_anywhere()
        .role("heading")
        .selects(look.t)
}

/// "PR #41 · in review", which opens it.
pub fn pull(look: &Look, bot: &BotId, repo: &str, number: u64, state: Option<&str>) -> El {
    let says = state.map_or_else(|| format!("PR #{number}"), |state| format!("PR #{number} · {state}"));
    let place = Place::Pull(bot.clone(), repo.into(), number);
    let press = move |s: &mut App, tx: &mut Tx| go(s, place.clone(), tx);
    Button::new(look.t, look.still, "page.pull", says, Kind::Secondary, press).build()
}

pub fn told(look: &Look, bot: &BotId, thread: &Thread, role: &Role) -> El {
    let (bot, thread, role) = (bot.clone(), thread.clone(), words::role(role).to_string());
    let press = move |s: &mut App, _: &mut Tx| told::open(s, bot.clone(), thread.clone(), role.clone());
    Button::new(look.t, look.still, "page.told", "What it was told", Kind::Quiet, press).build()
}

/// An agent at work.
fn work(s: &App, cx: &mut Cx<App>, look: Look, page: &Page, agent: &Agent) -> El {
    let t = look.t;
    let (lane, bot) = (&agent.lane, &agent.of.bot);
    let off = list::offline(s, lane);
    let line = list::line(s, lane);
    if line.since.is_some() && s.shell.now.is_none() {
        let now = cx.unix_ms();
        cx.wake_at_unix((now / 60_000 + 1) * 60_000);
    }
    let ink = match lane.status {
        Status::Waiting => t.warning,
        Status::Queued | Status::Idle | Status::Parked => t.quiet,
        _ => t.text,
    };
    let state = text(words::state(&lane.status).to_string()).font(theme::xs()).color(ink).nowrap();
    let mark = glyph(t, list::mark(&lane.status, line.thinking, off), &lane.id, 4.0);
    let steers = lane.task.as_ref().filter(|_| agent.of.order.is_some());
    let top = row()
        .w_full()
        .h(20.0)
        .items_center()
        .gap(6.0)
        .child(mark)
        .child(state)
        .children(pill(&look, lane))
        .child(el().grow(1.0))
        .children(lane.task.as_ref().filter(|_| lane.role != Role::Lead).map(|task| stop_key(s, &look, task)));
    let place = match (&lane.pr, &lane.branch) {
        (Some(pr), _) => {
            Some(pull(&look, bot, &pr.repo, pr.number, Some(words::pr_state(&pr.state))))
        }
        (None, Some(branch)) if !branch.is_empty() => Some(
            text(words::branch(branch).to_string())
                .font(theme::xs().mono())
                .color(t.quiet)
                .truncate_middle()
                .min_w(0.0)
                .shrink()
                .help(branch.clone())
                .selects(t),
        ),
        _ => None,
    };
    let told = lane.thread.as_ref().map(|thread| told(&look, bot, thread, &lane.role));
    // Alone on its line, its words begin where the others do.
    let told = told.map(|b| if place.is_none() { b.ml(-10.0) } else { b });
    let links = (place.is_some() || told.is_some())
        .then(|| row().w_full().gap(8.0).items_center().children(place).children(told));
    let screen = s.screens.sessions.of(bot).iter().find(|x| {
        let its = x.task.is_some() && x.task == lane.task;
        x.ended.is_none() && (its || lane.thread.as_ref().is_some_and(|on| on.id == x.thread))
    });
    let screen = screen.cloned().map(|x| sessions::row(s, cx, &x));
    let screen = screen.map(|r| col().mx(-10.0).child(r));
    let head = head(&look)
        .child(top)
        .child(title(&look, &lane.title))
        .children(origin(s, &look, bot, agent.of.order.as_deref(), agent.of.size.as_deref()))
        .children(links)
        .child(now(&look, lane, line, page.feed.running()))
        .children(screen);
    let feed = &page.feed;
    let live = matches!(s.conn, Conn::Live { .. });
    let says = if lane.thread.is_none() {
        Some(("It hasn’t started yet.", false))
    } else if !feed.is_empty() {
        None
    } else if feed.failed {
        Some(("Couldn’t read its work. The agent keeps going; this reads again at its next step.", true))
    } else if feed.known() {
        Some(("Nothing yet.", false))
    } else {
        (!live).then_some(("Its work shows once you’re connected.", false))
    };
    let dock = steers.filter(|_| lane.thread.is_some()).map(|task| {
        let listed = page.about.as_ref().and_then(|p| p.as_ref().ok());
        steer::dock(s, &look, task, listed.map_or(&[], |p| &p.steers))
    });
    let under = match dock {
        Some(_) => cx.layout_size(steer::DOCK).map_or(72.0, |[_, h]| h),
        None => 16.0,
    };
    let steps = match says {
        Some((words, bad)) => {
            let words = note(&look, words);
            col().px(16.0).pt(16.0).child(if bad { words.color(t.danger) } else { words })
        }
        None => col()
            .key("work.scroll")
            .w_full()
            .h_full()
            .scroll(ScrollSpec { stick_bottom: true })
            .on_near_top(600.0, |s: &mut App, near| {
                if near {
                    feed::older(s);
                }
            })
            .child(col().w_full().min_h_frac(1.0).px(16.0).pt(8.0).pb(under).child(feed::rows(s, look))),
    };
    let stage = col().w_full().grow(1.0).min_h(0.0).child(steps).children(dock);
    col().w_full().h_full().child(head).child(stage)
}

/// Stops it at once: the word with a media key's solid square.
fn stop_key(s: &App, look: &Look, task: &str) -> El {
    let t = look.t;
    let busy = s.screens.panel.stopping.contains(task);
    let ink = if busy { t.faint } else { t.quiet };
    let key = row()
        .key("page.stop")
        .role("button")
        .label("Stop this agent")
        .hover_group()
        .items_center()
        .gap(8.0)
        .h(28.0)
        .px(8.0)
        .mr(-8.0)
        .radius(radius::SM)
        .child(el().size(10.0, 10.0).radius(1.5).fill(ink).group_fill(if busy { ink } else { t.text }))
        .child(
            text(if busy { "Stopping…" } else { "Stop" })
                .font(theme::md())
                .color(ink)
                .group_color(if busy { ink } else { t.text }),
        );
    if busy {
        return key.disabled(true).busy(true);
    }
    let task = task.to_string();
    key.focusable(true)
        .hover_fill(t.hover)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(move |s: &mut App, _: &mut Tx| stop(s, &task))
}

/// What it does this moment, on a strip of its own; amber while it waits on the person.
fn now(look: &Look, lane: &Lane, line: Line, running: Option<&str>) -> El {
    let t = look.t;
    let waits = lane.status == Status::Waiting;
    let line = line.at(look.now);
    // All that is known of a call without words of its own is the name of its tool.
    let running = running.filter(|_| line.thinking);
    let says = running.map_or_else(|| line.whole(), String::from);
    let ink = match line.tone {
        _ if running.is_some() => t.quiet,
        Tone::Danger => t.danger,
        _ => t.text,
    };
    row()
        .w_full()
        .items_baseline()
        .gap(8.0)
        .mt(4.0)
        .padding(8.0)
        .radius(radius::SM)
        .fill(if waits { t.warning.alpha(0.09) } else { t.hover })
        .role("status")
        .child(text("Now").font(theme::xs()).color(t.faint))
        .child(
            text(says.clone())
                .font(look.figures(theme::xs()))
                .color(ink)
                .wrap()
                .wrap_anywhere()
                .max_lines(3)
                .min_w(0.0)
                .grow(1.0)
                .help_when_truncated(says),
        )
}

pub fn blank(cx: &Cx<App>, title: &str, line: &str) -> El {
    empty(cx, title, line, Vec::new())
}
