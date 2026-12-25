use std::collections::BTreeMap;
use std::sync::mpsc::Sender;

use link::model::{
    Bot, BotId, Command, Conn, Event, Machine, Message, Person, Section, Turn, Workspace,
};
use rune::Tx;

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
    /// What this workspace's hub can do, by its own words.
    pub features: Vec<String>,
    pub machines: Vec<Machine>,
    pub sections: Vec<Section>,
    pub bots: Vec<Bot>,
    /// Why each bot's answer waits, and how its turns ended.
    pub turns: BTreeMap<BotId, Turn>,
    /// Whether the list of bots has been heard: an empty one is empty then, not on its way.
    pub known: bool,
    pub open: Option<BotId>,
    /// The open chat, oldest first, ordered by `seq`.
    pub messages: Vec<Message>,
    pub more: bool,
    /// What is typed and not sent, by bot, as the composers show it.
    pub drafts: BTreeMap<BotId, String>,
    /// Search and the sheet of shortcuts, over the window.
    pub palette: crate::screens::palette::Palette,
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
        self.turn(Screen::Chat);
        self.screens.chat.seek(message);
        self.shell.unfold(&self.sections, &bot);
        if self.open.as_ref() == Some(&bot) {
            return;
        }
        self.show(bot.clone());
        self.send(Command::Open(bot));
    }

    fn show(&mut self, bot: BotId) {
        self.messages.clear();
        self.more = false;
        self.screens.chat.opened(&bot, self.drafts.get(&bot));
        self.open = Some(bot);
        crate::screens::chat::drafted(self);
        crate::screens::chat::beside::fed(self);
        crate::screens::bot(self);
    }

    pub fn apply(&mut self, event: Event) {
        crate::screens::signin::heard(self, &event);
        crate::screens::trouble::heard(self, &event);
        crate::screens::settings::told(self, &event);
        match event {
            Event::Conn(conn) => {
                self.conn = conn;
                crate::screens::chat::refresh(self);
                crate::screens::chat::between(self);
            }
            Event::Workspaces { all, current, me } => {
                self.workspaces = all;
                let moved = std::mem::replace(&mut self.workspace, current) != self.workspace;
                if moved {
                    self.open = None;
                    self.messages.clear();
                    self.turns.clear();
                    self.toast.take_if(|t| t.waits());
                }
                self.me = me;
                self.meet(self.me.picture.clone());
                if moved {
                    crate::screens::moved(self);
                }
            }
            Event::Sections(sections) => self.sections = sections,
            Event::Turns(turns) => {
                self.turns = turns.into_iter().collect();
                crate::screens::chat::refresh(self);
            }
            Event::Asked(bot, result) if self.open.as_ref() == Some(&bot) => {
                crate::screens::chat::beside::asked(self, result);
            }
            Event::Bots(bots) => {
                self.bots = bots;
                self.known = true;
                let worn: Vec<_> = self.bots.iter().map(|b| b.picture.clone()).collect();
                worn.into_iter().for_each(|p| self.meet(p));
                crate::screens::chat::refresh(self);
            }
            Event::Opened(bot) if self.open.as_ref() != Some(&bot) => self.show(bot),
            Event::NoChat => {
                let shown = crate::shell::order::shown(self);
                let first = shown.first().copied().or(self.bots.first());
                let first = first.map(|b| b.id.clone());
                let listed = self.bots.iter().any(|b| Some(&b.id) == self.open.as_ref());
                if let Some(bot) = first.filter(|_| !listed) {
                    // In the place of one that is gone, nobody asked for it.
                    let hail = self.open.is_none();
                    self.show(bot.clone());
                    self.screens.chat.hail = hail;
                    self.send(Command::Open(bot));
                }
            }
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
                let bot = self.bots.iter().find(|b| b.id == bot);
                let unread = bot.map_or(0, |b| b.unread);
                let first = self.messages.is_empty();
                if self.screens.chat.page(&messages, unread, first) {
                    let why = "The older messages didn’t load.";
                    self.toast = Some(crate::kit::Toast::new("Couldn’t go to that message", why));
                }
                let came = !messages.is_empty();
                let held = crate::screens::chat::held(self);
                messages.into_iter().for_each(|m| self.put(m));
                crate::screens::chat::refresh(self);
                if came {
                    crate::screens::chat::paged(self, &held);
                }
                crate::screens::chat::late(self);
            }
            Event::Gaps { bot, after } if self.open.as_ref() == Some(&bot) => {
                self.screens.chat.gaps = after;
                crate::screens::chat::refresh(self);
            }
            Event::NotFound { bot, message, why } if self.open.as_ref() == Some(&bot) => {
                crate::screens::chat::not_found(self, &message, why);
            }
            Event::Message { bot, message } if self.open.as_ref() == Some(&bot) => {
                self.put(*message);
                crate::screens::chat::refresh(self);
            }
            Event::Gone { bot, seqs } if self.open.as_ref() == Some(&bot) => {
                self.messages
                    .retain(|m| m.seq == 0 || !seqs.contains(&m.seq));
                crate::screens::chat::refresh(self);
            }
            Event::NotStopped(bot, why) => {
                // Said over the message box while its Stop stands there, which is where it was pressed.
                let open = self.open.as_ref() == Some(&bot);
                if !(open && self.screens.chat.unstopped(&why)) {
                    let title = self.bots.iter().find(|b| b.id == bot).map(|b| &*b.title);
                    let head = format!("{} wasn’t stopped", title.unwrap_or("The bot"));
                    self.toast = Some(crate::kit::Toast::new(head, why).bad());
                }
            }
            Event::Failed(why) => self.toast = Some(crate::kit::Toast::new(why, "")),
            Event::Image { attachment, bytes } => {
                self.cards.image(&attachment, &bytes);
                self.screens.chat.pictures.came(attachment, bytes);
            }
            Event::Card(heard) => self.cards.apply(heard),
            Event::Heard(heard) => crate::screens::heard(self, heard),
            Event::Machines(all) => {
                self.machines.clone_from(&all);
                crate::screens::panel::machines(self);
                crate::screens::chat::refresh(self);
                self.cards.machines(all);
            }
            Event::Features(all) => {
                self.features.clone_from(&all);
                crate::screens::chat::served(self);
                self.cards.features(all);
            }
            Event::Clone {
                add_id,
                phase,
                percent,
            } => self.cards.clone(add_id, &phase, percent),
            _ => {}
        }
    }

    /// What the link says while the window is open: a message that comes last rises into its place, and the ones above
    /// it make room. Without a word nothing moves that no press moved.
    pub fn hear(&mut self, event: Event, tx: &mut Tx) {
        self.screens.chat.beside.clock = tx.clock();
        self.apply(event);
        crate::screens::chat::arm(self, tx);
        if std::mem::take(&mut self.screens.chat.arrived) {
            tx.animated();
        }
    }

    /// Asks for a person's or a bot's picture, the first time they are met.
    fn meet(&mut self, picture: Option<String>) {
        if let Some(ask) = self.screens.chat.pictures.unmet(picture.as_ref()) {
            self.send(ask);
        }
    }

    /// The hub's messages by their number, then what is on its way in the order it was sent. The hub's answer to one of
    /// those takes its place among the others.
    pub(crate) fn put(&mut self, message: Message) {
        if let Some(item) = &message.card {
            self.cards.posted(item);
        }
        self.meet(message.person.as_ref().and_then(|p| p.picture.clone()));
        self.screens.chat.touched(&message);
        let sent = self.messages.partition_point(|m| m.seq != 0);
        let same = |m: &Message| m.client_id.is_some() && m.client_id == message.client_id;
        if let Some(i) = self.messages[sent..].iter().position(same) {
            self.messages.remove(sent + i);
        }
        if message.seq == 0 {
            self.messages.push(message);
            return;
        }
        let sent = self.messages.partition_point(|m| m.seq != 0);
        match self.messages[..sent].binary_search_by_key(&message.seq, |m| m.seq) {
            Ok(i) => self.messages[i] = message,
            Err(i) => {
                if i == sent {
                    self.screens.chat.came(message.mine);
                }
                self.messages.insert(i, message);
            }
        }
    }
}
