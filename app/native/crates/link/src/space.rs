//! One workspace, as this app knows it: what the hub sent, what the store kept, and what the window shows of them.
//! Everything here runs on the connection's thread. A frame changes the state; `settled`, once all that had arrived is
//! in, tells the window what is different, so a burst is one repaint.
//!
//! The rules are today's app's (`renderer/src/data/effects.ts`, `shell/reads.ts`, `shell/latest.ts`, `chat/merge.ts`).
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::b64;
use crate::calls;
use crate::calls::alerts::Alerts;
use crate::calls::approvals::{Done, Heard};
use crate::chat::{self, Answer, People as _, Stamp};
use crate::conn::{CALL_TIMEOUT, CallError, Io};
use crate::json::{Json, Obj};
use crate::model::{
    self, Bot, BotId, Command, Event, Look, Machine, Message, Notice, Open, Section, Stop, Tone,
    Turn, Wants,
};
use crate::outbox::{Outbox, Step};
use crate::row::{Row, id_json, latest_of, lineless};
use crate::shapes::*;
use crate::store::{Page, Size, Store};
use crate::wire::{Time, Wire};

pub type Emit = Arc<dyn Fn(Event) + Send + Sync>;

const PAGE: usize = 50;
/// Newest messages read for a bot's line, and once more when none of them is one.
const LOOK: usize = 2;
const LOOK_AGAIN: usize = 10;
const LOOKS: usize = 4;
const SAVE_AFTER: Duration = Duration::from_secs(5);
const READS_EVERY: Duration = Duration::from_secs(1);
const READS_MOST: usize = 2000;
const STATUS_FIRST: Duration = Duration::from_millis(100);
const STATUS_EVERY: Duration = Duration::from_secs(1);
const QUIET_AFTER: Duration = Duration::from_secs(5);
const PINS: usize = 9;
/// The longest side of a picture as it is shown.
const PREVIEW: u64 = 720;
const FILE_TIMEOUT: Duration = Duration::from_secs(120);

/// What a call's answer is for.
pub enum Tag {
    Read(What),
    Status,
    /// A page of the open chat.
    Page(BotId, Part),
    /// One message an event named without carrying it.
    One(BotId),
    Line(BotId, usize),
    ReadsSet(Vec<Read>),
    Mine(What),
    Send(String),
    Piece(String),
    Image(String),
    Stop(BotId),
    StartNow(BotId),
    Restart(BotId),
    Work(BotId),
    Agents(BotId, Vec<model::Order>),
    /// A call made through a `Handle`; the requests' list is read by the rows too.
    Ext(bool, Done),
    /// An area's call, and which workspace it was for; `App` hands its answer over.
    Area(u64, calls::Tag),
}

/// What is read whole, on every connect and again when an event says it changed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum What {
    Info,
    People,
    Reads,
    Pins,
    Sections,
    Quiet,
}
const WHATS: [(What, &str); 6] = [
    (What::Info, "hub_info"),
    (What::People, "people_list"),
    (What::Reads, "chat_reads_get"),
    (What::Pins, "chat_pins_get"),
    (What::Sections, "chat_sections_get"),
    (What::Quiet, "fleetd_status"),
];

#[derive(Clone, Copy, Default)]
struct Reading {
    due: Option<Instant>,
    flying: bool,
    /// It changed while a read was on its way.
    again: bool,
    /// Read on this connection.
    fresh: bool,
}

/// Who is signed in, and the people of the workspace.
#[derive(Default)]
struct Names {
    me: Option<String>,
    all: BTreeMap<String, (String, Option<String>)>,
}

impl chat::People for Names {
    fn me(&self) -> Option<&str> {
        self.me.as_deref()
    }
    fn name(&self, id: &str) -> Option<&str> {
        self.all.get(id).map(|p| p.0.as_str())
    }
    fn picture(&self, id: &str) -> Option<String> {
        let avatar = self.all.get(id)?.1.as_deref()?;
        Some(format!("person/{id}/{avatar}"))
    }
}

struct Held {
    seq: u64,
    stamp: Stamp,
}

/// Which page of a chat.
#[derive(Clone, Debug)]
pub enum Part {
    Newest,
    Before(u64),
    After(u64),
    Around(String),
}

/// The chat on show: which messages the window has, not their words.
struct Chat {
    bot: BotId,
    index: Vec<Held>,
    more: bool,
    /// Where messages are missing between two that are held, by their seqs, in order.
    gaps: Vec<(u64, u64)>,
    /// A message to read the page around, once the newest page is here.
    seek: Option<String>,
    /// Its newest page has to be read, or is on its way.
    want: bool,
    flying: bool,
    /// The newest message held when that page was first wanted: a page that begins after it doesn't join.
    before: Option<u64>,
    humans: Vec<Answer>,
    /// Lead messages whose question is open, as the hub sent them.
    asks: Vec<(u64, String)>,
    /// When the lead's turn began, as far as was seen.
    turn: Option<i64>,
    /// The lead's newest whole message, for how long it took.
    last: Option<(u64, i64, String)>,
    /// The first seq the store has of it.
    kept: u64,
}

pub struct Space {
    store: Store,
    emit: Emit,
    names: Names,
    pub features: Vec<String>,
    machines: Vec<Machine>,
    rows: Vec<Row>,
    turns: BTreeMap<BotId, Turn>,
    turned: bool,
    pins: Vec<BotId>,
    sections: Vec<Section>,
    requests: Option<Vec<Request>>,
    quiet: Vec<(i64, i64)>,
    chat: Option<Chat>,
    /// Chats the store follows live, since their page was read on this connection.
    joined: HashMap<BotId, Size>,
    outbox: Outbox,
    alerts: Alerts,

    /// The snapshot of this connection has come, so calls may go.
    synced: bool,
    /// The first chat has been painted since the start, so the rest may load.
    painted: bool,
    readings: [Reading; WHATS.len()],
    status_due: Option<Instant>,
    status_read: Option<Instant>,
    /// Whose status changed; `None` in it is all of them.
    status_of: BTreeSet<Option<BotId>>,
    /// The hub's read marks.
    marks: HashMap<BotId, u64>,
    reads_due: Option<Instant>,
    lines: Vec<BotId>,
    looking: BTreeMap<BotId, bool>,
    images: BTreeMap<String, bool>,

    shown: Vec<Bot>,
    changed: bool,
    /// The workspace's whole list has just come.
    listed: bool,
    save_due: Option<Instant>,
    /// The person signed in reads differently now: the workspaces' line has to be told again.
    pub news: bool,
}

crate::wire! {
    Kept = "" {
        open "open": Option<BotId>,
        me "me": Option<String>,
        people "people": Vec<PersonIn>,
        machines "machines": Vec<MachineIn>,
        pins "pins": Vec<BotId>,
        sections "sections": Vec<SectionIn>,
        rows "bots": Vec<Row>,
    }
}

impl Space {
    /// The workspace as `dir` holds it.
    pub fn open(dir: PathBuf, emit: Emit) -> Self {
        let store = Store::open(dir);
        let kept = store.list();
        let kept = kept
            .as_deref()
            .and_then(Json::parse_str)
            .and_then(Kept::wire);
        let outbox = Outbox::load(&store);
        let mut space = Space {
            store,
            emit,
            names: Names::default(),
            features: Vec::new(),
            machines: Vec::new(),
            rows: Vec::new(),
            turns: BTreeMap::new(),
            turned: false,
            pins: Vec::new(),
            sections: Vec::new(),
            requests: None,
            quiet: Vec::new(),
            chat: None,
            joined: HashMap::new(),
            outbox,
            alerts: Alerts::default(),
            synced: false,
            painted: false,
            readings: Default::default(),
            status_due: None,
            status_read: None,
            status_of: BTreeSet::new(),
            marks: HashMap::new(),
            reads_due: None,
            lines: Vec::new(),
            looking: BTreeMap::new(),
            images: BTreeMap::new(),
            shown: Vec::new(),
            changed: false,
            listed: false,
            save_due: None,
            news: true,
        };
        if let Some(kept) = kept {
            space.names.me = kept.me;
            space.names.set(kept.people);
            space.machines = kept.machines.into_iter().map(machine).collect();
            space.rows = kept.rows;
            space.pins = kept.pins;
            space.sections = kept.sections.into_iter().map(section).collect();
            if let Some(bot) = kept.open {
                space.chat = Some(Chat::new(bot));
            }
        }
        space
    }

    pub fn dir(&self) -> &std::path::Path {
        self.store.dir()
    }

    /// What the store has, for the window: the list, then the chat that was open.
    pub fn tell(&mut self) {
        self.say(Event::Machines(self.machines.clone()));
        self.say(Event::Sections(self.sections.clone()));
        self.shown = self.bots();
        self.say(Event::Bots(self.shown.clone()));
        if let Some(chat) = self.chat.take() {
            self.say(Event::Opened(chat.bot.clone()));
            self.show(chat.bot);
        }
    }

    fn say(&self, event: Event) {
        (self.emit)(event);
    }

    pub fn me(&self) -> model::Person {
        let id = self.names.me.clone().unwrap_or_default();
        model::Person {
            name: self.names.name(&id).unwrap_or_default().into(),
            picture: self.names.picture(&id),
            id,
        }
    }

    fn row(&mut self, bot: &BotId) -> Option<&mut Row> {
        self.rows.iter_mut().find(|r| r.bot == *bot)
    }

    pub fn needs_you(&self) -> bool {
        self.shown.iter().any(Bot::waits)
    }

    fn bots(&self) -> Vec<Bot> {
        let mut all: Vec<Bot> = self
            .rows
            .iter()
            .map(|r| {
                let pin = self.pins.iter().position(|p| *p == r.bot);
                r.show(&self.names, self.requests.as_deref(), pin.map(|p| p as u32))
            })
            .collect();
        all.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.title.cmp(&b.title)));
        all
    }

    fn touch(&mut self) {
        self.changed = true;
        self.save_due.get_or_insert(Instant::now() + SAVE_AFTER);
    }

    // ---- What the person asks ----

    pub fn command(&mut self, io: &mut Io<Tag>, command: Command) {
        match command {
            Command::Open(bot) => {
                self.show(bot);
                self.touch();
            }
            Command::Older { bot, before } => self.older(io, bot, before),
            Command::Newer { bot, after } if self.shows(&bot) => {
                let input = history(&bot, &[("after", after), ("limit", PAGE as u64)]);
                io.call(
                    "chat_history",
                    &input,
                    CALL_TIMEOUT,
                    Tag::Page(bot, Part::After(after)),
                );
            }
            Command::Around { bot, message } => self.around(bot, message),
            Command::Seen { bot, seq } => {
                if let Some(row) = self.row(&bot)
                    && row.seen.is_none_or(|seen| seen < seq)
                {
                    row.seen = Some(seq);
                    self.reads_due.get_or_insert_with(Instant::now);
                    self.touch();
                }
            }
            Command::Pins(pins) => {
                if !self.readings[What::Pins as usize].fresh {
                    return self.not_yet("Pins");
                }
                self.pins = pins;
                self.pins.truncate(PINS);
                let pins: Vec<String> = self.pins.iter().map(id_json).collect();
                let input = format!(r#"{{"pins":[{}]}}"#, pins.join(","));
                io.call("chat_pins_set", &input, CALL_TIMEOUT, Tag::Mine(What::Pins));
                self.touch();
            }
            Command::Sections(sections) => {
                if !self.readings[What::Sections as usize].fresh {
                    return self.not_yet("Sections");
                }
                self.sections = sections;
                let input = format!(r#"{{"sections":{}}}"#, self.sections_json());
                let tag = Tag::Mine(What::Sections);
                io.call("chat_sections_set", &input, CALL_TIMEOUT, tag);
                self.touch();
            }
            Command::Stop(bot) => {
                let input = Obj::new()
                    .raw("projectRef", &id_json(&bot))
                    .str("clientRequestId", &random_id())
                    .end();
                io.call("chat_stop", &input, CALL_TIMEOUT, Tag::Stop(bot));
            }
            Command::StartNow(bot) => {
                let input = format!(r#"{{"projectRef":{}}}"#, id_json(&bot));
                io.call("chat_start_now", &input, CALL_TIMEOUT, Tag::StartNow(bot));
            }
            Command::Restart(bot) => {
                let input = Obj::new()
                    .str("machineId", &bot.machine)
                    .str("projectId", &bot.project)
                    .raw("leadRestart", "true")
                    .end();
                io.call("project_set", &input, CALL_TIMEOUT, Tag::Restart(bot));
            }
            Command::Send {
                bot,
                client_id,
                say,
            } => {
                let me = self.me();
                let mut message = self.outbox.put(&self.store, &bot, client_id, say);
                message.person = (!me.id.is_empty()).then_some(me);
                let message = Box::new(message);
                self.say(Event::Message { bot, message });
            }
            Command::Discard { client_id, .. } => self.outbox.drop(&self.store, &client_id),
            Command::Work(bot) => {
                let input = format!(r#"{{"projectRef":{}}}"#, id_json(&bot));
                io.call("orders_board", &input, CALL_TIMEOUT, Tag::Work(bot));
            }
            Command::Image { attachment } => match self.store.image(&attachment) {
                Some(bytes) => self.say(Event::Image { attachment, bytes }),
                None => {
                    self.images.entry(attachment).or_insert(false);
                }
            },
            _ => {}
        }
    }

    fn not_yet(&mut self, what: &str) {
        self.say(Event::Failed(format!(
            "{what} can change once the workspace is connected."
        )));
        self.say(Event::Sections(self.sections.clone()));
        self.say(Event::Bots(self.shown.clone()));
    }

    /// Shows a chat: its stored page now, the hub's once it can be asked.
    fn show(&mut self, bot: BotId) {
        let page = self.store.page(&bot, u64::MAX, PAGE);
        let empty = self
            .rows
            .iter()
            .find(|r| r.bot == bot)
            .is_some_and(|r| r.last_seq == 0);
        let mut chat = Chat::new(bot.clone());
        chat.kept = page.iter().next().map_or(u64::MAX, |p| p.0);
        chat.more = if chat.kept == u64::MAX {
            !empty
        } else {
            page.more
        };
        self.chat = Some(chat);
        let read: Vec<_> = page.iter().filter_map(|(_, json)| parsed(json)).collect();
        let messages = self.take(read, false, &mut Vec::new(), &mut Vec::new());
        let more = self.chat.as_mut().is_some_and(|c| {
            c.want();
            c.more
        });
        self.say(Event::Page {
            bot: bot.clone(),
            messages,
            more,
        });
        for mut message in self.outbox.waiting(&bot) {
            message.person = Some(self.me()).filter(|me| !me.id.is_empty());
            let message = Box::new(message);
            self.say(Event::Message {
                bot: bot.clone(),
                message,
            });
        }
    }

    fn older(&mut self, io: &mut Io<Tag>, bot: BotId, before: u64) {
        if !self.shows(&bot) {
            return;
        }
        let page = self.store.page(&bot, before, PAGE);
        self.stored(&bot, &page, before - 1);
        let input = history(&bot, &[("before", before), ("limit", PAGE as u64)]);
        let tag = Tag::Page(bot, Part::Before(before));
        io.call("chat_history", &input, CALL_TIMEOUT, tag);
    }

    /// The page around a message: from what is kept here when it holds it, and the hub's in any case.
    fn around(&mut self, bot: BotId, message: String) {
        if !self.shows(&bot) {
            return;
        }
        let mut page = self.store.page(&bot, u64::MAX, usize::MAX);
        let is = |json: &str| {
            json.contains(&message) && parsed(json).is_some_and(|(_, m)| m.id == message)
        };
        let at = page.iter().position(|(_, json)| is(json));
        if let Some(at) = at {
            page.skip(at.saturating_sub(PAGE / 2));
            self.stored(&bot, &page, u64::MAX);
        }
        if let Some(chat) = &mut self.chat {
            chat.seek = Some(message);
        }
    }

    fn shows(&self, bot: &BotId) -> bool {
        self.chat.as_ref().is_some_and(|c| c.bot == *bot)
    }

    /// Messages of the store to show, all there are up to `to`.
    fn stored(&mut self, bot: &BotId, page: &Page, to: u64) {
        let read: Vec<_> = page.iter().filter_map(|(_, json)| parsed(json)).collect();
        let (Some(from), Some(chat)) = (read.first().map(|(_, m)| m.seq), &mut self.chat) else {
            return;
        };
        let gaps = chat.cover(from, to, page.more);
        let more = chat.more;
        let messages = self.take(read, false, &mut Vec::new(), &mut Vec::new());
        self.gaps(gaps);
        self.say(Event::Page {
            bot: bot.clone(),
            messages,
            more,
        });
    }

    /// Tells where messages are missing now, when that has `changed`.
    fn gaps(&self, changed: bool) {
        if let Some(chat) = self.chat.as_ref().filter(|_| changed) {
            self.say(Event::Gaps {
                bot: chat.bot.clone(),
                after: chat.gaps.iter().map(|g| g.0).collect(),
            });
        }
    }

    // ---- What the hub says ----

    pub fn ready(&mut self, features: Vec<String>) {
        if self.features != features {
            self.features = features;
            self.say(Event::Features(self.features.clone()));
        }
    }

    /// The link is gone, and what was asked over it.
    pub fn lost(&mut self) {
        self.synced = false;
    }

    pub fn snapshot(&mut self, snapshot: Json<'_>, resumed: bool) {
        self.synced = true;
        self.outbox.again();
        if self.rows.iter().any(|r| r.seen.is_some()) {
            self.reads_due = Some(Instant::now());
        }
        if resumed {
            for r in &mut self.readings {
                r.flying = false;
            }
            self.find_lines(false);
            return;
        }
        let list = |key: &str| {
            snapshot
                .get(key)
                .and_then(Json::items)
                .into_iter()
                .flatten()
        };
        let mut was: HashMap<BotId, Row> =
            self.rows.drain(..).map(|r| (r.bot.clone(), r)).collect();
        for project in list("projects").filter_map(ProjectIn::wire) {
            if project.archived.is_some() {
                continue;
            }
            let mut row = Row::of(project);
            if let Some(was) = was.remove(&row.bot) {
                row.keep(was);
            }
            self.rows.push(row);
        }
        for state in list("chats").filter_map(ChatState::wire) {
            self.turn(&state, None);
            if let Some(row) = self.row(&state.bot) {
                row.chat(state);
            }
        }
        let machines = list("machines").filter_map(MachineIn::wire).map(machine);
        self.machines = machines.collect();
        self.say(Event::Machines(self.machines.clone()));
        self.joined.clear();
        if let Some(chat) = &mut self.chat {
            chat.want();
            chat.flying = false;
        }
        let now = Instant::now();
        for (what, _) in WHATS {
            let due = if what == What::Quiet {
                now + QUIET_AFTER
            } else {
                now
            };
            self.readings[what as usize] = Reading {
                due: Some(due),
                ..Reading::default()
            };
        }
        self.status_of.insert(None);
        self.status_due = Some(now);
        self.listed = true;
        self.start_marks();
        self.find_lines(true);
        self.touch();
    }

    /// The rows whose newest messages have to be read. `pending`: also those a request's end may have changed.
    fn find_lines(&mut self, pending: bool) {
        let mut stale: Vec<(i64, BotId)> = self
            .rows
            .iter()
            .filter(|r| {
                r.stale()
                    || r.latest.is_none() && r.last_seq > 0
                    || pending && r.latest.as_ref().is_some_and(|l| l.pending)
            })
            .map(|r| (-r.last_at.max(r.active), r.bot.clone()))
            .collect();
        stale.sort();
        self.lines = stale.into_iter().map(|(_, bot)| bot).collect();
    }

    fn want_line(&mut self, bot: &BotId) {
        if let Some(again) = self.looking.get_mut(bot) {
            *again = true;
        } else if !self.lines.contains(bot) {
            self.lines.push(bot.clone());
        }
    }

    fn want(&mut self, what: What, after: Duration) {
        let r = &mut self.readings[what as usize];
        if r.flying {
            r.again = true;
        } else {
            r.due.get_or_insert(Instant::now() + after);
        }
    }

    pub fn event(&mut self, io: &mut Io<Tag>, event: Json<'_>) {
        let word = |key: &str| event.get(key).and_then(Json::str);
        let Some(kind) = word("type") else { return };
        let data = event.get("data").unwrap_or(Json::NULL);
        let bot = match (word("machineId"), word("projectId")) {
            (Some(m), Some(p)) => Some(BotId {
                machine: m.into(),
                project: p.into(),
            }),
            _ => BotId::wire(data.get("projectRef").unwrap_or(Json::NULL)),
        };
        let row = bot
            .as_ref()
            .and_then(|b| self.rows.iter().find(|r| r.bot == *b));
        let working = row.is_some_and(|r| r.working);
        if let Some(alert) = self.alerts.see(event, self.names.me(), working) {
            self.say(Event::Alert(alert));
        }
        match &*kind {
            "chat.message" => return self.message_event(io, data),
            "chat.waiting" => {
                let at = word("at")
                    .and_then(|t| Time::parse(&t))
                    .unwrap_or(Time::now());
                let Some(state) = ChatState::wire(data) else {
                    return;
                };
                if row.is_none() && !state.open.is_empty() {
                    io.resync();
                }
                return self.state(state, at.0);
            }
            "chat.activity" => {
                let Some(said) = Said::wire(data) else { return };
                let at = word("at").and_then(|t| Time::parse(&t));
                let at = at.unwrap_or(Time::now()).0;
                let turn = self.turns.entry(said.bot).or_default();
                if said.ends {
                    turn.over = turn.over.max(Some(at));
                }
                // A stop is the chat state's to say, and stands until that says it is over.
                let stopped = turn.notice.as_ref().is_some_and(|n| n.stop.is_some());
                if said.stop.is_none() && !stopped {
                    turn.notice = Some(Notice {
                        label: said.label,
                        detail: said.detail.unwrap_or_default(),
                        tone: tone(said.tone.as_deref()),
                        ends: said.ends,
                        at,
                        live: true,
                        stop: None,
                    });
                }
                self.turned = true;
                self.changed = true;
                return;
            }
            "chat.pins" | "chat.sections" | "chat.reads" => {
                let theirs = data.get("personId").and_then(Json::str);
                if self.names.me().is_none()
                    || theirs.is_none()
                    || theirs.as_deref() == self.names.me()
                {
                    let what = match &*kind {
                        "chat.pins" => What::Pins,
                        "chat.sections" => What::Sections,
                        _ => What::Reads,
                    };
                    self.want(what, Duration::ZERO);
                }
                return;
            }
            "people.changed" => {
                self.want(What::People, Duration::ZERO);
                self.want(What::Info, Duration::ZERO);
            }
            "project.clone_progress" => {
                if let Some(c) = Clone::wire(data) {
                    self.say(Event::Clone {
                        add_id: c.id,
                        phase: c.phase,
                        percent: c.percent,
                    });
                }
                return;
            }
            "project.added" | "project.removed" | "project.settings" | "machine.removed" => {
                io.resync()
            }
            _ => {}
        }
        if let Some(status) = kind.strip_prefix("machine.") {
            let known =
                word("machineId").and_then(|id| self.machines.iter_mut().find(|m| m.id == id));
            match (known, status) {
                (Some(m), "online" | "offline" | "degraded") if m.status != status => {
                    m.status = status.into();
                    self.say(Event::Machines(self.machines.clone()));
                    self.touch();
                }
                (Some(_), _) => {}
                (None, _) => io.resync(),
            }
        }
        if moves_status(&kind) {
            self.status_of.insert(bot);
            let now = Instant::now();
            let next = self.status_read.map_or(now, |r| r + STATUS_EVERY);
            self.status_due.get_or_insert(next.max(now + STATUS_FIRST));
        }
    }

    fn message_event(&mut self, io: &mut Io<Tag>, data: Json<'_>) {
        let Some(event) = MessageEvent::wire(data) else {
            return;
        };
        let bot = event.bot;
        let carried = data
            .get("message")
            .and_then(|raw| Some((raw, MessageIn::wire(raw)?)));
        let Some((raw, m)) = carried else {
            // Too large to come with its event.
            let input = history(&bot, &[("after", event.seq - 1), ("limit", 1)]);
            io.call("chat_history", &input, CALL_TIMEOUT, Tag::One(bot));
            if event.author == Who::Human {
                self.want(What::Reads, Duration::ZERO);
            }
            return;
        };
        self.message(bot, raw, m);
    }

    /// A new or changed message, from an event or a read of just it.
    fn message(&mut self, bot: BotId, raw: Json<'_>, m: MessageIn) {
        let streaming = m.state == State::Streaming;
        if m.mine(self.names.me())
            && let Some(id) = m.client()
        {
            self.outbox.arrived(&self.store, id);
        }
        let own = m.mine(self.names.me()) && self.names.me.is_some();
        if let Some(row) = self.rows.iter_mut().find(|r| r.bot == bot) {
            if m.visible() && m.seq > row.last_seq {
                row.last_seq = m.seq;
                row.last_at = m.created.0;
            }
            if own && row.seen.is_none_or(|s| s < m.seq) {
                row.seen = Some(m.seq);
            }
            let read = match &row.latest {
                None => !streaming,
                Some(before) => {
                    let next = latest_of(std::slice::from_ref(&m), Some(before));
                    let good = !next.text.is_empty() || before.text.is_empty();
                    if good {
                        row.latest = Some(next);
                    }
                    !good && !streaming
                }
            };
            if read {
                self.want_line(&bot);
            }
            self.touch();
        }
        // Words being written are never shown: they can still change, or go. The bot is at work until the whole comes.
        if streaming {
            return;
        }
        let open = self.chat.as_ref().is_some_and(|c| c.bot == bot);
        let (mut log, mut gone) = (Vec::new(), Vec::new());
        // From where messages are missing: shown, it would hide that.
        let far = self
            .chat
            .as_ref()
            .filter(|c| c.bot == bot && c.misses(m.seq));
        if let Some(chat) = far {
            if m.client().is_some() {
                // Only to take away the one that stood for it on its way.
                gone.push(m.seq);
                let message = Box::new(chat.draw(m, &self.names));
                let bot = bot.clone();
                self.say(Event::Message { bot, message });
            }
        } else if open {
            for message in self.take(vec![(raw, m)], true, &mut log, &mut gone) {
                self.say(Event::Message {
                    bot: bot.clone(),
                    message: Box::new(message),
                });
            }
            // What the store has begins at `kept`: further back it holds nothing, so that nothing in it is missing.
            let kept = self.chat.as_ref().map_or(0, |c| c.kept);
            log.retain(|(seq, _)| *seq >= kept);
        } else {
            log.push((m.seq, m.visible().then(|| raw.raw())));
        }
        if let Some(size) = self.joined.get_mut(&bot) {
            self.store.append(&bot, size, log.into_iter());
        }
        if !gone.is_empty() {
            self.say(Event::Gone { bot, seqs: gone });
        }
    }

    /// What a chat's state says of its turn. `at`: it is news of that time, in which a turn seen to stop has ended.
    fn turn(&mut self, state: &ChatState, at: Option<i64>) {
        let ran = self.rows.iter().any(|r| r.bot == state.bot && r.working);
        let stopped = at.filter(|_| ran && !state.working);
        let turn = self.turns.entry(state.bot.clone()).or_default();
        if state.working && !ran {
            turn.began = at;
        }
        turn.asleep = state.asleep;
        turn.said = state.idle.is_some();
        turn.ended = state
            .idle
            .as_ref()
            .map(|t| t.0)
            .max(stopped)
            .max(turn.ended);
        turn.over = state.over.as_ref().map(|t| t.0).max(turn.over);
        turn.order.clone_from(&state.order);
        let open = |o: &OpenIn| Open {
            message: o.message.clone(),
            kind: match &*o.kind {
                "command_approval" => Wants::Approval,
                "secret_request" => Wants::Secret,
                "memory_hold" => Wants::Memory,
                _ => Wants::Other,
            },
            person: o.asks.clone(),
        };
        turn.open = state.open.iter().map(open).collect();
        let look = |n: &NudgeIn| Look {
            message: n.message.clone(),
            at: n.at.0,
            reason: n.reason.clone(),
        };
        turn.looks = state.nudges.iter().map(look).collect();
        // A stop holds until the hub says it is over, whatever was said since.
        let stopped = state.notice.as_ref().is_some_and(|n| n.stop.is_some());
        if !stopped {
            turn.notice.take_if(|n| n.stop.is_some());
        }
        if let Some(n) = &state.notice
            && (stopped || turn.notice.as_ref().is_none_or(|was| was.at < n.at.0))
        {
            turn.notice = Some(Notice {
                label: n.label.clone(),
                detail: String::new(),
                tone: tone(Some(&n.tone)),
                ends: true,
                at: n.at.0,
                live: false,
                stop: n.stop.as_ref().map(|s| Stop {
                    line: s.line.clone(),
                    person: s.person.clone(),
                }),
            });
        }
        self.turned = true;
        self.changed = true;
    }

    fn state(&mut self, state: ChatState, at: i64) {
        let bot = state.bot.clone();
        let working = state.working;
        self.turn(&state, Some(at));
        if let Some(row) = self.row(&bot) {
            row.chat(state);
            if row.stale() {
                self.want_line(&bot);
            }
            self.touch();
        }
        let Some(chat) = self.chat.as_mut().filter(|c| c.bot == bot) else {
            return;
        };
        if working {
            chat.turn.get_or_insert(at);
            return;
        }
        // The turn is over: its last message took this long.
        let Some(since) = chat.turn.take() else {
            return;
        };
        let Some((_, said, json)) = chat.last.take() else {
            return;
        };
        if said < since || said > at + 2000 {
            return;
        }
        if let Some((_, m)) = parsed(&json) {
            let mut message = chat.draw(m, &self.names);
            message.took = at - since;
            self.say(Event::Message {
                bot,
                message: Box::new(message),
            });
        }
    }

    /// Takes copies of the open chat's messages, oldest first: the ones to show anew, what to write down, and the seqs
    /// that are no longer in the chat. A request that ends `live` in a chat that showed it stays there until the chat is
    /// read afresh, so its card says how it ended and nothing around it moves.
    fn take<'a>(
        &mut self,
        copies: Vec<(Json<'a>, MessageIn)>,
        live: bool,
        log: &mut Vec<(u64, Option<&'a str>)>,
        gone: &mut Vec<u64>,
    ) -> Vec<Message> {
        let Some(chat) = &mut self.chat else {
            return Vec::new();
        };
        let mut show = Vec::new();
        let mut answered = None;
        for (raw, m) in copies {
            if m.state == State::Streaming {
                continue;
            }
            let stamp = m.stamp();
            let place = chat.index.binary_search_by_key(&m.seq, |h| h.seq);
            if place.is_ok_and(|i| chat.index[i].stamp >= stamp) {
                continue;
            }
            log.push((m.seq, m.visible().then(|| raw.raw())));
            chat.asks.retain(|(seq, _)| *seq != m.seq);
            if !m.visible() {
                if let Ok(i) = place {
                    if live && (m.item.is_some() || m.import.is_some()) {
                        chat.index[i].stamp = stamp;
                        // No list of the hub's says how an import ended, as one does of requests.
                        if let Some(import) = &m.import
                            && let Some(request) = import.proposal.clone()
                        {
                            let now = import.now();
                            (self.emit)(Event::Card(Heard::Ended { request, now }));
                        }
                    } else {
                        chat.index.remove(i);
                        gone.push(m.seq);
                    }
                }
                continue;
            }
            let held = Held { seq: m.seq, stamp };
            match place {
                Ok(i) => chat.index[i] = held,
                Err(i) => chat.index.insert(i, held),
            }
            if let Some(a) = Answer::of(&m)
                && let Err(i) = chat.humans.binary_search_by_key(&a.seq, |h| h.seq)
            {
                answered = Some(answered.map_or(a.seq, |s: u64| s.max(a.seq)));
                chat.humans.insert(i, a);
            }
            if m.author == Who::Lead {
                if chat.last.as_ref().is_none_or(|l| l.0 <= m.seq) {
                    chat.last = Some((m.seq, m.created.0, raw.raw().into()));
                }
                if m.parts.iter().any(asks) {
                    chat.asks.push((m.seq, raw.raw().into()));
                }
            }
            show.push(m);
        }
        let mut out: Vec<Message> = Vec::with_capacity(show.len());
        // Questions these answer are drawn anew.
        if let Some(newest) = answered {
            let open = std::mem::take(&mut chat.asks);
            for (seq, json) in open {
                let shown = show.iter().any(|m| m.seq == seq);
                let read = (seq < newest).then(|| parsed(&json)).flatten();
                let message = read.map(|(_, m)| chat.draw(m, &self.names));
                let still = message
                    .as_ref()
                    .is_none_or(|m| m.parts.iter().any(|p| p.asks));
                out.extend(message.filter(|_| !shown && !still));
                if still {
                    chat.asks.push((seq, json));
                }
            }
        }
        for m in show {
            out.push(chat.draw(m, &self.names));
        }
        out.sort_by_key(|m| m.seq);
        out
    }

    // ---- Answers ----

    pub fn answer(&mut self, io: &mut Io<Tag>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        let dropped = matches!(&answer, Err(e) if e.code == "disconnected" || e.code == "offline");
        match tag {
            Tag::Read(what) => {
                let r = &mut self.readings[what as usize];
                r.flying = false;
                if std::mem::take(&mut r.again) || dropped {
                    r.due = Some(Instant::now());
                }
                if let Ok(json) = answer {
                    r.fresh = true;
                    self.read(what, json);
                }
            }
            Tag::Status => {
                if dropped {
                    self.status_of.insert(None);
                    self.status_due = Some(Instant::now());
                }
                let Some(status) = answer.ok().and_then(Status::wire) else {
                    return;
                };
                for s in status.rows.into_iter().chain(status.row) {
                    let blocked = (s.state == "blocked").then(|| s.reason.unwrap_or_default());
                    let turn = self.turns.entry(s.bot.clone()).or_default();
                    turn.moved = s.moved;
                    turn.blocked.clone_from(&blocked);
                    turn.fix = s.fix;
                    turn.paused = s.paused;
                    turn.warning = s.warning;
                    self.turned = true;
                    if let Some(row) = self.row(&s.bot) {
                        row.running = s.running;
                        row.blocked = blocked;
                    }
                }
                self.touch();
            }
            Tag::Page(bot, part) => self.page(bot, part, answer, dropped),
            Tag::One(bot) => {
                let Ok(json) = answer else { return };
                let messages = json.get("messages").and_then(Json::items);
                if let Some(raw) = messages.into_iter().flatten().next()
                    && let Some(m) = MessageIn::wire(raw)
                {
                    self.message(bot, raw, m);
                }
            }
            Tag::Line(bot, look) => self.line(io, bot, look, answer, dropped),
            Tag::ReadsSet(sent) => match answer {
                Ok(json) => {
                    for r in Reads::wire(json).map_or(sent, |r| r.reads) {
                        let mark = self.marks.entry(r.bot).or_default();
                        *mark = r.seq.max(*mark);
                    }
                }
                Err(_) => self.reads_due = Some(Instant::now() + READS_EVERY),
            },
            Tag::Mine(what) => {
                if let Err(e) = answer {
                    self.want(what, Duration::ZERO);
                    self.say(Event::Failed(e.message));
                }
            }
            Tag::Send(id) => match answer {
                Ok(json) => {
                    let bot = self.outbox.arrived(&self.store, &id);
                    if let (Some(raw), Some(bot)) = (json.get("message"), bot)
                        && let Some(m) = MessageIn::wire(raw)
                    {
                        let held = json.get("leadWaiting").and_then(Json::str);
                        let turn = self.turns.entry(bot.clone()).or_default();
                        turn.held = held.map(|why| (m.id.clone(), why.into_owned()));
                        self.turned = true;
                        self.changed = true;
                        self.message(bot, raw, m);
                    }
                }
                Err(e) => {
                    let failed = self.outbox.refused(&self.store, &id, e);
                    self.unsent(failed);
                }
            },
            Tag::Piece(id) => {
                let failed = self.outbox.stored(&self.store, &id, answer);
                self.unsent(failed);
            }
            Tag::Image(name) => self.image(name, answer, dropped),
            Tag::Stop(bot) => {
                if let Err(e) = answer {
                    self.say(Event::NotStopped(bot, unstopped(&e.code).into()));
                }
            }
            Tag::StartNow(bot) => {
                let result = answer.map_err(|e| e.message).map(|json| {
                    let started = json.get("started").is_some_and(|v| v.raw() == "true");
                    let next = json.get("next").and_then(Json::str);
                    let next = next.map(|n| n.trim().to_string());
                    let next = next.filter(|n| !n.is_empty());
                    (!started).then(|| next.unwrap_or_else(|| "Nothing to retry".into()))
                });
                self.say(Event::Asked(bot, result));
            }
            Tag::Restart(bot) => {
                let result = answer.map(|_| None).map_err(|e| e.message);
                self.say(Event::Asked(bot, result));
            }
            Tag::Work(bot) => {
                let Some(board) = answer.ok().and_then(Board::wire) else {
                    return;
                };
                let orders = board.orders.into_iter().map(order).collect();
                let input = format!(r#"{{"projectRef":{}}}"#, id_json(&bot));
                let tag = Tag::Agents(bot, orders);
                io.call("agents_list", &input, CALL_TIMEOUT, tag);
            }
            Tag::Agents(bot, orders) => {
                let agents = answer.ok().and_then(Agents::wire);
                let agents = agents.map_or(Vec::new(), |a| a.agents);
                self.say(Event::Work {
                    bot,
                    orders,
                    agents: agents.into_iter().map(agent).collect(),
                });
            }
            Tag::Ext(requests, done) => {
                if requests
                    && let Ok(json) = &answer
                    && let Some(all) = Requests::wire(*json)
                {
                    self.requests = Some(all.requests);
                    self.touch();
                }
                done(answer);
            }
            Tag::Area(..) => {}
        }
    }

    fn unsent(&mut self, failed: Option<(BotId, Message)>) {
        if let Some((bot, mut message)) = failed {
            message.person = Some(self.me()).filter(|me| !me.id.is_empty());
            let message = Box::new(message);
            self.say(Event::Message { bot, message });
        }
    }

    fn read(&mut self, what: What, json: Json<'_>) {
        match what {
            What::Info => {
                let Some(me) = Me::wire(json).and_then(|i| i.me) else {
                    return;
                };
                let known = self.names.me.replace(me.id.clone()) == Some(me.id.clone());
                let new = (me.name, me.avatar);
                if self.names.all.get(&me.id) != Some(&new) || !known {
                    self.names.all.insert(me.id, new);
                    self.news = true;
                    self.start_marks();
                    self.repaint();
                }
            }
            What::People => {
                let Some(all) = People::wire(json) else {
                    return;
                };
                let was = std::mem::take(&mut self.names.all);
                self.names.set(all.people);
                if self.names.all != was {
                    self.news = true;
                    self.repaint();
                }
            }
            What::Reads => {
                let Some(all) = Reads::wire(json) else { return };
                self.marks = all.reads.into_iter().map(|r| (r.bot, r.seq)).collect();
                self.start_marks();
            }
            What::Pins => {
                let Some(all) = PinsIn::wire(json) else {
                    return;
                };
                self.pins = all.pins;
                self.touch();
            }
            What::Sections => {
                let Some(all) = SectionsIn::wire(json) else {
                    return;
                };
                let all: Vec<_> = all.sections.into_iter().map(section).collect();
                if self.sections != all {
                    self.sections = all;
                    self.say(Event::Sections(self.sections.clone()));
                    self.touch();
                }
            }
            What::Quiet => {
                let notify = HubStatus::wire(json).and_then(|s| s.notify);
                let quiet = notify.map_or(Vec::new(), |n| n.quiet);
                let quiet: Vec<_> = quiet.into_iter().map(|w| (w.from.0, w.to.0)).collect();
                // The windows named are over: there are later ones.
                if let Some(last) = quiet.iter().map(|w| w.1).max() {
                    let left = (last - Time::now().0).max(60_000) as u64;
                    self.readings[what as usize].due =
                        Some(Instant::now() + Duration::from_millis(left));
                }
                if self.quiet != quiet {
                    self.quiet = quiet;
                    self.say(Event::Quiet(self.quiet.clone()));
                }
            }
        }
    }

    /// A chat's read mark is the later of the hub's and this computer's; one neither has starts as read.
    fn start_marks(&mut self) {
        if !self.readings[What::Reads as usize].fresh || self.names.me.is_none() {
            return;
        }
        for row in &mut self.rows {
            row.seen = match (self.marks.get(&row.bot), row.seen) {
                (None, None) => Some(row.last_seq),
                (hub, mine) => hub.copied().max(mine),
            };
        }
        self.reads_due.get_or_insert_with(Instant::now);
        self.touch();
    }

    /// Names or pictures changed: the open chat's messages of people are drawn anew.
    fn repaint(&mut self) {
        self.touch();
        let Some(chat) = &self.chat else { return };
        let page = self.store.page(&chat.bot, u64::MAX, usize::MAX);
        let messages: Vec<Message> = page
            .iter()
            .filter(|(seq, _)| chat.index.binary_search_by_key(seq, |h| h.seq).is_ok())
            .filter_map(|(_, json)| parsed(json))
            .filter(|(_, m)| m.person.is_some())
            .map(|(_, m)| chat.draw(m, &self.names))
            .collect();
        if !messages.is_empty() {
            self.say(Event::Page {
                bot: chat.bot.clone(),
                messages,
                more: chat.more,
            });
        }
    }

    fn page(&mut self, bot: BotId, part: Part, answer: Result<Json<'_>, CallError>, dropped: bool) {
        let Some(chat) = self.chat.as_mut().filter(|c| c.bot == bot) else {
            return;
        };
        let newest = matches!(part, Part::Newest);
        if newest {
            chat.flying = false;
            chat.want &= dropped;
        }
        let answer = answer.and_then(|j| {
            let odd = || CallError::new("invalid", "The workspace sent no page.".into());
            Ok((j, Hist::wire(j).ok_or_else(odd)?))
        });
        let (json, hist) = match answer {
            Ok(read) => read,
            Err(why) => {
                if let Part::Around(message) = part {
                    // Asked again once the link is back, unless another is wanted by then.
                    if dropped {
                        chat.seek.get_or_insert(message);
                        return;
                    }
                    let why = model::Trouble {
                        code: why.code,
                        message: why.message,
                        fix: why.fix,
                    };
                    return self.say(Event::NotFound { bot, message, why });
                }
                if !dropped || !newest {
                    let more = chat.more;
                    self.say(Event::Page {
                        bot,
                        messages: Vec::new(),
                        more,
                    });
                }
                return;
            }
        };
        let copies: Vec<_> = json
            .get("messages")
            .and_then(Json::items)
            .into_iter()
            .flatten()
            .filter_map(|raw| Some((raw, MessageIn::wire(raw)?)))
            .collect();
        let seqs: Vec<u64> = copies.iter().map(|(_, m)| m.seq).collect();
        let first = seqs.first().copied().unwrap_or(u64::MAX);
        let joins = !newest || chat.before.is_some_and(|b| first <= b.saturating_add(1));
        let (mut log, mut gone) = (Vec::new(), Vec::new());
        // Held, and not in the page where it would be: gone. Before a page that doesn't join, all of it goes.
        let last = seqs.last().copied().unwrap_or(0);
        let (from, last) = match part {
            Part::Before(seq) => (first, seq - 1),
            Part::After(seq) => (seq + 1, last),
            _ => (first, last),
        };
        chat.index.retain(|h| {
            let within = h.seq >= from && h.seq <= last && seqs.binary_search(&h.seq).is_err();
            let stays = !within && (joins || h.seq >= first || !hist.more && seqs.is_empty());
            if !stays {
                gone.push(h.seq);
            }
            stays
        });
        if joins {
            log.extend(gone.iter().map(|seq| (*seq, None)));
        }
        let gaps = if joins {
            let whole = !hist.more && !matches!(part, Part::After(_));
            let from = if whole { 0 } else { from };
            let ends = newest || !hist.after && !matches!(part, Part::Before(_));
            chat.cover(from, if ends { u64::MAX } else { last }, hist.more)
        } else {
            chat.more = hist.more;
            !std::mem::take(&mut chat.gaps).is_empty()
        };
        let more = chat.more;
        if newest {
            let row = self.rows.iter_mut().find(|r| r.bot == bot);
            if let Some(row) = row {
                let newest: Vec<MessageIn> = copies
                    .iter()
                    .rev()
                    .take(LOOK_AGAIN)
                    .map(|(_, m)| m.clone())
                    .collect();
                row.latest = Some(latest_of(&newest, row.latest.as_ref()));
                self.lines.retain(|b| *b != bot);
            }
        }
        let all: Vec<(u64, Option<&str>)> = copies
            .iter()
            .filter(|(_, m)| m.state != State::Streaming && m.visible())
            .map(|(raw, m)| (m.seq, Some(raw.raw())))
            .collect();
        let messages = self.take(copies, false, &mut log, &mut gone);
        self.gaps(gaps);
        if newest {
            let size = if joins {
                let mut size = self.store.size(&bot);
                self.store.append(&bot, &mut size, log.into_iter());
                size
            } else {
                let all = all.iter().filter_map(|(seq, json)| Some((*seq, (*json)?)));
                self.store.replace(&bot, hist.more, all)
            };
            self.joined.insert(bot.clone(), size);
            self.painted = true;
            // A chat without a word yet is whole: the store has it from the start.
            let first = if seqs.is_empty() && !hist.more {
                0
            } else {
                first
            };
            if let Some(chat) = &mut self.chat {
                chat.kept = if joins { chat.kept.min(first) } else { first };
            }
        } else if let (Some(size), Some(chat)) = (self.joined.get_mut(&bot), &self.chat) {
            // Another page: what the store has of it is brought up to date, and no more is kept.
            let kept = chat.kept;
            let log = log.into_iter().filter(|(seq, _)| *seq >= kept);
            self.store.append(&bot, size, log);
        }
        if !gone.is_empty() {
            self.say(Event::Gone {
                bot: bot.clone(),
                seqs: gone,
            });
        }
        self.say(Event::Page {
            bot,
            messages,
            more,
        });
        self.state(hist.state, Time::now().0);
    }

    fn line(
        &mut self,
        io: &mut Io<Tag>,
        bot: BotId,
        look: usize,
        answer: Result<Json<'_>, CallError>,
        dropped: bool,
    ) {
        let again = self.looking.remove(&bot).unwrap_or(false);
        if again || dropped {
            self.want_line(&bot);
        }
        let Ok(json) = answer else { return };
        let messages: Vec<MessageIn> = json
            .get("messages")
            .and_then(Json::items)
            .into_iter()
            .flatten()
            .filter_map(MessageIn::wire)
            .collect();
        let Some(row) = self.rows.iter_mut().find(|r| r.bot == bot) else {
            return;
        };
        let before = row.latest.take();
        let oldest = messages.iter().map(|m| (m.seq, m.created.0)).min();
        let moved = before
            .as_ref()
            .is_none_or(|b| row.last_seq > b.seq || oldest.is_some_and(|(seq, _)| seq > b.seq + 1));
        let none = !messages.iter().any(|m| chat::line(m).is_some());
        if look == LOOK && messages.len() >= LOOK && none && moved && !again {
            row.latest = before;
            return self.look(io, bot, LOOK_AGAIN);
        }
        // The request the line was of is not among them any more: it ended.
        let before = before.map(|b| {
            let past = oldest.is_some_and(|(_, at)| at < b.at);
            if b.pending && past && !messages.iter().any(|m| m.created.0 == b.at) {
                lineless(b.seq)
            } else {
                b
            }
        });
        let mut latest = latest_of(&messages, before.as_ref());
        // Read as far as there was to read: the same messages say nothing new.
        latest.seq = latest.seq.max(row.last_seq);
        row.latest = Some(latest);
        self.touch();
    }

    fn look(&mut self, io: &mut Io<Tag>, bot: BotId, most: usize) {
        self.looking.insert(bot.clone(), false);
        let input = history(&bot, &[("limit", most as u64)]);
        io.call("chat_history", &input, CALL_TIMEOUT, Tag::Line(bot, most));
    }

    fn image(&mut self, name: String, answer: Result<Json<'_>, CallError>, dropped: bool) {
        if dropped {
            self.images.insert(name, false);
            return;
        }
        self.images.remove(&name);
        let data = answer
            .ok()
            .and_then(|j| b64::decode(&j.get("dataB64")?.str()?));
        let bytes = data.unwrap_or_default();
        if !bytes.is_empty() {
            self.store.save_image(&name, &bytes);
        }
        self.say(Event::Image {
            attachment: name,
            bytes,
        });
    }

    // ---- Its own work ----

    /// Everything that had come is in: the window hears what is different.
    pub fn settled(&mut self) {
        if std::mem::take(&mut self.turned) {
            let turns = self.turns.iter().map(|(b, t)| (b.clone(), t.clone()));
            self.say(Event::Turns(turns.collect()));
        }
        if std::mem::take(&mut self.changed) {
            let bots = self.bots();
            if bots != self.shown {
                self.shown = bots;
                self.say(Event::Bots(self.shown.clone()));
            }
        }
        if std::mem::take(&mut self.listed) {
            let open = self.chat.as_ref().map(|c| &c.bot);
            if !self.rows.iter().any(|r| Some(&r.bot) == open) {
                self.say(Event::NoChat);
            }
        }
    }

    /// Does what is due, and asks the hub what is wanted of it.
    pub fn work(&mut self, io: &mut Io<Tag>) {
        let now = Instant::now();
        if self.save_due.is_some_and(|t| t <= now) {
            self.save();
        }
        if !io.up() || !self.synced {
            return;
        }
        if let Some(chat) = self.chat.as_mut().filter(|c| c.want && !c.flying) {
            chat.flying = true;
            let input = history(&chat.bot, &[("limit", PAGE as u64)]);
            let tag = Tag::Page(chat.bot.clone(), Part::Newest);
            io.call("chat_history", &input, CALL_TIMEOUT, tag);
        }
        if let Some(chat) = self.chat.as_mut().filter(|c| !c.want && !c.flying)
            && let Some(message) = chat.seek.take()
        {
            let input = Obj::new()
                .raw("projectRef", &id_json(&chat.bot))
                .str("around", &message)
                .num("limit", PAGE as u64);
            let tag = Tag::Page(chat.bot.clone(), Part::Around(message));
            io.call("chat_history", &input.end(), CALL_TIMEOUT, tag);
        }
        for (what, tool) in WHATS {
            let r = &mut self.readings[what as usize];
            if !r.flying && r.due.is_some_and(|t| t <= now) {
                r.due = None;
                r.flying = true;
                io.call(tool, "{}", CALL_TIMEOUT, Tag::Read(what));
            }
        }
        if self.status_due.is_some_and(|t| t <= now) {
            self.status_due = None;
            self.status_read = Some(now);
            let of = std::mem::take(&mut self.status_of);
            let one = of.iter().next().filter(|_| of.len() == 1);
            let input = match one {
                Some(Some(bot)) => format!(r#"{{"projectRef":{}}}"#, id_json(bot)),
                _ => "{}".into(),
            };
            io.call("status_get", &input, CALL_TIMEOUT, Tag::Status);
        }
        if self.reads_due.is_some_and(|t| t <= now) {
            self.send_reads(io, now);
        }
        for step in self.outbox.steps(&self.store) {
            match step {
                Step::Send(id, input) => io.call("chat_send", &input, CALL_TIMEOUT, Tag::Send(id)),
                Step::Put(id, tool, input) => io.call(tool, &input, FILE_TIMEOUT, Tag::Piece(id)),
            }
        }
        if self.chat.as_ref().is_none_or(|c| !c.want && !c.flying) {
            self.painted = true;
        }
        if self.painted {
            while self.looking.len() < LOOKS && !self.lines.is_empty() {
                let bot = self.lines.remove(0);
                if !self.looking.contains_key(&bot) {
                    self.look(io, bot, LOOK);
                }
            }
        }
        let open = self.chat.as_ref().map(|c| id_json(&c.bot));
        for (name, asked) in self.images.iter_mut().filter(|(_, asked)| !**asked) {
            let mut parts = name.splitn(3, '/');
            let input = match (parts.next(), parts.next(), parts.next()) {
                (Some("bot"), Some(machine), Some(rest)) => {
                    let project = rest.split('/').next().unwrap_or_default();
                    Some((
                        "project_avatar_get",
                        id_json(&BotId {
                            machine: machine.into(),
                            project: project.into(),
                        }),
                    ))
                }
                (Some("person"), Some(id), Some(_)) => {
                    Some(("person_avatar_get", Obj::new().str("personId", id).end()))
                }
                _ => open.as_ref().map(|open| {
                    let input = Obj::new()
                        .raw("projectRef", open)
                        .str("attachmentId", name)
                        .num("maxSide", PREVIEW);
                    ("attachment_get", input.end())
                }),
            };
            *asked = true;
            if let Some((tool, input)) = input {
                io.call(tool, &input, FILE_TIMEOUT, Tag::Image(name.clone()));
            }
        }
    }

    fn send_reads(&mut self, io: &mut Io<Tag>, now: Instant) {
        self.reads_due = None;
        if !self.readings[What::Reads as usize].fresh {
            return;
        }
        let mut sent = Vec::new();
        for row in &self.rows {
            if let Some(seq) = row.seen
                && seq > self.marks.get(&row.bot).copied().unwrap_or(0)
                && sent.len() < READS_MOST
            {
                sent.push(Read {
                    bot: row.bot.clone(),
                    seq,
                });
            }
        }
        if sent.is_empty() {
            return;
        }
        let list: Vec<String> = sent
            .iter()
            .map(|r| {
                Obj::new()
                    .raw("projectRef", &id_json(&r.bot))
                    .num("seq", r.seq)
                    .end()
            })
            .collect();
        for r in &sent {
            self.marks.insert(r.bot.clone(), r.seq);
        }
        let input = format!(r#"{{"reads":[{}]}}"#, list.join(","));
        io.call("chat_reads_set", &input, CALL_TIMEOUT, Tag::ReadsSet(sent));
        self.reads_due = Some(now + READS_EVERY);
    }

    pub fn due(&self) -> Option<Instant> {
        let asks = self.synced.then(|| {
            self.readings
                .iter()
                .filter(|r| !r.flying)
                .filter_map(|r| r.due)
                .chain(self.status_due)
                .chain(self.reads_due)
                .min()
        });
        asks.flatten().into_iter().chain(self.save_due).min()
    }

    /// Writes the list down.
    pub fn save(&mut self) {
        if self.save_due.take().is_none() {
            return;
        }
        let list = |all: Vec<String>| format!("[{}]", all.join(","));
        let person = |(id, (name, avatar)): (&String, &(String, Option<String>))| {
            Obj::new()
                .str("personId", id)
                .str("name", name)
                .maybe(avatar.as_deref(), |o, a| o.str("avatar", a))
                .end()
        };
        let machine = |m: &Machine| {
            Obj::new()
                .str("machineId", &m.id)
                .str("name", &m.name)
                .str("boxPubKey", &m.box_pub_key)
                .str("status", &m.status)
                .bool("agentsMac", m.agents_mac)
                .bool("runner", m.runner)
                .end()
        };
        let json = Obj::new()
            .maybe(self.chat.as_ref(), |o, c| o.raw("open", &id_json(&c.bot)))
            .maybe(self.names.me(), |o, me| o.str("me", me))
            .raw("people", &list(self.names.all.iter().map(person).collect()))
            .raw(
                "machines",
                &list(self.machines.iter().map(machine).collect()),
            )
            .raw("pins", &list(self.pins.iter().map(id_json).collect()))
            .raw("sections", &self.sections_json())
            .raw("bots", &list(self.rows.iter().map(Row::json).collect()))
            .end();
        self.store.save_list(&json);
    }

    fn sections_json(&self) -> String {
        let one = |s: &Section| {
            let bots: Vec<String> = s.bots.iter().map(id_json).collect();
            Obj::new()
                .str("id", &s.id)
                .str("name", &s.name)
                .raw("chats", &format!("[{}]", bots.join(",")))
                .end()
        };
        let all: Vec<String> = self.sections.iter().map(one).collect();
        format!("[{}]", all.join(","))
    }

    /// The workspace is left: what is known is written down.
    pub fn close(&mut self) {
        self.save();
        self.store.trim();
    }
}

impl Names {
    fn set(&mut self, people: Vec<PersonIn>) {
        let named = people.into_iter().map(|p| (p.id, (p.name, p.avatar)));
        self.all = named.collect();
    }
}

impl Chat {
    fn new(bot: BotId) -> Self {
        Chat {
            bot,
            index: Vec::new(),
            more: false,
            gaps: Vec::new(),
            seek: None,
            want: true,
            flying: false,
            before: None,
            humans: Vec::new(),
            asks: Vec::new(),
            turn: None,
            last: None,
            kept: u64::MAX,
        }
    }

    /// Its newest page has to be read.
    fn want(&mut self) {
        self.want = true;
        self.before = self.index.last().map(|h| h.seq);
    }

    /// All messages `from..=to` are held from now on, and `more` before them. Whether other ones are missing than before.
    fn cover(&mut self, from: u64, to: u64, more: bool) -> bool {
        let first = self.index.first().map_or(u64::MAX, |h| h.seq);
        let mut gaps = Vec::with_capacity(self.gaps.len() + 1);
        if from <= first {
            self.more = more;
            if to < first - 1 {
                gaps.push((to, first));
            }
        }
        for &(a, b) in &self.gaps {
            if from > a + 1 {
                gaps.push((a, b.min(from)));
            }
            if to < b - 1 {
                gaps.push((a.max(to), b));
            }
        }
        let changed = self.gaps != gaps;
        self.gaps = gaps;
        changed
    }

    /// Whether a message of this seq would stand among ones that are missing.
    fn misses(&self, seq: u64) -> bool {
        self.more && self.index.first().is_some_and(|h| seq < h.seq)
            || self.gaps.iter().any(|&(a, b)| a < seq && seq < b)
    }

    /// A message as it is drawn, its questions with the answers they had.
    fn draw(&self, m: MessageIn, names: &Names) -> Message {
        let (id, seq) = (m.id.clone(), m.seq);
        let who = m.asks.as_ref().map(|p| p.id.clone());
        chat::message(m, names, |part, options| {
            chat::answer(self.humans.iter(), &id, seq, part, who.as_deref(), options)
        })
    }
}

/// Whether a bubble asks something nobody dismissed.
fn asks(p: &PartIn) -> bool {
    let kind = p.block.as_ref().and_then(|b| b.json().get("kind"));
    !p.dismissed && kind.and_then(Json::str).as_deref() == Some("ask")
}

fn parsed(json: &str) -> Option<(Json<'_>, MessageIn)> {
    let raw = Json::parse_str(json)?;
    Some((raw, MessageIn::wire(raw)?))
}

fn history(bot: &BotId, with: &[(&str, u64)]) -> String {
    with.iter()
        .fold(Obj::new().raw("projectRef", &id_json(bot)), |o, (k, v)| {
            o.num(k, *v)
        })
        .end()
}

fn tone(word: Option<&str>) -> Tone {
    match word {
        Some("warning") => Tone::Warning,
        Some("danger") => Tone::Danger,
        _ => Tone::Quiet,
    }
}

/// Events after which a bot's row in `status_get` can read differently.
fn moves_status(kind: &str) -> bool {
    const OF: [&str; 8] = [
        "workstream.",
        "task.",
        "change.",
        "request.",
        "steer.",
        "plan.",
        "machine.",
        "usage.",
    ];
    OF.iter().any(|p| kind.starts_with(p))
        || matches!(
            kind,
            "pr.merged"
                | "review.verdict"
                | "lead.started"
                | "lead.woken"
                | "ci.main"
                | "source.stale"
                | "source.fresh"
                | "pr.merged_outside"
        )
}

/// An id of our own for a call the hub takes once.
pub fn random_id() -> String {
    use ring::rand::SecureRandom;
    let mut bytes = [0u8; 16];
    let _ = ring::rand::SystemRandom::new().fill(&mut bytes);
    b64::url(&bytes)
}

fn machine(m: MachineIn) -> Machine {
    Machine {
        id: m.id,
        name: m.name,
        box_pub_key: m.box_pub_key.unwrap_or_default(),
        status: m.status,
        agents_mac: m.agents_mac,
        runner: m.runner,
    }
}

fn section(s: SectionIn) -> Section {
    Section {
        id: s.id,
        name: s.name,
        bots: s.chats,
    }
}

/// Why a bot and its agents weren't stopped, never in the hub's own words.
fn unstopped(code: &str) -> &'static str {
    match code {
        "forbidden" => "This app isn’t allowed to stop this bot’s work.",
        "offline" | "disconnected" => "Not connected to the workspace, so nothing was stopped.",
        "timeout" => {
            "The workspace didn’t answer, so the bot and its agents may still be working. Try Stop again."
        }
        _ => "Couldn’t stop the bot and its agents. Try Stop again.",
    }
}

fn pr(p: PrIn) -> model::Pr {
    model::Pr {
        number: p.number,
        state: p.state,
        url: p.url,
    }
}

fn order(o: OrderIn) -> model::Order {
    model::Order {
        id: o.id,
        title: o.title,
        phase: o.phase,
        detail: o.detail.unwrap_or_default(),
        settled: o.settled,
        total: o.total,
        needs_you: o.needs_you,
        updated: o.updated.0,
        prs: o.prs.into_iter().map(pr).collect(),
    }
}

fn agent(a: AgentIn) -> model::Agent {
    model::Agent {
        id: a.id,
        title: a.title,
        role: a.role,
        status: a.status,
        reason: a.reason.unwrap_or_default(),
        model: a.model.unwrap_or_default(),
        started: a.started.map_or(0, |t| t.0),
        order: a.order.unwrap_or_default(),
        pr: a.pr.map(pr),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    fn asked(state: &str, at: &str) -> String {
        format!(
            r#"{{"messageId":"m1","projectRef":{{"machineId":"devbox","projectId":"website"}},"seq":1,"author":"lead",
            "text":"","createdAt":"2026-12-24T10:00:00.000Z","updatedAt":"2026-12-24T10:00:{at}.000Z","state":"final",
            "item":{{"kind":"gated","requestId":"Q1","state":"{state}"}}}}"#
        )
    }

    fn heard(name: &str) -> (Space, Arc<Mutex<Vec<Event>>>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("fleetd-native-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let all = Arc::new(Mutex::new(Vec::new()));
        let into = all.clone();
        let emit: Emit = Arc::new(move |event| into.lock().unwrap().push(event));
        (Space::open(dir.clone(), emit), all, dir)
    }

    #[test]
    fn a_reply_is_shown_when_it_is_whole() {
        let (mut space, all, dir) = heard("whole");
        let bot = BotId {
            machine: "devbox".into(),
            project: "website".into(),
        };
        space.chat = Some(Chat::new(bot.clone()));
        let mut hear = |state: &str, text: &str, at: &str| {
            let json = format!(
                r#"{{"messageId":"m1","projectRef":{{"machineId":"devbox","projectId":"website"}},"seq":1,
                "author":"lead","text":"{text}","createdAt":"2026-12-24T10:00:00.000Z",
                "updatedAt":"2026-12-24T10:00:{at}.000Z","state":"{state}"}}"#
            );
            let (raw, m) = parsed(&json).unwrap();
            space.message(bot.clone(), raw, m);
            all.lock().unwrap().drain(..).collect::<Vec<_>>()
        };
        assert_eq!(hear("streaming", "Let me look", "01"), []);
        let whole = hear("final", "Done.", "02");
        assert!(matches!(&whole[..], [Event::Message { message, .. }] if message.text == "Done."));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_new_bots_chat_is_kept_from_its_first_word() {
        let (mut space, _, dir) = heard("first");
        let bot = BotId {
            machine: "devbox".into(),
            project: "website".into(),
        };
        space.show(bot.clone());
        let none = r#"{"messages":[],"moreBefore":false,"moreAfter":false,
            "state":{"projectRef":{"machineId":"devbox","projectId":"website"},"lastSeq":0}}"#;
        space.page(
            bot.clone(),
            Part::Newest,
            Ok(Json::parse_str(none).unwrap()),
            false,
        );
        let first = r#"{"messageId":"m1","projectRef":{"machineId":"devbox","projectId":"website"},"seq":1,"author":"lead",
            "text":"Hello","createdAt":"2026-12-24T10:00:00.000Z","updatedAt":"2026-12-24T10:00:01.000Z","state":"final"}"#
            .replace('\n', "");
        let (raw, m) = parsed(&first).unwrap();
        space.message(bot.clone(), raw, m);
        let page = space.store.page(&bot, u64::MAX, 9);
        assert_eq!(page.iter().map(|(seq, _)| seq).collect::<Vec<_>>(), [1]);
        assert!(!page.more);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_page_far_back_leaves_a_gap_that_closes_as_it_is_read() {
        let (mut space, all, dir) = heard("far");
        let bot = BotId {
            machine: "devbox".into(),
            project: "website".into(),
        };
        let one = |seq: u64, at: u64| {
            format!(
                r#"{{"messageId":"m{seq}","projectRef":{{"machineId":"devbox","projectId":"website"}},"seq":{seq},
                "author":"lead","text":"{at}","createdAt":"2026-12-24T10:00:00.000Z",
                "updatedAt":"2026-12-24T10:00:0{at}.000Z","state":"final"}}"#
            )
            .replace('\n', "")
        };
        // The chat is 1..=900 at the hub. What the window holds after each step, and where something is missing.
        let mut held = BTreeSet::new();
        let mut gaps = Vec::new();
        let mut hear = |held: &mut BTreeSet<u64>| {
            let mut lost = None;
            for event in all.lock().unwrap().drain(..) {
                match event {
                    Event::Page { messages, .. } => held.extend(messages.iter().map(|m| m.seq)),
                    Event::Message { message, .. } => {
                        held.insert(message.seq);
                    }
                    Event::Gone { seqs, .. } => held.retain(|s| !seqs.contains(s)),
                    Event::Gaps { after, .. } => gaps = after,
                    Event::NotFound { message, .. } => lost = Some(message),
                    _ => {}
                }
            }
            (gaps.clone(), lost)
        };
        let page = |space: &mut Space, part: Part, from: u64, to: u64| {
            let list: Vec<String> = (from..=to).map(|seq| one(seq, 1)).collect();
            let json = format!(
                r#"{{"messages":[{}],"moreBefore":{},"moreAfter":{},
                "state":{{"projectRef":{{"machineId":"devbox","projectId":"website"}},"lastSeq":900}}}}"#,
                list.join(","),
                from > 1,
                to < 900
            );
            space.page(
                bot.clone(),
                part,
                Ok(Json::parse_str(&json).unwrap()),
                false,
            );
        };
        space.show(bot.clone());
        page(&mut space, Part::Newest, 851, 900);
        assert_eq!(hear(&mut held), (vec![], None));

        page(&mut space, Part::Around("m300".into()), 276, 325);
        assert_eq!(hear(&mut held), (vec![325], None));
        page(&mut space, Part::Around("m600".into()), 576, 625);
        assert_eq!(hear(&mut held), (vec![325, 625], None));
        assert!(space.chat.as_ref().is_some_and(|c| c.more && c.kept == 851));

        // A change to what is held shows; one to what is missing would hide that it is.
        for (seq, shows) in [(300, true), (400, false), (100, false), (901, true)] {
            let json = one(seq, 2);
            let (raw, m) = parsed(&json).unwrap();
            all.lock().unwrap().clear();
            space.message(bot.clone(), raw, m);
            let told = all
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, Event::Message { .. }));
            assert_eq!(told, shows, "{seq}");
        }
        assert_eq!(space.store.page(&bot, 851, 9).iter().count(), 0);

        page(&mut space, Part::After(325), 326, 375);
        assert_eq!(hear(&mut held).0, [375, 625]);
        page(&mut space, Part::Before(576), 526, 575);
        assert_eq!(hear(&mut held).0, [375, 625]);
        page(&mut space, Part::Around("m450".into()), 370, 530);
        assert_eq!(hear(&mut held).0, [625]);
        page(&mut space, Part::After(625), 626, 850);
        assert_eq!(hear(&mut held).0, []);
        assert!((276..=900).all(|seq| held.contains(&seq)) && !held.contains(&275));

        let no = || CallError::new("not_found", "Not a message of this chat.".into());
        space.page(bot.clone(), Part::Around("m0".into()), Err(no()), false);
        assert_eq!(hear(&mut held).1.as_deref(), Some("m0"));
        space.page(
            bot.clone(),
            Part::Around("m0".into()),
            Err(CallError::offline()),
            true,
        );
        assert_eq!(hear(&mut held).1, None, "asked again once the link is back");
        assert_eq!(space.chat.as_ref().unwrap().seek.as_deref(), Some("m0"));

        // What this computer keeps opens without the hub.
        space.show(bot.clone());
        held.clear();
        hear(&mut held);
        assert_eq!(held.first(), Some(&852), "the newest page: 852 to 901");
        space.around(bot.clone(), "m851".into());
        assert_eq!(hear(&mut held).0, []);
        assert_eq!(held.first(), Some(&851));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn says_when_the_list_is_in_and_no_chat_of_it_is_open() {
        let (mut space, all, dir) = heard("nochat");
        let list =
            r#"{"projects":[{"machineId":"devbox","projectId":"website","title":"Website"}]}"#;
        let asks = |space: &mut Space, snapshot: Option<&str>| {
            if let Some(json) = snapshot {
                space.snapshot(Json::parse_str(json).unwrap(), false);
            }
            space.settled();
            let told: Vec<Event> = all.lock().unwrap().drain(..).collect();
            let at = |e: fn(&Event) -> bool| told.iter().position(e);
            assert!(at(|e| matches!(e, Event::NoChat)).is_none_or(|n| {
                at(|e| matches!(e, Event::Bots(_))).is_none_or(|bots| bots < n)
            }));
            told.contains(&Event::NoChat)
        };
        space.tell();
        assert!(
            !asks(&mut space, None),
            "the stored list isn't the workspace's"
        );
        assert!(asks(&mut space, Some(list)));
        assert!(!asks(&mut space, None), "once a list");
        let (machine, project) = ("devbox".into(), "website".into());
        space.chat = Some(Chat::new(BotId { machine, project }));
        assert!(
            !asks(&mut space, Some(list)),
            "the chat that was open stays"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn what_fixes_a_blocked_bot_is_told_in_the_hubs_word() {
        let (mut space, all, dir) = heard("fix");
        for fix in [
            "connect_model",
            "switch_on_model",
            "billing",
            "open_machine",
        ] {
            let json = format!(
                r#"{{"rows":[{{"projectRef":{{"machineId":"devbox","projectId":"website"}},"agentsRunning":0,
                "state":"blocked","blockedReason":"It can’t start","blockedFix":"{fix}"}}]}}"#
            );
            space.answer(
                &mut Io::default(),
                Tag::Status,
                Ok(Json::parse_str(&json).unwrap()),
            );
            space.settled();
            let told: Vec<Event> = all.lock().unwrap().drain(..).collect();
            let turns = told.iter().find_map(|e| match e {
                Event::Turns(turns) => Some(turns),
                _ => None,
            });
            assert_eq!(turns.unwrap()[0].1.fix.as_deref(), Some(fix));
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_stop_stands_through_other_words_until_the_chat_is_over_it() {
        let (mut space, _, dir) = heard("stop");
        let bot = r#""projectRef":{"machineId":"devbox","projectId":"website"}"#;
        let mut hear = |kind: &str, at: &str, data: &str| {
            let json = format!(
                r#"{{"type":"{kind}","at":"2026-12-25T10:00:{at}.000Z","data":{{{bot},{data}}}}}"#
            );
            space.event(&mut Io::default(), Json::parse_str(&json).unwrap());
            let notice = space.turns.values().next().and_then(|t| t.notice.as_ref());
            notice.map(|n| (n.label.clone(), n.stop.is_some()))
        };
        let state = r#""lastSeq":1,"leadWorking":false,"needsYou":false,"openItems":[],"nudges":[],"leadAsleep":false"#;
        let stop = r#""waitEndedNotice":{"label":"No credit left","tone":"danger","at":"2026-12-25T10:00:00Z","stop":{"line":"Add credit to go on"}}"#;
        let stopped = Some(("No credit left".into(), true));
        assert_eq!(
            hear("chat.waiting", "01", &format!("{state},{stop}")),
            stopped
        );
        let word = r#""label":"GitHub is back","tone":"quiet","endsWait":false"#;
        assert_eq!(hear("chat.activity", "02", word), stopped);
        assert_eq!(hear("chat.waiting", "03", state), None);
        assert_eq!(
            hear("chat.activity", "04", word),
            Some(("GitHub is back".into(), false))
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_import_that_ends_in_view_says_so_and_stays() {
        let (mut space, all, dir) = heard("import");
        let bot = BotId {
            machine: "devbox".into(),
            project: "website".into(),
        };
        space.chat = Some(Chat::new(bot.clone()));
        let mut hear = |state: &str, at: &str| {
            let json = asked(state, at).replace(
                r#""item":{"kind":"gated","requestId":"Q1""#,
                r#""vaultImport":{"proposalId":"VP1","imported":1,"items":[{"ref":"op://a/b","kind":"login","title":"b"}]"#,
            );
            let json = json.replace(r#""text":"","#, r#""text":"Import b from 1Password?","#);
            let (raw, m) = parsed(&json).unwrap();
            space.message(bot.clone(), raw, m);
        };
        hear("open", "00");
        hear("imported", "01");
        let all = std::mem::take(&mut *all.lock().unwrap());
        // The hub says the card's question in words too: they aren't said twice.
        assert!(
            all.iter()
                .any(|e| matches!(e, Event::Message { message, .. } if message.card.is_some() && message.text.is_empty()))
        );
        assert!(!all.iter().any(|e| matches!(e, Event::Gone { .. })));
        let ended = |e: &Event| matches!(e, Event::Card(Heard::Ended { request, now }) if request == "VP1" && now.imported == Some(1));
        assert!(all.iter().any(ended));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_request_that_ends_in_view_stays_until_the_chat_is_read_afresh() {
        let dir = std::env::temp_dir().join(format!("fleetd-native-ended-{}", std::process::id()));
        let gone = Arc::new(Mutex::new(Vec::new()));
        let heard = gone.clone();
        let emit: Emit = Arc::new(move |event| {
            if let Event::Gone { seqs, .. } = event {
                heard.lock().unwrap().extend(seqs);
            }
        });
        let mut space = Space::open(dir.clone(), emit);
        let hear = |space: &mut Space, json: &str| {
            let (raw, m) = parsed(json).unwrap();
            let bot = BotId {
                machine: "devbox".into(),
                project: "website".into(),
            };
            space.chat.get_or_insert_with(|| Chat::new(bot.clone()));
            space.message(bot, raw, m);
        };
        hear(&mut space, &asked("open", "00"));
        hear(&mut space, &asked("approved", "01"));
        hear(&mut space, &asked("ran", "02"));
        assert!(gone.lock().unwrap().is_empty());

        // A page that has it ended later than what is held: it goes.
        let json = asked("ran", "03");
        let (mut log, mut seqs) = (Vec::new(), Vec::new());
        space.take(vec![parsed(&json).unwrap()], false, &mut log, &mut seqs);
        assert_eq!(seqs, [1]);
        let _ = std::fs::remove_dir_all(dir);
    }
}
