//! A bot's automations as a person goes through them in Settings: what each press asks of the workspace, that nothing
//! is asked twice, and that no answer is lost, however late it comes.

use std::sync::mpsc::{Receiver, channel};

use link::calls::automations::{
    Ask, Automation, Did, Edit, Heard, Kind, List, Run, State as RunState,
};
use link::calls::settings::{About, Heard as Settings};
use link::calls::{Ask as Any, Heard as AnyHeard};
use link::json::Json;
use link::model::{Bot, BotId, Command, Conn, Event, Person, Trouble, Workspace};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::settings::{self, Page};

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
}

fn read<T: Wire>(json: &str) -> T {
    Json::parse_str(json).and_then(T::wire).expect(json)
}

fn own(id: &str) -> Automation {
    read(&format!(
        r#"{{"automationId":"{id}","name":"Deps","prompt":"Look.","webhook":false,"paused":false,"schedule":{{"cron":"0 9 * * 1-5","tz":"Europe/Berlin"}}}}"#
    ))
}

fn watcher(id: &str, kind: &str) -> Automation {
    read(&format!(
        r#"{{"automationId":"{id}","name":"{id}","prompt":"{id}","webhook":false,"paused":false,"watch":{{"kind":"{kind}","every":"hour"}}}}"#
    ))
}

fn run(order: Option<&str>) -> Run {
    let order = order.map_or(String::new(), |id| format!(r#","workstreamId":"{id}""#));
    read(&format!(
        r#"{{"runId":"r1","trigger":"manual","at":"2026-10-19T09:00:00Z","state":"skipped","why":"it is paused","messageId":"m1"{order}}}"#
    ))
}

fn bot(project: &str) -> BotId {
    BotId {
        machine: "devbox".into(),
        project: project.into(),
    }
}

fn address(id: &str, hook: &str) -> Did {
    Did::Address {
        id: id.into(),
        name: "Digest".into(),
        url: format!("https://devbox.example/hook/{hook}"),
    }
}

fn trouble(message: &str) -> Trouble {
    Trouble {
        message: message.into(),
        ..Trouble::default()
    }
}

impl Window {
    /// The page open on a bot that has these.
    fn new(admin: bool, automations: Vec<Automation>) -> Window {
        let (link, sent) = channel();
        let mut s = State {
            link: Some(link),
            ..State::default()
        };
        s.apply(Event::Workspaces {
            all: vec![Workspace {
                id: "sam".into(),
                name: "sam".into(),
                ..Workspace::default()
            }],
            current: "sam".into(),
            me: Person::default(),
        });
        s.apply(Event::Conn(Conn::Live {
            hub: "sam".into(),
            protocol: link::PROTOCOL,
        }));
        let one = |id: &str| Bot {
            id: bot(id),
            title: id.into(),
            ..Bot::default()
        };
        s.apply(Event::Bots(vec![one("shop"), one("docs")]));
        let about = About {
            version: "0.9.4".into(),
            admin,
            without: Vec::new(),
        };
        settings::heard(&mut s, Settings::About(about));
        settings::open_bot(&mut s, bot("shop"), Page::Automations);
        let mut rt = Runtime::new(s, ui::view, (1100.0, 900.0), Env::new(false, 1.0));
        rt.window_focus(true);
        let mut w = Window { rt, sent, at: 0.0 };
        w.pass();
        assert_eq!(w.asked(), [Ask::Show(Some(bot("shop"))), Ask::Runs(None)]);
        w.lists(automations);
        w
    }

    /// Half a second: what moves has come to rest.
    fn pass(&mut self) {
        for _ in 0..5 {
            self.at += 0.1;
            let now = self.at;
            self.rt.update(|s, tx| {
                ui::poll(s, now, tx);
            });
            self.rt.frame(now);
        }
    }

    fn sees(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }

    fn says(&self, words: &str) -> bool {
        self.rt
            .elements()
            .into_iter()
            .any(|e| e.text.as_deref() == Some(words))
    }

    fn press(&mut self, key: &str) {
        let [x, y, w, h] = self.rt.presented(key).expect(key).0;
        let (x, y) = (x + w / 2.0, y + h / 2.0);
        self.rt.pointer_move(x, y);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.pass();
    }

    /// A row of the menu of `id`.
    fn picks(&mut self, id: &str, row: usize) {
        self.press(&format!("{id}.more"));
        self.press(&format!("menu-{row}"));
    }

    fn types(&mut self, field: &str, words: &str) {
        self.press(field);
        for c in words.chars() {
            self.rt.key(KeyEvent {
                key: Key::Text(c.to_string()),
                mods: Mods::default(),
            });
        }
        self.pass();
    }

    fn hear(&mut self, heard: Heard) {
        self.rt
            .update(|s, _| s.apply(Event::Heard(AnyHeard::Automations(heard))));
        self.pass();
    }

    fn lists(&mut self, automations: Vec<Automation>) {
        let list = List {
            automations,
            watchable: Some(vec![Kind::MainCi, Kind::Something]),
            zone: "Europe/Berlin".into(),
        };
        self.hear(Heard::List {
            bot: bot("shop"),
            list: Ok(list),
        });
    }

    fn did(&mut self, id: &str, out: Result<Did, Trouble>) {
        self.hear(Heard::Did { id: id.into(), out });
    }

    /// What it asked since the last time.
    fn asked(&self) -> Vec<Ask> {
        let one = |c| match c {
            Command::Ask(Any::Automations(ask)) => Some(ask),
            _ => None,
        };
        self.sent.try_iter().filter_map(one).collect()
    }
}

#[test]
fn a_new_one_is_made_once_and_its_address_stays_until_it_is_kept() {
    let mut w = Window::new(true, Vec::new());
    w.press("automations.add");
    // Nothing is asked for while something is missing.
    w.press("automations.save");
    assert_eq!(w.asked(), []);
    assert!(w.sees("automations.name.line") && w.sees("automations.prompt.line"));
    w.types("automations.name", "Digest");
    w.types("automations.prompt", "Write one.");
    w.press("automations.repeat.Daily");
    w.press("automations.webhook.switch");
    w.press("automations.save");
    let [Ask::Create(of, new)] = &w.asked()[..] else {
        panic!("one is asked for")
    };
    assert_eq!(
        (of, &*new.name, &*new.prompt, new.webhook),
        (&bot("shop"), "Digest", "Write one.", true)
    );
    let schedule = new.schedule.as_ref().expect("a schedule");
    assert_eq!(
        (schedule.cron.as_deref(), &*schedule.tz),
        (Some("0 9 * * *"), "Europe/Berlin")
    );
    // Its answer was lost: the next try is the same request.
    w.did(&new.id, Err(trouble("No answer.")));
    w.press("automations.save");
    assert_eq!(w.asked(), [Ask::Create(bot("shop"), new.clone())]);
    w.did(&new.id, Ok(address("a1", "first")));
    let kept = "automation.a1.kept";
    assert!(w.sees(kept) && !w.sees("automations.save"));
    // Leaving the page loses nothing: the workspace never says it again.
    w.rt.update(|s, _| settings::close(s));
    w.pass();
    w.rt.update(|s, _| settings::open_bot(s, bot("docs"), Page::Automations));
    w.pass();
    assert!(!w.sees(kept), "another bot's page doesn't have it");
    w.rt.update(|s, _| settings::open_bot(s, bot("shop"), Page::Automations));
    w.pass();
    // A new address takes the place of the one that stopped working.
    let hook = Automation {
        webhook: true,
        ..own("a1")
    };
    w.lists(vec![hook]);
    w.picks("automation.a1", 2);
    w.did("a1", Ok(address("a1", "second")));
    assert!(
        w.says("https://devbox.example/hook/second")
            && !w.says("https://devbox.example/hook/first")
    );
    w.press(kept);
    assert!(!w.sees(kept));
}

#[test]
fn an_address_that_comes_late_stands_on_its_own_bots_page() {
    let hook = Automation {
        webhook: true,
        ..own("a1")
    };
    let mut w = Window::new(true, vec![hook]);
    w.picks("automation.a1", 2);
    assert_eq!(w.asked(), [Ask::Rotate("a1".into())]);
    w.rt.update(|s, _| settings::open_bot(s, bot("docs"), Page::Automations));
    w.pass();
    w.did("a1", Ok(address("a1", "new")));
    assert!(!w.sees("automation.a1.kept"), "it is none of this bot's");
    w.rt.update(|s, _| settings::open_bot(s, bot("shop"), Page::Automations));
    w.pass();
    assert!(w.sees("automation.a1.kept") && w.says("https://devbox.example/hook/new"));
}

#[test]
fn an_edit_sends_what_changed_and_says_what_is_wrong() {
    let mut w = Window::new(true, vec![own("a1")]);
    w.picks("automation.a1", 1);
    w.press("automations.save");
    assert_eq!(w.asked(), [], "nothing changed");
    assert!(!w.sees("automations.save"));
    w.picks("automation.a1", 1);
    w.press("automations.repeat.Weekly");
    w.press("automations.weekday.Wed");
    w.press("automations.save");
    let [Ask::Update(id, edit)] = &w.asked()[..] else {
        panic!("a change is asked for")
    };
    let schedule = edit.schedule.clone().flatten().expect("a schedule");
    assert_eq!((&**id, schedule.cron.as_deref()), ("a1", Some("0 9 * * 3")));
    assert_eq!(
        *edit,
        Edit {
            schedule: Some(Some(schedule)),
            ..Edit::default()
        }
    );
    w.press("automations.save");
    assert_eq!(w.asked(), [], "it is on its way");
    w.did("a1", Err(trouble("Too many.")));
    assert!(w.sees("automations.save"), "what was typed stays");
    // Its way back was taken before the answer: the window says it.
    w.press("automations.save");
    w.press("settings.back");
    w.did("a1", Err(trouble("Too many.")));
    let toast = w.rt.state.toast.as_ref().map(|t| t.title().to_string());
    assert_eq!(toast.as_deref(), Some("“Deps” isn't saved"));
}

#[test]
fn a_switch_moves_at_once_and_comes_back_when_it_fails() {
    let mut w = Window::new(true, vec![watcher("w1", "main_ci")]);
    let paused = |w: &Window| w.rt.state.screens.automations.is_paused("w1");
    w.press("automation.w1.on");
    assert_eq!(w.asked(), [Ask::Pause("w1".into(), true)]);
    assert!(paused(&w));
    w.did("w1", Err(trouble("No.")));
    assert!(!paused(&w));
    w.press("automation.w1.on");
    w.did("w1", Ok(Did::Changed));
    assert!(paused(&w), "before the list is read again");
}

#[test]
fn the_check_in_is_a_switch_that_adds_it_once() {
    let mut w = Window::new(true, Vec::new());
    w.press("automations.checkin.on");
    let [Ask::Create(_, first)] = &w.asked()[..] else {
        panic!("it is asked for")
    };
    assert_eq!(first.watch.as_ref().map(|w| &w.kind), Some(&Kind::CheckIn));
    w.did(&first.id, Err(trouble("No answer.")));
    w.press("automations.checkin.on");
    assert_eq!(
        w.asked(),
        [Ask::Create(bot("shop"), first.clone())],
        "the same request"
    );
    w.did(&first.id, Ok(Did::Changed));
    w.press("automations.checkin.on");
    assert_eq!(w.asked(), [], "it is on until the list has it");
    w.lists(vec![watcher("c1", "checkin")]);
    // There, the switch pauses it, and its menu asks before it goes.
    w.press("automations.checkin.on");
    assert_eq!(w.asked(), [Ask::Pause("c1".into(), true)]);
    w.did("c1", Ok(Did::Changed));
    w.picks("automations.checkin", 2);
    assert_eq!(w.asked(), []);
    w.press("automations.delete.sure");
    assert_eq!(w.asked(), [Ask::Delete("c1".into())]);
    w.did("c1", Ok(Did::Changed));
    w.lists(Vec::new());
    w.press("automations.checkin.on");
    let [Ask::Create(_, again)] = &w.asked()[..] else {
        panic!("it is asked for again")
    };
    assert_ne!(
        again.id, first.id,
        "a new one, not the deleted one's request"
    );
}

#[test]
fn a_check_in_that_failed_can_be_turned_on_after_the_page_was_left() {
    let mut w = Window::new(true, Vec::new());
    let create = |w: &mut Window| {
        w.press("automations.checkin.on");
        match &w.asked()[..] {
            [Ask::Create(of, new)] => (of.clone(), new.id.clone()),
            other => panic!("it is asked for, not {other:?}"),
        }
    };
    let opens = |w: &mut Window, name: &str, page: Page| {
        w.rt.update(|s, _| settings::open_bot(s, bot(name), page));
        w.pass();
        w.asked();
    };
    let (_, first) = create(&mut w);
    w.did(&first, Err(trouble("No answer.")));
    opens(&mut w, "shop", Page::General);
    opens(&mut w, "shop", Page::Automations);
    let (_, second) = create(&mut w);
    // Under way, it stays on when the page is left, and it is none of another bot's.
    opens(&mut w, "docs", Page::Automations);
    let list = List::default();
    w.hear(Heard::List {
        bot: bot("docs"),
        list: Ok(list),
    });
    let (of, docs) = create(&mut w);
    assert_eq!(of, bot("docs"));
    opens(&mut w, "shop", Page::Automations);
    w.lists(Vec::new());
    w.press("automations.checkin.on");
    assert_eq!(w.asked(), [], "asked for already");
    // One that fails while another bot's page is open leaves nothing on this one.
    w.did(&docs, Err(trouble("No.")));
    w.press("automations.checkin.on");
    assert_eq!(w.asked(), []);
    w.did(&second, Err(trouble("No.")));
    assert_eq!(create(&mut w).1, second);
}

#[test]
fn a_watcher_and_the_check_in_look_now() {
    let mut w = Window::new(
        true,
        vec![watcher("w1", "main_ci"), watcher("c1", "checkin")],
    );
    let looks = Run {
        state: RunState::Running,
        why: None,
        ..run(None)
    };
    for (row, id, says) in [
        ("automation.w1", "w1", "Looking."),
        ("automations.checkin", "c1", "Checking in."),
    ] {
        w.picks(row, 0);
        assert_eq!(w.asked(), [Ask::Run(id.into())]);
        w.did(id, Ok(Did::Ran(looks.clone())));
        let echo = |w: &Window| w.rt.state.screens.automations.echo(id).cloned();
        assert!(matches!(echo(&w), Some((true, said)) if said.starts_with(says)));
        w.picks(row, 0);
        w.did(id, Ok(Did::Ran(run(None))));
        assert_eq!(echo(&w), Some((false, "Not now: It is paused.".into())));
        w.asked();
    }
}

#[test]
fn deleting_waits_for_the_answer() {
    let mut w = Window::new(true, vec![own("a1")]);
    w.picks("automation.a1", 3);
    w.press("automations.delete.sure");
    assert_eq!(w.asked(), [Ask::Delete("a1".into())]);
    w.press("automations.delete.sure");
    w.press("automations.delete.keep");
    assert!(w.asked().is_empty() && w.sees("automations.delete.sure"));
    w.did("a1", Err(trouble("No.")));
    w.press("automations.delete.sure");
    w.did("a1", Ok(Did::Changed));
    assert!(!w.sees("automations.delete.sure") && !w.sees("automation.a1"));
}

#[test]
fn a_late_answer_of_a_deletion_leaves_another_bots_dialog_alone() {
    for out in [Ok(Did::Changed), Err(trouble("No."))] {
        let mut w = Window::new(true, vec![own("a1")]);
        w.picks("automation.a1", 3);
        w.press("automations.delete.sure");
        w.rt.update(|s, _| settings::open_bot(s, bot("docs"), Page::Automations));
        w.pass();
        w.hear(Heard::List {
            bot: bot("docs"),
            list: Ok(List {
                automations: vec![own("b1")],
                ..List::default()
            }),
        });
        w.picks("automation.b1", 3);
        w.did("a1", out);
        let mut said = w.rt.elements().into_iter().filter_map(|e| e.text);
        assert!(!said.any(|t| t == "No."));
        assert!(w.sees("automations.delete.sure"));
    }
}

#[test]
fn a_run_opens_its_message_in_the_chat() {
    let mut w = Window::new(true, vec![own("a1")]);
    w.press("automation.a1.run");
    w.press("automation.a1.run");
    assert_eq!(w.asked(), [Ask::Run("a1".into())]);
    w.did("a1", Ok(Did::Ran(run(None))));
    w.press("automation.a1.runs");
    assert_eq!(w.asked(), [Ask::Runs(Some("a1".into()))]);
    let done = Run {
        state: RunState::Done,
        ..run(Some("o1"))
    };
    w.hear(Heard::Runs {
        id: "a1".into(),
        runs: Ok(vec![done]),
    });
    w.press("run.r1");
    assert_eq!(w.rt.state.open, Some(bot("shop")));
    assert!(!w.sees("run.r1"), "Settings is closed");
    assert_eq!(
        w.asked(),
        [Ask::Show(None), Ask::Runs(None)],
        "nobody looks any more"
    );
}

#[test]
fn a_member_looks_and_runs() {
    let mut w = Window::new(false, vec![own("a1"), watcher("w1", "other")]);
    for key in [
        "automations.add",
        "automations.watch",
        "automation.a1.more",
        "automation.w1.on",
        "automations.checkin",
    ] {
        assert!(!w.sees(key), "{key}");
    }
    assert!(w.sees("automation.a1.run") && w.sees("automation.a1.runs"));
    w.press("automation.w1.more");
    assert!(w.sees("menu-1") && !w.sees("menu-2"));
    // The check-in too, without its switch.
    let mut w = Window::new(false, vec![watcher("c1", "checkin")]);
    assert!(!w.sees("automations.checkin.on"));
    w.press("automations.checkin.more");
    assert!(w.sees("menu-1") && !w.sees("menu-2"));
    w.press("menu-0");
    assert_eq!(w.asked(), [Ask::Run("c1".into())]);
    w.picks("automations.checkin", 1);
    assert_eq!(w.asked(), [Ask::Runs(Some("c1".into()))]);
}

#[test]
fn offline_shows_what_was_read_and_asks_for_nothing() {
    let mut w = Window::new(true, vec![own("a1"), watcher("w1", "other")]);
    w.rt.update(|s, _| {
        s.apply(Event::Conn(Conn::Connecting {
            hub: "sam".into(),
            attempt: 1,
        }));
    });
    w.pass();
    for key in [
        "automation.a1.run",
        "automation.w1.on",
        "automations.add",
        "automations.checkin.on",
    ] {
        w.press(key);
    }
    assert_eq!(w.asked(), []);
    assert!(!w.sees("automations.save"));
}
