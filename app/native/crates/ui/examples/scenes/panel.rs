use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::mpsc::{Receiver, channel};

use link::calls::Heard as Any;
use link::calls::agents::{self, AgentsIn, Ask, Frame, Heard, Page, Prompt, Told, WorkIn};
use link::calls::automations;
use link::calls::files;
use link::calls::models;
use link::calls::plan;
use link::calls::pulls;
use link::calls::screens;
use link::json::Json;
use link::model::{BotId, Command, Conn, Event};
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
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or(name.into());
    let bytes = fixture::read(&name);
    seen(s, &Json::parse(&bytes).expect("JSON"));
}

/// The bot's live screens and those that ended, if the fixture has them.
fn seen(s: &mut State, json: &Json) {
    let bot = s.open.clone().expect("a bot");
    let calls = json.get("calls").and_then(Json::items).expect("calls");
    for call in
        calls.filter(|c| c.get("tool").and_then(Json::str).as_deref() == Some("browser_sessions"))
    {
        let whose = call
            .get("input")
            .and_then(|i| BotId::wire(i.get("projectRef")?));
        if whose.as_ref() == Some(&bot) {
            let got = call.get("outcome").and_then(|o| o.get("output"));
            let list = got.and_then(screens::listed).expect("screens");
            let heard = screens::Heard::Listed(bot.clone(), Ok(list));
            s.apply(Event::Heard(Any::Screens(heard)));
        }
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
            "chat_history"
                if call
                    .get("input")
                    .is_some_and(|i| i.get("waiting").is_some()) =>
            {
                let waits = got.get("messages").map(agents::Waits::all);
                out.push(Heard::Waiting(
                    s.open.clone().expect("a bot"),
                    Ok(waits.unwrap_or_default()),
                ));
            }
            "automation_list" => {
                let all = automations::ListOut::wire(got)
                    .expect("automations")
                    .automations;
                out.push(Heard::Coming(s.open.clone().expect("a bot"), Ok(all)));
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

/// The iPhones that Macs lend. `qa/phone.ts` makes the bot.
fn phone(s: &mut State) {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or("native-phone".into());
    *s = super::screens::load(&name);
    s.screen = ui::screens::Screen::Chat;
    let bot = s.open.clone().expect("a bot");
    ui::screens::go(s, Place::Tab(bot, Tab::Phone), &mut Tx::default());
}

/// A bot whose panel is one page. `qa/simple.ts` makes it.
fn simple(s: &mut State) {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or("native-simple".into());
    *s = fixture::load(&name, "Home");
    s.features
        .extend(["chat_find_pins", "browser_sessions"].map(String::from));
    let bot = s.open.clone().expect("a bot");
    let bytes = fixture::read(&name);
    let json = Json::parse(&bytes).expect("JSON");
    let of = |tool: &str| {
        let mut calls = json.get("calls").and_then(Json::items).expect("calls");
        let call = calls.find(|c| c.get("tool").and_then(Json::str).as_deref() == Some(tool));
        call.and_then(|c| c.get("outcome")?.get("output"))
            .expect("an answer")
    };
    seen(s, &json);
    let files = files::Listing::wire(of("artifacts_list")).expect("files");
    let all = Ok(std::sync::Arc::new(files));
    s.apply(Event::Heard(Any::Files(files::Heard::Listed { bot, all })));
    // Asked for by the first tick; the first of each kind is this bot's.
    let mut met = std::collections::HashSet::new();
    let answers = answers(s, &name).into_iter();
    let answers = answers.filter(|h| met.insert(std::mem::discriminant(h)));
    fixture::answers(
        answers
            .map(|h| (100.0, Event::Heard(Any::Agents(h))))
            .collect(),
    );
}

/// A chat with a bot at its turn, or between two. `qa/chat.ts` makes it.
fn chat(s: &mut State) {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or("native-chat".into());
    *s = fixture::load(&name, "storefront");
    s.features
        .extend(["ai_chips", "chat_find_pins"].map(String::from));
    let bot = s.open.clone().expect("a bot");
    let bytes = fixture::read(&name);
    let json = Json::parse(&bytes).expect("JSON");
    let phase = json.get("state").and_then(|s| s.get("phase")?.str());
    if phase.as_deref() == Some("retrying") {
        s.apply(super::find::away());
    }
    let mut owned = Vec::new();
    for call in json.get("calls").and_then(Json::items).expect("calls") {
        let output = |key| call.get("outcome")?.get("output")?.get(key);
        let of = call.get("input").and_then(|i| i.get("attachmentId")?.str());
        match call.get("tool").and_then(Json::str).as_deref() {
            Some("decisions_list") => {
                let all = output("decisions").and_then(Json::items);
                let id = |d: Json| Some((d.get("decisionId")?.str()?.into_owned(), None));
                owned.extend(all.into_iter().flatten().filter_map(id));
            }
            Some("status_get") => {
                let rows = output("rows").and_then(Json::items);
                let mine =
                    |r: &Json| r.get("projectRef").and_then(BotId::wire).as_ref() == Some(&bot);
                let row = rows.and_then(|mut r| r.find(mine)).expect("the bot's row");
                let word = |key| Some(row.get(key)?.str()?.into_owned());
                let turn = s.turns.entry(bot.clone()).or_default();
                let stopped = word("state").as_deref() == Some("blocked");
                turn.blocked = word("blockedReason").filter(|_| stopped);
                turn.paused = word("usagePausedOn");
            }
            Some("ai_chip_catalog") => {
                let all = call
                    .get("outcome")
                    .and_then(|o| models::Catalog::wire(o.get("output")?));
                let all = models::Heard::Catalog(Ok(all.expect("models")));
                s.apply(Event::Heard(Any::Models(all)));
            }
            Some("chat_message_pins") => {
                let bytes = call.get("outcome").and_then(|o| o.get("output"));
                let pins = bytes.and_then(|o| Vec::<agents::Pin>::wire(o.get("pins")?));
                let pins = Heard::Pins(bot.clone(), Ok(pins.expect("pins")));
                s.apply(Event::Heard(Any::Agents(pins)));
            }
            Some("ai_presets_get") => {
                let all = Vec::<models::Preset>::wire(output("presets").expect("presets"));
                let all = models::Heard::Presets(Ok(all.expect("presets")));
                s.apply(Event::Heard(Any::Models(all)));
            }
            Some("attachment_get") => owned.extend(of.map(|id| {
                let file = link::model::File {
                    attachment: id.clone().into_owned(),
                    name: output("name").and_then(Json::str).expect("a name").into(),
                    mime: output("mime").and_then(Json::str).expect("a kind").into(),
                    bytes: output("bytes").and_then(Json::u64).unwrap_or(0),
                };
                (id.into_owned(), Some(file))
            })),
            _ => {}
        }
    }
    s.apply(Event::Heard(Any::Plan(plan::Heard::Owned(
        bot.clone(),
        owned,
    ))));
    let began = s.messages.last().map(|m| m.at);
    s.turns.entry(bot.clone()).or_default().began = began;
    if name.contains("nudge") {
        let last = s.messages.last().expect("a message");
        let look = link::model::Look {
            message: last.id.clone(),
            at: last.at,
            reason: "the new receipt page".into(),
        };
        s.turns.entry(bot.clone()).or_default().looks = vec![look];
    }
    // Who works comes at once; the turn's steps when its line asks for them.
    let who = answers(s, &name)
        .into_iter()
        .filter(|h| matches!(h, Heard::Agents { .. }));
    fixture::answers(who.map(|h| (100.0, Event::Heard(Any::Agents(h)))).collect());
    let calls = json.get("calls").and_then(Json::items).expect("calls");
    let says = calls
        .filter(|c| c.get("tool").and_then(Json::str).as_deref() == Some("agent_work"))
        .filter_map(|c| {
            Some((
                TURN.into(),
                c.get("outcome")?.get("output")?.raw().to_owned(),
            ))
        });
    let (tx, asked) = channel();
    let says = says.collect();
    s.link = Some(tx);
    HUB.set(Some(Hub { asked, says }));
}

/// The hub's answers by what is asked for, as it sends them.
struct Hub {
    asked: Receiver<Command>,
    says: HashMap<String, String>,
}

/// What the open bot's own turn did, among the hub's answers.
const TURN: &str = "turn";

thread_local! {
    static HUB: RefCell<Option<Hub>> = const { RefCell::new(None) };
}

/// The panel with a hub behind it: a click opens an agent or an order, and scrolling reads its older steps.
/// `bench/agents.ts` makes months of them.
fn live(s: &mut State) {
    load(s, "dms-relays");
    let bytes = fixture::read(&std::env::var("FLEETD_FIXTURE").unwrap_or("dms-relays".into()));
    let json = Json::parse(&bytes).expect("JSON");
    let mut says = HashMap::new();
    for call in json.get("calls").and_then(Json::items).expect("calls") {
        let of = |key: &str| call.get("input")?.get(key)?.str().map(|v| v.into_owned());
        let key = match call.get("tool").and_then(Json::str).as_deref() {
            Some("order_get") => of("workstreamId"),
            Some("agent_work") => of("threadId").map(|t| t + &of("before").unwrap_or_default()),
            _ => None,
        };
        let got = call.get("outcome").and_then(|o| o.get("output"));
        if let Some((key, got)) = key.zip(got) {
            says.entry(key).or_insert(got.raw().to_owned());
        }
    }
    let (tx, asked) = channel();
    s.link = Some(tx);
    HUB.set(Some(Hub { asked, says }));
}

/// Answers what the panel asked for.
pub fn poll(s: &mut State, tx: &mut Tx) -> bool {
    let mut heard = Vec::new();
    HUB.with_borrow(|hub| {
        let Some(Hub { asked, says }) = hub else {
            return;
        };
        let work = |thread: String, before: Option<String>| {
            let said = says.get(&(thread.clone() + before.as_deref().unwrap_or_default()))?;
            let work = Ok(agents::Work::wire(Json::parse(said.as_bytes())?)?);
            Some(Heard::Work {
                thread,
                before,
                work,
            })
        };
        let order = |id: String| {
            let page = agents::OrderPage::wire(Json::parse(says.get(&id)?.as_bytes())?)?;
            Some(Heard::Order(id, Ok(Box::new(page))))
        };
        for command in asked.try_iter() {
            let Command::Ask(link::calls::Ask::Agents(ask)) = command else {
                continue;
            };
            match ask {
                Ask::Open(Some(Page::Order(id))) => heard.extend(order(id)),
                Ask::Open(Some(Page::Agent {
                    order: of, thread, ..
                })) => {
                    heard.extend(of.and_then(order));
                    heard.extend(thread.and_then(|t| work(t.id, None)));
                }
                Ask::Turn(true) => {
                    let steps = work(TURN.into(), None).and_then(|h| match h {
                        Heard::Work { work, .. } => Some(work.map(|w| w.steps)),
                        _ => None,
                    });
                    heard.extend(s.open.clone().zip(steps).map(|(b, s)| Heard::Turn(b, s)));
                }
                Ask::Older { thread, before } => heard.extend(work(thread.id, Some(before))),
                _ => {}
            }
        }
    });
    let any = !heard.is_empty();
    for heard in heard {
        s.hear(Event::Heard(Any::Agents(heard)), tx);
    }
    any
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
    ("panel-live", live),
    ("panel-agent", |s| page(s, Place::Agent, "T1")),
    ("panel-order", |s| page(s, Place::Order, "W1")),
    ("panel-over", |s| page(s, Place::Agent, "T13")),
    ("panel-failed", |s| page(s, Place::Agent, "T14")),
    ("panel-pins", pins),
    ("chat", chat),
    ("panel-simple", simple),
    ("panel-simple-none", |s| {
        simple(s);
        let bot = s.open.clone().expect("a bot");
        fixture::answers(vec![
            (
                100.0,
                Event::Heard(Any::Agents(Heard::Waiting(bot.clone(), Ok(Vec::new())))),
            ),
            (
                100.0,
                Event::Heard(Any::Agents(Heard::Coming(bot.clone(), Ok(Vec::new())))),
            ),
            (
                100.0,
                Event::Heard(Any::Agents(Heard::Orders(bot.clone(), Vec::new()))),
            ),
        ]);
        let mut none = s.screens.sessions.of(&bot).to_vec();
        for x in &mut none {
            x.wants = None;
            s.apply(Event::Heard(Any::Screens(screens::Heard::Session(
                Box::new(x.clone()),
            ))));
        }
    }),
    ("panel-phone", phone),
    ("panel-phone-none", |s| {
        phone(s);
        s.screens.sessions.hosts = Some(Ok(Vec::new()));
    }),
    ("panel-phone-offline", |s| {
        phone(s);
        offline(s);
    }),
    ("panel-offline", |s| {
        load(s, "typical");
        offline(s);
    }),
];
