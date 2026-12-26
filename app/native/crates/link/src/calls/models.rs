//! The AI providers with their plans and keys, the endpoints a person added, the default models and those bots may use,
//! presets and the recommended setup. What a person types that nobody may see again is in `keys.rs`.

pub mod keys;

use std::time::Duration;

use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::shapes::{PersonRef, StopIn};
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

/// A test of a key, an endpoint or a model waits on the provider.
const TEST: Duration = Duration::from_secs(120);
/// A first Connect may download Tailscale, start it and wait for its page.
const TAILNET: Duration = Duration::from_secs(180);
/// How often what is under way is read again: a lead that switches, a sign-in at Tailscale.
const SWITCHING: Duration = Duration::from_secs(3);
const SIGNING: Duration = Duration::from_secs(2);
/// A plan's room moves with the work on it.
const ROOM: Duration = Duration::from_secs(60);

/// The companies whose models fleetd runs by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Company {
    Claude,
    Google,
    Xai,
    Openai,
}

impl Company {
    pub const ALL: [Company; 4] = [
        Company::Claude,
        Company::Google,
        Company::Xai,
        Company::Openai,
    ];
    /// The hub's word for it.
    pub fn id(self) -> &'static str {
        match self {
            Company::Claude => "claude",
            Company::Google => "google",
            Company::Xai => "xai",
            Company::Openai => "openai",
        }
    }
    pub fn of(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|c| c.id() == id)
    }
    /// The first word of the calls on its key.
    fn key(self) -> &'static str {
        match self {
            Company::Claude => "claude_hub_api",
            Company::Google => "gemini_key",
            Company::Xai => "xai_key",
            Company::Openai => "openai_key",
        }
    }
}

/// One thing the pages show.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Read {
    /// A person's own plans at a company, and what work runs on.
    Accounts(Company),
    /// The workspace's key and where else it is signed in; Claude's comes with its accounts.
    Status(Company),
    Usage,
    /// The companies' models, on and off.
    Available,
    /// The workspace's default models, or a bot's.
    Picks(Option<BotId>),
    Setups,
    /// What turning a setup on, or the one that is on off, would change.
    Preview(Option<String>),
    /// What a preset can be made of.
    Catalog,
    Presets,
    Endpoints,
    EndpointModels(String),
    Tailnet,
}

#[derive(Debug)]
pub enum Ask {
    /// What is on show from now on, kept fresh until the next `Show`: what wasn't on show before is read now.
    Show(Vec<Read>),
    Do(Act),
    /// What holds something typed that nobody may see again, and the sign-ins.
    Typed(keys::Ask),
}

/// Something changed for good, or tested. It comes back in `Heard::Did`, so the page knows what was meant.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    /// Whether members' work may run on the workspace's keys.
    Members(bool),
    Test(Company, Whose),
    RemoveKey(Company),
    /// Signs a person's own plan out; the account, where there can be several.
    RemoveAccount(Company, Option<String>),
    /// Lifts the usage pauses on a machine.
    Resume(String),
    /// `None`: the workspace's, for a bot.
    Pick(Option<BotId>, Part, Option<Pick>),
    Model {
        id: String,
        fast: bool,
        on: bool,
    },
    /// A model by its ID, tested first.
    AddModel(Company, String),
    RemoveModel(String),
    /// Turns a setup on, or off with `None`; the rules it may replace.
    Setup(Option<String>, Vec<String>),
    AddPreset(Preset),
    RenamePreset(String, String),
    DeletePreset(String),
    TestEndpoint(String),
    RemoveEndpoint(String),
    EndpointModel(String, String, Edit),
    AddEndpointModel(String, String, u64),
    RemoveEndpointModel(String, String),
    Tailnet,
    /// A saved key, token or endpoint: asked for with `Ask::Typed` alone.
    Key(Company),
    Token,
    Endpoint(Option<String>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Whose {
    Mine,
    Workspace,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    Leads,
    Agents,
}

impl Part {
    fn as_str(self) -> &'static str {
        match self {
            Part::Leads => "leads",
            Part::Agents => "agents",
        }
    }
}

/// Which model thinks.
#[derive(Clone, Debug, PartialEq)]
pub enum Pick {
    Auto,
    Model(Pin),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Pin {
    pub model: String,
    pub level: Effort,
    pub speed: Option<Speed>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Edit {
    On(bool),
    /// How much it reads at once, which also switches it on.
    Context(u64),
    /// `None`: those its endpoint says.
    Levels(Option<Vec<Effort>>),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Accounts(Company, Result<Box<Accounts>, Trouble>),
    Status(Company, Result<Status, Trouble>),
    Usage(Result<Usage, Trouble>),
    Available(Result<Available, Trouble>),
    Picks(Option<BotId>, Result<Box<Picks>, Trouble>),
    Setups(Result<Setups, Trouble>),
    Preview(Option<String>, Result<Box<Preview>, Trouble>),
    Catalog(Result<Catalog, Trouble>),
    Presets(Result<Vec<Preset>, Trouble>),
    Endpoints(Result<Endpoints, Trouble>),
    EndpointModels(String, Result<Vec<EndpointModel>, Trouble>),
    /// One as it is now, after something changed on it.
    Endpoint(Box<Endpoint>),
    Tailnet(Option<Tailnet>),
    Did(Act, Result<Done, Trouble>),
    SignIn(Company, keys::Step),
}

/// What there is to say of a thing done, besides the lists that were heard again before it.
#[derive(Clone, Debug, PartialEq)]
pub enum Done {
    Plain,
    Said(String),
    Tested(Test),
    /// An endpoint, or a model on it: tested and saved, or what is wrong and with which field.
    Tried(Tried),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Tried {
    Saved(String),
    Failed(Failure),
    /// It lists no models: name one to test it with.
    NeedsModel,
}

pub enum Tag {
    Read(Read),
    /// Time to read it again.
    Again(Read),
    Did(Act),
    /// A step of the sign-in with that number, or time for the next.
    SignIn(u32, keys::Back),
}

wire! {
    /// What a company's work runs on, a person's and the leads'.
    Accounts = "ModelAccountsGetOutput" {
        key "hubApi": Option<Key>,
        leads "leadsRunOn": RunsOn,
        me "me": Option<Mine>,
        /// Whose plans work may run on, by name; Claude's alone says.
        people "people": Vec<Somebody>,
        settings "settings": Members,
    }
    Somebody = "PersonClaude" { person "person": PersonRef }
    /// The workspace's key: where it is kept, never what it is.
    Key = "" { endpoint "endpoint": Option<String>, test "lastTest": Option<Test>, on "sealedOn": Vec<Sealed> }
    Sealed = "ClaudeSealedOn" { machine "machineId": String }
    Test = "ClaudeTest" { at "at": Time, error "error": Option<String>, machine "machineId": String, ok "ok": bool }
    Members = "ClaudeSettings" { use_key "membersUseHubApi": bool }
    Mine = "PersonModel" {
        accounts "accounts": Option<Vec<Account>>,
        may_use_key "mayUseHubApi": bool,
        person "person": PersonRef,
        runs_on "runsOn": RunsOn,
        plan "subscription": Option<Plan>,
    }
    Plan = "ModelSubscription" { test "lastTest": Option<Test>, plan "plan": Option<String>, on "sealedOn": Vec<Sealed> }
    Account = "ClaudeAccountRow" {
        of "account": Of,
        test "lastTest": Option<Test>,
        limited "limited": bool,
        until "limitedUntil": Option<Time>,
        plan "plan": Option<String>,
        /// What is left of it, in percent.
        room "room": Option<f64>,
    }
    /// The workspace's key, or a person's own plan.
    Of = "ClaudeAccount" { kind "kind": String, person "personId": Option<String>, account "accountId": Option<String> }
    RunsOn = "ClaudeRunsOn" {
        kind "kind": String,
        account "account": Option<Of>,
        message "message": Option<String>,
        fix "fix": Option<String>,
    }
    Google = "AntigravityStatusOutput" { bots "keyIn": Vec<BotId>, machines "machines": Vec<Login>, key "teamKey": Option<Key> }
    Login = "AntigravityMachine" { machine "machineId": String, signed_in "signedIn": Option<String> }
    Keyed = "OpenaiStatusOutput" { bots "keyIn": Vec<BotId>, key "teamKey": Option<Key> }

    Usage = "UsageStatusOutput" { machines "machines": Vec<Paused> }
    Paused = "UsageStatus" { machine "machineId": String, accounts "accounts": Vec<AccountUse> }
    AccountUse = "UsageAccount" { of "account": Of, breaker "breaker": Breaker }
    Breaker = "UsageBreaker" {
        state "state": BreakerState,
        until "until": Option<Time>,
        check "checkAt": Option<Time>,
        message "message": Option<String>,
        /// No limit that resets: only a person ends it.
        stop "stop": Option<StopIn>,
    }

    Available = "AiModelsGetOutput" { can_edit "canEdit": bool, companies "companies": Vec<Offers>, next "next": Option<String> }
    Offers = "AiModelsCompany" { company "company": String, connected "connected": bool, models "models": Vec<Entry> }
    Entry = "AiModelsEntry" {
        id "id": String,
        name "name": String,
        on "enabled": bool,
        fast "fast": bool,
        /// Added by its ID.
        custom "custom": bool,
        /// A pick is still on it.
        pinned "pinned": bool,
        used_by "usedBy": Vec<String>,
        refused "refused": Option<String>,
        ultrafast_as_fast "ultrafastAsFast": bool,
    }

    Picks = "AiPicksGetOutput" {
        leads "leads": Pick,
        agents "agents": Pick,
        auto_lead "autoLead": Option<Ref>,
        bot "bot": Option<BotPicks>,
        restarting "leadRestarting": bool,
        running "leadRunning": Option<Ref>,
        switch_error "leadSwitchError": Option<String>,
        lost "lost": Vec<Lost>,
        models "models": Vec<Model>,
    }
    BotPicks = "AiBotPicks" { leads "leads": Option<Pick>, agents "agents": Option<Pick> }
    PickIn = "AiPick" { auto "auto": bool, model "model": Option<String>, level "reasoning": Option<Effort>, fast "fast": bool, ultrafast "ultrafast": bool }
    Ref = "AiModelRef" { model "model": String, fast "fast": bool, ultrafast "ultrafast": bool }
    /// What a pick was on before that was removed.
    Lost = "AiPickLost" { bot "bot": bool, part "part": String, was "was": String }
    Model = "AiModel" {
        id "id": String,
        name "name": String,
        company "company": String,
        on "connection": Option<On>,
        level "defaultEffort": Effort,
        levels "efforts": Vec<Effort>,
        /// An older hub's own entry for a model's fast mode.
        fast "fast": bool,
        speeds "speeds": Vec<Speed>,
        off "off": bool,
        refused "refused": Option<String>,
    }
    /// The endpoint a model is on, and its ID there.
    On = "AiModelConnection" { id "id": String, name "name": String, model "model": String, maker "maker": Option<String> }

    Setups = "AiSetupsGetOutput" { can_edit "canEdit": bool, all "setups": Vec<Setup>, on "on": Option<SetupOn> }
    Setup = "AiSetup" {
        id "id": String,
        companies "companies": Vec<String>,
        lead "lead": SetupModel,
        agents "agents": Vec<SetupModel>,
        reviews "reviews": Vec<SetupModel>,
        reviewed "reviewed": String,
        rules "rules": Vec<String>,
    }
    SetupModel = "AiSetupModel" { company "company": String, model "model": String, name "name": String }
    SetupOn = "AiSetupOn" { setup "setup": Setup, drift "drift": Vec<String>, newer "newer": bool }
    Preview = "AiSetupPreviewOutput" {
        leads "leads": Option<Change>,
        agents "agents": Option<Change>,
        on "switchedOn": Vec<SetupModel>,
        own "ownPicks": Vec<OwnPick>,
        adds "adds": Vec<Lines>,
        removes "removes": Vec<Lines>,
        conflicts "conflicts": Vec<Conflict>,
        /// Why its rules don't fit.
        full "full": Option<String>,
    }
    Change = "AiSetupChange" { from "from": String, to "to": String }
    OwnPick = "AiSetupOwnPick" { bot "bot": String, parts "parts": Vec<String> }
    Lines = "AiSetupLines" { of "where": String, lines "lines": Vec<String>, hidden "hidden": Option<u32> }
    Conflict = "AiSetupConflict" { id "id": String, text "text": String, of "where": Vec<String> }

    Catalog = "AiChipCatalogOutput" { models "models": Vec<Chip> }
    Chip = "AiChipModel" { model "model": String, name "name": String, on "connection": Option<On>, levels "efforts": Vec<Effort>, speeds "speeds": Vec<Speed> }
    PresetsIn = "AiPresetsGetOutput" { all "presets": Vec<Preset> }
    Preset = "AiPreset" { name "name": String, model "model": String, level "effort": Option<Effort>, speed "speed": Option<Speed> }

    Endpoints = "AiConnectionsGetOutput" { can_edit "canEdit": bool, all "connections": Vec<Endpoint> }
    Endpoint = "AiConnection" {
        id "id": String,
        name "name": String,
        address "address": String,
        has_key "hasKey": bool,
        /// Those that are on, and a few more.
        models "models": Vec<EndpointModel>,
        missing_on "missingOn": Vec<String>,
        problem "problem": Option<Problem>,
        tested "testedAt": Time,
    }
    Problem = "AiConnectionProblem" { kind "kind": ProblemKind, since "since": Time, until "until": Option<Time>, text "text": String }
    EndpointModel = "AiConnectionModel" {
        id "id": String,
        name "name": String,
        on "enabled": bool,
        maker "maker": Option<String>,
        context "context": Option<u64>,
        levels "efforts": Vec<Effort>,
        /// What its endpoint says it takes, when it does.
        said "effortsSaid": Option<Vec<Effort>>,
        set "effortsSet": bool,
        gone "gone": bool,
        typed "typed": bool,
        tools "tools": Option<bool>,
        price "price": Option<Price>,
        varies "priceVaries": bool,
        used_by "usedBy": Vec<String>,
    }
    Price = "AiConnectionPrice" { input "input": f64, output "output": f64 }
    EndpointModels = "AiConnectionModelsGetOutput" { models "models": Vec<EndpointModel> }
    EndpointNow = "AiConnectionModelSetOutput" { endpoint "connection": Endpoint }
    TriedIn = "AiConnectionTried" { endpoint "connection": Option<Endpoint>, failure "failure": Option<Failure>, needs_model "needsModel": bool }
    Failure = "AiConnectionFailure" { at "at": FailedAt, text "text": String }

    Tailnet = "TailnetState" { status "status": TailnetStatus, login "loginUrl": Option<String>, problem "problem": Option<String> }
    Tested = "ClaudeAccountTestOutput" { test "test": Test }
}

names! {
    Effort = "Effort" { Low "low", Medium "medium", High "high", Xhigh "xhigh", Max "max" }
    Speed = "AiSpeed" { Fast "fast", Ultrafast "ultrafast" }
    BreakerState = "BreakerState" { Open "open", Closed "closed" }
    ProblemKind = "AiConnectionTrouble" { Key "key", Credit "credit", Limit "limit", Unreachable "unreachable" }
    FailedAt = "AiConnectionFailureAt" { Address "address", Key "key", Model "model", Context "context" }
    TailnetStatus = "TailnetStatus" {
        Off "off", Starting "starting", Login "login", Approve "approve", Connected "connected", Failed "failed"
    }
}

/// A company's key, and who is signed in to it without one.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    pub key: Option<Key>,
    /// The bots with a key of their own.
    pub bots: Vec<BotId>,
    /// The machines signed in by themselves: which, and with what.
    pub machines: Vec<(String, String)>,
}

impl Of {
    pub fn workspace(&self) -> bool {
        self.kind == "hub"
    }
    /// What tells one of a person's accounts from the others.
    pub fn slot(&self) -> &str {
        let slot = self.account.as_ref().or(self.person.as_ref());
        slot.map_or("hub", |s| s)
    }
}

impl RunsOn {
    /// Each machine's own sign-in.
    pub fn machine(&self) -> bool {
        self.kind == "machine_login"
    }
    pub fn account(&self) -> Option<&Of> {
        self.account.as_ref().filter(|_| self.kind == "account")
    }
    /// Why it runs on nothing.
    pub fn refused(&self) -> Option<Trouble> {
        (self.kind == "refused").then(|| Trouble {
            message: self.message.clone().unwrap_or_default(),
            fix: self.fix.clone(),
            ..Trouble::default()
        })
    }
}

impl Effort {
    pub const ALL: [Effort; 5] = [
        Effort::Low,
        Effort::Medium,
        Effort::High,
        Effort::Xhigh,
        Effort::Max,
    ];
    fn rank(&self) -> usize {
        Self::ALL.iter().position(|e| e == self).unwrap_or(2)
    }
    /// The highest of `taken` at or below this one, else the lowest taken.
    pub fn nearest(&self, taken: &[Effort]) -> Effort {
        let below = taken.iter().filter(|e| e.rank() <= self.rank());
        let best = below.max_by_key(|e| e.rank()).or(taken.first());
        best.unwrap_or(self).clone()
    }
}

fn speed(fast: bool, ultrafast: bool) -> Option<Speed> {
    match (ultrafast, fast) {
        (true, _) => Some(Speed::Ultrafast),
        (_, true) => Some(Speed::Fast),
        _ => None,
    }
}

impl Ref {
    pub fn speed(&self) -> Option<Speed> {
        speed(self.fast, self.ultrafast)
    }
}

impl Wire for Pick {
    fn wire(j: Json<'_>) -> Option<Self> {
        let p = PickIn::wire(j)?;
        if p.auto {
            return Some(Pick::Auto);
        }
        Some(Pick::Model(Pin {
            model: p.model?,
            level: p.level.unwrap_or(Effort::High),
            speed: speed(p.fast, p.ultrafast),
        }))
    }
    fn shape() -> Shape {
        PickIn::shape()
    }
}

impl Pick {
    fn json(&self) -> String {
        match self {
            Pick::Auto => Obj::new().bool("auto", true).end(),
            Pick::Model(p) => {
                let o = Obj::new().str("model", &p.model);
                o.str("reasoning", p.level.as_str())
                    .maybe(p.speed.as_ref(), |o, s| o.bool(s.as_str(), true))
                    .end()
            }
        }
    }
}

#[derive(Default)]
pub struct Area {
    shown: Vec<(Read, Reading)>,
    /// Those with a time to be read again at.
    waits: Vec<Read>,
    going: Option<keys::Going>,
    /// How many sign-ins were started.
    runs: u32,
}

impl Area {
    fn call(desk: &mut dyn Desk<Self>, read: &Read) {
        let company = |c: &Company| Obj::new().str("provider", c.id()).end();
        let none = String::from("{}");
        let (tool, input) = match read {
            Read::Accounts(Company::Claude) => ("claude_accounts_get", none),
            Read::Accounts(c) => ("model_accounts_get", company(c)),
            Read::Status(Company::Google) => ("antigravity_status", none),
            Read::Status(Company::Xai) => ("xai_status", none),
            Read::Status(_) => ("openai_status", none),
            Read::Usage => ("usage_status", none),
            Read::Available => ("ai_models_get", none),
            Read::Picks(bot) => ("ai_picks_get", of(bot.as_ref()).end()),
            Read::Setups => ("ai_setups_get", none),
            Read::Preview(id) => ("ai_setup_preview", setup(id.as_deref()).end()),
            Read::Catalog => ("ai_chip_catalog", none),
            Read::Presets => ("ai_presets_get", none),
            Read::Endpoints => ("ai_connections_get", none),
            Read::EndpointModels(id) => ("ai_connection_models_get", endpoint(id).end()),
            Read::Tailnet => ("tailnet_get", none),
        };
        desk.call(tool, &input, CALL_TIMEOUT, Tag::Read(read.clone()));
    }

    /// Reads again what is on show and changed.
    fn again(&mut self, desk: &mut dyn Desk<Self>, changed: impl Fn(&Read) -> bool) {
        for (read, reading) in &mut self.shown {
            if changed(read) && reading.want() {
                Self::call(desk, read);
            }
        }
    }

    fn after(&mut self, desk: &mut dyn Desk<Self>, time: Duration, read: Read) {
        if !self.waits.contains(&read) {
            self.waits.push(read.clone());
            desk.later(time, Tag::Again(read));
        }
    }

    fn act(desk: &mut dyn Desk<Self>, act: Act) {
        let mut time = CALL_TIMEOUT;
        let mut test = |input: Obj| {
            time = TEST;
            input.end()
        };
        let own: String;
        let (tool, input) = match &act {
            Act::Members(on) => (
                "claude_settings_set",
                Obj::new().bool("membersUseHubApi", *on).end(),
            ),
            Act::Test(Company::Claude, whose) => {
                let target = match whose {
                    Whose::Mine => "mine",
                    Whose::Workspace => "hub_api",
                };
                (
                    "claude_account_test",
                    test(Obj::new().str("account", target)),
                )
            }
            Act::Test(c, _) => {
                own = format!("{}_test", c.key());
                (own.as_str(), test(Obj::new()))
            }
            Act::RemoveKey(c) => {
                own = format!("{}_remove", c.key());
                (own.as_str(), Obj::new().end())
            }
            Act::RemoveAccount(c, account) => {
                let input = Obj::new().maybe(account.as_deref(), |o, id| o.str("accountId", id));
                match c {
                    Company::Claude => ("claude_subscription_remove", input.end()),
                    _ => ("model_signin_remove", input.str("provider", c.id()).end()),
                }
            }
            Act::Resume(machine) => ("usage_resume", Obj::new().str("machineId", machine).end()),
            Act::Pick(bot, part, pick) => {
                let pick = pick.as_ref().map_or("null".into(), Pick::json);
                let input = of(bot.as_ref()).str("part", part.as_str());
                ("ai_picks_set", input.raw("pick", &pick).end())
            }
            Act::Model { id, fast, on } => {
                let input = Obj::new().str("model", id).bool("enabled", *on);
                let fast = fast.then_some(true);
                (
                    "ai_model_set",
                    input.maybe(fast, |o, f| o.bool("fast", f)).end(),
                )
            }
            Act::AddModel(company, id) => {
                let input = Obj::new().str("company", company.id()).str("model", id);
                ("ai_model_add", test(input))
            }
            Act::RemoveModel(id) => ("ai_model_remove", Obj::new().str("model", id).end()),
            Act::Setup(id, replace) => {
                let replace = (!replace.is_empty()).then_some(replace);
                let input = setup(id.as_deref())
                    .maybe(replace, |o, r| o.strs("replace", r.iter().map(|r| &**r)));
                ("ai_setup_set", input.end())
            }
            Act::AddPreset(p) => {
                let input = Obj::new().str("name", &p.name).str("model", &p.model);
                let input = input.maybe(p.level.as_ref(), |o, l| o.str("effort", l.as_str()));
                let input = input.maybe(p.speed.as_ref(), |o, s| o.str("speed", s.as_str()));
                ("ai_preset_add", input.end())
            }
            Act::RenamePreset(name, new) => {
                let input = Obj::new().str("name", name).str("newName", new);
                ("ai_preset_rename", input.end())
            }
            Act::DeletePreset(name) => ("ai_preset_delete", Obj::new().str("name", name).end()),
            Act::TestEndpoint(id) => ("ai_connection_test", test(endpoint(id))),
            Act::RemoveEndpoint(id) => ("ai_connection_remove", endpoint(id).end()),
            Act::EndpointModel(at, id, edit) => {
                let input = endpoint(at).str("id", id);
                let input = match edit {
                    Edit::On(on) => input.bool("enabled", *on),
                    Edit::Context(n) => input.num("context", *n).bool("enabled", true),
                    Edit::Levels(Some(all)) => {
                        input.strs("efforts", all.iter().map(Effort::as_str))
                    }
                    Edit::Levels(None) => input.raw("efforts", "null"),
                };
                ("ai_connection_model_set", input.end())
            }
            Act::AddEndpointModel(at, id, context) => {
                let input = endpoint(at).str("id", id).num("context", *context);
                ("ai_connection_model_add", test(input))
            }
            Act::RemoveEndpointModel(at, id) => (
                "ai_connection_model_remove",
                endpoint(at).str("id", id).end(),
            ),
            Act::Tailnet => {
                time = TAILNET;
                ("tailnet_connect", Obj::new().end())
            }
            Act::Key(_) | Act::Token | Act::Endpoint(_) => return,
        };
        desk.call(tool, &input, time, Tag::Did(act.clone()));
    }

    /// Tells what an act's answer says, and gives what there is to add to it.
    fn done(
        &mut self,
        desk: &mut dyn Desk<Self>,
        act: &Act,
        got: Result<Json<'_>, CallError>,
    ) -> Result<Done, Trouble> {
        Ok(match act {
            Act::Test(..) => Done::Tested(read(got, Tested::wire)?.test),
            Act::Pick(bot, ..) => {
                let picks = read(got, Picks::wire)?;
                desk.say(Heard::Picks(bot.clone(), Ok(picks.into())));
                // The workspace's stands in a bot's too.
                let bot = bot.clone();
                self.again(desk, |r| {
                    *r == Read::Available || matches!(r, Read::Picks(b) if *b != bot)
                });
                Done::Plain
            }
            Act::Model { .. } | Act::AddModel(..) | Act::RemoveModel(_) => {
                let all = read(got, Available::wire)?;
                let said = all.next.clone();
                desk.say(Heard::Available(Ok(all)));
                self.again(desk, |r| matches!(r, Read::Picks(_) | Read::Catalog));
                said.map_or(Done::Plain, Done::Said)
            }
            Act::Setup(..) => {
                desk.say(Heard::Setups(Ok(read(got, Setups::wire)?)));
                self.again(desk, |r| matches!(r, Read::Picks(_) | Read::Available));
                Done::Plain
            }
            Act::AddPreset(_) | Act::RenamePreset(..) | Act::DeletePreset(_) => {
                desk.say(Heard::Presets(Ok(read(got, PresetsIn::wire)?.all)));
                Done::Plain
            }
            Act::RemoveEndpoint(_) => {
                desk.say(Heard::Endpoints(Ok(read(got, Endpoints::wire)?)));
                self.again(desk, names_models);
                Done::Plain
            }
            Act::EndpointModel(..) | Act::RemoveEndpointModel(..) => {
                let now = read(got, EndpointNow::wire)?.endpoint;
                desk.say(Heard::Endpoint(now.into()));
                let gone = matches!(act, Act::RemoveEndpointModel(..));
                self.again(desk, |r| {
                    names_models(r) || gone && matches!(r, Read::EndpointModels(_))
                });
                Done::Plain
            }
            Act::TestEndpoint(id) | Act::AddEndpointModel(id, ..) => {
                Done::Tried(self.tried(desk, read(got, TriedIn::wire)?, id))
            }
            Act::Tailnet => {
                let now = read(got, Tailnet::wire)?;
                desk.say(Heard::Tailnet(Some(now)));
                self.again(desk, |r| *r == Read::Tailnet);
                Done::Plain
            }
            Act::Endpoint(id) => self.endpoint_saved(desk, id.as_deref(), got)?,
            Act::Members(_)
            | Act::RemoveKey(_)
            | Act::RemoveAccount(..)
            | Act::Resume(_)
            | Act::Key(_)
            | Act::Token => got.map(|_| Done::Plain).map_err(trouble)?,
        })
    }

    /// What a test saved is told, and its models are read anew.
    fn tried(&mut self, desk: &mut dyn Desk<Self>, got: TriedIn, id: &str) -> Tried {
        let saved = got.endpoint.as_ref().map_or(id, |e| &e.id).to_owned();
        if let Some(now) = got.endpoint {
            desk.say(Heard::Endpoint(now.into()));
            self.again(desk, |r| {
                names_models(r) || matches!(r, Read::EndpointModels(_))
            });
        }
        match got.failure {
            Some(why) => Tried::Failed(why),
            None if got.needs_model => Tried::NeedsModel,
            None => Tried::Saved(saved),
        }
    }

    fn heard(&mut self, desk: &mut dyn Desk<Self>, what: &Read, got: Result<Json<'_>, CallError>) {
        let heard = match what {
            Read::Accounts(c) => {
                let got = read(got, Accounts::wire);
                if let Some(time) = got.as_ref().ok().and_then(next_reading) {
                    self.after(desk, time, what.clone());
                }
                Heard::Accounts(*c, got.map(Box::new))
            }
            Read::Status(Company::Google) => {
                let got = read(got, Google::wire).map(|g| Status {
                    key: g.key,
                    bots: g.bots,
                    machines: g
                        .machines
                        .into_iter()
                        .filter_map(|m| Some((m.machine, m.signed_in?)))
                        .collect(),
                });
                Heard::Status(Company::Google, got)
            }
            Read::Status(c) => {
                let got = read(got, Keyed::wire).map(|k| Status {
                    key: k.key,
                    bots: k.bots,
                    machines: Vec::new(),
                });
                Heard::Status(*c, got)
            }
            Read::Usage => Heard::Usage(read(got, Usage::wire)),
            Read::Available => Heard::Available(read(got, Available::wire)),
            Read::Picks(bot) => {
                let got = read(got, Picks::wire);
                if (got.as_ref()).is_ok_and(|p| p.restarting && p.switch_error.is_none()) {
                    self.after(desk, SWITCHING, what.clone());
                }
                Heard::Picks(bot.clone(), got.map(Box::new))
            }
            Read::Setups => Heard::Setups(read(got, Setups::wire)),
            Read::Preview(id) => Heard::Preview(id.clone(), read(got, Preview::wire).map(Box::new)),
            Read::Catalog => Heard::Catalog(read(got, Catalog::wire)),
            Read::Presets => Heard::Presets(read(got, PresetsIn::wire).map(|p| p.all)),
            Read::Endpoints => Heard::Endpoints(read(got, Endpoints::wire)),
            Read::EndpointModels(id) => {
                let got = read(got, EndpointModels::wire).map(|m| m.models);
                Heard::EndpointModels(id.clone(), got)
            }
            // A hub that has no such gateway shows nothing of it.
            Read::Tailnet => {
                let got = got.ok().and_then(Tailnet::wire);
                use TailnetStatus::{Approve, Login, Starting};
                if (got.as_ref()).is_some_and(|t| matches!(t.status, Starting | Login | Approve)) {
                    self.after(desk, SIGNING, what.clone());
                }
                Heard::Tailnet(got)
            }
        };
        desk.say(heard);
    }
}

/// When a company's plans are worth another look: each minute, or when a limit lifts.
fn next_reading(all: &Accounts) -> Option<Duration> {
    let accounts = all.me.as_ref()?.accounts.as_ref()?;
    let left = |a: &Account| u64::try_from(a.until?.0 - Time::now().0).ok();
    let lifts = accounts.iter().filter_map(left).filter(|ms| *ms > 0).min();
    let lifts = lifts.map_or(ROOM, |ms| Duration::from_millis(ms).min(ROOM));
    (!accounts.is_empty()).then_some(lifts)
}

/// What names an endpoint's models besides its own pages.
fn names_models(read: &Read) -> bool {
    matches!(read, Read::Picks(_) | Read::Catalog | Read::Available)
}

/// What a limit, or the end of one, changes.
fn stands(read: &Read) -> bool {
    matches!(read, Read::Accounts(_) | Read::Status(_) | Read::Usage)
}

/// What a company connected, or signed out, changes: its models come and go everywhere.
fn names_accounts(read: &Read) -> bool {
    let accounts = matches!(read, Read::Accounts(_) | Read::Status(_) | Read::Usage);
    accounts || names_models(read) || *read == Read::Setups
}

fn of(bot: Option<&BotId>) -> Obj {
    Obj::new().maybe(bot, |o, b| {
        o.str("machineId", &b.machine).str("projectId", &b.project)
    })
}

fn setup(id: Option<&str>) -> Obj {
    match id {
        Some(id) => Obj::new().str("setup", id),
        None => Obj::new().raw("setup", "null"),
    }
}

fn endpoint(id: &str) -> Obj {
    Obj::new().str("connectionId", id)
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Show(reads) => {
                let was = std::mem::take(&mut self.shown);
                let old = |r: &Read| was.iter().find(|(w, _)| w == r).map(|(_, f)| *f);
                let with = |r| {
                    let reading = old(&r).unwrap_or_default();
                    (r, reading)
                };
                self.shown = reads.into_iter().map(with).collect();
                self.again(desk, |r| old(r).is_none());
            }
            Ask::Do(act) => Self::act(desk, act),
            Ask::Typed(ask) => self.typed(desk, ask),
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, got: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Read(read) => {
                // What nobody looks at any more isn't told either.
                let Some(at) = self.shown.iter().position(|(r, _)| *r == read) else {
                    return;
                };
                self.heard(desk, &read, got);
                if self.shown[at].1.came() {
                    Self::call(desk, &read);
                }
            }
            Tag::Did(act) => {
                let done = self.done(desk, &act, got);
                match &act {
                    Act::Members(_)
                    | Act::Test(..)
                    | Act::RemoveKey(_)
                    | Act::RemoveAccount(..)
                    | Act::Resume(_)
                    | Act::Key(_)
                    | Act::Token => self.again(desk, names_accounts),
                    // The page showed it before the answer: the hub's own word puts it back.
                    Act::EndpointModel(..) if done.is_err() => self.again(desk, |r| {
                        matches!(r, Read::Endpoints | Read::EndpointModels(_))
                    }),
                    // Memory changed meanwhile, most likely.
                    Act::Setup(..) if done.is_err() => {
                        self.again(desk, |r| matches!(r, Read::Setups | Read::Preview(_)));
                    }
                    _ => {}
                }
                desk.say(Heard::Did(act, done));
            }
            Tag::SignIn(run, back) => self.signs_in(desk, run, back, got),
            Tag::Again(_) => {}
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Again(read) => {
                self.waits.retain(|r| *r != read);
                self.again(desk, |r| *r == read);
            }
            Tag::SignIn(run, _) => self.look(desk, run),
            _ => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        if self.shown.is_empty() {
            return;
        }
        use Read::*;
        let said = |key: &str| event.get("data").and_then(|d| d.get(key)?.str());
        let bot = || {
            let id = |key| Some(event.get(key)?.str()?.into_owned());
            let (machine, project) = (id("machineId")?, id("projectId")?);
            Some(BotId { machine, project })
        };
        match kind {
            "ai_picks.changed" => self.again(desk, |r| {
                let endpoints = matches!(r, Endpoints | EndpointModels(_));
                endpoints || matches!(r, Picks(_) | Available | Setups | Preview(_))
            }),
            "ai_models.changed" => self.again(desk, |r| {
                names_models(r) || matches!(r, Setups | Preview(_))
            }),
            "memory.changed" => self.again(desk, |r| matches!(r, Setups | Preview(_))),
            "ai_connections.changed" => self.again(desk, |r| {
                names_models(r) || matches!(r, Endpoints | EndpointModels(_))
            }),
            "lead.started" => self.again(desk, |r| matches!(r, Picks(_))),
            "machine.online" | "machine.offline" | "machine.degraded" | "machine.claude_login" => {
                self.again(desk, names_models);
            }
            "people.changed" => self.again(desk, |r| matches!(r, Accounts(_))),
            "thread.usage_limited" => self.again(desk, stands),
            _ if kind.starts_with("usage.") => self.again(desk, stands),
            // A lead that fails after it started says so with no event of its own; a turn that completes clears it.
            "thread.failed" | "thread.completed" => {
                let bot = bot();
                self.again(desk, |r| bot.is_some() && *r == Picks(bot.clone()));
            }
            "chat.message"
                if said("author").is_none_or(|a| a == "lead")
                    && said("state").as_deref() != Some("streaming") =>
            {
                let bot = bot();
                self.again(desk, |r| bot.is_some() && *r == Picks(bot.clone()));
            }
            _ => {}
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        // Nothing of the link before is still on its way.
        for (_, reading) in &mut self.shown {
            *reading = Reading::default();
        }
        self.again(desk, |_| true);
    }
}

/// The answer, or in the workspace's own words why there is none.
fn read<T>(
    got: Result<Json<'_>, CallError>,
    wire: impl Fn(Json<'_>) -> Option<T>,
) -> Result<T, Trouble> {
    let odd = || Trouble {
        message: "The workspace's answer couldn't be read.".into(),
        fix: Some("Update fleetd on this computer or on the workspace.".into()),
        ..Trouble::default()
    };
    got.map_err(trouble)
        .and_then(|json| wire(json).ok_or_else(odd))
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
    "claude_accounts_get",
    "model_accounts_get",
    "antigravity_status",
    "xai_status",
    "openai_status",
    "usage_status",
    "ai_models_get",
    "ai_picks_get",
    "ai_setups_get",
    "ai_setup_preview",
    "ai_chip_catalog",
    "ai_presets_get",
    "ai_connections_get",
    "ai_connection_models_get",
    "tailnet_get",
    "claude_settings_set",
    "claude_account_test",
    "gemini_key_test",
    "xai_key_test",
    "openai_key_test",
    "claude_hub_api_remove",
    "gemini_key_remove",
    "xai_key_remove",
    "openai_key_remove",
    "claude_subscription_remove",
    "model_signin_remove",
    "usage_resume",
    "ai_picks_set",
    "ai_model_set",
    "ai_model_add",
    "ai_model_remove",
    "ai_setup_set",
    "ai_preset_add",
    "ai_preset_rename",
    "ai_preset_delete",
    "ai_connection_test",
    "ai_connection_remove",
    "ai_connection_model_set",
    "ai_connection_model_add",
    "ai_connection_model_remove",
    "tailnet_connect",
    "claude_hub_api_set",
    "gemini_key_set",
    "xai_key_set",
    "openai_key_set",
    "claude_subscription_set",
    "ai_connection_add",
    "ai_connection_set",
    "claude_signin",
    "model_signin",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    let like = |shape: Shape, def| match shape {
        Shape::Obj(_, fields) => Shape::Obj(def, fields),
        other => other,
    };
    // Only Claude's accounts name the people.
    fn others() -> Vec<(&'static str, Shape)> {
        let Shape::Obj(_, fields) = Accounts::shape() else {
            return Vec::new();
        };
        fields().into_iter().filter(|f| f.0 != "people").collect()
    }
    let mut all = keys::shapes();
    all.extend([
        Shape::Obj("ModelAccountsGetOutput", others),
        like(Accounts::shape(), "ClaudeAccountsGetOutput"),
        Google::shape(),
        Keyed::shape(),
        like(Keyed::shape(), "XaiStatusOutput"),
        Usage::shape(),
        Available::shape(),
        Picks::shape(),
        Setups::shape(),
        Preview::shape(),
        Catalog::shape(),
        PresetsIn::shape(),
        Endpoints::shape(),
        EndpointModels::shape(),
        EndpointNow::shape(),
        TriedIn::shape(),
        Tailnet::shape(),
        Tested::shape(),
        like(Tested::shape(), "GeminiKeyTestOutput"),
        like(Tested::shape(), "XaiKeyTestOutput"),
        like(Tested::shape(), "OpenaiKeyTestOutput"),
    ]);
    all
}

#[cfg(test)]
mod tests {
    use super::super::trial::Trial;
    use super::*;

    const MINE: &str = r#"{"leadsRunOn":{"kind":"machine_login"},"settings":{"membersUseHubApi":true},"provider":"openai",
        "hubApi":{"sealedOn":[{"machineId":"devbox","fingerprint":"x"}],"updatedAt":"2026-12-01T09:00:00Z"},
        "me":{"person":{"personId":"p1","name":"Ada"},"mayUseHubApi":true,"runsOn":{"kind":"account","account":{"kind":"person","personId":"p1"}},
        "accounts":[{"account":{"kind":"person","personId":"p1","accountId":"a1"},"connectedAt":"2026-12-01T09:00:00Z","room":64,"sealedOn":[]}]}}"#;
    const PICKS: &str = r#"{"leads":{"auto":true},"agents":{"model":"claude-opus-5-6","reasoning":"high","fast":true},"models":[]"#;

    fn bot() -> BotId {
        BotId {
            machine: "devbox".into(),
            project: "duo".into(),
        }
    }

    fn picks(more: &str) -> String {
        format!("{PICKS}{more}}}")
    }

    #[test]
    fn only_what_is_on_show_is_read_and_read_again() {
        let mut t = Trial::<Area>::default();
        t.event(r#"{"type":"ai_picks.changed"}"#);
        t.connected(false);
        assert!(t.table.calls.is_empty());
        t.ask(Ask::Show(vec![
            Read::Picks(None),
            Read::Accounts(Company::Openai),
        ]));
        assert_eq!(t.answer("ai_picks_get", &picks("")), "{}");
        let Some(Heard::Picks(None, Ok(got))) = t.table.said.pop() else {
            panic!()
        };
        assert_eq!(got.leads, Pick::Auto);
        let pin = Pin {
            model: "claude-opus-5-6".into(),
            level: Effort::High,
            speed: Some(Speed::Fast),
        };
        assert_eq!(got.agents, Pick::Model(pin));
        t.event(r#"{"type":"ai_models.changed"}"#);
        t.answer("ai_picks_get", &picks(""));
        let input = t.answer("model_accounts_get", MINE);
        assert_eq!(input, r#"{"provider":"openai"}"#);
        // A plan's room is looked at again, as long as it is on show.
        assert_eq!(t.table.later.len(), 1);
        t.ask(Ask::Show(Vec::new()));
        t.back();
        assert!(t.table.calls.is_empty());
    }

    #[test]
    fn an_answer_to_a_page_that_was_left_is_nobodys() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(vec![Read::Presets]));
        t.ask(Ask::Show(vec![Read::Catalog]));
        t.answer("ai_presets_get", r#"{"presets":[]}"#);
        assert!(t.table.said.is_empty());
    }

    #[test]
    fn a_lead_that_switches_is_watched_until_it_has() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(vec![Read::Picks(Some(bot()))]));
        let input = t.answer("ai_picks_get", &picks(r#","leadRestarting":true"#));
        assert_eq!(input, r#"{"machineId":"devbox","projectId":"duo"}"#);
        t.back();
        t.answer(
            "ai_picks_get",
            &picks(r#","leadSwitchError":"refused","leadRestarting":true"#),
        );
        assert!(t.table.later.is_empty() && t.table.calls.is_empty());
        let turn = r#"{"type":"thread.completed","machineId":"devbox","projectId":"NAME"}"#;
        t.event(&turn.replace("NAME", "other"));
        assert!(t.table.calls.is_empty(), "another bot's");
        t.event(&turn.replace("NAME", "duo"));
        assert_eq!(t.table.calls.len(), 1);
    }

    #[test]
    fn a_pick_is_told_as_the_hub_has_it_then_done() {
        let mut t = Trial::<Area>::default();
        let pin = Pin {
            model: "@ab12cd34/kimi-k3".into(),
            level: Effort::Max,
            speed: Some(Speed::Ultrafast),
        };
        let act = Act::Pick(None, Part::Leads, Some(Pick::Model(pin)));
        t.ask(Ask::Do(act.clone()));
        assert_eq!(
            t.answer("ai_picks_set", &picks("")),
            r#"{"part":"leads","pick":{"model":"@ab12cd34/kimi-k3","reasoning":"max","ultrafast":true}}"#
        );
        assert!(
            matches!(&t.table.said[..], [Heard::Picks(None, Ok(_)), Heard::Did(a, Ok(Done::Plain))] if *a == act)
        );
        t.ask(Ask::Do(Act::Pick(Some(bot()), Part::Agents, None)));
        let input = t.refuse("ai_picks_set", CallError::offline());
        assert!(
            input.ends_with(r#""part":"agents","pick":null}"#),
            "{input}"
        );
        assert!(
            matches!(t.table.said.last(), Some(Heard::Did(_, Err(why))) if why.code == "offline")
        );
    }

    #[test]
    fn what_is_wrong_with_an_endpoint_comes_with_its_field() {
        let mut t = Trial::<Area>::default();
        let test = || Ask::Do(Act::TestEndpoint("ab12cd34".into()));
        let mut said = |json: &str| {
            t.ask(test());
            t.answer("ai_connection_test", json);
            match t.table.said.pop() {
                Some(Heard::Did(_, Ok(Done::Tried(tried)))) => tried,
                other => panic!("{other:?}"),
            }
        };
        let failed = said(r#"{"failure":{"at":"key","text":"It refuses the key"}}"#);
        assert!(matches!(failed, Tried::Failed(f) if f.at == FailedAt::Key));
        assert_eq!(said(r#"{"needsModel":true}"#), Tried::NeedsModel);
        assert_eq!(said("{}"), Tried::Saved("ab12cd34".into()));
    }

    #[test]
    fn a_refused_change_puts_back_the_hubs_own() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(vec![Read::EndpointModels("ab12cd34".into())]));
        t.answer("ai_connection_models_get", r#"{"models":[]}"#);
        let edit = |e| Ask::Do(Act::EndpointModel("ab12cd34".into(), "a/b".into(), e));
        t.ask(edit(Edit::Levels(None)));
        let input = t.refuse("ai_connection_model_set", CallError::offline());
        assert_eq!(
            input,
            r#"{"connectionId":"ab12cd34","id":"a/b","efforts":null}"#
        );
        t.answer("ai_connection_models_get", r#"{"models":[]}"#);
        t.ask(edit(Edit::Context(128_000)));
        let input = t.refuse("ai_connection_model_set", CallError::offline());
        assert!(input.ends_with(r#""context":128000,"enabled":true}"#));
    }

    #[test]
    fn a_company_signed_out_reads_everything_that_names_it() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(vec![
            Read::Accounts(Company::Xai),
            Read::Status(Company::Xai),
            Read::Available,
            Read::Presets,
        ]));
        t.answer("model_accounts_get", MINE);
        t.answer("xai_status", r#"{"keyIn":[]}"#);
        t.answer("ai_models_get", r#"{"canEdit":true,"companies":[]}"#);
        t.answer("ai_presets_get", r#"{"presets":[]}"#);
        t.ask(Ask::Do(Act::RemoveAccount(Company::Xai, Some("a1".into()))));
        let input = t.answer("model_signin_remove", "{}");
        assert_eq!(input, r#"{"accountId":"a1","provider":"xai"}"#);
        let mut again: Vec<_> = t.table.calls.iter().map(|c| c.0.as_str()).collect();
        again.sort();
        assert_eq!(again, ["ai_models_get", "model_accounts_get", "xai_status"]);
        t.ask(Ask::Do(Act::Test(Company::Google, Whose::Workspace)));
        t.answer(
            "gemini_key_test",
            r#"{"test":{"at":"2026-12-01T09:00:00Z","machineId":"devbox","ok":true}}"#,
        );
        assert!(matches!(t.table.said.last(), Some(Heard::Did(_, Ok(Done::Tested(t)))) if t.ok));
    }

    #[test]
    fn the_level_a_model_runs_at_is_the_nearest_it_takes() {
        use Effort::*;
        assert_eq!(Xhigh.nearest(&[Low, Medium, High]), High);
        assert_eq!(Low.nearest(&[High, Max]), High);
        assert_eq!(Medium.nearest(&[]), Medium);
    }
}
