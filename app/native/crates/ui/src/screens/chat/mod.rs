//! One bot's conversation: the messages under a glass name, the composer floating over their end.

pub mod beside;
pub(crate) mod blocks;
pub(crate) mod bubble;
pub(crate) mod composer;
mod keys;
mod ids;
pub(crate) mod markdown;
mod names;
pub mod picture;
pub(crate) mod prose;
pub(crate) mod rows;
pub(crate) mod slash;
mod steps;
pub mod turn;
pub mod viewer;
#[cfg(test)]
mod tests;
pub(crate) mod waiting;

pub(crate) use super::blocks::code;
pub(in crate::screens) use picture::offers;
pub(crate) use steps::took;

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::rc::Rc;

use link::calls::agents::Status;
use link::model::{Bot, BotId, Chip, Command, Mention, Message, Quote, Say, Upload};
use rune::{Cx, El, GrowthSpec, ScrollSpec, Spring, TextEdit, Tx, col, el, memo, row, text};

use crate::State as App;
use crate::face::Mood;
use crate::icons::{self, icon};
use crate::kit::{self, Kind, icon_button};
use crate::screens::{self, Screen};
use crate::theme::{self, QUICK, Theme, Weight, radius};
use crate::words;
use super::files;
use super::panel::pins;
use rows::Row;

/// What this screen keeps while it is open.
#[derive(Default)]
pub struct State {
    /// A message to bring into view once it is here, by its own id or that of the request it carries.
    pub goto: Option<String>,
    /// The one of those that the page around was asked for.
    sought: Option<String>,
    /// The pages looked through for a request.
    looked: u8,
    /// The seqs after which messages are missing.
    pub(crate) gaps: Vec<u64>,
    /// The conversation's rows, derived anew when its messages change.
    rows: Vec<Row>,
    /// The screens that asked in it, for `rows` to say where.
    screens: Vec<super::sessions::Asked>,
    /// Counts what `rows` was derived from.
    version: u64,
    /// The rows that took the place of "Working…", which each keeps: an answer grows from it, and the sign's room doesn't
    /// close under it.
    places: HashMap<String, String>,
    /// Counts each message's changes, so that a row is built again only when its own words changed.
    seen: HashMap<String, u32>,
    /// The agents and orders the messages speak of.
    ids: ids::Ids,
    /// The chat has just come on show: what is typed now is for it.
    pub(crate) hail: bool,
    /// The first page is here: an empty chat is empty then.
    heard: bool,
    /// The last message of mine.
    last: Option<String>,
    /// Older messages are on their way.
    asked: bool,
    /// The chat's top came near while others were: its older ones are asked for after them.
    late: bool,
    /// The message the "New" line stands over.
    new: Option<String>,
    /// What a press in a message opened, folded or marked as copied: the message's key, then what of it.
    pub(super) flips: BTreeSet<String>,
    /// What Show last went to, of what waits on me; and the message whose questions I hid from the band, by workspace
    /// and bot.
    shown: Option<String>,
    hidden: BTreeMap<(String, BotId), String>,
    /// The messages to look at that were, until the workspace knows; and the one in view, since when.
    looked_at: Vec<link::model::Look>,
    looking: Option<(link::model::Look, f64)>,
    /// Those the workspace didn't take: they stand until one is pressed, and aren't sent again by themselves.
    refused: Vec<link::model::Look>,
    /// The window has the keyboard: what is in view is seen.
    pub(crate) attended: std::cell::Cell<bool>,
    /// Why the open bot is blocked, for which the workspace's bill was asked for.
    billed: Option<String>,
    /// A message ringed for a moment after it was jumped to.
    marked: Option<String>,
    until: Option<f64>,
    /// The conversation's end is out of sight, and how many messages came since.
    away: bool,
    missed: u32,
    /// A message has just come after all others.
    pub(crate) arrived: bool,
    edit: TextEdit,
    names: names::Names,
    slash: Option<slash::Slash>,
    /// The bot `edit` holds the draft of.
    of: Option<BotId>,
    /// What goes with a draft, by bot.
    with: BTreeMap<BotId, With>,
    /// A file is held over the window.
    over: bool,
    sent: u32,
    /// The files of what is on its way or didn't go, by its own id, to send them again.
    outbox: HashMap<String, Vec<Upload>>,
    /// The rows in sight, with a good margin: only their cards are made.
    near: std::ops::Range<usize>,
    /// The rows in sight now, and whether the keyboard is in one of them.
    sight: std::ops::Range<usize>,
    inside: bool,
    /// The picture seen large.
    viewing: Option<viewer::Viewing>,
    /// Your own message went while you read further up.
    went: bool,
    /// The bot's turn answers a message of mine, and I have asked it to stop.
    pub own: bool,
    stopping: bool,
    parked: bool,
    /// Why the last Stop stopped nothing.
    unstopped: Option<String>,
    pub beside: beside::Beside,
    pub pictures: picture::Pictures,
}

impl super::Part for State {
    const PER_WORKSPACE: bool = false;
    fn offers(s: &crate::State) -> Vec<super::Offer> {
        waiting::offers(s)
    }
}

/// A file that waits in the box, and how it looks when it is a picture.
struct Held {
    file: Upload,
    picture: Option<rune::Image>,
}

/// What goes with the words of a draft.
#[derive(Default)]
struct With {
    reply: Option<Quote>,
    files: Vec<Held>,
    /// Whom the draft names.
    mentions: Vec<Mention>,
    /// The models it picks.
    chips: Vec<Chip>,
    error: Option<String>,
}

/// What every row is drawn with.
#[derive(Clone, Copy)]
pub(crate) struct Look {
    pub t: &'static Theme,
    pub now: i64,
    pub h24: bool,
    /// The conversation's width.
    pub wide: f32,
    pub still: bool,
    /// The message at hand is the last one you sent: it says that it went.
    pub sent: bool,
    /// The bot is a simple one: its work stays out of the chat.
    pub simple: bool,
}

const MEASURE: f32 = 720.0;
const TOP: f32 = 48.0;
const PAD: f32 = 16.0;
/// Pages of a chat looked through for a request's message.
const LOOKED: u8 = 5;
/// Rows from those in sight to messages that are missing, when they are read.
const AHEAD: usize = 12;
/// Rows on either side of those in sight whose cards are made.
const MARGIN: usize = 32;
const DOCK: &str = "dock";
const LIST: &str = "messages";
pub(crate) const ROWS: &str = "rows";
/// Today's app's spring for a reply, critically damped: 95% there after 212 ms.
const GLIDE: Spring = Spring::new(0.281, 0.0);

impl State {
    pub(crate) fn flips(&self) -> &BTreeSet<String> {
        &self.flips
    }

    /// Another chat opens.
    pub(crate) fn opened(&mut self, bot: &BotId, draft: Option<&String>) {
        self.hail = true;
        self.heard = false;
        (self.asked, self.late) = (false, false);
        self.sought = None;
        self.looked = 0;
        self.gaps.clear();
        self.new = None;
        self.away = false;
        self.missed = 0;
        self.went = false;
        self.own = false;
        self.stopping = false;
        self.unstopped = None;
        self.shown = None;
        self.billed = None;
        self.beside.open();
        self.viewing = None;
        self.pictures.leave();
        self.near = 0..0;
        self.sight = 0..0;
        self.inside = false;
        self.seen.clear();
        self.ids = ids::Ids::default();
        self.places.clear();
        self.flips.clear();
        self.rows.clear();
        self.version += 1;
        let (whom, chips) = self.with.get(bot).map_or((&[][..], &[][..]), |w| (&w.mentions, &w.chips));
        self.edit = names::edit(draft.map_or("", String::as_str), whom, chips);
        self.slash = None;
        self.names = names::Names::default();
        self.of = Some(bot.clone());
    }

    /// The message says something else now: its row is built again.
    pub(crate) fn redraw(&mut self, message: &Message) {
        *self.seen.entry(rows::key(message).to_string()).or_default() += 1;
    }

    /// It wasn't asked to stop after all: it can be again. Says whether the reason shows at the message box.
    pub(crate) fn unstopped(&mut self, why: &str) -> bool {
        self.stopping = false;
        let shows = self.own || self.parked;
        self.unstopped = shows.then(|| why.to_string());
        shows
    }

    /// A message was put in place or changed.
    pub(crate) fn touched(&mut self, message: &Message) {
        self.redraw(message);
        self.ids.read(message);
        if message.seq != 0
            && let Some(id) = &message.client_id
        {
            self.outbox.remove(id);
        }
    }

    /// One that wasn't here yet came after all others.
    pub(crate) fn came(&mut self, mine: bool) {
        self.arrived = true;
        self.missed += u32::from(self.away && !mine);
    }

    /// The key of the row of that name.
    fn place(&self, name: String) -> String {
        self.places.get(&name).cloned().unwrap_or(name)
    }

    /// The key of a message's row, to go to.
    fn row_of(&self, key: &str) -> String {
        self.place(message_row(key))
    }

    /// A sign that goes by itself after `seconds`: the ring of a message jumped to, a copy's check.
    fn later(&mut self, seconds: f64, tx: &mut Tx) {
        self.until = Some(tx.clock() + seconds);
        tx.wake_after_key(crate::wake::CHAT, std::time::Duration::from_secs_f64(seconds));
    }

    pub(crate) fn tick(&mut self, now: f64) -> bool {
        let over = self.until.is_some_and(|at| now >= at);
        if over {
            self.until = None;
            self.marked = None;
            self.flips.retain(|f| !f.ends_with("/copied"));
        }
        over
    }

    pub(crate) fn copied(&mut self, id: &str, tx: &mut Tx) {
        self.flips.insert(id.to_string());
        self.later(1.5, tx);
    }

    pub(crate) fn flip(&mut self, id: &str) {
        if !self.flips.remove(id) {
            self.flips.insert(id.to_string());
        }
    }

    pub(crate) fn seek(&mut self, message: Option<String>) {
        (self.goto, self.sought, self.looked) = (message, None, 0);
    }

    /// `first`: none was here before it. Answers whether the message to go to is given up on: the page asked for on the
    /// way to it brought nothing, and would again. One the page around is asked for hears of that by itself.
    pub(crate) fn page(&mut self, messages: &[Message], unread: u32, first: bool) -> bool {
        let asked = std::mem::take(&mut self.asked);
        let lost = asked
            && messages.is_empty()
            && self.sought.is_none()
            && self.goto.take().is_some();
        if lost {
            self.looked = 0;
        }
        if self.heard && !first {
            return lost;
        }
        self.heard = true;
        let theirs = messages.iter().rev().filter(|m| !m.mine);
        self.new = (unread > 0)
            .then(|| theirs.take(unread as usize).last())
            .flatten()
            .map(|m| rows::key(m).to_string());
        lost
    }
}

/// What is flipped under this name, for a memo's version.
pub(crate) fn flipped(flips: &BTreeSet<String>, name: &str) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hash = DefaultHasher::new();
    let under = flips.range(name.to_string()..);
    under.take_while(|f| f.starts_with(name)).for_each(|f| f.hash(&mut hash));
    hash.finish()
}

/// The rows again, after the messages or the bots changed.
pub(crate) fn refresh(s: &mut App) {
    let working = open_bot(s).is_some_and(|b| b.working);
    let parked = open_bot(s).is_some_and(|b| parked(s, b));
    let waits = beside::look(s);
    let simple = is_simple(s);
    let screens = super::sessions::asks(s);
    let chat = &mut s.screens.chat;
    let wake = chat.beside.row();
    // On its own turns (an agent's news) there is nothing of mine to stop.
    chat.own = working && (chat.own || waits);
    chat.parked = parked;
    chat.stopping &= working || parked;
    chat.unstopped = chat.unstopped.take().filter(|_| working || parked);
    let last = s.messages.iter().rev().find(|m| m.mine);
    chat.last = last.map(|m| rows::key(m).to_string());
    let mut rows = rows::derive(&s.messages, chat.new.as_deref(), &chat.gaps, wake, simple);
    let times: Vec<_> = screens.iter().map(|a| a.at).collect();
    rows::with_screens(&mut rows, &s.messages, &times, s.more);
    let moved = std::mem::replace(&mut chat.screens, screens) != chat.screens;
    if rows != chat.rows || moved {
        let sign = chat.rows.len().wrapping_sub(1);
        let answered = chat.rows.last() == Some(&Row::Wake) && !wake;
        chat.rows = rows;
        chat.version += 1;
        if answered && let Some(row) = chat.rows.get(sign) {
            let name = name_of(row, &s.messages);
            let place = wake_key(chat);
            chat.places.insert(name, place);
        }
    }
    files::wanted(s);
    ids::wanted(s);
}

/// The time has moved on, or something was heard: the bot at the conversation's end may say something else.
pub(crate) fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    if s.screens.chat.heard && super::sessions::asks(s) != s.screens.chat.screens {
        refresh(s);
    }
    if s.screens.chat.hail && s.menu.is_none() && screens::shown(s) == Screen::Chat {
        s.screens.chat.hail = false;
        tx.focus(composer::FIELD, false);
    }
    waiting::wanted(s);
    waiting::tick(s, now, tx);
    beside::tick(s, now, tx)
}

pub(crate) fn arm(s: &mut App, tx: &mut Tx) {
    beside::arm(s, tx);
}

/// Ends the open bot's turn, and its agents'. It stays asked for until the turn is over.
pub(crate) fn stop(s: &mut App) {
    if let Some(bot) = stoppable(s).map(|b| b.id.clone()) {
        s.screens.chat.stopping = true;
        s.screens.chat.unstopped = None;
        s.send(Command::Stop(bot));
    }
}

/// The open bot, while its turn can be stopped.
pub(crate) fn stoppable(s: &App) -> Option<&Bot> {
    open_bot(s).filter(|b| (b.working || parked(s, b)) && live(s) && !s.screens.chat.stopping)
}

/// Its turn stands at a usage limit, and isn't over.
fn parked(s: &App, bot: &Bot) -> bool {
    let lead = s.screens.panel.lead(&bot.id);
    lead.is_some_and(|lane| lane.status == Status::Parked)
}

fn live(s: &App) -> bool {
    matches!(s.conn, link::model::Conn::Live { .. })
}

pub(super) fn open_bot(s: &App) -> Option<&Bot> {
    let open = s.open.as_ref()?;
    s.bots.iter().find(|b| b.id == *open)
}

/// Its chat is for requests and answers: how its agents work stays out of it.
fn is_simple(s: &App) -> bool {
    open_bot(s).is_some_and(|b| b.simple)
}

fn reply(s: &mut App, quote: Quote, tx: &mut Tx) {
    if let Some(with) = composer::with(s) {
        with.reply = Some(quote);
    }
    tx.focus(composer::FIELD, false);
}

/// Brings a message into view and rings it for a moment.
fn show(s: &mut App, id: &str, tx: &mut Tx) {
    let Some(at) = s.messages.iter().position(|m| m.id == id) else {
        return;
    };
    let key = rows::key(&s.messages[at]).to_string();
    // What waits is the card, a row of its own even under words.
    let card = s.screens.chat.rows.contains(&Row::Card(at));
    // One near by glides into view. Far off the way there says nothing, and would read all it passes.
    let of = |r: &Row| if card { *r == Row::Card(at) } else { r.says(at) };
    let to = s.screens.chat.rows.iter().position(of);
    let mut row = to.map_or_else(|| s.screens.chat.row_of(&key), |i| row_key(s, i));
    // What bots wrote each other opens to be read.
    if let Some(Row::Relays { from, .. }) = to.map(|i| s.screens.chat.rows[i]) {
        let first = rows::key(&s.messages[from]).to_string();
        s.screens.chat.flips.insert(first);
        row = format!("{row}/{}", keys::name(&key, 0));
    }
    let chat = &s.screens.chat;
    let near = to.is_none_or(|i| i + MARGIN >= chat.sight.start && i < chat.sight.end + MARGIN);
    match &s.open {
        Some(bot) if !near => tx.scroll_center_in_instant(format!("{LIST}.{bot}"), row),
        _ => tx.scroll_center(row),
    }
    s.screens.chat.marked = Some(key);
    s.screens.chat.later(1.4, tx);
}

/// Where a conversation stands: at its end, or this row this far below the top.
pub(crate) enum Place {
    End,
    At(String, f32),
}

/// Where the open one stands, for `back`; none before it was drawn.
pub(crate) fn place(s: &mut App, tx: &mut Tx, then: fn(&mut App, Option<Place>)) {
    if !s.screens.chat.away {
        return then(s, Some(Place::End));
    }
    tx.read_anchor("rows", move |s: &mut App, at, _| {
        then(s, at.map(|(row, from)| Place::At(row, from)));
    });
}

pub(crate) fn back(s: &mut App, place: Place, tx: &mut Tx) {
    (s.screens.chat.goto, s.screens.chat.sought) = (None, None);
    match (place, &s.open) {
        (Place::End, Some(bot)) => tx.scroll_to_bottom_instant(format!("{LIST}.{bot}")),
        (Place::At(row, from), _) => tx.scroll_key_to(row, from),
        _ => {}
    }
}

/// What Show brought here wears a ring for a moment.
fn ringed(s: &App, t: &Theme, key: &str, body: El) -> El {
    if s.screens.chat.marked.as_deref() != Some(key) {
        return body;
    }
    body.shadow_outside().box_shadow(rune::Shadow {
        spread: 4.0,
        ..theme::ring(t.accent.alpha(0.45))
    })
}

/// The same message once more, under the name it went out with: the outbox then has one of it, its files and its skills.
fn again(s: &mut App, key: &str, tx: &mut Tx) {
    let failed = s.messages.iter().find(|m| rows::key(m) == key).cloned();
    let (Some(m), Some(bot)) = (failed, s.open.clone()) else {
        return;
    };
    let files = s.screens.chat.outbox.get(key).cloned().unwrap_or_default();
    s.put(Message {
        failed: None,
        ..m.clone()
    });
    refresh(s);
    tx.scroll_to_bottom(format!("{LIST}.{bot}"));
    s.send(Command::Send {
        bot,
        client_id: key.to_string(),
        say: Say {
            skills: names::skills(&s.screens.chat.names, &m.text),
            text: m.text,
            reply_to: m.reply_to,
            files,
            mentions: m.mentions,
            chips: m.chips,
            now: false,
        },
    });
}

/// It won't be sent: it goes from here and from the outbox.
fn give_up(s: &mut App, key: &str) -> Option<(Message, Vec<Upload>)> {
    let i = s.messages.iter().position(|m| rows::key(m) == key)?;
    let m = s.messages.remove(i);
    let files = s.screens.chat.outbox.remove(key).unwrap_or_default();
    if let Some(bot) = s.open.clone() {
        s.send(Command::Discard {
            bot,
            client_id: key.to_string(),
        });
    }
    refresh(s);
    Some((m, files))
}

/// Its words go back to the composer.
fn take_back(s: &mut App, key: &str, tx: &mut Tx) {
    let Some((m, files)) = give_up(s, key) else {
        return;
    };
    // After a restart only the outbox has them, and what it gives up is gone.
    let lost = files.is_empty() && !(m.files.is_empty() && m.images.is_empty());
    s.screens.chat.edit = names::edit(&m.text, &m.mentions, &m.chips);
    composer::typed(s);
    if let Some(with) = composer::with(s) {
        with.reply = m.reply_to;
        if lost {
            with.error = Some("Attach the files again: only the words were kept.".into());
        }
    }
    composer::hold(s, files);
    tx.focus(composer::FIELD, false);
}

/// The message a search, a notification or a link named, by its own id or its card's request, once it is here: the page
/// around it is asked for. Answers whether that shows.
pub(crate) fn goto(s: &mut App, tx: &mut Tx) -> bool {
    if !s.screens.chat.heard || s.screens.chat.goto.is_none() {
        return false;
    }
    let Some(id) = s.screens.chat.goto.take() else {
        return false;
    };
    let named = |m: &&Message| m.id == id || m.card.as_ref().is_some_and(|c| c.request == id);
    if let Some(id) = s.messages.iter().find(named).map(|m| m.id.clone()) {
        (s.screens.chat.sought, s.screens.chat.looked) = (None, 0);
        show(s, &id, tx);
        return true;
    }
    // The workspace finds a message by its own id alone. What waits on a request stands near the end, and one that is
    // over is in no page: a few are looked through.
    if !id.strip_prefix('m').is_some_and(|n| n.parse::<u64>().is_ok()) {
        if s.screens.chat.asked {
            s.screens.chat.goto = Some(id);
        } else if s.more && s.screens.chat.looked < LOOKED {
            s.screens.chat.looked += 1;
            s.screens.chat.goto = Some(id);
            older(s);
        } else {
            s.screens.chat.looked = 0;
            let why = "It is over, or too far back.";
            s.toast = Some(crate::kit::Toast::new("Couldn’t find that request in the chat", why));
            return true;
        }
        return false;
    }
    s.screens.chat.goto = Some(id.clone());
    if s.screens.chat.sought.as_ref() == Some(&id) {
        return false;
    }
    s.screens.chat.sought = Some(id.clone());
    if let Some(bot) = s.open.clone() {
        s.send(Command::Around { bot, message: id });
    }
    if matches!(s.conn, link::model::Conn::Offline { .. }) {
        s.toast = Some(crate::kit::Toast::new("That message opens once you’re connected", ""));
        return true;
    }
    false
}

pub(crate) fn not_found(s: &mut App, message: &str, why: link::model::Trouble) {
    let chat = &mut s.screens.chat;
    if chat.goto.as_deref() != Some(message) {
        return;
    }
    (chat.goto, chat.sought) = (None, None);
    let why = why.fix.map_or(why.message.clone(), |fix| format!("{} {fix}", why.message));
    s.toast = Some(crate::kit::Toast::new("Couldn’t open that message", why).bad());
}

/// Reads on where messages are missing near those in sight, from the side the reader comes from.
pub(crate) fn between(s: &mut App) {
    let chat = &s.screens.chat;
    if chat.asked || chat.sight.is_empty() || chat.gaps.is_empty() {
        return;
    }
    let sight = chat.sight.clone();
    let near = sight.start.saturating_sub(AHEAD)..(sight.end + AHEAD).min(chat.rows.len());
    let gap = near.clone().find_map(|i| match chat.rows.get(i) {
        Some(Row::Gap(after)) => Some((i, *after)),
        _ => None,
    });
    let (Some((i, after)), Some(bot)) = (gap, s.open.clone()) else {
        return;
    };
    let next = s.messages.iter().find(|m| m.seq > after).map(|m| m.seq);
    let ask = match next {
        // The first message in sight stays where it is. What comes in below it pushes the gap on, out of sight; from the
        // gap's other end it would come in between, and the gap stay where it is and ask again.
        Some(before) if i <= sight.start => Command::Older { bot, before },
        _ => Command::Newer { bot, after },
    };
    s.screens.chat.asked = true;
    s.send(ask);
}

pub(crate) fn named(s: &mut App, heard: link::calls::names::Heard) {
    names::heard(s, heard);
}

/// What the hub can do was said: there is a connection.
pub(crate) fn served(s: &mut App) {
    s.screens.chat.ids.again();
    ids::wanted(s);
    names::again(s);
}

/// A chat is on show, with its draft.
pub(crate) fn drafted(s: &mut App) {
    names::wanted(s);
}

/// The rows in sight that hold their place when others come in, by place and key.
pub(crate) fn held(s: &App) -> Vec<(usize, String)> {
    let chat = &s.screens.chat;
    let holds = |i: &usize| chat.rows.get(*i).is_some_and(anchors);
    chat.sight.clone().filter(holds).map(|i| (i, row_key(s, i))).collect()
}

/// A page has come in: what is in sight stays there, so its rows moved with it. The window says so itself only once it
/// has drawn. Then reads on, where that is still near.
pub(crate) fn paged(s: &mut App, held: &[(usize, String)]) {
    let chat = &s.screens.chat;
    let now = |name: &str| (0..chat.rows.len()).find(|i| row_key(s, *i) == name);
    if let Some((was, now)) = held.iter().find_map(|(was, name)| Some((*was, now(name)?))) {
        let at = |i: usize| (i + now).saturating_sub(was);
        s.screens.chat.sight = at(chat.sight.start)..at(chat.sight.end);
    }
    between(s);
}

/// The older messages that were wanted while others were on their way.
pub(crate) fn late(s: &mut App) {
    if s.screens.chat.late {
        older(s);
    }
}

fn older(s: &mut App) {
    let chat = &mut s.screens.chat;
    chat.late = chat.asked;
    if chat.asked || !s.more {
        return;
    }
    let (Some(bot), Some(first)) = (s.open.clone(), s.messages.iter().find(|m| m.seq > 0)) else {
        return;
    };
    chat.asked = true;
    let before = first.seq;
    s.send(Command::Older { bot, before });
}

pub fn view(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let Some(bot) = open_bot(s) else {
        return none(s, cx, t);
    };
    let side = s.shell.room();
    let side = side + super::panel::width(s, cx);
    let pane = (cx.window_size().0 - side).max(320.0);
    let look = Look {
        t,
        now: s.shell.now.unwrap_or_else(|| cx.unix_ms()),
        h24: cx.uses_24_hour_time(),
        wide: (pane - 2.0 * PAD).min(MEASURE).floor(),
        still: cx.is_reduced_motion(),
        sent: false,
        simple: bot.simple,
    };
    let dock = cx.layout_size(DOCK).map_or(110.0, |[_, h]| h);
    let empty = blank(s);
    // Under the bot's name, where the messages leave it room.
    let pins = pins::capsule(s, cx, pane - 24.0).map(|el| el.absolute(12.0, TOP));
    let head = if pins.is_some() { TOP + 28.0 } else { TOP };
    let body = if empty {
        nothing_yet(s, bot, &look, cx)
    } else {
        conversation(s, cx, look, head, dock)
    };
    let over = s.screens.chat.over.then(|| dropping(t));
    col()
        .key("chat")
        .w_full()
        .h_full()
        .fill(t.bg)
        .children((!empty).then(|| keys::door(s)))
        .child(body)
        .child(top_shade(t))
        .child(top(s, cx, bot, &look))
        .children(pins)
        .children(super::palette::find::field(s, cx))
        .child(composer::dock(s, cx, bot, &look))
        .children(over)
        .children(steps::panel(s, cx, &look).into_iter().flatten())
        .on_drop_hover(|s: &mut App, over: bool, _: &mut Tx| s.screens.chat.over = over)
        // A folder or a link to a website is for a new bot.
        .accepts_files(|p| !link::calls::dropped::may_be(p))
        .on_drop_files(|s: &mut App, paths: &[std::path::PathBuf], tx: &mut Tx| {
            s.screens.chat.over = false;
            composer::read(s, paths);
            tx.focus(composer::FIELD, false);
        })
}

/// Nothing was ever said here: not only that this computer holds none of it yet.
fn blank(s: &App) -> bool {
    s.screens.chat.heard && s.messages.is_empty() && !s.more
}

fn conversation(s: &App, cx: &mut Cx<App>, look: Look, head: f32, dock: f32) -> El {
    let chat = &s.screens.chat;
    let cards = cards(s, cx);
    super::blocks::minutes(s, cx);
    let day = words::day(look.now);
    let env = (look.t.dark, look.h24, look.wide.to_bits(), day, chat.pictures.portraits(), look.simple);
    let build = move |s: &App, i: usize| {
        let chat = &s.screens.chat;
        let Some(&at) = chat.rows.get(i) else {
            return el();
        };
        let version = |m: &Message| chat.seen.get(rows::key(m)).copied().unwrap_or(0);
        let one = match at {
            Row::Message { at, first, end } => {
                let m = &s.messages[at];
                let key = rows::key(m);
                let marked = chat.marked.as_deref() == Some(key);
                let sent = chat.last.as_deref() == Some(key);
                let look = Look { sent, ..look };
                let pictures = chat.pictures.version(m);
                let folds = flipped(&chat.flips, key);
                let blocks = super::blocks::seen(s, m, key, &look);
                let files = (files::moves(s, m), files::seen(s, m));
                let state = (version(m), first, end, (marked, sent, bubble::queued(s, m)), (pictures, files), folds, (blocks, ids::said(s, key)));
                memo(format!("m.{key}"), (state, env), || {
                    bubble::message(s, m, first, end, &look)
                })
                .arrives_whole()
            }
            Row::Relays { from, to, first } => {
                let all = &s.messages[from..to];
                let key = rows::key(&all[0]);
                let open = chat.flips.contains(key);
                let of = |m| (flipped(&chat.flips, rows::key(m)), chat.marked.as_deref() == Some(rows::key(m)));
                let folds: Vec<_> = all.iter().filter(|_| open).map(of).collect();
                let names: Vec<_> = all.iter().map(|m| ids::said(s, rows::key(m))).collect();
                let state = (all.iter().map(version).sum::<u32>(), to - from, first, open, folds, names);
                memo(format!("r.{key}"), (state, env), || {
                    bubble::relays(s, all, first, &look)
                })
            }
            Row::Card(at) => {
                let key = rows::key(&s.messages[at]);
                let card = cards.borrow_mut().remove(key);
                let card = card.map(|c| ringed(s, look.t, key, c.radius(theme::radius::CARD)));
                col().w_full().items_start().pt(3.0).children(card)
            }
            Row::Screen(at) => {
                let card = chat.screens.get(at).and_then(|a| cards.borrow_mut().remove(&a.session));
                col().w_full().items_start().pt(12.0).children(card)
            }
            Row::Event(at) => bubble::event(s, &s.messages[at], &look),
            Row::Stamp(at) => stamp(&s.messages[at], &look),
            Row::New => new_line(look.t),
            Row::Top => oldest(s, &look),
            Row::Gap(_) => missing(s, &look),
            // The answer takes its place: it doesn't wait for the sign to fade.
            Row::Wake => beside::view(s, &look),
        };
        let one = one.w(look.wide).self_center();
        if anchors(&at) { one } else { one.no_scroll_anchor() }
    };
    let list = col()
        .key(ROWS)
        .w_full()
        .selection_group(true)
        .growth(GrowthSpec {
            spring: GLIDE,
            ..GrowthSpec::default()
        })
        .virtual_rows(
            chat.rows.len(),
            64.0,
            |s: &App, i| row_key(s, i).into(),
            build,
        )
        .virtual_rows_version(chat.version)
        .virtual_overscan(1.0, 0.5)
        .role("list")
        .on_visible_rows(|s: &mut App, seen: std::ops::Range<usize>| {
            // In steps, so that most frames that scroll change nothing here.
            let from = (seen.start / MARGIN * MARGIN).saturating_sub(MARGIN);
            let to = (seen.end / MARGIN + 2) * MARGIN;
            let chat = &mut s.screens.chat;
            let moved = chat.near != (from..to);
            let look = chat.sight != seen;
            chat.sight = seen;
            chat.near = from..to;
            between(s);
            // The next frame's tick starts to count.
            if look && s.screens.chat.looking.is_none() && waiting::among(s, &s.screens.chat.sight) {
                return true;
            }
            moved && s.screens.chat.rows.iter().any(|r| matches!(r, Row::Card(_) | Row::Screen(_)))
        });
    let bot = s.open.as_ref().map(ToString::to_string).unwrap_or_default();
    col()
        .key(format!("{LIST}.{bot}"))
        .w_full()
        .h_full()
        .scroll(ScrollSpec { stick_bottom: true })
        .scroll_margin(head + PAD)
        .on_scroll_offset(crate::wake::scrolled)
        .role("log")
        .label("Messages")
        .on_key(keys::key)
        .on_focus_within_change(|s: &mut App, on: bool, _: &mut Tx| s.screens.chat.inside = on)
        .on_near_top(900.0, |s: &mut App, near: bool| {
            s.screens.chat.late = false;
            if near {
                older(s);
            }
        })
        .on_far_from_bottom_under(120.0, "chat", |s: &mut App, far: bool| {
            s.screens.chat.away = far;
            if !far {
                s.screens.chat.went = false;
                s.screens.chat.missed = 0;
            }
        })
        .child(
            col()
                .w_full()
                .items_center()
                .pt(head)
                .pb(dock + PAD)
                .child(list),
        )
}

/// Whether the row holds its place in the window when others come in over it.
fn anchors(row: &Row) -> bool {
    !matches!(row, Row::Top | Row::Gap(_))
}

fn row_key(s: &App, i: usize) -> String {
    let chat = &s.screens.chat;
    match chat.rows.get(i) {
        Some(Row::Wake) => wake_key(chat),
        Some(Row::Screen(at)) => format!("screen.{}", chat.screens[*at].session),
        Some(row) => chat.place(name_of(row, &s.messages)),
        None => String::new(),
    }
}

fn name_of(row: &Row, messages: &[Message]) -> String {
    match row {
        Row::Message { at, .. } | Row::Event(at) => message_row(rows::key(&messages[*at])),
        Row::Relays { from, .. } => format!("relays.{}", rows::key(&messages[*from])),
        Row::Card(at) => format!("card.{}", rows::key(&messages[*at])),
        Row::Stamp(at) => format!("stamp.{}", rows::key(&messages[*at])),
        Row::Screen(_) => "screen".into(),
        Row::New => "new".into(),
        Row::Top => "top".into(),
        Row::Gap(after) => format!("gap.{after}"),
        Row::Wake => "wake".into(),
    }
}

fn wake_key(chat: &State) -> String {
    format!("wake.{}", chat.places.len())
}

fn message_row(key: &str) -> String {
    format!("row.{key}")
}

/// The cards the messages carry are another folder's and need the view's own `cx`: they are made here, for their rows
/// to take.
fn cards(s: &App, cx: &mut Cx<App>) -> Rc<RefCell<HashMap<String, El>>> {
    let chat = &s.screens.chat;
    // Before the first layout says what is in sight, that is the end.
    let last = chat.rows.len();
    let near = if chat.near.is_empty() { last.saturating_sub(2 * MARGIN)..last } else { chat.near.clone() };
    let made = near.filter_map(|i| match chat.rows.get(i)? {
        Row::Card(at) => {
            let m = s.messages.get(*at)?;
            Some((rows::key(m).to_string(), crate::screens::cards::card(s, m, cx)?))
        }
        Row::Screen(at) => {
            let id = &chat.screens.get(*at)?.session;
            Some((id.clone(), super::sessions::ask(s, id, cx)?))
        }
        _ => None,
    });
    Rc::new(RefCell::new(made.collect()))
}

fn stamp(m: &Message, l: &Look) -> El {
    row().w_full().justify_center().pt(16.0).child(
        text(words::day_line(m.at, l.now, l.h24))
            .font(theme::xs().features("'tnum' 1"))
            .color(l.t.quiet),
    )
}

fn new_line(t: &Theme) -> El {
    row().w_full().justify_center().pt(24.0).pb(8.0).child(
        text("New")
            .font(rune::TextStyle::new(12.0, 600.0).lh(16.0))
            .color(t.quiet),
    )
}

/// Between two messages that aren't neighbours: tall, so that nobody reads on over it.
fn missing(s: &App, l: &Look) -> El {
    let live = matches!(s.conn, link::model::Conn::Live { .. });
    let says = if live { "Loading messages…" } else { "The messages in between load once you’re connected." };
    row()
        .w_full()
        .center()
        .h(240.0)
        .child(text(says).font(theme::xs()).color(l.t.quiet))
}

/// Over the oldest message: that more comes, or that this is where it began.
fn oldest(s: &App, l: &Look) -> El {
    let t = l.t;
    let live = matches!(s.conn, link::model::Conn::Live { .. });
    let says = match (s.screens.chat.heard, s.more, live) {
        (false, ..) => "",
        (_, true, true) => "Loading earlier messages…",
        (_, true, false) => "Earlier messages load once you're connected.",
        (_, false, _) => "This is the start of the conversation.",
    };
    row()
        .w_full()
        .center()
        .min_h(52.0)
        .pt(16.0)
        .pb(8.0)
        .child(text(says).font(theme::xs()).color(t.quiet))
}

fn none(s: &App, cx: &Cx<App>, t: &'static Theme) -> El {
    let says = if s.known && s.bots.is_empty() {
        "No bots here yet"
    } else {
        ""
    };
    let start = |s: &mut App, _: &mut Tx| screens::start::open(s);
    let start = || kit::button(cx, "chat.start", "Get started", Kind::Primary, start).build();
    col()
        .key("chat")
        .w_full()
        .h_full()
        .center()
        .gap(12.0)
        .child(text(says).font(theme::md()).color(t.quiet))
        .children(screens::start::offered(s).then(start))
}

const STARTERS: [&str; 3] = [
    "Look around and tell me what needs work first.",
    "Find what’s failing in CI and fix it.",
    "Explain how this bot's code is put together.",
];

/// What a simple bot is asked.
const PERSONAL: [&str; 3] = [
    "Build me a small tool I can open in the browser.",
    "Research something and write it up for me.",
    "Draft a launch checklist.",
];

fn nothing_yet(s: &App, bot: &Bot, l: &Look, _: &mut Cx<App>) -> El {
    let t = l.t;
    let (starters, says) = if bot.simple {
        (PERSONAL, format!("How can {} help?", bot.title))
    } else {
        (STARTERS, "What would you like to do?".into())
    };
    let starters = starters.into_iter().map(|words| {
        row()
            .key(format!("starter.{words}"))
            .w_full()
            .min_h(44.0)
            .px(16.0)
            .py(8.0)
            .items_center()
            .radius(radius::ROW)
            .border(1.0, t.hairline)
            .hover(t.hover)
            .hover_motion(QUICK, QUICK)
            .role("button")
            .label(words.to_string())
            .focusable(true)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                s.screens.chat.edit = TextEdit::new(words);
                composer::typed(s);
                tx.focus(composer::FIELD, false);
            })
            .child(text(words.to_string()).font(theme::md()).color(t.text).wrap())
    });
    col().w_full().h_full().center().px(PAD).child(
        col()
            .w_full()
            .max_w(480.0)
            .items_center()
            .child(bubble::face_of(s, l, Some(bot), Mood::Idle, 64.0))
            .child(
                text(says)
                    .font(theme::xl().strong())
                    .color(t.text)
                    .mt(20.0)
                    .role("heading"),
            )
            .child(col().w_full().gap(8.0).mt(24.0).children(starters)),
    )
}

/// What scrolls away under the top bar fades into it, and is gone before the window's edge: the end of a message left
/// a thin line there.
fn top_shade(t: &'static Theme) -> El {
    let fade = |h: f32, from: f32, to: f32| el().w_full().h(h).gradient(t.bg.alpha(from), t.bg.alpha(to));
    let edge = el().w_full().h(8.0).fill(t.bg);
    // Today's fade, which has its middle at 65 %.
    let all = col().absolute(0.0, 0.0).w_full().inert().child(edge);
    all.child(fade(26.0, 1.0, 0.5)).child(fade(TOP - 34.0, 0.5, 0.0))
}

fn top(s: &App, cx: &mut Cx<App>, bot: &Bot, l: &Look) -> El {
    let t = l.t;
    let key = "chat.bot";
    let (id, title) = (bot.id.clone(), bot.title.clone());
    let open = s.menu.as_ref().is_some_and(|m| m.is_at(key));
    let name = capsule(t, row())
        .h(32.0)
        .pl(8.0)
        .pr(10.0)
        .gap(6.0)
        .max_w(l.wide * 0.6)
        .hover_group()
        .key(key)
        .role("button")
        .has_popup(rune::HasPopup::Menu)
        .expanded(open)
        .label(format!("{}, its menu", bot.title))
        .focusable(true)
        .on_press(move |s: &mut App, _: &mut Tx| {
            s.menu = Some(crate::shell::bot_menu_under(key, &id, &title));
        })
        .child(bubble::face_of(s, l, Some(bot), crate::shell::mood(bot), 20.0))
        .child(
            text(bot.title.clone())
                .font(theme::md().medium())
                .color(t.text)
                .truncate()
                .min_w(0.0),
        )
        .child(icon(&icons::CHEVRON_DOWN, 14.0, t.quiet));
    let mut bar = crate::shell::moves(row())
        .absolute(0.0, 0.0)
        .w_full()
        .h(TOP)
        .px(12.0)
        .gap(8.0)
        .items_center();
    if s.shell.closed() {
        // Room for the window's own buttons, where they stand over the page.
        let left = cx.chrome_insets().leading;
        bar = bar.pl(left.max(12.0)).child(
            icon_button(
                cx,
                "sidebar.show",
                &icons::PANEL_LEFT,
                "Show the sidebar",
                32.0,
                |s: &mut App, _: &mut Tx| s.shell.close(false),
            )
            .help("Show the sidebar"),
        );
    }
    bar.child(name)
        .child(row().grow(1.0))
        .children(super::panel::door(s, cx))
}

/// What floats over the conversation: today's glass as it is with less transparency, for a blur would draw all under it
/// again in each frame that scrolls.
pub(crate) fn capsule(t: &'static Theme, el: El) -> El {
    t.glass_lift(
        el.items_center()
            .radius(radius::PILL)
            .fill(t.raised)
            .border(1.0, t.glass_edge)
            .hover_fill(theme::toward(t.raised, t.text, 0.05))
            .hover_motion(QUICK, QUICK),
    )
}

/// While a file is over the window: that it lands here.
fn dropping(t: &'static Theme) -> El {
    col()
        .pin(Some(8.0), Some(8.0), Some(8.0), Some(8.0))
        .center()
        .radius(radius::CARD)
        .fill(t.bg.alpha(0.92))
        .border(2.0, t.focus)
        .inert()
        .child(
            text("Drop it to attach it")
                .font(theme::md().strong())
                .color(t.text),
        )
}

/// "Latest", in the band over the composer.
fn latest(s: &App, t: &'static Theme) -> Option<El> {
    let chat = &s.screens.chat;
    if !chat.away || s.messages.is_empty() {
        return None;
    }
    let says = match chat.missed {
        0 if chat.went => "Sent".into(),
        0 => "Latest".into(),
        n => format!("{n} new"),
    };
    Some(
        capsule(t, row())
            .h(28.0)
            .pl(8.0)
            .pr(12.0)
            .gap(6.0)
            .key("latest")
            .role("button")
            .label(format!("{says}: to the newest message"))
            .focusable(true)
            .on_press(|s: &mut App, tx: &mut Tx| {
                if let Some(bot) = &s.open {
                    tx.scroll_to_bottom(format!("{LIST}.{bot}"));
                }
            })
            .transition(theme::fade())
            .child(icon(if says == "Sent" { &icons::CHECK } else { &icons::ARROW_DOWN }, 14.0, t.quiet))
            .child(text(says).font(theme::xs().medium()).color(t.text).nowrap()),
    )
}

