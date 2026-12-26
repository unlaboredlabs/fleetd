//! The one list of commands: the native menu, the keys, the palette and the shortcut sheet all read it, so a key or a
//! name is written once. Titles, keys and their order are today's app's (`shared/shortcuts.ts`, `main/menu.ts`).

use std::sync::OnceLock;

use rune::{Key, KeyEvent, PhysicalKeyCode, Shortcut, Tx};

use crate::State;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Command {
    NewBot,
    FocusComposer,
    Find,
    Factory,
    AgentTime,
    Palette,
    Shortcuts,
    ToggleSidebar,
    TogglePanel,
    PreviousWorkspace,
    NextWorkspace,
    ActualSize,
    ZoomIn,
    ZoomOut,
    FullScreen,
    PreviousBot,
    NextBot,
    NextNeedsYou,
    /// The nth bot of the sidebar, from 1.
    OpenBot(u8),
    Attach,
    HandBack,
    ScreenPerformance,
    Settings,
    // The program's own (`by_program`): they need the system, not a screen.
    About,
    CheckForUpdates,
    Close,
    Quit,
    Website,
    Docs,
    ReportProblem,
    RevealLogs,
    CopyDiagnostics,
    Licences,
}

/// The shortcut sheet's headings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Section {
    General,
    Bots,
    GoTo,
    Composer,
    Screens,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Menu {
    /// The Mac's application menu; elsewhere these are in File and Help.
    App,
    File,
    Edit,
    View,
    Bot,
    Help,
}

pub struct Entry {
    pub command: Command,
    pub id: &'static str,
    pub title: &'static str,
    /// As Rune parses them (`mod` is ⌘ on the Mac, Ctrl elsewhere); empty for none.
    pub keys: &'static str,
    pub section: Option<Section>,
    pub menu: Option<Menu>,
    /// A line above it in its menu.
    pub line: bool,
}

/// Whether a command does something now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum On {
    Yes,
    Grey,
    /// Not in this app, or not for this person: no menu item, no key, not in the palette.
    Hidden,
}

const fn entry(
    command: Command,
    id: &'static str,
    title: &'static str,
    keys: &'static str,
) -> Entry {
    Entry {
        command,
        id,
        title,
        keys,
        section: None,
        menu: None,
        line: false,
    }
}

impl Entry {
    const fn sheet(self, section: Section) -> Self {
        Self {
            section: Some(section),
            ..self
        }
    }
    const fn menu(self, menu: Menu) -> Self {
        Self {
            menu: Some(menu),
            ..self
        }
    }
    const fn line(self) -> Self {
        Self { line: true, ..self }
    }
    pub fn shortcut(&self) -> Option<Shortcut> {
        self.keys.parse().ok()
    }
    /// "⇧⌘." on the Mac, "Ctrl+Shift+." elsewhere.
    pub fn display(&self) -> Option<String> {
        let keys = self.shortcut()?.menu_display();
        Some(match self.command {
            // The key is named by what it does, as in today's menu.
            Command::ZoomIn => keys.replace('=', "+"),
            _ => keys,
        })
    }
}

/// In the menus' order.
#[rustfmt::skip]
pub static ALL: [Entry; 41] = [
    entry(Command::About, "app.about", "About fleetd native", "").menu(Menu::App),
    entry(Command::CheckForUpdates, "app.updates", "Check for Updates…", "").menu(Menu::App),
    entry(Command::NewBot, "projects.add", "New Bot…", "").menu(Menu::File),
    entry(Command::FocusComposer, "composer.focus", "Focus Composer", "mod+l").sheet(Section::General).menu(Menu::File),
    entry(Command::Attach, "composer.attach", "Attach a File", "mod+shift+a").sheet(Section::Composer),
    entry(Command::Settings, "settings.open", "Settings…", "mod+,").sheet(Section::GoTo).menu(Menu::App).line(),
    entry(Command::Close, "app.close", "Close", "mod+w").menu(Menu::File).line(),
    entry(Command::Quit, "app.quit", "Quit", "mod+q").menu(Menu::App),
    entry(Command::Find, "chat.find", "Find in Chat", "mod+f").sheet(Section::General).menu(Menu::Edit).line(),
    entry(Command::Factory, "factory.open", "Factory", "mod+;").sheet(Section::GoTo).menu(Menu::View),
    entry(Command::AgentTime, "time.open", "Agent Time", "").menu(Menu::View),
    entry(Command::Palette, "palette.toggle", "Command Palette", "mod+k").sheet(Section::General).menu(Menu::View).line(),
    entry(Command::Shortcuts, "shortcuts.show", "Keyboard Shortcuts", "mod+/").sheet(Section::General).menu(Menu::View),
    entry(Command::ToggleSidebar, "sidebar.toggle", "Toggle Sidebar", "mod+b").sheet(Section::General).menu(Menu::View).line(),
    entry(Command::TogglePanel, "panel.toggle", "Toggle Panel", "mod+alt+b").sheet(Section::General).menu(Menu::View),
    entry(Command::PreviousWorkspace, "hub.previous", "Previous Workspace", "mod+shift+[").sheet(Section::GoTo).menu(Menu::View).line(),
    entry(Command::NextWorkspace, "hub.next", "Next Workspace", "mod+shift+]").sheet(Section::GoTo).menu(Menu::View),
    entry(Command::ActualSize, "view.actualSize", "Actual Size", "mod+0").menu(Menu::View).line(),
    entry(Command::ZoomIn, "view.zoomIn", "Zoom In", "mod+=").menu(Menu::View),
    entry(Command::ZoomOut, "view.zoomOut", "Zoom Out", "mod+-").menu(Menu::View),
    entry(Command::FullScreen, "app.fullscreen", "Toggle Full Screen", FULL_SCREEN).menu(Menu::View).line(),
    entry(Command::PreviousBot, "project.previous", "Previous Bot", "mod+[").sheet(Section::Bots).menu(Menu::Bot),
    entry(Command::NextBot, "project.next", "Next Bot", "mod+]").sheet(Section::Bots).menu(Menu::Bot),
    entry(Command::NextNeedsYou, "project.nextNeedsYou", "Next Bot That Needs You", "mod+.").sheet(Section::Bots).menu(Menu::Bot),
    entry(Command::OpenBot(1), "project.open.1", "Open Bot 1 in the Sidebar", "mod+1").sheet(Section::Bots),
    entry(Command::OpenBot(2), "project.open.2", "Open Bot 2 in the Sidebar", "mod+2").sheet(Section::Bots),
    entry(Command::OpenBot(3), "project.open.3", "Open Bot 3 in the Sidebar", "mod+3").sheet(Section::Bots),
    entry(Command::OpenBot(4), "project.open.4", "Open Bot 4 in the Sidebar", "mod+4").sheet(Section::Bots),
    entry(Command::OpenBot(5), "project.open.5", "Open Bot 5 in the Sidebar", "mod+5").sheet(Section::Bots),
    entry(Command::OpenBot(6), "project.open.6", "Open Bot 6 in the Sidebar", "mod+6").sheet(Section::Bots),
    entry(Command::OpenBot(7), "project.open.7", "Open Bot 7 in the Sidebar", "mod+7").sheet(Section::Bots),
    entry(Command::OpenBot(8), "project.open.8", "Open Bot 8 in the Sidebar", "mod+8").sheet(Section::Bots),
    entry(Command::OpenBot(9), "project.open.9", "Open Bot 9 in the Sidebar", "mod+9").sheet(Section::Bots),
    entry(Command::HandBack, "session.handBack", "Hand Back the Page", "mod+shift+enter").sheet(Section::Screens),
    entry(Command::ScreenPerformance, "session.perf", "Show or Hide Screen Performance", "mod+shift+p").sheet(Section::Screens),
    entry(Command::Website, "help.website", "fleetd on GitHub", "").menu(Menu::Help),
    entry(Command::Docs, "help.docs", "Docs", "").menu(Menu::Help),
    entry(Command::ReportProblem, "help.report", "Report a Problem…", "").menu(Menu::Help).line(),
    entry(Command::RevealLogs, "help.logs", "Reveal Logs", "").menu(Menu::Help),
    entry(Command::CopyDiagnostics, "help.diagnostics", "Copy Diagnostics", "").menu(Menu::Help),
    entry(Command::Licences, "help.licences", "Open Source Licences", "").menu(Menu::Help).line(),
];

const FULL_SCREEN: &str = if cfg!(target_os = "macos") {
    "ctrl+cmd+f"
} else {
    "f11"
};

/// The command a key press is. Letters follow the layout; punctuation and digits are where they sit, the keypad's too.
pub fn pressed(event: &KeyEvent, physical: Option<PhysicalKeyCode>) -> Option<&'static Entry> {
    if let Some(size) = sized(event) {
        return ALL.iter().find(|entry| entry.command == size);
    }
    ALL.iter().find(|entry| {
        entry
            .shortcut()
            .is_some_and(|shortcut| matches(&shortcut, event, physical))
    })
}

/// Plus and minus are what is typed, with Shift where a layout wants it, as every app takes them. On a German keyboard minus
/// sits where the shortcut sheet's / is.
fn sized(event: &KeyEvent) -> Option<Command> {
    let held = event.mods;
    // Elsewhere than on a Mac, `cmd` is Ctrl, and `ctrl` says so again.
    let more = held.alt || (held.ctrl != held.cmd || held.logo) && !cfg!(target_os = "macos");
    if !held.cmd || more || cfg!(target_os = "macos") && held.ctrl {
        return None;
    }
    match event.key {
        Key::Command('+' | '=') => Some(Command::ZoomIn),
        Key::Command('-') if !held.shift => Some(Command::ZoomOut),
        _ => None,
    }
}

fn matches(shortcut: &Shortcut, event: &KeyEvent, physical: Option<PhysicalKeyCode>) -> bool {
    use PhysicalKeyCode as P;
    let (want, held) = (shortcut.modifiers(), event.mods);
    // Every modifier counts, or Ctrl+⌘K would be ⌘K.
    let same = want.shift == held.shift
        && want.alt == held.alt
        && want.cmd == held.cmd
        && want.ctrl == held.ctrl
        && (cfg!(target_os = "macos") || want.logo == held.logo);
    if !same {
        return false;
    }
    let key = shortcut.physical_key();
    let letter = format!("{key:?}")
        .strip_prefix("Key")
        .and_then(|l| l.chars().next())
        .map(|l| l.to_ascii_lowercase());
    if let Some(letter) = letter {
        return match &event.key {
            Key::Command(c) if c.is_ascii_alphabetic() => c.to_ascii_lowercase() == letter,
            // A layout without Latin letters: where the key sits.
            _ => physical == Some(key),
        };
    }
    let sits = match physical {
        Some(P::NumpadEnter) => Some(P::Enter),
        Some(P::Numpad0) => Some(P::Digit0),
        Some(P::Numpad1) => Some(P::Digit1),
        Some(P::Numpad2) => Some(P::Digit2),
        Some(P::Numpad3) => Some(P::Digit3),
        Some(P::Numpad4) => Some(P::Digit4),
        Some(P::Numpad5) => Some(P::Digit5),
        Some(P::Numpad6) => Some(P::Digit6),
        Some(P::Numpad7) => Some(P::Digit7),
        Some(P::Numpad8) => Some(P::Digit8),
        Some(P::Numpad9) => Some(P::Digit9),
        other => other,
    };
    sits == Some(key)
}

/// What the program does for the commands no screen can: set once by the app.
static PROGRAM: OnceLock<fn(&mut State, Command, &mut Tx)> = OnceLock::new();

pub fn by_program(run: fn(&mut State, Command, &mut Tx)) {
    let _ = PROGRAM.set(run);
}

/// Runs a command, from a menu, a key or the palette alike. False when it does nothing now.
pub fn run(s: &mut State, command: Command, tx: &mut Tx) -> bool {
    if on(s, command) != On::Yes {
        return false;
    }
    if !matches!(command, Command::Palette | Command::Shortcuts) {
        crate::screens::palette::close(s);
    }
    // Their place is in the chat under Settings.
    if matches!(
        command,
        Command::Find | Command::FocusComposer | Command::Attach | Command::TogglePanel
    ) {
        crate::screens::settings::close(s);
    }
    // Another chat stands there at once.
    if matches!(
        command,
        Command::PreviousBot | Command::NextBot | Command::NextNeedsYou | Command::OpenBot(_)
    ) {
        tx.instant();
    }
    match command {
        Command::PreviousBot => step(s, false, |_| true),
        Command::NextBot => step(s, true, |_| true),
        Command::NextNeedsYou => step(s, true, |bot| bot.waits()),
        Command::OpenBot(n) => {
            let bot = sidebar(s).nth(usize::from(n) - 1).map(|b| b.id.clone());
            if let Some(bot) = bot {
                s.open_chat(bot, None);
            }
        }
        Command::ToggleSidebar => s.shell.close(!s.shell.closed()),
        Command::FocusComposer => tx.focus(crate::screens::chat::composer::FIELD, false),
        Command::Attach => crate::screens::chat::composer::pick(s, tx),
        Command::ActualSize => s.shell.size = 1.0,
        Command::ZoomIn => s.shell.step(true),
        Command::ZoomOut => s.shell.step(false),
        Command::Palette => crate::screens::palette::toggle(s, tx),
        Command::Shortcuts => crate::screens::palette::toggle_sheet(s),
        Command::PreviousWorkspace => workspace(s, false),
        Command::NextWorkspace => workspace(s, true),
        Command::About
        | Command::CheckForUpdates
        | Command::FullScreen
        | Command::Close
        | Command::Quit
        | Command::Website
        | Command::Docs
        | Command::ReportProblem
        | Command::RevealLogs
        | Command::CopyDiagnostics
        | Command::Licences => {
            if let Some(program) = PROGRAM.get() {
                program(s, command, tx);
            }
        }
        _ => crate::screens::run(s, command, tx),
    }
    true
}

/// A screen's own commands are answered in its folder (`Part::on`, `Part::run`); one without a screen yet is hidden.
pub fn on(s: &State, command: Command) -> On {
    let when = |yes: bool| if yes { On::Yes } else { On::Grey };
    match command {
        Command::PreviousBot | Command::NextBot => when(sidebar(s).nth(1).is_some()),
        Command::NextNeedsYou => {
            when(sidebar(s).any(|b| b.waits() && s.open.as_ref() != Some(&b.id)))
        }
        Command::ToggleSidebar
        | Command::Palette
        | Command::Shortcuts
        | Command::ActualSize
        | Command::ZoomIn
        | Command::ZoomOut => On::Yes,
        Command::FocusComposer | Command::Attach => {
            when(s.screen == crate::screens::Screen::Chat && s.open.is_some())
        }
        Command::PreviousWorkspace | Command::NextWorkspace => {
            when(s.workspaces.iter().any(|w| w.id != s.workspace))
        }
        Command::OpenBot(n) => when(sidebar(s).nth(usize::from(n) - 1).is_some()),
        Command::About
        | Command::CheckForUpdates
        | Command::FullScreen
        | Command::Close
        | Command::Quit
        | Command::Website
        | Command::Docs
        | Command::ReportProblem
        | Command::RevealLogs
        | Command::CopyDiagnostics
        | Command::Licences => On::Yes,
        _ => crate::screens::on(s, command),
    }
}

/// The bots as the sidebar shows them.
fn sidebar(s: &State) -> impl Iterator<Item = &link::model::Bot> {
    crate::shell::order::shown(s).into_iter()
}

/// Shows the workspace before or after this one, around the end.
fn workspace(s: &State, forward: bool) {
    let all = &s.workspaces;
    let here = all.iter().position(|w| w.id == s.workspace).unwrap_or(0);
    let by = if forward { 1 } else { all.len().max(1) - 1 };
    if let Some(next) = all.get((here + by) % all.len().max(1)) {
        s.send(link::model::Command::Switch(next.id.clone()));
    }
}

/// The next bot from the open one that `takes` accepts, around the end.
fn step(s: &mut State, forward: bool, takes: impl Fn(&link::model::Bot) -> bool) {
    let bots: Vec<_> = sidebar(s).collect();
    let count = bots.len();
    let here = bots.iter().position(|b| Some(&b.id) == s.open.as_ref());
    let found = (1..=count)
        .map(|by| match (here, forward) {
            (Some(at), true) => (at + by) % count,
            (Some(at), false) => (at + count - by) % count,
            (None, true) => by - 1,
            (None, false) => count - by,
        })
        .find(|&i| Some(i) != here && takes(bots[i]));
    if let Some(bot) = found.map(|i| bots[i].id.clone()) {
        s.open_chat(bot, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::model::{Bot, BotId, HIDDEN, Section as Bots};
    use rune::Mods;

    fn bot(id: &str, needs_you: bool) -> Bot {
        Bot {
            id: BotId {
                machine: "devbox".into(),
                project: id.into(),
            },
            needs_you,
            ..Bot::default()
        }
    }

    fn held() -> Mods {
        let mac = cfg!(target_os = "macos");
        Mods {
            cmd: true,
            ctrl: !mac,
            logo: false,
            ..Mods::default()
        }
    }

    fn press(c: char, mods: Mods, physical: PhysicalKeyCode) -> Option<Command> {
        let event = KeyEvent {
            key: Key::Command(c),
            mods,
        };
        pressed(&event, Some(physical)).map(|e| e.command)
    }

    #[test]
    fn every_id_and_key_is_one_command() {
        for (i, a) in ALL.iter().enumerate() {
            assert!(a.keys.is_empty() || a.shortcut().is_some(), "{}", a.keys);
            for b in &ALL[i + 1..] {
                assert_ne!(a.id, b.id);
                assert!(
                    a.keys.is_empty() || a.keys != b.keys,
                    "{} and {}",
                    a.id,
                    b.id
                );
            }
        }
    }

    #[test]
    fn letters_follow_the_layout_and_the_rest_where_it_sits() {
        use PhysicalKeyCode as P;
        assert_eq!(press('k', held(), P::KeyK), Some(Command::Palette));
        // Dvorak's K sits elsewhere; Cyrillic's types no Latin letter.
        assert_eq!(press('k', held(), P::KeyV), Some(Command::Palette));
        assert_eq!(press('л', held(), P::KeyK), Some(Command::Palette));
        assert_eq!(
            press('ü', held(), P::BracketLeft),
            Some(Command::PreviousBot)
        );
        assert_eq!(press('3', held(), P::Numpad3), Some(Command::OpenBot(3)));
        // A US =, with Shift and without; a German + and −, which sit at ] and /.
        let shift = Mods {
            shift: true,
            ..held()
        };
        for (c, mods, key) in [
            ('=', held(), P::Equal),
            ('+', shift, P::Equal),
            ('=', shift, P::Equal),
            ('+', held(), P::BracketRight),
            ('+', held(), P::NumpadAdd),
        ] {
            assert_eq!(press(c, mods, key), Some(Command::ZoomIn));
        }
        for key in [P::Minus, P::Slash, P::NumpadSubtract] {
            assert_eq!(press('-', held(), key), Some(Command::ZoomOut));
        }
        assert_eq!(press('à', held(), P::Digit0), Some(Command::ActualSize));
        let shift = Mods {
            shift: true,
            ..held()
        };
        assert_eq!(press('k', shift, P::KeyK), None);
        assert_eq!(
            press('{', shift, P::BracketLeft),
            Some(Command::PreviousWorkspace)
        );
        let mut both = held();
        both.logo = !cfg!(target_os = "macos");
        both.ctrl = true;
        assert_eq!(press('k', both, P::KeyK), None);
        assert_eq!(press('k', Mods::default(), P::KeyK), None);
    }

    #[test]
    fn keys_read_as_the_system_writes_them() {
        let keys = |command| {
            ALL.iter()
                .find(|e| e.command == command)
                .and_then(Entry::display)
        };
        let mac = cfg!(target_os = "macos");
        let want = if mac { "⇧⌘[" } else { "Ctrl+Shift+[" };
        assert_eq!(keys(Command::PreviousWorkspace).as_deref(), Some(want));
        assert_eq!(keys(Command::Docs), None);
        let want = if mac { "⌘+" } else { "Ctrl++" };
        assert_eq!(keys(Command::ZoomIn).as_deref(), Some(want));
    }

    #[test]
    fn stepping_goes_around_and_skips_hidden_bots() {
        let mut s = State {
            bots: vec![
                bot("a", false),
                bot("b", true),
                bot("c", false),
                bot("d", true),
            ],
            ..State::default()
        };
        s.shell.by_name = true;
        s.sections = vec![Bots {
            id: HIDDEN.into(),
            name: String::new(),
            bots: vec![s.bots[1].id.clone()],
        }];
        let at = |s: &mut State, forward, needs: bool| {
            step(s, forward, |b| !needs || b.waits());
            s.open.as_ref().unwrap().project.clone()
        };
        assert_eq!(at(&mut s, true, false), "a");
        assert_eq!(at(&mut s, true, false), "c");
        assert_eq!(at(&mut s, false, false), "a");
        assert_eq!(at(&mut s, false, false), "d");
        assert_eq!(on(&s, Command::NextNeedsYou), On::Grey);
        assert_eq!(at(&mut s, true, false), "a");
        assert_eq!(on(&s, Command::NextNeedsYou), On::Yes);
        assert_eq!(at(&mut s, true, true), "d");
        assert_eq!(on(&s, Command::OpenBot(3)), On::Yes);
        assert_eq!(on(&s, Command::OpenBot(4)), On::Grey);
    }
}
