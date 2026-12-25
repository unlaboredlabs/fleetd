//! The cards under a hand: one answer for two clicks, none for a card answered elsewhere, and what is typed goes.

use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;

use link::PROTOCOL;
use link::calls::approvals::{Act, By, Heard, Item, Now, Request, State as Stands};
use link::json::Json;
use link::model::{Bot, BotId, Command, Conn, Event, Machine, Message};
use link::shapes::ImportCard;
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
        .children(crate::screens::chat::viewer::layer(s, cx))
}

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
}

fn window(items: &[&str]) -> Window {
    show(items.iter().map(|item| read(item)).collect())
}

fn show(items: Vec<Item>) -> Window {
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
    let messages = (items.into_iter().enumerate())
        .map(|(i, item)| Message {
            id: format!("m{i}"),
            seq: i as u64 + 1,
            card: Some(Box::new(item)),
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
    let mut w = Window { rt, sent };
    w.ticks(3);
    w
}

fn read(item: &str) -> Item {
    Item::wire(Json::parse(item.as_bytes()).unwrap()).unwrap()
}

impl Window {
    fn ticks(&mut self, n: usize) {
        for _ in 0..n {
            self.rt.frame(0.016);
        }
    }

    /// Until what moves has come to rest.
    fn frames(&mut self) {
        self.ticks(40);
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
        why: None,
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

const IMPORT: &str = r#"{"proposalId":"VP1","state":"open","scope":"hub","why":"For the samples","items":[{"ref":"op://Shop/Linen","kind":"login","title":"Linen","site":"linen.example"},{"ref":"op://Shop/Card","kind":"card","title":"Card"}]}"#;

fn importing() -> Window {
    let card = ImportCard::wire(Json::parse(IMPORT.as_bytes()).unwrap()).unwrap();
    show(vec![Item::import(&card).unwrap()])
}

/// Which items an import sent.
fn brought(acts: &[Act]) -> Vec<&str> {
    let [Act::Import { items, .. }] = acts else {
        panic!("{acts:?}")
    };
    items.iter().map(|(_, title)| &**title).collect()
}

#[test]
fn an_import_goes_once_with_what_is_ticked() {
    let mut w = importing();
    w.click("card:VP1:item:0");
    w.frames();
    w.click("card:VP1:import");
    w.click("card:VP1:import");
    w.click("card:VP1:dismiss");
    assert_eq!(brought(&w.acts()), ["Card"]);
    // While it is on its way no tick changes.
    w.click("card:VP1:item:1");
    w.frames();
    assert_eq!(w.rt.state.cards.own["VP1"].unticked.len(), 1);
    w.hears(Heard::Failed {
        request: "VP1".into(),
        code: "timeout".into(),
        why: Some("1Password didn’t answer.".into()),
    });
    let shown = format!("{:?}", w.rt.elements());
    assert!(shown.contains("1Password didn’t answer."));
    w.click("card:VP1:item:0");
    w.frames();
    w.click("card:VP1:import");
    assert_eq!(brought(&w.acts()), ["Linen", "Card"]);
}

#[test]
fn an_import_with_nothing_ticked_brings_nothing() {
    let mut w = importing();
    w.click("card:VP1:item:0");
    w.click("card:VP1:item:1");
    w.frames();
    w.click("card:VP1:import");
    assert!(w.acts().is_empty());
    w.click("card:VP1:dismiss");
    assert!(matches!(&w.acts()[..], [Act::Dismiss { request }] if request == "VP1"));
}

#[test]
fn an_import_answered_elsewhere_ends_here() {
    let mut w = importing();
    let brings = |n: u64, missed: Option<&str>| Now {
        imported: Some(n),
        missed: missed.map(str::to_owned),
        ..Now::is(Stands::Stored)
    };
    w.click("card:VP1:import");
    assert_eq!(w.acts().len(), 1);
    // Its message tells it first; the answer to the click knows what was missed.
    w.hears(Heard::Ended {
        request: "VP1".into(),
        now: brings(1, None),
    });
    assert!(w.there("card:VP1") && !w.there("card:VP1:import"));
    w.hears(Heard::Took {
        request: "VP1".into(),
        after: 0,
        now: brings(1, Some("Card: It has no number.")),
    });
    let shown = format!("{:?}", w.rt.elements());
    assert!(shown.contains("Imported 1 item into the vault. Card: It has no number."));
}

const CLICK: &str = r#"{"kind":"command_approval","requestId":"Q9","machineId":"devbox","state":"open","permission":{"threadId":"t","requestId":"p9","toolName":"browser_click","summary":"Click","screenshot":"F1","preview":{"action":"confirm","server":"browser","tool":"confirm_step","title":"Click “Pay”","input":"{\"site\":\"shop.example\",\"button\":\"Pay\",\"does\":\"Pays\"}"}}}"#;

#[test]
fn a_pages_picture_opens_large_and_alone() {
    let mut w = window(&[CLICK]);
    assert!(w.there("card:Q9:shot"));
    w.click("card:Q9:shot");
    assert!(!w.there("viewer"));
    w.rt.state.apply(Event::Image {
        attachment: "F1".into(),
        bytes: include_bytes!("../../../tests/page.jpg").to_vec(),
    });
    w.rt.state.screens.chat.pictures.wait();
    w.rt.invalidate();
    w.frames();
    // Its shape at the card's height.
    let [_, _, wide, high] = w.rt.presented("card:Q9:shot").unwrap().0;
    assert_eq!((wide, high), (224.0, 140.0));
    w.click("card:Q9:shot");
    w.frames();
    assert!(w.there("viewer.stage"));
    assert!(w.acts().is_empty());
}

const BOT: &str = r#"{"kind":"command_approval","requestId":"Q7","machineId":"devbox","state":"approved","by":"human:Ada","permission":{"threadId":"t","requestId":"p7","toolName":"mcp__fleetd__project_propose","summary":"Proposes a new bot","preview":{"server":"fleetd","tool":"project_propose","action":"write","title":"Create the bot “Docs”","input":"{\"machineId\":\"devbox\",\"path\":\"/srv/docs\",\"projectId\":\"6b1f0c2e-4d7a-4e19-9c3b-000000000001\",\"repo\":\"acme/docs\",\"title\":\"Docs\"}"}}}"#;

/// The bar as it is drawn: how strong it is, and how much of it is full.
fn bar(w: &Window) -> (f32, f32) {
    let ([_, _, all, _], shows) = w.rt.presented("card:Q7:bar").expect("a bar");
    let ([_, _, full, _], _) = w.rt.presented("card:Q7:made").expect("how far it is");
    (shows, full / all)
}

fn cloned(w: &mut Window, percent: f64) {
    w.rt.state.apply(Event::Clone {
        add_id: "6b1f0c2e-4d7a-4e19-9c3b-000000000001".into(),
        phase: "receiving".into(),
        percent: Some(percent),
    });
    w.rt.invalidate();
}

#[test]
fn a_clones_bar_comes_late_and_glides() {
    let mut w = window(&[BOT]);
    cloned(&mut w, 10.0);
    w.ticks(3);
    assert_eq!(bar(&w).0, 0.0, "a bot made at once shows no bar");
    w.frames();
    let (shows, from) = bar(&w);
    assert_eq!(shows, 1.0);
    cloned(&mut w, 90.0);
    w.ticks(3);
    let between = bar(&w).1;
    w.frames();
    w.frames();
    let to = bar(&w).1;
    assert!(
        from + 0.02 < between && between + 0.02 < to,
        "{from} {between} {to}"
    );
}

#[test]
fn a_clones_bar_stands_still_where_motion_is_reduced() {
    let mut w = window(&[BOT]);
    w.rt.set_system_reduced_motion(true);
    cloned(&mut w, 10.0);
    w.ticks(3);
    let (shows, from) = bar(&w);
    cloned(&mut w, 90.0);
    w.ticks(3);
    let at_once = bar(&w).1;
    w.frames();
    w.frames();
    assert_eq!(shows, 1.0);
    assert!(from < at_once && at_once == bar(&w).1);
}
