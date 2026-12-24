use link::calls::Heard as Any;
use link::calls::agents::{self, AgentsIn, Frame, Heard, Prompt, Told, WorkIn};
use link::calls::plan;
use link::calls::pulls;
use link::json::Json;
use link::model::{BotId, Conn, Event};
use link::wire::Wire;
use rune::Tx;
use ui::State;
use ui::screens::Place;
use ui::screens::panel::Tab;

use crate::fixture;

/// The bot in a fixture, with what the hub answers its panel.
pub fn load(s: &mut State, name: &str) {
    bare(s, name);
    for heard in answers(s, name) {
        s.apply(Event::Heard(Any::Agents(heard)));
    }
}

fn bare(s: &mut State, name: &str) {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or(name.into());
    *s = fixture::load(&name, "storefront");
}

/// What the hub answers the panel, in the fixture `FLEETD_FIXTURE` names, else in `name`.
pub fn answers(s: &State, name: &str) -> Vec<Heard> {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or(name.into());
    let bytes = fixture::read(&name);
    let json = Json::parse(&bytes).expect("JSON");
    let all = |key| json.get(key).and_then(Json::items).expect("a list");
    let live: Vec<Frame> = all("frames")
        .filter_map(|f| Frame::wire(f.get("frame")?))
        .collect();
    // What the fixture says the hub leaves out by now.
    let gone: Vec<String> = json
        .get("hidden")
        .and_then(Json::items)
        .into_iter()
        .flatten()
        .filter_map(|h| Some(h.get("where")?.get("laneId")?.str()?.into_owned()))
        .collect();
    let mut out = Vec::new();
    let tool = |c: &Json, name: &str| c.get("tool").and_then(Json::str).as_deref() == Some(name);
    let prompts = all("calls").filter(|c| tool(c, "prompt_get"));
    let prompts = prompts.filter_map(|c| c.get("outcome")?.get("output")?.get("prompts"));
    let titles: Vec<Prompt> = prompts
        .flat_map(|p| p.items().into_iter().flatten().collect::<Vec<_>>())
        .filter_map(Prompt::wire)
        .collect();
    for call in all("calls") {
        let asked = |key: &str| {
            let input = call.get("input").and_then(|i| i.get(key)?.str());
            input.unwrap_or_default().into_owned()
        };
        let tool = call.get("tool").and_then(Json::str).unwrap_or_default();
        let Some(got) = call.get("outcome").and_then(|o| o.get("output")) else {
            continue;
        };
        match &*tool {
            "agents_list" => {
                let mut rows = AgentsIn::wire(got).expect("agents").agents;
                // As the link does it: a lane's newest word is the feed's.
                for lane in live.iter().take(1).flat_map(|f| &f.lanes) {
                    if let Some(a) = rows.iter_mut().find(|a| a.lane.id == lane.id) {
                        a.lane.status = lane.status.clone();
                        a.lane.live = Some(lane.clone());
                    }
                }
                rows.retain(|a| !gone.contains(&a.lane.id));
                out.push(Heard::Agents {
                    of: None,
                    rows,
                    old: false,
                    ahead: 0,
                });
            }
            "work_list" => {
                let bot = s.open.clone().expect("a bot");
                let items = WorkIn::wire(got).expect("work").items;
                out.push(Heard::Also(bot, Ok(items)));
            }
            "orders_board" => {
                let board = agents::BoardIn::wire(got).expect("the board");
                out.push(Heard::Orders(s.open.clone().expect("a bot"), board.orders));
            }
            "agent_messages" if call.get("input").and_then(|i| i.get("taskId")).is_none() => {
                let total = got.get("total").and_then(Json::u64).unwrap_or(0);
                out.push(Heard::Letters(s.open.clone().expect("a bot"), total));
            }
            "order_get" => {
                let page = agents::OrderPage::wire(got).expect("an order");
                out.push(Heard::Order(asked("workstreamId"), Ok(Box::new(page))));
            }
            "task_get" => {
                let task = agents::TaskOut::wire(got).expect("a run").task;
                out.push(Heard::Task(
                    asked("taskId"),
                    Ok(Box::new(agents::Task::from(task))),
                ));
            }
            "agent_work" => out.push(Heard::Work {
                thread: asked("threadId"),
                before: None,
                work: Ok(agents::Work::wire(got).expect("work")),
            }),
            "chat_message_pins" => {
                let pins = agents::PinsIn::wire(got).expect("pins").pins;
                out.push(Heard::Pins(s.open.clone().expect("a bot"), Ok(pins)));
            }
            "session_prompt_get" => {
                let of = agents::ToldOut::wire(got).expect("a session").session;
                let prompts = titles.clone();
                out.push(Heard::Told(
                    asked("threadId"),
                    Ok(Box::new(Told { of, prompts })),
                ));
            }
            _ => {}
        }
    }
    out
}

/// What agent `id` wrote and got, as the hub keeps it.
fn letters(s: &State, name: &str) -> Vec<Event> {
    let mut out = Vec::new();
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or(name.into());
    let bytes = fixture::read(&name);
    let json = Json::parse(&bytes).expect("JSON");
    let bot = s.open.clone().expect("a bot");
    for call in json.get("calls").and_then(Json::items).expect("calls") {
        let of = call.get("input").and_then(|i| i.get("taskId")?.str());
        let got = call.get("outcome").and_then(|o| o.get("output"));
        let tool = call.get("tool").and_then(Json::str);
        if tool.as_deref() == Some("names_get") {
            let names = got.and_then(plan::Names::wire).expect("names").names;
            let names = names.into_iter().map(|n| (n.id, n.title)).collect();
            out.push(Event::Heard(Any::Plan(plan::Heard::Names(names))));
        }
        if tool.as_deref() == Some("agent_messages")
            && let Some((of, got)) = of.zip(got)
        {
            out.push(Event::Heard(Any::Plan(plan::Heard::Letters {
                bot: bot.clone(),
                of: Some(of.into_owned()),
                before: None,
                got: Ok(plan::Letters::wire(got).expect("messages")),
            })));
        }
    }
    out
}

/// The changes of files that a finished agent's page opens.
fn diffs() -> Vec<Event> {
    let bytes = fixture::read(&std::env::var("FLEETD_FIXTURE").unwrap_or("dms-relays".into()));
    let json = Json::parse(&bytes).expect("JSON");
    let calls = json.get("calls").and_then(Json::items).expect("calls");
    let calls = calls.filter(|c| c.get("tool").and_then(Json::str).as_deref() == Some("pr_diff"));
    let one = |c: Json| {
        let input = c.get("input")?;
        let path = input.get("path")?.str()?.into_owned();
        let diff = Wire::wire(c.get("outcome")?.get("output")?)?;
        let heard = pulls::Heard::Diff(Wire::wire(input)?, path, 0, Ok(diff));
        Some(Event::Heard(Any::Pulls(heard)))
    };
    calls.filter_map(one).collect()
}

/// The page of an agent or an order of the bot, with all that the hub answers it: `--at 0.8` has them.
fn page(s: &mut State, place: impl Fn(BotId, String) -> Place, id: &str) {
    load(s, "dms-relays");
    let bot = s.open.clone().expect("a bot");
    let mut tx = Tx::default();
    ui::screens::go(s, place(bot, id.into()), &mut tx);
    let mut later: Vec<(f64, Event)> = Vec::new();
    later.extend(letters(s, "dms-relays").into_iter().map(|e| (100.0, e)));
    for heard in answers(s, "dms-relays") {
        let at = match &heard {
            Heard::Agents { .. } => continue,
            // Where it worked is read off its task.
            Heard::Work { .. } => 200.0,
            // Once its dialog is open.
            Heard::Told(..) => 600.0,
            _ => 100.0,
        };
        later.push((at, Event::Heard(Any::Agents(heard))));
    }
    // Once its file is opened.
    later.extend(diffs().into_iter().map(|e| (600.0, e)));
    later.sort_by(|a, b| a.0.total_cmp(&b.0));
    fixture::answers(later);
}

/// The messages pinned in the chat, with the tab that has them all.
fn pins(s: &mut State) {
    load(s, "dms-relays");
    s.features.push("chat_find_pins".into());
    let bot = s.open.clone().expect("a bot");
    ui::screens::go(s, Place::Tab(bot, Tab::Pinned), &mut Tx::default());
}

fn offline(s: &mut State) {
    s.apply(Event::Conn(Conn::Offline {
        hub: "http://devbox:4790".into(),
        cloud: false,
        cause: Default::default(),
        retry_at: 0,
    }));
}

/// A scene's name begins with its part's: "panel-…".
pub const ALL: &[crate::Scene] = &[
    ("panel", |s| load(s, "typical")),
    ("panel-states", |s| load(s, "status-rows")),
    ("panel-many", |s| load(s, "many-agents")),
    ("panel-hero", |s| load(s, "showcase-hero")),
    ("panel-few", |s| load(s, "live-3")),
    ("panel-loading", |s| bare(s, "typical")),
    ("panel-empty", |s| {
        bare(s, "typical");
        s.apply(Event::Heard(Any::Agents(Heard::Agents {
            of: None,
            rows: Vec::new(),
            old: false,
            ahead: 0,
        })));
    }),
    ("panel-agent", |s| page(s, Place::Agent, "T1")),
    ("panel-order", |s| page(s, Place::Order, "W1")),
    ("panel-over", |s| page(s, Place::Agent, "T13")),
    ("panel-failed", |s| page(s, Place::Agent, "T14")),
    ("panel-pins", pins),
    ("panel-offline", |s| {
        load(s, "typical");
        offline(s);
    }),
];
