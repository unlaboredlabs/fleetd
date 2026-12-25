//! Get started: what a workspace needs before its first bot says something useful about the person's own code. A repo,
//! a model, and Start; each asked only while it is missing. It opens by itself in a workspace without a bot, and goes
//! to the chat once nothing is left.

mod model;
mod view;

use link::calls::connections::{Account, Act, Ask as Connect, What};
use link::calls::projects;
use link::calls::start::{Ask, Company, Facts, Heard, Kept};
use link::model::{Conn, Trouble};
use rune::{TextEdit, Tx};

use self::model::{Computer, Model, Repo, Run};
use super::connections;
use super::models;
use super::newbot::{self, Going};
use super::palette::Group;
use super::settings::{self, Page};
use super::{Offer, Part, Screen};
use crate::State as App;

pub use view::view;

/// The name of a bot with no repo to take one from.
const NO_REPO: &str = "first-bot";

#[derive(Default)]
pub struct State {
    /// What this app keeps per workspace, once it was read.
    kept: Option<Box<Kept>>,
    facts: Facts,
    repos: Option<Repos>,
    /// The cloud was asked for them.
    asking: bool,
    query: TextEdit,
    /// fleetd merges the bot's pull requests.
    merges: bool,
    /// Bought for a business.
    business: bool,
    line: Option<Result<String, String>>,
    line_wanted: bool,
    here: Here,
    pay: Pay,
    /// Why Start didn't go.
    trouble: Option<String>,
    /// When Start was pressed: how the bot is doing is this page's to say then.
    pressed: Option<i64>,
    /// Opened here, not left over from the workspace before.
    opened: bool,
    /// Opened to look at it: it stays when nothing is left.
    again: bool,
    /// Since when it is on show.
    since: i64,
    /// It opens by itself only once.
    led: bool,
    asked: bool,
    /// The join line that was copied.
    copied: Option<String>,
    settings: bool,
    trip: Trip,
    /// Why the last trip to GitHub came to nothing.
    trip_wrong: Option<String>,
    /// fleetd's GitHub app is on an account of the workspace.
    installed: bool,
    /// Which of the companies' keys and sign-ins this page's own facts were read after.
    models: u64,
}

/// In the browser, at GitHub.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Trip {
    #[default]
    No,
    /// The person's own account signs in; `on` to the app's page after it, whatever it is on already.
    Account { on: bool },
    /// The app's page, where its repositories are chosen; `signed`: it is the second try, after a sign-in.
    Repos { signed: bool },
}

/// To pick from.
#[derive(Clone, Debug, Default, PartialEq)]
struct Repos {
    all: Vec<Repo>,
    /// fleetd's GitHub app isn't on any account yet.
    no_app: bool,
    /// Only the newest are listed.
    cut: bool,
    /// Self-hosted: no machine is signed in to GitHub.
    no_github: bool,
    problem: Option<String>,
}

/// This computer, joining.
#[derive(Clone, Debug, Default, PartialEq)]
enum Here {
    #[default]
    Todo,
    Opening,
    /// A terminal is at it.
    Opened,
    Failed(String),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Pay {
    #[default]
    No,
    Opening,
    /// In the browser.
    Waiting,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Repo,
    Model,
    Start,
}

const STEPS: [Step; 3] = [Step::Repo, Step::Model, Step::Start];

#[derive(Clone, Debug, PartialEq)]
enum RepoIs {
    /// Nothing to pick from before GitHub is connected.
    GitHub,
    Pick,
    /// None: it works in a folder of its own.
    Picked(Option<String>),
}

#[derive(Clone, Debug, PartialEq)]
enum StartIs {
    Todo(Option<String>),
    /// The payment's page.
    Pay(Pay),
    /// On its way, and since when.
    Adding(String, i64),
    /// The workspace has a bot.
    Made,
}

/// The three steps, for whoever sets the workspace up.
#[derive(Clone, Debug, PartialEq)]
struct Owner {
    cloud: bool,
    repo: RepoIs,
    model: Model,
    run: Run,
    start: StartIs,
}

impl Owner {
    fn done(&self, step: Step) -> bool {
        match step {
            Step::Repo => matches!(self.repo, RepoIs::Picked(_)),
            Step::Model => self.model.done(),
            Step::Start => self.start == StartIs::Made,
        }
    }

    /// The first that is neither done nor put off.
    fn open(&self) -> Step {
        let passed = |s: &Step| self.done(*s) || (*s == Step::Model && self.model.later.is_some());
        STEPS.into_iter().find(|s| !passed(s)).unwrap_or(Step::Start)
    }

    fn left(&self) -> usize {
        STEPS.into_iter().filter(|s| !self.done(*s)).count()
    }

    fn picked(&self) -> Option<&str> {
        match &self.repo {
            RepoIs::Picked(repo) => repo.as_deref(),
            _ => None,
        }
    }
}

enum Shown {
    /// Not enough was heard to say which step is next.
    Unsure,
    Owner(Box<Owner>),
    /// The workspace's bots, for someone who joined it, and once it runs.
    Team,
}

fn shown(s: &App) -> Shown {
    let mine = &s.screens.start;
    let (cloud, admin) = (settings::cloud(s), settings::admin(s));
    let about = !settings::about(s).version.is_empty();
    let Some(kept) = mine.kept.as_deref().filter(|_| about && s.known) else {
        return Shown::Unsure;
    };
    let facts = &mine.facts;
    if !model::told(cloud, admin, kept, facts) {
        return Shown::Unsure;
    }
    let run = model::run(cloud, kept, facts);
    let model = model::model(cloud, kept, facts, &run);
    if !admin || (!s.bots.is_empty() && run.ready() && model.ready()) {
        return Shown::Team;
    }
    let repo = match (&kept.repo, s.bots.is_empty(), &mine.repos) {
        (Some(repo), ..) => RepoIs::Picked(Some(repo.clone()).filter(|r| !r.is_empty())),
        (None, false, _) => RepoIs::Picked(made_of(facts)),
        (None, true, Some(repos)) if repos.no_app => RepoIs::GitHub,
        (None, true, _) => RepoIs::Pick,
    };
    let start = match (newbot::going(s), mine.pressed) {
        _ if !s.bots.is_empty() => StartIs::Made,
        (Going::Creating(what), since) => StartIs::Adding(what, since.unwrap_or(mine.since)),
        (Going::Failed(why), Some(_)) => StartIs::Todo(Some(why)),
        _ if mine.pay != Pay::No && !run.ready() => StartIs::Pay(mine.pay),
        _ => StartIs::Todo(mine.trouble.clone()),
    };
    Shown::Owner(Box::new(Owner {
        cloud,
        repo,
        model,
        run,
        start,
    }))
}

/// The repo of a bot made before this page: `fleetd init` makes one.
fn made_of(facts: &Facts) -> Option<String> {
    let bots = facts.fleet.iter().flat_map(|f| &f.bots).filter(|b| b.archived.is_none());
    let first = bots.min_by_key(|b| b.title.to_lowercase())?;
    first.repos.first().map(|r| r.name.clone())
}

impl Part for State {
    fn shown(s: &mut App) {
        if !s.screens.start.opened {
            // Another workspace came on show under it: that one says itself whether it needs this.
            return s.turn(Screen::Chat);
        }
        s.screens.start.since = crate::now();
        s.screens.start.models = models::changed(s);
        s.send(Ask::Show { cloud: settings::cloud(s) }.into());
        if !settings::cloud(s) {
            s.send(projects::Ask::Look.into());
        }
        found(s);
    }

    fn left(s: &mut App) {
        let mine = &mut s.screens.start;
        (mine.opened, mine.again, mine.settings) = (false, false, false);
        (mine.repos, mine.asking, mine.query) = (None, false, TextEdit::default());
        (mine.line, mine.line_wanted, mine.copied) = (None, false, None);
        (mine.here, mine.pay) = (Here::Todo, Pay::No);
        (mine.trouble, mine.pressed) = (None, None);
        (mine.trip, mine.trip_wrong) = (Trip::No, None);
        s.send(Ask::Leave.into());
        models::stand(s, false);
        if !settings::cloud(s) {
            newbot::looked(s);
        }
    }

    fn tick(s: &mut App, _: f64, _: &mut Tx) -> bool {
        match s.screen {
            Screen::Chat => lead(s),
            Screen::Start => go_on(s),
            _ => false,
        }
    }

    /// What was done in the browser meanwhile shows.
    fn front(s: &mut App, on: bool, _: &mut Tx) {
        if on && s.screen == Screen::Start {
            looked_again(s);
        }
    }

    fn offers(s: &App) -> Vec<Offer> {
        if !settings::admin(s) || s.screen == Screen::Start {
            return Vec::new();
        }
        vec![Offer {
            id: "start".into(),
            title: if s.bots.is_empty() { "Finish setting up" } else { "Setup guide" }.into(),
            detail: String::new(),
            group: Group::Actions,
            also: &["get started", "setup guide", "onboarding", "first bot"],
            run: std::rc::Rc::new(|s, _| open(s)),
        }]
    }
}

/// Opened by the person: from the palette, Settings, or the chat's empty place.
pub fn open(s: &mut App) {
    let again = !s.bots.is_empty();
    lead_to(s, again);
}

fn lead_to(s: &mut App, again: bool) {
    let mine = &mut s.screens.start;
    (mine.opened, mine.again, mine.led) = (true, again, true);
    s.turn(Screen::Start);
}

/// Whether the person may set the workspace up from here.
pub fn offered(s: &App) -> bool {
    settings::admin(s) && s.known && s.bots.is_empty()
}

fn keep(s: &mut App, change: impl FnOnce(&mut Kept)) {
    let mut kept = s.screens.start.kept.take().unwrap_or_default();
    change(&mut kept);
    s.send(Ask::Keep(kept.clone()).into());
    s.screens.start.kept = Some(kept);
}

/// Opens it by itself: in a workspace without a bot, and in a self-hosted one whose bot has no model.
fn lead(s: &mut App) -> bool {
    let mine = &s.screens.start;
    let live = matches!(s.conn, Conn::Live { .. });
    if mine.led || !live || !s.known || s.screens.settings.open || super::shown(s) != Screen::Chat {
        return false;
    }
    let (Some(kept), true) = (&mine.kept, settings::admin(s)) else {
        return false;
    };
    let cloud = settings::cloud(s);
    if s.bots.is_empty() {
        // Put off, it stays so; but a workspace of the person's own with no machine can't do anything else.
        let machine = s.machines.iter().any(|m| !m.agents_mac);
        if !kept.later || !(cloud || machine) {
            lead_to(s, false);
            return true;
        }
    } else if !cloud && !kept.opened && !kept.later && !mine.asked {
        s.screens.start.asked = true;
        s.send(Ask::First.into());
    }
    false
}

/// What the page does by itself while it is on show.
fn go_on(s: &mut App) -> bool {
    // A key saved or a sign-in ended in Settings: the workspace sends no word of either.
    let open = s.screens.settings.open;
    if std::mem::replace(&mut s.screens.start.settings, open) && !open {
        s.send(Ask::Again.into());
        // Which of them fleetd reaches is chosen from there too.
        s.screens.start.asking = false;
        if !settings::cloud(s) {
            s.send(projects::Ask::Look.into());
        }
    }
    let changed = models::changed(s);
    if std::mem::replace(&mut s.screens.start.models, changed) != changed {
        s.send(Ask::Again.into());
    }
    if go_there(s) {
        return true;
    }
    let owner = match shown(s) {
        Shown::Unsure => return false,
        Shown::Team => {
            models::stand(s, false);
            if !s.screens.start.again && settings::admin(s) {
                s.turn(Screen::Chat);
                return true;
            }
            return false;
        }
        Shown::Owner(owner) => owner,
    };
    models::stand(s, owner.open() == Step::Model);
    if owner.left() == 0 && !s.screens.start.again {
        s.turn(Screen::Chat);
        return true;
    }
    let own = matches!(&owner.run, Run::Own { computer: Computer::Line, .. });
    let line = own && owner.open() == Step::Start;
    if std::mem::replace(&mut s.screens.start.line_wanted, line) != line {
        s.send(Ask::Line(line).into());
    }
    let mine = &mut s.screens.start;
    let picking = matches!(owner.repo, RepoIs::Pick | RepoIs::GitHub);
    if owner.cloud && picking && !std::mem::replace(&mut mine.asking, true) {
        s.send(Ask::Repos.into());
    }
    // Paid for with Start pressed: it goes by itself.
    let starting = s.screens.start.kept.as_ref().is_some_and(|k| k.starting);
    let ready = matches!(owner.run, Run::Fleetd(_)) && owner.done(Step::Repo) && owner.done(Step::Model);
    if starting && ready && matches!(owner.start, StartIs::Todo(_)) {
        start(s);
        return true;
    }
    false
}

/// The person's own account on GitHub, while it is connected.
fn account(s: &App) -> Option<&Account> {
    connections::github(s)?.me.as_ref().filter(|me| me.lapsed != Some(true))
}

fn installed(s: &App) -> bool {
    let app = connections::github(s).and_then(|g| g.app.as_ref());
    app.is_some_and(|app| !app.installations.is_empty())
}

/// To GitHub in the browser: the person signs in, where they haven't, and chooses which repositories fleetd's app
/// reaches. `more`: some are chosen already.
pub fn to_github(s: &mut App, more: bool) {
    s.screens.start.trip_wrong = None;
    match account(s) {
        Some(_) => to_repos(s, false),
        None => sign_in(s, more),
    }
}

fn sign_in(s: &mut App, on: bool) {
    s.screens.start.trip = Trip::Account { on };
    connections::begin(s, Act::Account, Connect::Account);
}

fn to_repos(s: &mut App, signed: bool) {
    s.screens.start.trip = Trip::Repos { signed };
    connections::begin(s, Act::GitHubPage, Connect::GitHubPage);
}

fn not_to_github(s: &mut App) {
    if matches!(s.screens.start.trip, Trip::Account { .. }) {
        s.send(Connect::StopGitHub.into());
    }
    s.screens.start.trip = Trip::No;
}

/// The next leg of the trip to GitHub, once one is over; and the repositories, once there are any.
fn go_there(s: &mut App) -> bool {
    let on = installed(s);
    if std::mem::replace(&mut s.screens.start.installed, on) != on && on {
        repos_later(s);
    }
    let trip = s.screens.start.trip;
    let act = match trip {
        Trip::No => return false,
        Trip::Account { .. } => Act::Account,
        Trip::Repos { .. } => Act::GitHubPage,
    };
    let wrong = match connections::doing(s, &act) {
        Some(None) => return false,
        Some(Some(why)) => Some((why.code.clone(), self::why(why))),
        None => None,
    };
    match (trip, wrong) {
        (Trip::Account { on: more }, None) if more || (settings::admin(s) && !on) => to_repos(s, true),
        (Trip::Account { .. }, None) => {
            s.screens.start.trip = Trip::No;
            repos_later(s);
        }
        // It is open in the browser: the window in front again says that the person is back.
        (Trip::Repos { .. } | Trip::No, None) => return false,
        // What was read of the account is older than what the workspace knows.
        (Trip::Repos { signed: false }, Some((code, _))) if connections::sign_in_first(&code) => sign_in(s, true),
        (_, Some((code, says))) => {
            s.screens.start.trip = Trip::No;
            s.screens.start.trip_wrong = (code != "cancelled").then_some(says);
        }
    }
    true
}

/// Asks for them once more. Those on show stay until the answer is in.
fn repos_later(s: &mut App) {
    s.screens.start.asking = false;
}

/// New bot heard what the machines have.
pub(super) fn found(s: &mut App) {
    if s.screen != Screen::Start || settings::cloud(s) {
        return;
    }
    let now = s.shell.now.unwrap_or_else(crate::now);
    let said = newbot::answer(s).map(|answer| match answer {
        Ok(found) => {
            let here = newbot::computer(s).map(|m| &m.id);
            let name = |id: &str| {
                let machine = s.machines.iter().find(|m| m.id == id);
                machine.filter(|m| !m.agents_mac).map(|m| match here == Some(&m.id) {
                    true => "this machine".into(),
                    false => m.name.clone(),
                })
            };
            Repos {
                all: model::local(found, name, now),
                no_github: found.github.on.is_none(),
                ..Repos::default()
            }
        }
        Err(why) => Repos {
            problem: Some(settings::parts::said(why)),
            ..Repos::default()
        },
    });
    if said.is_some() {
        s.screens.start.repos = said;
    }
}

/// Start: the bot, or first the payment.
fn start(s: &mut App) {
    s.screens.start.trouble = None;
    let Shown::Owner(owner) = shown(s) else {
        return;
    };
    if let Run::Buy { picked, .. } = &owner.run {
        let (plan, business) = (picked.clone(), s.screens.start.business);
        s.screens.start.pay = Pay::Opening;
        keep(s, |k| k.starting = true);
        s.send(Ask::Buy { plan, business }.into());
        return;
    }
    keep(s, |k| k.starting = false);
    let machines = model::listed(&s.screens.start.facts);
    let computer = model::computer(&machines);
    let on = match &computer {
        Computer::Ready { id, .. } => Some(id.clone()),
        _ => None,
    };
    let runners = || s.screens.start.facts.fleet.iter().flat_map(|f| &f.machines);
    if matches!(owner.run, Run::Fleetd(_)) && !runners().any(|m| m.runner) {
        let why = "fleetd's computers aren't ready for this workspace yet. Try again in a minute.";
        s.screens.start.trouble = Some(why.into());
        return;
    }
    if owner.run == Run::Machine && on.is_none() {
        // Its call would wait for a machine that isn't there.
        let why = match computer {
            Computer::Offline(name) => format!("{name} is offline. Turn it on, or start fleetd on it."),
            Computer::Unusable { name, why } => format!("Agents can't run on {name} yet. {why}"),
            _ => "No machine is connected yet. Connect one in Settings › Workspace › Machines.".into(),
        };
        s.screens.start.trouble = Some(why);
        return;
    }
    let picked = owner.picked().map(Into::into);
    // A checkout that is there already is worked in; anything else is cloned.
    let repos = s.screens.start.repos.iter().flat_map(|r| &r.all);
    let folder = picked.as_ref().and_then(|p| repos.into_iter().find(|r| r.full() == *p)?.folder.clone());
    s.screens.start.pressed = Some(crate::now());
    let merges = picked.is_some() && s.screens.start.merges;
    let new = newbot::First {
        name: picked.is_none().then(|| NO_REPO.into()),
        repo: picked,
        folder,
        merges,
    };
    newbot::begin(s, new);
}

fn pick(s: &mut App, repo: Option<&str>) {
    let repo = repo.unwrap_or_default().to_string();
    keep(s, |k| k.repo = Some(repo));
    s.screens.start.query = TextEdit::default();
    s.screens.start.trouble = None;
}

/// Cancels a Start that waits for its payment: paid for, it waits for a press.
fn change_repo(s: &mut App) {
    keep(s, |k| (k.repo, k.starting) = (None, false));
    s.screens.start.pay = Pay::No;
}

fn use_model(s: &mut App, model: Option<Company>) {
    keep(s, |k| (k.model, k.change, k.after) = (model.or(k.model), false, false));
}

/// Cancels it too.
fn change_model(s: &mut App) {
    keep(s, |k| (k.change, k.after, k.starting) = (true, false, false));
    s.screens.start.pay = Pay::No;
}

fn after(s: &mut App, company: Company) {
    keep(s, |k| (k.model, k.change, k.after) = (Some(company), false, true));
}

fn own(s: &mut App, own: bool) {
    keep(s, |k| (k.own, k.starting) = (own, k.starting && !own));
    (s.screens.start.pay, s.screens.start.trouble) = (Pay::No, None);
}

fn skip(s: &mut App) {
    keep(s, |k| k.later = true);
    if settings::cloud(s) {
        s.send(Ask::Later.into());
    }
    s.turn(Screen::Chat);
}

/// The window is in front again: what was done in the browser meanwhile shows.
fn looked_again(s: &mut App) {
    let gone = connections::doing(s, &Act::GitHubPage).is_none();
    let back = gone && matches!(s.screens.start.trip, Trip::Repos { .. });
    if back {
        s.screens.start.trip = Trip::No;
        s.send(Connect::Show(What::GitHub).into());
    }
    if back || s.screens.start.repos.as_ref().is_some_and(|r| r.no_app) {
        repos_later(s);
    }
}

fn repos_again(s: &mut App) {
    (s.screens.start.repos, s.screens.start.asking) = (None, false);
    if !settings::cloud(s) {
        s.send(projects::Ask::Look.into());
    }
}

/// This computer joins the workspace.
fn here(s: &mut App) {
    s.screens.start.here = Here::Opening;
    s.send(Ask::Here.into());
}

fn to_settings(s: &mut App, page: Page) {
    settings::show(s, page);
}

fn why(why: &Trouble) -> String {
    settings::parts::said(why)
}

pub(crate) fn heard(s: &mut App, heard: Heard) {
    let mine = &mut s.screens.start;
    match heard {
        // What was chosen while the answer was on its way stands.
        Heard::Kept(kept) => _ = mine.kept.get_or_insert(kept),
        Heard::Facts(facts) => mine.facts = *facts,
        Heard::First { without_model } => {
            keep(s, |k| k.opened = true);
            if without_model && s.screen == Screen::Chat && !s.screens.settings.open {
                lead_to(s, false);
            }
        }
        Heard::Repos(out) => {
            let now = s.shell.now.unwrap_or_else(crate::now);
            mine.repos = Some(match out {
                Ok(Some(repos)) => Repos {
                    all: model::reached(&repos, now),
                    cut: repos.cut,
                    ..Repos::default()
                },
                Ok(None) => Repos {
                    no_app: true,
                    ..Repos::default()
                },
                Err(no) => Repos {
                    problem: Some(why(&no)),
                    ..Repos::default()
                },
            });
        }
        Heard::Line(line) => {
            mine.line = mine.line_wanted.then(|| line.map_err(|no| why(&no)));
        }
        Heard::Here(None) => mine.here = Here::Opened,
        Heard::Here(Some(no)) => mine.here = Here::Failed(why(&no)),
        Heard::Bought(None) => mine.pay = Pay::Waiting,
        Heard::Bought(Some(no)) => {
            (mine.pay, mine.trouble) = (Pay::No, Some(why(&no)));
            keep(s, |k| k.starting = false);
        }
    }
}
