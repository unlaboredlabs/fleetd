// The hub's own GitHub App (D190, contracts `github_app`). The admin creates
// it through GitHub's manifest flow: a loopback page (the desktop app's, or `fleetd github-app create`'s) posts
// `manifest` to GitHub, and GitHub sends the admin back there with a code, which `GithubApps.create` trades for the
// App's id, private key and secrets. They go from GitHub to the hub only, sealed at once to the hub's own box key
// (`<hub home>/node-box-key.pem`) in the `github_app` row; nothing returns or logs them.
//
// `GithubApps.tokenFor` gives the hub's `gh` an installation token for a repository the App is installed on (gh.ts):
// it signs a JWT with the private key, reads the App's installations every few minutes, and mints each installation's
// token an hour at a time. Any other repository, or no token to be had, leaves `gh` on the hub machine's own login,
// as before the App; so does a run GitHub refuses to the App itself (gh.ts).
//
// Removing the App (`GithubApps.remove`) leaves it installed on GitHub, where every token it minted would still work
// until its hour ends, and reach each repository its installation does: so each one minted and not yet ended (the
// hub's `gh`'s, and those handed to orders' agents, sessions.ts) is revoked at GitHub then, one by one with that token
// (`DELETE /installation/token`). One a mint in flight brings back after the removal is revoked as it comes, never kept.
import { isGitHubRepo, nameOf, ownerOf } from "../../shared/git_host.ts";
import type { GithubApp, GithubInstallation } from "../../shared/contracts.ts";
import { loadOrCreateBoxKey, openSealed, publicKeyOf, seal } from "../../shared/sealed_box.ts";
import type { Hub } from "../api/hub.ts";
import { isoMs, parseMs } from "../train/seams.ts";
import { Mutex } from "../train/mutex.ts";
import { githubPermissions, permissionsKey, type RepoAccess, widerThan } from "../../shared/repo_access.ts";
import { DEFAULT_ENDPOINTS, type Endpoints, GITHUB_APP_PERMISSIONS, jwt, nameTries, readTest, signer, slugOf, testSaid } from "./app_rules.ts";
import { step } from "../../shared/timing.ts";

export { DEFAULT_ENDPOINTS, type Endpoints, GITHUB_APP_PERMISSIONS, GITHUB_CONNECT_REFUSAL, GITHUB_TOKEN_ENV, jwt, manifest, nameTries, newAppPage, slugOf, USER_CALLBACK } from "./app_rules.ts";

/** Each call to GitHub. */
const TIMEOUT_MS = 30_000;
/** How often the App's installations and their repositories are read again. */
const REFRESH_MS = 10 * 60_000;
/** After a failed read, how long `gh` stays on the machine's login before the App is tried again. */
const RETRY_MS = 60_000;
/** A token this close to its end is minted again. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** The repositories read per installation with chosen ones: 10 pages of 100. */
const REPO_PAGES = 10;
/** What a mint that finished after the App was removed fails with: its token was revoked. */
const REMOVED = "the App was removed meanwhile";

// --- the `github_app` row ---

type AppRow = { data: string; sealed_key: Uint8Array };
const appCache = new WeakMap<Hub, { app: GithubApp | undefined }>();

export const appStore = {
  get(hub: Hub): GithubApp | undefined {
    const cached = appCache.get(hub);
    if (cached !== undefined) return cached.app;
    const row = hub.db.conn.query<{ data: string }, []>("SELECT data FROM github_app WHERE id = 1").get();
    const app = row ? parse<GithubApp>(row.data) : undefined;
    appCache.set(hub, { app });
    return app;
  },
  withKey(hub: Hub): { app: GithubApp; sealed: Uint8Array } | undefined {
    const row = hub.db.conn.query<AppRow, []>("SELECT data, sealed_key FROM github_app WHERE id = 1").get();
    const app = row ? parse<GithubApp>(row.data) : undefined;
    appCache.set(hub, { app });
    return row && app ? { app, sealed: new Uint8Array(row.sealed_key) } : undefined;
  },
  put(hub: Hub, app: GithubApp, sealed: Sealed): void {
    hub.db.conn
      .query(
        `INSERT INTO github_app (id, data, sealed_key, sealed_client_secret, sealed_webhook_secret)
           VALUES (1, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET data = excluded.data, sealed_key = excluded.sealed_key,
             sealed_client_secret = excluded.sealed_client_secret,
             sealed_webhook_secret = excluded.sealed_webhook_secret`,
      )
      .run(JSON.stringify(app), sealed.key, sealed.clientSecret ?? null, sealed.webhookSecret ?? null);
    appCache.set(hub, { app });
  },
  /** Updates what the hub read about the same App; false when it is gone or another took its place meanwhile. */
  update(hub: Hub, app: GithubApp): boolean {
    const same = hub.db.transaction((c) => {
      const now = c.query<{ data: string }, []>("SELECT data FROM github_app WHERE id = 1").get();
      const match = now !== null && parse<GithubApp>(now.data)?.appId === app.appId;
      if (match) c.query("UPDATE github_app SET data = ? WHERE id = 1").run(JSON.stringify(app));
      return match;
    });
    if (same) appCache.set(hub, { app });
    else appCache.delete(hub);
    return same;
  },
  remove(hub: Hub): GithubApp | undefined {
    const app = appStore.get(hub);
    hub.db.conn.run("DELETE FROM github_app WHERE id = 1");
    appCache.set(hub, { app: undefined });
    return app;
  },
};

function parse<T>(data: string): T | undefined {
  try {
    return JSON.parse(data) as T;
  } catch {
    return undefined;
  }
}

/** What GitHub handed over, each sealed to the hub's box key. */
type Sealed = { key: Uint8Array; clientSecret?: Uint8Array; webhookSecret?: Uint8Array };

type Token = { value: string; expiresMs: number };

/** A person's token narrowed to some repositories: which (`key`), the token it came from, and when it ends. */
export type ScopedUser = { key: string; raw: string; expiresMs: number };

type Install = {
  id: number;
  /** Lowercase, as repositories are matched. */
  account: string;
  all: boolean;
  /** `owner/name`, lowercase. */
  repos: Set<string>;
  /** What the account gave the App there, as GitHub lists it: no token is asked for more. */
  permissions?: Record<string, string>;
  token?: Token;
  /** Tokens limited to some of its repositories, and to what one kind of agent may do there, as handed to a bot's agents. */
  scoped?: Map<string, Token>;
};

type Cache = { appId?: number; readMs: number; failedMs?: number; installs: Install[] };
const emptyCache = (): Cache => ({ readMs: 0, installs: [] });

/** A repository the App is installed on, as `repoList` lists it. */
export type AppRepo = { repo: string; url: string; private: boolean; description?: string; pushedAt?: string };

/** One installation's reach: its account (lowercase), whether it takes all its repositories, and which. */
type Reach = { account: string; all: boolean; repos: Set<string> };

/** GitHub's own words for a refusal: its `message`, else the status. */
function said(status: number, body: unknown): string {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === "string" && message !== "" ? message : `HTTP ${status}`;
}

/** Whether a call failed for GitHub not answering (unreachable, or a 5xx), not for refusing. */
const unanswered = (error: string) => error.startsWith("GitHub can't be reached") || error.startsWith("GitHub refused (5");

/** Thrown with GitHub's reason; its message is what the tools say. */
export class GithubError extends Error {}

const fail = (message: string): never => {
  throw new GithubError(message);
};

/** How many opened secrets `open` keeps: the App's key, its webhook secret, a few people's tokens. */
const OPENED_KEPT = 16;

/** The hub's App: creating it, and its tokens. `githubApps(hub)`. */
export class GithubApps {
  private ep: Endpoints = DEFAULT_ENDPOINTS;
  private cache: Cache = emptyCache();
  /** One read of the installations at a time. */
  private readonly refreshing = new Mutex();
  /** Where the App reaches, as its installations were last read, whole: read by `reaches` with no call to GitHub. */
  private reach: { appId: number; installs: Reach[] } | undefined;
  /** One change to people's tokens at a time: a refresh renews the refresh token too. */
  readonly accounts = new Mutex();
  /** The orders' token problems last logged (sessions.ts): each is logged again only once it changes. */
  readonly warned = new Map<string, string>();
  /** Every installation token minted and not yet ended, to when it ends: what `remove` revokes at GitHub. */
  private readonly minted = new Map<string, number>();
  /** How many times the App was removed: a mint started before one and done after it is revoked, not kept. */
  private removals = 0;
  /** Told each time where the App reaches was read: what waited for a repo may have it now (chat/loops.ts). */
  onRead: () => void = () => {};
  /**
   * People's tokens narrowed to a bot's repositories (people.ts `scopedUserToken`), by person and then token: what
   * their disconnect revokes at GitHub with their own token.
   */
  readonly scopedUsers = new Map<string, Map<string, ScopedUser>>();

  /** The workspace's box key, read once: every GitHub call through the App opens its key with it. */
  private key: Uint8Array | undefined;
  /**
   * What `open` opened, by the sealed bytes: each GitHub call through the App opens the App's key, and opening one is
   * an X25519 exchange, a tenth of the workspace's CPU when it ran for each call.
   */
  private readonly opened_ = new Map<string, string>();

  constructor(readonly hub: Hub) {}

  /** Points every call at other endpoints: a fake GitHub in tests. */
  setEndpoints(ep: Endpoints): void {
    this.ep = ep;
  }

  endpoints(): Endpoints {
    return this.ep;
  }

  get(): GithubApp | undefined {
    return appStore.get(this.hub);
  }

  nowMs(): number {
    return this.hub.clock.now();
  }

  boxKey(): Uint8Array {
    if (this.key) return this.key;
    try {
      this.key = loadOrCreateBoxKey(this.hub.config.home);
      return this.key;
    } catch (error) {
      console.error("workspace box key:", error);
      return fail("the workspace can't read its box key: check the workspace's home directory");
    }
  }

  seal(plain: string): Uint8Array {
    return seal(publicKeyOf(this.boxKey()), new TextEncoder().encode(plain));
  }

  /** The text sealed in `sealed`, or undefined when it wasn't sealed to the hub's box key. */
  open(sealed: Uint8Array): string | undefined {
    const id = Buffer.from(sealed).toString("base64");
    const kept = this.opened_.get(id);
    if (kept !== undefined) return kept;
    const plain = openSealed(this.boxKey(), sealed);
    if (!plain) return undefined;
    const text = new TextDecoder().decode(plain);
    if (this.opened_.size >= OPENED_KEPT) this.opened_.delete(this.opened_.keys().next().value!);
    this.opened_.set(id, text);
    return text;
  }

  /** One call to GitHub's API: the answer's JSON, or GitHub's reason (thrown). */
  async call(method: string, path: string, bearer?: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "fleetd",
    };
    if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const sent = body === undefined ? {} : { body: JSON.stringify(body) };
    let answer: Response;
    try {
      answer = await step("github", `${method} api`, () => fetch(`${this.ep.api}${path}`, { method, headers, ...sent, signal: AbortSignal.timeout(TIMEOUT_MS) }));
    } catch (error) {
      return fail(`GitHub can't be reached: ${(error as Error).message}`);
    }
    const got: unknown = await answer.json().catch(() => null);
    if (answer.ok) return got;
    return fail(`GitHub refused (${answer.status}): ${said(answer.status, got)}`);
  }

  /**
   * `name`, or the first of `name 2`, `name 3`… no App on GitHub has taken yet, so GitHub's form never stops on "name
   * already taken". One GitHub can't say about is taken as it is: its form still lets the person rename it.
   */
  async freeName(name: string): Promise<string> {
    for (const tryName of nameTries(name)) {
      const slug = slugOf(tryName);
      if (slug === "") return name;
      let status: number;
      try {
        const answer = await fetch(`${this.ep.api}/apps/${slug}`, {
          headers: { accept: "application/vnd.github+json", "user-agent": "fleetd" },
          signal: AbortSignal.timeout(10_000),
        });
        status = answer.status;
        await answer.body?.cancel().catch(() => {});
      } catch {
        return tryName;
      }
      if (status === 404) return tryName;
      if (status !== 200) return tryName;
    }
    return name;
  }

  /** Trades the manifest flow's code for the App, keeps it with its secrets sealed, and says what it keeps. */
  async create(code: string): Promise<GithubApp> {
    let body: Record<string, unknown>;
    try {
      body = ((await this.call("POST", `/app-manifests/${code}/conversions`)) ?? {}) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof GithubError && error.message.includes("(404)")) {
        return fail("GitHub didn't make the App: its code had expired or was already used.");
      }
      throw error;
    }
    const take = (k: string) => {
      const v = body[k];
      delete body[k];
      return typeof v === "string" && v !== "" ? v : undefined;
    };
    const pem = take("pem") ?? fail("GitHub sent the App without its private key");
    const clientSecret = take("client_secret");
    const webhookSecret = take("webhook_secret");
    // Proves the key before keeping it: one that can't sign would only fail later, unseen.
    try {
      signer(pem);
    } catch (error) {
      return fail((error as Error).message);
    }
    const text = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
    const appId = typeof body.id === "number" ? body.id : fail("GitHub sent the App without its id");
    const ownerOf = (body.owner ?? {}) as { login?: unknown; type?: unknown };
    const owner = typeof ownerOf.login === "string" ? ownerOf.login : "";
    const web = this.ep.web;
    const settingsUrl =
      ownerOf.type === "Organization"
        ? `${web}/organizations/${owner}/settings/apps/${text("slug")}`
        : `${web}/settings/apps/${text("slug")}`;
    const line = (v: string, what: string) => (v.trim() !== "" ? v : fail(`GitHub sent the App without its ${what}`));
    const app: GithubApp = {
      appId,
      slug: line(text("slug"), "slug"),
      name: line(text("name"), "name"),
      clientId: line(text("client_id"), "client ID"),
      owner: line(owner, "owner"),
      htmlUrl: line(text("html_url"), "page"),
      settingsUrl,
      createdAt: isoMs(this.nowMs()),
      installations: [],
    };
    const sealed: Sealed = { key: this.seal(pem) };
    if (clientSecret !== undefined) sealed.clientSecret = this.seal(clientSecret);
    if (webhookSecret !== undefined) sealed.webhookSecret = this.seal(webhookSecret);
    appStore.put(this.hub, app, sealed);
    this.cache = emptyCache();
    return app;
  }

  /** The App and its private key, opened; undefined without an App. */
  opened(): { app: GithubApp; pem: string } | undefined {
    const kept = appStore.withKey(this.hub);
    if (!kept) return undefined;
    const pem =
      this.open(kept.sealed) ??
      fail("the App's key was encrypted with another key: the workspace's data folder changed. Create the App again");
    return { app: kept.app, pem };
  }

  private jwtFor(app: GithubApp, pem: string): string {
    try {
      return jwt(pem, app.appId, Math.floor(this.nowMs() / 1000));
    } catch (error) {
      return fail((error as Error).message);
    }
  }

  /**
   * Mints installation `id`'s token, kept for `remove` to revoke. `removals`: their count when the caller started; when
   * the App was removed since, the token is revoked at once and this fails. `names`: the repositories (names, within the
   * installation's account) the token reaches; absent, every one the installation does. `permissions`: all it may do
   * there; absent, all the installation may. One GitHub made with more than asked is revoked, and this fails.
   */
  private async mint(token: string, id: number, removals: number, names?: string[], permissions?: Record<string, string>): Promise<Token> {
    const limit = names === undefined ? undefined : { repositories: names, ...(permissions ? { permissions } : {}) };
    const body = ((await this.call("POST", `/app/installations/${id}/access_tokens`, token, limit)) ?? {}) as Record<string, unknown>;
    const expires = typeof body.expires_at === "string" ? parseMs(body.expires_at) : undefined;
    const value = body.token;
    if (typeof value !== "string" || value === "") return fail("GitHub sent no installation token");
    if (permissions && widerThan((body.permissions ?? {}) as Record<string, unknown>, permissions)) {
      await this.revoke([value]);
      return fail("GitHub made a token with more access than asked: it was revoked");
    }
    const minted = { value, expiresMs: expires ?? this.nowMs() + 60 * 60_000 };
    if (this.removals !== removals) {
      await this.revoke([value]);
      return fail(REMOVED);
    }
    const now = this.nowMs();
    for (const [t, ends] of this.minted) if (ends <= now) this.minted.delete(t);
    this.minted.set(value, minted.expiresMs);
    return minted;
  }

  /** Revokes each installation token at GitHub, with itself. The number GitHub didn't revoke; each such is logged. */
  private async revoke(tokens: string[]): Promise<number> {
    const left = await Promise.all(
      tokens.map(async (t) => {
        try {
          await this.call("DELETE", "/installation/token", t);
          return 0;
        } catch (error) {
          // A token GitHub no longer takes (ended, or its installation gone) is as good as revoked.
          if (error instanceof GithubError && /\((401|404)\)/.test(error.message)) return 0;
          console.warn(`github app: an installation token not revoked: ${(error as Error).message}`);
          return 1;
        }
      }),
    );
    return left.reduce<number>((a, b) => a + b, 0);
  }

  /**
   * Reads the App's installations, mints each one's token and reads the repositories each reaches. An installation
   * GitHub refuses (suspended, or uninstalled mid-read) is left out and said; one GitHub fails to answer for (down, or a
   * 5xx) fails the read, so what was read before stays.
   */
  private async readInstalls(app: GithubApp, pem: string, removals: number): Promise<{ installs: Install[]; read: GithubApp; skipped: string[] }> {
    const token = this.jwtFor(app, pem);
    const listed = await this.call("GET", "/app/installations?per_page=100", token);
    const installs: Install[] = [];
    const seen: GithubInstallation[] = [];
    const skipped: string[] = [];
    for (const i of Array.isArray(listed) ? (listed as Record<string, unknown>[]) : []) {
      if (typeof i.id !== "number" || !Number.isInteger(i.id)) continue;
      const id = i.id;
      const accountLogin = (i.account as { login?: unknown } | undefined)?.login;
      const account = typeof accountLogin === "string" ? accountLogin : "";
      const all = i.repository_selection === "all";
      let minted: Token;
      const repos: string[] = [];
      let count = 0;
      try {
        minted = await this.mint(token, id, removals);
        for (let page = 1; page <= REPO_PAGES; page++) {
          const body = ((await this.call("GET", `/installation/repositories?per_page=100&page=${page}`, minted.value)) ??
            {}) as { total_count?: unknown; repositories?: unknown };
          count = typeof body.total_count === "number" ? body.total_count : 0;
          const names = (Array.isArray(body.repositories) ? (body.repositories as { full_name?: unknown }[]) : [])
            .map((r) => r.full_name)
            .filter((n): n is string => typeof n === "string");
          repos.push(...names);
          if (names.length < 100 || all) break;
        }
      } catch (error) {
        const e = (error as Error).message;
        if (unanswered(e) || e === REMOVED) throw error;
        console.warn(`github app: installation on ${account} not read: ${e}`);
        skipped.push(`${account} (${e})`);
        continue;
      }
      seen.push({
        installationId: id,
        account,
        allRepositories: all,
        repositoryCount: count,
        repositories: all ? [] : repos.slice(0, 100),
      });
      const given = i.permissions;
      const permissions =
        given !== null && typeof given === "object"
          ? Object.fromEntries(Object.entries(given as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"))
          : undefined;
      installs.push({ id, account: account.toLowerCase(), all, repos: new Set(repos.map((r) => r.toLowerCase())), ...(permissions ? { permissions } : {}), token: minted });
    }
    return { installs, read: { ...app, installations: seen }, skipped };
  }

  /**
   * The repositories the App is installed on, most recently pushed first, at most `limit`: what a person picks a
   * project from with no `gh` logged in anywhere. Undefined without an App; an installation GitHub refuses is left out.
   */
  async repoList(limit = 300): Promise<{ owners: string[]; repos: AppRepo[] } | undefined> {
    const opened = this.opened();
    if (!opened) return undefined;
    const removals = this.removals;
    const token = this.jwtFor(opened.app, opened.pem);
    const listed = await this.call("GET", "/app/installations?per_page=100", token);
    const owners: string[] = [];
    const repos: AppRepo[] = [];
    for (const i of Array.isArray(listed) ? (listed as Record<string, unknown>[]) : []) {
      if (typeof i.id !== "number" || !Number.isInteger(i.id)) continue;
      const login = (i.account as { login?: unknown } | undefined)?.login;
      if (typeof login === "string" && !owners.includes(login)) owners.push(login);
      try {
        const minted = await this.mint(token, i.id, removals);
        for (let page = 1; page <= REPO_PAGES; page++) {
          const body = ((await this.call("GET", `/installation/repositories?per_page=100&page=${page}`, minted.value)) ??
            {}) as { repositories?: unknown };
          const got = Array.isArray(body.repositories) ? (body.repositories as Record<string, unknown>[]) : [];
          for (const r of got) {
            if (typeof r.full_name !== "string" || typeof r.html_url !== "string") continue;
            repos.push({
              repo: r.full_name,
              url: r.html_url,
              private: r.private === true,
              ...(typeof r.description === "string" && r.description !== "" ? { description: r.description } : {}),
              ...(typeof r.pushed_at === "string" ? { pushedAt: r.pushed_at } : {}),
            });
          }
          if (got.length < 100) break;
        }
      } catch (error) {
        const e = (error as Error).message;
        if (unanswered(e) || e === REMOVED) throw error;
        console.warn(`github app: repositories on ${String(login)} not read: ${e}`);
      }
    }
    repos.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
    return { owners, repos: repos.slice(0, limit) };
  }

  /** Keeps what `readInstalls` read: in the cache, and on the App. */
  private keep(appId: number, installs: Install[], read: GithubApp): void {
    // The limited tokens minted before still stand: the read minted only each installation's whole one.
    for (const i of installs) {
      const before = this.cache.appId === appId ? this.cache.installs.find((b) => b.id === i.id)?.scoped : undefined;
      if (before) i.scoped = before;
    }
    this.reach = { appId, installs: installs.map((i) => ({ account: i.account, all: i.all, repos: i.repos })) };
    this.cache = { appId, readMs: this.nowMs(), installs };
    try {
      appStore.update(this.hub, read);
    } catch (error) {
      console.warn("github app: installations not kept:", error);
    }
    this.onRead();
  }

  /**
   * An installation token for `repo` (`owner/name`) when the App is installed on it; undefined otherwise. `scope`: the
   * repositories (`owner/name`) it may reach, `repo` among them, for a token that leaves the hub (a clone's): it can
   * only read. Absent, every one its installation reaches with all it may do there (the hub's own `gh`, which the
   * merge train posts its commit status with), never sent anywhere.
   */
  async tokenFor(repo: string, scope?: string[]): Promise<string | undefined> {
    return (await this.installationToken(repo, TOKEN_MARGIN_MS, scope, scope === undefined ? undefined : "read"))?.token;
  }

  /** The installation that reaches `repo` (lowercase), as last read. */
  private installOf(repo: string): Install | undefined {
    const owner = ownerOf(repo);
    return this.cache.installs.find((i) => i.account === owner && (i.all || i.repos.has(repo)));
  }

  /**
   * The permissions a token of `access` for `repo` is asked with (shared/repo_access.ts), never more than its
   * installation was given.
   */
  async permissionsFor(rawRepo: string, access: RepoAccess): Promise<Record<string, string>> {
    const repo = rawRepo.toLowerCase();
    await this.current(this.removals);
    return githubPermissions(GITHUB_APP_PERMISSIONS, access, isGitHubRepo(repo) ? this.installOf(repo)?.permissions : undefined);
  }

  /** The App, opened, its installations read again first when that is due; undefined without one. */
  private async current(removals: number): Promise<{ app: GithubApp; pem: string } | undefined> {
    let opened: { app: GithubApp; pem: string } | undefined;
    try {
      opened = this.opened();
    } catch (error) {
      console.warn(`github app: ${(error as Error).message}`);
      return undefined;
    }
    if (!opened) {
      this.cache = emptyCache();
      return undefined;
    }
    const { app, pem } = opened;
    const now = this.nowMs();
    const stale = this.cache.appId !== app.appId || now - this.cache.readMs > REFRESH_MS;
    const due = stale && !(this.cache.failedMs !== undefined && now - this.cache.failedMs < RETRY_MS);
    // One read at a time; the others go on with what the cache holds, or the machine's login.
    const one = due ? this.refreshing.tryLock() : undefined;
    if (one) {
      try {
        const { installs, read, skipped } = await this.readInstalls(app, pem, removals);
        // A read that works is as good as a Test: a failed one before it no longer stands.
        read.lastTest = readTest(read, skipped, this.nowMs());
        this.keep(app.appId, installs, read);
      } catch (error) {
        if ((error as Error).message === REMOVED) return undefined;
        console.warn(`github app: installations not read: ${(error as Error).message}`);
        this.cache.failedMs = now;
      } finally {
        one();
      }
    }
    return this.cache.appId === app.appId ? opened : undefined;
  }

  /**
   * `tokenFor` with at least `marginMs` left, and when it ends. `access`: all a token with a `scope` may do there
   * (`permissionsFor`), by the kind of work of the agent it is for; such a token is never made with all the
   * installation may.
   */
  async installationToken(rawRepo: string, marginMs: number, scope?: string[], access: RepoAccess = "read"): Promise<{ token: string; expiresMs: number } | undefined> {
    const repo = rawRepo.toLowerCase();
    if (!isGitHubRepo(repo)) return undefined;
    const owner = ownerOf(repo);
    const removals = this.removals;
    const opened = await this.current(removals);
    if (!opened) return undefined;
    const { app, pem } = opened;
    const now = this.nowMs();
    const install = this.installOf(repo);
    if (!install) return undefined;
    // The names of the scope's repositories this installation reaches; never wider than the scope.
    const names =
      scope === undefined
        ? undefined
        : [...new Set([repo, ...scope.map((s) => s.toLowerCase())])]
            .filter((s) => isGitHubRepo(s) && ownerOf(s) === owner && (install.all || install.repos.has(s)))
            .map(nameOf)
            .sort();
    const permissions = names === undefined ? undefined : githubPermissions(GITHUB_APP_PERMISSIONS, access, install.permissions);
    const key = names === undefined ? undefined : permissions === undefined ? names.join(",") : `${names.join(",")} ${permissionsKey(permissions)}`;
    const had = key === undefined ? install.token : install.scoped?.get(key);
    if (had && had.expiresMs - now > marginMs) return { token: had.value, expiresMs: had.expiresMs };
    const id = install.id;
    let minted: Token | undefined;
    let why = "";
    try {
      minted = await this.mint(this.jwtFor(app, pem), id, removals, names, permissions);
    } catch (error) {
      why = (error as Error).message;
    }
    if (why === REMOVED) return undefined;
    const kept = this.cache.installs.find((i) => i.id === id);
    if (!kept) return undefined;
    if (minted) {
      if (key === undefined) kept.token = minted;
      else (kept.scoped ??= new Map()).set(key, minted);
      return { token: minted.value, expiresMs: minted.expiresMs };
    }
    console.warn(`github app: no token for ${repo}: ${why}`);
    if (key === undefined) delete kept.token;
    else kept.scoped?.delete(key);
    return undefined;
  }

  /** Whether the App reaches `repo` (`owner/name`), as its installations were last read, with no call to GitHub. */
  reaches(rawRepo: string): boolean {
    let app: GithubApp | undefined;
    try {
      app = this.get();
    } catch {
      return false;
    }
    if (!app) return false;
    const repo = rawRepo.toLowerCase();
    if (!isGitHubRepo(repo)) return false;
    const owner = ownerOf(repo);
    if (this.reach && this.reach.appId === app.appId) {
      return this.reach.installs.some((i) => i.account === owner && (i.all || i.repos.has(repo)));
    }
    return (app.installations ?? []).some(
      (i) => i.account.toLowerCase() === owner && (i.allRepositories || (i.repositories ?? []).some((r) => r.toLowerCase() === repo)),
    );
  }

  /** Tests the App: GitHub knows it and takes its key, and where it is installed. Keeps and returns what it found. */
  async test(): Promise<GithubApp | undefined> {
    const done = await this.refreshing.lock();
    try {
      const removals = this.removals;
      const opened = this.opened();
      if (!opened) return undefined;
      const { app, pem } = opened;
      let found: GithubApp;
      try {
        await this.call("GET", "/app", this.jwtFor(app, pem));
        const { installs, read, skipped } = await this.readInstalls(app, pem, removals);
        read.lastTest = readTest(read, skipped, this.nowMs());
        this.keep(app.appId, installs, read);
        found = read;
      } catch (error) {
        this.cache.failedMs = this.nowMs();
        found = { ...app, lastTest: testSaid(false, `${(error as Error).message}.`, this.nowMs()) };
      }
      appStore.update(this.hub, found);
      return found;
    } finally {
      done();
    }
  }

  /**
   * Forgets the App: its row and its tokens, and people's connections, which were the App's too. Every installation
   * token it minted and not yet ended is revoked at GitHub: the App stays installed there, so a copy of one (an
   * agent's, a log's) would otherwise reach the installation's repositories until its hour ends.
   */
  async remove(): Promise<GithubApp | undefined> {
    this.removals++;
    this.cache = emptyCache();
    this.reach = undefined;
    const now = this.nowMs();
    const handed = [...this.minted].filter(([, ends]) => ends > now).map(([t]) => t);
    this.minted.clear();
    this.scopedUsers.clear();
    const done = await this.accounts.lock();
    let app: GithubApp | undefined;
    try {
      // The orders' tokens stay recorded, for the sweep to take back from their agents (sessions.ts).
      this.hub.db.conn.run("DELETE FROM github_accounts");
      app = appStore.remove(this.hub);
    } finally {
      done();
    }
    const left = await this.revoke(handed);
    if (left > 0) console.warn(`github app: removed, but ${left} of its ${handed.length} installation tokens not revoked at GitHub: each ends within the hour`);
    return app;
  }
}

export const githubApps = (hub: Hub): GithubApps => hub.area("github_app", (h) => new GithubApps(h));

