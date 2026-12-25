import type { GithubApp } from "../../../shared/contracts";

/** "a, b and c". */
export const listWords = (words: ReadonlyArray<string>): string =>
  words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1] ?? ""}`;

/** A day, as "Oct 27". */
export const dayWords = (iso: string, timeZone?: string): string =>
  new Date(iso).toLocaleDateString("en", { month: "short", day: "numeric", ...(timeZone === undefined ? {} : { timeZone }) });

/**
 * The default name: `fleetd on <hub>`, as GitHub takes it (34 characters at most), after the hub's label in this app,
 * else its address's first name (`devbox` of `devbox.tailnet.ts.net:4790`).
 */
export const appName = (label: string, address: string): string => {
  const host = address.replace(/^[a-z]+:\/\//u, "").split(/[.:/]/u)[0] ?? "";
  const hub = label.trim() !== "" ? label.trim() : /^\d+$/u.test(host) || host === "" ? "my workspace" : host;
  return `fleetd on ${hub}`.slice(0, 34).trim();
};

/** Where GitHub picks the repositories the workspace's own App works on. */
export const installUrl = (app: GithubApp): string => `https://github.com/apps/${app.slug}/installations/new`;

/** GitHub's trip in the web app: the person's own account, then the App's install page, then back to this very screen. */
export const goToGithub = (hub: string): ReturnType<typeof window.fleetd.cloud.connectGithub> =>
  window.fleetd.cloud.connectGithub(hub, { back: `${window.location.pathname}${window.location.hash}`, install: true });

/** The trip ended with GitHub asking an organization's owner. */
export const REQUESTED = "An owner of the organization must approve fleetd on GitHub. Once they do, it's installed here.";
