// The hub admin's setup steps as the hub serves them (setup_list, hub/setup): `fleetd init`, the first run and the
// setup guide it relaunches (Settings › Workspace › Setup guide) render the same ones, and the app keeps no catalog of
// its own. These are the words around them, and where in Settings each step's result lives.

import type { HubSetupStep, SetupNeed, SetupStatus } from "../../../shared/contracts";
import type { Screen } from "../shell/routes";
import { adminGroup } from "../../../shared/settingsPages";

export type SetupStep = HubSetupStep;

export const needWords = (need: SetupNeed): string =>
  need.kind === "required" ? "Required" : need.kind === "before" ? `Before ${need.what}` : "Optional";

/** A step's status in words: none while it is simply to do (its need says it). */
export const statusWords = (status: SetupStatus): string | undefined =>
  status === "done" ? "Done" : status === "look" ? "Needs a look" : undefined;

/** Required and not set up, or failing, as the hub counts `requiredLeft`: agents can't run until none is left. */
export const isRequiredLeft = (step: SetupStep): boolean =>
  step.need.kind === "required" && (step.status === "todo" || (step.status === "look" && step.failing === true));

export const requiredLeft = (steps: ReadonlyArray<SetupStep>): number => steps.filter(isRequiredLeft).length;

/** The steps the guide always shows, with its own Pick a repo after them: a model, then GitHub. */
const MAIN: ReadonlyArray<string> = ["claude", "github"];

/**
 * The guide's split: `main`, the steps it walks (a workspace step while it keeps agents from running, as the count
 * says, then a model and GitHub, in the hub's order), and `more`, the rest, folded under More (1Password, people, a
 * Mac, and the workspace's own steps once they don't block: a machine that already takes agents, an address that only
 * this machine reaches, aren't steps to walk). A walk of the first run counted seven steps, three of them for later,
 * and showed commands for a machine already added.
 */
export function splitSteps(steps: ReadonlyArray<SetupStep>): { main: SetupStep[]; more: SetupStep[] } {
  const isMain = (st: SetupStep) => MAIN.includes(st.id) || isRequiredLeft(st);
  return { main: steps.filter(isMain), more: steps.filter((st) => !isMain(st)) };
}

/**
 * The guide's one count, the same as Settings' Setup guide badge and the status bar's (the hub's `requiredLeft`):
 * what is left before agents can run. The guide said "1 of 7 done. 1 required…" while Settings said "1 left".
 */
export const leftLine = (left: number): string =>
  left === 0 ? "Agents can run." : `${String(left)} ${left === 1 ? "step" : "steps"} left before agents can run.`;

/**
 * How long a step's Test may take: 1Password's first on a machine installs the SDK (the hub waits 230 s for the node),
 * then the hub reruns its checks.
 */
export const testMs = (step: SetupStep): number => (step.id === "onepassword" ? 300_000 : 120_000);

/** Where a step's result is saved in the app: a page, and on a page that gathers several, the part (useReveal). */
export interface Place {
  readonly label: string;
  readonly screen: Screen;
  readonly reveal?: string;
}

/** A page of the admins' group, opened by its place: "Open Workspace › Machines", or Team's on a fleetd cloud team. */
const admin = (place: string, cloud: boolean): Place | undefined => {
  const open = (...parts: string[]) => `Open ${[adminGroup(cloud), ...parts].join(" › ")}`;
  switch (place) {
    case "claude":
      return { label: "Open Settings › AI & models", screen: { id: "settings", tab: "ai" }, reveal: "ai" };
    case "github":
      return { label: open("Connections", "GitHub"), screen: { id: "settings", tab: "hub.github" }, reveal: "admin.github" };
    case "machines":
      return { label: open("Machines"), screen: { id: "settings", tab: "hub.machines" } };
    case "invites":
      return { label: open("People"), screen: { id: "settings", tab: "hub.people" } };
    case "sandboxes":
      return { label: open("Machines", "Providers"), screen: { id: "settings", tab: "hub.machines" }, reveal: "hub.sandboxes" };
    default:
      return undefined;
  }
};

/** Beside the Workspace page, each person's own side of a step; 1Password is only a person's own. */
const OWN: Readonly<Record<string, Place>> = {
  claude: { label: "Open Account", screen: { id: "settings", tab: "accounts" }, reveal: "claude" },
  github: { label: "Open Account", screen: { id: "settings", tab: "accounts" }, reveal: "github" },
  onepassword: { label: "Open Account › 1Password", screen: { id: "settings", tab: "accounts" }, reveal: "onepassword" },
};

/**
 * The step's `place` as the pages to open: a page of Settings' Workspace group, and for Claude and GitHub also your own
 * account under You; for 1Password, only yours. A place this app doesn't know (a newer hub's step) opens nothing; the
 * step's guide still says it.
 */
export const placesOf = (step: SetupStep, cloud = false): ReadonlyArray<Place> => {
  if (step.place === undefined) return [];
  return [admin(step.place, cloud), OWN[step.place]].filter((p): p is Place => p !== undefined);
};
