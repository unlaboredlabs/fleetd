// A team's tokens on GitCafe and Origin, and the clients that call with them. Every token is of the team's own
// installation, limited to the repos and scopes asked (fleetd's `grant` and `mint` rules: never an empty list of
// either, never a scope fleetd doesn't ask for, never another host's repo), and recorded sealed in
// `host_handed_tokens` before anything gets it, so a disconnect cuts it and any instance shares it:
//
// - One token per reach: an ask finds the recorded one with enough life left; otherwise it mints under a lease of that
//   reach, so two instances (or one after a restart) never mint the same one at once.
// - A mint is counted before the host is asked (a row with no token yet), under the installation's row, so every
//   instance together stays under the host's limit of tokens an hour. The background's reads (the landing scan's and
//   the binds', git's and the calls' own, which ask every minute) have a fixed share of it, the token for the list of repos they ask for too,
//   taken in turn over the repos, so the rest is left to pushes and other active work.
// - Whether a token is good is one fact, its row's: there, and not cut. A disconnect and every change of the
//   installation that fleetd's read of the host kept cut every row the team has on that host in the transaction that
//   records it, the row of a mint still under way too, and both take the installation's row before a mint may count or
//   record itself under it. So a token minted across either is never kept: it is ended at the host at once and handed
//   to nobody, and after a change another is asked of the installation as it is now. No instance remembers a token:
//   every ask reads its row.
//
// What the hub's own calls and the list of repos do is fleetd's self-hosted code (hub/host_apps/index.ts, clients.ts),
// said again here over rows instead of memory.
import { createHash, randomUUID } from "node:crypto";
import type { HostCall } from "fleetd/hosts/call";
import { gitcafe } from "fleetd/hosts/gitcafe";
import { origin } from "fleetd/hosts/origin";
import { type AppHost, type DirRepo, type Grant, grant, hostName, ON_GITHUB } from "fleetd/hub/host_apps/rules";
import { type HostToken, mint as ruled, scrubbed, Shared, type TokenAsk } from "fleetd/hub/host_tokens/rules";
import { isoMs } from "fleetd/hub/store/time";
import { GhError } from "fleetd/hub/train/host_types";
import { HOSTS, ownerOf, repoOfKey } from "fleetd/shared/git_host";
import { LOGINS, tokenHostOf } from "fleetd/shared/git_login";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { acquireLease, keepingLease, perInstance, releaseLease, type Service, type Tx } from "../area.ts";
import { openText, sealText } from "../github/sealing.ts";
import { forEveryBot } from "../hidden.ts";
import { machineBoxKey } from "../link/rows.ts";
import { computersKey } from "../plugs/sign_in.ts";
import { rerequests } from "../train/asked.ts";
import { sealTo } from "../vault/team_keys.ts";
import { type Answer, HostError, mint, revoke, said, send, Uninstalled } from "./app.ts";
import { type Deps, hosts, KITS } from "./deps.ts";
import { GIT_READ as CAFE_READ } from "./gitcafe_facts.ts";
import type { HostClient } from "./index.ts";
import { GIT_READ as ORIGIN_READ } from "./origin_facts.ts";
import { type Bound, bound, refreshSoon, usable } from "./rows.ts";

const HOUR_MS = 60 * 60_000;
/** The most of a host's tokens an hour that the background's reads may have made: 40 of GitCafe's 100. */
const BACKGROUND_SHARE = 0.4;
/** What the reach of a token of that share begins with, on a host with such a limit: it is counted by it. */
const BACKGROUND = "background:";
/** How long the background waits before it asks again for a token the host didn't make, so an outage doesn't spend the hour. */
const FAILED_WAIT_MS = 3 * 60_000;
/** How long the background's rows stay past their end: which repo had its turn last, for more repos than its share of an hour. */
const TURNS_MS = 24 * HOUR_MS;
/** How long before its end one of the service's own tokens is replaced. */
export const OWN_MARGIN_MS = 2 * 60_000;
/** How long the list of an installation's repos is believed, how many pages of it are read, and how soon a repo it lacks is looked for again. */
const DIRECTORY_MS = 5 * 60_000;
const DIRECTORY_PAGES = 20;
const DIRECTORY_RETRY_MS = 30_000;
/** A token the host refused is replaced only when it is at least this old: a new one refused is no ended token, and making another wouldn't help. */
const REFUSED_MIN_AGE_MS = 60_000;
const MINT_LEASE_SECONDS = 30;
const MINT_WAIT_MS = 250;
/** How often an ask is made again from its start because the installation changed under it. */
export const ASK_TRIES = 3;
const READ_TRIES = 3;
const READ_WAIT_MS = 500;
/** How long this instance keeps a client nobody used: what Origin's remembers of the checks it read ends with it. */
const CLIENT_IDLE_MS = 10 * 60_000;

/** The reach of the read of the repo list: every repo of the installation, and nothing but reading. Never leaves the service. */
const DIRECTORY = "directory";
const GIT_READ: Record<AppHost, readonly string[]> = { gitcafe: CAFE_READ, origin: ORIGIN_READ };

/** A reach as its rows name it: fleetd's own key for the repos and scopes (`Shared.keyOf`), hashed. */
export const reachOf = (ask: TokenAsk): string => createHash("sha256").update(Shared.keyOf(ask)).digest("hex").slice(0, 32);

/** `at`: the installation's count of changes (./rows.ts `changes`) the copy was made at. */
type Dir = { readMs: number; repos: Map<string, DirRepo>; at: number };
type Kept = { of: string; client: HostClient; usedMs: number; b: Bound };
type Live = { dirs: Map<string, Dir>; reading: Map<string, Promise<Map<string, DirRepo>>>; clients: Map<string, Kept> };
/**
 * This instance's own copies, never a token: the list of an installation's repos, and its client. The list is of the
 * installation as it was at one count of its changes, and is not used for a binding whose row says a later count:
 * once any instance kept a change (the repos may be others), every instance asks the host again at its next call, not
 * when its copy would have run out.
 */
const live = perInstance<Live>(() => ({ dirs: new Map(), reading: new Map(), clients: new Map() }));

const of = (team: string, b: { host: AppHost; installationId: string }) => `${team}\u0000${b.host}\u0000${b.installationId}`;
/** The background's client is one of its own: each of its calls takes the background's tokens. */
const clientKey = (installation: string, background: boolean) => (background ? `${installation}\u0000background` : installation);
const sleeper = (deps: Deps) => deps.sleep ?? ((ms: number) => Bun.sleep(ms));

/** Forgets this instance's copies for the team's installation: after a cut, the next ask reads the rows. */
export function forgetLive(service: Service, team: string, b: { host: AppHost; installationId: string }): void {
  const mine = live(service);
  const prefix = of(team, b);
  mine.dirs.delete(prefix);
  for (const background of [false, true]) mine.clients.delete(clientKey(prefix, background));
  for (const key of [...mine.reading.keys()]) if (key.startsWith(`${prefix}\u0000`)) mine.reading.delete(key);
}

// --- the rows ---

/** The names `reach` has in the rows, whoever asked for its token: any of them is used for every ask of it. */
const named = (reach: string): string => [reach, `${BACKGROUND}${reach}`].join(",");

/** The recorded token of `reach` with more than `margin` left, not cut, of an installation still usable: read from its row at every ask. */
async function held(deps: Deps, service: Service, team: string, b: Bound, reach: string, margin: number): Promise<HostToken | undefined> {
  const now = service.clock.now();
  return service.db.transaction(team, async (tx) => {
    const [row] = await tx<{ sealed: Uint8Array; expires_ms: string }[]>`select t.sealed, t.expires_ms from host_handed_tokens t
      where t.host = ${b.host} and t.installation_id = ${b.installationId} and t.reach = any (string_to_array(${named(reach)}, ',')) and t.cut_ms is null and t.expires_ms > ${now + margin}
        and exists (select 1 from host_installations i where i.host = t.host and i.installation_id = t.installation_id and i.state = 'connected' and i.held is null)
      order by t.expires_ms desc limit 1`;
    if (!row) return undefined;
    const plain = await openText(deps.sealing, { tx, service }, row.sealed).catch(() => undefined);
    return plain === undefined ? undefined : { token: plain, expiresMs: Number(row.expires_ms) };
  });
}

/**
 * Counts one mint before the host is asked, under the installation's row: the row's key; `waitUntil` when the host's
 * tokens of this hour are spent, or for a background read when the background's share is, the repo had its turn or the
 * host just failed to make this one; undefined when the installation is no longer the team's to use. The caller holds
 * the reach's lease, so no other mint of it is under way.
 */
async function reserve(service: Service, team: string, b: Bound, reach: string, background: boolean): Promise<{ key: string } | { waitUntil: number } | undefined> {
  const anHour = KITS[b.host].mintsAnHour;
  return service.db.transaction(team, async (tx) => {
    const now = service.clock.now();
    const there = await tx`select 1 from host_installations where host = ${b.host} and installation_id = ${b.installationId} and state = 'connected' and held is null for update`;
    if (there.length === 0) return undefined;
    // What ended and is out of the hour's count goes as new ones come. One cut and not yet ended at the host stays (`pending`).
    await tx`delete from host_handed_tokens where expires_ms <= ${now}
      and minted_ms <= case when starts_with(reach, ${BACKGROUND}) then ${now - TURNS_MS}::bigint else ${now - HOUR_MS}::bigint end`;
    if (anHour !== undefined) {
      const made = await tx<{ minted_ms: string; reach: string }[]>`select minted_ms, reach from host_handed_tokens
        where host = ${b.host} and installation_id = ${b.installationId} and minted_ms > ${now - HOUR_MS} order by minted_ms`;
      if (made.length >= anHour) return { waitUntil: Number(made[made.length - anHour]!.minted_ms) + HOUR_MS };
      if (background) {
        const share = Math.floor(anHour * BACKGROUND_SHARE);
        const spent = made.filter((m) => m.reach.startsWith(BACKGROUND));
        if (spent.length >= share) return { waitUntil: Number(spent[spent.length - share]!.minted_ms) + HOUR_MS };
        const [last] = await tx<{ minted_ms: string; got: boolean }[]>`select minted_ms, octet_length(sealed) > 0 as got from host_handed_tokens
          where host = ${b.host} and installation_id = ${b.installationId} and reach = any (string_to_array(${named(reach)}, ',')) and cut_ms is null order by minted_ms desc limit 1`;
        if (last && !last.got && Number(last.minted_ms) + FAILED_WAIT_MS > now) return { waitUntil: Number(last.minted_ms) + FAILED_WAIT_MS };
        if (last?.got && reach !== DIRECTORY) {
          // In turn: with the repos read on this account sharing evenly what the list of them leaves of the hour, none
          // is asked for again before the others had theirs.
          const [on] = await forEveryBot(tx, "an account's hour is shared by the repos of every bot", () => tx<{ repos: number }[]>`select count(distinct lower(repo_key))::int as repos from work_projects where starts_with(lower(repo_key), ${`${HOSTS[b.host].key}/${b.account}/`.toLowerCase()})`.execute());
          const left = Math.max(1, share - spent.filter((m) => m.reach === BACKGROUND + DIRECTORY).length);
          const next = Number(last.minted_ms) + ((on?.repos ?? 0) * HOUR_MS) / left;
          if (next > now) return { waitUntil: next };
        }
      }
    }
    const key = randomUUID();
    await tx`insert into host_handed_tokens (token_key, host, installation_id, reach, sealed, minted_ms, expires_ms)
      values (${key}, ${b.host}, ${b.installationId}, ${background && anHour !== undefined ? BACKGROUND + reach : reach}, ${new Uint8Array(0)}, ${now}, 0)`;
    return { key };
  });
}

/**
 * Records the minted token in its counted row, sealed. Not kept when its row was cut while the host made it: `gone`,
 * the installation is no longer the team's to use (a disconnect); `changed`, it is, as the host has it now (a change
 * fleetd's read kept, which may have ended the token at the host: GitCafe ends them all when the repos change).
 */
async function keep(deps: Deps, service: Service, team: string, b: Bound, key: string, token: HostToken): Promise<"kept" | "gone" | "changed"> {
  return service.db.transaction(team, async (tx) => {
    // Held until this commits: a disconnect or a change waits for it, and then cuts what it recorded.
    const there = await tx`select 1 from host_installations where host = ${b.host} and installation_id = ${b.installationId} and state = 'connected' for share`;
    if (there.length === 0) return "gone";
    const sealed = await sealText(deps.sealing, { tx, service }, token.token);
    const rows = await tx`update host_handed_tokens set sealed = ${sealed}, expires_ms = ${token.expiresMs} where token_key = ${key} and cut_ms is null returning 1 as kept`;
    return rows.length === 1 ? "kept" : "changed";
  });
}

/** Runs `work` alone for `name` among every instance, waiting its turn. */
async function alone<T>(deps: Deps, service: Service, team: string, name: string, work: () => Promise<T>): Promise<T> {
  const holder = randomUUID();
  const sleep = sleeper(deps);
  while (!(await service.db.transaction(team, (tx) => acquireLease(tx, name, holder, MINT_LEASE_SECONDS)))) await sleep(MINT_WAIT_MS);
  try {
    return await keepingLease(service, team, name, holder, MINT_LEASE_SECONDS, work);
  } finally {
    await service.db.transaction(team, (tx) => releaseLease(tx, name, holder)).catch(() => {});
  }
}

/**
 * The one token of `reach`: the recorded one with more than `margin` left, else a new one for what `make` answers,
 * minted by one instance at a time and recorded before it is returned. Undefined when the installation is no longer
 * the team's to use. One made while the installation changed is ended and thrown as a failed ask (`changedSince`
 * then says so): what was asked for may not be what the installation reaches now, so its asker decides again.
 */
async function shared(deps: Deps, service: Service, team: string, b: Bound, reach: string, margin: number, background: boolean, make: () => Promise<Grant>): Promise<HostToken | undefined> {
  const had = await held(deps, service, team, b, reach, margin);
  if (had) return had;
  return alone(deps, service, team, `hosts.mint:${b.host}:${reach}`, async () => {
    const again = await held(deps, service, team, b, reach, margin);
    if (again) return again;
    const kit = KITS[b.host];
    const name = hostName(b.host);
    const what = await make();
    const counted = await reserve(service, team, b, reach, background);
    if (!counted) return undefined;
    if ("waitUntil" in counted) {
      const why = background ? "background reads wait for their share" : "the workspace has had them";
      throw new HostError(`${name} makes ${kit.mintsAnHour} tokens an hour for one installation and ${why}: the next can be made at ${isoMs(counted.waitUntil)}`);
    }
    let token: HostToken;
    try {
      token = await mint(deps, service, b.host, { id: b.installationId, account: b.account }, what);
    } catch (error) {
      // The host has no such installation any more: fleetd's own read decides what that means, soon.
      if (error instanceof Uninstalled) await service.db.transaction(team, (tx) => refreshSoon(tx, b.host)).catch(() => undefined);
      throw error;
    }
    let kept: Awaited<ReturnType<typeof keep>>;
    try {
      kept = await keep(deps, service, team, b, counted.key, token);
    } catch (error) {
      await revoke(deps, b.host, token.token);
      throw error;
    }
    if (kept === "kept") return token;
    await revoke(deps, b.host, token.token);
    if (kept === "changed") throw new HostError(`fleetd's installation on ${name} changed while its token was made: it is asked for again`, true);
    return undefined;
  });
}

/**
 * Whether the team's installation is no longer as `b` has it: changed (fleetd's read of the host kept a change since),
 * another, or gone. An ask that failed across that is made again from its start, with the installation as it is now:
 * the repos it named may be others, and a token made across a change is never kept.
 */
export async function changedSince(service: Service, team: string, b: Bound): Promise<boolean> {
  const now = await service.db.transaction(team, (tx) => bound(tx, b.host));
  return now?.installationId !== b.installationId || now.changes !== b.changes;
}

/**
 * Forgets a token the host refused as ended, so the next ask mints: only one old enough to have ended, so a host that
 * refuses a new token for another reason never has fleetd spend the hour's tokens on it.
 */
async function refused(service: Service, team: string, b: Bound, reach: string): Promise<boolean> {
  const now = service.clock.now();
  const rows = await service.db.transaction(
    team,
    (tx) => tx`update host_handed_tokens set expires_ms = 0, sealed = ${new Uint8Array(0)}
      where host = ${b.host} and installation_id = ${b.installationId} and reach = any (string_to_array(${named(reach)}, ',')) and cut_ms is null and expires_ms > ${now} and minted_ms <= ${now - REFUSED_MIN_AGE_MS} returning 1 as dropped`,
  );
  return rows.length > 0;
}

/**
 * Marks every token made for the team on `host` cut, the one a mint under way has counted and not yet recorded too
 * (`keep` then refuses it): none is found again by an ask, and ./disconnect.ts ends each at the host. Row work in the
 * caller's transaction, which takes the installation's row first; the number cut.
 */
export async function cutAll(tx: Tx, host: AppHost, nowMs: number): Promise<number> {
  const rows = await tx`update host_handed_tokens set cut_ms = ${nowMs} where host = ${host} and cut_ms is null returning 1 as cut`;
  return rows.length;
}

/**
 * Ends the team's cut tokens of `host` at the host, where it takes them back one by one (GitCafe); where it ends them
 * with the installation (Origin), they wait for that or for their own end. How many cut tokens are still live there.
 */
export async function endCut(deps: Deps, service: Service, team: string, host: AppHost): Promise<number> {
  const now = service.clock.now();
  const rows = await service.db.transaction(team, async (tx) => {
    const found = await tx<{ token_key: string; sealed: Uint8Array }[]>`select token_key, sealed from host_handed_tokens where host = ${host} and cut_ms is not null and expires_ms > ${now}`;
    const out: { key: string; token?: string }[] = [];
    for (const r of found) {
      const token = await openText(deps.sealing, { tx, service }, r.sealed).catch(() => undefined);
      out.push(token === undefined ? { key: r.token_key } : { key: r.token_key, token });
    }
    return out;
  });
  let left = 0;
  for (const r of rows) {
    // One that doesn't open can't be ended by fleetd: it ends by itself within the token's life.
    const ended = r.token !== undefined && (await revoke(deps, host, r.token));
    if (ended) await service.db.transaction(team, (tx) => tx`update host_handed_tokens set expires_ms = 0, sealed = ${new Uint8Array(0)} where token_key = ${r.key}`);
    else left++;
  }
  return left;
}

// --- tokens ---

/**
 * One token of the team's installation for exactly the repos and scopes asked, with more than `margin` left: fleetd's
 * `TokenSource` for the service. Undefined while the team isn't connected to the repos' account, so nothing is handed
 * and what was handed is taken back. An empty list of either is refused before any call or read. `background`: for a
 * read that can wait for a later round, made only within the background's share where the host limits tokens an hour.
 */
export async function tokenFor(deps: Deps, service: Service, team: string, ask: TokenAsk, margin: number, background = false): Promise<HostToken | undefined> {
  return ruled(
    async (a) => {
      const kit = KITS[a.host];
      // Before anything: the names stand in for the ids, which only the host's list gives.
      grant(kit, a.repos, a.scopes);
      if (!deps.apps[a.host]) return undefined;
      const b = await service.db.transaction(team, (tx) => bound(tx, a.host));
      if (!b || b.state !== "connected") return undefined;
      // Held by the host (paused, suspended): still the team's, so what was handed waits for it rather than being taken back.
      if (b.held !== undefined) throw new HostError(`${hostName(a.host)} holds fleetd's installation on ${b.account} (${b.held}): it makes no token until that is lifted there`);
      const account = b.account.toLowerCase();
      if (a.repos.some((r) => tokenHostOf(r) !== a.host || ownerOf(r).toLowerCase() !== account)) return undefined;
      return shared(deps, service, team, b, reachOf(a), margin, background, async () => {
        // The names too: GitCafe says by name what the token it made reaches, which fleetd checks against them.
        const reach: Grant & { repos?: string[] } = { ...grant(kit, await repoIds(deps, service, team, b, a.repos, background), a.scopes), repos: [...a.repos] };
        return reach;
      });
    },
    ask,
    service.clock.now(),
  );
}

/** The token the installation's repos are listed with. */
async function directoryToken(deps: Deps, service: Service, team: string, b: Bound, background = false): Promise<HostToken> {
  const name = hostName(b.host);
  const scopes = [...KITS[b.host].scopes.directory];
  if (scopes.length === 0) throw new HostError(`the list of ${name}'s repos names no scope`);
  const token = await shared(deps, service, team, b, DIRECTORY, OWN_MARGIN_MS, background, async () => ({ scopes }));
  if (!token) throw new GhError("missing", `fleetd isn't connected to ${name}`);
  return token;
}

/** A read with the directory's token, made again once with a new one where the host says the token has ended. */
export async function readAll(deps: Deps, service: Service, team: string, b: Bound, path: string, background = false): Promise<Answer> {
  for (let tries = 0; ; tries++) {
    const token = await directoryToken(deps, service, team, b, background);
    const got = await send(deps, b.host, "GET", path, { bearer: token.token });
    if (got.status !== 401 || tries > 0) return got;
    if (!(await refused(service, team, b, DIRECTORY))) return got;
  }
}

/**
 * The repos the installation reaches, by lowercase name; read again when `fresh`, older than a few minutes, or read
 * before a change of the installation `b` knows of.
 */
export async function directory(deps: Deps, service: Service, team: string, b: Bound, fresh = false, background = false): Promise<Map<string, DirRepo>> {
  const mine = live(service);
  const key = of(team, b);
  const had = mine.dirs.get(key);
  if (had && !fresh && had.at >= b.changes && service.clock.now() - had.readMs < DIRECTORY_MS) return had.repos;
  // A read under way that began before that change is not waited for: it may answer the repos as they were. Nor is a
  // background read's by a push: it may be refused for its share alone.
  const readKey = `${key}\u0000${b.changes}\u0000${background}`;
  const running = mine.reading.get(readKey);
  if (running) return running;
  const kit = KITS[b.host];
  const name = hostName(b.host);
  // Not kept when the team's copies were forgotten meanwhile (a cut): that read was of an installation since ended.
  let self: Promise<Map<string, DirRepo>> | undefined;
  const reading = (async () => {
    const repos = new Map<string, DirRepo>();
    let after: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < DIRECTORY_PAGES; page++) {
      const got = await readAll(deps, service, team, b, kit.listPath(b.account, after), background);
      if (got.status !== 200) throw new HostError(`${name} didn't list the installation's repos (${said(got.status, got.body)})`, got.status >= 500 || got.status === 429);
      let listed: { repos: DirRepo[]; next?: string };
      try {
        listed = kit.listed(got.body);
      } catch (error) {
        throw new HostError((error as Error).message);
      }
      for (const r of listed.repos) if (ownerOf(r.repo).toLowerCase() === b.account.toLowerCase()) repos.set(r.repo.toLowerCase(), r);
      if (listed.next === undefined || seen.has(listed.next)) break;
      seen.add(listed.next);
      after = listed.next;
    }
    if (mine.reading.get(readKey) === self && (mine.dirs.get(key)?.at ?? 0) <= b.changes) {
      if (mine.dirs.size > 2000) mine.dirs.clear();
      mine.dirs.set(key, { readMs: service.clock.now(), repos, at: b.changes });
    }
    return repos;
  })();
  self = reading;
  mine.reading.set(readKey, reading);
  try {
    return await reading;
  } finally {
    if (mine.reading.get(readKey) === reading) mine.reading.delete(readKey);
  }
}

/** The list, read again when it lacks one of `repos` and was read more than a moment ago. */
async function directoryWith(deps: Deps, service: Service, team: string, b: Bound, repos: readonly string[], background = false): Promise<Map<string, DirRepo>> {
  const dir = await directory(deps, service, team, b, false, background);
  if (repos.every((r) => dir.has(r.toLowerCase()))) return dir;
  const readMs = live(service).dirs.get(of(team, b))?.readMs ?? 0;
  return service.clock.now() - readMs >= DIRECTORY_RETRY_MS ? directory(deps, service, team, b, true, background) : dir;
}

/** The host's own ids of `repos`, each of which the installation must reach. */
async function repoIds(deps: Deps, service: Service, team: string, b: Bound, repos: readonly string[], background: boolean): Promise<string[]> {
  const name = hostName(b.host);
  const dir = await directoryWith(deps, service, team, b, repos, background);
  const none = repos.find((r) => !dir.has(r.toLowerCase()));
  if (none !== undefined) throw new HostError(`fleetd's app on ${name} doesn't reach ${none}: add the repo to its installation on ${name}`);
  return repos.map((r) => dir.get(r.toLowerCase())!.id);
}

/** The repos of the connected account the team has among its bots', as the installation reaches them. */
async function known(service: Service, team: string, b: Bound, dir: Map<string, DirRepo>): Promise<string[]> {
  const prefix = `${HOSTS[b.host].key}/${b.account}/`.toLowerCase();
  const rows = await service.db.transaction(team, (tx) => tx<{ repo_key: string }[]>`select distinct repo_key from repos where repo_key is not null and starts_with(lower(repo_key), ${prefix})`);
  return rows.flatMap((r) => (dir.has(r.repo_key.toLowerCase()) ? (repoOfKey(r.repo_key) ?? []) : []));
}

/**
 * The service's own token for its calls about `repo`: one over every repo of that account the team's bots have, so
 * all of them share it; over `repo` alone while it is none of theirs yet (a repo being added).
 */
async function ownToken(deps: Deps, service: Service, team: string, b: Bound, repo: string, background: boolean): Promise<{ token: HostToken; reach: string } | undefined> {
  const kit = KITS[b.host];
  const lower = repo.toLowerCase();
  const dir = await directory(deps, service, team, b, false, background);
  const all = [...new Map([repo, ...(await known(service, team, b, dir))].map((r) => [r.toLowerCase(), r])).entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  const at = all.findIndex(([k]) => k === lower);
  const from = Math.floor(at / kit.maxRepos) * kit.maxRepos;
  const ask: TokenAsk = { host: b.host, repos: all.slice(from, from + kit.maxRepos).map(([, r]) => r), scopes: kit.scopes.hub };
  const token = await tokenFor(deps, service, team, ask, OWN_MARGIN_MS, background);
  return token && { token, reach: reachOf(ask) };
}

// --- the clients ---

/**
 * The transport of the service's own calls for the team's installation: fleetd's self-hosted one (hub/host_apps/
 * clients.ts). A read is tried again when the host can't be reached or answers 5xx or 429; any call once more with a
 * new token when the host says the token has ended. A mutation is never sent twice otherwise. `background`: its tokens
 * are made within the background's share alone.
 */
export function transport(deps: Deps, service: Service, team: string, b: Bound, background = false): HostCall {
  const kit = KITS[b.host];
  const name = hostName(b.host);
  const sleep = sleeper(deps);
  // The background's next round is its next try.
  const most = background ? 1 : READ_TRIES;
  return async (method, path, body) => {
    const repo = kit.repoOf(path);
    let renewed = false;
    for (let tries = 1; ; tries++) {
      let answer: Answer;
      try {
        const own = repo === undefined ? { token: await directoryToken(deps, service, team, b, background), reach: DIRECTORY } : await ownToken(deps, service, team, b, repo, background);
        if (!own) throw new GhError("missing", `fleetd isn't connected to ${name}`);
        answer = await send(deps, b.host, method, path, body === undefined ? { bearer: own.token.token } : { bearer: own.token.token, body });
        if (answer.status === 401 && !renewed) {
          renewed = true;
          if (await refused(service, team, b, own.reach)) {
            tries--;
            continue;
          }
        }
      } catch (error) {
        if (error instanceof GhError) throw error;
        const why = scrubbed(error instanceof Error ? error.message : String(error));
        // Only "can't be reached" is worth another try, and only for a read.
        if (method === "GET" && tries < most && why.includes("can't be reached")) {
          await sleep(READ_WAIT_MS * 2 ** (tries - 1));
          continue;
        }
        throw GhError.failed(why);
      }
      if (method === "GET" && tries < most && (answer.status >= 500 || answer.status === 429)) {
        await sleep(READ_WAIT_MS * 2 ** (tries - 1));
        continue;
      }
      return answer;
    }
  };
}

/** fleetd's client of the team's installation, over its transport. */
function client(deps: Deps, service: Service, team: string, b: Bound, background: boolean): HostClient {
  const call = transport(deps, service, team, b, background);
  if (b.host === "gitcafe") {
    const cafe: Parameters<typeof gitcafe>[0] = call;
    if (b.actorId !== undefined) cafe.installation = { appId: b.appId, id: b.installationId, actorId: b.actorId };
    return gitcafe(cafe);
  }
  // An old pass never counts after a re-run: the requests are the team's rows (src/train/asked.ts).
  const made = origin(Object.assign(call, { appId: b.appId, rerequests: rerequests(service, team) }));
  // Origin says which repos only mirror GitHub to a token with the mirror scope, which the calls' own token leaves
  // out: the list of the installation's repos has it (fleetd's `repoCheck`), and is asked before the repo is looked at.
  const look = made.inspectRepo.bind(made);
  made.inspectRepo = async (repo, local) => {
    if ((await directoryWith(deps, service, team, b, [repo], background)).get(repo.toLowerCase())?.mirror === true) throw GhError.failed(ON_GITHUB);
    return look(repo, local);
  };
  return made;
}

/**
 * This instance's one client of the team's installation, and one for the background's calls. Origin's asks for a
 * check again only through the client that read it, as fleetd keeps what it read there in memory, and the train opens a client for each call: a new one
 * each time would never run a check again. A binding that changed in anything the client is made from gets a new
 * one (on every instance, whoever changed it), and so does one nobody used for a while. One kept learns the
 * installation's count of changes at each open, so its calls never go by a list of repos from before one.
 */
function kept(deps: Deps, service: Service, team: string, b: Bound, background: boolean): HostClient {
  const mine = live(service).clients;
  const key = clientKey(of(team, b), background);
  const made = JSON.stringify([b.appId, b.account, b.actorId, b.boundMs]);
  const now = service.clock.now();
  const known = mine.get(key);
  if (known && known.of === made && now - known.usedMs < CLIENT_IDLE_MS) {
    known.usedMs = now;
    known.b.changes = Math.max(known.b.changes, b.changes);
    return known.client;
  }
  // What nobody used for that long goes as new ones come.
  for (const [k, v] of mine) if (now - v.usedMs >= CLIENT_IDLE_MS) mine.delete(k);
  // Its own copy of the binding, which the client's calls read: nobody else's changes with it.
  const own = { ...b };
  const fresh = client(deps, service, team, own, background);
  mine.set(key, { of: made, client: fresh, usedMs: now, b: own });
  return fresh;
}

/**
 * `HostAccess.open`: the client for `host` with the team's own installation, undefined when it has none to use (for
 * `repo`: none on that repo's account). `background`: its tokens are made within the background's share alone.
 */
export async function open(service: Service, team: string, host: AppHost, repo?: string, background = false): Promise<HostClient | undefined> {
  const { deps } = hosts(service);
  if (!deps.apps[host]) return undefined;
  const b = await service.db.transaction(team, (tx) => usable(tx, host));
  if (!b) return undefined;
  if (repo !== undefined && (tokenHostOf(repo) !== host || ownerOf(repo).toLowerCase() !== b.account.toLowerCase())) return undefined;
  return kept(deps, service, team, b, background);
}

/**
 * What a token for git is asked with beside its repo: `read` for contents read alone; `background`, for a read that can
 * wait for a later round, made only within the background's share; `also`, other repos of the same account it reaches too.
 */
export type GitReach = { read?: true; background?: true; also?: readonly string[] };

/** The key secrets for the machine are sealed to: its node's own, or for fleetd's computers the team's hosted machine's. */
async function boxKeyOf(tx: Tx, machineId: string): Promise<string | undefined> {
  const key = await machineBoxKey(tx, machineId);
  if (key !== undefined || machineId !== RUNNER_ID) return key;
  return await computersKey(tx);
}

/** The repos a git token names: `repo`, and those of `also` on its account the installation reaches, never more than one token may name. */
export function gitRepos(host: AppHost, account: string, dir: ReadonlyMap<string, DirRepo>, repo: string, also: readonly string[] = []): string[] {
  const lower = repo.toLowerCase();
  const others = new Map<string, string>();
  for (const r of also) {
    const k = r.toLowerCase();
    if (k !== lower && tokenHostOf(r) === host && ownerOf(r).toLowerCase() === account.toLowerCase() && dir.has(k)) others.set(k, r);
  }
  const rest = [...others.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([, r]) => r);
  return [repo, ...rest.slice(0, KITS[host].maxRepos - 1)];
}

/**
 * The repos an order's token names: `repo`, and those of `also` the team's installation reaches. `repo` alone while
 * the team has no installation to use on its account, which `tokenFor` then answers for.
 */
export async function reaching(deps: Deps, service: Service, team: string, host: AppHost, repo: string, also: readonly string[]): Promise<string[]> {
  const b = await service.db.transaction(team, (tx) => usable(tx, host));
  if (!b || ownerOf(repo).toLowerCase() !== b.account.toLowerCase()) return [repo];
  return gitRepos(host, b.account, await directoryWith(deps, service, team, b, [repo]), repo, also);
}

/** The scopes of a token for git: fleetd's login's own (contents write), or contents read alone. */
export const gitScopes = (host: AppHost, read: boolean): readonly string[] => (read ? GIT_READ[host] : LOGINS[host].scopes);

/**
 * `HostAccess.gitToken`: a token for git's own fetches and pushes of `repo`, sealed to the machine they run on.
 * Undefined when the host's app isn't set up, the team isn't connected, the installation doesn't reach `repo`, or the
 * machine has no key to seal to; it throws only when the host doesn't answer or refuses to make one. A recorded token
 * of the same reach with at least half its life left is used again.
 */
export async function gitToken(service: Service, team: string, repo: string, machineId: string, reach?: GitReach): Promise<string | undefined> {
  const host = tokenHostOf(repo);
  if (!host) return undefined;
  const { deps } = hosts(service);
  if (!deps.apps[host]) return undefined;
  for (let tries = 1; ; tries++) {
    const { b, key } = await service.db.transaction(team, async (tx) => ({ b: await usable(tx, host), key: await boxKeyOf(tx, machineId) }));
    if (!b || key === undefined || ownerOf(repo).toLowerCase() !== b.account.toLowerCase()) return undefined;
    try {
      const dir = await directoryWith(deps, service, team, b, [repo], reach?.background);
      if (!dir.has(repo.toLowerCase())) return undefined;
      const ask: TokenAsk = { host, repos: gitRepos(host, b.account, dir, repo, reach?.also), scopes: gitScopes(host, reach?.read === true) };
      const token = await tokenFor(deps, service, team, ask, HOSTS[host].tokenMs / 2, reach?.background);
      if (!token) return undefined;
      return Buffer.from(sealTo(new Uint8Array(Buffer.from(key, "base64")), new TextEncoder().encode(token.token))).toString("base64");
    } catch (error) {
      // The installation changed under the ask: asked again, of the installation as it is now.
      if (tries < ASK_TRIES && (await changedSince(service, team, b).catch(() => false))) continue;
      throw error;
    }
  }
}
