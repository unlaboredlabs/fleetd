use std::sync::mpsc::{Receiver, channel};

use link::calls::Ask as Any;
use link::calls::screens;
use link::calls::agents::{Activity, Agent, AgentsIn, Item, LiveIn, Now, Status, WorkIn};
use link::json::Json;
use link::model::{Bot, Command as Told, Conn, Event, Machine};
use link::wire::{Time, Wire};
use rune::{Env, Key, KeyEvent, Runtime};

use super::*;
use crate::screens::go;

fn bot() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

/// `title` at a status, started `at` minutes after nine.
fn agent(project: &str, id: &str, title: &str, status: &str, at: u32) -> Agent {
    let raw = format!(
        r#"{{"agents":[{{"laneId":"{id}","taskId":"{id}","title":"{title}","role":"implementer","status":"{status}",
        "branch":"fleetd/{id}","model":"claude-opus-5-5","effort":"high","startedAt":"2026-10-19T09:{at:02}:00.000Z",
        "threadRef":{{"machineId":"den","threadId":"th-{id}"}},
        "projectRef":{{"machineId":"devbox","projectId":"{project}"}},"projectTitle":"{project}"}}]}}"#
    );
    let json = Json::parse_str(&raw).expect("JSON");
    AgentsIn::wire(json).expect("an agent").agents.remove(0)
}

fn doing(mut agent: Agent, words: Activity) -> Agent {
    agent.lane.live = Some(LiveIn {
        id: agent.lane.id.clone(),
        status: agent.lane.status.clone(),
        now: Some(Now {
            activity: words,
            since: Time(0),
        }),
        spark: None,
    });
    agent
}

fn is(kind: &str) -> Activity {
    let raw = format!(r#"{{"kind":"{kind}"}}"#);
    Activity::wire(Json::parse_str(&raw).unwrap()).unwrap()
}

fn list(of: Option<BotId>, rows: Vec<Agent>) -> Heard {
    Heard::Agents {
        of,
        rows,
        old: false,
        ahead: 0,
    }
}

fn window(size: (f32, f32)) -> (Runtime<App>, Receiver<Told>) {
    in_env(size, Env::new(true, 1.0))
}

fn in_env(size: (f32, f32), env: Env) -> (Runtime<App>, Receiver<Told>) {
    let (link, sent) = channel();
    let s = App {
        link: Some(link),
        conn: Conn::Live {
            hub: "http://devbox:4790".into(),
            protocol: link::PROTOCOL,
        },
        bots: vec![Bot {
            id: bot(),
            title: "shop".into(),
            ..Bot::default()
        }],
        known: true,
        open: Some(bot()),
        ..App::default()
    };
    let mut rt = Runtime::new(s, crate::view, size, env);
    rt.window_focus(true);
    pass(&mut rt, 0.0, 0.5);
    (rt, sent)
}

fn pass(rt: &mut Runtime<App>, from: f64, to: f64) {
    let mut now = from;
    while now <= to {
        rt.update_if(|s, tx| crate::poll(s, now, tx));
        rt.frame(now);
        now += 0.1;
    }
}

fn hear(rt: &mut Runtime<App>, what: Heard) {
    rt.update(|s, _| super::heard(s, what));
}

fn press(rt: &mut Runtime<App>, key: &str, now: f64) {
    let [x, y, w, h] = rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    pass(rt, now, now + 0.5);
}

/// What the link was told since the last look.
fn told(sent: &Receiver<Told>) -> Vec<String> {
    let one = |c: Told| match c {
        Told::Ask(Any::Agents(Ask::Show(on))) => {
            Some(format!("show {:?}", on.map(|(b, all)| (b.project, all))))
        }
        Told::Ask(Any::Agents(ask)) => Some(format!("{ask:?}")),
        _ => None,
    };
    sent.try_iter().filter_map(one).collect()
}

#[test]
fn the_link_reads_only_what_is_on_show() {
    let (mut rt, sent) = window((1400.0, 900.0));
    assert_eq!(told(&sent), [r#"show Some(("shop", true))"#, "Also(true)"]);
    pass(&mut rt, 1.0, 2.0);
    assert!(told(&sent).is_empty());
    // Another tab needs the lead's word alone, and so does a closed panel.
    press(&mut rt, "panel.Plan", 3.0);
    assert_eq!(told(&sent), [r#"show Some(("shop", false))"#, "Also(false)"]);
    rt.update(|s, tx| State::run(s, Command::TogglePanel, tx));
    pass(&mut rt, 4.0, 4.5);
    assert!(rt.presented("panel").is_none());
    assert!(told(&sent).is_empty());
    // Another screen needs nothing.
    rt.update(|s, _| s.screen = Screen::Factory);
    pass(&mut rt, 5.0, 5.5);
    assert_eq!(told(&sent), ["show None"]);
}

#[test]
fn who_waits_on_the_person_is_first() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    let mut lead = agent("shop", "x", "Lead", "working", 0);
    lead.lane.role = link::calls::agents::Role::Lead;
    lead.lane.id = link::calls::agents::lead_id(&bot());
    let rows = vec![
        agent("shop", "A", "Older", "working", 1),
        agent("shop", "B", "Newer", "stalled", 2),
        agent("shop", "C", "Queue", "queued", 9),
        agent("shop", "D", "Asks", "waiting", 0),
        agent("shop", "E", "Ended", "done", 5),
        agent("docs", "F", "Elsewhere", "working", 5),
        lead,
    ];
    hear(&mut rt, list(None, rows));
    pass(&mut rt, 1.0, 1.2);
    let s = &rt.state;
    let ids: Vec<&str> = list::mine(s, &bot()).iter().map(|a| &*a.lane.id).collect();
    assert_eq!(ids, ["D", "B", "A", "C"]);
    assert_eq!(list::count(s), 4);
    assert!(s.screens.panel.lead(&bot()).is_some());
    let y = |rt: &Runtime<App>, id: &str| rt.presented(&format!("a.{id}")).map(|p| p.0[1]);
    assert!(y(&rt, "D") < y(&rt, "B") && y(&rt, "B") < y(&rt, "A"));
    // The other bots' come with their fold.
    assert!(y(&rt, "F").is_none());
    press(&mut rt, "panel.bots", 2.0);
    assert!(y(&rt, "F") > y(&rt, "C"));
    // One bot's own list leaves the others'.
    hear(&mut rt, list(Some(bot()), Vec::new()));
    pass(&mut rt, 3.0, 3.2);
    assert!(y(&rt, "A").is_none() && y(&rt, "F").is_some());
}

#[test]
fn agents_asked_for_before_the_link_was_up_didnt_fail() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    let bars = |rt: &Runtime<App>| rt.elements().iter().any(|e| e.label.as_deref() == Some("Loading agents"));
    for code in ["offline", "disconnected"] {
        hear(&mut rt, Heard::NoAgents(Some(bot()), refused(code)));
        pass(&mut rt, 1.0, 1.5);
        assert!(!says(&rt, "Couldn’t read the agents") && bars(&rt), "{code}");
    }
    // What the hub refused is said, and stays so while the link is away.
    hear(&mut rt, Heard::NoAgents(Some(bot()), refused("internal")));
    hear(&mut rt, Heard::NoAgents(Some(bot()), refused("offline")));
    pass(&mut rt, 2.0, 2.5);
    assert!(says(&rt, "Couldn’t read the agents") && !bars(&rt));
}

#[test]
fn a_busy_bots_list_makes_only_what_is_in_sight() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    let one = |i: u32| agent("shop", &format!("n{i}"), "One of many", "working", i % 60);
    hear(&mut rt, list(None, (0..240).map(one).collect()));
    pass(&mut rt, 1.0, 1.4);
    let ids: Vec<String> =
        list::mine(&rt.state, &bot()).iter().map(|a| format!("a.{}", a.lane.id)).collect();
    let made = |rt: &Runtime<App>| ids.iter().filter(|id| rt.presented(id).is_some()).count();
    assert!((15..80).contains(&made(&rt)), "{} rows", made(&rt));
    // The arrows go on past the last that is made, one by one.
    rt.update(|_, tx| tx.focus(ids[0].clone(), true));
    pass(&mut rt, 2.0, 2.2);
    for i in 1..100 {
        rt.key(KeyEvent { key: Key::Down, mods: rune::Mods::default() });
        rt.frame(2.2 + f64::from(i) * 0.1);
    }
    pass(&mut rt, 13.0, 14.0);
    assert_eq!(rt.presented_focus_key(), Some(&*ids[99]));
    let [_, y, _, h] = rt.presented(&ids[99]).expect("the one it is on").0;
    assert!(y > 0.0 && y + h <= 900.0, "at {y}");
}

#[test]
fn a_line_doesnt_flicker() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    let says = |rt: &Runtime<App>| {
        let s = &rt.state;
        let agent = s.screens.panel.agents.find(&bot(), "A").unwrap();
        list::line(s, &agent.lane).words
    };
    let set = |rt: &mut Runtime<App>, kind: &str| {
        let one = doing(agent("shop", "A", "One", "working", 1), is(kind));
        hear(rt, list(None, vec![one]));
    };
    set(&mut rt, "writing");
    pass(&mut rt, 1.0, 1.1);
    assert_eq!(says(&rt), "writing");
    // The first change shows at once, the next waits for the line to have stood a second.
    set(&mut rt, "compacting");
    pass(&mut rt, 1.2, 1.3);
    let second = says(&rt);
    assert_ne!(second, "writing");
    set(&mut rt, "writing");
    pass(&mut rt, 1.4, 2.0);
    assert_eq!(says(&rt), second);
    pass(&mut rt, 2.1, 2.5);
    assert_eq!(says(&rt), "writing");
    // A thought between two steps is no news.
    pass(&mut rt, 3.6, 3.7);
    set(&mut rt, "thinking");
    pass(&mut rt, 3.8, 4.1);
    assert_eq!(says(&rt), "writing");
    set(&mut rt, "writing");
    pass(&mut rt, 4.2, 5.5);
    assert_eq!(says(&rt), "writing");
    set(&mut rt, "thinking");
    pass(&mut rt, 5.6, 6.6);
    assert_eq!(says(&rt), "thinking");
}

#[test]
fn an_agent_on_a_dead_machine_says_so() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    let den = |rt: &mut Runtime<App>, status: &str| {
        let den = Machine {
            id: "den".into(),
            name: "den".into(),
            status: status.into(),
            ..Machine::default()
        };
        rt.update(|s, _| s.apply(Event::Machines(vec![den])));
    };
    let says = |rt: &Runtime<App>| {
        let lane = &rt.state.screens.panel.agents.find(&bot(), "A").unwrap().lane;
        list::line(&rt.state, lane).words
    };
    den(&mut rt, "online");
    hear(&mut rt, list(None, vec![agent("shop", "A", "One", "working", 1)]));
    pass(&mut rt, 1.0, 1.2);
    let before = says(&rt);
    // The machine goes and comes back with no other word from the hub.
    den(&mut rt, "offline");
    pass(&mut rt, 10.0, 10.2);
    assert_eq!(says(&rt), "its machine is offline");
    den(&mut rt, "online");
    pass(&mut rt, 20.0, 23.0);
    assert_eq!(says(&rt), before);
    den(&mut rt, "offline");
    pass(&mut rt, 30.0, 30.2);
    let s = &rt.state;
    let lane = &s.screens.panel.agents.find(&bot(), "A").unwrap().lane;
    assert!(list::offline(s, lane));
    assert_eq!(list::line(s, lane).words, "its machine is offline");
    assert_eq!(
        list::mark(&Status::Working, false, true),
        crate::glyph::Glyph::Paused
    );
}

#[test]
fn its_width_is_the_persons_and_leaves_the_chat_room() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    let wide = |rt: &Runtime<App>| rt.presented("panel").map(|p| p.0[2]);
    assert_eq!(wide(&rt), Some(420.0));
    let [x, y, w, h] = rt.presented("panel.edge").unwrap().0;
    let (x, y) = (x + w / 2.0, y + h / 2.0);
    rt.pointer_down(x, y);
    rt.pointer_move(x - 60.0, y);
    rt.pointer_up(x - 60.0, y);
    pass(&mut rt, 1.0, 1.2);
    assert_eq!(wide(&rt), Some(480.0));
    assert!(rt.state.shell.kept("panel").unwrap().contains("480"));
    rt.pointer_down(x - 60.0, y);
    rt.pointer_move(0.0, y);
    rt.pointer_up(0.0, y);
    pass(&mut rt, 2.0, 2.2);
    let side = rt.state.shell.width;
    assert_eq!(wide(&rt), Some((1400.0 - side - 360.0_f32).min(800.0)));
}

#[test]
fn a_small_window_shows_it_only_when_asked() {
    let (mut rt, _sent) = window((900.0, 700.0));
    assert!(rt.presented("panel").is_none());
    press(&mut rt, "panel.show", 1.0);
    assert!(rt.presented("panel").is_some());
    // That was for this window: what the person keeps is as before.
    assert!(rt.state.shell.kept("panel").is_none());
    rt.set_viewport((1400.0, 900.0), 1.0);
    pass(&mut rt, 2.0, 2.5);
    assert!(rt.presented("panel").is_some());
    rt.set_viewport((900.0, 700.0), 1.0);
    pass(&mut rt, 3.0, 3.5);
    assert!(rt.presented("panel").is_none());
}

#[test]
fn the_repositorys_other_work_is_listed_once() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    let raw = r#"{"items":[
        {"id":"T1","kind":"task","title":"Its own","state":"running","projectRef":{"machineId":"devbox","projectId":"shop"}},
        {"id":"T2","kind":"task","title":"Another bot's","state":"running","projectRef":{"machineId":"devbox","projectId":"docs"}},
        {"id":"T3","kind":"task","title":"Over","state":"done","projectRef":{"machineId":"devbox","projectId":"docs"}},
        {"id":"C1","kind":"claim","title":"Mine","state":"active","owner":{"kind":"human_session","keyId":"k","label":"laptop"}}
    ]}"#;
    let items: Vec<Item> = WorkIn::wire(Json::parse_str(raw).unwrap()).unwrap().items;
    assert_eq!(items.len(), 4);
    hear(&mut rt, list(None, Vec::new()));
    hear(&mut rt, Heard::Also(bot(), Ok(items)));
    pass(&mut rt, 1.0, 1.2);
    press(&mut rt, "panel.repo", 2.0);
    let y = |id: &str| rt.presented(&format!("also.{id}")).map(|p| p.0[1]);
    assert!(y("C1").is_some() && y("C1") < y("T2"));
    assert!(y("T1").is_none() && y("T3").is_none());
}

#[test]
fn nothing_is_drawn_while_nothing_happens() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    hear(&mut rt, list(None, vec![agent("shop", "A", "One", "queued", 1)]));
    pass(&mut rt, 1.0, 3.0);
    for i in 0..20 {
        let now = 4.0 + f64::from(i);
        rt.update_if(|s, tx| {
            let drawn = crate::poll(s, now, tx);
            assert!(!drawn, "drawn again at {now}");
            drawn
        });
    }
}

const FORBIDDEN: &str = "forbidden";

fn refused(code: &str) -> link::conn::CallError {
    link::conn::CallError { code: code.into(), message: "no".into(), fix: None, reason: None }
}

/// An agent of an order at work, its page open.
fn at_its_page() -> (Runtime<App>, Receiver<Told>) {
    let (mut rt, sent) = window((1400.0, 900.0));
    let mut one = agent("shop", "T1", "Receipts", "working", 1);
    one.of.order = Some("W1".into());
    hear(&mut rt, list(None, vec![one, agent("shop", "T2", "Other", "working", 2)]));
    rt.update(|s, tx| go(s, Place::Agent(bot(), "T1".into()), tx));
    pass(&mut rt, 1.0, 1.5);
    told(&sent);
    (rt, sent)
}

fn key(rt: &mut Runtime<App>, key: Key, cmd: bool, now: f64) {
    let mods = rune::Mods { cmd, ctrl: cmd, ..rune::Mods::default() };
    rt.key(KeyEvent { key, mods });
    pass(rt, now, now + 0.3);
}

/// What was asked of the hub, for a steer: its words, whether at once, and its request.
fn steered(sent: &Receiver<Told>) -> Vec<(String, bool, String)> {
    let one = |c: Told| match c {
        Told::Ask(Any::Agents(Ask::Steer { task, text, now, request })) => {
            assert_eq!(task, "T1");
            Some((text, now, request))
        }
        _ => None,
    };
    sent.try_iter().filter_map(one).collect()
}

fn steer(id: &str, stage: &str, text: &str) -> Box<agents::Steer> {
    let raw = format!(
        r#"{{"id":"{id}","stage":"{stage}","text":"{text}","mode":"queue","by":{{"kind":"human"}},
        "queuedAt":"2026-10-19T09:05:00.000Z","target":{{"taskId":"T1"}}}}"#
    );
    Box::new(agents::Steer::wire(Json::parse_str(&raw).unwrap()).unwrap())
}

#[test]
fn an_agent_is_steered_and_the_words_taken_back() {
    let (mut rt, sent) = at_its_page();
    press(&mut rt, steer::FIELD, 2.0);
    rt.paste("Use the store's zone");
    pass(&mut rt, 2.5, 2.8);
    press(&mut rt, "steer.send", 3.0);
    let asked = steered(&sent);
    assert_eq!((asked.len(), &*asked[0].0, asked[0].1), (1, "Use the store's zone", false));
    // On its way: a second press sends nothing.
    key(&mut rt, Key::Enter, false, 3.6);
    assert!(steered(&sent).is_empty());
    hear(&mut rt, Heard::Steered(asked[0].2.clone(), Ok(steer("S4", "queued", &asked[0].0))));
    pass(&mut rt, 4.0, 4.5);
    assert!(rt.state.screens.panel.steers["T1"].edit.text.is_empty());
    press(&mut rt, "steer.back.S4", 5.0);
    assert_eq!(told(&sent), [r#"TakeBack("S4")"#]);
    assert!(rt.presented("steer.back.S4").is_none(), "asked once");
    hear(&mut rt, Heard::TookBack("S4".into(), Ok(steer("S4", "withdrawn", "Use the store's zone"))));
    pass(&mut rt, 6.0, 6.5);
    assert!(rt.presented("steer.S4").is_some(), "it says that it was withdrawn");
    assert!(rt.presented("steer.back.S4").is_none());
}

#[test]
fn a_steer_that_may_have_arrived_is_sent_again_as_the_same_one() {
    let (mut rt, sent) = at_its_page();
    press(&mut rt, steer::FIELD, 2.0);
    rt.paste("Stop and wait");
    key(&mut rt, Key::Enter, true, 2.5);
    let first = steered(&sent).remove(0);
    assert!(first.1, "with the key held it stops the step");
    hear(&mut rt, Heard::Steered(first.2.clone(), Err(refused("timeout"))));
    pass(&mut rt, 3.0, 3.3);
    assert_eq!(rt.state.screens.panel.steers["T1"].edit.text, "Stop and wait");
    key(&mut rt, Key::Enter, true, 3.5);
    assert_eq!(steered(&sent), std::slice::from_ref(&first));
    // Refused, it never arrived: the next is another.
    hear(&mut rt, Heard::Steered(first.2.clone(), Err(refused(FORBIDDEN))));
    pass(&mut rt, 4.0, 4.3);
    key(&mut rt, Key::Enter, true, 4.5);
    assert_ne!(steered(&sent)[0].2, first.2);
}

#[test]
fn words_not_sent_yet_outlive_the_page() {
    let (mut rt, _sent) = at_its_page();
    press(&mut rt, steer::FIELD, 2.0);
    rt.paste("Half a thought");
    pass(&mut rt, 2.5, 2.8);
    for (at, id) in [(3.0, "T2"), (4.0, "T1")] {
        rt.update(|s, tx| go(s, Place::Agent(bot(), id.into()), tx));
        pass(&mut rt, at, at + 0.5);
    }
    assert_eq!(rt.state.screens.panel.steers["T1"].edit.text, "Half a thought");
}

#[test]
fn an_agent_is_stopped_and_its_page_reads_how_it_ended() {
    let (mut rt, sent) = at_its_page();
    press(&mut rt, "page.stop", 2.0);
    press(&mut rt, "page.stop", 3.0);
    assert_eq!(told(&sent), [r#"Stop("T1")"#], "once, and with no question before it");
    hear(&mut rt, Heard::Stopped("T1".into(), Some(refused(FORBIDDEN))));
    pass(&mut rt, 3.6, 3.9);
    assert!(rt.state.toast.is_some(), "it says that it couldn't");
    press(&mut rt, "page.stop", 4.0);
    assert_eq!(told(&sent), [r#"Stop("T1")"#]);
    hear(&mut rt, Heard::Stopped("T1".into(), None));
    pass(&mut rt, 5.0, 5.5);
    // It isn't at work whatever the list still says: how it ended is read.
    let reads = told(&sent);
    assert!(reads.len() == 1 && reads[0].contains(r#"task: Some("T1")"#), "{reads:?}");
    assert!(rt.presented("page.stop").is_none());
    assert!(rt.presented(steer::DOCK).is_none());
}

#[test]
fn a_question_in_a_report_takes_no_answer() {
    let (mut rt, sent) = at_its_page();
    rt.update(|s, tx| go(s, Place::Agent(bot(), "T9".into()), tx));
    let task = r#"{"task":{"taskId":"T9","projectRef":{"machineId":"devbox","projectId":"shop"},"workstreamId":"W1",
        "title":"Receipts","kind":"write","state":"done","result":{"at":"2026-10-19T09:30:00.000Z","status":"done",
        "tail":"Two are free. Which one?","parts":[{"start":0,"end":13},{"start":14,"end":24,
        "block":{"v":1,"kind":"ask","question":"Which one?","options":["The first","The second"]}}]}}}"#;
    let task = agents::TaskOut::wire(Json::parse_str(task).unwrap()).expect("a run").task;
    hear(&mut rt, Heard::Task("T9".into(), Ok(Box::new(task.into()))));
    pass(&mut rt, 2.0, 2.5);
    assert!(says(&rt, "Which one?") && says(&rt, "The first") && says(&rt, "The second"));
    assert!(!says(&rt, "Dismiss"), "there is nothing of the chat's to put away");
    sent.try_iter().count();
    press(&mut rt, "report.T9.1.0", 3.0);
    let went: Vec<_> = sent.try_iter().filter(|c| matches!(c, Told::Send { .. })).collect();
    assert!(went.is_empty(), "nothing is said in the chat: {went:?}");
}

#[test]
fn a_page_stands_at_once_where_the_list_was() {
    let (mut rt, _sent) = in_env((1400.0, 900.0), Env::new(false, 1.0));
    hear(&mut rt, list(None, vec![agent("shop", "T1", "Receipts", "working", 1), agent("shop", "T2", "Other", "working", 2)]));
    pass(&mut rt, 1.0, 1.5);
    // Neither fades out through the other's words.
    let fading = |rt: &Runtime<App>, key: &str| rt.elements().iter().any(|e| e.exiting && e.key.as_deref() == Some(key));
    let click = |rt: &mut Runtime<App>, key: &str| {
        let [x, y, w, h] = rt.presented(key).unwrap().0;
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        rt.frame(0.02);
    };
    click(&mut rt, "a.T1");
    assert!(rt.presented("page.back").is_some() && !fading(&rt, "a.T2"));
    click(&mut rt, "page.back");
    assert!(rt.presented("a.T2").is_some() && !fading(&rt, "page.back"));
}

#[test]
fn an_old_order_makes_only_the_rows_in_sight() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    rt.update(|s, tx| go(s, Place::Order(bot(), "W1".into()), tx));
    pass(&mut rt, 1.0, 1.5);
    let lane = |id: &str, role: &str, status: &str| {
        format!(r#"{{"laneId":"{id}","taskId":"{id}","title":"{id}","role":"{role}","status":"{status}"}}"#)
    };
    let done: Vec<String> = (0..1200).map(|i| lane(&format!("E{i}"), "implementer", "done")).collect();
    let order = format!(
        r#"{{"order":{{"workstreamId":"W1","title":"Receipts","state":"open","phase":"working","settled":1200,"total":1201,"needsYou":0,"prs":[],
        "projectRef":{{"machineId":"devbox","projectId":"shop"}},"lanes":[{},{},{}]}},"doneLanes":[{}],"steers":[]}}"#,
        lane("L", "lead", "working"),
        lane("T1", "implementer", "working"),
        lane("E0", "implementer", "done"),
        done.join(","),
    );
    let order = agents::OrderPage::wire(Json::parse_str(&order).unwrap()).unwrap();
    hear(&mut rt, Heard::Order("W1".into(), Ok(Box::new(order))));
    pass(&mut rt, 2.0, 2.5);
    let made = rt.elements().iter().filter(|e| e.key.as_deref().is_some_and(|k| k.starts_with("order.E"))).count();
    assert!((20..100).contains(&made), "{made} rows are made");
    assert!(rt.presented("order.T1").is_some() && rt.presented("order.L").is_none(), "its lead isn't one of them");
    let top = |key: &str| rt.presented(key).unwrap().0[1];
    assert!(top("order.T1") < top("order.E0") && top("order.E0") < top("order.E1"), "each once, and those at work first");
}

#[test]
fn escape_leaves_the_page_then_the_panel() {
    let (mut rt, sent) = at_its_page();
    press(&mut rt, steer::FIELD, 2.0);
    key(&mut rt, Key::Escape, false, 3.0);
    assert!(rt.state.screens.panel.page.is_none());
    assert!(rt.presented("panel").is_some());
    assert_eq!(told(&sent), ["Open(None)"]);
    key(&mut rt, Key::Escape, false, 4.0);
    assert!(rt.presented("panel").is_none());
}

#[test]
fn a_name_in_words_opens_what_it_names() {
    let (mut rt, _sent) = at_its_page();
    let mut went = Vec::new();
    for to in ["T2", "W1", "https://x.dev", "Tea"] {
        rt.update(|s, tx| went.push(follow(s, to, tx)));
    }
    assert_eq!(went, [true, true, false, false]);
    let page = rt.state.screens.panel.page.as_ref().unwrap();
    assert_eq!((&*page.id, page.order), ("W1", true));
}

fn escape(rt: &mut Runtime<App>, now: f64) {
    rt.key(KeyEvent {
        key: Key::Escape,
        mods: Default::default(),
    });
    pass(rt, now, now + 0.5);
}

#[test]
fn escape_after_a_press_in_the_panel_is_the_panels() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    press(&mut rt, "panel.Shipping", 1.0);
    escape(&mut rt, 2.0);
    assert!(frame::on_show(&rt.state).is_none());
}

#[test]
fn the_capsule_counts_the_agents_and_opens_their_card() {
    let (mut rt, sent) = window((1400.0, 900.0));
    assert!(rt.presented(lanes::BAND).is_some());
    assert!(rt.presented(lanes::PILL).is_none(), "nothing to say, nothing drawn");
    let rows = vec![
        agent("shop", "A", "Waits its turn", "queued", 1),
        agent("shop", "B", "Works", "working", 2),
        agent("shop", "C", "Needs me", "waiting", 3),
        agent("shop", "D", "Over", "done", 4),
        agent("other", "E", "Elsewhere", "working", 5),
    ];
    hear(&mut rt, list(None, rows));
    pass(&mut rt, 1.0, 1.5);
    let said = "who wants attention first, the finished and others' not at all";
    assert_eq!(lanes::ids(&rt.state), ["C", "B", "A"], "{said}");
    press(&mut rt, lanes::PILL, 2.0);
    let y = |rt: &Runtime<App>, id: &str| rt.presented(&format!("l.{id}")).unwrap().0[1];
    assert!(y(&rt, "C") < y(&rt, "B") && y(&rt, "B") < y(&rt, "A"));
    // Escape closes the card and not the panel, and a choice opens the agent there.
    escape(&mut rt, 3.0);
    assert!(rt.presented("l.B").is_none() && frame::on_show(&rt.state).is_some());
    press(&mut rt, lanes::PILL, 4.0);
    press(&mut rt, "l.B", 5.0);
    assert!(rt.presented("l.B").is_none());
    assert_eq!(super::agent(&rt.state), Some("B"));
    // The last of them is over: the card goes, and so does the capsule.
    press(&mut rt, lanes::PILL, 6.0);
    hear(&mut rt, list(None, Vec::new()));
    pass(&mut rt, 7.0, 8.0);
    assert!(!rt.state.screens.panel.card && rt.presented(lanes::PILL).is_none());
    drop(sent);
}

#[test]
fn messages_between_agents_are_counted_where_the_hub_can() {
    let (mut rt, sent) = window((1400.0, 900.0));
    told(&sent);
    rt.update(|s, _| s.features = vec!["agent_messages".into()]);
    pass(&mut rt, 1.0, 1.5);
    assert_eq!(told(&sent), ["Letters(true)"]);
    hear(&mut rt, Heard::Letters(bot(), 1204));
    pass(&mut rt, 2.0, 2.5);
    assert!(rt.presented(lanes::PILL).is_none(), "they alone are nothing to act on");
    hear(&mut rt, list(None, vec![agent("shop", "B", "Works", "working", 2)]));
    pass(&mut rt, 3.0, 3.5);
    press(&mut rt, lanes::PILL, 4.0);
    press(&mut rt, "lanes.dms", 5.0);
    assert_eq!(frame::on_show(&rt.state), Some(Tab::History));
}

#[test]
fn a_red_main_is_said_with_no_agents_too() {
    let (mut rt, _sent) = window((1400.0, 900.0));
    rt.update(|s, _| s.turns.entry(bot()).or_default().warning = Some("`e2e` is red on main".into()));
    pass(&mut rt, 1.0, 1.5);
    let wide = |rt: &Runtime<App>| rt.presented(lanes::PILL).expect("the pill").0[2];
    // Alone in it, a dot would say nothing.
    let words = wide(&rt);
    assert!(words > 120.0, "{words} wide");
    press(&mut rt, lanes::PILL, 2.0);
    assert!(rt.presented("lanes.card").is_some());
    press(&mut rt, lanes::PILL, 3.0);
    hear(&mut rt, list(None, vec![agent("shop", "A", "Works", "working", 1)]));
    pass(&mut rt, 4.0, 4.5);
    assert!(wide(&rt) < words, "{} wide", wide(&rt));
}

fn pin(id: &str, words: &str) -> agents::Pin {
    let raw = format!(
        r#"{{"messageId":"{id}","author":"lead","text":"{words}","createdAt":"2026-10-19T08:00:00Z",
        "pinnedAt":"2026-10-19T09:00:00Z","pinnedBy":{{"personId":"ada","name":"Ada"}}}}"#
    );
    Wire::wire(Json::parse_str(&raw).unwrap()).unwrap()
}

#[test]
fn a_pin_opens_the_chat_at_it_and_comes_off_in_the_list() {
    let (mut rt, sent) = window((1400.0, 900.0));
    assert_eq!(pins::is(&rt.state, &bot(), "m1"), None);
    told(&sent);
    // Only a hub that keeps them is asked.
    rt.update(|s, _| s.features = vec!["chat_find_pins".into(), "names".into()]);
    pass(&mut rt, 1.0, 1.5);
    assert_eq!(told(&sent), ["Pins(true)"]);
    assert!(rt.presented("panel.Pinned").is_none(), "no tab until it is asked for");
    hear(&mut rt, Heard::Pins(bot(), Ok(vec![pin("m2", "Ask T4 first"), pin("m1", "Ship on Friday")])));
    assert_eq!(pins::is(&rt.state, &bot(), "m1"), Some(true));
    assert_eq!(pins::is(&rt.state, &bot(), "m3"), Some(false));
    let named = sent.try_iter().any(|c| format!("{c:?}").contains(r#"Name(["T4"])"#));
    assert!(named, "what a pin names is asked for");
    rt.update(|s, tx| go(s, Place::Tab(bot(), Tab::Pinned), tx));
    pass(&mut rt, 2.0, 2.5);
    told(&sent);
    // Unpin stands where the time was, at the row's end.
    let at = |key: &str| rt.presented(key).unwrap().0;
    let ([x, _, w, _], [off, _, wide, _]) = (at("pin.m1"), at("pin.m1/off"));
    assert_eq!(off + wide, x + w - 6.0);
    press(&mut rt, "pin.m1/off", 3.0);
    assert_eq!(told(&sent), [format!("{:?}", Ask::Pin { bot: bot(), message: "m1".into(), pinned: false })]);
    assert_eq!(rt.state.screens.chat.goto, None, "taking it off opens nothing");
    press(&mut rt, "pin.m1", 4.0);
    assert_eq!(rt.state.screens.chat.goto.as_deref(), Some("m1"));
    let why = link::conn::CallError {
        code: "conflict".into(),
        message: "This chat already has 50 pinned messages.".into(),
        fix: Some("Unpin one first.".into()),
        reason: None,
    };
    hear(&mut rt, Heard::NotPinned { pinned: true, why });
    assert_eq!(rt.state.toast.as_ref().unwrap().title(), "Couldn’t pin the message");
    // Another chat's pins aren't this one's.
    let other = BotId { project: "till".into(), ..bot() };
    hear(&mut rt, Heard::Pins(other, Ok(Vec::new())));
    assert_eq!(pins::is(&rt.state, &bot(), "m1"), None);
}

/// The page of a simple bot, asked for what each line of `waits` is: a message as the hub has it.
fn simple(waits: &[&str]) -> (Runtime<App>, Receiver<Told>) {
    let (mut rt, sent) = window((1400.0, 1200.0));
    rt.update(|s, _| {
        s.me.id = "ada".into();
        s.shell.now = Some(Time::parse("2026-10-19T09:00:00Z").unwrap().0);
        s.bots[0].simple = true;
    });
    pass(&mut rt, 1.0, 1.5);
    let expected = ["Simple(true)", r#"show Some(("shop", false))"#, "Also(false)"];
    assert_eq!(told(&sent)[2..], expected, "none of its agents are read");
    hear(&mut rt, Heard::Waiting(bot(), Ok(waiting(waits))));
    hear(&mut rt, Heard::Coming(bot(), Ok(Vec::new())));
    hear(&mut rt, Heard::Orders(bot(), Vec::new()));
    pass(&mut rt, 2.0, 2.5);
    (rt, sent)
}

fn waiting(lines: &[&str]) -> Vec<agents::Waits> {
    let one = |(i, more): (usize, &&str)| {
        let i = i + 1;
        format!(r#"{{"messageId":"m{i}","seq":{i},"author":"lead","state":"final","createdAt":"2026-10-19T08:00:00Z",{more}}}"#)
    };
    let all: Vec<String> = lines.iter().enumerate().map(one).collect();
    agents::Waits::all(Json::parse_str(&format!("[{}]", all.join(","))).unwrap())
}

/// The keys on the page that begin so, from the top.
fn lines(rt: &Runtime<App>, begin: &str) -> Vec<String> {
    let all = rt.elements().into_iter().filter(|e| !e.exiting).filter_map(|e| e.key);
    let mut all: Vec<_> = all.filter(|k| k.starts_with(begin)).collect();
    all.dedup();
    all.sort_by(|a, b| rt.presented(a).unwrap().0[1].total_cmp(&rt.presented(b).unwrap().0[1]));
    all
}

fn says(rt: &Runtime<App>, words: &str) -> bool {
    rt.elements().iter().any(|e| !e.exiting && e.text.as_deref().is_some_and(|t| t.contains(words)))
}

const ASK: &str = r#""text":"Two are free. Which one?","parts":[{"start":0,"end":13},{"start":14,"end":24,
    "block":{"v":1,"kind":"ask","question":"Which one?","options":["The first","The second"]}}]"#;

#[test]
fn a_simple_bot_shows_what_it_needs_from_this_person() {
    let (mut rt, sent) = simple(&[
        ASK,
        r#""for":{"personId":"bo","name":"Bo"},"text":"Bo, when?""#,
        r#""text":"","remembered":{"scope":"project","text":"No nuts","hold":"waiting"}"#,
        r#""text":"","item":{"kind":"command_approval","requestId":"Q1","machineId":"den","state":"open","gated":{"argv":["ls"],"class":"money","reason":"Look around"}}"#,
        r#""text":"**Today** or tomorrow?""#,
    ]);
    // The cards first, then the questions. Bo's isn't for Ada, and the memory waits for an admin.
    let rows = |rt: &Runtime<App>| lines(rt, "simple.m").into_iter().filter(|k| k.matches('.').count() == 2).collect::<Vec<_>>();
    assert_eq!(rows(&rt), ["simple.m4.0", "simple.m1.1", "simple.m5.0"]);
    assert!(says(&rt, "Needs you (3)") && says(&rt, "Two are free.") && says(&rt, "Today or tomorrow?"));
    assert!(rt.presented("panel.Agents").is_none(), "it has no tabs");
    let asked = |sent: &Receiver<Told>| sent.try_iter().any(|c| matches!(c, Told::Ask(Any::Settings(_))));
    assert!(asked(&sent), "whether the person is an admin");
    let about = link::calls::settings::About { version: String::new(), admin: true, without: Vec::new() };
    rt.update(|s, _| crate::screens::settings::heard(s, link::calls::settings::Heard::About(about)));
    pass(&mut rt, 3.0, 3.5);
    assert_eq!(rows(&rt)[0], "simple.m3.0");
    // One without answers of its own is answered in the chat.
    press(&mut rt, "simple.m5.0.go", 4.0);
    assert_eq!(rt.state.screens.chat.goto.as_deref(), Some("m5"));
}

#[test]
fn a_simple_bots_question_is_answered_or_put_away() {
    let (mut rt, sent) = simple(&[ASK]);
    told(&sent);
    press(&mut rt, "simple.m1.1.off", 3.0);
    press(&mut rt, "simple.m1.1.1", 4.0);
    let away = Ask::Dismiss { bot: bot(), message: "m1".into(), part: 1 };
    assert_eq!(told(&sent), [format!("{away:?}")], "and no answer to one on its way out");
    hear(&mut rt, Heard::NotDismissed(refused("offline")));
    pass(&mut rt, 5.0, 5.5);
    assert_eq!(rt.state.toast.as_ref().unwrap().title(), "Couldn’t dismiss that question");
    sent.try_iter().count();
    press(&mut rt, "simple.m1.1.1", 6.0);
    press(&mut rt, "simple.m1.1.0", 7.0);
    let said = sent.try_iter().filter_map(|c| match c {
        Told::Send { say, .. } => say.reply_to.map(|to| (say.text, to.id, to.part)),
        _ => None,
    });
    let said: Vec<_> = said.collect();
    assert_eq!(said, [("The second".into(), "m1".into(), 1)], "once, whatever is pressed while it goes");
}

#[test]
fn a_simple_bot_shows_what_comes_and_what_it_works_on() {
    let (mut rt, _sent) = simple(&[]);
    assert!(says(&rt, "Nothing pending") && says(&rt, "Ask shop to build a small tool"));
    let task = |id: &str, more: &str| format!(r#"{{"automationId":"{id}","name":"{id}","prompt":"Words of {id}"{more}}}"#);
    let all = [
        task("later", r#","nextRunAt":"2026-12-24T09:00:00Z""#),
        task("next", r#","nextRunAt":"2026-10-20T09:00:00Z","schedule":{"cron":"0 9 * * *","tz":"UTC"}"#),
        task("paused", r#","nextRunAt":"2026-10-20T08:00:00Z","paused":true"#),
        task("watches", r#","nextRunAt":"2026-10-20T08:00:00Z","watch":{"kind":"main_ci","every":"15m"}"#),
        task("hooked", ""),
    ];
    let all = format!(r#"{{"automations":[{}]}}"#, all.join(","));
    let all = link::calls::automations::ListOut::wire(Json::parse_str(&all).unwrap()).unwrap();
    hear(&mut rt, Heard::Coming(bot(), Ok(all.automations)));
    let order = |id: &str, name: &str, state: &str| {
        format!(
            r#"{{"workstreamId":"{id}","projectRef":{{"machineId":"devbox","projectId":"shop"}},"title":"{name}","state":"{state}",
            "phase":"","lanes":[],"prs":[],"settled":0,"total":0,"needsYou":0}}"#
        )
    };
    let orders = [order("W1", "Compare quotes", "open"), order("W2", "Old", "done")].join(",");
    let orders = format!(r#"{{"orders":[{orders}]}}"#);
    let orders = agents::BoardIn::wire(Json::parse_str(&orders).unwrap()).unwrap().orders;
    hear(&mut rt, Heard::Orders(bot(), orders));
    pass(&mut rt, 3.0, 3.5);
    assert!(!says(&rt, "Nothing pending") && says(&rt, "Tomorrow"));
    let shown = lines(&rt, "simple.");
    let shown: Vec<_> = shown.iter().filter(|k| ["W1", "W2", "next", "later", "paused", "watches", "hooked"].iter().any(|x| k.ends_with(x))).collect();
    assert_eq!(shown, ["simple.W1", "simple.next", "simple.later"], "in the order they come");
    press(&mut rt, "simple.next", 4.0);
    assert!(says(&rt, "Words of next") && rt.presented("simple.next.set").is_some());
    // Asked before the link was up, at every start: read again by now, so nothing is wrong.
    hear(&mut rt, Heard::Waiting(bot(), Err(refused("offline"))));
    hear(&mut rt, Heard::Coming(bot(), Err(refused("disconnected"))));
    hear(&mut rt, Heard::NoOrders(bot(), refused("offline")));
    rt.update(|s, _| crate::screens::sessions::heard(s, screens::Heard::Listed(bot(), Err(refused("offline")))));
    pass(&mut rt, 4.6, 4.9);
    assert!(!says(&rt, "Some requests couldn’t load. Check the chat.") && !says(&rt, "Some tasks couldn’t load."));
    assert!(rt.presented("simple.later").is_some());
    // What was read stays when it can't be read again, and is said so.
    hear(&mut rt, Heard::Coming(bot(), Err(refused("internal"))));
    pass(&mut rt, 5.0, 5.5);
    assert!(says(&rt, "Some tasks couldn’t load.") && rt.presented("simple.later").is_some());
}

#[test]
fn what_a_simple_bot_keeps_has_a_way_back() {
    let (mut rt, sent) = simple(&[]);
    rt.update(|s, _| s.features = vec!["chat_find_pins".into()]);
    hear(&mut rt, Heard::Pins(bot(), Ok(vec![pin("m2", "Friday")])));
    pass(&mut rt, 3.0, 3.5);
    for by_key in [false, true] {
        press(&mut rt, "simple.Pinned", 4.0);
        assert!(rt.presented("pin.m2").is_some());
        if by_key { escape(&mut rt, 5.0) } else { press(&mut rt, "simple.back", 5.0) }
        assert!(rt.presented("pin.m2").is_none() && rt.presented("simple.Pinned").is_some());
    }
    // A link to an agent of its shows the page, and nothing of the agent's is read.
    told(&sent);
    rt.update(|s, tx| go(s, Place::Agent(bot(), "T1".into()), tx));
    pass(&mut rt, 6.0, 6.5);
    assert!(rt.presented("simple.page").is_some() && told(&sent).is_empty());
}

/// The Macs of a workspace with one that lends its phone, as `phone` has it.
fn lending(phone: &str) -> screens::Heard {
    let raw = format!(
        r#"{{"machines":[{{"machineId":"oak","name":"Oak","online":true,"roles":[],"hostsOthers":false,"maxSessions":1,
        "sessionsLive":0,"hosts":[]}},{{"machineId":"den","name":"Den","online":true,"roles":[],"hostsOthers":false,
        "maxSessions":1,"sessionsLive":0,"hosts":[],"phone":{{"on":true,"checks":[],{phone}}}}}]}}"#
    );
    screens::Heard::Hosts(Ok(screens::hosts(Json::parse_str(&raw).unwrap()).unwrap()))
}

/// A bot's uses of a phone: one now, unless it is over, and one before.
fn borrowed(live: bool) -> screens::Heard {
    let one = |id: &str, more: &str| {
        format!(
            r#"{{"sessionId":"{id}","projectRef":{{"machineId":"devbox","projectId":"shop"}},"threadId":"t","kind":"ios",
            "phone":true,"purpose":"Pay with {id}","control":"agent","startedAt":"2026-10-19T09:00:00Z",{more}}}"#
        )
    };
    let over = r#""state":"recorded","endedAt":"2026-10-19T09:10:00Z""#;
    let raw = format!(
        r#"{{"waits":[],"retention":{{"retentionDays":3,"maxGbPerProject":2}},"sessions":[{},{}]}}"#,
        one("B1", if live { r#""state":"live""# } else { over }),
        one("B2", over)
    );
    screens::Heard::Listed(bot(), Ok(screens::listed(Json::parse_str(&raw).unwrap()).unwrap()))
}

fn hears(rt: &mut Runtime<App>, what: screens::Heard, now: f64) {
    rt.update(|s, _| crate::screens::sessions::heard(s, what));
    pass(rt, now, now + 0.3);
}

/// What the link was told of phones since the last look.
fn phoned(sent: &Receiver<Told>) -> Vec<String> {
    let one = |c: Told| match c {
        Told::Ask(Any::Screens(ask @ (screens::Ask::Hosts | screens::Ask::Phone(..)))) => Some(format!("{ask:?}")),
        _ => None,
    };
    sent.try_iter().filter_map(one).collect()
}

fn reads(rt: &Runtime<App>, words: &str) -> bool {
    rt.elements().iter().any(|e| e.text.as_deref().is_some_and(|t| t == words))
}

#[test]
fn the_phones_tab_comes_with_a_phone_and_reads_it_again_only_on_show() {
    let (mut rt, sent) = window((1400.0, 900.0));
    pass(&mut rt, 1.0, 1.5);
    assert!(phoned(&sent).is_empty(), "a hub without screens has no phones");
    rt.update(|s, _| s.features = vec!["browser_sessions".into()]);
    pass(&mut rt, 2.0, 30.0);
    assert_eq!(phoned(&sent), ["Hosts"], "once, for the tab");
    assert!(rt.presented("panel.Phone").is_none());
    hears(&mut rt, lending(r#""line":[]"#), 31.0);
    assert!(rt.presented("panel.Phone").is_some());
    press(&mut rt, "panel.Phone", 40.0);
    assert!(reads(&rt, "No iPhone plugged in") && reads(&rt, "Unplugged"));
    assert_eq!(phoned(&sent), ["Hosts"]);
    pass(&mut rt, 41.0, 61.0);
    assert_eq!(phoned(&sent), ["Hosts", "Hosts"], "every ten seconds");
    // One read that fails keeps what was known.
    let why = link::conn::CallError::offline();
    hears(&mut rt, screens::Heard::Hosts(Err(why)), 61.0);
    assert!(reads(&rt, "Unplugged"));
    // It stays while it is the open one, and says so without any.
    hears(&mut rt, screens::Heard::Hosts(Ok(Vec::new())), 61.5);
    assert!(reads(&rt, "No iPhone is turned on"));
    press(&mut rt, "panel.Agents", 62.0);
    phoned(&sent);
    pass(&mut rt, 63.0, 90.0);
    assert!(phoned(&sent).is_empty(), "nothing reads them off the tab");
    assert!(rt.presented("panel.Phone").is_none());
}

#[test]
fn a_phone_is_taken_handed_back_and_its_lend_ended() {
    let (mut rt, sent) = window((1400.0, 900.0));
    rt.update(|s, _| {
        s.features = vec!["browser_sessions".into()];
        frame::show(s, Tab::Phone);
    });
    let named = r#""name":"Ada's iPhone","connection":"usb""#;
    let lent = format!(r#"{named},"holder":{{"title":"Pay","sessionId":"B9"}},"line":[]"#);
    hears(&mut rt, lending(&lent), 1.0);
    assert!(reads(&rt, "Lent") && reads(&rt, "Pay"));
    assert!(rt.presented("phone.watch/den").is_none(), "another bot's can't be watched");
    phoned(&sent);
    press(&mut rt, "phone.use/den", 2.0);
    press(&mut rt, "phone.end/den", 3.0);
    assert_eq!(phoned(&sent), [r#"Phone("den", Use)"#], "one thing at a time");
    let mine = format!(r#"{{"on":true,"checks":[],{named},"holder":{{"title":"Ada","you":true,"person":true}},"line":[]}}"#);
    let answer = format!(r#"{{"next":"It is yours.","phone":{mine}}}"#);
    let answer = screens::Lent::wire(Json::parse_str(&answer).unwrap()).unwrap();
    hears(&mut rt, screens::Heard::Phone("den".into(), Ok(answer)), 4.0);
    assert_eq!(rt.state.toast.as_ref().map(|t| t.title()), Some("It is yours."));
    assert!(reads(&rt, "In use") && reads(&rt, "You"));
    assert!(rt.presented("phone.end/den").is_none());
    phoned(&sent);
    press(&mut rt, "phone.back/den", 5.0);
    assert_eq!(phoned(&sent), [r#"Phone("den", HandBack)"#]);
    let why = link::conn::CallError::offline();
    hears(&mut rt, screens::Heard::Phone("den".into(), Err(why)), 6.0);
    assert_eq!(rt.state.toast.as_ref().map(|t| t.title()), Some("Not done"));
    // Who waits leaves the line by the same word, and what the setup lacks goes before who has it.
    let waits = format!(r#"{named},"line":[{{"title":"Ada","you":true}}],"holder":{{"title":"Pay"}}"#);
    hears(&mut rt, lending(&waits), 7.0);
    assert!(rt.presented("phone.leave/den").is_some());
    // Nothing can be done without the hub.
    rt.update(|s, _| s.conn = Conn::Starting);
    pass(&mut rt, 8.0, 8.5);
    phoned(&sent);
    press(&mut rt, "phone.leave/den", 9.0);
    assert!(reads(&rt, "Lent") && phoned(&sent).is_empty());
}

#[test]
fn a_lends_screen_opens_in_the_phones_tab_and_not_among_the_agents() {
    let (mut rt, sent) = window((1400.0, 900.0));
    rt.update(|s, _| s.features = vec!["browser_sessions".into()]);
    pass(&mut rt, 1.0, 1.3);
    let held = r#""name":"Ada's iPhone","connection":"usb","holder":{"title":"Pay","sessionId":"B1"},"line":[]"#;
    hears(&mut rt, lending(held), 2.0);
    hears(&mut rt, borrowed(true), 3.0);
    assert!(rt.presented("screens.row.B2").is_none() && !reads(&rt, "Screens"), "the agents' tab leaves them out");
    phoned(&sent);
    press(&mut rt, "panel.Phone", 4.0);
    assert!(rt.presented("screens.row.B2").is_some() && rt.presented("screens.row.B1").is_none());
    press(&mut rt, "phone.watch/den", 5.0);
    assert_eq!(frame::on_show(&rt.state), Some(Tab::Phone));
    assert!(crate::screens::wide(&rt.state, Tab::Phone));
    // The agents' tab has its own list still, and this one its screen.
    rt.update(|s, _| frame::show(s, Tab::Agents));
    pass(&mut rt, 6.0, 6.5);
    assert!(!crate::screens::wide(&rt.state, Tab::Agents));
    rt.update(|s, _| frame::show(s, Tab::Phone));
    pass(&mut rt, 7.0, 7.5);
    assert!(crate::screens::wide(&rt.state, Tab::Phone));
    rt.update(frame::escape);
    pass(&mut rt, 8.0, 8.5);
    assert!(rt.presented("phone.watch/den").is_some(), "back to the phones");
    hears(&mut rt, borrowed(false), 9.0);
    assert!(rt.presented("phone.watch/den").is_none() && rt.presented("screens.row.B1").is_some());
    // A link to one opens its tab too.
    rt.update(|s, tx| {
        frame::show(s, Tab::Plan);
        go(s, Place::Live(bot(), "B2".into()), tx);
    });
    pass(&mut rt, 10.0, 10.5);
    assert_eq!(frame::on_show(&rt.state), Some(Tab::Phone));
}
