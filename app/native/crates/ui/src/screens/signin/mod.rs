//! Getting in: sign in to fleetd cloud through the browser, or connect to a workspace of one's own with a pairing code
//! or a key. The link does it; here is what a person sees and chooses.

pub mod account;
mod form;
#[cfg(test)]
mod tests;
pub mod parts;

use link::address;
use link::model::{Conn, Invitation, KeyStore, SignInStep, Trouble};
use link::{Command, Event};
use rune::{Align, Cx, El, Tx, col, row, text};

use self::form::{Field, Form, Open};
use crate::State as App;
use crate::face;
use crate::icons;
use crate::kit::field::field;
use crate::kit::{self, Kind};
use crate::screens::Screen;
use crate::theme::{self, Weight};

pub use self::form::{mismatch, trouble};

const TAGLINE: &str = "Each bot runs agents for you and asks only what it needs.";
/// How long a Copy button says it did.
const COPIED_MS: i64 = 2_000;

/// Where a sign-in to fleetd cloud stands.
#[derive(Default)]
enum Step {
    /// Not begun, or ended; then the reason, when there is one to say.
    #[default]
    Start,
    Ended(Trouble),
    /// The browser has the page at this address (empty until the link names it).
    Waiting(String),
    /// The invitation at `at` is asked about; `join` are those said yes to.
    Invited {
        email: String,
        invitations: Vec<Invitation>,
        can_make: bool,
        at: usize,
        join: Vec<usize>,
    },
    /// In no workspace, and none joined.
    NoTeam(String),
    Finishing,
}

#[derive(Clone, Copy, PartialEq)]
enum Way {
    /// The two ways in.
    Both,
    /// A workspace of one's own: the connect form.
    Own,
}

/// `fleetd init` in a terminal.
#[derive(Default)]
enum Setup {
    #[default]
    Not,
    Opening,
    Open(String),
    /// None opened: what to run instead, and why.
    Failed(Trouble),
}

/// What this screen keeps while it is open.
pub struct State {
    form: Form,
    /// The address whose refused key the form was opened for, and whether that key only couldn't be read.
    refused: Option<(String, bool)>,
    /// Another workspace is being added: the form shows although this one works.
    adding: bool,
    step: Step,
    /// None: whichever fits what was found on this computer.
    way: Option<Way>,
    /// Whether this build can sign in to fleetd cloud; None until the link has said.
    cloud: Option<bool>,
    key_store: Option<KeyStore>,
    /// The desktop asks for the keyring's password, and what the person started waits for it.
    keyring_asks: bool,
    setup: Setup,
    /// The Copy button pressed last, and when.
    copied: Option<(&'static str, i64)>,
    /// Workspaces the last sign-in couldn't connect, for the account's row in Settings.
    missed: Vec<(String, Trouble)>,
    account: account::State,
}

impl super::Part for State {
    const PER_WORKSPACE: bool = false;

    /// Asked again each time the window comes to the front: on a first run that is usually from the terminal where
    /// `fleetd init` just finished, and the code it left connects with nothing to type.
    fn front(s: &mut App, on: bool, _: &mut Tx) {
        if on && super::shown(s) == Screen::SignIn {
            s.send(Command::PairLook);
        }
    }
}

impl Default for State {
    fn default() -> Self {
        Self {
            form: Form::open(Open::FirstRun { note: None }),
            refused: None,
            adding: false,
            step: Step::Start,
            way: None,
            cloud: None,
            key_store: None,
            keyring_asks: false,
            setup: Setup::Not,
            copied: None,
            missed: Vec::new(),
            account: account::State::default(),
        }
    }
}

impl State {
    /// The form is up on purpose, whatever the connection does.
    pub fn adding(&self) -> bool {
        self.adding
    }

    /// What was sent didn't work: back to the code or the key, whichever button or key sent it. A form that was never
    /// whole keeps the caret where the person has to go on.
    pub(super) fn refocus(&self, tx: &mut Tx) {
        if self.form.missing().is_none() {
            let field = if self.form.use_key { Field::Key } else { Field::Code };
            tx.focus(field.key(), true);
        }
    }

    /// A fresh form; what the link said about this computer and this build stays.
    fn reopen(&mut self, how: Open) {
        self.form = Form::open(how);
        self.adding = false;
        self.way = None;
        self.setup = Setup::Not;
    }
}

/// A pairing link from outside. It only fills the form in: nothing is sent until the person presses Connect.
pub fn prefill(s: &mut App, hub: &str, code: &str) {
    stop(s);
    s.screens.signin.form.linked(hub, code);
    if !out(&s.conn) {
        s.screens.signin.adding = true;
    }
    s.turn(Screen::SignIn);
}

/// An empty form for one more workspace, with the way back to the one in use.
pub fn add(s: &mut App) {
    stop(s);
    if !out(&s.conn) {
        s.screens.signin.reopen(Open::FirstRun { note: None });
        s.screens.signin.adding = true;
    }
    s.turn(Screen::SignIn);
}

/// No workspace, or one that refuses its key: only this screen helps.
fn out(conn: &Conn) -> bool {
    matches!(conn, Conn::SignedOut { .. } | Conn::Refused { .. })
}

/// Ends a sign-in that is under way.
fn stop(s: &mut App) {
    match std::mem::take(&mut s.screens.signin.step) {
        Step::Waiting(_) => s.send(Command::SignInCancel),
        Step::Invited { .. } | Step::NoTeam(_) => s.send(Command::SignInDrop),
        Step::Start | Step::Ended(_) | Step::Finishing => {}
    }
}

/// Opens the browser on the sign-in page.
fn begin(s: &mut App) {
    s.screens.signin.step = Step::Waiting(String::new());
    s.send(Command::SignIn);
}

/// A sign-in shows here or on Settings' Account page.
fn seen(s: &App) -> bool {
    let settings = &s.screens.settings;
    super::shown(s) == Screen::SignIn || (settings.open && settings.page == super::settings::Page::Account)
}

/// A page left to run out, or every invitation passed on, is no error.
fn no_error(why: &Trouble) -> bool {
    matches!(why.code.as_str(), "timeout" | "none_joined")
}

fn invitation_title(it: &Invitation) -> String {
    match &it.invited_by {
        Some(by) => format!("{by} invited you to {}", it.name),
        None => format!("You're invited to {}", it.name),
    }
}

fn invitation_line(it: &Invitation) -> String {
    let role = &it.role;
    let article = if matches!(role.as_str(), "admin" | "owner") { "an" } else { "a" };
    format!("You'd join as {article} {role}. Join only if you know who sent it.")
}

fn no_team_line(email: &str) -> String {
    format!("Make one of your own for {email}, or ask a teammate to invite this email.")
}

fn finish(s: &mut App, join: Vec<usize>, make: bool) {
    s.screens.signin.step = Step::Finishing;
    s.send(Command::SignInFinish { join, make });
}

/// What the link says, before `State::apply` changes the rest.
pub fn heard(s: &mut App, event: &Event) {
    account::heard(s, event);
    let mine = &mut s.screens.signin;
    match event {
        Event::Conn(Conn::SignedOut { note }) if !matches!(s.conn, Conn::SignedOut { .. }) => {
            // A link that came before the store was read stays in the form.
            if !(matches!(s.conn, Conn::Starting) && mine.adding) {
                mine.reopen(Open::FirstRun { note: note.clone() });
            }
            mine.adding = false;
            mine.refused = None;
        }
        Event::Conn(Conn::Refused {
            hub,
            message,
            unread,
        }) if mine.refused.as_ref() != Some(&(hub.clone(), *unread)) => {
            let address = hub.clone();
            mine.reopen(if *unread {
                Open::Unread { address }
            } else {
                Open::Refused {
                    address,
                    message: message.clone(),
                }
            });
            mine.refused = Some((hub.clone(), *unread));
        }
        Event::Conn(Conn::Live { .. }) => mine.refused = None,
        Event::Cloud { available, .. } => mine.cloud = Some(*available),
        Event::KeyringAsks(now) => mine.keyring_asks = *now,
        Event::Keys(store) => mine.key_store = Some(*store),
        Event::PairStart(start) => {
            mine.key_store = Some(start.key_store);
            if out(&s.conn) && mine.form.found(start.clone()) {
                mine.form.sending();
                s.send(Command::PairAuto);
            }
        }
        Event::Pair(Ok(name)) => {
            mine.form.paired(name);
            mine.adding = false;
            s.turn(Screen::Chat);
        }
        Event::Pair(Err(why)) => mine.form.failed(why.clone()),
        Event::Setup(Ok(terminal)) => mine.setup = Setup::Open(terminal.clone()),
        Event::Setup(Err(why)) => mine.setup = Setup::Failed(why.clone()),
        Event::SignIn(step) => signed(s, step),
        _ => {}
    }
}

fn signed(s: &mut App, step: &SignInStep) {
    let seen = seen(s);
    let mine = &mut s.screens.signin;
    match step {
        SignInStep::Waiting { url } => mine.step = Step::Waiting(url.clone()),
        // Stopped here just as the browser came back.
        SignInStep::Arrived { .. } if !matches!(mine.step, Step::Waiting(_)) => {
            s.send(Command::SignInDrop)
        }
        // Nobody would see what it asks.
        SignInStep::Arrived { .. } if !seen => {
            mine.step = Step::Start;
            s.send(Command::SignInDrop);
        }
        SignInStep::Arrived {
            email,
            invitations,
            can_make,
        } => {
            if !invitations.is_empty() {
                mine.step = Step::Invited {
                    email: email.clone(),
                    invitations: invitations.clone(),
                    can_make: *can_make,
                    at: 0,
                    join: Vec::new(),
                };
            } else if *can_make {
                mine.step = Step::NoTeam(email.clone());
            } else {
                finish(s, Vec::new(), false);
            }
        }
        SignInStep::Done { teams, .. } => {
            mine.missed = teams
                .iter()
                .filter_map(|(name, why)| Some((name.clone(), why.clone()?)))
                .collect();
            mine.step = Step::Start;
            mine.adding = false;
            s.turn(Screen::Chat);
        }
        SignInStep::Failed(why) => mine.step = Step::Ended(why.clone()),
        SignInStep::Cancelled => mine.step = Step::Start,
    }
}

/// The answer to the invitation on screen; then the next one, or on.
fn answer(s: &mut App, yes: bool) {
    let Step::Invited {
        email,
        invitations,
        can_make,
        at,
        join,
    } = &mut s.screens.signin.step
    else {
        return;
    };
    if yes {
        join.push(*at);
    }
    *at += 1;
    if *at < invitations.len() {
        return;
    }
    if join.is_empty() && *can_make {
        s.screens.signin.step = Step::NoTeam(std::mem::take(email));
    } else {
        let join = std::mem::take(join);
        finish(s, join, false);
    }
}

fn submit(s: &mut App, tx: &mut Tx) {
    let form = &mut s.screens.signin.form;
    if form.busy {
        return;
    }
    if let Some((field, why)) = form.missing() {
        form.failed(why);
        tx.focus(field.key(), true);
        return;
    }
    let address = form.address.text.trim().to_string();
    let command = if form.unspent() {
        Command::PairAuto
    } else if form.use_key {
        Command::PairKey {
            address,
            key: form.key.text.trim().to_string(),
        }
    } else {
        Command::Pair {
            address,
            code: form.code.text.trim().to_string(),
        }
    };
    form.sending();
    s.send(command);
}

fn copy(s: &mut App, tx: &mut Tx, key: &'static str, words: &str) {
    tx.copy(words);
    s.screens.signin.copied = Some((key, crate::now()));
}

/// Whether that Copy button was pressed a moment ago; asks to be drawn again when the moment is over.
fn copied(s: &App, cx: &Cx<App>, key: &str) -> bool {
    let Some((at, when)) = s.screens.signin.copied else {
        return false;
    };
    let until = when + COPIED_MS;
    if at != key || cx.unix_ms() >= until {
        return false;
    }
    cx.wake_at_unix(until);
    true
}

pub fn view(s: &App, cx: &mut Cx<App>) -> El {
    let look = |s: &mut App, _: &mut Tx| s.send(Command::PairLook);
    screen(s, cx).on_mount(look)
}

fn screen(s: &App, cx: &mut Cx<App>) -> El {
    let mine = &s.screens.signin;
    if mine.adding {
        return another(s, cx);
    }
    if let Conn::Refused {
        message,
        unread: true,
        ..
    } = &s.conn
    {
        return unread(s, cx, message);
    }
    if mine.refused.is_some() || !mine.form.first_run {
        let mut children = vec![parts::title(cx, "Connect to your fleetd workspace")];
        children.extend(connect(s, cx));
        children.extend(crate::screens::trouble::elsewhere(s, cx));
        return parts::page(cx, "signin", children);
    }
    let Some(cloud) = mine.cloud else {
        return col().w_full().h_full().fill(theme::of(cx).bg);
    };
    if cloud {
        match &mine.step {
            Step::Waiting(url) if url.is_empty() && mine.keyring_asks => return locked(cx),
            Step::Waiting(url) => return waiting(s, cx, url),
            Step::Invited {
                invitations, at, ..
            } if *at < invitations.len() => return invited(cx, &invitations[*at]),
            Step::NoTeam(email) => return no_team(cx, email),
            Step::Invited { .. } | Step::Finishing => {
                let children = keyring_asks(s, cx).map(|line| line.align(Align::Center).mt(4.0));
                return staged(
                    cx,
                    "signin.finishing",
                    true,
                    "Connecting your workspaces",
                    children.into_iter().collect(),
                );
            }
            Step::Start | Step::Ended(_) => {}
        }
        // A workspace found on this computer, or a code `fleetd init` left, opens on its form; Back shows both ways.
        let found = mine.form.status.is_some() || mine.form.busy || mine.form.error.is_some();
        if mine.way.map_or(!found, |way| way == Way::Both) {
            return ways(mine, cx);
        }
    }
    welcome(s, cx, cloud)
}

/// A step of the way in: the face, what is going on, and what to do about it.
fn staged(
    cx: &Cx<App>,
    key: &str,
    busy: bool,
    title: &str,
    children: Vec<El>,
) -> El {
    let face = face::bot(
        cx,
        &face::Look::new("fleetd", "", ""),
        if busy {
            face::Mood::Thinking
        } else {
            face::Mood::Idle
        },
        64.0,
    );
    let mut all = vec![
        face,
        parts::title(cx, title).align(Align::Center).mt(16.0),
    ];
    all.extend(children);
    parts::stage(cx, key, all)
}

fn lede(cx: &Cx<App>, words: &str) -> El {
    let t = theme::of(cx);
    parts::centered(t, words, t.quiet).mt(4.0)
}

fn choices(children: Vec<El>) -> El {
    row().gap(8.0).mt(24.0).center().children(children)
}

fn ways(mine: &State, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let ended = match &mine.step {
        Step::Ended(why) => Some((why, no_error(why))),
        _ => None,
    };
    let note = ended.map(|(why, quiet)| {
        let color = if quiet { t.quiet } else { t.danger };
        col()
            .w_full()
            .gap(4.0)
            .mb(8.0)
            .role(if quiet { "status" } else { "alert" })
            .child(parts::centered(t, &why.message, color))
            .children(why.fix.as_deref().map(|fix| parts::centered(t, fix, t.quiet)))
    });
    let again = if ended.is_some() { "Sign in again" } else { "Sign in" };
    let main = col()
        .w_full()
        .items_center()
        .gap(8.0)
        .mt(24.0)
        .children(note)
        .child(
            kit::button(cx, "signin.cloud", again, Kind::Primary, |s: &mut App| {
                s.screens.signin.way = Some(Way::Both);
                begin(s);
            })
            .tall()
            .build()
            .w(232.0),
        )
        .child(
            text("fleetd hosts your workspace.\nAgents run on fleetd's computers or your own.")
                .font(theme::xs())
                .color(t.quiet)
                .wrap()
                .align(Align::Center),
        );
    let own = parts::way(
        cx,
        "signin.own",
        "Use your own workspace",
        "A workspace you run yourself. No fleetd account.",
        |s: &mut App, _: &mut Tx| s.screens.signin.way = Some(Way::Own),
    )
    .mt(24.0);
    staged(cx, "signin.ways", false, "Welcome to fleetd", vec![main, own])
}

/// Where this computer keeps the workspaces' keys, as far as it has said.
pub fn keys_in(s: &App) -> KeyStore {
    s.screens.signin.key_store.unwrap_or_default()
}

/// What waits while the desktop asks for the keyring's password, wherever that is.
pub fn keyring_asks(s: &App, cx: &Cx<App>) -> Option<El> {
    let words = "Your desktop is asking for your keyring's password. This goes on once you've entered it.";
    s.screens
        .signin
        .keyring_asks
        .then(|| {
            parts::prose(theme::of(cx), words, theme::of(cx).text)
                .key("keyring")
                .role("status")
                // Under the button that was pressed, which can be the last thing in sight.
                .on_mount(|_: &mut App, tx: &mut Tx| tx.scroll_into_view("keyring"))
        })
}

/// Signing in, before the browser: the key has to have somewhere to go.
fn locked(cx: &Cx<App>) -> El {
    let cancel = kit::button(cx, "signin.cancel", "Cancel", Kind::Quiet, |s: &mut App| stop(s));
    staged(
        cx,
        "signin.locked",
        true,
        "Unlock your keyring",
        vec![
            lede(cx, "Your desktop is asking for its password. Your workspace's key is kept there, so sign-in goes on once you've entered it."),
            choices(vec![cancel.tall().build()]),
        ],
    )
    .on_escape(|s, _| stop(s))
}

/// The saved key is there and the keyring didn't give it: reading it again comes first, a new pairing second.
fn unread(s: &App, cx: &Cx<App>, message: &str) -> El {
    let t = theme::of(cx);
    let why = col()
        .w_full()
        .gap(4.0)
        .role("alert")
        .child(parts::prose(t, message, t.danger))
        .child(parts::prose(t, "Unlock your keyring and try again.", t.text));
    let again = |s: &mut App| s.send(Command::Retry);
    let mut form = vec![
        text("Or pair again")
            .role("heading")
            .level(2)
            .font(theme::md().strong())
            .color(t.text),
    ];
    form.extend(connect(s, cx));
    let mut children = vec![
        parts::title(cx, "Can't open your workspace"),
        why,
        row().child(kit::button(cx, "signin.reread", "Try again", Kind::Primary, again).tall().build()),
    ];
    children.extend(crate::screens::trouble::elsewhere(s, cx));
    children.push(parts::section(cx, form));
    parts::page(cx, "signin.unread", children)
}

/// The browser has the page: say so, and offer it again, its address, or the way back.
fn waiting(s: &App, cx: &Cx<App>, url: &str) -> El {
    let t = theme::of(cx);
    let ready = !url.is_empty();
    let copied = copied(s, cx, "signin.copy-url");
    let buttons = choices(vec![
        kit::button(cx, "signin.reopen", "Open the page again", Kind::Secondary, |s: &mut App| {
            s.send(Command::SignInReopen)
        })
        .disabled(!ready)
        .tall().build(),
        kit::button(cx, "signin.cancel", "Cancel", Kind::Quiet, |s: &mut App| stop(s)).tall().build(),
    ]);
    let address = row()
        .center()
        .gap(4.0)
        .mt(24.0)
        .child(text("No page opened?").font(theme::md()).color(t.quiet))
        .child(
            kit::button(
                cx,
                "signin.copy-url",
                if copied { "Copied" } else { "Copy the sign-in link" },
                Kind::Link,
                |s: &mut App, tx: &mut Tx| {
                    if let Step::Waiting(url) = &s.screens.signin.step {
                        let url = url.clone();
                        copy(s, tx, "signin.copy-url", &url);
                    }
                },
            )
            .disabled(!ready)
            .build(),
        );
    staged(
        cx,
        "signin.waiting",
        true,
        "Continue in your browser",
        vec![
            lede(cx, "This window carries on by itself once you have."),
            buttons,
            address,
        ],
    )
    .on_escape(|s, _| stop(s))
}

fn invited(cx: &Cx<App>, invitation: &Invitation) -> El {
    staged(
        cx,
        "signin.invited",
        false,
        &invitation_title(invitation),
        vec![
            lede(cx, &invitation_line(invitation)),
            choices(vec![
                kit::button(cx, "signin.join", "Join", Kind::Primary, |s: &mut App| answer(s, true)).tall().build(),
                kit::button(cx, "signin.later", "Not now", Kind::Quiet, |s: &mut App| answer(s, false)).tall().build(),
            ]),
        ],
    )
}

fn no_team(cx: &Cx<App>, email: &str) -> El {
    staged(
        cx,
        "signin.no-team",
        false,
        "No workspace yet",
        vec![
            lede(cx, &no_team_line(email)),
            choices(vec![
                kit::button(cx, "signin.make", "Make a workspace", Kind::Primary, |s: &mut App| {
                    finish(s, Vec::new(), true)
                })
                .tall().build(),
                kit::button(cx, "signin.later", "Not now", Kind::Quiet, |s: &mut App| {
                    finish(s, Vec::new(), false)
                })
                .tall().build(),
            ]),
        ],
    )
}

/// First run without fleetd cloud, or past it: what fleetd is, set it up here, or connect to one that runs already.
fn welcome(s: &App, cx: &Cx<App>, cloud: bool) -> El {
    let t = theme::of(cx);
    let mine = &s.screens.signin;
    let mut children = Vec::new();
    if cloud {
        children.push(
            row().ml(-10.0).child(
                kit::button(cx, "signin.back", "Back", Kind::Quiet, |s: &mut App| {
                    s.screens.signin.way = Some(Way::Both)
                })
                .icon(&icons::ARROW_LEFT).build(),
            ),
        );
    }
    children.push(
        col()
            .w_full()
            .items_center()
            .gap(8.0)
            .child(parts::mark(cx).mb(4.0))
            .child(parts::title(cx, "Welcome to fleetd").align(Align::Center))
            .child(parts::centered(t, TAGLINE, t.quiet)),
    );
    let here = mine.form.setup_here;
    if here {
        children.push(set_up(s, cx));
    }
    let heading = text(if here {
        "Or connect to a workspace on another computer"
    } else {
        "Pair with your workspace"
    })
    .role("heading")
    .level(2)
    .font(theme::md().strong())
    .color(t.text)
    .wrap();
    let mut form = vec![heading];
    form.extend(connect(s, cx));
    children.push(parts::section(cx, form));
    parts::page(cx, "signin.welcome", children)
}

/// `fleetd init` asks for logins and installs a service, so it runs in a terminal, where the person can answer it. The
/// code it leaves for this app is found the next time the window comes to the front.
fn set_up(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let setup = &s.screens.signin.setup;
    let opening = matches!(setup, Setup::Opening);
    let label = match (opening, cfg!(target_os = "macos")) {
        (true, _) => "Opening a terminal…",
        (_, true) => "Set up fleetd on this Mac",
        _ => "Set up fleetd on this computer",
    };
    let after = match setup {
        Setup::Not | Setup::Opening => None,
        Setup::Open(terminal) => Some(
            parts::prose(
                t,
                &format!("Opened {terminal} with `fleetd init`. Finish setup there; this window connects when it's done."),
                t.quiet,
            )
            .role("status"),
        ),
        Setup::Failed(why) => Some(
            col()
                .w_full()
                .gap(8.0)
                .role("status")
                .child(parts::prose(t, &why.message, t.quiet))
                .children(
                    why.fix
                        .as_deref()
                        .map(|line| parts::command(s, cx, "signin.copy-init", line)),
                ),
        ),
    };
    let mut children = vec![
        parts::prose(
            t,
            "New to fleetd? Setup runs in a terminal and asks a few questions, then this window connects by itself.",
            t.quiet,
        ),
        row().child(
            kit::button(cx, "signin.setup", label, Kind::Primary, |s: &mut App| {
                s.screens.signin.setup = Setup::Opening;
                s.send(Command::Setup);
            })
            .disabled(opening)
            .tall().build(),
        ),
    ];
    children.extend(after);
    parts::section(cx, children)
}

/// One more workspace while one is in use: asked for here, or brought by a pairing link.
fn another(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let mut children = vec![
        parts::title(cx, "Add a workspace"),
        parts::prose(
            t,
            "Pair this app with one more workspace. The one you have stays in the app.",
            t.quiet,
        ),
    ];
    children.extend(connect(s, cx));
    children.push(
        row().child(
            kit::button(cx, "signin.keep", "Not now", Kind::Secondary, leave).build(),
        ),
    );
    parts::page(cx, "signin.another", children).on_escape(leave)
}

fn leave(s: &mut App, _: &mut Tx) {
    s.screens.signin.reopen(Open::FirstRun { note: None });
    s.turn(Screen::Chat);
}

/// The connect form, and where its code or key comes from.
fn connect(s: &App, cx: &Cx<App>) -> Vec<El> {
    let t = theme::of(cx);
    let mine = &s.screens.signin;
    let form = &mine.form;
    let mut out = Vec::new();
    // Its address reads as fleetd's own, so the form says whose it may be.
    if form.by_link() && address::typed(&form.address.text).is_ok_and(|o| o.host.ends_with(".fleetd.dev")) {
        out.push(parts::prose(
            t,
            "This is a fleetd cloud workspace. Anyone can make one, so join only if you know who sent you this link.",
            t.text,
        ));
    }
    out.extend(form.notice.as_deref().map(|line| parts::prose(t, line, t.text)));
    out.extend(form.status.as_deref().map(|line| parts::prose(t, line, t.quiet).role("status")));

    let hint = if form.setup_here { "http://your-workspace:4790" } else { form::LOCAL };
    let mut fields = col().w_full().gap(12.0).child(
        field(cx, Field::Address.key(), "Workspace address", &form.address, |s| {
            &mut s.screens.signin.form.address
        })
        .mono()
        .placeholder(hint)
        .on_change(|s, _| s.screens.signin.form.edited(Field::Address))
        .on_submit(submit)
        .build(),
    );
    let mut second = if form.use_key {
        field(cx, Field::Key.key(), "Key", &form.key, |s| &mut s.screens.signin.form.key)
            .placeholder("fld_…")
            .on_change(|s, _| s.screens.signin.form.edited(Field::Key))
    } else {
        field(cx, Field::Code.key(), "Pairing code", &form.code, |s| {
            &mut s.screens.signin.form.code
        })
        .placeholder("ABCD-2345")
        .on_change(|s, _| s.screens.signin.form.edited(Field::Code))
    }
    .mono()
    .on_submit(submit);
    // With a workspace to set up here, the form is the second way: the caret would scroll past the first.
    let second_way = form.setup_here || matches!(s.conn, Conn::Refused { unread: true, .. });
    if !second_way || form.use_key {
        second = second.autofocus();
    }
    let label = match (form.busy, form.use_key) {
        (true, _) => "Connecting…",
        (_, true) => "Connect with key",
        _ => "Connect",
    };
    let kind = if second_way { Kind::Secondary } else { Kind::Primary };
    fields = fields
        .child(second.build())
        .child(row().child(kit::button(cx, "signin.connect", label, kind, submit).busy(form.busy).tall().build()));
    out.push(fields);
    out.extend(form.busy.then(|| keyring_asks(s, cx)).flatten());
    out.extend(form.error.as_ref().map(|why| parts::failure(cx, why)));

    let (line, command, key) = if form.use_key {
        ("On the workspace, create a key for this device:", form::KEY_CREATE, "signin.copy-key-create")
    } else {
        ("No code yet? On the workspace, run this and type the code it prints:", "fleetd pair", "signin.copy-pair")
    };
    out.push(
        col()
            .w_full()
            .gap(8.0)
            .child(parts::prose(t, line, t.quiet))
            .child(parts::command(s, cx, key, command)),
    );
    let other = if form.use_key { "Use a pairing code instead" } else { "Use a key instead" };
    out.push(
        row().ml(-10.0).child(
            kit::button(cx, "signin.toggle", other, Kind::Quiet, |s: &mut App| {
                s.screens.signin.form.toggle_key()
            })
            .build(),
        ),
    );
    out.extend(mine.key_store.map(|store| {
        text(match store {
            KeyStore::Keychain if cfg!(target_os = "macos") => "The key is kept encrypted in the macOS Keychain.",
            KeyStore::Keychain => "The key is kept encrypted in your keyring (Secret Service).",
            KeyStore::File => "No keyring (Secret Service) is running on this computer, so the key is kept in a file only you can read, not encrypted. Install and unlock GNOME Keyring or KWallet, restart the app, and pair again to keep the key there.",
        })
        .font(theme::xs())
        .color(t.quiet)
        .wrap()
    }));
    out
}
