//! A bot's plan and its history: the to-dos, what its lead asked of other bots, and what happened.
//!
//! What was read of a bot stays while the window is open, so that a tab shows at once what it showed before.

use std::collections::{HashMap, HashSet};

use link::calls::plan::feed::{Kind, types};
use link::calls::plan::{Ask, Heard, History, Letter, Show};
use link::conn::CallError;
use link::model::{BotId, File};
use rune::{Cx, El, Tx, col};

use super::Part;
use super::panel::Tab;
use crate::State as App;
use crate::kit::Toast;
use crate::screens::{Place, go, has};

mod asked;
mod decided;
mod feed;
mod letters;
mod pages;
mod parts;
#[cfg(test)]
mod tests;
mod todo;

use parts::Look;

/// Shows what the open bot's lead and the person decided, in the History tab.
pub fn decisions(s: &mut App) {
    s.screens.plan.settled = true;
}

/// Shows only what agents wrote to each other in the open bot's history.
pub fn messages(s: &mut App) {
    s.screens.plan.settled = false;
    feed::pick(s, Some(Kind::Messages));
}

/// Shows what happened in the open bot, in the History tab.
pub fn activity(s: &mut App) {
    s.screens.plan.settled = false;
}

#[derive(Default)]
pub struct State {
    bots: HashMap<BotId, Held>,
    /// Agents and orders by id, by their titles.
    names: HashMap<String, String>,
    /// The decisions and files each bot is known to have, by id; a file by what it is.
    owned: HashMap<BotId, HashMap<String, Option<File>>>,
    /// The panel's tab on show.
    tab: Option<Tab>,
    /// Whether the History tab shows the decisions.
    settled: bool,
    /// The messages between agents whose card shows all its words.
    cards: HashSet<String>,
    /// What the link was last told is on show.
    told: Option<Show>,
    /// Counted up at each change of what a row is drawn from.
    version: u64,
}

/// What is known of one bot.
#[derive(Default)]
struct Held {
    todo: todo::Held,
    feed: feed::Held,
    decided: decided::Held,
    letters: letters::Held,
    /// What happened since this app started, by the number of the event.
    news: Vec<u64>,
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
    fn held<T>(&mut self, bot: &BotId, f: impl FnOnce(&mut Held) -> T) -> T {
        self.version += 1;
        f(self.bots.entry(bot.clone()).or_default())
    }

    /// Changes what is held of a bot's plan. The rows are made anew at once, for a frame to find them; so it is with
    /// the three below, each its own list's.
    fn change<T>(&mut self, bot: &BotId, f: impl FnOnce(&mut Held) -> T) -> T {
        self.held(bot, |h| {
            let out = f(h);
            h.todo.lay();
            out
        })
    }

    fn feed<T>(&mut self, bot: &BotId, f: impl FnOnce(&mut feed::Held) -> T) -> T {
        self.held(bot, |h| {
            let out = f(&mut h.feed);
            h.feed.lay();
            out
        })
    }

    fn decided<T>(&mut self, bot: &BotId, f: impl FnOnce(&mut decided::Held) -> T) -> T {
        self.held(bot, |h| {
            let out = f(&mut h.decided);
            h.decided.lay();
            out
        })
    }

    fn letters<T>(&mut self, bot: &BotId, f: impl FnOnce(&mut letters::Held) -> T) -> T {
        self.held(bot, |h| {
            let out = f(&mut h.letters);
            h.letters.lay();
            out
        })
    }

    /// Whether the bot is known to have this decision.
    fn decision(&self, bot: &BotId, id: &str) -> bool {
        self.bots.get(bot).is_some_and(|h| h.decided.has(id))
    }
}

/// The last event the person saw of a bot, over restarts, in this workspace.
fn seen_name(s: &App, bot: &BotId) -> String {
    format!("seen.{}/{}/{}", s.workspace, bot.machine, bot.project)
}

fn seen(s: &App, bot: &BotId) -> Option<u64> {
    s.shell.kept(&seen_name(s, bot))?.parse().ok()
}

fn held(s: &App) -> Option<&Held> {
    s.screens.plan.bots.get(s.open.as_ref()?)
}

fn ask(s: &App, what: Ask) {
    s.send(what.into());
}

fn can(s: &App, feature: &str) -> bool {
    s.features.iter().any(|f| f == feature)
}

/// Whether this hub keeps what agents write each other.
pub fn has_letters(s: &App) -> bool {
    can(s, "agent_messages")
}

/// What has to be read for what is on show.
fn wanted(s: &App) -> Option<Show> {
    let tab = s.screens.plan.tab?;
    let past = tab == Tab::History;
    let none = Held::default();
    let held = held(s).unwrap_or(&none);
    let only = held.feed.only;
    let dms = only == Some(Kind::Messages);
    // An agent's own page has what it wrote and got among its steps.
    let one = super::panel::agent(s).filter(|_| tab == Tab::Agents && has_letters(s));
    let one = one.map(|id| Some(id.to_string()));
    Some(Show {
        bot: s.open.clone()?,
        asks: tab == Tab::Plan,
        // Also for a decision the plan names: only one that is known opens.
        decisions: past || held.todo.decides,
        history: (past && !dms).then(|| History {
            only,
            types: types(only, &s.features).collect(),
        }),
        letters: (past && dms).then(|| held.letters.of.clone()).or(one),
        names: can(s, "names"),
    })
}

impl Part for State {
    fn bot(s: &mut App) {
        // Its rows have the keys of the last one's.
        s.screens.plan.version += 1;
    }

    fn tab(s: &mut App, tab: Option<Tab>) {
        let plan = &mut s.screens.plan;
        // Not as History comes: what opened it may have asked for the decisions.
        if tab != Some(Tab::History) {
            plan.settled = false;
        }
        plan.tab = tab;
    }

    /// From a decision being changed to the decisions, from there to what happened.
    fn back(s: &mut App, tab: Tab, tx: &mut Tx) -> bool {
        let here = tab == Tab::History && s.screens.plan.settled;
        if here {
            decided::escape(s, tx);
        }
        here
    }

    fn tick(s: &mut App, _: f64, tx: &mut Tx) -> bool {
        let now = wanted(s);
        if s.screens.plan.told != now {
            let of = |show: &Option<Show>| show.as_ref().map(|s| (s.bot.clone(), s.history.is_some()));
            let came = of(&now).filter(|(_, past)| *past);
            if let Some((bot, _)) = came.filter(|c| of(&s.screens.plan.told).as_ref() != Some(c)) {
                let since = seen(s, &bot);
                s.screens.plan.feed(&bot, |h| h.since = since);
            }
            s.screens.plan.told.clone_from(&now);
            ask(s, Ask::Show(now));
        }
        look(s, tx)
    }
}

/// What being on show does: the newest event counts as seen, and what was asked for is brought in sight.
fn look(s: &mut App, tx: &mut Tx) -> bool {
    let Some(bot) = s.open.clone().filter(|_| s.screens.plan.tab == Some(Tab::History)) else {
        return false;
    };
    let Some(held) = s.screens.plan.bots.get(&bot) else {
        return false;
    };
    if s.screens.plan.settled {
        if held.decided.arriving()
            && let Some(row) = s.screens.plan.decided(&bot, decided::Held::arrive)
        {
            tx.scroll_center(row);
            return true;
        }
        return false;
    }
    if let Some(top) = held.feed.top().filter(|top| seen(s, &bot).is_none_or(|seen| seen < *top)) {
        let name = seen_name(s, &bot);
        s.shell.keep(&name, top.to_string());
    }
    letters::arrive(s, &bot, tx)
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
        Heard::Owned(bot, all) => {
            plan.owned.entry(bot).or_default().extend(all);
            plan.version += 1;
        }
        Heard::Decisions(bot, got) => plan.decided(&bot, |h| h.hear(got)),
        Heard::History { bot, only, before, got, last } => {
            let got = got.map(|(lines, more)| (lines, more, last));
            plan.feed(&bot, |h| h.hear(only, before, got));
        }
        Heard::Line(bot, line) => {
            plan.held(&bot, |h| h.news.push(line.seq));
            plan.feed(&bot, |h| h.came(*line));
        }
        Heard::News(bot, seqs) => plan.held(&bot, |h| h.news = seqs),
        Heard::Letters { bot, of, before, got } => {
            plan.letters(&bot, |h| h.hear(of, before.as_deref(), got));
        }
        Heard::Changes(bot, changes) => plan.feed(&bot, |h| h.remembers(changes)),
        Heard::Overturned(id, got) => {
            let bots: Vec<_> = plan.bots.keys().cloned().collect();
            for bot in bots {
                plan.decided(&bot, |h| h.overturned(&id, &got));
            }
        }
        Heard::Undone(undo, item, got) => feed::undone(s, &undo, item, got),
        Heard::Unseen(look) => super::chat::waiting::unseen(s, &look),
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

/// What the workspace calls an agent or an order, once it said so.
pub fn name<'a>(s: &'a App, id: &str) -> Option<&'a str> {
    s.screens.plan.names.get(id).map(String::as_str)
}

/// Asks what the agents and orders in `ids` are called, each once.
pub fn names(s: &App, ids: Vec<String>) {
    ask(s, Ask::Name(ids));
}

/// Asks whether the open bot has these decisions and files, but for those it is known to have.
pub fn own(s: &App, mut ids: Vec<String>) {
    let Some(bot) = &s.open else {
        return;
    };
    if let Some(known) = s.screens.plan.owned.get(bot) {
        ids.retain(|id| !known.contains_key(id));
    }
    if !ids.is_empty() {
        ask(s, Ask::Own(bot.clone(), ids));
    }
}

/// The open bot's file of this id, once the workspace said that it has one.
pub fn file<'a>(s: &'a App, id: &str) -> Option<&'a File> {
    s.screens.plan.owned.get(s.open.as_ref()?)?.get(id)?.as_ref()
}

/// What the open bot calls a decision or a file of its own; a decision has no other name than its id.
pub fn owned<'a>(s: &'a App, id: &str) -> Option<&'a str> {
    let (id, file) = s.screens.plan.owned.get(s.open.as_ref()?)?.get_key_value(id)?;
    Some(file.as_ref().map_or(id, |f| &f.name))
}

/// Another number at each change of a name or a message between agents.
pub fn version(s: &App) -> u64 {
    s.screens.plan.version
}

/// What one agent of the open bot wrote to others and got from them, the newest first.
pub fn letters_of<'a>(s: &'a App, agent: &str) -> &'a [Letter] {
    held(s).map_or(&[], |h| h.letters.with(agent))
}

/// One message between agents as a card in a transcript: from the side of `me`, the agent whose page it is on. A row is
/// drawn without a `Cx`, so what it needs of one comes with it.
pub fn letter(s: &App, of: &super::panel::Look, m: &Letter, me: &str) -> El {
    let look = Look { t: of.t, still: of.still, now: of.now, h24: of.h24 };
    letters::card(s, &look, m, me)
}

/// For the panel's tabs: how many to-dos are open, and how much happened since the person last looked. 0 shows none.
pub fn counts(s: &App) -> (usize, usize) {
    let Some((held, bot)) = held(s).zip(s.open.as_ref()) else {
        return (0, 0);
    };
    // Before the first look all of it is old.
    let seen = seen(s, bot).filter(|_| !held.news.is_empty());
    let new = seen.map_or(0, |seen| held.news.iter().filter(|n| **n > seen).count());
    (held.todo.open(), new)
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
pub fn show_decision(s: &mut App, bot: &BotId, id: &str, tx: &mut Tx) {
    go(s, Place::Tab(bot.clone(), Tab::History), tx);
    decided::open(s, bot, Some(id), tx);
}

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
pub fn history(s: &App, cx: &mut Cx<App>) -> El {
    let look = Look::of(s, cx);
    if let Some(gone) = gone(s, &look) {
        return page().child(gone);
    }
    if s.screens.plan.settled {
        return page().child(decided::view(s, cx, look));
    }
    let dms = held(s).is_some_and(|h| h.feed.only == Some(Kind::Messages));
    page()
        .child(feed::head(s, cx, &look))
        .children(parts::stale(s, cx, &look))
        .child(match dms {
            true => letters::view(s, cx, look),
            false => feed::view(s, cx, look),
        })
}

/// What a picture of the History tab shows (`examples/scenes`).
#[doc(hidden)]
#[derive(Clone, Copy, PartialEq)]
pub enum On {
    /// Its runs and changes open.
    Open,
    /// The messages between agents, the first of them open.
    Letters,
    /// The decisions, the first of them open, or being changed.
    Decisions,
    Form,
}

#[doc(hidden)]
pub fn show(s: &mut App, on: On) {
    let Some(bot) = s.open.clone() else {
        return;
    };
    match on {
        On::Open => s.screens.plan.feed(&bot, feed::Held::open_all),
        On::Letters => {
            feed::pick(s, Some(Kind::Messages));
            s.screens.plan.letters(&bot, letters::Held::open_first);
        }
        On::Decisions | On::Form => {
            s.screens.plan.settled = true;
            s.screens.plan.decided(&bot, |h| h.open_first(on == On::Form));
        }
    }
}
