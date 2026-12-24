//! One folder and one line here per screen; its writer changes nothing else outside its folder.

use rune::{Cx, El, col, text};

use crate::theme;

pub mod cards;

macro_rules! screens {
    ($($folder:ident: $name:ident,)*) => {
        $(pub mod $folder;)*

        /// The screen the window shows.
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
        pub enum Screen {
            #[default]
            $($name,)*
        }

        /// Every screen's own state, under its folder's name: `s.screens.chat`.
        #[derive(Default)]
        pub struct Screens {
            $(pub $folder: $folder::State,)*
        }

        pub fn view(s: &crate::State, cx: &mut Cx<crate::State>) -> El {
            match shown(s) {
                $(Screen::$name => $folder::view(s, cx),)*
            }
        }
    };
}

screens! {
    chat: Chat,
    signin: SignIn,
    trouble: Trouble,
    updates: Updates,
    agents: Agents,
    pull_requests: PullRequests,
    plan: Plan,
    files: Files,
    palette: Palette,
    new_bot: NewBot,
    automations: Automations,
    settings: Settings,
    bots: Bots,
    models: Models,
    vault: Vault,
    admin: Admin,
    connections: Connections,
    factory: Factory,
    time: Time,
    sessions: Sessions,
    machines: Machines,
}

/// The screen on show. Without a workspace to show, or one this app can't talk to, that comes first.
pub fn shown(s: &crate::State) -> Screen {
    trouble::gate(s).unwrap_or(s.screen)
}

/// A screen that isn't built yet says so.
fn missing(cx: &Cx<crate::State>, name: &str) -> El {
    let t = theme::of(cx);
    let says = format!("{name} isn't in this app yet. Open it in fleetd.");
    let says = text(says).font(theme::md()).color(t.quiet);
    col().w_full().h_full().center().child(says)
}
