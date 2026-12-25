//! Providers, the default models and those one may pick: a page of Settings, with a page of its own for each provider,
//! endpoint and endpoint's model. What a person types that nobody may see again is in `connect.rs`.

mod available;
mod connect;
mod defaults;
mod endpoint_form;
mod endpoints;
mod marks;
mod presets;
mod providers;
mod row;
mod setups;
#[cfg(test)]
mod tests;
pub(crate) mod words;

use link::calls::models::keys::{Ask as Typed, Step};
use link::calls::models::{
    Accounts, Act, Ask, Available, Catalog, Chip, Company, Done, Edit, Endpoint, EndpointModel,
    Endpoints, Entry, Heard, Members, Part as Which, Pick, Picks, Preset, Preview, Read, Setups,
    Status, Tailnet, Test, Usage, Whose,
};
use link::model::{BotId, Trouble};
use rune::{Cx, El, TextEdit, Tx};

use super::Part;
use super::settings::parts::{self, Kept, Leaf, leaf};
use super::settings::{self, Page};
use crate::State as App;
pub use defaults::LEAD_NOTE;
use words::Now;

pub use providers::{Choose, companies};

/// Where a person is on the page: its list, or something opened from it.
#[derive(Clone, Debug, PartialEq)]
enum At {
    Company(Company),
    /// The models of one, where they aren't on its own page.
    Offers(Company),
    Endpoint(String),
    EndpointModel(String, String),
    /// A model its endpoint doesn't list.
    AddModel(String, String),
    NewEndpoint,
    Edit(String),
}

#[derive(Default)]
struct Reads {
    /// By `Company as usize`, as is `status`.
    accounts: [Kept<Box<Accounts>>; 4],
    status: [Kept<Status>; 4],
    usage: Kept<Usage>,
    available: Kept<Available>,
    /// The workspace's, and those of the bots looked at.
    picks: Vec<(Option<BotId>, Kept<Box<Picks>>)>,
    setups: Kept<Setups>,
    /// What the setup asked about would change.
    preview: Option<(Option<String>, Kept<Box<Preview>>)>,
    catalog: Kept<Catalog>,
    presets: Kept<Vec<Preset>>,
    endpoints: Kept<Endpoints>,
    /// Each endpoint's whole list.
    lists: Vec<(String, Kept<Vec<EndpointModel>>)>,
    /// None where the workspace has no Tailscale of its own.
    tailnet: Option<Tailnet>,
}

#[derive(Default)]
pub struct State {
    /// What the link keeps fresh for us.
    showing: Vec<Read>,
    /// The page of Settings that was on show at the last frame.
    page: Option<Page>,
    /// What is open over the list, the last on top.
    at: Vec<At>,
    read: Reads,
    /// On their way, the newest last: shown as if done.
    doing: Vec<Act>,
    /// What didn't work, until it is tried again.
    failed: Vec<(Act, Trouble)>,
    connect: connect::State,
    endpoints: endpoints::State,
    available: available::State,
    presets: presets::State,
    setups: setups::State,
    menu: defaults::Open,
    /// Something to take away, asked about first.
    asking: Option<Act>,
    /// The keyboard goes there once it is drawn.
    focus: Option<String>,
    /// A page a call gave, for the browser.
    opens: Option<String>,
    /// The companies are on show outside Settings.
    standing: bool,
    /// Goes up when what they are connected with may have changed.
    changed: u64,
}

/// Settings opens its Models page anew, from its list or its search: on the page itself, not on what was open over it.
pub fn shown(s: &mut App) {
    close_forms(s);
    s.screens.models.at.clear();
}

/// The companies come on show in a place of their own, or go from it. What was typed there and not saved goes too.
pub fn stand(s: &mut App, on: bool) {
    if s.screens.models.standing != on {
        s.screens.models.standing = on;
        if !on {
            close_forms(s);
        }
    }
}

/// Another number each time a key was saved, tested or removed, or a sign-in ended or was removed: the workspace itself
/// says nothing then.
pub fn changed(s: &App) -> u64 {
    s.screens.models.changed
}

fn has(s: &App, feature: &str) -> bool {
    s.features.iter().any(|f| f == feature)
}

/// Whether the workspace has endpoints of its own, and with them a page for each provider.
fn endpointed(s: &App) -> bool {
    has(s, "ai_connections")
}

/// What the search of Settings may name: only what its page shows.
pub fn with_setups(s: &App) -> bool {
    has(s, "ai_setups")
}

pub fn with_presets(s: &App) -> bool {
    has(s, "ai_chips")
}

/// The switches stand on a page of their own provider once there are endpoints.
pub fn with_own_list(s: &App) -> bool {
    !endpointed(s)
}

pub fn with_plans(s: &App) -> bool {
    Company::ALL.iter().any(|c| {
        s.screens
            .models
            .accounts(*c)
            .is_some_and(|a| a.me.is_some())
    })
}

fn admin(s: &App) -> bool {
    settings::about(s).admin
}

fn now(cx: &Cx<App>) -> Now {
    Now {
        ms: crate::now(),
        h24: cx.uses_24_hour_time(),
    }
}

impl State {
    fn accounts(&self, c: Company) -> Option<&Accounts> {
        self.read.accounts[c as usize].last.as_deref()
    }
    fn status(&self, c: Company) -> Option<&Status> {
        self.read.status[c as usize].last.as_ref()
    }
    fn picks(&self, bot: Option<&BotId>) -> Option<&Kept<Box<Picks>>> {
        let mut all = self.read.picks.iter();
        all.find(|(of, _)| of.as_ref() == bot)
            .map(|(_, picks)| picks)
    }
    fn endpoint(&self, id: &str) -> Option<&Endpoint> {
        self.read
            .endpoints
            .last
            .as_ref()?
            .all
            .iter()
            .find(|e| e.id == id)
    }
    fn list(&self, endpoint: &str) -> Option<&Kept<Vec<EndpointModel>>> {
        self.read
            .lists
            .iter()
            .find(|(id, _)| id == endpoint)
            .map(|(_, list)| list)
    }
    /// A company's models, on and off.
    fn offers(&self, c: Company) -> Option<&link::calls::models::Offers> {
        let all = &self.read.available.last.as_ref()?.companies;
        all.iter().find(|o| o.company == c.id())
    }

    /// Whether that is on its way.
    fn busy(&self, act: &Act) -> bool {
        self.doing.contains(act)
    }
    /// The newest on its way that says something of what `of` asks for.
    fn meant<T>(&self, of: impl Fn(&Act) -> Option<T>) -> Option<T> {
        self.doing.iter().rev().find_map(of)
    }
    /// Why the last try of something like it didn't work.
    fn wrong(&self, like: impl Fn(&Act) -> bool) -> Option<&Trouble> {
        self.failed
            .iter()
            .rev()
            .find(|(act, _)| like(act))
            .map(|(_, why)| why)
    }

    /// Whether members' work may run on the workspace's keys.
    fn members(&self, read: &Members) -> bool {
        let meant = |a: &Act| {
            if let Act::Members(on) = a {
                Some(*on)
            } else {
                None
            }
        };
        self.meant(meant).unwrap_or(read.use_key)
    }
    /// What is chosen, as far as the person knows; `None`: the workspace's.
    fn picked(&self, bot: Option<&BotId>, part: Which) -> Option<Pick> {
        let meant = |a: &Act| match a {
            Act::Pick(of, at, pick) if of.as_ref() == bot && *at == part => Some(pick.clone()),
            _ => None,
        };
        self.meant(meant).unwrap_or_else(|| {
            let picks = self.picks(bot)?.last.as_ref()?;
            match (bot, part, &picks.bot) {
                (Some(_), Which::Leads, own) => own.as_ref()?.leads.clone(),
                (Some(_), Which::Agents, own) => own.as_ref()?.agents.clone(),
                (None, Which::Leads, _) => Some(picks.leads.clone()),
                (None, Which::Agents, _) => Some(picks.agents.clone()),
            }
        })
    }
    fn offered(&self, m: &Entry) -> bool {
        let meant = |a: &Act| match a {
            Act::Model { id, fast, on } if *id == m.id && *fast == m.fast => Some(*on),
            _ => None,
        };
        self.meant(meant).unwrap_or(m.on)
    }
    /// An endpoint's model as the person last left it.
    fn model_now(&self, endpoint: &str, m: &EndpointModel) -> EndpointModel {
        let mut now = m.clone();
        for act in &self.doing {
            let Act::EndpointModel(at, id, edit) = act else {
                continue;
            };
            if at != endpoint || *id != m.id {
                continue;
            }
            match edit {
                Edit::On(on) => now.on = *on,
                Edit::Context(n) => (now.context, now.on) = (Some(*n), true),
                Edit::Levels(Some(levels)) => (now.levels, now.set) = (levels.clone(), true),
                Edit::Levels(None) => {
                    now.levels = m.said.clone().unwrap_or_else(endpoints::usual);
                    now.set = false;
                }
            }
        }
        now
    }

    /// The last thing a test said, until all is read again.
    fn tested(&mut self, c: Company, whose: Whose, test: Test) {
        let at = c as usize;
        let accounts = self.read.accounts[at].last.as_mut();
        let slot = match whose {
            Whose::Mine => accounts
                .and_then(|a| a.me.as_mut()?.plan.as_mut())
                .map(|p| &mut p.test),
            Whose::Workspace if c == Company::Claude => {
                accounts.and_then(|a| a.key.as_mut()).map(|k| &mut k.test)
            }
            Whose::Workspace => {
                let status = self.read.status[at].last.as_mut();
                status.and_then(|s| s.key.as_mut()).map(|k| &mut k.test)
            }
        };
        if let Some(slot) = slot {
            *slot = Some(test);
        }
    }

    /// Whether what a question is about is still there.
    fn there(&self, act: &Act) -> bool {
        match act {
            Act::RemoveKey(Company::Claude) => self
                .accounts(Company::Claude)
                .is_some_and(|a| a.key.is_some()),
            Act::RemoveKey(c) => self.status(*c).is_some_and(|s| s.key.is_some()),
            Act::RemoveAccount(c, slot) => {
                let me = self.accounts(*c).and_then(|a| a.me.as_ref());
                me.is_some_and(|me| match (&me.accounts, slot) {
                    (Some(all), Some(slot)) => all.iter().any(|a| a.of.slot() == slot),
                    _ => me.plan.is_some(),
                })
            }
            Act::RemoveModel(id) => {
                let all = self.read.available.last.iter().flat_map(|a| &a.companies);
                all.flat_map(|c| &c.models).any(|m| m.id == *id)
            }
            Act::RemoveEndpoint(id) => self.endpoint(id).is_some(),
            _ => true,
        }
    }
}

/// Whether two are about the same thing, so the later one's outcome is the one that counts.
fn alike(a: &Act, b: &Act) -> bool {
    match (a, b) {
        (Act::Members(_), Act::Members(_)) => true,
        (Act::Test(a, _), Act::Test(b, _)) => a == b,
        (Act::Pick(a, x, _), Act::Pick(b, y, _)) => (a, x) == (b, y),
        (Act::Model { id: a, fast: x, .. }, Act::Model { id: b, fast: y, .. }) => (a, x) == (b, y),
        (Act::AddModel(a, _), Act::AddModel(b, _)) => a == b,
        (Act::EndpointModel(a, x, _), Act::EndpointModel(b, y, _)) => (a, x) == (b, y),
        (Act::Setup(..), Act::Setup(..)) | (Act::Endpoint(_), Act::Endpoint(_)) => true,
        (
            Act::AddPreset(_) | Act::RenamePreset(..) | Act::DeletePreset(_),
            Act::AddPreset(_) | Act::RenamePreset(..) | Act::DeletePreset(_),
        ) => true,
        (a, b) => a == b,
    }
}

/// Forgets why it didn't work before, and counts it as on its way.
fn begin(s: &mut App, act: &Act) {
    let mine = &mut s.screens.models;
    mine.failed.retain(|(old, _)| !alike(old, act));
    mine.doing.push(act.clone());
}

fn act(s: &mut App, act: Act) {
    if parts::live(s) {
        begin(s, &act);
        s.send(Ask::Do(act).into());
    }
}

/// What holds something typed: `act` is how it will come back.
fn typed(s: &mut App, act: &Act, ask: Typed) {
    if parts::live(s) {
        begin(s, act);
        s.send(Ask::Typed(ask).into());
    }
}

/// Asks first.
fn ask(s: &mut App, act: Act) {
    let mine = &mut s.screens.models;
    mine.failed.retain(|(old, _)| *old != act);
    mine.asking = Some(act);
}

/// Everything on show, read anew.
fn again(s: &mut App) {
    let showing = s.screens.models.showing.clone();
    s.send(Ask::Show(Vec::new()).into());
    s.send(Ask::Show(showing).into());
}

/// The machines that keep a secret.
fn boxes(s: &App) -> Vec<(String, String)> {
    link::calls::approvals::words::boxes(&s.machines)
}

/// Opens something from the list, or from what is open.
fn open(s: &mut App, at: At) {
    close_forms(s);
    if matches!(at, At::Endpoint(_)) && s.screens.models.at.is_empty() {
        s.screens.models.endpoints.sought = TextEdit::new("");
    }
    s.screens.models.focus = Some(endpoints::first(s, &at).unwrap_or("settings.back").into());
    s.screens.models.at.push(at);
}

fn back(s: &mut App) {
    close_forms(s);
    s.screens.models.at.pop();
}

/// What was typed and not sent goes with the page it stood on.
fn close_forms(s: &mut App) {
    connect::close(s);
    let mine = &mut s.screens.models;
    mine.endpoints.leave();
    mine.available = available::State::default();
    mine.presets = presets::State::default();
    mine.menu = defaults::Open::default();
    mine.asking = None;
    mine.failed.clear();
}

/// The page of Settings on show.
fn on_page(s: &App) -> Option<Page> {
    let sheet = &s.screens.settings;
    sheet.open.then_some(sheet.page)
}

/// The models a message can pick and the person's presets, once both have been read or refused.
pub fn offered(s: &App) -> Option<(&[Chip], &[Preset])> {
    let read = &s.screens.models.read;
    let there = |last: bool, trouble: bool| last || trouble;
    let ready = there(read.catalog.last.is_some(), read.catalog.trouble.is_some())
        && there(read.presets.last.is_some(), read.presets.trouble.is_some());
    let all = read.catalog.last.as_ref().map_or(&[][..], |c| &c.models);
    ready.then_some((all, read.presets.last.as_deref().unwrap_or_default()))
}

/// What the pages on show need from the workspace.
fn wanted(s: &App) -> Vec<Read> {
    let accounts = || Company::ALL.map(Read::Accounts);
    let statuses = || [Company::Google, Company::Xai, Company::Openai].map(Read::Status);
    let mine = &s.screens.models;
    let mut out = Vec::new();
    let page = on_page(s);
    if mine.standing && page != Some(Page::Models) {
        out.extend(accounts());
        out.extend(statuses());
        out.push(Read::Available);
        out.extend(connect::key_open(s).then_some(Read::Tailnet));
    }
    if crate::screens::chat::slash::wanted(s) && page != Some(Page::Models) {
        out.extend([Read::Catalog, Read::Presets]);
    }
    let Some(page) = page else { return out };
    match page {
        Page::Account if mine.standing => {}
        Page::Account => out.extend(accounts()),
        Page::Bot => {
            if let Some(bot) = settings::bot_id(s) {
                out.extend([Read::Picks(Some(bot)), Read::Available]);
                out.extend(endpointed(s).then_some(Read::Endpoints));
            }
        }
        Page::Models => {
            out.extend(accounts());
            out.extend(statuses());
            out.extend([Read::Available, Read::Picks(None)]);
            if has(s, "ai_setups") {
                out.push(Read::Setups);
            }
            if has(s, "ai_chips") {
                out.extend([Read::Catalog, Read::Presets]);
            }
            if endpointed(s) {
                out.push(Read::Endpoints);
            }
            // Paused accounts show on Claude's row, to those who can lift a pause.
            if admin(s) {
                out.push(Read::Usage);
            }
            if let Some(At::Endpoint(id) | At::EndpointModel(id, _) | At::AddModel(id, _)) =
                mine.at.last()
            {
                out.push(Read::EndpointModels(id.clone()));
            }
            if connect::key_open(s) || matches!(mine.at.last(), Some(At::NewEndpoint | At::Edit(_)))
            {
                out.push(Read::Tailnet);
            }
            if let Some(setup) = mine.setups.asked() {
                out.push(Read::Preview(setup));
            }
        }
        _ => {}
    }
    out
}

impl Part for State {
    fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
        let page = on_page(s);
        let mut again = false;
        if page != s.screens.models.page {
            close_forms(s);
            let mine = &mut s.screens.models;
            mine.page = page;
            mine.at.clear();
            mine.setups = setups::State::default();
            again = true;
        }
        let wants = wanted(s);
        if wants != s.screens.models.showing {
            s.screens.models.showing.clone_from(&wants);
            s.send(Ask::Show(wants).into());
        }
        if page.is_none() && !s.screens.models.standing {
            return again;
        }
        // What was taken away meanwhile, here or on another device, has no page and no question left.
        let mine = &mut s.screens.models;
        if mine.asking.as_ref().is_some_and(|act| !mine.there(act)) {
            mine.asking = None;
            again = true;
        }
        if mine.read.endpoints.last.is_some() {
            let gone = |at: &At| match at {
                At::Endpoint(id)
                | At::EndpointModel(id, _)
                | At::AddModel(id, _)
                | At::Edit(id) => mine.endpoint(id).is_none(),
                _ => false,
            };
            if let Some(first) = mine.at.iter().position(gone) {
                mine.at.truncate(first);
                again = true;
            }
        }
        if let Some(key) = mine.focus.take() {
            tx.focus_when_shown(key, tx.focus_visible());
        }
        if let Some(page) = mine.opens.take() {
            connect::browse(&page, tx);
        }
        connect::tick(s, now, tx) || again
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        if on_page(s).is_none() && !s.screens.models.standing {
            return None;
        }
        if let Some(act) = &s.screens.models.asking {
            return providers::question(s, cx, act).or_else(|| available::question(s, cx, act));
        }
        setups::dialog(s, cx).or_else(|| defaults::menu(s, cx))
    }
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let mine = &mut s.screens.models;
    let read = &mut mine.read;
    match heard {
        Heard::Accounts(c, got) => read.accounts[c as usize].heard(got),
        Heard::Status(c, got) => read.status[c as usize].heard(got),
        Heard::Usage(got) => read.usage.heard(got),
        Heard::Available(got) => read.available.heard(got),
        Heard::Picks(bot, got) => slot(&mut read.picks, bot).heard(got),
        Heard::Setups(got) => read.setups.heard(got),
        Heard::Preview(setup, got) => {
            if read.preview.as_ref().is_none_or(|(of, _)| *of != setup) {
                read.preview = Some((setup, Kept::default()));
            }
            if let Some((_, kept)) = &mut read.preview {
                kept.heard(got);
            }
        }
        Heard::Catalog(got) => read.catalog.heard(got),
        Heard::Presets(got) => read.presets.heard(got),
        Heard::Endpoints(got) => read.endpoints.heard(got),
        Heard::EndpointModels(id, got) => slot(&mut read.lists, id).heard(got),
        Heard::Endpoint(one) => endpoints::heard(mine, *one),
        Heard::Tailnet(got) => read.tailnet = got,
        Heard::Did(act, got) => did(s, act, got),
        Heard::SignIn(c, step) => signs_in(s, c, step),
    }
}

fn slot<K: PartialEq, T>(all: &mut Vec<(K, Kept<T>)>, key: K) -> &mut Kept<T> {
    let at = all.iter().position(|(k, _)| *k == key).unwrap_or_else(|| {
        all.push((key, Kept::default()));
        all.len() - 1
    });
    &mut all[at].1
}

fn signs_in(s: &mut App, c: Company, step: Step) {
    if connect::step(s, c, step) {
        s.screens.models.changed += 1;
        if c == Company::Claude {
            act(s, Act::Test(c, Whose::Mine));
        }
    }
}

/// How something asked for ended.
fn did(s: &mut App, done: Act, got: Result<Done, Trouble>) {
    let mine = &mut s.screens.models;
    if let Some(at) = mine.doing.iter().position(|a| *a == done) {
        mine.doing.remove(at);
    }
    let got = match got {
        Ok(got) => got,
        Err(why) => {
            endpoints::failed(s, &done, &why);
            setups::failed(s, &done);
            s.screens.models.failed.push((done, why));
            return;
        }
    };
    if mine.asking.as_ref() == Some(&done) {
        mine.asking = None;
    }
    if matches!(
        done,
        Act::Key(_) | Act::Token | Act::Test(..) | Act::RemoveKey(_) | Act::RemoveAccount(..)
    ) {
        mine.changed += 1;
    }
    match (&done, got) {
        (Act::Test(c, whose), Done::Tested(test)) => mine.tested(*c, *whose, test),
        (Act::Key(c), _) => {
            connect::saved(s, *c);
            act(s, Act::Test(*c, Whose::Workspace));
        }
        (Act::Token, _) => {
            connect::saved(s, Company::Claude);
            act(s, Act::Test(Company::Claude, Whose::Mine));
        }
        (Act::Tailnet, _) => {
            let page = mine.read.tailnet.as_ref().and_then(|t| t.login.clone());
            mine.opens = page;
        }
        // Another company's page may be open by now, with an ID typed in it.
        (Act::AddModel(c, id), got) => {
            if matches!(mine.at.last(), Some(At::Company(on) | At::Offers(on)) if on == c) {
                mine.available.added(id, got);
            }
        }
        (Act::AddPreset(_) | Act::RenamePreset(..), _) => mine.presets = presets::State::default(),
        (Act::Setup(..), _) => mine.setups = setups::State::default(),
        (
            Act::Endpoint(_)
            | Act::AddEndpointModel(..)
            | Act::TestEndpoint(_)
            | Act::RemoveEndpointModel(..),
            got,
        ) => {
            endpoints::done(s, &done, got);
        }
        _ => {}
    }
}

/// AI & models, or what is open from it.
pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    match s.screens.models.at.last() {
        Some(At::Company(c)) => providers::page(s, cx, *c),
        Some(At::Offers(c)) => available::page(s, cx, *c),
        Some(_) => endpoints::page(s, cx),
        None => list(s, cx),
    }
}

fn list(s: &App, cx: &mut Cx<App>) -> Leaf {
    if setups::waits(s) {
        return leaf().child(parts::plain_card(cx).child(parts::loading(cx)));
    }
    let mut out = leaf()
        .children(setups::card(s, cx))
        .child(providers::card(s, cx));
    if has(s, "ai_chips") {
        out = out.child(presets::card(s, cx));
    }
    out = out.child(defaults::card(s, cx));
    if !endpointed(s) {
        out = out.child(available::card(s, cx));
    }
    out
}

/// What is open from the list goes back to what is under it.
fn sub(s: &App, leaf: Leaf, from: impl Into<String>) -> Leaf {
    let at = &s.screens.models.at;
    let under = at.len().checked_sub(2).and_then(|i| at.get(i));
    let to = match under {
        Some(At::Company(c) | At::Offers(c)) => words::company(*c).into(),
        Some(At::Endpoint(id) | At::Edit(id) | At::EndpointModel(id, _) | At::AddModel(id, _)) => {
            let name = s.screens.models.endpoint(id).map(|e| e.name.clone());
            name.unwrap_or_else(|| "AI & models".into())
        }
        _ => "AI & models".into(),
    };
    leaf.back(to, from, |s, _| back(s))
}

/// The model rows of a bot's own page.
pub fn of_bot(s: &App, cx: &mut Cx<App>, bot: &BotId) -> Vec<El> {
    defaults::of_bot(s, cx, bot)
}

/// "AI plans" on the person's Account page: a card of its own, or nothing.
pub fn account_plans(s: &App, cx: &mut Cx<App>) -> Option<El> {
    providers::plans(s, cx)
}
