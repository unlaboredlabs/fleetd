//! What the workspace is connected to: the apps and servers its bots reach, and the hosts of its code. The lists, what
//! a person changes of them, and each sign-in from the page it opens in the browser to the moment it holds.
//!
//! Nothing of it is kept for the next start: a server's plain headers may hold a key saved before there was a vault.

use std::time::{Duration, Instant};

use super::Desk;
use super::shown::{Shown, unread};
use crate::cloud;
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::pair::trouble;
use crate::seal::Secret;
use crate::wire::{Shape, Wire};

pub mod agents;
mod back;
mod github;
pub mod install;
mod keys;
mod port;
mod sign_in;
#[cfg(test)]
mod tests;
mod wires;

use agents::{Agents, Did as AgentDid};
use back::Returns;
use github::{Next, Trip};
use port::Knock;
pub use sign_in::{Of, Signing, Step};
use sign_in::{Follow, Outcome};
use wires::*;
pub use wires::{
    Account, BotRef, GitHub, GitHubApp, GitHubTest, Google, Guide, HostApp, HostIs, HostTest,
    Installation, Integration, Item, Known, Labelled, Leaving, Oauth, Place, Refused, Repo, Roles,
    Rule, Scope, Server, SignIns, Tailnet, TailnetIs, TestFailed, Transport, Value,
};

/// A first Connect downloads Tailscale, starts it and waits for its page.
const TAILNET: Duration = Duration::from_secs(180);
/// The workspace asks a code host, or finds itself an address, before it answers.
const SLOW: Duration = Duration::from_secs(60);
/// A key is tried at Composio before it is kept.
const KEY: Duration = Duration::from_secs(45);
/// How often what is under way elsewhere is read again.
const TAILNET_EVERY: Duration = Duration::from_secs(2);
const LEAVING_EVERY: Duration = Duration::from_secs(30);

/// A list on show, kept fresh from then on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum What {
    Servers,
    SignIns,
    Tailnet,
    Hosts,
    GitHub,
    /// The outside agents of a cloud workspace.
    Agents,
    /// The vault items a value can come from.
    Items,
    /// The repos each bot works on.
    BotRepos,
}
const EVERY: [What; 8] = [
    What::Servers,
    What::SignIns,
    What::Tailnet,
    What::Hosts,
    What::GitHub,
    What::Agents,
    What::Items,
    What::BotRepos,
];

#[derive(Debug)]
pub enum Ask {
    /// Again: read it once more.
    Show(What),
    /// None is on show any more; a sign-in under way goes on.
    Leave,
    /// A bot's variables, for a server of its own.
    BotItems(BotId),

    /// Saves a server whole, and then signs in to it or tests it.
    Save(Set, Then),
    Remove(Place),
    Test(Place),

    SignIn(Place),
    /// The person's own OAuth app, for the sign-in that asked for one.
    Client { id: String, secret: Secret },
    /// Signs in to Google: the account of this server again, or another one. `me`: the person's id.
    Google { server: Option<String>, me: String },
    /// A self-hosted workspace's own Composio key, and the id of its auth config, or nothing.
    GoogleKey { key: Secret, config: String },
    /// The sign-in's page once more.
    OpenAgain,
    /// Nobody follows the sign-in any more. Finished in the browser, it still counts.
    StopSignIn,

    /// Whether sign-ins may come back through fleetd.dev.
    ReturnPage(bool),
    /// Finds the workspace an https address.
    Https,
    TailnetOn,
    TailnetOff,

    HostGuide(HostGuide),
    HostKey(HostKey),
    HostInstalled { host: String, id: String },
    HostTest(String),
    HostOff(String),
    HostRepos(String),
    HostRules(String),
    /// How many pull requests a bot has open.
    Open(BotId),
    /// Opens the page that installs fleetd's app on a cloud workspace's account.
    HostPage(String),

    /// Connects a self-hosted workspace to GitHub in one trip. The name and the organization are the App's to make.
    GitHub { name: String, organization: Option<String> },
    /// Connects the person's own account.
    Account,
    StopGitHub,
    GitHubTest,
    /// Drops the workspace's App.
    GitHubOff,
    AccountOff,
    /// Opens the page that installs fleetd's App on a cloud workspace's repositories.
    GitHubPage,

    Agent(agents::Ask),
}

/// What follows a save.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Then {
    Nothing,
    SignIn,
    Test,
}

/// A server as it is saved: whole each time, what isn't here is gone.
#[derive(Clone, Debug)]
pub struct Set {
    pub place: Place,
    pub enabled: bool,
    pub roles: Roles,
    pub transport: Transport,
    pub env: Vec<Give>,
    pub headers: Vec<Give>,
    /// None: every bot. A bot's own server has none.
    pub bots: Option<Vec<BotId>>,
    pub integration: Option<Integration>,
}

/// A header or a variable.
#[derive(Clone, Debug)]
pub enum Give {
    Plain { name: String, value: String },
    /// The secret the workspace has.
    Keep(String),
    Vault { name: String, item: String, field: Option<String>, prefix: Option<String> },
    /// Typed here; it goes to the team vault.
    Paste { name: String, value: Secret, prefix: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct HostGuide {
    pub host: String,
    pub name: Option<String>,
    pub organization: Option<String>,
    pub redirect: Option<String>,
}

#[derive(Debug)]
pub struct HostKey {
    pub host: String,
    pub app: String,
    pub key_id: Option<String>,
    pub slug: Option<String>,
    pub redirect: Option<String>,
    pub key: Secret,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Servers {
    pub team: Vec<Server>,
    /// Each bot's own.
    pub own: Vec<Server>,
    pub google: Option<Google>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Tested {
    pub machine: String,
    pub error: Option<String>,
    pub sign_in: bool,
    pub tools: Option<usize>,
    /// It is reached over Tailscale.
    pub tailnet: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Repos {
    pub repos: Vec<Repo>,
    pub refused: Vec<Refused>,
    pub problem: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Rules {
    pub branch: String,
    pub blocking: Vec<Rule>,
    pub said: Option<String>,
    /// The branch doesn't hold others to fleetd's checks: what the host says of it is advice.
    pub open: bool,
}

/// How a disconnect of a host was answered.
#[derive(Clone, Debug, PartialEq)]
pub struct Left {
    /// The workspace forgot the app; else it goes on by itself.
    pub done: bool,
    pub said: String,
    /// What is still to do.
    pub line: Option<String>,
    /// Where to look whether the app is gone, when nobody could read it.
    pub uninstall: Option<String>,
}

/// An act that is over.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Act {
    ReturnPage,
    Https,
    TailnetOn,
    TailnetOff,
    HostKey(String),
    HostInstalled(String),
    HostTest(String),
    HostOff(String),
    HostPage(String),
    /// The trip to GitHub, or the sign-in to the person's own account.
    GitHub,
    Account,
    GitHubTest,
    GitHubOff,
    AccountOff,
    GitHubPage,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Servers(Result<Servers, Trouble>),
    SignIns(Result<SignIns, Trouble>),
    /// None: this workspace has no Tailscale to connect.
    Tailnet(Option<Tailnet>),
    Hosts(Result<Vec<HostApp>, Trouble>),
    GitHub(Result<GitHub, Trouble>),
    Agents(Result<Agents, Trouble>),
    /// The team's tokens.
    Items(Vec<Item>),
    BotItems(BotId, Vec<Item>),
    Saved(Place, Result<Box<Server>, Trouble>),
    /// Why it is still there.
    Removed(Place, Option<Trouble>),
    /// `updated`: the server's own, as it was tested.
    Tested { place: Place, updated: String, out: Result<Tested, Trouble> },
    /// The sign-in under way; none once nobody follows it.
    Signing(Option<Signing>),
    Guide(Result<Guide, Trouble>),
    Repos(String, Result<Repos, Trouble>),
    Rules(String, Result<Rules, Trouble>),
    HostLeft(String, Left),
    /// The repos each bot works on, by their keys.
    BotRepos(Vec<(BotId, Vec<String>)>),
    /// The repos of a bot's open pull requests, one for each.
    Open(BotId, Vec<String>),
    /// Why it didn't happen. A trip to GitHub ends with how in the trouble's code.
    Did(Act, Option<Trouble>),
    /// The page of GitHub on which the App itself can be deleted.
    GitHubLeft(String),
    /// Whether GitHub took fleetd's access back too.
    AccountLeft(bool),
    Agent(agents::Ask, Result<AgentDid, Trouble>),
}

pub enum Tag {
    Read(What),
    Again(What),
    /// The workspace's own key is here, for what waits to be sealed to it.
    BoxKey(Box<Sealing>),
    Saved(Place, Then),
    Removed(Place),
    Tested(Place, String),
    /// The sign-in this many: an answer to one nobody follows is nobody's.
    Started(u64),
    GoogleStarted(u64),
    KeySaved(u64),
    Did(Act),
    HostLeft(String),
    /// A question whose answer goes to the screen as it is.
    Asked(Box<Ask>),
    Page(Act, Result<Vec<u8>, Trouble>),
    /// A browser at the port of the sign-ins, or of the trip.
    Knock(Option<Knock>),
    TripKnock(u64, Option<Knock>),
    Finished(Knock),
    /// The trip's own calls.
    TripGitHub(u64),
    TripManifest(u64),
    TripMade(u64, Knock),
    TripConnected { trip: u64, knock: Knock, asked: bool },
    TripTested(u64),
    AgentList(Result<Vec<u8>, Trouble>),
    AgentDid(agents::Ask, Result<Vec<u8>, Trouble>),
}

/// What a person typed, on its way to the workspace's own key.
pub enum Sealing {
    Save(Set, Then),
    Google { key: Secret, config: String, turn: u64 },
    Host(HostKey),
}

pub struct Area {
    shown: [Shown<()>; 8],
    /// The servers as they were read last: where a sign-in stood when it began.
    servers: Servers,
    returns: Returns,
    /// A thread waits at the sign-ins' port.
    at_door: bool,
    sign_in: Option<Follow>,
    turn: u64,
    trip: Option<Going>,
    /// The guide asked for last: an answer for another one says nothing of what is typed now.
    guide: Option<HostGuide>,
    /// When what is under way elsewhere is read again, already on its way.
    later: [bool; 2],
    /// How a page is opened, and how long a thread waits for a browser before it asks whether it still should.
    open: fn(&str),
    wait: Duration,
}

/// A trip to GitHub, from the first call.
struct Going {
    turn: u64,
    act: Act,
    name: String,
    organization: Option<String>,
    trip: Option<Trip>,
}

impl Default for Area {
    fn default() -> Self {
        Area {
            shown: Default::default(),
            servers: Servers::default(),
            returns: Returns::default(),
            at_door: false,
            sign_in: None,
            turn: 0,
            trip: None,
            guide: None,
            later: [false; 2],
            open: cloud::browse,
            wait: back::WAIT,
        }
    }
}

type Answer<'a> = Result<Json<'a>, CallError>;

fn wired<T: Wire>(got: Result<Json<'_>, impl Into<Trouble>>) -> Result<T, Trouble> {
    let json = got.map_err(Into::into)?;
    T::wire(json).ok_or_else(|| unread().into())
}

/// What an answer to a question says. `ask` is one that only reads, or a Test of `updated`'s version of a server.
/// None: it is no such question, or what it would add is only said when it is known.
pub fn told(ask: &Ask, updated: &str, got: Result<Json<'_>, Trouble>) -> Option<Heard> {
    Some(match ask {
        Ask::Show(What::Servers) => Heard::Servers(wired::<ServersOut>(got).map(|o| Servers {
            team: o.team,
            own: o.own,
            google: o.google,
        })),
        Ask::Show(What::SignIns) => Heard::SignIns(wired(got)),
        Ask::Show(What::Tailnet) => Heard::Tailnet(wired(got).ok()),
        Ask::Show(What::Hosts) => Heard::Hosts(wired::<HostsOut>(got).map(|o| o.apps)),
        Ask::Show(What::GitHub) => Heard::GitHub(wired(got)),
        Ask::Show(What::Items) => {
            let mut out: ItemsOut = wired(got).ok()?;
            out.items.retain(Item::token);
            Heard::Items(out.items)
        }
        Ask::Show(What::BotRepos) => {
            let out: BotsOut = wired(got).ok()?;
            let here = out.bots.into_iter().filter(|b| b.archived.is_none());
            let all = here.map(|b| {
                let id = BotId { machine: b.machine, project: b.project };
                (id, b.repos.into_iter().filter_map(|r| r.key).collect())
            });
            Heard::BotRepos(all.collect())
        }
        Ask::BotItems(bot) => {
            let mut out: ItemsOut = wired(got).ok()?;
            out.items.retain(Item::variable);
            Heard::BotItems(bot.clone(), out.items)
        }
        Ask::Test(place) => {
            let out = wired::<TestOut>(got).map(|t| Tested {
                machine: t.machine,
                error: t.result.error,
                sign_in: t.result.sign_in == Some(true),
                tools: t.result.tools.map(|t| t.len()),
                tailnet: t.result.via.as_deref() == Some("tailnet"),
            });
            let (place, updated) = (place.clone(), updated.to_owned());
            Heard::Tested { place, updated, out }
        }
        Ask::HostGuide(_) => Heard::Guide(wired(got)),
        Ask::HostRepos(h) => {
            let out = wired::<ReposOut>(got).map(|o| Repos {
                repos: o.repos,
                refused: o.refused,
                problem: o.problem,
            });
            Heard::Repos(h.clone(), out)
        }
        Ask::HostRules(repo) => {
            let out = wired::<RulesOut>(got).map(|o| Rules {
                branch: o.branch,
                blocking: o.blocking,
                said: o.said,
                open: o.train == "missing",
            });
            Heard::Rules(repo.clone(), out)
        }
        Ask::Open(bot) => {
            let out: PullsOut = wired(got).ok()?;
            let open = |p: &Pull| matches!(&*p.state, "open" | "draft");
            let open = out.prs.into_iter().filter(open).map(|p| p.repo).collect();
            Heard::Open(bot.clone(), open)
        }
        _ => return None,
    })
}

/// The call may never have been taken, or its answer was lost: nothing is known of what it is about.
fn lost(e: &CallError) -> bool {
    matches!(&*e.code, "offline" | "disconnected" | "timeout")
}

fn bots(bots: &[BotId]) -> String {
    let all: Vec<_> = bots.iter().map(crate::row::id_json).collect();
    format!("[{}]", all.join(","))
}

fn host(host: &str) -> String {
    Obj::new().str("host", host).end()
}

impl Set {
    /// A saved one as it is, to send again with a change.
    pub fn of(server: &Server) -> Self {
        let keep = |all: &[Value]| all.iter().map(Give::of).collect();
        let bots = server.bots.as_ref().filter(|_| server.team());
        Set {
            place: server.place(),
            enabled: server.enabled,
            roles: server.roles.clone(),
            transport: server.transport.clone(),
            env: keep(&server.env),
            headers: keep(&server.headers),
            bots: bots.map(|b| b.iter().map(BotId::from).collect()),
            integration: server.integration.clone(),
        }
    }

    fn pastes(&self) -> bool {
        let mut all = self.env.iter().chain(&self.headers);
        all.any(|v| matches!(v, Give::Paste { .. }))
    }

    /// `hub`: the workspace's own key, for what was typed here.
    fn json(&self, hub: &str) -> Result<String, Trouble> {
        let values = |all: &[Give]| -> Result<String, Trouble> {
            let all: Result<Vec<_>, _> = all.iter().map(|v| v.json(hub)).collect();
            Ok(format!("[{}]", all?.join(",")))
        };
        let t = &self.transport;
        let transport = Obj::new().str("type", &t.kind);
        let transport = match &t.command {
            Some(command) => {
                let args = t.args.iter().map(String::as_str);
                transport.str("command", command).strs("args", args)
            }
            None => transport.maybe(t.url.as_ref(), |o, url| o.str("url", url)),
        };
        let roles = Obj::new()
            .bool("lead", self.roles.lead)
            .bool("writers", self.roles.writers)
            .bool("reviewers", self.roles.reviewers);
        let read = self.integration.as_ref().map(|i| {
            let read = i.read.as_ref();
            Obj::new()
                .maybe(read, |o, all| o.strs("readTools", all.iter().map(String::as_str)))
                .end()
        });
        Ok(self
            .place
            .json()
            .bool("enabled", self.enabled)
            .raw("roles", &roles.end())
            .raw("transport", &transport.end())
            .raw("env", &values(&self.env)?)
            .raw("headers", &values(&self.headers)?)
            .maybe(self.bots.as_ref(), |o, b| o.raw("projects", &bots(b)))
            .maybe(read, |o, i| o.raw("integration", &i))
            .end())
    }
}

impl Give {
    fn of(v: &Value) -> Self {
        let name = v.name.clone();
        match (&*v.kind, &v.item) {
            ("vault", Some(item)) => Give::Vault {
                name,
                item: item.clone(),
                field: v.field.clone(),
                prefix: v.prefix.clone(),
            },
            ("plain", _) => Give::Plain {
                name,
                value: v.value.clone().unwrap_or_default(),
            },
            _ => Give::Keep(name),
        }
    }

    fn json(&self, hub: &str) -> Result<String, Trouble> {
        let of = |kind: &str, name: &str| Obj::new().str("kind", kind).str("name", name);
        Ok(match self {
            Give::Plain { name, value } => of("plain", name).str("value", value),
            Give::Keep(name) => of("keep", name),
            Give::Vault { name, item, field, prefix } => of("vault", name)
                .str("itemId", item)
                .maybe(field.as_ref(), |o, f| o.str("field", f))
                .maybe(prefix.as_ref(), |o, p| o.str("prefix", p)),
            Give::Paste { name, value, prefix } => {
                let sealed = keys::sealed(hub, "value", value).map_err(|why| Trouble {
                    message: format!("{name}: {}", why.message),
                    ..why
                })?;
                let prefix = (!prefix.is_empty()).then_some(prefix);
                of("paste", name)
                    .str("sealed", &sealed)
                    .maybe(prefix, |o, p| o.str("prefix", p))
            }
        }
        .end())
    }
}

type D<'a> = &'a mut dyn Desk<Area>;

impl Area {
    fn read(&mut self, desk: D, what: What) {
        if self.shown[what as usize].want().is_some() {
            Self::call(desk, what);
        }
    }

    fn call(desk: D, what: What) {
        let (tool, input) = match what {
            What::Servers => ("mcp_servers_get", r#"{"allProjects":true}"#),
            What::SignIns => ("sign_ins_get", "{}"),
            What::Tailnet => ("tailnet_get", "{}"),
            What::Hosts => ("host_app_get", "{}"),
            What::GitHub => ("github_app_get", "{}"),
            What::Items => ("vault_list", "{}"),
            What::BotRepos => ("project_get", "{}"),
            What::Agents => {
                let (path, body) = agents::list();
                return team(desk, path, body, Tag::AgentList);
            }
        };
        desk.call(tool, input, CALL_TIMEOUT, Tag::Read(what));
    }

    /// One read is over: the next, if it was wanted meanwhile.
    fn came(&mut self, desk: D, what: What) {
        if self.shown[what as usize].came().is_some() {
            Self::call(desk, what);
        }
    }

    /// Reads it again in a while, as something of it is under way.
    fn soon(&mut self, desk: D, what: What) {
        let (at, every) = match what {
            What::Tailnet => (0, TAILNET_EVERY),
            _ => (1, LEAVING_EVERY),
        };
        if self.shown[what as usize].on().is_some() && !std::mem::replace(&mut self.later[at], true)
        {
            desk.later(every, Tag::Again(what));
        }
    }

    fn act(desk: D, tool: &str, input: &str, within: Duration, act: Act) {
        desk.call(tool, input, within, Tag::Did(act));
    }

    // ---- Servers ----

    fn save(&mut self, desk: D, set: Set, then: Then, hub: &str) {
        match set.json(hub) {
            Ok(input) => {
                desk.call("mcp_server_set", &input, CALL_TIMEOUT, Tag::Saved(set.place, then));
            }
            Err(why) => desk.say(Heard::Saved(set.place, Err(why))),
        }
    }

    fn sealed(&mut self, desk: D, what: Sealing, hub: Result<BoxKey, Trouble>) {
        let hub = hub.map(|h| h.key);
        match what {
            Sealing::Save(set, then) => match hub {
                Ok(hub) => self.save(desk, set, then, &hub),
                Err(why) => desk.say(Heard::Saved(set.place, Err(why))),
            },
            Sealing::Google { key, config, turn } => {
                let sealed = hub.and_then(|hub| keys::sealed(&hub, "key", &key));
                match sealed {
                    Ok(sealed) => {
                        let config = Some(config.trim()).filter(|c| !c.is_empty());
                        let input = Obj::new()
                            .str("sealed", &sealed)
                            .maybe(config, |o, c| o.str("authConfigId", c))
                            .end();
                        desk.call("google_key_set", &input, KEY, Tag::KeySaved(turn));
                    }
                    Err(why) => self.step(desk, turn, Step::Key, Some(why)),
                }
            }
            Sealing::Host(app) => {
                let sealed = hub.and_then(|hub| keys::sealed(&hub, "key", &app.key));
                let act = Act::HostKey(app.host.clone());
                match sealed {
                    Ok(sealed) => {
                        let input = Obj::new()
                            .str("host", &app.host)
                            .str("appId", &app.app)
                            .maybe(app.key_id.as_ref(), |o, v| o.str("keyId", v))
                            .maybe(app.slug.as_ref(), |o, v| o.str("slug", v))
                            .maybe(app.redirect.as_ref(), |o, v| o.str("redirect", v))
                            .str("sealed", &sealed);
                        Self::act(desk, "host_app_key_set", &input.end(), SLOW, act);
                    }
                    Err(why) => desk.say(Heard::Did(act, Some(why))),
                }
            }
        }
    }

    fn test(&mut self, desk: D, place: Place) {
        let updated = self.server(&place).map(|s| s.updated.clone());
        let input = place.json().end();
        let tag = Tag::Tested(place, updated.unwrap_or_default());
        desk.call("mcp_server_test", &input, SLOW, tag);
    }

    fn server(&self, place: &Place) -> Option<&Server> {
        let mut all = self.servers.team.iter().chain(&self.servers.own);
        all.find(|s| s.place() == *place)
    }

    // ---- Signing in ----

    fn follow(&mut self, of: Of, me: String) -> u64 {
        self.turn += 1;
        self.sign_in = Some(Follow::new(self.turn, of, me));
        self.turn
    }

    fn step(&mut self, desk: D, turn: u64, step: Step, why: Option<Trouble>) {
        if let Some(f) = self.sign_in.as_mut().filter(|f| f.turn == turn) {
            f.now.step = step;
            f.now.why = why;
            desk.say(Heard::Signing(Some(f.now.clone())));
        }
    }

    /// Asks the workspace for the service's page.
    fn start(&mut self, desk: D, turn: u64, client: Option<String>) {
        let to = self.returns.open();
        let address = desk.address().to_owned();
        let Some(f) = self.sign_in.as_mut().filter(|f| f.turn == turn) else {
            return;
        };
        f.to = to.clone();
        let input = match &f.now.of {
            Of::Server(place) => place.json(),
            Of::Google(Some(server)) => Obj::new().str("server", server),
            Of::Google(None) => {
                // An older workspace keeps one account and knows neither word.
                let several = self.servers.google.as_ref().and_then(|g| g.several);
                let add = several.filter(|s| *s);
                Obj::new().maybe(add, |o, add| o.bool("add", add))
            }
        };
        let input = input
            .maybe((!address.is_empty()).then_some(address), |o, a| o.str("hubUrl", &a))
            .maybe(to, |o, to| o.str("returnTo", &to))
            .maybe(client, |o, c| o.raw("client", &c))
            .end();
        if matches!(f.now.of, Of::Server(_)) {
            desk.call("mcp_oauth_start", &input, SLOW, Tag::Started(turn));
        } else {
            desk.call("google_connect", &input, SLOW, Tag::GoogleStarted(turn));
        }
        self.step(desk, turn, Step::Starting, None);
        self.door(desk);
    }

    fn started(&mut self, desk: D, turn: u64, got: Answer<'_>) {
        let https = got.as_ref().is_err_and(|e| e.reason.as_deref() == Some("needs_https"));
        let out = match wired::<StartOut>(got) {
            Ok(out) => out,
            Err(why) => {
                let Some(f) = self.sign_in.as_mut().filter(|f| f.turn == turn) else {
                    return;
                };
                // The person's own app stays on show with what they typed.
                let back = f.client.as_ref().map_or(Step::Ready, |(step, _)| step.clone());
                f.now.https = https;
                return self.step(desk, turn, back, (!https).then_some(why));
            }
        };
        if let Some(url) = out.url {
            return self.wait(desk, turn, url, None);
        }
        let step = out.client.map(|c| {
            let step = Step::Client {
                redirect: out.redirect,
                issuer: sign_in::host_of(&c.issuer),
                known: c.known,
            };
            (step, c.box_key)
        });
        match (step, self.sign_in.as_mut().filter(|f| f.turn == turn)) {
            (Some((step, key)), Some(f)) => {
                f.client = Some((step.clone(), key));
                self.step(desk, turn, step, None);
            }
            (None, _) => self.step(desk, turn, Step::Ready, Some(unread().into())),
            _ => {}
        }
    }

    /// The service's page is known: it opens in the browser, and the sign-in is over once the workspace says so.
    fn wait(&mut self, desk: D, turn: u64, url: String, server: Option<String>) {
        let Some(f) = self.sign_in.as_mut().filter(|f| f.turn == turn) else {
            return;
        };
        f.wait(url, server, &self.servers);
        let host = f.host(&self.servers);
        self.open_page();
        self.step(desk, turn, Step::Waiting { host }, None);
        self.shown[What::Servers as usize].show(Some(()));
        // Read once more even when a read is on its way: that one may be from before the sign-in began.
        Self::call(desk, What::Servers);
    }

    /// Opens the page through this app's own address, so that only the browser opened here finishes the sign-in.
    fn open_page(&mut self) {
        let Some(f) = &self.sign_in else { return };
        let own = f.to.as_ref().and_then(|to| self.returns.start(to, &f.url));
        let page = own.as_deref().unwrap_or(&f.url);
        self.browse(page);
    }

    /// A page the workspace names, in the browser: a web address and nothing else that would start a program.
    fn browse(&self, page: &str) {
        if page.starts_with("https://") || page.starts_with("http://") {
            (self.open)(page);
        }
    }

    /// The servers say how the sign-in stands.
    fn move_on(&mut self, desk: D) {
        let Some(f) = self.sign_in.as_mut() else { return };
        let Some(out) = f.outcome(&self.servers) else { return };
        let (turn, of) = (f.turn, f.now.of.clone());
        match (out, of) {
            (Outcome::Waiting, _) => {
                // Whose page it is shows once the workspace has it.
                let host = f.host(&self.servers);
                let step = Step::Waiting { host };
                if f.now.step != step {
                    self.step(desk, turn, step, None);
                }
            }
            (Outcome::Failed(why), _) => {
                self.step(desk, turn, Step::Ready, Some(trouble("refused", why, "")));
            }
            (Outcome::Connected, Of::Google(_)) => self.step(desk, turn, Step::Done, None),
            (Outcome::Connected, Of::Server(place)) => {
                self.step(desk, turn, Step::Testing, None);
                // From its sign-in on a bot's server is the team's.
                let place = f_place(&self.servers, place);
                self.test(desk, place);
            }
        }
    }

    /// A thread waits for the browser as long as a sign-in does.
    fn door(&mut self, desk: D) {
        if self.at_door {
            return;
        }
        if let Some(port) = self.returns.port() {
            self.at_door = true;
            let next = port.next(self.wait);
            desk.aside("way back", Box::new(move || Tag::Knock(next())));
        }
    }

    // ---- GitHub ----

    fn trip(&mut self, desk: D, act: Act, name: String, organization: Option<String>) {
        // A new one ends the one that waits.
        self.end_trip(desk, Some(github::cancelled()));
        self.turn += 1;
        self.trip = Some(Going {
            turn: self.turn,
            act,
            name,
            organization,
            trip: None,
        });
        desk.call("github_app_get", "{}", CALL_TIMEOUT, Tag::TripGitHub(self.turn));
    }

    fn going(&mut self, turn: u64) -> Option<&mut Going> {
        self.trip.as_mut().filter(|g| g.turn == turn)
    }

    /// Over: `None` when it went well.
    fn end_trip(&mut self, desk: D, end: Option<github::End>) {
        if let Some(g) = self.trip.take() {
            let why = end.map(|e| trouble(e.code, e.line, ""));
            desk.say(Heard::Did(g.act, why));
        }
    }

    fn fail_trip(&mut self, desk: D, why: Trouble) {
        if let Some(g) = self.trip.take() {
            desk.say(Heard::Did(g.act, Some(why)));
        }
    }

    /// The workspace said what it has of GitHub: where the trip begins.
    fn set_off(&mut self, desk: D, turn: u64, got: Result<GitHub, Trouble>) {
        let Some(g) = self.going(turn) else { return };
        let got = match got {
            Ok(got) => got,
            Err(why) => return self.fail_trip(desk, why),
        };
        let account = g.act == Act::Account;
        if !account && github::there(&got) {
            desk.say(Heard::GitHub(Ok(got)));
            return self.end_trip(desk, None);
        }
        g.trip = match &got.app {
            Some(app) => Trip::to(app, &got.authorize, account),
            None if account => {
                let message = "This workspace has no GitHub App yet.";
                let fix = "An admin of the workspace creates it in Settings › Code hosts.";
                return self.fail_trip(desk, trouble("invalid", message, fix));
            }
            None => Trip::create(),
        };
        let Some(trip) = &g.trip else {
            let message = "fleetd couldn't listen on this computer for GitHub's answer.";
            let fix = "Try again; a firewall that blocks 127.0.0.1 stops it.";
            return self.fail_trip(desk, trouble("failed", message, fix));
        };
        if got.app.is_some() {
            return self.go(desk, turn);
        }
        let input = Obj::new()
            .str("name", &g.name)
            .maybe(g.organization.as_ref(), |o, org| o.str("organization", org))
            .str("redirect", &trip.redirect())
            .str("callback", &trip.callback())
            .end();
        desk.call("github_app_manifest", &input, SLOW, Tag::TripManifest(turn));
    }

    /// Opens its first page and waits at its port.
    fn go(&mut self, desk: D, turn: u64) {
        if let Some(url) = self.going(turn).and_then(|g| Some(g.trip.as_ref()?.url())) {
            (self.open)(&url);
            self.trip_door(desk, turn);
        }
    }

    fn trip_door(&mut self, desk: D, turn: u64) {
        let wait = self.wait;
        let Some(trip) = self.going(turn).and_then(|g| g.trip.as_ref()) else {
            return;
        };
        let left = trip.until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return self.end_trip(desk, Some(github::late()));
        }
        let next = trip.port().next(left.min(wait));
        desk.aside("GitHub", Box::new(move || Tag::TripKnock(turn, next())));
    }

    fn trip_knock(&mut self, desk: D, turn: u64, knock: Option<Knock>) {
        let trip = self.going(turn).and_then(|g| g.trip.as_mut());
        // The port was closed, or time ran out.
        let (Some(trip), Some(knock)) = (trip, knock) else {
            return self.trip_door(desk, turn);
        };
        match trip.knock(knock) {
            Next::Done => {}
            Next::Create(knock, code) => {
                let input = Obj::new().str("code", &code).end();
                desk.call("github_app_create", &input, SLOW, Tag::TripMade(turn, knock));
            }
            Next::Connect { knock, code, verifier, asked } => {
                let input = Obj::new()
                    .str("code", &code)
                    .maybe(verifier, |o, v| o.str("codeVerifier", &v))
                    .str("redirectUri", &trip.callback())
                    .end();
                let tag = Tag::TripConnected { trip: turn, knock, asked };
                desk.call("github_connect", &input, SLOW, tag);
            }
            Next::End(end) => return self.end_trip(desk, Some(end)),
        }
        self.trip_door(desk, turn);
    }
}

/// The team's of that name when the bot has none any more.
fn f_place(servers: &Servers, place: Place) -> Place {
    let own = servers.own.iter().any(|s| s.place() == place);
    if own { place } else { Place::team(&place.name) }
}

/// A request to a cloud workspace's own address, off this thread.
fn team(
    desk: D,
    path: String,
    body: Option<String>,
    tag: impl FnOnce(Result<Vec<u8>, Trouble>) -> Tag + Send + 'static,
) {
    let (home, address) = (desk.home().to_owned(), desk.address().to_owned());
    let run = move || tag(cloud::team(&home, &address, &path, body.as_deref()));
    desk.aside("workspace", Box::new(run));
}

/// The install page a cloud workspace made for this person: only over https, as it opens as it is.
fn page_of(body: &[u8]) -> Option<String> {
    let url = Json::parse(body)?.get("url")?.str()?.into_owned();
    url.starts_with("https://").then_some(url)
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: D, ask: Ask) {
        match ask {
            Ask::Show(what) => {
                if self.shown[what as usize].show(Some(())).is_some() {
                    Self::call(desk, what);
                }
            }
            Ask::Leave => {
                for shown in &mut self.shown {
                    shown.show(None);
                }
            }
            Ask::Save(set, then) if set.pastes() => {
                let tag = Tag::BoxKey(Box::new(Sealing::Save(set, then)));
                desk.call("vault_status", "{}", CALL_TIMEOUT, tag);
            }
            Ask::Save(set, then) => self.save(desk, set, then, ""),
            Ask::Remove(place) => {
                let input = place.json().end();
                desk.call("mcp_server_remove", &input, CALL_TIMEOUT, Tag::Removed(place));
            }
            Ask::Test(place) => self.test(desk, place),
            Ask::SignIn(place) => {
                let turn = self.follow(Of::Server(place), String::new());
                self.start(desk, turn, None);
            }
            Ask::Client { id, secret } => {
                let Some(f) = &self.sign_in else { return };
                let Some((step, key)) = &f.client else { return };
                let (turn, step) = (f.turn, step.clone());
                match keys::client(key, &id, &secret) {
                    Ok(client) => self.start(desk, turn, Some(client)),
                    Err(why) => self.step(desk, turn, step, Some(why)),
                }
            }
            Ask::Google { server, me } => {
                let turn = self.follow(Of::Google(server), me);
                self.start(desk, turn, None);
            }
            Ask::GoogleKey { key, config } => {
                let turn = self.follow(Of::Google(None), String::new());
                match keys::google(&key) {
                    Ok(key) => {
                        let tag = Tag::BoxKey(Box::new(Sealing::Google { key, config, turn }));
                        desk.call("vault_status", "{}", CALL_TIMEOUT, tag);
                        self.step(desk, turn, Step::Saving, None);
                    }
                    Err(why) => self.step(desk, turn, Step::Key, Some(why)),
                }
            }
            Ask::OpenAgain => {
                self.open_page();
                self.door(desk);
            }
            Ask::StopSignIn => {
                self.sign_in = None;
                desk.say(Heard::Signing(None));
            }
            Ask::ReturnPage(on) => {
                let input = Obj::new().bool("returnPage", on).end();
                Self::act(desk, "sign_ins_set", &input, CALL_TIMEOUT, Act::ReturnPage);
            }
            Ask::Https => Self::act(desk, "https_address_add", "{}", SLOW, Act::Https),
            Ask::TailnetOn => {
                Self::act(desk, "tailnet_connect", "{}", TAILNET, Act::TailnetOn);
            }
            Ask::TailnetOff => {
                Self::act(desk, "tailnet_disconnect", "{}", SLOW, Act::TailnetOff);
            }
            Ask::HostGuide(g) => {
                self.guide = Some(g.clone());
                let input = Obj::new()
                    .str("host", &g.host)
                    .maybe(g.name.as_ref(), |o, v| o.str("name", v))
                    .maybe(g.organization.as_ref(), |o, v| o.str("organization", v))
                    .maybe(g.redirect.as_ref(), |o, v| o.str("redirect", v))
                    .end();
                desk.call("host_app_guide", &input, CALL_TIMEOUT, Tag::Asked(Box::new(Ask::HostGuide(g))));
            }
            Ask::HostKey(mut app) => match keys::host(&app.key) {
                Ok(key) => {
                    app.key = key;
                    let tag = Tag::BoxKey(Box::new(Sealing::Host(app)));
                    desk.call("vault_status", "{}", CALL_TIMEOUT, tag);
                }
                Err(why) => desk.say(Heard::Did(Act::HostKey(app.host), Some(why))),
            },
            Ask::HostInstalled { host, id } => {
                let input = Obj::new().str("host", &host).str("installationId", &id);
                let act = Act::HostInstalled(host);
                Self::act(desk, "host_app_install", &input.end(), SLOW, act);
            }
            Ask::HostTest(h) => {
                Self::act(desk, "host_app_test", &host(&h), SLOW, Act::HostTest(h));
            }
            Ask::HostOff(h) => {
                desk.call("host_app_disconnect", &host(&h), SLOW, Tag::HostLeft(h));
            }
            Ask::BotItems(bot) => {
                let input = Obj::new().str("machineId", &bot.machine).str("projectId", &bot.project);
                desk.call("vault_list", &input.end(), CALL_TIMEOUT, Tag::Asked(Box::new(Ask::BotItems(bot))));
            }
            Ask::HostRepos(h) => {
                desk.call("host_app_repos", &host(&h), SLOW, Tag::Asked(Box::new(Ask::HostRepos(h))));
            }
            Ask::HostRules(repo) => {
                let input = Obj::new().str("repo", &repo).end();
                desk.call("host_app_rules", &input, SLOW, Tag::Asked(Box::new(Ask::HostRules(repo))));
            }
            Ask::Open(bot) => {
                let input = Obj::new().raw("projectRef", &crate::row::id_json(&bot)).end();
                desk.call("pr_list", &input, CALL_TIMEOUT, Tag::Asked(Box::new(Ask::Open(bot))));
            }
            Ask::HostPage(h) => {
                let body = Some(host(&h));
                let tag = move |got| Tag::Page(Act::HostPage(h), got);
                team(desk, "/hosts/v1/install".into(), body, tag);
            }
            Ask::GitHub { name, organization } => self.trip(desk, Act::GitHub, name, organization),
            Ask::Account => self.trip(desk, Act::Account, String::new(), None),
            Ask::StopGitHub => self.end_trip(desk, Some(github::cancelled())),
            Ask::GitHubTest => {
                Self::act(desk, "github_app_test", "{}", SLOW, Act::GitHubTest);
            }
            Ask::GitHubOff => {
                Self::act(desk, "github_app_remove", "{}", SLOW, Act::GitHubOff);
            }
            Ask::AccountOff => {
                Self::act(desk, "github_disconnect", "{}", SLOW, Act::AccountOff);
            }
            Ask::GitHubPage => {
                let tag = |got| Tag::Page(Act::GitHubPage, got);
                team(desk, "/github/v1/install".into(), Some("{}".into()), tag);
            }
            Ask::Agent(ask) => match agents::request(&ask) {
                Some((path, body)) => {
                    team(desk, path, Some(body), move |got| Tag::AgentDid(ask, got));
                }
                None => desk.say(Heard::Agent(ask, Err(agents::odd()))),
            },
        }
    }

    fn answer(&mut self, desk: D, tag: Tag, got: Answer<'_>) {
        match tag {
            Tag::Read(what) => {
                self.heard(desk, what, got);
                self.came(desk, what);
            }
            Tag::BoxKey(what) => self.sealed(desk, *what, wired(got)),
            Tag::Saved(place, then) => {
                let out = wired::<SetOut>(got).map(|o| Box::new(o.server));
                let there = out.as_ref().ok().map(|s| s.place());
                desk.say(Heard::Saved(place, out));
                self.read(desk, What::Servers);
                match (there, then) {
                    (Some(place), Then::SignIn) => self.ask(desk, Ask::SignIn(place)),
                    (Some(place), Then::Test) => self.test(desk, place),
                    _ => {}
                }
            }
            Tag::Removed(place) => {
                desk.say(Heard::Removed(place, got.err().map(Into::into)));
                self.read(desk, What::Servers);
            }
            Tag::Tested(place, updated) => {
                let of = Of::Server(place.clone());
                Self::tell(desk, &Ask::Test(place), &updated, got);
                // The workspace keeps a test that failed, and drops it once one passes.
                self.read(desk, What::Servers);
                let testing = |f: &&Follow| f.now.step == Step::Testing && f.now.of.name() == of.name();
                if let Some(turn) = self.sign_in.as_ref().filter(testing).map(|f| f.turn) {
                    self.step(desk, turn, Step::Done, None);
                }
            }
            Tag::Started(turn) => self.started(desk, turn, got),
            Tag::GoogleStarted(turn) => match wired::<GoogleOut>(got) {
                Ok(out) => {
                    let server = out.server.unwrap_or_else(|| "google".into());
                    self.wait(desk, turn, out.url, Some(server));
                }
                Err(why) => {
                    // The key may have stopped working since it was saved: the next read says so.
                    self.step(desk, turn, Step::Ready, Some(why));
                    self.read(desk, What::Servers);
                }
            },
            Tag::KeySaved(turn) => match got {
                Ok(_) => {
                    self.step(desk, turn, Step::Ready, None);
                    self.read(desk, What::Servers);
                }
                Err(why) => self.step(desk, turn, Step::Key, Some(why.into())),
            },
            Tag::Did(act) => self.did(desk, act, got),
            Tag::HostLeft(h) => {
                let why = match wired::<LeftOut>(got) {
                    Ok(out) => {
                        let line = out.app.and_then(|a| a.leaving).map(|l| l.said);
                        let left = Left {
                            done: out.done,
                            said: out.said,
                            line,
                            uninstall: out.uninstall,
                        };
                        desk.say(Heard::HostLeft(h.clone(), left));
                        None
                    }
                    Err(why) => Some(why),
                };
                desk.say(Heard::Did(Act::HostOff(h), why));
                self.read(desk, What::Hosts);
            }
            Tag::Asked(ask) if matches!(&*ask, Ask::HostGuide(g) if self.guide.as_ref() != Some(g)) => {}
            Tag::Asked(ask) => Self::tell(desk, &ask, "", got),
            Tag::Finished(knock) => {
                let (title, line) = match wired::<FinishOut>(got) {
                    Ok(said) => (said.title, said.text),
                    Err(why) => {
                        let line = format!("{} Go back to fleetd to try again.", why.message);
                        ("Not signed in".into(), line)
                    }
                };
                knock.say(("200 OK", &title, &line));
                self.read(desk, What::Servers);
            }
            Tag::TripGitHub(turn) => self.set_off(desk, turn, wired(got)),
            Tag::TripManifest(turn) => {
                let form = wired::<ManifestOut>(got);
                let Some(trip) = self.going(turn).and_then(|g| g.trip.as_mut()) else {
                    return;
                };
                match form {
                    Ok(form) => {
                        trip.manifest(&form.post, &form.manifest);
                        self.go(desk, turn);
                    }
                    Err(why) => self.end_trip(desk, Some(github::refused(&why.message))),
                }
            }
            Tag::TripMade(turn, knock) => {
                let made = wired::<CreateOut>(got);
                let trip = self.going(turn).and_then(|g| g.trip.as_mut());
                match (made, trip) {
                    (Ok(made), Some(trip)) => {
                        trip.made(knock, &made.app, made.install.as_deref());
                    }
                    // Cancelled here meanwhile: the App is there all the same, and the next trip installs it.
                    (Ok(_), None) => drop(github::not(knock, github::cancelled())),
                    (Err(why), _) => {
                        let why = github::refused(&why.message);
                        github::not(knock, why.clone());
                        if self.going(turn).is_some() {
                            self.end_trip(desk, Some(why));
                        }
                    }
                }
                self.read(desk, What::GitHub);
            }
            Tag::TripConnected { trip, knock, asked } => {
                let why = got.err().map(|e| e.message);
                let end = github::connected(knock, asked, why.as_deref());
                if self.going(trip).is_none() {
                    // Stopped here, finished there: it counts.
                } else if end.is_some() || self.going(trip).is_some_and(|g| g.act == Act::Account) {
                    self.end_trip(desk, end);
                } else {
                    // The install it just made: read now, so its repositories show at once.
                    desk.call("github_app_test", "{}", SLOW, Tag::TripTested(trip));
                }
                self.read(desk, What::GitHub);
            }
            Tag::TripTested(turn) => {
                if self.going(turn).is_some() {
                    self.end_trip(desk, None);
                }
                self.read(desk, What::GitHub);
            }
            Tag::Again(_)
            | Tag::Page(..)
            | Tag::Knock(_)
            | Tag::TripKnock(..)
            | Tag::AgentList(_)
            | Tag::AgentDid(..) => {}
        }
    }

    fn back(&mut self, desk: D, tag: Tag) {
        match tag {
            Tag::Again(what) => {
                self.later[usize::from(what != What::Tailnet)] = false;
                self.read(desk, what);
            }
            Tag::Knock(knock) => {
                self.at_door = false;
                if let Some(knock) = knock.and_then(|k| self.returns.knock(k)) {
                    let input = Obj::new().str("returned", &format!("?{}", knock.query)).end();
                    desk.call("oauth_finish", &input, SLOW, Tag::Finished(knock));
                }
                self.door(desk);
            }
            Tag::TripKnock(turn, knock) => self.trip_knock(desk, turn, knock),
            Tag::Page(act, got) => {
                let why = match got.map(|body| page_of(&body)) {
                    Ok(Some(url)) => {
                        (self.open)(&url);
                        None
                    }
                    Ok(None) => Some(agents::odd()),
                    Err(why) => Some(why),
                };
                desk.say(Heard::Did(act, why));
            }
            Tag::AgentList(got) => {
                desk.say(Heard::Agents(got.and_then(|body| agents::read(&body))));
                self.came(desk, What::Agents);
            }
            Tag::AgentDid(ask, got) => {
                let out = got.and_then(|body| agents::did(&ask, &body));
                desk.say(Heard::Agent(ask, out));
                self.read(desk, What::Agents);
            }
            _ => {}
        }
    }

    fn event(&mut self, desk: D, kind: &str, _: Json<'_>) {
        match kind {
            // A sign-in began, ended or failed, or a server went.
            "mcp.oauth" => self.read(desk, What::Servers),
            "people.changed" => self.read(desk, What::GitHub),
            "vault.changed" => self.read(desk, What::Items),
            _ => {}
        }
    }

    fn connected(&mut self, desk: D, _: bool) {
        for what in EVERY {
            self.read(desk, what);
        }
    }
}

impl Area {
    fn heard(&mut self, desk: D, what: What, got: Answer<'_>) {
        // What it was last stands while nobody knows better; a workspace without it refuses the call.
        if what == What::Tailnet && got.as_ref().is_err_and(lost) {
            return;
        }
        let Some(it) = told(&Ask::Show(what), "", got.map_err(Into::into)) else { return };
        let mut fresh = false;
        match &it {
            Heard::Servers(Ok(now)) => {
                self.servers = now.clone();
                fresh = true;
            }
            Heard::Tailnet(Some(now)) => {
                use TailnetIs::{Approve, Login, Starting};
                if matches!(now.status, Login | Approve | Starting) {
                    self.soon(desk, What::Tailnet);
                }
            }
            Heard::Hosts(Ok(all)) if all.iter().any(|a| a.state == HostIs::Disconnecting) => {
                self.soon(desk, What::Hosts);
            }
            _ => {}
        }
        desk.say(it);
        if fresh {
            self.move_on(desk);
        }
    }

    fn tell(desk: D, ask: &Ask, updated: &str, got: Answer<'_>) {
        if let Some(it) = told(ask, updated, got.map_err(Into::into)) {
            desk.say(it);
        }
    }

    fn did(&mut self, desk: D, act: Act, got: Answer<'_>) {
        let what = match &act {
            Act::ReturnPage | Act::Https => What::SignIns,
            Act::TailnetOn | Act::TailnetOff => What::Tailnet,
            Act::HostKey(_) | Act::HostInstalled(_) | Act::HostTest(_) => What::Hosts,
            _ => What::GitHub,
        };
        match (&act, &got) {
            (Act::TailnetOn, Ok(json)) => {
                if let Some(url) = Tailnet::wire(*json).and_then(|t| t.login) {
                    self.browse(&url);
                }
            }
            (Act::GitHubOff, Ok(json)) => {
                if let Some(out) = RemoveOut::wire(*json) {
                    desk.say(Heard::GitHubLeft(out.settings));
                }
            }
            (Act::AccountOff, Ok(json)) => {
                let revoked = DisconnectOut::wire(*json).is_some_and(|o| o.revoked);
                desk.say(Heard::AccountLeft(revoked));
            }
            _ => {}
        }
        desk.say(Heard::Did(act, got.err().map(Into::into)));
        self.read(desk, what);
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "github_app_create",
    "github_app_get",
    "github_app_manifest",
    "github_app_remove",
    "github_app_test",
    "github_connect",
    "github_disconnect",
    "google_connect",
    "google_key_set",
    "host_app_disconnect",
    "host_app_get",
    "host_app_guide",
    "host_app_install",
    "host_app_key_set",
    "host_app_repos",
    "host_app_rules",
    "host_app_test",
    "https_address_add",
    "mcp_oauth_start",
    "mcp_server_remove",
    "mcp_server_set",
    "mcp_server_test",
    "mcp_servers_get",
    "oauth_finish",
    "pr_list",
    "project_get",
    "sign_ins_get",
    "sign_ins_set",
    "tailnet_connect",
    "tailnet_disconnect",
    "tailnet_get",
    "vault_list",
    "vault_status",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    wires::shapes()
}
