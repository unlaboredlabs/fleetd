use link::calls::Heard as Any;
use link::calls::agents::{AgentsIn, Frame, Heard, WorkIn};
use link::json::Json;
use link::model::{Conn, Event};
use link::wire::Wire;
use ui::State;

use crate::fixture;

/// The bot in a fixture, with what the hub answers its panel.
fn load(s: &mut State, name: &str) {
    bare(s, name);
    for heard in answers(s, name) {
        s.apply(Event::Heard(Any::Agents(heard)));
    }
}

fn bare(s: &mut State, name: &str) {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or(name.into());
    *s = fixture::load(&name, "storefront");
}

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
    for call in all("calls") {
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
            _ => {}
        }
    }
    out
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
    ("panel-offline", |s| {
        load(s, "typical");
        offline(s);
    }),
];
