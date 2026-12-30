// Settings search: every page and option by its own name, plus the words people use for it ("dark", "theme"), so
// typing in the sidebar's field narrows to the option and opening one lands on it. Matching is pure and tested; the
// reveal is a one-shot "focus this option" that the page showing it takes up when it renders.
import { PAGE_LABEL } from "./sidebar";
import { MOVE_TO_CLOUD } from "../../../shared/settingsPages";
import { openMove } from "../admin/moveOpen";
import { openConnections } from "../connections/state";
import { openItem, revealNext } from "./reveal";
import { formatRoute, isEveryBot, isHubTab, pageOf, tabHref, type Tab } from "./route";
import { ASK_TITLE } from "./approvalsModel";

export { revealNext, useReveal } from "./reveal";

export interface SettingsOption {
  /** Unique; also the reveal key the page's option registers with useReveal. */
  readonly key: string;
  readonly label: string;
  readonly tab: Tab;
  readonly keywords?: ReadonlyArray<string>;
  /**
   * It isn't a page's: Connections (D653) holds it, and opening it opens that sheet; or it's Move to the cloud, at the
   * foot of Machines, and opening it opens Machines and the move's sheet over it.
   */
  readonly opens?: "connections" | "move";
}

export { PAGE_LABEL };

export const pagePath = (tab: Tab): string => {
  const on = pageOf(tab);
  if (tab === "hub.agents") return "Bots";
  if (isEveryBot(tab) || on === "hub.prompts") return PAGE_LABEL["hub.agents"];
  if (on === "projects" || on === "project-vault") return "Bot › General";
  if (on === "hub.people" || on === "hub.github" || on === "hub.machines") return `Workspace › ${PAGE_LABEL[on]}`;
  return PAGE_LABEL[on];
};

const page = (tab: Tab, keywords: ReadonlyArray<string>): SettingsOption => ({ key: tab, label: PAGE_LABEL[tab], tab, keywords });

/**
 * What moved to Connections (D653): Settings' Integrations, MCP servers (a bot's, every bot's) and
 * Machines' Network (Tailscale). Found by their old names and words, each opens the sheet.
 */
const CONNECTIONS: ReadonlyArray<SettingsOption> = [
  {
    key: "connections",
    label: "Connections",
    tab: "general",
    opens: "connections",
    keywords: ["integrations", "apps", "connect", "sign in", "oauth", "mcp", "mcp servers", "custom mcp", "tools", "servers", "global", "mcp servers for every bot", "headers"],
  },
  { key: "connections.google", label: "Google", tab: "general", opens: "connections", keywords: ["google", "gmail", "mail", "email", "calendar", "drive", "docs", "sheets", "workspace", "connect"] },
  { key: "connections.paper", label: "Paper", tab: "general", opens: "connections", keywords: ["paper", "design", "connect"] },
  { key: "connections.context", label: "Context.dev", tab: "general", opens: "connections", keywords: ["context", "web", "search", "scrape", "companies", "connect"] },
  { key: "connections.treg", label: "treg", tab: "general", opens: "connections", keywords: ["treg", "tools", "paid", "connect"] },
  { key: "connections.notion", label: "Notion", tab: "general", opens: "connections", keywords: ["notion", "docs", "wiki", "connect"] },
  {
    key: "connections.tailscale",
    label: "Tailscale",
    tab: "general",
    opens: "connections",
    keywords: ["tailscale", "tailnet", "network", "vpn", "magicdns", "private", "gateway", "connect"],
  },
];

/** Every option, in the sidebar's order. The Hub group's are found only by its owners and admins (optionsFor). */
export const OPTIONS: ReadonlyArray<SettingsOption> = [
  ...CONNECTIONS,
  page("general", ["preferences"]),
  { key: "general.appearance", label: "Appearance", tab: "general", keywords: ["theme", "dark", "light", "mode", "match system", "see-through sidebar", "transparent", "solid sidebar"] },
  { key: "general.presence", label: "Time in the app", tab: "general", keywords: ["presence", "focus", "activity", "privacy", "minutes", "tracking"] },
  { key: "general.analytics", label: "Share usage and errors", tab: "general", keywords: ["collect", "collection", "data", "privacy", "analytics", "PostHog", "tracking"] },
  { key: "general.replays", label: "Share masked replays", tab: "general", keywords: ["recording", "record", "session replay", "privacy", "PostHog", "masked"] },
  {
    key: "general.personal-computer",
    label: "Let bots use this computer",
    tab: "general",
    keywords: ["this computer", "my computer", "personal computer", "commands", "files", "local", "stop", "access"],
  },
  { key: "notifications", label: "Notifications", tab: "general", keywords: ["notify me when", "alerts", "mute", "finished", "done", "test notification", "send a test", "try"] },
  { key: "general.updates", label: "Version", tab: "general", keywords: ["version", "update", "check for updates", "edge", "stable", "up to date"] },
  { key: "general.inbox", label: "Inbox", tab: "general", keywords: ["experimental", "experiment", "beta", "questions", "waiting on you"] },
  { key: "general.about", label: "About", tab: "general", keywords: ["privacy policy", "terms of service", "legal", "support", "help", "contact"] },
  page("accounts", ["account", "accounts", "profile", "connect", "sign in", "connected", "workspace", "workspaces", "devices", "hub", "hubs", "pair"]),
  { key: "accounts.plans", label: "Your AI accounts", tab: "accounts", keywords: ["claude account", "google account", "antigravity account", "openai account", "plan", "subscription", "sign in"] },
  { key: "general.name", label: "Name", tab: "accounts", keywords: ["your name", "rename", "display name", "profile", "account", "who you are"] },
  page("ai", [
    "ai", "providers", "models", "model", "claude", "anthropic", "google", "antigravity", "gemini", "openai", "chatgpt", "gpt", "codex", "grok build", "xai", "XAI_API_KEY",
    "plan", "subscription", "sign in", "sign in with claude", "sign in with google", "sign in with chatgpt", "setup-token", "token", "api key", "workspace key",
    "GEMINI_API_KEY", "OPENAI_API_KEY", "endpoint", "members may use", "members can use", "test", "connect",
  ]),
  { key: "github", label: "GitHub", tab: "accounts", keywords: ["github", "git", "pull request", "pr", "account", "sign in", "connect"] },
  { key: "github.account", label: "Your GitHub", tab: "accounts", keywords: ["github", "connect", "pr", "pull request", "sign in", "token"] },
  { key: "onepassword", label: "1Password", tab: "accounts", keywords: ["1password", "one password", "password", "logins", "sign in", "vault", "fill", "credentials"] },
  { key: "onepassword.token", label: "1Password service account", tab: "accounts", keywords: ["1password", "service account", "token", "ops_", "OP_SERVICE_ACCOUNT_TOKEN", "vault", "test"] },
  page("vault", ["vault", "workspace vault", "team vault", "passwords", "logins", "cards", "credit card", "workspace card", "team card", "shared login", "addresses", "address", "activity", "audit", "set aside", "vault for every bot", "workspace-wide", "hub-wide"]),
  { key: "vault.import", label: "Import from 1Password", tab: "vault", keywords: ["1password", "one password", "import", "vault", "logins", "cards"] },
  page("your-memory", ["memory", "remember", "remembered", "user.md", "preferences", "how I work", "you", "forget"]),
  { key: "import-memory", label: "Import memory", tab: "your-memory", keywords: ["import", "chatgpt", "claude", "grok", "other assistant", "export", "bring", "memory"] },
  { key: "hubs", label: "Workspaces", tab: "accounts", keywords: ["workspace", "workspaces", "hub", "hubs", "pair", "connection", "server", "personal", "work", "team", "company"] },
  { key: "hubs.hub", label: "Workspace", tab: "accounts", keywords: ["pair", "connection", "disconnect", "key", "server", "rename", "name", "label", "colour", "color", "remove", "restart"] },
  { key: "hubs.account.signin", label: "fleetd account", tab: "accounts", keywords: ["sign in", "sign out", "log in", "login", "logout", "fleetd cloud", "account", "email"] },
  { key: "hubs.account.delete", label: "Delete account", tab: "accounts", keywords: ["delete my account", "remove account", "close account", "erase", "gdpr", "fleetd account"] },
  { key: "hubs.add", label: "Add a workspace", tab: "accounts", keywords: ["pair", "another workspace", "second workspace", "another hub", "connect", "personal", "work"] },
  { key: "devices", label: PAGE_LABEL.devices, tab: "accounts", keywords: ["devices", "phone", "signed in", "keys"] },
  { key: "devices.pair", label: "Open on your phone", tab: "accounts", keywords: ["phone", "iphone", "android", "mobile", "pair", "qr", "scan", "code"] },
  page("projects", ["bot settings", "all bots", "repo", "repository"]),
  page("rules", ["bot rules", "access", "permissions"]),
  { key: "projects.picture", label: "Bot icon", tab: "projects", keywords: ["avatar", "photo", "image", "picture", "face"] },
  { key: "projects.look", label: "Bot shape and color", tab: "projects", keywords: ["avatar", "color", "colour", "shape", "bot", "pebble", "ghost", "kitty", "bunny", "toast", "palette"] },
  { key: "projects.name", label: "Bot name", tab: "projects", keywords: ["rename", "title"] },
  { key: "projects.simple", label: "Simple", tab: "projects", keywords: ["assistant", "requests", "reminders"] },
  { key: "projects.repos", label: "Repos", tab: "projects", keywords: ["repo", "repository", "remote", "base branch", "checkout", "preview", "folder"] },
  { key: "projects.env", label: "Environment variables", tab: "projects", keywords: ["env", ".env", "secrets", "api key", "token", "variables"] },
  {
    key: "projects.computer",
    label: "Computer",
    tab: "projects",
    keywords: ["computer image", "prebuilt", "snapshot", "rebuild", "sandbox"],
  },
  { key: "projects.merges", label: "Who merges", tab: "rules", keywords: ["merge", "merge train", "pull request", "pr", "manual", "risk", "rules"] },
  { key: "projects.merge_mode", label: "How it merges", tab: "rules", keywords: ["merge", "merge train", "batch", "verify", "revert", "bisect", "ci", "up to date"] },
  { key: "projects.proof", label: "Check changes on screens before merge", tab: "rules", keywords: ["proof", "qa", "test", "user steps", "screens", "clip", "try"] },
  { key: "projects.approvals", label: ASK_TITLE, tab: "rules", keywords: ["approvals", "checker", "approve", "ask me", "when unsure", "every send", "always", "never", "yolo", "auto"] },
  { key: "projects.mcp", label: "Bot connections", tab: "rules", keywords: ["what this bot uses", "this bot's connections"] },
  { key: "projects.payments", label: "Payments", tab: "rules", keywords: ["card", "credit card", "pay", "purchase", "buy", "book", "checkout", "1password"] },
  { key: "projects.signins", label: "Sign-ins", tab: "rules", keywords: ["browser", "sign in", "login", "logged in", "cookies", "forget", "sign out"] },
  { key: "projects.archive", label: "Archive bot", tab: "projects", keywords: ["archive", "bring back", "unarchive", "hide", "restore"] },
  { key: "projects.limit", label: "Spend limit", tab: "rules", keywords: ["spend limit", "limit", "budget", "cost", "fleetd's computers"] },
  { key: "projects.delete", label: "Delete bot", tab: "projects", keywords: ["remove", "delete", "forget", "project"] },
  // A bot's Agents tab once, now its Bot page's AI: its old links and name still land there.
  { key: "agents", label: "Bot's AI", tab: "agents", keywords: ["agents", "limit", "at once", "parallel"] },
  { key: "agents.project", label: "Agents at once", tab: "projects", keywords: ["max agents", "limit", "at once", "parallel", "concurrency"] },
  {
    key: "agents.models",
    label: "Bot's models",
    tab: "projects",
    keywords: ["models", "model", "lead model", "reasoning", "effort", "override", "profile", "allowed profiles", "which profile for what"],
  },
  {
    key: "agents.skills",
    label: "Bot skills",
    tab: "bot-memory",
    keywords: ["skill", "skills", "SKILL.md", "skills.sh", "workflow", "install", ".agents", ".claude", "learned", "history", "versions", "revert"],
  },
  page("bot-memory", ["rules", "project", "review", "reviewer", "skills"]),
  { key: "memory-held", label: "Memory changes waiting for an admin", tab: "bot-memory", keywords: ["waiting", "held", "keep", "approve", "admin", "OK"] },
  { key: "memory", label: "Bot memory", tab: "bot-memory", keywords: ["memory", "remember", "remembered", "MEMORY.md", "forget", "rules", "refresh", "nightly", "tidy"] },
  { key: "project-vault", label: "Bot variables", tab: "project-vault", keywords: ["vault", "env", ".env", "variables", "secrets", "api key", "token"] },
  page("automations", ["schedule", "cron", "webhook", "recurring", "run now", "trigger", "new mail", "gmail", "email", "inbox"]),
  { key: "automations.checkin", label: "Daily check-in", tab: "automations", keywords: ["check in", "check-in", "daily", "morning", "offer", "preset"] },
  page("prompts", ["prompt", "templates", "system prompt", "lead", "reviewer", "writer", "voice"]),
  page("hub.people", ["team", "roles", "admin", "owner", "member", "remove", "claude account", "github account", "everyone's account", "usage"]),
  { key: "hub.invite", label: "Invite someone", tab: "hub.people", keywords: ["invite", "team", "join", "link", "add person"] },
  { key: "hub.invites", label: "Waiting to join", tab: "hub.people", keywords: ["invites", "open", "pending", "revoke"] },
  page("hub.usage", ["usage", "stats", "statistics", "activity", "who uses", "per person", "per member", "agent hours", "merged", "spend", "cost", "analytics"]),
  page("hub.machines", ["machine", "computer", "box", "repair", "remove", "devices"]),
  // Settings › AI's Models, marked by the old Profiles page's name, whose links land here (route.ts).
  { key: "hub.profiles", label: "Default models", tab: "ai", keywords: ["models", "model", "auto", "reasoning", "effort", "fast mode", "profile", "task profiles", "default profile"] },
  { key: "ai.setup", label: "Recommended setup", tab: "ai", keywords: ["models", "recommended", "setup", "reviews", "reviewer", "rules", "opus", "astra", "neon"] },
  { key: "ai.leads", label: "Leads' model", tab: "ai", keywords: ["lead", "lead model", "lead runs on", "lead profile", "model", "reasoning"] },
  { key: "ai.models", label: "Available models", tab: "ai", keywords: ["models to pick from", "switch on", "switch off", "enable", "disable", "model id", "custom model", "add a model", "gemini", "opus", "fable", "gpt"] },
  { key: "ai.providers", label: "Providers", tab: "ai", keywords: ["models to pick from", "available models", "switch on", "switch off", "enable", "disable", "add an endpoint", "endpoint", "address", "api key", "model id", "custom model", "add a model"] },
  { key: "ai.presets", label: "Presets", tab: "ai", keywords: ["slash", "composer", "effort", "speed"] },
  { key: "ai.options", label: "Flags and variables", tab: "ai", keywords: ["custom flags", "command line", "cli", "arguments", "environment variables", "env", "proxy", "claude code", "codex", "antigravity", "grok build", "opencode"] },
  { key: "ai.agents", label: "Agents' model", tab: "ai", keywords: ["agents", "agent model", "default profile", "which profile for what", "model", "reasoning"] },
  page("hub.billing", ["billing", "payment", "pay", "stripe", "invoice", "card", "subscription"]),
  { key: "hub.billing.plan", label: "Plan", tab: "hub.billing", keywords: ["plan", "solo", "team", "scale", "upgrade", "subscription", "price"] },
  { key: "hub.billing.recordings", label: "Recordings kept", tab: "hub.billing", keywords: ["recordings", "storage", "kept", "days"] },
  { key: "hub.billing.credits", label: "Credits", tab: "hub.billing", keywords: ["credits", "top up", "add credits", "balance", "buy"] },
  { key: "hub.billing.usage", label: "Computer time", tab: "hub.billing", keywords: ["usage", "hours", "computer time", "spend", "cost"] },
  { key: "hub.billing.cap", label: "Spend cap", tab: "hub.billing", keywords: ["cap", "budget", "spend cap", "monthly"] },
  { key: "hub.billing.warnings", label: "Spend warnings", tab: "hub.billing", keywords: ["warnings", "alert", "email", "50%", "80%", "low credits", "notify"] },
  { key: "hub.billing.limits", label: "Spend limits", tab: "hub.billing", keywords: ["limit", "spend limit", "per member", "per person", "per bot", "budget"] },
  page("hub.signin", ["sign in", "sign-in", "login", "google only", "require", "sso", "saml", "oidc", "okta", "entra", "company sign-in", "email domain", "domain", "join automatically", "auto join"]),
  page("hub.browser", ["browser address", "ip", "ip address", "home ip", "proxy", "my own proxy", "your own proxy", "through my computer", "my computer", "route browser traffic", "one of your computers", "browser traffic", "send traffic through", "residential", "captcha", "outgoing address", "egress"]),
  page("hub.share", ["share", "share link", "preview", "dev server", "port", "link", "phone", "tunnel", "expose"]),
  page("hub.audit", ["audit", "audit log", "log", "history", "who did", "security", "compliance", "export", "csv", "activity"]),
  { key: "audit.approved", label: "Ran without asking", tab: "hub.audit", keywords: ["checker", "log", "auto-approved", "yolo", "never ask", "history"] },
  { key: "hub.add-machine", label: "Add machine", tab: "hub.machines", keywords: ["machine", "ssh", "join", "computer", "this computer"] },
  { key: "hub.roles", label: "Machine roles", tab: "hub.machines", keywords: ["role", "sessions", "browser", "android", "desktop", "mac", "hosts"] },
  { key: "hub.screens", label: "Screens", tab: "hub.machines", keywords: ["screens", "browser", "android", "emulator", "linux desktop", "agents’ mac", "mac", "turn on", "at once", "idle"] },
  { key: "hub.caps", label: "Machine max agents", tab: "hub.machines", keywords: ["max agents", "machine cap", "limit", "at once"] },
  { key: "hub.fleet-cap", label: "Max agents for all bots", tab: "hub.machines", keywords: ["fleet cap", "max agents", "agent limit", "workspace", "all bots", "at once"] },
  { key: "hub.sandboxes", label: "Providers", tab: "hub.machines", keywords: ["providers", "sandbox", "sandboxes", "hosted", "api key", "limit", "at once", "cloud", "capacity", "connect"] },
  { key: "hub.where", label: "What runs where", tab: "hub.machines", keywords: ["what runs where", "where agents run", "where screens run", "route", "routing", "browser", "linux desktop", "android", "ios simulator", "mac", "your machines"] },
  // Read-only: only `fleetd init --listen` on the workspace's computer changes it. A fleetd cloud workspace has none.
  { key: "hub.listen", label: "Where the workspace listens", tab: "hub.machines", keywords: ["address", "listen", "url", "tailnet", "lan", "reach", "--listen"] },
  { key: "hub.recordings", label: "Screen recordings", tab: "hub.machines", keywords: ["recordings", "retention", "keep", "days", "screens"] },
  { key: "hub.update_speed", label: "Update speed", tab: "hub.machines", keywords: ["update speed", "fast", "steady", "stable", "edge", "channel", "rollout"] },
  { key: "hub.updates", label: PAGE_LABEL["hub.updates"], tab: "hub.machines", keywords: ["update", "upgrade", "update automatically", "automatic updates", "auto update", "update now", "fleetd update", "release", "version", "build"] },
  page("hub.agents", ["every bot", "all bots", "bot defaults", "defaults", "workspace-wide", "hub-wide"]),
  page("hub.tools", ["skill", "skills", "SKILL.md", "skills.sh", "tools & skills", "global", "every bot", "workspace-wide", "hub-wide"]),
  { key: "hub.vault", label: "Vault key", tab: "hub.vault", keywords: ["vault key", "recovery code", "rotate", "unlock", "passphrase", "locked"] },
  // Its page opens the setup guide itself (admin/HubPages.tsx).
  page("hub.setup", ["setup", "guided setup", "first run", "fleetd init", "steps"]),
  page("hub.github", ["connections", "github", "github app", "repositories", "repos", "install"]),
  // Workspace accounts was a page once, then a part of Setup: its name finds the GitHub App, the account it still holds.
  { key: "admin.github", label: "GitHub App", tab: "hub.github", keywords: ["github", "app", "manifest", "installation", "webhook", "workspace accounts"] },
  { key: "admin.gitcafe", label: "GitCafe", tab: "hub.github", keywords: ["gitcafe", "git.cafe", "app", "connect", "repos", "disconnect"] },
  { key: "admin.origin", label: "Origin", tab: "hub.github", keywords: ["origin", "cursor", "app", "connect", "repos", "disconnect"] },
  // The foot of Machines, a sheet of its own (admin/MoveToCloud.tsx).
  { key: "hub.move", label: MOVE_TO_CLOUD, tab: "hub.machines", opens: "move", keywords: ["move", "cloud", "fleetd cloud", "migrate", "migration", "upload", "hosted"] },
];

const VAULT_TABS: ReadonlyArray<Tab> = ["vault", "project-vault", "hub.vault"];

/** What a fleetd cloud workspace has no place for: where it listens, and apps on GitCafe and Origin an admin makes. */
const SELF_HOSTED: ReadonlyArray<string> = ["hub.listen", "admin.gitcafe", "admin.origin"];

/**
 * What `administers` may find: everyone gets You and Projects; only an owner or admin, the Hub group too. The Vault's
 * pages only on a hub that serves it (`vault`); Sign-in and Route browser traffic only on a fleetd cloud workspace (`signin`), and where the
 * workspace listens, GitCafe and Origin only on a self-hosted one; Billing, and a bot's spend limit, only on a fleetd cloud team (`billing`),
 * where Machines has no providers a team connects with its own key. Move to the cloud only where its row shows (`move`,
 * MoveToCloud.tsx's useMoveShown), and AI's Recommended setup only where it does (`setups`, setupsRead.ts's
 * useSetupsShown). Where a workspace takes endpoints (`endpoints`), a provider's models are on its own page, so Providers
 * stands in for Available models. Flags and variables only on one that takes them (`toolOptions`).
 */
export const optionsFor = (
  administers: boolean,
  vault = true,
  billing = false,
  signin = false,
  move = false,
  setups = false,
  endpoints = false,
  analytics = false,
  desktop = true,
  toolOptions = false,
  inbox = false,
): ReadonlyArray<SettingsOption> =>
  OPTIONS.filter(
    (o) =>
      (administers || !isHubTab(o.tab) || o.key === "hub.people") &&
      (move || o.opens !== "move") &&
      (setups || o.key !== "ai.setup") &&
      (toolOptions || o.key !== "ai.options") &&
      (inbox || o.key !== "general.inbox") &&
      (analytics || (o.key !== "general.analytics" && o.key !== "general.replays")) &&
      (desktop || o.key !== "general.personal-computer") &&
      o.key !== (endpoints ? "ai.models" : "ai.providers") &&
      (vault || !VAULT_TABS.includes(o.tab)) &&
      (billing || (o.tab !== "hub.billing" && o.key !== "projects.limit")) &&
      (signin ? !SELF_HOSTED.includes(o.key) : o.tab !== "hub.signin" && o.tab !== "hub.browser") &&
      (!billing || o.key !== "hub.sandboxes"),
  );

const words = (q: string) => q.toLowerCase().split(/\s+/u).filter(Boolean);

/**
 * The options every typed word appears in (in the name or a keyword), names that start with the query first, then
 * names that contain it, then keyword matches; otherwise in the order above, which follows the pages.
 */
export function searchSettings(query: string, options: ReadonlyArray<SettingsOption> = OPTIONS): SettingsOption[] {
  const ws = words(query);
  if (ws.length === 0) return [];
  const q = ws.join(" ");
  const rank = (o: SettingsOption): number | null => {
    const label = o.label.toLowerCase();
    const all = [label, ...(o.keywords ?? []).map((k) => k.toLowerCase())].join(" ");
    if (!ws.every((w) => all.includes(w))) return null;
    if (label.startsWith(q)) return 0;
    return ws.every((w) => label.includes(w)) ? 1 : 2;
  };
  return options
    .map((o, ix) => ({ o, ix, r: rank(o) }))
    .filter((x): x is { o: SettingsOption; ix: number; r: number } => x.r !== null)
    .sort((a, b) => a.r - b.r || a.ix - b.ix)
    .map((x) => x.o);
}

/** Where a result is, beside its name: Connections, or the page that holds it; none for a page itself. */
export const whereOf = (o: SettingsOption): string | null =>
  o.opens === "connections" ? (o.key === "connections" ? null : "Connections") : o.key === o.tab && pageOf(o.tab) === o.tab ? null : pagePath(o.tab);

/** Opens an option: its page, then focus on the option itself; one of Connections', that sheet; Move to the cloud, its sheet. */
export function openOption(o: SettingsOption) {
  if (o.opens === "connections") {
    openConnections();
    return;
  }
  if (o.opens === "move") {
    openMove();
    window.location.hash = tabHref(o.tab);
    return;
  }
  // The page itself, while an item is open on it: back to its list (a part of it closes the item as it reveals).
  if (o.key === o.tab) openItem.close?.();
  revealNext(o.key !== o.tab ? o.key : null);
  window.location.hash = o.key === "projects" ? formatRoute({ tab: "projects" }) : tabHref(o.tab);
}
