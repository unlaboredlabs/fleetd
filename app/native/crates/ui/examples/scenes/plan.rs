use std::cell::Cell;

use link::calls::Heard as Any;
use link::calls::plan::{self, Heard, decisions, feed};
use link::json::Json;
use link::model::{BotId, Conn, Event};
use link::wire::Wire;
use rune::{Cx, El, col, row};
use ui::State;
use ui::screens::{panel::Tab, plan as part};
use ui::theme;

use crate::fixture;

thread_local!(static TAB: Cell<Tab> = const { Cell::new(Tab::Plan) });

/// The tab as wide as the panel gives it: its place in the window is the panel's own.
pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let page = match TAB.get() {
        Tab::History => part::history(s, cx),
        _ => part::tab(s, cx),
    };
    row()
        .w_full()
        .h_full()
        .fill(theme::of(cx).bg)
        .child(col().w_full().h_full().child(page))
}

/// `qa/plan.ts` writes the file that `FLEETD_FIXTURE` names.
fn load(s: &mut State, tab: Tab) {
    crate::parts::ON.set("plan");
    TAB.set(tab);
    let name = std::env::var("FLEETD_FIXTURE").expect("the file qa/plan.ts wrote");
    *s = fixture::load(&name, "storefront");
    let bot = s.open.clone().expect("a bot");
    ui::screens::tab(s, Some(tab));
    for heard in answers(&name, &bot) {
        s.apply(Event::Heard(Any::Plan(heard)));
    }
}

fn answers(name: &str, bot: &BotId) -> Vec<Heard> {
    let bytes = fixture::read(name);
    let json = Json::parse(&bytes).expect("JSON");
    let mut out = Vec::new();
    for call in json.get("calls").and_then(Json::items).expect("calls") {
        let tool = call.get("tool").and_then(Json::str).unwrap_or_default();
        let Some(got) = call.get("outcome").and_then(|o| o.get("output")) else {
            continue;
        };
        let input = call.get("input");
        let before = input.and_then(|i| i.get("before")?.u64());
        let bot = bot.clone();
        let heard = match &*tool {
            "checklist_get" => plan::List::wire(got).map(|l| Heard::List(bot, Ok(l))),
            "project_asks" => plan::Asks::wire(got).map(|a| Heard::Asks(bot, Ok(a))),
            "decisions_list" => plan::Decisions::wire(got)
                .map(|d| Heard::Decisions(bot, Ok((decisions::threads(&d), d.truncated)))),
            "agent_messages" => plan::Letters::wire(got).map(|got| Heard::Letters {
                bot,
                of: None,
                before: None,
                got: Ok(got),
            }),
            "memory_get" => plan::Memory::wire(got).map(|m| Heard::Changes(bot, m.changes)),
            "names_get" => plan::Names::wire(got)
                .map(|n| Heard::Names(n.names.into_iter().map(|n| (n.id, n.title)).collect())),
            "events_list" => {
                let events = got.get("events").and_then(Json::items).expect("events");
                let events: Vec<_> = events.collect();
                Some(Heard::History {
                    only: None,
                    before,
                    last: events.last().and_then(|e| e.get("seq")?.u64()),
                    got: Ok((
                        events.iter().filter_map(|e| feed::line(*e, &bot)).collect(),
                        got.get("more").and_then(Json::bool) == Some(true),
                    )),
                    bot,
                })
            }
            _ => None,
        };
        out.extend(heard);
    }
    // The first page first, the older ones after it.
    out.sort_by_key(|h| match h {
        Heard::History { before, .. } => before.map_or(0, |b| u64::MAX - b),
        _ => 0,
    });
    out
}

fn bare(s: &mut State, tab: Tab) {
    load(s, tab);
    s.screens.plan = part::State::default();
    ui::screens::tab(s, Some(tab));
}

/// Its first row of a list is pressed, and so on.
fn on(s: &mut State, of: part::On) {
    load(s, Tab::History);
    part::show(s, of);
}

/// The whole window, as the probe watches it beside today's app: it presses the tab itself.
fn window(s: &mut State) {
    load(s, Tab::Agents);
    crate::parts::ON.set("");
    for heard in crate::panel::answers(s, "") {
        s.apply(Event::Heard(Any::Agents(heard)));
    }
}

fn offline(s: &mut State) {
    s.apply(Event::Conn(Conn::Offline {
        hub: "http://devbox:4790".into(),
        cloud: false,
        cause: Default::default(),
        retry_at: 0,
    }));
}

/// A scene's name begins with its part's: "plan-…".
pub const ALL: &[crate::Scene] = &[
    ("plan", |s| load(s, Tab::Plan)),
    ("plan-loading", |s| bare(s, Tab::Plan)),
    ("plan-empty", |s| {
        bare(s, Tab::Plan);
        let bot = s.open.clone().expect("a bot");
        let list = plan::List {
            items: Vec::new(),
            truncated: false,
            next: None,
        };
        s.apply(Event::Heard(Any::Plan(Heard::List(bot, Ok(list)))));
    }),
    ("plan-offline", |s| {
        load(s, Tab::Plan);
        offline(s);
    }),
    ("plan-history", |s| load(s, Tab::History)),
    ("plan-window", window),
    ("plan-history-loading", |s| bare(s, Tab::History)),
    ("plan-history-offline", |s| {
        load(s, Tab::History);
        offline(s);
    }),
    ("plan-history-open", |s| on(s, part::On::Open)),
    ("plan-dms", |s| on(s, part::On::Letters)),
    ("plan-decisions", |s| on(s, part::On::Decisions)),
    ("plan-form", |s| on(s, part::On::Form)),
];
