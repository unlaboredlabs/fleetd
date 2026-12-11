// Settings' links ride on the shell's route (shell/routes.ts): #/settings[/<tab>][?prompt=<id>&for=<machine>/<project>],
// and the Hub group's #/settings/hub/<page>. They make a built-in prompt and a project's texts linkable, from the
// palette or the screenshot suite. A tab is a page, or a part of one that was a page once (PART_OF): a link to it opens
// the page that holds it, at that part.
import { useRoute } from "../shell/navigation";
import { isHubTab, parseHash, toHash, type HubTab, type Screen, type SettingsTab } from "../shell/routes";

export { isHubTab };
export type Tab = SettingsTab;

export interface SettingsRoute {
  readonly tab: Tab;
  readonly prompt: string | null;
  readonly for: string | null;
  /** Hub › Machines: the machine whose page is open. */
  readonly machine?: string;
}

const settingsOf = (s: Screen): SettingsRoute =>
  s.id === "settings"
    ? { tab: s.tab, prompt: s.prompt ?? null, for: s.for ?? null, ...(s.machine === undefined ? {} : { machine: s.machine }) }
    : { tab: "general", prompt: null, for: null };

export const parseRoute = (hash: string): SettingsRoute => settingsOf(parseHash(hash));

export const useSettingsRoute = (): SettingsRoute => settingsOf(useRoute());

type RouteParts = { tab: Tab; prompt?: string | null; for?: string | null };

export const formatRoute = (r: RouteParts): string => toHash({ id: "settings", tab: r.tab, ...(r.prompt ? { prompt: r.prompt } : {}), ...(r.for ? { for: r.for } : {}) });

/**
 * A bot's pages, under tabs once a bot is opened from Settings › Bots: Bot, Instructions & memory and Automations, all
 * of that one bot (`for`). Projects without `for` is the list of bots.
 */
export const PROJECT_TABS: ReadonlyArray<Tab> = ["projects", "instructions", "automations"];
/**
 * A bot's page: one of its tabs (or a part of one), its built-in prompts, which open from the foot of Instructions, or
 * its vault, which opens from its Environment variables (a tab of its own once).
 */
export const isProjectTab = (tab: Tab): boolean => tab === "prompts" || tab === "project-vault" || (!isHubTab(tab) && PROJECT_TABS.includes(pageOf(tab)));

/** Usage & billing's two tabs: Billing only on a fleetd cloud workspace that has it (admin/billingQuery.ts). */
export const USAGE_TABS: ReadonlyArray<HubTab> = ["hub.usage", "hub.billing"];

/**
 * The tabs that were pages of their own and are now a part of another: Your devices and Workspaces & devices on Account; Updates,
 * Share links and Route browser traffic on Machines; Sign-in on People; Providers (the Workspace group's once) and the task
 * profiles (now Models) on AI; Every bot (a Workspace page once), with its Tools & skills and Instructions (Bot defaults'
 * tabs before that), on All bots, below the list; the vault key on Vault; Hub accounts (Setup's once, then the workspace's Claude key and GitHub App) on Connections, GitHub's page
 * once; a bot's Agents tab on its Bot page, at its AI. Every link to one still works: it opens the page at that part, which is marked for reveal by the tab's own name.
 */
const PART_OF: Partial<Record<Tab, Tab>> = {
  devices: "accounts",
  hubs: "accounts",
  agents: "projects",
  "hub.updates": "hub.machines",
  "hub.share": "hub.machines",
  "hub.browser": "hub.machines",
  "hub.signin": "hub.people",
  "hub.providers": "ai",
  "hub.profiles": "ai",
  "hub.agents": "projects",
  "hub.tools": "projects",
  "hub.instructions": "projects",
  "hub.vault": "vault",
  "hub.accounts": "hub.github",
};
/** The page a tab is on: itself, unless it is a part of another. */
export const pageOf = (tab: Tab): Tab => PART_OF[tab] ?? tab;

/**
 * What every bot gets, at All bots' foot (Every bot's page once, `hub.agents`, and its parts): its old addresses open
 * the list of bots, never a bot's page, and move to All bots' own (SettingsScreen.tsx).
 */
export const isEveryBot = (tab: Tab): boolean => isHubTab(tab) && pageOf(tab) === "projects";

const last = new Map<Tab, string>();
/** The project the project pages last showed: each of them opens on it. */
let lastProject: string | null = null;

/** Where a tab was left, so going back to it returns to the same prompt and project. */
export const tabHref = (tab: Tab): string => (isProjectTab(tab) ? formatRoute({ tab, for: lastProject }) : (last.get(tab) ?? formatRoute({ tab })));

/** The project a project page shows: the route's, else the last one shown, else the first of `projects`. */
export const projectFor = (route: Pick<SettingsRoute, "for">, projects: ReadonlyArray<{ machineId: string; projectId: string }> | undefined): string | null => {
  const known = (key: string | null) => key !== null && (projects === undefined || projects.some((p) => `${p.machineId}/${p.projectId}` === key));
  if (route.for !== null) return route.for;
  if (known(lastProject)) return lastProject;
  const first = projects?.[0];
  return first ? `${first.machineId}/${first.projectId}` : null;
};

/**
 * Records where the page is without a history entry: a reload or a copied link lands here again. replaceState fires no
 * hashchange, so it sends one for the route's readers (the sidebar follows the page).
 */
export function replaceRoute(r: RouteParts) {
  const next = formatRoute(r);
  last.set(r.tab, next);
  if (isProjectTab(r.tab) && r.for) lastProject = r.for;
  replaceHash(next);
}

/** The same for any hash. */
export function replaceHash(next: string) {
  if (window.location.hash === next) return;
  window.history.replaceState(window.history.state, "", next);
  window.dispatchEvent(new Event("hashchange"));
}
