//! What the workspace is connected to: the apps and servers its bots reach and the agents that may write to them, a sheet
//! of its own (`Place::Connections`); the hosts of its code, a page of Settings with the same list under them.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use link::calls::connections::{
    self as calls, Act as Doing, Ask, GitHub, Heard, HostApp, Item, Of, Place, Server, Servers, Set,
    SignIns, Signing, Step, Tailnet, TailnetIs, Tested, Then, What, agents,
};
use link::model::{BotId, Trouble};
use rune::{Cx, El, TextEdit, Tx, WakeKey};

use super::settings::parts::{Kept, Leaf};
use super::settings::{self, Page, cloud};
use super::{Part, Screen, part};
use crate::State as App;

mod dialogs;
mod form;
mod github;
mod guide;
mod hosts;
mod items;
mod marks;
mod model;
mod outside;
mod rows;
mod sheet;
#[cfg(test)]
mod tests;

pub use github::account_row as account_github;
pub use hosts::page as hosts;
pub use items::of_bot;

use dialogs::{Dialog, Over};
use form::Form;
use model::Trial;

/// The list shows once everything is read; what takes longer than this comes in as it does.
const WHOLE: f64 = 1.5;
const WAKE: WakeKey = WakeKey::new(30);

/// What the sheet, or the page of Settings, shows in the list's place.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) enum View {
    #[default]
    List,
    Add,
    Server(Place),
    Tailscale,
    /// An outside agent, by its id.
    App(String),
    /// Signing in to Google: the account of this server again, or one more.
    Google(Option<String>),
    /// A server by its address or command: a new one, or one to edit.
    Custom(Option<Place>),
    /// Claude or ChatGPT.
    Apps,
    Agent,
    /// A host of the workspace's code, on the page of Settings.
    Host(String),
}

#[derive(Default)]
pub(crate) struct Nav {
    pub view: View,
    /// It was opened from Add, which is where its way back leads.
    from_add: bool,
    /// What was pressed when the list, and Add, were left.
    from_list: String,
    from_adding: String,
}

/// A change to a server on its way: what it was, and then why it didn't happen.
struct Change {
    was: Option<Box<Server>>,
    removing: bool,
    wrong: Option<Trouble>,
}

/// Every field of the dialogs. They are emptied as one opens and as it closes.
struct Typed {
    name: TextEdit,
    url: TextEdit,
    client: TextEdit,
    client_secret: TextEdit,
    key: TextEdit,
    config: TextEdit,
}

impl Default for Typed {
    fn default() -> Self {
        Typed {
            name: TextEdit::new(""),
            url: TextEdit::new(""),
            client: TextEdit::new(""),
            client_secret: TextEdit::new("").secure(),
            key: TextEdit::new("").secure(),
            config: TextEdit::new(""),
        }
    }
}

impl Typed {
    fn wipe(&mut self) {
        *self = Typed::default();
    }
}

struct Adding {
    id: &'static str,
    place: Place,
    /// Where it was pressed is still open, whatever page is on show there.
    here: bool,
}

#[derive(Default)]
pub struct State {
    /// The sheet is open.
    over: bool,
    servers: Kept<Servers>,
    sign_ins: Kept<SignIns>,
    /// Whether it was read, and whether this workspace has any.
    tailnet: Option<Option<Tailnet>>,
    hosts: Kept<Vec<HostApp>>,
    github: Kept<GitHub>,
    agents: Kept<agents::Agents>,
    /// The team's saved tokens, and the variables of the bot whose own server is being edited.
    items: Vec<Item>,
    own_items: Vec<Item>,
    /// Each Test asked for here, with the server's `updated` as it was then: one of an older version says nothing.
    trials: BTreeMap<Place, (String, Trial)>,
    changing: BTreeMap<Place, Change>,
    /// The same of outside agents, by their id: as it was, and then why it didn't happen.
    agent_changes: BTreeMap<String, (agents::Agent, Option<Trouble>)>,
    doing: BTreeMap<Doing, Option<Trouble>>,
    signing: Option<Signing>,
    /// A service being connected from Add, and what went wrong with one.
    adding: Option<Adding>,
    add_wrong: Option<String>,
    /// Google goes through the workspace's own app: its field shows.
    own_app: bool,
    pub(crate) nav: Nav,
    dialog: Option<Dialog>,
    typed: Typed,
    form: Form,
    find: TextEdit,
    add_find: TextEdit,
    hosted: hosts::State,
    /// What the link was asked to keep fresh.
    asked: Vec<What>,
    since: Option<f64>,
    whole: bool,
    /// How high the sheet was with its list.
    tall: f32,
    /// A row to bring in sight, and to give the keyboard, once it is drawn.
    look_at: Option<String>,
    /// What said "Copied" last, and when.
    copied: Option<(String, i64)>,
    /// A setup prompt was made: it goes to the clipboard by itself.
    copy_prompt: bool,
}

pub(crate) fn mine(s: &mut App) -> &mut State {
    &mut s.screens.connections
}

/// For Get started: whether the workspace has its App, and whose account is connected.
pub fn github(s: &App) -> Option<&GitHub> {
    s.screens.connections.github.last.as_ref()
}

/// Whether an install page was refused because the person's own GitHub has to be connected before it.
pub(crate) fn sign_in_first(code: &str) -> bool {
    matches!(code, "409" | "connect_first" | "github_connect_first")
}

/// Where an act stands: none is idle, `Some(None)` under way, else why it didn't happen.
pub fn doing<'a>(s: &'a App, act: &Doing) -> Option<Option<&'a Trouble>> {
    s.screens.connections.doing.get(act).map(Option::as_ref)
}

fn busy(s: &App, act: &Doing) -> bool {
    matches!(doing(s, act), Some(None))
}

/// Begins an act the link answers with `Did`.
pub(crate) fn begin(s: &mut App, act: Doing, ask: Ask) {
    mine(s).doing.insert(act, None);
    s.send(ask.into());
}

fn on_hosts(s: &App) -> bool {
    s.screens.settings.open && s.screens.settings.page == Page::Hosts
}

/// What has to be known for what is on show.
fn wanted(s: &App) -> Vec<What> {
    let me = &s.screens.connections;
    let settings = &s.screens.settings;
    let mut out = Vec::new();
    if me.over || on_hosts(s) {
        out.extend([What::Servers, What::SignIns, What::Tailnet]);
        // fleetd's apps for the code hosts are on a cloud team too; agents from outside only there.
        out.push(What::Hosts);
        if cloud(s) {
            out.push(What::Agents);
        }
        if on_hosts(s) {
            out.push(What::GitHub);
            out.push(What::BotRepos);
        }
        if matches!(me.nav.view, View::Custom(_)) {
            out.push(What::Items);
        }
    } else if settings.open && settings.page == Page::Rules {
        out.extend([What::Servers, What::Tailnet]);
    } else if settings.open && settings.page == Page::Account {
        out.push(What::GitHub);
    }
    // Get started asks for it too.
    if s.screen == Screen::Start && cloud(s) && !out.contains(&What::GitHub) {
        out.push(What::GitHub);
    }
    out
}

impl State {
    fn list(&self) -> (&[Server], &[Server]) {
        match &self.servers.last {
            Some(it) => (&it.team, &it.own),
            None => (&[], &[]),
        }
    }

    fn server(&self, at: &Place) -> Option<&Server> {
        let (team, own) = self.list();
        let all = if at.bot.is_some() { own } else { team };
        all.iter().find(|s| s.name == at.name && s.place() == *at)
    }

    /// As saved just now; a new one with it.
    fn put(&mut self, server: Server) {
        let Some(all) = &mut self.servers.last else { return };
        let all = if server.team() { &mut all.team } else { &mut all.own };
        let at = server.place();
        match all.iter_mut().find(|s| s.place() == at) {
            Some(old) => *old = server,
            None => all.push(server),
        }
    }

    fn trial(&self, server: &Server) -> Option<&Trial> {
        let (updated, trial) = self.trials.get(&server.place())?;
        (*updated == server.updated).then_some(trial)
    }

    fn tailscale(&self) -> Option<&Tailnet> {
        self.tailnet.as_ref()?.as_ref()
    }

    fn agent(&self, id: &str) -> Option<&agents::Agent> {
        self.agents.last.as_ref()?.all.iter().find(|a| a.id == id)
    }

    /// Everything the list is made of was read, or won't be.
    fn read(&self) -> bool {
        fn known<T>(kept: &Kept<T>) -> bool {
            kept.last.is_some() || kept.trouble.is_some()
        }
        let asked = |what| self.asked.contains(&what);
        known(&self.servers)
            && self.tailnet.is_some()
            && (!asked(What::Hosts) || known(&self.hosts))
            && (!asked(What::Agents) || known(&self.agents))
    }

    fn shows_list(&self) -> bool {
        self.whole || self.read()
    }

    /// The names the team's servers have.
    fn taken(&self) -> Vec<&str> {
        self.list().0.iter().map(|s| s.name.as_str()).collect()
    }
}

/// The bots' own servers, of the bots this person sees.
fn own(s: &App) -> Vec<Server> {
    let (_, own) = s.screens.connections.list();
    let seen = |srv: &&Server| srv.place().bot.is_some_and(|id| s.bots.iter().any(|b| b.id == id));
    own.iter().filter(seen).cloned().collect()
}

// Moving about

/// Opens the sheet over whatever is there.
fn show(s: &mut App) {
    settings::close(s);
    let me = mine(s);
    me.over = true;
    me.start();
}

impl State {
    fn start(&mut self) {
        self.nav = Nav::default();
        self.dialog = None;
        self.add_wrong = None;
        self.find.clear();
        self.add_find.clear();
        self.since = None;
        self.whole = false;
        if let Some(adding) = &mut self.adding {
            adding.here = false;
        }
    }
}

fn close(s: &mut App) {
    stop(s);
    let me = mine(s);
    me.over = false;
    me.start();
    me.form = Form::default();
}

/// Nobody follows the sign-in any more. Finished in the browser, it still counts.
fn stop(s: &mut App) {
    if mine(s).signing.take().is_some() {
        s.send(Ask::StopSignIn.into());
    }
}

/// Opens a page in the list's place; `from` is the key of what was pressed.
fn open(s: &mut App, to: View, from: &str, tx: &mut Tx) {
    let me = mine(s);
    let adding = me.nav.view == View::Add;
    if adding {
        me.nav.from_adding = from.into();
    } else if me.nav.view == View::List {
        me.nav.from_list = from.into();
    }
    if adding || me.nav.view == View::List {
        me.nav.from_add = adding;
    }
    me.add_wrong = None;
    me.own_app = false;
    me.typed.wipe();
    let mut own = None;
    if let View::Custom(at) = &to {
        let server = at.as_ref().and_then(|at| me.server(at)).cloned();
        own = at.as_ref().and_then(|at| at.bot.clone());
        me.form = Form::new(server);
        me.own_items.clear();
    }
    let host = if let View::Host(host) = &to { Some(host.clone()) } else { None };
    let over = me.over;
    me.nav.view = to;
    if let Some(host) = host {
        hosts::enter(s, &host);
    }
    if let Some(bot) = own {
        s.send(Ask::BotItems(bot).into());
    }
    // What was pressed goes, and the keyboard is on the page and not in the first field over it.
    let back = if over { sheet::BACK } else { "settings.back" };
    tx.focus_when_shown(back, tx.by_keys());
}

/// One step back: to Add, or to the list, where it was left.
fn back(s: &mut App, tx: &mut Tx) {
    if matches!(s.screens.connections.nav.view, View::Google(_) | View::Custom(_)) {
        stop(s);
    }
    let me = mine(s);
    me.form = Form::default();
    me.typed.wipe();
    let to_add = std::mem::take(&mut me.nav.from_add);
    let from = if to_add {
        me.nav.view = View::Add;
        me.nav.from_adding.clone()
    } else {
        me.nav.view = View::List;
        me.nav.from_list.clone()
    };
    if !from.is_empty() {
        tx.scroll_into_view(from.clone());
        tx.focus_when_shown(from, tx.by_keys());
    }
}

/// The list again, with this row in sight.
fn to_list(me: &mut State, key: String) {
    let at = std::mem::take(&mut me.nav);
    me.nav.from_list = at.from_list;
    me.form = Form::default();
    me.find.clear();
    me.look_at = Some(key);
}

/// Escape: what is typed goes first, then the page, then the sheet.
fn escape(s: &mut App, tx: &mut Tx) {
    let me = mine(s);
    let typed = if me.nav.view == View::Add { &mut me.add_find } else { &mut me.find };
    let searching = matches!(me.nav.view, View::Add | View::List);
    if searching && !typed.text.is_empty() {
        typed.clear();
    } else if me.nav.view != View::List {
        back(s, tx);
    } else {
        close(s);
    }
}

// Acts

/// Saves a server with a change. The list shows it at once, and what it was again when it can't be.
fn change(s: &mut App, at: &Place, change: impl FnOnce(&mut Server)) {
    let me = mine(s);
    let Some(old) = me.server(at).cloned() else { return };
    let mut new = old.clone();
    change(&mut new);
    let set = Set::of(&new);
    me.put(new);
    let was = Some(Box::new(old));
    let going = Change { was, removing: false, wrong: None };
    me.changing.insert(at.clone(), going);
    s.send(Ask::Save(set, Then::Nothing).into());
}

fn test(s: &mut App, at: &Place) {
    let me = mine(s);
    let Some(server) = me.server(at) else { return };
    let updated = server.updated.clone();
    me.trials.insert(at.clone(), (updated, Trial::Testing));
    s.send(Ask::Test(at.clone()).into());
}

/// Which bots have it.
fn give(s: &mut App, at: &Place, bots: Option<Vec<BotId>>) {
    let refs = bots.map(|all| {
        let of = |id: &BotId| calls::BotRef {
            machine: id.machine.clone(),
            project: id.project.clone(),
        };
        all.iter().map(of).collect()
    });
    change(s, at, |server| server.bots = refs);
}

fn tailscale_on(s: &mut App) {
    begin(s, Doing::TailnetOn, Ask::TailnetOn);
}

impl Part for State {
    fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
        let wanted = wanted(s);
        let settings_open = s.screens.settings.open;
        let me = mine(s);
        let mut draw = false;
        if me.asked != wanted {
            let left = me.asked.iter().any(|what| !wanted.contains(what));
            let old = std::mem::replace(&mut me.asked, wanted.clone());
            if left {
                s.send(Ask::Leave.into());
            }
            for what in wanted.into_iter().filter(|w| left || !old.contains(w)) {
                s.send(Ask::Show(what).into());
            }
            // The page of Settings begins at its list each time it is opened.
            let (hosts, me) = (on_hosts(s), mine(s));
            if hosts != me.hosted.on {
                me.hosted.on = hosts;
                if !me.over {
                    me.start();
                }
            }
        }
        hosts::fill(s);
        let me = mine(s);
        if (me.over || me.hosted.on) && !me.whole {
            let since = *me.since.get_or_insert(now);
            if me.read() || now - since >= WHOLE {
                me.whole = true;
                draw = true;
            } else {
                tx.wake_after_key(WAKE, Duration::from_secs_f64(WHOLE - (now - since)));
            }
        }
        // A question about something on a page that is gone goes with it.
        if !me.over && !settings_open && me.dialog.take().is_some() {
            me.typed.wipe();
            draw = true;
        }
        if let Some(key) = me.look_at.take() {
            tx.scroll_into_view(key.clone());
            tx.focus_when_shown(key, false);
            draw = true;
        }
        if std::mem::take(&mut me.copy_prompt)
            && let Some(words) = dialogs::prompt(me) {
                tx.copy(words);
                me.copied = Some((outside::COPY_PROMPT.into(), crate::now()));
                draw = true;
            }
        draw
    }

    fn front(s: &mut App, on: bool, _: &mut Tx) {
        if on && (s.screens.connections.over || on_hosts(s)) {
            hosts::again(s);
        }
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        sheet::layer(s, cx)
    }

    fn takes(place: &part::Place) -> bool {
        matches!(place, part::Place::Connections)
    }

    fn go(s: &mut App, _: part::Place, _: &mut Tx) {
        show(s);
    }
}

// What the link says

/// A page whose thing is gone gives way to the list.
fn tidy(me: &mut State, cloud: bool) {
    // Its first sign-in made a bot's own server the team's: its form goes on with it.
    if let View::Custom(Some(at)) = &me.nav.view {
        let to = Place::team(&at.name);
        let moved = me.server(at).is_none() && at.bot.is_some();
        if let Some(server) = me.server(&to).filter(|_| moved).cloned() {
            me.form.moved(&server);
            me.nav.view = View::Custom(Some(to));
        }
    }
    let gone = match &me.nav.view {
        View::Server(at) | View::Custom(Some(at)) => {
            me.servers.last.is_some() && me.server(at).is_none()
        }
        View::Tailscale => me.tailscale().is_none_or(|t| t.status == TailnetIs::Off),
        View::App(id) => me.agents.last.is_some() && me.agent(id).is_none(),
        // fleetd's own app there has nothing to set up: once it is gone, its card connects it again.
        View::Host(host) if cloud => me.hosts.last.as_ref().is_some_and(|all| {
            all.iter().find(|a| a.host == *host).is_none_or(|a| a.state == link::calls::connections::HostIs::Setup)
        }),
        _ => false,
    };
    if gone {
        me.nav.view = View::List;
        me.nav.from_add = false;
        me.form = Form::default();
    }
    let team: BTreeSet<Place> = {
        let (team, own) = me.list();
        team.iter().chain(own).map(Server::place).collect()
    };
    if me.servers.last.is_some() {
        me.trials.retain(|at, _| team.contains(at));
    }
    dialogs::tidy(me);
}

pub(crate) fn heard(s: &mut App, heard: Heard) {
    let me = mine(s);
    match heard {
        Heard::Servers(got) => me.servers.heard(got),
        Heard::SignIns(got) => me.sign_ins.heard(got),
        Heard::Tailnet(got) => {
            let joins = got.as_ref().is_some_and(|t| t.status != TailnetIs::Off);
            if joins && matches!(me.doing.get(&Doing::TailnetOn), Some(None)) && me.nav.view == View::Add {
                to_list(me, items::key(&items::Thing::Tailscale));
            }
            if got.as_ref().is_some_and(|t| t.status == TailnetIs::Connected) {
                me.doing.remove(&Doing::TailnetOn);
            }
            me.tailnet = Some(got);
        }
        Heard::Hosts(got) => {
            if let Ok(now) = &got {
                me.hosted.heard_apps(me.hosts.last.as_deref().unwrap_or_default(), now);
            }
            me.hosts.heard(got);
        }
        Heard::GitHub(got) => me.github.heard(got),
        Heard::Agents(got) => me.agents.heard(got),
        Heard::Items(got) => me.items = got,
        Heard::BotItems(bot, got) => {
            let on = matches!(&me.nav.view, View::Custom(Some(at)) if at.bot.as_ref() == Some(&bot));
            if on {
                me.own_items = got;
            }
        }
        Heard::Saved(at, got) => saved(s, at, got),
        Heard::Removed(at, why) => removed(me, &at, why),
        Heard::Tested { place, updated, out } => tested(me, place, updated, out),
        Heard::Signing(got) => signing(me, got),
        Heard::Guide(got) => me.hosted.heard_guide(got),
        Heard::Repos(host, got) => me.hosted.repos.entry(host).or_default().heard(got),
        Heard::Rules(repo, got) => me.hosted.rules.entry(repo).or_default().heard(got),
        Heard::HostLeft(host, left) => {
            me.hosted.guiding |= hosts::on_page(me, &host);
            me.hosted.heard_left(host, left);
        }
        Heard::BotRepos(all) => me.hosted.bots = Some(all),
        Heard::Open(bot, repos) => {
            me.hosted.waiting.insert(bot, repos);
        }
        Heard::Did(act, why) => did(s, act, why),
        Heard::GitHubLeft(url) => me.hosted.left = Some(url),
        Heard::AccountLeft(revoked) => me.hosted.account_kept = !revoked,
        Heard::Agent(ask, got) => outside::heard(me, ask, got),
    }
    let cloud = settings::cloud(s);
    tidy(mine(s), cloud);
}

fn saved(s: &mut App, at: Place, got: Result<Box<Server>, Trouble>) {
    let me = mine(s);
    let new = me.server(&at).is_none();
    let going = me.changing.remove(&at);
    if let Ok(server) = &got {
        me.put((**server).clone());
    }
    if me.form.waits_for(&at) {
        return form::saved(s, got);
    }
    if dialogs::adds(me, &at) {
        return match got {
            Ok(server) => sign_in_new(s, &server),
            Err(why) => dialogs::not_added(me, &why),
        };
    }
    if let Some(Adding { id, here, .. }) = me.adding.take_if(|adding| adding.place == at) {
        // Gone on to something else, no page opens: the list says that it wants a sign-in.
        let here = here && matches!(me.nav.view, View::Add | View::List) && me.dialog.is_none();
        match got {
            Ok(server) if here => sign_in_new(s, &server),
            Ok(_) => {}
            Err(why) => {
                let name = model::NAMED.iter().find(|n| n.id == id).map_or(id, |n| n.label);
                me.add_wrong = Some(format!("{name} didn't connect. {}", settings::parts::said(&why)));
            }
        }
        return;
    }
    if let Err(why) = got {
        // As it was, unless somebody else's change came in between.
        let Some(mut going) = going else { return };
        if let Some(was) = going.was.take().filter(|_| !new) {
            me.put(*was);
        }
        going.wrong = Some(why);
        me.changing.insert(at, going);
    }
}

/// Its sign-in, over the list it is in now.
fn sign_in_new(s: &mut App, server: &Server) {
    to_list(mine(s), items::key(&items::Thing::Server(server.place())));
    dialogs::sign_in(s, server);
}

fn removed(me: &mut State, at: &Place, why: Option<Trouble>) {
    let its = |over: &Over| matches!(over, Over::Disconnect { place, .. } if place == at);
    match why {
        Some(why) => {
            me.changing.remove(at);
            dialogs::failed(me, its, settings::parts::said(&why));
        }
        None => {
            me.changing.remove(at);
            if let Some(all) = &mut me.servers.last {
                all.team.retain(|s| s.place() != *at);
                all.own.retain(|s| s.place() != *at);
            }
            dialogs::done(me, its);
        }
    }
}

fn tested(me: &mut State, at: Place, updated: String, out: Result<Tested, Trouble>) {
    me.form.tested(&at, &out);
    me.trials.insert(at, (updated, Trial::Said(out)));
}

fn signing(me: &mut State, got: Option<Signing>) {
    if let Some(Signing { of, step, .. }) = &got {
        if matches!(of, Of::Google(_)) && !matches!(step, Step::Key | Step::Saving) {
            // The workspace has the key.
            me.typed.key = TextEdit::new("").secure();
        }
        match (of, step) {
            (Of::Server(at), Step::Testing) => {
                if let Some(updated) = me.server(at).map(|s| s.updated.clone()) {
                    me.trials.insert(at.clone(), (updated, Trial::Testing));
                }
            }
            (Of::Google(which), Step::Done) => {
                if matches!(&me.nav.view, View::Google(open) if open == which) {
                    let name = of.name().to_owned();
                    to_list(me, items::key(&items::Thing::Server(Place::team(&name))));
                }
                me.signing = None;
                return;
            }
            (Of::Server(at), Step::Done) => {
                dialogs::signed_in(me, at);
                me.signing = None;
                return;
            }
            (_, Step::Client { known: Some(known), .. }) if me.typed.client.text.is_empty() => {
                me.typed.client = TextEdit::new(&known.id);
            }
            _ => {}
        }
    }
    me.signing = got;
}

fn did(s: &mut App, act: Doing, why: Option<Trouble>) {
    let me = mine(s);
    match why {
        Some(why) => {
            dialogs::act_failed(me, &act, &why);
            if act == Doing::TailnetOn && matches!(me.nav.view, View::Add | View::List) {
                me.add_wrong = Some(settings::parts::said(&why));
            }
            me.doing.insert(act, Some(why));
        }
        None => {
            me.doing.remove(&act);
            dialogs::act_done(s, &act);
            hosts::did(mine(s), &act);
        }
    }
}

/// Apps and servers have no page of Settings: `Place::Connections` opens their sheet.
pub fn page(_: &App, _: &mut Cx<App>) -> Leaf {
    super::settings::parts::leaf()
}
