//! Pull requests as the panel's Shipping tab draws them, over `bench/pulls.ts`'s made-up ones: the fixture's own calls
//! answer what the link would ask, so a picture of today's app on the same file shows the same.

use link::calls::agents::AgentsIn;
use link::calls::pulls::{Answer, Changes, Heard, Pull};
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
    let calls = json
        .get("calls")
        .and_then(Json::items)
        .into_iter()
        .flatten();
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
    let rows = said::<AgentsIn>(json, "agents_list", |_| true).map(|a| a.agents);
    let all = link::calls::agents::Heard::Agents {
        of: None,
        rows: rows.unwrap_or_default(),
        old: false,
        ahead: 0,
    };
    s.apply(link::model::Event::Heard(link::calls::Heard::Agents(all)));
    screens::go(
        s,
        Place::Pull(bot, pull.repo, number.into()),
        &mut Tx::default(),
    );
    s.toast = None;
}

/// The changes of one, every page of them here.
fn changes(s: &mut State, number: u32, side: bool) {
    over(s, Some(number));
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or("reviews-council".into());
    let bytes = super::fixture::read(&name);
    let calls = Json::parse(&bytes).and_then(|j| j.get("calls")?.items().map(Vec::from_iter));
    let pull = Pull {
        repo: "acme/storefront".into(),
        number,
    };
    let mut heard = |h: Heard| s.apply(link::model::Event::Heard(link::calls::Heard::Pulls(h)));
    let (mut pages, mut diffs) = (Vec::new(), Vec::new());
    for call in calls.unwrap_or_default() {
        let text = |j: Json, name: &str| j.get(name).and_then(Json::str).map(|s| s.into_owned());
        let (Some(input), tool) = (call.get("input"), text(call, "tool")) else {
            continue;
        };
        if input.get("number").and_then(Json::u64) != Some(number.into()) {
            continue;
        }
        let from = input.get("offset").and_then(Json::u64).unwrap_or(0) as u32;
        let output = call.get("outcome").and_then(|o| o.get("output"));
        match tool.as_deref() {
            Some("pr_files") => {
                let files = output.and_then(Wire::wire).ok_or("unread".to_string());
                pages.push((from, files));
            }
            Some("pr_diff") => {
                let diff = output.and_then(Wire::wire).ok_or("unread".to_string());
                diffs.push((text(input, "path").unwrap_or_default(), from, diff));
            }
            _ => {}
        }
    }
    pages.sort_by_key(|p| p.0);
    for (from, files) in pages {
        heard(Heard::Files(pull.clone(), from, files));
    }
    for (path, from, diff) in diffs {
        heard(Heard::Diff(pull.clone(), path, from, diff));
    }
    screens::pulls::changes(s, true, side);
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
    ("pulls-changes", |s| changes(s, 232, false)),
    ("pulls-changes-side", |s| changes(s, 232, true)),
    ("pulls-diff", |s| changes(s, 240, false)),
    ("pulls-diff-side", |s| changes(s, 240, true)),
];
