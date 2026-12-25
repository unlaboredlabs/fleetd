// What only this browser knows of a team's Get started (state.ts): GitHub skipped (or asked of an organization's
// owner), and Skip for now pressed. Small, for the first run and the You menu to read without the page.
import { useEffect, useState } from "react";
import { onWeb } from "../../src/web";
import { parseHash, type Screen } from "../shell/routes";
import { billingReturnOf, withoutBillingReturn } from "../../../shared/billing";

/** What this browser keeps for a team: GitHub skipped (or asked of an owner), and Skip for now pressed. */
export interface Kept {
  readonly github?: "skipped" | "requested";
  readonly later?: true;
  /** The repo picked on Get started (`owner/name`), or "" to start without one: kept across GitHub's and Stripe's trips. */
  readonly repo?: string;
  /** A computer of the person's own asked for instead of fleetd's computers. */
  readonly own?: true;
  /** The plan picked on Start, by its key. */
  readonly plan?: string;
  /** Start was pressed and Stripe's checkout opened: back with `?billing=paid`, the bot starts by itself. */
  readonly starting?: true;
  /** The model's provider picked on Get started; none: the one already connected. */
  readonly model?: "claude" | "google" | "openai" | "xai";
  /** The model step opened again with Change. */
  readonly modelOpen?: true;
  /** The cloud's model sign-in left until after Start's checkout. */
  readonly modelLater?: true;
  /** The steps left couldn't be told by the model's first provider alone last time: every one is asked at once (state.ts). */
  readonly modelAll?: true;
  /** This app opened the workspace once already: a workspace with a bot no longer opens on Get started (firstOpen.tsx). */
  readonly opened?: true;
}

const keyOf = (hub: string) => `fleetd.start.${hub}`;

export const readKept = (hub: string): Kept => {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(keyOf(hub)) ?? "{}");
    if (typeof raw !== "object" || raw === null) return {};
    const { github, later, repo, own, plan, starting, model, modelOpen, modelLater, modelAll, opened } = raw as Record<string, unknown>;
    return {
      ...(github === "skipped" || github === "requested" ? { github } : {}),
      ...(later === true ? { later } : {}),
      ...(typeof repo === "string" && repo.length <= 200 ? { repo } : {}),
      ...(own === true ? { own } : {}),
      ...(typeof plan === "string" && plan.length <= 32 ? { plan } : {}),
      ...(starting === true ? { starting } : {}),
      ...(model === "claude" || model === "google" || model === "openai" || model === "xai" ? { model } : {}),
      ...(modelOpen === true ? { modelOpen } : {}),
      ...(modelLater === true ? { modelLater } : {}),
      ...(modelAll === true ? { modelAll } : {}),
      ...(opened === true ? { opened } : {}),
    };
  } catch {
    return {};
  }
};

const listeners = new Set<() => void>();

export const writeKept = (hub: string, change: Partial<Record<keyof Kept, Kept[keyof Kept] | null>>): void => {
  const was = readKept(hub);
  const next = Object.fromEntries(Object.entries({ ...was, ...change }).filter(([, v]) => v !== null && v !== undefined));
  try {
    window.localStorage.setItem(keyOf(hub), JSON.stringify(next));
  } catch {
    // A browser that keeps nothing asks again next time: nothing is lost but the Skip.
  }
  for (const l of listeners) l();
};

/**
 * Whether the app asks first, before a chat, whether Get started opens (firstOpen.tsx): on a self-hosted workspace's
 * home, with no chat of it opened here before (`openedChat`), once, and never after Skip for now.
 */
export const asksFirst = (hub: { readonly id: string; readonly cloud?: boolean | undefined }, home: boolean, openedChat: boolean): boolean => {
  if (!home || openedChat || hub.cloud === true) return false;
  const kept = readKept(hub.id);
  return kept.opened !== true && kept.later !== true;
};

export const useKept = (hub: string): Kept => {
  const [kept, setKept] = useState(() => readKept(hub));
  useEffect(() => {
    const again = () => setKept(readKept(hub));
    again();
    listeners.add(again);
    return () => void listeners.delete(again);
  }, [hub]);
  return kept;
};

/** Teams whose Skip for now was pressed since this page loaded: a team that can't run anything yet (runs.ts) opens on
 * Get started again after a reload, whatever is kept, but not while the person goes on past it. */
const skippedHere = new Set<string>();

export const skipHere = (hub: string): void => void skippedHere.add(hub);

export const skipHolds = (hub: string, kept: boolean, idle: boolean | undefined): boolean => skippedHere.has(hub) || (kept && idle === false);

/** For tests: a page loaded again. */
export const forgetSkips = (): void => skippedHere.clear();

/**
 * Whether a team has Get started: a team of fleetd cloud in the web app, or one the account brought in the desktop app.
 * A team paired with a code (its hub_info's word alone) has no sign-in for its cloud calls: it keeps Where agents run.
 */
export const hasStart = (hub: { readonly cloud?: boolean | undefined; readonly codePaired?: true | undefined }): boolean => hub.cloud === true && (onWeb() || hub.codePaired !== true);

/**
 * Whether a workspace opens on Get started for its owners and admins: a cloud team's (hasStart), and a self-hosted
 * workspace's, whose steps are the same three on its own machine (state.ts's self path).
 */
export const startsHere = (hub: { readonly cloud?: boolean | undefined; readonly codePaired?: true | undefined }): boolean => hasStart(hub) || hub.cloud !== true;

/** Where Get started is for this team; `again`, opened again from Settings' Setup guide, so it stays once done. */
export const startScreen = (hub: string, again = false): Screen => ({
  id: "start",
  sample: null,
  ...(again ? { again: true as const } : {}),
  at: hub,
});

/** What GitHub's trip ended on, from the `?github=` it came back with; null when this page wasn't its end. */
export type GithubReturn = { readonly at: "connected" | "installed" | "requested" } | { readonly at: "failed"; readonly why: string };

const githubReturnOf = (search: string): GithubReturn | null => {
  const query = new URLSearchParams(search);
  const said = query.get("github");
  if (said === "connected" || said === "installed" || said === "requested") return { at: said };
  if (said === "failed")
    return {
      at: "failed",
      // Words only: an address in them (GitHub's own, say) is never shown raw.
      why:
        (query.get("why") ?? "")
          .replace(/\s*\((?:https?:\/\/|www\.)[^)]*\)/giu, "")
          .replace(/\b(?:https?:\/\/|www\.)\S*?(?=[.,;:!?)]?(?:\s|$))/giu, "")
          .replace(/\s+([.,:;])/gu, "$1")
          .replace(/\s+/gu, " ")
          .trim()
          .slice(0, 300) || "GitHub didn't finish connecting.",
    };
  return null;
};

/** The same address without GitHub's words, for history.replaceState once they are read. */
const withoutGithubReturn = (search: string): string => {
  const query = new URLSearchParams(search);
  query.delete("github");
  query.delete("why");
  const left = query.toString();
  return left === "" ? "" : `?${left}`;
};

let returned: { readonly said: GithubReturn; readonly to: Screen } | null | undefined;
let setupSeen = false;

/** GitHub's words in the address, once per page load, and the screen they came back to; the address cleaned of them. */
export const readReturn = () => {
  if (returned !== undefined) return returned;
  const said = githubReturnOf(window.location.search);
  if (said !== null) window.history.replaceState(window.history.state, "", `${window.location.pathname}${withoutGithubReturn(window.location.search)}${window.location.hash}`);
  returned = said === null ? null : { said, to: parseHash(window.location.hash) };
  return returned;
};

/**
 * What GitHub's trip ended on, read once per page load from the address it came back to, which is cleaned of it at
 * once whatever screen that is (Get started, or Settings › Workspace › GitHub's Connect GitHub): the web app's boot calls
 * this before the app starts. Only a trip that came back to Get started is Get started's to show.
 */
export const takeGithubReturn = (): GithubReturn | null => {
  const back = readReturn();
  return back !== null && back.to.id === "start" ? back.said : null;
};

/** Where GitHub's trip comes back to Settings: its GitHub page, and the addresses it had before (Setup, Hub accounts). */
export const GITHUB_TABS: ReadonlySet<string> = new Set(["hub.github", "hub.setup", "hub.accounts"]);

/** A trip that came back to Settings › Workspace › GitHub, until that page has shown it (sawSetupReturn). */
export const setupGithubReturn = (): GithubReturn | null => {
  const back = readReturn();
  return back !== null && !setupSeen && back.to.id === "settings" && GITHUB_TABS.has(back.to.tab) ? back.said : null;
};

export const sawSetupReturn = (): void => {
  setupSeen = true;
};

/** For tests: read the address again. */
export const resetReturn = (): void => {
  returned = undefined;
  setupSeen = false;
};

let billingBack: "paid" | "cancelled" | null | undefined;

/**
 * What Stripe's checkout came back with (`?billing=paid` or `cancelled`), when it came back to Get started: read once
 * per page load and cleaned from the address at once, so a reload doesn't say it again. Billing's own page reads its
 * own way back; a checkout opened from here always comes back here.
 */
export const takeBillingBack = (): "paid" | "cancelled" | null => {
  if (billingBack !== undefined) return billingBack;
  const said = billingReturnOf(window.location.search);
  billingBack = said !== null && parseHash(window.location.hash).id === "start" ? said : null;
  if (billingBack !== null) window.history.replaceState(window.history.state, "", `${window.location.pathname}${withoutBillingReturn(window.location.search)}${window.location.hash}`);
  return billingBack;
};
