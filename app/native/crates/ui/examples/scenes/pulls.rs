//! Pull requests as the panel's Shipping tab draws them, over `bench/pulls.ts`'s made-up ones: the fixture's own calls
//! answer what the link would ask, so a picture of today's app on the same file shows the same.

use link::calls::pulls::{Agents, Answer, Changes, Heard, Pull};
use link::json::Json;
use link::wire::Wire;
use rune::{Cx, El, Tx, row};
use ui::State;
use ui::screens::{self, Place, panel::Tab};
use ui::theme;

/// The width of the panel in the pictures: the window's own.
pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let t = theme::of(cx);
    let tab = screens::pulls::tab(s, cx);
    row().w_full().h_full().fill(t.panel).child(tab)
}

/// The answer to the first call of this tool whose input fits.
fn said<T: Wire>(json: Json, tool: &str, fits: impl Fn(&str) -> bool) -> Answer<T> {
    let calls = json.get("calls").and_then(Json::items).into_iter().flatten();
    let mut of = calls.filter(|c| c.get("tool").and_then(Json::str).as_deref() == Some(tool));
    let call = of.find(|c| c.get("input").is_none_or(|i| fits(i.raw())));
    let output = call.and_then(|c| c.get("outcome")?.get("output"));
    output
        .and_then(T::wire)
        .ok_or_else(|| format!("The fixture has no answer for {tool}."))
}

/// The tab over the fixture, with this pull request open or none.
fn over(s: &mut State, open: Option<u32>) {
    super::parts::ON.set("pulls");
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or("reviews-council".into());
    let bytes = super::fixture::read(&name);
    let json = Json::parse(&bytes).expect("JSON");
    *s = super::fixture::load(&name, "storefront");
    let bot = s.open.clone().expect("a bot");
    screens::tab(s, Some(Tab::Shipping));
    let mut heard = |h: Heard| s.apply(link::model::Event::Heard(link::calls::Heard::Pulls(h)));
    let list = said(json, "pr_list", |i| !i.contains("cursor"));
    heard(Heard::List(bot.clone(), None, list));
    let train = said::<Changes>(json, "changes_list", |i| i.contains(r#""state":"ci""#));
    let train = train.map(|c| c.changes);
    heard(Heard::Train(bot.clone(), train));
    let Some(number) = open else { return };
    let pull = Pull {
        repo: "acme/storefront".into(),
        number,
    };
    let of = format!(r#""number":{number}"#);
    let one = said(json, "pr_get", |i| i.contains(&of)).map(Box::new);
    heard(Heard::One(pull.clone(), one));
    let agents = said::<Agents>(json, "agents_list", |_| true).map(|a| a.agents);
    let here = agents.map(|a| {
        let on = |p: &Option<Pull>| p.as_ref() == Some(&pull);
        a.into_iter().filter(|a| on(&a.pr)).collect()
    });
    heard(Heard::Agents(pull.clone(), here));
    screens::go(
        s,
        Place::Pull(bot, pull.repo, number.into()),
        &mut Tx::default(),
    );
    s.toast = None;
}

pub const ALL: &[crate::Scene] = &[
    ("pulls", |s| over(s, None)),
    ("pulls-waiting", |s| {
        super::parts::ON.set("pulls");
        *s = super::fixture::load("showcase-hero", "storefront");
        screens::tab(s, Some(Tab::Shipping));
    }),
    ("pulls-one", |s| over(s, Some(232))),
    ("pulls-train", |s| over(s, Some(229))),
    ("pulls-held", |s| over(s, Some(235))),
    ("pulls-failed", |s| over(s, Some(234))),
    ("pulls-person", |s| over(s, Some(237))),
];
