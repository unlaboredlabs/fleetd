use std::sync::mpsc::{Receiver, channel};

use link::calls::Ask as Any;
use link::calls::agents::{Activity, Agent, AgentsIn, Item, LiveIn, Now, Status, WorkIn};
use link::json::Json;
use link::model::{Bot, Command as Told, Conn, Event, Machine};
use link::wire::{Time, Wire};
use rune::{Env, Runtime};

use super::*;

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
    let mut rt = Runtime::new(s, crate::view, size, Env::new(true, 1.0));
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
