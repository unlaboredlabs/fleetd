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

/// What the stand-in cloud signs in to: one workspace, at its own address.
const TEAM_AT: &str = r#"{"id":"t1","name":"Acme","url":"{at}","pairingCode":"ABCD-2041"}"#;

fn account(teams: &str, make: &str) -> String {
    format!(
        r#"{{"email":"ada@example.com","sessionId":"session-2","teams":[{teams}],"invitations":[]{make}}}"#
    )
}

fn accounts(path: &str) -> (u16, String) {
    let body = match path {
        "/v1/app/sign-in" => account(TEAM_AT, ""),
        "/v1/app/team" | "/accounts/v1/workspaces" => format!(r#"{{"team":{TEAM_AT}}}"#),
        "/pair" => r#"{"key":"new-key","hubName":"Acme"}"#.into(),
        _ => "{}".into(),
    };
    (200, body)
}

impl Trial {
    /// The sign-in's page is open.
    fn browses(&mut self) -> String {
        self.until(
            |t| matches!(&t.app.signing, Some(SignIn::Browser { url, .. }) if !url.is_empty()),
        );
        match &self.app.signing {
            Some(SignIn::Browser { url, .. }) => url.clone(),
            _ => unreachable!(),
        }
    }

    /// The browser comes back from it, signed in.
    fn comes_back(&mut self) {
        use std::io::{Read, Write};
        let url = self.browses();
        let part = |name: &str| {
            url.split_once(name)
                .unwrap()
                .1
                .split('&')
                .next()
                .unwrap()
                .to_string()
        };
        let to = part("redirect_uri=")
            .replace("%3A", ":")
            .replace("%2F", "/");
        let (host, path) = to["http://".len()..].split_once('/').unwrap();
        let mut s = std::net::TcpStream::connect(host).unwrap();
        let state = part("&state=");
        write!(
            s,
            "GET /{path}?code=c&state={state} HTTP/1.1\r\nhost: {host}\r\n\r\n"
        )
        .unwrap();
        // It is answered once the link has the answer of its own.
        std::thread::spawn(move || s.read_to_end(&mut Vec::new()));
    }

    fn heard(&self) -> Option<Heard> {
        self.said(|e| match e {
            Event::Heard(calls::Heard::Machines(h)) => Some(h.clone()),
            _ => None,
        })
    }

    fn stays(&self) {
        assert_eq!(self.app.book.current, "own");
        assert!(self.app.go.is_none(), "the one on show stays");
        let spoken = format!("{:?}", self.said.lock().unwrap());
        for secret in ["new-key", "session-2", "ABCD-2041"] {
            assert!(!spoken.contains(secret), "{secret} was told");
        }
    }
}

#[test]
fn a_page_s_own_sign_in_adds_the_workspaces_and_leaves_the_one_on_show() {
    let (at, _) = cloud::stand_in(accounts);
    let all = [("own", PAIRED, false), ("a", &*at, true)];
    let mut t = Trial::new("here", &all, Config::new(&at, "client", true));
    t.ask(Command::CloudHere);
    t.comes_back();
    t.until(|t| t.heard().is_some());
    assert_eq!(t.heard(), Some(Heard::Signed(Ok(()))));
    t.stays();
    // The one that was there is the same one, with its new key.
    let names: Vec<_> = t.names().into_iter().map(|n| n.0).collect();
    assert_eq!(names, ["Team own", "Acme"]);
    let key = fs::read_to_string(t.home.0.join("keys/a")).unwrap();
    assert_eq!(key, "new-key");
    assert!(
        t.said(|e| matches!(e, Event::SignIn(_)).then_some(()))
            .is_none()
    );
}

#[test]
fn an_account_with_no_workspace_gets_one_to_move_into() {
    let (at, asked) = cloud::stand_in(|path| match path {
        "/v1/app/sign-in" => (
            200,
            account("", r#","make":"make-token-0123456789abcdef0123456789""#),
        ),
        path => accounts(path),
    });
    let all = [("own", PAIRED, false)];
    let mut t = Trial::new("none", &all, Config::new(&at, "client", true));
    t.ask(Command::CloudHere);
    t.comes_back();
    t.until(|t| t.heard().is_some());
    assert_eq!(t.heard(), Some(Heard::Signed(Ok(()))));
    t.stays();
    assert_eq!(t.names().len(), 2);
    let asked = asked.lock().unwrap();
    assert_eq!(
        asked
            .iter()
            .filter(|r| r.starts_with("POST /v1/app/team "))
            .count(),
        1
    );
}

#[test]
fn what_a_cancelled_one_still_answers_adds_nothing() {
    let (at, asked) = cloud::stand_in(accounts);
    let all = [("own", PAIRED, false)];
    let mut t = Trial::new("late", &all, Config::new(&at, "client", true));
    let answer = || cloud::arrives(&account(&TEAM_AT.replace("{at}", &at), ""));
    t.ask(Command::CloudHere);
    t.browses();
    // Its answer is on the way as the person cancels.
    let run = t.app.sign_in;
    t.app.handle.push(Job::Did(Did::Arrived(run, Ok(answer()))));
    t.app.command(&mut t.io, Command::CloudHereCancel);
    t.until(|t| t.heard().is_some());
    assert_eq!(t.heard(), Some(Heard::Signed(Err(None))));
    // And one of a sign-in before this one.
    t.app.handle.push(Job::Did(Did::Arrived(0, Ok(answer()))));
    let ended = |r: &String| r.starts_with("POST /v1/app/sign-out ");
    t.until(|_| asked.lock().unwrap().iter().filter(|r| ended(r)).count() == 2);
    t.stays();
    assert_eq!(t.names().len(), 1);
}

#[test]
fn one_sign_in_at_a_time_and_neither_cancels_the_other() {
    let (at, _) = cloud::stand_in(accounts);
    let all = [("own", PAIRED, false)];
    let mut t = Trial::new("two", &all, Config::new(&at, "client", true));
    t.ask(Command::SignIn);
    t.browses();
    t.ask(Command::CloudHereCancel);
    assert!(!t.app.cancelled());
    let step = |t: &Trial| {
        t.said(|e| {
            if let Event::SignIn(s) = e {
                Some(s.clone())
            } else {
                None
            }
        })
    };
    t.ask(Command::CloudHere);
    assert_eq!(step(&t), Some(SignInStep::Cancelled));
    t.browses();
    for other in [Command::SignInCancel, Command::SignInDrop] {
        t.ask(other);
        assert!(t.app.signing.is_some() && !t.app.cancelled());
    }
    assert_eq!(t.heard(), None);
    t.ask(Command::SignIn);
    assert_eq!(t.heard(), Some(Heard::Signed(Err(None))));
    t.browses();
    assert!(!t.app.here);
}

#[test]
fn a_new_workspace_is_made_once_a_press_and_a_refusal_changes_nothing() {
    let (at, asked) = cloud::stand_in(accounts);
    let all = [("own", PAIRED, false), ("a", "http://127.0.0.1:1", true)];
    let mut t = Trial::new("made", &all, Config::new(&at, "client", true));
    let make = |from: &str| Command::CloudMake {
        from: from.into(),
        name: "Store".into(),
    };
    // Nobody there.
    t.ask(make("http://127.0.0.1:1"));
    t.until(|t| t.heard().is_some());
    assert!(matches!(t.heard(), Some(Heard::Made(Err(_)))));
    t.stays();
    assert_eq!(t.names().len(), 2);
    t.said.lock().unwrap().clear();
    // Two presses while it goes.
    t.app.book.all[1].hub.clone_from(&at);
    t.app.book.save(&t.home.0);
    t.app.command(&mut t.io, make(&at));
    t.app.command(&mut t.io, make(&at));
    t.until(|t| t.heard().is_some());
    let Some(Heard::Made(Ok(made))) = t.heard() else {
        panic!("it is made")
    };
    assert_eq!((&*made.id, &*made.hub, &*made.name), ("a", &*at, "Acme"));
    t.stays();
    assert_eq!(
        t.names().len(),
        2,
        "at an address the app has already, it is the same one"
    );
    let asked = asked.lock().unwrap();
    assert_eq!(
        asked
            .iter()
            .filter(|r| r.starts_with("POST /accounts/v1/workspaces "))
            .count(),
        1
    );
}
