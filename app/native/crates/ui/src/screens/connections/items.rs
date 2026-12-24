//! The services and servers bots use: each a row that says nothing while it works (its switch says it is on) and opens
//! its own page. A custom server's page is its form.

use std::rc::Rc;

use link::calls::connections::{HostApp, HostIs, Of, Place, Server, Tailnet, TailnetIs};
use link::model::BotId;
use rune::{Cx, El, Tx, col, row, text};

use super::dialogs::Dialog;
use super::model::{self, Around, Fix, GOOGLE_APPS, Stand, TAILSCALE_MACHINES, Trial};
use super::rows::{self, Bots, Line, Walk};
use super::sheet::Page;
use super::{Doing, View, busy, change, give, marks, mine, open, outside, tailscale_on, test};
use crate::State as App;
use crate::kit::{self, Item, Kind};
use crate::screens::Act;
use crate::screens::settings::parts::{setting, words_button};
use crate::screens::settings::{admin, cloud, parts};
use crate::theme::{self, Theme};

/// A row of the list.
#[derive(Clone, Debug, PartialEq)]
pub enum Thing {
    Server(Place),
    Tailscale,
    /// GitCafe or Origin.
    Host(String),
    Agent(String),
    /// The outside agents couldn't be read.
    AgentsFailed,
}

pub fn key(thing: &Thing) -> String {
    match thing {
        Thing::Server(Place { bot: None, name }) => format!("connection.{name}"),
        Thing::Server(Place { bot: Some(bot), name }) => format!("connection.{bot}.{name}"),
        Thing::Tailscale => "connection:tailscale".into(),
        Thing::Host(host) => format!("connection:{host}"),
        Thing::Agent(id) => format!("connection:agent.{id}"),
        Thing::AgentsFailed => "connection:agents".into(),
    }
}

/// The team's connections and the bots' own, with the words that find each.
pub fn uses(s: &App, inline: bool) -> Vec<(Thing, String)> {
    let me = &s.screens.connections;
    let (team, _) = me.list();
    let own = super::own(s);
    let server = |srv: &Server, more: &str| {
        let who = named(srv, team);
        let account = who.account.unwrap_or_default();
        (Thing::Server(srv.place()), format!("{} {account} {} {more}", who.name, srv.name))
    };
    let mut out: Vec<_> = model::googles(team).into_iter().map(|g| server(g, GOOGLE_APPS)).collect();
    for entry in &model::NAMED {
        out.extend(model::accounts(entry, team).into_iter().map(|a| server(a, "")));
    }
    if let Some(net) = me.tailscale().filter(|t| t.status != TailnetIs::Off) {
        let on = net.tailnet.clone().unwrap_or_default();
        out.push((Thing::Tailscale, format!("Tailscale {on}")));
    }
    // Settings' own page has the hosts' cards over this list.
    if !inline {
        // On fleetd cloud an app is there from the first look at the guide on: not a connection until it is finished.
        let begun = |h: &&HostApp| h.state == HostIs::Setup && cloud(s);
        let hosts = me.hosts.last.iter().flatten().filter(|h| !begun(h));
        out.extend(hosts.map(|h| {
            let account = h.account.clone().unwrap_or_default();
            (Thing::Host(h.host.clone()), format!("{} {account}", h.name))
        }));
    }
    out.extend(model::customs(team, &own).into_iter().map(|c| server(c, "")));
    out
}

/// What a server is called.
pub struct Called {
    /// The service, or its own name.
    pub name: String,
    /// Whose account it is, where the name doesn't say.
    pub account: Option<String>,
    /// Both in one, for a question about it.
    pub label: String,
}

pub fn named(server: &Server, team: &[Server]) -> Called {
    if server.google() {
        let account = server.oauth.as_ref().and_then(|o| o.account.clone());
        let more = model::googles(team).len() > 1;
        let label = account.clone().filter(|_| more).unwrap_or_else(|| "Google".into());
        return Called { name: "Google".into(), account, label };
    }
    let Some(entry) = model::named_of(server).filter(|_| server.team()) else {
        let name = server.name.clone();
        return Called { label: name.clone(), name, account: None };
    };
    let one = model::accounts(entry, team).len() < 2 && server.name == entry.id;
    let label = if one { entry.label.into() } else { server.name.clone() };
    let same = label.eq_ignore_ascii_case(entry.label);
    Called {
        name: entry.label.into(),
        account: (!same).then(|| label.clone()),
        label,
    }
}

pub fn mark(t: &Theme, server: &Server) -> El {
    if server.google() {
        return marks::mark(t, marks::GOOGLE);
    }
    match model::named_of(server).filter(|_| server.team()) {
        Some(entry) => marks::mark(t, entry.mark),
        None => marks::monogram(t, &server.name),
    }
}

/// It has an address or a command of its own, and its page is its form.
pub fn custom(server: &Server) -> bool {
    !server.google() && !(server.team() && model::named_of(server).is_some())
}

/// Another account of the same service beside it, or in its place.
#[derive(Clone, Copy, PartialEq)]
enum Another {
    Add,
    Swap,
}

impl Another {
    fn words(self) -> &'static str {
        match self {
            Another::Add => "Add another account",
            Another::Swap => "Use another account",
        }
    }
}

fn another(s: &App, server: &Server) -> Option<Another> {
    if server.google() {
        return Some(if several(s) { Another::Add } else { Another::Swap });
    }
    (!custom(server)).then_some(Another::Add)
}

/// Whether the workspace keeps more than one Google account.
pub fn several(s: &App) -> bool {
    let google = s.screens.connections.servers.last.as_ref().and_then(|l| l.google.as_ref());
    google.is_some_and(|g| g.several == Some(true))
}

pub fn machine_name(s: &App, id: &str) -> String {
    let known = s.machines.iter().find(|m| m.id == id);
    known.map_or_else(|| "its machine".into(), |m| m.name.clone())
}

pub fn stand(s: &App, server: &Server) -> Stand {
    let me = &s.screens.connections;
    let at = server.place();
    if me.changing.get(&at).is_some_and(|c| c.removing) {
        return Stand {
            word: Some("Disconnecting…".into()),
            busy: true,
            ..Stand::default()
        };
    }
    // Someone else's sign-in, or one given up here: it says what it needs, not that it is under way.
    let mut server = server.clone();
    let followed = me.signing.as_ref().is_some_and(|g| match &g.of {
        Of::Server(of) => *of == at,
        Of::Google(of) => server.google() && of.as_deref() == Some(server.name.as_str()),
    });
    if let Some(oauth) = server.oauth.as_mut().filter(|_| !followed) {
        oauth.signing = Some(false);
    }
    let machine = |id: &str| machine_name(s, id);
    let around = Around {
        tested: me.trial(&server),
        machine: &machine,
        tailnet: me.tailscale(),
        admin: admin(s),
    };
    model::stand(&server, &around)
}

/// Why the last change to it didn't happen.
fn unchanged(s: &App, at: &Place) -> Option<String> {
    let change = s.screens.connections.changing.get(at)?;
    Some(format!("That didn't save. {}", parts::said(change.wrong.as_ref()?)))
}

/// Signs it in: Google through its own page, any other in a dialog.
fn sign_in(s: &mut App, at: &Place, from: &str, tx: &mut Tx) {
    let Some(server) = mine(s).server(at).cloned() else { return };
    if server.google() {
        let once = server.oauth.as_ref().is_some_and(|o| o.signed_in.is_some());
        return open(s, View::Google(once.then_some(server.name)), from, tx);
    }
    super::dialogs::sign_in(s, &server);
}

pub fn mend(s: &mut App, at: &Place, fix: Fix, from: &str, tx: &mut Tx) {
    match fix {
        Fix::SignIn => sign_in(s, at, from, tx),
        Fix::Test => test(s, at),
        Fix::Tailscale => tailscale_on(s),
        Fix::Edit => open_server(s, at, from, tx),
    }
}

fn open_server(s: &mut App, at: &Place, from: &str, tx: &mut Tx) {
    let Some(server) = mine(s).server(at) else { return };
    let to = if custom(server) { View::Custom(Some(at.clone())) } else { View::Server(at.clone()) };
    open(s, to, from, tx);
}

fn add_account(s: &mut App, at: &Place, from: &str, tx: &mut Tx) {
    let more = several(s);
    let Some(server) = mine(s).server(at).cloned() else { return };
    if server.google() {
        return open(s, View::Google((!more).then_some(server.name)), from, tx);
    }
    if let Some(entry) = model::named_of(&server) {
        super::dialogs::another(s, entry, tx);
    }
}

fn disconnect(s: &mut App, at: &Place) {
    let me = mine(s);
    let Some(server) = me.server(at) else { return };
    let label = named(server, me.list().0).label;
    me.dialog = Some(Dialog::disconnect(at.clone(), label));
}

/// Opens its page; false for what has none.
pub fn press(s: &mut App, thing: &Thing, tx: &mut Tx) -> bool {
    let key = key(thing);
    match thing {
        Thing::Server(at) => open_server(s, at, &key, tx),
        Thing::Tailscale => {
            let on = mine(s).tailscale().is_some_and(|t| t.status == TailnetIs::Connected);
            if !on {
                return false;
            }
            open(s, View::Tailscale, &key, tx);
        }
        Thing::Agent(id) => open(s, View::App(id.clone()), &key, tx),
        Thing::Host(_) | Thing::AgentsFailed => return false,
    }
    true
}

/// The fix's button, off while what it does is under way.
fn fix_button(s: &App, cx: &Cx<App>, key: &str, at: &Place, stand: &Stand) -> Option<El> {
    let (fix, label) = stand.fix?;
    let going = fix == Fix::Tailscale && busy(s, &Doing::TailnetOn);
    let label = if going { "Connecting…" } else { label };
    let (at, from) = (at.clone(), format!("{key}.fix"));
    let press = move |s: &mut App, tx: &mut Tx| mend(s, &at, fix, &from, tx);
    Some(rows::fix(cx, format!("{key}.fix"), label, going, press))
}

/// A row, by what it is.
pub fn line(s: &App, cx: &Cx<App>, walk: &Walk, thing: &Thing) -> Option<El> {
    let me = &s.screens.connections;
    match thing {
        Thing::Server(at) => Some(server_line(s, cx, walk, me.server(at)?)),
        Thing::Tailscale => Some(tailscale_line(s, cx, walk, me.tailscale()?)),
        Thing::Host(host) => {
            let app = me.hosts.last.iter().flatten().find(|h| h.host == *host)?;
            Some(host_line(s, cx, walk, app))
        }
        Thing::Agent(id) => Some(outside::line(s, cx, walk, me.agent(id)?)),
        Thing::AgentsFailed => Some(outside::failed(s, cx)),
    }
}

fn server_line(s: &App, cx: &Cx<App>, walk: &Walk, server: &Server) -> El {
    let t = theme::of(cx);
    let at = server.place();
    let key = key(&Thing::Server(at.clone()));
    let stand = stand(s, server);
    let who = named(server, s.screens.connections.list().0);
    let press = |run: fn(&mut App, &Place, &str, &mut Tx), key: &str| -> Act {
        let (at, from) = (at.clone(), key.to_owned());
        Rc::new(move |s, tx| run(s, &at, &from, tx))
    };
    let switch = stand.on.map(|on| {
        let at = at.clone();
        let label = format!("{} on", who.name);
        let press = move |s: &mut App| change(s, &at, |srv| srv.enabled = !on);
        kit::switch(cx, format!("{key}.on"), label, on, false, press)
    });
    let items = {
        let (at, key) = (at.clone(), key.clone());
        move |s: &App| menu(s, &at, &key)
    };
    let line = Line {
        mark: Some(mark(t, server)),
        faces: rows::faces(s, cx, model::alone(server).as_deref()),
        fix: fix_button(s, cx, &key, &at, &stand),
        more: Some(rows::more(cx, &key, &who.label, items)),
        name: who.name,
        account: who.account,
        off: stand.on == Some(false),
        word: stand.word.map(|w| (w, stand.busy)),
        wrong: stand.wrong,
        switch,
        open: Some(press(open_server, &key)),
        key: key.clone(),
    };
    let out = line.draw(s, cx, walk);
    // The connection itself still works as it did: this is said beside it, not as its state.
    match unchanged(s, &at) {
        Some(why) => col().w_full().child(out).child(rows::problem(t, &why).pl(40.0).pb(6.0)),
        None => out,
    }
}

fn menu(s: &App, at: &Place, key: &str) -> Vec<Vec<Item>> {
    let Some(server) = s.screens.connections.server(at) else { return Vec::new() };
    let stand = stand(s, server);
    let custom = custom(server);
    let act = |label: &str, run: fn(&mut App, &Place, &str, &mut Tx)| {
        let (at, from) = (at.clone(), format!("{key}.more"));
        kit::item(label, move |s, tx| run(s, &at, &from, tx))
    };
    let mut out: Vec<Item> = Vec::new();
    if stand.on == Some(true) || (custom && stand.on == Some(false)) {
        out.push(act("Test", |s, at, _, _| test(s, at)).into());
    }
    if custom {
        out.push(act("Edit", open_server).into());
    } else {
        out.push(act("Choose bots", open_server).into());
    }
    // Waiting for a sign-in it has no switch: here it can still be turned off.
    if stand.on.is_none() && !stand.busy {
        let off = |s: &mut App, at: &Place, _: &str, _: &mut Tx| change(s, at, |srv| srv.enabled = false);
        out.push(act("Turn off", off).into());
    }
    if let Some(more) = another(s, server)
        && (more == Another::Add || stand.on != Some(false)) {
            out.push(act(more.words(), add_account).into());
        }
    let leave = act("Disconnect", |s, at, _, _| disconnect(s, at)).danger();
    vec![out, vec![leave.into()]]
}

/// Which bots have a server of the team's.
pub fn bots_of(at: &Place, key: &str) -> Bots {
    let (list, to) = (at.clone(), at.clone());
    Bots {
        key: key.into(),
        list: Rc::new(move |s| {
            let server = s.screens.connections.server(&list)?;
            Some(server.bots.as_ref()?.iter().map(model::id_of).collect())
        }),
        give: Rc::new(move |s, bots| give(s, &to, bots)),
        least: false,
    }
}

/// The page of an account: Google's, Paper's or Notion's.
pub fn server_page(s: &App, cx: &Cx<App>, at: &Place) -> Option<Page> {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let server = me.server(at)?;
    let who = named(server, me.list().0);
    let stand = stand(s, server);
    let mut body = Vec::new();
    if let Some(account) = &who.account {
        body.push(rows::fact(t, "Account", rows::value(t, account), None));
    }
    body.push(if server.google() {
        rows::fact(t, "Covers", rows::value(t, GOOGLE_APPS), None)
    } else {
        rows::fact(t, "Address", rows::mono(t, &model::place_of(server)), None)
    });
    let end = fix_button(s, cx, "connection.page", at, &stand).or_else(|| {
        let at = at.clone();
        let press = move |s: &mut App| test(s, &at);
        let on = stand.on == Some(true);
        on.then(|| rows::fix(cx, "connection.test".into(), "Test", stand.busy, press))
    });
    body.push(if let Some(wrong) = &stand.wrong {
        rows::fact_tall(t, "Status", rows::trouble_whole(t, wrong, None), end)
    } else if stand.busy {
        let word = stand.word.as_deref().unwrap_or_default();
        rows::fact(t, "Status", rows::word(t, word, true), end)
    } else {
        let words = match (stand.on, me.trial(server)) {
            (Some(false), _) => "Turned off".into(),
            (_, Some(Trial::Said(got @ Ok(_)))) => {
                model::test_line(got, server, &|id| machine_name(s, id)).words
            }
            _ => "Connected".to_owned(),
        };
        rows::fact(t, "Status", rows::value(t, &words).role("status"), end)
    });
    let on = server.enabled;
    let to = at.clone();
    let flip = move |s: &mut App| change(s, &to, |srv| srv.enabled = !on);
    let label = format!("{} on", who.label);
    let switch = kit::switch(cx, "connection.on", label, on, false, flip);
    body.push(wide_fact(t, "Bots can use it", switch));
    let pick = bots_of(at, "connection.bots").picker(s, cx, false);
    body.push(wide_fact(t, "Which bots", pick));
    if let Some(why) = unchanged(s, at) {
        body.push(rows::problem(t, &why).py(6.0));
    }
    let to = at.clone();
    let leave = leave(cx, "Disconnect", move |s: &mut App| disconnect(s, &to));
    let to = at.clone();
    let more = another(s, server).map(|more| {
        let press = move |s: &mut App, tx: &mut Tx| add_account(s, &to, "connection.another", tx);
        kit::button(cx, "connection.another", more.words(), Kind::Secondary, press).into()
    });
    Some(Page {
        title: who.name,
        mark: Some(mark(t, server)),
        body: vec![col().w_full().children(body)],
        foot: Some(foot(leave, more)),
    })
}

/// A fact that is only its control.
pub fn wide_fact(t: &Theme, label: &str, control: El) -> El {
    let name = text(label).font(theme::md()).color(t.quiet).grow(1.0).min_w(0.0);
    let out = row().w_full().min_h(44.0).gap(16.0).items_center().role("group").label(label);
    out.child(name).child(control)
}

/// At an item's foot: what ends it, and what else there is.
pub fn foot(leave: El, more: Option<El>) -> El {
    row().w_full().items_center().justify_between().child(leave).children(more)
}

pub fn leave<M>(cx: &Cx<App>, label: &str, press: impl rune::IntoPressHandler<M>) -> El {
    words_button(cx, "connection.leave", label, parts::Tone::Quiet, true, press).ml(-10.0)
}

// Tailscale

fn tailscale_fix(s: &App, cx: &Cx<App>, net: &Tailnet) -> Option<El> {
    let go = |url: String| move |_: &mut App, tx: &mut Tx| {
        let _ = tx.open_url(&url);
    };
    let key = || String::from("connection:tailscale.fix");
    if !admin(s) {
        return None;
    }
    match net.status {
        TailnetIs::Login => Some(rows::fix(cx, key(), "Open sign-in", false, go(net.login.clone()?))),
        TailnetIs::Approve => {
            Some(rows::fix(cx, key(), "Open Tailscale", false, go(TAILSCALE_MACHINES.into())))
        }
        TailnetIs::Failed => {
            let going = busy(s, &Doing::TailnetOn);
            let label = if going { "Connecting…" } else { "Connect again" };
            Some(rows::fix(cx, key(), label, going, tailscale_on))
        }
        _ => None,
    }
}

fn tailscale_line(s: &App, cx: &Cx<App>, walk: &Walk, net: &Tailnet) -> El {
    let t = theme::of(cx);
    let stand = model::tailscale_stand(net, admin(s));
    let on = net.status == TailnetIs::Connected;
    let key = key(&Thing::Tailscale);
    let from = key.clone();
    let open = on.then(|| -> Act { Rc::new(move |s, tx| open(s, View::Tailscale, &from, tx)) });
    let more = (on && admin(s)).then(|| {
        rows::more(cx, &key, "Tailscale", |_| {
            let off = kit::item("Disconnect", |s, _| mine(s).dialog = Some(Dialog::tailscale()));
            vec![vec![off.danger().into()]]
        })
    });
    let line = Line {
        mark: Some(marks::mark(t, marks::TAILSCALE)),
        name: "Tailscale".into(),
        account: net.tailnet.clone(),
        word: stand.word.map(|w| (w, stand.busy)),
        wrong: stand.wrong,
        fix: tailscale_fix(s, cx, net),
        more,
        open,
        key,
        ..Line::default()
    };
    line.draw(s, cx, walk)
}

pub fn tailscale_page(s: &App, cx: &Cx<App>) -> Option<Page> {
    let t = theme::of(cx);
    let net = s.screens.connections.tailscale()?;
    let mut body = Vec::new();
    if let Some(on) = &net.tailnet {
        body.push(rows::fact(t, "Network", rows::value(t, on), None));
    }
    if let Some(device) = &net.device {
        body.push(rows::fact(t, "Joined as", rows::value(t, device), None));
    }
    body.push(match model::tailscale_stand(net, admin(s)).wrong {
        Some(wrong) => rows::fact_tall(t, "Status", rows::trouble_whole(t, &wrong, None), None),
        None => rows::fact(t, "Status", rows::value(t, "Connected"), None),
    });
    let off = |s: &mut App| mine(s).dialog = Some(Dialog::tailscale());
    Some(Page {
        title: "Tailscale".into(),
        mark: Some(marks::mark(t, marks::TAILSCALE)),
        body: vec![col().w_full().children(body)],
        foot: admin(s).then(|| foot(leave(cx, "Disconnect", off), None)),
    })
}

// GitCafe and Origin

/// For everyone to see; an admin changes it on its card in Settings.
fn host_line(s: &App, cx: &Cx<App>, walk: &Walk, app: &HostApp) -> El {
    let t = theme::of(cx);
    let wrong = super::hosts::needs(app).map(|words| model::Wrong {
        words,
        tone: parts::Tone::Warning,
    });
    let key = key(&Thing::Host(app.host.clone()));
    let host = app.host.clone();
    let fix = (wrong.is_some() && admin(s)).then(|| {
        let press = move |s: &mut App, tx: &mut Tx| super::hosts::open_card(s, &host, tx);
        rows::fix(cx, format!("{key}.fix"), "Fix", false, press)
    });
    let line = Line {
        mark: Some(marks::monogram(t, &app.name)),
        name: app.name.clone(),
        account: app.account.clone(),
        wrong,
        fix,
        key,
        ..Line::default()
    };
    line.draw(s, cx, walk)
}

// A bot's own settings

/// The row "Connections" of a bot's Rules & access: what its lead and agents can use, and the way to all of them.
pub fn of_bot(s: &App, cx: &mut Cx<App>, bot: &BotId) -> Vec<El> {
    let me = &s.screens.connections;
    let hint = "Google, Paper, Notion, Tailscale and custom MCPs: what this bot's lead and agents can use.";
    let button = kit::button(cx, "projects.mcp.open", "Open", Kind::Secondary, |s: &mut App| {
        super::show(s);
    });
    let row = setting(cx, "Connections").reveal("projects.mcp").hint(hint).control(button);
    let row = match &me.servers.last {
        Some(_) => row.line(uses_line(s, bot)),
        None => row,
    };
    vec![row.into()]
}

/// "Google, Notion and 3 more".
pub fn uses_line(s: &App, bot: &BotId) -> String {
    let me = &s.screens.connections;
    let (team, own) = me.list();
    let mine: Vec<&Server> = own.iter().filter(|srv| srv.place().bot.as_ref() == Some(bot)).collect();
    // Its own takes the place of the team's by the same name.
    let hidden = |srv: &&Server| !mine.iter().any(|m| m.name == srv.name);
    // What it can use now: one waiting for a sign-in, or that failed its last Test, isn't that.
    let signed = |srv: &Server| {
        let in_ = srv.oauth.as_ref().is_none_or(|o| o.status == "connected" && o.problem.is_none());
        in_ && (custom(srv) || model::account(srv) == model::Account::Connected)
    };
    let has = |srv: &&Server| {
        srv.enabled && srv.failed.is_none() && signed(srv) && model::used_by(srv, bot)
    };
    let google = model::googles(team).into_iter();
    let named = model::NAMED.iter().flat_map(|n| model::accounts(n, team));
    let custom = model::customs(team, &[]);
    let all = google.chain(named).chain(custom).filter(hidden).filter(has);
    let all: Vec<Called> =
        all.chain(mine.iter().copied().filter(has)).map(|srv| self::named(srv, team)).collect();
    // Two accounts of one service go by their own names.
    let one = |c: &Called| all.iter().filter(|o| o.name == c.name).count() == 1;
    let mut names: Vec<String> =
        all.iter().map(|c| if one(c) { &c.name } else { &c.label }).cloned().collect();
    if me.tailscale().is_some_and(|t| t.status == TailnetIs::Connected) {
        names.push("Tailscale".into());
    }
    match names.len() {
        0 => "None yet.".into(),
        1..=3 => model::listed(&names),
        n => format!("{}, {} and {} more", names[0], names[1], n - 2),
    }
}
