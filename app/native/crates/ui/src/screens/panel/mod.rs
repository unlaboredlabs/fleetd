//! Beside the chat: agents and orders at work, and the tabs that others fill.

mod feed;
mod finished;
mod frame;
mod lanes;
mod list;
mod look;
mod order;
mod page;
mod phone;
pub mod pins;
pub(crate) mod simple;
mod steer;
pub mod steps;
#[cfg(test)]
mod tests;
mod told;
pub mod words;

use std::cell::Cell;
use std::collections::{HashMap, HashSet};

use link::calls::agents::{self, Ask, Heard, Lane};
use link::model::BotId;
use rune::{Cx, El, Tx};

use super::{Part, Place, Screen};
use crate::State as App;
use crate::commands::{Command, On};
use crate::wake::{PANEL, PHONE};
pub(crate) use feed::{label, spoken};
pub use frame::{door, holds_page};
// The blocks' card of an agent shows its row.
pub(crate) use list::{agent_row, agent_seen, line, mine};
pub(crate) use look::Look;
pub use words::activity;

#[derive(Default)]
pub struct State {
    agents: list::Agents,
    /// The hub's clock less this one's, ms.
    pub(crate) ahead: i64,
    /// What the link was last told is on show: the bot, whether every bot's agents are, and its repository's work.
    shown: Option<(BotId, bool)>,
    also: bool,
    /// The tab the others were last told is seen.
    told: Option<Tab>,
    /// For what a wake was asked, to tell them.
    woke: Cell<Option<Option<Tab>>>,
    /// What the hub said since the last look at the agents' lines.
    fresh: bool,
    /// When the next line may take its place.
    due: Option<f64>,
    /// The page that lies over the tab.
    page: Option<page::Page>,
    /// What the link was last told to read for it.
    reads: Option<agents::Page>,
    /// What each agent is told from here, by its run.
    steers: HashMap<String, steer::Steer>,
    /// Asked to stop, and those that did.
    stopping: HashSet<String>,
    stopped: HashSet<String>,
    /// What orders are called.
    orders: HashMap<String, String>,
    /// The pull requests on the board of the bot on show.
    prs: Option<(BotId, Vec<agents::Pr>)>,
    /// How many messages a bot's agents wrote to each other, and whether the link was told to count them.
    letters: Option<(BotId, u64)>,
    counts: bool,
    pins: pins::Pins,
    /// The link was told to read them.
    pinned: bool,
    simple: simple::Simple,
    phones: phone::Phones,
    /// The card with the agents, over the composer.
    card: bool,
    /// What an agent was told, over the window.
    told_open: Option<told::Open>,
    /// How wide the window is. The view knows, and the view can't change the state.
    window: Cell<f32>,
    /// And the composer.
    composer: Cell<f32>,
    /// It was asked for in a window that has no room for it.
    asked: Cell<bool>,
    /// How wide it was as its edge was taken hold of.
    grabbed: Option<f32>,
}

impl State {
    /// A bot's lead as the agents' list has it, with what it does now.
    pub fn lead(&self, bot: &BotId) -> Option<&Lane> {
        list::lead(&self.agents, bot)
    }
}

/// Whose folder draws it is in brackets.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    /// Agents and orders (here), and the live screens (`sessions::group`).
    #[default]
    Agents,
    /// Pull requests and the merge train (`pulls::tab`).
    Shipping,
    /// To-dos (`plan::tab`).
    Plan,
    /// What happened (`plan::history`).
    History,
    /// Reports and files (`files::tab`).
    Artifacts,
    /// Pinned messages (here).
    Pinned,
    /// The real iPhone that a Mac lends (here), and the screen of who borrows it (`sessions::pane`).
    Phone,
}

impl Part for State {
    fn bot(s: &mut App) {
        s.screens.panel.page = None;
        s.screens.panel.card = false;
        s.screens.panel.agents.open.clear();
        simple::left(s);
    }

    fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
        if s.screens.panel.window.get() == 0.0 {
            // Not drawn yet: whether there is room for it isn't known.
            return false;
        }
        let tab = frame::on_show(s);
        if s.screens.panel.told != tab {
            s.screens.panel.told = tab;
            super::tab(s, tab);
        }
        // What the lead does shows in the chat too, so its bot is read with the panel closed as well.
        let page = tab == Some(Tab::Agents);
        let simple = simple::is(s);
        let list = page && !simple;
        simple::tick(s, page && simple);
        let chat = super::shown(s) == Screen::Chat;
        let show = s.open.clone().filter(|_| chat).map(|bot| (bot, list));
        if s.screens.panel.shown != show {
            s.screens.panel.shown.clone_from(&show);
            s.send(Ask::Show(show).into());
        }
        if s.screens.panel.also != list {
            s.screens.panel.also = list;
            s.send(Ask::Also(list).into());
        }
        // An older hub doesn't count them.
        let counts = s.screens.panel.shown.is_some() && super::plan::has_letters(s);
        if s.screens.panel.counts != counts {
            s.screens.panel.counts = counts;
            s.send(Ask::Letters(counts).into());
        }
        let pinned = s.screens.panel.shown.is_some() && pins::has(s);
        if s.screens.panel.pinned != pinned {
            s.screens.panel.pinned = pinned;
            s.send(Ask::Pins(pinned).into());
        }
        if s.screens.panel.card && !lanes::any(s) {
            s.screens.panel.card = false;
        }
        let draw = page::tick(s, list);
        if let Some(due) = phone::tick(s, now) {
            tx.wake_at_key(PHONE, due);
        }
        let mine = &mut s.screens.panel;
        if !std::mem::take(&mut mine.fresh) && mine.due.is_none_or(|due| now < due) {
            return draw;
        }
        let mut agents = std::mem::take(&mut mine.agents);
        let (changed, due) = agents.settle(now, |lane| list::offline(s, lane));
        s.screens.panel.agents = agents;
        s.screens.panel.due = due;
        if let Some(due) = due {
            tx.wake_at_key(PANEL, due);
        }
        draw | changed
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        told::layer(s, cx).or_else(|| lanes::card(s, cx))
    }

    fn on(s: &App, command: Command) -> On {
        match command {
            Command::TogglePanel if s.screen == Screen::Chat && s.open.is_some() => On::Yes,
            Command::TogglePanel => On::Grey,
            _ => On::Hidden,
        }
    }

    fn run(s: &mut App, _: Command, _: &mut Tx) {
        let open = frame::open(s);
        frame::set_open(s, !open);
    }

    fn takes(place: &Place) -> bool {
        matches!(place, Place::Tab(..) | Place::Agent(..) | Place::Order(..))
    }

    fn go(s: &mut App, place: Place, tx: &mut Tx) {
        let order = matches!(place, Place::Order(..));
        match place {
            Place::Tab(bot, tab) => {
                s.open_chat(bot, None);
                frame::show(s, tab);
            }
            Place::Agent(bot, id) | Place::Order(bot, id) => {
                s.open_chat(bot, None);
                // A page over the page is closed for it.
                super::back(s, Tab::Agents, tx);
                let page = s.screens.panel.page.take();
                frame::show(s, Tab::Agents);
                if simple::is(s) {
                    // Its panel has no agents to open.
                    return;
                }
                s.screens.panel.page = page;
                page::open(s, id, order);
                // One page's words fading through the other's can't be read.
                tx.instant();
            }
            _ => {}
        }
    }
}

/// A machine went or came back: its agents' lines are said anew.
pub(crate) fn machines(s: &mut App) {
    s.screens.panel.fresh = true;
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let mine = &mut s.screens.panel;
    match heard {
        Heard::Agents {
            of, rows, ahead, ..
        } => {
            mine.ahead = ahead;
            mine.agents.hear(of, rows);
            mine.fresh = true;
        }
        // One that never reached the hub is read again once connected.
        Heard::NoAgents(_, why) => mine.agents.failed |= !why.unheard(),
        // One that can't be read is as good as none: the agents are what the tab is for.
        Heard::Also(bot, Ok(items)) => {
            mine.agents.also.insert(bot, items);
        }
        Heard::Also(_, Err(_)) => {}
        Heard::Orders(bot, mut orders) => {
            simple::orders(s, bot.clone(), Ok(&orders));
            let mine = &mut s.screens.panel;
            let prs = orders.iter_mut().flat_map(|o| std::mem::take(&mut o.prs)).collect();
            mine.prs = Some((bot, prs));
            mine.orders.extend(orders.into_iter().map(|o| (o.id, o.title)));
        }
        Heard::NoOrders(bot, why) => simple::orders(s, bot, Err(why)),
        Heard::Waiting(bot, got) => simple::waits(s, bot, got),
        Heard::Coming(bot, got) => simple::coming(s, bot, got),
        Heard::NotDismissed(why) => simple::not_dismissed(s, why),
        Heard::Letters(bot, count) => mine.letters = Some((bot, count)),
        Heard::Pins(bot, got) => pins::heard(s, bot, got),
        Heard::NotPinned { pinned, why } => pins::not_set(s, pinned, why),
        Heard::Order(id, got) => page::heard_order(s, &id, got),
        Heard::Task(id, got) => page::heard_task(s, &id, got),
        Heard::Work { thread, before, work } => {
            let page = mine.page.as_mut();
            if let Some(page) = page.filter(|p| p.thread.as_ref().is_some_and(|t| t.id == thread)) {
                page.feed.hear(before.as_deref(), work);
            }
        }
        Heard::Turn(bot, got) => super::chat::took(s, &bot, got),
        Heard::Stopped(task, failed) => page::stopped(s, &task, failed),
        Heard::Steered(request, got) => steer::heard(s, &request, got),
        Heard::TookBack(id, got) => steer::took_back(s, &id, got),
        Heard::Told(thread, got) => told::heard(s, &thread, got),
    }
}

/// The tab a live screen or a recording opens in: that of a real phone has its own.
pub(super) fn home(s: &App, phone: bool) -> Tab {
    // A simple bot's panel is one page.
    if phone && !simple::is(s) { Tab::Phone } else { Tab::Agents }
}

/// What came of what a person did with a Mac's phone.
pub(super) use phone::heard as lent;

/// The run of the agent whose page is open.
pub fn agent(s: &App) -> Option<&str> {
    page::agent(s)
}

/// The agent with that task or that thread, of any bot whose agents are known, as long as it isn't over.
pub(crate) fn at_work<'a>(s: &'a App, task: Option<&str>, thread: Option<&str>) -> Option<&'a agents::Agent> {
    let is = |a: &&agents::Agent| {
        let l = &a.lane;
        let same = task.is_some() && l.task.as_deref() == task;
        let thread_ = l.thread.as_ref().map(|t| &*t.id);
        !l.status.settled() && (same || thread.is_some() && thread_ == thread)
    };
    s.screens.panel.agents.by.values().flatten().find(is)
}

/// What the agent with that thread is called, at work or not.
pub(crate) fn of_thread<'a>(s: &'a App, thread: &str) -> Option<&'a str> {
    let all = s.screens.panel.agents.by.values().flatten().map(|a| &a.lane);
    let is = |l: &&Lane| l.thread.as_ref().is_some_and(|t| t.id == thread);
    all.into_iter().find(is).map(|l| &*l.title)
}

/// What an agent or an order is called.
pub(super) fn name(s: &App, id: &str) -> Option<String> {
    let mine = &s.screens.panel;
    let listed = || {
        let all = mine.agents.by.values().flatten().map(|a| &a.lane);
        all.into_iter().find(|l| l.task.as_deref() == Some(id)).map(|l| &*l.title)
    };
    let name = super::plan::name(s, id).or_else(listed);
    name.or_else(|| mine.orders.get(id).map(String::as_str)).map(String::from)
}

/// "T12" for an agent, "W3" for an order.
fn is_id(id: &str, letter: char) -> bool {
    id.strip_prefix(letter).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Opens the agent or the order that a link in words names. Whether it did.
pub fn follow(s: &mut App, to: &str, tx: &mut Tx) -> bool {
    let Some(bot) = s.open.clone() else {
        return false;
    };
    let place = if is_id(to, 'T') {
        Place::Agent(bot, to.into())
    } else if is_id(to, 'W') {
        Place::Order(bot, to.into())
    } else {
        return false;
    };
    super::go(s, place, tx);
    true
}

/// The panel at the chat's right, as wide as `width` says; nothing while it is closed.
pub fn beside(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let look = Look::of(s, cx);
    if !frame::open(s) {
        return None;
    }
    let body = match frame::tab(s) {
        Tab::Agents => match super::sessions::pane(s, cx, Tab::Agents) {
            Some(screen) => screen,
            None if simple::is(s) => {
                let width = frame::width(s, cx);
                simple::view(s, cx, look, width)
            }
            None if s.screens.panel.page.is_some() => page::view(s, cx, look),
            None => list::view(s, cx, look),
        },
        Tab::Shipping => super::pulls::tab(s, cx),
        Tab::Plan => super::plan::tab(s, cx),
        Tab::History => super::plan::history(s, cx),
        Tab::Artifacts => super::files::tab(s, cx),
        Tab::Pinned => pins::tab(s, cx, look),
        Tab::Phone => match super::sessions::pane(s, cx, Tab::Phone) {
            Some(screen) => screen,
            None => phone::tab(s, cx, look),
        },
    };
    Some(frame::view(s, cx, look, body))
}

/// What it takes from the chat, for the chat's own measure.
pub fn width(s: &App, cx: &mut Cx<App>) -> f32 {
    frame::width(s, cx)
}

/// The capsule that stands over the composer while the bot has agents in play, and the row's key that its card stands on.
pub use lanes::{BAND, pill};
