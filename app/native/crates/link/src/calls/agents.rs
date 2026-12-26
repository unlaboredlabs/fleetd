//! A bot's agents and orders, and one agent's or order's page.
//!
//! What agents do this moment comes with the live feed, which is on only while a bot is on show; a list is read again
//! only for an event that may have changed it, and never sooner after the last read than its own pause. The window is
//! told of a change only when something it was told before is different.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::BotId;
use crate::wire::{Shape, Time, Wire};

mod simple;
mod wire;
pub use simple::{Coming, Waits, What};
pub use wire::*;

/// How many of an agent's steps are read at once.
const STEPS: u64 = 40;
/// How often an agent that waits on its checks is read again: no event says how far they are.
const CHECKS: Duration = Duration::from_secs(60);
/// How often the lead's steps are read again while two of them run at once: no event says that the one before is over.
const TWO: Duration = Duration::from_secs(5);
/// Between two texts kept for the next start.
const KEEP: Duration = Duration::from_secs(60);
const KEEP_MOST: usize = 512 * 1024;

#[derive(Debug)]
pub enum Ask {
    /// The bot whose agents are on show, and whether every bot's are.
    Show(Option<(BotId, bool)>),
    /// Whether what else is under way on the bot's repository is on show.
    Also(bool),
    /// Another page follows the live feed as well: its frames come with no bot on show too.
    Feed(bool),
    /// Whether the count of what its agents wrote to each other is on show.
    Letters(bool),
    /// Whether the messages pinned in its chat are on show.
    Pins(bool),
    /// Pins a message for everyone in the chat, or takes its pin off.
    Pin { bot: BotId, message: String, pinned: bool },
    /// Whether a simple bot's page is on show: what waits for a person, and what is coming up.
    Simple(bool),
    /// Whether the steps the bot takes now are on show in its chat.
    Turn(bool),
    /// A question the person won't answer.
    Dismiss { bot: BotId, message: String, part: u32 },
    /// The page on show; asked again as its agent gets a thread.
    Open(Option<Page>),
    /// The steps before those that were read.
    Older { thread: Thread, before: String },
    /// Every read that is on show, again.
    Again,
    Stop(String),
    Steer {
        task: String,
        text: String,
        /// Stops what it is doing for it.
        now: bool,
        /// From `fresh`: the hub takes the same one once.
        request: String,
    },
    TakeBack(String),
    /// What the agent of this thread was started with.
    Told { bot: BotId, thread: Thread },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Page {
    Agent {
        task: Option<String>,
        order: Option<String>,
        thread: Option<Thread>,
    },
    Order(String),
}

type Got<T> = Result<T, CallError>;

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    /// Each with what it does now: of one bot, or of all. `old`: from before this start. `ahead`: how far the hub's clock is before ours, ms.
    Agents {
        of: Option<BotId>,
        rows: Vec<Agent>,
        old: bool,
        ahead: i64,
    },
    NoAgents(Option<BotId>, CallError),
    /// A bot's open orders, their agents left out.
    Orders(BotId, Vec<Order>),
    NoOrders(BotId, CallError),
    Also(BotId, Got<Vec<Item>>),
    /// How many messages the bot's agents wrote to each other.
    Letters(BotId, u64),
    /// Newest pinned first.
    Pins(BotId, Got<Vec<Pin>>),
    /// A pin that couldn't be set, or taken off.
    NotPinned { pinned: bool, why: CallError },
    /// Oldest first.
    Waiting(BotId, Got<Vec<Waits>>),
    Coming(BotId, Coming),
    NotDismissed(CallError),
    Order(String, Got<Box<OrderPage>>),
    Task(String, Got<Box<Task>>),
    /// `before`: which older steps these are; the newest without it.
    Work {
        thread: String,
        before: Option<String>,
        work: Got<Work>,
    },
    /// The bot's own newest steps.
    Turn(BotId, Got<Vec<Step>>),
    Stopped(String, Option<CallError>),
    Steered(String, Got<Box<Steer>>),
    TookBack(String, Got<Box<Steer>>),
    Told(String, Got<Box<Told>>),
}

/// What is read again and again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    List,
    Board,
    Also,
    Letters,
    Pins,
    Waiting,
    Coming,
    Order,
    Task,
    Work,
    Turn,
}

impl Key {
    const ALL: [Key; 11] = [
        Key::List,
        Key::Board,
        Key::Also,
        Key::Letters,
        Key::Pins,
        Key::Waiting,
        Key::Coming,
        Key::Order,
        Key::Task,
        Key::Work,
        Key::Turn,
    ];

    /// The least time from one read to the next.
    fn pause(self) -> Duration {
        Duration::from_millis(match self {
            Key::Also => 2000,
            Key::List | Key::Board | Key::Letters | Key::Waiting => 1000,
            _ => 400,
        })
    }
}

pub enum Tag {
    List(Option<BotId>),
    Board(BotId),
    Also(BotId),
    Letters(BotId),
    Pins(BotId),
    Pin(BotId, bool),
    /// With the messages of the pages after it, as they came.
    Waiting(BotId, Vec<String>),
    Coming(BotId),
    Dismiss,
    Order(String),
    Task(String),
    Work { thread: String, before: Option<String> },
    Turn(BotId, String),
    Stop(String),
    Steer(String),
    TakeBack(String),
    Told(BotId, String),
    Prompts(String, Box<ToldIn>),
    /// A read's pause is over.
    Due(Key),
    /// An agent still waits on its checks.
    Checks,
    /// Two of the bot's steps still run at once.
    Two,
}

/// One of the reads.
#[derive(Default)]
struct Read {
    reading: Reading,
    /// It is to be read once its pause is over.
    waits: bool,
    last: Option<Instant>,
    /// What came last, as a number: the same again is nothing new.
    seen: Option<u64>,
}

#[derive(Default)]
pub struct Area {
    show: Option<(BotId, bool)>,
    also: bool,
    /// Whether another page follows the feed.
    fed: bool,
    letters: bool,
    pins: bool,
    simple: bool,
    turn: bool,
    two: bool,
    page: Option<Page>,
    reads: [Read; 11],
    /// The list as the hub read it, without the live feed.
    rows: Option<Vec<Agent>>,
    /// The rows are from before this start.
    old: bool,
    order: Option<Box<OrderPage>>,
    live: HashMap<String, LiveIn>,
    /// When the feed said that an agent was over.
    ended: HashMap<String, Time>,
    /// Hub time less ours.
    ahead: i64,
    told: Option<Heard>,
    told_order: Option<Heard>,
    checks: bool,
    kept: Option<Instant>,
}

type D<'a> = &'a mut dyn Desk<Area>;

/// A new id for `Ask::Steer`.
pub fn fresh() -> String {
    crate::space::random_id()
}

/// The hub's name for a bot's lead among the agents: 80 UTF-16 units of it, whole characters.
pub fn lead_id(bot: &BotId) -> String {
    let mut units = 0;
    let whole = format!("lead:{}/{}", bot.machine, bot.project);
    let fits = |c: &char| {
        units += c.len_utf16();
        units <= 80
    };
    whole.chars().take_while(fits).collect()
}

fn bot(b: &BotId) -> String {
    Obj::new()
        .str("machineId", &b.machine)
        .str("projectId", &b.project)
        .end()
}

fn number(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

fn read<T: Wire>(answer: Result<Json<'_>, CallError>) -> Got<T> {
    T::wire(answer?).ok_or_else(|| CallError {
        code: "unreadable".into(),
        message: "The workspace answered with something this app can't read.".into(),
        fix: None,
        reason: None,
    })
}

/// Whose list a kept text is.
fn scope(of: Option<&BotId>) -> String {
    of.map_or_else(String::new, |b| format!("{}/{}", b.machine, b.project))
}

impl Area {
    /// The bot whose agents are read; none reads every bot's.
    fn scope(&self) -> Option<BotId> {
        let (bot, all) = self.show.as_ref()?;
        (!all).then(|| bot.clone())
    }

    fn task(&self) -> Option<&String> {
        match self.page.as_ref()? {
            Page::Agent { task, .. } => task.as_ref(),
            Page::Order(_) => None,
        }
    }

    fn order_id(&self) -> Option<&String> {
        match self.page.as_ref()? {
            Page::Agent { order, .. } => order.as_ref(),
            Page::Order(id) => Some(id),
        }
    }

    fn thread(&self) -> Option<&Thread> {
        match self.page.as_ref()? {
            Page::Agent { thread, .. } => thread.as_ref(),
            Page::Order(_) => None,
        }
    }

    /// Where the open bot's own work is read from, once its agents are known.
    fn lead(&self) -> Option<&Thread> {
        let id = lead_id(&self.show.as_ref()?.0);
        let mut rows = self.rows.iter().flatten();
        rows.find(|a| a.lane.id == id)?.lane.thread.as_ref()
    }

    /// Reads it now, when it is on show; once more after the one on its way.
    fn read(&mut self, desk: D, key: Key) {
        let of = self.show.as_ref().map(|(bot, _)| bot.clone());
        let (tool, input, tag) = match key {
            Key::List => {
                let Some((b, all)) = &self.show else { return };
                let one = Obj::new();
                let one = if *all { one } else { one.raw("projectRef", &bot(b)) };
                ("agents_list", one.end(), Tag::List(self.scope()))
            }
            Key::Board => {
                let Some(b) = of else { return };
                let input = Obj::new().raw("projectRef", &bot(&b)).end();
                ("orders_board", input, Tag::Board(b))
            }
            Key::Also => {
                let Some(b) = of.filter(|_| self.also) else {
                    return;
                };
                let input = Obj::new().raw("projectRef", &bot(&b)).bool("paths", false);
                ("work_list", input.end(), Tag::Also(b))
            }
            Key::Letters => {
                let Some(b) = of.filter(|_| self.letters) else {
                    return;
                };
                // The answer has the count of them all.
                let input = Obj::new().raw("projectRef", &bot(&b)).num("limit", 1);
                ("agent_messages", input.end(), Tag::Letters(b))
            }
            Key::Pins => {
                let Some(b) = of.filter(|_| self.pins) else {
                    return;
                };
                let input = Obj::new().raw("projectRef", &bot(&b)).end();
                ("chat_message_pins", input, Tag::Pins(b))
            }
            Key::Waiting => {
                let Some(b) = of.filter(|_| self.simple) else {
                    return;
                };
                ("chat_history", simple::waiting(&b, None), Tag::Waiting(b, Vec::new()))
            }
            Key::Coming => {
                let Some(b) = of.filter(|_| self.simple) else {
                    return;
                };
                let input = Obj::new().raw("projectRef", &bot(&b)).end();
                ("automation_list", input, Tag::Coming(b))
            }
            Key::Order => {
                let Some(id) = self.order_id().cloned() else {
                    return;
                };
                let input = Obj::new().str("workstreamId", &id).end();
                ("order_get", input, Tag::Order(id))
            }
            Key::Task => {
                let Some(id) = self.task().cloned() else {
                    return;
                };
                let input = Obj::new().str("taskId", &id).end();
                ("task_get", input, Tag::Task(id))
            }
            Key::Work => {
                let Some(thread) = self.thread().cloned() else {
                    return;
                };
                let tag = Tag::Work {
                    thread: thread.id.clone(),
                    before: None,
                };
                ("agent_work", work(&thread, None), tag)
            }
            Key::Turn => {
                let Some((b, thread)) = of.filter(|_| self.turn).zip(self.lead().cloned()) else {
                    return;
                };
                ("agent_work", work(&thread, None), Tag::Turn(b, thread.id))
            }
        };
        let r = &mut self.reads[key as usize];
        if r.reading.want() {
            r.last = Some(Instant::now());
            desk.call(tool, &input, CALL_TIMEOUT, tag);
        }
    }

    /// Something changed it: read now, or when its pause is over.
    fn soon(&mut self, desk: D, key: Key) {
        let r = &mut self.reads[key as usize];
        if r.waits {
            return;
        }
        let since = r.last.map(|at| at.elapsed());
        match since.and_then(|s| key.pause().checked_sub(s)) {
            None => self.read(desk, key),
            Some(left) => {
                r.waits = true;
                desk.later(left, Tag::Due(key));
            }
        }
    }

    /// An answer to a read came. Whether it says something new.
    fn came(&mut self, desk: D, key: Key, answer: &Result<Json<'_>, CallError>) -> bool {
        let r = &mut self.reads[key as usize];
        let again = r.reading.came();
        let seen = answer.as_ref().ok().map(|j| number(j.raw()));
        let new = seen.is_none() || seen != r.seen;
        r.seen = seen;
        if again {
            // It counts as on its way already.
            self.reads[key as usize].reading = Reading::default();
            self.soon(desk, key);
        }
        new
    }

    /// Another thing is on show under this key: what comes for the one before is nobody's.
    fn anew(&mut self, desk: D, key: Key) {
        let r = &mut self.reads[key as usize];
        let waits = r.waits;
        *r = Read {
            waits,
            ..Read::default()
        };
        self.read(desk, key);
    }

    fn feed(&self, desk: D) {
        let on = self.show.is_some() || self.fed;
        desk.send(&Obj::new().str("t", "live").bool("board", on).end());
    }

    fn merged(&self, lane: &Lane) -> Lane {
        let mut lane = lane.clone();
        let Some(live) = self.live.get(&lane.id) else {
            return lane;
        };
        if lane.status.settled() {
            return lane;
        }
        if lane.status != live.status {
            lane.status = live.status.clone();
            (lane.reason, lane.waiting) = (None, None);
        }
        if lane.status.settled() && lane.ended.is_none() {
            lane.ended = self.ended.get(&lane.id).copied();
        }
        let spark = lane.live.take().and_then(|l| l.spark);
        lane.live = Some(LiveIn {
            spark: live.spark.clone().or(spark),
            ..live.clone()
        });
        lane
    }

    /// Tells the window of the agents and the order on show, when they changed.
    fn tell(&mut self, desk: D) {
        if let Some(rows) = &self.rows {
            let mut rows: Vec<Agent> = rows
                .iter()
                .map(|a| Agent {
                    lane: self.merged(&a.lane),
                    of: a.of.clone(),
                })
                .collect();
            // The feed may know that the lead works before the list does.
            if let Some((bot, _)) = &self.show
                && let id = lead_id(bot)
                && let Some(live) = self.live.get(&id)
                && !rows.iter().any(|a| a.lane.id == id)
            {
                rows.push(lead(bot, live));
            }
            let said = Heard::Agents {
                of: self.scope(),
                rows,
                old: self.old,
                ahead: self.ahead,
            };
            if self.told.as_ref() != Some(&said) {
                self.told = Some(said.clone());
                desk.say(said);
            }
        }
        if let Some(page) = &self.order {
            let mut page = page.clone();
            for lane in page.order.lanes.iter_mut().chain(&mut page.done) {
                *lane = self.merged(lane);
            }
            let said = Heard::Order(page.order.id.clone(), Ok(page));
            if self.told_order.as_ref() != Some(&said) {
                self.told_order = Some(said.clone());
                desk.say(said);
            }
        }
    }

    fn listed(&mut self, desk: D, answer: Result<Json<'_>, CallError>) {
        if !self.came(desk, Key::List, &answer) {
            return;
        }
        let raw = answer.as_ref().ok().map(|j| j.raw());
        let list = match read::<AgentsIn>(answer.clone()) {
            Ok(list) => list.agents,
            Err(e) => {
                // The last thing said is now this: the same rows after it are news again.
                let said = Heard::NoAgents(self.scope(), e);
                self.told = Some(said.clone());
                return desk.say(said);
            }
        };
        let on_checks = list.iter().any(|a| {
            let l = &a.lane;
            let on = l.reason.as_deref().is_some_and(|r| r.contains("wait_ci"));
            on && l.status == Status::Idle
        });
        if on_checks && !std::mem::replace(&mut self.checks, true) {
            desk.later(CHECKS, Tag::Checks);
        }
        let due = self.kept.is_none_or(|at| at.elapsed() >= KEEP);
        if let Some(raw) = raw.filter(|r| due && r.len() <= KEEP_MOST) {
            self.kept = Some(Instant::now());
            desk.keep("list", &format!("{}\n{raw}", scope(self.scope().as_ref())));
        }
        let was = self.lead().cloned();
        (self.rows, self.old) = (Some(list), false);
        self.tell(desk);
        if self.turn && self.lead() != was.as_ref() {
            self.anew(desk, Key::Turn);
        }
    }

    /// Another chat's pins: as they were kept, until they are read.
    fn pins(&mut self, desk: D) {
        if let Some((bot, _)) = self.show.as_ref().filter(|_| self.pins)
            && let Some(kept) = desk.kept("pins")
            && let Some((of, list)) = kept.split_once('\n')
            && of == scope(Some(bot))
            && let Some(list) = Json::parse_str(list).and_then(PinsIn::wire)
        {
            desk.say(Heard::Pins(bot.clone(), Ok(list.pins)));
        }
        self.anew(desk, Key::Pins);
    }

    fn pinned(&mut self, desk: D, bot: BotId, got: Result<Json<'_>, CallError>) {
        if let Ok(list) = &got {
            desk.keep("pins", &format!("{}\n{}", scope(Some(&bot)), list.raw()));
        }
        desk.say(Heard::Pins(bot, read::<PinsIn>(got).map(|p| p.pins)));
    }

    fn open(&mut self, desk: D, page: Option<Page>) {
        if self.page == page {
            return;
        }
        let parts = |a: &Area| {
            let (order, task) = (a.order_id().cloned(), a.task().cloned());
            (order, task, a.thread().cloned())
        };
        let before = parts(self);
        self.page = page;
        let now = parts(self);
        if before.0 != now.0 {
            (self.order, self.told_order) = (None, None);
            self.anew(desk, Key::Order);
        }
        if before.1 != now.1 {
            self.anew(desk, Key::Task);
        }
        if before.2 != now.2 {
            self.anew(desk, Key::Work);
        }
    }
}

fn work(thread: &Thread, before: Option<&str>) -> String {
    Obj::new()
        .str("machineId", &thread.machine)
        .str("threadId", &thread.id)
        .num("limit", STEPS)
        .maybe(before, |o, b| o.str("before", b))
        .end()
}

fn lead(bot: &BotId, live: &LiveIn) -> Agent {
    Agent {
        lane: Lane {
            id: live.id.clone(),
            task: None,
            title: String::new(),
            role: Role::Lead,
            status: live.status.clone(),
            reason: None,
            branch: None,
            effort: None,
            model: None,
            model_name: None,
            profile: None,
            pr: None,
            started: None,
            ended: None,
            waiting: None,
            thread: None,
            sandbox: None,
            live: Some(live.clone()),
        },
        of: Whose {
            bot: bot.clone(),
            bot_title: String::new(),
            order: None,
            size: None,
        },
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Show(show) => {
                if self.show == show {
                    return;
                }
                let of = self.scope();
                let was = std::mem::replace(&mut self.show, show);
                if was.is_some() != self.show.is_some() {
                    self.live.clear();
                    self.feed(desk);
                }
                if self.show.is_none() {
                    return;
                }
                let first = self.told.is_none();
                if of != self.scope() {
                    (self.rows, self.told) = (None, None);
                }
                // The panel of its steps closes with its chat.
                self.turn &= was.as_ref().map(|w| &w.0) == self.show.as_ref().map(|s| &s.0);
                if first
                    && let Some(kept) = desk.kept("list")
                    && let Some((of, list)) = kept.split_once('\n')
                    && of == scope(self.scope().as_ref())
                    && let Some(list) = Json::parse_str(list).and_then(AgentsIn::wire)
                {
                    (self.rows, self.old) = (Some(list.agents), true);
                    self.tell(desk);
                }
                self.anew(desk, Key::List);
                if was.map(|w| w.0) != self.show.as_ref().map(|s| s.0.clone()) {
                    self.anew(desk, Key::Board);
                    self.anew(desk, Key::Also);
                    self.anew(desk, Key::Letters);
                    self.pins(desk);
                    self.simple(desk);
                }
            }
            Ask::Also(on) => {
                if on && !std::mem::replace(&mut self.also, on) {
                    self.soon(desk, Key::Also);
                }
                self.also = on;
            }
            Ask::Feed(on) => {
                // Asked for again, the hub's next frame is a whole one.
                if std::mem::replace(&mut self.fed, on) != on && (on || self.show.is_none()) {
                    self.feed(desk);
                }
            }
            Ask::Letters(on) => {
                if on && !std::mem::replace(&mut self.letters, on) {
                    self.soon(desk, Key::Letters);
                }
                self.letters = on;
            }
            Ask::Pins(on) => {
                if on && !std::mem::replace(&mut self.pins, on) {
                    self.pins(desk);
                }
                self.pins = on;
            }
            Ask::Simple(on) => {
                if on && !std::mem::replace(&mut self.simple, on) {
                    self.simple(desk);
                }
                self.simple = on;
            }
            Ask::Turn(on) => {
                if on && !std::mem::replace(&mut self.turn, on) {
                    self.anew(desk, Key::Turn);
                }
                self.turn = on;
            }
            Ask::Dismiss {
                bot: b,
                message,
                part,
            } => {
                let input = Obj::new()
                    .raw("projectRef", &bot(&b))
                    .str("messageId", &message)
                    .num("part", part.into())
                    .end();
                desk.call("chat_ask_dismiss", &input, CALL_TIMEOUT, Tag::Dismiss);
            }
            Ask::Pin {
                bot: b,
                message,
                pinned,
            } => {
                let input = Obj::new()
                    .raw("projectRef", &bot(&b))
                    .str("messageId", &message)
                    .bool("pinned", pinned)
                    .end();
                desk.call("chat_message_pin", &input, CALL_TIMEOUT, Tag::Pin(b, pinned));
            }
            Ask::Open(page) => self.open(desk, page),
            Ask::Older { thread, before } => {
                let input = work(&thread, Some(&before));
                let tag = Tag::Work {
                    thread: thread.id,
                    before: Some(before),
                };
                desk.call("agent_work", &input, CALL_TIMEOUT, tag);
            }
            Ask::Again => {
                for key in Key::ALL {
                    self.reads[key as usize].seen = None;
                    self.read(desk, key);
                }
            }
            Ask::Stop(task) => {
                let input = Obj::new().str("taskId", &task).end();
                desk.call("task_stop", &input, CALL_TIMEOUT, Tag::Stop(task));
            }
            Ask::Steer {
                task,
                text,
                now,
                request,
            } => {
                let input = Obj::new()
                    .raw("target", &Obj::new().str("taskId", &task).end())
                    .str("text", &text)
                    .str("mode", if now { "now" } else { "queue" })
                    .str("clientRequestId", &request)
                    .end();
                desk.call("steer_send", &input, CALL_TIMEOUT, Tag::Steer(request));
            }
            Ask::TakeBack(steer) => {
                let input = Obj::new().str("steerId", &steer).end();
                desk.call(
                    "steer_withdraw",
                    &input,
                    CALL_TIMEOUT,
                    Tag::TakeBack(steer),
                );
            }
            Ask::Told { bot, thread } => {
                let input = Obj::new()
                    .str("machineId", &thread.machine)
                    .str("threadId", &thread.id)
                    .end();
                let tag = Tag::Told(bot, thread.id);
                desk.call("session_prompt_get", &input, CALL_TIMEOUT, tag);
            }
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, got: Result<Json<'_>, CallError>) {
        let shown = self.show.as_ref().map(|s| &s.0);
        match tag {
            Tag::List(of) => {
                if self.show.is_some() && of == self.scope() {
                    self.listed(desk, got);
                }
            }
            Tag::Board(b) => {
                if shown != Some(&b) || !self.came(desk, Key::Board, &got) {
                    return;
                }
                match read::<BoardIn>(got) {
                    Ok(mut board) => {
                        board.orders.iter_mut().for_each(|o| o.lanes.clear());
                        desk.say(Heard::Orders(b, board.orders));
                    }
                    Err(e) => desk.say(Heard::NoOrders(b, e)),
                }
            }
            Tag::Also(b) => {
                if shown == Some(&b) && self.came(desk, Key::Also, &got) {
                    desk.say(Heard::Also(b, read::<WorkIn>(got).map(|w| w.items)));
                }
            }
            Tag::Letters(b) => {
                if shown != Some(&b) || !self.came(desk, Key::Letters, &got) {
                    return;
                }
                // An older hub has none, and says that it doesn't know the call.
                if let Ok(count) = read::<LettersIn>(got) {
                    desk.say(Heard::Letters(b, count.total));
                }
            }
            Tag::Pins(b) => {
                if shown == Some(&b) && self.came(desk, Key::Pins, &got) {
                    self.pinned(desk, b, got);
                }
            }
            Tag::Waiting(b, later) => {
                if shown == Some(&b) {
                    self.waiting(desk, b, later, got);
                }
            }
            Tag::Coming(b) => {
                if shown == Some(&b) {
                    self.coming(desk, b, got);
                }
            }
            Tag::Dismiss => match got {
                Ok(_) => self.soon(desk, Key::Waiting),
                Err(why) => {
                    // It waits still: what the window took away comes back.
                    self.reads[Key::Waiting as usize].seen = None;
                    self.soon(desk, Key::Waiting);
                    desk.say(Heard::NotDismissed(why));
                }
            },
            Tag::Pin(b, pinned) => match got {
                // Another bot is on show by now: its pins stay, and these are read when this one shows again.
                Ok(_) if shown != Some(&b) => {}
                Ok(_) => {
                    // The next read may say again what the last one did.
                    self.reads[Key::Pins as usize].seen = None;
                    self.pinned(desk, b, got);
                }
                Err(why) => desk.say(Heard::NotPinned { pinned, why }),
            },
            Tag::Order(id) => {
                if self.order_id() != Some(&id) || !self.came(desk, Key::Order, &got) {
                    return;
                }
                match read::<OrderPage>(got) {
                    Ok(page) => {
                        self.order = Some(Box::new(page));
                        self.tell(desk);
                    }
                    Err(e) => {
                        let said = Heard::Order(id, Err(e));
                        self.told_order = Some(said.clone());
                        desk.say(said);
                    }
                }
            }
            Tag::Task(id) => {
                if self.task() == Some(&id) && self.came(desk, Key::Task, &got) {
                    let task = read::<TaskOut>(got).map(|t| Box::new(t.task.into()));
                    desk.say(Heard::Task(id, task));
                }
            }
            Tag::Work { thread, before } => {
                let ours = self.thread().is_some_and(|t| t.id == thread);
                if ours && (before.is_some() || self.came(desk, Key::Work, &got)) {
                    let work = read(got);
                    desk.say(Heard::Work {
                        thread,
                        before,
                        work,
                    });
                }
            }
            Tag::Turn(b, thread) => {
                let ours = shown == Some(&b) && self.lead().is_some_and(|t| t.id == thread);
                if ours && self.came(desk, Key::Turn, &got) {
                    let steps = read::<Work>(got).map(|w| w.steps);
                    let runs = |s: &&Step| s.action.as_ref().is_some_and(|a| a.status == "running");
                    let two = steps.iter().flatten().filter(runs).count() > 1;
                    if two && !std::mem::replace(&mut self.two, true) {
                        desk.later(TWO, Tag::Two);
                    }
                    desk.say(Heard::Turn(b, steps));
                }
            }
            Tag::Stop(task) => {
                let failed = read::<StopOut>(got).err();
                if failed.is_none() {
                    self.soon(desk, Key::List);
                    self.soon(desk, Key::Task);
                }
                desk.say(Heard::Stopped(task, failed));
            }
            Tag::Steer(request) => {
                desk.say(Heard::Steered(request, read(got).map(Box::new)));
                self.soon(desk, Key::Order);
            }
            Tag::TakeBack(steer) => {
                desk.say(Heard::TookBack(steer, read(got).map(Box::new)));
                self.soon(desk, Key::Order);
            }
            Tag::Told(b, thread) => match read::<ToldOut>(got) {
                Ok(told) => {
                    let input = Obj::new().raw("projectRef", &bot(&b)).end();
                    let tag = Tag::Prompts(thread, Box::new(told.session));
                    desk.call("prompt_get", &input, CALL_TIMEOUT, tag);
                }
                Err(e) => desk.say(Heard::Told(thread, Err(e))),
            },
            Tag::Prompts(thread, of) => {
                // Without their titles they show by their ids.
                let prompts = read::<PromptsOut>(got).map_or_else(|_| Vec::new(), |p| p.prompts);
                let told = Told { of: *of, prompts };
                desk.say(Heard::Told(thread, Ok(Box::new(told))));
            }
            Tag::Due(_) | Tag::Checks | Tag::Two => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        let Some((bot, all)) = &self.show else { return };
        let word = |key| event.get(key).and_then(Json::str);
        // One that names no bot may be about any.
        let ours = word("projectId").is_none_or(|p| p == bot.project.as_str());
        let of = |all: &[&str]| all.iter().any(|p| kind.starts_with(p));
        let names = |id: Option<&String>| id.is_some_and(|id| event.raw().contains(&**id));
        let landed = matches!(
            kind,
            "pr.merged" | "workstream.done" | "project.added" | "project.removed"
        );
        let agents = landed || of(&["task.", "lead.", "change."]) || kind.starts_with("steer.");
        if agents && (ours || *all) {
            self.soon(desk, Key::List);
        }
        let orders = matches!(
            kind,
            "pr.merged" | "review.verdict" | "lead.started" | "lead.woken"
        );
        let orders = orders
            || of(&[
                "workstream.",
                "task.",
                "change.",
                "request.",
                "steer.",
                "plan.",
            ]);
        if orders && ours {
            self.soon(desk, Key::Board);
        }
        if orders && (names(self.order_id()) || names(self.task())) {
            self.soon(desk, Key::Order);
        }
        if landed || of(&["work.", "task.", "change."]) {
            self.soon(desk, Key::Also);
        }
        if ours && (kind.starts_with("agent.message") || kind.starts_with("steer.")) {
            self.soon(desk, Key::Letters);
        }
        if ours && kind == "chat.message_pins" {
            self.soon(desk, Key::Pins);
        }
        if ours && of(&["chat.message", "chat.waiting", "request."]) {
            self.soon(desk, Key::Waiting);
        }
        if kind.starts_with("automation.") {
            self.soon(desk, Key::Coming);
        }
        if kind.starts_with("task.") && names(self.task()) {
            self.soon(desk, Key::Task);
        }
        let thread = word("threadId");
        if self.turn && kind.starts_with("thread.") && thread.is_some() && thread.as_deref() == self.lead().map(|t| &*t.id) {
            self.soon(desk, Key::Turn);
        }
        if kind.starts_with("thread.")
            && thread.is_some()
            && thread.as_deref() == self.thread().map(|t| t.id.as_str())
        {
            self.soon(desk, Key::Work);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        if self.fed || self.show.is_some() {
            self.feed(desk);
        }
        if self.show.is_none() {
            return;
        }
        for key in Key::ALL {
            self.read(desk, key);
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Due(key) => {
                self.reads[key as usize].waits = false;
                self.read(desk, key);
            }
            Tag::Checks => {
                self.checks = false;
                self.soon(desk, Key::List);
            }
            Tag::Two => {
                self.two = false;
                // A step still at it says the same again: that is what is looked for.
                self.reads[Key::Turn as usize].seen = None;
                self.soon(desk, Key::Turn);
            }
            _ => {}
        }
    }

    fn frame(&mut self, desk: &mut dyn Desk<Self>, kind: &str, frame: Json<'_>) {
        if kind != "live" || self.show.is_none() {
            return;
        }
        let Some(frame) = Frame::wire(frame) else {
            return;
        };
        if frame.full {
            self.live.clear();
            // Less than two seconds is the way here, not the clock.
            let ahead = frame.at.0 - Time::now().0;
            self.ahead = if ahead.abs() < 2000 { 0 } else { ahead };
        }
        let lead = self.show.as_ref().filter(|_| self.turn).map(|(bot, _)| lead_id(bot));
        let mut moved = false;
        for mut lane in frame.lanes {
            if lane.status.settled() {
                self.ended.entry(lane.id.clone()).or_insert(frame.at);
            }
            let was = self.live.remove(&lane.id);
            if lead.as_ref() == Some(&lane.id) {
                let now = |l: &LiveIn| l.now.as_ref().map(|n| (n.since, n.activity.kind.clone()));
                let ends = |l: &LiveIn| l.spark.as_ref().map(|s| s.end);
                let other = was.as_ref().and_then(now) != now(&lane);
                let work = lane.spark.as_ref().is_some_and(|s| s.samples.last().is_some_and(|n| *n > 0));
                moved |= other || work && was.as_ref().and_then(ends) != ends(&lane);
            }
            lane.spark = lane.spark.or(was.and_then(|w| w.spark));
            self.live.insert(lane.id.clone(), lane);
        }
        if moved {
            self.soon(desk, Key::Turn);
        }
        self.tell(desk);
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "agents_list",
    "orders_board",
    "work_list",
    "agent_messages",
    "chat_message_pins",
    "chat_message_pin",
    "chat_history",
    "chat_ask_dismiss",
    "automation_list",
    "order_get",
    "task_get",
    "agent_work",
    "task_stop",
    "steer_send",
    "steer_withdraw",
    "session_prompt_get",
    "prompt_get",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    wire::shapes()
}

#[cfg(test)]
mod tests;
