//! A person's first minutes with a bot: its start and what holds it up are said, in its chat and in the list, and one that
//! needs the person stands out.

use link::calls;
use link::calls::agents::{Agent, AgentsIn, Heard};
use link::json::Json;
use link::model::{Author, Bot, BotId, Conn, Event, Message, Notice, Stop, Tone, Turn};
use link::wire::Wire;
use rune::{Env, Runtime};
use ui::State;

const ASKED: i64 = 1_792_411_200_000;
const SECOND: i64 = 1000;

fn id() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

/// The bot's own lane, at `status` and, when its feed says so, at `activity`.
fn lead(status: &str, activity: Option<&str>) -> Agent {
    let raw = format!(
        r#"{{"agents":[{{"laneId":"lead:devbox/shop","title":"Shop","role":"lead","status":"{status}",
        "projectRef":{{"machineId":"devbox","projectId":"shop"}},"projectTitle":"Shop"}}]}}"#
    );
    let mut agent = AgentsIn::wire(Json::parse_str(&raw).expect("JSON"))
        .expect("a lane")
        .agents
        .remove(0);
    let now = activity
        .map(|a| format!(r#","activity":{{"activity":{a},"since":"2026-10-19T12:00:00.000Z"}}"#));
    let live = format!(
        r#"{{"laneId":"lead:devbox/shop","status":"{status}"{}}}"#,
        now.unwrap_or_default()
    );
    agent.lane.live = Wire::wire(Json::parse_str(&live).expect("JSON"));
    assert!(agent.lane.live.is_some());
    agent
}

struct Window {
    rt: Runtime<State>,
    /// The window's own clock, in seconds.
    at: f64,
}

impl Window {
    fn new(working: bool, turn: Turn, more: Bot) -> Window {
        let mut s = State::default();
        s.shell.now = Some(ASKED);
        s.apply(Event::Conn(Conn::Live {
            hub: "1".into(),
            protocol: link::PROTOCOL,
        }));
        let rt = Runtime::new(s, ui::view, (1200.0, 700.0), Env::new(false, 1.0));
        let mut w = Window { rt, at: 0.0 };
        w.is(working, turn, more);
        w.hear(Event::Opened(id()));
        let mine = Message {
            id: "m1".into(),
            seq: 1,
            at: ASKED,
            mine: true,
            author: Author::Human,
            text: "What is two plus two?".into(),
            ..Message::default()
        };
        w.hear(Event::Page {
            bot: id(),
            messages: vec![mine],
            more: false,
        });
        w
    }

    fn hear(&mut self, event: Event) {
        self.rt.update(|s, tx| s.hear(event, tx));
    }

    fn is(&mut self, working: bool, turn: Turn, more: Bot) {
        self.hear(Event::Turns(vec![(id(), turn)]));
        self.hear(Event::Bots(vec![Bot {
            id: id(),
            title: "Shop".into(),
            working,
            preview: if working {
                link::row::WORKING.into()
            } else {
                more.preview.clone()
            },
            ..more
        }]));
    }

    fn lead(&mut self, status: &str, activity: Option<&str>) {
        let heard = Heard::Agents {
            of: None,
            rows: vec![lead(status, activity)],
            old: false,
            ahead: 0,
        };
        self.hear(Event::Heard(calls::Heard::Agents(heard)));
    }

    /// On the hub's clock, `after` seconds from my message.
    fn pass(&mut self, after: i64) {
        self.rt.state.shell.now = Some(ASKED + after * SECOND);
        for step in std::iter::once((after as f64 - self.at).max(0.1)).chain([0.1; 25]) {
            self.at += step;
            let at = self.at;
            self.rt.update_if(|s, tx| ui::poll(s, at, tx));
            self.rt.frame(step);
        }
    }

    /// Whether the row of the bot in the list says it, and whether its chat does.
    fn says(&self, words: &str) -> (bool, bool) {
        let all = self.rt.elements();
        let mut all = all
            .iter()
            .filter(|e| !e.exiting && e.text.as_deref().is_some_and(|t| t.contains(words)));
        let (row, rest): (Vec<_>, Vec<_>) = all.by_ref().partition(|e| e.rect[0] < 250.0);
        (!row.is_empty(), !rest.is_empty())
    }
}

/// As the hub told it of a new bot whose model had no room: its feed is silent between the steps of its start, the first
/// turn ends without a word, and another model takes it up half a minute later.
#[test]
fn a_new_bot_says_what_it_does_until_it_answers() {
    let new = Turn {
        said: true,
        ended: Some(0),
        began: Some(ASKED),
        ..Turn::default()
    };
    let mut w = Window::new(true, new.clone(), Bot::default());
    let step = |name: &str| {
        format!(r#"{{"kind":"starting","step":"{name}","startedAt":"2026-10-19T12:00:01.000Z"}}"#)
    };
    w.lead("working", None);
    w.pass(3);
    assert_eq!(w.says("Starting…"), (true, true));
    w.lead("working", Some(&step("box")));
    w.pass(5);
    w.lead("working", None);
    w.pass(8);
    assert_eq!(
        w.says("Starting…"),
        (true, true),
        "its computer still starts"
    );
    w.lead("working", Some(&step("files")));
    w.pass(16);
    assert!(w.says("Starting…").0 && w.says("Getting its files").1);
    w.lead("working", Some(&step("session")));
    w.pass(20);
    assert!(w.says("Starting…").0 && w.says("Getting ready").1);
    // Between its last step and its first thought it doesn't start anew.
    w.lead("working", None);
    w.pass(29);
    assert_eq!(w.says("Starting…"), (false, false));
    assert!(w.says("Working…").0 && w.says("Thinking").1);

    let ended = Turn {
        ended: Some(ASKED + 33 * SECOND),
        ..new
    };
    w.lead("stalled", None);
    w.is(false, ended.clone(), Bot::default());
    w.pass(34);
    assert!(w.says("Thinking").1);
    w.pass(60);
    assert!(w.says("Thinking").1, "it isn’t left with a tick");
    w.pass(95);
    assert!(!w.says("Thinking").1, "nor waited on for ever");
}

/// Nothing but the clock moves here: the words follow it.
#[test]
fn a_start_that_failed_says_when_it_is_about_to_go_again() {
    let failed = |more: &str| {
        format!(
            r#"{{"kind":"starting","startedAt":"2026-10-19T12:00:01.000Z","failed":{{"reason":"The host is full",{more}}}}}"#
        )
    };
    let start = |more: &str| {
        let mut w = Window::new(true, Turn::default(), Bot::default());
        w.lead("working", Some(&failed(more)));
        w.pass(5);
        w
    };
    let mut w = start(r#""retryAt":"2026-10-19T12:10:00.000Z""#);
    assert!(w.says("It tries again by itself at").1);
    w.pass(545);
    assert!(w.says("It tries again by itself in a moment.").1);

    let line = r#""retryAt":"2026-10-19T12:20:00.000Z","freeAt":"2026-10-19T12:10:00.000Z""#;
    let mut w = start(line);
    assert!(w.says("at the earliest").1);
    w.pass(545);
    w.pass(605);
    assert!(w.says("once one is free.").1);
}

#[test]
fn a_change_to_merge_waits_on_the_person() {
    let merge = Bot {
        merges: 1,
        unread: 1,
        preview: "A change to merge".into(),
        ..Bot::default()
    };
    let w = Window::new(false, Turn::default(), merge);
    assert_eq!(
        ui::shell::order::dot(&w.rt.state.bots[0]),
        ui::shell::order::Dot::You
    );
}

#[test]
fn a_bot_its_account_stops_says_so_in_its_chat_and_beside_it() {
    let notice = |person: Option<&str>| Notice {
        label: "Claude signed the account out.".into(),
        tone: Tone::Warning,
        ends: true,
        at: ASKED + SECOND,
        stop: Some(Stop {
            line: "Sign in again".into(),
            person: person.map(Into::into),
        }),
        ..Notice::default()
    };
    let turn = |person| Turn {
        said: true,
        ended: Some(ASKED + SECOND),
        over: Some(ASKED + SECOND),
        notice: Some(notice(person)),
        ..Turn::default()
    };
    let stopped = Bot {
        stopped: true,
        ..Bot::default()
    };
    let mut w = Window::new(false, turn(Some("")), stopped.clone());
    w.lead("idle", None);
    w.pass(5);
    assert!(w.says("Claude signed the account out.").1);
    assert!(
        w.says("Open AI & models").1,
        "whose account it is can end it"
    );
    w.is(false, turn(Some("somebody else")), stopped);
    w.pass(8);
    assert!(w.says("Claude signed the account out.").1);
    assert!(!w.says("Open AI & models").1);
}

/// A long word on what holds the bot up stays in the chat's column, while the bot works on and once it stopped.
#[test]
fn a_long_word_on_trouble_ends_where_the_chat_does() {
    let label =
        "Fable 5.2 ran out of capacity. The agent switched to Gemini 4 Neon at medium effort.";
    for working in [true, false] {
        let turn = |notice| Turn {
            said: true,
            began: Some(ASKED),
            ended: (!working).then_some(ASKED + SECOND),
            over: (!working).then_some(ASKED + SECOND),
            notice,
            ..Turn::default()
        };
        let mut w = Window::new(working, turn(None), Bot::default());
        w.pass(6);
        let notice = Notice {
            label: label.into(),
            tone: Tone::Warning,
            ends: !working,
            at: ASKED + 6 * SECOND,
            ..Notice::default()
        };
        w.is(working, turn(Some(notice)), Bot::default());
        w.pass(8);
        let mine = w.rt.presented("say.m1.0").expect("my message").0;
        let all = w.rt.elements();
        let word = all.iter().find(|e| e.text.as_deref() == Some(label));
        let word = word.expect("the word").rect;
        assert!(
            word[0] + word[2] <= mine[0] + mine[2] + 0.5,
            "{working}: {word:?} {mine:?}"
        );
    }
}
