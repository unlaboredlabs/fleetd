//! AI & models against a hub that isn't there: today's app's made-up answers (`app/desktop/fixtures/ai-*.json`), asked
//! for by the link's own area, so a script can press its way through every page:
//! `--scene models-several --script steps.json --snap page.png`. `FLEETD_FIXTURE` names a file of its own.

use std::cell::RefCell;
use std::path::Path;
use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;

use link::calls::models::{self, Tag};
use link::calls::settings::{About, Heard as Said};
use link::calls::{Area, Ask, Desk};
use link::conn::CallError;
use link::json::Json;
use link::model::{Command, Machine};
use rune::{Tx, WakeKey};
use ui::State;
use ui::screens::settings::{self, Page};

use crate::fixture::{load, read};

struct Hub {
    asked: Receiver<Command>,
    area: models::Area,
    fixture: Vec<u8>,
    desk: Waiting,
}

/// What the area wants, until its turn has come.
#[derive(Default)]
struct Waiting {
    calls: Vec<(String, String, Tag)>,
    said: Vec<models::Heard>,
    later: Vec<(f64, Tag)>,
    now: f64,
}

thread_local! {
    static HUB: RefCell<Option<Hub>> = const { RefCell::new(None) };
}

impl Desk<models::Area> for Waiting {
    fn call(&mut self, tool: &str, input: &str, _: Duration, tag: Tag) {
        self.calls.push((tool.into(), input.into(), tag));
    }
    fn say(&mut self, heard: models::Heard) {
        self.said.push(heard);
    }
    fn address(&self) -> &str {
        "http://devbox:4790"
    }
    fn home(&self) -> &Path {
        Path::new("/nowhere")
    }
    fn keep(&mut self, _: &str, _: &str) {}
    fn kept(&self, _: &str) -> Option<String> {
        None
    }
    fn later(&mut self, after: Duration, tag: Tag) {
        self.later.push((self.now + after.as_secs_f64(), tag));
    }
    fn aside(&mut self, _: &str, run: Box<dyn FnOnce() -> Tag + Send>) {
        self.later.push((self.now, run()));
    }
    fn send(&mut self, _: &str) {}
}

fn same(a: Json, b: Json) -> bool {
    match (a.entries(), b.entries()) {
        (Some(ours), Some(theirs)) => {
            ours.count() == theirs.count()
                && a.entries()
                    .into_iter()
                    .flatten()
                    .all(|(key, one)| b.get(key).is_some_and(|two| same(one, two)))
        }
        _ => a.raw() == b.raw(),
    }
}

/// The one recorded for just this input, else the one for any.
fn answer<'a>(fixture: Json<'a>, tool: &str, input: &str) -> Result<Json<'a>, CallError> {
    let input = Json::parse_str(input).expect("an input");
    let calls = || {
        let all = fixture
            .get("calls")
            .and_then(Json::items)
            .into_iter()
            .flatten();
        all.filter(|c| c.get("tool").and_then(Json::str).as_deref() == Some(tool))
    };
    let exact = calls().find(|c| c.get("input").is_some_and(|i| same(i, input)));
    let call = exact.or_else(|| calls().find(|c| c.get("input").is_none()));
    let outcome = call.and_then(|c| c.get("outcome"));
    if let Some(output) = outcome.and_then(|o| o.get("output")) {
        return Ok(output);
    }
    let error = outcome.and_then(|o| o.get("error"));
    let word = |key: &str| Some(error?.get(key)?.str()?.into_owned());
    Err(CallError {
        code: word("code").unwrap_or_else(|| "unavailable".into()),
        message: word("message")
            .unwrap_or_else(|| format!("{tool} has no answer in this fixture.")),
        fix: word("fix"),
        reason: None,
    })
}

pub fn poll(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    HUB.with_borrow_mut(|hub| {
        let Some(Hub {
            asked,
            area,
            fixture,
            desk,
        }) = hub
        else {
            return false;
        };
        desk.now = now;
        for command in asked.try_iter() {
            if let Command::Ask(Ask::Models(ask)) = command {
                area.ask(desk, ask);
            }
        }
        while let Some(at) = desk.later.iter().position(|(due, _)| *due <= now) {
            let (_, tag) = desk.later.remove(at);
            area.back(desk, tag);
        }
        // Read only when something is asked: this runs before every frame, and the file is long.
        if !desk.calls.is_empty() {
            let fixture = Json::parse(fixture).expect("JSON");
            while !desk.calls.is_empty() {
                let (tool, input, tag) = desk.calls.remove(0);
                area.answer(desk, tag, answer(fixture, &tool, &input));
            }
        }
        let next = desk.later.iter().map(|(due, _)| due - now).reduce(f64::min);
        if let Some(wait) = next {
            tx.wake_after_key(WakeKey::new(101), Duration::from_secs_f64(wait));
        }
        let said = std::mem::take(&mut desk.said);
        let any = !said.is_empty();
        said.into_iter().for_each(|heard| {
            s.hear(
                link::model::Event::Heard(link::calls::Heard::Models(heard)),
                tx,
            )
        });
        any
    })
}

fn on(s: &mut State, name: &str, page: Page) {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or_else(|_| name.into());
    *s = load(&name, "storefront");
    let fixture = read(&name);
    let json = Json::parse(&fixture).expect("JSON");
    let features = json.get("state").and_then(|s| s.get("features"));
    let features = features.and_then(Json::items).into_iter().flatten();
    s.features = features.filter_map(Json::str).map(String::from).collect();
    let snapshot = json
        .get("frames")
        .and_then(Json::items)
        .into_iter()
        .flatten()
        .find_map(|f| f.get("snapshot"));
    let machines = snapshot
        .and_then(|s| s.get("machines"))
        .and_then(Json::items)
        .into_iter()
        .flatten();
    let word = |m: Json, key: &str| {
        m.get(key)
            .and_then(Json::str)
            .map(String::from)
            .unwrap_or_default()
    };
    s.machines = machines
        .map(|m| Machine {
            id: word(m, "machineId"),
            name: word(m, "name"),
            box_pub_key: word(m, "boxPubKey"),
            status: word(m, "status"),
            ..Machine::default()
        })
        .collect();
    let about = About {
        version: "0.9.4+20261123.5877c50".into(),
        admin: !name.contains("member"),
        without: Vec::new(),
    };
    settings::heard(s, Said::About(about));
    settings::show(s, page);
    let (link, asked) = channel();
    s.link = Some(link);
    let (area, desk) = (models::Area::default(), Waiting::default());
    HUB.set(Some(Hub {
        asked,
        area,
        fixture,
        desk,
    }));
}

pub const ALL: &[crate::Scene] = &[
    ("models-none", |s| on(s, "ai-none", Page::Models)),
    ("models-claude", |s| on(s, "ai-claude", Page::Models)),
    ("models-several", |s| on(s, "ai-several", Page::Models)),
    ("models-endpoints", |s| on(s, "ai-endpoints", Page::Models)),
    ("models-paused", |s| {
        on(s, "ai-endpoints-paused", Page::Models)
    }),
    ("models-member", |s| {
        on(s, "ai-endpoints-member", Page::Models)
    }),
    ("models-removed", |s| {
        on(s, "ai-endpoint-removed", Page::Models)
    }),
    ("models-account", |s| on(s, "ai-several", Page::Account)),
];
