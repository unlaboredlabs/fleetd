//! Factory over eight months of made-up work: `qa/months.ts` writes the file that `FLEETD_FIXTURE` names, and today's
//! app reads the same one.

use std::sync::Arc;

use link::calls::Heard as Any;
use link::calls::factory::{Figures, Heard, Want};
use link::json::Json;
use link::model::{BotId, Event};
use link::wire::{Time, Wire};
use ui::State;
use ui::screens::Screen;

use crate::fixture;

/// A scene's name begins with its part's: "factory-…".
pub const ALL: &[crate::Scene] = &[
    ("factory-week", |s| load(s, r#"{"range":"week"}"#)),
    ("factory-month", |s| {
        load(s, r#"{"range":"month","compare":true}"#)
    }),
    ("factory-details", |s| {
        load(s, r#"{"range":"month","compare":true}"#);
        s.screens.factory.unfold();
    }),
    ("factory-quarter", |s| load(s, r#"{"range":"quarter"}"#)),
    // 120 days up to the fixture's now.
    ("factory-months", |s| {
        load(
            s,
            r#"{"range":"custom","custom":{"since":1782086400000},"compare":true}"#,
        )
    }),
    ("factory-loading", |s| {
        load(s, r#"{"range":"custom","custom":{"since":1}}"#)
    }),
];

fn load(s: &mut State, filters: &str) {
    let name = std::env::var("FLEETD_FIXTURE").expect("the file qa/months.ts wrote");
    *s = fixture::load(&name, "storefront");
    s.shell.keep("factory.filters", filters);
    s.turn(Screen::Factory);
    let bytes = fixture::read(&name);
    let hub = Hub::new(&bytes);
    for (want, _) in &hub.0 {
        let heard = hub.answer(want).expect("figures");
        s.apply(Event::Heard(Any::Factory(heard)));
    }
}

/// The figures a file holds, by what they are of.
pub struct Hub<'a>(Vec<(Want, Json<'a>)>);

impl<'a> Hub<'a> {
    pub fn new(bytes: &'a [u8]) -> Hub<'a> {
        let calls = Json::parse(bytes).and_then(|j| j.get("calls")?.items());
        let one = |call: Json<'a>| {
            let input = call.get("input")?;
            let ms = |name: &str| Some(Time::parse(&input.get(name)?.str()?)?.0);
            let want = Want {
                since: ms("since")?,
                until: ms("until"),
                compare: input.get("compare")?.bool()?,
                bot: input.get("projectRef").and_then(BotId::wire),
            };
            Some((want, call.get("outcome")?.get("output")?))
        };
        let metrics = |call: &Json| {
            let tool = call.get("tool").and_then(Json::str);
            tool.as_deref() == Some("metrics_get")
        };
        Hub(calls
            .expect("calls")
            .filter(metrics)
            .filter_map(one)
            .collect())
    }

    pub fn answer(&self, want: &Want) -> Option<Heard> {
        let (_, json) = self.0.iter().find(|(w, _)| w == want)?;
        let figures = Figures::wire(*json)?;
        Some(Heard::Figures(want.clone(), Ok(Arc::new(figures))))
    }
}
