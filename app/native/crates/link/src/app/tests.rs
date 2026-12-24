//! What a workspace's own commands do to the book, the folders and the keys. Every address is this computer's.
use std::fs;
use std::time::Instant;

use super::*;
use crate::http::tests::served;
use crate::store::tests::Temp;

struct Trial {
    app: App,
    io: Io<Tag>,
    said: Arc<Mutex<Vec<Event>>>,
    home: Temp,
}

const OK: &str = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}";

fn refusal() -> Vec<u8> {
    let words = r#"{"code":"forbidden","message":"Owners only.","fix":"Ask one."}"#;
    format!("HTTP/1.1 403 No\r\nconnection: close\r\n\r\n{words}").into_bytes()
}

impl Trial {
    /// `all`: id, address, whether it came with the account. Each has a key and something kept; the first is on show.
    fn new(of: &str, all: &[(&str, &str, bool)], config: Option<Config>) -> Self {
        let home = Temp::new(of);
        let mut book = Book::read(&home.0);
        for (id, hub, cloud) in all {
            book.put(crate::book::Entry {
                id: (*id).into(),
                name: format!("Team {id}"),
                hub: (*hub).into(),
                cloud: *cloud,
                color: None,
            });
            for (folder, file) in [
                (home.0.join("w").join(id), "kept"),
                (home.0.join("keys"), *id),
            ] {
                fs::create_dir_all(&folder).unwrap();
                fs::write(folder.join(file), "made-up").unwrap();
            }
        }
        book.current = all[0].0.into();
        if all.iter().any(|w| w.2) {
            book.email = Some("ada@example.com".into());
            fs::write(home.0.join("keys").join(SESSION), "session-1").unwrap();
        }
        book.save(&home.0);
        let said = Arc::new(Mutex::new(Vec::new()));
        let into = said.clone();
        let emit: Emit = Arc::new(move |event| into.lock().unwrap().push(event));
        let handle = Handle(Arc::new(Queue {
            jobs: Mutex::default(),
            waker: Wait::new().unwrap().waker(),
        }));
        let mut app = App::new(home.0.clone(), config, handle, emit);
        app.open(true);
        let mut trial = Trial {
            app,
            io: Io::default(),
            said,
            home,
        };
        // The key of the one on show comes from a thread.
        trial.until(|t| t.app.key.is_some());
        trial.app.go = None;
        trial.said.lock().unwrap().clear();
        trial
    }

    /// Runs what comes back from the threads until `done`.
    fn until(&mut self, done: impl Fn(&Trial) -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !done(self) {
            assert!(Instant::now() < end, "it never came");
            self.app.jobs(&mut self.io);
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn ask(&mut self, command: Command) {
        self.app.command(&mut self.io, command);
        self.app.jobs(&mut self.io);
    }

    fn said<T>(&self, pick: impl Fn(&Event) -> Option<T>) -> Option<T> {
        self.said.lock().unwrap().iter().rev().find_map(pick)
    }

    fn labelled(&self) -> Option<Option<Trouble>> {
        self.said(|e| match e {
            Event::Labelled(_, why) => Some(why.clone()),
            _ => None,
        })
    }

    /// Nothing of `id` is left on this computer, its key, on a thread, last.
    fn gone(&mut self, id: &str) {
        assert!(!self.home.0.join("w").join(id).exists(), "{id}: its folder");
        let book = fs::read_to_string(self.home.0.join("workspaces")).unwrap();
        assert!(!book.contains(&format!(r#""id":"{id}""#)), "{id}: its line");
        let key = self.home.0.join("keys").join(id);
        self.until(|_| !key.exists());
    }

    fn whole(&self, id: &str) {
        assert!(
            self.home.0.join("w").join(id).join("kept").exists(),
            "{id}: its folder"
        );
        assert!(self.home.0.join("keys").join(id).exists(), "{id}: its key");
        assert!(Book::read(&self.home.0).all.iter().any(|e| e.id == id));
    }

    fn email(&self) -> Option<String> {
        Book::read(&self.home.0).email
    }

    /// What follows a connection that has ended.
    fn goes(&mut self) {
        match self.app.go.take() {
            Some(Go::Out { ids, tell }) => self.app.drop(&ids, tell),
            _ => panic!("the one on show stays"),
        }
    }

    fn names(&self) -> Vec<(String, String)> {
        let all = Book::read(&self.home.0).show(false);
        all.into_iter().map(|w| (w.name, w.color)).collect()
    }
}

const PAIRED: &str = "http://127.0.0.1:1";

fn label(id: &str, name: &str, color: &str) -> Command {
    Command::Label {
        id: id.into(),
        name: Some(name.into()),
        color: Some(color.into()),
    }
}

#[test]
fn a_workspace_of_ones_own_is_named_here_alone() {
    let mut t = Trial::new("label", &[("a", PAIRED, false), ("b", PAIRED, false)], None);
    t.ask(label("b", "  Side   project ", "rose"));
    assert_eq!(t.labelled(), Some(None));
    let told = t.said(|e| match e {
        Event::Workspaces { all, .. } => Some(all[1].clone()),
        _ => None,
    });
    let told = told.expect("the window hears of it");
    assert_eq!((&*told.name, &*told.color), ("Side project", "rose"));
    for (name, color) in [("", ""), (&*"x".repeat(41), ""), ("Fine", "mauve")] {
        t.ask(label("b", name, color));
        assert!(matches!(t.labelled(), Some(Some(_))), "{name} {color}");
    }
    t.ask(label("a", "Team a", "blue"));
    t.ask(label("a", "Team a", ""));
    let names = [("Team a", ""), ("Side project", "rose")];
    assert_eq!(t.names(), names.map(|(n, c)| (n.into(), c.into())));
}

#[test]
fn the_clouds_is_named_there_first_and_a_refusal_changes_nothing() {
    let (at, asked) = served(vec![refusal(), OK.into()]);
    let mut t = Trial::new("rename", &[("a", &at, true)], None);
    t.ask(label("a", "Shop", "green"));
    t.until(|t| t.labelled().is_some());
    let why = t.labelled().flatten().expect("a refusal");
    assert_eq!(&*why.message, "Owners only.");
    assert_eq!(t.names(), [("Team a".to_string(), String::new())]);
    t.said.lock().unwrap().clear();
    t.ask(label("a", "Shop", "green"));
    t.until(|t| t.labelled().is_some());
    assert_eq!(t.names(), [("Shop".to_string(), "green".to_string())]);
    let asked = asked.join().unwrap();
    assert!(asked[1].starts_with("POST /accounts/v1/team HTTP/1.1\r\n"));
    assert!(asked[1].ends_with(r#"{"name":"Shop"}"#));
}

#[test]
fn one_that_is_not_on_show_leaves_nothing_behind_and_touches_no_other() {
    let all = [
        ("a", PAIRED, true),
        ("b", PAIRED, true),
        ("c", PAIRED, false),
    ];
    let mut t = Trial::new("remove", &all, None);
    t.ask(Command::Remove("b".into()));
    assert!(t.app.go.is_none(), "the one on show stays connected");
    t.gone("b");
    t.whole("a");
    t.whole("c");
    assert_eq!(t.email().as_deref(), Some("ada@example.com"));
    let told = t.said(|e| match e {
        Event::Workspaces { all, current, .. } => Some((all.len(), current.clone())),
        _ => None,
    });
    assert_eq!(told, Some((2, "a".into())));
    t.ask(Command::Remove("b".into()));
    t.ask(Command::Remove("a".into()));
    t.goes();
    t.gone("a");
    t.gone(SESSION);
    assert_eq!(t.email(), None, "the account goes with its last workspace");
    t.whole("c");
}

#[test]
fn out_of_the_account_its_session_ends_and_a_paired_workspace_stays() {
    let (at, asked) = served(vec![OK.into()]);
    let config = Config::new(&at, "client", true);
    let all = [
        ("own", PAIRED, false),
        ("a", PAIRED, true),
        ("b", PAIRED, true),
    ];
    let mut t = Trial::new("out", &all, config);
    t.ask(Command::AccountOut);
    t.gone("a");
    t.gone("b");
    t.gone(SESSION);
    assert_eq!(t.email(), None);
    t.whole("own");
    let asked = asked.join().unwrap();
    assert!(asked[0].starts_with("POST /v1/app/sign-out "));
    assert!(asked[0].ends_with(r#"{"sessionId":"session-1"}"#));
    let said = t.said(|e| match e {
        Event::Cloud { email, .. } => Some(email.clone()),
        _ => None,
    });
    assert_eq!(
        said,
        Some(None),
        "the window hears that nobody is signed in"
    );
}

#[test]
fn an_account_is_deleted_there_first_and_a_refusal_takes_nothing() {
    let takes = r#"{"email":"ada@example.com","deletes":[],"leaves":["Docs"],"blocked":[]}"#;
    let takes = format!("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n{takes}").into_bytes();
    let (at, asked) = served(vec![takes, refusal(), OK.into()]);
    let mut t = Trial::new("delete", &[("own", PAIRED, false), ("a", &at, true)], None);
    t.ask(Command::AccountLook);
    let takes = |t: &Trial| {
        t.said(|e| match e {
            Event::AccountTakes(it) => Some(it.clone()),
            _ => None,
        })
    };
    t.until(|t| takes(t).is_some());
    assert_eq!(takes(&t).unwrap().unwrap().leaves, ["Docs"]);
    let deleted = |t: &Trial| {
        t.said(|e| match e {
            Event::AccountDeleted(why) => Some(why.clone()),
            _ => None,
        })
    };
    t.ask(Command::AccountDelete("ada@example.org".into()));
    t.until(|t| deleted(t).is_some());
    assert!(deleted(&t).unwrap().is_some());
    t.whole("a");
    t.whole("own");
    assert!(t.home.0.join("keys").join(SESSION).exists() && t.email().is_some());
    t.said.lock().unwrap().clear();
    t.ask(Command::AccountDelete(" ada@example.com ".into()));
    t.until(|t| deleted(t).is_some());
    assert_eq!(deleted(&t), Some(None));
    t.gone("a");
    t.gone(SESSION);
    t.whole("own");
    let asked = asked.join().unwrap();
    assert!(asked[2].starts_with("POST /accounts/v1/account/delete "));
    assert!(asked[2].ends_with(r#"{"email":"ada@example.com"}"#));
}

#[test]
fn a_name_and_a_color_picked_while_it_goes_both_stay() {
    let (at, asked) = served(vec![OK.into()]);
    for (home, at, cloud) in [("both-own", PAIRED, false), ("both", &*at, true)] {
        let mut t = Trial::new(home, &[("a", at, cloud)], None);
        let of = |name: Option<&str>, color: Option<&str>| Command::Label {
            id: "a".into(),
            name: name.map(Into::into),
            color: color.map(Into::into),
        };
        t.ask(of(Some("Shop"), None));
        t.ask(of(None, Some("rose")));
        let both = [("Shop".to_string(), "rose".to_string())];
        t.until(|t| t.names() == both);
    }
    asked.join().unwrap();
}

/// So that Settings says when it isn't encrypted, also in a window opened long after the pairing.
#[test]
fn where_the_key_is_kept_is_said_at_every_start() {
    let mut t = Trial::new("kept", &[("a", PAIRED, false)], None);
    t.app.key = None;
    t.app.read_key("a".into());
    t.until(|t| t.app.key.is_some());
    let store = t.said(|e| match e {
        Event::Keys(store) => Some(*store),
        _ => None,
    });
    assert_eq!(store, Some(KeyStore::File));
}
