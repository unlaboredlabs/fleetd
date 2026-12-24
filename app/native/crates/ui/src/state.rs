use std::sync::mpsc::Sender;

use link::model::{Bot, BotId, Command, Conn, Event, Message};

use crate::screens::cards::Cards;
use crate::screens::{Screen, Screens};

/// Everything the window shows. `apply` is the only way the link changes it.
#[derive(Default)]
pub struct State {
    pub screen: Screen,
    pub screens: Screens,
    pub cards: Cards,
    pub conn: Conn,
    pub bots: Vec<Bot>,
    pub open: Option<BotId>,
    /// The open chat, oldest first, ordered by `seq`.
    pub messages: Vec<Message>,
    pub more: bool,
    /// To the link; `None` in tests and scenes.
    pub link: Option<Sender<Command>>,
}

impl State {
    pub fn send(&self, command: Command) {
        if let Some(link) = &self.link {
            let _ = link.send(command);
        }
    }

    pub fn apply(&mut self, event: Event) {
        match event {
            Event::Conn(conn) => self.conn = conn,
            Event::Bots(bots) => self.bots = bots,
            Event::Opened(bot) => self.open = Some(bot),
            Event::Page {
                bot,
                messages,
                more,
            } if self.open.as_ref() == Some(&bot) => {
                // Only a page that reaches further back says whether there is more before it.
                if self
                    .messages
                    .first()
                    .is_none_or(|m| messages.first().is_some_and(|n| n.seq <= m.seq))
                {
                    self.more = more;
                }
                messages.into_iter().for_each(|m| self.put(m));
            }
            Event::Message { bot, message } if self.open.as_ref() == Some(&bot) => {
                self.put(*message)
            }
            Event::Delta { bot, id, append } if self.open.as_ref() == Some(&bot) => {
                if let Some(m) = self.messages.iter_mut().rev().find(|m| m.id == id) {
                    m.text.push_str(&append);
                }
            }
            Event::Card(heard) => self.cards.apply(heard),
            _ => {}
        }
    }

    fn put(&mut self, message: Message) {
        match self.messages.binary_search_by_key(&message.seq, |m| m.seq) {
            Ok(i) => self.messages[i] = message,
            Err(i) => self.messages.insert(i, message),
        }
    }
}
