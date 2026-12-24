use std::sync::mpsc::{Receiver, channel};

use link::calls::Ask as Any;
use link::json::Json;
use link::model::{Bot, Command};
use link::wire::Wire;
use rune::{Env, Runtime};

use super::*;

fn bot() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

/// The tab alone, as wide as the panel at its least, with the window's toast over it.
fn window(tab: Tab, heard: Vec<Heard>) -> (Runtime<App>, Receiver<Command>) {
    let (link, sent) = channel();
    let mut s = App {
        link: Some(link),
        bots: vec![Bot {
            id: bot(),
            ..Bot::default()
        }],
        known: true,
        open: Some(bot()),
        features: vec!["names".into(), "agent_messages".into()],
        ..App::default()
    };
    State::tab(&mut s, Some(tab));
    heard.into_iter().for_each(|h| super::heard(&mut s, h));
    let view = |s: &App, cx: &mut Cx<App>| {
        let page = match s.screens.plan.tab {
            Some(Tab::History) => history(s, cx),
            _ => super::tab(s, cx),
        };
        col()
            .w_full()
            .h_full()
            .child(page)
            .children(crate::kit::toast::layer(s, cx))
    };
    let mut rt = Runtime::new(s, view, (384.0, 900.0), Env::new(true, 1.0));
    rt.window_focus(true);
    pass(&mut rt, 0.0, 1.0);
    (rt, sent)
}

fn pass(rt: &mut Runtime<App>, from: f64, to: f64) {
    let mut now = from;
    while now <= to {
        rt.update_if(|s, tx| crate::poll(s, now, tx) | State::tick(s, now, tx));
        rt.frame(now);
        now += 0.25;
    }
}

fn press(rt: &mut Runtime<App>, key: &str, now: f64) {
    let [x, y, w, h] = rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    pass(rt, now, now + 0.5);
}

/// What this told the link since the last look, in short.
fn told(sent: &Receiver<Command>) -> Vec<String> {
    let one = |c: Command| match c {
        Command::Ask(Any::Plan(Ask::Show(on))) => {
            let what = on.map(|s| (s.asks, s.decisions, s.history.is_some(), s.letters));
            Some(format!("show {what:?}"))
        }
        Command::Ask(Any::Plan(Ask::Hide(_, ids))) => Some(format!("hide {ids:?}")),
        Command::Ask(Any::Plan(Ask::Keep(_, ids))) => Some(format!("keep {ids:?}")),
        Command::Ask(Any::Plan(Ask::Remove(_, ids))) => Some(format!("remove {ids:?}")),
        Command::Ask(Any::Plan(ask)) => Some(format!("{ask:?}")),
        _ => None,
    };
    sent.try_iter().filter_map(one).collect()
}

fn read<T: Wire>(json: &str) -> T {
    Json::parse_str(json).and_then(T::wire).expect(json)
}

fn list() -> Heard {
    let list = read(
        r#"{"items":[
            {"id":1,"text":"Ship it with T7","state":"doing"},
            {"id":2,"text":"Then rest","state":"todo"},
            {"id":3,"text":"Begin","state":"done"},
            {"id":4,"text":"Plan","state":"done"}
        ]}"#,
    );
    Heard::List(bot(), Ok(list))
}

#[test]
fn what_is_read_follows_what_is_on_show() {
    let (mut rt, sent) = window(Tab::Plan, Vec::new());
    assert_eq!(told(&sent), ["show Some((true, false, false, None))"]);
    // The to-dos are kept up for the tab's count while another tab is on show.
    rt.update(|s, _| State::tab(s, Some(Tab::Agents)));
    pass(&mut rt, 1.0, 1.5);
    assert_eq!(told(&sent), ["show Some((false, false, false, None))"]);
    rt.update(|s, _| State::tab(s, None));
    pass(&mut rt, 2.0, 2.5);
    assert_eq!(told(&sent), ["show None"]);
}

#[test]
fn a_to_do_taken_off_can_be_put_back_until_the_hub_is_told() {
    let (mut rt, sent) = window(Tab::Plan, vec![list()]);
    assert_eq!(counts(&rt.state).0, 2);
    told(&sent);
    press(&mut rt, "plan.todo.2/delete", 2.0);
    assert_eq!(counts(&rt.state).0, 1);
    assert!(rt.presented("plan.todo.2").is_none());
    assert_eq!(told(&sent), ["hide [2]"]);
    press(&mut rt, "toast.act", 3.0);
    assert_eq!(told(&sent), ["keep [2]"]);
    assert!(rt.presented("plan.todo.2").is_some());

    // Clear takes every done one, and the hub hears of it once Undo has gone.
    press(&mut rt, "plan.clear", 4.0);
    assert_eq!(told(&sent), ["hide [3, 4]"]);
    assert!(rt.presented("plan.done").is_none());
    pass(&mut rt, 5.0, 14.0);
    assert_eq!(told(&sent), ["remove [3, 4]"]);
}

#[test]
fn done_is_folded_while_something_is_open() {
    let (mut rt, _sent) = window(Tab::Plan, vec![list()]);
    assert!(rt.presented("plan.todo.3").is_none());
    press(&mut rt, "plan.done/fold", 2.0);
    assert!(rt.presented("plan.todo.3").is_some());
    let done = r#"{"items":[{"id":3,"text":"Begin","state":"done"}]}"#;
    let (rt, _sent) = window(Tab::Plan, vec![Heard::List(bot(), Ok(read(done)))]);
    assert!(rt.presented("plan.todo.3").is_some());
}

#[test]
fn an_ask_opens_in_its_place() {
    let asks = read(
        r#"{"asks":[{"handle":"a1","to":{"machineId":"devbox","projectId":"bill"},"toTitle":"billing",
            "text":"Tax lines, please","at":"2026-12-24T08:00:00Z",
            "orders":[{"workstreamId":"W1","title":"Tax","state":"open","merged":false}]}]}"#,
    );
    let (mut rt, _sent) = window(Tab::Plan, vec![list(), Heard::Asks(bot(), Ok(asks))]);
    assert!(rt.presented("plan.ask.a1/order.0").is_none());
    press(&mut rt, "plan.ask.a1", 2.0);
    assert!(rt.presented("plan.ask.a1/order.0").is_some());
}
