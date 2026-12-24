use link::calls::Heard as Any;
use link::calls::skills::{Heard, List, Of, Skill, Text};
use link::json::Json;
use link::model::{Event, Trouble};
use link::wire::Wire;
use ui::State;
use ui::screens::automations::skills;
use ui::screens::settings::{self, Page};

use crate::{fixture, settings as page};

/// A scene's name begins with its part's: "skills-…".
pub const ALL: &[crate::Scene] = &[
    ("skills-list", |s| {
        on(s);
        list(s, Ok(read("typical")));
    }),
    ("skills-none", |s| {
        on(s);
        let none = List {
            skills: Vec::new(),
            no_repo: Some("The repo's skills can't be read: devbox is offline.".into()),
        };
        list(s, Ok(none));
    }),
    ("skills-loading", on),
    ("skills-failed", |s| {
        on(s);
        list(s, Err(late()));
    }),
    ("skills-offline", |s| {
        on(s);
        list(s, Ok(read("typical")));
        page::offline(s);
    }),
    ("skills-one", |s| one(s, "checkout-qa")),
    ("skills-one-repo", |s| one(s, "triage")),
    ("skills-one-global", |s| one(s, "pr-review")),
    ("skills-one-failed", |s| {
        opened(s, "checkout-qa");
        text(s, "checkout-qa", None, Err(late()));
    }),
    ("skills-one-gone", |s| opened(s, "refunds")),
];

fn on(s: &mut State) {
    page::on(s, Page::Skills);
    ui::poll(s, 0.0, &mut rune::Tx::default());
}

fn late() -> Trouble {
    Trouble {
        message: "The workspace didn't answer in time.".into(),
        ..Trouble::default()
    }
}

fn heard(s: &mut State, heard: Heard) {
    s.apply(Event::Heard(Any::Skills(heard)));
}

fn list(s: &mut State, list: Result<List, Trouble>) {
    let place = settings::bot_id(s);
    heard(s, Heard::List { place, list });
}

fn opened(s: &mut State, name: &str) {
    on(s);
    let bot = settings::bot_id(s).expect("a bot");
    skills::open(s, bot, name);
    list(s, Ok(read("typical")));
}

fn one(s: &mut State, name: &str) {
    opened(s, name);
    text(s, name, None, Ok(now(name)));
}

fn text(s: &mut State, name: &str, version: Option<u64>, text: Result<Text, Trouble>) {
    let origin = read("typical")
        .skills
        .into_iter()
        .find(|x| x.name == name)
        .expect("it is there")
        .origin;
    let of = Of {
        origin: origin.as_str().into(),
        name: name.into(),
        version,
    };
    let place = settings::bot_id(s);
    heard(s, Heard::Text { place, of, text });
}

/// Its text, with the versions the fixture doesn't have.
pub fn now(name: &str) -> Text {
    let versions = r#"[
        {"version":3,"author":"agent","by":"Checkout lead","at":"2026-10-19T08:12:00Z","why":"The portal moved to a new address."},
        {"version":2,"author":"person","by":"Sam","at":"2026-10-16T14:40:00Z"},
        {"version":1,"author":"agent","by":"Checkout lead","at":"2026-10-02T09:05:00Z","why":"Worked out while testing the refund flow."}
    ]"#;
    let versions = match name {
        "checkout-qa" => Json::parse_str(versions)
            .and_then(<_>::wire)
            .expect("versions"),
        _ => Vec::new(),
    };
    Text {
        text: format!("---\nname: {name}\ndescription: Made up.\n---\n\n{STEPS}"),
        versions,
    }
}

const STEPS: &str = "# Checkout QA\n\nWalk the checkout as a customer would, on the staging shop.\n\n1. Add **two** items, one of them on sale.\n2. Pay with the test card `4242 4242 4242 4242`.\n3. Open the order in the portal and refund one item.\n\n## When something fails\n\n- Take a picture of the page.\n- Note the order's number and the time.\n\n```sh\nbun run qa:checkout --env staging\n```\n";

/// What this fixture of today's app answers for the open bot.
pub fn read(name: &str) -> List {
    let bytes = fixture::read(name);
    let out = Json::parse(&bytes).and_then(|j| {
        let calls = j.get("calls")?.items()?;
        let mut lists =
            calls.filter(|c| c.get("tool").and_then(Json::str).as_deref() == Some("skills_list"));
        lists.next()?.get("outcome")?.get("output")
    });
    let out = out.expect("a list");
    let all = out.get("skills").and_then(Json::items).expect("its skills");
    List {
        skills: all.filter_map(Skill::wire).collect(),
        no_repo: None,
    }
}
