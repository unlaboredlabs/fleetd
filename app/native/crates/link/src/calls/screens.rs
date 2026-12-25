//! The live screens agents use, and their recordings: which there are, the one that is watched, the small pictures of
//! the others, a person's hands on one, and a recording read a piece at a time.
//!
//! Pictures don't go the way of everything else. They are many, large and stale at once, so they go straight from here
//! to whoever turns them into pixels ([`Sink`]); the window hears only what changed about the screen they are of.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use super::{Desk, Reading, admin, pulls};
use crate::b64;
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::BotId;
use crate::shapes::PersonRef;
use crate::wire::{Raw, Shape, Time, Wire};
use crate::{names, wire};

mod input;
mod recording;
#[cfg(test)]
mod tests;

pub use input::{Button, Input};
use recording::Read;

/// Starting a phone and installing an app on it takes its time.
const OPEN_TIMEOUT: Duration = Duration::from_secs(120);
/// What an agent did last on its screen comes with the list only, so while it shows, the list is read this often.
const STEPS_EVERY: Duration = Duration::from_secs(20);

names! {
    Kind = "SessionKind" { Browser "browser", Android "android", Ios "ios", Linux "linux_desktop", Mac "mac" }
    /// What a computer can host; its desktop is another word than a session's.
    Hosting = "SessionHost" { Browser "browser", Android "android", Ios "ios", Linux "desktop", Mac "mac" }
    State = "BrowserSessionState" { Live "live", Uploading "uploading", Recorded "recorded", Lost "lost", Expired "expired" }
    Control = "BrowserControl" { Agent "agent", Human "human", HandingBack "handing_back" }
    Turned = "ScreenOrientation" {
        Portrait "portrait", Left "landscape_left", Right "landscape_right", Down "portrait_upside_down",
    }
    Press = "ScreenControl" {
        RotateLeft "rotate_left", RotateRight "rotate_right", Shake "shake", Home "home", Lock "lock",
        Appearance "appearance", TextSize "text_size", Screenshot "screenshot", Location "location", Fold "fold", Back "back",
    }
    File = "RecordingFile" { Actions "actions", Dom "dom", Video "video", Mp4 "video_mp4" }
    Role = "MachineRole" { Agents "agents", Sessions "sessions" }
    Stage = "ScreenStage" { Waiting "waiting", Starting "starting", Installing "installing", Failed "failed" }
    Off = "HostOff" { Off "off", Unsupported "unsupported", Missing "missing", Installing "installing", Failed "failed" }
    Lend = "PhoneAct" { Use "use", HandBack "hand_back", End "end" }
    Cap = "ScreenCap" { Link "link", Busy "busy", Asked "asked" }
}

wire! {
    /// A screen an agent or a person opened, live or over.
    Session = "BrowserSession" {
        id "sessionId": String,
        bot "projectRef": BotId,
        thread "threadId": String,
        task "taskId": Option<String>,
        /// None: a browser.
        kind "kind": Option<Kind>,
        model "model": Option<String>,
        /// A real phone, not a simulator.
        phone "phone": bool,
        machine "machineId": Option<String>,
        purpose "purpose": String,
        state "state": State,
        control "control": Control,
        started "startedAt": Time,
        ended "endedAt": Option<Time>,
        closes "closesAt": Option<Time>,
        /// The agent waits for a person to take over, and why.
        wants "takeoverReason": Option<String>,
        asked "asked": Option<Asked>,
        ended_asking "endedAsking": Option<EndedAsking>,
        opened_by "openedBy": Option<PersonRef>,
        step "step": Option<Step>,
        note "note": Option<String>,
        logins "credentialsFilled": Option<u32>,
        downloads "downloads": Vec<Download>,
        files "files": Vec<Recorded>,
        controls "controls": Vec<Press>,
        turned "orientation": Option<Turned>,
        fold "fold": Option<String>,
        folds "folds": Vec<String>,
        appearance "appearance": Option<String>,
        text_size "textSize": Option<String>,
    }
    Asked = "BrowserAsk" { at "at": Time, reason "reason": String }
    EndedAsking = "BrowserEndedAsking" { at "at": Time, again "askedAgain": Option<Time> }
    Download = "ScreenDownload" { at "at": Time, bytes "bytes": u64, name "name": String }
    Recorded = "BrowserRecordingEntry" { bytes "bytes": u64, file "file": File }
    /// Something the agent did on its screen; also a line of a recording's `actions`.
    Step = "BrowserAction" {
        seq "seq": u64,
        offset "offsetMs": u64,
        took "durationMs": u64,
        tool "tool": String,
        args "args": Raw,
        ok "ok": bool,
        result "result": Option<String>,
        url "url": Option<String>,
        target "target": Option<Target>,
    }
    Target = "StepTarget" { selector "selector": String, at "frameBox": Option<FrameBox> }
    FrameBox = "FrameBox" { x "x": f64, y "y": f64, width "width": f64, height "height": f64 }
    /// The page after a step: a line of a recording's `dom`.
    Page = "DomSnapshot" { seq "seq": u64, offset "offsetMs": u64, url "url": String, title "title": String, html "html": String }

    /// A screen a person asked for, on its way.
    Wait = "ScreenWait" {
        id "waitId": String,
        bot "projectRef": BotId,
        kind "kind": Kind,
        machine "machineId": String,
        since "since": Time,
        ahead "ahead": u32,
        stage "stage": Option<Stage>,
        pr "pr": Option<WaitPr>,
        thread "threadId": Option<String>,
        error "error": Option<String>,
    }
    WaitPr = "ScreenPr" { number "number": u64, repo "repo": String }
    Kept = "BrowserRetention" { gigabytes "maxGbPerProject": u32, days "retentionDays": u32 }
    Listed = "BrowserSessionsOutput" { sessions "sessions": Vec<Session>, waits "waits": Vec<Wait>, kept "retention": Kept }
    SessionEvent = "BrowserSessionEventData" { bot "projectRef": BotId }
    WaitEvent = "ScreenWaitEventData" { bot "projectRef": BotId }

    /// Who opened a screen, by its lane, task or thread.
    Agent = "AgentRow" {
        lane "laneId": String,
        task "taskId": Option<String>,
        thread "threadRef": Option<ThreadRef>,
        title "title": String,
        role "role": String,
        /// What it thinks with, by its short name.
        model "modelName": Option<String>,
    }
    ThreadRef = "ThreadRef" { id "threadId": String }
    Agents = "AgentsListOutput" { agents "agents": Vec<Agent> }

    Took = "BrowserControlOutput" { session "session": Session }
    AskedAgain = "BrowserAskAgainOutput" { session "session": Session }
    Ended = "ScreenEndOutput" { session "session": Option<Session> }
    Pressed = "ScreenControlOutput" { session "session": Option<Session>, shot "screenshot": Option<ShotIn> }
    ShotIn = "ScreenShot" { data "dataB64": String, mime "mime": String, width "width": u32, height "height": u32 }
    Opened = "ScreenOpenOutput" { session "session": Option<Session>, waiting "waiting": Option<Wait> }

    /// A computer, as far as it can host a screen.
    Host = "MachineRolesEntry" {
        id "machineId": String,
        name "name": String,
        online "online": bool,
        roles "roles": Vec<Role>,
        /// Whether it hosts screens for others than its own agents, and why not.
        lends "hostsOthers": bool,
        lends_not "hostsOthersNote": Option<String>,
        /// Whether this person may run things on it; none from a hub that doesn't say.
        operates "operates": Option<bool>,
        kinds "hosts": Vec<HostKind>,
        mac "mac": Option<MacTool>,
        phone "phone": Option<Phone>,
        /// Of a Mac that lends simulators.
        sims "sims": Option<Raw>,
        most "maxSessions": u32,
        live "sessionsLive": u32,
    }
    HostKind = "HostCheck" {
        kind "host": Hosting,
        ready "ready": bool,
        detail "detail": String,
        fix "fix": Option<String>,
        off "off": Option<Off>,
        /// Minutes without anyone at it before a screen of this kind ends.
        idle "idleMinutes": Option<u32>,
        sims "sims": Option<Sims>,
    }
    MacTool = "MacTool" { on "on": bool, ready "ready": bool, note "note": Option<String> }
    /// The real iPhone plugged into a Mac, which agents borrow one at a time.
    Phone = "MachinePhone" {
        on "on": bool,
        /// None while none is plugged in.
        name "name": Option<String>,
        model "model": Option<String>,
        os "os": Option<String>,
        /// "usb", "wifi" or "none".
        connection "connection": Option<String>,
        locked "locked": Option<bool>,
        /// Why it can't be lent now.
        problem "problem": Option<String>,
        checks "checks": Vec<PhoneCheck>,
        holder "holder": Option<Borrower>,
        /// Who waits, the next one first.
        line "line": Vec<Borrower>,
    }
    PhoneCheck = "PhoneCheck" { id "id": String, label "label": String, ok "ok": bool, fix "fix": Option<String> }
    Borrower = "PhoneHolder" {
        title "title": String,
        you "you": Option<bool>,
        /// A person's own use, not an agent's.
        person "person": Option<bool>,
        /// A person has control of the agent's lend.
        paused "paused": Option<bool>,
        since "since": Option<Time>,
        /// The app the agent tests.
        app "app": Option<String>,
        /// Its screen, when this person may watch it.
        session "sessionId": Option<String>,
    }
    Lent = "PhoneSetOutput" { next "next": String, phone "phone": Option<Phone> }
    Sims = "SimModels" { live "live": u32, most "max": u32, models "models": Vec<SimModel> }
    SimModel = "SimModel" { id "id": String, name "name": String, family "family": String, runtimes "runtimes": Vec<SimRuntime> }
    SimRuntime = "SimRuntime" { id "id": String, name "name": String }
    Hosts = "MachineRolesOutput" { machines "machines": Vec<Host> }

    /// How the watched screen gets here, about once a second.
    Perf = "ScreenPerf" {
        sent "sent": u64,
        seq "seq": u64,
        fps "madeFps": u32,
        kbps "madeKbps": u32,
        encoder "encoder": String,
        encode_ms "encodeMs": Option<f64>,
        cap_fps "capFps": Option<u32>,
        cap_by "capBy": Option<Cap>,
        cores "cores": Option<u32>,
        cpu "cpuPct": Option<u32>,
        memory "memPct": Option<u32>,
        link "link": Option<LinkPerf>,
    }
    LinkPerf = "LinkPerf" {
        rtt_ms "rttMs": u32,
        queue_ms "queueMs": u32,
        kbps "kbps": Option<u32>,
        budget "budgetKbps": Option<u32>,
        skipped "skipped": u32,
    }
    Away = "" { session "sessionId": String, machine "machineId": String }
}

/// Where pictures go, called on the link's thread: it may not wait.
#[derive(Clone)]
pub struct Sink(pub Arc<dyn Fn(Picture) + Send + Sync>);

impl std::fmt::Debug for Sink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Sink")
    }
}

/// A screen as it looks now.
#[derive(Clone, Debug, PartialEq)]
pub struct Picture {
    pub session: String,
    /// Of the screen that is watched, else a small one.
    pub watched: bool,
    pub jpeg: Vec<u8>,
    pub count: Count,
}

/// Which of the watched screen's frames this is, and what was measured as it left, if anything was just then.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Count {
    pub seq: u64,
    /// The connection to its computer these numbers are of: another counts from the start again.
    pub link: u64,
    pub perf: Option<Box<Perf>>,
}

/// What a person does with a screen that the hub answers.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    Take(String),
    HandBack(String),
    /// Has the agent of a screen that ended while it asked open it again.
    AskAgain(String),
    /// Ends one a person opened.
    End(String),
    /// Gives up one still on its way.
    GiveUp(String),
    /// A download of its browser, to the bot's chat.
    SendDownload { session: String, name: String },
    Press {
        session: String,
        press: Press,
        value: Option<String>,
    },
    Open(New),
}

/// A screen to open for a person.
#[derive(Clone, Debug, PartialEq)]
pub struct New {
    pub bot: BotId,
    pub machine: String,
    pub kind: Kind,
    /// The simulator, and the system it runs.
    pub sim: Option<(String, Option<String>)>,
    /// A pull request whose build goes into it.
    pub pr: Option<(String, u64)>,
    /// It is full: wait for the next place.
    pub waits: bool,
}

#[derive(Debug)]
pub enum Ask {
    /// The bots whose screens show; none once none do. `steps`: what their agents do shows too.
    Lists { bots: Vec<BotId>, steps: bool },
    /// The one screen that is watched, or none. `acks`: the hub paces pictures to what has arrived (`frame_acks`).
    Watch(Option<(String, Sink)>, bool),
    /// A small picture of each live screen every few seconds, while it is some.
    Thumbs(Option<Sink>),
    /// A person's hands, on the screen they have in control. It is sent at once and never answered.
    Input(String, Input),
    Do(Act),
    /// What computers can host.
    Hosts,
    /// What a person does with the iPhone of that Mac.
    Phone(String, Lend),
    Builds(BotId),
    Admins,
    /// A file of a recording, from byte `from`: to its end, or only its next piece.
    Read {
        session: String,
        file: File,
        from: u64,
        whole: bool,
    },
    /// It is wanted no more.
    Stop { session: String, file: File },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    /// All a bot has, newest first; or why it couldn't be read.
    Listed(BotId, Result<List, CallError>),
    Agents(Vec<Agent>),
    /// One as it is now.
    Session(Box<Session>),
    Wait(Box<Wait>),
    /// The watched screen has another shape, is in other hands or shows another page.
    Live(Live),
    /// The watched screen's computer isn't linked just now: no pictures until it is.
    Away { session: String, machine: String },
    /// How something a person did went.
    Did(Box<Act>, Result<(), CallError>),
    Shot { session: String, mime: String, bytes: Vec<u8> },
    Hosts(Result<Vec<Host>, CallError>),
    /// What came of it, in the hub's words, and the phone as it is now.
    Phone(String, Result<Lent, CallError>),
    /// A bot's pull requests, the open ones first.
    Builds(BotId, Result<pulls::List, CallError>),
    /// Who runs the workspace, by name.
    Admins(Vec<String>),
    /// Bytes of a recording from `at`; `total` is the file's size.
    Piece {
        session: String,
        file: File,
        at: u64,
        total: u64,
        bytes: Vec<u8>,
    },
    /// The rest didn't come: ask again from where it stopped.
    Unread {
        session: String,
        file: File,
        why: CallError,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct List {
    pub sessions: Vec<Session>,
    pub waits: Vec<Wait>,
    pub kept: Kept,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Live {
    pub session: String,
    pub control: Control,
    /// Of its pictures: what a click's place is counted in.
    pub width: u32,
    pub height: u32,
    pub url: Option<String>,
}

pub enum Tag {
    List(BotId),
    Agents,
    /// The lists are due again, for the lists shown as this was asked.
    Steps(u32),
    Act(Act),
    Hosts,
    Phone(String),
    Builds(BotId),
    Admins,
    Piece(recording::Piece),
}

struct Shown {
    bot: BotId,
    reading: Reading,
    /// What is kept of it for a start without the hub, by its hash.
    kept: u64,
}

struct Watch {
    session: String,
    to: Sink,
    acks: bool,
    /// The newest picture that came, and on which of the hub's links to its computer.
    last: Option<(u64, u64)>,
    live: Option<Live>,
}

#[derive(Default)]
pub struct Area {
    lists: Vec<Shown>,
    steps: bool,
    /// Counts the lists shown.
    turn: u32,
    agents: Reading,
    /// Tasks whose agent was looked for.
    met: BTreeSet<String>,
    watch: Option<Watch>,
    thumbs: Option<Sink>,
    reads: Vec<Read>,
    /// Counts them.
    runs: u32,
}

impl Area {
    fn list(desk: &mut dyn Desk<Self>, bot: &BotId) {
        let input = Obj::new().raw("projectRef", &project(bot)).end();
        desk.call("browser_sessions", &input, CALL_TIMEOUT, Tag::List(bot.clone()));
    }

    fn reread(&mut self, desk: &mut dyn Desk<Self>, only: Option<&BotId>) {
        for shown in &mut self.lists {
            if only.is_none_or(|b| *b == shown.bot) && shown.reading.want() {
                Self::list(desk, &shown.bot);
            }
        }
    }

    fn name_agents(&mut self, desk: &mut dyn Desk<Self>) {
        if self.agents.want() {
            desk.call("agents_list", "{}", CALL_TIMEOUT, Tag::Agents);
        }
    }

    fn watching(&self, desk: &mut dyn Desk<Self>) {
        let frame = Obj::new()
            .str("t", "browser_watch")
            .maybe(self.watch.as_ref(), |o, w| {
                let o = o.str("session", &w.session);
                if w.acks { o.bool("acks", true) } else { o }
            });
        desk.send(&frame.end());
    }

    fn picture(&mut self, desk: &mut dyn Desk<Self>, frame: Json<'_>) {
        let Some(watch) = &mut self.watch else {
            return;
        };
        let word = |key| frame.get(key).and_then(Json::str);
        let number = |key| frame.get(key).and_then(Json::u64);
        let Some(seq) = number("seq") else {
            return;
        };
        // One of the screen watched before, still on its way: the hub counts this one's by themselves.
        if word("sessionId").as_deref() != Some(&*watch.session) {
            return;
        }
        // Said first, so the next one is on its way while this one is drawn. Also for one that is older than the last:
        // the hub counts them all.
        if watch.acks {
            let ack = Obj::new().str("t", "browser_frame_ack").num("seq", seq);
            desk.send(&ack.end());
        }
        let link = number("link").unwrap_or(0);
        // Another link to its computer counts from the start again.
        if watch.last.is_some_and(|(l, s)| l == link && seq <= s) {
            return;
        }
        watch.last = Some((link, seq));
        let live = Live {
            session: watch.session.clone(),
            control: frame.get("control").and_then(Control::wire).unwrap_or(Control::Agent),
            width: number("width").unwrap_or(0) as u32,
            height: number("height").unwrap_or(0) as u32,
            url: word("url").map(Into::into),
        };
        if watch.live.as_ref() != Some(&live) {
            watch.live = Some(live.clone());
            desk.say(Heard::Live(live));
        }
        if let Some(jpeg) = word("jpegB64").and_then(|b| b64::decode(&b)) {
            (watch.to.0)(Picture {
                session: watch.session.clone(),
                watched: true,
                jpeg,
                count: Count {
                    seq,
                    link,
                    perf: frame.get("perf").and_then(Perf::wire).map(Box::new),
                },
            });
        }
    }

    fn act(desk: &mut dyn Desk<Self>, act: Act) {
        let session = |id: &str| Obj::new().str("sessionId", id);
        let control = |id: &str, to| session(id).str("control", to).end();
        let (tool, input) = match &act {
            Act::Take(id) => ("browser_control", control(id, "human")),
            Act::HandBack(id) => ("browser_control", control(id, "agent")),
            Act::AskAgain(id) => ("browser_ask_again", session(id).end()),
            Act::End(id) => ("screen_end", session(id).end()),
            Act::GiveUp(id) => ("screen_end", Obj::new().str("waitId", id).end()),
            Act::SendDownload { session: id, name } => {
                ("browser_download_send", session(id).str("name", name).end())
            }
            Act::Press {
                session: id,
                press,
                value,
            } => (
                "screen_control",
                session(id)
                    .str("control", press.as_str())
                    .maybe(value.as_deref(), |o, v| o.str("value", v))
                    .end(),
            ),
            Act::Open(new) => (
                "screen_open",
                Obj::new()
                    .raw("projectRef", &project(&new.bot))
                    .str("machineId", &new.machine)
                    .str("kind", new.kind.as_str())
                    .bool("wait", new.waits)
                    .maybe(new.pr.as_ref(), |o, (repo, number)| {
                        let pr = Obj::new().str("repo", repo).num("number", *number);
                        o.raw("pr", &pr.end())
                    })
                    .maybe(new.sim.as_ref(), |o, (model, runtime)| {
                        let sim = Obj::new()
                            .str("model", model)
                            .maybe(runtime.as_deref(), |o, r| o.str("runtime", r));
                        o.raw("sim", &sim.end())
                    })
                    .end(),
            ),
        };
        let within = if matches!(act, Act::Open(_)) { OPEN_TIMEOUT } else { CALL_TIMEOUT };
        desk.call(tool, &input, within, Tag::Act(act));
    }

    fn did(desk: &mut dyn Desk<Self>, act: Act, out: Json<'_>) {
        let mut session = None;
        match &act {
            Act::Take(_) | Act::HandBack(_) => session = Took::wire(out).map(|o| o.session),
            Act::AskAgain(_) => session = AskedAgain::wire(out).map(|o| o.session),
            Act::End(_) | Act::GiveUp(_) => session = Ended::wire(out).and_then(|o| o.session),
            Act::SendDownload { .. } => {}
            Act::Press { session: id, .. } => {
                if let Some(out) = Pressed::wire(out) {
                    if let Some((mime, bytes)) = out.shot.and_then(|s| Some((s.mime, b64::decode(&s.data)?))) {
                        desk.say(Heard::Shot { session: id.clone(), mime, bytes });
                    }
                    session = out.session;
                }
            }
            Act::Open(_) => {
                if let Some(out) = Opened::wire(out) {
                    if let Some(wait) = out.waiting {
                        desk.say(Heard::Wait(Box::new(wait)));
                    }
                    session = out.session;
                }
            }
        }
        if let Some(session) = session {
            desk.say(Heard::Session(Box::new(session)));
        }
        desk.say(Heard::Did(Box::new(act), Ok(())));
    }
}

fn project(bot: &BotId) -> String {
    Obj::new()
        .str("machineId", &bot.machine)
        .str("projectId", &bot.project)
        .end()
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Lists { bots, steps } => {
                self.turn += 1;
                self.steps = steps;
                self.lists.retain(|s| bots.contains(&s.bot));
                for bot in bots {
                    if !self.lists.iter().any(|s| s.bot == bot) {
                        if let Some(list) = desk.kept(&kept_as(&bot)).and_then(|t| listed(Json::parse_str(&t)?)) {
                            desk.say(Heard::Listed(bot.clone(), Ok(list)));
                        }
                        self.lists.push(Shown {
                            bot,
                            reading: Reading::default(),
                            kept: 0,
                        });
                    }
                }
                // Those that showed already may have been read before the person looked away.
                self.reread(desk, None);
                if !self.lists.is_empty() {
                    self.name_agents(desk);
                    if steps {
                        desk.later(STEPS_EVERY, Tag::Steps(self.turn));
                    }
                }
            }
            Ask::Watch(watch, acks) => {
                let same = watch.as_ref().map(|w| &w.0) == self.watch.as_ref().map(|w| &w.session);
                self.watch = watch.map(|(session, to)| Watch {
                    session,
                    to,
                    acks,
                    last: None,
                    live: None,
                });
                if !same {
                    self.watching(desk);
                }
            }
            Ask::Thumbs(to) => {
                let was = std::mem::replace(&mut self.thumbs, to).is_some();
                if was != self.thumbs.is_some() {
                    thumbs(desk, !was);
                }
            }
            Ask::Input(session, input) => {
                let frame = Obj::new()
                    .str("t", "browser_input")
                    .str("session", &session)
                    .raw("input", &input.json());
                desk.send(&frame.end());
            }
            Ask::Do(act) => Self::act(desk, act),
            Ask::Hosts => desk.call("machine_roles", "{}", CALL_TIMEOUT, Tag::Hosts),
            Ask::Phone(mac, act) => {
                let input = Obj::new().str("machineId", &mac).str("act", act.as_str()).end();
                desk.call("phone_set", &input, CALL_TIMEOUT, Tag::Phone(mac));
            }
            Ask::Builds(bot) => {
                let input = Obj::new().raw("projectRef", &project(&bot)).end();
                desk.call("pr_list", &input, CALL_TIMEOUT, Tag::Builds(bot));
            }
            Ask::Admins => desk.call("people_list", "{}", CALL_TIMEOUT, Tag::Admins),
            Ask::Read {
                session,
                file,
                from,
                whole,
            } => self.read(desk, session, file, from, whole),
            Ask::Stop { session, file } => {
                self.reads.retain(|r| r.session != session || r.file != file);
            }
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        match tag {
            Tag::List(bot) => {
                let Some(shown) = self.lists.iter_mut().find(|s| s.bot == bot) else {
                    return;
                };
                if shown.reading.came() {
                    Self::list(desk, &bot);
                }
                let list = answer.and_then(|j| {
                    let list = listed(j).ok_or_else(unreadable)?;
                    let hash = hash(j.raw());
                    if std::mem::replace(&mut shown.kept, hash) != hash {
                        desk.keep(&kept_as(&bot), j.raw());
                    }
                    Ok(list)
                });
                if let Ok(list) = &list {
                    let known = self.met.len();
                    let tasks = list.sessions.iter().filter_map(|s| s.task.clone());
                    self.met.extend(tasks);
                    // One opened since the agents were read.
                    if self.met.len() > known {
                        self.name_agents(desk);
                    }
                }
                desk.say(Heard::Listed(bot, list));
            }
            Tag::Agents => {
                if self.agents.came() {
                    desk.call("agents_list", "{}", CALL_TIMEOUT, Tag::Agents);
                }
                if let Some(out) = answer.ok().and_then(Agents::wire) {
                    desk.say(Heard::Agents(out.agents));
                }
            }
            Tag::Act(act) => match answer {
                Ok(out) => Self::did(desk, act, out),
                Err(why) => desk.say(Heard::Did(Box::new(act), Err(why))),
            },
            Tag::Hosts => {
                let hosts = answer.and_then(|j| Hosts::wire(j).ok_or_else(unreadable));
                desk.say(Heard::Hosts(hosts.map(|h| h.machines)));
            }
            Tag::Phone(mac) => {
                let lent = answer.and_then(|j| Lent::wire(j).ok_or_else(unreadable));
                desk.say(Heard::Phone(mac, lent));
            }
            Tag::Builds(bot) => {
                let list = answer.and_then(|j| pulls::List::wire(j).ok_or_else(unreadable));
                desk.say(Heard::Builds(bot, list));
            }
            Tag::Admins => {
                if let Some(all) = answer.ok().and_then(admin::People::wire) {
                    let runs = |p: &admin::Person| !matches!(p.role, admin::Role::Member) && p.removed.is_none();
                    let names = all.people.into_iter().filter(runs).map(|p| p.name);
                    desk.say(Heard::Admins(names.collect()));
                }
            }
            Tag::Piece(piece) => self.piece(desk, piece, answer),
            Tag::Steps(_) => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        let data = event.get("data");
        let bot = match kind {
            "browser.session" => data.and_then(SessionEvent::wire).map(|e| e.bot),
            "screen.wait" => data.and_then(WaitEvent::wire).map(|e| e.bot),
            _ => None,
        };
        if let Some(bot) = bot {
            self.reread(desk, Some(&bot));
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        if let Some(watch) = &mut self.watch {
            watch.last = None;
            self.watching(desk);
        }
        if self.thumbs.is_some() {
            thumbs(desk, true);
        }
        self.reread(desk, None);
        if !self.lists.is_empty() {
            self.name_agents(desk);
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Steps(turn) if turn == self.turn && self.steps && !self.lists.is_empty() => {
                self.reread(desk, None);
                desk.later(STEPS_EVERY, Tag::Steps(turn));
            }
            Tag::Piece(piece) => self.again(desk, piece),
            _ => {}
        }
    }

    fn frame(&mut self, desk: &mut dyn Desk<Self>, kind: &str, frame: Json<'_>) {
        match kind {
            "browser_frame" => self.picture(desk, frame),
            "browser_waiting" => {
                let watched = self.watch.as_ref().map(|w| &w.session);
                if let Some(away) = Away::wire(frame).filter(|a| Some(&a.session) == watched) {
                    let Away { session, machine } = away;
                    desk.say(Heard::Away { session, machine });
                    // Its next picture ends the wait, whether anything else changed or not.
                    if let Some(watch) = &mut self.watch {
                        watch.live = None;
                    }
                }
            }
            "screen_thumb" => {
                let word = |key| frame.get(key).and_then(Json::str);
                if let (Some(Sink(to)), Some(session), Some(jpeg)) =
                    (&self.thumbs, word("sessionId"), word("jpegB64").and_then(|b| b64::decode(&b)))
                {
                    to(Picture {
                        session: session.into(),
                        watched: false,
                        jpeg,
                        count: Count::default(),
                    });
                }
            }
            _ => {}
        }
    }
}

/// What a bot has, as the hub's own answer (or one kept from it) says.
pub fn listed(j: Json<'_>) -> Option<List> {
    let l = Listed::wire(j)?;
    Some(List {
        sessions: l.sessions,
        waits: l.waits,
        kept: l.kept,
    })
}

/// The agents of an `agents_list` answer.
pub fn agents(j: Json<'_>) -> Vec<Agent> {
    Agents::wire(j).map_or(Vec::new(), |a| a.agents)
}

/// The computers of a `machine_roles` answer.
pub fn hosts(j: Json<'_>) -> Option<Vec<Host>> {
    Hosts::wire(j).map(|h| h.machines)
}

fn kept_as(bot: &BotId) -> String {
    format!("{}.{}", bot.machine, bot.project)
}

fn hash(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::hash::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

fn thumbs(desk: &mut dyn Desk<Area>, on: bool) {
    desk.send(&Obj::new().str("t", "screen_thumbs").bool("on", on).end());
}

fn unreadable() -> CallError {
    CallError {
        code: "unreadable".into(),
        message: "This app couldn't read the workspace's answer.".into(),
        fix: Some("Update fleetd.".into()),
        reason: None,
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "agents_list",
    "browser_ask_again",
    "browser_control",
    "browser_download_send",
    "browser_recording_get",
    "browser_sessions",
    "machine_roles",
    "people_list",
    "phone_set",
    "pr_list",
    "screen_control",
    "screen_end",
    "screen_open",
];

/// Every `wire!` type here that the hub sends, and the two kinds of picture, which are read in place.
pub fn shapes() -> Vec<Shape> {
    vec![
        Shape::Obj("BrowserFrame", || {
            let some = |shape| Shape::Opt(Box::new(shape));
            vec![
                ("sessionId", Shape::Str),
                ("seq", Shape::Int),
                ("link", some(Shape::Int)),
                ("control", Control::shape()),
                ("width", Shape::Int),
                ("height", Shape::Int),
                ("url", some(Shape::Str)),
                ("jpegB64", some(Shape::Str)),
                ("perf", some(Perf::shape())),
            ]
        }),
        Shape::Obj("ScreenThumb", || {
            vec![("sessionId", Shape::Str), ("jpegB64", Shape::Str)]
        }),
        Listed::shape(),
        SessionEvent::shape(),
        WaitEvent::shape(),
        Agents::shape(),
        Took::shape(),
        AskedAgain::shape(),
        Ended::shape(),
        Pressed::shape(),
        Opened::shape(),
        Hosts::shape(),
        Lent::shape(),
        recording::Got::shape(),
    ]
}
