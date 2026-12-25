//! What Connections asks before it does it, and a sign-in as it goes: a dialog over the sheet or the page of Settings.
//! One at a time; while its work runs it stays.

use link::calls::connections::{
    Act as Doing, Ask, Of, Place, Roles, Server, Set, Step, Tailnet, TailnetIs, Then, Transport,
    agents,
};
use link::model::Trouble;
use link::seal::Secret;
use rune::{Cx, El, Tx, col, row, text};

use super::items::{self, Thing};
use super::model::{self, Named};
use super::outside::{self, Hook, Made};
use super::{State, begin, busy, github, hosts, mine, rows, stop, to_list};
use crate::State as App;
use crate::kit::{self, Kind, field::field};
use crate::screens::settings::{admin, parts};
use crate::theme::{self};

pub enum Over {
    SignIn {
        place: Place,
        label: String,
        /// The service's own words: it opens at once, there is nothing to read first.
        named: bool,
        /// The link was asked to begin.
        asked: bool,
        /// It was signed in before, and why it has to again.
        again: bool,
        why: Option<String>,
        host: String,
    },
    Another(&'static Named),
    Disconnect { place: Place, label: String },
    TailscaleOff,
    /// A key or a setup prompt for an outside agent.
    Make { prompt: bool, made: Option<Made> },
    Webhook(Hook),
    DropAgent(String),
    HostOff(String),
    GitHubOff,
    AccountOff,
}

pub struct Dialog {
    pub over: Over,
    pub busy: bool,
    pub wrong: Option<String>,
}

impl Dialog {
    pub fn new(over: Over) -> Self {
        Dialog { over, busy: false, wrong: None }
    }

    pub fn signing(server: &Server, asked: bool) -> Self {
        let oauth = server.oauth.as_ref();
        let named = model::named_of(server).filter(|_| server.team());
        let named = named.or_else(|| {
            // An account of a service under a name of its own.
            model::NAMED.iter().find(|n| server.url() == Some(n.url)).filter(|_| server.team())
        });
        let label = match named {
            Some(n) if server.name == n.id => n.label.into(),
            _ => server.name.clone(),
        };
        let url = server.url().unwrap_or_default();
        Dialog::new(Over::SignIn {
            place: server.place(),
            label,
            named: named.is_some(),
            asked,
            again: oauth.is_some_and(|o| o.signed_in.is_some()),
            why: oauth.and_then(|o| o.problem.clone()),
            host: model::Address::of(url).map(|a| a.host).unwrap_or_default(),
        })
    }

    pub fn disconnect(place: Place, label: String) -> Self {
        Dialog::new(Over::Disconnect { place, label })
    }

    pub fn tailscale() -> Self {
        Dialog::new(Over::TailscaleOff)
    }

    fn fails(&mut self, why: String) {
        self.busy = false;
        self.wrong = Some(why);
    }
}

pub fn over(s: &mut App, over: Over) {
    let me = mine(s);
    me.typed.wipe();
    me.copied = None;
    me.dialog = Some(Dialog::new(over));
}

/// Signs in to a server: a named service's page opens at once.
pub fn sign_in(s: &mut App, server: &Server) {
    stop(s);
    let me = mine(s);
    me.typed.wipe();
    let mut dialog = Dialog::signing(server, false);
    if let Over::SignIn { named, asked, place, .. } = &mut dialog.over {
        *asked = *named;
        if *named {
            let ask = Ask::SignIn(place.clone());
            me.dialog = Some(dialog);
            return s.send(ask.into());
        }
    }
    me.dialog = Some(dialog);
}

fn start(s: &mut App) {
    let me = mine(s);
    let Some(Dialog { over: Over::SignIn { asked, place, .. }, .. }) = &mut me.dialog else { return };
    *asked = true;
    let place = place.clone();
    me.signing = None;
    s.send(Ask::SignIn(place).into());
}

/// Its own OAuth app, as typed. The secret goes straight into the call.
fn client(s: &mut App) {
    let typed = &mut mine(s).typed;
    let id = typed.client.text.trim().to_owned();
    if id.is_empty() {
        return;
    }
    let secret = Secret::new(typed.client_secret.text.trim());
    s.send(Ask::Client { id, secret }.into());
}

/// One more account of a service: named, saved, then signed in.
pub fn another(s: &mut App, entry: &'static Named, _: &mut Tx) {
    let me = mine(s);
    let name = model::free_name(entry.id, &me.taken());
    over(s, Over::Another(entry));
    mine(s).typed.name = rune::TextEdit::new(&name);
}

pub fn named_set(entry: &Named, name: &str) -> Set {
    Set {
        place: Place::team(name),
        enabled: true,
        roles: Roles::EVERY,
        transport: Transport::http(entry.url),
        env: Vec::new(),
        headers: Vec::new(),
        bots: None,
        integration: None,
    }
}

fn add_another(s: &mut App) {
    let me = mine(s);
    let Some(Dialog { over: Over::Another(entry), .. }) = &me.dialog else { return };
    let name = me.typed.name.text.trim().to_owned();
    let wrong = model::name_problem(&name, &me.taken());
    let set = named_set(entry, &name);
    if let Some(dialog) = me.dialog.as_mut().filter(|d| !d.busy) {
        dialog.busy = wrong.is_none();
        dialog.wrong = wrong;
        if dialog.busy {
            s.send(Ask::Save(set, Then::SignIn).into());
        }
    }
}

/// Closes it, unless its work runs. What was typed or made is gone with it.
pub fn shut(s: &mut App) {
    let me = mine(s);
    let Some(dialog) = &me.dialog else { return };
    let starting = matches!(dialog.over, Over::SignIn { .. }) && going(me).is_some_and(Step::busy);
    if dialog.busy || starting {
        return;
    }
    let signing = matches!(dialog.over, Over::SignIn { .. });
    me.dialog = None;
    me.typed.wipe();
    me.copied = None;
    if signing {
        stop(s);
    }
}

/// The words to hand an agent, while the dialog that made them shows them.
pub fn prompt(me: &State) -> Option<String> {
    match &me.dialog.as_ref()?.over {
        Over::Make { prompt: true, made: Some(made) } => made.prompt(),
        _ => None,
    }
}

/// Runs what the dialog asked about.
fn run(s: &mut App) {
    let me = mine(s);
    let Some(dialog) = me.dialog.as_mut().filter(|d| !d.busy) else { return };
    dialog.busy = true;
    dialog.wrong = None;
    match &dialog.over {
        Over::Disconnect { place, .. } => {
            let place = place.clone();
            let going = super::Change { was: None, removing: true, wrong: None };
            me.changing.insert(place.clone(), going);
            s.send(Ask::Remove(place).into());
        }
        Over::TailscaleOff => begin(s, Doing::TailnetOff, Ask::TailnetOff),
        Over::HostOff(host) => {
            let host = host.clone();
            begin(s, Doing::HostOff(host.clone()), Ask::HostOff(host));
        }
        Over::GitHubOff => begin(s, Doing::GitHubOff, Ask::GitHubOff),
        Over::AccountOff => begin(s, Doing::AccountOff, Ask::AccountOff),
        Over::DropAgent(id) => {
            let ask = Ask::Agent(agents::Ask::Disconnect(id.clone()));
            s.send(ask.into());
        }
        _ => dialog.busy = false,
    }
}

// What the link says to it

/// A dialog about something that is gone goes too.
pub fn tidy(me: &mut State) {
    let gone = match me.dialog.as_ref().map(|d| &d.over) {
        Some(Over::DropAgent(id)) => me.agents.last.is_some() && me.agent(id).is_none(),
        Some(Over::Webhook(hook)) => me.agents.last.is_some() && me.agent(&hook.id).is_none(),
        Some(Over::TailscaleOff) => {
            me.tailscale().is_none_or(|t: &Tailnet| t.status == TailnetIs::Off)
        }
        _ => false,
    };
    if gone {
        me.dialog = None;
        me.typed.wipe();
    }
}

pub fn saved(me: &mut State, at: &Place, got: &Result<Box<Server>, Trouble>) -> bool {
    let waits = me.dialog.as_ref().is_some_and(|d| {
        d.busy && matches!(d.over, Over::Another(_)) && me.typed.name.text.trim() == at.name
    });
    if !waits {
        return false;
    }
    match got {
        Ok(server) => {
            to_list(me, items::key(&Thing::Server(at.clone())));
            me.dialog = Some(Dialog::signing(server, true));
        }
        Err(why) => failed(me, |d| matches!(d, Over::Another(_)), parts::said(why)),
    }
    true
}

/// The work of the dialog that `is` it came to nothing. Another one, opened since, is left alone.
pub fn failed(me: &mut State, is: impl FnOnce(&Over) -> bool, why: String) {
    if let Some(dialog) = me.dialog.as_mut().filter(|d| d.busy && is(&d.over)) {
        dialog.fails(why);
    }
}

pub fn done(me: &mut State, is: impl FnOnce(&Over) -> bool) {
    me.dialog.take_if(|d| d.busy && is(&d.over));
}

/// By name: a bot's own server may have become the team's meanwhile.
pub fn signed_in(me: &mut State, at: &Place) {
    let its = |d: &mut Dialog| matches!(&d.over, Over::SignIn { place, .. } if place.name == at.name);
    if me.dialog.take_if(its).is_some() {
        me.typed.wipe();
    }
}

fn is_of(dialog: &Dialog, act: &Doing) -> bool {
    match (&dialog.over, act) {
        (Over::TailscaleOff, Doing::TailnetOff)
        | (Over::GitHubOff, Doing::GitHubOff)
        | (Over::AccountOff, Doing::AccountOff) => true,
        (Over::HostOff(host), Doing::HostOff(of)) => host == of,
        _ => false,
    }
}

pub fn act_failed(me: &mut State, act: &Doing, why: &Trouble) {
    if let Some(dialog) = me.dialog.as_mut().filter(|d| is_of(d, act)) {
        dialog.fails(parts::said(why));
    }
}

pub fn act_done(s: &mut App, act: &Doing) {
    let me = mine(s);
    me.dialog.take_if(|d| is_of(d, act));
    // The workspace has its https address: the sign-in that wanted one goes on.
    let waits = me.signing.as_ref().is_some_and(|g| g.https);
    let signing = me.dialog.as_ref().is_some_and(|d| matches!(d.over, Over::SignIn { .. }));
    if *act == Doing::Https && waits && signing {
        start(s);
    }
}

// Drawn

trait Busy {
    fn busy(&self) -> bool;
}

impl Busy for Step {
    fn busy(&self) -> bool {
        matches!(self, Step::Starting | Step::Testing | Step::Done)
    }
}

/// Where the followed sign-in stands: one asked for a moment ago is starting.
fn going(me: &State) -> Option<&Step> {
    let Over::SignIn { asked, .. } = &me.dialog.as_ref()?.over else { return None };
    match &me.signing {
        Some(g) if matches!(g.of, Of::Server(_)) => Some(&g.step),
        _ => asked.then_some(&Step::Starting),
    }
}

pub fn draw(s: &App, cx: &Cx<App>) -> Option<El> {
    let me = &s.screens.connections;
    let it = me.dialog.as_ref()?;
    let sure = |title: String, words: &str| ask(cx, it, title, words, "Disconnect", "Disconnecting…");
    Some(match &it.over {
        Over::SignIn { .. } => signing(s, cx, &it.over)?,
        Over::Another(entry) => another_account(s, cx, it, entry),
        Over::Disconnect { place, label } => sure(
            format!("Disconnect {label}?"),
            if place.bot.is_none() {
                "Every bot's agents lose it now, and its sign-in and keys are removed from every machine."
            } else {
                "This bot's agents lose it now, and its keys are removed from the machine."
            },
        ),
        Over::TailscaleOff => {
            let on = me.tailscale().is_some_and(|t| t.status == TailnetIs::Connected);
            let title = if on { "Disconnect Tailscale?" } else { "Stop connecting Tailscale?" };
            let words = "Agents lose your Tailscale network at once, and so do the custom MCP servers on it.";
            sure(title.into(), words)
        }
        Over::DropAgent(id) => {
            let agent = me.agent(id)?;
            let what = if agent.via == "key" { "key" } else { "sign-in" };
            let words = format!("Its {what} stops working now, and it loses your bots.");
            sure(format!("Disconnect {}?", agent.name), &words)
        }
        Over::Make { prompt, made } => outside::make(s, cx, it, *prompt, made.as_ref()),
        Over::Webhook(hook) => outside::webhook(s, cx, it, hook)?,
        Over::HostOff(host) => hosts::off(s, cx, it, host)?,
        Over::GitHubOff => github::off(s, cx, it),
        Over::AccountOff => github::account_off(cx, it),
    })
}

pub fn frame(cx: &Cx<App>, title: String, words: Option<String>, body: Vec<El>, foot: Vec<El>) -> El {
    let it = kit::Dialog { title, words, body, foot, width: 520.0 };
    kit::dialog(cx, "connections.dialog", it, |s: &mut App| shut(s))
}

/// Cancel, off while its work runs.
pub fn cancel(cx: &Cx<App>, label: &str, off: bool) -> El {
    let out = kit::button(cx, "connections.dialog.cancel", label, Kind::Secondary, shut);
    out.disabled(off).into()
}

pub fn main_button(
    cx: &Cx<App>,
    label: &str,
    off: bool,
    press: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    kit::button(cx, "connections.dialog.go", label, Kind::Primary, press).disabled(off).into()
}

/// A question before something is taken away.
pub fn ask(cx: &Cx<App>, it: &Dialog, title: String, words: &str, verb: &str, now: &str) -> El {
    ask_with(cx, it, title, words, Vec::new(), verb, now)
}

pub fn ask_with(
    cx: &Cx<App>,
    it: &Dialog,
    title: String,
    words: &str,
    mut body: Vec<El>,
    verb: &str,
    now: &str,
) -> El {
    let t = theme::of(cx);
    body.extend(it.wrong.as_ref().map(|w| rows::problem(t, w)));
    let label = if it.busy { now } else { verb };
    let go = kit::button(cx, "connections.dialog.go", label, Kind::Danger, |s: &mut App| run(s));
    let foot = vec![cancel(cx, "Cancel", it.busy), go.disabled(it.busy).into()];
    frame(cx, title, Some(words.into()), body, foot)
}

fn another_account(s: &App, cx: &Cx<App>, it: &Dialog, entry: &Named) -> El {
    let typed = &s.screens.connections.typed;
    let name = field(cx, "connections.another", "Name", &typed.name, |s| &mut mine(s).typed.name);
    let name = name.mono().autofocus().error(it.wrong.clone()).disabled(it.busy);
    let label = if it.busy { "Connecting…" } else { "Connect" };
    let words = format!(
        "It signs in on its own: on {}'s page, pick the other account. Agents tell the two apart by name.",
        entry.label
    );
    frame(
        cx,
        format!("Add another {} account", entry.label),
        Some(words),
        vec![name.on_submit(|s, _| add_another(s)).build()],
        vec![
            cancel(cx, "Cancel", it.busy),
            main_button(cx, label, it.busy, |s, _| add_another(s)),
        ],
    )
}

fn signing(s: &App, cx: &Cx<App>, over: &Over) -> Option<El> {
    let Over::SignIn { label, named, again, why, host, .. } = over else { return None };
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let step = going(me).unwrap_or(&Step::Ready);
    let now = me.signing.as_ref().filter(|_| going(me).is_some());
    let said = |words: &str, color| kit::said(t, words, theme::sm(), color);
    let wrong = now.and_then(|g| g.why.as_ref()).map(|w| rows::problem(t, &parts::said(w)));
    let title = match *again && !named {
        true => format!("Sign in to {label} again"),
        false => format!("Sign in to {label}"),
    };
    let (mut body, foot) = match step {
        Step::Waiting { host } => {
            let words = format!("Finish signing in on `{host}` in your browser. This moves on by itself.");
            let again = |s: &mut App| s.send(Ask::OpenAgain.into());
            let again = parts::words_button(
                cx,
                "connections.dialog.again",
                "Open the sign-in page again",
                parts::Tone::Quiet,
                true,
                again,
            );
            (
                vec![said(&words, t.text).role("status"), row().ml(-10.0).child(again)],
                vec![cancel(cx, "Stop waiting", false)],
            )
        }
        Step::Testing | Step::Done => (
            vec![said("Signed in. Testing it…", t.text).role("status")],
            vec![cancel(cx, "Not now", true), main_button(cx, "Testing…", true, |_, _| {})],
        ),
        Step::Client { redirect, issuer, known } => {
            let typed = &me.typed;
            let words = match known {
                None => format!(
                    "`{issuer}` doesn't let apps sign up by themselves. Make an OAuth app there that allows this redirect URL, then enter its client ID and secret."
                ),
                Some(_) => format!(
                    "fleetd's return address changed. Put this one in your app at `{issuer}` in place of the old one, then continue."
                ),
            };
            let to = redirect.clone();
            let copy = rows::copy_line(s, cx, "connections.dialog.redirect", "Redirect URL", redirect, move |_| {
                Some(to.clone())
            });
            let id = field(cx, "connections.client", "Client ID", &typed.client, |s| {
                &mut mine(s).typed.client
            });
            // The secret the workspace has goes with the ID it knows: another ID is another app, with its own.
            let kept = known.as_ref().is_some_and(|k| k.secret && k.id == typed.client.text.trim());
            let label = if kept { "Client secret" } else { "Client secret (optional)" };
            let secret = field(cx, "connections.client_secret", label, &typed.client_secret, |s| {
                &mut mine(s).typed.client_secret
            });
            let secret = secret.mono().on_submit(|s, _| client(s));
            let secret = if kept {
                let more = "fleetd keeps the one it has. Enter one only if";
                secret.describe(format!("{more} {issuer} gave you a new one."))
            } else {
                secret
            };
            let off = typed.client.text.trim().is_empty();
            let go = if known.is_some() { "Continue" } else { "Sign in" };
            (
                vec![
                    said(&words, t.text),
                    copy,
                    id.mono().autofocus().on_submit(|s, _| client(s)).build(),
                    secret.build(),
                ],
                vec![cancel(cx, "Not now", false), main_button(cx, go, off, |s, _| client(s))],
            )
        }
        step => {
            let mut body = Vec::new();
            body.extend(why.as_ref().filter(|_| wrong.is_none()).map(|w| rows::problem(t, w)));
            let words = format!(
                "Your browser opens `{host}`'s own sign-in page. You come back here once it's done."
            );
            body.push(said(&words, t.text));
            if now.is_some_and(|g| g.https) {
                body.push(https(s, cx, label));
            }
            let starting = step.busy();
            let go = if starting { "Opening…" } else { "Sign in" };
            (
                body,
                vec![
                    cancel(cx, "Not now", starting),
                    main_button(cx, go, starting, |s, _| start(s)),
                ],
            )
        }
    };
    body.extend(wrong);
    Some(frame(cx, title, None, body, foot))
}

/// The service takes people back to an https address only: who can give the workspace one does it here.
fn https(s: &App, cx: &Cx<App>, label: &str) -> El {
    let t = theme::of(cx);
    let line = format!("{label} only signs in to a workspace with an https address.");
    let out = col().w_full().items_start().gap(8.0).child(rows::problem(t, &line));
    if !admin(s) {
        let words = "An admin can give the workspace one in Connections.";
        return out.child(text(words).font(theme::sm()).color(t.quiet).wrap());
    }
    let going = busy(s, &Doing::Https);
    let words = if going { "Giving it one…" } else { "Give the workspace an https address" };
    let give = |s: &mut App| begin(s, Doing::Https, Ask::Https);
    let give = kit::button(cx, "connections.dialog.https", words, Kind::Secondary, give);
    let why = super::doing(s, &Doing::Https).flatten();
    out.child(El::from(give.disabled(going))).children(why.map(|w| rows::problem(t, &parts::said(w))))
}
