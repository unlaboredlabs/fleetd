use std::sync::mpsc::{Receiver, channel};

use link::calls::Ask as Any;
use link::json::Json;
use link::model::{Bot, Command};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Runtime};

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

/// Geist has no thin space: one beside a name showed as a box until the system's fonts were read.
#[test]
fn a_name_keeps_its_distance_with_a_space_the_apps_type_has() {
    let list = read(r#"{"items":[{"id":1,"text":"Ask T7 and T8 to ship","state":"doing"}]}"#);
    let names = [("T7", "Shop"), ("T8", "Till")].map(|(id, name)| (id.into(), name.into()));
    let heard = vec![Heard::List(bot(), Ok(list)), Heard::Names(names.into())];
    let (rt, _sent) = window(Tab::Plan, heard);
    let words = "Ask \u{a0}Shop\u{a0} and \u{a0}Till\u{a0} to ship";
    let all: Vec<_> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    assert!(all.iter().any(|t| t == words), "{all:?}");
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

/// Merges of `seqs`, newest first, each a minute after the one before.
fn page(before: Option<u64>, seqs: std::ops::Range<u64>, more: bool) -> Heard {
    let lines = seqs.clone().rev().map(merged);
    Heard::History {
        bot: bot(),
        only: None,
        before,
        got: Ok((lines.collect(), more)),
        last: Some(seqs.start),
    }
}

fn merged(seq: u64) -> link::calls::plan::feed::Line {
    line(seq, "pr.merged", r#"{"repo":"acme/shop","number":7}"#)
}

fn line(seq: u64, kind: &str, data: &str) -> link::calls::plan::feed::Line {
    let json = format!(
        r#"{{"seq":{seq},"at":"2026-12-20T{:02}:{:02}:00Z","type":"{kind}","summary":"x","data":{data}}}"#,
        seq / 60,
        seq % 60
    );
    let json = Json::parse_str(&json).expect(&json);
    link::calls::plan::feed::line(json, &bot()).expect(kind)
}

#[test]
fn history_marks_what_is_new_and_counts_it() {
    let (mut rt, sent) = window(Tab::History, vec![page(None, 100..105, false)]);
    assert_eq!(told(&sent), ["show Some((false, true, true, None))"]);
    // The first look has nothing to compare with, and what comes while it is on show is seen.
    assert!(rt.presented("history.since").is_none());
    let new = |rt: &mut Runtime<App>, seq| {
        rt.update(|s, _| super::heard(s, Heard::Line(bot(), Box::new(merged(seq)))));
    };
    new(&mut rt, 105);
    pass(&mut rt, 2.0, 2.5);
    assert!(rt.presented("history.line.105").is_some());
    assert_eq!(counts(&rt.state).1, 0);

    rt.update(|s, _| State::tab(s, Some(Tab::Agents)));
    pass(&mut rt, 3.0, 3.5);
    new(&mut rt, 106);
    new(&mut rt, 107);
    assert_eq!(counts(&rt.state).1, 2);
    rt.update(|s, _| State::tab(s, Some(Tab::History)));
    pass(&mut rt, 4.0, 4.5);
    assert_eq!(counts(&rt.state).1, 0);
    let y = |key: &str| rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0[1];
    assert!(y("history.line.106") < y("history.since"));
    assert!(y("history.since") < y("history.line.105"));
}

#[test]
fn older_events_are_read_at_the_lists_end_only() {
    let (mut rt, sent) = window(Tab::History, vec![page(None, 300..400, true)]);
    told(&sent);
    assert!(told(&sent).is_empty());
    rt.wheel(190.0, 400.0, -20_000.0);
    pass(&mut rt, 2.0, 3.0);
    assert_eq!(told(&sent), ["Before(300)"]);
    rt.update(|s, _| super::heard(s, page(Some(300), 250..300, false)));
    pass(&mut rt, 4.0, 5.0);
    assert!(told(&sent).is_empty());
    rt.wheel(190.0, 400.0, -20_000.0);
    pass(&mut rt, 6.0, 7.0);
    assert!(rt.presented("history.line.250").is_some());
    assert!(told(&sent).is_empty());
}

#[test]
fn a_change_is_undone_once_and_says_so() {
    let setup = line(9, "chat.activity", r#"{"kind":"setup","setupId":"M11"}"#);
    let heard = Heard::History {
        bot: bot(),
        only: None,
        before: None,
        got: Ok((vec![setup], false)),
        last: Some(9),
    };
    let (mut rt, sent) = window(Tab::History, vec![heard]);
    told(&sent);
    press(&mut rt, "history.line.9/undo", 2.0);
    let asked = told(&sent);
    assert!(asked.len() == 1 && asked[0].contains("M11"), "{asked:?}");
    // It can't be pressed twice; when it fails it can be again.
    assert!(rt.presented("history.line.9/undo").is_none());
    let undo = link::calls::plan::feed::Undo {
        id: "M11".into(),
        of: link::calls::plan::feed::Undoes::Setup,
    };
    let answer = |rt: &mut Runtime<App>, got, now| {
        let heard = Heard::Undone(undo.clone(), None, got);
        rt.update(|s, _| super::heard(s, heard));
        pass(rt, now, now + 0.5);
    };
    answer(&mut rt, Err(CallError::offline()), 3.0);
    assert!(rt.state.toast.is_some());
    press(&mut rt, "history.line.9/undo", 4.0);
    answer(&mut rt, Ok(()), 5.0);
    assert!(rt.presented("history.line.9/undo").is_none());
}

fn decided() -> Heard {
    let read: link::calls::plan::Decisions = read(
        r#"{"decisions":[
            {"decisionId":"D2","key":"merge.style","value":"squash","state":"active","source":"lead",
                "at":"2026-12-20T08:00:00Z","scope":{"kind":"project"}},
            {"decisionId":"D1","key":"api.path","value":"/up","state":"retired","source":"human",
                "at":"2026-12-19T08:00:00Z","scope":{"kind":"project"}}
        ]}"#,
    );
    let threads = link::calls::plan::decisions::threads(&read);
    Heard::Decisions(bot(), Ok((threads, false)))
}

#[test]
fn a_decision_is_changed_with_a_why() {
    let (mut rt, sent) = window(Tab::History, vec![page(None, 1..3, false), decided()]);
    press(&mut rt, "history.decisions", 2.0);
    let row = "decided.merge.style@project";
    assert!(rt.presented("decided.api.path@project").is_none());
    press(&mut rt, row, 3.0);
    press(&mut rt, &format!("{row}/Change…"), 4.0);
    told(&sent);
    rt.paste(" and rebase");
    press(&mut rt, "decided.send", 5.0);
    assert!(told(&sent).is_empty(), "sent without a why");
    press(&mut rt, "decided.why", 6.0);
    rt.paste("shorter log");
    press(&mut rt, "decided.send", 7.0);
    let asked = told(&sent);
    assert_eq!(asked.len(), 1);
    for part in ["D2", "squash", "and rebase", "shorter log"] {
        assert!(asked[0].contains(part), "{asked:?}");
    }
    // What was typed stays when it couldn't be sent.
    let answer = |rt: &mut Runtime<App>, got, now| {
        rt.update(|s, _| super::heard(s, Heard::Overturned("D2".into(), got)));
        pass(rt, now, now + 0.5);
    };
    answer(&mut rt, Err(CallError::offline()), 8.0);
    press(&mut rt, "decided.send", 9.0);
    assert_eq!(told(&sent), asked);
    answer(&mut rt, Ok(()), 10.0);
    assert!(rt.presented("decided.send").is_none());
}

#[test]
fn an_id_opens_the_decision_it_names() {
    let (mut rt, _sent) = window(Tab::History, vec![decided()]);
    rt.update(|s, tx| show_decision(s, &bot(), "D1", tx));
    pass(&mut rt, 2.0, 3.0);
    // Revoked ones are folded until one of them is asked for.
    assert!(rt.presented("decided.api.path@project").is_some());
}

/// The whole window, its panel beside the chat, with nothing but the app's own tick moving it.
fn whole(tab: Tab, bots: &[BotId], heard: Vec<Heard>) -> Runtime<App> {
    let one = |id: &BotId| Bot { id: id.clone(), ..Bot::default() };
    let mut s = App {
        bots: bots.iter().map(one).collect(),
        known: true,
        open: Some(bot()),
        ..App::default()
    };
    heard.into_iter().for_each(|h| super::heard(&mut s, h));
    let mut rt = Runtime::new(s, crate::view, (1400.0, 900.0), Env::new(true, 1.0));
    rt.window_focus(true);
    ticks(&mut rt, 0.0);
    rt.update(|s, tx| go(s, Place::Tab(bot(), tab), tx));
    ticks(&mut rt, 1.0);
    rt
}

fn ticks(rt: &mut Runtime<App>, from: f64) {
    for i in 0..4 {
        let now = from + f64::from(i) * 0.2;
        rt.update_if(|s, tx| crate::poll(s, now, tx));
        rt.frame(now);
    }
}

#[test]
fn a_decision_named_in_the_plan_opens_among_the_decisions() {
    let mut rt = whole(Tab::Plan, &[bot()], vec![list(), decided()]);
    assert!(rt.presented("plan.todo.1").is_some());
    rt.update(|s, tx| show_decision(s, &bot(), "D1", tx));
    ticks(&mut rt, 2.0);
    assert!(rt.presented("decided.api.path@project").is_some());
    // Gone back to later, History begins with what happened.
    rt.update(|s, tx| go(s, Place::Tab(bot(), Tab::Plan), tx));
    ticks(&mut rt, 3.0);
    rt.update(|s, tx| go(s, Place::Tab(bot(), Tab::History), tx));
    ticks(&mut rt, 4.0);
    assert!(rt.presented("decided.api.path@project").is_none());
}

#[test]
fn another_bot_shows_its_own_rows() {
    let other = BotId { project: "billing".into(), ..bot() };
    let theirs = read(r#"{"items":[{"id":1,"text":"Send the invoices","state":"doing"}]}"#);
    let ours = read(r#"{"items":[{"id":1,"text":"Ship the shop","state":"doing"}]}"#);
    let heard = vec![Heard::List(bot(), Ok(ours)), Heard::List(other.clone(), Ok(theirs))];
    let mut rt = whole(Tab::Plan, &[bot(), other.clone()], heard);
    let shows = |rt: &Runtime<App>, words: &str| {
        let all = rt.elements();
        all.iter().any(|e| e.text.as_deref() == Some(words))
    };
    assert!(shows(&rt, "Ship the shop"));
    rt.update(|s, _| s.open_chat(other.clone(), None));
    ticks(&mut rt, 2.0);
    assert!(shows(&rt, "Send the invoices"));
    assert!(!shows(&rt, "Ship the shop"));
}

#[test]
fn a_line_of_history_opens_its_message_further_back() {
    let letters = |from: u64, n: u64, more: bool| -> link::calls::plan::Letters {
        let one = |i: u64| {
            format!(
                r#"{{"id":"M{i}","from":{{"taskId":"T1"}},"text":"hi {i}","sentAt":"2026-12-20T08:00:00Z","to":[{{"taskId":"T2","outcome":"queued"}}]}}"#
            )
        };
        let all: Vec<_> = (from - n..from).rev().map(one).collect();
        read(&format!(r#"{{"messages":[{}],"more":{more},"total":99}}"#, all.join(",")))
    };
    let dm = r#"{"from":"T1","messageId":"M12","text":"hi","to":[{"taskId":"T2","outcome":"woke"}]}"#;
    let heard = Heard::History {
        bot: bot(),
        only: None,
        before: None,
        got: Ok((vec![line(9, "agent.messaged", dm)], false)),
        last: Some(9),
    };
    let (mut rt, sent) = window(Tab::History, vec![heard]);
    told(&sent);
    press(&mut rt, "history.line.9", 2.0);
    assert_eq!(told(&sent), ["show Some((false, true, false, Some(None)))"]);
    let page = |rt: &mut Runtime<App>, before: Option<&str>, got, now| {
        let before = before.map(str::to_owned);
        let heard = Heard::Letters { bot: bot(), of: None, before, got: Ok(got) };
        rt.update(|s, _| super::heard(s, heard));
        pass(rt, now, now + 1.0);
    };
    page(&mut rt, None, letters(90, 50, true), 3.0);
    assert_eq!(told(&sent), [r#"LettersBefore("M40")"#]);
    page(&mut rt, Some("M40"), letters(40, 39, false), 5.0);
    assert!(rt.presented("letters.M12").is_some());
}

#[test]
fn a_decision_the_plan_names_is_read_without_history() {
    let list = read(r#"{"items":[{"id":1,"text":"Merge as D2 says","state":"doing"}]}"#);
    let (mut rt, sent) = window(Tab::Plan, vec![Heard::List(bot(), Ok(list))]);
    assert_eq!(told(&sent), ["show Some((true, true, false, None))"]);
    // An item that names none asks for none.
    rt.update(|s, _| super::heard(s, self::list()));
    pass(&mut rt, 2.0, 2.5);
    assert_eq!(told(&sent), ["show Some((true, false, false, None))"]);
}

fn escape(rt: &mut Runtime<App>, now: f64) {
    rt.key(KeyEvent { key: Key::Escape, mods: rune::Mods::default() });
    ticks(rt, now);
}

#[test]
fn escape_goes_from_the_decisions_to_what_happened_and_then_closes_the_panel() {
    let mut rt = whole(Tab::Plan, &[bot()], vec![page(None, 1..3, false), decided()]);
    rt.update(|s, tx| show_decision(s, &bot(), "D2", tx));
    ticks(&mut rt, 2.0);
    let row = "decided.merge.style@project";
    press(&mut rt, &format!("{row}/Change…"), 3.0);
    assert!(rt.presented("decided.why").is_some());
    let [x, y, w, h] = rt.presented("decided.list").unwrap().0;
    let mut back = |now| {
        // A press under the last row, where nothing takes keys.
        rt.pointer_down(x + w / 2.0, y + h - 8.0);
        rt.pointer_up(x + w / 2.0, y + h - 8.0);
        escape(&mut rt, now);
        ["decided.why", row, "history.decisions"].map(|key| rt.presented(key).is_some())
    };
    assert_eq!(back(5.0), [false, true, false]);
    assert_eq!(back(6.0), [false, false, true]);
    assert_eq!(back(7.0), [false, false, false]);
}

#[test]
fn escape_leaves_the_decisions_from_the_search_and_when_there_are_none() {
    let empty = Heard::Decisions(bot(), Ok((Vec::new(), false)));
    for heard in [vec![decided()], vec![empty], Vec::new()] {
        let mut all = vec![page(None, 1..3, false)];
        all.extend(heard);
        let mut rt = whole(Tab::History, &[bot()], all);
        press(&mut rt, "history.decisions", 2.0);
        assert!(rt.presented("history.decisions").is_none());
        if rt.presented("decided.search").is_some() {
            press(&mut rt, "decided.search", 3.0);
        }
        escape(&mut rt, 4.0);
        assert!(rt.presented("history.decisions").is_some());
    }
}

#[test]
fn an_undo_never_reaches_another_workspace() {
    let (mut rt, sent) = window(Tab::Plan, vec![list()]);
    press(&mut rt, "plan.todo.2/delete", 2.0);
    assert!(rt.state.toast.is_some());
    told(&sent);
    let there = link::model::Event::Workspaces {
        all: Vec::new(),
        current: "two".into(),
        me: Default::default(),
    };
    rt.update(|s, _| s.apply(there));
    pass(&mut rt, 3.0, 4.0);
    assert!(rt.state.toast.is_none());
    let asked = told(&sent);
    assert!(asked.iter().all(|a| !a.starts_with("remove") && !a.starts_with("keep")), "{asked:?}");
}

#[test]
fn a_message_looked_for_waits_while_other_things_are_on_show() {
    let dm = r#"{"id":"M90","from":{"taskId":"T1"},"text":"hi","sentAt":"2026-12-20T08:00:00Z","to":[{"taskId":"T2","outcome":"queued"}]}"#;
    let newest = Heard::Letters {
        bot: bot(),
        of: None,
        before: None,
        got: Ok(read(&format!(r#"{{"messages":[{dm}],"more":true,"total":99}}"#))),
    };
    let (mut rt, sent) = window(Tab::History, vec![page(None, 1..3, false)]);
    let look_for = |s: &mut App, id: &str| {
        s.screens.plan.letters(&bot(), |h| h.goto(Some(id.into())));
        feed::pick(s, Some(Kind::Messages));
    };
    rt.update(|s, _| look_for(s, "M12"));
    pass(&mut rt, 2.0, 2.5);
    // Back at everything before the page came: the link has no messages on show to read more of.
    rt.update(|s, _| feed::pick(s, None));
    pass(&mut rt, 3.0, 3.5);
    told(&sent);
    rt.update(|s, _| super::heard(s, newest));
    pass(&mut rt, 4.0, 4.5);
    assert!(told(&sent).iter().all(|a| !a.starts_with("LettersBefore")));
    rt.update(|s, _| feed::pick(s, Some(Kind::Messages)));
    pass(&mut rt, 5.0, 6.0);
    assert!(told(&sent).contains(&r#"LettersBefore("M90")"#.to_string()));
}

#[test]
fn the_palette_opens_what_happened_and_the_decisions_each_for_itself() {
    let mut rt = whole(Tab::Plan, &[bot()], vec![list(), decided()]);
    let mut now = 2.0;
    let mut pick = |words: &str| {
        rt.update(|s, tx| {
            crate::commands::run(s, crate::commands::Command::Palette, tx);
        });
        ticks(&mut rt, now);
        for key in words.chars().map(|c| rune::Key::Text(c.to_string())).chain([rune::Key::Enter]) {
            rt.key(rune::KeyEvent { key, mods: rune::Mods::default() });
            now += 0.1;
            rt.frame(now);
        }
        now += 1.0;
        ticks(&mut rt, now);
        now += 1.0;
        assert_eq!(rt.state.screens.plan.tab, Some(Tab::History));
        rt.presented("decided.merge.style@project").is_some()
    };
    assert!(pick("decisions"));
    assert!(!pick("history"));
    assert!(pick("decisions"));
}
