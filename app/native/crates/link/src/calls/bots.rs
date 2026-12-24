//! A bot's own settings, its memory, rules and approvals, and fleetd's prompts.
//!
//! The window says what is on show ([`Ask::Show`]), and each of those is read then, again on the events that change
//! it, and again when the link is back. A change ([`Act`]) is told as done only once what it changed was read again,
//! so a control never falls back to its old value in between.

use std::collections::{BTreeMap, VecDeque};
use std::time::Duration;

use super::shown::unread;
use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::row::id_json;
use crate::shapes::Stored;
use crate::wire::{Shape, Wire};

pub mod memory;
mod wires;
pub use wires::*;

/// Something a page shows.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Read {
    /// Every bot, archived ones too, and how many agents run.
    Fleet,
    Settings(BotId),
    /// What only the bot's machine can say: its computer (this repository's, or its own) and whether it keeps
    /// sign-ins. Slow, and fails while the machine is away.
    Computer(BotId, Option<String>),
    Approvals(BotId),
    Purchases(BotId),
    /// The vault's cards it may use.
    Cards(BotId),
    /// 1Password's.
    Imports(BotId),
    Boxes,
    /// A bot's memory, or what the leads remember of this person.
    Memory(Option<BotId>),
    /// The nightly cleanup of its memory.
    Nightly(BotId),
    /// What to ask another assistant for its memory.
    ImportWords,
    Prompts(Option<BotId>),
    Prompt(Option<BotId>, String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Got {
    Fleet(Fleet),
    Settings(Of),
    Computer(Of),
    Approvals(Approvals),
    Purchases(Purchases),
    Cards(Cards),
    Imports(Imports),
    Boxes(Boxes),
    Memory(Memory),
    Nightly(Option<Nightly>),
    ImportWords(String),
    Prompts(Prompts),
    Prompt(Text),
}

#[derive(Debug)]
pub enum Ask {
    /// All that is on show now. What wasn't before is read, from this computer first.
    Show(Vec<Read>),
    /// Once more: it failed.
    Again(Read),
    Do(Act),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    Set(BotId, Set),
    Approvals(BotId, Asks),
    /// The card it pays with, or none.
    Card(BotId, Option<String>),
    ForgetSignins(BotId),
    /// None takes it away.
    Picture(BotId, Option<Photo>),
    Rebuild(BotId, Option<String>),
    AddRepo(BotId, NewRepo),
    RemoveRepo(BotId, String),
    /// How many agents at once, or the workspace's default; and whether those over it stop now.
    Agents(BotId, Option<u64>, bool),
    Memory(File, Change),
    /// Keeps these, or not; the first that fails ends it.
    Held(BotId, Vec<String>, bool),
    /// Undoes a change of memory, or one item of a cleanup.
    Undo(BotId, String, Option<u64>),
    CleanUp(BotId),
    Import(String),
    Prompt(Words),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Set {
    Color(String),
    Shape(String),
    Issues(bool),
    Proof(bool),
    Simple(bool),
    OwnMachines(bool),
    MergeMode(MergeMode),
    Merges(Merger),
    Rules(Risks),
    /// Ends fleetd's keeping a repository's branches up to date.
    UpToDateOff(String),
}

/// A picture on this computer and the square of it that shows, in its own pixels.
#[derive(Clone, Debug, PartialEq)]
pub struct Photo {
    pub path: std::path::PathBuf,
    pub x: u64,
    pub y: u64,
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct NewRepo {
    /// A folder (`/srv/web`) or an address to clone.
    pub from: String,
    pub name: Option<String>,
    /// Said once its folder turned out to hold it already.
    pub there: Option<There>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum There {
    Use,
    Copy,
}

/// A bot's file, or the person's own; its topic, or none for the first.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct File {
    pub bot: Option<BotId>,
    pub topic: Option<String>,
}

impl File {
    pub fn name(&self) -> String {
        match (&self.topic, &self.bot) {
            (Some(topic), _) => format!("{topic}.md"),
            (None, None) => "user.md".into(),
            (None, Some(_)) => "MEMORY.md".into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Change {
    /// A line says this now, or is gone.
    Line { at: usize, raw: String, text: Option<String> },
    /// A deleted one is back.
    Back { at: usize, raw: String },
    /// All of it, as it was opened and as it is now. Refused when another wrote in between.
    Whole { from: String, text: String },
}

/// An edit of one of fleetd's prompts, for every bot or one.
#[derive(Clone, Debug, PartialEq)]
pub struct Words {
    pub bot: Option<BotId>,
    pub id: String,
    /// None goes back to fleetd's own.
    pub text: Option<String>,
    /// The words of fleetd's own it began from.
    pub base: Option<String>,
    /// Only says what is wrong with it.
    pub check: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Got(Read, Result<Box<Got>, Trouble>),
    Did(Box<Act>, Result<Done, Trouble>),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Done {
    Done,
    Added(Box<RepoAdded>),
    /// Nothing was added: this folder holds the repository already. Use it, or make a copy?
    There(String),
    Removed(Option<String>),
    /// How many agents stopped.
    Paused(usize),
    Building(Image),
    /// Or why it doesn't run.
    Cleaning(Option<String>),
    Imported(Imported),
    /// Nothing was imported: that is a bot's work, and there is none yet.
    NoBot,
    Prompt(Saved),
}

pub enum Tag {
    Got(Read),
    Did(Act),
    /// The next of `Act::Held`.
    Held(Act, usize),
    /// Memory as it is now, for the change that is first in line, and that change.
    Now,
    Changed,
    Piece(Box<Upload>),
    /// Agents came and went: the numbers may be read once more.
    Moved,
}

/// A picture on its way.
pub struct Upload {
    act: Act,
    bytes: Result<Vec<u8>, String>,
    name: String,
    sent: usize,
    id: Option<String>,
    put: bool,
}

/// The hub takes this much of a file with the call that ends it, and pieces of this size (a multiple of three) before.
const LAST: usize = 256 * 1024;
const PIECE: usize = 510 * 1024;
const FIRST: usize = 65_535;
const MOST: u64 = 25 * 1024 * 1024;

const SLOW: Duration = Duration::from_secs(120);
const IMPORT: Duration = Duration::from_secs(300);
const IMPORTS: Duration = Duration::from_secs(240);
const MOVED: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct Area {
    shown: Vec<Read>,
    reads: BTreeMap<Read, One>,
    /// Done, and told once these were read again.
    waits: Vec<(Act, Result<Done, Trouble>, Vec<Read>)>,
    /// One at a time: each starts from what the one before made.
    changes: VecDeque<(File, Change)>,
    moved: bool,
}

#[derive(Default)]
struct One {
    reading: Reading,
    said: bool,
}

impl Area {
    fn read(&mut self, desk: &mut dyn Desk<Self>, read: &Read) {
        if self.reads.entry(read.clone()).or_default().reading.want() {
            send(desk, read);
        }
    }

    fn show(&mut self, desk: &mut dyn Desk<Self>, all: Vec<Read>) {
        let before = std::mem::replace(&mut self.shown, all.clone());
        for read in all.iter().filter(|r| !before.contains(r)) {
            let one = self.reads.entry(read.clone()).or_default();
            if !std::mem::replace(&mut one.said, true) {
                let kept = kept_as(read).and_then(|name| desk.kept(&name));
                let got = kept.as_deref().and_then(Json::parse_str).and_then(|j| answer(read, j));
                if let Some(got) = got {
                    desk.say(Heard::Got(read.clone(), Ok(got.into())));
                }
            }
            self.read(desk, read);
        }
        for read in before.iter().filter(|r| !all.contains(r)) {
            self.settled(desk, read);
        }
    }

    /// Nothing more is on its way for it: what waited for it is told.
    fn settled(&mut self, desk: &mut dyn Desk<Self>, read: &Read) {
        for wait in &mut self.waits {
            wait.2.retain(|r| r != read);
        }
        for (act, done, _) in self.waits.extract_if(.., |w| w.2.is_empty()) {
            desk.say(Heard::Did(act.into(), done));
        }
    }

    fn did(&mut self, desk: &mut dyn Desk<Self>, act: Act, done: Result<Done, Trouble>) {
        let again: Vec<Read> = self.shown.iter().filter(|r| touches(&act, r)).cloned().collect();
        for read in &again {
            self.read(desk, read);
        }
        // Why it failed waits for nothing, and a computer answers when it can.
        let mut first = again;
        first.retain(|r| done.is_ok() && !matches!(r, Read::Computer(..)));
        self.waits.push((act, done, first));
        self.settled(desk, &Read::ImportWords);
    }

    fn act(&mut self, desk: &mut dyn Desk<Self>, act: Act) {
        match &act {
            Act::Memory(file, change) => {
                self.changes.push_back((file.clone(), change.clone()));
                if self.changes.len() == 1 {
                    self.change(desk);
                }
            }
            Act::Held(..) => held(desk, act, 0),
            Act::Picture(_, Some(photo)) => {
                let path = photo.path.clone();
                let read = move || {
                    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
                    let bytes = match std::fs::metadata(&path) {
                        Ok(m) if m.len() > MOST => Err(format!("{name} is over 25 MB.")),
                        _ => std::fs::read(&path).map_err(|e| format!("{name} couldn't be read: {e}.")),
                    };
                    Tag::Piece(Box::new(Upload { act, bytes, name, sent: 0, id: None, put: false }))
                };
                desk.aside("bot-picture", Box::new(read));
            }
            _ => {
                let (tool, input, timeout) = request(&act);
                desk.call(tool, &input, timeout, Tag::Did(act));
            }
        }
    }

    /// The first change in line begins with the memory as it is now.
    fn change(&mut self, desk: &mut dyn Desk<Self>) {
        if let Some((file, _)) = self.changes.front() {
            desk.call("memory_get", &of_bot(&file.bot).end(), CALL_TIMEOUT, Tag::Now);
        }
    }

    fn changed(&mut self, desk: &mut dyn Desk<Self>, done: Result<Done, Trouble>) {
        if let Some((file, change)) = self.changes.pop_front() {
            self.did(desk, Act::Memory(file, change), done);
        }
        self.change(desk);
    }

    fn upload(&mut self, desk: &mut dyn Desk<Self>, mut up: Box<Upload>) {
        let (bytes, mime) = match &up.bytes {
            Ok(bytes) => (bytes, crate::files::mime(&up.name, bytes)),
            Err(why) => {
                let why = Trouble { message: why.clone(), ..Trouble::default() };
                return self.did(desk, up.act, Err(why));
            }
        };
        let left = bytes.len() - up.sent;
        up.put = left <= LAST;
        let size = match (up.put, up.sent) {
            (true, _) => left,
            (_, 0) => FIRST,
            // Some is left for the call that ends it.
            _ if left <= PIECE => LAST / 3 * 3,
            _ => PIECE,
        };
        let piece = crate::b64::standard(&bytes[up.sent..up.sent + size]);
        let input = Obj::new().str("dataB64", &piece);
        let input = input.maybe(up.id.as_deref(), |o, id| o.str("uploadId", id));
        let (tool, input) = if up.put {
            let input = input.str("name", &up.name);
            ("attachment_put", input.str("mime", mime.unwrap_or("application/octet-stream")))
        } else {
            let at = up.id.as_ref().map(|_| up.sent as u64);
            ("attachment_part", input.maybe(at, |o, at| o.num("offset", at)))
        };
        up.sent += size;
        desk.call(tool, &input.end(), SLOW, Tag::Piece(up));
    }

    fn uploaded(&mut self, desk: &mut dyn Desk<Self>, mut up: Box<Upload>, got: Result<Json<'_>, CallError>) {
        let json = match got {
            Ok(json) => json,
            Err(e) => return self.did(desk, up.act, Err(e.into())),
        };
        if !up.put {
            up.id = json.get("uploadId").and_then(Json::str).map(Into::into);
            return self.upload(desk, up);
        }
        let Some(stored) = Stored::wire(json) else {
            return self.did(desk, up.act, Err(unread().into()));
        };
        let Act::Picture(bot, Some(p)) = &up.act else { return };
        let crop = Obj::new().num("x", p.x).num("y", p.y).num("size", p.size).end();
        let input = flat(bot).str("attachmentId", &stored.id).raw("crop", &crop).end();
        desk.call("project_avatar_set", &input, SLOW, Tag::Did(up.act));
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Show(all) => self.show(desk, all),
            Ask::Again(read) => self.read(desk, &read),
            Ask::Do(act) => self.act(desk, act),
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, got: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Got(read) => {
                if let (Ok(json), Some(name)) = (&got, kept_as(&read)) {
                    let text = to_keep(&read, *json);
                    if desk.kept(&name).as_deref() != Some(&text) {
                        desk.keep(&name, &text);
                    }
                }
                let got = got.and_then(|json| answer(&read, json).map(Box::new).ok_or_else(unread));
                desk.say(Heard::Got(read.clone(), got.map_err(Into::into)));
                let one = self.reads.entry(read.clone()).or_default();
                one.said = true;
                if !one.reading.came() {
                    self.settled(desk, &read);
                } else if self.shown.contains(&read) {
                    send(desk, &read);
                } else {
                    one.reading = Reading::default();
                }
            }
            Tag::Did(act) => {
                let done = match (&act, got) {
                    (Act::AddRepo(..), Err(e)) if e.reason.as_deref() == Some("same_repo_there") => {
                        Ok(Done::There(folder(&e.message).into()))
                    }
                    (Act::Import(_), Err(e)) if e.reason.as_deref() == Some("no_project") => Ok(Done::NoBot),
                    (_, Err(e)) => Err(e.into()),
                    (_, Ok(json)) => done(&act, json).ok_or_else(|| unread().into()),
                };
                self.did(desk, act, done);
            }
            Tag::Held(act, at) => match got {
                Err(e) => self.did(desk, act, Err(e.into())),
                Ok(_) => match &act {
                    Act::Held(_, all, _) if at + 1 < all.len() => held(desk, act, at + 1),
                    _ => self.did(desk, act, Ok(Done::Done)),
                },
            },
            Tag::Now => {
                let Some((file, change)) = self.changes.front() else { return };
                let now = got.and_then(|json| Memory::wire(json).ok_or_else(unread));
                let new = now.map_err(Trouble::from).and_then(|m| changed(&m, file, change));
                match new {
                    Err(why) => self.changed(desk, Err(why)),
                    Ok(None) => self.changed(desk, Ok(Done::Done)),
                    Ok(Some(text)) => {
                        let scope = if file.bot.is_some() { "project" } else { "user" };
                        let input = of_bot(&file.bot).str("scope", scope);
                        let input = input.maybe(file.topic.as_deref(), |o, t| o.str("topic", t));
                        let input = input.str("text", &text).end();
                        desk.call("memory_set", &input, CALL_TIMEOUT, Tag::Changed);
                    }
                }
            }
            Tag::Changed => self.changed(desk, got.map(|_| Done::Done).map_err(Into::into)),
            Tag::Piece(up) => self.uploaded(desk, up, got),
            Tag::Moved => {}
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Piece(up) => self.upload(desk, up),
            Tag::Moved => {
                self.moved = false;
                if self.shown.contains(&Read::Fleet) {
                    self.read(desk, &Read::Fleet);
                }
            }
            _ => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        let word = |key| event.get(key).and_then(Json::str).map(String::from);
        let of = word("machineId").zip(word("projectId"));
        let of = of.map(|(machine, project)| BotId { machine, project });
        let again: Vec<Read> =
            self.shown.iter().filter(|r| stale(r, kind, of.as_ref())).cloned().collect();
        for read in again {
            self.read(desk, &read);
        }
        // Agents come and go in bursts, and this is the workspace's largest answer.
        let moves = kind.starts_with("task.") && self.shown.contains(&Read::Fleet);
        if moves && !std::mem::replace(&mut self.moved, true) {
            desk.later(MOVED, Tag::Moved);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        // Nothing of the link before is still on its way.
        for one in self.reads.values_mut() {
            one.reading = Reading::default();
        }
        for read in self.shown.clone() {
            self.read(desk, &read);
        }
    }
}

fn send(desk: &mut dyn Desk<Area>, read: &Read) {
    let (tool, input, timeout) = question(read);
    desk.call(tool, &input, timeout, Tag::Got(read.clone()));
}

/// The hub's tool for it, and what that is asked.
pub fn question(read: &Read) -> (&'static str, String, Duration) {
    let (tool, input, timeout) = match read {
        Read::Fleet => ("fleetd_status", Obj::new(), CALL_TIMEOUT),
        // Without its machine: the workspace answers at once, also while that is away.
        Read::Settings(bot) => ("project_settings_get", flat(bot).bool("machine", false), CALL_TIMEOUT),
        Read::Computer(bot, repo) => {
            let input = flat(bot).maybe(repo.as_deref(), |o, repo| o.str("repo", repo));
            ("project_settings_get", input, CALL_TIMEOUT)
        }
        Read::Approvals(bot) => ("project_approvals", flat(bot), CALL_TIMEOUT),
        Read::Purchases(bot) => ("project_purchases", flat(bot), CALL_TIMEOUT),
        Read::Cards(bot) => {
            let input = flat(bot).str("kind", "card").bool("usable", true);
            ("vault_list", input, CALL_TIMEOUT)
        }
        Read::Imports(bot) => {
            ("onepassword_cards", Obj::new().raw("project", &id_json(bot)), IMPORTS)
        }
        Read::Boxes => ("sandbox_get", Obj::new(), CALL_TIMEOUT),
        Read::Memory(bot) => ("memory_get", of_bot(bot), CALL_TIMEOUT),
        Read::Nightly(bot) => ("automation_list", of_bot(&Some(bot.clone())), CALL_TIMEOUT),
        Read::ImportWords => ("memory_import", Obj::new(), CALL_TIMEOUT),
        Read::Prompts(bot) => ("prompt_get", of_bot(bot), CALL_TIMEOUT),
        Read::Prompt(bot, id) => ("prompt_get", of_bot(bot).str("id", id), CALL_TIMEOUT),
    };
    (tool, input.end(), timeout)
}

/// What the hub's answer to it says.
pub fn answer(read: &Read, json: Json<'_>) -> Option<Got> {
    Some(match read {
        Read::Fleet => Got::Fleet(Fleet::wire(json)?),
        Read::Settings(_) => Got::Settings(Of::wire(json)?),
        Read::Computer(..) => Got::Computer(Of::wire(json)?),
        Read::Approvals(_) => Got::Approvals(Approvals::wire(json)?),
        Read::Purchases(_) => Got::Purchases(Purchases::wire(json)?),
        Read::Cards(_) => Got::Cards(Cards::wire(json)?),
        Read::Imports(_) => Got::Imports(Imports::wire(json)?),
        Read::Boxes => Got::Boxes(Boxes::wire(json)?),
        Read::Memory(_) => Got::Memory(Memory::wire(json)?),
        Read::Nightly(_) => Got::Nightly(Jobs::wire(json)?.refresh),
        Read::ImportWords => Got::ImportWords(Imported::wire(json)?.prompt),
        Read::Prompts(_) => Got::Prompts(Prompts::wire(json)?),
        Read::Prompt(..) => Got::Prompt(Prompts::wire(json)?.one?),
    })
}

/// What stays on this computer, for a start without the link: never a card, a purchase or a variable.
fn kept_as(read: &Read) -> Option<String> {
    let of = |what: &str, bot: &Option<BotId>| match bot {
        Some(b) => format!("{what}/{}/{}", b.machine, b.project),
        None => what.into(),
    };
    Some(match read {
        Read::Fleet => "fleet".into(),
        Read::Settings(bot) => of("settings", &Some(bot.clone())),
        Read::Approvals(bot) => of("approvals", &Some(bot.clone())),
        Read::Memory(bot) => of("memory", bot),
        Read::Prompts(bot) => of("prompts", bot),
        _ => return None,
    })
}

fn to_keep(read: &Read, json: Json<'_>) -> String {
    match read {
        Read::Fleet => only(json, &["projects", "slots", "machines"]),
        Read::Settings(_) => {
            let settings = json.get("settings").unwrap_or(Json::NULL);
            let kept = ["title", "workspaceRoot", "ownMachinesOnly", "mergeRules", "mergeShared"];
            let mut settings = only(settings, &[&kept[..], &["setup", "upToDate"]].concat());
            settings.insert_str(0, r#"{"settings":"#);
            let read_only = json.get("readOnly").and_then(Json::bool) == Some(true);
            settings + &format!(r#","readOnly":{read_only}}}"#)
        }
        _ => json.raw().into(),
    }
}

fn only(json: Json<'_>, keys: &[&str]) -> String {
    let all = json.entries().into_iter().flatten();
    let kept = all.filter(|(key, _)| keys.contains(key));
    kept.fold(Obj::new(), |o, (key, value)| o.raw(key, value.raw())).end()
}

/// Whether this event may have changed it. `of`: the bot it is about.
fn stale(read: &Read, kind: &str, of: Option<&BotId>) -> bool {
    let mine = |bot: &BotId| of.is_none_or(|of| of == bot);
    match read {
        Read::Fleet => matches!(
            kind,
            "project.settings" | "project.added" | "project.removed" | "machine.removed" | "agents.cap"
        ),
        Read::Settings(bot) | Read::Computer(bot, _) => match kind {
            "project.settings" => mine(bot),
            // Its machine is here again, or gone.
            "machine.online" | "machine.offline" => matches!(read, Read::Computer(..)),
            _ => false,
        },
        Read::Approvals(bot) => kind == "project.settings" && mine(bot),
        Read::Purchases(bot) => {
            kind == "vault.changed" || kind == "project.settings" && mine(bot) || kind == "request.updated"
        }
        Read::Cards(_) => matches!(kind, "vault.changed" | "vault.used"),
        Read::Imports(_) | Read::ImportWords => false,
        Read::Boxes => kind == "agents.cap",
        Read::Memory(bot) => kind == "memory.changed" && bot.as_ref().is_none_or(mine),
        Read::Nightly(bot) => {
            let kinds = ["memory.refresh", "memory.changed", "project.settings", "decision.recorded"];
            kinds.contains(&kind) && mine(bot)
        }
        Read::Prompts(_) | Read::Prompt(..) => {
            matches!(kind, "prompt.changed" | "prompt.default_changed")
        }
    }
}

/// Whether what it changes shows there.
fn touches(act: &Act, read: &Read) -> bool {
    match act {
        Act::Set(bot, _) => match read {
            Read::Fleet => true,
            Read::Settings(b) => b == bot,
            _ => false,
        },
        Act::Approvals(bot, _) => *read == Read::Approvals(bot.clone()),
        Act::Card(bot, _) => *read == Read::Purchases(bot.clone()),
        Act::ForgetSignins(bot) | Act::Rebuild(bot, _) => {
            matches!(read, Read::Computer(b, _) if b == bot)
        }
        Act::Picture(..) | Act::Agents(..) => *read == Read::Fleet,
        Act::AddRepo(bot, _) | Act::RemoveRepo(bot, _) => match read {
            Read::Fleet => true,
            Read::Settings(b) | Read::Computer(b, _) => b == bot,
            _ => false,
        },
        Act::Memory(file, _) => *read == Read::Memory(file.bot.clone()),
        Act::Held(..) | Act::Undo(..) => matches!(read, Read::Memory(_)),
        Act::CleanUp(bot) => *read == Read::Nightly(bot.clone()),
        Act::Import(_) => *read == Read::Memory(None),
        Act::Prompt(w) => !w.check && matches!(read, Read::Prompts(_) | Read::Prompt(..)),
    }
}

fn request(act: &Act) -> (&'static str, String, Duration) {
    let set = |bot: &BotId, set: &Set| {
        let o = flat(bot);
        match set {
            Set::Color(c) => o.str("avatarColor", c),
            Set::Shape(s) => o.str("avatarShape", s),
            Set::Issues(on) => o.bool("issueOrders", *on),
            Set::Proof(on) => o.bool("proofByUse", *on),
            Set::Simple(on) => o.bool("simpleMode", *on),
            Set::OwnMachines(on) => o.bool("ownMachinesOnly", *on),
            Set::MergeMode(m) => o.str("mergeMode", m.as_str()),
            Set::Merges(who) => o.str("merges", who.as_str()),
            Set::Rules(r) => {
                let words = |all: &'_ [String]| all.to_vec();
                let (itself, person) = (words(&r.itself), words(&r.person));
                let rules = Obj::new().strs("itself", itself.iter().map(|s| &**s));
                o.raw("mergeRules", &rules.strs("person", person.iter().map(|s| &**s)).end())
            }
            Set::UpToDateOff(repo) => o.str("upToDateOff", repo),
        }
    };
    let (tool, input, timeout) = match act {
        Act::Set(bot, what) => ("project_settings_set", set(bot, what), CALL_TIMEOUT),
        Act::Approvals(bot, mode) => {
            ("project_approvals_set", flat(bot).str("mode", mode.as_str()), CALL_TIMEOUT)
        }
        Act::Card(bot, card) => {
            let input = flat(bot).maybe(card.as_deref(), |o, card| o.str("card", card));
            ("project_card_set", input, CALL_TIMEOUT)
        }
        Act::ForgetSignins(bot) => ("project_signins_forget", flat(bot), CALL_TIMEOUT),
        Act::Picture(bot, _) => ("project_avatar_set", flat(bot), SLOW),
        Act::Rebuild(bot, repo) => {
            let input = flat(bot).maybe(repo.as_deref(), |o, repo| o.str("repo", repo));
            ("project_image_rebuild", input, CALL_TIMEOUT)
        }
        Act::AddRepo(bot, new) => {
            let input = flat(bot).maybe(new.name.as_deref(), |o, name| o.str("name", name));
            let input = match (new.from.starts_with('/'), new.there) {
                (true, _) => input.str("path", &new.from),
                (_, None) => input.str("url", &new.from),
                (_, Some(There::Use)) => input.str("url", &new.from).bool("useExisting", true),
                (_, Some(There::Copy)) => input.str("url", &new.from).bool("copy", true),
            };
            ("project_repo_add", input, CALL_TIMEOUT)
        }
        Act::RemoveRepo(bot, name) => {
            ("project_repo_remove", flat(bot).str("name", name), CALL_TIMEOUT)
        }
        Act::Agents(bot, most, pause) => {
            let input = of_bot(&Some(bot.clone()));
            let input = match most {
                Some(n) => input.num("maxAgents", *n),
                None => input.bool("followDefault", true),
            };
            let input = if *pause { input.bool("pauseExtras", true) } else { input };
            ("cap_set", Obj::new().raw("project", &input.end()), CALL_TIMEOUT)
        }
        Act::Undo(bot, message, item) => {
            let input = of_bot(&Some(bot.clone())).str("messageId", message);
            ("memory_undo", input.maybe(*item, |o, n| o.num("item", n)), CALL_TIMEOUT)
        }
        Act::CleanUp(bot) => ("memory_refresh_run", of_bot(&Some(bot.clone())), CALL_TIMEOUT),
        Act::Import(text) => ("memory_import", Obj::new().str("text", text), IMPORT),
        Act::Prompt(w) => {
            let scope = if w.bot.is_some() { "project" } else { "global" };
            let input = of_bot(&w.bot).str("id", &w.id).str("scope", scope);
            let input = match &w.text {
                Some(text) => input.str("text", text),
                None => input.bool("reset", true),
            };
            let input = input.maybe(w.base.as_deref(), |o, base| o.str("base", base));
            let input = if w.check { input.bool("dryRun", true) } else { input };
            ("prompt_set", input, CALL_TIMEOUT)
        }
        Act::Memory(..) | Act::Held(..) => unreachable!("sent in steps of their own"),
    };
    (tool, input.end(), timeout)
}

fn done(act: &Act, json: Json<'_>) -> Option<Done> {
    Some(match act {
        Act::AddRepo(..) => Done::Added(RepoAdded::wire(json)?.into()),
        Act::RemoveRepo(..) => Done::Removed(RepoGone::wire(json)?.next),
        Act::Agents(..) => Done::Paused(Capped::wire(json)?.paused.len()),
        Act::Rebuild(..) => Done::Building(Building::wire(json)?.image),
        Act::CleanUp(_) => Done::Cleaning(Started::wire(json)?.why),
        Act::Import(_) => Done::Imported(Imported::wire(json)?),
        Act::Prompt(_) => Done::Prompt(Saved::wire(json)?),
        _ => Done::Done,
    })
}

fn held(desk: &mut dyn Desk<Area>, act: Act, at: usize) {
    let Act::Held(bot, all, keep) = &act else { return };
    let Some(message) = all.get(at) else { return };
    let input = of_bot(&Some(bot.clone())).str("messageId", message).bool("keep", *keep);
    desk.call("memory_hold_answer", &input.end(), CALL_TIMEOUT, Tag::Held(act, at));
}

/// The file's new text, or none when it reads so already.
fn changed(now: &Memory, file: &File, change: &Change) -> Result<Option<String>, Trouble> {
    let name = file.name();
    let gone = |message: String| Trouble { code: "changed".into(), message, fix: None };
    let mut files = if file.bot.is_some() { now.files.iter() } else { now.yours.iter() };
    let it = match file {
        File { bot: None, topic: None } => Some(&now.you),
        File { topic, .. } => files.find(|f| f.topic == *topic),
    };
    // A file isn't there before its first entry, nor after its last.
    let text = it.map_or("", |it| it.text.as_str());
    let new = match change {
        Change::Line { at, raw, text: to } => memory::with(text, *at, raw, to.as_deref())
            .ok_or_else(|| {
                gone(format!("{name} changed since this was shown, and that entry is no longer in it."))
            })?,
        Change::Back { at, raw } => memory::back(text, *at, raw),
        Change::Whole { from, text: to } if from == text || to == text => to.clone(),
        Change::Whole { .. } => {
            return Err(gone(format!("{name} changed since you opened it, so it wasn't saved.")));
        }
    };
    Ok((new != text).then_some(new))
}

/// The folder a refusal names, `… at /srv/web.`
fn folder(message: &str) -> &str {
    let at = message.find(" at /").map_or("", |i| &message[i + 4..]);
    at.split_whitespace().next().unwrap_or_default().trim_end_matches('.')
}

fn flat(bot: &BotId) -> Obj {
    Obj::new().str("machineId", &bot.machine).str("projectId", &bot.project)
}

fn of_bot(bot: &Option<BotId>) -> Obj {
    Obj::new().maybe(bot.as_ref(), |o, bot| o.raw("projectRef", &id_json(bot)))
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "attachment_part",
    "attachment_put",
    "automation_list",
    "cap_set",
    "fleetd_status",
    "memory_get",
    "memory_hold_answer",
    "memory_import",
    "memory_refresh_run",
    "memory_set",
    "memory_undo",
    "onepassword_cards",
    "project_approvals",
    "project_approvals_set",
    "project_avatar_set",
    "project_card_set",
    "project_image_rebuild",
    "project_purchases",
    "project_repo_add",
    "project_repo_remove",
    "project_settings_get",
    "project_settings_set",
    "project_signins_forget",
    "prompt_get",
    "prompt_set",
    "sandbox_get",
    "vault_list",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        Fleet::shape(),
        Of::shape(),
        Approvals::shape(),
        Purchases::shape(),
        Cards::shape(),
        Imports::shape(),
        Boxes::shape(),
        Memory::shape(),
        Jobs::shape(),
        Started::shape(),
        Imported::shape(),
        Prompts::shape(),
        Saved::shape(),
        RepoAdded::shape(),
        RepoGone::shape(),
        Capped::shape(),
        Building::shape(),
    ]
}

#[cfg(test)]
mod tests;
