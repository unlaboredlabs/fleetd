// Each person's own GitHub account through the hub's App (D187): the app
// opens GitHub's sign-in with PKCE and a loopback redirect, and `connect` trades the code, with the App's client
// secret, for a user-to-server token (eight hours) and its refresh token (six months, renewed with each refresh). Both
// are sealed to the hub's box key in `github_accounts`; `userToken` refreshes the pair before the access token ends, and
// hands the new token on before it returns, since GitHub ends the old one at the refresh.
// Disconnecting revokes the person's token kept here at GitHub and forgets it: that token alone
// (`DELETE /applications/{client_id}/token`), never their whole grant for the App (`.../grant`), which ends every token
// and refresh token of that GitHub account, those of anyone else here who links the same account too.
import { isGitHubRepo, nameOf, ownerOf } from "../../shared/git_host.ts";
import type { GithubAccount, GithubApp, PersonId } from "../../shared/contracts.ts";
import { isoMs } from "../train/seams.ts";
import { permissionsKey, type RepoAccess, widerThan } from "../../shared/repo_access.ts";
import { GithubError, type GithubApps, type ScopedUser } from "./index.ts";
import { SESSION_MARGIN_MS } from "./session_rules.ts";
import { settingsPath } from "../../shared/settings_path.ts";

export { SESSION_MARGIN_MS } from "./session_rules.ts";

/** A person's tokens as kept, still sealed. */
type Kept = { account: GithubAccount; access: Uint8Array; accessExpiresMs: number; refresh?: Uint8Array };

/** What GitHub's token endpoint answered: the pair, each with when it ends. */
type Pair = { access: string; accessExpiresMs: number; refresh?: string; refreshExpiresMs?: number };

const fail = (message: string): never => {
  throw new GithubError(message);
};

type KeptRow = { data: string; sealed_access: Uint8Array; access_expires_ms: number; sealed_refresh: Uint8Array | null };

function kept(apps: GithubApps, person: PersonId): Kept | undefined {
  const row = apps.hub.db.conn
    .query<KeptRow, [string]>(
      "SELECT data, sealed_access, access_expires_ms, sealed_refresh FROM github_accounts WHERE person_id = ?",
    )
    .get(person);
  if (!row) return undefined;
  let account: GithubAccount;
  try {
    account = JSON.parse(row.data) as GithubAccount;
  } catch {
    return undefined;
  }
  const out: Kept = { account, access: new Uint8Array(row.sealed_access), accessExpiresMs: row.access_expires_ms };
  if (row.sealed_refresh !== null) out.refresh = new Uint8Array(row.sealed_refresh);
  return out;
}

/** The person's account, as kept: no token. */
export const account = (apps: GithubApps, person: PersonId): GithubAccount | undefined => kept(apps, person)?.account;

/** All kept accounts in one query (no tokens), keyed by person_id. */
export function allAccounts(apps: GithubApps): Map<PersonId, GithubAccount> {
  const rows = apps.hub.db.conn.query<{ person_id: string; data: string }, []>("SELECT person_id, data FROM github_accounts").all();
  const out = new Map<PersonId, GithubAccount>();
  for (const row of rows) {
    try {
      out.set(row.person_id as PersonId, JSON.parse(row.data) as GithubAccount);
    } catch {
      // Ignore corrupt rows, matching `kept()`.
    }
  }
  return out;
}

function putAccount(apps: GithubApps, person: PersonId, acct: GithubAccount, pair: Pair): void {
  const access = apps.seal(pair.access);
  const refresh = pair.refresh === undefined ? null : apps.seal(pair.refresh);
  apps.hub.db.conn
    .query(
      `INSERT INTO github_accounts
         (person_id, data, sealed_access, access_expires_ms, sealed_refresh, refresh_expires_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET data = excluded.data,
         sealed_access = excluded.sealed_access, access_expires_ms = excluded.access_expires_ms,
         sealed_refresh = excluded.sealed_refresh, refresh_expires_ms = excluded.refresh_expires_ms`,
    )
    .run(person, JSON.stringify(acct), access, pair.accessExpiresMs, refresh, pair.refreshExpiresMs ?? null);
}

const forgetAccount = (apps: GithubApps, person: PersonId) =>
  apps.hub.db.conn.query("DELETE FROM github_accounts WHERE person_id = ?").run(person);

/** The App with its client secret, opened; undefined without an App. */
function client(apps: GithubApps): { app: GithubApp; secret: string } | undefined {
  const row = apps.hub.db.conn
    .query<{ data: string; sealed_client_secret: Uint8Array | null }, []>(
      "SELECT data, sealed_client_secret FROM github_app WHERE id = 1",
    )
    .get();
  if (!row) return undefined;
  const app = JSON.parse(row.data) as GithubApp;
  const sealed = row.sealed_client_secret ?? fail("GitHub sent the App without its client secret: create the App again");
  const secret =
    apps.open(new Uint8Array(sealed)) ??
    fail("the App's client secret was encrypted with another key: the workspace's data folder changed. Create the App again");
  return { app, secret };
}

/** One call to GitHub's token endpoint with the App's client. */
async function tokenCall(apps: GithubApps, form: Record<string, string>): Promise<Pair> {
  let answer: Response;
  try {
    answer = await fetch(`${apps.endpoints().web}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "fleetd" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return fail(`GitHub can't be reached: ${(error as Error).message}`);
  }
  const body = ((await answer.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  // GitHub says a refusal with 200 and an `error`.
  if (typeof body.error === "string") {
    const words = typeof body.error_description === "string" ? body.error_description : body.error;
    return fail(`GitHub refused (${body.error}): ${words}`);
  }
  if (!answer.ok) return fail(`GitHub refused (${answer.status})`);
  const now = apps.nowMs();
  const secs = (k: string) => (typeof body[k] === "number" ? now + (body[k] as number) * 1000 : undefined);
  const take = (k: string) => (typeof body[k] === "string" && body[k] !== "" ? (body[k] as string) : undefined);
  const pair: Pair = {
    access: take("access_token") ?? fail("GitHub sent no token"),
    accessExpiresMs: secs("expires_in") ?? now + 8 * 60 * 60_000,
  };
  const refresh = take("refresh_token");
  if (refresh !== undefined) pair.refresh = refresh;
  const refreshEnds = secs("refresh_token_expires_in");
  if (refreshEnds !== undefined) pair.refreshExpiresMs = refreshEnds;
  return pair;
}

/**
 * Trades the sign-in's code for the person's tokens, reads who they are, and keeps it all. `verifier` is the PKCE
 * verifier of a sign-in fleetd opened; the one GitHub opens itself right after an install (`request_oauth_on_install`)
 * has none.
 */
export async function connect(
  apps: GithubApps,
  person: PersonId,
  code: string,
  verifier: string | undefined,
  redirect: string,
): Promise<GithubAccount> {
  const { app, secret } =
    client(apps) ?? fail(`This workspace has no GitHub App yet: an admin creates it in ${settingsPath("Connections")}`);
  const pair = await tokenCall(apps, {
    client_id: app.clientId,
    client_secret: secret,
    code,
    ...(verifier === undefined ? {} : { code_verifier: verifier }),
    redirect_uri: redirect,
  });
  const user = ((await apps.call("GET", "/user", pair.access)) ?? {}) as { login?: unknown; id?: unknown };
  const login = typeof user.login === "string" && user.login.trim() !== "" ? user.login : fail("GitHub didn't say who signed in");
  const acct: GithubAccount = {
    login,
    userId: typeof user.id === "number" ? user.id : 0,
    connectedAt: isoMs(apps.nowMs()),
  };
  await apps.accounts.run(() => putAccount(apps, person, acct, pair));
  return acct;
}

/**
 * The person's access token with at least `SESSION_MARGIN_MS` left, refreshed first when it has less, and when it
 * ends. Undefined when they haven't connected. A refresh GitHub refuses marks the account lapsed. A refresh ends the
 * token before at GitHub ("that refresh token and the old user access token will no longer work"), so `handOn` gives
 * the new one to everyone who holds the old before this returns.
 */
export async function userToken(
  apps: GithubApps,
  person: PersonId,
  handOn: (token: string, expiresMs: number) => Promise<void>,
): Promise<{ token: string; expiresMs: number } | undefined> {
  const got = await apps.accounts.run(async (): Promise<{ token: string; expiresMs: number; refreshed?: true } | undefined> => {
    const k = kept(apps, person);
    if (!k) return undefined;
    if (k.account.lapsed === true) {
      return fail(
        `GitHub no longer takes ${k.account.login}'s connection: connect GitHub again in Settings › Account › GitHub`,
      );
    }
    const open = (sealed: Uint8Array) =>
      apps.open(sealed) ?? fail("a GitHub token was encrypted with another key: connect GitHub again");
    if (k.accessExpiresMs - apps.nowMs() > SESSION_MARGIN_MS || k.refresh === undefined) {
      return { token: open(k.access), expiresMs: k.accessExpiresMs };
    }
    const refresh = open(k.refresh);
    const { app, secret } = client(apps) ?? fail("This workspace's GitHub App was removed");
    let pair: Pair;
    try {
      pair = await tokenCall(apps, {
        client_id: app.clientId,
        client_secret: secret,
        grant_type: "refresh_token",
        refresh_token: refresh,
      });
    } catch (error) {
      const e = (error as Error).message;
      // Only GitHub's word for a dead refresh token lapses it: a rate limit or an outage passes.
      if (!e.includes("bad_refresh_token")) throw error;
      const lapsed: GithubAccount = { ...k.account, lapsed: true };
      apps.hub.db.conn.query("UPDATE github_accounts SET data = ? WHERE person_id = ?").run(JSON.stringify(lapsed), person);
      return fail(
        `GitHub no longer takes ${k.account.login}'s connection (${e}): connect GitHub again in Settings › Account › GitHub`,
      );
    }
    putAccount(apps, person, k.account, pair);
    return { token: pair.access, expiresMs: pair.accessExpiresMs, refreshed: true };
  });
  if (!got?.refreshed) return got;
  await handOn(got.token, got.expiresMs);
  return { token: got.token, expiresMs: got.expiresMs };
}

/** One call to `/applications/{client_id}/token…` with the App's client (basic auth), its body JSON. */
function clientCall(apps: GithubApps, c: { app: GithubApp; secret: string }, method: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${apps.endpoints().api}/applications/${c.app.clientId}${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${c.app.clientId}:${c.secret}`).toString("base64")}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "fleetd",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
}

/**
 * The person's token `raw` (from `userToken`) narrowed to `repos` (`owner/name`, all one owner's) with GitHub's
 * `POST /applications/{client_id}/token/scoped`: what a bot's agents get, so it reaches that bot's repositories alone
 * while what they open is still the person's, and to what an agent of `access` may do there (shared/repo_access.ts).
 * Kept per person, repositories and access while it lasts, and revoked with their `disconnect`; GitHub refusing it
 * fails, never handing on `raw`, and one GitHub made with more than asked is revoked, not handed on.
 */
export async function scopedUserToken(
  apps: GithubApps,
  person: PersonId,
  raw: { token: string; expiresMs: number },
  repos: string[],
  access: RepoAccess = "write",
): Promise<{ token: string; expiresMs: number }> {
  if (!repos[0] || !isGitHubRepo(repos[0])) return fail("no repository to limit the token to");
  const owner = ownerOf(repos[0]);
  const names = [...new Set(repos.filter((r) => isGitHubRepo(r) && ownerOf(r).toLowerCase() === owner.toLowerCase()).map(nameOf))].sort();
  const permissions = await apps.permissionsFor(repos[0], access);
  const key = `${`${owner}/${names.join(",")}`.toLowerCase()} ${permissionsKey(permissions)}`;
  const now = apps.nowMs();
  // Registered before any wait: another call for this person meanwhile adds to this same map, never replaces it.
  const mine = apps.scopedUsers.get(person) ?? new Map<string, ScopedUser>();
  apps.scopedUsers.set(person, mine);
  for (const [t, s] of mine) {
    if (s.expiresMs <= now) mine.delete(t);
    else if (s.key === key && s.raw === raw.token && s.expiresMs - now > SESSION_MARGIN_MS) return { token: t, expiresMs: s.expiresMs };
  }
  const c = client(apps) ?? fail("This workspace's GitHub App was removed");
  let answer: Response;
  try {
    answer = await clientCall(apps, c, "POST", "/token/scoped", { access_token: raw.token, target: owner, repositories: names, permissions });
  } catch (error) {
    return fail(`GitHub can't be reached: ${(error as Error).message}`);
  }
  const body = ((await answer.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (!answer.ok) {
    const message = typeof body.message === "string" && body.message !== "" ? body.message : `HTTP ${answer.status}`;
    return fail(`GitHub refused to limit the token to ${owner}'s ${names.join(", ")} (${answer.status}): ${message}`);
  }
  const token = typeof body.token === "string" && body.token !== "" ? body.token : fail("GitHub sent no limited token");
  const made = (body.installation ?? {}) as { permissions?: Record<string, unknown>; repository_selection?: unknown };
  if (widerThan(made.permissions ?? {}, permissions) || made.repository_selection === "all") {
    await clientCall(apps, c, "DELETE", "/token", { access_token: token }).catch(() => undefined);
    return fail(`GitHub made a token for ${owner} with more access than asked: it was revoked`);
  }
  const ends = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
  const expiresMs = Number.isFinite(ends) ? Math.min(ends, raw.expiresMs) : raw.expiresMs;
  // Into the person's map as it is now: a disconnect meanwhile dropped theirs, so this one goes in on its own.
  const live = apps.scopedUsers.get(person) ?? new Map<string, ScopedUser>();
  live.set(token, { key, raw: raw.token, expiresMs });
  apps.scopedUsers.set(person, live);
  return { token, expiresMs };
}

/**
 * Revokes the person's token at GitHub (best effort), and each one narrowed from it for their bots' agents, and forgets
 * it. True when GitHub confirmed the revoke of their own.
 */
export async function disconnect(apps: GithubApps, person: PersonId): Promise<boolean> {
  return apps.accounts.run(async () => {
    const k = kept(apps, person);
    const scoped = [...(apps.scopedUsers.get(person)?.keys() ?? [])];
    apps.scopedUsers.delete(person);
    if (!k) return false;
    let revoked = false;
    try {
      const c = client(apps);
      const token = c ? apps.open(k.access) : undefined;
      if (c && token !== undefined) {
        revoked = (await clientCall(apps, c, "DELETE", "/token", { access_token: token })).ok;
        await Promise.all(scoped.map((t) => clientCall(apps, c, "DELETE", "/token", { access_token: t }).catch(() => undefined)));
      }
    } catch {
      revoked = false;
    }
    forgetAccount(apps, person);
    return revoked;
  });
}
