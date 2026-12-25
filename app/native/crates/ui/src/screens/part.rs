//! What every folder of screens can take part in, each through its own `impl Part for State`. All of it does nothing
//! until that folder says otherwise, so a new part changes no file but its own.

use std::rc::Rc;

use link::model::BotId;
use rune::{Cx, El, Tx};

use super::Screen;
use super::palette::Group;
use super::panel::Tab;
use super::settings::Page;
use crate::State;
use crate::commands::{Command, On};

/// Somewhere a link, a card, a notification or the palette leads. `screens::go` opens it.
#[derive(Clone, Debug, PartialEq)]
pub enum Place {
    /// An agent of a bot, by its id.
    Agent(BotId, String),
    Order(BotId, String),
    /// A pull request: the repository, `owner/name`, and its number.
    Pull(BotId, String, u64),
    /// By its name; its newest version when none is given.
    Artifact(BotId, String, Option<u64>),
    /// A tab of the panel beside a bot's chat.
    Tab(BotId, Tab),
    /// A live screen or its recording, by the session's id.
    Live(BotId, String),
    /// Every live screen.
    Screens,
    Factory,
    /// All work, or one order's.
    Time(Option<(BotId, String)>),
    Settings(Page),
    Connections,
    NewBot,
}

impl Place {
    /// As a sentence begins with it.
    pub(super) fn name(&self) -> &'static str {
        match self {
            Place::Agent(..) => "An agent's page",
            Place::Order(..) => "An order's page",
            Place::Pull(..) => "A pull request's page",
            Place::Artifact(..) => "A report",
            Place::Tab(..) => "The panel",
            Place::Live(..) => "A live screen",
            Place::Screens => "The page of live screens",
            Place::Factory => "Factory",
            Place::Time(_) => "Agent time",
            Place::Settings(_) => "Settings",
            Place::Connections => "Connections",
            Place::NewBot => "A new bot",
        }
    }
}

/// What a row or a button does.
pub type Act = Rc<dyn Fn(&mut State, &mut Tx)>;

/// A row the palette lists while its part offers it.
pub struct Offer {
    /// Kept with how often it ran: the same after a restart.
    pub id: String,
    pub title: String,
    /// Its second line; empty for none.
    pub detail: String,
    /// The heading it stands under.
    pub group: Group,
    /// Other words that find it.
    pub also: &'static [&'static str],
    pub run: Act,
}

pub trait Part: Default {
    /// Whether another workspace begins it anew. One that keeps what isn't a workspace's says no.
    const PER_WORKSPACE: bool = true;

    /// Its screen came on show, or the workspace under it changed.
    fn shown(_: &mut State) {}
    /// Its screen went.
    fn left(_: &mut State) {}
    /// Another bot's chat opened: `s.open`.
    fn bot(_: &mut State) {}
    /// A tab of the panel came on show; `None` once the panel is closed.
    fn tab(_: &mut State, _: Option<Tab>) {}
    /// Whether what it has open in this tab of the panel is read at a page's width, not a list's.
    fn wide(_: &State, _: Tab) -> bool {
        false
    }
    /// Escape in this tab of the panel: closes the innermost it has open there. False when only its list is on show.
    fn back(_: &mut State, _: Tab, _: &mut Tx) -> bool {
        false
    }
    /// Runs before each frame and at each wake it asked for (`wake.rs`, a key each). True draws again. An idle window
    /// must sleep: ask for a wake only while something on show has to move.
    fn tick(_: &mut State, _now: f64, _: &mut Tx) -> bool {
        false
    }
    /// What it has over the whole window: a sheet, a dialog.
    fn layer(_: &State, _: &mut Cx<State>) -> Option<El> {
        None
    }
    /// The window came to the front, or went from it. Only the window's root hears this from Rune: a handler of an
    /// element's own stays silent.
    fn front(_: &mut State, _on: bool, _: &mut Tx) {}
    /// The commands it runs, and whether they do something now.
    fn on(_: &State, _: Command) -> On {
        On::Hidden
    }
    fn run(_: &mut State, _: Command, _: &mut Tx) {}
    /// The places it opens.
    fn takes(_: &Place) -> bool {
        false
    }
    fn go(_: &mut State, _: Place, _: &mut Tx) {}
    fn offers(_: &State) -> Vec<Offer> {
        Vec::new()
    }
}

impl State {
    /// Shows a screen: Settings, which stands over all of them, is done with then.
    pub fn turn(&mut self, to: Screen) {
        super::settings::close(self);
        let from = std::mem::replace(&mut self.screen, to);
        if from != to {
            super::left(self, from);
            super::came(self, to);
            self.screens.chat.hail |= to == Screen::Chat;
        }
    }
}

/// Opens a place, or says that this app can't yet.
pub fn go(s: &mut State, to: Place, tx: &mut Tx) {
    if super::has(&to) {
        return super::open(s, to, tx);
    }
    let says = format!("{} isn't in this app yet", to.name());
    s.toast = Some(crate::kit::Toast::new(says, "Open it in fleetd."));
}
