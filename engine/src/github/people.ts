// Each person's own GitHub account through fleetd's App (the hub's hub/github_app/people.ts, with fleetd's one App):
// the app opens GitHub's sign-in with PKCE and a loopback redirect, and `connect` trades the code, with the App's
// client secret (the service's, ./deps.ts), for a user-to-server token and its refresh token, both sealed under the
// team's key in `github_accounts`. Disconnecting revokes the workspace's own token at GitHub and forgets it: never the
// person's whole grant for the App (`DELETE /applications/{client_id}/grant`), which ends every token and refresh token
// of that GitHub account, the ones other workspaces (or another person of this one) linking the same account hand their
// agents too. A kept token GitHub no longer takes (revoked there, its grant deleted) is found by the orders' sweep
// (`checkUserToken`), refreshed at once and handed on, or, with its refresh refused too, lapsed.
//
// What the hub leans on that an instance doesn't have: one lock over people's tokens. A connect or a disconnect here
// calls GitHub with no transaction held and writes in one of its own; what the round trip is bound to is the PKCE
// verifier (only the device that began it holds it; GitHub's own sign-in right after an install has none, and GitHub
// refuses a code begun with a challenge unless its verifier comes too), GitHub's one-time code, and the caller's own team and person,
// which are where the token goes. Renewing a token (`userToken`) is the one place two instances could clash: GitHub
// rotates the refresh token with each refresh, so a second refresh with the old one would lapse the connection, and
// the refresh ends the old access token too ("that refresh token and the old user access token will no longer
// work"). One caller at a time refreshes a person's pair, under the lease `github.refresh:<person>`, calling GitHub
// with no transaction held; another meanwhile waits for that refresh and goes on with the renewed token, never the
// one it ends. The pair to spend is read after the lease is taken, never before: a caller that read the row just
// before another's refresh committed and released the lease would otherwise take the lease and spend the refresh
// token GitHub had already rotated. The renewed pair is written only over the one spent (a reconnect meanwhile wins),
// and GitHub refusing a refresh token lapses the connection only while the row still holds that token. A holder that
// dies leaves its lease to run out. Whichever caller refreshes hands the new token to every open order of the
// person's before it returns (./sessions.ts `spreadRefreshed`).
//
// A person removed from the team (people's FORGETS) is forgotten in the removal's own transaction: their
// connection is marked lapsed at once, so nothing hands it out again; the job `github.forget` revokes it at GitHub
// and deletes the row after the removal commits, and the job `github.withdraw` takes it back from their orders'
// agents at once.
import type { GithubAccount, PersonId } from "fleetd/contracts";
import { randomUUID } from "node:crypto";
import { SESSION_MARGIN_MS } from "fleetd/hub/github_app/session_rules";
import { isoMs } from "fleetd/hub/store/time";
import { acquireLease, addJob, append, releaseLease, type Run, type Service, type Tx } from "../area.ts";
import { appOf, type Deps, githubOf } from "./app.ts";
import { type Github, GithubError } from "./client.ts";
import { type At, openText, sealText } from "./sealing.ts";
import { cutPerson } from "./handed.ts";
import { spreadRefreshed, WITHDRAW_JOB } from "./sessions.ts";

type KeptRow = { data: GithubAccount; sealed_access: Uint8Array };

/** The person's account, as kept: no token. */
export async function account(tx: Tx, person: PersonId): Promise<GithubAccount | undefined> {
  const [row] = await tx<{ data: GithubAccount }[]>`select data from github_accounts where person_id = ${person}`;
  return row?.data;
}

/** Every connected person's account, by person. */
export async function accounts(tx: Tx): Promise<Map<PersonId, GithubAccount>> {
  const rows = await tx<{ person_id: string; data: GithubAccount }[]>`select person_id, data from github_accounts`;
  return new Map(rows.map((r) => [r.person_id, r.data]));
}

/** What GitHub's token endpoint answered: the pair, each with when it ends. */
type Pair = { access: string; accessExpiresMs: number; refresh?: string; refreshExpiresMs?: number };

function pairOf(body: Record<string, unknown>, nowMs: number): Pair {
  const secs = (k: string) => (typeof body[k] === "number" ? nowMs + (body[k] as number) * 1000 : undefined);
  const take = (k: string) => (typeof body[k] === "string" && body[k] !== "" ? (body[k] as string) : undefined);
  const access = take("access_token");
  if (access === undefined) throw new GithubError("GitHub sent no token");
  const pair: Pair = { access, accessExpiresMs: secs("expires_in") ?? nowMs + 8 * 60 * 60_000 };
  const refresh = take("refresh_token");
  if (refresh !== undefined) pair.refresh = refresh;
  const refreshEnds = secs("refresh_token_expires_in");
  if (refreshEnds !== undefined) pair.refreshExpiresMs = refreshEnds;
  return pair;
}

/** The App's client: its id and secret, for GitHub's token endpoint. Throws when GitHub isn't set up. */
function client(deps: Deps): { app: { clientId: string }; secret: string } {
  const app = appOf(deps);
  return { app: { clientId: app.clientId }, secret: app.clientSecret };
}

/** Trades the sign-in's code for the person's tokens, reads who they are, and keeps it all. */
export async function connect(deps: Deps, service: Service, team: string, person: PersonId, code: string, verifier: string | undefined, redirect: string): Promise<GithubAccount> {
  const c = client(deps);
  const github = githubOf(deps, service, team);
  const pair = pairOf(await github.oauth({ client_id: c.app.clientId, client_secret: c.secret, code, ...(verifier === undefined ? {} : { code_verifier: verifier }), redirect_uri: redirect }), service.clock.now());
  const user = ((await github.rest("GET", "/user", { auth: { bearer: pair.access } })) ?? {}) as { login?: unknown; id?: unknown };
  const login = typeof user.login === "string" && user.login.trim() !== "" ? user.login : undefined;
  if (login === undefined) throw new GithubError("GitHub didn't say who signed in");
  const acct: GithubAccount = { login, userId: typeof user.id === "number" ? user.id : 0, connectedAt: isoMs(service.clock.now()) };
  await service.db.transaction(team, async (tx) => {
    const at = { tx, service };
    const access = await sealText(deps.sealing, at, pair.access);
    const refresh = pair.refresh === undefined ? null : await sealText(deps.sealing, at, pair.refresh);
    await tx`insert into github_accounts (person_id, data, sealed_access, access_expires_ms, sealed_refresh, refresh_expires_ms)
      values (${person}, ${acct}::jsonb, ${access}, ${pair.accessExpiresMs}, ${refresh}, ${pair.refreshExpiresMs ?? null})
      on conflict (team_id, person_id) do update set data = excluded.data, sealed_access = excluded.sealed_access,
        access_expires_ms = excluded.access_expires_ms, sealed_refresh = excluded.sealed_refresh, refresh_expires_ms = excluded.refresh_expires_ms`;
  });
  // Connected again over a token GitHub no longer takes: their open orders' running agents get the new one now, not
  // at the end of the one they hold.
  await spreadRefreshed(deps, service, team, person, pair.access, pair.accessExpiresMs).catch((error) => {
    console.warn(`github: the new connection's token not handed on, the sweep does: ${(error as Error).message}`);
  });
  return acct;
}

/** How long a refresh may take before another caller may try one. */
const REFRESH_LEASE_SECONDS = 60;
/**
 * A caller that finds another's refresh under way looks again this often, this many times (30 seconds: as long as
 * GitHub's answer may take, ./client.ts), before it goes on with the token it has.
 */
const WAIT_MS = 250;
const WAIT_TRIES = 120;

const connectAgain = (login: string, why = "") =>
  new GithubError(`GitHub no longer takes ${login}'s connection${why === "" ? "" : ` (${why})`}: connect GitHub again in Settings › Account › GitHub`);

type Held = { data: GithubAccount; sealed_access: Uint8Array; access_expires_ms: string; sealed_refresh: Uint8Array | null };

/** The person's pair, opened; `sealedRefresh` is the refresh token as kept, which a write after a refresh compares. */
type Opened = { account: GithubAccount; access: string; accessExpiresMs: number; refresh?: string; sealedRefresh?: Uint8Array; sealedAccess: Uint8Array };

async function held(at: At, deps: Deps, person: PersonId): Promise<Opened | undefined> {
  const [row] = await at.tx<Held[]>`select data, sealed_access, access_expires_ms, sealed_refresh from github_accounts where person_id = ${person}`;
  if (!row) return undefined;
  const open = async (sealed: Uint8Array) => (await openText(deps.sealing, at, sealed)) ?? (() => {
    throw new GithubError("a GitHub token doesn't open under the workspace's key: connect GitHub again");
  })();
  const out: Opened = { account: row.data, access: await open(row.sealed_access), accessExpiresMs: Number(row.access_expires_ms), sealedAccess: row.sealed_access };
  if (row.sealed_refresh !== null) {
    out.refresh = await open(row.sealed_refresh);
    out.sealedRefresh = row.sealed_refresh;
  }
  return out;
}

/** Whether the person's token is due a refresh: within its margin of its end, with a refresh token to spend. */
const dueAt = (k: { accessExpiresMs: number; refresh?: unknown }, now: number) => k.accessExpiresMs - now <= SESSION_MARGIN_MS && k.refresh !== undefined;

/** What the person holds now, kept: their access token while it works; why not, thrown; undefined when it's gone. */
function current(k: Opened | undefined, now: number): { token: string; expiresMs: number } | undefined {
  if (!k) return undefined;
  if (k.account.lapsed === true) throw connectAgain(k.account.login);
  if (k.accessExpiresMs > now) return { token: k.access, expiresMs: k.accessExpiresMs };
  throw new GithubError(`${k.account.login}'s GitHub token is being renewed: it is handed out again once that ends`);
}

/**
 * The person's access token with at least SESSION_MARGIN_MS left, refreshed first when it has less, and when it ends;
 * undefined when they haven't connected. A refresh GitHub refuses as a dead refresh token marks the account lapsed.
 * A refresh ends the token before at GitHub, so whoever calls this, every open order of the person's is handed the
 * new one before it returns; a caller that finds another's refresh under way waits for it and gets the new one too.
 * Never returned from a tool or logged: it is handed, sealed, to the person's orders' agents.
 */
export async function userToken(deps: Deps, service: Service, team: string, person: PersonId, dead?: string): Promise<{ token: string; expiresMs: number } | undefined> {
  const holder = randomUUID();
  // `dead`: an access token GitHub no longer takes (`checkUserToken`): one still kept is refreshed now, whatever its end.
  const due = (k: Opened, now: number) => dueAt(k, now) || (dead !== undefined && k.access === dead && k.refresh !== undefined);
  const lease = `github.refresh:${person}`;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  for (let tries = 0; ; tries++) {
    const now = service.clock.now();
    const found = await service.db.transaction(team, async (tx) => {
      const at = { tx, service };
      const seen = await held(at, deps, person);
      if (!seen) return undefined;
      if (seen.account.lapsed === true) throw connectAgain(seen.account.login);
      if (!due(seen, now)) return { k: seen, c: undefined };
      // Another caller is refreshing it: what it has now ends with that refresh.
      if (!(await acquireLease(tx, lease, holder, REFRESH_LEASE_SECONDS))) return { k: seen, c: undefined, busy: true };
      // Read again under the lease: a refresh that committed after the read above has renewed it, and spent its refresh token.
      const k = await held(at, deps, person);
      if (!k || k.account.lapsed === true || !due(k, now)) {
        await releaseLease(tx, lease, holder);
        return k && { k, c: undefined };
      }
      return { k, c: client(deps) };
    });
    if (!found) return undefined;
    // Waits for the other's refresh, then reads what it renewed; past that, a holder that died keeps its lease until it runs out.
    if ("busy" in found && tries < WAIT_TRIES) {
      await sleep(WAIT_MS);
      continue;
    }
    const { k, c } = found;
    const spent = k.sealedRefresh;
    if (!c || k.refresh === undefined || spent === undefined) return current(k, now);
    return refresh(deps, service, team, person, { k, token: k.refresh, c, spent, lease, holder });
  }
}

/** Spends the person's refresh token, held under the lease, and hands what the person holds after it on. */
async function refresh(
  deps: Deps,
  service: Service,
  team: string,
  person: PersonId,
  r: { k: Opened; token: string; c: { app: { clientId: string }; secret: string }; spent: Uint8Array; lease: string; holder: string },
): Promise<{ token: string; expiresMs: number } | undefined> {
  const { k, c, spent, lease, holder } = r;
  const reread = () => service.db.transaction(team, (tx) => held({ tx, service }, deps, person));
  let pair: Pair;
  try {
    pair = pairOf(await githubOf(deps, service).oauth({ client_id: c.app.clientId, client_secret: c.secret, grant_type: "refresh_token", refresh_token: r.token }), service.clock.now());
  } catch (error) {
    const dead = error instanceof GithubError && error.code === "bad_refresh_token";
    const lapsed = await service.db.transaction(team, async (tx) => {
      // Only GitHub's word for a dead refresh token lapses it (a rate limit or an outage passes), and only while the
      // row still holds the one spent: a pair renewed or connected again meanwhile is the person's now.
      const rows = dead ? await tx`update github_accounts set data = data || '{"lapsed": true}'::jsonb where person_id = ${person} and sealed_refresh = ${spent} returning person_id` : [];
      await releaseLease(tx, lease, holder);
      return rows.length > 0;
    });
    if (lapsed) throw connectAgain(k.account.login, (error as GithubError).message);
    if (dead) return current(await reread(), service.clock.now());
    throw error;
  }
  const wrote = await service.db.transaction(team, async (tx) => {
    const at = { tx, service };
    const access = await sealText(deps.sealing, at, pair.access);
    const refresh = pair.refresh === undefined ? null : await sealText(deps.sealing, at, pair.refresh);
    // Over the pair spent only, while still connected: a reconnect meanwhile keeps its pair, a removal its lapse.
    const rows = await tx`update github_accounts set sealed_access = ${access}, access_expires_ms = ${pair.accessExpiresMs}, sealed_refresh = ${refresh}, refresh_expires_ms = ${pair.refreshExpiresMs ?? null}
      where person_id = ${person} and sealed_refresh = ${spent} and data->>'lapsed' is distinct from 'true' returning person_id`;
    await releaseLease(tx, lease, holder);
    return rows.length > 0;
  });
  const holds = wrote ? { token: pair.access, expiresMs: pair.accessExpiresMs } : current(await reread(), service.clock.now());
  // GitHub ended the access token spent with it: whoever holds that one gets what the person holds now, first.
  if (holds) {
    await spreadRefreshed(deps, service, team, person, holds.token, holds.expiresMs).catch((error) => {
      console.warn(`github: the refreshed token not handed on, the sweep does: ${(error as Error).message}`);
    });
  }
  return holds;
}

/**
 * Revokes the person's token kept here at GitHub: true when GitHub confirmed it. That token alone, never their grant
 * for the App, which would end every token of that GitHub account, other workspaces' too. Never throws.
 */
async function revoke(github: Github, c: { app: { clientId: string }; secret: string }, token: string): Promise<boolean> {
  try {
    const answer = await github.send("DELETE", `${github.endpoints.api}/applications/${c.app.clientId}/token`, { auth: { basic: [c.app.clientId, c.secret] }, body: { access_token: token } });
    return answer.status >= 200 && answer.status < 300;
  } catch {
    return false;
  }
}

/**
 * Whether GitHub still takes the person's `token` (`POST /applications/{client_id}/token`, GitHub's check): false only
 * when it says it doesn't (404: revoked, its grant deleted, or ended); undefined when it didn't say (unreachable, a
 * rate limit, the App's own credentials refused). Never throws.
 */
async function takes(github: Github, c: { app: { clientId: string }; secret: string }, token: string): Promise<boolean | undefined> {
  try {
    const answer = await github.send("POST", `${github.endpoints.api}/applications/${c.app.clientId}/token`, { auth: { basic: [c.app.clientId, c.secret] }, body: { access_token: token } });
    if (answer.status === 404) return false;
    return answer.status >= 200 && answer.status < 300 ? true : undefined;
  } catch {
    return undefined;
  }
}

/** What `checkUserToken` found: GitHub takes the token, it was dead and is renewed (and handed on), or it lapsed. */
export type Checked = "live" | "renewed" | "lapsed";

/**
 * Checks the person's kept token at GitHub (the orders' sweep, each pass). One GitHub no longer takes (revoked there,
 * or its grant deleted, as a disconnect elsewhere may do) isn't left with their orders' agents until its end: it is
 * refreshed at once, which hands the new one to every open order of theirs; GitHub refusing the refresh too (a grant
 * deleted ends the refresh token as well) lapses the connection, and their orders go on as fleetd's App. Undefined when
 * there is nothing to check (not connected, lapsed, no App) or GitHub didn't say. Never throws.
 */
export async function checkUserToken(deps: Deps, service: Service, team: string, person: PersonId): Promise<Checked | undefined> {
  if (!deps.app) return undefined;
  let k: Opened | undefined;
  try {
    k = await service.db.transaction(team, (tx) => held({ tx, service }, deps, person));
  } catch {
    return undefined;
  }
  if (!k || k.account.lapsed === true) return undefined;
  const alive = await takes(githubOf(deps, service), client(deps), k.access);
  if (alive !== false) return alive ? "live" : undefined;
  console.warn(`github: team ${team}: GitHub no longer takes ${person}'s token: it is refreshed now`);
  if (k.refresh === undefined) {
    // Nothing to refresh it with: the connection lapses, unless it was connected again meanwhile.
    const seen = k.sealedAccess;
    const rows = await service.db.transaction(team, (tx) => tx`update github_accounts set data = data || '{"lapsed": true}'::jsonb where person_id = ${person} and sealed_access = ${seen} returning person_id`);
    return rows.length > 0 ? "lapsed" : undefined;
  }
  try {
    const got = await userToken(deps, service, team, person, k.access);
    return got && got.token !== k.access ? "renewed" : undefined;
  } catch {
    const now = await service.db.transaction(team, (tx) => account(tx, person)).catch(() => undefined);
    return now?.lapsed === true ? "lapsed" : undefined;
  }
}

/** The person's kept token and the App's client, opened, for a revoke; undefined parts when they don't open. */
async function forRevoke(at: At, deps: Deps, person: PersonId): Promise<{ kept: boolean; token?: string; client?: { app: { clientId: string }; secret: string } }> {
  const [row] = await at.tx<KeptRow[]>`select data, sealed_access from github_accounts where person_id = ${person}`;
  if (!row) return { kept: false };
  const c = deps.app ? client(deps) : undefined;
  const token = c ? await openText(deps.sealing, at, row.sealed_access) : undefined;
  return { kept: true, ...(token !== undefined ? { token } : {}), ...(c ? { client: c } : {}) };
}

/**
 * Revokes the person's token at GitHub (best effort) and forgets it; tells the team's apps the account went. True
 * when GitHub confirmed the revoke.
 */
export async function disconnect(deps: Deps, service: Service, team: string, person: { personId: PersonId; name: string }): Promise<boolean> {
  const found = await service.db.transaction(team, (tx) => forRevoke({ tx, service }, deps, person.personId));
  if (!found.kept) return false;
  const revoked = found.token !== undefined && found.client ? await revoke(githubOf(deps, service, team), found.client, found.token) : false;
  await service.db.transaction(team, async (tx) => {
    await tx`delete from github_accounts where person_id = ${person.personId}`;
    // The tokens narrowed from theirs for their orders' agents, each revoked at GitHub by itself (./handed.ts).
    await cutPerson(tx, service.clock.now(), person.personId);
    // `people.changed` for one of the person's accounts removed: every open app reads the Hub's people again.
    await append(tx, service.clock, {
      at: isoMs(service.clock.now()),
      type: "people.changed",
      summary: `${person.name} removed their GitHub connection`,
      data: { change: "account_removed", person, by: person },
    });
  });
  return revoked;
}

/** The job that revokes a removed person's token at GitHub and forgets it. */
export const FORGET_JOB = "github.forget";

/**
 * A person leaves the team (people's FORGETS, in the removal's transaction): their connection is lapsed at once and
 * revoked at GitHub by a job once the removal commits. Row work only: a forget that throws undoes the removal.
 */
export async function forgetPerson(tx: Tx, personId: string, now: number): Promise<void> {
  const rows = await tx`update github_accounts set data = data || '{"lapsed": true}'::jsonb where person_id = ${personId} returning person_id`;
  if (rows.length > 0) await addJob(tx, FORGET_JOB, { personId });
  // The tokens narrowed from theirs for their orders' agents, each revoked at GitHub by itself (./handed.ts).
  await cutPerson(tx, now, personId);
  // Their orders' agents give the token back now, not at the next sweep: a job of its own, due once the removal commits.
  // Those holding their token, and those of orders they started that run on the App's.
  const held = await tx`select 1 from (select workstream_id, person_id from github_order_tokens union all select workstream_id, person_id from github_order_read_tokens) t
    left join workstreams w on t.workstream_id = 'W' || w.n
    where t.person_id = ${personId} or w.data -> 'startedBy' ->> 'personId' = ${personId} limit 1`;
  if (held.length > 0) await addJob(tx, WITHDRAW_JOB, { personId });
}

/** `github.forget`: the revoke at GitHub, then the row goes, whether GitHub confirmed or not. */
export const forgetJob =
  (deps: Deps) =>
  async ({ tx, service }: Run, job: { data: unknown }): Promise<void> => {
    const personId = (job.data as { personId?: unknown } | null)?.personId;
    if (typeof personId !== "string") return;
    const found = await forRevoke({ tx, service }, deps, personId);
    if (found.kept && found.token !== undefined && found.client) {
      if (!(await revoke(githubOf(deps, service), found.client, found.token))) console.warn("github: a removed person's token not revoked at GitHub");
    }
    await tx`delete from github_accounts where person_id = ${personId}`;
  };
