//! The open chat: what didn't go goes again or comes back, once, a file can be saved, and an answer grows with its words.

use std::sync::mpsc::{Receiver, channel};

use link::calls::approvals::Item;
use link::json::Json;
use link::model::{Bot, BotId, Command, Event, File, Message};
use link::wire::Wire;
use rune::{Env, Runtime};
use ui::State;

fn bot() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

fn window(message: Message) -> (Runtime<State>, Receiver<Command>) {
    chat(vec![message])
}

fn chat(messages: Vec<Message>) -> (Runtime<State>, Receiver<Command>) {
    let (link, sent) = channel();
    let mut s = State {
        link: Some(link),
        ..State::default()
    };
    s.apply(Event::Bots(vec![Bot {
        id: bot(),
        title: "Shop".into(),
        ..Bot::default()
    }]));
    s.apply(Event::Opened(bot()));
    s.apply(Event::Page {
        bot: bot(),
        messages,
        more: false,
    });
    let mut rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
    rt.frame(0.0);
    rt.frame(1.0);
    (rt, sent)
}

fn press(rt: &mut Runtime<State>, key: &str) {
    let [x, y, w, h] = rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    rt.frame(1.1);
}

/// As the outbox tells of it after a restart: the window no longer has the file's bytes.
fn failed() -> Message {
    Message {
        id: "native-1".into(),
        client_id: Some("native-1".into()),
        mine: true,
        text: "here it is".into(),
        files: vec![File {
            name: "notes.txt".into(),
            bytes: 9,
            ..File::default()
        }],
        failed: Some("the workspace said no".into()),
        ..Message::default()
    }
}

#[test]
fn a_failed_message_goes_again_as_itself() {
    let (mut rt, sent) = window(failed());
    press(&mut rt, "again.native-1");
    let again = sent.try_iter().find_map(|c| match c {
        Command::Send {
            client_id, text, ..
        } => Some((client_id, text)),
        _ => None,
    });
    assert_eq!(again, Some(("native-1".into(), "here it is".into())));
    assert_eq!(rt.state.messages.len(), 1);
    assert_eq!(rt.state.messages[0].failed, None);
}

#[test]
fn a_failed_message_taken_back_leaves_the_outbox() {
    let (mut rt, sent) = window(failed());
    press(&mut rt, "edit.native-1");
    let gone = |c| matches!(c, Command::Discard { client_id, .. } if client_id == "native-1");
    assert!(sent.try_iter().any(gone));
    assert!(rt.state.messages.is_empty());
    assert_eq!(
        rt.state.drafts.get(&bot()).map(String::as_str),
        Some("here it is")
    );
}

#[test]
fn a_file_is_saved_where_the_person_says() {
    let (mut rt, sent) = window(Message {
        id: "m1".into(),
        seq: 1,
        text: "The notes".into(),
        files: vec![File {
            attachment: "a1".into(),
            name: "notes.txt".into(),
            bytes: 9,
            ..File::default()
        }],
        ..Message::default()
    });
    press(&mut rt, "save.m1.a1");
    let to = std::path::PathBuf::from("/tmp/notes.txt");
    rt.resolve_file_dialog(Some(to.clone())).unwrap();
    rt.frame(1.2);
    let asked = sent.try_iter().find_map(|c| match c {
        Command::Save { attachment, to, .. } => Some((attachment, to)),
        _ => None,
    });
    assert_eq!(asked, Some(("a1".into(), to)));
}

#[test]
fn show_goes_to_the_card_that_waits() {
    let card = r#"{"kind":"secret_request","requestId":"Q2","machineId":"devbox","state":"open","name":"STRIPE_KEY","sink":"env:devbox:/srv/.env","envName":"STRIPE_KEY","text":"The test key"}"#;
    let mut messages = vec![Message {
        id: "ask".into(),
        seq: 1,
        card: Json::parse(card.as_bytes())
            .and_then(Item::wire)
            .map(Box::new),
        ..Message::default()
    }];
    messages.extend((2..60).map(|seq| Message {
        id: format!("m{seq}"),
        seq,
        text: "On it.".into(),
        ..Message::default()
    }));
    let (mut rt, _sent) = chat(messages);
    let in_sight = |rt: &Runtime<State>| {
        let at = rt.presented("card.ask");
        at.is_some_and(|r| r.0[1] >= 0.0 && r.0[1] + r.0[3] <= 700.0)
    };
    assert!(!in_sight(&rt));
    press(&mut rt, "waiting.show");
    rt.frame(1.2);
    rt.frame(3.0);
    assert!(in_sight(&rt), "{:?}", rt.presented("card.ask"));
}

#[test]
fn an_answer_is_as_tall_as_its_words_while_it_grows() {
    let id = BotId {
        machine: "devbox".into(),
        project: "a".into(),
    };
    let mut s = State::default();
    s.apply(Event::Bots(vec![Bot {
        id: id.clone(),
        ..Bot::default()
    }]));
    s.apply(Event::Opened(id.clone()));
    let words = "Here's the plan for the receipts, step by step. Two agents are already on the first part.\n\n## 1. Dates and totals\n\nThe receipt shows the date and the total on one line, and on a narrow screen the date wraps under the total. The writer is moving them onto two lines, with the total right-aligned so the amounts line up.\n\n- en-GB: 19 Oct 2026\n- de-DE: 19.10.2026\n\n";
    let answer = |text: String, streaming| Event::Message {
        bot: id.clone(),
        message: Box::new(Message {
            id: "m1".into(),
            seq: 1,
            text,
            streaming,
            ..Message::default()
        }),
    };
    // A few letters at a time, as they come.
    let whole: Vec<char> = words.repeat(8).chars().collect();
    let mut pieces = whole.chunks(40).map(String::from_iter);
    let mut rt = Runtime::new(s, ui::view, (900.0, 600.0), Env::new(false, 1.0));
    rt.frame(0.0);
    rt.state
        .apply(answer(pieces.next().unwrap_or_default(), true));
    rt.invalidate();
    rt.frame(0.1);
    for append in pieces {
        rt.state.apply(Event::Delta {
            bot: id.clone(),
            id: "m1".into(),
            append,
        });
        rt.invalidate();
        rt.frame(0.1);
    }
    let tall = |rt: &Runtime<State>| rt.presented("say.m1.0").expect("the bubble").0[3];
    rt.frame(2.0);
    let grown = tall(&rt);
    rt.state.apply(answer(words.repeat(8), false));
    rt.invalidate();
    rt.frame(0.1);
    rt.frame(2.0);
    assert_eq!(grown, tall(&rt));
}
