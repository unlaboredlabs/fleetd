use link::calls::Heard as Any;
use link::calls::automations::{Automation, Heard, Kind, List};
use link::calls::settings::{About, Heard as Settings};
use link::json::Json;
use link::model::{Event, Trouble};
use link::wire::Wire;
use ui::State;
use ui::screens::settings::{self, Page};

use crate::{fixture, settings as page};

/// A scene's name begins with its part's: "automations-…".
pub const ALL: &[crate::Scene] = &[
    ("automations-list", |s| {
        on(s);
        heard(s, Ok(read("typical")));
    }),
    ("automations-member", |s| {
        on(s);
        let about = About {
            version: "0.9.4".into(),
            admin: false,
            without: Vec::new(),
        };
        settings::heard(s, Settings::About(about));
        heard(s, Ok(read("typical")));
    }),
    ("automations-none", |s| {
        on(s);
        let list = List {
            watchable: Some(vec![Kind::Something]),
            zone: ZONE.into(),
            ..List::default()
        };
        heard(s, Ok(list));
    }),
    ("automations-loading", on),
    ("automations-failed", |s| {
        on(s);
        heard(s, Err(late()));
    }),
    // What was read stays, and nothing can be changed.
    ("automations-offline", |s| {
        on(s);
        heard(s, Ok(read("typical")));
        page::offline(s);
    }),
];

const ZONE: &str = "Europe/Berlin";

fn on(s: &mut State) {
    page::on(s, Page::Automations);
    ui::poll(s, 0.0, &mut rune::Tx::default());
}

fn late() -> Trouble {
    Trouble {
        message: "The workspace didn't answer in time.".into(),
        ..Trouble::default()
    }
}

fn heard(s: &mut State, list: Result<List, Trouble>) {
    let bot = settings::bot_id(s).expect("a bot");
    s.apply(Event::Heard(Any::Automations(Heard::List { bot, list })));
}

/// What this fixture of today's app answers for the open bot.
pub fn read(name: &str) -> List {
    let bytes = fixture::read(name);
    let out = Json::parse(&bytes).and_then(|j| {
        let calls = j.get("calls")?.items()?;
        let mut lists = calls
            .filter(|c| c.get("tool").and_then(Json::str).as_deref() == Some("automation_list"));
        lists.next()?.get("outcome")?.get("output")
    });
    let out = out.expect("a list");
    let all = out
        .get("automations")
        .and_then(Json::items)
        .expect("its automations");
    List {
        automations: all.filter_map(Automation::wire).collect(),
        watchable: out
            .get("watchable")
            .and_then(<Option<Vec<Kind>>>::wire)
            .flatten(),
        zone: ZONE.into(),
    }
}
