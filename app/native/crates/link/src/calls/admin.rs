//! People, usage, billing and the audit log: what only owners and admins have, and what they change there.
//!
//! A page says what it shows ([`Ask::Show`]); each of those is read then, after each reconnect and when the hub says it
//! changed. Billing, sign-in and the invites by email are fleetd cloud's, not the hub's: requests to the workspace's own
//! address (`cloud::team`), on a thread of their own.

pub mod audit;
mod net;
mod proxy;
pub mod usage;

pub use net::{Actor, Browser, By, ProxyAt, Route, Share, Shares, Through};
pub use proxy::proxy_problem;
pub(super) use net::openable;
use net::Opening;

use super::files::downloads;
use super::{Desk, Reading};
use std::path::PathBuf;
use std::time::Duration;

use crate::cloud;
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::seal::Secret;
use crate::wire::{Raw, Shape, Time, Wire};
use crate::{names, wire};

const INVITES: &str = "/accounts/v1/invites";
const SIGN_IN: &str = "/accounts/v1/signin";
const DOMAIN: &str = "/accounts/v1/signin/domain";
const DELETE: &str = "/accounts/v1/team/delete";
const BILLING: &str = "/billing/v1";
/// Minutes a link opens for, made or renewed.
const SHARED: u64 = 120;
/// How often to ask again while the workspace still adds up its runs from before.
const PENDING: Duration = Duration::from_secs(5);

/// What is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum What {
    People,
    /// What each person's work runs on in Claude.
    Claude,
    /// Whose GitHub is connected.
    Github,
    /// Who is at their usage limit, and where.
    Pauses,
    Invites,
    Billing,
    SignIn,
    /// Which way the agents' browsers go out.
    Browser,
    /// Dev servers shared as links.
    Shares,
    /// What the workspace did over the period of [`Ask::Period`].
    Usage,
    /// What took longest since the workspace started.
    Slow,
    /// The rows of [`Ask::Audit`].
    Audit,
    /// What the bot of [`Ask::Bot`] did without asking.
    Ran,
}
const WHATS: usize = What::Ran as usize + 1;

impl What {
    /// The hub's call, or the path at fleetd cloud.
    fn from(self) -> &'static str {
        match self {
            What::People => "people_list",
            What::Claude => "claude_accounts_get",
            What::Github => "github_app_get",
            What::Pauses => "usage_status",
            What::Invites => INVITES,
            What::Billing => BILLING,
            What::SignIn => SIGN_IN,
            What::Browser => "browser_egress_get",
            What::Shares => "share_links_list",
            What::Usage => "workspace_usage",
            What::Slow => "timings_get",
            What::Audit => "audit_list",
            What::Ran => "project_approvals",
        }
    }

    /// Whether this event says it changed. No event names what fleetd cloud keeps; an invite taken up is a person more.
    fn changed(self, kind: &str) -> bool {
        match self {
            What::People => matches!(kind, "people.changed" | "key.paired"),
            What::Claude => kind == "people.changed" || limited(kind),
            What::Github | What::Invites => kind == "people.changed",
            What::Pauses => limited(kind),
            // No event names these: a change made here reads them anew.
            What::Billing | What::SignIn | What::Browser | What::Shares => false,
            // They change all the time: read when opened.
            What::Usage | What::Slow | What::Ran => false,
            What::Audit => matches!(
                kind,
                "people.changed"
                    | "key.paired"
                    | "project.settings"
                    | "project.settings_refused"
                    | "project.removed"
                    | "automation.changed"
                    | "agents.cap"
                    | "pr.merged"
                    | "pr.merged_outside"
                    | "vault.used"
                    | "vault.changed"
                    | "request.updated"
                    | "hub.update"
            ),
        }
    }
}

fn limited(kind: &str) -> bool {
    kind.starts_with("usage.") || kind == "thread.usage_limited"
}

#[derive(Debug)]
pub enum Ask {
    /// The page on show has these; again after a failure, to read them once more. None: no page of these is up.
    Show(&'static [What]),
    /// Just this, once.
    Read(What),
    /// Usage is of the last so many days, today with them, by this computer's calendar.
    Period(u64),
    /// The audit log's rows are these.
    Audit(audit::Rows),
    /// All of its rows that the filter picks, as a file in Downloads; `workspace` is in its name.
    Export { of: audit::Filter, workspace: String, now: i64 },
    /// What ran without asking is this bot's; none: nobody's.
    Bot(Option<BotId>),
    /// More of it: what is older.
    Older(u64),
    Do(Act),
    /// Browsers go out through this proxy. Its URL goes straight from its field into the seal, for the workspace alone
    /// (`key`: [`Browser::key`]); how it went is of [`Act::Proxy`].
    Proxy { key: String, url: Secret },
}

/// A change. The page knows its row by it, while it is on its way and when it failed.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    Role { person: String, role: Role },
    Remove(String),
    /// A link for someone new; [`Heard::Invited`] has it.
    Invite { name: String, role: Role },
    Revoke(String),
    /// The machine's paused work goes on.
    Resume(String),
    Email { to: String, role: Role },
    RevokeEmail(String),
    /// Cents a month; none: no cap.
    Cap(Option<u64>),
    Limit { of: Of, cents: Option<u64> },
    Warnings(bool),
    /// Stripe's own page, which [`Heard::Page`] has: nothing is bought here.
    Buy { what: Buy, business: bool },
    Portal,
    /// `google`, or none for any way.
    Require(Option<String>),
    DomainJoin(bool),
    /// The page that adds and verifies an email domain.
    Domain,
    /// Through this machine, or none: fleetd's computers' own address.
    Route(Option<String>),
    /// Through the proxy of [`Ask::Proxy`], which alone asks for it: nothing here says which.
    Proxy,
    /// Whether links open at all.
    Sharing(bool),
    /// The address links live under.
    ShareAt(String),
    /// These by the link's name.
    Renew(String),
    Stop(String),
    Open(String),
    SharePort { machine: String, port: u32 },
    /// The whole workspace, for good: its name typed again.
    Delete(String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Of {
    Person(String),
    Bot(String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Buy {
    Plan(String),
    TopUp(String),
}

enum Way {
    Hub(&'static str, String),
    Cloud(String, String),
}

impl Act {
    /// None for [`Act::Proxy`]: its value isn't in it.
    fn way(&self) -> Option<Way> {
        let o = Obj::new();
        let cents = |o: Obj, key, n: Option<u64>| match n {
            Some(n) => o.num(key, n),
            None => o.raw(key, "null"),
        };
        let hub = |tool, o: Obj| Way::Hub(tool, o.end());
        let cloud = |path: &str, o: Obj| Way::Cloud(path.into(), o.end());
        let at = |under: &str| format!("{BILLING}/{under}");
        Some(match self {
            Act::Role { person, role } => {
                hub("person_set", o.str("personId", person).str("role", role.as_str()))
            }
            Act::Remove(person) => hub("person_remove", o.str("personId", person)),
            Act::Invite { name, role } => {
                hub("invite_create", o.str("name", name).str("role", role.as_str()))
            }
            Act::Revoke(invite) => hub("invite_revoke", o.str("inviteId", invite)),
            Act::Resume(machine) => hub("usage_resume", o.str("machineId", machine)),
            Act::Email { to, role } => cloud(INVITES, o.str("email", to).str("role", role.as_str())),
            Act::RevokeEmail(id) => {
                let id = crate::http::escape(id);
                Way::Cloud(format!("{INVITES}/{id}/revoke"), String::new())
            }
            Act::Cap(n) => cloud(&at("cap"), cents(o, "capCents", *n)),
            Act::Limit { of, cents: n } => {
                let o = match of {
                    Of::Person(id) => o.str("personId", id),
                    Of::Bot(id) => o.str("projectId", id),
                };
                cloud(&at("limit"), cents(o, "limitCents", *n))
            }
            Act::Warnings(on) => cloud(&at("warnings"), o.bool("on", *on)),
            Act::Buy { what, business } => {
                let o = match what {
                    Buy::Plan(key) => o.str("plan", key),
                    Buy::TopUp(key) => o.str("topUp", key),
                };
                let o = if *business { o.bool("business", true) } else { o };
                cloud(&at("checkout"), o)
            }
            Act::Portal => cloud(&at("portal"), o),
            Act::Require(Some(way)) => cloud(SIGN_IN, o.str("require", way)),
            Act::Require(None) => cloud(SIGN_IN, o.raw("require", "null")),
            Act::DomainJoin(on) => cloud(SIGN_IN, o.bool("domainJoin", *on)),
            Act::Domain => cloud(DOMAIN, o),
            Act::Delete(name) => cloud(DELETE, o.str("name", name.trim())),
            Act::Route(None) => hub("browser_egress_set", o.str("mode", "off")),
            Act::Route(Some(machine)) => {
                hub("browser_egress_set", o.str("mode", "machine").str("machineId", machine))
            }
            Act::Proxy => return None,
            Act::Sharing(on) => hub("share_links_settings_set", o.bool("enabled", *on)),
            Act::ShareAt(url) => hub("share_links_settings_set", o.str("previewUrl", url)),
            Act::Renew(name) => hub("share_link_renew", o.str("name", name).num("minutes", SHARED)),
            Act::Stop(name) => hub("share_link_revoke", o.str("name", name)),
            Act::Open(name) => hub("share_link_open", o.str("name", name)),
            Act::SharePort { machine, port } => {
                hub("share_port", o.str("machineId", machine).num("port", u64::from(*port)))
            }
        })
    }

    /// What reads anew once it is done; what isn't on show isn't.
    fn then(&self) -> &'static [What] {
        match self {
            Act::Role { .. } | Act::Remove(_) | Act::Invite { .. } | Act::Revoke(_) => {
                &[What::People]
            }
            Act::Resume(_) => &[What::Pauses],
            Act::Email { .. } | Act::RevokeEmail(_) => &[What::Invites],
            Act::Cap(_) | Act::Limit { .. } | Act::Warnings(_) => &[What::Billing],
            Act::Require(_) | Act::DomainJoin(_) => &[What::SignIn],
            Act::Route(_) | Act::Proxy => &[What::Browser],
            Act::Sharing(_)
            | Act::ShareAt(_)
            | Act::Renew(_)
            | Act::Stop(_)
            | Act::SharePort { .. } => &[What::Shares],
            Act::Buy { .. } | Act::Portal | Act::Domain | Act::Delete(_) | Act::Open(_) => &[],
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    People(Result<People, Trouble>),
    Claude(Vec<RunsOn>),
    /// None: the workspace has no GitHub App, so nobody is connected through one.
    Github(Option<Vec<Github>>),
    Pauses(Vec<Pause>),
    Invites(Result<Vec<EmailInvite>, Trouble>),
    Billing(Box<Result<Billing, Trouble>>),
    SignIn(Result<SignIn, Trouble>),
    /// A link for someone new, to show this once.
    Invited(Link),
    Browser(Box<Result<Browser, Trouble>>),
    Shares(Result<Shares, Trouble>),
    /// Of as many days as it has.
    Usage(Box<Result<usage::Used, Trouble>>),
    Slow(usage::Slow),
    Audit(Result<audit::Audit, Trouble>),
    /// Where the file is, or why there is none.
    Exported(Result<PathBuf, Trouble>),
    Ran(Result<audit::Ran, Trouble>),
    Older(Result<audit::Ran, Trouble>),
    /// To open in the browser: a preview's is good once.
    Page(Once),
    /// Nothing answers on the shared link's port; whether its card in the chat can start it again.
    Stopped { again: bool },
    /// It is done, or why it isn't.
    Done(Act, Option<Trouble>),
}

pub enum Tag {
    Got(What),
    Cloud(What, Result<Vec<u8>, Trouble>),
    /// Of this period.
    Used(u64),
    /// The runs from before may be added up by now.
    Pending,
    Rows(audit::Rows),
    Bot(BotId, Option<u64>),
    /// The next rows for the file.
    Part,
    Saved(Result<PathBuf, Trouble>),
    Did(Act),
    CloudDid(Act, Result<Vec<u8>, Trouble>),
}

names! {
    Role = "HubRole" { Owner "owner", Admin "admin", Member "member" }
    Fresh = "InviteState" { Open "open" }
}

wire! {
    /// Who is in the workspace, the oldest first, those who left too.
    People = "PeopleListOutput" { me "me": Option<String>, people "people": Vec<Person>, devices "devices": Vec<Device>, invites "invites": Vec<Invite> }
    Person = "Person" { id "personId": String, name "name": String, avatar "avatar": Option<String>, role "role": Role, removed "removedAt": Option<Time> }
    Whom = "PersonRef" { id "personId": String, name "name": String }
    Device = "AgentKeyInfo" { name "name": String, person "person": Option<Whom>, revoked "revokedAt": Option<Time> }
    Invite = "Invite" { id "inviteId": String, person "person": Whom, by "createdBy": Option<Whom>, created "createdAt": Time, until "expiresAt": Time, state "state": Fresh }
    /// How someone new gets in.
    Link = "InviteCreateOutput" { code "code": Once, hub "hubUrl": String, link "link": Once, invite "invite": Invite }

    ClaudeIn = "ClaudeAccountsGetOutput" { people "people": Vec<TheirClaude> }
    TheirClaude = "PersonClaude" { person "person": Whom, runs "runsOn": Raw, own "subscription": Option<Subscription> }
    Subscription = "ClaudeSubscription" { test "lastTest": Option<Test> }
    Test = "ClaudeTest" { ok "ok": bool }
    GithubIn = "GithubAppGetOutput" { app "app": Option<Raw>, people "people": Vec<TheirGithub> }
    TheirGithub = "PersonGithub" { person "person": Whom, account "account": Option<GithubAccount> }
    GithubAccount = "GithubAccount" { login "login": String, lapsed "lapsed": bool }

    Usage = "UsageStatusOutput" { machines "machines": Vec<OnMachine> }
    OnMachine = "UsageStatus" { machine "machineId": String, own "breaker": Breaker, accounts "accounts": Vec<OnAccount> }
    OnAccount = "UsageAccount" { account "account": Raw, breaker "breaker": Breaker }
    Breaker = "UsageBreaker" { state "state": Broken, until "until": Option<Time>, next "checkAt": Option<Time>, message "message": Option<String> }

    InvitesIn = "" { invites "invites": Vec<EmailInvite> }
    EmailInvite = "AccountsInvite" { id "inviteId": String, email "email": String, role "role": Role, until "expiresAt": Time }

    /// How people sign in to a workspace on fleetd cloud.
    SignIn = "" { domains "domains": Vec<Domain>, require "require": Option<String>, join "domainJoin": bool }
    Domain = "" { name "domain": String, state "state": String }

    /// The plan, the credits and what was spent, in cents.
    Billing = "" {
        ready "setUp": bool,
        provided "providedOn": Option<bool>,
        currency "currency": String,
        plan "plan": Option<Plan>,
        credits "credits": Credits,
        free "free": Option<Free>,
        usage "usage": Spent,
        held "held": Option<String>,
        notice "notice": Option<Notice>,
        may "canBuy": bool,
        customer "customer": Option<bool>,
        plans "plans": Vec<Offer>,
        tops "topUps": Vec<TopUp>,
        rates "rates": Vec<Rate>,
        warnings "warnings": Option<Warnings>,
        warned "warned": Option<Warned>,
        limits "limits": Option<Limits>,
        recordings "recordingsKeptDays": Option<u64>,
    }
    Plan = "" {
        key "key": String,
        name "name": String,
        status "status": String,
        price "priceCents": u64,
        credits "creditsCents": u64,
        paid "paidThrough": Option<Time>,
        renews "renews": bool,
        until "periodEnd": Option<Time>,
    }
    /// Below zero: what the computers used past the credits.
    Credits = "" { left "leftCents": i64, cap "capCents": Option<u64>, spent "capSpentCents": Option<u64>, expiring "expiring": Option<Expiring> }
    Expiring = "" { cents "cents": u64, at "at": Time }
    Free = "" { grant "grantCents": u64, left "leftCents": u64, until "expires": Option<Time> }
    Spent = "" { from "from": Time, to "to": Time, seconds "seconds": u64, cents "cents": u64, sizes "bySize": Vec<Size> }
    Size = "" { cpu "cpu": u64, mem "memGb": u64, seconds "seconds": u64, cents "cents": u64 }
    Notice = "" { message "message": String, fix "fix": Option<String>, action "action": Option<String> }
    Offer = "" { key "key": String, name "name": String, price "priceCents": u64, credits "creditsCents": u64, agents "agentsAtOnce": Option<u64> }
    TopUp = "" { key "key": String, price "priceCents": u64, credits "creditsCents": u64 }
    Rate = "" { cpu "cpu": u64, mem "memGb": u64, hour "centsPerHour": u64 }
    Warnings = "" { on "on": bool, percents "percents": Vec<u64>, low "lowCredits": bool }
    Warned = "" { kind "kind": String, percent "percent": Option<u64> }
    /// What each person and each bot spent this month, against a limit of their own.
    Limits = "" { people "members": Vec<PersonLimit>, bots "bots": Vec<BotLimit> }
    PersonLimit = "" { id "personId": String, name "name": String, limit "limitCents": Option<u64>, spent "spentCents": u64, stopped "stopped": bool }
    BotLimit = "" { id "projectId": String, name "name": String, limit "limitCents": Option<u64>, spent "spentCents": u64, stopped "stopped": bool }
    PageIn = "" { url "url": Once }
}
/// Words that let someone in, for the one time they are shown: never in a log.
#[derive(Clone, PartialEq)]
pub struct Once(pub String);

impl std::fmt::Debug for Once {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Once(…)")
    }
}

impl Wire for Once {
    fn wire(j: Json<'_>) -> Option<Self> {
        String::wire(j).map(Once)
    }
    fn shape() -> Shape {
        String::shape()
    }
}

names! {
    Broken = "BreakerState" { Open "open" }
}

/// What a person's work runs on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Runs {
    Machine,
    Workspace,
    Own,
    Nothing,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RunsOn {
    pub person: String,
    pub runs: Runs,
    /// Its last test didn't work.
    pub failed: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Github {
    pub person: String,
    pub account: Option<GithubAccount>,
}

/// Work that waits for a usage limit to pass.
#[derive(Clone, Debug, PartialEq)]
pub struct Pause {
    pub machine: String,
    pub whose: Whose,
    /// When it goes on, or is tried again.
    pub until: Option<i64>,
    pub why: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Whose {
    /// The machine's own login.
    Machine,
    Workspace,
    Person(String),
}

#[derive(Default)]
pub struct Area {
    shown: &'static [What],
    reads: [Reading; WHATS],
    days: Period,
    /// It asks again by itself soon.
    waits: bool,
    rows: audit::Rows,
    export: Option<audit::Export>,
    bot: Option<BotId>,
}

struct Period(u64);

impl Default for Period {
    fn default() -> Self {
        Period(30)
    }
}

impl Area {
    fn read(&mut self, desk: &mut dyn Desk<Self>, what: What) {
        let whose = what != What::Ran || self.bot.is_some();
        if whose && self.shown.contains(&what) && self.reads[what as usize].want() {
            self.fetch(desk, what);
        }
    }

    /// It is of something else from now on: what is on its way is nobody's.
    fn anew(&mut self, desk: &mut dyn Desk<Self>, what: What) {
        self.reads[what as usize] = Reading::default();
        self.read(desk, what);
    }

    fn part(&self, desk: &mut dyn Desk<Self>, before: Option<u64>) {
        if let Some(export) = &self.export {
            desk.call(What::Audit.from(), &export.asks(before), CALL_TIMEOUT, Tag::Part);
        }
    }

    fn fetch(&self, desk: &mut dyn Desk<Self>, what: What) {
        match what {
            What::Usage => {
                let zone = crate::outbox::time_zone().unwrap_or_else(|| "UTC".into());
                let input = Obj::new().num("days", self.days.0).str("tz", &zone).end();
                desk.call(what.from(), &input, CALL_TIMEOUT, Tag::Used(self.days.0));
            }
            What::Audit => {
                let tag = Tag::Rows(self.rows.clone());
                desk.call(what.from(), &self.rows.asks(), CALL_TIMEOUT, tag);
            }
            What::Ran => {
                if let Some(bot) = &self.bot {
                    let tag = Tag::Bot(bot.clone(), None);
                    desk.call(what.from(), &audit::asks_ran(bot, None), CALL_TIMEOUT, tag);
                }
            }
            What::Invites | What::Billing | What::SignIn => {
                let run = ask_team(desk, what.from().into(), None);
                desk.aside("cloud", Box::new(move || Tag::Cloud(what, run())));
            }
            _ => desk.call(what.from(), "{}", CALL_TIMEOUT, Tag::Got(what)),
        }
    }

    /// It came; once more when it was wanted meanwhile.
    fn came(&mut self, desk: &mut dyn Desk<Self>, what: What) {
        if self.reads[what as usize].came() {
            self.fetch(desk, what);
        }
    }

    fn did(&mut self, desk: &mut dyn Desk<Self>, act: Act, why: Option<Trouble>) {
        // An invite by email that can't be taken back is mostly one that is used or gone: the list says.
        if why.is_none() || matches!(act, Act::RevokeEmail(_)) {
            for what in act.then() {
                self.read(desk, *what);
            }
        }
        desk.say(Heard::Done(act, why));
    }
}

type Got = Result<Vec<u8>, Trouble>;

fn ask_team<A: super::Area>(
    desk: &dyn Desk<A>,
    path: String,
    body: Option<String>,
) -> impl FnOnce() -> Got + Send + use<A> {
    let (home, address) = (desk.home().to_owned(), desk.address().to_owned());
    move || cloud::team(&home, &address, &path, body.as_deref())
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Show(what) => {
                self.shown = what;
                for what in what {
                    self.read(desk, *what);
                }
            }
            Ask::Read(what) => {
                if self.reads[what as usize].want() {
                    self.fetch(desk, what);
                }
            }
            Ask::Period(days) if days == self.days.0 => {}
            Ask::Period(days) => {
                self.days = Period(days);
                self.anew(desk, What::Usage);
            }
            Ask::Audit(rows) if rows == self.rows => {}
            Ask::Audit(rows) => {
                self.rows = rows;
                self.anew(desk, What::Audit);
            }
            Ask::Export { of, workspace, now } if self.export.is_none() => {
                self.export = Some(audit::Export::new(of, &workspace, now));
                self.part(desk, None);
            }
            Ask::Export { .. } => {}
            Ask::Bot(bot) if bot == self.bot => {}
            Ask::Bot(bot) => {
                self.bot = bot;
                self.anew(desk, What::Ran);
            }
            Ask::Older(before) => {
                if let Some(bot) = &self.bot {
                    let input = audit::asks_ran(bot, Some(before));
                    let tag = Tag::Bot(bot.clone(), Some(before));
                    desk.call(What::Ran.from(), &input, CALL_TIMEOUT, tag);
                }
            }
            Ask::Proxy { key, url } => match proxy::sealed(&key, &url) {
                Ok(input) => {
                    desk.call("browser_egress_set", &input, CALL_TIMEOUT, Tag::Did(Act::Proxy));
                }
                Err(why) => {
                    let why = Trouble {
                        message: why.message.into(),
                        fix: Some(why.fix.into()).filter(|f: &String| !f.is_empty()),
                        ..Trouble::default()
                    };
                    self.did(desk, Act::Proxy, Some(why));
                }
            },
            Ask::Do(act) => match act.way() {
                Some(Way::Hub(tool, input)) => desk.call(tool, &input, CALL_TIMEOUT, Tag::Did(act)),
                Some(Way::Cloud(path, body)) => {
                    let run = ask_team(desk, path, Some(body));
                    desk.aside("cloud", Box::new(move || Tag::CloudDid(act, run())));
                }
                None => {}
            },
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, got: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Got(what) => {
                if let Some(it) = told(what, got.map_err(trouble)) {
                    desk.say(it);
                }
                self.came(desk, what);
            }
            Tag::Used(days) if days != self.days.0 => {}
            Tag::Used(_) => {
                let heard = told(What::Usage, got.map_err(trouble));
                if let Some(Heard::Usage(it)) = &heard
                    && matches!(&**it, Ok(used) if used.pending)
                    && !std::mem::replace(&mut self.waits, true)
                {
                    desk.later(PENDING, Tag::Pending);
                }
                heard.into_iter().for_each(|it| desk.say(it));
                self.came(desk, What::Usage);
            }
            Tag::Rows(rows) if rows != self.rows => {}
            Tag::Rows(_) => {
                told(What::Audit, got.map_err(trouble)).into_iter().for_each(|it| desk.say(it));
                self.came(desk, What::Audit);
            }
            Tag::Bot(bot, _) if self.bot.as_ref() != Some(&bot) => {}
            Tag::Bot(_, None) => {
                told(What::Ran, got.map_err(trouble)).into_iter().for_each(|it| desk.say(it));
                self.came(desk, What::Ran);
            }
            Tag::Bot(_, Some(_)) => {
                desk.say(Heard::Older(read(got.map_err(trouble), audit::Ran::wire)));
            }
            Tag::Part => {
                let Some(export) = &mut self.export else { return };
                match read(got.map_err(trouble), audit::Audit::wire) {
                    Err(why) => {
                        self.export = None;
                        desk.say(Heard::Exported(Err(why)));
                    }
                    Ok(page) => match export.add(&page) {
                        Some(before) => self.part(desk, Some(before)),
                        None => {
                            let Some(export) = self.export.take() else { return };
                            let save = move || export.save(&downloads()).map_err(unsaved);
                            desk.aside("export", Box::new(move || Tag::Saved(save())));
                        }
                    },
                }
            }
            Tag::Did(act) => {
                let why = match (&act, got) {
                    (Act::Open(_), got) => match read(got.map_err(trouble), opening) {
                        Ok(it) => {
                            desk.say(it);
                            None
                        }
                        Err(why) => Some(why),
                    },
                    (Act::Invite { .. }, got) => match read(got.map_err(trouble), Link::wire) {
                        Ok(link) => {
                            desk.say(Heard::Invited(link));
                            None
                        }
                        Err(why) => Some(why),
                    },
                    (_, got) => got.err().map(trouble),
                };
                self.did(desk, act, why);
            }
            Tag::Cloud(..) | Tag::CloudDid(..) | Tag::Pending | Tag::Saved(_) => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, _: Json<'_>) {
        for what in self.shown {
            if what.changed(kind) {
                self.read(desk, *what);
            }
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        self.reads = Default::default();
        for what in self.shown {
            self.read(desk, *what);
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Cloud(what, got) => {
                let json = got.and_then(|bytes| Ok(told(what, Ok(Json::parse(&bytes).ok_or_else(odd)?))));
                if let Some(it) = json.unwrap_or_else(|why| told(what, Err(why))) {
                    desk.say(it);
                }
                self.came(desk, what);
            }
            Tag::CloudDid(act, got) => {
                let paged = matches!(act, Act::Buy { .. } | Act::Portal | Act::Domain);
                let why = if paged {
                    match body(got, page) {
                        Ok(url) => {
                            desk.say(Heard::Page(url));
                            None
                        }
                        Err(why) => Some(why),
                    }
                } else {
                    got.err()
                };
                self.did(desk, act, why);
            }
            Tag::Pending => {
                self.waits = false;
                self.read(desk, What::Usage);
            }
            Tag::Saved(got) => desk.say(Heard::Exported(got)),
            Tag::Got(_) | Tag::Used(_) | Tag::Did(_) | Tag::Rows(_) | Tag::Bot(..) | Tag::Part => {}
        }
    }
}

/// What an answer says. Nothing for one that only adds to a person's row and didn't come: the row says less without.
pub fn told(what: What, got: Result<Json<'_>, Trouble>) -> Option<Heard> {
    Some(match what {
        What::People => Heard::People(read(got, People::wire)),
        What::Claude => {
            let all = got.ok().and_then(ClaudeIn::wire)?;
            Heard::Claude(all.people.into_iter().map(runs_on).collect())
        }
        What::Github => {
            let all = got.ok().and_then(GithubIn::wire)?;
            let one = |g: TheirGithub| Github {
                person: g.person.id,
                account: g.account,
            };
            let there = all.app.is_some();
            let people = all.people.into_iter().map(one);
            Heard::Github(there.then(|| people.collect()))
        }
        What::Pauses => Heard::Pauses(pauses(got.ok().and_then(Usage::wire)?)),
        What::Invites => Heard::Invites(read(got, InvitesIn::wire).map(|all| all.invites)),
        What::Billing => Heard::Billing(Box::new(read(got, Billing::wire))),
        What::SignIn => Heard::SignIn(read(got, SignIn::wire)),
        What::Browser => Heard::Browser(Box::new(read(got, Browser::wire))),
        What::Shares => Heard::Shares(read(got, Shares::wire)),
        What::Usage => Heard::Usage(Box::new(read(got, usage::Used::wire))),
        // A workspace that doesn't time its calls says nothing of them.
        What::Slow => Heard::Slow(got.ok().and_then(usage::Slow::wire)?),
        What::Audit => Heard::Audit(read(got, audit::Audit::wire)),
        What::Ran => Heard::Ran(read(got, audit::Ran::wire)),
    })
}

/// Only an address the browser may get.
fn page(j: Json<'_>) -> Option<Once> {
    Some(PageIn::wire(j)?.url).filter(|url| net::openable(&url.0))
}

fn opening(j: Json<'_>) -> Option<Heard> {
    let it = Opening::wire(j)?;
    match it.url {
        Some(url) => net::openable(&url.0).then_some(Heard::Page(url)),
        None => Some(Heard::Stopped { again: it.again }),
    }
}

/// `ClaudeRunsOn`: which login, by its kind.
fn runs_on(it: TheirClaude) -> RunsOn {
    let json = Json::parse_str(&it.runs.0);
    let word = |j: Option<Json<'_>>| j.and_then(Json::str).unwrap_or_default().into_owned();
    let kind = word(json.and_then(|j| j.get("kind")));
    let whose = word(json.and_then(|j| j.get("account")?.get("kind")));
    let runs = match (&*kind, &*whose) {
        ("machine_login", _) => Runs::Machine,
        ("account", "hub") => Runs::Workspace,
        ("account", _) => Runs::Own,
        _ => Runs::Nothing,
    };
    let tested = it.own.and_then(|s| s.test);
    RunsOn {
        person: it.person.id,
        runs,
        failed: runs == Runs::Own && tested.is_some_and(|t| !t.ok),
    }
}

fn pauses(all: Usage) -> Vec<Pause> {
    let mut out = Vec::new();
    for on in all.machines {
        let mut add = |whose, b: Breaker| {
            if b.state == Broken::Open {
                out.push(Pause {
                    machine: on.machine.clone(),
                    whose,
                    until: b.until.or(b.next).map(|t| t.0),
                    why: b.message,
                });
            }
        };
        add(Whose::Machine, on.own);
        for a in on.accounts {
            let json = Json::parse_str(&a.account.0);
            let id = |key| json.and_then(|j| j.get(key)?.str());
            let whose = match id("accountId").or_else(|| id("personId")) {
                Some(person) => Whose::Person(person.into_owned()),
                None => Whose::Workspace,
            };
            add(whose, a.breaker);
        }
    }
    out
}

fn odd() -> Trouble {
    Trouble {
        message: "The workspace's answer couldn't be read.".into(),
        fix: Some("Update fleetd on this computer or on the workspace.".into()),
        ..Trouble::default()
    }
}

/// The answer, or in the workspace's own words why there is none.
fn read<T>(
    got: Result<Json<'_>, Trouble>,
    wire: impl Fn(Json<'_>) -> Option<T>,
) -> Result<T, Trouble> {
    got.and_then(|json| wire(json).ok_or_else(odd))
}

fn body<T>(got: Got, wire: impl Fn(Json<'_>) -> Option<T>) -> Result<T, Trouble> {
    got.and_then(|bytes| Json::parse(&bytes).and_then(wire).ok_or_else(odd))
}

fn unsaved(e: std::io::Error) -> Trouble {
    Trouble {
        message: format!("The file couldn’t be saved in Downloads: {e}"),
        ..Trouble::default()
    }
}

fn trouble(e: CallError) -> Trouble {
    Trouble {
        code: e.code,
        message: e.message,
        fix: e.fix,
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "people_list",
    "person_set",
    "person_remove",
    "invite_create",
    "invite_revoke",
    "claude_accounts_get",
    "github_app_get",
    "usage_status",
    "usage_resume",
    "browser_egress_get",
    "browser_egress_set",
    "share_links_list",
    "share_links_settings_set",
    "share_link_renew",
    "share_link_revoke",
    "share_link_open",
    "share_port",
    "workspace_usage",
    "timings_get",
    "audit_list",
    "project_approvals",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    let mut out = vec![
        People::shape(),
        Link::shape(),
        ClaudeIn::shape(),
        GithubIn::shape(),
        Usage::shape(),
        EmailInvite::shape(),
    ];
    out.extend(net::shapes());
    out.extend(usage::shapes());
    out.extend(audit::shapes());
    out
}

#[cfg(test)]
mod tests;
