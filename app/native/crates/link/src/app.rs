//! The link as a whole: which workspace is on show, its connection, and everything a `Command` asks of either. It is
//! one thread, asleep unless something came; what waits for a person, a keyring or another address runs on a thread of
//! its own and comes back as a job.
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::book::{Book, label, named_after};
use crate::calls::approvals::{Approvals, Calls, Done};
use crate::calls::machines::Heard;
use crate::calls::{self, Areas};
use crate::cloud::{self, Account, Cancel, Config, Joined, SignedIn};
use crate::conn::{self, CallError, Io, Owner, Target, Turn};
use crate::json::{Json, Obj};
use crate::keys::Keys;
use crate::leave::{self, tries};
use crate::model::{
    AccountTakes, COLORS, Command, Conn, Event, KeyStore, PairStart, Person, SignInStep, Trouble,
};
use crate::net::{Wait, Waker};
use crate::pair::{self, trouble};
use crate::seal::Secret;
use crate::space::{Emit, Space, Tag};
use crate::store::Store;
use crate::terminal;

/// The key ring's name for the cloud session's id.
const SESSION: &str = "session";
/// The workspace as fleetd cloud names it for everyone in it.
const TEAM: &str = "/accounts/v1/team";

/// Bytes over the network since the start, received and sent.
pub static BYTES: [AtomicU64; 2] = [AtomicU64::new(0), AtomicU64::new(0)];

enum Job {
    Command(Command),
    Call {
        tool: String,
        input: String,
        timeout: Duration,
        done: Done,
    },
    Did(Did),
    /// What an area had done aside, and for which workspace.
    Area(u64, calls::Tag),
}

/// What a thread of its own came back with.
enum Did {
    Key(String, Result<Option<Secret>, String>, KeyStore),
    Look(PairStart),
    Paired(Result<Joined, Trouble>),
    Setup(Result<String, Trouble>),
    /// The sign-in's page can be opened.
    Page(u64, String),
    /// `None`: cancelled.
    Arrived(u64, Result<SignedIn, Option<Trouble>>),
    Finished(Result<Account, Trouble>),
    /// A workspace's new name and colour, taken or not where it is named.
    Label(String, Option<String>, Option<String>, Result<(), Trouble>),
    Takes(Result<AccountTakes, Trouble>),
    /// The cloud has deleted the account, or why it hasn't.
    Deleted(Result<(), Trouble>),
    /// What the cloud calls the workspace now.
    Name(String, String),
    /// The keyring asks the person for its password, or is done asking.
    Asks(bool),
    /// A new workspace of the account.
    Made(Result<Joined, Trouble>),
}

struct Queue {
    jobs: Mutex<VecDeque<Job>>,
    waker: Waker,
}

/// The way to the link's thread, from any other.
#[derive(Clone)]
pub struct Handle(Arc<Queue>);

impl Handle {
    fn jobs(&self) -> MutexGuard<'_, VecDeque<Job>> {
        self.0.jobs.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn push(&self, job: Job) {
        self.jobs().push_back(job);
        self.0.waker.wake();
    }
    /// Runs `f` on a thread of its own; what it gives is the link's next job.
    fn aside(&self, name: &str, f: impl FnOnce() -> Did + Send + 'static) {
        let handle = self.clone();
        let _ = std::thread::Builder::new()
            .name(name.into())
            .spawn(move || handle.push(Job::Did(f())));
    }
    /// The same for an area.
    pub(crate) fn area(
        &self,
        run: u64,
        name: &str,
        f: impl FnOnce() -> calls::Tag + Send + 'static,
    ) {
        let handle = self.clone();
        let _ = std::thread::Builder::new()
            .name(name.into())
            .spawn(move || handle.push(Job::Area(run, f())));
    }
}

impl Calls for Handle {
    fn call(&self, tool: &str, input: String, timeout: Duration, done: Done) {
        self.push(Job::Call {
            tool: tool.into(),
            input,
            timeout,
            done,
        });
    }
}

/// Where a sign-in stands.
enum SignIn {
    Browser { cancel: Cancel, url: String },
    Asked(SignedIn),
    Finishing,
}

/// What happens to the connection next, once the one there is has ended.
enum Go {
    /// Connects anew: another workspace, another key, or the person asked.
    Dial,
    /// These workspaces leave the app, the one on show among them (`App::leave`).
    Out { ids: Vec<String>, tell: bool },
}

struct App {
    dir: PathBuf,
    emit: Emit,
    handle: Handle,
    cards: Approvals<Handle>,
    areas: Areas,
    keys: Keys,
    book: Book,
    config: Option<Config>,
    space: Option<Space>,
    /// The key of the workspace on show, once read.
    key: Option<Result<Secret, String>>,
    conn: Conn,
    go: Option<Go>,
    signing: Option<SignIn>,
    /// Counts sign-ins: what an earlier one still says is nobody's.
    sign_in: u64,
    /// It is a page's own (`Command::CloudHere`), not the sign-in screen's.
    here: bool,
    making: bool,
}

fn cloud(book: &Book, config: &Option<Config>) -> Event {
    Event::Cloud {
        available: config.is_some(),
        email: book.email.clone(),
    }
}

fn not_set_up() -> Trouble {
    trouble("", "This app isn't set up to sign in to fleetd.", "")
}

fn no_account() -> Trouble {
    let message = "No workspace of a fleetd account is in this app.";
    trouble("", message, "Sign in first.")
}

fn none_on_show(emit: &dyn Fn(Event)) {
    emit(Event::Workspaces {
        all: Vec::new(),
        current: String::new(),
        me: Person::default(),
    });
    emit(Event::Machines(Vec::new()));
    emit(Event::Sections(Vec::new()));
    emit(Event::Bots(Vec::new()));
}

/// What the last run left, in the order the window takes it.
pub fn stored(dir: &Path) -> Vec<Event> {
    let book = Book::read(dir);
    let mut first = vec![cloud(&book, &Config::built())];
    let Some(entry) = book.now() else {
        first.push(Event::Conn(Conn::SignedOut { note: None }));
        return first;
    };
    let told = Arc::new(Mutex::new(Vec::new()));
    let into = told.clone();
    let emit: Emit = Arc::new(move |event| {
        into.lock().unwrap_or_else(|e| e.into_inner()).push(event);
    });
    let mut space = Space::open(entry.dir(dir), emit);
    space.tell();
    first.push(Event::Workspaces {
        all: book.show(space.needs_you()),
        current: book.current.clone(),
        me: space.me(),
    });
    first.append(&mut told.lock().unwrap_or_else(|e| e.into_inner()));
    first
}

/// The link's thread. `emit` is the window's; `stored` has told it what the store holds.
pub fn run(dir: PathBuf, commands: Receiver<Command>, emit: impl Fn(Event) + Send + 'static) {
    let emit = Mutex::new(emit);
    let emit: Emit = Arc::new(move |event| (emit.lock().unwrap_or_else(|e| e.into_inner()))(event));
    let wait = match Wait::new() {
        Ok(wait) => wait,
        Err(e) => {
            return emit(Event::Failed(format!(
                "This computer gave fleetd no socket to work with: {e}."
            )));
        }
    };
    let handle = Handle(Arc::new(Queue {
        jobs: Mutex::default(),
        waker: wait.waker(),
    }));
    let into = handle.clone();
    let _ = std::thread::Builder::new()
        .name("commands".into())
        .spawn(move || {
            for command in commands {
                into.push(Job::Command(command));
            }
        });
    let mut app = App::new(dir, Config::built(), handle, emit);
    let hello = cloud(&app.book, &app.config);
    app.say(hello);
    app.open(false);
    let mut io = Io::default();
    loop {
        app.once(&wait, &mut io);
    }
}

impl App {
    fn new(dir: PathBuf, config: Option<Config>, handle: Handle, emit: Emit) -> Self {
        let (heard, asks) = (emit.clone(), handle.clone());
        App {
            keys: Keys::new(
                &dir,
                Arc::new(move |now| asks.push(Job::Did(Did::Asks(now)))),
            ),
            book: Book::read(&dir),
            config,
            cards: Approvals::new(handle.clone(), move |h| heard(Event::Card(h))),
            areas: Areas::new(dir.clone(), handle.clone(), emit.clone()),
            dir,
            emit,
            handle,
            space: None,
            key: None,
            conn: Conn::Starting,
            go: None,
            signing: None,
            sign_in: 0,
            here: false,
            making: false,
        }
    }

    fn say(&self, event: Event) {
        (self.emit)(event);
    }

    /// Opens the workspace on show from its store. `tell`: the window hasn't it yet.
    fn open(&mut self, tell: bool) {
        self.key = None;
        let now = self.book.now();
        let origin = now.and_then(|e| e.origin());
        let store = now.map(|e| Store::open(e.dir(&self.dir)));
        self.areas
            .clear(origin.map(|o| o.to_string()).unwrap_or_default(), store);
        let Some(entry) = self.book.now() else {
            if tell {
                none_on_show(&*self.emit);
            }
            return self.told(Conn::SignedOut { note: None });
        };
        let told = Arc::new(AtomicBool::new(tell));
        let (emit, on) = (self.emit.clone(), told.clone());
        let emit: Emit = Arc::new(move |event| {
            if on.load(Ordering::Relaxed) {
                emit(event);
            }
        });
        let id = entry.id.clone();
        let mut space = Space::open(entry.dir(&self.dir), emit);
        if tell {
            self.say(Event::Workspaces {
                all: self.book.show(space.needs_you()),
                current: self.book.current.clone(),
                me: space.me(),
            });
        }
        space.tell();
        space.news = false;
        told.store(true, Ordering::Relaxed);
        self.space = Some(space);
        self.read_key(id);
    }

    fn read_key(&self, id: String) {
        let keys = self.keys.clone();
        self.handle.aside("key", move || {
            let key = keys.get(&id);
            let store = keys.kept(&id);
            Did::Key(id, key, store)
        });
    }

    fn told(&mut self, conn: Conn) {
        if self.conn != conn {
            self.conn = conn.clone();
            self.say(Event::Conn(conn));
        }
    }

    /// One connection, or one wait without one, and then what it ended for.
    fn once(&mut self, wait: &Wait, io: &mut Io<Tag>) {
        let hub = self.book.now().and_then(|e| Some((e.origin()?, e.cloud)));
        let key = self.key.as_ref().and_then(|k| k.as_ref().ok()).cloned();
        if let (Some((hub, cloud)), Some(key)) = (hub, key) {
            let target = Target {
                hub,
                key: key.words(),
                cloud,
            };
            conn::run(&target, wait, io, self);
        }
        // No key yet, or none the hub takes: until something is asked for.
        while self.go.is_none() {
            self.jobs(io);
            conn::failures(io, self);
            if self.go.is_none() {
                wait.on(None, self.due(), || self.queued());
            }
        }
        match self.go.take() {
            Some(Go::Out { ids, tell }) => self.drop(&ids, tell),
            Some(Go::Dial) | None => self.after(),
        }
    }

    /// The workspace on show may be another one now, or none.
    fn after(&mut self) {
        let now = self.book.now().map(|e| e.dir(&self.dir));
        if now.is_some() && self.space.as_ref().map(Space::dir) == now.as_deref() {
            return;
        }
        if let Some(mut space) = self.space.take() {
            let dir = space.dir().to_owned();
            if self.book.all.iter().any(|e| e.dir(&self.dir) == dir) {
                space.close();
            } else {
                let _ = Store::wipe(&dir);
            }
        }
        self.cards.clear();
        self.open(true);
    }

    /// Has these workspaces leave the app; `tell`: their keys are given back. The one on show goes once its connection
    /// has ended.
    fn leave(&mut self, ids: Vec<String>, tell: bool) {
        if ids.contains(&self.book.current) {
            self.go = Some(Go::Out { ids, tell });
            return;
        }
        self.drop(&ids, tell);
        self.renew();
    }

    /// The account's workspaces.
    fn brought(&self) -> Vec<String> {
        let all = self.book.all.iter().filter(|e| e.cloud);
        all.map(|e| e.id.clone()).collect()
    }

    /// Where the account is asked about itself: at any workspace of it.
    fn account(&self) -> Option<String> {
        let now = self.book.now().filter(|e| e.cloud);
        let one = now.or_else(|| self.book.all.iter().find(|e| e.cloud))?;
        Some(one.hub.clone())
    }

    /// Takes workspaces out: from the window and the disk at once, then, behind it, their keys off their hubs.
    fn drop(&mut self, ids: &[String], tell: bool) {
        let shown = ids.contains(&self.book.current);
        let gone: Vec<_> = ids.iter().filter_map(|id| self.book.drop(id)).collect();
        let account = self.book.email.is_some() && !self.book.all.iter().any(|e| e.cloud);
        if account {
            self.book.email = None;
        }
        self.book.save(&self.dir);
        let dirs: Vec<PathBuf> = gone.iter().map(|e| e.dir(&self.dir)).collect();
        if shown {
            self.after();
        }
        for dir in dirs {
            let _ = Store::wipe(&dir);
        }
        if account {
            self.say(cloud(&self.book, &self.config));
        }
        let (keys, config) = (self.keys.clone(), self.config.clone());
        let _ = std::thread::Builder::new()
            .name("sign-out".into())
            .spawn(move || {
                let session = if account {
                    keys.get(SESSION).ok().flatten()
                } else {
                    None
                };
                let held: Vec<_> = gone
                    .iter()
                    .map(|e| (e.origin(), keys.get(&e.id).ok().flatten()))
                    .collect();
                // Gone from this computer before anything is asked of the network.
                gone.iter().for_each(|e| keys.remove(&e.id));
                if account {
                    keys.remove(SESSION);
                }
                if let (Some(config), Some(session)) = (config, session) {
                    cloud::end_behind(&config, session);
                }
                for (hub, key) in held {
                    if let (true, Some(hub), Some(key)) = (tell, hub, key) {
                        tries(|| leave::revoke(&hub, &key));
                    }
                }
            });
    }

    // ---- What was asked ----

    fn command(&mut self, io: &mut Io<Tag>, command: Command) -> Turn {
        match command {
            Command::Retry => {
                if matches!(self.key, Some(Err(_))) {
                    self.key = None;
                    let id = self.book.current.clone();
                    let hub = self.book.now().map(|e| e.hub.clone()).unwrap_or_default();
                    self.told(Conn::Connecting { hub, attempt: 1 });
                    self.read_key(id);
                } else if matches!(self.conn, Conn::Refused { .. }) {
                    self.go = Some(Go::Dial);
                }
                return Turn::Redial;
            }
            Command::Woke => return Turn::Woke,
            Command::NetworkChanged => return Turn::Probe,
            Command::Front => return Turn::Check,
            Command::Card(act) => self.cards.act(act),
            Command::Ask(ask) => self.areas.ask(io, ask),
            Command::Setup => self.handle.aside("setup", || Did::Setup(terminal::setup())),
            Command::Switch(id) => {
                if self.book.current != id && self.book.all.iter().any(|e| e.id == id) {
                    self.book.current = id;
                    self.book.save(&self.dir);
                    self.go = Some(Go::Dial);
                }
            }
            Command::Label { id, name, color } => self.label(id, name, color),
            Command::SignOut => match self.book.now() {
                Some(entry) if entry.cloud => self.leave(self.brought(), true),
                Some(entry) => self.leave(vec![entry.id.clone()], true),
                None => {}
            },
            Command::Forget => {
                if let Some(entry) = self.book.now() {
                    self.leave(vec![entry.id.clone()], false);
                }
            }
            Command::Remove(id) => {
                if self.book.all.iter().any(|e| e.id == id) {
                    self.leave(vec![id], true);
                }
            }
            Command::AccountOut => self.leave(self.brought(), true),
            Command::AccountLook => match self.account() {
                Some(at) => {
                    let dir = self.dir.clone();
                    let look = move || Did::Takes(cloud::takes(&dir, &at));
                    self.handle.aside("account", look);
                }
                None => self.say(Event::AccountTakes(Err(no_account()))),
            },
            Command::AccountDelete(email) => match self.account() {
                Some(at) => {
                    let dir = self.dir.clone();
                    let delete = move || Did::Deleted(cloud::delete(&dir, &at, &email));
                    self.handle.aside("account", delete);
                }
                None => self.say(Event::AccountDeleted(Some(no_account()))),
            },

            Command::PairLook => {
                let keys = self.keys.clone();
                self.handle
                    .aside("look", move || Did::Look(pair::look(&keys)));
            }
            Command::Pair { address, code } => self.pair(move |ready| {
                let (hub, code) = pair::typed(&address, &code)?;
                ready()?;
                let (key, name) = pair::redeem(&hub, &code, &pair::device_name())?;
                Ok((hub, key, name))
            }),
            Command::PairAuto => {
                if self.book.all.is_empty() {
                    self.pair(pair::auto);
                } else {
                    let message = "This app already has a workspace, so it won't pair by itself.";
                    self.say(Event::Pair(Err(trouble("", message, ""))));
                }
            }
            Command::PairKey { address, key } => self.pair(move |_| {
                let hub = pair::address(&address)?;
                let key = Secret::from(key.trim().to_owned());
                if key.is_empty() {
                    return Err(trouble("", "Enter the key.", ""));
                }
                let name = named_after(&hub);
                Ok((hub, key, name))
            }),

            Command::SignIn => self.sign_in(false),
            Command::CloudHere => self.sign_in(true),
            Command::SignInCancel if !self.here => self.cancel(),
            Command::CloudHereCancel if self.here => self.cancel(),
            Command::SignInReopen => {
                if let Some(SignIn::Browser { url, .. }) = &self.signing
                    && !url.is_empty()
                    && !self.here
                {
                    cloud::browse(url);
                }
            }
            Command::SignInDrop if !self.here => self.not_me(),
            // The other's sign-in is none of theirs.
            Command::SignInCancel | Command::CloudHereCancel | Command::SignInDrop => {}
            Command::CloudMake { from, name } => self.make(from, name),
            Command::SignInFinish { join, make } => self.finish(join, make),

            command => {
                if let Some(space) = &mut self.space {
                    space.command(io, command);
                }
            }
        }
        Turn::Stay
    }

    /// The cloud names its workspaces for everyone in them, so it is asked first; refused, nothing changes here.
    fn label(&mut self, id: String, name: Option<String>, color: Option<String>) {
        let Some(entry) = self.book.all.iter().find(|e| e.id == id) else {
            return;
        };
        let known = |c: &String| c.is_empty() || COLORS.contains(&&**c);
        let fine = color.as_ref().is_none_or(known);
        let named = name.as_deref().map(label);
        if !fine || named == Some(None) {
            let why = trouble("", "Use a name of 1 to 40 characters.", "");
            return self.say(Event::Labelled(id, Some(why)));
        }
        let name = match named.flatten() {
            Some(name) if entry.cloud && entry.name != name => name,
            name => return self.did(Did::Label(id, name, color, Ok(()))),
        };
        let (dir, hub) = (self.dir.clone(), entry.hub.clone());
        self.handle.aside("rename", move || {
            let body = Obj::new().str("name", &name).end();
            let got = cloud::team(&dir, &hub, TEAM, Some(&body));
            Did::Label(id, Some(name), color, got.map(drop))
        });
    }

    /// One of the cloud's may have been renamed elsewhere.
    fn read_name(&self) {
        let Some(entry) = self.book.now().filter(|e| e.cloud) else {
            return;
        };
        let (dir, hub, id) = (self.dir.clone(), entry.hub.clone(), entry.id.clone());
        self.handle.aside("name", move || {
            let got = cloud::team(&dir, &hub, TEAM, None).ok();
            let name =
                got.and_then(|body| Json::parse(&body)?.get("name")?.str().map(String::from));
            Did::Name(id, name.unwrap_or_default())
        });
    }

    /// Changes a workspace's line in the book, and tells the window.
    fn relabel(&mut self, id: &str, name: Option<&str>, color: Option<String>) {
        let Some(entry) = self.book.all.iter_mut().find(|e| e.id == id) else {
            return;
        };
        let was = entry.clone();
        if let Some(name) = name.and_then(label) {
            entry.name = name;
        }
        if let Some(color) = color {
            entry.color = (!color.is_empty()).then_some(color);
        }
        if *entry != was {
            self.book.save(&self.dir);
            if let Some(space) = &mut self.space {
                space.news = true;
            }
        }
    }

    fn pair(
        &self,
        get: impl FnOnce(pair::Ready<'_>) -> Result<(crate::address::Origin, Secret, String), Trouble>
        + Send
        + 'static,
    ) {
        let (book, keys) = (self.book.clone(), self.keys.clone());
        self.handle.aside("pair", move || {
            let joined = get(&|| keys.ready()).and_then(|(hub, key, name)| {
                let name = label(&name).unwrap_or_else(|| named_after(&hub));
                cloud::keep(&book, &keys, &hub, &name, key, false).map_err(|why| {
                    trouble(
                        "",
                        format!("Paired with {name}, but the key couldn't be kept: {why}"),
                        "Run `fleetd pair` on the workspace for a new code and try again.",
                    )
                })
            });
            Did::Paired(joined)
        });
    }

    /// Tells whoever asked for a sign-in how it goes; a page is told only its end.
    fn step(&self, here: bool, step: SignInStep) {
        let end = match step {
            step if !here => return self.say(Event::SignIn(step)),
            SignInStep::Waiting { .. } | SignInStep::Arrived { .. } => return,
            SignInStep::Done { .. } => Ok(()),
            SignInStep::Cancelled => Err(None),
            SignInStep::Failed(why) => Err(Some(why)),
        };
        self.say(Event::Heard(calls::Heard::Machines(Heard::Signed(end))));
    }

    fn sign_in(&mut self, here: bool) {
        let Some(config) = self.config.clone() else {
            return self.step(here, SignInStep::Failed(not_set_up()));
        };
        if matches!(self.signing, Some(SignIn::Finishing)) {
            if here != self.here {
                let why = trouble("", "Another sign-in is just being finished.", "Try again.");
                self.step(here, SignInStep::Failed(why));
            }
            return;
        }
        // One at a time: the other's ends.
        if self.signing.is_some() && here != self.here {
            self.step(self.here, SignInStep::Cancelled);
        }
        self.not_me();
        self.here = here;
        self.sign_in += 1;
        let run = self.sign_in;
        let wait = match Wait::new() {
            Ok(wait) => wait,
            Err(e) => {
                let why = trouble("", format!("fleetd couldn't start the sign-in: {e}."), "");
                return self.step(here, SignInStep::Failed(why));
            }
        };
        let cancel = Cancel::new(&wait);
        self.signing = Some(SignIn::Browser {
            cancel: cancel.clone(),
            url: String::new(),
        });
        let handle = self.handle.clone();
        let keys = self.keys.clone();
        self.handle.aside("sign-in", move || {
            if let Err(why) = keys.ready() {
                return Did::Arrived(run, Err(Some(why)));
            }
            let page = |url| handle.push(Job::Did(Did::Page(run, url)));
            Did::Arrived(run, cloud::sign_in(&config, &wait, &cancel, page))
        });
    }

    fn cancel(&mut self) {
        match &self.signing {
            Some(SignIn::Browser { cancel, .. }) => cancel.cancel(),
            _ => self.not_me(),
        }
    }

    /// Cancelled while its answer was already on its way here.
    fn cancelled(&self) -> bool {
        matches!(&self.signing, Some(SignIn::Browser { cancel, .. }) if cancel.is())
    }

    /// Ends a sign-in wherever it stands; one that is already connecting its workspaces goes on.
    fn not_me(&mut self) {
        match self.signing.take() {
            Some(SignIn::Browser { cancel, .. }) => {
                cancel.cancel();
                self.sign_in += 1;
            }
            Some(SignIn::Asked(answer)) => {
                if let Some(config) = &self.config {
                    cloud::end_behind(config, answer.session.into());
                }
            }
            finishing => self.signing = finishing,
        }
    }

    fn finish(&mut self, join: Vec<usize>, make: bool) {
        let answer = match self.signing.take() {
            Some(SignIn::Asked(answer)) => answer,
            // Pressed twice.
            Some(SignIn::Finishing) => return self.signing = Some(SignIn::Finishing),
            _ => {
                let message = "That sign-in isn't waiting any more.";
                let why = trouble("", message, "Sign in again.");
                return self.step(self.here, SignInStep::Failed(why));
            }
        };
        let Some(config) = self.config.clone() else {
            return;
        };
        self.signing = Some(SignIn::Finishing);
        let (book, keys) = (self.book.clone(), self.keys.clone());
        self.handle.aside("sign-in", move || {
            Did::Finished(cloud::finish(&config, answer, join, make, &book, &keys))
        });
    }

    /// Asks for a new workspace once: whether to ask again is the person's to say.
    fn make(&mut self, from: String, name: String) {
        if self.making {
            return;
        }
        let Some(config) = self.config.clone() else {
            return self.did(Did::Made(Err(not_set_up())));
        };
        self.making = true;
        let (dir, book, keys) = (self.dir.clone(), self.book.clone(), self.keys.clone());
        self.handle.aside("make", move || {
            Did::Made(cloud::make(&config, &dir, &from, &name, &book, &keys))
        });
    }

    // ---- What came back ----

    fn did(&mut self, did: Did) {
        match did {
            Did::Key(id, key, store) if id == self.book.current && self.key.is_none() => {
                if matches!(key, Ok(Some(_))) {
                    self.say(Event::Keys(store));
                }
                let name = self.book.now().map_or("", |e| &e.name);
                let unread = key.is_err();
                self.key = Some(match key {
                    Ok(Some(key)) => Ok(key),
                    Ok(None) => Err(format!("This app has no key for {name} any more.")),
                    Err(why) => Err(format!("The key for {name} couldn't be read: {why}")),
                });
                if let Some(Err(message)) = &self.key {
                    let hub = self.book.now().map(|e| e.hub.clone()).unwrap_or_default();
                    self.told(Conn::Refused {
                        hub,
                        message: message.clone(),
                        unread,
                    });
                } else {
                    self.go = Some(Go::Dial);
                }
            }
            Did::Key(..) => {}
            Did::Look(start) => self.say(Event::PairStart(start)),
            Did::Setup(result) => self.say(Event::Setup(result)),
            Did::Paired(Err(why)) => self.say(Event::Pair(Err(why))),
            Did::Paired(Ok(joined)) => {
                self.say(Event::Keys(joined.store));
                self.say(Event::Pair(Ok(joined.entry.name.clone())));
                let id = joined.entry.id.clone();
                self.join(vec![joined]);
                self.show(&id);
            }
            Did::Page(run, page) if run == self.sign_in => {
                if let Some(SignIn::Browser { url, .. }) = &mut self.signing {
                    url.clone_from(&page);
                    cloud::browse(&page);
                    self.step(self.here, SignInStep::Waiting { url: page });
                }
            }
            Did::Page(..) => {}
            Did::Arrived(run, Ok(answer)) if run != self.sign_in || self.cancelled() => {
                if run == self.sign_in {
                    self.signing = None;
                    self.step(self.here, SignInStep::Cancelled);
                }
                if let Some(config) = &self.config {
                    cloud::end_behind(config, answer.session.into());
                }
            }
            Did::Arrived(run, _) if run != self.sign_in => {}
            // The page wants the account's workspaces, and one to move into when there is none yet.
            Did::Arrived(_, Ok(answer)) if self.here => {
                let make = answer.teams.is_empty() && answer.make.is_some();
                self.signing = Some(SignIn::Asked(answer));
                self.finish(Vec::new(), make);
            }
            Did::Arrived(_, Ok(answer)) => {
                self.say(Event::SignIn(SignInStep::Arrived {
                    email: answer.email.clone(),
                    invitations: answer.invitations(),
                    can_make: answer.make.is_some(),
                }));
                self.signing = Some(SignIn::Asked(answer));
            }
            Did::Arrived(_, Err(why)) => {
                self.signing = None;
                let step = why.map_or(SignInStep::Cancelled, SignInStep::Failed);
                self.step(self.here, step);
            }
            Did::Label(id, name, color, Ok(())) => {
                self.relabel(&id, name.as_deref(), color);
                self.say(Event::Labelled(id, None));
            }
            Did::Label(id, _, _, Err(why)) => self.say(Event::Labelled(id, Some(why))),
            Did::Name(id, name) => self.relabel(&id, Some(&name), None),
            Did::Takes(it) => self.say(Event::AccountTakes(it)),
            Did::Deleted(Err(why)) => self.say(Event::AccountDeleted(Some(why))),
            Did::Deleted(Ok(())) => {
                self.say(Event::AccountDeleted(None));
                // Its keys have ended already: nobody is left to give them back to.
                self.leave(self.brought(), false);
            }
            Did::Asks(now) => self.say(Event::KeyringAsks(now)),
            Did::Finished(result) => {
                self.signing = None;
                match result {
                    Ok(account) => self.signed_in(account),
                    Err(why) => self.step(self.here, SignInStep::Failed(why)),
                }
            }
            Did::Made(result) => {
                self.making = false;
                let made = result.map(|joined| {
                    let it = &joined.entry;
                    let made = cloud::Target {
                        id: it.id.clone(),
                        hub: it.hub.clone(),
                        name: it.name.clone(),
                        ..Default::default()
                    };
                    self.say(Event::Keys(joined.store));
                    self.join(vec![joined]);
                    self.renew();
                    made
                });
                self.say(Event::Heard(calls::Heard::Machines(Heard::Made(made))));
            }
        }
    }

    fn signed_in(&mut self, account: Account) {
        let before = self.book.email.replace(account.email.clone());
        let (keys, config) = (self.keys.clone(), self.config.clone());
        // The session kept is this sign-in's; the one before it ends, as signing out would end it.
        let session = account.session;
        let _ = std::thread::Builder::new()
            .name("session".into())
            .spawn(move || {
                let was = keys.get(SESSION).ok().flatten();
                let _ = keys.set(SESSION, "fleetd native: sign-in", &session);
                if let (Some(config), Some(was)) = (config, was)
                    && was.words() != session.words()
                {
                    config.end(&was);
                }
            });
        let mut told = Vec::new();
        let mut joined = Vec::new();
        for (name, team) in account.teams {
            told.push((name, team.as_ref().err().cloned()));
            joined.extend(team.ok());
        }
        if let Some(first) = joined.first() {
            self.say(Event::Keys(first.store));
        }
        let ids: Vec<String> = joined.iter().map(|j| j.entry.id.clone()).collect();
        self.join(joined);
        let picked = account
            .picked
            .and_then(|hub| Some(self.book.at(&hub)?.id.clone()))
            .or_else(|| ids.first().cloned())
            .unwrap_or_default();
        self.say(cloud(&self.book, &self.config));
        // Another account's workspaces leave, as they would at its sign-out.
        let gone: Vec<String> = match before {
            Some(before) if before != account.email => {
                let theirs = self.brought().into_iter();
                theirs.filter(|id| !ids.contains(id)).collect()
            }
            _ => Vec::new(),
        };
        let shown = picked.clone();
        self.step(
            self.here,
            SignInStep::Done {
                email: account.email,
                teams: told,
                picked: Some(picked),
            },
        );
        if self.here {
            // The one on show stays, unless it is one of theirs.
            return self.leave(gone, true);
        }
        // The one on show leaves through `show`, once its connection has ended.
        self.show(&shown);
        if !gone.is_empty() {
            self.drop(&gone, true);
        }
    }

    /// The window is told the workspaces anew.
    fn renew(&mut self) {
        if let Some(space) = &mut self.space {
            space.news = true;
        }
    }

    /// Puts new workspaces and new keys in, and gives back the keys they replace.
    fn join(&mut self, joined: Vec<Joined>) {
        for j in joined {
            if j.entry.id == self.book.current {
                self.key = Some(Ok(j.key));
                self.go = Some(Go::Dial);
            }
            if let (true, Some(old), Some(hub)) = (j.entry.cloud, j.old, j.entry.origin()) {
                let _ = std::thread::Builder::new()
                    .name("old key".into())
                    .spawn(move || tries(|| leave::revoke(&hub, &old)));
            }
            self.book.put(j.entry);
        }
        self.book.save(&self.dir);
    }

    /// Has `id` on show from now on.
    fn show(&mut self, id: &str) {
        if self.book.current != id || self.space.is_none() {
            self.book.current = id.into();
            self.book.save(&self.dir);
            self.go = Some(Go::Dial);
        } else {
            self.renew();
        }
    }

    fn news(&mut self) {
        let Some(space) = self.space.as_mut().filter(|s| s.news) else {
            return;
        };
        space.news = false;
        let event = Event::Workspaces {
            all: self.book.show(space.needs_you()),
            current: self.book.current.clone(),
            me: space.me(),
        };
        self.say(event);
    }
}

impl Owner for App {
    type Tag = Tag;

    fn state(&mut self, _: &mut Io<Tag>, conn: Conn) {
        if !matches!(conn, Conn::Live { .. })
            && let Some(space) = &mut self.space
        {
            space.lost();
        }
        self.told(conn);
    }

    fn ready(&mut self, _: &mut Io<Tag>, features: Vec<String>) {
        if let Some(space) = &mut self.space {
            space.ready(features);
        }
    }

    fn snapshot(&mut self, io: &mut Io<Tag>, snapshot: Json<'_>, resumed: bool) {
        if let Some(space) = &mut self.space {
            space.snapshot(snapshot, resumed);
        }
        self.cards.reread();
        self.areas.connected(io, resumed);
        if !resumed {
            self.read_name();
        }
    }

    fn event(&mut self, io: &mut Io<Tag>, event: Json<'_>) {
        if let Some(space) = &mut self.space {
            space.event(io, event);
        }
        let Some(kind) = event.get("type").and_then(Json::str) else {
            return;
        };
        if kind.starts_with("request.") {
            self.cards.reread();
        }
        self.areas.event(io, &kind, event);
    }

    fn frame(&mut self, io: &mut Io<Tag>, kind: &str, frame: Json<'_>) {
        self.areas.frame(io, kind, frame);
    }

    fn answer(&mut self, io: &mut Io<Tag>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        match (tag, &mut self.space) {
            (Tag::Area(run, tag), _) => self.areas.answer(io, run, tag, answer),
            (tag, Some(space)) => space.answer(io, tag, answer),
            (Tag::Ext(_, done), None) => done(answer),
            _ => {}
        }
    }

    fn settled(&mut self, io: &mut Io<Tag>) {
        BYTES[0].store(io.bytes.0, Ordering::Relaxed);
        BYTES[1].store(io.bytes.1, Ordering::Relaxed);
        if let Some(space) = &mut self.space {
            space.settled();
        }
        self.news();
    }

    fn jobs(&mut self, io: &mut Io<Tag>) -> Turn {
        let mut turn = Turn::Stay;
        while let Some(job) = { self.handle.jobs().pop_front() } {
            match job {
                Job::Command(command) => {
                    let asked = self.command(io, command);
                    if asked != Turn::Stay {
                        turn = asked;
                    }
                }
                Job::Call {
                    tool,
                    input,
                    timeout,
                    done,
                } => {
                    let requests = tool == "requests_list";
                    io.call(&tool, &input, timeout, Tag::Ext(requests, done));
                }
                Job::Did(did) => self.did(did),
                Job::Area(run, tag) => self.areas.back(io, run, tag),
            }
            // What follows is for the workspace that is next.
            if self.go.is_some() {
                return Turn::Leave;
            }
        }
        if let Some(space) = &mut self.space {
            space.work(io);
            space.settled();
        }
        self.areas.work(io);
        self.news();
        turn
    }

    fn queued(&self) -> bool {
        !self.handle.jobs().is_empty()
    }

    fn due(&self) -> Option<Instant> {
        let space = self.space.as_ref().and_then(Space::due);
        space.into_iter().chain(self.areas.due()).min()
    }
}

#[cfg(test)]
mod tests;
