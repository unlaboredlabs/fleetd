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

    fn names(&self) -> Vec<(String, String)> {
        let all = Book::read(&self.home.0).show(false);
        all.into_iter().map(|w| (w.name, w.color)).collect()
    }
}

const PAIRED: &str = "http://127.0.0.1:1";

fn label(id: &str, name: &str, color: &str) -> Command {
    Command::Label {
        id: id.into(),
        name: name.into(),
        color: color.into(),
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
