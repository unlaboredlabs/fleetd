//! The open chat: what didn't go goes again or comes back, once, a file can be saved, and an answer rises into its place.

use std::sync::mpsc::{Receiver, channel};

use link::calls;
use link::calls::approvals::Item;
use link::calls::files::{Ask, Heard, Listing, Summary, To, Version};
use link::json::Json;
use link::model::{Author, Bot, BotId, Command, Conn, Event, File, Look, Message, Relay, Turn};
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
        Command::Send { client_id, say, .. } => Some((client_id, say.text)),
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

/// What waits on me comes first, then what stops the bot, then what there is to look at; that is seen once it stood in
/// view for a second, and one the workspace refuses waits again without being sent over and over.
#[test]
fn one_thing_at_a_time_stands_over_the_box() {
    use link::calls::plan;
    use std::time::{SystemTime, UNIX_EPOCH};
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let (mut rt, sent) = waits();
    let turn = Turn {
        blocked: Some("devbox is offline".into()),
        looks: vec![Look {
            message: "m59".into(),
            at: now.as_millis() as i64,
            reason: "the new page".into(),
        }],
        ..Turn::default()
    };
    let mut at = 1.5;
    let mut tell = |rt: &mut Runtime<State>, event| {
        rt.update(|s, _| s.apply(event));
        for _ in 0..6 {
            at += 0.25;
            rt.update_if(|s, tx| ui::poll(s, at, tx));
            rt.frame(at);
        }
        ["waiting", "blocked", "looks"].map(|key| rt.presented(key).is_some())
    };
    let turned = |turn: &Turn| Event::Turns(vec![(bot(), turn.clone())]);
    let live = Event::Conn(Conn::Live {
        hub: String::new(),
        protocol: link::PROTOCOL,
    });
    // It is in view all along: put away from it, nothing is seen.
    rt.window_focus(false);
    tell(&mut rt, live);
    assert_eq!(tell(&mut rt, turned(&turn)), [true, false, false]);
    // A teammate is asked, not me.
    let mut theirs = rt.state.messages[0].clone();
    theirs.whom = Some("someone".into());
    rt.state.me.id = "me".into();
    let theirs = Event::Message {
        bot: bot(),
        message: Box::new(theirs),
    };
    assert_eq!(tell(&mut rt, theirs), [false, true, false]);
    let free = Turn {
        blocked: None,
        ..turn
    };
    assert_eq!(tell(&mut rt, turned(&free)), [false, false, true]);
    let seen = || {
        let look = |c| match c {
            Command::Ask(calls::Ask::Plan(plan::Ask::Look { look, aside, .. })) => {
                Some((look, aside))
            }
            _ => None,
        };
        sent.try_iter().filter_map(look).collect::<Vec<_>>()
    };
    assert_eq!(seen(), []);
    rt.window_focus(true);
    assert_eq!(tell(&mut rt, turned(&free)), [false; 3]);
    let look = free.looks[0].clone();
    assert_eq!(seen(), [(look.clone(), false)]);
    let refused = Event::Heard(calls::Heard::Plan(plan::Heard::Unseen(look)));
    assert_eq!(tell(&mut rt, refused), [false, false, true]);
    assert_eq!(seen(), []);
}

#[test]
fn a_message_written_offline_says_so_and_can_be_taken_back() {
    let (mut rt, sent) = window(Message {
        failed: None,
        ..failed()
    });
    assert!(rt.presented("edit.native-1").is_none(), "it is on its way");
    rt.update(|s, _| {
        s.apply(Event::Conn(Conn::Offline {
            hub: String::new(),
            cloud: false,
            cause: link::model::Cause::default(),
            retry_at: 0,
        }))
    });
    rt.frame(1.05);
    press(&mut rt, "edit.native-1");
    let gone = |c| matches!(c, Command::Discard { client_id, .. } if client_id == "native-1");
    assert!(sent.try_iter().any(gone));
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
        let frame = |rt: &mut Runtime<State>, at| {
            rt.update_if(|s, tx| ui::poll(s, at, tx));
            rt.frame(at);
        };
        rt.update(|s, tx| match settings {
            true => {
                run(s, Do::Settings, tx);
            }
            false => s.turn(Screen::Updates),
        });
        frame(&mut rt, 1.5);
        frame(&mut rt, 2.0);
        assert_eq!(rt.presented("settings").is_some(), settings);
        rt.update(|s, tx| {
            run(s, Do::Palette, tx);
        });
        frame(&mut rt, 2.5);
        let keys = "waiting on".chars().map(|c| Key::Text(c.to_string()));
        for (i, key) in keys.chain([Key::Enter]).enumerate() {
            let mods = Mods::default();
            rt.key(KeyEvent { key, mods });
            frame(&mut rt, 3.0 + i as f64 * 0.05);
        }
        for i in 0..20 {
            frame(&mut rt, 4.0 + f64::from(i) * 0.1);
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
    // Why is said at the box, which grows up over the button's own place.
    assert!(rt.state.toast.is_none());
    let at = rt.presented("stop").expect("it").0;
    rt.pointer_down(at[0] + 10.0, at[1] + 10.0);
    rt.pointer_up(at[0] + 10.0, at[1] + 10.0);
    rt.frame(0.1);
    assert_eq!(stops(&asked), 1);
    // Offline it stands and waits.
    let away = Event::Conn(Conn::Offline {
        hub: String::new(),
        cloud: false,
        cause: link::model::Cause::default(),
        retry_at: 0,
    });
    let why = Event::NotStopped(id.clone(), "Offline".into());
    assert!(shown(&mut rt, vec![why, away]));
    let at = rt.presented("stop").expect("it").0;
    rt.pointer_down(at[0] + 10.0, at[1] + 10.0);
    rt.pointer_up(at[0] + 10.0, at[1] + 10.0);
    rt.frame(0.1);
    assert_eq!(stops(&asked), 0);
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
    let rise = |from: u64, still: bool| {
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
            messages: (from..20).map(|seq| said(seq, seq % 2 == 1)).collect(),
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
    let tops = rise(1, false);
    assert!(tops[0] - tops[39] > 50.0, "it made room: {tops:?}");
    assert!(tops[0] - tops[1] < 30.0, "not in one step: {tops:?}");
    assert!(tops.is_sorted_by(|a, b| a >= b), "and never back: {tops:?}");

    let tops = rise(1, true);
    assert!(tops[0] - tops[39] > 50.0, "it made room: {tops:?}");
    assert_eq!(tops[1], tops[39], "at once for who wants less motion");

    // In a chat shorter than its window it comes under what is there, which stands still.
    let tops = rise(19, false);
    assert!(tops.iter().all(|t| *t == tops[0]), "{tops:?}");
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

#[test]
fn a_pull_request_in_a_bubble_opens_beside_the_chat() {
    let (mut rt, sent) = window(Message {
        id: "m1".into(),
        text: "https://github.com/acme/shop/pull/12".into(),
        author: Author::Lead,
        ..Message::default()
    });
    press(&mut rt, "say.m1.0");
    rt.update(|s, tx| {
        ui::poll(s, 1.2, tx);
    });
    let pull = calls::pulls::Pull {
        repo: "acme/shop".into(),
        number: 12,
    };
    let open = calls::pulls::Ask::Open(Some((bot(), pull)), false);
    let asked: Vec<_> = sent.try_iter().collect();
    let asks = |c: &Command| matches!(c, Command::Ask(calls::Ask::Pulls(a)) if *a == open);
    assert!(asked.iter().any(asks), "{asked:?}");
}

/// Whom and what the composer names goes with the words, and a name is one piece: Backspace takes all of it.
#[test]
fn a_name_is_picked_from_the_list_and_sent() {
    use link::calls::names::{Ask, Heard, One, Skill};
    use link::model::{Mention, Named};
    use rune::Key;
    let key = |rt: &mut Runtime<State>, key| {
        rt.key(rune::KeyEvent {
            key,
            mods: Default::default(),
        });
    };
    let (mut rt, sent) = window(Message::default());
    rt.state.features = vec!["chat_mentions".into()];
    rt.update(|_, tx| tx.focus("composer", false));
    rt.frame(0.1);
    let write = |rt: &mut Runtime<State>, words: &str| {
        rt.ime(rune::Ime::Commit(words.into()));
        rt.frame(0.1);
    };
    write(&mut rt, "@");
    assert!(
        sent.try_iter()
            .any(|c| matches!(c, Command::Ask(calls::Ask::Names(Ask::Names(b))) if b == bot()))
    );
    let ada = Mention {
        who: Named::Person("p1".into()),
        name: "Ada Lovelace".into(),
    };
    let one = One {
        is: ada.clone(),
        picture: None,
    };
    let skill = Skill {
        name: "tone".into(),
        about: "How we write".into(),
    };
    rt.state
        .apply(Event::Heard(calls::Heard::Names(Heard::Names(
            bot(),
            vec![one],
        ))));
    rt.state
        .apply(Event::Heard(calls::Heard::Names(Heard::Skills(
            bot(),
            vec![skill],
        ))));
    key(&mut rt, Key::Enter);
    write(&mut rt, "$to");
    key(&mut rt, Key::Tab);
    write(&mut rt, "please @lov");
    key(&mut rt, Key::Enter);
    key(&mut rt, Key::Backspace);
    key(&mut rt, Key::Backspace);
    key(&mut rt, Key::Enter);
    rt.frame(0.1);
    let say = sent.try_iter().find_map(|c| match c {
        Command::Send { say, .. } => Some(say),
        _ => None,
    });
    let say = say.unwrap();
    assert_eq!(say.text, "@Ada Lovelace $tone please");
    assert_eq!(
        (say.mentions, say.skills),
        (vec![ada], vec!["tone".to_string()])
    );
}

/// Not only a `$` that is typed: one pasted after a name was looked for, before another, or left in a draft.
#[test]
fn a_pasted_skill_is_read_whatever_else_was_written() {
    let asks = |sent: &Receiver<Command>| {
        let skills = |c: &Command| {
            matches!(
                c,
                Command::Ask(calls::Ask::Names(calls::names::Ask::Skills(_)))
            )
        };
        sent.try_iter().filter(skills).count()
    };
    let write = |rt: &mut Runtime<State>, words: &str| {
        rt.ime(rune::Ime::Commit(words.into()));
        rt.frame(0.1);
    };
    for (first, pasted) in [("@ ", "use $tone please"), ("", "$tone for @Ada")] {
        let (mut rt, sent) = window(Message::default());
        rt.state.features = vec!["chat_mentions".into()];
        rt.update(|_, tx| tx.focus("composer", false));
        rt.frame(0.1);
        if !first.is_empty() {
            write(&mut rt, "@");
            write(&mut rt, " ");
        }
        write(&mut rt, pasted);
        write(&mut rt, "!");
        assert_eq!(asks(&sent), 1, "{pasted}");
    }
    let (mut rt, sent) = window(Message::default());
    let other = BotId {
        project: "docs".into(),
        ..bot()
    };
    rt.state.drafts.insert(other.clone(), "$tone please".into());
    rt.update(|s, _| s.apply(Event::Opened(other)));
    rt.frame(0.1);
    assert_eq!(asks(&sent), 1, "a draft");
}

/// A `/` finds a model, its effort and its speed in one go; it goes with the words as one piece, and a path is none.
#[test]
fn a_model_is_picked_with_a_slash_and_goes_with_the_message() {
    use link::calls::models::{Ask, Catalog, Heard, Read};
    use link::json::Json;
    use link::wire::Wire;
    use rune::Key;
    let (mut rt, sent) = window(Message::default());
    rt.state.features = vec!["ai_chips".into()];
    rt.state.apply(Event::Conn(Conn::Live {
        hub: String::new(),
        protocol: link::PROTOCOL,
    }));
    rt.update(|_, tx| tx.focus("composer", false));
    rt.frame(1.1);
    let at = std::cell::Cell::new(1.1);
    let frame = |rt: &mut Runtime<State>| {
        at.set(at.get() + 0.1);
        rt.update_if(|s, tx| ui::poll(s, at.get(), tx));
        rt.frame(at.get());
    };
    let write = |rt: &mut Runtime<State>, words: &str| {
        for c in words.chars() {
            rt.ime(rune::Ime::Commit(c.to_string()));
            frame(rt);
        }
    };
    let key = |rt: &mut Runtime<State>, key| {
        rt.key(rune::KeyEvent {
            key,
            mods: Default::default(),
        });
        frame(rt);
    };
    write(&mut rt, "Have /");
    frame(&mut rt);
    let both = |c| matches!(c, Command::Ask(calls::Ask::Models(Ask::Show(r))) if r == [Read::Catalog, Read::Presets]);
    assert!(sent.try_iter().any(both), "read once they are wanted");
    let models = r#"{"models":[{"model":"claude-opus-5-6","name":"Opus 5.6","efforts":["low","high"],"speeds":["fast"]},
        {"model":"gpt-6.3-astra","name":"GPT-6.3 Astra","efforts":["low","high"],"speeds":[]}]}"#;
    let models = Catalog::wire(Json::parse_str(models).unwrap()).unwrap();
    let hear = |rt: &mut Runtime<State>, heard| {
        rt.update(|s, _| s.apply(Event::Heard(calls::Heard::Models(heard))))
    };
    hear(&mut rt, Heard::Catalog(Ok(models)));
    hear(&mut rt, Heard::Presets(Ok(Vec::new())));
    frame(&mut rt);
    assert!(rt.presented("slash.1").is_some());
    write(&mut rt, "opus high fast");
    assert!(rt.presented("slash.1").is_none(), "one is left");
    // The model, its effort and its speed, each one press.
    for _ in 0..3 {
        key(&mut rt, Key::Enter);
    }
    assert!(rt.presented("slash.0").is_none());
    write(&mut rt, "fix /usr/bin and /");
    key(&mut rt, Key::Escape);
    key(&mut rt, Key::Backspace);
    key(&mut rt, Key::Enter);
    let say = sent.try_iter().find_map(|c| match c {
        Command::Send { say, .. } => Some(say),
        _ => None,
    });
    let say = say.unwrap();
    assert_eq!(say.text, "Have Opus 5.6 high fast fix /usr/bin and");
    let [chip] = &say.chips[..] else {
        panic!("{:?}", say.chips)
    };
    assert_eq!(&say.text[chip.at.clone()], "Opus 5.6 high fast");
    let chosen = (
        chip.model.as_str(),
        chip.level.as_deref(),
        chip.speed.as_deref(),
    );
    assert_eq!(chosen, ("claude-opus-5-6", Some("high"), Some("fast")));
}

/// Return waits for the bot's next step, Ctrl or ⌘ with it doesn't; a bot at rest has nothing to stop.
#[test]
fn a_message_can_stop_the_step_the_bot_is_at() {
    let sends = |working: bool, cmd: bool| {
        let (mut rt, sent) = window(Message::default());
        rt.state.bots[0].working = working;
        rt.update(|_, tx| tx.focus("composer", false));
        rt.frame(0.1);
        rt.ime(rune::Ime::Commit("wait".into()));
        rt.key(rune::KeyEvent {
            key: rune::Key::Enter,
            mods: rune::Mods {
                cmd,
                ..Default::default()
            },
        });
        rt.frame(0.1);
        let said = sent.try_iter().find_map(|c| match c {
            Command::Send { say, .. } => Some((say.text, say.now)),
            _ => None,
        });
        said.unwrap()
    };
    assert_eq!(sends(true, false), ("wait".into(), false));
    assert_eq!(sends(true, true), ("wait".into(), true));
    assert_eq!(sends(false, true), ("wait".into(), false));
}

/// "T5 finished" reads as what T5 is called, asked for once the workspace says it can name them, and leads to it.
#[test]
fn an_agent_is_read_by_its_name_and_opens() {
    let (mut rt, sent) = window(Message {
        id: "m1".into(),
        text: "T5".into(),
        author: Author::Lead,
        ..Message::default()
    });
    let hear = |rt: &mut Runtime<State>, event: Event| {
        rt.update(move |s, tx| s.hear(event, tx));
        rt.frame(1.1);
        rt.presented("say.m1.0").expect("the bubble").0[2]
    };
    hear(&mut rt, Event::Features(vec!["names".into()]));
    let asks = |c: Command| matches!(c, Command::Ask(calls::Ask::Plan(calls::plan::Ask::Name(ids))) if ids == ["T5"]);
    assert!(sent.try_iter().any(asks));
    let names = calls::plan::Heard::Names(vec![("T5".into(), "Write the share route".into())]);
    let id = rt.presented("say.m1.0").expect("the bubble").0[2];
    assert!(
        hear(&mut rt, Event::Heard(calls::Heard::Plan(names))) > id + 80.0,
        "its row is built again"
    );
    // Whether it is at work says how it is read.
    let agents = calls::agents::Heard::Agents {
        of: Some(bot()),
        rows: Vec::new(),
        old: false,
        ahead: 0,
    };
    hear(&mut rt, Event::Heard(calls::Heard::Agents(agents)));
    press(&mut rt, "say.m1.0");
    rt.update(|s, tx| {
        ui::poll(s, 1.2, tx);
    });
    let asked: Vec<_> = sent.try_iter().collect();
    let opens = |c: &Command| match c {
        Command::Ask(calls::Ask::Agents(calls::agents::Ask::Open(Some(page)))) => {
            format!("{page:?}").contains("T5")
        }
        _ => false,
    };
    assert!(asked.iter().any(opens), "{asked:?}");
}

/// Nobody presses the field first: what is typed once a chat has opened is a message to that bot.
#[test]
fn an_opened_chat_takes_the_keys() {
    let (mut rt, _sent) = chat(Vec::new());
    let typed = |rt: &mut Runtime<State>, words: &str| {
        rt.update(|s, tx| {
            ui::poll(s, 1.2, tx);
        });
        rt.frame(1.3);
        rt.ime(rune::Ime::Commit(words.into()));
        rt.frame(1.4);
    };
    typed(&mut rt, "Ship it");
    let other = BotId {
        project: "site".into(),
        ..bot()
    };
    rt.update(|s, _| {
        assert_eq!(s.drafts.get(&bot()).map(String::as_str), Some("Ship it"));
        let bots = [bot(), other.clone()].map(|id| Bot {
            id,
            ..Bot::default()
        });
        s.apply(Event::Bots(bots.to_vec()));
        s.open_chat(other.clone(), None);
    });
    rt.frame(1.5);
    typed(&mut rt, "And you");
    rt.update(|s, _| assert_eq!(s.drafts.get(&other).map(String::as_str), Some("And you")));
}

/// A bubble's menu says what is so now, and asks the hub for the other.
#[test]
fn a_message_is_pinned_from_its_menu() {
    const REPLY: &str = "menu-3";
    const PIN: &str = "menu-5";
    let lead = |id: &str| Message {
        id: id.into(),
        seq: 1,
        text: "Releases go out on Tuesdays".into(),
        author: Author::Lead,
        ..Message::default()
    };
    let (mut rt, sent) = window(lead("m1"));
    let menu = |rt: &mut Runtime<State>| {
        rt.update(|_, tx| tx.focus("say.m1.0", true));
        rt.frame(1.1);
        rt.key(rune::KeyEvent {
            key: rune::Key::Enter,
            mods: Default::default(),
        });
        rt.frame(1.1);
    };
    menu(&mut rt);
    assert!(
        rt.presented(REPLY).is_some() && rt.presented(PIN).is_none(),
        "an older hub has no pins"
    );
    rt.key(rune::KeyEvent {
        key: rune::Key::Escape,
        mods: Default::default(),
    });
    rt.update(|s, tx| {
        s.hear(Event::Features(vec!["chat_find_pins".into()]), tx);
        let none = calls::agents::Heard::Pins(bot(), Ok(Vec::new()));
        s.hear(Event::Heard(calls::Heard::Agents(none)), tx);
    });
    rt.frame(1.1);
    menu(&mut rt);
    press(&mut rt, PIN);
    rt.frame(1.2);
    assert_eq!(
        focused(&rt).as_deref(),
        Some("say.m1.0"),
        "back where it was"
    );
    let pins = |c: Command| matches!(c, Command::Ask(calls::Ask::Agents(calls::agents::Ask::Pin { message, pinned: true, .. })) if message == "m1");
    assert!(sent.try_iter().any(pins));
    // From a right-click the person goes on writing.
    rt.update(|_, tx| tx.focus("composer", false));
    rt.frame(1.3);
    let [x, y, ..] = rt.presented("say.m1.0").unwrap().0;
    rt.secondary_down(x + 9.0, y + 9.0);
    rt.secondary_up(x + 9.0, y + 9.0);
    rt.frame(1.4);
    press(&mut rt, "menu-0");
    rt.frame(1.5);
    assert_eq!(focused(&rt).as_deref(), Some("composer"));
}

/// The arrow keys go through what two bots wrote each other as through any message, and into the buttons of its code;
/// its menu pins it, and a pin shows it opened.
#[test]
fn a_folded_group_is_walked_and_pinned_by_keyboard() {
    let of = |id: &str, seq, relay: bool, text: &str| Message {
        id: id.into(),
        seq,
        text: text.into(),
        author: Author::Lead,
        by: relay.then_some("Garden").map(Into::into),
        relay: relay.then_some(Relay::From),
        ..Message::default()
    };
    let code = "Run this:\n\n```sh\nbun run seed\n```";
    let all = vec![
        of("m1", 1, false, "First"),
        of("m2", 2, true, "Is the seed new?"),
        of("m3", 3, true, code),
        of("m4", 4, false, "Last"),
    ];
    let (mut rt, sent) = chat(all);
    rt.update(|s, tx| {
        s.hear(Event::Features(vec!["chat_find_pins".into()]), tx);
        let none = calls::agents::Heard::Pins(bot(), Ok(Vec::new()));
        s.hear(Event::Heard(calls::Heard::Agents(none)), tx);
    });
    rt.update_if(|s, tx| ui::poll(s, 1.1, tx));
    rt.frame(1.1);
    rt.update(|_, tx| tx.focus("say.m4.0", true));
    rt.frame(1.1);
    let at = std::cell::Cell::new(1.1);
    let go = |rt: &mut Runtime<State>, key| {
        rt.key(rune::KeyEvent {
            key,
            mods: Default::default(),
        });
        for _ in 0..3 {
            at.set(at.get() + 0.1);
            rt.update_if(|s, tx| ui::poll(s, at.get(), tx));
            rt.frame(at.get());
        }
        focused(rt).unwrap_or_default()
    };
    use rune::Key::{Down, Enter, Left, Right, Up};
    assert_eq!(go(&mut rt, Up), "relay.m2");
    assert_eq!(go(&mut rt, Up), "say.m1.0");
    assert_eq!(go(&mut rt, Down), "relay.m2");
    assert_eq!(go(&mut rt, Enter), "relay.m2", "open now");
    assert_eq!(go(&mut rt, Down), "say.m2.0");
    assert_eq!(go(&mut rt, Down), "say.m3.0");
    assert_eq!(go(&mut rt, Right), "m3.0.1/nowrap");
    assert_eq!(
        go(&mut rt, Enter),
        "m3.0.1/nowrap",
        "pressed, and still there"
    );
    assert_eq!(go(&mut rt, Left), "say.m3.0");
    go(&mut rt, Enter);
    // The words twice, then the pin: there is no Reply.
    assert_eq!(go(&mut rt, Up), "menu-3");
    assert_eq!(go(&mut rt, Enter), "say.m3.0");
    let pin = |c: Command| matches!(c, Command::Ask(calls::Ask::Agents(calls::agents::Ask::Pin { message, pinned: true, .. })) if message == "m3");
    assert!(sent.try_iter().any(pin));
    assert_eq!(go(&mut rt, Down), "say.m4.0");
    // Folded again, the pin of its second text opens it there.
    press(&mut rt, "relay.m2");
    go(&mut rt, Up);
    assert!(rt.presented("say.m3.0").is_none());
    rt.state.screens.chat.goto = Some("m3".into());
    go(&mut rt, Up);
    assert!(rt.presented("say.m3.0").is_some());
}

/// Opened at the end of a long chat, a group's line stays under the pointer and its texts are there with the press.
#[test]
fn a_group_opens_under_the_line_that_was_pressed() {
    let said = |n: u64, relay: bool| Message {
        id: format!("m{n}"),
        seq: n,
        text: "One line.\n\nAnother.\n\nA third.".into(),
        author: Author::Lead,
        by: relay.then_some("Garden").map(Into::into),
        relay: relay.then_some(Relay::From),
        ..Message::default()
    };
    let (mut rt, _sent) = chat((1..20).map(|n| said(n, n == 17 || n == 18)).collect());
    let line = |rt: &Runtime<State>| rt.presented("relay.m17").expect("the line").0[1];
    let before = line(&rt);
    press(&mut rt, "relay.m17");
    assert_eq!(line(&rt), before);
    let texts = rt.presented("say.m17.0").expect("the first text").0;
    assert!(
        texts[1] > before && texts[3] > 40.0,
        "whole at once: {texts:?}"
    );
}

fn focused(rt: &Runtime<State>) -> Option<String> {
    let all = rt.elements();
    all.into_iter().find(|e| e.focused).and_then(|e| e.key)
}

/// Rune draws a field's further lines over what is below it unless a box that scrolls holds them.
#[test]
fn a_long_text_scrolls_in_the_composer() {
    let (mut rt, _sent) = chat(Vec::new());
    press(&mut rt, "composer");
    let lines = |rt: &mut Runtime<State>| {
        for i in 0..40 {
            rt.frame(1.2 + f64::from(i) / 60.0);
        }
        let lines = rt.presented("composer.lines").expect("the lines").0;
        (lines, rt.presented("composer").expect("the field").0)
    };
    let text = (1..=40).map(|i| format!("line {i}\n")).collect::<String>();
    rt.paste_content(rune::ClipboardContent::new(text));
    let (port, field) = lines(&mut rt);
    assert_eq!((port[3], field[3]), (252.0, 832.0));
    let end = |[_, y, _, h]: [f32; 4]| y + h;
    assert_eq!(end(field) - 6.0, end(port), "the caret's line is in view");
    rt.wheel(port[0] + 9.0, port[1] + 9.0, 5_000.0);
    let (port, field) = lines(&mut rt);
    assert_eq!(field[1], port[1], "its first line");
}

/// Whoever sends a message writes the next without a click in the field.
#[test]
fn the_field_is_still_yours_after_sending() {
    let (mut rt, sent) = window(Message::default());
    let press = |rt: &mut Runtime<State>, key| {
        rt.key(KeyEvent {
            key,
            mods: Mods::default(),
        });
        rt.frame(0.1);
    };
    rt.update(|_, tx| tx.focus("composer", false));
    rt.frame(0.1);
    for words in ["one", "two"] {
        rt.ime(rune::Ime::Commit(words.into()));
        rt.frame(0.1);
        press(&mut rt, Key::Enter);
        let said = sent.try_iter().find_map(|c| match c {
            Command::Send { say, .. } => Some(say.text),
            _ => None,
        });
        assert_eq!(said.as_deref(), Some(words));
        assert_eq!(focused(&rt).as_deref(), Some("composer"));
    }
    // Up brings the last one back, to be written on.
    press(&mut rt, Key::Up);
    rt.ime(rune::Ime::Commit(" more".into()));
    press(&mut rt, Key::Enter);
    let more = |c| matches!(c, Command::Send { say, .. } if say.text == "two more");
    assert!(sent.try_iter().any(more));
}

#[test]
fn a_click_on_send_leaves_the_field_yours() {
    let (mut rt, sent) = window(Message::default());
    press(&mut rt, "composer");
    for words in ["one", "two"] {
        rt.ime(rune::Ime::Commit(words.into()));
        rt.frame(1.2);
        press(&mut rt, "send");
        let went = |c| matches!(c, Command::Send { say, .. } if say.text == words);
        assert!(sent.try_iter().any(went), "{words}");
        assert_eq!(focused(&rt).as_deref(), Some("composer"));
    }
}

#[test]
fn a_file_window_that_cant_open_says_so() {
    let (mut rt, _sent) = window(Message::default());
    press(&mut rt, "attach");
    rt.refuse_file_dialog("no portal answers");
    rt.frame(1.2);
    let toast = rt.state.toast.as_ref().map(|t| t.title().to_string());
    assert_eq!(toast.as_deref(), Some("Couldn’t open the file window"));
}

/// The whole height of the box is the field, not only the line of text in its middle.
#[test]
fn a_press_beside_the_words_is_in_the_field() {
    let (mut rt, _sent) = window(Message::default());
    let [_, top, _, tall] = rt.presented("attach").expect("the paperclip").0;
    let [x, _, w, _] = rt.presented("composer").expect("the field").0;
    for y in [top + 2.0, top + tall - 2.0] {
        rt.update(|_, tx| tx.focus("attach", false));
        rt.frame(1.2);
        assert_ne!(focused(&rt).as_deref(), Some("composer"));
        rt.pointer_down(x + w / 2.0, y);
        rt.pointer_up(x + w / 2.0, y);
        rt.frame(1.3);
        assert_eq!(
            focused(&rt).as_deref(),
            Some("composer"),
            "at {y} of {top}+{tall}"
        );
    }
}

#[test]
fn a_picture_shows_itself_before_it_goes() {
    let (mut rt, sent) = chat(Vec::new());
    let picture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/page.jpg");
    let other = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/handbook.pdf");
    press(&mut rt, "composer");
    rt.paste_content(
        rune::ClipboardContent::default().with_files(vec![picture.into(), other.into()]),
    );
    rt.frame(0.1);
    let shown = |rt: &Runtime<State>| {
        let all = rt.elements();
        let square = all
            .iter()
            .find(|e| e.label.as_deref() == Some("page.jpg"))
            .map(|e| (e.rect[2], e.rect[3]));
        (
            square,
            all.iter().any(|e| e.text.as_deref() == Some("page.jpg")),
            all.iter()
                .any(|e| e.text.as_deref() == Some("handbook.pdf")),
        )
    };
    assert_eq!(shown(&rt), (Some((48.0, 48.0)), false, true));
    press(&mut rt, "unattach.0");
    assert_eq!(shown(&rt), (None, false, true));
    press(&mut rt, "send");
    let said = sent.try_iter().find_map(|c| match c {
        Command::Send { say, .. } => Some(say),
        _ => None,
    });
    assert_eq!(said.expect("it went").files.len(), 1);
}
