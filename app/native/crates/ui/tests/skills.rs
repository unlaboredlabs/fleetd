//! A bot's skills as a person goes through them in Settings: what each press asks of the workspace, that nothing typed
//! or answered is lost, and that a version shows what it changed.

use std::sync::mpsc::{Receiver, channel};

use link::calls::settings::{About, Heard as Settings};
use link::calls::skills::{Ask, Did, Heard, List, Of, Skill, Text};
use link::calls::{Ask as Any, Heard as AnyHeard};
use link::json::Json;
use link::model::{Bot, BotId, Command, Conn, Event, Person, Trouble, Workspace};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::automations::skills;
use ui::screens::settings::{self, Page};

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
}

const INSTALLED: &str = r#","install":{"source":"acme/skills","url":"https://devbox.example","ref":"HEAD","commit":"4f2a9c1d00"}"#;

fn skill(origin: &str, name: &str, more: &str) -> Skill {
    let json = format!(
        r#"{{"name":"{name}","origin":"{origin}","description":"Made up.","files":[]{more}}}"#
    );
    Json::parse_str(&json).and_then(<_>::wire).expect(&json)
}

fn text(text: &str, versions: u64) -> Text {
    let one = |n| {
        format!(r#"{{"version":{n},"author":"agent","by":"Lead","at":"2026-10-19T08:12:00Z"}}"#)
    };
    let all: Vec<_> = (1..=versions).rev().map(one).collect();
    Text {
        text: text.into(),
        versions: Json::parse_str(&format!("[{}]", all.join(",")))
            .and_then(<_>::wire)
            .expect("versions"),
    }
}

fn bot(project: &str) -> BotId {
    BotId {
        machine: "devbox".into(),
        project: project.into(),
    }
}

fn shop() -> Option<BotId> {
    Some(bot("shop"))
}

fn of(origin: &str, name: &str, version: Option<u64>) -> Of {
    Of {
        origin: origin.into(),
        name: name.into(),
        version,
    }
}

fn trouble(message: &str) -> Trouble {
    Trouble {
        message: message.into(),
        ..Trouble::default()
    }
}

impl Window {
    /// The page open on a bot that has these.
    fn new(skills: Vec<Skill>) -> Window {
        let (link, sent) = channel();
        let mut s = State {
            link: Some(link),
            ..State::default()
        };
        s.apply(Event::Workspaces {
            all: vec![Workspace {
                id: "sam".into(),
                name: "sam".into(),
                ..Workspace::default()
            }],
            current: "sam".into(),
            me: Person::default(),
        });
        s.apply(Event::Conn(Conn::Live {
            hub: "sam".into(),
            protocol: link::PROTOCOL,
        }));
        let one = |id: &str| Bot {
            id: bot(id),
            title: id.into(),
            ..Bot::default()
        };
        s.apply(Event::Bots(vec![one("shop"), one("docs")]));
        // A member may do all of it for a bot.
        let about = About {
            version: "0.9.4".into(),
            admin: false,
            without: Vec::new(),
        };
        settings::heard(&mut s, Settings::About(about));
        settings::open_bot(&mut s, bot("shop"), Page::Skills);
        let mut rt = Runtime::new(s, ui::view, (1100.0, 900.0), Env::new(false, 1.0));
        rt.window_focus(true);
        let mut w = Window { rt, sent, at: 0.0 };
        w.pass();
        assert_eq!(w.asked(), [Ask::Show(shop())]);
        w.lists(skills);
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

    fn press(&mut self, key: &str) {
        let [x, y, w, h] = self.rt.presented(key).expect(key).0;
        let (x, y) = (x + w / 2.0, y + h / 2.0);
        self.rt.pointer_move(x, y);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.pass();
    }

    /// A row of the menu that `key` opens.
    fn picks(&mut self, key: &str, row: usize) {
        self.press(key);
        self.press(&format!("menu-{row}"));
    }

    /// Where the keyboard is.
    fn types(&mut self, words: &str) {
        for c in words.chars() {
            self.rt.key(KeyEvent {
                key: Key::Text(c.to_string()),
                mods: Mods::default(),
            });
        }
        self.pass();
    }

    fn page(&mut self, act: impl FnOnce(&mut State)) {
        self.rt.update(|s, _| act(s));
        self.pass();
    }

    fn hear(&mut self, heard: Heard) {
        self.page(|s| s.apply(Event::Heard(AnyHeard::Skills(heard))));
    }

    fn lists(&mut self, skills: Vec<Skill>) {
        let list = Ok(List {
            skills,
            no_repo: None,
        });
        self.hear(Heard::List {
            place: shop(),
            list,
        });
    }

    fn reads(&mut self, of: Of, text: Text) {
        let (place, text) = (shop(), Ok(text));
        self.hear(Heard::Text { place, of, text });
    }

    fn did(&mut self, name: &str, out: Result<Did, Trouble>) {
        self.hear(Heard::Did {
            name: name.into(),
            out,
        });
    }

    /// What it asked since the last time.
    fn asked(&self) -> Vec<Ask> {
        let one = |c| match c {
            Command::Ask(Any::Skills(ask)) => Some(ask),
            _ => None,
        };
        self.sent.try_iter().filter_map(one).collect()
    }

    fn toast(&self) -> Option<String> {
        self.rt.state.toast.as_ref().map(|t| t.title().to_string())
    }
}

#[test]
fn a_new_one_is_named_made_and_opens_to_be_written() {
    let mut w = Window::new(vec![
        skill("project", "release", ""),
        skill("global", "standup", ""),
    ]);
    w.picks("skills.add", 0);
    // The keyboard is in the name already.
    w.types("release");
    w.press("skills.go");
    assert_eq!(w.asked(), [], "there is one of that name");
    assert!(w.sees("skills.name.line"));
    w.types(" Notes");
    w.press("skills.go");
    let [
        Ask::Set {
            place,
            name,
            text: first,
            create: true,
            ..
        },
    ] = &w.asked()[..]
    else {
        panic!("it is asked for")
    };
    assert_eq!((place, &**name), (&shop(), "release-notes"));
    assert!(first.starts_with("---\nname: release-notes\n"));
    w.press("skills.go");
    assert_eq!(w.asked(), [], "it is on its way");
    // An error stays where it can be tried again.
    w.did("release-notes", Err(trouble("No answer.")));
    w.press("skills.go");
    assert_eq!(w.asked().len(), 1);
    w.did("release-notes", Ok(Did::Saved(Some(1))));
    assert_eq!(
        w.asked(),
        [Ask::Read(shop(), of("project", "release-notes", None))]
    );
    assert!(!w.sees("skills.go"));
    w.reads(of("project", "release-notes", None), text(first, 1));
    assert!(
        w.sees("skill.draft"),
        "it starts from a template to be edited"
    );
}

#[test]
fn what_is_typed_outlives_a_failed_save_and_a_closed_page() {
    let mut w = Window::new(vec![skill("project", "qa", "")]);
    w.press("skill.project/qa");
    assert_eq!(w.asked(), [Ask::Read(shop(), of("project", "qa", None))]);
    w.reads(of("project", "qa", None), text("Look.", 1));
    w.press("skill.edit");
    w.types("Hm. ");
    let typed = |s: &State| s.screens.automations.typed_skill();
    let now = typed(&w.rt.state);
    assert!(now.contains("Hm. ") && now.len() == 9);
    w.page(settings::close);
    w.page(|s| settings::open_bot(s, bot("shop"), Page::Skills));
    assert_eq!(typed(&w.rt.state), now);
    assert!(w.sees("skill.draft"));
    // The lead changed it meanwhile: what is typed stays, and saving still can be done.
    w.asked();
    w.reads(of("project", "qa", None), text("Look twice.", 2));
    assert_eq!(typed(&w.rt.state), now);
    w.press("skill.why");
    w.types("Why not");
    w.press("skill.save");
    let [
        Ask::Set {
            text: sent,
            why,
            create: false,
            ..
        },
    ] = &w.asked()[..]
    else {
        panic!("it is saved")
    };
    assert_eq!((sent, &**why), (&now, "Why not"));
    w.did("qa", Err(trouble("Too long.")));
    assert!(w.sees("skill.draft") && typed(&w.rt.state) == now);
    // The page is left before the answer: the window says it.
    w.press("skill.save");
    w.page(settings::close);
    w.did("qa", Err(trouble("Too long.")));
    assert_eq!(w.toast().as_deref(), Some("“qa” isn't saved"));
    w.page(|s| settings::open_bot(s, bot("shop"), Page::Skills));
    w.press("skill.save");
    w.did("qa", Ok(Did::Saved(Some(3))));
    assert!(!w.sees("skill.draft") && w.sees("skill.edit"));
}

#[test]
fn a_version_opens_to_what_it_changed_and_can_be_brought_back() {
    let mut w = Window::new(vec![skill("project", "qa", "")]);
    w.press("skill.project/qa");
    w.reads(of("project", "qa", None), text("c", 3));
    w.asked();
    w.press("skill.view.History 3");
    let read = |n| Ask::Read(shop(), of("project", "qa", Some(n)));
    assert_eq!(w.asked(), [read(3), read(2)], "the last one is open");
    w.reads(of("project", "qa", Some(2)), text("b", 3));
    w.reads(of("project", "qa", Some(3)), text("c", 3));
    assert!(!w.sees("skill.restore.3"), "it is the text of now");
    w.press("skill.version.2");
    assert_eq!(w.asked(), [read(1)], "each is read once");
    let none = Heard::Text {
        place: shop(),
        of: of("project", "qa", Some(1)),
        text: Err(trouble("No answer.")),
    };
    w.hear(none);
    w.press("skill.version.again");
    assert_eq!(w.asked(), [read(1)]);
    w.reads(of("project", "qa", Some(1)), text("a", 3));
    assert!(!w.sees("skill.version.again"));
    w.press("skill.restore.2");
    assert_eq!(w.asked(), [Ask::Revert(shop(), "qa".into(), 2)]);
    w.press("skill.restore.2");
    assert_eq!(w.asked(), []);
    w.did("qa", Ok(Did::Restored(Some(4))));
    assert!(!w.sees("skill.restore.2"));
}

#[test]
fn a_switch_is_for_this_bot_and_the_repos_files_are_changed_there() {
    let mut w = Window::new(vec![
        skill("repo_agents", "release", ""),
        skill("project", "release", r#","shadowedBy":"repo_agents""#),
        skill("global", "standup", ""),
    ]);
    // One everybody gets is turned off for this bot alone, and changed elsewhere.
    w.press("skill.global/standup");
    w.reads(of("global", "standup", None), text("Look.", 0));
    assert!(!w.sees("skill.edit") && !w.sees("skill.more"));
    assert!(!w.sees("skill.defaults"), "a member can't open it");
    w.asked();
    w.press("skill.on");
    assert_eq!(w.asked(), [Ask::Off(bot("shop"), "standup".into(), true)]);
    w.press("skill.on");
    assert_eq!(w.asked(), [], "it is on its way");
    w.did("standup", Ok(Did::Off(true)));
    w.press("skill.on");
    assert_eq!(w.asked(), [Ask::Off(bot("shop"), "standup".into(), false)]);
    w.press("settings.back");
    w.press("skill.repo_agents/release");
    for key in ["skill.edit", "skill.on", "skill.more", "skill.view"] {
        assert!(!w.sees(key), "{key}");
    }
    w.press("settings.back");
    assert!(w.sees("skill.project/release"));
}

#[test]
fn one_from_somewhere_else_is_fetched_updated_and_deleted() {
    let mut w = Window::new(Vec::new());
    w.picks("skills.add", 1);
    w.press("skills.go");
    assert_eq!(w.asked(), [], "a source is needed");
    w.press("skills.source");
    w.types("acme/skills");
    w.press("skills.go");
    let ask = Ask::Install {
        place: shop(),
        source: "acme/skills".into(),
        only: String::new(),
    };
    assert_eq!(w.asked(), std::slice::from_ref(&ask));
    w.did("", Err(trouble("No skill there.")));
    w.press("skills.go");
    assert_eq!(w.asked(), [ask]);
    w.did("", Ok(Did::Installed(vec!["qa".into()])));
    assert!(!w.sees("skills.go"));
    w.lists(vec![skill("project", "qa", INSTALLED)]);
    w.press("skill.project/qa");
    w.reads(of("project", "qa", None), text("Look.", 1));
    w.asked();
    w.picks("skill.more", 0);
    assert_eq!(w.asked(), [Ask::Update(shop(), "qa".into())]);
    w.did("qa", Ok(Did::Updated(false)));
    // Deleting asks first, and leads back to the list.
    w.picks("skill.more", 2);
    assert_eq!(w.asked(), []);
    w.press("skills.go");
    assert_eq!(w.asked(), [Ask::Delete(shop(), "qa".into())]);
    w.did("qa", Err(trouble("No.")));
    assert!(w.sees("skills.go"), "why it is still there");
    w.press("skills.go");
    w.did("qa", Ok(Did::Deleted));
    assert!(!w.sees("skills.go") && w.sees("skills.add") && !w.sees("skill.project/qa"));
}

#[test]
fn a_late_answer_leaves_the_dialog_opened_since_alone() {
    let mut w = Window::new(Vec::new());
    w.picks("skills.add", 1);
    w.press("skills.source");
    w.types("acme/skills");
    w.press("skills.go");
    w.press("skills.cancel");
    w.asked();
    // An install that ends, and one made that failed, while another is named.
    w.picks("skills.add", 0);
    w.types("one");
    w.did("", Ok(Did::Installed(vec!["qa".into()])));
    assert!(w.sees("skills.name.line"), "its dialog stays");
    w.press("skills.go");
    assert_eq!(w.asked().len(), 1);
    w.press("skills.cancel");
    w.picks("skills.add", 0);
    w.types("two");
    w.did("one", Err(trouble("No answer.")));
    let said = w.rt.elements().into_iter().filter_map(|e| e.text);
    let said = said.filter(|t| t == "No answer.").count();
    assert_eq!(said, 1, "on the list, and not at the other's name");
    w.press("skills.go");
    let two = w.asked();
    assert!(matches!(&two[..], [Ask::Set { name, .. }] if name == "two"));
}

#[test]
fn a_late_answer_is_for_the_skill_it_was_asked_of() {
    let mut w = Window::new(vec![
        skill("project", "release", ""),
        skill("global", "release", ""),
        skill("repo_agents", "release", ""),
    ]);
    let says = |w: &Window, words: &str| {
        let mut said = w.rt.elements().into_iter().filter_map(|e| e.text);
        said.any(|t| t.contains(words))
    };
    w.press("skill.project/release");
    w.reads(of("project", "release", None), text("Ours.", 1));
    w.press("skill.edit");
    w.types("Now ");
    w.press("skill.save");
    w.press("settings.back");
    w.press("skill.global/release");
    w.reads(of("global", "release", None), text("Everybody's.", 0));
    w.did("release", Ok(Did::Saved(Some(2))));
    assert!(
        says(&w, "Everybody's.") && !says(&w, "Now "),
        "the other's text stays"
    );
    assert!(!says(&w, "Saved as version 2."));
    // The bot's switch is for the workspace's too, and never for a file of the repo.
    w.press("skill.on");
    w.did("release", Ok(Did::Off(true)));
    let off = |s: &State, origin| s.screens.automations.skill_is_off(origin, "release");
    assert!(off(&w.rt.state, "project") && off(&w.rt.state, "global"));
    assert!(!off(&w.rt.state, "repo_agents"));
}

#[test]
fn one_is_opened_by_its_name_from_elsewhere() {
    let mut w = Window::new(vec![skill("project", "qa", "")]);
    w.page(settings::close);
    w.asked();
    w.page(|s| skills::open(s, bot("docs"), "triage"));
    assert_eq!(w.asked(), [Ask::Show(Some(bot("docs")))]);
    let triage = ["repo_claude", "project"].map(|o| {
        let hidden = if o == "project" {
            r#","shadowedBy":"repo_claude""#
        } else {
            ""
        };
        skill(o, "triage", hidden)
    });
    let list = Ok(List {
        skills: triage.into(),
        no_repo: None,
    });
    w.hear(Heard::List {
        place: Some(bot("docs")),
        list,
    });
    assert_eq!(
        w.asked(),
        [Ask::Read(
            Some(bot("docs")),
            of("repo_claude", "triage", None)
        )],
        "the one that is used"
    );
}
