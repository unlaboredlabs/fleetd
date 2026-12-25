//! One folder and one line here for each screen and each part of one; its writer changes nothing else outside its
//! folder. What a folder can take part in is `Part`; what the link tells it comes through `heard`.

use link::calls::Heard;
use rune::{Cx, El, Tx, col, text};

use crate::State;
use crate::commands::{Command, On};
use crate::theme;

pub mod cards;
pub mod palette;
mod part;

pub use part::{Act, Offer, Part, Place, go};

macro_rules! screens {
    (screens { $($folder:ident: $name:ident,)* } parts { $($part:ident,)* }) => {
        $(pub mod $folder;)*
        $(pub mod $part;)*

        /// The screen the window shows.
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
        pub enum Screen {
            #[default]
            $($name,)*
        }

        /// Every folder's own state, under its name: `s.screens.chat`.
        #[derive(Default)]
        pub struct Screens {
            $(pub $folder: $folder::State,)*
            $(pub $part: $part::State,)*
        }

        pub fn view(s: &State, cx: &mut Cx<State>) -> El {
            match shown(s) {
                $(Screen::$name => $folder::view(s, cx),)*
            }
        }

        fn came(s: &mut State, screen: Screen) {
            match screen {
                $(Screen::$name => <$folder::State as Part>::shown(s),)*
            }
        }

        fn left(s: &mut State, screen: Screen) {
            match screen {
                $(Screen::$name => <$folder::State as Part>::left(s),)*
            }
        }

        /// Another workspace is on show: what was read from the one before goes.
        pub(crate) fn moved(s: &mut State) {
            $(if <$folder::State as Part>::PER_WORKSPACE {
                s.screens.$folder = Default::default();
            })*
            $(if <$part::State as Part>::PER_WORKSPACE {
                s.screens.$part = Default::default();
            })*
            came(s, s.screen);
        }

        screens!(@all $($folder::State,)* $($part::State,)* palette::Palette,);
    };
    (@all $($all:ty,)*) => {
        pub(crate) fn bot(s: &mut State) {
            $(<$all as Part>::bot(s);)*
        }

        /// For the panel: which of its tabs is on show now.
        pub fn tab(s: &mut State, tab: Option<panel::Tab>) {
            $(<$all as Part>::tab(s, tab);)*
        }

        /// For the panel: whether what is open in this tab wants a page's width.
        pub(crate) fn wide(s: &State, tab: panel::Tab) -> bool {
            $(<$all as Part>::wide(s, tab))||*
        }

        pub(crate) fn back(s: &mut State, tab: panel::Tab, tx: &mut Tx) -> bool {
            $(<$all as Part>::back(s, tab, tx))||*
        }

        pub(crate) fn tick(s: &mut State, now: f64, tx: &mut Tx) -> bool {
            let mut draw = false;
            $(draw |= <$all as Part>::tick(s, now, tx);)*
            draw
        }

        /// The later over the earlier: the palette on top.
        pub(crate) fn layers(s: &State, cx: &mut Cx<State>) -> Vec<El> {
            let mut out = Vec::new();
            $(out.extend(<$all as Part>::layer(s, cx));)*
            out
        }

        pub(crate) fn front(s: &mut State, on: bool, tx: &mut Tx) {
            $(<$all as Part>::front(s, on, tx);)*
        }

        pub(crate) fn on(s: &State, command: Command) -> On {
            $(match <$all as Part>::on(s, command) {
                On::Hidden => {}
                on => return on,
            })*
            On::Hidden
        }

        /// By the first that has it.
        pub(crate) fn run(s: &mut State, command: Command, tx: &mut Tx) {
            $(if <$all as Part>::on(s, command) != On::Hidden {
                return <$all as Part>::run(s, command, tx);
            })*
        }

        /// Whether this app opens it; else a link goes to the browser.
        pub fn has(place: &Place) -> bool {
            $(<$all as Part>::takes(place))||*
        }

        fn open(s: &mut State, place: Place, tx: &mut Tx) {
            $(if <$all as Part>::takes(&place) {
                return <$all as Part>::go(s, place, tx);
            })*
        }

        pub(crate) fn offers(s: &State) -> Vec<Offer> {
            let mut out = Vec::new();
            $(out.extend(<$all as Part>::offers(s));)*
            out
        }
    };
}

screens! {
    screens {
        chat: Chat,
        signin: SignIn,
        trouble: Trouble,
        updates: Updates,
        start: Start,
        factory: Factory,
        time: Time,
        sessions: Sessions,
    }
    parts {
        panel,
        pulls,
        plan,
        files,
        blocks,
        settings,
        // Their dialogs open over Settings.
        newbot,
        automations,
        connections,
        machines,
        bots,
        models,
        vault,
        admin,
    }
}

/// What an area of the link heard, to the folder that shows it.
pub(crate) fn heard(s: &mut State, heard: Heard) {
    match heard {
        Heard::Agents(heard) => {
            panel::heard(s, heard);
            chat::beside::fed(s);
        }
        Heard::Pulls(heard) => pulls::heard(s, heard),
        Heard::Plan(heard) => plan::heard(s, heard),
        Heard::Files(heard) => files::heard(s, heard),
        Heard::Find(heard) => palette::find::heard(s, heard),
        Heard::Projects(heard) => newbot::heard(s, heard),
        Heard::Automations(heard) => automations::heard(s, heard),
        Heard::Skills(heard) => automations::learned(s, heard),
        Heard::Settings(heard) => settings::heard(s, heard),
        Heard::Bots(heard) => bots::heard(s, heard),
        Heard::Models(heard) => models::heard(s, heard),
        Heard::Connections(heard) => connections::heard(s, heard),
        Heard::Vault(heard) => vault::heard(s, heard),
        Heard::Machines(heard) => machines::heard(s, heard),
        Heard::Admin(heard) => admin::heard(s, heard),
        Heard::Factory(heard) => factory::heard(s, heard),
        Heard::Time(heard) => time::heard(s, heard),
        Heard::Screens(heard) => sessions::heard(s, heard),
        Heard::Names(heard) => chat::named(s, heard),
        Heard::Blocks(heard) => blocks::heard(s, heard),
    }
}

/// The screen on show. Without a workspace to show, or one this app can't talk to, that comes first.
pub fn shown(s: &State) -> Screen {
    trouble::gate(s).unwrap_or(s.screen)
}

/// What isn't built yet says so.
pub(crate) fn missing(cx: &Cx<State>, name: &str) -> El {
    let t = theme::of(cx);
    let says = format!("{name} isn't in this app yet. Open it in fleetd.");
    let says = text(says).font(theme::md()).color(t.quiet);
    col().w_full().h_full().center().child(says)
}
