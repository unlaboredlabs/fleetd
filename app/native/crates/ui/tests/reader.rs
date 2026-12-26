//! What a screen reader is given: the tree VoiceOver, Narrator or Orca reads, with the name and role of what matters.

use link::json::Json;
use link::model::{Author, Bot, BotId, Conn, Event, Message};
use rune::{Env, Runtime};
use ui::State;

/// Each thing as "role: name, more", where it has a name.
fn said(node: Json, all: &mut Vec<String>) {
    let text = |key| node.get(key).and_then(Json::str).unwrap_or_default();
    let (role, name, more) = (text("role"), text("name"), text("description"));
    if !name.is_empty() {
        let more = if more.is_empty() {
            String::new()
        } else {
            format!(" ({more})")
        };
        all.push(format!("{role}: {name}{more}"));
    }
    if let Some(children) = node.get("children").and_then(Json::items) {
        children.for_each(|child| said(child, all));
    }
}

#[test]
fn the_bots_the_chat_and_the_message_field_have_their_names_and_roles() {
    let id = |project: &str| BotId {
        machine: "devbox".into(),
        project: project.into(),
    };
    let mut s = State::default();
    s.apply(Event::Conn(Conn::Live {
        hub: "1".into(),
        protocol: link::PROTOCOL,
    }));
    s.apply(Event::Bots(vec![
        Bot {
            id: id("shop"),
            title: "Shop".into(),
            ..Bot::default()
        },
        Bot {
            id: id("docs"),
            title: "Docs".into(),
            needs_you: true,
            ..Bot::default()
        },
    ]));
    s.apply(Event::Opened(id("shop")));
    let message = |seq, mine, text: &str| Message {
        id: format!("m{seq}"),
        seq,
        mine,
        author: if mine {
            Author::Human
        } else {
            Author::default()
        },
        text: text.into(),
        ..Message::default()
    };
    s.apply(Event::Page {
        bot: id("shop"),
        messages: vec![message(1, true, "Ship it"), message(2, false, "Shipped.")],
        more: false,
    });
    let mut rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
    rt.frame(0.0);
    rt.frame(1.0);
    let tree = rt.accessibility_json().to_string();
    let mut all = Vec::new();
    said(Json::parse_str(&tree).expect("JSON"), &mut all);
    for one in [
        "navigation: Bots",
        "list-box: Bots",
        "list-box-option: Shop",
        "list-box-option: Docs (Needs you",
        "log: Messages",
        "article: You",
        "label: Ship it",
        "article: Shop",
        "label: Shipped.",
        "multiline-text-input: Message Shop",
        "button: Send",
    ] {
        assert!(
            all.iter().any(|it| it.starts_with(one)),
            "no {one} in {all:#?}"
        );
    }
}
