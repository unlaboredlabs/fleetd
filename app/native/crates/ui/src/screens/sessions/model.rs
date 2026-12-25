//! What a screen is, in words: where it stands, whose it is, where it runs, how long. No element is made here.

use link::calls::screens::{Agent, Control, Kind, Session, Stage, State, Wait};
use link::model::{Bot, Machine};

use super::step;
use crate::glyph::Glyph;

/// Where a screen stands for the person who looks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stands {
    Running,
    /// Its agent asks a person to take over, and waits.
    Asking,
    /// A person has it.
    Yours,
    /// Handed back; its agent goes on at its next step.
    HandingBack,
    /// Over, its recording on the way to the workspace.
    Saving,
    Ended,
    Lost,
    Expired,
}

impl Stands {
    pub fn of(s: &Session) -> Stands {
        match (&s.state, &s.control) {
            (State::Live, Control::Human) => Stands::Yours,
            (State::Live, Control::HandingBack) => Stands::HandingBack,
            (State::Live, _) if s.wants.is_some() => Stands::Asking,
            (State::Live, _) => Stands::Running,
            (State::Uploading, _) => Stands::Saving,
            (State::Lost, _) => Stands::Lost,
            (State::Expired, _) => Stands::Expired,
            _ => Stands::Ended,
        }
    }

    pub fn is_live(self) -> bool {
        matches!(self, Stands::Running | Stands::Asking | Stands::Yours | Stands::HandingBack)
    }

    pub fn word(self) -> &'static str {
        match self {
            Stands::Running => "live",
            Stands::Asking => "needs you",
            Stands::Yours => "you’re in control",
            Stands::HandingBack => "handed back",
            Stands::Saving => "saving",
            Stands::Ended => "ended",
            Stands::Lost => "lost",
            Stands::Expired => "expired",
        }
    }

    pub fn glyph(self) -> Glyph {
        match self {
            Stands::Running => Glyph::Working,
            Stands::Asking => Glyph::Waiting,
            Stands::Yours => Glyph::Paused,
            Stands::HandingBack | Stands::Saving => Glyph::Thinking,
            Stands::Ended | Stands::Expired => Glyph::Done,
            Stands::Lost => Glyph::Failed,
        }
    }
}

pub fn kind(s: &Session) -> &Kind {
    s.kind.as_ref().unwrap_or(&Kind::Browser)
}

/// A browser's: it has an address, and what was clicked has a place on the page.
pub fn is_page(s: &Session) -> bool {
    matches!(kind(s), Kind::Browser)
}

pub fn is_phone(kind: &Kind) -> bool {
    matches!(kind, Kind::Android | Kind::Ios)
}

pub fn kind_word(kind: &Kind) -> &'static str {
    match kind {
        Kind::Android => "Android",
        Kind::Ios => "iOS simulator",
        Kind::Linux => "Linux desktop",
        Kind::Mac => "Agents’ Mac",
        _ => "Browser",
    }
}

/// The same inside a sentence.
pub fn noun(kind: &Kind) -> &'static str {
    match kind {
        Kind::Android => "Android emulator",
        Kind::Ios => "iOS simulator",
        Kind::Linux => "desktop",
        Kind::Mac => "Mac screen",
        _ => "browser",
    }
}

/// Said of one that was over before anyone took over.
pub fn ended_asking(s: &Session) -> String {
    let kind = match kind(s) {
        Kind::Browser => "browser session",
        kind => noun(kind),
    };
    format!("This {kind} ended before you took over")
}

/// A computer by the name its owner gave it.
pub fn machine<'a>(machines: &'a [Machine], id: &'a str) -> &'a str {
    let known = machines.iter().find(|m| m.id == id);
    known.map(|m| m.name.as_str()).filter(|n| !n.is_empty()).unwrap_or(id)
}

/// The computer it runs on; its bot's own when the hub doesn't say.
pub fn runs_on(s: &Session) -> &str {
    s.machine.as_deref().unwrap_or(&s.bot.machine)
}

/// "Browser · devbox"; the agents' Mac by that alone.
pub fn place(s: &Session, machines: &[Machine]) -> String {
    match kind(s) {
        Kind::Mac => kind_word(&Kind::Mac).into(),
        kind => format!("{} · {}", kind_word(kind), machine(machines, runs_on(s))),
    }
}

/// Whose screen it is.
#[derive(Clone, Debug, PartialEq)]
pub struct Owner<'a> {
    pub title: &'a str,
    /// Of an agent that is known still: its lane, role and model.
    pub agent: Option<&'a Agent>,
    /// A person opened it themselves.
    pub person: bool,
}

impl Owner<'_> {
    /// The bot's own, not one of its agents'.
    pub fn is_lead(&self) -> bool {
        !self.person && self.agent.map_or(self.title == LEAD, |a| a.role == "lead" || a.lane.starts_with("lead:"))
    }
}

const LEAD: &str = "Lead";

pub fn owner<'a>(s: &'a Session, agents: &'a [Agent]) -> Owner<'a> {
    if let Some(person) = &s.opened_by {
        return Owner {
            title: &person.name,
            agent: None,
            person: true,
        };
    }
    let agent = match &s.task {
        Some(task) => agents.iter().find(|a| a.task.as_ref() == Some(task)),
        None => agents
            .iter()
            .find(|a| a.thread.as_ref().is_some_and(|t| t.id == s.thread)),
    };
    let title = match (agent, &s.task) {
        (Some(agent), _) => agent.title.as_str(),
        // One that has finished is listed no more.
        (None, Some(_)) => "Its agent",
        (None, None) => LEAD,
    };
    Owner {
        title,
        agent,
        person: false,
    }
}

/// Those that ask, then the others that are live, the oldest first so that each stays where it is; then the ended, the
/// newest first.
pub struct Split<'a> {
    pub asking: Vec<&'a Session>,
    pub live: Vec<&'a Session>,
    pub recent: Vec<&'a Session>,
}

pub fn split<'a>(all: impl IntoIterator<Item = &'a Session>) -> Split<'a> {
    let mut out = Split {
        asking: Vec::new(),
        live: Vec::new(),
        recent: Vec::new(),
    };
    for s in all {
        match Stands::of(s) {
            Stands::Asking => out.asking.push(s),
            stands if stands.is_live() => out.live.push(s),
            _ => out.recent.push(s),
        }
    }
    out.asking.sort_by_key(|s| s.started);
    out.live.sort_by_key(|s| s.started);
    out.recent.sort_by_key(|s| std::cmp::Reverse(s.ended.unwrap_or(s.started)));
    out
}

/// Beside the page's title: "7 live · 1 needs you".
pub fn count(split: &Split<'_>) -> String {
    let live = split.asking.len() + split.live.len();
    match split.asking.len() {
        0 => format!("{live} live"),
        1 => format!("{live} live · 1 needs you"),
        n => format!("{live} live · {n} need you"),
    }
}

/// "0:42", "4:12", "1h 05m".
pub fn elapsed(ms: i64) -> String {
    let s = ms.max(0) / 1000;
    match s {
        0..3600 => format!("{}:{:02}", s / 60, s % 60),
        _ => format!("{}h {:02}m", s / 3600, s % 3600 / 60),
    }
}

pub fn ago(ms: i64) -> String {
    match ms.max(0) / 60_000 {
        0 => "just now".into(),
        m @ 1..60 => format!("{m} min ago"),
        m @ 60..1440 => format!("{} h ago", m / 60),
        m if m < 2880 => "1 day ago".into(),
        m => format!("{} days ago", m / 1440),
    }
}

/// How long it ran, or has run by now.
pub fn ran(s: &Session, now: i64) -> i64 {
    (s.ended.map_or(now, |t| t.0) - s.started.0).max(0)
}

/// How long it ran and, once over, since when.
pub fn time(s: &Session, now: i64) -> String {
    let ran = elapsed(ran(s, now));
    match s.ended {
        Some(at) => format!("{ran} · {}", ago(now - at.0)),
        None => ran,
    }
}

/// What its agent did last, or what a person can do with it: one quiet line under a live one. Why it asks is said
/// elsewhere, in its own colour.
pub fn doing(s: &Session) -> Option<String> {
    let did = || s.step.as_ref().map(step::doing);
    match (Stands::of(s), &s.opened_by) {
        (Stands::Yours, Some(_)) => Some(match did() {
            Some(did) => format!("Yours to drive · {did}"),
            None => "Yours to drive".into(),
        }),
        (stands, _) if stands.is_live() => did(),
        _ => None,
    }
}

/// The line under an open one's picture.
pub fn now_line(s: &Session) -> String {
    let own = s.opened_by.is_some();
    match Stands::of(s) {
        Stands::Running if own => "Take control to drive it".into(),
        Stands::Running => s
            .step
            .as_ref()
            .map_or_else(|| "Working in the page".into(), step::doing),
        Stands::Asking => "Waiting for you to take over".into(),
        Stands::Yours if own => "Drive it: your clicks and keys go to the screen".into(),
        Stands::Yours => "Waits, and sees the page as you leave it".into(),
        Stands::HandingBack => "Handed back: the agent picks it up at its next step".into(),
        Stands::Saving => "Saving the recording".into(),
        Stands::Lost => s.note.clone().unwrap_or_else(|| "Its recording was lost".into()),
        Stands::Expired => "Its recording expired".into(),
        Stands::Ended => "ended".into(),
    }
}

/// What a live one says until its first picture is here.
pub fn waiting_for(s: &Session) -> String {
    if let Some(note) = s.note.as_ref().filter(|n| !n.is_empty()) {
        return note.clone();
    }
    match kind(s) {
        Kind::Ios => "Waiting for the simulator…",
        Kind::Android => "Waiting for the emulator…",
        Kind::Linux => "Waiting for the desktop…",
        Kind::Mac => "Waiting for the Mac’s screen…",
        _ => "Waiting for the page…",
    }
    .into()
}

/// Why nothing of it can be played.
pub fn no_recording(s: &Session) -> String {
    match Stands::of(s) {
        Stands::Saving => "Saving the recording. It plays here once the workspace has it.".into(),
        Stands::Lost => match &s.note {
            Some(note) => format!("Its recording was lost: {}.", note.trim_end_matches('.')),
            None => "Its recording was lost.".into(),
        },
        Stands::Expired => {
            "Its recording expired: the workspace keeps recordings for a while, then deletes them.".into()
        }
        _ => "It has no recording.".into(),
    }
}

/// A screen on its way: what and where, then how far it is.
pub fn wait_line(w: &Wait, machines: &[Machine]) -> (String, String) {
    let what = match &w.kind {
        Kind::Android => "Android emulator",
        kind => kind_word(kind),
    };
    let on = machine(machines, &w.machine);
    let pr = w.pr.as_ref().map(|p| p.number);
    let with = pr.map(|n| format!(" with #{n}")).unwrap_or_default();
    let place = match (w.stage.as_ref().unwrap_or(&Stage::Waiting), pr) {
        (Stage::Starting, None) => "starting".into(),
        (Stage::Starting, Some(n)) => format!("starting · reading #{n}’s build"),
        (Stage::Installing, Some(n)) => format!("installing #{n}’s build"),
        (Stage::Installing, None) => "installing its build".into(),
        (Stage::Failed, _) => w.error.clone().unwrap_or_else(|| "didn’t open".into()),
        _ => match w.ahead {
            0 => "waiting for a free screen · next in line".into(),
            1 => "waiting for a free screen · 1 person ahead".into(),
            n => format!("waiting for a free screen · {n} people ahead"),
        },
    };
    (format!("{what} on {on}{with}"), place)
}

pub fn bot_title<'a>(bots: &'a [Bot], s: &Session) -> &'a str {
    let bot = bots.iter().find(|b| b.id == s.bot);
    bot.map_or("", |b| b.title.as_str())
}

/// An address as typed: with its scheme, else https, or http on this computer. None for what is no address.
pub fn address(typed: &str) -> Option<String> {
    let typed = typed.trim();
    if typed.is_empty() || typed.contains(char::is_whitespace) {
        return None;
    }
    let scheme = typed.split_once("://").is_some_and(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
    });
    if scheme {
        return Some(typed.into());
    }
    let host = typed.split(['/', '?', '#']).next().unwrap_or_default();
    let here = ["localhost", "127.0.0.1", "[::1]"]
        .iter()
        .any(|h| host.strip_prefix(h).is_some_and(|rest| rest.is_empty() || rest.starts_with(':')));
    Some(format!("{}://{typed}", if here { "http" } else { "https" }))
}
