//! Beside the chat: agents and orders at work, and the tabs that others fill.

mod frame;
mod list;
mod look;
pub mod steps;
#[cfg(test)]
mod tests;
pub mod words;

use std::cell::Cell;

use link::calls::agents::{Ask, Heard, Lane};
use link::model::BotId;
use rune::{Cx, El, Tx};

use super::{Part, Place, Screen};
use crate::State as App;
use crate::commands::{Command, On};
use crate::wake::PANEL;
use look::Look;
pub use frame::door;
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
    /// What the hub said since the last look at the agents' lines.
    fresh: bool,
    /// When the next line may take its place.
    due: Option<f64>,
    /// The page that lies over the tab.
    page: Option<Never>,
    /// How wide the window is. The view knows, and the view can't change the state.
    window: Cell<f32>,
    /// It was asked for in a window that has no room for it.
    asked: Cell<bool>,
    /// How wide it was as its edge was taken hold of.
    grabbed: Option<f32>,
}

enum Never {}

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
}

impl Part for State {
    fn bot(s: &mut App) {
        s.screens.panel.page = None;
        s.screens.panel.agents.open.clear();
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
        let list = tab == Some(Tab::Agents);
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
        let mine = &mut s.screens.panel;
        if !std::mem::take(&mut mine.fresh) && mine.due.is_none_or(|due| now < due) {
            return false;
        }
        let mut agents = std::mem::take(&mut mine.agents);
        let (changed, due) = agents.settle(now, |lane| list::offline(s, lane));
        s.screens.panel.agents = agents;
        s.screens.panel.due = due;
        if let Some(due) = due {
            tx.wake_at_key(PANEL, due);
        }
        changed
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
        // The list of pinned messages isn't built yet.
        matches!(place, Place::Tab(_, tab) if *tab != Tab::Pinned)
    }

    fn go(s: &mut App, place: Place, _: &mut Tx) {
        if let Place::Tab(bot, tab) = place {
            s.open_chat(bot, None);
            frame::show(s, tab);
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
        Heard::NoAgents(..) => mine.agents.failed = true,
        // One that can't be read is as good as none: the agents are what the tab is for.
        Heard::Also(bot, Ok(items)) => {
            mine.agents.also.insert(bot, items);
        }
        _ => {}
    }
}

/// The panel at the chat's right, as wide as `width` says; nothing while it is closed.
pub fn beside(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let look = Look::of(s, cx);
    if !frame::open(s) {
        return None;
    }
    let body = match frame::Frame::of(s).tab {
        Tab::Agents => match super::sessions::pane(s, cx) {
            Some(screen) => screen,
            None => list::view(s, cx, look),
        },
        Tab::Shipping => super::pulls::tab(s, cx),
        Tab::Plan => super::plan::tab(s, cx),
        Tab::History => super::plan::history(s, cx),
        Tab::Artifacts => super::files::tab(s, cx),
        Tab::Pinned => super::missing(cx, "The list of pinned messages"),
    };
    Some(frame::view(s, cx, look, body))
}

/// What it takes from the chat, for the chat's own measure.
pub fn width(s: &App, cx: &mut Cx<App>) -> f32 {
    frame::width(s, cx)
}

/// The rows of work under way that stand over the composer; without them the chat counts the agents there.
pub fn lanes(_: &App, _: &mut Cx<App>) -> Option<El> {
    None
}
