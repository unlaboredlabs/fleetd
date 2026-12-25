//! The computers bots work on: how each does, what runs where, their updates, and how one more joins.
//!
//! A page says what it shows ([`Ask::Show`]); each of those is read then, after each reconnect and when the hub says it
//! changed. An update that goes on is read twice a second while it is on show, as each of its parts takes about one.

mod add;
mod here;
mod keys;
mod moves;
mod now;
#[cfg(test)]
mod tests;
mod update;

use std::collections::BTreeMap;
use std::time::Duration;

pub use add::{Found, From, How, Plan, Run, Standing as StepState, Step};
use add::Runs;
pub use here::{HERE, Here, Holds, Went};
pub use keys::{Code, CodeState, Line, SignIn};
pub use moves::{Failure, Move, Mover, Phase, Progress, Rejoin};
pub use now::{
    Boxes, Check, Computer, Done as SetupDone, Fix, Host, Hosted, Hosting, Level, Link, Mac, Off, On, Phone,
    PhoneCheck, Provider, Recordings, Role, Roles, Seat, Setup, Sims, Slots, Standing, Status, Stretch, Trial,
    Trouble as Bother, Value, Works,
};
pub use update::{Going, Kind as PartKind, Part, Release, Settings, Stage, Update};

use super::admin::Once;
use super::{Desk, Reading};
pub use crate::cloud::{Takes, Target};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::Trouble;
use crate::seal::{Refused, Secret};
use crate::wire::{Shape, Wire};

/// What is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum What {
    /// The machines, and how many agents each runs.
    Status,
    /// What each is for and can host.
    Roles,
    Checks,
    /// Where the workspace listens.
    Setup,
    /// The providers' computers, and where agents run.
    Boxes,
    Update,
    /// Machines being added, the newest first.
    Runs,
    /// Machines the workspace finds over SSH.
    Hosts,
    /// How the code of [`Act::Code`] stands.
    Code,
    /// What this computer is to the workspace.
    Here,
    /// How Move to the cloud goes.
    Move,
}
const WHATS: usize = What::Move as usize + 1;

/// Agents start and end all the time: what they change is read once for all of a moment's.
const SETTLE: Duration = Duration::from_secs(1);
/// An update's parts each take a second or so.
const FOLLOW: Duration = Duration::from_millis(500);
/// Every check, run anew on each machine.
const CHECKING: Duration = Duration::from_secs(120);
/// A machine taken out has what was set up on it undone first.
const SLOW: Duration = Duration::from_secs(100);
/// The first sign-in with Google puts its program on the machine.
const FIRST: Duration = Duration::from_secs(610);
/// How often to ask whether a Mac took its code.
const TAKEN: Duration = Duration::from_secs(5);

impl What {
    fn from(self) -> &'static str {
        match self {
            What::Status => "fleetd_status",
            What::Roles => "machine_roles",
            What::Checks => "doctor_list",
            What::Setup => "setup_list",
            What::Boxes => "sandbox_get",
            What::Update => "hub_update_status",
            What::Runs => "machine_add_status",
            What::Hosts => "machine_hosts",
            What::Code => "mac_code_status",
            What::Here => "hub_info",
            What::Move => "hub_move_status",
        }
    }

    /// Whether this event says it changed.
    fn changed(self, kind: &str) -> bool {
        let machine = kind.starts_with("machine.");
        match self {
            What::Status => machine || kind == "agents.cap" || works(kind),
            What::Roles => machine || kind == "browser.session",
            What::Checks => machine || kind == "doctor.changed",
            What::Setup => matches!(kind, "people.changed" | "doctor.changed"),
            What::Boxes | What::Code | What::Here | What::Move => false,
            What::Update => kind == "hub.update",
            What::Runs => kind == "machine_add.step",
            What::Hosts => matches!(kind, "machine.online" | "machine.removed"),
        }
    }
}

/// An agent or a lead started or ended.
fn works(kind: &str) -> bool {
    let ends = ["started", "completed", "failed", "interrupted", "usage_limited"];
    let thread = kind.strip_prefix("thread.");
    kind.starts_with("task.") || kind.starts_with("lead.") || thread.is_some_and(|k| ends.contains(&k))
}

#[derive(Debug)]
pub enum Ask {
    /// The page on show has these; the same again reads them all once more. None: no page of these is up.
    Show(Vec<What>),
    /// Just this, once more.
    Read(What),
    Do(Act),
    /// Makes this computer the machine of this name. How it goes is a [`Heard::Run`] called [`HERE`].
    Join(String),
    /// Move to the cloud's sheet opened, or closed: how it goes is read each second meanwhile.
    Near(bool),
    /// Which of the account's workspaces could take this one: [`Heard::Targets`].
    Targets,
    /// Hands the hub the account's workspace at this address, with this computer's key there. How it went is of
    /// [`Act::MoveInto`].
    MoveInto(String),
    /// Signs in on a machine; with the code its page showed, ends that. How it went is of [`Act::SignIn`].
    SignIn {
        machine: String,
        by: By,
        code: Option<Secret>,
    },
    /// Connects a provider with its key, for the workspace alone (`to`: [`Boxes::key`]); how it went is of
    /// [`Act::Connect`].
    Connect {
        to: String,
        provider: String,
        key: Secret,
    },
}

/// Whose sign-in a machine keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum By {
    Claude,
    /// For Antigravity's agents.
    Google,
}

/// A change to make.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    /// The most agents all bots run together.
    Cap(u64),
    /// The most agents a machine runs; none: what it fits.
    Agents { machine: String, most: Option<u64> },
    /// The most screens it hosts; none: what it fits.
    Screens { machine: String, most: Option<u64> },
    /// The most iOS simulators; none: its default.
    Sims { machine: String, most: Option<u64> },
    Uses { machine: String, agents: bool, screens: bool },
    /// Agents may use this Mac.
    Mac { machine: String, on: bool },
    /// Agents may use an iPhone plugged into this Mac.
    Phone { machine: String, on: bool },
    /// Where agents and their Linux screens run.
    Where(String),
    /// How long screen recordings stay.
    Keep(Recordings),
    /// How many agents run at once with a provider.
    Limit { provider: String, most: u64 },
    Try(String),
    Disconnect(String),
    /// Runs every check now.
    Check,
    Remove { machine: String, force: bool },
    /// The workspace and its machines to the newest build; `over`: ends the update that stopped first.
    Update { over: bool },
    /// Updates install by themselves.
    Auto(bool),
    /// Each build in its turn; else only those out for two days.
    Fast(bool),
    /// What would run to add the host; none: the workspace's own machine.
    Plan(Option<String>),
    Add(Option<String>),
    /// The command that joins this machine; again when it was one before, and as the agents' Mac.
    Line { machine: String, again: bool, mac: bool },
    /// Six digits for a Mac to join with; `at`: where it reaches the workspace, as this app does.
    Code { at: Option<String> },
    /// Only what [`Ask::SignIn`] and [`Ask::Connect`] are called when they are done.
    SignIn { machine: String, by: By, ends: bool },
    Connect(String),
    /// What [`Ask::MoveInto`] is called when it is done.
    MoveInto,
    /// Stops the move that goes on; nothing has changed then.
    MoveStop,
    /// This copy runs again, in place of the one it moved to.
    MoveUndo,
}

impl Act {
    /// The call and what it takes; none for one a secret goes with, which is asked for on its own.
    fn way(&self) -> Option<(&'static str, String)> {
        let of = |machine: &String| Obj::new().str("machineId", machine);
        let most = |machine, key, auto, most: &Option<u64>| match most {
            Some(n) => of(machine).num(key, *n).end(),
            None => of(machine).bool(auto, true).end(),
        };
        let roles = "machine_roles_set";
        Some(match self {
            Act::Cap(n) => ("cap_set", Obj::new().num("cap", *n).end()),
            Act::Agents { machine, most: n } => {
                let machine = most(machine, "maxAgents", "auto", n);
                ("cap_set", Obj::new().raw("machine", &machine).end())
            }
            Act::Screens { machine, most: n } => (roles, most(machine, "maxSessions", "autoSessions", n)),
            Act::Sims { machine, most: n } => (roles, most(machine, "maxSims", "autoSims", n)),
            Act::Uses { machine, agents, screens } => {
                let on = [(*agents, "agents"), (*screens, "sessions")];
                let on = on.into_iter().filter(|(on, _)| *on).map(|(_, word)| word);
                (roles, of(machine).strs("roles", on).end())
            }
            Act::Mac { machine, on } => (roles, of(machine).bool("macTool", *on).end()),
            Act::Phone { machine, on } => (roles, of(machine).bool("phone", *on).end()),
            Act::Where(place) => ("sandbox_where_set", Obj::new().str("linux", place).end()),
            Act::Keep(r) => {
                let input = Obj::new().num("retentionDays", r.days);
                let input = input.raw("maxGbPerProject", &r.gb.to_string());
                ("browser_retention_set", input.end())
            }
            Act::Limit { provider, most } => {
                ("sandbox_set", Obj::new().str("provider", provider).num("limit", *most).end())
            }
            Act::Try(provider) => ("sandbox_test", Obj::new().str("provider", provider).end()),
            Act::Disconnect(provider) => {
                ("sandbox_disconnect", Obj::new().str("provider", provider).end())
            }
            Act::Check => ("doctor_list", Obj::new().bool("rerun", true).end()),
            Act::Remove { machine, force } => {
                let input = of(machine);
                let input = if *force { input.bool("force", true) } else { input };
                ("machine_remove", input.end())
            }
            Act::Update { over } => {
                let input = Obj::new();
                let input = if *over { input.bool("startOver", true) } else { input };
                ("hub_update", input.end())
            }
            Act::Auto(on) => ("hub_update_settings", Obj::new().bool("auto", *on).end()),
            Act::Fast(on) => {
                let speed = if *on { "fast" } else { "steady" };
                ("hub_update_settings", Obj::new().str("speed", speed).end())
            }
            Act::Plan(host) => ("machine_add_plan", at(host)),
            Act::Add(host) => ("machine_add", at(host)),
            Act::Line { machine, again, mac } => {
                let input = of(machine);
                let input = if *again { input.bool("rejoin", true) } else { input };
                let input = if *mac { input.bool("mac", true) } else { input };
                ("machine_join", input.end())
            }
            Act::Code { at } => {
                let input = Obj::new().maybe(at.as_deref(), |o, at| o.str("hubUrl", at));
                ("mac_code_create", input.end())
            }
            Act::MoveStop => ("hub_move_cancel", "{}".into()),
            Act::MoveUndo => ("hub_move_resume", "{}".into()),
            Act::SignIn { .. } | Act::Connect(_) | Act::MoveInto => return None,
        })
    }

    fn timeout(&self) -> Duration {
        match self {
            Act::Check => CHECKING,
            Act::SignIn {
                by: By::Google,
                ends: false,
                ..
            } => FIRST,
            Act::Remove { .. } | Act::Plan(_) | Act::Try(_) => SLOW,
            Act::SignIn { .. } | Act::Connect(_) => SLOW,
            _ => CALL_TIMEOUT,
        }
    }

    /// What it changes that its answer doesn't say.
    fn then(&self) -> &'static [What] {
        match self {
            Act::Uses { .. } => &[What::Status, What::Checks],
            Act::Mac { .. } => &[What::Status],
            Act::Remove { .. } => &[What::Status, What::Roles, What::Hosts],
            Act::Add(_) => &[What::Runs],
            Act::SignIn { ends: true, .. } => &[What::Status, What::Checks],
            _ => &[],
        }
    }
}

fn at(host: &Option<String>) -> String {
    match host {
        Some(host) => Obj::new().str("host", host).end(),
        None => Obj::new().bool("local", true).end(),
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Status(Result<Status, Trouble>),
    Slots(Slots),
    Roles(Result<Roles, Trouble>),
    /// One machine's, after a change.
    Role(Box<Works>),
    Kept(Recordings),
    Checks(Result<Vec<Check>, Trouble>),
    /// Each agents' Mac's own checks, as it said last: also from a workspace that runs none.
    Macs(Vec<(String, Vec<Check>)>),
    Setup(Vec<Setup>),
    Boxes(Result<Boxes, Trouble>),
    Update(Box<Result<Update, Trouble>>),
    Runs(Vec<Run>),
    /// The one just started, or this computer's at each step.
    Run(Run),
    Here(Here),
    Hosts(Result<Vec<Found>, Trouble>),
    Plan(Plan),
    Line(Line),
    Code(Code),
    /// None: the workspace has no such code any more.
    CodeIs(Option<CodeState>),
    SignIn(SignIn),
    Move(Box<Move>),
    Targets(Vec<Target>),
    /// Signed in to fleetd cloud with this workspace still on show; None: the person stopped it.
    Signed(Result<(), Option<Trouble>>),
    /// The new workspace, or why there is none.
    Made(Result<Target, Trouble>),
    /// This machine's fleetd linked up anew: it came back, or started again without being missed.
    Back(String),
    /// It is done, with what the workspace has to add; or why it isn't.
    Done(Act, Result<Option<String>, Trouble>),
}

pub enum Tag {
    /// With the code it was asked of, for [`What::Code`].
    Got(What, Option<Once>),
    /// What agents changed meanwhile is read now.
    Settled(What),
    /// The update that goes on is read again.
    Follow,
    /// Whether the Mac took its code meanwhile.
    Taken,
    Did(Act),
    /// What this computer is was looked up.
    Here(Here),
    /// Of this computer's own join.
    Join(Went),
    /// How the move goes is read again.
    Moves(u64),
    Targets(Vec<Target>),
    /// What `hub_move_start` takes, the key in it.
    Hand(Result<Secret, Trouble>),
}

#[derive(Default)]
pub struct Area {
    shown: Vec<What>,
    reads: [Reading; WHATS],
    /// It is read again in a moment.
    waits: [bool; WHATS],
    follows: bool,
    /// The Mac's code that is on show, to ask how it stands.
    code: Option<Once>,
    here: here::Mine,
    moves: moves::Mine,
    /// When each machine's link came up, as last said: a quick restart moves only this, its status stays online.
    since: BTreeMap<String, String>,
    macs: Vec<(String, Vec<Check>)>,
}

impl Area {
    fn read(&mut self, desk: &mut dyn Desk<Self>, what: What) {
        let there = what != What::Code || self.code.is_some();
        if there && self.shown.contains(&what) && self.reads[what as usize].want() {
            self.fetch(desk, what);
        }
    }

    fn fetch(&self, desk: &mut dyn Desk<Self>, what: What) {
        let code = self.code.clone().filter(|_| what == What::Code);
        let input = code.as_ref().map_or("{}".into(), |code| Obj::new().str("code", &code.0).end());
        desk.call(what.from(), &input, CALL_TIMEOUT, Tag::Got(what, code));
    }

    /// An update that goes on is followed.
    fn follow(&mut self, desk: &mut dyn Desk<Self>, going: bool) {
        if going && !std::mem::replace(&mut self.follows, true) {
            desk.later(FOLLOW, Tag::Follow);
        }
    }

    fn done(&mut self, desk: &mut dyn Desk<Self>, act: &Act, j: Json<'_>) -> Result<Option<String>, Trouble> {
        let next = j.get("next").and_then(Json::str).map(|s| s.into_owned());
        match act {
            Act::Cap(_) | Act::Agents { .. } => {
                let slots = j.get("slots").and_then(Slots::wire).ok_or_else(odd)?;
                desk.say(Heard::Slots(slots));
            }
            Act::Screens { .. } | Act::Sims { .. } | Act::Uses { .. } | Act::Mac { .. } | Act::Phone { .. } => {
                let works = j.get("machine").and_then(Works::wire).ok_or_else(odd)?;
                desk.say(Heard::Role(Box::new(works)));
            }
            Act::Keep(_) => {
                let kept = j.get("retention").and_then(Recordings::wire).ok_or_else(odd)?;
                desk.say(Heard::Kept(kept));
            }
            Act::Where(_) | Act::Limit { .. } | Act::Try(_) | Act::Disconnect(_) => {
                desk.say(Heard::Boxes(Ok(Boxes::wire(j).ok_or_else(odd)?)));
            }
            Act::Check => desk.say(told(What::Checks, Ok(j)).ok_or_else(odd)?),
            Act::Remove { .. } => return Ok(next.or_else(|| add::undone(j))),
            Act::Update { .. } | Act::Auto(_) | Act::Fast(_) => {
                let it = Update::wire(j).ok_or_else(odd)?;
                self.follow(desk, it.goes());
                desk.say(Heard::Update(Box::new(Ok(it))));
            }
            Act::Plan(_) => desk.say(Heard::Plan(Plan::wire(j).ok_or_else(odd)?)),
            Act::Add(_) => desk.say(Heard::Run(j.get("run").and_then(Run::wire).ok_or_else(odd)?)),
            Act::Line { .. } => desk.say(Heard::Line(keys::Line::wire(j).ok_or_else(odd)?)),
            Act::Code { .. } => {
                let code = keys::Code::wire(j).ok_or_else(odd)?;
                self.code = Some(code.code.clone());
                self.reads[What::Code as usize] = Reading::default();
                desk.say(Heard::Code(code));
                self.read(desk, What::Code);
            }
            Act::SignIn { machine, by, .. } => {
                desk.say(Heard::SignIn(keys::sign_in(machine, *by, j).ok_or_else(odd)?));
            }
            Act::Connect(_) => desk.say(Heard::Boxes(Ok(Boxes::wire(j).ok_or_else(odd)?))),
            Act::MoveInto | Act::MoveStop | Act::MoveUndo => {
                let it = moves::moves(j).ok_or_else(odd)?;
                self.moves.told(&it);
                desk.say(Heard::Move(Box::new(it)));
            }
        }
        Ok(next)
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Show(what) => {
                let before = std::mem::replace(&mut self.shown, what);
                if !before.contains(&What::Status) {
                    self.macs.clear();
                }
                if !self.shown.contains(&What::Code) {
                    self.code = None;
                }
                // What stays on show is told of its changes; the same once more is asked for to be read again.
                let again = before == self.shown;
                for what in self.shown.clone() {
                    if again || !before.contains(&what) {
                        self.read(desk, what);
                    }
                }
            }
            Ask::Read(what) => self.read(desk, what),
            Ask::Do(act) => {
                if let Some((tool, input)) = act.way() {
                    desk.call(tool, &input, act.timeout(), Tag::Did(act));
                }
            }
            Ask::Join(id) => self.here.join(desk, id),
            Ask::Near(near) => self.near(desk, near),
            Ask::Targets => self.targets(desk),
            Ask::MoveInto(to) => self.move_into(desk, to),
            Ask::SignIn { machine, by, code } => {
                let tool = match by {
                    By::Claude => "machine_claude_login",
                    By::Google => "machine_antigravity_login",
                };
                let input = keys::signing(&machine, code.as_ref());
                let ends = code.is_some();
                let act = Act::SignIn { machine, by, ends };
                desk.call(tool, &input, act.timeout(), Tag::Did(act));
            }
            Ask::Connect { to, provider, key } => match keys::connecting(&to, &provider, &key) {
                Ok(input) => {
                    let act = Act::Connect(provider);
                    desk.call("sandbox_connect", &input, act.timeout(), Tag::Did(act));
                }
                Err(why) => desk.say(Heard::Done(Act::Connect(provider), Err(refused(why)))),
            },
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, got: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Got(What::Here, _) => {
                self.here.look(desk, got.ok());
                if self.reads[What::Here as usize].came() {
                    self.fetch(desk, What::Here);
                }
            }
            Tag::Join(went) => self.here.answer(desk, &went, got),
            // Of a code that was replaced meanwhile: it says nothing of the one on show.
            Tag::Got(What::Code, code) if code != self.code => {}
            Tag::Got(what, _) => {
                let heard = told(what, got.map_err(trouble));
                if let Some(Heard::Update(it)) = &heard {
                    // No answer is the workspace starting on its new build: it goes on when that is back.
                    let going = matches!(&**it, Ok(it) if it.goes());
                    self.follow(desk, going);
                }
                let over = matches!(
                    &heard,
                    Some(Heard::CodeIs(Some(CodeState::Expired | CodeState::Closed | CodeState::Revoked)))
                );
                if what == What::Code && !over && !std::mem::replace(&mut self.waits[What::Code as usize], true) {
                    desk.later(TAKEN, Tag::Taken);
                }
                if let Some(Heard::Move(it)) = &heard {
                    self.moves.told(it);
                }
                if what == What::Move {
                    self.moves.next(desk, self.shown.contains(&What::Status));
                }
                heard.into_iter().for_each(|it| desk.say(it));
                if self.reads[what as usize].came() {
                    self.fetch(desk, what);
                }
            }
            Tag::Did(act) => {
                let how = got.map_err(trouble).and_then(|j| self.done(desk, &act, j));
                if how.is_ok() {
                    for what in act.then() {
                        self.read(desk, *what);
                    }
                }
                desk.say(Heard::Done(act, how));
            }
            Tag::Settled(_) | Tag::Follow | Tag::Taken | Tag::Here(_) => {}
            Tag::Moves(_) | Tag::Targets(_) | Tag::Hand(_) => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        if kind == "machine.online"
            && self.shown.contains(&What::Status)
            && let Some(machine) = event.get("machineId").and_then(Json::str)
        {
            desk.say(Heard::Back(machine.into_owned()));
        }
        // A run that ended may have recorded a machine that was online all along.
        let state = event.get("data").and_then(|d| d.get("state")).and_then(Json::str);
        let ended = kind == "machine_add.step" && state.is_some_and(|it| it != "running");
        for what in self.shown.clone() {
            if !(what.changed(kind) || ended && what == What::Hosts) {
                continue;
            }
            if !matches!(what, What::Status | What::Roles) {
                self.read(desk, what);
            } else if !std::mem::replace(&mut self.waits[what as usize], true) {
                desk.later(SETTLE, Tag::Settled(what));
            }
        }
    }

    fn frame(&mut self, desk: &mut dyn Desk<Self>, kind: &str, frame: Json<'_>) {
        let all = frame.get("machines").filter(|_| kind == "live").and_then(Json::items);
        for m in all.into_iter().flatten() {
            let word = |key| m.get(key).and_then(Json::str);
            let (Some(machine), Some(since)) = (word("machineId"), word("linkedSince")) else { continue };
            let before = self.since.insert(machine.clone().into(), since.clone().into());
            if before.is_some_and(|before| before != since) && self.shown.contains(&What::Status) {
                desk.say(Heard::Back(machine.into()));
            }
        }
        if kind == "live"
            && self.shown.contains(&What::Status)
            && let Some(macs) = frame.get("machines").map(now::macs)
            && macs != self.macs
        {
            self.macs.clone_from(&macs);
            desk.say(Heard::Macs(macs));
        }
        // What each machine runs, for whoever follows it: it is newer than what was read.
        if kind == "live"
            && self.shown.contains(&What::Status)
            && let Some(slots) = frame.get("slots").and_then(Slots::wire)
        {
            desk.say(Heard::Slots(slots));
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        self.reads = Default::default();
        for what in self.shown.clone() {
            self.read(desk, what);
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Settled(what) => {
                self.waits[what as usize] = false;
                self.read(desk, what);
            }
            Tag::Follow => {
                self.follows = false;
                self.read(desk, What::Update);
            }
            Tag::Taken => {
                self.waits[What::Code as usize] = false;
                self.read(desk, What::Code);
            }
            Tag::Here(it) => desk.say(Heard::Here(it)),
            Tag::Join(went) => self.here.back(desk, went),
            Tag::Moves(turn) if self.moves.due(turn) => self.read(desk, What::Move),
            Tag::Targets(all) => desk.say(Heard::Targets(all)),
            Tag::Hand(got) => moves::hand(desk, got),
            Tag::Moves(_) | Tag::Got(..) | Tag::Did(_) => {}
        }
    }
}

/// What an answer says. Nothing for one a page does without.
pub fn told(what: What, got: Result<Json<'_>, Trouble>) -> Option<Heard> {
    Some(match what {
        What::Status => Heard::Status(read(got, Status::wire)),
        What::Roles => Heard::Roles(read(got, Roles::wire)),
        What::Checks => Heard::Checks(read(got, now::checks)),
        What::Setup => Heard::Setup(got.ok().and_then(now::setup)?),
        What::Boxes => Heard::Boxes(read(got, Boxes::wire)),
        What::Update => Heard::Update(Box::new(read(got, Update::wire))),
        What::Runs => Heard::Runs(got.ok().and_then(Runs::wire)?.runs),
        What::Hosts => Heard::Hosts(read(got, add::hosts)),
        What::Code => Heard::CodeIs(got.ok().and_then(keys::CodeIs::wire)?.state),
        // A workspace that can't say leaves what it said last.
        What::Move => Heard::Move(Box::new(got.ok().and_then(moves::moves)?)),
        // It takes a look at this computer too.
        What::Here => return None,
    })
}

fn odd() -> Trouble {
    Trouble {
        message: "The workspace's answer couldn't be read.".into(),
        fix: Some("Update fleetd on this computer or on the workspace.".into()),
        ..Trouble::default()
    }
}

fn refused(why: Refused) -> Trouble {
    Trouble {
        message: why.message.into(),
        fix: Some(why.fix.into()).filter(|f: &String| !f.is_empty()),
        ..Trouble::default()
    }
}

fn read<T>(got: Result<Json<'_>, Trouble>, wire: impl Fn(Json<'_>) -> Option<T>) -> Result<T, Trouble> {
    got.and_then(|json| wire(json).ok_or_else(odd))
}

fn trouble(e: CallError) -> Trouble {
    Trouble {
        code: e.code,
        message: e.message,
        fix: e.fix,
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "fleetd_status",
    "machine_roles",
    "machine_roles_set",
    "doctor_list",
    "setup_list",
    "sandbox_get",
    "sandbox_where_set",
    "sandbox_set",
    "sandbox_test",
    "sandbox_disconnect",
    "browser_retention_set",
    "cap_set",
    "machine_remove",
    "hub_update",
    "hub_update_status",
    "hub_update_settings",
    "machine_add",
    "machine_add_plan",
    "machine_add_status",
    "machine_hosts",
    "machine_join",
    "machine_claude_login",
    "machine_antigravity_login",
    "mac_code_create",
    "mac_code_status",
    "hub_info",
    "sandbox_connect",
    "hub_move_status",
    "hub_move_start",
    "hub_move_cancel",
    "hub_move_resume",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    let mut out = now::shapes();
    out.extend(update::shapes());
    out.extend(add::shapes());
    out.extend(keys::shapes());
    out.extend(here::shapes());
    out.extend(moves::shapes());
    out
}
