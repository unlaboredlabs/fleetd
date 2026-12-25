//! The palette: every key gives its rows, a bot of another workspace opens once that is on show, and a row's further
//! actions are one key away and one key back.

use std::sync::mpsc::{Receiver, channel};

use link::calls;
use link::calls::find::{Ask, Heard, Other};
use link::model::{Bot, BotId, Cause, Command, Conn, Event, Person, Workspace};
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
}

fn id(project: &str) -> BotId {
    BotId {
        machine: "devbox".into(),
        project: project.into(),
    }
}

fn bots(names: &[&str]) -> Event {
    let bot = |name: &&str| Bot {
        id: id(&name.to_lowercase()),
        title: name.to_string(),
        ..Bot::default()
    };
    Event::Bots(names.iter().map(bot).collect())
}

fn on(current: &str) -> Event {
    let workspace = |name: &str| Workspace {
        id: name.to_lowercase(),
        name: name.into(),
        ..Workspace::default()
    };
    Event::Workspaces {
        all: vec![workspace("Home"), workspace("Work")],
        current: current.into(),
        me: Person::default(),
    }
}

impl Window {
    /// Two workspaces; in the one on show Shop is open. The palette is over it.
    fn new() -> Window {
        let (link, sent) = channel();
        let mut s = State {
            link: Some(link),
            ..State::default()
        };
        s.apply(on("home"));
        s.apply(bots(&["Shop", "Garden", "Books"]));
        s.apply(Event::Opened(id("shop")));
        let rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
        let mut w = Window { rt, sent, at: 0.0 };
        w.frames();
        w.toggle();
        w
    }

    fn frames(&mut self) {
        for _ in 0..3 {
            self.at += 0.3;
            let now = self.at;
            self.rt.update(|s, tx| {
                ui::poll(s, now, tx);
            });
            self.rt.frame(now);
        }
    }

    /// ⌘K, as the program sends it before any field sees it.
    fn toggle(&mut self) {
        self.rt.update(|s, tx| {
            ui::commands::run(s, ui::commands::Command::Palette, tx);
        });
        self.frames();
    }

    /// One key, and the one frame after it.
    fn key(&mut self, key: Key, mods: Mods) {
        self.rt.key(KeyEvent { key, mods });
        self.at += 0.016;
        self.rt.frame(self.at);
    }

    fn press(&mut self, key: Key) {
        self.key(key, Mods::default());
    }

    fn typed(&mut self, words: &str) {
        for c in words.chars() {
            self.press(Key::Text(c.to_string()));
        }
    }

    fn shows(&mut self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }

    fn hear(&mut self, event: impl Into<Event>) {
        let event = event.into();
        self.rt.update(|s, tx| s.hear(event, tx));
        self.frames();
    }

    fn sent(&self) -> Vec<Command> {
        self.sent.try_iter().collect()
    }

    fn open(&mut self) -> Option<BotId> {
        let mut open = None;
        self.rt.update(|s, _| open = s.open.clone());
        open
    }
}

fn found(heard: Heard) -> Event {
    Event::Heard(calls::Heard::Find(heard))
}

const GARDEN: &str = "palette:bot:home:devbox/garden";
const LEDGER: &str = "palette:bot:work:devbox/ledger";

#[test]
fn a_key_gives_its_rows_in_the_next_frame_and_return_opens_the_first() {
    let mut w = Window::new();
    assert!(w.sent().iter().any(|c| matches!(
        c,
        Command::Ask(calls::Ask::Find(Ask::Reach { open: Some(_) }))
    )));
    assert!(w.shows(GARDEN) && w.shows("palette:bot:home:devbox/shop"));
    w.press(Key::Text("g".into()));
    w.press(Key::Text("a".into()));
    assert!(w.shows(GARDEN) && !w.shows("palette:bot:home:devbox/shop"));
    w.press(Key::Enter);
    assert_eq!(w.open(), Some(id("garden")));
    assert!(!w.shows("palette"));
}

#[test]
fn a_bot_of_another_workspace_opens_once_that_is_on_show() {
    let mut w = Window::new();
    w.hear(found(Heard::Others(vec![Other {
        workspace: "work".into(),
        name: "Work".into(),
        bot: id("ledger"),
        title: "Ledger".into(),
    }])));
    w.sent();
    w.typed("ledg");
    assert!(w.shows(LEDGER));
    w.press(Key::Enter);
    assert!(matches!(&w.sent()[..], [Command::Switch(to)] if to == "work"));
    assert_eq!(w.open(), Some(id("shop")));
    // The workspace comes with the chat it had last, and the bot that was meant opens over it.
    w.hear(on("work"));
    w.hear(bots(&["Mail", "Ledger"]));
    assert_eq!(w.open(), None);
    w.hear(Event::Opened(id("mail")));
    assert_eq!(w.open(), Some(id("ledger")));
    // Once: another chat isn't left for it.
    w.hear(Event::Opened(id("mail")));
    assert_eq!(w.open(), Some(id("mail")));
}

#[test]
fn a_rows_actions_are_a_key_away_and_a_key_back() {
    let mut w = Window::new();
    w.typed("ga");
    w.toggle();
    assert!(w.shows("palette.of.label") && !w.shows(GARDEN));
    w.press(Key::Escape);
    assert!(w.shows(GARDEN) && !w.shows("palette.of.label"));
    w.toggle();
    w.typed("hide");
    w.press(Key::Backspace);
    assert!(w.shows("palette.of.label"));
    w.press(Key::Enter);
    assert!(!w.shows("palette"));
    let sections =
        |c: &Command| matches!(c, Command::Sections(all) if all[0].bots == [id("garden")]);
    assert!(w.sent().iter().any(sections));
    // A row without any: ⌘K closes.
    w.toggle();
    w.typed("toggle sidebar");
    w.toggle();
    assert!(!w.shows("palette"));
}

#[test]
fn ctrl_n_and_p_step_and_the_last_row_looks_in_the_chat() {
    let mut w = Window::new();
    let mac = cfg!(target_os = "macos");
    let ctrl = Mods {
        ctrl: true,
        cmd: !mac,
        ..Mods::default()
    };
    let letter = |c: char| match mac {
        true => Key::Text(c.to_string()),
        false => Key::Command(c),
    };
    // From the open bot, the last of the three by name.
    w.key(letter('n'), ctrl);
    w.key(letter('p'), ctrl);
    w.key(letter('p'), ctrl);
    w.press(Key::Enter);
    assert_eq!(w.open(), Some(id("garden")));
    w.toggle();
    w.typed("xyzzy");
    w.sent();
    w.press(Key::Enter);
    assert!(w.shows("find"));
    let words = |c: &Command| matches!(c, Command::Ask(calls::Ask::Find(Ask::Words { query, .. })) if query.words == "xyzzy");
    assert!(w.sent().iter().any(words));
}

#[test]
fn looking_in_the_chat_from_over_settings_leaves_settings() {
    let mut w = Window::new();
    w.press(Key::Escape);
    w.frames();
    let look = |w: &mut Window| {
        w.rt.update(|s, tx| {
            ui::commands::run(s, ui::commands::Command::Settings, tx);
        });
        w.frames();
        assert!(w.shows("settings"));
        w.toggle();
        w.typed("xyzzy");
        w.press(Key::Enter);
        w.frames();
        assert!(w.shows("find") && !w.shows("settings"));
    };
    look(&mut w);
    look(&mut w);
}

#[test]
fn a_shortcut_over_the_palette_closes_it_and_works_once_and_one_that_is_off_leaves_it() {
    use ui::commands::{Command as Key, On, on, run};
    let mut w = Window::new();
    let press = |w: &mut Window, key: Key| {
        let mut out = (On::Grey, false, false);
        w.rt.update(|s, tx| out = (on(s, key), run(s, key, tx), s.shell.closed()));
        w.frames();
        out
    };
    // There are three bots.
    assert_eq!(press(&mut w, Key::OpenBot(9)), (On::Grey, false, false));
    assert!(w.shows("palette"));
    assert_eq!(press(&mut w, Key::ToggleSidebar), (On::Yes, true, true));
    assert!(!w.shows("palette"));
    w.toggle();
    assert_eq!(press(&mut w, Key::Settings), (On::Yes, true, true));
    assert!(!w.shows("palette"));
}

#[test]
fn a_simple_bot_has_no_places_for_agents_pull_requests_and_the_plan() {
    let mut w = Window::new();
    let of_shop = |w: &mut Window| {
        ["agents", "train", "checklist", "decisions", "asked"].map(|tab| {
            w.toggle();
            w.typed(tab);
            let shows = w.shows(&format!("palette:go:{tab}"));
            w.toggle();
            shows
        })
    };
    w.toggle();
    assert_eq!(of_shop(&mut w), [true; 5]);
    let simple = Bot {
        id: id("shop"),
        title: "Shop".into(),
        simple: true,
        ..Bot::default()
    };
    w.hear(Event::Bots(vec![simple]));
    assert_eq!(of_shop(&mut w), [false; 5]);
}

#[test]
fn a_key_builds_only_the_rows_in_sight_and_up_from_the_first_shows_the_last() {
    const LAST: &str = "palette:chat.find.words";
    let ledger = |n: usize| Other {
        workspace: "work".into(),
        name: "Work".into(),
        bot: id(&format!("ledger-{n}")),
        title: format!("Ledger {n}"),
    };
    let mut w = Window::new();
    w.hear(found(Heard::Others((0..500).map(ledger).collect())));
    w.typed("led");
    let built = |w: &mut Window| {
        let rows = (0..500).filter(|n| w.shows(&format!("palette:bot:work:devbox/ledger-{n}")));
        rows.count()
    };
    let first = built(&mut w);
    assert!((10..40).contains(&first), "{first} rows");
    assert!(!w.shows(LAST));
    w.press(Key::Up);
    w.frames();
    assert!(w.shows(LAST));
    // The next letter begins at the top again.
    w.typed("g");
    assert!(w.shows("palette:bot:work:devbox/ledger-0") && !w.shows(LAST));
}

#[test]
fn an_offline_workspace_is_called_again_from_the_palette() {
    let mut w = Window::new();
    assert!(!w.shows("palette:hub.retry"));
    w.hear(Event::Conn(Conn::Offline {
        hub: "http://devbox:4790".into(),
        cloud: false,
        cause: Cause::default(),
        retry_at: i64::MAX,
    }));
    w.sent();
    w.typed("reconnect");
    assert!(w.shows("palette:hub.retry"));
    w.press(Key::Enter);
    assert!(w.sent().iter().any(|c| matches!(c, Command::Retry)));
}
