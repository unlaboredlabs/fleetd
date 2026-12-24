//! Where the time went, as a person looks at it: the figures come, are compared, and lead to the steps behind them.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};

use link::calls::time::{Ask, Figures, Heard, Scope, Show, Step};
use link::calls::{self};
use link::conn::CallError;
use link::json::Json;
use link::model::{Command, Conn, Event};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::Screen;
use ui::screens::time as page;

/// 2026-10-19, 12:00 UTC.
const NOW: i64 = 1_792_411_200_000;
const MINUTE: i64 = 60_000;

fn read<T: Wire>(text: &str) -> T {
    T::wire(Json::parse(text.as_bytes()).expect("json")).expect("an answer")
}

/// `minutes` of commands, and as many of waiting on the person.
fn figures(minutes: i64) -> Figures {
    let ms = minutes * MINUTE;
    let kinds = |cat: &str, kind: &str| {
        format!(r#"{{"cat":"{cat}","ms":{ms},"kinds":[{{"kind":"{kind}","ms":{ms},"n":3}}]}}"#)
    };
    read(&format!(
        r#"{{"agentMs":{},"wallMs":{ms},"byCategory":[{},{}],"ciChecks":[],"byProfile":[],
        "repeated":[],"topCommands":[],"humanWait":{{"n":3,"totalMs":{ms}}},"coverage":{{"complete":true,"gaps":[]}},
        "retentionDays":90,"storedBytes":0}}"#,
        2 * ms,
        kinds("tools", "tool.bash"),
        kinds("human", "wait.request"),
    ))
}

fn step(id: u64, minute: i64) -> Step {
    let start = NOW - 60 * MINUTE + minute * MINUTE;
    read(&format!(
        r#"{{"id":{id},"kind":"tool.bash","cat":"tools","lane":"task:{id}","startMs":{start},"endMs":{},
        "status":"ok","label":"bun test","machineId":"devbox","threadId":"t","itemId":"i{id}"}}"#,
        start + MINUTE
    ))
}

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
}

impl Window {
    fn new() -> Window {
        let (link, sent) = channel();
        let mut s = State {
            link: Some(link),
            conn: Conn::Live {
                hub: String::new(),
                protocol: 1,
            },
            ..State::default()
        };
        s.shell.now = Some(NOW);
        s.turn(Screen::Time);
        let rt = Runtime::new(s, ui::view, (1300.0, 900.0), Env::new(false, 1.0));
        Window { rt, sent, at: 0.0 }
    }

    fn asked(&self) -> Vec<Ask> {
        let ask = |c| match c {
            Command::Ask(calls::Ask::Time(ask)) => Some(ask),
            _ => None,
        };
        self.sent.try_iter().filter_map(ask).collect()
    }

    fn show(&self) -> Show {
        let last = self.asked().into_iter().rev().find_map(|a| match a {
            Ask::Show(show) => show,
            _ => None,
        });
        last.expect("the page asks for what it shows")
    }

    fn hear(&mut self, heard: Heard) {
        let heard = calls::Heard::Time(heard);
        self.rt.update(|s, _| s.apply(Event::Heard(heard)));
        self.later();
    }

    fn later(&mut self) {
        for _ in 0..4 {
            self.at += 0.25;
            let now = self.at;
            self.rt.update(|s, tx| {
                ui::poll(s, now, tx);
            });
            self.rt.frame(now);
        }
    }

    fn at(&self, key: &str) -> Option<[f32; 4]> {
        self.rt.presented(key).map(|p| p.0)
    }

    fn press(&mut self, key: &str) {
        let [x, y, w, h] = self.at(key).unwrap_or_else(|| panic!("{key} is there"));
        let (x, y) = (x + w / 2.0, y + h / 2.0);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.later();
    }
}

const COMMANDS: &str = "time.part/Commands";

#[test]
fn a_part_leads_to_its_steps_in_the_order_they_happened() {
    let mut w = Window::new();
    let show = w.show();
    assert_eq!(show.want.scope, Scope::All);
    assert_eq!(
        show.want.until.unwrap_or(NOW) - show.want.since,
        7 * 24 * 60 * MINUTE
    );
    w.later();
    assert!(w.at(COMMANDS).is_none(), "nothing is known yet");
    w.hear(Heard::Figures(show.want, Ok(Arc::new(figures(30)))));
    w.press(COMMANDS);
    let (want, pick) = match w.asked().pop() {
        Some(Ask::List(want, pick)) => (want, pick),
        other => panic!("the steps are asked for: {other:?}"),
    };
    assert_eq!(pick.kinds, ["tool.bash", "git"]);
    let steps = vec![step(1, 20), step(2, 5), step(3, 40)];
    w.hear(Heard::List(want, pick, Ok(Arc::new(steps))));
    let y = |id: u64| w.at(&format!("time.step/{id}")).expect("a step")[1];
    assert!(y(2) < y(1) && y(1) < y(3));
    let mods = Mods::default();
    w.rt.key(KeyEvent {
        key: Key::Escape,
        mods,
    });
    w.later();
    assert!(w.at("time.step/1").is_none(), "Esc closes the list");
}

#[test]
fn the_last_figures_stay_while_the_next_come_or_do_not() {
    let mut w = Window::new();
    let show = w.show();
    w.hear(Heard::Figures(show.want, Ok(Arc::new(figures(30)))));
    let alone = w.at(COMMANDS).expect("the part");
    w.press("time.compare");
    let next = w.show();
    let before = next.before.expect("the period before is asked for");
    assert_eq!(before.1, next.want.since);
    assert!(w.at(COMMANDS).is_some(), "the figures don't go away for it");
    let was = next.want.over(before);
    w.hear(Heard::Figures(was, Err(CallError::offline())));
    w.hear(Heard::Figures(next.want.clone(), Err(CallError::offline())));
    assert_eq!(w.at(COMMANDS).map(|r| r[1]), Some(alone[1]));
    assert!(w.at("time.reread").is_some(), "and it can be tried again");
}

#[test]
fn choosing_a_piece_of_work_asks_for_it_alone() {
    let mut w = Window::new();
    w.show();
    w.rt.update(|s, _| page::of_order(s, Some("order".into())));
    assert_eq!(w.show().want.scope, Scope::Order("order".into()));
    w.rt.update(|s, _| page::of_order(s, None));
    assert_eq!(w.show().want.scope, Scope::All);
    w.rt.update(|s, _| s.turn(Screen::Chat));
    assert!(
        w.asked().iter().any(|a| matches!(a, Ask::Show(None))),
        "a page left is read no more"
    );
}

#[test]
fn the_page_opens_by_its_own_command_and_no_other() {
    use ui::commands::{Command as Named, run};
    let mut w = Window::new();
    w.rt.update(|s, _| s.turn(Screen::Chat));
    w.rt.update(|s, tx| {
        run(s, Named::Find, tx);
    });
    assert!(w.rt.state.screen == Screen::Chat);
    w.rt.update(|s, tx| {
        run(s, Named::AgentTime, tx);
    });
    assert!(w.rt.state.screen == Screen::Time);
}
