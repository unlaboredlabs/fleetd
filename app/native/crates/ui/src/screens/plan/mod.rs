//! A bot's plan and its history: the to-dos, what its lead asked of other bots, and what happened.
//!
//! What was read of a bot stays while the window is open, so that a tab shows at once what it showed before.

use std::collections::HashMap;

use link::calls::plan::{Ask, Heard, Show};
use link::conn::CallError;
use link::model::BotId;
use rune::{Cx, El, Tx, col};

use super::Part;
use super::panel::Tab;
use crate::State as App;
use crate::kit::Toast;
use crate::screens::{Place, go, has};

mod asked;
mod parts;
#[cfg(test)]
mod tests;
mod todo;

use parts::Look;

#[derive(Default)]
pub struct State {
    bots: HashMap<BotId, Held>,
    /// Agents and orders by id, by their titles.
    names: HashMap<String, String>,
    /// The panel's tab on show.
    tab: Option<Tab>,
    /// What the link was last told is on show.
    told: Option<Show>,
    /// Counted up at each change of what a row is drawn from.
    version: u64,
}

/// What is known of one bot.
#[derive(Default)]
struct Held {
    todo: todo::Held,
}

/// Something read from the hub: what it was last, and why it couldn't be read since.
struct Read<T> {
    got: Option<T>,
    failed: Option<CallError>,
}

impl<T> Default for Read<T> {
    fn default() -> Self {
        Read {
            got: None,
            failed: None,
        }
    }
}

impl<T> Read<T> {
    fn hear(&mut self, got: Result<T, CallError>) {
        match got {
            Ok(got) => {
                self.got = Some(got);
                self.failed = None;
            }
            Err(why) => self.failed = Some(why),
        }
    }
}

impl State {
    /// Changes what is held of a bot. The rows are made anew at once, for a frame to find them.
    fn change<T>(&mut self, bot: &BotId, f: impl FnOnce(&mut Held) -> T) -> T {
        let held = self.bots.entry(bot.clone()).or_default();
        let out = f(held);
        held.todo.lay();
        self.version += 1;
        out
    }

    /// Whether the bot is known to have this decision.
    fn decision(&self, _: &BotId, _: &str) -> bool {
        false
    }
}

fn held(s: &App) -> Option<&Held> {
    s.screens.plan.bots.get(s.open.as_ref()?)
}

fn ask(s: &App, what: Ask) {
    s.send(what.into());
}

/// What has to be read for what is on show.
fn wanted(s: &App) -> Option<Show> {
    let tab = s.screens.plan.tab?;
    let has = |feature: &str| s.features.iter().any(|f| f == feature);
    Some(Show {
        bot: s.open.clone()?,
        asks: tab == Tab::Plan,
        decisions: false,
        history: None,
        letters: None,
        names: has("names"),
    })
}

impl Part for State {
    fn tab(s: &mut App, tab: Option<Tab>) {
        s.screens.plan.tab = tab;
    }

    fn tick(s: &mut App, _: f64, _: &mut Tx) -> bool {
        let now = wanted(s);
        if s.screens.plan.told != now {
            s.screens.plan.told.clone_from(&now);
            ask(s, Ask::Show(now));
        }
        false
    }
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let plan = &mut s.screens.plan;
    match heard {
        Heard::List(bot, got) => plan.change(&bot, |h| h.todo.list.hear(got)),
        Heard::Asks(bot, got) => plan.change(&bot, |h| h.todo.asks.hear(got)),
        Heard::Removed(bot, ids, got) => {
            let failed = got.as_ref().err().map(why);
            plan.change(&bot, |h| h.todo.removed(&ids, got));
            if let Some(why) = failed {
                let toast = Toast::new("Couldn’t remove it from the checklist", why);
                s.toast = Some(toast.bad());
            }
        }
        Heard::Names(names) => {
            plan.names.extend(names);
            plan.version += 1;
        }
        _ => {}
    }
}

/// What went wrong, and what helps.
fn why(e: &CallError) -> String {
    match &e.fix {
        Some(fix) => format!("{} {fix}", e.message),
        None => e.message.clone(),
    }
}

/// Words with the names of what they name, where a chip can't stand: a label, a cut line.
fn plain(s: &App, words: &str) -> String {
    let names = &s.screens.plan.names;
    link::calls::plan::refs::named(words, |id| names.get(id).cloned())
}

/// For the panel's tabs: how many to-dos are open, and how much happened since the person last looked. 0 shows none.
pub fn counts(s: &App) -> (usize, usize) {
    let open = held(s).map_or(0, |h| h.todo.open());
    (open, 0)
}

/// A pull request by its address: here when this app shows it, else in the browser.
fn pull(s: &mut App, bot: &BotId, url: &str, tx: &mut Tx) {
    let place = link::calls::plan::feed::pull_of(url)
        .filter(|(repo, _)| repo.split('/').count() == 2)
        .map(|(repo, number)| Place::Pull(bot.clone(), repo, number));
    match place {
        Some(place) if has(&place) => go(s, place, tx),
        _ => {
            let _ = tx.open_url(url);
        }
    }
}

/// Opens the bot's decisions at one.
fn show_decision(_: &mut App, _: &BotId, _: &str, _: &mut Tx) {}

/// Nothing to show of a bot that isn't there any more.
fn gone(s: &App, look: &Look) -> Option<El> {
    let there = s.bots.iter().any(|b| Some(&b.id) == s.open.as_ref());
    (s.known && !there).then(|| parts::empty(look, "This bot was removed", ""))
}

fn page() -> El {
    col().w_full().h_full()
}

/// The panel's Plan tab.
pub fn tab(s: &App, cx: &mut Cx<App>) -> El {
    let look = Look::of(s, cx);
    page().child(gone(s, &look).unwrap_or_else(|| todo::view(s, cx, look)))
}

/// The panel's History tab.
pub fn history(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "History")
}
