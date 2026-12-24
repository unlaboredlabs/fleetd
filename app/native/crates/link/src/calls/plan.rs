//! A bot's plan and its history: the to-dos, what its lead asked of other bots, what was decided, what happened and
//! what its agents wrote each other.
//!
//! The window says what is on show ([`Show`]); that is read then, again after a drop, and again when the hub says it
//! changed. What happens arrives by itself and is never read twice.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, File, Look};
use crate::row::id_json;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

pub mod asked;
pub mod decisions;
pub mod feed;
pub mod letters;
pub mod refs;
#[cfg(test)]
mod tests;

wire! {
    List = "ChecklistGetOutput" { items "items": Vec<Todo>, truncated "truncated": bool, next "next": Option<String> }
    Todo = "TodoItem" {
        id "id": u64, text "text": String, state "state": TodoState, link "link": Option<TodoLink>,
    }
    TodoLink = "TodoLink" {
        pr "pr": Option<String>, agent "taskId": Option<String>, order "workstreamId": Option<String>,
    }

    Asks = "ProjectAsksOutput" { asks "asks": Vec<Asked>, truncated "truncated": bool }
    Asked = "ProjectAsk" {
        handle "handle": String, to "to": BotId, title "toTitle": String, text "text": String, at "at": Time,
        orders "orders": Vec<AskOrder>,
    }
    AskOrder = "ProjectAskOrder" {
        id "workstreamId": String, title "title": String, state "state": OrderState, merged "merged": bool,
        headline "headline": Option<String>,
    }

    Decisions = "DecisionsListOutput" {
        decisions "decisions": Vec<Decision>, orders "orders": Vec<DecisionOrder>, truncated "truncated": bool,
    }
    DecisionOrder = "DecisionOrder" { id "workstreamId": String, title "title": String }
    Decision = "Decision" {
        id "decisionId": String, key "key": String, value "value": String, why "why": Option<String>,
        source "source": Source, state "state": DecisionState, at "at": Time, retired "retired": Option<Retired>,
        scope "scope": Scope,
    }
    Retired = "DecisionRetired" { by "by": String, at "at": Time, why "why": Option<String> }
    Scope = "DecisionScope" { kind "kind": String, order "workstreamId": Option<String> }

    Letters = "AgentMessagesOutput" { messages "messages": Vec<Letter>, more "more": bool, total "total": u64 }
    Letter = "AgentMessage" {
        id "id": String, from "from": Sender, text "text": String, at "sentAt": Time, to "to": Vec<Recipient>,
        note "toBot": bool,
    }
    Sender = "AgentMessageAgent" { agent "taskId": String, title "title": Option<String> }
    Recipient = "AgentMessageRecipient" {
        agent "taskId": String, title "title": Option<String>, outcome "outcome": Outcome, at "at": Option<Time>,
        detail "detail": Option<String>,
    }

    /// Its events are read as lines (`feed::line`).
    Events = "EventsListOutput" { more "more": bool }

    Names = "NamesGetOutput" { names "names": Vec<Name> }
    Name = "NameOf" { id "id": String, title "title": String }

    /// What it says of a file beside its bytes.
    FileIn = "AttachmentGetOutput" { name "name": String, mime "mime": String, bytes "bytes": u64 }

    Memory = "MemoryGetOutput" { changes "changes": Vec<Change> }
    /// A change to what the bot remembers.
    Change = "MemoryChange" {
        id "messageId": String, remembered "remembered": Option<Rule>, refreshed "memoryRefreshed": Option<Refreshed>,
    }
    Refreshed = "MemoryRefreshed" { items "items": Vec<Rule>, total "total": Option<u64>, undone "undone": Option<u64> }
    Rule = "RememberedItem" {
        text "text": String, scope "scope": String, topic "topic": Option<String>, forgotten "forgotten": bool,
        replaced "replaced": Option<String>, reason "reason": Option<String>, undone "undone": bool,
        hold "hold": Option<String>,
    }

    /// To-dos of a bot that the hub hasn't taken off yet, as this app keeps them: `REMOVING`.
    Off = "" { bot "bot": BotId, ids "ids": Vec<u64> }
}

names! {
    TodoState = "TodoState" { Todo "todo", Doing "doing", Done "done" }
    OrderState = "WorkstreamState" { Open "open", Done "done", Stopped "stopped" }
    Source = "DecisionSource" { Human "human", Lead "lead", Agent "agent" }
    DecisionState = "DecisionState" { Active "active", Superseded "superseded", Retired "retired" }
    Outcome = "AgentMessageOutcome" {
        Queued "queued", Delivered "delivered", Held "held", Woke "woke", NotWoken "not_woken", Refused "refused",
    }
}

impl Change {
    /// Whether none of it stands any more.
    pub fn undone(&self) -> bool {
        if let Some(r) = &self.refreshed {
            let total = r.total.unwrap_or(r.items.len() as u64);
            let undone = r
                .undone
                .unwrap_or(r.items.iter().filter(|i| i.undone).count() as u64);
            return total > 0 && undone >= total;
        }
        self.remembered.as_ref().is_some_and(|r| r.undone)
    }

    /// A rule that was never written has nothing to take back.
    pub fn dropped(&self) -> bool {
        let hold = self.remembered.as_ref().and_then(|r| r.hold.as_deref());
        hold == Some("dropped")
    }
}

/// What of a bot is on show, and so kept up to date. Its to-dos always are: the tab counts them.
#[derive(Clone, Debug, PartialEq)]
pub struct Show {
    pub bot: BotId,
    pub asks: bool,
    pub decisions: bool,
    pub history: Option<History>,
    pub letters: Option<Who>,
    /// Whether this hub says the names of ids.
    pub names: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct History {
    pub only: Option<feed::Kind>,
    /// `feed::types` for this hub.
    pub types: Vec<&'static str>,
}

/// One agent's messages, by its id, or everyone's.
pub type Who = Option<String>;

#[derive(Debug)]
pub enum Ask {
    Show(Option<Show>),
    /// Reads again what failed.
    Again(BotId),
    /// What these agents and orders are called: ids that another part's words hold.
    Name(Vec<String>),
    /// Whether the bot has these decisions and files: ids that its chat's words hold.
    Own(BotId, Vec<String>),
    /// What happened before this event.
    Before(u64),
    /// The messages before this one, by its id.
    LettersBefore(String),
    /// Off the list. The hub hears it at `Remove`, once it can't be taken back any more.
    Hide(BotId, Vec<u64>),
    /// They stay after all.
    Keep(BotId, Vec<u64>),
    Remove(BotId, Vec<u64>),
    /// A new value for a decision, or none to revoke it, and why.
    Overturn {
        decision: String,
        value: Option<String>,
        why: String,
    },
    /// Takes a change back; one of its rules alone by its place.
    Undo(BotId, feed::Undo, Option<u64>),
    /// A message to look at was seen, or put aside unseen.
    Look { bot: BotId, look: Look, aside: bool },
}

pub type Got<T> = Result<T, CallError>;

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    List(BotId, Got<List>),
    Asks(BotId, Got<Asks>),
    /// Its threads, and whether there are more than were read.
    Decisions(BotId, Got<(Vec<decisions::Thread>, bool)>),
    /// Lines of one kind (or all), before an event when one is named.
    History {
        bot: BotId,
        only: Option<feed::Kind>,
        before: Option<u64>,
        got: Got<(Vec<feed::Line>, bool)>,
        /// The last event read, shown or not: the next page starts before it.
        last: Option<u64>,
    },
    /// It just happened.
    Line(BotId, Box<feed::Line>),
    /// What happened in this bot since this app started, by the number of the event.
    News(BotId, Vec<u64>),
    Letters {
        bot: BotId,
        of: Who,
        before: Option<String>,
        got: Got<Letters>,
    },
    Changes(BotId, Vec<Change>),
    Removed(BotId, Vec<u64>, Got<List>),
    Overturned(String, Got<()>),
    Undone(feed::Undo, Option<u64>, Got<()>),
    /// The workspace doesn't know that it was looked at: it waits on.
    Unseen(Look),
    /// Agents and orders by id, by their titles.
    Names(Vec<(String, String)>),
    /// Decisions and files the bot has, by id: a file by its name.
    Owned(BotId, Vec<(String, Option<File>)>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    List,
    Asks,
    Decisions,
    History,
    Letters,
    Memory,
}

impl Part {
    /// Under which name what was last read of it is kept, to be shown while there is no connection.
    fn kept(self, show: &Show) -> Option<String> {
        let whole = subject(show, self)? == (None, None);
        (whole && self != Part::Memory).then(|| {
            let BotId { machine, project } = &show.bot;
            format!("{machine}/{project}/{self:?}")
        })
    }
}

/// The names under which this keeps the ids' titles, and the to-dos it has yet to take off.
const NAMES: &str = "names";
const REMOVING: &str = "removing";

const PARTS: [Part; 6] = [
    Part::List,
    Part::Asks,
    Part::Decisions,
    Part::History,
    Part::Letters,
    Part::Memory,
];

pub enum Tag {
    /// A part as this was on show, in which turn of it.
    Read(Part, u64, Show),
    Before(u64, Show),
    LettersBefore(String, Show),
    Names(Vec<String>),
    /// All its decisions.
    Decided(BotId),
    File(BotId, String),
    Removed(BotId, Vec<u64>),
    Overturned(String),
    Undone(feed::Undo, Option<u64>),
    Looked(Look),
    /// The orders have been still for a moment.
    Still,
}

const PAGE: u64 = 50;
/// How many events of a bot are remembered for its count.
const NEWS: usize = 200;

#[derive(Default)]
pub struct Area {
    show: Option<Show>,
    reading: [Reading; PARTS.len()],
    /// Counted up when a part is of something else: an earlier read's end isn't this one's.
    turn: [u64; PARTS.len()],
    /// Whether the history on show was read, and no event since was lost.
    caught_up: bool,
    news: HashMap<BotId, Vec<u64>>,
    /// The ids whose names were asked for.
    named: HashSet<String>,
    owns: HashMap<BotId, Owns>,
    /// Off the list here, and not yet at the hub. Kept: closing the app takes them off too, at the next start.
    hidden: Vec<Off>,
    /// Those of them that can't be taken back any more, and that the hub couldn't be told.
    late: Vec<Off>,
    /// The titles of ids, to be kept.
    titles: BTreeMap<String, String>,
    /// Whether what was kept was read, and of which parts.
    woken: bool,
    shown: HashSet<String>,
    /// The orders changed a moment ago.
    stirred: bool,
}

/// What a bot has of what its chat's words name.
#[derive(Default)]
struct Owns {
    decisions: HashSet<String>,
    reading: Reading,
    /// Whether the decisions were read since the connection came.
    read: bool,
    /// Decisions that were asked for and aren't among them.
    missing: Vec<String>,
    /// The files asked for.
    files: HashSet<String>,
}

type At<'a> = &'a mut dyn Desk<Area>;

/// What a part is of; `None` while it isn't on show.
fn subject(show: &Show, part: Part) -> Option<(Option<feed::Kind>, Who)> {
    match part {
        Part::List | Part::Memory => Some((None, None)),
        Part::Asks => show.asks.then_some((None, None)),
        Part::Decisions => show.decisions.then_some((None, None)),
        Part::History => show.history.as_ref().map(|h| (h.only, None)),
        Part::Letters => show.letters.as_ref().map(|l| (None, l.clone())),
    }
}

impl Area {
    fn read(&mut self, desk: At, part: Part) {
        let Some(show) = self.show.clone() else {
            return;
        };
        if subject(&show, part).is_some() && self.reading[part as usize].want() {
            self.fly(desk, part, show);
        }
    }

    fn fly(&mut self, desk: At, part: Part, show: Show) {
        let bot = id_json(&show.bot);
        let of = Obj::new().raw("projectRef", &bot);
        let (tool, input) = match part {
            Part::List => ("checklist_get", of.end()),
            Part::Asks => ("project_asks", Obj::new().raw("project", &bot).end()),
            Part::Decisions => ("decisions_list", of.num("limit", 500).end()),
            Part::History => ("events_list", events(&show, None)),
            Part::Letters => ("agent_messages", messages(&show, None)),
            Part::Memory => ("memory_get", of.end()),
        };
        let tag = Tag::Read(part, self.turn[part as usize], show);
        desk.call(tool, &input, CALL_TIMEOUT, tag);
    }

    /// What the last run of this app left.
    fn wake(&mut self, desk: At) {
        if std::mem::replace(&mut self.woken, true) {
            return;
        }
        let kept = |name| desk.kept(name).unwrap_or_default();
        let (names, off) = (kept(NAMES), kept(REMOVING));
        if let Some(all) = Json::parse_str(&off).and_then(Vec::<Off>::wire) {
            self.hidden.extend(all.iter().cloned());
            self.late = all;
        }
        if let Some(all) = Json::parse_str(&names).and_then(Names::wire) {
            let all = all.names.into_iter().map(|n| (n.id, n.title));
            self.titles.extend(all);
            desk.say(Heard::Names(self.titles.clone().into_iter().collect()));
        }
    }

    /// Shows what was last read of a part, once, before it is read again.
    fn last(&mut self, desk: At, part: Part, show: &Show) {
        let Some(name) = part.kept(show) else {
            return;
        };
        if let Some(text) = desk.kept(&name).filter(|_| !self.shown.contains(&name))
            && let Some(json) = Json::parse_str(&text)
        {
            self.part(desk, part, show.clone(), Ok(json));
        }
        self.shown.insert(name);
    }

    fn show(&mut self, desk: At, show: Option<Show>) {
        let was = std::mem::replace(&mut self.show, show);
        let Some(show) = self.show.clone() else {
            return;
        };
        let same = was.as_ref().is_some_and(|w| w.bot == show.bot);
        if !same {
            let news = self.news.get(&show.bot).cloned().unwrap_or_default();
            desk.say(Heard::News(show.bot.clone(), news));
        }
        for part in PARTS {
            let now = subject(&show, part);
            let before = was.as_ref().and_then(|w| subject(w, part));
            // The hub said what else it can do since: there is more to read of the same.
            let types = |s: &Show| s.history.as_ref().map(|h| h.types.clone());
            let more = part == Part::History && was.as_ref().map(types) != Some(types(&show));
            if same && now == before && !(more && now.is_some()) {
                continue;
            }
            self.turn[part as usize] += 1;
            self.reading[part as usize] = Reading::default();
            if part == Part::History {
                self.caught_up = false;
            }
            self.last(desk, part, &show);
            // What the bot remembers is read once a line can be taken back.
            if part != Part::Memory {
                self.read(desk, part);
            }
        }
    }

    /// Asks the names of the ids in `texts` that weren't asked for yet.
    fn names<'a>(&mut self, desk: At, texts: impl IntoIterator<Item = &'a str>) {
        if self.show.as_ref().is_some_and(|s| s.names) {
            self.ask_names(desk, texts);
        }
    }

    fn ask_names<'a>(&mut self, desk: At, texts: impl IntoIterator<Item = &'a str>) {
        let mut new: Vec<String> = Vec::new();
        for id in texts.into_iter().flat_map(refs::asks) {
            if self.named.insert(id.into()) {
                new.push(id.into());
            }
        }
        for some in new.chunks(500) {
            let input = Obj::new().strs("ids", some.iter().map(|s| &**s)).end();
            desk.call("names_get", &input, CALL_TIMEOUT, Tag::Names(some.into()));
        }
    }

    fn own(&mut self, desk: At, bot: BotId, ids: Vec<String>) {
        let has = self.owns.entry(bot.clone()).or_default();
        let (files, decisions): (Vec<_>, Vec<_>) = ids.into_iter().partition(|id| id.starts_with('F'));
        for id in files {
            if has.files.insert(id.clone()) {
                // One byte, for its name.
                let input = Obj::new()
                    .raw("projectRef", &id_json(&bot))
                    .str("attachmentId", &id)
                    .num("offset", 0)
                    .num("length", 1);
                desk.call("attachment_get", &input.end(), CALL_TIMEOUT, Tag::File(bot.clone(), id));
            }
        }
        if !decisions.is_empty() {
            has.missing.extend(decisions);
            if has.read {
                self.owned(desk, bot);
            } else {
                self.read_decided(desk, bot);
            }
        }
    }

    fn read_decided(&mut self, desk: At, bot: BotId) {
        let has = self.owns.entry(bot.clone()).or_default();
        if has.reading.want() {
            let input = Obj::new().raw("projectRef", &id_json(&bot)).num("limit", 500).end();
            desk.call("decisions_list", &input, CALL_TIMEOUT, Tag::Decided(bot));
        }
    }

    /// Says which of the decisions asked for the bot has. The others may still be recorded.
    fn owned(&mut self, desk: At, bot: BotId) {
        let Some(has) = self.owns.get_mut(&bot) else {
            return;
        };
        let missing = std::mem::take(&mut has.missing);
        let (found, missing) = missing.into_iter().partition(|id| has.decisions.contains(id));
        has.missing = missing;
        let found: Vec<String> = found;
        if !found.is_empty() {
            desk.say(Heard::Owned(bot, found.into_iter().map(|id| (id, None)).collect()));
        }
    }

    /// What agents and orders are called: said, and kept for the next start.
    fn called(&mut self, desk: At, names: Vec<(String, String)>) {
        if names.is_empty() {
            return;
        }
        self.titles.extend(names.iter().cloned());
        let one = |(id, title): (&String, &String)| Obj::new().str("id", id).str("title", title).end();
        let all: Vec<_> = self.titles.iter().map(one).collect();
        desk.keep(NAMES, &format!(r#"{{"names":[{}]}}"#, all.join(",")));
        desk.say(Heard::Names(names));
    }

    fn part(&mut self, desk: At, part: Part, show: Show, got: Got<Json<'_>>) {
        let bot = show.bot.clone();
        match part {
            Part::List => {
                let got = typed::<List>(got).map(|list| self.left(&bot, list));
                if let Ok(list) = &got {
                    let agent = |i: &Todo| i.link.as_ref().and_then(|l| l.agent.clone());
                    let agents: Vec<_> = list.items.iter().filter_map(agent).collect();
                    let said = list.items.iter().map(|i| &*i.text);
                    self.names(desk, said.chain(agents.iter().map(|id| &**id)));
                }
                desk.say(Heard::List(bot, got));
            }
            Part::Asks => {
                let got = typed::<Asks>(got);
                if let Ok(asks) = &got {
                    let said = |a: &Asked| {
                        let heads = a.orders.iter().filter_map(|o| o.headline.clone());
                        heads.chain([a.text.clone()]).collect::<Vec<_>>()
                    };
                    let said: Vec<_> = asks.asks.iter().flat_map(said).collect();
                    self.names(desk, said.iter().map(|s| &**s));
                }
                desk.say(Heard::Asks(bot, got));
            }
            Part::Decisions => {
                let got = typed::<Decisions>(got);
                if let Ok(d) = &got {
                    let why = |d: &Decision| d.retired.as_ref().and_then(|r| r.why.clone());
                    let said = |d: &Decision| [Some(d.value.clone()), d.why.clone(), why(d)];
                    let said: Vec<_> = d.decisions.iter().flat_map(said).flatten().collect();
                    self.names(desk, said.iter().map(|s| &**s));
                }
                let got = got.map(|d| (decisions::threads(&d), d.truncated));
                desk.say(Heard::Decisions(bot, got));
            }
            Part::History => self.history(desk, show, None, got),
            Part::Letters => self.letters(desk, show, None, got),
            Part::Memory => {
                // Without it a change is still taken back whole; only its parts can't be shown.
                if let Ok(memory) = typed::<Memory>(got) {
                    desk.say(Heard::Changes(bot, memory.changes));
                }
            }
        }
    }

    fn history(&mut self, desk: At, show: Show, before: Option<u64>, got: Got<Json<'_>>) {
        let mut last = None;
        let got = got.and_then(|page| {
            let more = typed::<Events>(Ok(page))?.more;
            let events = page.get("events").and_then(Json::items);
            let events: Vec<_> = events.into_iter().flatten().collect();
            last = events.last().and_then(|e| e.get("seq")?.u64());
            let lines = events.into_iter().filter_map(|e| feed::line(e, &show.bot));
            Ok((lines.collect::<Vec<_>>(), more && last.is_some()))
        });
        if let Ok((lines, _)) = &got {
            self.met(desk, lines);
        }
        desk.say(Heard::History {
            bot: show.bot,
            only: show.history.and_then(|h| h.only),
            before,
            got,
            last,
        });
    }

    /// Lines to be shown: what else has to be read for them.
    fn met(&mut self, desk: At, lines: &[feed::Line]) {
        let said = lines.iter().flat_map(|l| {
            // A line says one of several it went to; the run it is folded into says all.
            let all = match &l.run {
                Some(feed::Run::Messages(all)) => &all[..],
                _ => &[],
            };
            [&*l.text, &*l.detail].into_iter().chain(all.iter().map(|id| &**id))
        });
        self.names(desk, said);
        let rule = |l: &feed::Line| match &l.undo {
            Some(undo) => undo.of != feed::Undoes::Setup,
            None => l.undoes.is_some(),
        };
        if lines.iter().any(rule) {
            self.read(desk, Part::Memory);
        }
    }

    fn letters(&mut self, desk: At, show: Show, before: Option<String>, got: Got<Json<'_>>) {
        let got = typed::<Letters>(got);
        if let Ok(letters) = &got {
            let (mut said, mut new) = (Vec::new(), BTreeMap::new());
            for m in &letters.messages {
                said.push(&*m.text);
                let all = m.to.iter().map(|t| (&t.agent, &t.title));
                for (id, title) in all.chain([(&m.from.agent, &m.from.title)]) {
                    match title {
                        Some(title) if self.titles.get(id) != Some(title) => {
                            new.insert(id.clone(), title.clone());
                        }
                        Some(_) => {}
                        None => said.push(id),
                    }
                }
                said.extend(m.to.iter().filter_map(|t| t.detail.as_deref()));
            }
            self.called(desk, new.into_iter().collect());
            self.names(desk, said);
        }
        desk.say(Heard::Letters {
            bot: show.bot,
            of: show.letters.flatten(),
            before,
            got,
        });
    }

    /// The list without what was taken off here.
    fn left(&self, bot: &BotId, mut list: List) -> List {
        let hidden = self.hidden.iter().filter(|h| h.bot == *bot);
        let hidden: Vec<_> = hidden.flat_map(|h| &h.ids).collect();
        list.items.retain(|i| !hidden.contains(&&i.id));
        list
    }

    fn hide(&mut self, desk: At, off: Off) {
        self.hidden.push(off);
        self.keep_hidden(desk);
    }

    fn unhide(&mut self, desk: At, bot: &BotId, ids: &[u64]) {
        for off in self.hidden.iter_mut().filter(|h| h.bot == *bot) {
            off.ids.retain(|id| !ids.contains(id));
        }
        self.hidden.retain(|h| !h.ids.is_empty());
        self.keep_hidden(desk);
    }

    fn keep_hidden(&self, desk: At) {
        let one = |off: &Off| {
            Obj::new()
                .raw("bot", &id_json(&off.bot))
                .raw("ids", &numbers(&off.ids))
                .end()
        };
        let all: Vec<_> = self.hidden.iter().map(one).collect();
        let text = format!("[{}]", all.join(","));
        desk.keep(REMOVING, if all.is_empty() { "" } else { &text });
    }

    fn remove(&mut self, desk: At, bot: BotId, ids: Vec<u64>) {
        // The hub takes fifty at once, which is all a list can hold.
        let input = Obj::new()
            .raw("projectRef", &id_json(&bot))
            .raw("ids", &numbers(&ids))
            .end();
        let tag = Tag::Removed(bot, ids);
        desk.call("checklist_remove", &input, CALL_TIMEOUT, tag);
    }

    fn shown(&self) -> Option<&BotId> {
        self.show.as_ref().map(|s| &s.bot)
    }
}

fn numbers(ids: &[u64]) -> String {
    let all: Vec<_> = ids.iter().map(u64::to_string).collect();
    format!("[{}]", all.join(","))
}

fn events(show: &Show, before: Option<u64>) -> String {
    let (types, only) = match &show.history {
        Some(h) => (&*h.types, h.only),
        None => (&[][..], None),
    };
    Obj::new()
        .raw("projectRef", &id_json(&show.bot))
        .strs("types", types.iter().copied())
        .bool("hubWide", feed::hub_wide(only))
        .num("limit", PAGE)
        .maybe(before, |o, seq| o.num("before", seq))
        .end()
}

fn messages(show: &Show, before: Option<&str>) -> String {
    Obj::new()
        .raw("projectRef", &id_json(&show.bot))
        .num("limit", PAGE)
        .maybe(show.letters.as_ref().and_then(|l| l.as_deref()), |o, id| {
            o.str("taskId", id)
        })
        .maybe(before, |o, id| o.str("before", id))
        .end()
}

/// An answer this app can't read is an error to say, not an empty list.
fn typed<T: Wire>(got: Got<Json<'_>>) -> Got<T> {
    let strange = || CallError {
        code: "invalid".into(),
        message: "The workspace answered with something this app can’t read.".into(),
        fix: Some("Update fleetd.".into()),
        reason: None,
    };
    got.and_then(|j| T::wire(j).ok_or_else(strange))
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: At, ask: Ask) {
        self.wake(desk);
        match ask {
            Ask::Show(show) => self.show(desk, show),
            Ask::Again(bot) if self.shown() == Some(&bot) => {
                PARTS[..5].iter().for_each(|p| self.read(desk, *p));
            }
            Ask::Again(_) => {}
            Ask::Name(ids) => self.ask_names(desk, ids.iter().map(|id| &**id)),
            Ask::Own(bot, ids) => self.own(desk, bot, ids),
            Ask::Before(seq) => {
                if let Some(show) = self.show.clone().filter(|s| s.history.is_some()) {
                    let input = events(&show, Some(seq));
                    let tag = Tag::Before(seq, show);
                    desk.call("events_list", &input, CALL_TIMEOUT, tag);
                }
            }
            Ask::LettersBefore(id) => {
                if let Some(show) = self.show.clone().filter(|s| s.letters.is_some()) {
                    let input = messages(&show, Some(&id));
                    let tag = Tag::LettersBefore(id, show);
                    desk.call("agent_messages", &input, CALL_TIMEOUT, tag);
                }
            }
            Ask::Hide(bot, ids) => self.hide(desk, Off { bot, ids }),
            Ask::Keep(bot, ids) => {
                self.unhide(desk, &bot, &ids);
                // It may have been read without them meanwhile.
                if self.shown() == Some(&bot) {
                    self.read(desk, Part::List);
                }
            }
            Ask::Remove(bot, ids) => self.remove(desk, bot, ids),
            Ask::Overturn {
                decision,
                value,
                why,
            } => {
                let input = Obj::new()
                    .str("decisionId", &decision)
                    .maybe(value.as_deref(), |o, v| o.str("value", v))
                    .str("why", &why)
                    .end();
                let tag = Tag::Overturned(decision);
                desk.call("decisions_overturn", &input, CALL_TIMEOUT, tag);
            }
            Ask::Undo(bot, undo, item) => {
                let input = Obj::new()
                    .raw("projectRef", &id_json(&bot))
                    .str("messageId", &undo.id)
                    .maybe(item, |o, n| o.num("item", n))
                    .end();
                let tool = match undo.of {
                    feed::Undoes::Setup => "project_setup_undo",
                    _ => "memory_undo",
                };
                desk.call(tool, &input, CALL_TIMEOUT, Tag::Undone(undo, item));
            }
            Ask::Look { bot, look, aside } => {
                let input = Obj::new()
                    .raw("projectRef", &id_json(&bot))
                    .str("messageId", &look.message)
                    .maybe(aside.then_some(true), |o, on| o.bool("dismissed", on))
                    .end();
                desk.call("chat_nudge_clear", &input, CALL_TIMEOUT, Tag::Looked(look));
            }
        }
    }

    fn answer(&mut self, desk: At, tag: Tag, got: Got<Json<'_>>) {
        match tag {
            Tag::Read(part, turn, show) => {
                let i = part as usize;
                if part == Part::History && self.turn[i] == turn {
                    self.caught_up |= got.is_ok();
                }
                if let (Ok(json), Some(name)) = (&got, part.kept(&show)) {
                    desk.keep(&name, json.raw());
                }
                self.part(desk, part, show, got);
                if self.turn[i] == turn
                    && self.reading[i].came()
                    && let Some(show) = self.show.clone()
                {
                    self.fly(desk, part, show);
                }
            }
            Tag::Before(seq, show) => self.history(desk, show, Some(seq), got),
            Tag::LettersBefore(id, show) => self.letters(desk, show, Some(id), got),
            Tag::Names(ids) => match typed::<Names>(got) {
                Ok(all) => {
                    let names = all.names.into_iter().map(|n| (n.id, n.title));
                    self.called(desk, names.collect());
                }
                Err(_) => ids.iter().for_each(|id| {
                    self.named.remove(id);
                }),
            },
            Tag::Decided(bot) => {
                let has = self.owns.entry(bot.clone()).or_default();
                if let Ok(all) = typed::<Decisions>(got) {
                    has.decisions = all.decisions.into_iter().map(|d| d.id).collect();
                    has.read = true;
                }
                if has.reading.came() {
                    self.read_decided(desk, bot.clone());
                }
                self.owned(desk, bot);
            }
            Tag::File(bot, id) => match typed::<FileIn>(got) {
                Ok(f) => {
                    let file = File {
                        attachment: id.clone(),
                        name: f.name,
                        bytes: f.bytes,
                        mime: f.mime,
                    };
                    desk.say(Heard::Owned(bot, vec![(id, Some(file))]));
                }
                // Not one of its files stays words. Without a connection it is asked again.
                Err(e) if e.code == "not_found" => {}
                Err(_) => {
                    if let Some(has) = self.owns.get_mut(&bot) {
                        has.files.remove(&id);
                    }
                }
            },
            Tag::Removed(bot, ids) => {
                // Said again once there is a connection.
                if got.as_ref().is_err_and(|e| e.code == CallError::offline().code) {
                    return self.late.push(Off { bot, ids });
                }
                self.unhide(desk, &bot, &ids);
                let got = typed::<List>(got).map(|list| self.left(&bot, list));
                desk.say(Heard::Removed(bot, ids, got));
            }
            Tag::Overturned(id) => {
                let got = got.map(|_| ());
                if got.is_ok() {
                    self.read(desk, Part::Decisions);
                }
                desk.say(Heard::Overturned(id, got));
            }
            Tag::Undone(undo, item) => {
                let got = got.map(|_| ());
                if got.is_ok() && undo.of != feed::Undoes::Setup {
                    self.read(desk, Part::Memory);
                }
                desk.say(Heard::Undone(undo, item, got));
            }
            Tag::Looked(look) => {
                if got.is_err() {
                    desk.say(Heard::Unseen(look));
                }
            }
            Tag::Still => {}
        }
    }

    fn event(&mut self, desk: At, kind: &str, event: Json<'_>) {
        // An order of another bot may be one this lead asked for.
        if kind.starts_with("workstream.")
            && self.show.as_ref().is_some_and(|s| s.asks)
            && !std::mem::replace(&mut self.stirred, true)
        {
            desk.later(Duration::from_secs(1), Tag::Still);
        }
        let whose = |key| event.get(key).and_then(Json::str);
        let bot = match (whose("machineId"), whose("projectId")) {
            (Some(machine), Some(project)) => BotId {
                machine: machine.into(),
                project: project.into(),
            },
            _ => match self.shown() {
                Some(bot) => bot.clone(),
                None => return,
            },
        };
        if kind == "decision.recorded" && self.owns.get(&bot).is_some_and(|o| !o.missing.is_empty()) {
            self.read_decided(desk, bot.clone());
        }
        let ours = self.shown() == Some(&bot);
        if let Some(line) = feed::line(event, &bot) {
            let news = self.news.entry(bot.clone()).or_default();
            news.push(line.seq);
            if news.len() > NEWS {
                news.remove(0);
            }
            if ours {
                if self.show.as_ref().is_some_and(|s| s.history.is_some()) {
                    self.met(desk, std::slice::from_ref(&line));
                }
                desk.say(Heard::Line(bot, Box::new(line)));
            }
        }
        if !ours {
            return;
        }
        match kind {
            "checklist.changed" => self.read(desk, Part::List),
            "decision.recorded" | "decision.retired" => self.read(desk, Part::Decisions),
            "agent.messaged" | "agent.message_updated" => self.read(desk, Part::Letters),
            "memory.changed" if self.turn[Part::Memory as usize] > 0 => {
                if self.show.as_ref().is_some_and(|s| s.history.is_some()) {
                    self.read(desk, Part::Memory);
                }
            }
            kind if kind.starts_with("steer.") => self.read(desk, Part::Letters),
            _ => {}
        }
    }

    fn connected(&mut self, desk: At, resumed: bool) {
        self.wake(desk);
        for has in self.owns.values_mut() {
            (has.read, has.reading) = (false, Reading::default());
        }
        for off in std::mem::take(&mut self.late) {
            self.remove(desk, off.bot, off.ids);
        }
        self.reading = Default::default();
        self.turn.iter_mut().for_each(|t| *t += 1);
        self.caught_up &= resumed;
        for part in PARTS {
            // The events that were missed follow by themselves, what was before them doesn't.
            if part != Part::Memory && !(self.caught_up && part == Part::History) {
                self.read(desk, part);
            }
        }
    }

    fn back(&mut self, desk: At, _: Tag) {
        self.stirred = false;
        self.read(desk, Part::Asks);
    }
}

pub const CALLS: &[&str] = &[
    "agent_messages",
    "attachment_get",
    "chat_nudge_clear",
    "checklist_get",
    "checklist_remove",
    "decisions_list",
    "decisions_overturn",
    "events_list",
    "memory_get",
    "chat_nudge_clear",
    "memory_undo",
    "names_get",
    "project_asks",
    "project_setup_undo",
];

pub fn shapes() -> Vec<Shape> {
    vec![
        List::shape(),
        Asks::shape(),
        Decisions::shape(),
        Letters::shape(),
        Events::shape(),
        Names::shape(),
        FileIn::shape(),
        Memory::shape(),
    ]
}
