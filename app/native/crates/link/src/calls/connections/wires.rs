//! What the workspace says of its connections and of the hosts of its code, as it sends it.

use crate::json::Obj;
use crate::model::BotId;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

wire! {
    ServersOut = "McpServersGetOutput" {
        team "global": Vec<Server>,
        own "projects": Vec<Server>,
        google "google": Option<Google>,
    }
    /// One a bot reaches: an app or a server of the team's, or a bot's own.
    Server = "McpServer" {
        name "name": String,
        scope "scope": Scope,
        enabled "enabled": bool,
        roles "roles": Roles,
        transport "transport": Transport,
        env "env": Vec<Value>,
        headers "headers": Vec<Value>,
        integration "integration": Option<Integration>,
        /// None: every bot.
        bots "projects": Option<Vec<BotRef>>,
        oauth "oauth": Option<Oauth>,
        provider "provider": Option<String>,
        by "connectedBy": Option<String>,
        failed "testFailed": Option<TestFailed>,
        updated "updatedAt": String,
    }
    Scope = "McpScope" {
        kind "kind": String,
        machine "machineId": Option<String>,
        project "projectId": Option<String>,
    }
    BotRef = "ProjectRef" { machine "machineId": String, project "projectId": String }
    Roles = "McpRoles" { lead "lead": bool, reviewers "reviewers": bool, writers "writers": bool }
    Transport = "McpTransport" {
        kind "type": String,
        url "url": Option<String>,
        command "command": Option<String>,
        args "args": Vec<String>,
    }
    Value = "McpValue" {
        name "name": String,
        kind "kind": String,
        value "value": Option<String>,
        item "itemId": Option<String>,
        field "field": Option<String>,
        prefix "prefix": Option<String>,
        label "label": Option<String>,
        problem "problem": Option<String>,
    }
    Integration = "McpIntegration" { read "readTools": Option<Vec<String>> }
    Oauth = "McpOauth" {
        status "status": String,
        issuer "issuer": String,
        account "account": Option<String>,
        missing "missing": Vec<String>,
        problem "problem": Option<String>,
        signed_in "signedInAt": Option<String>,
        signing "signingIn": Option<bool>,
    }
    TestFailed = "McpTestFailed" { at "at": Time, error "error": String, machine "machineId": String }
    /// `several`: another account may be added now; an older workspace doesn't say.
    Google = "GoogleState" { available "available": bool, needs_key "needsKey": bool, several "several": Option<bool> }

    SetOut = "McpServerSetOutput" { server "server": Server }
    TestOut = "McpServerTestOutput" { machine "machineId": String, result "result": TestResult }
    TestResult = "McpTestResult" {
        error "error": Option<String>,
        sign_in "signIn": Option<bool>,
        tools "tools": Option<Vec<Tool>>,
        via "via": Option<String>,
    }
    Tool = "McpToolInfo" { name "name": String }
    StartOut = "McpOauthStartOutput" {
        url "authorizeUrl": Option<String>,
        client "needsClient": Option<NeedsClient>,
        redirect "redirectUri": String,
    }
    NeedsClient = "McpOauthNeedsClient" {
        box_key "boxPubKey": String,
        issuer "issuer": String,
        known "known": Option<Known>,
    }
    /// The person's own OAuth app that the workspace has already.
    Known = "McpOauthKnownClient" { id "clientId": String, secret "secretKept": bool }
    FinishOut = "OauthFinishOutput" { title "title": String, text "text": String }
    GoogleOut = "GoogleConnectOutput" { url "url": String, server "server": Option<String> }
    BoxKey = "VaultStatusOutput" { key "hubBoxKey": String }
    /// How sign-ins come back to the workspace.
    SignIns = "SignIns" { https "https": Option<String>, page "returnPage": bool, page_url "returnPageUrl": String }
    Tailnet = "TailnetState" {
        status "status": TailnetIs,
        device "device": Option<String>,
        login "loginUrl": Option<String>,
        problem "problem": Option<String>,
        tailnet "tailnet": Option<String>,
    }
    ItemsOut = "VaultListOutput" { items "items": Vec<Item> }
    /// A vault item a value can come from; never its value.
    Item = "VaultItemSummary" {
        id "itemId": String,
        label "label": String,
        kind "kind": String,
        scope "scope": String,
        env "envName": Option<String>,
        deleted "deletedMs": Option<u64>,
        meta "meta": ItemMeta,
    }
    ItemMeta = "VaultMeta" { sites "sites": Vec<String>, fields "fields": Vec<String> }

    HostsOut = "HostAppGetOutput" { apps "apps": Vec<HostApp> }
    HostOut = "HostAppTestOutput" { app "app": HostApp }
    HostApp = "HostApp" {
        host "host": String,
        state "state": HostIs,
        name "name": String,
        app "appId": String,
        key "keyId": Option<String>,
        slug "slug": Option<String>,
        account "account": Option<String>,
        redirect "redirect": Option<String>,
        install "installUrl": Option<String>,
        uninstall "uninstallUrl": Option<String>,
        installation "installationId": Option<String>,
        missing "missing": Vec<String>,
        test "lastTest": Option<HostTest>,
        leaving "disconnect": Option<Leaving>,
    }
    HostTest = "HostAppTest" { at "at": Time, ok "ok": bool, said "said": String }
    /// A disconnect under way: what still holds it.
    Leaving = "HostAppDisconnect" {
        machines "machinesHolding": Vec<String>,
        said "said": String,
        installed "stillInstalled": bool,
    }
    LeftOut = "HostAppDisconnectOutput" {
        done "done": bool,
        app "app": Option<HostApp>,
        said "said": String,
        uninstall "uninstallUrl": Option<String>,
    }
    Guide = "HostAppGuideOutput" {
        host "host": String,
        page "page": String,
        commands "keyCommands": Vec<String>,
        needs "needs": Vec<String>,
        scopes "scopes": Vec<String>,
        values "values": Vec<Labelled>,
    }
    Labelled = "HostAppValue" { label "label": String, value "value": String }
    ReposOut = "HostAppReposOutput" {
        repos "repos": Vec<Repo>,
        refused "refused": Vec<Refused>,
        problem "problem": Option<String>,
    }
    Repo = "HostAppRepo" { repo "repo": String, private "private": bool, url "url": String }
    Refused = "HostAppRefused" { repo "repo": String, why "why": String }
    RulesOut = "HostAppRulesOutput" {
        repo "repo": String,
        branch "branch": String,
        blocking "blocking": Vec<Rule>,
        said "said": Option<String>,
        train "trainRule": String,
    }
    Rule = "HostAppRule" { rule "rule": String, said "said": String }

    BotsOut = "ProjectGetOutput" { bots "projects": Vec<BotIn> }
    BotIn = "ProjectSummary" {
        machine "machineId": String,
        project "projectId": String,
        archived "archivedAt": Option<Time>,
        repos "repos": Vec<BotRepo>,
    }
    BotRepo = "ProjectRepo" { key "repoKey": Option<String> }
    PullsOut = "PrListOutput" { prs "prs": Vec<Pull> }
    Pull = "PrRow" { repo "repo": String, state "state": String }

    GitHub = "GithubAppGetOutput" {
        app "app": Option<GitHubApp>,
        authorize "authorizeUrl": String,
        me "me": Option<Account>,
    }
    GitHubApp = "GithubApp" {
        name "name": String,
        owner "owner": String,
        client_id "clientId": String,
        html_url "htmlUrl": String,
        settings "settingsUrl": String,
        installations "installations": Vec<Installation>,
        test "lastTest": Option<GitHubTest>,
    }
    Installation = "GithubInstallation" {
        account "account": String,
        all "allRepositories": bool,
        repos "repositories": Vec<String>,
        count "repositoryCount": u32,
        id "installationId": u64,
    }
    GitHubTest = "GithubAppTest" { at "at": Time, ok "ok": bool, said "said": String }
    /// A person's own account on GitHub.
    Account = "GithubAccount" { login "login": String, since "connectedAt": Time, lapsed "lapsed": Option<bool> }
    ManifestOut = "GithubAppManifestOutput" { manifest "manifest": String, post "postTo": String }
    CreateOut = "GithubAppCreateOutput" { app "app": GitHubApp, install "installUrl": Option<String> }
    RemoveOut = "GithubAppRemoveOutput" { settings "settingsUrl": String }
    DisconnectOut = "GithubDisconnectOutput" { revoked "revoked": bool }
}
names! {
    TailnetIs = "TailnetStatus" {
        Off "off", Starting "starting", Login "login", Approve "approve", Connected "connected", Failed "failed",
    }
    HostIs = "HostAppState" { Setup "setup", Connected "connected", Disconnecting "disconnecting" }
}

pub fn shapes() -> Vec<Shape> {
    vec![
        ServersOut::shape(),
        SetOut::shape(),
        TestOut::shape(),
        StartOut::shape(),
        FinishOut::shape(),
        GoogleOut::shape(),
        BoxKey::shape(),
        SignIns::shape(),
        Tailnet::shape(),
        ItemsOut::shape(),
        HostsOut::shape(),
        HostOut::shape(),
        LeftOut::shape(),
        Guide::shape(),
        ReposOut::shape(),
        RulesOut::shape(),
        BotsOut::shape(),
        PullsOut::shape(),
        GitHub::shape(),
        ManifestOut::shape(),
        CreateOut::shape(),
        RemoveOut::shape(),
        DisconnectOut::shape(),
    ]
}

impl Item {
    /// As a person knows it: a variable by its own name.
    pub fn name(&self) -> &str {
        self.env.as_deref().unwrap_or(&self.label)
    }
    /// The team's, and a value alone: no website's password, which is for its site.
    pub(super) fn token(&self) -> bool {
        let has = |field: &str| self.meta.fields.iter().any(|f| f == field);
        let alone = has("password") && !has("username") && !has("totp");
        let team = self.deleted.is_none() && self.scope == "hub";
        team && self.kind == "login" && self.meta.sites.is_empty() && alone
    }
    pub(super) fn variable(&self) -> bool {
        self.deleted.is_none() && self.scope == "project" && self.kind == "env"
    }
}

/// Which one: the team's by its name, or a bot's own.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Place {
    pub bot: Option<BotId>,
    pub name: String,
}

impl Place {
    pub fn team(name: &str) -> Self {
        let name = name.to_owned();
        Place { bot: None, name }
    }
    fn scope(&self) -> String {
        match &self.bot {
            None => Obj::new().str("kind", "global").end(),
            Some(bot) => {
                let it = Obj::new().str("kind", "project");
                it.str("machineId", &bot.machine)
                    .str("projectId", &bot.project)
                    .end()
            }
        }
    }
    /// `{"scope":…,"name":…`, for more.
    pub(super) fn json(&self) -> Obj {
        Obj::new().raw("scope", &self.scope()).str("name", &self.name)
    }
}

impl From<&BotRef> for BotId {
    fn from(b: &BotRef) -> Self {
        BotId {
            machine: b.machine.clone(),
            project: b.project.clone(),
        }
    }
}

impl Roles {
    /// The lead, reviewers and writers.
    pub const EVERY: Roles = Roles {
        lead: true,
        reviewers: true,
        writers: true,
    };
}

impl Transport {
    /// Streamable HTTP, which serves a server that still speaks SSE too.
    pub fn http(url: &str) -> Self {
        Transport {
            kind: "http".into(),
            url: Some(url.into()),
            command: None,
            args: Vec::new(),
        }
    }
}

impl Server {
    pub fn place(&self) -> Place {
        let bot = self.scope.machine.clone().zip(self.scope.project.clone());
        Place {
            bot: bot.map(|(machine, project)| BotId { machine, project }),
            name: self.name.clone(),
        }
    }
    pub fn team(&self) -> bool {
        self.scope.kind == "global"
    }
    pub fn stdio(&self) -> bool {
        self.transport.kind == "stdio"
    }
    pub fn url(&self) -> Option<&str> {
        self.transport.url.as_deref()
    }
    pub fn google(&self) -> bool {
        self.provider.is_some()
    }
    pub fn signed_in(&self) -> bool {
        self.oauth.as_ref().is_some_and(|o| o.status == "connected")
    }
}
