// The app's hash routes (binding for every screen; the QA harness navigates by setting location.hash). A project's
// lead chat is the main surface, with its agents and PRs in the panel beside it (`/agents`, `/prs` after the
// project, and every other view of panel/tabs.ts likewise; the panel's row has fewer tabs than views, and
// panel/Sections.tsx says which tab each view lands in); Status, Factory (with its Agent time tab) and Settings are
// secondary.
// notes/electron-routes.md has the table. With several hubs, a route names its hub as `?at=<id>` (navigation.ts).
import { repoOfKey } from "../../../shared/gitHost.ts";
import { HUB_ID, type HubId } from "../../../shared/hubs";
import { isPanelTab, type PanelTab } from "../panel/tabIds";
import { onWeb } from "../../src/web";

export type { PanelTab } from "../panel/tabIds";

/** A project is (machine, project): the same repo can be checked out on two machines. */
export interface ProjectKey {
  readonly machineId: string;
  readonly projectId: string;
}

/** A PR: its repo ("owner/name"), or null to take the project's PR with that number. */
export interface PrKey {
  readonly repo: string | null;
  readonly number: number;
}

/** What the panel beside a project's chat shows: a tab's list, or one agent's work, one PR or one session from it. */
export type PanelView =
  | { readonly tab: "agents"; readonly agent: string | null }
  | { readonly tab: "prs"; readonly pr: PrKey | null }
  | { readonly tab: "sessions"; readonly session: string | null }
  /** The real iPhone's tab, or one of its lends' screens (live, or its replay). */
  | { readonly tab: "phone"; readonly session: string | null }
  /**
   * One of a project's skills by name, with its history (no tab: Settings › a bot's Memory lists them). `null`, the
   * list, is the panel's Agents; a link to it opens the settings (`projectSkills`).
   */
  | { readonly tab: "skills"; readonly skill: string | null }
  /**
   * The chat's artifacts, or one of them by name: its newest version, or `version`; or (`file`, with no artifact) a
   * file sent in the chat, shown as the artifacts are (screens/files).
   */
  | { readonly tab: "artifacts"; readonly artifact: string | null; readonly version?: number | undefined; readonly file?: string | undefined }
  /** Activity, or (`dms`) its log of the agents' DMs to each other: where the lead chat's DM count opens. */
  | { readonly tab: "activity"; readonly dms?: true }
  | { readonly tab: Exclude<PanelTab, "agents" | "prs" | "sessions" | "phone" | "skills" | "artifacts" | "activity"> };

/** A tab's own view: its list, no item. */
export const listView = (tab: PanelTab): PanelView => {
  switch (tab) {
    case "agents":
      return { tab, agent: null };
    case "prs":
      return { tab, pr: null };
    case "sessions":
    case "phone":
      return { tab, session: null };
    case "skills":
      return { tab, skill: null };
    case "artifacts":
      return { tab, artifact: null };
    default:
      return { tab };
  }
};

/** Whether the view is one item of its tab (an agent, a PR, a session, a skill), with its list a Back away. */
export const hasItem = (view: PanelView): boolean => {
  switch (view.tab) {
    case "agents":
      return view.agent !== null;
    case "prs":
      return view.pr !== null;
    case "sessions":
    case "phone":
      return view.session !== null;
    case "skills":
      return view.skill !== null;
    case "artifacts":
      return view.artifact !== null || view.file !== undefined;
    default:
      return false;
  }
};

/**
 * Where Back and Esc lead from a view that opened in a list's place: from an item its own list, and from the
 * decisions the History they open from; null for a list, which has nowhere to go back to.
 */
export const backView = (view: PanelView): PanelView | null => (hasItem(view) ? listView(view.tab) : view.tab === "decisions" ? listView("activity") : null);

export function panelPresentation(view: PanelView, simple?: boolean) {
  if (!simple) return "tabs";
  if (view.tab === "artifacts" || view.tab === "pinned") return "saved";
  if ((view.tab === "sessions" || view.tab === "phone" || view.tab === "skills" || view.tab === "prs") && hasItem(view)) return "detail";
  return "simple";
}

/**
 * A workspace page's tab is `hub.<page>`, its path `#/settings/hub/<page>`. Some tabs are parts of another's page now, and still open there
 * (settings/route.ts's PART_OF): `devices` and `hubs` on Account, `hub.updates`, `hub.share` and `hub.browser` on Machines,
 * `hub.signin` on People, `hub.providers` (Providers once) and `hub.profiles` (the task profiles) on AI, `hub.agents`
 * (Every bot, a Workspace page once), `hub.tools` on Bot defaults,
 * for owners and admins only, `hub.vault` on Vault, `hub.accounts` (Hub accounts once) on Connections
 * (`hub.github`). `hub.billing` is Usage & billing's second tab. `hub.setup` is no page: a link to it opens the setup
 * guide (#/setup), or Connections when GitHub's trip came back to it.
 * The built-in prompts (`prompts`, `hub.prompts`) are no tab: each opens from the foot of Memory or All bots.
 */
export const SETTINGS_TABS = [
  "general",
  "accounts",
  "ai",
  "vault",
  "your-memory",
  "devices",
  "hubs",
  "projects",
  "agents",
  "bot-memory",
  "automations",
  "rules",
  "prompts",
  "project-vault",
  "hub.people",
  "hub.usage",
  "hub.machines",
  "hub.providers",
  "hub.github",
  "hub.billing",
  "hub.signin",
  "hub.browser",
  "hub.audit",
  "hub.share",
  "hub.updates",
  "hub.agents",
  "hub.profiles",
  "hub.tools",
  "hub.prompts",
  "hub.accounts",
  "hub.vault",
  "hub.setup",
] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];
export type HubTab = Extract<SettingsTab, `hub.${string}`>;

/** A page of the Hub group: an owner's or admin's only. */
export const isHubTab = (tab: SettingsTab): tab is HubTab => tab.startsWith("hub.");

/**
 * `at`: which of the app's hubs the screen is on (`?at=<id>`); absent, the hub of the screen before it
 * (navigation.ts). A single-hub app's routes never name it.
 */
export type Screen = ScreenOf & { readonly at?: HubId };

type ScreenOf =
  /** `#/`: the last project opened, else the first; the frame resolves it once the projects have loaded. */
  | { readonly id: "home" }
  /**
   * A project's lead chat; `message` scrolls to one message (a clicked notification). `panel` opens the panel on a
   * view; without it the panel shows what the window last had, if it is open.
   */
  | { readonly id: "project"; readonly project: ProjectKey; readonly message: string | null; readonly panel?: PanelView }
  /** Screens (D305): every live and recent screen you can see, or one of them open, which takes the page. */
  | { readonly id: "screens"; readonly open: { readonly project: ProjectKey; readonly session: string } | null }
  /** Merges and what they cost the person (D33), for one project (`?project=<machine>/<project>`) or (null) all. */
  | { readonly id: "factory"; readonly project: ProjectKey | null }
  /**
   * Factory's Agent time tab, the time inspector, for one order or (null) the fleet: `#/factory/time[/order/<id>]`.
   */
  | { readonly id: "time"; readonly orderId: string | null }
  | { readonly id: "projects.add" }
  /** Connections (D653): a sheet over the screen it opened from, as New bot is (connections/ConnectionsHost). */
  | { readonly id: "connections" }
  /**
   * A tab; `prompt` and `for` ("<machine>/<project>") link one built-in prompt and a project's texts (the hub-wide
   * prompts with no `for`); `machine` opens one machine's page under Hub › Machines.
   */
  | {
      readonly id: "settings";
      readonly tab: SettingsTab;
      readonly prompt?: string;
      readonly for?: string;
      readonly machine?: string;
    }
  /** A fleetd://pair link prefills the hub and code; the screen still asks before it pairs. */
  | { readonly id: "onboarding"; readonly hub: string | null; readonly code: string | null }
  /** The hub admin's setup: the welcome, one step open, or the end. */
  | { readonly id: "setup"; readonly view: string | null }
  /**
   * Get started, fleetd cloud's first run (screens/start); `sample` shows one of its sample views. `again`: opened
   * again from Settings' Setup guide, so it stays (every step done) once nothing is left, where it would go home.
   */
  | { readonly id: "start"; readonly sample: string | null; readonly again?: true }
  /** One session in a window of its own (the pop-out, for taking over); the main window shows it in the panel. */
  | { readonly id: "session"; readonly project: ProjectKey; readonly session: string };

export const HOME: Screen = { id: "home" };

const isSettingsTab = (tab: string): tab is SettingsTab => SETTINGS_TABS.some((t) => t === tab);

/** `#/settings/hub/<page>[/<machine>]`: a Hub page; an unknown one is People. */
const hubScreen = (page: string | undefined, machine: string | undefined, query: URLSearchParams): ScreenOf => {
  const tab = `hub.${page ?? ""}`;
  const hubTab = isSettingsTab(tab) && isHubTab(tab) ? tab : "hub.people";
  if (hubTab === "hub.machines" && machine !== undefined) return { id: "settings", tab: hubTab, machine };
  const prompt = query.get("prompt");
  return hubTab === "hub.prompts" && prompt ? { id: "settings", tab: hubTab, prompt } : { id: "settings", tab: hubTab };
};

const decode = (segment: string): string | null => {
  try {
    const value = decodeURIComponent(segment);
    return value === "" ? null : value;
  } catch {
    return null;
  }
};

const prNumber = (segment: string | undefined): number | null =>
  segment !== undefined && /^[1-9][0-9]{0,9}$/u.test(segment) ? Number(segment) : null;

/** `12` or `[<host>/]<owner>/<name>/12` after the project; anything else opens the list alone. */
const prKey = (rest: ReadonlyArray<string>): PrKey | null => {
  const [a, b, c] = rest;
  if (rest.length === 1) {
    const number = prNumber(a);
    return number === null ? null : { repo: null, number };
  }
  if (rest.length === 4) {
    const repo = repoOfKey(rest.slice(0, 3).join("/"));
    const number = prNumber(rest[3]);
    return repo && number !== null ? { repo, number } : null;
  }
  const number = prNumber(c);
  return rest.length === 3 && number !== null ? { repo: `${a ?? ""}/${b ?? ""}`, number } : null;
};

/** A chat file's id in a route (`F12`): never an artifact's name, which is lowercase. */
const fileId = (value: string | undefined): string | undefined => (value !== undefined && /^F[1-9][0-9]{0,15}$/u.test(value) ? value : undefined);

/** A version's number in a route: a positive whole number. */
const versionNumber = (value: string | undefined): number | undefined => (value !== undefined && /^[1-9][0-9]{0,8}$/u.test(value) ? Number(value) : undefined);

/**
 * `prs[/<pr>]`, `agents[/<lane>]`, `sessions[/<id>]`, `phone[/<id>]`, `skills[/<name>]`, `artifacts[/<name>[/<version>]]` or
 * `artifacts/file/<id>`, `activity[/dms]` or another
 * tab's name after the project; else, no view.
 */
const panelView = (rest: ReadonlyArray<string>): PanelView | null => {
  const [tab, ...item] = rest;
  if (tab === "prs") return { tab, pr: prKey(item) };
  if (tab === "agents") return { tab, agent: item.length === 1 ? (item[0] ?? null) : null };
  if (tab === "sessions" || tab === "phone") return { tab, session: item.length === 1 ? (item[0] ?? null) : null };
  if (tab === "skills") return { tab, skill: item.length === 1 ? (item[0] ?? null) : null };
  if (tab === "artifacts") {
    const file = item[0] === "file" && item.length === 2 ? fileId(item[1]) : undefined;
    if (file !== undefined) return { tab, artifact: null, file };
    return item.length === 1 || item.length === 2 ? { tab, artifact: item[0] ?? null, version: versionNumber(item[1]) } : { tab, artifact: null };
  }
  if (tab === "activity") return item.length === 1 && item[0] === "dms" ? { tab, dms: true } : { tab };
  return isPanelTab(tab) ? listView(tab) : null;
};

/** "<machine>/<project>": the project's id is everything after the first slash. */
const projectParam = (value: string | null): ProjectKey | null => {
  const at = value?.indexOf("/") ?? -1;
  if (value === null || at <= 0 || at === value.length - 1) return null;
  return { machineId: value.slice(0, at), projectId: value.slice(at + 1) };
};

/** `order/<id>` after the time inspector's path; anything else is the fleet. */
const timeOf = (rest: ReadonlyArray<string>): ScreenOf => {
  const [a, b] = rest;
  return { id: "time", orderId: a === "order" && b !== undefined ? b : null };
};

const screenOf = (parts: ReadonlyArray<string>, query: URLSearchParams): ScreenOf => {
  const [head, a, b] = parts;
  switch (head) {
    case "project": {
      if (a === undefined || b === undefined) return HOME;
      const panel = panelView(parts.slice(3));
      // The skills' list moved to the project's settings: an older link to it opens them there.
      if (panel?.tab === "skills" && panel.skill === null) return projectSkills({ machineId: a, projectId: b });
      return { id: "project", project: { machineId: a, projectId: b }, message: query.get("message") || null, ...(panel === null ? {} : { panel }) };
    }
    case "screens": {
      const id = parts[3];
      return { id: "screens", open: a === undefined || b === undefined || id === undefined ? null : { project: { machineId: a, projectId: b }, session: id } };
    }
    case "session": {
      const id = parts[3];
      return a === undefined || b === undefined || id === undefined ? HOME : { id: "session", project: { machineId: a, projectId: b }, session: id };
    }
    case "factory":
      if (a === "time") return timeOf(parts.slice(2));
      return { id: "factory", project: projectParam(query.get("project")) };
    case "projects":
      return a === "add" ? { id: "projects.add" } : HOME;
    case "connections":
      return { id: "connections" };
    case "settings": {
      if (a === "hub") return hubScreen(b, parts[3], query);
      const [prompt, project] = [query.get("prompt"), query.get("for")];
      const tab = a !== undefined && isSettingsTab(a) && !isHubTab(a) ? a : "general";
      return {
        id: "settings",
        tab,
        ...(prompt ? { prompt } : {}),
        ...(project ? { for: project } : {}),
      };
    }
    case "onboarding":
      // Pairing a hub is the desktop app's; the web app's teams come with the sign-in.
      if (onWeb()) return HOME;
      return { id: "onboarding", hub: query.get("hub") || null, code: query.get("code") || null };
    case "setup":
      return { id: "setup", view: a ?? null };
    case "start":
      return { id: "start", sample: query.get("sample") || null, ...(query.get("again") === "1" ? { again: true as const } : {}) };
    default:
      // The removed surfaces (#/board, #/order, #/inbox, #/agents, #/prs, #/status) and anything unknown land on the home project.
      return HOME;
  }
};

/** Any hash, including a hand-typed or stale one, gives a screen; what isn't one is home. */
export const parseHash = (hash: string): Screen => {
  const raw = hash.replace(/^#\/?/u, "");
  const at = raw.indexOf("?");
  const path = at === -1 ? raw : raw.slice(0, at);
  const query = new URLSearchParams(at === -1 ? "" : raw.slice(at + 1));
  const parts: Array<string> = [];
  for (const segment of path.split("/")) {
    if (segment === "") continue;
    const value = decode(segment);
    if (value === null) return HOME;
    parts.push(value);
  }
  const screen = screenOf(parts, query);
  const hub = query.get("at");
  return hub !== null && HUB_ID.test(hub) ? { ...screen, at: hub } : screen;
};

const panelPath = (view: PanelView): Array<string> => {
  if (view.tab === "agents") return view.agent === null ? ["agents"] : ["agents", view.agent];
  if (view.tab === "sessions" || view.tab === "phone") return view.session === null ? [view.tab] : [view.tab, view.session];
  if (view.tab === "skills") return view.skill === null ? ["skills"] : ["skills", view.skill];
  if (view.tab === "artifacts" && view.artifact === null && view.file !== undefined) return ["artifacts", "file", view.file];
  if (view.tab === "artifacts") return view.artifact === null ? ["artifacts"] : ["artifacts", view.artifact, ...(view.version === undefined ? [] : [String(view.version)])];
  if (view.tab === "activity") return view.dms === true ? ["activity", "dms"] : ["activity"];
  if (view.tab !== "prs") return [view.tab];
  const pr = view.pr;
  return pr === null ? ["prs"] : ["prs", ...(pr.repo === null ? [] : pr.repo.split("/")), String(pr.number)];
};

const path = (screen: Screen): Array<string> => {
  switch (screen.id) {
    case "home":
      return [];
    case "project":
      return ["project", screen.project.machineId, screen.project.projectId, ...(screen.panel === undefined ? [] : panelPath(screen.panel))];
    case "time":
      return screen.orderId === null ? ["factory", "time"] : ["factory", "time", "order", screen.orderId];
    case "projects.add":
      return ["projects", "add"];
    case "settings":
      return ["settings", ...screen.tab.split("."), ...(screen.machine === undefined ? [] : [screen.machine])];
    case "setup":
      return screen.view === null ? ["setup"] : ["setup", screen.view];
    case "session":
      return ["session", screen.project.machineId, screen.project.projectId, screen.session];
    case "screens":
      return screen.open === null ? ["screens"] : ["screens", screen.open.project.machineId, screen.open.project.projectId, screen.open.session];
    case "factory":
    case "onboarding":
    case "start":
    case "connections":
      return [screen.id];
  }
};

export const toHash = (screen: Screen): string => {
  const query = new URLSearchParams();
  if (screen.id === "project" && screen.message !== null) query.set("message", screen.message);
  if (screen.id === "onboarding") {
    if (screen.hub !== null) query.set("hub", screen.hub);
    if (screen.code !== null) query.set("code", screen.code);
  }
  if (screen.id === "start" && screen.sample !== null) query.set("sample", screen.sample);
  if (screen.id === "start" && screen.again === true) query.set("again", "1");
  if (screen.id === "factory" && screen.project !== null) query.set("project", `${screen.project.machineId}/${screen.project.projectId}`);
  if (screen.id === "settings") {
    if (screen.prompt !== undefined) query.set("prompt", screen.prompt);
    if (screen.for !== undefined) query.set("for", screen.for);
  }
  if (screen.at !== undefined) query.set("at", screen.at);
  // A project's "<machine>/<project>" reads as one in a copied link.
  const q = query.toString().replaceAll("%2F", "/");
  return `#/${path(screen).map(encodeURIComponent).join("/")}${q === "" ? "" : `?${q}`}`;
};

/** A project's chat with the panel on `panel`. */
export const panelRoute = (project: ProjectKey, panel: PanelView): Screen => ({ id: "project", project, message: null, panel });

/** A bot's skills: its Memory in Settings, whose Skills list has every one (settings/Skills.tsx). */
export const projectSkills = (project: ProjectKey): Screen & { readonly id: "settings" } => ({ id: "settings", tab: "bot-memory", for: `${project.machineId}/${project.projectId}` });

/** The same screen on hub `at`; none says the hub of the screen before. */
export const onHub = (screen: Screen, at: HubId | undefined): Screen => {
  if (at === undefined) {
    const { at: _at, ...rest } = screen;
    return rest;
  }
  return { ...screen, at };
};

export const sameProject = (a: ProjectKey | null, b: ProjectKey | null): boolean =>
  a === b || (a !== null && b !== null && a.machineId === b.machineId && a.projectId === b.projectId);
