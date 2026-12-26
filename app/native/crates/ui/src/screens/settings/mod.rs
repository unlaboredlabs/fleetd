//! Settings: a sheet over the window. The frame draws the sidebar, the search, each page's title and way back; a page
//! is a function that gives its cards.
//!
//! To write a page:
//!
//! 1. Its function is there already, in its own folder: `screens/vault/mod.rs` has `page(s, cx) -> Leaf`. Its line in
//!    `pages.rs` says where it stands, who has it and what finds it: the
//!    search and the palette offer the page and its `finds`.
//! 2. What it shows comes from its own area of the link, `link/src/calls/<area>.rs`, kept in the folder's `State`.
//!    A `Kept<T>` draws what was read last, the loading, the failure with "Try again" and being offline.
//! 3. It returns `leaf().child(card(cx, "Title").child(setting(cx, "Row").control(…)))` from `parts.rs`: `card`,
//!    `setting`, `switch_row`, `list` of `entry`, `note`, `empty`, `notice`, `choice`, the buttons. The spacing, the type
//!    and the colours are theirs.
//! 4. An item that opens from a list is another `Leaf` from the same function, in the list's place:
//!    `leaf().title(name).back("Machines", row_key, |s, _| …)`. Never a dialog, never unfolded in the list; a dialog is
//!    for what must be confirmed or typed.
//! 5. Every `find` in `pages.rs` names the `reveal` of a card or a row (or an `entry`'s key): opened from the search it
//!    scrolls into sight and gives the keyboard to its first control, of a `choice` to the one chosen. One that is
//!    off until the page has read it gets it then, if no key was pressed since. A test holds each of them to its page.
//! 6. For a bot's page `settings::bot_id(s)` says whose, `settings::bot(s)` what the sidebar knows of it (nothing of an
//!    archived one); `settings::open_bot(s, id, page)` opens one on a bot.
//!    `settings::about(s)` has what the workspace says of itself: `admin`, and `serves("a_call")`.
//! 7. Scenes go in `examples/scenes/settings.rs`, on made-up data: loading, empty, a failure, offline, a long list.

mod account;
pub mod banners;
mod devices;
mod frame;
mod general;
pub mod pages;
pub mod parts;
mod qr;
#[cfg(test)]
mod tests;
pub(crate) mod version;
mod workspaces;

use link::calls::settings::{About, Ask, Heard};
use link::model::{Bot, BotId, Event};
use rune::{Cx, El, TextEdit, Tx};

pub use general::{presence, tells};
pub use pages::{Page, admin, cloud};

use self::pages::{At, Hit};
use super::palette::Group;
use super::{Offer, Part, Place, Screen};
use crate::State as App;
use crate::commands::{Command, On};

pub struct State {
    /// The sheet is up.
    pub open: bool,
    pub page: Page,
    /// An admin's page this person asked for, while they aren't one: in place of `page`, which is General then, so
    /// nothing of it is drawn or read.
    refused: Option<Page>,
    /// Whose pages a bot's are.
    bot: Option<BotId>,
    /// In the search.
    typed: TextEdit,
    about: Option<About>,
    general: general::State,
    account: account::State,
}

impl Default for State {
    fn default() -> Self {
        State {
            open: false,
            page: Page::General,
            refused: None,
            bot: None,
            typed: TextEdit::new(""),
            about: None,
            general: general::State::default(),
            account: account::State::default(),
        }
    }
}

static UNHEARD: About = About {
    version: String::new(),
    admin: false,
    without: Vec::new(),
};

impl State {
    /// What the workspace says of itself; nothing much until it has.
    pub fn about(&self) -> &About {
        self.about.as_ref().unwrap_or(&UNHEARD)
    }
}

pub fn about(s: &App) -> &About {
    s.screens.settings.about()
}

/// Whose pages Settings shows: the bot it was opened on, an archived one too, else the one in the chat, else the first.
pub fn bot_id(s: &App) -> Option<BotId> {
    let listed = |id: &&BotId| s.bots.iter().any(|b| b.id == **id);
    let there = |id: &&BotId| listed(id) || super::bots::title(s, id).is_some();
    let named = s.screens.settings.bot.as_ref().filter(there);
    let named = named.or(s.open.as_ref().filter(listed));
    named.or(s.bots.first().map(|b| &b.id)).cloned()
}

/// That bot as the sidebar has it: none for an archived one.
pub fn bot(s: &App) -> Option<&Bot> {
    let id = bot_id(s)?;
    s.bots.iter().find(|b| b.id == id)
}

/// Opens Settings on a page of this bot.
pub fn open_bot(s: &mut App, bot: BotId, page: Page) {
    s.screens.settings.bot = Some(bot);
    show(s, page);
}

/// Shows a page, the sheet with it. An admin's says to anyone else who it is for; one that isn't here at all is General.
pub fn show(s: &mut App, page: Page) {
    if page != Page::Account {
        leave(s);
    }
    let may = (pages::entry(page).shows)(s);
    let refused = (!may && pages::refused(s, page)).then_some(page);
    let mine = &mut s.screens.settings;
    mine.typed.clear();
    mine.open = true;
    mine.page = if may { page } else { Page::General };
    mine.refused = refused;
    mine.general = general::State::default();
    if s.screens.settings.about.is_none() {
        s.send(Ask::About.into());
    }
    if s.screens.settings.page == Page::Account {
        account::opened(s);
    }
    if s.screens.settings.page == Page::Models {
        crate::screens::models::shown(s);
    }
}

/// Shows a page at one of its settings, which has the keyboard then.
pub fn show_at(s: &mut App, page: Page, key: &'static str, tx: &mut Tx) {
    show(s, page);
    tx.scroll_into_view(key);
    tx.focus_when_shown(key, true);
}

/// Opens what the search or the palette found.
fn open(s: &mut App, hit: Hit, tx: &mut Tx) {
    if hit.entry.at == At::Elsewhere {
        close(s);
        return match hit.entry.page {
            Page::Setup => super::start::open(s),
            _ => super::go(s, Place::Connections, tx),
        };
    }
    match hit.find {
        Some(find) => show_at(s, hit.entry.page, find.key, tx),
        None => show(s, hit.entry.page),
    }
}

/// The workspace said who this person is: the page they asked for opens, or the one on show is no longer theirs.
fn settle(s: &mut App) {
    let mine = &s.screens.settings;
    let page = mine.refused.unwrap_or(mine.page);
    let refused = pages::refused(s, page);
    if mine.open && refused != mine.refused.is_some() {
        show(s, page);
    }
}

/// What a page began that nobody would see go on.
fn leave(s: &mut App) {
    if s.screens.settings.open && s.screens.settings.page == Page::Account {
        super::signin::account::left(s);
    }
}

pub fn close(s: &mut App) {
    leave(s);
    s.screens.settings.open = false;
    s.screens.settings.typed.clear();
}

/// Settings needs a workspace under it.
fn can(s: &App) -> bool {
    super::trouble::missing(s).is_none() && super::shown(s) != Screen::SignIn
}

impl Part for State {
    fn bot(s: &mut App) {
        // Another chat opened: the bot's pages follow it.
        s.screens.settings.bot = None;
    }
    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        (s.screens.settings.open && can(s)).then(|| frame::sheet(s, cx).children(account::dialog(s, cx)))
    }
    fn on(s: &App, command: Command) -> On {
        match command {
            Command::Settings if can(s) => On::Yes,
            Command::Settings => On::Grey,
            _ => On::Hidden,
        }
    }
    fn run(s: &mut App, _: Command, _: &mut Tx) {
        show(s, Page::General);
    }
    fn takes(place: &Place) -> bool {
        matches!(place, Place::Settings(_))
    }
    fn go(s: &mut App, place: Place, _: &mut Tx) {
        if let Place::Settings(page) = place {
            show(s, page);
        }
    }
    fn offers(s: &App) -> Vec<Offer> {
        let told = |hit: &Hit| !hit.about().is_empty();
        let offer = |hit: Hit| Offer {
            id: format!("settings:{}", hit.key()),
            title: hit.label().into(),
            detail: hit.about().into(),
            group: Group::Settings,
            also: hit.also(),
            run: std::rc::Rc::new(move |s, tx| open(s, hit, tx)),
        };
        pages::hits(s).filter(told).map(offer).collect()
    }
}

/// The time the pages go by: a picture's own, or now.
fn now(s: &App) -> i64 {
    s.shell.now.unwrap_or_else(crate::now)
}

/// What the link says of itself and of the workspaces, before the window has it.
pub(crate) fn told(s: &mut App, event: &Event) {
    account::told(s, event);
}

/// What the link says.
pub fn heard(s: &mut App, heard: Heard) {
    match heard {
        Heard::About(about) => {
            s.screens.settings.about = Some(about);
            settle(s);
        }
        heard => account::heard(s, heard),
    }
}
