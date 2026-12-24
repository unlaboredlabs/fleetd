//! Every card today's app is tested with (`app/desktop/fixtures/inline`), one under the other:
//! `--scene cards-asks --size 600x5200`. What a card sends goes nowhere, so an answer stays on its way.

use link::calls::approvals::Item;
use link::json::Json;
use link::model::{Bot, BotId, Conn, Event, Machine, Message};
use link::wire::Wire;
use rune::{Cx, El, ScrollSpec, col, text};
use ui::State;
use ui::theme;

use crate::fixture::read;
use crate::parts::ON;

/// The devbox's public key in today's fixtures, made for them.
const KEY: &str = "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=";

pub const ALL: &[crate::Scene] = &[
    ("cards-asks", |s| load(s, "asks", &[])),
    ("cards-google", |s| load(s, "google", &[])),
    ("cards-hidden", |s| load(s, "hidden", &[])),
    ("cards-integrations", |s| load(s, "integrations", &[])),
    ("cards-items", |s| load(s, "items", &[])),
    ("cards-propose", |s| load(s, "propose", &[])),
    ("cards-sign-in", |s| load(s, "sign-in", &[])),
    ("cards-approvals", |s| {
        load(s, "asks", &["Q101", "Q103", "Q104", "Q119"])
    }),
    ("cards-secret", |s| load(s, "asks", &["Q115"])),
];

/// The cards of one file, or only these of it.
fn load(s: &mut State, name: &str, only: &[&str]) {
    ON.set("cards");
    let bot = BotId {
        machine: "devbox".into(),
        project: "storefront".into(),
    };
    s.apply(Event::Conn(Conn::Live {
        hub: "http://127.0.0.1:4790".into(),
        protocol: link::PROTOCOL,
    }));
    s.apply(Event::Machines(vec![Machine {
        id: "devbox".into(),
        name: "devbox".into(),
        box_pub_key: KEY.into(),
        status: "online".into(),
        ..Machine::default()
    }]));
    s.apply(Event::Features(vec!["secret_skip".into()]));
    s.apply(Event::Bots(vec![Bot {
        id: bot.clone(),
        title: "Storefront".into(),
        color: "blue".into(),
        shape: "pebble".into(),
        ..Bot::default()
    }]));
    s.apply(Event::Opened(bot.clone()));
    let bytes = read(&format!("inline/{name}"));
    let items = Json::parse(&bytes).and_then(|j| j.get("items")?.items());
    let cards = items.into_iter().flatten().filter_map(Item::wire);
    let messages = (cards.enumerate())
        .filter(|(_, card)| only.is_empty() || only.contains(&&*card.request))
        .map(|(i, card)| Message {
            id: card.request.clone(),
            seq: i as u64 + 1,
            card: Some(Box::new(card)),
            ..Message::default()
        })
        .collect();
    s.apply(Event::Page {
        bot,
        messages,
        more: false,
    });
}

pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let t = theme::of(cx);
    let cards: Vec<El> = (s.messages.iter())
        .filter_map(|m| {
            let card = ui::screens::cards::card(s, m, cx)?;
            let id = text(m.id.clone()).font(theme::xs()).color(t.faint);
            Some(col().w_full().child(id).child(card))
        })
        .collect();
    col()
        .w_full()
        .h_full()
        .fill(t.bg)
        .scroll(ScrollSpec::default())
        .child(col().w_full().padding(24.0).gap(12.0).children(cards))
}
