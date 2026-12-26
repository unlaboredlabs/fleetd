//! New bot as a person uses it, by keys and pointer: what the window asks of the workspace, and what it makes of the
//! answers. And a bot's menu: its name, its path, the archive with its way back, and its end.

use std::sync::mpsc::{Receiver, channel};

use link::calls;
use link::calls::projects::{
    Act, Ask, Folder, Found, GitHub, Heard, Holds, Made, New, Place, Progress, Remote, Source, Step,
};
use link::calls::settings::{About, Heard as Settings};
use link::model::{Bot, BotId, Command, Conn, Event, Machine, Trouble};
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

fn bot(project: &str, title: &str) -> Bot {
    Bot {
        id: id(project),
        title: title.into(),
        ..Bot::default()
    }
}

/// Two of GitHub's repos and one folder, all on or for the one machine.
fn found() -> Found {
    let remote = |repo: &str| Remote {
        repo: repo.into(),
        about: None,
        pushed: None,
        checkouts: Vec::new(),
    };
    Found {
        best: Some("devbox".into()),
        github: GitHub {
            on: Some("devbox".into()),
            problem: None,
            repos: vec![remote("acme/api"), remote("acme/web")],
        },
        machines: vec![Place {
            machine: "devbox".into(),
            online: true,
            root: Some("/home/dev/fleetd".into()),
            problem: None,
            repos: vec![Folder {
                name: "notes".into(),
                path: "/home/dev/src/notes".into(),
                project: None,
                remote: None,
                repo: None,
            }],
        }],
    }
}

impl Window {
    fn new(admin: bool) -> Window {
        let (link, sent) = channel();
        let mut s = State {
            link: Some(link),
            ..State::default()
        };
        s.apply(Event::Conn(Conn::Live {
            hub: "1".into(),
            protocol: link::PROTOCOL,
        }));
        s.apply(Event::Machines(vec![Machine {
            id: "devbox".into(),
            name: "devbox".into(),
            status: "online".into(),
            ..Machine::default()
        }]));
        s.apply(Event::Heard(calls::Heard::Settings(Settings::About(
            About {
                admin,
                ..About::default()
            },
        ))));
        s.apply(Event::Bots(vec![bot("shop", "Shop"), bot("docs", "Docs")]));
        s.apply(Event::Opened(id("docs")));
        let mut rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
        rt.window_focus(true);
        let mut w = Window { rt, sent, at: 0.0 };
        w.pass();
        w
    }

    /// Half a second: what moves has come to rest.
    fn pass(&mut self) {
        for _ in 0..5 {
            self.at += 0.1;
            let now = self.at;
            self.rt.update(|s, tx| {
                ui::poll(s, now, tx);
            });
            self.rt.frame(now);
        }
    }

    fn sees(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }

    fn middle(&self, key: &str) -> (f32, f32) {
        let [x, y, w, h] = self.rt.presented(key).expect(key).0;
        (x + w / 2.0, y + h / 2.0)
    }

    fn press(&mut self, key: &str) {
        let (x, y) = self.middle(key);
        self.rt.pointer_move(x, y);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.pass();
    }

    fn key(&mut self, key: Key) {
        self.rt.key(KeyEvent {
            key,
            mods: Mods::default(),
        });
        self.pass();
    }

    fn typed(&mut self, words: &str) {
        for c in words.chars() {
            self.rt.key(KeyEvent {
                key: Key::Text(c.to_string()),
                mods: Mods::default(),
            });
        }
        self.pass();
    }

    fn hear(&mut self, heard: Heard) {
        self.rt
            .update(|s, _| s.apply(Event::Heard(calls::Heard::Projects(heard))));
        self.pass();
    }

    /// What it asked since the last time.
    fn asked(&self) -> Vec<Ask> {
        let all = self.sent.try_iter().filter_map(|c| match c {
            Command::Ask(calls::Ask::Projects(ask)) => Some(ask),
            _ => None,
        });
        all.collect()
    }

    /// New bot from the sidebar, with what the workspace found.
    fn opened(admin: bool) -> Window {
        let mut w = Window::new(admin);
        w.press("new-bot");
        assert_eq!(w.asked(), [Ask::Look]);
        w.hear(Heard::Found(Ok(found())));
        w
    }

    fn menu(&mut self, project: &str, row: usize) {
        let (x, y) = self.middle(&format!("row.devbox/{project}"));
        self.rt.secondary_down(x, y);
        self.rt.secondary_up(x, y);
        self.pass();
        self.press(&format!("menu-{row}"));
    }

    fn toast(&self) -> &str {
        self.rt.state.toast.as_ref().map_or("", |t| t.title())
    }
}

fn trouble(message: &str) -> Trouble {
    Trouble {
        code: "refused".into(),
        message: message.into(),
        fix: None,
    }
}

fn new(title: &str, folder: Option<&str>, repos: bool) -> Ask {
    Ask::Create(New {
        title: title.into(),
        // Only a folder is on one; else the workspace picks what is best.
        machine: folder.map(|_| "devbox".into()),
        folder: folder.map(Into::into),
        repos,
        ..New::default()
    })
}

fn made(project: &str) -> Heard {
    Heard::Made(Ok(Made {
        bot: Some(id(project)),
        path: format!("/home/dev/fleetd/{project}"),
    }))
}

#[test]
fn a_bot_without_a_repo_is_a_name_and_return() {
    let mut w = Window::opened(true);
    w.typed("Notes");
    w.key(Key::Enter);
    assert_eq!(w.asked(), [new("Notes", None, false)]);
    w.hear(made("notes"));
    assert!(!w.sees("newbot"), "nothing is left to show");
    assert_eq!(w.toast(), "Notes is ready");
    // Its chat opens once the list has it.
    assert_eq!(w.rt.state.open, Some(id("docs")));
    let bots = vec![bot("notes", "Notes"), bot("docs", "Docs")];
    w.rt.update(|s, _| s.apply(Event::Bots(bots)));
    w.pass();
    assert_eq!(w.rt.state.open, Some(id("notes")));
}

#[test]
fn a_repo_is_found_by_keys_named_by_itself_and_shown_as_it_comes_in() {
    let mut w = Window::opened(true);
    w.press("newbot.plus");
    w.typed("acme");
    assert!(w.sees("newbot.found.1"));
    w.key(Key::Down);
    w.key(Key::Enter);
    assert!(w.sees("newbot.repo.gh:acme/web"));
    assert!(!w.sees("newbot.add"), "the field goes once it added one");
    w.press("newbot.merges");
    w.press("newbot.create");
    assert_eq!(w.asked(), [new("web", None, true)]);

    w.hear(made("web"));
    let asked = w.asked();
    assert!(asked.contains(&Ask::Merges(id("web"))));
    let add = asked.into_iter().find_map(|a| match a {
        Ask::Add {
            bot, key, source, ..
        } => Some((bot, key, source)),
        _ => None,
    });
    let (bot, key, source) = add.expect("the repo follows its bot");
    assert_eq!(source, Source::Clone("acme/web".into()));
    let step = |step| Heard::Step {
        bot: bot.clone(),
        key: key.clone(),
        step,
    };
    let percent = Progress {
        phase: link::calls::projects::Phase::Receiving,
        percent: Some(40),
        detail: None,
    };
    w.hear(step(Step::Started { separate: false }));
    w.hear(step(Step::Cloning(percent)));
    // Hidden, it goes on, and a toast says how it ended.
    w.key(Key::Escape);
    assert!(!w.sees("newbot"));
    w.hear(step(Step::Added {
        path: "/home/dev/fleetd/web".into(),
        archived: None,
    }));
    assert!(w.rt.state.toast.is_some());
}

#[test]
fn escape_closes_the_field_first_and_then_the_dialog() {
    let mut w = Window::opened(true);
    w.press("newbot.plus");
    assert!(w.sees("newbot.add"));
    w.key(Key::Escape);
    assert!(!w.sees("newbot.add") && w.sees("newbot"));
    w.key(Key::Escape);
    assert!(!w.sees("newbot"));
    assert_eq!(w.asked(), [Ask::Leave]);
}

#[test]
fn a_repo_typed_and_not_yet_added_goes_along() {
    let mut w = Window::opened(true);
    w.press("newbot.plus");
    w.typed("/home/dev/src/notes");
    w.press("newbot.create");
    assert_eq!(w.asked(), [new("notes", Some("/home/dev/src/notes"), true)]);
}

#[test]
fn one_refused_says_why_and_leads_back_to_what_was_typed() {
    let mut w = Window::opened(true);
    w.typed("Notes");
    w.key(Key::Enter);
    w.asked();
    w.hear(Heard::Made(Err(trouble("The disk is full."))));
    assert!(w.sees("newbot.back"));
    w.press("newbot.back");
    w.press("newbot.create");
    assert_eq!(w.asked(), [new("Notes", None, false)]);
}

#[test]
fn only_an_admin_has_the_switch_for_merging_and_deletes_a_bot() {
    let w = Window::opened(false);
    assert!(!w.sees("newbot.merges"));
    let menu = |admin: bool| {
        let mut w = Window::new(admin);
        let (x, y) = w.middle("row.devbox/shop");
        w.rt.secondary_down(x, y);
        w.rt.secondary_up(x, y);
        w.pass();
        (0..30).filter(|i| w.sees(&format!("menu-{i}"))).count()
    };
    assert_eq!(menu(true), menu(false) + 1);
}

/// Where the rows of a bot's menu are, after its place in the list; the lines between them count.
const RENAME: usize = 4;
const PATH: usize = 6;
const ARCHIVE: usize = 8;
const DELETE: usize = 10;

#[test]
fn a_new_name_takes_the_place_of_the_old_one() {
    let mut w = Window::new(true);
    w.menu("shop", RENAME);
    // The old name is selected: what is typed replaces it.
    w.typed("Store");
    w.key(Key::Enter);
    assert_eq!(w.asked(), [Ask::Rename(id("shop"), "Store".into())]);
    let did = |out| Heard::Did {
        bot: id("shop"),
        act: Act::Renamed,
        out,
    };
    w.key(Key::Escape);
    assert!(w.sees("bot.name"), "nothing closes it until the answer");
    w.hear(did(Err(trouble("The name is taken."))));
    assert!(w.sees("bot.name"));
    w.key(Key::Enter);
    w.hear(did(Ok(())));
    assert!(!w.sees("bot.name"));
}

#[test]
fn an_archived_bot_comes_back_by_the_toast() {
    let mut w = Window::new(true);
    w.menu("shop", ARCHIVE);
    assert_eq!(w.asked(), [Ask::Archive(id("shop"), true)]);
    w.hear(Heard::Did {
        bot: id("shop"),
        act: Act::Archived,
        out: Ok(()),
    });
    assert_eq!(w.toast(), "Shop archived");
    w.press("toast.act");
    assert_eq!(w.asked(), [Ask::Archive(id("shop"), false)]);
}

fn put_away(out: Result<(), Trouble>) -> Heard {
    Heard::Did {
        bot: id("shop"),
        act: Act::Archived,
        out,
    }
}

#[test]
fn an_archived_bot_leaves_the_list_at_once() {
    let mut w = Window::new(true);
    w.rt.update(|s, _| s.open_chat(id("shop"), None));
    w.pass();
    // Its chat is open: its menu has no Open.
    w.menu("shop", ARCHIVE - 1);
    assert!(!w.sees("row.devbox/shop"), "before the workspace answered");
    assert_eq!(w.rt.state.open, Some(id("docs")), "its chat goes with it");
    // The workspace's list has it a while longer.
    let both = || Event::Bots(vec![bot("shop", "Shop"), bot("docs", "Docs")]);
    w.rt.update(|s, _| s.apply(both()));
    w.pass();
    assert!(!w.sees("row.devbox/shop"));
    w.hear(put_away(Ok(())));
    w.rt.update(|s, _| s.apply(both()));
    w.rt.update(|s, _| s.apply(Event::Bots(vec![bot("docs", "Docs")])));
    w.pass();
    assert_eq!(w.toast(), "Shop archived");
    // Back, by whoever did it.
    w.press("toast.act");
    w.rt.update(|s, _| s.apply(both()));
    w.pass();
    assert!(w.sees("row.devbox/shop"));
}

#[test]
fn a_bot_brought_back_elsewhere_shows_though_the_list_lost_it_before_the_answer() {
    let mut w = Window::new(true);
    w.menu("shop", ARCHIVE);
    w.rt.update(|s, _| s.apply(Event::Bots(vec![bot("docs", "Docs")])));
    w.hear(put_away(Ok(())));
    assert!(!w.sees("row.devbox/shop"));
    w.rt.update(|s, _| s.apply(Event::Bots(vec![bot("shop", "Shop"), bot("docs", "Docs")])));
    w.pass();
    assert!(w.sees("row.devbox/shop"));
}

#[test]
fn a_bot_that_could_not_be_archived_stands_where_it_stood() {
    let mut w = Window::new(true);
    w.menu("shop", ARCHIVE);
    assert!(!w.sees("row.devbox/shop"));
    w.hear(put_away(Err(trouble("devbox is offline."))));
    assert_eq!(w.toast(), "Couldn’t archive Shop");
    assert!(w.sees("row.devbox/shop"));
    assert_eq!(w.rt.state.bots[0].id, id("shop"));
}

#[test]
fn the_only_bot_leaves_no_chat_behind_and_brings_it_back() {
    let mut w = Window::new(true);
    w.rt.update(|s, _| s.apply(Event::Bots(vec![bot("shop", "Shop")])));
    w.rt.update(|s, _| s.open_chat(id("shop"), None));
    w.pass();
    w.menu("shop", ARCHIVE - 1);
    assert_eq!(w.rt.state.open, None);
    w.hear(put_away(Err(trouble("devbox is offline."))));
    assert_eq!(w.rt.state.open, Some(id("shop")));
}

#[test]
fn a_path_is_copied_once_the_workspace_says_it() {
    let mut w = Window::new(true);
    w.menu("shop", PATH);
    assert_eq!(w.asked(), [Ask::Path(id("shop"))]);
    w.hear(Heard::Path(Ok("/home/dev/src/shop".into())));
    assert_eq!(w.toast(), "Path copied");
}

#[test]
fn a_bot_is_deleted_only_once_it_is_known_what_goes_with_it() {
    let mut w = Window::new(true);
    w.menu("shop", DELETE);
    assert_eq!(w.asked(), [Ask::Holds(id("shop"))]);
    w.press("bot.go");
    assert_eq!(w.asked(), []);
    w.hear(Heard::Holds {
        bot: id("shop"),
        holds: Ok(Holds {
            path: "/home/dev/src/shop".into(),
            plain: false,
            unsaved: Ok(vec!["fix-cart".into()]),
        }),
    });
    w.press("bot.folder");
    w.press("bot.go");
    assert_eq!(
        w.asked(),
        [Ask::Remove {
            bot: id("shop"),
            folder: true
        }]
    );
    w.hear(Heard::Did {
        bot: id("shop"),
        act: Act::Removed { folder: true },
        out: Ok(()),
    });
    assert!(!w.sees("bot.go"));
    assert_eq!(w.toast(), "Shop deleted");
}

#[test]
fn a_bot_on_fleetds_computers_has_no_path_and_leaves_no_folder() {
    let mut w = Window::new(true);
    let atlas = BotId {
        machine: "hosted".into(),
        project: "atlas".into(),
    };
    let one = Bot {
        id: atlas.clone(),
        title: "Atlas".into(),
        ..Bot::default()
    };
    w.rt.update(|s, _| s.apply(Event::Bots(vec![one, bot("shop", "Shop")])));
    w.pass();
    let (x, y) = w.middle("row.hosted/atlas");
    w.rt.secondary_down(x, y);
    w.rt.secondary_up(x, y);
    w.pass();
    // Its menu has no path, so its delete is a row higher.
    w.press(&format!("menu-{}", DELETE - 1));
    assert_eq!(w.asked(), [Ask::Holds(atlas.clone())]);
    let holds = Holds {
        path: "/work/atlas".into(),
        plain: false,
        unsaved: Ok(Vec::new()),
    };
    w.hear(Heard::Holds {
        bot: atlas.clone(),
        holds: Ok(holds),
    });
    assert!(w.sees("bot.go") && !w.sees("bot.folder"));
    w.press("bot.go");
    assert_eq!(
        w.asked(),
        [Ask::Remove {
            bot: atlas.clone(),
            folder: false
        }]
    );
    w.hear(Heard::Did {
        bot: atlas,
        act: Act::Removed { folder: false },
        out: Ok(()),
    });
    assert_eq!(w.toast(), "Atlas deleted");
    assert!(!w.sees("toast.act"), "there is no folder to add again");
}

#[test]
fn only_what_a_chat_takes_is_offered_to_it() {
    let mut w = Window::new(true);
    let mut over = |what: &str| {
        w.rt.drag_files(vec![what.into()], Some((600.0, 300.0)));
        w.pass();
        let says = |words: &str| {
            w.rt.elements()
                .iter()
                .any(|e| e.text.as_deref() == Some(words))
        };
        let seen = says("Drop it to attach it");
        w.rt.drag_files_leave();
        w.pass();
        seen
    };
    assert!(over("/made-up/notes.txt"));
    assert!(!over("/"), "a folder is for a new bot");
}
