//! The cards under a hand: one answer for two clicks, none for a card answered elsewhere, and what is typed goes.

use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;

use link::PROTOCOL;
use link::calls::approvals::{Act, By, Heard, Item, Now, Request, State as Stands};
use link::json::Json;
use link::model::{Bot, BotId, Command, Conn, Event, Machine, Message};
use link::wire::Wire;
use rune::{Cx, El, Env, Key, KeyEvent, Runtime, ScrollSpec, col};

use crate::State;

const DROP: &str = r#"{"kind":"command_approval","requestId":"Q1","machineId":"devbox","state":"open","permission":{"threadId":"t","requestId":"p1","toolName":"Bash","summary":"Clean up","preview":{"command":"ls"}}}"#;
const KEY: &str = r#"{"kind":"secret_request","requestId":"Q2","machineId":"devbox","state":"open","name":"STRIPE_KEY","sink":"env:devbox:/srv/.env","envName":"STRIPE_KEY","text":"The test key"}"#;
const GONE: &str = r#"{"kind":"command_approval","requestId":"Q1","machineId":"devbox","gated":{"argv":["rm","-r","old"],"class":"irreversible","reason":"Clean up","timeoutSec":600,"cwd":"/srv","secretEnv":[]},"state":"open"}"#;
const MADE_UP: &str = "made-up-value-4711";

fn page(s: &State, cx: &mut Cx<State>) -> El {
    let cards: Vec<El> = (s.messages.iter())
        .filter_map(|m| super::card(s, m, cx))
        .collect();
    let layer = super::layer(s, cx);
    col()
        .w_full()
        .h_full()
        .scroll(ScrollSpec::default())
        .children(cards)
        .children(layer)
}

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
}

fn window(items: &[&str]) -> Window {
    let (link, sent) = channel();
    let mut s = State {
        link: Some(link),
        ..State::default()
    };
    let bot = BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    };
    s.apply(Event::Conn(Conn::Live {
        hub: "http://127.0.0.1:4790".into(),
        protocol: PROTOCOL,
    }));
    s.apply(Event::Machines(vec![Machine {
        id: "devbox".into(),
        name: "devbox".into(),
        box_pub_key: "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=".into(),
        status: "online".into(),
        ..Machine::default()
    }]));
    s.apply(Event::Features(vec!["secret_skip".into()]));
    s.apply(Event::Bots(vec![Bot {
        id: bot.clone(),
        title: "Shop".into(),
        ..Bot::default()
    }]));
    s.apply(Event::Opened(bot.clone()));
    let messages = (items.iter().enumerate())
        .map(|(i, item)| Message {
            id: format!("m{i}"),
            seq: i as u64 + 1,
            card: Some(Box::new(read(item))),
            ..Message::default()
        })
        .collect();
    s.apply(Event::Page {
        bot,
        messages,
        more: false,
    });
    while sent.try_recv().is_ok() {}
    let rt = Runtime::new(s, page, (560.0, 700.0), Env::new(false, 1.0));
    let mut w = Window { rt, sent, at: 0.0 };
    w.frames();
    w
}

fn read(item: &str) -> Item {
    Item::wire(Json::parse(item.as_bytes()).unwrap()).unwrap()
}

impl Window {
    fn frames(&mut self) {
        for _ in 0..3 {
            self.at += 0.016;
            self.rt.frame(self.at);
        }
    }

    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }

    fn click(&mut self, key: &str) {
        let [x, y, w, h] = self
            .rt
            .presented(key)
            .unwrap_or_else(|| panic!("no {key}"))
            .0;
        self.rt.pointer_down(x + w / 2.0, y + h / 2.0);
        self.rt.pointer_up(x + w / 2.0, y + h / 2.0);
    }

    /// Enter, held down.
    fn enter(&mut self) {
        let ev = KeyEvent {
            key: Key::Enter,
            mods: Default::default(),
        };
        self.rt.key(ev.clone());
        self.rt.repeat_key(ev);
    }

    fn hears(&mut self, heard: Heard) {
        self.rt.state.apply(Event::Card(heard));
        self.rt.invalidate();
        self.frames();
    }

    /// What went to the link, once the window took what the hand did.
    fn acts(&mut self) -> Vec<Act> {
        self.frames();
        (self.sent.try_iter())
            .filter_map(|c| match c {
                Command::Card(act) => Some(act),
                _ => None,
            })
            .collect()
    }
}

/// `request` as a read of the hub's list has it.
fn stands(item: &str, state: Stands, by: Option<By>) -> Request {
    let item = read(item);
    Request {
        id: item.request.clone(),
        now: Now {
            state,
            by,
            ..item.posted
        },
        run: None,
    }
}

#[test]
fn a_double_click_answers_once() {
    let mut w = window(&[DROP]);
    w.click("card:Q1:yes");
    w.click("card:Q1:yes");
    w.frames();
    let acts = w.acts();
    assert!(
        matches!(&acts[..], [Act::Answer { request, yes: true, .. }] if request == "Q1"),
        "{acts:?}"
    );
    // The hub took it: the buttons are gone for good.
    w.hears(Heard::Took {
        request: "Q1".into(),
        after: 1,
        now: stands(DROP, Stands::Approved, None).now,
    });
    assert!(!w.there("card:Q1:yes") && w.there("card:Q1"));
    assert!(w.acts().is_empty());
}

#[test]
fn an_answer_given_elsewhere_shows_here() {
    let mut w = window(&[DROP, KEY]);
    w.click("card:Q2:secret");
    w.frames();
    w.rt.paste(MADE_UP);
    w.frames();
    assert_eq!(w.rt.state.cards.own["Q2"].secret.text, MADE_UP);
    w.hears(Heard::Requests {
        read: 2,
        all: vec![
            stands(DROP, Stands::Denied, None),
            stands(KEY, Stands::Stored, None),
        ],
    });
    // Both stay where they were, with no answer left to give, and what was typed is gone.
    assert!(w.there("card:Q1") && !w.there("card:Q1:yes") && !w.there("card:Q1:no"));
    assert!(w.there("card:Q2") && !w.there("card:Q2:secret"));
    assert_eq!(w.rt.state.cards.own["Q2"].secret.text, "");
    assert!(w.acts().is_empty());
    // An older read that comes late changes nothing.
    w.hears(Heard::Requests {
        read: 1,
        all: vec![stands(DROP, Stands::Open, None)],
    });
    assert!(!w.there("card:Q1:yes"));
}

#[test]
fn a_failed_answer_can_be_given_again() {
    let mut w = window(&[DROP]);
    w.click("card:Q1:no");
    assert_eq!(w.acts().len(), 1);
    w.frames();
    w.hears(Heard::Failed {
        request: "Q1".into(),
        code: "timeout".into(),
    });
    // Enter on the card tries the same answer again, once however long it is held.
    w.enter();
    let acts = w.acts();
    assert!(
        matches!(&acts[..], [Act::Answer { yes: false, .. }]),
        "{acts:?}"
    );
}

#[test]
fn a_yes_that_cant_be_taken_back_takes_two_apart() {
    let mut w = window(&[GONE]);
    w.click("card:Q1:yes");
    w.frames();
    // The double click's second lands on "Yes".
    w.click("card:Q1:sure");
    assert!(w.acts().is_empty());
    std::thread::sleep(Duration::from_millis(420));
    w.click("card:Q1:sure");
    w.click("card:Q1:sure");
    assert_eq!(w.acts().len(), 1);
}

#[test]
fn a_secret_goes_once_and_is_never_in_words() {
    let mut w = window(&[KEY]);
    w.click("card:Q2:secret");
    w.frames();
    w.rt.paste(MADE_UP);
    w.frames();
    // Not to who asks the window what it shows, either.
    let shown = format!("{:?}", w.rt.elements());
    assert!(!shown.contains("4711"));
    w.enter();
    let acts = w.acts();
    assert!(
        matches!(&acts[..], [Act::Give { request, .. }] if request == "Q2"),
        "{acts:?}"
    );
    assert!(!format!("{acts:?}").contains("4711"));
}

#[test]
fn nothing_goes_while_the_workspace_is_away() {
    let mut w = window(&[DROP]);
    w.rt.state.apply(Event::Conn(Conn::Connecting {
        hub: String::new(),
        attempt: 1,
    }));
    w.frames();
    w.click("card:Q1:yes");
    assert!(w.acts().is_empty());
}
