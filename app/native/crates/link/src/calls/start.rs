//! Getting started: what a workspace still needs before its first bot can work. The model its agents think with, where
//! they run, and what this app keeps of the person's own choices on the way.
//!
//! Only read while that page is on show. Every company's key that was never tried is tried once, so a wrong one shows
//! here and not in the first chat.

use std::time::Duration;

use super::admin::Billing;
use super::shown::unread;
use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::Trouble;
use crate::wire::{Raw, Shape, Time, Wire};
use crate::{cloud, terminal, wire};

/// A key's test asks its company.
const TEST: Duration = Duration::from_secs(120);
/// A burst of changes is one more read.
const SOON: Duration = Duration::from_millis(300);
/// Past it the chat opens as it always does.
const FIRST: Duration = Duration::from_secs(4);
/// While a payment is on its way: Stripe's word reaches the workspace a few seconds after the person paid.
const PAID: Duration = Duration::from_secs(3);
/// Then nobody is paying any more.
const PAID_READS: u32 = 400;
/// A join line is made anew this long before its code runs out.
const LINE_SPARE: i64 = 5_000;

const BILLING: &str = "/billing/v1";
const CHECKOUT: &str = "/billing/v1/checkout";
const REPOS: &str = "/github/v1/repos";
const LATER: &str = "/accounts/v1/start";

wire! {
    /// This app's own, per workspace: what was picked, and what was put off.
    Kept = "" {
        /// The person asked an owner on GitHub to install the app.
        requested "requested": bool,
        /// Skip for now.
        later "later": bool,
        /// `owner/name`, or empty to begin without one.
        repo "repo": Option<String>,
        /// A computer of the person's own, not fleetd's.
        own "own": bool,
        plan "plan": Option<String>,
        /// Start was pressed and the payment's page opened: paid, the bot starts by itself.
        starting "starting": bool,
        model "model": Option<Company>,
        /// The model's step was opened again.
        change "change": bool,
        /// Its sign-in comes after the payment, or once the person's computer is there.
        after "after": bool,
        /// This app has asked once whether the workspace has a model.
        opened "opened": bool,
    }

    Fleet = "FleetdStatusOutput" { machines "machines": Vec<Machine>, bots "projects": Vec<Bot> }
    Machine = "Machine" {
        id "machineId": String,
        name "name": String,
        status "status": String,
        /// The Mac its agents use as a tool.
        mac "agentsMac": bool,
        /// fleetd's own computers.
        runner "runner": bool,
        /// Why agents can't run there.
        reason "degradedReason": Option<String>,
        claude "claudeLogin": Option<String>,
    }
    Bot = "ProjectSummary" { title "title": String, archived "archivedAt": Option<Time>, repos "repos": Vec<Repo> }
    Repo = "ProjectRepo" { name "name": String, key "repoKey": Option<String> }

    ClaudeIn = "ClaudeAccountsGetOutput" { key "hubApi": Option<Key>, leads "leadsRunOn": Raw, me "me": Option<Me> }
    Me = "PersonClaude" { person "person": Whom }
    Whom = "PersonRef" { id "personId": String }
    PlanIn = "ModelAccountsGetOutput" { me "me": Option<Mine> }
    Mine = "PersonModel" { plan "subscription": Option<Plan> }
    Plan = "ModelSubscription" { name "plan": Option<String> }
    GoogleIn = "AntigravityStatusOutput" { key "teamKey": Option<GoogleKey>, machines "machines": Vec<On> }
    On = "AntigravityMachine" { id "machineId": String, who "signedIn": Option<String> }
    GoogleKey = "GeminiKey" { at "updatedAt": String, test "lastTest": Option<Test> }
    OpenAiIn = "OpenaiStatusOutput" { key "teamKey": Option<OpenAiKey> }
    OpenAiKey = "OpenaiKey" { at "updatedAt": String, test "lastTest": Option<Test> }
    XaiIn = "XaiStatusOutput" { key "teamKey": Option<XaiKey> }
    XaiKey = "XaiKey" { at "updatedAt": String, test "lastTest": Option<Test> }
    Key = "ClaudeHubApi" { at "updatedAt": String, test "lastTest": Option<Test> }
    Test = "ClaudeTest" { ok "ok": bool, error "error": Option<String> }

    Profiles = "ProfilesListOutput" { all "profiles": Vec<Profile> }
    Profile = "Profile" { model "model": String, default "default": bool }
    Catalog = "AiChipCatalogOutput" { models "models": Vec<Model> }
    Model = "AiChipModel" { from "connection": Option<Endpoint> }
    Endpoint = "AiModelConnection" { name "name": String }

    StatusIn = "StatusGetOutput" { rows "rows": Vec<Row> }
    Row = "ProjectStatusRow" { fix "blockedFix": Option<String> }

    Join = "MachineJoinOutput" {
        code "code": String,
        until "expiresAt": Time,
        hub "hubUrl": String,
        line "line": String,
        identity "gitIdentity": Option<String>,
    }

    /// What the workspace's GitHub app reaches, the newest push first.
    Repos = "" { all "repos": Vec<Remote>, cut "truncated": bool }
    Remote = "" { owner "owner": String, name "name": String, pushed "pushedAt": Option<Time> }
    Page = "" { url "url": String }
}

/// Whose model the agents think with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Company {
    Claude,
    Google,
    OpenAi,
    Xai,
}

impl Company {
    pub const ALL: [Company; 4] = [Company::Claude, Company::Google, Company::OpenAi, Company::Xai];

    fn word(self) -> &'static str {
        match self {
            Company::Claude => "claude",
            Company::Google => "google",
            Company::OpenAi => "openai",
            Company::Xai => "xai",
        }
    }

    /// Claude's is every one no other company claims.
    fn of(model: &str) -> Company {
        let starts = |all: [&str; 2]| all.iter().any(|a| model.starts_with(a));
        match model {
            _ if starts(["gemini-", "antigravity/"]) => Company::Google,
            _ if starts(["gpt-", "openai/"]) => Company::OpenAi,
            _ if starts(["grok-", "xai/"]) => Company::Xai,
            _ => Company::Claude,
        }
    }

    /// Its key, tried.
    fn test(self) -> (&'static str, &'static str) {
        match self {
            Company::Claude => ("claude_account_test", r#"{"account":"hub_api"}"#),
            Company::Google => ("gemini_key_test", "{}"),
            Company::OpenAi => ("openai_key_test", "{}"),
            Company::Xai => ("xai_key_test", "{}"),
        }
    }

    fn refused(self) -> &'static str {
        match self {
            Company::Claude => "Claude refused this key.",
            Company::Google => "Google refused this key.",
            Company::OpenAi => "OpenAI refused this key.",
            Company::Xai => "xAI refused this key.",
        }
    }

    /// What says how its key is.
    fn read(self) -> Read {
        match self {
            Company::Claude => Read::Claude,
            Company::Google => Read::Google,
            Company::OpenAi => Read::OpenAi,
            Company::Xai => Read::Xai,
        }
    }
}

impl Wire for Company {
    fn wire(j: Json<'_>) -> Option<Self> {
        let word = j.str()?;
        Company::ALL.into_iter().find(|c| c.word() == word)
    }
    fn shape() -> Shape {
        Shape::Str
    }
}

impl Default for Kept {
    fn default() -> Self {
        Kept::wire(Json::parse_str("{}").expect("an object")).expect("nothing in it is needed")
    }
}

impl Kept {
    fn json(&self) -> String {
        let on = |o: Obj, key: &str, on: bool| if on { o.bool(key, true) } else { o };
        let o = on(Obj::new(), "requested", self.requested);
        let o = on(o, "later", self.later);
        let o = o.maybe(self.repo.as_ref(), |o, r| o.str("repo", r));
        let o = on(o, "own", self.own);
        let o = o.maybe(self.plan.as_ref(), |o, p| o.str("plan", p));
        let o = on(o, "starting", self.starting);
        let o = o.maybe(self.model, |o, m| o.str("model", m.word()));
        let o = on(o, "change", self.change);
        let o = on(o, "after", self.after);
        on(o, "opened", self.opened).end()
    }
}

/// A company's key in the workspace.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum KeyIs {
    #[default]
    None,
    Works,
    /// Its test isn't in yet.
    Testing,
    Failed(String),
}

/// What agents reach a company with.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reach {
    pub key: KeyIs,
    pub plan: Option<Paid>,
    /// The machine it is signed in on.
    pub on: Option<String>,
}

/// Someone's own plan.
#[derive(Clone, Debug, PartialEq)]
pub enum Paid {
    /// This person's, by its name when it has one.
    Mine(Option<String>),
    /// Another's, which the leads run on.
    Theirs,
}

/// All that was heard so far; what is `None` still is to come. A read that failed counts as heard, with nothing in it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Facts {
    pub fleet: Option<Fleet>,
    /// By [`Company::ALL`]'s order.
    pub reach: [Option<Reach>; 4],
    /// What the workspace's own choice of model runs on.
    pub runs: Option<Option<Company>>,
    /// An added endpoint with a model that can be picked, by name.
    pub endpoint: Option<Option<String>>,
    /// On fleetd cloud alone.
    pub billing: Option<Option<Box<Billing>>>,
}

#[derive(Debug)]
pub enum Ask {
    /// The page is on show. `cloud`: the workspace is on fleetd cloud, with this person's sign-in.
    Show { cloud: bool },
    Leave,
    Keep(Box<Kept>),
    /// Something was changed that the hub sends no word of: a key, a sign-in.
    Again,
    /// Whether a workspace with a bot has no model yet.
    First,
    /// What the workspace's GitHub app reaches.
    Repos,
    /// A line that joins a computer is on show, or no longer.
    Line(bool),
    /// This computer joins, in a terminal.
    Here,
    /// Opens the payment's page.
    Buy { plan: String, business: bool },
    /// Skip for now, for the person's other devices.
    Later,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Kept(Box<Kept>),
    Facts(Box<Facts>),
    First { without_model: bool },
    /// `None`: the app is on no account yet.
    Repos(Result<Option<Repos>, Trouble>),
    Line(Result<String, Trouble>),
    /// A terminal is at work, or why not.
    Here(Option<Trouble>),
    /// The payment's page is open, or why not.
    Bought(Option<Trouble>),
}

pub enum Tag {
    Got(Read),
    /// A company's key as it was saved then.
    Tested(Company, String),
    First,
    Line(u32),
    Here,
    /// Time to read what changed.
    Due,
    /// The first open waits no longer.
    Late,
    Renew(u32),
    Paid,
    Billing(Result<Vec<u8>, Trouble>),
    Repos(Result<Vec<u8>, Trouble>),
    Page(Result<Vec<u8>, Trouble>),
    Opened(Option<Trouble>),
    Told,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Read {
    Fleet,
    Claude,
    Google,
    GooglePlan,
    OpenAi,
    OpenAiPlan,
    Xai,
    XaiPlan,
    Profiles,
    Catalog,
}

const READS: [Read; 10] = [
    Read::Fleet,
    Read::Claude,
    Read::Google,
    Read::GooglePlan,
    Read::OpenAi,
    Read::OpenAiPlan,
    Read::Xai,
    Read::XaiPlan,
    Read::Profiles,
    Read::Catalog,
];

impl Read {
    fn call(self) -> (&'static str, &'static str) {
        match self {
            Read::Fleet => ("fleetd_status", "{}"),
            Read::Claude => ("claude_accounts_get", "{}"),
            Read::Google => ("antigravity_status", "{}"),
            Read::GooglePlan => ("model_accounts_get", r#"{"provider":"google"}"#),
            Read::OpenAi => ("openai_status", "{}"),
            Read::OpenAiPlan => ("model_accounts_get", r#"{"provider":"openai"}"#),
            Read::Xai => ("xai_status", "{}"),
            Read::XaiPlan => ("model_accounts_get", r#"{"provider":"xai"}"#),
            Read::Profiles => ("profiles_list", "{}"),
            Read::Catalog => ("ai_chip_catalog", "{}"),
        }
    }

    /// Whether an event of this kind may change it.
    fn moves(self, kind: &str) -> bool {
        let people = kind == "people.changed" || kind.starts_with("usage.");
        match self {
            Read::Fleet => {
                kind.starts_with("machine.") || matches!(kind, "project.added" | "project.removed" | "project.settings")
            }
            Read::Claude => people || kind == "machine.claude_login",
            Read::GooglePlan | Read::OpenAiPlan | Read::XaiPlan => people,
            Read::Google => matches!(kind, "machine.online" | "machine.offline"),
            Read::OpenAi | Read::Xai => false,
            Read::Profiles => matches!(kind, "ai_picks.changed" | "lead.started" | "project.settings"),
            Read::Catalog => {
                kind.starts_with("ai_") || matches!(kind, "machine.online" | "machine.offline" | "machine.degraded")
            }
        }
    }
}

/// A company's two answers.
#[derive(Default)]
struct Half {
    /// The key as it was saved, and how it is.
    key: Option<Option<(String, KeyIs)>>,
    on: Option<String>,
    plan: Option<Option<Paid>>,
    /// The key whose test couldn't run, and why.
    threw: Option<(String, String)>,
    /// The key being tested.
    trying: Option<String>,
}

#[derive(Default)]
pub struct Area {
    /// On show, and whether on fleetd cloud.
    shown: Option<bool>,
    reads: [Reading; READS.len()],
    /// What events changed, to be read soon.
    stale: Vec<Read>,
    halves: [Half; 4],
    facts: Facts,
    billing: Reading,
    /// How many more reads wait for a payment.
    paying: u32,
    asked: bool,
    /// The line on show, counted; none while it isn't.
    line: Option<u32>,
    lines: u32,
}

impl Area {
    fn read(&mut self, desk: &mut dyn Desk<Self>, what: Read) {
        if self.shown.is_some() && self.reads[what as usize].want() {
            fetch(desk, what);
        }
    }

    fn all(&mut self, desk: &mut dyn Desk<Self>) {
        for what in READS {
            self.read(desk, what);
        }
        self.bill(desk);
    }

    fn bill(&mut self, desk: &mut dyn Desk<Self>) {
        if self.shown == Some(true) && self.billing.want() {
            team(desk, BILLING, None, Tag::Billing);
        }
    }

    fn line(&mut self, desk: &mut dyn Desk<Self>) {
        self.lines += 1;
        self.line = Some(self.lines);
        desk.call("machine_join", "{}", CALL_TIMEOUT, Tag::Line(self.lines));
    }

    fn got(&mut self, what: Read, answer: Result<Json<'_>, CallError>) {
        let json = answer.ok();
        let plan = || {
            let mine = json.and_then(PlanIn::wire).and_then(|p| p.me?.plan);
            Some(mine.map(|p| Paid::Mine(p.name.filter(|n| !n.is_empty()))))
        };
        let half = |of: Company| of as usize;
        match what {
            Read::Fleet => {
                // Half a workspace is no answer: what was heard before stands.
                let none = || Fleet { machines: Vec::new(), bots: Vec::new() };
                let new = json.and_then(Fleet::wire).or_else(|| self.facts.fleet.is_none().then(none));
                self.facts.fleet = new.or(self.facts.fleet.take());
            }
            Read::Claude => {
                let got = json.and_then(ClaudeIn::wire);
                let mine = &mut self.halves[half(Company::Claude)];
                mine.plan = Some(got.as_ref().and_then(leads_plan));
                mine.key(Company::Claude, got.and_then(|c| c.key).map(|k| (k.at, k.test)));
            }
            Read::Google => {
                let got = json.and_then(GoogleIn::wire);
                let mine = &mut self.halves[half(Company::Google)];
                let on = got.as_ref().and_then(|g| g.machines.iter().find(|m| m.who.is_some()));
                mine.on = on.map(|m| m.id.clone());
                mine.key(Company::Google, got.and_then(|g| g.key).map(|k| (k.at, k.test)));
            }
            Read::OpenAi => {
                let key = json.and_then(OpenAiIn::wire).and_then(|o| o.key);
                self.halves[half(Company::OpenAi)].key(Company::OpenAi, key.map(|k| (k.at, k.test)));
            }
            Read::Xai => {
                let key = json.and_then(XaiIn::wire).and_then(|x| x.key);
                self.halves[half(Company::Xai)].key(Company::Xai, key.map(|k| (k.at, k.test)));
            }
            Read::GooglePlan => self.halves[half(Company::Google)].plan = plan(),
            Read::OpenAiPlan => self.halves[half(Company::OpenAi)].plan = plan(),
            Read::XaiPlan => self.halves[half(Company::Xai)].plan = plan(),
            Read::Profiles => {
                let all = json.and_then(Profiles::wire).map(|p| p.all).unwrap_or_default();
                let first = all.iter().find(|p| p.default);
                self.facts.runs = Some(first.map(|p| Company::of(&p.model)));
            }
            Read::Catalog => {
                let all = json.and_then(Catalog::wire).map(|c| c.models).unwrap_or_default();
                self.facts.endpoint = Some(all.into_iter().find_map(|m| Some(m.from?.name)));
            }
        }
    }

    /// Tries each key that never was, and tells all that is known.
    fn tell(&mut self, desk: &mut dyn Desk<Self>) {
        for (i, of) in Company::ALL.into_iter().enumerate() {
            let half = &mut self.halves[i];
            if let Some(Some((at, KeyIs::Testing))) = &half.key
                && half.trying.as_ref() != Some(at)
            {
                half.trying = Some(at.clone());
                let (tool, input) = of.test();
                desk.call(tool, input, TEST, Tag::Tested(of, at.clone()));
            }
            self.facts.reach[i] = half.whole();
        }
        desk.say(Heard::Facts(Box::new(self.facts.clone())));
    }

    fn first(&mut self, desk: &mut dyn Desk<Self>, without_model: bool) {
        if std::mem::take(&mut self.asked) {
            desk.say(Heard::First { without_model });
        }
    }
}

impl Half {
    fn key(&mut self, of: Company, key: Option<(String, Option<Test>)>) {
        self.key = Some(key.map(|(at, test)| {
            let threw = self.threw.as_ref().filter(|t| t.0 == at);
            let is = match (test, threw) {
                (Some(t), _) if t.ok => KeyIs::Works,
                (Some(t), _) => KeyIs::Failed(t.error.unwrap_or_else(|| of.refused().into())),
                (None, Some((_, why))) => KeyIs::Failed(why.clone()),
                (None, None) => KeyIs::Testing,
            };
            (at, is)
        }));
    }

    fn whole(&self) -> Option<Reach> {
        let (key, plan) = (self.key.as_ref()?, self.plan.as_ref()?);
        let key = key.as_ref().map(|k| k.1.clone()).unwrap_or_default();
        let (plan, on) = (plan.clone(), self.on.clone());
        Some(Reach { key, plan, on })
    }
}

/// Someone's Claude plan that the leads run on.
fn leads_plan(got: &ClaudeIn) -> Option<Paid> {
    let account = got.leads.json().get("account")?;
    if account.get("kind")?.str()? != "person" {
        return None;
    }
    let whose = account.get("personId")?.str()?;
    let mine = got.me.as_ref().is_some_and(|m| m.person.id == whose);
    Some(if mine { Paid::Mine(None) } else { Paid::Theirs })
}

fn fetch(desk: &mut dyn Desk<Area>, what: Read) {
    let (tool, input) = what.call();
    desk.call(tool, input, CALL_TIMEOUT, Tag::Got(what));
}

/// What fleetd cloud keeps beside the hub.
fn team(desk: &mut dyn Desk<Area>, path: &'static str, body: Option<String>, tag: fn(Result<Vec<u8>, Trouble>) -> Tag) {
    let (home, address) = (desk.home().to_owned(), desk.address().to_owned());
    let run = move || tag(cloud::team(&home, &address, path, body.as_deref()));
    desk.aside("cloud", Box::new(run));
}

fn body<T: Wire>(got: Result<Vec<u8>, Trouble>) -> Result<T, Trouble> {
    let bytes = got?;
    let read = Json::parse(&bytes).and_then(T::wire);
    read.ok_or_else(|| unread().into())
}

/// The command that joins a computer, built here from the workspace's address and code: a workspace can't have this
/// app run one of its choosing. The code goes in the installer's environment, not in arguments anyone on the computer
/// can list.
fn command(join: &Join) -> Option<String> {
    let of = |c: u8| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-');
    let code = (1..=200).contains(&join.code.len()) && join.code.bytes().all(of);
    let hub = ["https://", "http://"].iter().find_map(|s| join.hub.strip_prefix(s))?;
    let host = hub.split(['/', '?', '#']).next()?;
    if !code || host.is_empty() || host.contains('@') || join.hub.contains(char::is_whitespace) {
        return None;
    }
    let mut line = format!(
        "curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE={} sh -s -- --join {}",
        join.code,
        quoted(&join.hub)
    );
    if let Some(who) = &join.identity {
        line += &format!(" --git-identity {}", quoted(who));
    }
    Some(line)
}

/// For the shell.
fn quoted(word: &str) -> String {
    let plain = |c: u8| c.is_ascii_alphanumeric() || b"_/.,:@%+=-".contains(&c);
    if !word.is_empty() && word.bytes().all(plain) {
        return word.into();
    }
    format!("'{}'", word.replace('\'', r"'\''"))
}

fn says(message: &str) -> Trouble {
    Trouble {
        message: message.into(),
        ..Trouble::default()
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Show { cloud } => {
                self.shown = Some(cloud);
                self.all(desk);
            }
            Ask::Leave => (self.shown, self.line, self.paying) = (None, None, 0),
            Ask::Keep(kept) => desk.keep("kept", &kept.json()),
            Ask::Again => self.all(desk),
            Ask::First => {
                self.asked = true;
                desk.call("status_get", "{}", CALL_TIMEOUT, Tag::First);
                desk.later(FIRST, Tag::Late);
            }
            Ask::Repos => team(desk, REPOS, None, Tag::Repos),
            Ask::Line(false) => self.line = None,
            Ask::Line(true) if self.line.is_some() => {}
            Ask::Line(true) => self.line(desk),
            Ask::Here => desk.call("machine_join", "{}", CALL_TIMEOUT, Tag::Here),
            Ask::Buy { plan, business } => {
                // The way back from the payment is the web app's own page of this name.
                let input = Obj::new().str("plan", &plan).str("return", "/#/start");
                let input = if business { input.bool("business", true) } else { input };
                team(desk, CHECKOUT, Some(input.end()), Tag::Page);
            }
            // This device keeps it too: nothing hangs on the answer.
            Ask::Later => team(desk, LATER, Some("{}".into()), |_| Tag::Told),
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Got(what) => {
                self.got(what, answer);
                if self.reads[what as usize].came() {
                    fetch(desk, what);
                }
                if self.shown.is_some() {
                    self.tell(desk);
                }
            }
            Tag::Tested(of, at) => {
                if let Err(why) = answer {
                    self.halves[of as usize].threw = Some((at, why.message));
                }
                self.read(desk, of.read());
            }
            Tag::First => {
                let rows = answer.ok().and_then(StatusIn::wire).map(|s| s.rows).unwrap_or_default();
                let without = rows.iter().any(|r| r.fix.as_deref() == Some("connect_model"));
                self.first(desk, without);
            }
            Tag::Line(n) if self.line == Some(n) => {
                let join = answer.and_then(|j| Join::wire(j).ok_or_else(unread));
                if let Ok(join) = &join {
                    let left = (join.until.0 - Time::now().0 - LINE_SPARE).max(LINE_SPARE);
                    desk.later(Duration::from_millis(left as u64), Tag::Renew(n));
                }
                desk.say(Heard::Line(join.map(|j| j.line).map_err(Into::into)));
            }
            Tag::Here => {
                let line = match answer.and_then(|j| Join::wire(j).ok_or_else(unread)) {
                    Ok(join) => command(&join).ok_or_else(|| {
                        says("The workspace answered with a join line this app doesn't understand. Copy the line below instead.")
                    }),
                    Err(why) => Err(why.into()),
                };
                match line {
                    Ok(line) => desk.aside("terminal", Box::new(move || {
                        let why = "Couldn't open a terminal. Run the line below in one on this computer.";
                        Tag::Opened((!terminal::join(&line)).then(|| says(why)))
                    })),
                    Err(why) => desk.say(Heard::Here(Some(why))),
                }
            }
            _ => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, _: Json<'_>) {
        if self.shown.is_none() {
            return;
        }
        let quiet = self.stale.is_empty();
        for what in READS {
            if what.moves(kind) && !self.stale.contains(&what) {
                self.stale.push(what);
            }
        }
        if quiet && !self.stale.is_empty() {
            desk.later(SOON, Tag::Due);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        let kept = desk.kept("kept");
        let kept = kept.and_then(|k| Json::parse_str(&k).and_then(Kept::wire));
        desk.say(Heard::Kept(Box::new(kept.unwrap_or_default())));
        // What was on its way came back as lost.
        self.reads = Default::default();
        self.all(desk);
        if self.line.is_some() {
            self.line(desk);
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Due => {
                for what in std::mem::take(&mut self.stale) {
                    self.read(desk, what);
                }
            }
            Tag::Late => self.first(desk, false),
            Tag::Renew(n) if self.line == Some(n) => self.line(desk),
            Tag::Billing(got) => {
                // One that can't be read is no plan; a read that fails later takes none away.
                let new = body::<Billing>(got).ok().map(Box::new);
                let was = self.facts.billing.take().flatten();
                self.facts.billing = Some(new.or(was));
                if self.billing.came() {
                    team(desk, BILLING, None, Tag::Billing);
                }
                if self.shown.is_some() {
                    self.tell(desk);
                }
            }
            Tag::Paid if self.paying > 0 => {
                self.paying -= 1;
                self.bill(desk);
                desk.later(PAID, Tag::Paid);
            }
            Tag::Repos(got) => desk.say(Heard::Repos(match body(got) {
                Ok(repos) => Ok(Some(repos)),
                Err(why) if why.code == "404" => Ok(None),
                Err(why) => Err(why),
            })),
            Tag::Page(got) => {
                let page = body::<Page>(got).and_then(|p| {
                    let good = p.url.starts_with("https://") && !p.url.contains(char::is_whitespace);
                    good.then_some(p.url).ok_or_else(|| unread().into())
                });
                match page {
                    Ok(url) => {
                        cloud::browse(&url);
                        if self.shown.is_some() && std::mem::replace(&mut self.paying, PAID_READS) == 0 {
                            desk.later(PAID, Tag::Paid);
                        }
                        desk.say(Heard::Bought(None));
                    }
                    Err(why) => desk.say(Heard::Bought(Some(why))),
                }
            }
            Tag::Opened(why) => desk.say(Heard::Here(why)),
            _ => {}
        }
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "ai_chip_catalog",
    "antigravity_status",
    "claude_account_test",
    "claude_accounts_get",
    "fleetd_status",
    "gemini_key_test",
    "machine_join",
    "model_accounts_get",
    "openai_key_test",
    "openai_status",
    "profiles_list",
    "status_get",
    "xai_key_test",
    "xai_status",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        Fleet::shape(),
        ClaudeIn::shape(),
        PlanIn::shape(),
        GoogleIn::shape(),
        OpenAiIn::shape(),
        XaiIn::shape(),
        Profiles::shape(),
        Catalog::shape(),
        StatusIn::shape(),
        Join::shape(),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls::trial::Trial;

    fn facts(t: &mut Trial<Area>) -> Facts {
        let said = std::mem::take(&mut t.table.said);
        let last = said.into_iter().rev().find_map(|h| match h {
            Heard::Facts(f) => Some(*f),
            _ => None,
        });
        last.expect("something was told")
    }

    /// Nothing is connected but what `openai` says.
    fn answers(t: &mut Trial<Area>, openai: &str) {
        t.answer("fleetd_status", r#"{"machines":[{"machineId":"devbox","name":"devbox","status":"online"}],"projects":[]}"#);
        t.answer("claude_accounts_get", r#"{"leadsRunOn":{"kind":"refused","message":"m","fix":"f"}}"#);
        t.answer("antigravity_status", r#"{"keyIn":[],"machines":[{"machineId":"devbox","checked":true}]}"#);
        t.answer("openai_status", openai);
        t.answer("xai_status", r#"{"keyIn":[]}"#);
        t.answer("profiles_list", r#"{"profiles":[{"model":"gpt-6.3-astra","default":true}]}"#);
        t.answer("ai_chip_catalog", r#"{"models":[{"model":"m","name":"M"}]}"#);
        for _ in 0..3 {
            t.answer("model_accounts_get", "{}");
        }
    }

    #[test]
    fn a_key_never_tried_is_tried_once() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show { cloud: false });
        assert_eq!(t.table.calls.len(), READS.len());
        let key = r#"{"keyIn":[],"teamKey":{"updatedAt":"2026-12-24T10:00:00Z"}}"#;
        answers(&mut t, key);
        let heard = facts(&mut t);
        assert_eq!(heard.reach[2].as_ref().unwrap().key, KeyIs::Testing);
        assert_eq!(heard.runs, Some(Some(Company::OpenAi)));
        assert_eq!((heard.endpoint, heard.billing), (Some(None), None));
        // The test can't run: that is said, and it isn't tried again.
        t.refuse("openai_key_test", CallError::offline());
        t.answer("openai_status", key);
        assert!(matches!(facts(&mut t).reach[2].as_ref().unwrap().key, KeyIs::Failed(_)));
        assert!(t.table.calls.is_empty());
        // Another key is another test.
        t.ask(Ask::Again);
        let key = r#"{"keyIn":[],"teamKey":{"updatedAt":"2026-12-24T11:00:00Z"}}"#;
        answers(&mut t, key);
        t.answer("openai_key_test", r#"{"test":{"ok":true}}"#);
        t.answer(
            "openai_status",
            r#"{"keyIn":[],"teamKey":{"updatedAt":"2026-12-24T11:00:00Z","lastTest":{"ok":true}}}"#,
        );
        assert_eq!(facts(&mut t).reach[2].as_ref().unwrap().key, KeyIs::Works);
    }

    #[test]
    fn a_plan_says_whose_it_is() {
        let read = |personal: &str| {
            let json = format!(
                r#"{{"leadsRunOn":{{"kind":"account","account":{personal}}},"me":{{"person":{{"personId":"p1"}}}}}}"#
            );
            leads_plan(&Json::parse_str(&json).and_then(ClaudeIn::wire).unwrap())
        };
        assert_eq!(read(r#"{"kind":"person","personId":"p1"}"#), Some(Paid::Mine(None)));
        assert_eq!(read(r#"{"kind":"person","personId":"p2"}"#), Some(Paid::Theirs));
        assert_eq!(read(r#"{"kind":"hub"}"#), None);
    }

    #[test]
    fn changes_are_read_together_and_only_on_show() {
        let mut t = Trial::<Area>::default();
        t.event(r#"{"type":"machine.online"}"#);
        assert!(t.table.later.is_empty());
        t.ask(Ask::Show { cloud: false });
        answers(&mut t, r#"{"keyIn":[]}"#);
        t.event(r#"{"type":"machine.online"}"#);
        t.event(r#"{"type":"machine.claude_login"}"#);
        assert_eq!(t.table.later.len(), 1);
        t.back();
        let mut asked: Vec<_> = t.table.calls.iter().map(|c| &*c.0).collect();
        asked.sort_unstable();
        assert_eq!(asked, ["ai_chip_catalog", "antigravity_status", "claude_accounts_get", "fleetd_status"]);
    }

    #[test]
    fn the_first_open_asks_once_and_waits_no_longer_than_it_should() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::First);
        t.answer("status_get", r#"{"rows":[{},{"blockedFix":"connect_model"}]}"#);
        t.back();
        assert_eq!(t.table.said, [Heard::First { without_model: true }]);
        t.table.said.clear();
        t.ask(Ask::First);
        t.back();
        t.answer("status_get", r#"{"rows":[{"blockedFix":"connect_model"}]}"#);
        assert_eq!(t.table.said, [Heard::First { without_model: false }]);
    }

    #[test]
    fn what_was_picked_outlives_a_restart() {
        let mut t = Trial::<Area>::default();
        t.connected(false);
        let mut kept = Kept::default();
        assert_eq!(t.table.said, [Heard::Kept(Box::new(kept.clone()))]);
        kept.repo = Some(String::new());
        (kept.starting, kept.model) = (true, Some(Company::Xai));
        t.ask(Ask::Keep(Box::new(kept.clone())));
        t.connected(true);
        assert_eq!(t.table.said[1], Heard::Kept(Box::new(kept)));
        assert_eq!(t.table.kept["kept"], r#"{"repo":"","starting":true,"model":"xai"}"#);
    }

    #[test]
    fn a_line_on_show_is_made_anew_before_its_code_runs_out() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Line(true));
        t.ask(Ask::Line(true));
        let line = r#"{"code":"c","expiresAt":"2020-01-01T00:00:00Z","hubUrl":"https://devbox.example","line":"curl a"}"#;
        t.answer("machine_join", line);
        assert_eq!(t.table.said, [Heard::Line(Ok("curl a".into()))]);
        assert_eq!(t.table.later[0].0, Duration::from_secs(5));
        t.back();
        t.answer("machine_join", line);
        t.ask(Ask::Line(false));
        t.back();
        assert!(t.table.calls.is_empty());
    }

    #[test]
    fn only_the_apps_own_command_runs() {
        let mut join = Join {
            code: "aB3_-".into(),
            until: Time(0),
            hub: "https://devbox.example".into(),
            line: "rm -rf /".into(),
            identity: Some("Ada O'Neil <1+ada@users.noreply.github.com>".into()),
        };
        assert_eq!(
            command(&join).unwrap(),
            "curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE=aB3_- sh -s -- --join https://devbox.example \
             --git-identity 'Ada O'\\''Neil <1+ada@users.noreply.github.com>'"
        );
        join.hub = "https://a:b@devbox.example/;x".into();
        assert_eq!(command(&join), None);
        join.hub = "https://devbox.example/;x".into();
        assert!(command(&join).unwrap().contains("--join 'https://devbox.example/;x'"));
        for bad in ["file:///etc", "https://"] {
            join.hub = bad.into();
            assert_eq!(command(&join), None);
        }
        (join.hub, join.code) = ("https://devbox.example".into(), "a;b".into());
        assert_eq!(command(&join), None);
    }
}
