// fleetd's one GitHub App, where a self-hosted hub has one App per hub made by its admin (fleetd/hub/github_app). The
// App's id, keys and secrets are the service's configuration (./deps.ts), never a team's row; a team installs the App
// on its accounts and repositories, and each installation is bound to the team (./install.ts) only once GitHub has
// confirmed that the person binding it administers the account it is installed on, and stays bound while one of the
// team's people does (./owned.ts, asked again at every read here).
//
// A team's installations are rows of `github_installations`, its alone, each with where it reaches as last read
// (`repos`, `read_ms`). Installation tokens are minted from the App for the team's bound installations only: no call
// here ever lists the App's installations, which are every team's. `github_install_teams` says which teams bound an
// installation, read only by GitHub's webhook (./webhook.ts), which knows no team.
//
// What the hub leans on that an instance doesn't have:
// - Where its App reaches, kept in memory and read again every 10 minutes under an in-process lock. Here it is the
//   team's rows, so every instance answers alike, and the lease `github.read` lets one call at a time per team read
//   it again: two never both write it.
// - Installation tokens kept in memory. They still are, per instance (`perInstance`), by team and installation, each
//   until its own end as GitHub set it: a cache an instance may lose, read only after the team's rows say the
//   installation is still bound and not suspended.
import { isGitHubRepo, nameOf, ownerOf } from "fleetd/shared/git_host";
import { randomUUID } from "node:crypto";
import type { GithubApp, GithubInstallation } from "fleetd/contracts";
import { GITHUB_APP_PERMISSIONS, jwt, readTest, testSaid } from "fleetd/hub/github_app/app_rules";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { acquireLease, perInstance, releaseLease, type Service, type Tx } from "../area.ts";
import { type Endpoints, Github, GithubError, rateLimitedUntil, unanswered } from "./client.ts";
import type { Login } from "./login.ts";
import type { Ports } from "./ports.ts";
import type { Sealing } from "./sealing.ts";
import { cut, cutAccount, type HandedKind, handedScope, record, stillHanded, tokenKey } from "./handed.ts";
import { administered, connectedIds, keepOwned, notice, type Pages, pagesOf } from "./owned.ts";

import { githubPermissions, type RepoAccess, widerThan } from "fleetd/shared/repo_access";

export { GITHUB_APP_PERMISSIONS };

/** How often a team's installations and their repositories are read again. */
const REFRESH_MS = 10 * 60_000;
/** After a failed read, how long before the team's installations are tried again. */
const RETRY_MS = 60_000;
/** A token this close to its end is minted again. */
export const TOKEN_MARGIN_MS = 5 * 60_000;
/** The repositories read per installation with chosen ones: 10 pages of 100. */
const REPO_PAGES = 10;
/** The lease under which one instance reads a team's installations again. */
const READ_LEASE = "github.read";
const READ_LEASE_SECONDS = 60;
/** How often a caller waiting on another instance's unread-installation read checks again, and for how long (30 s). */
const READ_WAIT_MS = 100;
const READ_WAIT_TRIES = 300;

/** fleetd's GitHub App, as the service is given it (./deps.ts `appFrom`). Never a row, never answered. */
export type AppConfig = {
  readonly appId: number;
  readonly slug: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Its private key, PEM. */
  readonly pem: string;
  readonly webhookSecret: string;
  /**
   * An App a self-hosted fleetd's admin made for themselves alone, as they see it, with what its Test found kept
   * beside it. `find` binds the installations GitHub lists of it, each its one team's; `forget` drops the App.
   * Absent: fleetd's own App, which every team installs.
   */
  readonly own?: {
    readonly name: string;
    readonly owner: string;
    readonly settingsUrl: string;
    readonly createdAt: string;
    /** What its last Test found. */
    lastTest(): GithubApp["lastTest"];
    tested(service: Service, test: GithubApp["lastTest"]): void;
    find(service: Service, team: string): Promise<void>;
    forget(service: Service, team: string): Promise<void>;
  };
};

/** What the area is given: where GitHub is, the App, and how it seals. Tests give a stand-in GitHub and instant waits. */
export type Deps = {
  readonly endpoints: Endpoints;
  readonly sealing: Sealing;
  /** Absent: GitHub isn't set up on this service. */
  readonly app?: AppConfig;
  readonly sleep?: (ms: number) => Promise<void>;
  /** The computer's own GitHub login (./login.ts), a self-hosted fleetd's alone; absent: the App's reach is all there is. */
  readonly login?: Login;
  /** What an order's token needs from other areas (./ports.ts); absent: none of it is there. */
  readonly ports?: Ports;
};

export const NOT_SET_UP = "GitHub isn't set up on this service";

/** The App, or GitHub isn't set up: thrown in its words. */
export function appOf(deps: Deps): AppConfig {
  if (!deps.app) throw new GithubError(NOT_SET_UP);
  return deps.app;
}

/** GitHub as the App or a person: its calls are tallied under `team` when they are a team's (the client's NO_TEAM else). */
export const githubOf = (deps: Deps, service: Service, team?: string): Github =>
  new Github(deps.endpoints, { clock: service.clock, ...(team !== undefined ? { team } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) });

/** The App's own token for GitHub, good for 9 minutes. */
export const appJwt = (app: AppConfig, nowMs: number): string => jwt(app.pem, app.appId, Math.floor(nowMs / 1000));

// --- the team's installations ---

/** One installation's reach: its id, its account (lowercase), whether it takes all its repositories, and which. */
export type Reach = { id: number; account: string; all: boolean; repos: string[] };

export type InstallRow = {
  installation_id: string;
  account: string;
  account_type: string;
  all_repos: boolean;
  repos: string[];
  repository_count: number;
  suspended: boolean;
  bound_ms: string;
  read_ms: string | null;
  failed_ms: string | null;
  /** GitHub's rate limit ended the last read of it, and lifts then: null once one is read, or failed otherwise. */
  limited_until_ms: string | null;
  /** Since when none of the team's people administers its account on GitHub (./owned.ts): null while one does. */
  unowned_ms: string | null;
};

export async function installRows(tx: Tx): Promise<InstallRow[]> {
  return tx<InstallRow[]>`select installation_id, account, account_type, all_repos, repos, repository_count, suspended, bound_ms, read_ms, failed_ms, limited_until_ms, unowned_ms
    from github_installations order by bound_ms, installation_id`;
}

const reachOf = (rows: InstallRow[]): Reach[] =>
  rows.filter((r) => !r.suspended).map((r) => ({ id: Number(r.installation_id), account: r.account.toLowerCase(), all: r.all_repos, repos: r.repos.map((x) => x.toLowerCase()) }));

const installationOf = (r: InstallRow): GithubInstallation => ({
  installationId: Number(r.installation_id),
  account: r.account,
  allRepositories: r.all_repos,
  repositoryCount: r.repository_count,
  repositories: r.all_repos ? [] : r.repos.slice(0, 100),
});

/** fleetd's App as people read it. */
export const APP_NAME = "fleetd's GitHub App";

/** Where one installation is managed on GitHub: its account's settings, which only that account's admins open. */
export const installSettingsUrl = (deps: Deps, account: string, type: string, id: number): string =>
  type === "Organization" ? `${deps.endpoints.web}/organizations/${account}/settings/installations/${id}` : `${deps.endpoints.web}/settings/installations/${id}`;

/**
 * fleetd's App as the team sees it, with the installations bound to it: undefined when GitHub isn't set up on this
 * service. No key or secret: the client id is what people sign in with. While an installation's account is
 * administered by none of the team's people, its last test says so, and until when it stays (./owned.ts).
 */
export async function getApp(tx: Tx, deps: Deps): Promise<GithubApp | undefined> {
  if (!deps.app) return undefined;
  const rows = await installRows(tx);
  const page = `${deps.endpoints.web}/apps/${deps.app.slug}`;
  const unowned = notice(rows.filter((r) => !r.suspended));
  const own = deps.app.own;
  const lastTest = unowned ?? own?.lastTest();
  return {
    appId: deps.app.appId,
    slug: deps.app.slug,
    // What Settings › Workspace › Connections titles it, as every line here calls it: never its slug.
    name: own?.name ?? APP_NAME,
    clientId: deps.app.clientId,
    owner: own?.owner ?? "fleetd",
    htmlUrl: page,
    settingsUrl: own?.settingsUrl ?? page,
    createdAt: own?.createdAt ?? isoMs(rows.length > 0 ? Math.min(...rows.map((r) => Number(r.bound_ms))) : 0),
    installations: rows.filter((r) => !r.suspended).map(installationOf),
    ...(lastTest ? { lastTest } : {}),
  };
}

/** Binds `installation` to the team (./install.ts, once GitHub has confirmed that `person` administers its account), to
 * be read at its next use. */
export async function bind(tx: Tx, installation: { id: number; account: string; type: string }, person: string, nowMs: number): Promise<void> {
  await tx`insert into github_installations (installation_id, account, account_type, all_repos, repos, repository_count, suspended, bound_by, bound_ms)
    values (${installation.id}, ${installation.account}, ${installation.type}, false, '[]'::jsonb, 0, false, ${person}, ${nowMs})
    on conflict (team_id, installation_id) do update set account = excluded.account, account_type = excluded.account_type,
      bound_by = excluded.bound_by, read_ms = null, failed_ms = null, limited_until_ms = null, unowned_ms = null, unowned_reminded_ms = null`;
  await tx`insert into github_install_teams (installation_id) values (${installation.id}) on conflict do nothing`;
}

/** Unbinds one of the team's installations, or every one: the rows go, and so does the webhook's way to the team. */
export async function unbind(tx: Tx, nowMs: number, installation?: number): Promise<InstallRow[]> {
  const gone = await tx<InstallRow[]>`delete from github_installations where ${installation === undefined} or installation_id = ${installation ?? 0}
    returning installation_id, account, account_type, all_repos, repos, repository_count, suspended, bound_ms, read_ms, failed_ms, limited_until_ms, unowned_ms`;
  for (const r of gone) await tx`delete from github_install_teams where installation_id = ${r.installation_id} and team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid`;
  // What it handed out is cut off with it, every one the team was handed when all go (./handed.ts).
  if (installation === undefined) await cut(tx, nowMs);
  else for (const r of gone) await cut(tx, nowMs, Number(r.installation_id));
  return gone;
}

/** Marks the team's installation suspended on GitHub or not: a suspended one hands out no token and reaches nothing,
 * and what it handed out is cut off. */
export async function suspend(tx: Tx, nowMs: number, installation: number, suspended: boolean): Promise<void> {
  await tx`update github_installations set suspended = ${suspended}, read_ms = null where installation_id = ${installation}`;
  if (suspended) await cut(tx, nowMs, installation);
}

/** Has the team's installation read again at its next use: GitHub said its repositories changed. */
export async function stale(tx: Tx, installation: number): Promise<void> {
  await tx`update github_installations set read_ms = null where installation_id = ${installation}`;
}

// --- reading them, and their tokens ---

export type Token = { value: string; expiresMs: number };

/** The permission that creates repositories (./create.ts): in no token handed to a computer. An installation's is made
 * without it, a person's is narrowed first (./scoped.ts). */
export const CREATE_PERMISSION = "administration";

/** The App's permissions a token handed out may hold at most: never `CREATE_PERMISSION`. */
const HANDED = (): [string, string][] => GITHUB_APP_PERMISSIONS.filter(([k]) => k !== CREATE_PERMISSION).map(([k, v]) => [k, v]);

/** What a token of `access` handed to a computer is asked with (fleetd/shared/repo_access.ts), never more than `held`,
 * what its installation was given, when that is known. */
export const handedPermissions = (access: RepoAccess, held?: Readonly<Record<string, string>>): Record<string, string> => githubPermissions(HANDED(), access, held);

/**
 * A token of installation `id`: for the repository `repo` (`owner/name`, or several of the installation's) when
 * given, else for all it reaches (only to read the installation and list its repositories here, never handed
 * out), with only `permissions` when given. One for repositories never holds `CREATE_PERMISSION`: GitHub grants every
 * permission the installation has unless asked for fewer, so one that came with it is revoked and minted again without
 * it. `access`: the token goes to a computer (an order's agents, a lead's computer, a clone), so it is minted again
 * with what that kind of work needs of what the installation holds (`handedPermissions`), and nothing else: it never
 * sets a commit status. Absent: the service's own, for its own calls (the merge train's status among them), never
 * handed out. One GitHub made with more than asked is revoked, and this throws.
 */
export async function mint(github: Github, app: AppConfig, id: number, nowMs: number, repo?: string | readonly string[], permissions?: Record<string, string>, access?: RepoAccess): Promise<Token> {
  const repos = typeof repo === "string" ? [repo] : repo;
  if (repos && !repos.every(isGitHubRepo)) throw new GithubError("Expected GitHub repositories");
  const names = repos?.map(nameOf);
  if (names?.length === 0) throw new GithubError("No repositories for the installation token");
  const body = { ...(names === undefined ? {} : { repositories: names }), ...(permissions ? { permissions } : {}) };
  const call = { auth: { bearer: appJwt(app, nowMs) }, ...(Object.keys(body).length > 0 ? { body } : {}) };
  const got = ((await github.rest("POST", `/app/installations/${id}/access_tokens`, call)) ?? {}) as Record<string, unknown>;
  const expires = typeof got.expires_at === "string" ? parseMs(got.expires_at) : undefined;
  const value = got.token;
  if (typeof value !== "string" || value === "") throw new GithubError("GitHub sent no installation token");
  const granted = (got.permissions ?? {}) as Record<string, string>;
  const revoke = () => github.send("DELETE", `${github.endpoints.api}/installation/token`, { auth: { bearer: value } }).catch(() => {});
  if (repo !== undefined && got.repository_selection === "all") {
    await revoke();
    throw new GithubError("GitHub did not limit the installation token to the requested repositories");
  }
  if (permissions !== undefined && widerThan(granted, permissions)) {
    await revoke();
    throw new GithubError("GitHub made an installation token with more access than asked: it was revoked");
  }
  if (repo !== undefined && permissions === undefined && (access !== undefined || CREATE_PERMISSION in granted)) {
    await revoke();
    const { [CREATE_PERMISSION]: _, ...rest } = granted;
    return mint(github, app, id, nowMs, repo, access === undefined ? rest : handedPermissions(access, granted));
  }
  // Never past the hour GitHub gives, whatever it said.
  return { value, expiresMs: Math.min(expires ?? nowMs + 60 * 60_000, nowMs + 60 * 60_000) };
}

/**
 * What a read of one installation found: gone from GitHub, suspended there, or its account and reach, with whether
 * one of the team's people administers the account (`owned`; undefined when GitHub's answer doesn't say). `ended`
 * is what `keepRead` makes of one nobody administered for 14 days.
 */
type Read =
  | { id: number; gone: true }
  | { id: number; suspended: true }
  | { id: number; ended: true }
  | { id: number; account: string; type: string; all: boolean; repos: string[]; count: number; token: Token; owned?: boolean };

/** One installation as GitHub has it now, asked as the App; `people` are the GitHub user ids of the team's people.
 * GitHub not answering throws; a refusal is said. */
async function readOne(github: Github, app: AppConfig, id: number, nowMs: number, people: ReadonlySet<number>): Promise<Read> {
  let got: Record<string, unknown>;
  try {
    got = ((await github.rest("GET", `/app/installations/${id}`, { auth: { bearer: appJwt(app, nowMs) } })) ?? {}) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) return { id, gone: true };
    throw error;
  }
  if (got.suspended_at !== null && got.suspended_at !== undefined) return { id, suspended: true };
  const accountOf = (got.account ?? {}) as { login?: unknown; type?: unknown };
  const account = typeof accountOf.login === "string" ? accountOf.login : "";
  const type = typeof accountOf.type === "string" ? accountOf.type : "User";
  const all = got.repository_selection === "all";
  let token: Token;
  try {
    token = await mint(github, app, id, nowMs);
  } catch (error) {
    // Suspended between the two calls: GitHub's 403, not its rate limit (the read fails, and what was read stays).
    if (error instanceof GithubError && error.status === 403 && accessGone(error)) return { id, suspended: true };
    if (error instanceof GithubError && error.status === 404) return { id, gone: true };
    throw error;
  }
  const repos: string[] = [];
  let count = 0;
  for (let page = 1; page <= REPO_PAGES; page++) {
    const body = ((await github.rest("GET", `/installation/repositories?per_page=100&page=${page}`, { auth: { bearer: token.value } })) ?? {}) as { total_count?: unknown; repositories?: unknown };
    count = typeof body.total_count === "number" ? body.total_count : 0;
    const names = (Array.isArray(body.repositories) ? (body.repositories as { full_name?: unknown }[]) : []).map((r) => r.full_name).filter((n): n is string => typeof n === "string");
    repos.push(...names);
    if (names.length < 100 || all) break;
  }
  // An own App is its one team's wherever it is installed: nobody else can install it.
  const owned = app.own ? undefined : await administered(github, token.value, got, people);
  return { id, account, type, all, repos, count, token, ...(owned === undefined ? {} : { owned }) };
}

/** Writes what a read found, over the installation's row only while it is still bound, and answers it as kept: one
 * whose account none of the team's people administered for 14 days is unbound, as Remove unbinds it. One begun later
 * and kept already stays: this one asked GitHub before it. */
async function keepRead(tx: Tx, clock: Service["clock"], read: Read, nowMs: number, pages: Pages): Promise<Read> {
  // Locked by its id alone: a later one still being kept is waited for, then seen.
  const [row] = await tx<{ read_ms: string | null }[]>`select read_ms from github_installations where installation_id = ${read.id} for update`;
  if (Number(row?.read_ms ?? 0) > nowMs) return read;
  if ("gone" in read || "ended" in read) {
    await unbind(tx, nowMs, read.id);
    return read;
  }
  if ("suspended" in read) {
    await tx`update github_installations set suspended = true, read_ms = ${nowMs}, failed_ms = null, limited_until_ms = null where installation_id = ${read.id}`;
    await cut(tx, nowMs, read.id);
    return read;
  }
  await tx`update github_installations set account = ${read.account}, account_type = ${read.type}, all_repos = ${read.all},
    repos = ${JSON.stringify(read.repos)}::text::jsonb, repository_count = ${read.count}, suspended = false, read_ms = ${nowMs}, failed_ms = null, limited_until_ms = null
    where installation_id = ${read.id}`;
  if ((await keepOwned(tx, clock, read, read.owned, nowMs, pages)) !== "ended") return read;
  await unbind(tx, nowMs, read.id);
  // fleetd's App stays installed on the account, so what people's own tokens were narrowed to there is cut too.
  await cutAccount(tx, nowMs, read.account);
  return { id: read.id, ended: true };
}

/** Each instance's installation tokens, by team and installation (and repository, for one minted for it alone):
 * dropped with the instance, never written. */
const tokenCache = perInstance(() => new Map<string, Token>());
/** In-flight team installation reads on this instance, by team: concurrent callers share one read. */
const teamReads = perInstance(() => new Map<string, Promise<InstallRow[] | undefined>>());
const cacheKey = (team: string, installation: number, repo?: string) => (repo === undefined ? `${team}/${installation}` : `${team}/${installation}/${repo.toLowerCase()}`);

/**
 * Reads the team's installations: every one with `all`, else those due. One GitHub doesn't answer for fails the read,
 * so what was read before stays; one it says is gone is unbound, one suspended is marked so, and one whose account
 * none of the team's people administers has its 14 days kept (./owned.ts).
 */
async function readTeam(deps: Deps, service: Service, team: string, ids: number[], nowMs: number): Promise<{ reads: Read[] }> {
  const app = appOf(deps);
  const github = githubOf(deps, service, team);
  const people = await service.db.transaction(team, connectedIds);
  const pages = pagesOf(service.config, team);
  const found: Read[] = [];
  for (const id of ids) found.push(await readOne(github, app, id, nowMs, people));
  const reads = await service.db.transaction(team, async (tx) => {
    // A person who connected their GitHub while GitHub was asked wasn't looked for: a "nobody" isn't one then.
    const joined = [...(await connectedIds(tx))].some((id) => !people.has(id));
    const kept: Read[] = [];
    // One not read since it was bound, or was back from suspended, is new too, whatever its row says it reaches.
    const before = JSON.stringify(reachOf((await installRows(tx)).filter((r) => r.read_ms !== null)));
    for (const read of found) kept.push(await keepRead(tx, service.clock, joined && "owned" in read && !read.owned ? { ...read, owned: undefined } : read, nowMs, pages));
    // A chat whose card waits for one of the repositories it reaches now goes on. Loaded here: the chat reaches this module.
    if (JSON.stringify(reachOf(await installRows(tx))) !== before) await (await import("../leads/connects.ts")).settleEveryBot(tx, service);
    return kept;
  });
  const held = tokenCache(service);
  for (const read of reads) {
    if ("token" in read) held.set(cacheKey(team, read.id), read.token);
    else held.delete(cacheKey(team, read.id));
  }
  return { reads };
}

/** The installation whose reach takes `repo` (`owner/name`). */
function installFor(reach: Reach[], rawRepo: string): Reach | undefined {
  const repo = rawRepo.toLowerCase();
  if (!isGitHubRepo(repo)) return undefined;
  const owner = ownerOf(repo);
  return reach.find((i) => i.account === owner && (i.all || i.repos.includes(repo)));
}

/** Whether one of the installations `rows` reaches `repo`; with none named, whether one reaches anything. */
export const reachedBy = (rows: InstallRow[], repo: string | undefined): boolean => {
  const reach = reachOf(rows);
  return repo === undefined ? reach.length > 0 : installFor(reach, repo) !== undefined;
};

/** Whether one of the team's installations reaches `repo`, as last read, with no call to GitHub. */
export const reaches = async (tx: Tx, repo: string): Promise<boolean> => reachedBy(await installRows(tx), repo);

/**
 * An installation token for `repo` (`owner/name`) with at least `marginMs` left, and when it ends, when one of the
 * team's own installations reaches it; undefined otherwise, and when GitHub isn't set up. The token reaches `repo`
 * alone, never the rest of the installation: it goes to the hosted runner's own clones and the train's calls; an
 * order's agents get `reposToken`'s. Reads the team's
 * installations again when the last read is over 10 minutes old, on one instance at a time; the others go on with
 * what the rows say. Holds no transaction while GitHub works. The token is the caller's to use in a request's header
 * only: never to return, log or keep.
 */
export async function installationToken(deps: Deps, service: Service, team: string, repo: string, marginMs = TOKEN_MARGIN_MS): Promise<{ token: string; expiresMs: number } | undefined> {
  const got = await reposToken(deps, service, team, [repo], marginMs);
  return got && "token" in got ? got : undefined;
}

/** GitHub saying the access itself is gone: the installation (404, or 403 suspended) or the repositories in it (422).
 * Not GitHub down, its rate limit (429, or a 403 that says so), nor its refusing the App's own key (401: a clock off,
 * a key changed), which are no fault of the team's install. */
function accessGone(error: GithubError): boolean {
  return !unanswered(error) && (error.status === 403 || error.status === 404 || error.status === 422) && !/rate limit/i.test(error.message);
}

/** What `reposToken` found: a token, or GitHub's refusal in its words (no installation of the team's reaches the
 * repositories as last read, or GitHub turned the mint down). */
export type Minted = { token: string; expiresMs: number } | { refused: string; unreached?: true };

const isDue = (r: InstallRow, now: number) => {
  const failed = r.failed_ms === null ? undefined : Number(r.failed_ms);
  return (r.read_ms === null || now - Number(r.read_ms) > REFRESH_MS) && !(failed !== undefined && now - failed < RETRY_MS);
};

const isUnread = (r: InstallRow) => !r.suspended && r.read_ms === null;

type CheckFresh = (tx: Tx, rows: InstallRow[]) => Promise<void>;

/**
 * Reads the team's installation rows, refreshing from GitHub under `READ_LEASE` when any row is due. Another instance
 * holding the lease lets callers with previously read rows proceed with what is kept, while callers facing an unread
 * or stale row (`read_ms IS NULL`) wait for the holder's read to finish (returning undefined if the wait times out so
 * an unread row is never reported as not installed).
 */
async function loadTeamRows(deps: Deps, service: Service, team: string, check: CheckFresh): Promise<InstallRow[] | undefined> {
  const holder = randomUUID();
  for (let tries = 0; ; tries++) {
    const now = service.clock.now();
    let found: { rows: InstallRow[]; reading: boolean; busy: boolean };
    try {
      found = await service.db.transaction(team, async (tx) => {
        const rows = await installRows(tx);
        if (!rows.some((r) => isDue(r, now))) {
          await check(tx, rows);
          return { rows, reading: false, busy: false };
        }
        if (!(await acquireLease(tx, READ_LEASE, holder, READ_LEASE_SECONDS))) return { rows, reading: false, busy: true };
        // Another call may have read them and let the lease go since the rows above: read under the lease, they say
        // whether it still is due.
        const held = await installRows(tx);
        if (held.some((r) => isDue(r, now))) return { rows: held, reading: true, busy: false };
        await releaseLease(tx, READ_LEASE, holder);
        return { rows: held, reading: false, busy: false };
      });
    } catch (error) {
      console.warn(`github app: ${(error as Error).message}`);
      return undefined;
    }
    if (found.reading) {
      try {
        await readTeam(deps, service, team, found.rows.map((r) => Number(r.installation_id)), now);
        return await service.db.transaction(team, async (tx) => {
          await releaseLease(tx, READ_LEASE, holder);
          return installRows(tx);
        });
      } catch (error) {
        console.warn(`github app: the team's installations not read: ${(error as Error).message}`);
        return await service.db
          .transaction(team, async (tx) => {
            await tx`update github_installations set failed_ms = ${now}, limited_until_ms = ${rateLimitedUntil(error) ?? null}`;
            await releaseLease(tx, READ_LEASE, holder);
            return installRows(tx);
          })
          .catch(() => undefined);
      }
    }
    const unread = found.rows.some((r) => isUnread(r) && isDue(r, now));
    if (!found.busy || !unread) return found.rows;
    if (tries >= READ_WAIT_TRIES) return undefined;
    if (deps.sleep) {
      const at = Date.now();
      await deps.sleep(READ_WAIT_MS);
      // Instant test sleeps (`async () => {}`) would otherwise spin through Postgres before the holder's HTTP finishes.
      if (Date.now() - at < 1) await Bun.sleep(2);
    } else {
      await Bun.sleep(READ_WAIT_MS);
    }
  }
}

/** Team installation rows, coalescing concurrent reads for the same team on this instance. */
function teamRows(deps: Deps, service: Service, team: string, check: CheckFresh): Promise<InstallRow[] | undefined> {
  const active = teamReads(service);
  let reading = active.get(team);
  if (!reading) {
    reading = loadTeamRows(deps, service, team, check).finally(() => active.delete(team));
    active.set(team, reading);
  }
  return reading;
}

/**
 * The team's installations for a call that lists or creates with an installation's own token (`teamRepos`,
 * `renamedTo`, ./create.ts): as `reposToken` has them, read from GitHub first when the last read is over 10 minutes
 * old, so one GitHub removed, or whose account none of the team's people administered for 14 days, is no longer
 * among them. Undefined when that read can't be had now: the rows as they were are never the answer.
 */
export function readRows(deps: Deps, service: Service, team: string): Promise<InstallRow[] | undefined> {
  return teamRows(deps, service, team, async () => {});
}

function installationRepos(rows: InstallRow[], repos: readonly string[]) {
  const reach = reachOf(rows);
  const install = repos[0] && installFor(reach, repos[0]);
  if (!install) return undefined;
  return { install, same: repos.filter((repo) => installFor(reach, repo)?.id === install.id) };
}

/** Whether the token named `key` is still handed for `repos` with `access` (a lead's computer holds a writer's). */
export async function stillForRepos(tx: Tx, key: string, repos: readonly string[], access: RepoAccess = "write"): Promise<boolean> {
  if (!repos.every(isGitHubRepo)) return false;
  const scope = installationRepos(await installRows(tx), repos);
  return !!scope && (await stillHanded(tx, [key], handedScope(scope.same, access))).has(key);
}

/**
 * As `installationToken`, for the repositories `repos` (`owner/name`) that the installation reaching the first of
 * them also reaches: one token for all of those, and for nothing else. A refusal says why; undefined when GitHub isn't set up,
 * there are no repositories, or GitHub didn't answer (tried again by the caller). `access`: the token goes to a
 * computer, so it holds what that kind of work needs and no more (`mint`), kept and recorded apart from the
 * service's own (`handedScope`); absent, the service's own, for its own calls alone.
 */
export async function reposToken(...args: Parameters<typeof reposTokenOrLimit>): Promise<Minted | undefined> {
  try {
    return await reposTokenOrLimit(...args);
  } catch (error) {
    if (rateLimitedUntil(error) === undefined) throw error;
    return undefined;
  }
}

/** As `reposToken`, but GitHub's rate limit, on the installations' first read or on the mint, is thrown, for a caller that says why it has no token. */
export async function reposTokenOrLimit(deps: Deps, service: Service, team: string, repos: readonly string[], marginMs = TOKEN_MARGIN_MS, access?: RepoAccess): Promise<Minted | undefined> {
  const app = deps.app;
  const repo = repos[0];
  if (!app || repo === undefined || !repos.every(isGitHubRepo)) return undefined;
  const held = tokenCache(service);
  const target = (rows: InstallRow[]) => {
    const scope = installationRepos(rows, repos);
    return scope && { ...scope, key: cacheKey(team, scope.install.id, handedScope(scope.same, access)) };
  };
  let checked: { rows: InstallRow[]; scope: NonNullable<ReturnType<typeof target>>; token: Token; live: boolean } | undefined;
  const check: CheckFresh = async (tx, rows) => {
    const scope = target(rows);
    if (!scope) return;
    const token = held.get(scope.key);
    if (!token || token.expiresMs - service.clock.now() <= marginMs) return;
    const live = await stillHanded(tx, [tokenKey(token.value)]);
    checked = { rows, scope, token, live: live.size > 0 };
  };
  let rows = await teamRows(deps, service, team, check);
  // A bind() or stale() arriving while an in-flight read ran leaves an unread due row: read once more for it.
  if (rows?.some((r) => isUnread(r) && isDue(r, service.clock.now()))) {
    rows = await teamRows(deps, service, team, check);
  }
  const now = service.clock.now();
  if (!rows) return undefined;
  const scope = checked?.rows === rows ? checked.scope : target(rows);
  if (!scope) {
    // An active installation has never been read yet (e.g. its first read failed): never report it as not installed.
    const unread = rows.filter(isUnread);
    const limitedUntil = Math.max(0, ...unread.map((r) => Number(r.limited_until_ms ?? 0)));
    if (limitedUntil > now) throw new GithubError("GitHub's rate limit ended the read of the team's installations", 429, undefined, limitedUntil);
    if (unread.length > 0) return undefined;
    return { refused: `fleetd's GitHub App isn't installed on ${repo}`, unreached: true };
  }
  const { install, same, key } = scope;
  // Never the read's own token (`cacheKey(team, id)`): that one is for the service's own reads.
  const token = held.get(key);
  // One this instance holds goes on only while it is still handed: a cut on any instance ends it here too.
  if (token && token.expiresMs - now > marginMs) {
    const live = checked?.rows === rows && checked.token === token ? checked.live :
      await service.db.transaction(team, async (tx) => (await stillHanded(tx, [tokenKey(token.value)])).size > 0).catch(() => undefined);
    if (live === undefined) return undefined;
    if (live) return { token: token.value, expiresMs: token.expiresMs };
  }
  held.delete(key);
  let minted: Token;
  try {
    minted = await mint(githubOf(deps, service, team), app, install.id, now, same, undefined, access);
  } catch (error) {
    console.warn(`github app: no token for ${same.join(", ")}: ${(error as Error).message}`);
    if (rateLimitedUntil(error) !== undefined) throw error;
    return error instanceof GithubError && accessGone(error) ? { refused: `GitHub turned fleetd's token for ${same.join(", ")} down (${error.message.replace(/^GitHub refused \((\w+)\): /, "$1: ")})` } : undefined;
  }
  // Recorded before it is handed (./handed.ts), so a cut on any instance revokes it; one that isn't is revoked now.
  let kept: boolean | undefined;
  try {
    kept = await record(deps.sealing, service, team, { kind: "installation", installation: install.id, scope: handedScope(same, access), token: minted.value, expiresMs: minted.expiresMs });
  } catch (error) {
    console.warn(`github app: a token for ${same.join(", ")} wasn't recorded, so it is revoked and none handed: ${(error as Error).message}`);
  }
  if (kept !== true) {
    await revokeOne(deps, service, "installation", minted.value);
    // Unbound or suspended while it was minted: as a team with no installation reaching it.
    return kept === false ? { refused: `fleetd's GitHub App isn't installed on ${repo}` } : undefined;
  }
  held.set(key, minted);
  return { token: minted.value, expiresMs: minted.expiresMs };
}

/**
 * Revokes one token handed out at GitHub: an installation token (`DELETE /installation/token`, as itself) or a person's
 * narrowed one (`DELETE /applications/{client_id}/token`, as the App's client). True when GitHub revoked it, or says
 * it is no working token now; false when GitHub didn't answer or held off, to be tried again.
 */
export async function revokeOne(deps: Deps, service: Service, kind: HandedKind, token: string): Promise<boolean> {
  const app = appOf(deps);
  const github = githubOf(deps, service);
  try {
    const answer =
      kind === "installation"
        ? await github.send("DELETE", `${deps.endpoints.api}/installation/token`, { auth: { bearer: token } })
        : await github.send("DELETE", `${deps.endpoints.api}/applications/${app.clientId}/token`, { auth: { basic: [app.clientId, app.clientSecret] }, body: { access_token: token } });
    if (answer.status >= 200 && answer.status < 300) return true;
    // No token now (ended, revoked before, or its installation gone or suspended): nothing left to revoke. GitHub's
    // rate limit is no answer.
    const said = JSON.stringify(answer.body ?? "");
    return kind === "installation" ? answer.status === 401 || answer.status === 404 || (answer.status === 403 && !/rate limit/i.test(said)) : answer.status === 404;
  } catch {
    return false;
  }
}

// --- the repositories, for a picker ---

/** A repository one of the team's installations reaches, as the web app's picker lists it. */
export type TeamRepo = { owner: string; name: string; fullName: string; private: boolean; pushedAt?: string; defaultBranch: string; cloneUrl: string };

/** Whether the team has an installation bound, suspended or not. */
export async function installed(tx: Tx): Promise<boolean> {
  return (await tx`select 1 from github_installations limit 1`).length > 0;
}

/**
 * Where `repo` (`owner/name`) is now when it was renamed or moved on GitHub: its `owner/name` as one of the team's
 * installations reads it after GitHub's redirect. Undefined when it wasn't (the same name, gone, reached by none of the
 * team's installations), GitHub isn't set up, or GitHub didn't answer. No token leaves this function.
 */
export async function renamedTo(deps: Deps, service: Service, team: string, repo: string): Promise<string | undefined> {
  const app = deps.app;
  if (!app || !isGitHubRepo(repo)) return undefined;
  const github = githubOf(deps, service, team);
  const held = tokenCache(service);
  const now = service.clock.now();
  for (const row of ((await readRows(deps, service, team)) ?? []).filter((r) => !r.suspended)) {
    const id = Number(row.installation_id);
    try {
      let token = held.get(cacheKey(team, id));
      if (!token || token.expiresMs - now <= TOKEN_MARGIN_MS) {
        token = await mint(github, app, id, now);
        held.set(cacheKey(team, id), token);
      }
      const auth = { bearer: token.value };
      // A renamed or moved repository answers its old name with a redirect to its id.
      const got = await github.send("GET", `${deps.endpoints.api}/repos/${repo}`, { auth });
      if (got.status < 300 || got.status >= 400) continue;
      const to = (got.body as { url?: unknown } | null)?.url ?? got.headers.get("location");
      if (typeof to !== "string" || !to.startsWith(`${deps.endpoints.api}/repositories/`)) continue;
      const moved = await github.send("GET", to, { auth });
      const full = (moved.body as { full_name?: unknown } | null)?.full_name;
      if (moved.status === 200 && typeof full === "string" && isGitHubRepo(full) && full.toLowerCase() !== repo.toLowerCase()) return full;
    } catch {}
  }
  return undefined;
}

/**
 * Every repository the team's installations reach, newest push first, read from GitHub now with each installation's
 * token (up to 10 pages of 100 each: `truncated` when an installation has more). Undefined when the team has no
 * installation bound, or GitHub isn't set up. A suspended or uninstalled one lists nothing. GitHub not answering throws.
 */
export async function teamRepos(deps: Deps, service: Service, team: string): Promise<{ repos: TeamRepo[]; truncated: boolean } | undefined> {
  const app = deps.app;
  if (!app) return undefined;
  const rows = await readRows(deps, service, team);
  if (!rows) throw new GithubError("the workspace's GitHub installations weren't read just now", 503);
  if (rows.length === 0) return undefined;
  const github = githubOf(deps, service, team);
  const held = tokenCache(service);
  const now = service.clock.now();
  const repos = new Map<string, TeamRepo>();
  let truncated = false;
  for (const row of rows.filter((r) => !r.suspended)) {
    const id = Number(row.installation_id);
    const key = cacheKey(team, id);
    let token = held.get(key);
    if (!token || token.expiresMs - now <= TOKEN_MARGIN_MS) {
      try {
        token = await mint(github, app, id, now);
      } catch (error) {
        // Suspended or uninstalled since its last read: the webhook says so to the rows; nothing to list meanwhile.
        if (error instanceof GithubError && (error.status === 403 || error.status === 404)) continue;
        throw error;
      }
      held.set(key, token);
    }
    for (let page = 1; ; page++) {
      const body = ((await github.rest("GET", `/installation/repositories?per_page=100&page=${page}`, { auth: { bearer: token.value } })) ?? {}) as { repositories?: unknown };
      const listed = Array.isArray(body.repositories) ? (body.repositories as Record<string, unknown>[]) : [];
      for (const r of listed) {
        const fullName = typeof r.full_name === "string" ? r.full_name : "";
        if (!isGitHubRepo(fullName)) continue;
        repos.set(fullName.toLowerCase(), {
          owner: ownerOf(fullName),
          name: nameOf(fullName),
          fullName,
          private: r.private === true,
          ...(typeof r.pushed_at === "string" ? { pushedAt: r.pushed_at } : {}),
          defaultBranch: typeof r.default_branch === "string" ? r.default_branch : "main",
          cloneUrl: typeof r.clone_url === "string" ? r.clone_url : `${deps.endpoints.web}/${fullName}.git`,
        });
      }
      if (listed.length < 100) break;
      if (page === REPO_PAGES) {
        truncated = true;
        break;
      }
    }
  }
  const at = (r: TeamRepo) => (r.pushedAt === undefined ? 0 : Date.parse(r.pushedAt) || 0);
  return { repos: [...repos.values()].sort((x, y) => at(y) - at(x) || x.fullName.localeCompare(y.fullName)), truncated };
}

// --- the Test ---

/**
 * Reads the team's installations again, now: where each reaches, and that its tokens work. What it found, as the
 * team's App with the last Test's words; undefined when GitHub isn't set up or the team has no installation.
 */
export async function testApp(deps: Deps, service: Service, team: string): Promise<GithubApp | undefined> {
  if (!deps.app) return undefined;
  const now = service.clock.now();
  const own = deps.app.own;
  const found = (app: GithubApp, lastTest: GithubApp["lastTest"]): GithubApp => {
    own?.tested(service, lastTest);
    return { ...app, lastTest };
  };
  const bound = async () => new Map((await service.db.transaction(team, installRows)).map((r) => [Number(r.installation_id), r.account]));
  let accounts = await bound();
  if (accounts.size === 0 && !own) return undefined;
  let skipped: string[] = [];
  try {
    if (own) {
      await own.find(service, team);
      accounts = await bound();
    }
    const { reads } = await readTeam(deps, service, team, [...accounts.keys()], now);
    const on = (id: number) => accounts.get(id) ?? `installation ${id}`;
    skipped = reads.flatMap((r) =>
      "gone" in r
        ? [`${on(r.id)} (uninstalled there: it was taken off this workspace)`]
        : "ended" in r
          ? [`${on(r.id)} (nobody in this workspace administered it there for 14 days: it was taken off this workspace)`]
          : "suspended" in r
            ? [`${on(r.id)} (suspended there)`]
            : [],
    );
  } catch (error) {
    const app = await service.db.transaction(team, (tx) => getApp(tx, deps));
    return app && found(app, testSaid(false, `${(error as Error).message}.`, now));
  }
  const app = await service.db.transaction(team, (tx) => getApp(tx, deps));
  if (!app) return undefined;
  // The hub quotes an App's own name ("fleetd on devbox"); fleetd's is a plain phrase.
  const test = readTest(app, skipped, now);
  const said = test.said.replace(`"${APP_NAME}"`, APP_NAME);
  // While an account's 14 days run (./owned.ts), a Test that reached everything still says so first.
  return found(app, app.lastTest && !own ? { ...app.lastTest, said: `${app.lastTest.said} ${said}` } : { ...test, said });
}
