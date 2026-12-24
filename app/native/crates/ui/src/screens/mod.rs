//! One folder and one line here per screen; its writer changes nothing else outside its folder.

use rune::{Cx, El, col, text};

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
            // Without a workspace to show, or one this app can't talk to, that comes first.
            match trouble::gate(s).unwrap_or(s.screen) {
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

/// A screen that isn't built yet says so.
fn missing(name: &str) -> El {
    col().w_full().h_full().center().child(text(format!(
        "{name} isn't in this app yet. Open it in fleetd."
    )))
}
