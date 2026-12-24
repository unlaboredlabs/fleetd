use std::collections::BTreeMap;
use std::sync::mpsc::Sender;

use link::model::{Bot, BotId, Command, Conn, Event, Message, Person, Section, Workspace};

use crate::screens::cards::Cards;
use crate::screens::{Screen, Screens};

/// Everything the window shows. `apply` is the only way the link changes it.
#[derive(Default)]
pub struct State {
    pub screen: Screen,
    pub screens: Screens,
    pub cards: Cards,
    pub conn: Conn,
    pub workspaces: Vec<Workspace>,
    /// The one on show, by its id.
    pub workspace: String,
    /// Who is signed in there.
    pub me: Person,
    pub sections: Vec<Section>,
    pub bots: Vec<Bot>,
    /// Whether the list of bots has been heard: an empty one is empty then, not on its way.
    pub known: bool,
    pub open: Option<BotId>,
    /// The open chat, oldest first, ordered by `seq`.
    pub messages: Vec<Message>,
    pub more: bool,
    /// What is typed and not sent, by bot, as the composers show it.
    pub drafts: BTreeMap<BotId, String>,
    /// The menu that is open, over everything.
    pub menu: Option<crate::kit::Menu>,
    /// What just happened, said once at the window's corner.
    pub toast: Option<crate::kit::Toast>,
    /// How the sidebar stands.
    pub shell: crate::shell::Shell,
    /// To the link; `None` in tests and scenes.
    pub link: Option<Sender<Command>>,
}

impl State {
    pub fn send(&self, command: Command) {
        if let Some(link) = &self.link {
            let _ = link.send(command);
        }
    }

    /// Shows a bot's chat, at a message when one is named.
    pub fn open_chat(&mut self, bot: BotId, message: Option<String>) {
        self.screen = Screen::Chat;
        self.screens.chat.goto = message;
        self.shell.unfold(&self.sections, &bot);
        if self.open.as_ref() == Some(&bot) {
            return;
        }
        self.messages.clear();
        self.more = false;
        self.open = Some(bot.clone());
        self.send(Command::Open(bot));
    }

    pub fn apply(&mut self, event: Event) {
        crate::screens::signin::heard(self, &event);
        crate::screens::trouble::heard(self, &event);
        match event {
            Event::Conn(conn) => self.conn = conn,
            Event::Workspaces { all, current, me } => {
                self.workspaces = all;
                self.workspace = current;
                self.me = me;
            }
            Event::Sections(sections) => self.sections = sections,
            Event::Bots(bots) => {
                self.bots = bots;
                self.known = true;
            }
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
            Event::Failed(why) => self.toast = Some(crate::kit::Toast::new(why, "")),
            Event::Card(heard) => self.cards.apply(heard),
            Event::Machines(all) => self.cards.machines(all),
            Event::Features(all) => self.cards.features(all),
            Event::Clone {
                add_id,
                phase,
                percent,
            } => self.cards.clone(add_id, &phase, percent),
            Event::Image { attachment, bytes } => self.cards.image(&attachment, &bytes),
            _ => {}
        }
    }

    fn put(&mut self, message: Message) {
        if let Some(item) = &message.card {
            self.cards.posted(item);
        }
        match self.messages.binary_search_by_key(&message.seq, |m| m.seq) {
            Ok(i) => self.messages[i] = message,
            Err(i) => self.messages.insert(i, message),
        }
    }
}
