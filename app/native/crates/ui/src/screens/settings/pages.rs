//! The one list of pages: the sidebar, the search, the palette and every link read it. A page's writer changes its
//! line here (`.unwritten()` goes once it is there) and nothing else outside their folder.

use rune::Cx;

use super::parts::Leaf;
use super::{account, general};
use crate::State as App;
use crate::screens::signin::account as fleetd;
use crate::screens::{admin, automations, bots, connections, machines, models, vault};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    General,
    Account,
    Memory,
    Bots,
    BotDefaults,
    Models,
    People,
    SignIn,
    /// Where the code lives: the workspace's GitHub App and its like.
    Hosts,
    /// What bots reach: a sheet of its own, not a page.
    Connections,
    /// Get started, the first run's guide: a screen of its own.
    Setup,
    Machines,
    Browser,
    Share,
    Vault,
    Usage,
    Billing,
    Audit,
    // A bot's own; `settings::bot` says whose.
    Bot,
    BotVault,
    BotMemory,
    Prompts,
    Skills,
    Automations,
    Rules,
}

/// The sidebar's headings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Section {
    Personal,
    Bots,
    Workspace,
    Administration,
}

impl Section {
    pub const ALL: [Section; 4] = [
        Section::Personal,
        Section::Bots,
        Section::Workspace,
        Section::Administration,
    ];
    pub fn name(self) -> &'static str {
        match self {
            Section::Personal => "Personal",
            Section::Bots => "Bots & AI",
            Section::Workspace => "Workspace",
            Section::Administration => "Administration",
        }
    }
}

/// Where a page stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum At {
    /// In the sidebar.
    Index(Section),
    /// In a bot's own sidebar, which takes the other's place.
    Bot,
    /// Opened from another page, which its way back leads to and which the sidebar marks.
    Under(Page),
    /// Not in Settings: the search finds it and it opens where it is.
    Elsewhere,
}

type View = fn(&App, &mut Cx<App>) -> Leaf;

pub struct Entry {
    pub page: Page,
    pub name: &'static str,
    pub at: At,
    /// Who has it: a page nobody may open is in no list.
    pub shows: fn(&App) -> bool,
    pub view: View,
    /// What it is about, as the palette's second line.
    pub about: &'static str,
    /// Other words that find it.
    pub also: &'static [&'static str],
    pub finds: &'static [Find],
    pub to_come: bool,
}

/// One setting of a page, found by its own name.
pub struct Find {
    /// The `reveal` of its card or row, or an entry's key.
    pub key: &'static str,
    pub label: &'static str,
    /// Set, it is a row of the palette too.
    pub about: &'static str,
    pub also: &'static [&'static str],
    pub shows: fn(&App) -> bool,
    /// Its control is a `choice`: the keyboard goes to the one chosen, not to its first.
    pub choice: bool,
}

const fn page(
    page: Page,
    name: &'static str,
    at: At,
    shows: fn(&App) -> bool,
    view: View,
) -> Entry {
    Entry {
        page,
        name,
        at,
        shows,
        view,
        about: "",
        also: &[],
        finds: &[],
        to_come: false,
    }
}

impl Entry {
    const fn about(self, about: &'static str) -> Self {
        Self { about, ..self }
    }
    const fn also(self, also: &'static [&'static str]) -> Self {
        Self { also, ..self }
    }
    const fn finds(self, finds: &'static [Find]) -> Self {
        Self { finds, ..self }
    }
    #[allow(dead_code, reason = "every page is written now; the next new one starts with it")]
    const fn unwritten(self) -> Self {
        Self {
            to_come: true,
            ..self
        }
    }
    /// Where a find on it is, in words.
    fn place(&self) -> String {
        match self.at {
            At::Index(Section::Workspace) if self.page != Page::Vault => {
                format!("Workspace › {}", self.name)
            }
            At::Bot => format!("Bot › {}", self.name),
            _ => self.name.into(),
        }
    }
}

const fn find(key: &'static str, label: &'static str, also: &'static [&'static str]) -> Find {
    Find {
        key,
        label,
        about: "",
        also,
        shows: all,
        choice: false,
    }
}

impl Find {
    const fn choice(self) -> Self {
        Self { choice: true, ..self }
    }
    const fn about(self, about: &'static str) -> Self {
        Self { about, ..self }
    }
    const fn only(self, shows: fn(&App) -> bool) -> Self {
        Self { shows, ..self }
    }
}

fn all(_: &App) -> bool {
    true
}
/// The person administers the workspace. Not until it has said so: a member never sees an admin's page flash in.
pub fn admin(s: &App) -> bool {
    s.screens.settings.about().admin
}
/// Only the cloud leaves calls out.
pub fn cloud(s: &App) -> bool {
    !s.screens.settings.about().without.is_empty()
}
fn cloud_admin(s: &App) -> bool {
    admin(s) && cloud(s)
}
fn own(s: &App) -> bool {
    !cloud(s)
}
/// The app is in one workspace alone.
fn one(s: &App) -> bool {
    s.workspaces.len() == 1
}
/// The workspace knows the person by a name.
fn named(s: &App) -> bool {
    !s.me.name.is_empty()
}
fn with_vault(s: &App) -> bool {
    s.features.iter().any(|f| f == "vault")
}

/// In the sidebar's order, a page's own before those opened from it.
#[rustfmt::skip]
pub static PAGES: [Entry; 25] = [
    page(Page::Connections, "Connections", At::Elsewhere, all, connections::page)
        .also(&["integrations", "apps", "connect", "sign in", "oauth", "mcp", "mcp servers", "custom mcp", "tools", "servers", "global", "headers"])
        .finds(&[
            find("connections.google", "Google", &["gmail", "mail", "email", "calendar", "drive", "docs", "sheets", "workspace", "connect"]),
            find("connections.paper", "Paper", &["design", "connect"]),
            find("connections.notion", "Notion", &["docs", "wiki", "connect"]),
            find("connections.tailscale", "Tailscale", &["tailnet", "network", "vpn", "magicdns", "private", "gateway", "connect"]),
        ]),
    page(Page::Setup, "Setup guide", At::Elsewhere, admin, connections::page)
        .also(&["setup", "guided setup", "get started", "first run", "fleetd init", "steps"]),
    page(Page::General, "General", At::Index(Section::Personal), all, general::page)
        .also(&["preferences"])
        .finds(&[
            find("general.appearance", "Appearance", &["theme", "dark", "light", "mode", "match system"]).choice(),
            find("general.presence", "Time in the app", &["tell the workspace", "presence", "focus", "activity", "privacy", "minutes", "tracking"]),
            find("notifications", "Notifications", &["notify me when", "alerts", "mute", "finished", "done", "needs me", "machine offline"]).about("What alerts you"),
            find("notifications.test", "Send a test", &["test notification", "try", "alerts"]),
            find("general.updates", "Version", &["update", "check for updates", "edge", "stable", "up to date", "upgrade"]).about("Whether fleetd is up to date"),
            find("general.about", "About", &["privacy policy", "terms of service", "legal", "support", "help", "contact"]),
        ]),
    page(Page::Account, "Account", At::Index(Section::Personal), all, account::page)
        .about("Your name, workspaces and devices")
        .also(&["accounts", "profile", "connect", "sign in", "connected", "workspace", "workspaces", "devices", "hub", "hubs", "pair"])
        .finds(&[
            find("general.name", "Name", &["your name", "rename", "display name", "profile", "account", "who you are"]).only(named),
            find("hubs.account.signin", "fleetd account", &["sign in", "sign out", "log in", "login", "logout", "fleetd cloud", "account", "email"]).only(fleetd::offered),
            find("hubs.account.delete", "Delete account", &["delete my account", "remove account", "close account", "erase", "gdpr", "fleetd account"]).only(fleetd::deletable),
            find("accounts.plans", "Your AI accounts", &["claude account", "google account", "antigravity account", "openai account", "chatgpt", "grok", "plan", "subscription", "sign in"]).only(models::with_plans),
            find("hubs.hub", "Workspace", &["pair", "connection", "disconnect", "key", "server", "rename", "name", "label", "colour", "color", "remove", "restart"]).only(one),
            find("hubs.add", "Add a workspace", &["pair", "another workspace", "second workspace", "another hub", "connect", "personal", "work"]),
            find("github.account", "Your GitHub", &["github", "connect", "pr", "pull request", "sign in", "token"]),
            find("devices", "Your devices", &["phone", "signed in", "keys", "sign out"]).about("Account: the devices signed in as you, and Pair a phone"),
            find("devices.pair", "Pair a phone", &["iphone", "android", "mobile", "qr", "scan", "code"]),
            find("onepassword", "1Password", &["one password", "password", "logins", "sign in", "vault", "fill", "credentials"]),
            find("onepassword.token", "1Password service account", &["1password", "token", "ops_", "OP_SERVICE_ACCOUNT_TOKEN", "vault", "test"]),
        ]),
    page(Page::Memory, "Memory", At::Index(Section::Personal), all, bots::memory)
        .about("How you work, as the leads remember it: yours alone")
        .also(&["remember", "remembered", "user.md", "preferences", "how I work", "you", "forget"])
        .finds(&[
            find("import-memory", "Import memory", &["chatgpt", "claude", "grok", "other assistant", "export", "bring"]),
        ]),
    page(Page::Bots, "Bots", At::Index(Section::Bots), all, bots::page)
        .also(&["bot settings", "all bots", "repo", "repository", "delete bot", "rename"]),
    page(Page::BotDefaults, "Bot defaults", At::Under(Page::Bots), admin, bots::defaults)
        .about("The skills and built-in prompts every bot gets")
        .also(&["every bot", "all bots", "defaults", "workspace-wide"])
        .finds(&[
            find("hub.tools", "Skills of every bot", &["skill", "SKILL.md", "skills.sh", "workspace-wide", "global"]),
            find("builtin-prompts", "Built-in prompts of every bot", &["prompt", "templates", "system prompt", "workspace-wide", "global"]),
        ]),
    page(Page::Models, "AI & models", At::Index(Section::Bots), all, models::page)
        .about("What leads and agents think with, and how hard they reason")
        .also(&["ai", "providers", "model", "claude", "anthropic", "google", "antigravity", "gemini", "openai", "chatgpt", "gpt", "codex", "grok build", "xai", "plan", "subscription", "sign in", "setup-token", "token", "api key", "workspace key", "endpoint", "test", "connect"])
        .finds(&[
            find("ai.setup", "Recommended setup", &["models", "reviews", "reviewer", "rules", "opus", "astra", "neon"]).only(models::with_setups),
            find("ai.providers", "Providers", &["models to pick from", "switch on", "switch off", "enable", "disable", "add an endpoint", "address", "api key", "custom model"]),
            find("hub.profiles", "Default models", &["auto", "reasoning", "effort", "fast mode", "profile", "task profiles"]),
            find("ai.leads", "Leads' model", &["lead model", "lead runs on", "reasoning"]),
            find("ai.agents", "Agents' model", &["agent model", "default profile", "which profile for what", "reasoning"]),
            find("ai.models", "Available models", &["models to pick from", "switch on", "switch off", "enable", "disable", "model id", "custom model", "add a model"]).only(models::with_own_list),
            find("ai.presets", "Presets", &["slash", "composer", "effort", "speed"]).only(models::with_presets),
        ]),
    page(Page::People, "People", At::Index(Section::Workspace), admin, admin::people)
        .about("Who is in the workspace, their roles, invites and spend limits")
        .also(&["team", "roles", "admin", "owner", "member", "members", "remove", "everyone's account"])
        .finds(&[
            find("hub.invite", "Invite someone", &["team", "join", "link", "add person"]),
            find("hub.invites", "Waiting to join", &["open", "pending", "revoke"]),
        ]),
    page(Page::SignIn, "Sign-in", At::Under(Page::People), cloud_admin, admin::signin)
        .about("People: how people sign in to the workspace")
        .also(&["sign in", "login", "google only", "require", "email domain", "domain", "join automatically", "auto join"]),
    page(Page::Hosts, "Connections", At::Index(Section::Workspace), admin, connections::hosts)
        .about("The workspace's GitHub App, and the apps and servers bots reach")
        .also(&["github", "github app", "repositories", "repos", "install"])
        .finds(&[
            find("admin.github", "GitHub App", &["app", "manifest", "installation", "webhook", "workspace accounts"]),
            find("admin.gitcafe", "GitCafe", &["git.cafe", "app", "connect", "repos", "disconnect"]).only(own),
            find("admin.origin", "Origin", &["cursor", "app", "connect", "repos", "disconnect"]).only(own),
        ]),
    page(Page::Machines, "Machines", At::Index(Section::Workspace), admin, machines::page)
        .about("Add a machine, its roles, max agents, updates, share links")
        .also(&["machine", "computer", "box", "repair", "remove", "devices"])
        .finds(&[
            find("hub.add-machine", "Add machine", &["ssh", "join", "computer", "this computer"]),
            find("hub.roles", "Machine roles", &["role", "sessions", "browser", "android", "desktop", "mac", "hosts"]),
            find("hub.screens", "Screens", &["browser", "android", "emulator", "linux desktop", "agents’ mac", "mac", "turn on", "at once", "idle"]),
            find("hub.caps", "Machine max agents", &["machine cap", "limit", "at once"]),
            find("hub.fleet-cap", "Max agents for all bots", &["fleet cap", "agent limit", "workspace", "at once"]),
            find("hub.sandboxes", "Providers", &["sandbox", "sandboxes", "hosted", "api key", "limit", "at once", "cloud", "capacity", "connect"]).only(own),
            find("hub.where", "What runs where", &["where agents run", "where screens run", "route", "routing", "browser", "linux desktop", "android", "ios simulator", "mac", "your machines"]),
            find("hub.listen", "Where the workspace listens", &["address", "url", "tailnet", "lan", "reach", "--listen"]).only(own),
            find("hub.recordings", "Screen recordings", &["retention", "keep", "days", "screens"]),
            find("hub.update_speed", "Update speed", &["fast", "steady", "stable", "edge", "channel", "rollout"]),
            find("hub.updates", "Updates", &["upgrade", "update automatically", "auto update", "update now", "fleetd update", "release", "version", "build"]),
            find("hub.move", "Move to the cloud", &["move", "cloud", "fleetd cloud", "migrate", "migration", "upload", "hosted"]).only(machines::offers),
        ]),
    page(Page::Browser, "Route browser traffic", At::Under(Page::Machines), cloud_admin, admin::browser)
        .about("Machines: your agents' browser traffic through one of your computers or your own proxy")
        .also(&["browser address", "ip", "ip address", "home ip", "proxy", "through my computer", "residential", "captcha", "outgoing address", "egress"]),
    page(Page::Share, "Share links", At::Under(Page::Machines), admin, admin::share)
        .about("Machines: dev servers shared as links, and stopping them")
        .also(&["preview", "dev server", "port", "link", "phone", "tunnel", "expose"]),
    page(Page::Vault, "Vault", At::Index(Section::Workspace), with_vault, vault::page)
        .about("The workspace's logins, cards and addresses that agents fill")
        .also(&["workspace vault", "team vault", "passwords", "logins", "cards", "credit card", "shared login", "addresses", "activity", "set aside", "secrets"])
        .finds(&[
            find("vault.import", "Import from 1Password", &["one password", "vault", "logins", "cards"]),
            find("hub.vault", "Vault key", &["recovery code", "rotate", "unlock", "passphrase", "locked"]).only(admin),
        ]),
    page(Page::Usage, "Usage", At::Index(Section::Administration), admin, admin::usage)
        .about("Time and spend by person and bot")
        .also(&["stats", "statistics", "activity", "who uses", "per person", "per member", "agent hours", "merged", "spend", "cost", "analytics"]),
    page(Page::Billing, "Billing", At::Index(Section::Administration), admin::sells, admin::billing)
        .about("The plan, credits, spend cap and invoices")
        .also(&["payment", "pay", "stripe", "invoice", "card", "subscription"])
        .finds(&[
            find("hub.billing.plan", "Plan", &["solo", "team", "scale", "upgrade", "subscription", "price"]),
            find("hub.billing.recordings", "Recordings kept", &["storage", "days"]),
            find("hub.billing.credits", "Credits", &["top up", "add credits", "balance", "buy"]),
            find("hub.billing.usage", "Computer time", &["usage", "hours", "spend", "cost"]),
            find("hub.billing.cap", "Spend cap", &["budget", "monthly"]),
            find("hub.billing.warnings", "Spend warnings", &["alert", "email", "50%", "80%", "low credits", "notify"]),
            find("hub.billing.limits", "Spend limits", &["per member", "per person", "per bot", "budget"]),
        ]),
    page(Page::Audit, "Audit log", At::Index(Section::Administration), admin, admin::audit)
        .about("Who did what in the workspace")
        .also(&["history", "who did", "security", "compliance", "export", "csv", "activity"])
        .finds(&[
            find("audit.approved", "Ran without asking", &["checker", "log", "auto-approved", "yolo", "never ask", "history"]),
        ]),
    page(Page::Bot, "General", At::Bot, has_bot, bots::bot)
        .also(&["bot settings"])
        .finds(&[
            find("projects.picture", "Bot icon", &["avatar", "photo", "image", "picture", "face"]),
            find("projects.look", "Bot shape and color", &["avatar", "colour", "pebble", "ghost", "kitty", "bunny", "toast", "palette"]),
            find("projects.name", "Bot name", &["rename", "title"]),
            find("projects.simple", "Simple", &["assistant", "requests", "reminders"]),
            find("projects.repos", "Repos", &["repository", "remote", "base branch", "checkout", "preview", "folder"]),
            find("projects.env", "Environment variables", &[".env", "secrets", "api key", "token"]),
            find("projects.computer", "Computer", &["computer image", "prebuilt", "snapshot", "rebuild", "sandbox"]),
            find("agents.project", "Agents at once", &["max agents", "limit", "parallel", "concurrency"]),
            find("agents.models", "Bot's models", &["lead model", "reasoning", "effort", "override", "profile", "which profile for what"]),
            find("projects.archive", "Archive bot", &["bring back", "unarchive", "hide", "restore"]),
            find("projects.delete", "Delete bot", &["remove", "forget", "project"]),
        ]),
    page(Page::BotVault, "Bot variables", At::Under(Page::Bot), has_vault, vault::of_bot)
        .also(&["vault", "env", ".env", "secrets", "api key", "token"]),
    page(Page::BotMemory, "Memory", At::Bot, has_bot, bots::of_bot)
        .also(&["bot memory", "rules", "project", "review", "reviewer", "skills", "held", "keep", "approve"])
        .finds(&[
            find("memory", "Bot memory", &["remember", "remembered", "MEMORY.md", "forget", "rules", "refresh", "nightly", "tidy"]),
            find("memory-held", "Memory changes waiting for an admin", &["held", "keep", "approve", "OK"]).only(bots::holds),
        ]),
    page(Page::Prompts, "Built-in prompts", At::Under(Page::BotMemory), has_bot, bots::prompts)
        .about("What fleetd itself tells a bot's agents")
        .also(&["prompt", "templates", "system prompt", "lead", "reviewer", "writer", "voice"]),
    page(Page::Skills, "Bot skills", At::Under(Page::BotMemory), has_bot, automations::skills::page)
        .also(&["skill", "SKILL.md", "skills.sh", "workflow", "install", ".agents", ".claude", "learned", "history", "versions", "revert"]),
    page(Page::Automations, "Automations", At::Bot, has_bot, automations::page)
        .also(&["schedule", "cron", "webhook", "recurring", "run now", "trigger"])
        .finds(&[
            find("automations.list", "Daily check-in", &["check in", "morning", "offer", "preset"]),
        ]),
    page(Page::Rules, "Rules & access", At::Bot, has_bot, bots::rules)
        .also(&["bot rules", "permissions"])
        .finds(&[
            find("projects.merges", "Who merges", &["merge train", "pull request", "pr", "manual", "risk"]).choice(),
            find("projects.merge_mode", "How it merges", &["merge train", "batch", "verify", "revert", "bisect", "ci", "up to date"]).choice(),
            find("projects.proof", "Check changes on screens before merge", &["proof", "qa", "test", "user steps", "clip", "try"]),
            find("projects.approvals", "Ask me before it acts", &["approvals", "checker", "approve", "ask me", "when unsure", "always", "never", "yolo", "auto"]).choice(),
            find("projects.mcp", "Bot connections", &["what this bot uses", "this bot's connections"]),
            find("projects.payments", "Payments", &["card", "credit card", "pay", "purchase", "buy", "book", "checkout", "1password"]),
            find("projects.signins", "Sign-ins", &["browser", "login", "logged in", "cookies", "forget", "sign out"]),
            find("projects.limit", "Spend limit", &["budget", "cost", "fleetd's computers"]).only(admin::sells),
        ]),
];

fn has_bot(s: &App) -> bool {
    super::bot_id(s).is_some()
}
fn has_vault(s: &App) -> bool {
    has_bot(s) && with_vault(s)
}

pub fn entry(page: Page) -> &'static Entry {
    let found = PAGES.iter().find(|e| e.page == page);
    found.unwrap_or(&PAGES[1])
}

/// The page of `page` that the sidebar has.
pub fn row_of(page: Page) -> &'static Entry {
    match entry(page) {
        Entry {
            at: At::Under(over),
            ..
        } => entry(*over),
        entry => entry,
    }
}

/// A page, or one setting of it.
#[derive(Clone, Copy)]
pub struct Hit {
    pub entry: &'static Entry,
    pub find: Option<&'static Find>,
}

impl Hit {
    pub fn key(&self) -> String {
        match self.find {
            Some(find) => find.key.into(),
            None => format!("page.{:?}", self.entry.page),
        }
    }
    pub fn label(&self) -> &'static str {
        self.find.map_or(self.entry.name, |f| f.label)
    }
    pub fn about(&self) -> &'static str {
        self.find.map_or(self.entry.about, |f| f.about)
    }
    pub fn also(&self) -> &'static [&'static str] {
        self.find.map_or(self.entry.also, |f| f.also)
    }
    /// Where it is, beside its name; nothing for a page of the sidebar.
    pub fn place(&self) -> Option<String> {
        match (self.find, self.entry.at) {
            (Some(_), _) => Some(self.entry.place()),
            (None, At::Under(over)) => Some(entry(over).place()),
            (None, At::Bot) => Some("Bot".into()),
            // Two are called Connections: this one says which.
            (None, _) if self.entry.page == Page::Hosts => Some("Workspace".into()),
            (None, _) => None,
        }
    }
}

/// All this person may open, in the pages' order. A page to come is there; its settings aren't yet.
pub fn hits(s: &App) -> impl Iterator<Item = Hit> {
    let pages = PAGES.iter().filter(move |e| (e.shows)(s));
    let has = crate::screens::has(&crate::screens::Place::Connections);
    let pages = pages.filter(move |e| has || e.page != Page::Connections);
    pages.flat_map(move |entry| {
        let finds = entry
            .finds
            .iter()
            .filter(move |f| !entry.to_come && (f.shows)(s));
        let page = Hit { entry, find: None };
        let of = move |find| Hit {
            entry,
            find: Some(find),
        };
        std::iter::once(page).chain(finds.map(of))
    })
}

/// Every typed word has to be there: names that begin with it all first, then names with every word, then those found
/// by another word for them.
pub fn search(s: &App, typed: &str) -> Vec<Hit> {
    let typed = typed.to_lowercase();
    let words: Vec<&str> = typed.split_whitespace().collect();
    if words.is_empty() {
        return Vec::new();
    }
    let whole = words.join(" ");
    let rank = |hit: &Hit| {
        let label = hit.label().to_lowercase();
        if label.starts_with(&whole) {
            return Some(0);
        }
        if words.iter().all(|w| label.contains(w)) {
            return Some(1);
        }
        let all = format!("{label} {}", hit.also().join(" ").to_lowercase());
        words.iter().all(|w| all.contains(w)).then_some(2)
    };
    let found = hits(s).filter_map(|hit| Some((rank(&hit)?, hit)));
    let mut found: Vec<_> = found.collect();
    found.sort_by_key(|(rank, _)| *rank);
    found.into_iter().map(|(_, hit)| hit).collect()
}
