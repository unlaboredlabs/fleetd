//! Pull requests, their reviews and the merge train.

mod band;
mod changes;
mod council;
mod diff;
mod list;
mod model;
mod one;
mod reviewers;
#[cfg(test)]
mod tests;
pub(crate) mod words;

use std::collections::HashMap;

use link::calls::pulls::{Act, Agent, Answer, Ask, Change, Heard, List, One, Pull, Read, Row};
use link::model::BotId;
use rune::{Cx, El, Tx};

use self::changes::Changes;
#[allow(unused_imports)] // the diffs of a chat take them next
pub(crate) use self::diff::{code_line, hunk_line};
pub use self::diff::{diff, want_diff};
use self::diff::Of;
use self::model::{Item, Moving, same};
use super::panel::Tab;
use super::{Part, Place};
use crate::State as App;
use crate::screens::chat::markdown::{self, Block};
use crate::theme::{self, Theme};

/// How things look and what the time is, for whatever a view draws.
#[derive(Clone, Copy)]
struct Look {
    t: &'static Theme,
    now: i64,
    h24: bool,
    still: bool,
}

/// One of them, as somebody names it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Name {
    Known(Pull),
    /// By its number alone, as a line of a chat does: the list says whose it is.
    Number(u32),
}

/// What a bot's tab is at.
#[derive(Default)]
struct Route {
    open: Option<Name>,
    /// Its changes rather than the page: the next one opens there too.
    changes: bool,
}

/// What was read of a bot's pull requests, and the list made from it.
#[derive(Default)]
struct Held {
    route: Route,
    read: bool,
    /// Why the last read failed.
    failed: Option<String>,
    host_error: Option<String>,
    /// The first page's as it was last, then the older ones that were asked for.
    first: Vec<Row>,
    older: Vec<Row>,
    /// Where the older ones go on: the first page's word until one was read.
    next: Option<String>,
    paged: bool,
    loading: bool,
    more_failed: Option<String>,
    changes: Option<Vec<Change>>,
    train_failed: bool,
    /// The merged and closed ones are unfolded.
    rest: bool,

    rows: Vec<Row>,
    cards: Vec<Moving>,
    items: Vec<Item>,
    /// Grows with whatever a row shows.
    version: u64,
}

impl Held {
    fn heard(&mut self, answer: Answer<List>) {
        self.read = true;
        match answer {
            Err(why) => self.failed = Some(why),
            Ok(list) => {
                self.failed = None;
                self.host_error = list.host_error;
                self.first = list.rows;
                if !self.paged {
                    self.next = list.next;
                }
                self.make();
            }
        }
    }

    fn heard_more(&mut self, answer: Answer<List>) {
        self.loading = false;
        self.paged = true;
        match answer {
            Err(why) => self.more_failed = Some(why),
            Ok(list) => {
                self.more_failed = None;
                self.next = list.next;
                self.older.extend(list.rows);
                self.make();
            }
        }
    }

    /// The list anew. One that moved from page to page counts once, as the first page has it.
    fn make(&mut self) {
        let mut met = std::collections::HashSet::new();
        let all = self.first.iter().chain(&self.older);
        let rows = all.filter(|r| met.insert(same(&r.repo, r.number)));
        self.rows = rows.cloned().collect();
        self.cards = model::moving(self.changes.as_deref().unwrap_or_default(), &self.rows);
        self.fold();
    }

    fn fold(&mut self) {
        let more = self.next.is_some();
        self.items = model::items(&self.rows, &self.cards, self.rest, more);
        self.version += 1;
    }

    fn row(&self, pull: &Pull) -> Option<&Row> {
        let of = same(&pull.repo, pull.number);
        self.rows.iter().find(|r| same(&r.repo, r.number) == of)
    }

    /// Which one a name means; none while the list can't say, or has none of that number.
    fn named(&self, name: &Name) -> Option<Pull> {
        match name {
            Name::Known(pull) => Some(pull.clone()),
            Name::Number(n) => self.rows.iter().find(|r| r.number == *n).map(Row::pull),
        }
    }
}

/// What was read of one.
#[derive(Default)]
struct Kept {
    one: Option<Box<One>>,
    failed: Option<String>,
    agents: Vec<Agent>,
    /// Its description and each review's words, as they are set.
    body: Vec<Block>,
    reviews: Vec<Vec<Block>>,
    /// Unfolded: all checks, its notes, all its steps.
    checks: bool,
    notes: bool,
    steps: bool,
    chosen: Option<Chosen>,
    changes: Changes,
    /// Files that a page elsewhere shows by themselves.
    alone: Vec<Changes>,
}

/// What a person said to a review that stopped.
struct Chosen {
    choice: String,
    revision: Option<String>,
    done: bool,
    problem: Option<String>,
}

impl Kept {
    fn has_changes(&self) -> bool {
        !self.changes.files.is_empty() || !self.alone.is_empty()
    }

    fn read(&mut self, one: Box<One>) {
        let old = self.one.as_deref();
        if old.is_none_or(|o| o.body != one.body) {
            self.body = markdown::read(&one.body);
        }
        if old.is_none_or(|o| o.reviews != one.reviews) {
            let read = |r: &link::calls::pulls::Review| markdown::read(&r.text);
            self.reviews = one.reviews.iter().map(read).collect();
        }
        (self.one, self.failed) = (Some(one), None);
    }
}

/// Reads kept before the longest unused goes: a diff can be megabytes.
const KEEP: usize = CARDS + 16;
/// Cards of a chat that are kept as they are now: more than are in view at once.
const CARDS: usize = 32;
/// Of so many of them the changes are kept too.
const KEEP_CHANGES: usize = 4;

#[derive(Default)]
pub struct State {
    /// The panel's tab on show.
    on: Option<Tab>,
    bots: HashMap<BotId, Held>,
    /// The latest used last.
    kept: Vec<(Pull, Kept)>,
    /// What the link was last told is on show.
    watched: Option<BotId>,
    opened: (Option<(BotId, Pull)>, bool),
    /// Marked urgent or put back, and not answered yet.
    acting: Vec<Pull>,
    amend: Option<reviewers::Amend>,
    /// Shown as cards in the open chat, the newest last.
    cards: Vec<Pull>,
    /// Changes stand side by side, for as long as the app runs: each opens the way the last was read.
    side: bool,
    /// The file last gone to from the list of files.
    file: Option<(Pull, usize)>,
    band: band::Band,
}

impl State {
    fn kept(&self, pull: &Pull) -> Option<&Kept> {
        self.kept.iter().find(|k| k.0 == *pull).map(|k| &k.1)
    }

    fn keep(&mut self, pull: &Pull) -> &mut Kept {
        let one = match self.kept.iter().position(|k| k.0 == *pull) {
            Some(i) => self.kept.remove(i),
            None => (pull.clone(), Kept::default()),
        };
        let open = self.opened.0.as_ref().map(|o| &o.1);
        if self.kept.len() >= KEEP {
            let shown = |p: &Pull| Some(p) == open || self.cards.contains(p);
            let old = self.kept.iter().position(|k| !shown(&k.0));
            self.kept.remove(old.unwrap_or(0));
        }
        // Newest first, after the one that is asked for.
        let changes = self.kept.iter_mut().rev().filter(|(p, k)| Some(p) != open && k.has_changes());
        for (_, kept) in changes.skip(KEEP_CHANGES - 1) {
            (kept.changes, kept.alone) = Default::default();
        }
        self.kept.push(one);
        &mut self.kept.last_mut().expect("just put").1
    }
}

/// How many wait to be merged, for the tab's count.
pub fn count(s: &App) -> Option<usize> {
    let held = s.screens.pulls.bots.get(s.open.as_ref()?)?;
    held.read
        .then(|| held.rows.iter().filter(|r| words::open(r)).count())
}

impl Part for State {
    fn bot(s: &mut App) {
        if !std::mem::take(&mut s.screens.pulls.cards).is_empty() {
            s.send(Ask::Cards(Vec::new()).into());
        }
        sync(s);
    }

    fn tab(s: &mut App, tab: Option<Tab>) {
        let came = tab == Some(Tab::Shipping) && s.screens.pulls.on != tab;
        s.screens.pulls.on = tab;
        sync(s);
        // What was read behind another tab is all there, but for the checks.
        if let Some(bot) = s.open.clone().filter(|_| came) {
            lone(s, &bot);
        }
    }

    fn wide(s: &App, tab: Tab) -> bool {
        let p = &s.screens.pulls;
        tab == Tab::Shipping && p.opened.0.is_some() && p.opened.1
    }

    /// From its changes to the pull request, from there to the list.
    fn back(s: &mut App, tab: Tab, tx: &mut Tx) -> bool {
        let side = s.screens.pulls.side;
        let held = here(s).filter(|h| tab == Tab::Shipping && h.route.open.is_some());
        let Some(held) = held else {
            return false;
        };
        if held.route.changes {
            changes(s, false, side);
            tx.instant();
        } else {
            open(s, None, tx);
        }
        true
    }

    fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
        s.screens.pulls.band.tick(now, tx);
        false
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        reviewers::layer(s, cx)
    }

    fn takes(place: &Place) -> bool {
        matches!(place, Place::Pull(..))
    }

    fn go(s: &mut App, place: Place, tx: &mut Tx) {
        let Place::Pull(bot, repo, number) = place else {
            return;
        };
        let Ok(number) = u32::try_from(number) else {
            return;
        };
        let name = if repo.is_empty() {
            Name::Number(number)
        } else {
            Name::Known(Pull { repo, number })
        };
        let held = s.screens.pulls.bots.entry(bot.clone()).or_default();
        held.route.open = Some(name);
        super::go(s, Place::Tab(bot, Tab::Shipping), tx);
        sync(s);
    }
}

/// Tells the link what is on show, once it is something else.
fn sync(s: &mut App) {
    let bot = s.open.clone().filter(|_| s.screens.pulls.on.is_some());
    let p = &mut s.screens.pulls;
    let held = bot.as_ref().and_then(|b| p.bots.get(b));
    let open = held
        .filter(|_| p.on == Some(Tab::Shipping))
        .and_then(|h| h.named(h.route.open.as_ref()?))
        .zip(bot.clone())
        .map(|(pull, bot)| (bot, pull));
    let open = (open, held.is_some_and(|h| h.route.changes));
    let watch = (bot != p.watched).then(|| bot.clone());
    let show = (open != p.opened).then(|| open.clone());
    (p.watched, p.opened) = (bot, open);
    let shown = p.opened.0.as_ref().map(|o| o.1.clone());
    let side = p.side;
    if let Some((_, kept)) = p.kept.iter_mut().find(|k| Some(&k.0) == shown.as_ref())
        && kept.changes.side != side
    {
        kept.changes.lay(side);
    }
    if let Some(bot) = watch {
        s.send(Ask::Watch(bot).into());
    }
    if let Some((open, changes)) = show {
        s.send(Ask::Open(open, changes).into());
    }
}

/// The bot whose pull requests are on show, and what is held of them.
fn here(s: &mut App) -> Option<&mut Held> {
    let bot = s.open.clone()?;
    Some(s.screens.pulls.bots.entry(bot).or_default())
}

fn open(s: &mut App, pull: Option<Pull>, tx: &mut Tx) {
    let Some(held) = here(s) else { return };
    held.route.open = pull.map(Name::Known);
    sync(s);
    tx.instant();
}

/// Its changes rather than its page, and those side by side or in one column.
pub fn changes(s: &mut App, on: bool, side: bool) {
    s.screens.pulls.side = side;
    if let Some(held) = here(s) {
        held.route.changes = on;
    }
    sync(s);
}

/// What was read last of a pull request, or why it couldn't be; none before its first answer.
#[allow(dead_code)] // the cards of a chat take these two next
pub(crate) fn known<'a>(s: &'a App, repo: &str, number: u32) -> Option<Result<&'a One, &'a str>> {
    let mut all = s.screens.pulls.kept.iter();
    let kept = &all.find(|k| k.0.number == number && k.0.repo == repo)?.1;
    let failed = || kept.failed.as_deref().map(Err);
    kept.one.as_deref().map(Ok).or_else(failed)
}

/// Shows as a card in the open chat: read now, and again when it moved, until another chat opens.
#[allow(dead_code)]
pub(crate) fn want(s: &mut App, repo: &str, number: u32) {
    let pull = Pull {
        repo: repo.into(),
        number,
    };
    let cards = &mut s.screens.pulls.cards;
    if cards.contains(&pull) {
        return;
    }
    if cards.len() == CARDS {
        cards.remove(0);
    }
    cards.push(pull);
    let all = cards.clone();
    s.send(Ask::Cards(all).into());
}

/// Changes what is kept of the one on show.
fn with_open(s: &mut App, set: impl FnOnce(&mut Kept)) {
    let p = &mut s.screens.pulls;
    if let Some((_, pull)) = p.opened.0.clone() {
        set(p.keep(&pull));
    }
}

/// The host takes most of a second to answer: one that is rested on is asked for before it is opened.
fn ahead(s: &App, pull: &Pull) {
    let live = matches!(s.conn, link::model::Conn::Live { .. });
    let have = s.screens.pulls.kept(pull).is_some_and(|k| k.one.is_some());
    if live && !have {
        s.send(Ask::Read(Read::One(pull.clone())).into());
    }
}

fn retry(s: &mut App, _: &mut Tx) {
    let Some(bot) = s.open.clone() else { return };
    s.send(Ask::Read(Read::List(bot.clone(), None)).into());
    s.send(Ask::Read(Read::Train(bot)).into());
}

fn more(s: &mut App, _: &mut Tx) {
    let Some(bot) = s.open.clone() else { return };
    let Some(held) = here(s) else { return };
    if held.loading {
        return;
    }
    let Some(next) = held.next.clone() else {
        return;
    };
    held.loading = true;
    held.more_failed = None;
    held.version += 1;
    s.send(Ask::Read(Read::List(bot, Some(next))).into());
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let p = &mut s.screens.pulls;
    match heard {
        Heard::List(bot, next, answer) => {
            let held = p.bots.entry(bot.clone()).or_default();
            if next.is_some() {
                held.heard_more(answer);
            } else {
                held.heard(answer);
                lone(s, &bot);
            }
            // A number that waited for the list knows its repo now.
            sync(s);
        }
        Heard::Train(bot, answer) => {
            let held = p.bots.entry(bot.clone()).or_default();
            held.train_failed = answer.is_err();
            if let Ok(changes) = answer {
                held.changes = Some(changes);
                held.make();
                lone(s, &bot);
            }
        }
        Heard::One(pull, answer) => {
            if let Some(a) = p.amend.as_mut().filter(|a| a.pull == pull) {
                (a.reading, a.failed) = (false, answer.is_err());
            }
            let kept = p.keep(&pull);
            match answer {
                Ok(one) => kept.read(one),
                Err(why) => kept.failed = Some(why),
            }
            // Its checks stand in a card of the list.
            p.bots.values_mut().for_each(|h| h.version += 1);
            // Its changes come before they are asked for; turned to them, the link reads them itself.
            let kept = p.kept(&pull);
            let new = kept.is_some_and(|k| k.one.is_some() && !k.changes.read);
            let page = matches!(&p.opened, (Some(o), false) if o.1 == pull);
            if new && page {
                s.send(Ask::Read(Read::Files(pull, 0)).into());
            }
        }
        Heard::Agents(pull, answer) => {
            if let Ok(all) = answer {
                p.keep(&pull).agents = all;
            }
        }
        Heard::Files(pull, from, answer) => {
            let side = p.side;
            let c = &mut p.keep(&pull).changes;
            c.side = side;
            c.files(from, answer);
            let more = if c.behind() { c.want_files() } else { None };
            let of = Of::all(pull);
            of.send(s, more);
            of.ask(s);
        }
        Heard::Diff(pull, path, from, answer) => {
            let kept = p.keep(&pull);
            kept.changes.lines(&path, from, &answer);
            for c in &mut kept.alone {
                c.lines(&path, from, &answer);
            }
        }
        Heard::Did(pull, act, answer) => did(s, &pull, act, answer),
    }
}

/// What the hub said to something a person did here.
fn did(s: &mut App, pull: &Pull, act: Act, answer: Answer<()>) {
    let (n, p) = (pull.number, &mut s.screens.pulls);
    let (title, more) = match (act, answer) {
        (Act::Urgent(on), answer) => {
            p.acting.retain(|a| a != pull);
            let Err(why) = answer else { return };
            let title = if on {
                format!("Couldn’t mark #{n} urgent")
            } else {
                format!("Couldn’t remove #{n}’s priority")
            };
            (title, why)
        }
        (Act::Choose { revision, .. }, answer) => {
            let chosen = p.keep(pull).chosen.as_mut();
            if let Some(c) = chosen.filter(|c| c.revision == revision) {
                (c.done, c.problem) = (answer.is_ok(), answer.err());
            }
            return;
        }
        (Act::Reviewers { .. }, answer) => {
            p.amend = None;
            match answer {
                Ok(()) => (
                    format!("Reviewers changed for #{n}"),
                    "A fresh review is required.".into(),
                ),
                Err(why) => (format!("Couldn’t confirm the change for #{n}"), why),
            }
        }
    };
    s.toast = Some(crate::kit::Toast::new(title, more));
}

/// A pull request the train takes by itself shows its checks in the card: they are read with the list.
fn lone(s: &App, bot: &BotId) {
    let p = &s.screens.pulls;
    if p.watched.as_ref() != Some(bot) || p.on != Some(Tab::Shipping) {
        return;
    }
    let cards = p.bots.get(bot).map_or(&[][..], |h| &h.cards);
    for card in cards.iter().filter(|c| c.members.len() == 1) {
        s.send(Ask::Read(Read::One(card.members[0].pull.clone())).into());
    }
}

fn look(s: &App, cx: &Cx<App>) -> Look {
    Look {
        t: theme::of(cx),
        now: s.shell.now.unwrap_or_else(|| cx.unix_ms()),
        h24: cx.uses_24_hour_time(),
        still: cx.is_reduced_motion(),
    }
}

/// The panel's Shipping tab, in whatever width it gets.
pub fn tab(s: &App, cx: &mut Cx<App>) -> El {
    s.screens.pulls.band.settle(cx);
    let look = look(s, cx);
    let held = s.open.as_ref().and_then(|b| s.screens.pulls.bots.get(b));
    match held.and_then(|h| h.route.open.as_ref()) {
        Some(name) => one::view(s, cx, name, look),
        None => list::view(s, cx, look),
    }
}
