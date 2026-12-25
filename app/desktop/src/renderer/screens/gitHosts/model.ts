// What the GitCafe and Origin cards say, from the hub's answers (host_app_get, host_app_repos, host_app_rules). Pure, so
// each state's words are tested on their own. The hosts' own field names and addresses come from the hub's guide.
import { hostOf, HOSTS, pathOf, repoOfKey } from "../../../../../../fleetd/src/shared/git_host.ts";
import type { HostApp, HostAppGuideOutput, HostAppHost, HostAppReposOutput, HostAppRulesOutput, HostAppValue, PrRow, ProjectRef } from "../../../shared/contracts";
import { isOpen } from "../prs/words";

export const APP_HOSTS: readonly HostAppHost[] = ["gitcafe", "origin"];
export const hostName = (host: HostAppHost): string => HOSTS[host].name;
/** Origin's install link works only with the address it comes back to; GitCafe's page shows the id without one. */
export const needsReturn = (host: HostAppHost): boolean => host === "origin";
const isHost = (repo: string, host: HostAppHost): boolean => hostOf(repo).id === host;

const count = (n: number, one: string): string => `${String(n)} ${one}${n === 1 ? "" : "s"}`;
export const stopped = (text: string): string => (/[.?!…]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`);

export type CardState = "absent" | "setup" | "connected" | "attention" | "disconnecting";
export interface Card {
  readonly state: CardState;
  /** The quiet line under the host's name. */
  readonly line: string;
  /** Why it needs someone, as the row's dot. */
  readonly needs?: string;
}

/** One host's state in a line. `repos`: what the installation reaches, once the hub has listed it. */
export const cardOf = (host: HostAppHost, app: HostApp | undefined, repos?: Pick<HostAppReposOutput, "repos" | "problem">): Card => {
  const name = hostName(host);
  if (app === undefined) return { state: "absent", line: `Let your bots work on repos hosted on ${name}.` };
  if (app.state === "disconnecting") {
    const said = app.disconnect?.said ?? `Uninstall fleetd on ${name} to finish.`;
    return { state: "disconnecting", line: `Disconnecting. ${said}`, needs: said };
  }
  if (app.state !== "connected") {
    const line = app.lastTest?.ok === false ? app.lastTest.said : `Not finished: install the app on ${name}.`;
    return { state: "setup", line, needs: line };
  }
  const to = `Connected to ${app.account ?? name}`;
  const failed = app.lastTest?.ok === false ? app.lastTest.said : repos?.problem;
  if (failed !== undefined) return { state: "attention", line: `${to}. ${stopped(failed)}`, needs: failed };
  const missing = app.missing ?? [];
  if (missing.length > 0) {
    const needs = `${name} didn't give fleetd ${count(missing.length, "permission")} it needs.`;
    return { state: "attention", line: `${to}. ${needs}`, needs };
  }
  return { state: "connected", line: repos === undefined ? `${to}.` : `${to} · ${count(repos.repos.length, "repo")}` };
};

/** The same state in a word, for the Connections sheet's row, which every member reads. */
export const wordOfCard = (card: Card): { readonly text: string; readonly tone: "quiet" | "warning" } => {
  if (card.state === "connected") return { text: "Connected", tone: "quiet" };
  if (card.state === "attention") return { text: "Needs attention", tone: "warning" };
  return { text: card.state === "disconnecting" ? "Disconnecting" : "Not finished", tone: "warning" };
};

/** The guide's values as rows to copy: a switch or a choice is words to follow, not something to paste. */
export const pasteValues = (values: ReadonlyArray<HostAppValue>): Array<HostAppValue & { readonly plain?: true }> =>
  values.map((v) => (/^(on|off|private|public)$/iu.test(v.value) ? { ...v, plain: true } : { ...v }));

const FIELD: Readonly<Record<string, string>> = { appId: "App ID", keyId: "Key ID", slug: "Slug" };
export interface IdField {
  readonly id: "appId" | "keyId" | "slug";
  readonly label: string;
  /** What the guide had the admin enter on the host, so they needn't type it twice. */
  readonly value: string;
}
/** The ids to type back once the app is made: of what the hub needs, all but the key and the address fleetd sends itself. */
export const idFields = (guide: Pick<HostAppGuideOutput, "needs" | "values">): IdField[] =>
  guide.needs.flatMap((id) => {
    const label = FIELD[id];
    if (label === undefined) return [];
    const same = guide.values.find((v) => v.label === label || v.label.endsWith(`: ${label}`));
    return [{ id: id as IdField["id"], label, value: same?.value ?? "" }];
  });

/** The hub's words name an id it refused by its own name for it; the form calls it by its label. */
export const inFormWords = (text: string): string =>
  text.replace(/^(appId|keyId|slug|installationId): /u, (_, id: string) => `${FIELD[id] ?? "Installation ID"}: `);

/**
 * What the hub said a host answered, with what to do where that is only to try again: the host is down, or can't be
 * reached. `ours`: the team has no machine of its own to look at.
 */
export const withNext = (host: HostAppHost, text: string, ours = false): string => {
  const name = hostName(host);
  if (text.startsWith(`${name} can't be reached`) && !ours) return `${stopped(text)} What you saved is kept. Check that the workspace's machine is online, then try again.`;
  if (text.startsWith(`${name} didn't answer`) || text.startsWith(`${name} can't be reached`)) return `${stopped(text)} What you saved is kept: try again in a few minutes.`;
  return text;
};

/** The bots' repos on the host, each once, by name. */
export const reposOn = (host: HostAppHost, projects: ReadonlyArray<{ readonly archivedAt?: unknown; readonly repos?: ReadonlyArray<{ readonly repoKey?: string }> }>): string[] => {
  const named = projects.filter((p) => p.archivedAt === undefined).flatMap((p) => (p.repos ?? []).map((r) => (r.repoKey === undefined ? undefined : repoOfKey(r.repoKey))));
  return [...new Set(named.filter((r): r is string => r !== undefined && isHost(r, host)))].sort();
};

export interface Affected extends ProjectRef {
  readonly title: string;
  /** Its repos on the host, as `owner/name`. */
  readonly repos: ReadonlyArray<string>;
}
/** The bots a disconnect stops, with their repos there. */
export const affectedBots = (
  host: HostAppHost,
  projects: ReadonlyArray<ProjectRef & { readonly title: string; readonly archivedAt?: unknown; readonly repos?: ReadonlyArray<{ readonly repoKey?: string }> }>,
): Affected[] =>
  projects.flatMap((p) => {
    const repos = reposOn(host, [p]).map(pathOf);
    return repos.length === 0 ? [] : [{ machineId: p.machineId, projectId: p.projectId, title: p.title, repos }];
  });

/** How many of these pull requests are open on the host. */
export const waitingPrs = (host: HostAppHost, prs: ReadonlyArray<Pick<PrRow, "repo" | "state" | "queue">>): number => prs.filter((pr) => isHost(pr.repo, host) && isOpen(pr)).length;

/** "acme/shop and 2 pull requests that wait", for one bot; `prs` undefined while they aren't known. */
export const stopsLine = (bot: Affected, prs: number | undefined): string =>
  `${bot.repos.join(", ")}${prs === undefined ? "" : ` · ${prs === 0 ? "no open pull requests" : `${count(prs, "pull request")} waiting`}`}`;

/** The hub's advice about a branch without its blocking rules, which are said one by one: what is left is not a must. */
export const adviceOf = (rules: Pick<HostAppRulesOutput, "blocking" | "said" | "trainRule">): string | undefined => {
  if (rules.trainRule !== "missing" || rules.said === undefined) return undefined;
  const left = rules.blocking.reduce((said, b) => said.replace(b.said, ""), rules.said).replace(/\s+/gu, " ").trim();
  return left === "" ? undefined : left;
};
