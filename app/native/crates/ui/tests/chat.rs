//! The open chat: what didn't go goes again or comes back, once, a file can be saved, and an answer rises into its place.

use std::sync::mpsc::{Receiver, channel};

use link::calls;
use link::calls::approvals::Item;
use link::calls::files::{Ask, Heard, Listing, Summary, To, Version};
use link::json::Json;
use link::model::{Author, Bot, BotId, Command, Conn, Event, File, Message};
use link::wire::{Time, Wire};
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::files;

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
        Command::Ask(calls::Ask::Files(Ask::Take {
            file,
            to: To::Save(to),
            ..
        })) => Some((file, to)),
        _ => None,
    });
    assert_eq!(asked, Some(("a1".into(), to)));
}

/// A chat that starts with a card that waits, far above what is on show.
fn waits() -> (Runtime<State>, Receiver<Command>) {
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
    chat(messages)
}

fn in_sight(rt: &Runtime<State>) -> bool {
    let at = rt.presented("card.ask");
    at.is_some_and(|r| r.0[1] >= 0.0 && r.0[1] + r.0[3] <= 700.0)
}

#[test]
fn show_goes_to_the_card_that_waits() {
    let (mut rt, _sent) = waits();
    assert!(!in_sight(&rt));
    press(&mut rt, "waiting.show");
    rt.frame(1.2);
    rt.frame(3.0);
    assert!(in_sight(&rt), "{:?}", rt.presented("card.ask"));
}

/// History names the request; the chat has it on a message with an id of its own.
#[test]
fn a_request_is_found_by_its_own_id_and_a_lost_one_not_looked_for_for_ever() {
    let card = r#"{"kind":"secret_request","requestId":"Q2","machineId":"devbox","state":"open","name":"STRIPE_KEY","sink":"env:devbox:/srv/.env","envName":"STRIPE_KEY","text":"The test key"}"#;
    let one = |seq: u64| Message {
        id: format!("m{seq}"),
        seq,
        text: "On it.".into(),
        ..Message::default()
    };
    let mut messages: Vec<_> = (100..160).map(one).collect();
    messages[1].card = Json::parse(card.as_bytes())
        .and_then(Item::wire)
        .map(Box::new);
    let (mut rt, sent) = chat(messages);
    let open = rt.state.open.clone().unwrap();
    let go = |rt: &mut Runtime<State>, id: &str, now: f64| {
        rt.update(|s, _| s.open_chat(open.clone(), Some(id.into())));
        for i in 0..4 {
            let now = now + f64::from(i) * 0.5;
            rt.update_if(|s, tx| ui::poll(s, now, tx));
            rt.frame(now);
        }
    };
    go(&mut rt, "Q2", 2.0);
    let at = rt.presented("card.m101").expect("the card").0;
    assert!(at[1] >= 0.0 && at[1] + at[3] <= 700.0, "{at:?}");
    let pages = || {
        sent.try_iter()
            .filter(|c| matches!(c, Command::Older { .. }))
            .count()
    };
    pages();
    let mut asked = 0;
    rt.state.more = true;
    go(&mut rt, "Q9", 5.0);
    for i in 0..20_u32 {
        let n = pages();
        asked += n;
        if n == 0 {
            break;
        }
        let older = one(99 - u64::from(i));
        let bot = open.clone();
        rt.update(|s, _| {
            s.apply(Event::Page {
                bot,
                messages: vec![older],
                more: true,
            })
        });
        for j in 0..4 {
            let now = 8.0 + f64::from(i) * 2.0 + f64::from(j) * 0.5;
            rt.update_if(|s, tx| ui::poll(s, now, tx));
            rt.frame(now);
        }
    }
    assert_eq!(asked, 5);
    assert!(rt.state.toast.is_some());
}

#[test]
fn the_palette_goes_to_the_card_that_waits_from_settings_and_from_another_screen() {
    use ui::commands::{Command as Do, run};
    use ui::screens::Screen;
    for settings in [true, false] {
        let (mut rt, _sent) = waits();
        rt.update(|s, tx| match settings {
            true => {
                run(s, Do::Settings, tx);
            }
            false => s.turn(Screen::Updates),
        });
        rt.frame(1.5);
        rt.frame(2.0);
        assert_eq!(rt.presented("settings").is_some(), settings);
        rt.update(|s, tx| {
            run(s, Do::Palette, tx);
        });
        rt.frame(2.5);
        let keys = "waiting on".chars().map(|c| Key::Text(c.to_string()));
        for (i, key) in keys.chain([Key::Enter]).enumerate() {
            let mods = Mods::default();
            rt.key(KeyEvent { key, mods });
            rt.frame(3.0 + i as f64 * 0.05);
        }
        for i in 0..20 {
            rt.frame(4.0 + f64::from(i) * 0.1);
        }
        assert!(rt.presented("settings").is_none());
        assert_eq!(rt.state.screen, Screen::Chat);
        assert!(in_sight(&rt), "{settings} {:?}", rt.presented("card.ask"));
    }
}

#[test]
fn the_first_bot_of_the_list_opens_when_none_is_open() {
    let bot = |project: &str, pin| Bot {
        id: BotId {
            machine: "devbox".into(),
            project: project.into(),
        },
        pin,
        ..Bot::default()
    };
    let workspace = |id: &str| Event::Workspaces {
        all: Vec::new(),
        current: id.into(),
        me: Default::default(),
    };
    let (link, asked) = std::sync::mpsc::channel();
    let mut s = State {
        link: Some(link),
        ..State::default()
    };
    let list = vec![bot("a", None), bot("b", Some(0))];
    s.apply(workspace("one"));
    s.apply(Event::Bots(list.clone()));
    assert_eq!(s.open, None, "the chat kept from last time may still come");
    s.apply(Event::NoChat);
    assert_eq!(s.open, Some(list[1].id.clone()));
    assert!(matches!(asked.try_recv(), Ok(Command::Open(id)) if id == list[1].id));
    // One picked meanwhile stays.
    s.open_chat(list[0].id.clone(), None);
    s.apply(Event::NoChat);
    assert_eq!(s.open, Some(list[0].id.clone()));
    // Another workspace never opened before has none of these.
    s.apply(workspace("two"));
    let other = bot("c", None);
    s.apply(Event::Bots(vec![other.clone()]));
    assert_eq!(s.open, None);
    s.apply(Event::NoChat);
    assert_eq!(s.open, Some(other.id));
}

#[test]
fn stop_stands_only_on_a_turn_that_answers_me() {
    let id = BotId {
        machine: "devbox".into(),
        project: "a".into(),
    };
    let bots = |working| {
        Event::Bots(vec![Bot {
            id: id.clone(),
            working,
            ..Bot::default()
        }])
    };
    let says = |seq: u64, mine| Event::Message {
        bot: id.clone(),
        message: Box::new(Message {
            id: format!("m{seq}"),
            seq,
            mine,
            author: if mine { Author::Human } else { Author::Lead },
            text: "Words".into(),
            ..Message::default()
        }),
    };
    let (link, asked) = std::sync::mpsc::channel();
    let mut s = State {
        link: Some(link),
        ..State::default()
    };
    s.apply(Event::Conn(Conn::Live {
        hub: String::new(),
        protocol: link::PROTOCOL,
    }));
    s.apply(bots(true));
    s.apply(Event::Opened(id.clone()));
    s.apply(says(1, false));
    let mut rt = Runtime::new(s, ui::view, (900.0, 600.0), Env::new(false, 1.0));
    let shown = |rt: &mut Runtime<State>, events: Vec<Event>| {
        events.into_iter().for_each(|e| rt.state.apply(e));
        rt.invalidate();
        rt.frame(0.1);
        rt.frame(1.0);
        rt.presented("stop").is_some()
    };
    // Its own turn, an agent's news: nothing here changes.
    assert!(!shown(&mut rt, vec![]));
    // Mine, and it stays when the first words of the answer are there.
    assert!(shown(&mut rt, vec![says(2, true)]));
    assert!(shown(&mut rt, vec![says(3, false)]));

    // Pressed twice it asks once, and stands until the turn is over.
    let at = rt.presented("stop").expect("it").0;
    for _ in 0..2 {
        rt.pointer_down(at[0] + 10.0, at[1] + 10.0);
        rt.pointer_up(at[0] + 10.0, at[1] + 10.0);
        rt.frame(0.1);
    }
    let stops = |asked: &std::sync::mpsc::Receiver<Command>| {
        let asked = asked.try_iter();
        asked.filter(|c| matches!(c, Command::Stop(_))).count()
    };
    assert_eq!(stops(&asked), 1);

    // The hub couldn't be asked: it can be pressed again.
    assert!(shown(
        &mut rt,
        vec![Event::NotStopped(id.clone(), "Offline".into())]
    ));
    // Its word stands clear of the button.
    assert!(rt.state.toast.is_some());
    rt.pointer_down(at[0] + 10.0, at[1] + 10.0);
    rt.pointer_up(at[0] + 10.0, at[1] + 10.0);
    rt.frame(0.1);
    assert_eq!(stops(&asked), 1);
    assert!(!shown(&mut rt, vec![bots(false)]));
}

#[test]
fn an_answer_rises_from_where_the_bot_was_at_work() {
    let said = |seq: u64, mine: bool| Message {
        id: format!("m{seq}"),
        seq,
        mine,
        author: if mine { Author::Human } else { Author::Lead },
        text: "One line.\n\n".repeat(if mine { 1 } else { 5 }),
        ..Message::default()
    };
    let rise = |still: bool| {
        let mut s = State::default();
        s.apply(Event::Conn(Conn::Live {
            hub: String::new(),
            protocol: link::PROTOCOL,
        }));
        s.apply(Event::Bots(vec![Bot {
            id: bot(),
            working: true,
            ..Bot::default()
        }]));
        s.apply(Event::Opened(bot()));
        s.apply(Event::Page {
            bot: bot(),
            messages: (1..20).map(|seq| said(seq, seq % 2 == 1)).collect(),
            more: false,
        });
        let mut rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
        // As in the app's window: a change no press made stands at once, unless it asks to move.
        rt.core_mut().enable_motion_needs_cause();
        rt.set_system_reduced_motion(still);
        rt.frame(0.0);
        rt.frame(1.0);
        let top = |rt: &Runtime<State>| rt.presented("say.m19.0").expect("my question").0[1];
        let mut tops = vec![top(&rt)];
        rt.update(|s, tx| {
            let message = Box::new(said(20, false));
            s.hear(
                Event::Message {
                    bot: bot(),
                    message,
                },
                tx,
            );
        });
        for _ in 1..40 {
            rt.frame(1.0 / 60.0);
            tops.push(top(&rt));
        }
        tops
    };
    let tops = rise(false);
    assert!(tops[0] - tops[39] > 50.0, "it made room: {tops:?}");
    assert!(tops[0] - tops[1] < 30.0, "not in one step: {tops:?}");
    assert!(tops.is_sorted_by(|a, b| a >= b), "and never back: {tops:?}");

    let tops = rise(true);
    assert!(tops[0] - tops[39] > 50.0, "it made room: {tops:?}");
    assert_eq!(tops[1], tops[39], "at once for who wants less motion");
}

fn file(attachment: &str, name: &str, mime: &str) -> File {
    File {
        attachment: attachment.into(),
        name: name.into(),
        mime: mime.into(),
        bytes: 9,
    }
}

#[test]
fn a_file_on_its_way_says_how_far_and_can_be_stopped() {
    let (mut rt, sent) = window(Message {
        id: "m1".into(),
        seq: 1,
        files: vec![file("a1", "terms.zip", "application/zip")],
        ..Message::default()
    });
    press(&mut rt, "open.m1.a1");
    rt.frame(1.2);
    let asked: Vec<Command> = sent.try_iter().collect();
    let opens = |c: &Command| matches!(c, Command::Ask(calls::Ask::Files(Ask::Take { file, to: To::Open, .. })) if file == "a1");
    assert_eq!(asked.iter().filter(|c| opens(c)).count(), 1);
    // The card's own buttons give way to Cancel while it comes.
    assert!(rt.presented("open.m1.a1").is_none());
    press(&mut rt, "cancel.m1.a1");
    assert!(
        sent.try_iter()
            .any(|c| matches!(c, Command::Ask(calls::Ask::Files(Ask::Cancel(id))) if id == "a1"))
    );
    let stopped = Heard::Took {
        file: "a1".into(),
        to: To::Open,
        result: Err(String::new()),
    };
    files::heard(&mut rt.state, stopped);
    rt.invalidate();
    rt.frame(2.0);
    assert!(rt.presented("open.m1.a1").is_some());
    assert!(rt.state.toast.is_none());
}

#[test]
fn a_report_the_words_link_has_its_card_once_the_list_has_it() {
    let (mut rt, sent) = window(Message {
        id: "m1".into(),
        seq: 1,
        author: Author::Lead,
        text: "Read [The sweep](artifact:sweep) and [another](artifact:gone).".into(),
        ..Message::default()
    });
    let bot = rt.state.open.clone().expect("a bot");
    let lists = |c: Command| matches!(c, Command::Ask(calls::Ask::Files(Ask::List(_))));
    assert_eq!(
        sent.try_iter()
            .filter_map(|c| lists(c).then_some(()))
            .count(),
        1
    );
    let (sweep, gone) = ("report.m1.0./sweep@0", "report.m1.0./gone@0");
    // Both stand while the list isn't here, with the link's own words.
    assert!(rt.presented(sweep).is_some() && rt.presented(gone).is_some());
    let newest = Version {
        version: 2,
        title: "Dependency sweep".into(),
        format: "md".into(),
        by: "Lead".into(),
        at: Time(0),
        bytes: 9,
    };
    let all = Listing {
        artifacts: vec![Summary {
            name: "sweep".into(),
            newest,
        }],
        files: Vec::new(),
    };
    files::heard(
        &mut rt.state,
        Heard::Listed {
            bot,
            all: Ok(all.into()),
        },
    );
    rt.invalidate();
    rt.frame(2.0);
    rt.frame(3.0);
    assert!(rt.presented(sweep).is_some());
    assert!(rt.presented(gone).is_none());
}
