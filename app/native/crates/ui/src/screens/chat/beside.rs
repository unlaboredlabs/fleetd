//! The bot in the place of its answer, and the words beside it, held steady: a quick answer comes with no bot before it,
//! one shown stays a moment, and short steps don't flicker by. The timing is today's app's (`shared/wakeHold.ts`,
//! `shared/steady.ts`).

use std::borrow::Cow;

use link::calls::agents::Status;
use link::model::{Author, Bot, Command, Conn, Message, Notice, Tone};
use rune::{El, Spring, Transition, Tx, col, row, text};

use super::steps::{self, Steps};
use super::turn::{self, Act, Facts, Line, Step, Wait};
use super::{App, Look, bubble, open_bot};
use crate::face::Mood;
use crate::kit::light;
use crate::screens::part::{Place, go};
use crate::screens::stop;
use crate::theme;
use crate::wake::TURN;

const SHOW_AFTER: f64 = 0.4;
const SHOWN_LEAST: f64 = 1.0;
/// It shows still asleep for this long, so that its waking is seen.
const STIR: f64 = 0.9;
/// A step on show stays this long; the pause between two shows only when it lasts.
const STEP_LEAST: f64 = 1.0;
const PAUSE: f64 = 0.6;
const NOTICE: f64 = 4.5;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Hold {
    #[default]
    None,
    /// Its room is kept since then.
    Room(f64),
    Shown(f64),
}

#[derive(Default)]
pub struct Beside {
    /// What the open bot's live feed says it does.
    pub step: Option<Step>,
    hold: Hold,
    /// As it is, or as it last was while the bot is held on.
    wait: Option<Wait>,
    doing: Option<String>,
    doing_since: f64,
    /// What it does since then, when that isn't what shows.
    next: Option<(Option<String>, f64)>,
    notice: Option<Notice>,
    until: f64,
    /// The start or the restart I asked for, and what it came to.
    busy: bool,
    said: Option<String>,
    /// The chat was opened in the middle of a wait.
    opened: bool,
    stirred: bool,
    second: i64,
    /// The turn's last steps, while they are open over the line.
    pub(super) steps: Option<Steps>,
    /// The window's clock, as last heard.
    pub clock: f64,
    due: Option<f64>,
    /// What is drawn has changed since the last look.
    pub changed: bool,
}

impl Beside {
    pub fn open(&mut self) {
        *self = Beside {
            opened: true,
            clock: self.clock,
            ..Beside::default()
        };
    }

    /// The words are a step it takes now: a press shows the ones before.
    pub(super) fn at_it(&self) -> bool {
        matches!(self.hold, Hold::Shown(_)) && matches!(self.wait, Some(Wait::Thinking | Wait::Working(None) | Wait::Writing(_)))
    }

    /// The step on show, when it has words of its own.
    pub(super) fn doing(&self) -> Option<&str> {
        self.doing.as_deref()
    }

    /// The conversation ends with the bot, or with the room for it.
    pub fn row(&self) -> bool {
        self.hold != Hold::None || self.notice.is_some()
    }
}

/// From when on its steps are this turn's: since it began, or, when that wasn't seen, since my message.
pub(super) fn since(s: &App) -> Option<i64> {
    let f = facts(s);
    let (began, ended) = f.turn.map_or((None, None), |t| (t.began, t.ended));
    began.filter(|b| ended.is_none_or(|e| *b >= e)).or(f.asked.max(ended.filter(|_| f.asked.is_some())))
}

fn person(m: &Message) -> bool {
    m.author == Author::Human && m.relay.is_none() && m.failed.is_none()
}

fn answer(m: &Message) -> bool {
    m.author == Author::Lead && m.relay.is_none()
}

/// Whether the bot could run nowhere: every machine is away.
fn offline(s: &App) -> bool {
    let mut all = s.machines.iter().filter(|m| !m.agents_mac).peekable();
    all.peek().is_some() && all.all(|m| m.status == "offline")
}

/// What the wait is read from, with my newest message.
fn facts(s: &App) -> Facts<'_> {
    let bot = open_bot(s);
    let turn = bot.and_then(|b| s.turns.get(&b.id));
    let fresh = matches!(s.conn, Conn::Live { .. });
    let newest = s.messages.iter().rev().find(|m| person(m) || answer(m));
    let mine = newest.filter(|m| person(m));
    let asked = s.messages.iter().rev().find(|m| person(m));
    let held = turn.and_then(|t| t.held.as_ref());
    let lane = bot.and_then(|b| s.screens.panel.lead(&b.id));
    // The hub says 0 for a bot no turn of which has ended. Its feed is silent for seconds between a start's steps, so it
    // starts until the last of them has been told.
    let first = turn.is_some_and(|t| t.ended == Some(0));
    let starts = match &s.screens.chat.beside.wait {
        None | Some(Wait::Received) => true,
        Some(Wait::Waking(step, _)) => !matches!(step.as_deref(), Some("session" | "message")),
        _ => false,
    };
    Facts {
        turn,
        working: fresh && bot.is_some_and(|b| b.working),
        step: s.screens.chat.beside.step.as_ref(),
        failed: lane.is_some_and(|l| l.status == Status::Stalled),
        new: first && starts,
        waiting: fresh && mine.is_some(),
        asked: asked.filter(|m| m.seq != 0).map(|m| m.at),
        machine: mine.and_then(|m| m.waits.as_deref()),
        payer: mine.and_then(|m| m.payer.as_deref()),
        held: held.filter(|(id, _)| mine.is_some_and(|m| m.id == *id)).map(|(_, why)| &**why),
        offline: offline(s) && !turn.is_some_and(|t| t.moved),
        now: s.shell.now.unwrap_or_else(crate::now),
    }
}

/// What the live feed says of the open bot, after it said something and when a chat opens.
pub(crate) fn fed(s: &mut App) {
    let lead = s.open.as_ref().and_then(|bot| s.screens.panel.lead(bot));
    let now = lead.and_then(|lane| lane.live.as_ref()?.now.as_ref());
    let step = now.map(|now| Step::of(now, s.screens.panel.ahead));
    if s.screens.chat.beside.step != step {
        s.screens.chat.beside.step = step;
        super::refresh(s);
    }
}

/// Where the start of a bot at work stands, for its line in the list: known of the open one alone.
pub(crate) fn start(s: &App, bot: &Bot) -> Option<&'static str> {
    if !bot.working || s.open.as_ref() != Some(&bot.id) {
        return None;
    }
    let b = &s.screens.chat.beside;
    match (&b.step, &b.wait) {
        (Some(Step::Starting(..)), _) | (None, Some(Wait::Waking(..))) => Some("Starting…"),
        (Some(Step::Failed { free: Some(_), .. }), _) => Some("Waiting for a computer"),
        (Some(Step::Failed { .. }), _) => Some("Couldn’t start"),
        _ => None,
    }
}

/// Reads it all anew at the clock last heard. Says whether my message waits.
pub(super) fn look(s: &mut App) -> bool {
    let f = facts(s);
    let (now, ms) = (s.screens.chat.beside.clock, f.now);
    let wait = f.wait();
    let waits = f.waits();
    let mut due: Vec<f64> = Vec::new();
    due.extend(f.due(wait.as_ref()).map(|at| now + (at - ms) as f64 / 1000.0));
    let newest = s.messages.iter().rev().find(|m| person(m) || answer(m));
    let answered = newest.is_some_and(answer);
    let theirs = s.messages.iter().rev().find(|m| answer(m)).map(|m| m.at);
    let heard = f.turn.and_then(|t| t.notice.as_ref());
    let notice = heard.filter(|n| f.notes(n, theirs)).cloned();
    let doing = match f.step.filter(|_| f.working) {
        Some(Step::Doing(words)) => Some(words.clone()),
        _ => None,
    };

    let heard = s.screens.chat.heard;
    let b = &mut s.screens.chat.beside;
    let was = (b.hold, b.wait.clone(), b.doing.clone(), b.notice.clone());
    let was = (was, b.stirred, b.second);

    let opened = heard && std::mem::take(&mut b.opened);
    b.hold = match (b.hold, wait.is_some()) {
        (Hold::None, true) if opened => Hold::Shown(now - SHOWN_LEAST),
        (Hold::None, true) => Hold::Room(now),
        (Hold::Room(at), true) if now >= at + SHOW_AFTER => Hold::Shown(now),
        (Hold::Room(_), false) => Hold::None,
        (Hold::Shown(at), false) if answered || now >= at + SHOWN_LEAST => Hold::None,
        (hold, _) => hold,
    };
    match b.hold {
        Hold::Room(at) => due.push(at + SHOW_AFTER),
        Hold::Shown(at) if wait.is_none() => due.push(at + SHOWN_LEAST),
        _ => {}
    }

    // The step, steady.
    let quiet = doing.is_none();
    if b.hold == Hold::None {
        (b.doing, b.next, b.doing_since) = (doing, None, f64::MIN);
    } else if doing == b.doing {
        b.next = None;
    } else {
        let since = match &b.next {
            Some((next, since)) if *next == doing => *since,
            _ => now,
        };
        let at = (b.doing_since + STEP_LEAST).max(if quiet { since + PAUSE } else { since });
        if now >= at {
            (b.doing, b.next, b.doing_since) = (doing, None, now);
        } else {
            b.next = Some((doing, since));
            due.push(at);
        }
    }

    if wait.is_some() {
        if !matches!(wait, Some(Wait::Failed { .. } | Wait::Unstarted)) || wait != b.wait {
            (b.busy, b.said) = (false, None);
        }
        b.wait = wait;
    } else if b.hold == Hold::None {
        b.wait = None;
        b.stirred = false;
    }
    if let (Hold::Shown(at), false) = (b.hold, b.stirred) {
        b.stirred = now >= at + STIR;
        if !b.stirred {
            due.push(at + STIR);
        }
    }

    // A word of the hub's.
    if notice.is_some() && notice != b.notice {
        let ago = notice.as_ref().map_or(0, |n| ms - n.at).max(0);
        b.until = now + NOTICE - ago as f64 / 1000.0;
    }
    let stays = |n: &Notice| turn::sticks(n) || now < b.until;
    b.notice = notice.filter(stays);
    if b.notice.as_ref().is_some_and(|n| !turn::sticks(n)) {
        due.push(b.until);
    }

    b.second = ms.div_euclid(1000);
    let counts = matches!(b.wait, Some(Wait::Waking(..) | Wait::Failed { .. }));
    let is = (b.hold, b.wait.clone(), b.doing.clone(), b.notice.clone());
    b.changed |= is != was.0 || b.stirred != was.1 || (counts && b.second != was.2);
    b.due = due.into_iter().reduce(f64::min);
    if b.steps.is_some() && !b.at_it() {
        steps::close(s);
    }
    waits
}

/// The clock has moved. Says whether the row is another now.
pub(super) fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let b = &mut s.screens.chat.beside;
    b.clock = now;
    if b.due.is_some_and(|at| now >= at) {
        super::refresh(s);
    }
    arm(s, tx)
}

/// After anything that may have changed the wait: the next look, and motion for the words that change.
pub(super) fn arm(s: &mut App, tx: &mut Tx) -> bool {
    let b = &mut s.screens.chat.beside;
    let clock = b.clock;
    let (late, wait) = b.steps.as_mut().map_or((false, None), |steps| steps.tick(clock));
    b.changed |= late;
    if let Some(at) = b.due.into_iter().chain(wait).reduce(f64::min) {
        tx.wake_at_key(TURN, at.max(b.clock + 0.01));
    }
    let changed = std::mem::take(&mut b.changed);
    if changed {
        tx.animated();
    }
    changed
}

/// What the start I asked for came to.
pub(crate) fn asked(s: &mut App, result: Result<Option<String>, String>) {
    let b = &mut s.screens.chat.beside;
    if !b.busy {
        return;
    }
    b.busy = false;
    let restart = b.wait == Some(Wait::Unstarted);
    let bare = |why: &str| why.trim().trim_end_matches('.').to_string();
    b.said = match result {
        Ok(None) if restart => {
            Some("Restarting the bot. Send your message again in a moment.".into())
        }
        Ok(said) => said,
        Err(why) => {
            let what = if restart { "restart the bot" } else { "try again" };
            let why = Some(bare(&why)).filter(|w| !w.is_empty());
            Some(format!("Couldn’t {what}{}", why.map_or(String::new(), |w| format!(": {w}"))))
        }
    };
}

/// Words that give way to the next ones: the old rise out as the new rise in.
fn rises(still: bool) -> Transition {
    let mut t = theme::pop(true);
    if !still {
        t.insertion.offset.y = 7.0;
        t.removal.offset.y = -7.0;
        t.springs = rune::SpringPair::new(
            Spring::from_response(0.34, 0.86),
            Spring::from_response(0.24, 1.0),
        );
    }
    t
}

pub(super) fn view(s: &App, l: &Look) -> El {
    let b = &s.screens.chat.beside;
    let place = row()
        .w_full()
        .min_h(54.0)
        .items_center()
        .gap(10.0)
        .pt(16.0)
        .pb(2.0)
        .role("status");
    let live = b.wait.as_ref().filter(|_| b.hold != Hold::None);
    // On its own it takes the bot's whole place; while the bot works it stands for the step.
    let note = b.notice.as_ref();
    let (line, mood) = match (live, note) {
        (Some(wait), note) if note.is_none_or(|n| n.stop.is_none()) => {
            if !matches!(b.hold, Hold::Shown(_)) {
                return place.a11y_hidden();
            }
            let mut line = turn::line(wait, b.doing.as_deref(), l.now, l.h24);
            if let Some(n) = note.filter(|n| line.lit && !n.ends) {
                line.name = format!("note.{}", n.at);
                line.words.clone_from(&n.label);
                line.count = None;
            }
            (line, turn::mood(wait, b.stirred))
        }
        // A bot that stopped says so in place of a wait, too: nothing comes until somebody ends it.
        (_, Some(n)) => {
            let line = Line {
                words: n.label.clone(),
                name: format!("note.{}", n.at),
                whole: true,
                tone: n.tone,
                act: n.stop.as_ref().filter(|stop| stop::ends(s, stop)).map(|_| Act::Stop),
                ..Line::default()
            };
            (line, if n.tone == Tone::Danger { Mood::Error } else { Mood::Idle })
        }
        (_, None) => return place.a11y_hidden(),
    };
    let bot = open_bot(s);
    // The face comes softly into the room that was kept for it.
    let face = bubble::face_of(s, l, bot, mood, 36.0).key("beside.bot");
    place
        .label(plain(&line.words).into_owned())
        .child(face.transition(theme::fade()))
        .child(said(b, &line, l).transition(theme::fade()))
}

/// The line, read out.
fn plain(words: &str) -> Cow<'_, str> {
    match words {
        "" => "Working".into(),
        words => words.into(),
    }
}

fn said(b: &Beside, line: &Line, l: &Look) -> El {
    let t = l.t;
    let ink = match line.tone {
        Tone::Quiet => t.quiet,
        Tone::Warning => t.warning,
        Tone::Danger => t.danger,
    };
    let open = b.steps.is_some() && b.at_it();
    let ink = if open || (line.lit && !l.still) { t.text } else { ink };
    let words = text(line.words.clone()).font(theme::md()).color(ink).a11y_hidden();
    let words = if line.whole { words.wrap().shrink() } else { words.truncate() };
    let words = if line.lit && !l.still { light::through(t, words) } else { words };
    let count = line.count.as_ref().map(|c| {
        let font = theme::md().features("'tnum' 1");
        text(c.clone()).font(font).color(t.faint).a11y_hidden()
    });
    let act = line.act.as_ref().map(|act| action(b, act, l));
    let note = b.said.as_ref().filter(|_| line.act.is_some()).map(|n| {
        text(n.clone()).font(theme::md()).color(t.quiet).wrap().shrink().role("status")
    });
    let one = row()
        .key(format!("beside.{}", line.name))
        .min_w(0.0)
        .max_w_full()
        .items_baseline()
        .gap(6.0)
        .child(words)
        .children(count)
        .transition(rises(l.still));
    let all = row().key("beside.words").grow(1.0).min_w(0.0).items_baseline().gap(10.0);
    if b.at_it() && !line.whole {
        return all.child(steps::opener(one, b.steps.is_some(), t));
    }
    if act.is_none() {
        return all.child(one);
    }
    // The act stands after the reason, and keeps its room: the reason wraps.
    let line = row().max_w_full().items_baseline().gap(10.0).child(one.shrink()).children(act);
    col().key("beside.words").grow(1.0).min_w(0.0).child(line).children(note)
}

fn action(b: &Beside, act: &Act, l: &Look) -> El {
    let t = l.t;
    let label = match act {
        Act::Again => "Try again".into(),
        Act::Restart => "Restart bot".into(),
        Act::Models => "Connect".to_string(),
        Act::Stop => stop::OPEN.into(),
    };
    let models = *act == Act::Models;
    let stop = *act == Act::Stop;
    let restart = *act == Act::Restart;
    let font = theme::md().features("'tnum' 1");
    text(label.clone())
        .font(rune::TextStyle { weight: 500.0, ..font })
        .color(if b.busy { t.quiet } else { t.text })
        .key("beside.act")
        .role("button")
        .label(label)
        .disabled(b.busy)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            if stop {
                return stop::open(s, tx);
            }
            if models {
                return go(s, Place::Settings(Default::default()), tx);
            }
            let Some(bot) = s.open.clone() else { return };
            let b = &mut s.screens.chat.beside;
            (b.busy, b.said) = (true, None);
            s.send(if restart { Command::Restart(bot) } else { Command::StartNow(bot) });
        })
}

#[cfg(test)]
mod tests {
    use link::model::{Bot, BotId, Event};

    use super::*;

    #[test]
    fn a_quick_answer_shows_no_bot_and_quick_steps_do_not_flicker_by() {
        let id = BotId::default();
        let mut s = App::default();
        let bots = |working| {
            Event::Bots(vec![Bot {
                working,
                ..Bot::default()
            }])
        };
        let said = |seq, author| Event::Message {
            bot: BotId::default(),
            message: Box::new(Message {
                id: format!("m{seq}"),
                seq,
                mine: author == Author::Human,
                author,
                ..Message::default()
            }),
        };
        let at = |s: &mut App, now: f64, step: Option<&str>| {
            s.screens.chat.beside.clock = now;
            s.screens.chat.beside.step = step.map(|w| Step::Doing(w.into()));
            super::super::refresh(s);
            let b = &s.screens.chat.beside;
            (matches!(b.hold, Hold::Shown(_)), b.doing.clone())
        };
        s.apply(Event::Conn(Conn::Live {
            hub: String::new(),
            protocol: link::PROTOCOL,
        }));
        s.apply(bots(true));
        s.apply(Event::Opened(id));
        s.apply(said(1, Author::Human));
        assert_eq!(at(&mut s, 0.3, None), (false, None), "only its room is kept");
        assert!(s.screens.chat.beside.row());
        assert!(at(&mut s, 0.4, None).0);

        let shows = |s: &mut App, now, step| at(s, now, step).1.unwrap_or_default();
        assert_eq!(shows(&mut s, 2.0, Some("Reading a.ts")), "Reading a.ts");
        assert_eq!(shows(&mut s, 2.2, Some("Reading b.ts")), "Reading a.ts");
        assert_eq!(shows(&mut s, 2.6, Some("Reading c.ts")), "Reading a.ts");
        assert_eq!(shows(&mut s, 3.0, Some("Reading c.ts")), "Reading c.ts", "a second for each");
        assert_eq!(shows(&mut s, 5.0, None), "Reading c.ts");
        assert_eq!(shows(&mut s, 5.5, None), "Reading c.ts", "a short pause isn't shown");
        assert_eq!(shows(&mut s, 5.6, None), "");

        // The answer takes its place in the same picture.
        s.apply(said(2, Author::Lead));
        assert!(!s.screens.chat.beside.row());
    }
}
