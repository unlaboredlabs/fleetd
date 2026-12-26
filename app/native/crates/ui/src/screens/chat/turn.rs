//! What stands beside the bot while a message of mine waits for its answer: what it does now, or in one plain line what
//! holds it up. The rules are today's app's (`shared/wake.ts`, `shared/chatActivity.ts`).

use link::calls::agents::{Now, StartFailed};
use link::model::{Notice, Tone, Turn};
use link::wire::Time;

use crate::face::Mood;
use crate::screens::panel;
use crate::words;

/// What the bot does now, from its live feed.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// Its computer starts: how far it is, and since when.
    Starting(Option<String>, Option<i64>),
    /// A start failed: why, when it is tried again by itself, and when fleetd's computers start again.
    Failed {
        why: String,
        retry: Option<i64>,
        free: Option<i64>,
    },
    /// The model isn't serving it: why, since when, and when the next try goes.
    Retrying(String, i64, Option<i64>),
    Thinking,
    /// How many words so far.
    Writing(u32),
    /// Anything else, in plain words: "Editing index.html".
    Doing(String),
    /// At work on what has no words of its own.
    Working,
}

impl Step {
    /// `ahead`: how far the hub's clock is before this one, in ms.
    pub fn of(now: &Now, ahead: i64) -> Self {
        let a = &now.activity;
        let at = |t: Option<Time>| t.map(|t| t.0 - ahead);
        match (&*a.kind, &a.failed) {
            ("starting", Some(why)) if !tries(a.started, why) => Step::Failed {
                why: why.reason.clone(),
                retry: at(why.retry),
                free: at(why.free),
            },
            ("starting", _) => Step::Starting(a.step.clone(), at(a.started)),
            ("retrying", _) => {
                let why = a.reason.clone().unwrap_or_default();
                Step::Retrying(why, now.since.0 - ahead, at(a.retry))
            }
            ("thinking" | "planning", _) => Step::Thinking,
            ("writing", _) => Step::Writing(a.words.unwrap_or(0)),
            _ => panel::activity(a).map_or(Step::Working, |w| Step::Doing(panel::steps::plain(&w))),
        }
    }
}

/// Whether a start that failed goes again soon: a computer that couldn't be reached mostly can be the next time, so it
/// still starts. One in line for a computer, or that no try of its own helps, says so at once.
fn tries(began: Option<Time>, why: &StartFailed) -> bool {
    let next = why.retry.zip(began).map(|(next, began)| next.0 - began.0);
    why.free.is_none() && next.is_some_and(|after| after <= TRIES)
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Wait {
    /// My message is in, and nothing has been said of it yet.
    Received,
    Waking(Option<String>, Option<i64>),
    Failed {
        why: String,
        retry: Option<i64>,
        free: Option<i64>,
    },
    Thinking,
    /// `Some`: the model hasn't served it since then: why, and when the next try goes.
    Working(Option<(String, i64, Option<i64>)>),
    Writing(u32),
    /// It can't take the message now: why.
    Held(String),
    /// Too long without a word.
    Unstarted,
}

/// What the wait is told by. Times are in ms since 1970.
#[derive(Default)]
pub(super) struct Facts<'a> {
    pub turn: Option<&'a Turn>,
    pub working: bool,
    pub step: Option<&'a Step>,
    /// Its latest turn ended in a failure: the hub sees what to do about it, mostly with another model.
    pub failed: bool,
    /// Its first turn, and its computer still starts for it.
    pub new: bool,
    /// My newest message has no answer yet, and when it came; none while it is on its way.
    pub waiting: bool,
    pub asked: Option<i64>,
    /// What that message itself waits for: a machine, the team's billing, the hub's word on it.
    pub machine: Option<&'a str>,
    pub payer: Option<&'a str>,
    pub held: Option<&'a str>,
    /// No machine it could run on is online.
    pub offline: bool,
    pub now: i64,
}

const SECOND: i64 = 1000;
/// How long after a turn that said nothing the hub still asks the bot again.
const AGAIN: i64 = 15 * SECOND;
/// And after one that failed: it has been seen to take over half a minute to go on with another model.
const RECOVERS: i64 = 60 * SECOND;
/// Without a word for this long, the bot may be stuck.
const STALE: i64 = 600 * SECOND;
const SLOW: i64 = 30 * SECOND;
/// How long a start's quick tries go on.
const TRIES: i64 = 180 * SECOND;
/// A next try further off than this is told by the clock.
const MOMENT: i64 = 60 * SECOND;
const RETRY_SAID: i64 = 20 * SECOND;
const CONNECT: &str = "Connect a model to start";

/// Words without the stop and space at their end.
fn bare(words: &str) -> &str {
    words.trim_end_matches(|c: char| c == '.' || c.is_whitespace()).trim_start()
}

/// The hub's word on why it doesn't have the message: its first sentence.
fn held(why: &str) -> Option<String> {
    let why = why.trim();
    if why.starts_with(CONNECT) {
        return Some(format!("{CONNECT}."));
    }
    let ends = |(i, c): (usize, char)| {
        let after = why[i + c.len_utf8()..].chars().next();
        (i > 0 && matches!(c, '.' | '!' | '?') && after.is_none_or(char::is_whitespace))
            .then_some(i + c.len_utf8())
    };
    let end = why.char_indices().find_map(ends).unwrap_or(why.len());
    (!why.is_empty()).then(|| why[..end].to_string())
}

/// Why it can't start at all.
fn blocked(why: &str) -> String {
    let why = bare(why);
    if why.starts_with(CONNECT) {
        return format!("{CONNECT}.");
    }
    if why.is_empty() {
        return "The bot can’t start now.".into();
    }
    // A sentence's first word, not a name such as "GitHub".
    let first = why.split([' ', ',', '.', ':', ';']).next().unwrap_or("");
    let mut letters = first.chars();
    let plain = letters.next().is_some_and(|c| c.is_ascii_uppercase())
        && letters.all(|c| c.is_ascii_lowercase());
    let why = if plain {
        format!("{}{}", why[..1].to_ascii_lowercase(), &why[1..])
    } else {
        why.into()
    };
    format!("The bot can’t start now: {why}.")
}

/// Its machine went away in the middle of a turn.
fn carries_on(why: Option<&str>) -> String {
    let why = bare(why.unwrap_or(""));
    if why.starts_with(CONNECT) {
        return format!("{why}. The bot carries on once one is connected.");
    }
    let why = if why.is_empty() { "No machine is online" } else { why };
    format!("{why}. The bot carries on when a machine is back.")
}

impl Facts<'_> {
    fn quiet_end(&self) -> bool {
        let ended = self.turn.and_then(|t| t.ended);
        !self.working && self.asked.is_some_and(|asked| ended.is_some_and(|e| e >= asked))
    }

    fn over(&self) -> bool {
        let over = self.turn.and_then(|t| t.over);
        !self.working && self.asked.is_some_and(|asked| over.is_some_and(|o| o >= asked))
    }

    fn asks_again(&self) -> bool {
        self.quiet_end() && !self.over() && self.gives_up().is_some_and(|at| self.now < at)
    }

    /// When a turn that ended without a word is no longer waited on.
    fn gives_up(&self) -> Option<i64> {
        let ended = self.turn.and_then(|t| t.ended)?;
        Some(ended + if self.failed { RECOVERS } else { AGAIN })
    }

    /// My newest message still waits for an answer.
    pub fn waits(&self) -> bool {
        self.waiting && !self.over() && (!self.quiet_end() || self.asks_again())
    }

    /// The wait in the answer's place. The bot's own turns, which mostly end without a word, show nothing.
    pub fn wait(&self) -> Option<Wait> {
        if let Some(why) = self.payer.filter(|_| self.waiting) {
            return Some(Wait::Held(why.into()));
        }
        if !self.waits() {
            let order = self.turn.and_then(|t| t.order.as_ref());
            return order.filter(|_| !self.working).map(|why| Wait::Held(why.clone()));
        }
        if self.working {
            match self.step {
                Some(Step::Failed { why, retry: None, .. }) => return Some(Wait::Held(blocked(why))),
                Some(Step::Failed { why, retry, free }) => {
                    return Some(Wait::Failed {
                        why: why.clone(),
                        retry: *retry,
                        free: *free,
                    });
                }
                // Counted from my message at the earliest: that is the wait I see.
                Some(Step::Starting(step, since)) => {
                    let since = since.map(|s| s.max(self.asked.unwrap_or(s)));
                    return Some(Wait::Waking(step.clone(), since));
                }
                _ => {}
            }
        }
        let machine = self.machine.map(|m| format!("Waiting for {m} to come back online."));
        if let Some(why) = machine.or_else(|| self.held.and_then(held))
            && !(self.working && why.starts_with(CONNECT))
        {
            return Some(Wait::Held(why));
        }
        let asleep = self.turn.is_some_and(|t| t.asleep);
        let why = self.turn.and_then(|t| t.blocked.as_deref());
        if self.offline && !asleep {
            return Some(Wait::Held(match why {
                _ if self.working => carries_on(why),
                Some(why) => blocked(why),
                None => "No machine is online.".into(),
            }));
        }
        if self.working {
            return Some(match self.step {
                Some(Step::Writing(words)) => Wait::Writing(*words),
                Some(Step::Retrying(why, since, at)) => {
                    Wait::Working(Some((why.clone(), *since, *at)))
                }
                None if self.new => Wait::Waking(None, self.asked),
                None | Some(Step::Thinking) => Wait::Thinking,
                Some(_) => Wait::Working(None),
            });
        }
        if let Some(why) = why {
            return Some(Wait::Held(blocked(why)));
        }
        if self.asks_again() {
            return Some(Wait::Thinking);
        }
        let stale = self.asked.is_some_and(|asked| self.now >= asked + STALE);
        if !stale {
            return Some(if asleep { Wait::Waking(None, self.asked) } else { Wait::Received });
        }
        // A hub that doesn't say when turns end leaves it open whether one has.
        let said = self.turn.is_some_and(|t| t.said);
        said.then_some(Wait::Unstarted)
    }

    /// When time alone changes the wait or its words.
    pub fn due(&self, wait: Option<&Wait>) -> Option<i64> {
        let next = |since: i64| self.now + SECOND - (self.now - since).rem_euclid(SECOND);
        let of_words = match wait {
            Some(Wait::Waking(_, Some(since))) => Some((since + SLOW).max(next(*since))),
            Some(Wait::Failed { retry, free, .. }) => free.or(*retry).map(|at| if at - self.now > MOMENT { at - MOMENT } else { at }),
            Some(Wait::Working(Some((_, since, _)))) if self.now < since + RETRY_SAID => {
                Some(since + RETRY_SAID)
            }
            Some(Wait::Working(Some((_, _, Some(at))))) => Some(*at),
            _ => None,
        };
        let ended = self.gives_up().filter(|_| self.asks_again());
        let asked = self.asked.filter(|_| self.waiting && !self.working);
        let all = [of_words, ended, asked.map(|a| a + STALE)];
        all.into_iter().flatten().filter(|at| *at > self.now).min()
    }

    /// Whether the hub's short word stands now. `mine`: when the newest message came, `theirs`: the newest answer.
    pub fn notes(&self, n: &Notice, theirs: Option<i64>) -> bool {
        // Nothing said since ends a stop: the hub takes it back when it is over.
        if n.stop.is_some() {
            return !self.working;
        }
        let sending = self.waiting && self.asked.is_none();
        let later = |at: Option<i64>| at.is_some_and(|at| at > n.at);
        !(sending || later(self.asked) || later(theirs) || sticks(n) && self.working)
    }
}

/// A word on trouble stays until I write again or the bot works again.
pub(super) fn sticks(n: &Notice) -> bool {
    n.ends && n.tone != Tone::Quiet
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Act {
    Again,
    Restart,
    Models,
    /// Settings, to end what stops the bot.
    Stop,
}

/// The words beside the bot.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Line {
    pub words: String,
    /// What they are called: words of another name take their place.
    pub name: String,
    pub count: Option<String>,
    pub act: Option<Act>,
    /// It is at it: a light passes through the words.
    pub lit: bool,
    /// A reason: read whole, not cut.
    pub whole: bool,
    pub tone: Tone,
}

/// "34s", "1m 05s".
fn waited(ms: i64) -> String {
    let s = (ms / SECOND).max(0);
    if s < 60 { format!("{s}s") } else { format!("{}m {:02}s", s / 60, s % 60) }
}

fn grouped(n: u32) -> String {
    if n < 1000 { n.to_string() } else { format!("{},{:03}", n / 1000, n % 1000) }
}

/// The line now. `doing`: the step in plain words, as it is held on show.
pub(super) fn line(wait: &Wait, doing: Option<&str>, now: i64, h24: bool) -> Line {
    let lit = |words: String| Line {
        name: words.clone(),
        words,
        lit: true,
        ..Line::default()
    };
    let whole = |words: String, act: Option<Act>| Line {
        name: words.clone(),
        words,
        act,
        whole: true,
        ..Line::default()
    };
    match wait {
        Wait::Waking(_, Some(since)) if now - since >= SLOW => Line {
            count: Some(waited(now - since)),
            ..lit("Still starting".into())
        },
        Wait::Waking(step, _) => lit(match step.as_deref() {
            Some("files") => "Getting its files".into(),
            Some("session" | "message") => "Getting ready".into(),
            _ => "Starting…".into(),
        }),
        Wait::Failed { why, retry, free } => {
            let why = bare(why);
            let mut letters = why.chars();
            let first = letters.next().map(|c| {
                if why.starts_with("fleetd") { c.to_string() } else { c.to_uppercase().to_string() }
            });
            let first = first.unwrap_or_default();
            let why = if why.is_empty() { String::new() } else { format!(" {first}{}.", letters.as_str()) };
            // In line for a computer, nothing failed. The time is the earliest: others in line go first.
            if let Some(at) = *free {
                let from = match at > now {
                    true => format!(", at {} at the earliest", words::clock(at, h24)),
                    false => String::new(),
                };
                let words = format!("Waiting for a computer.{why} It starts by itself once one is free{from}.");
                return whole(words, Some(Act::Again));
            }
            let again = retry.map_or(String::new(), |at| match at - now > MOMENT {
                true => format!(" It tries again by itself at {}.", words::clock(at, h24)),
                false => " It tries again by itself in a moment.".into(),
            });
            whole(format!("Couldn’t start.{why}{again}"), Some(Act::Again))
        }
        Wait::Held(why) if why.starts_with(CONNECT) => {
            let own = *why == format!("{CONNECT}.");
            let more = if own { " Your message will send automatically." } else { "" };
            whole(format!("{why}{more}"), Some(Act::Models))
        }
        Wait::Held(why) => {
            let limit = [": at its limit until ", ": at their limit until ", ": all are at their usage limit."];
            let limit = why.starts_with("Waiting for ") && limit.iter().any(|l| why.contains(l));
            whole(why.clone(), limit.then_some(Act::Models))
        }
        Wait::Unstarted => whole(
            "No word from the bot on this. If it’s stuck, restart it and send your message again.".into(),
            Some(Act::Restart),
        ),
        Wait::Working(Some((why, since, at))) if now - since >= RETRY_SAID => {
            let said = match why.as_str() {
                "pool_exhausted" => return lit("Paused until an account is available".into()),
                "overloaded" => "Claude is overloaded",
                "429" | "rate_limit" => "Rate limit reached",
                "usage_limit" => "Usage limit reached",
                _ => "Claude isn’t answering",
            };
            lit(match at.filter(|at| *at > now) {
                Some(at) => format!("{said}, retrying at {}", words::clock(at, h24)),
                None => format!("{said}, retrying…"),
            })
        }
        // The count changes in place.
        Wait::Writing(words) => Line {
            name: "Writing".into(),
            ..lit(match words {
                0 => "Writing".into(),
                1 => "Writing… 1 word".into(),
                n => format!("Writing… {} words", grouped(*n)),
            })
        },
        Wait::Working(_) => lit(doing.unwrap_or("Working").into()),
        Wait::Received | Wait::Thinking => lit(doing.unwrap_or("Thinking").into()),
    }
}

/// How the bot looks: asleep until it has `stirred`.
pub(super) fn mood(wait: &Wait, stirred: bool) -> Mood {
    match wait {
        Wait::Waking(..) if !stirred => Mood::Asleep,
        Wait::Waking(Some(step), _) if matches!(&**step, "files" | "session" | "message") => {
            Mood::Idle
        }
        Wait::Waking(..) => Mood::Waking,
        Wait::Failed { free: None, .. } => Mood::Error,
        // In line for a computer.
        Wait::Failed { .. } => Mood::Idle,
        Wait::Held(_) | Wait::Unstarted => Mood::Idle,
        Wait::Received | Wait::Thinking => Mood::Thinking,
        Wait::Working(_) | Wait::Writing(_) => Mood::Working,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ASKED: i64 = 1_000_000;

    fn asked(turn: &Turn) -> Facts<'_> {
        Facts {
            turn: Some(turn),
            waiting: true,
            asked: Some(ASKED),
            now: ASKED + 5 * SECOND,
            ..Facts::default()
        }
    }

    fn says(f: &Facts<'_>) -> Option<String> {
        f.wait().map(|w| {
            let l = line(&w, None, f.now, true);
            l.count.map_or(l.words.clone(), |c| format!("{} {c}", l.words))
        })
    }

    #[test]
    fn a_turn_that_said_nothing_is_waited_on_a_little_longer() {
        let ended = Turn {
            ended: Some(ASKED + 4 * SECOND),
            ..Turn::default()
        };
        let mut f = asked(&ended);
        assert_eq!(f.wait(), Some(Wait::Thinking));
        assert_eq!(f.due(f.wait().as_ref()), Some(ASKED + 19 * SECOND), "looks again when the hub gives up");
        f.now = ASKED + 19 * SECOND;
        assert_eq!((f.wait(), f.waits()), (None, false));

        // A stop or a failure ends it at once.
        let over = Turn {
            over: Some(ASKED + 4 * SECOND),
            ..ended.clone()
        };
        assert_eq!(asked(&over).wait(), None);
    }

    #[test]
    fn a_turn_that_failed_is_waited_on_until_another_model_has_it() {
        let ended = Turn {
            ended: Some(ASKED + 4 * SECOND),
            ..Turn::default()
        };
        let mut f = Facts {
            failed: true,
            now: ASKED + 40 * SECOND,
            ..asked(&ended)
        };
        assert_eq!(f.wait(), Some(Wait::Thinking));
        assert_eq!(f.due(f.wait().as_ref()), Some(ASKED + 64 * SECOND));
        f.now = ASKED + 64 * SECOND;
        assert_eq!((f.wait(), f.waits()), (None, false), "nobody took it up");
    }

    #[test]
    fn a_new_bot_starts_until_its_feed_says_more() {
        let turn = Turn::default();
        let f = Facts {
            working: true,
            new: true,
            ..asked(&turn)
        };
        assert_eq!(says(&f).as_deref(), Some("Starting…"));
        let thinks = Facts {
            step: Some(&Step::Thinking),
            ..f
        };
        assert_eq!(says(&thinks).as_deref(), Some("Thinking"));
    }

    #[test]
    fn long_without_a_word_offers_a_restart_only_where_the_hub_says_when_turns_end() {
        let turn = |said| Turn {
            said,
            ..Turn::default()
        };
        let late = |t: &Turn| {
            Facts {
                now: ASKED + STALE,
                ..asked(t)
            }
            .wait()
        };
        assert_eq!(late(&turn(true)), Some(Wait::Unstarted));
        assert_eq!(late(&turn(false)), None);
    }

    #[test]
    fn a_start_says_how_long_it_takes_from_my_message_on() {
        let turn = Turn::default();
        let step = Step::Starting(Some("files".into()), Some(ASKED - 60 * SECOND));
        let mut f = Facts {
            working: true,
            step: Some(&step),
            ..asked(&turn)
        };
        assert_eq!(says(&f).as_deref(), Some("Getting its files"));
        assert_eq!(f.due(f.wait().as_ref()), Some(ASKED + SLOW));
        f.now = ASKED + 65 * SECOND;
        assert_eq!(says(&f).as_deref(), Some("Still starting 1m 05s"));
        assert_eq!(f.due(f.wait().as_ref()), Some(f.now + SECOND), "then each second");
    }

    #[test]
    fn a_failed_start_says_when_it_is_tried_again_or_why_it_cannot() {
        let turn = Turn::default();
        let failed = |retry| Step::Failed {
            why: "no computer was free.".into(),
            retry,
            free: None,
        };
        let step = failed(Some(ASKED + 9 * SECOND));
        let f = Facts {
            working: true,
            step: Some(&step),
            ..asked(&turn)
        };
        let l = line(&f.wait().expect("a wait"), None, f.now, true);
        assert_eq!(l.words, "Couldn’t start. No computer was free. It tries again by itself in a moment.");
        assert_eq!(l.act, Some(Act::Again));
        let step = failed(None);
        let f = Facts {
            step: Some(&step),
            ..f
        };
        assert_eq!(says(&f).as_deref(), Some("The bot can’t start now: no computer was free."));
    }

    #[test]
    fn what_holds_the_message_back_is_said_in_the_hubs_words() {
        let turn = Turn {
            blocked: Some("Connect a model to start. More here.".into()),
            ..Turn::default()
        };
        let f = asked(&turn);
        let l = line(&f.wait().expect("a wait"), None, f.now, true);
        assert_eq!(l.words, "Connect a model to start. Your message will send automatically.");
        assert_eq!(l.act, Some(Act::Models));

        let turn = Turn::default();
        let f = Facts {
            machine: Some("devbox"),
            ..asked(&turn)
        };
        assert_eq!(says(&f).as_deref(), Some("Waiting for devbox to come back online."));
        let f = Facts {
            offline: true,
            working: true,
            ..asked(&turn)
        };
        let carries = "No machine is online. The bot carries on when a machine is back.";
        assert_eq!(says(&f).as_deref(), Some(carries));
    }

    #[test]
    fn the_live_feed_is_told_in_plain_words_and_on_this_clock() {
        use link::{json::Json, wire::Wire};
        let step = |activity: &str| {
            let raw = format!(r#"{{"activity":{activity},"since":"1970-01-01T00:00:20.000Z"}}"#);
            Step::of(&Now::wire(Json::parse_str(&raw).unwrap()).unwrap(), 5 * SECOND)
        };
        assert_eq!(step(r#"{"kind":"edit","path":"src/index.html"}"#), Step::Doing("Editing index.html".into()));
        assert_eq!(step(r#"{"kind":"planning"}"#), Step::Thinking);
        assert_eq!(step(r#"{"kind":"not known yet"}"#), Step::Working);
        let failed = r#"{"kind":"starting","failed":{"reason":"No room","retryAt":"1970-01-01T00:00:30.000Z"}}"#;
        let (why, retry, free) = ("No room".into(), Some(25 * SECOND), None);
        assert_eq!(step(failed), Step::Failed { why, retry, free });
        let busy = r#"{"kind":"retrying","reason":"overloaded"}"#;
        assert_eq!(step(busy), Step::Retrying("overloaded".into(), 15 * SECOND, None));
    }
}
