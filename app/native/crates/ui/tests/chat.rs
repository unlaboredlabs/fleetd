//! The open chat under a hand: what didn't go goes again or comes back, once, and a file can be saved.

use std::sync::mpsc::{Receiver, channel};

use link::model::{Bot, BotId, Command, Event, File, Message};
use rune::{Env, Runtime};
use ui::State;

fn bot() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

fn window(message: Message) -> (Runtime<State>, Receiver<Command>) {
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
        messages: vec![message],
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
