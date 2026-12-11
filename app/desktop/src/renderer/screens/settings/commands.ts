// Settings in the command palette: its pages and a few settings by their own names. One entry per place:
// Notifications covers its sound and badge, and the theme commands cover Appearance. The Hub group's pages are offered
// to its owners and admins only. main.tsx registers them once, with the app's data layer.
import { registerCommands, type Command } from "../palette";
import type { DataLayer } from "../../src/data/queries";
import type { HubInfoOutput } from "../../../shared/contracts";
import { administers } from "../admin/model";
import { toHash, type HubTab } from "../shell/routes";
import { tabHref } from "./route";
import { revealNext } from "./search";
import { vaultServed } from "./vaultModel";
import { onWeb } from "../../src/web";

const go = (hash: string) => {
  window.location.hash = hash;
};

const pages: Command[] = [
  {
    id: "go:settings.notifications",
    title: "Notifications",
    detail: "What alerts you",
    group: "settings",
    keywords: ["alerts", "mute", "notify me when"],
    run: () => {
      revealNext("notifications");
      go(tabHref("general"));
    },
  },
  {
    id: "go:settings.prompts",
    title: "Built-in prompts",
    detail: "What fleetd itself tells a bot's agents",
    group: "settings",
    keywords: ["prompts", "templates", "system prompt"],
    run: () => go(tabHref("prompts")),
  },
  {
    id: "go:settings.projects",
    title: "Bot settings",
    detail: "A bot's name, repos, environment variables, computer and MCP servers, or delete it",
    group: "settings",
    keywords: ["env", "secrets", "setup", "computer", "image", "mcp", "integrations", "delete bot", "rename"],
    run: () => go(tabHref("projects")),
  },
  {
    id: "go:settings.instructions",
    title: "Instructions & memory",
    detail: "A bot's own instructions, and what its leads remember",
    group: "settings",
    keywords: ["custom instructions", "rules", "memory", "remember"],
    run: () => go(tabHref("instructions")),
  },
  {
    id: "go:settings.accounts",
    title: "Account",
    detail: "Your name, fleetd account, GitHub, 1Password, workspaces and devices",
    group: "settings",
    keywords: ["github", "1password", "account", "accounts", "profile", "name", "connections", "workspaces", "devices"],
    run: () => go(tabHref("accounts")),
  },
  {
    id: "go:settings.your-memory",
    title: "Memory",
    detail: "How you work, as the leads remember it: yours alone",
    group: "settings",
    keywords: ["memory", "remember", "forget", "preferences"],
    run: () => go(tabHref("your-memory")),
  },
  {
    id: "go:settings.devices",
    title: "Your devices",
    detail: "Account: the devices signed in as you, and Pair a phone",
    group: "settings",
    keywords: ["phone", "pair", "qr", "mobile", "devices"],
    run: () => go(tabHref("devices")),
  },
  {
    id: "go:settings.hubs",
    title: "Workspaces",
    detail: onWeb() ? "Your fleetd account's workspaces, and your devices" : "The workspaces this app is paired with, and your devices",
    group: "settings",
    keywords: ["hub", "hubs", "pair", "add a workspace", "connections"],
    run: () => go(tabHref("hubs")),
  },
  {
    id: "go:settings.updates",
    title: "Version",
    detail: "Whether fleetd is up to date",
    group: "settings",
    keywords: ["version", "update", "upgrade", "edge", "channel"],
    run: () => {
      revealNext("general.updates");
      go(tabHref("general"));
    },
  },
  // A setting by its own name, typed rather than listed, so "agents at once" or "max agents" finds it.
  ...(
    [
      ["Agents at once", "How many of a bot's agents run at once", "agents", ["max agents", "agents", "limit", "at once", "cap", "concurrency"]],
      ["Workspace", "The connection to the workspace, and disconnecting", "hubs", ["connection", "disconnect", "key"]],
    ] as const
  ).map(
    ([title, detail, tab, keywords]): Command => ({
      id: `setting:${title}`,
      title,
      detail,
      group: "settings",
      keywords,
      searchOnly: true,
      run: () => go(tabHref(tab)),
    }),
  ),
];

/** Registers the Settings pages with the palette, for the life of the app. Returns the unregister. */
export function registerSettingsCommands(layer: DataLayer): () => void {
  // The Hub group, for an owner or admin as hub_info last said (D211).
  const info = layer.toolQuery("hub_info", {});
  const admin = () => administers(layer.queryClient.getQueryData<HubInfoOutput>(info.queryKey));
  // A fleetd cloud workspace, as its hub_info's `leftOut` says (only the cloud leaves tools out): Billing and Sign-in
  // are its alone.
  const cloud = () => (layer.queryClient.getQueryData<HubInfoOutput>(info.queryKey)?.leftOut?.length ?? 0) > 0;
  const vault = () => vaultServed(layer.store.getState().features);
  const offPages = registerCommands([
    {
      id: "settings.open",
      title: "Settings",
      detail: "You, your bots, and the workspace",
      group: "settings",
      keywords: ["preferences", "administration"],
      run: () => go(tabHref("general")),
    },
    ...pages,
    {
      id: "go:settings.vault",
      title: "Vault",
      detail: "The workspace's logins, cards and addresses that agents fill",
      group: "settings",
      keywords: ["vault", "passwords", "logins", "cards", "credit card", "addresses", "secrets"],
      enabled: vault,
      run: () => go(tabHref("vault")),
    },
  ]);
  const hubPage = (id: string, title: string, detail: string, tab: HubTab, keywords: ReadonlyArray<string>, onCloud = false): Command => ({
    id,
    title,
    detail,
    group: "settings",
    keywords: ["hub", "administration", "admin", ...keywords],
    enabled: onCloud ? () => admin() && cloud() : admin,
    run: () => go(toHash({ id: "settings", tab })),
  });
  const offAdmin = registerCommands([
    hubPage("go:hub.people", "People", "Who is in the workspace, their roles, invites and spend limits", "hub.people", ["people", "members", "team", "invite", "roles", "remove", "spend limit"]),
    hubPage("go:hub.usage", "Usage", "Usage & billing: time and spend by person and bot", "hub.usage", ["usage", "hours", "spend", "cost", "minutes"]),
    hubPage("go:hub.billing", "Billing", "Usage & billing: the plan, credits, spend cap and invoices", "hub.billing", ["billing", "plan", "credits", "payment", "invoice", "spend cap", "subscription"], true),
    hubPage("go:hub.signin", "Sign-in", "People: how people sign in to the workspace", "hub.signin", ["sign in", "sign-in", "login", "google only", "email domain"], true),
    hubPage("go:hub.browser", "Route browser traffic", "Machines: route your agents' browser traffic through one of your computers or your own proxy", "hub.browser", ["route browser traffic", "browser address", "ip", "home ip", "proxy", "my computer", "through my computer", "browser traffic"], true),
    hubPage("go:hub.audit", "Audit log", "Who did what in the workspace", "hub.audit", ["audit", "log", "history", "security", "who did", "export", "csv"]),
    hubPage("go:hub.share", "Share links", "Machines: dev servers shared as links, and stopping them", "hub.share", ["share", "share link", "preview", "dev server", "port", "link"]),
    hubPage("go:hub.machines", "Machines", "Add a machine, its roles, max agents, updates, share links", "hub.machines", ["machine", "add machine", "fleet cap", "machine roles", "update", "upgrade", "move to the cloud"]),
    hubPage("go:hub.agents", "What every bot gets", "All bots: the instructions, skills and built-in prompts every bot gets", "hub.agents", ["skills", "every bot", "all bots", "bot defaults", "instructions"]),
    hubPage("go:hub.profiles", "Models", "AI: what leads and agents think with, and how hard they reason", "hub.profiles", ["models", "model", "reasoning", "lead model", "profiles"]),
    hubPage("go:hub.tools", "Workspace-wide skills", "All bots: the skills every bot gets", "hub.tools", ["skills", "tools & skills", "global", "every bot"]),
    hubPage("go:hub.instructions", "Instructions for every bot", "All bots: what every agent of every bot is told", "hub.instructions", ["instructions", "global", "every bot"]),
    hubPage("go:hub.github", "Connections", "The workspace's GitHub App, and the apps and servers bots reach", "hub.github", ["connections", "github", "github app", "install", "repositories", "repos", "mcp", "apps"]),
    // Its page opens the setup guide itself: #/setup, or Get started on a fleetd cloud team.
    hubPage("go:hub.setup", "Setup guide", "Walk through setting up the workspace again", "hub.setup", ["setup", "guided setup", "first run", "steps", "fleetd init"]),
  ]);
  return () => {
    offAdmin();
    offPages();
  };
}
