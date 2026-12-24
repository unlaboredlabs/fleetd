//! What a simple bot's page shows besides its orders: the messages that wait for a person, and what is coming up.

use super::*;
use crate::calls::approvals::Item;
use crate::calls::automations::{Automation, ListOut};
use crate::chat;
use crate::model::Part;
use crate::shapes::{Hist, MessageIn, Who};
use crate::wire;

/// The most the hub gives at once.
const PAGE: u64 = 100;

wire! {
    /// How the lead marked a bubble of its own: a question, or none for all its question marks.
    ReplyIn = "ChatPart" { reply "reply": Option<String> }
    ScopeIn = "RememberedItem" { scope "scope": String }
    MarksIn = "ChatMessage" { parts "parts": Vec<ReplyIn>, history "history": bool, remembered "remembered": Option<ScopeIn> }
}

pub(super) fn shape() -> Shape {
    MarksIn::shape()
}

/// A message that waits for a person.
#[derive(Clone, Debug, PartialEq)]
pub struct Waits {
    pub message: String,
    /// The one person it is for; anybody in the chat without one.
    pub whom: Option<String>,
    pub what: What,
}

#[derive(Clone, Debug, PartialEq)]
pub enum What {
    /// An approval, a secret or a sign-in; `text` is the message's.
    Card { item: Box<Item>, text: String },
    Import,
    /// Something for the bot to remember, which an admin has to allow.
    Memory,
    /// Each bubble, and how it is marked: a question for sure, none, or not said.
    Says(Vec<(Part, Option<bool>)>),
}

impl Waits {
    /// Those among the messages that the hub gave.
    pub fn all(messages: Json<'_>) -> Vec<Waits> {
        messages.items().into_iter().flatten().filter_map(Waits::read).collect()
    }

    fn read(raw: Json<'_>) -> Option<Waits> {
        let marks = MarksIn::wire(raw)?;
        let m = MessageIn::wire(raw)?;
        let what = if let Some(import) = &m.import {
            (import.state == "open").then_some(What::Import)?
        } else if let Some(item) = &m.item {
            let item = Box::new(Item::wire(item.json())?);
            What::Card { item, text: m.text }
        } else if m.remembered.is_some_and(|r| r.hold.as_deref() == Some("waiting")) {
            // A person's own is theirs to allow, in the chat.
            marks.remembered.filter(|r| r.scope == "project").map(|_| What::Memory)?
        } else if m.author == Who::Lead && !marks.history {
            let whole = m.parts.is_empty();
            let parts = chat::parts(&m.text, m.parts);
            let marks = marks.parts.into_iter().map(|p| match p.reply.as_deref() {
                Some("ask") => Some(true),
                Some("info") => Some(false),
                _ => None,
            });
            let marks = marks.chain(whole.then_some(None));
            What::Says(parts.into_iter().zip(marks).collect())
        } else {
            return None;
        };
        Some(Waits {
            message: m.id,
            whom: m.asks.map(|p| p.id),
            what,
        })
    }
}

impl Area {
    /// Another chat, or its page came on show: what waited when it was last read, until it is read again.
    pub(super) fn simple(&mut self, desk: D) {
        if let Some((bot, _)) = self.show.as_ref().filter(|_| self.simple)
            && let Some(kept) = desk.kept("waiting")
            && let Some((of, list)) = kept.split_once('\n')
            && of == scope(Some(bot))
            && let Some(list) = Json::parse_str(list)
        {
            desk.say(Heard::Waiting(bot.clone(), Ok(Waits::all(list))));
        }
        self.anew(desk, Key::Waiting);
        self.anew(desk, Key::Coming);
    }

    /// One page of what waits, `later` the messages after it, as the hub sent them.
    pub(super) fn waiting(&mut self, desk: D, of: BotId, later: Vec<String>, got: Result<Json<'_>, CallError>) {
        let page = match read::<Hist>(got) {
            Ok(page) => page,
            Err(e) => {
                self.came(desk, Key::Waiting, &Err(e.clone()));
                return desk.say(Heard::Waiting(of, Err(e)));
            }
        };
        let first = page.messages.first().and_then(|m| m.json().get("seq")?.u64());
        let mut list: Vec<String> = page.messages.iter().map(|m| m.json().raw().into()).collect();
        list.extend(later);
        if let Some(before) = first.filter(|_| page.more) {
            let input = waiting(&of, Some(before));
            return desk.call("chat_history", &input, CALL_TIMEOUT, Tag::Waiting(of, list));
        }
        let list = format!("[{}]", list.join(","));
        let Some(list) = Json::parse_str(&list) else { return };
        if self.came(desk, Key::Waiting, &Ok(list)) {
            desk.keep("waiting", &format!("{}\n{}", scope(Some(&of)), list.raw()));
            desk.say(Heard::Waiting(of, Ok(Waits::all(list))));
        }
    }

    pub(super) fn coming(&mut self, desk: D, of: BotId, got: Result<Json<'_>, CallError>) {
        if self.came(desk, Key::Coming, &got) {
            let list = read::<ListOut>(got).map(|l| l.automations);
            desk.say(Heard::Coming(of, list));
        }
    }
}

pub(super) fn waiting(of: &BotId, before: Option<u64>) -> String {
    Obj::new()
        .raw("projectRef", &bot(of))
        .bool("waiting", true)
        .num("limit", PAGE)
        .maybe(before, |o, b| o.num("before", b))
        .end()
}

pub type Coming = Got<Vec<Automation>>;
