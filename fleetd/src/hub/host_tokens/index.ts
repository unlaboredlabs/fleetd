// An order's agents on GitCafe and Origin. On a repo there, an order's sessions get `FLEETD_GIT_TOKEN`: an installation
// token of that host alone, limited to the bot's own repos of that account with contents write and nothing else
// (shared/git_login.ts), as GitHub's `GH_TOKEN` is (github_app/sessions.ts). It travels the same way: one of the
// order's variables (an `order:` sink) at each repo's checkout, sealed to the checkout machine's box key, masked in
// what the agents report, read again at each git command, and dropped with the order's other variables when it closes.
// An agent that only reads or reviews gets one of its own with contents read, kept and renewed by itself, as on GitHub
// (shared/repo_access.ts).
//
// Where the tokens come from is one function (`hostTokens(hub).source`, rules.ts `TokenSource`), set by the workspace's
// own app on a host (self-hosted) or fleetd's installs (the cloud). While it is unset, or says the repos' account isn't
// connected, no token is handed and agents use the machine's own login, as before. Orders of the same reach share one
// token (rules.ts `Shared`). What the hub keeps is in `host_order_tokens`: when each ends, never the token.
//
// These tokens last 15 minutes, so the hub checks them every minute (`renew`), hands a new one with half its life left,
// and at each link of a node before its sessions go on (`renewOnLink`). An ended one is left where it is rather than
// replaced: git's helper for the host stays bound to it, so the host refuses it and the machine's own login is never
// tried in its place. A node that doesn't list `git_hosts` is refused before a token is made for it (`NodeTooOld`).
import { HOSTS, ownerOf, pathOf, repoOfKey } from "../../shared/git_host.ts";
import { GIT_TOKEN_ENV, LOGINS, tokenHostOf, tokenRemote, type TokenHost } from "../../shared/git_login.ts";
import type { MachineId, ProjectRef, RepoId, WorkstreamId } from "../../shared/contracts.ts";
import { CAP_GIT_HOSTS, CAP_REPO_ACCESS } from "../../shared/node_link.ts";
import { keptName, type RepoAccess } from "../../shared/repo_access.ts";
import type { Hub } from "../api/hub.ts";
import { executors } from "../executor/index.ts";
import { APP_MARGIN_MS, CAP_ORDER_ENV, LINK_RENEW_MS, sealedTo } from "../github_app/sessions.ts";
import { NodeCommandError } from "../link/commands.ts";
import { every } from "../sweep/index.ts";
import { offlineBench } from "../train/bench.ts";
import * as seams from "../train/seams.ts";
import { endedLine, type HostToken, marginMs, NodeTooOld, scrubbed, Shared, tokenPending, type TokenSource } from "./rules.ts";

export { type HostToken, marginMs, NodeTooOld, type TokenAsk, type TokenSource, UPDATE_NODE } from "./rules.ts";

/** How often every order's token is checked: often enough that a 15-minute token never ends between two checks. */
export const RENEW_EVERY_MS = 60_000;
/** What the hub keeps under an order's variables for its token, in place of a request id (vault/migrate.ts). */
export const REQUEST_ID = "git-host";

export class HostTokens {
  /** Where tokens come from. Unset: the workspace is connected to neither host, and nothing is handed. */
  source: TokenSource | undefined;
  readonly shared = new Shared();
  /** What was last logged per checkout, order and trouble (`warnOnce`). */
  readonly warned = new Map<string, string>();
}

export const hostTokens = (hub: Hub): HostTokens => hub.area("host_tokens", () => new HostTokens());

/** An order's delivered token, as `host_order_tokens` keeps it, or, a read one, `host_order_read_tokens`. */
export type Kept = {
  /** The order's project. */
  r: ProjectRef;
  order: WorkstreamId;
  checkout: ProjectRef;
  /** What it may do: a writer's, or one for the order's agents that only read or review. */
  access: RepoAccess;
  repoId?: RepoId;
  host: TokenHost;
  expiresMs: number;
  marginMs: number;
  /** The agents hold none that works: none came yet, or theirs ended unrenewed. */
  blocked: boolean;
};

type At = Pick<Kept, "checkout" | "order" | "access">;
/** One token's place: its checkout, order and access. */
const placeOf = (at: At) => `${seams.refKey(at.checkout)}\u0000${at.order}\u0000${at.access}`;
/** Under `warned`: the order's lead was told its tokens at a checkout ended, so its two tokens say it once. */
const toldKey = (at: At) => `${seams.refKey(at.checkout)}\u0000${at.order}\u0000told`;

/** Logs that `what` failed for the order's token at `at`, once per change of why; undefined: a try that worked. */
function warnOnce(hub: Hub, at: At, what: string, e: string | undefined): void {
  const warned = hostTokens(hub).warned;
  const key = `${placeOf(at)}\u0000${what}`;
  if (e === undefined) {
    warned.delete(key);
  } else if (warned.get(key) !== e) {
    console.warn(`git hosts: ${what}: ${scrubbed(e)} (order ${at.order})`);
    warned.set(key, e);
  }
}

/** The table an access's records are rows of. */
const TABLES: Record<RepoAccess, string> = { write: "host_order_tokens", read: "host_order_read_tokens" };

function keep(hub: Hub, k: Kept): void {
  hub.db.conn
    .query(
      `INSERT INTO ${TABLES[k.access]} (machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id,
         repo_id, host, expires_ms, margin_ms, blocked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workstream_id, checkout_machine_id, checkout_project_id) DO UPDATE SET
         repo_id = excluded.repo_id, host = excluded.host, expires_ms = excluded.expires_ms,
         margin_ms = excluded.margin_ms, blocked = excluded.blocked`,
    )
    .run(k.r.machineId, k.r.projectId, k.order, k.checkout.machineId, k.checkout.projectId, k.repoId ?? null, k.host, k.expiresMs, k.marginMs, k.blocked ? 1 : 0);
}

function forget(hub: Hub, at: At): void {
  const prefix = `${placeOf(at)}\u0000`;
  const warned = hostTokens(hub).warned;
  for (const key of [...warned.keys()]) if (key.startsWith(prefix)) warned.delete(key);
  warned.delete(toldKey(at));
  try {
    hub.db.conn
      .query(`DELETE FROM ${TABLES[at.access]} WHERE workstream_id = ? AND checkout_machine_id = ? AND checkout_project_id = ?`)
      .run(at.order, at.checkout.machineId, at.checkout.projectId);
  } catch (error) {
    console.warn(`git hosts: the order's token not forgotten: ${error} (order ${at.order})`);
  }
}

type KeptRow = {
  machine_id: string;
  project_id: string;
  workstream_id: string;
  checkout_machine_id: string;
  checkout_project_id: string;
  access: string;
  repo_id: string | null;
  host: string;
  expires_ms: number;
  margin_ms: number;
  blocked: number;
};

const COLUMNS = "machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id, host, expires_ms, margin_ms, blocked";
/** The records of both tables that are `where` (its values given once per table), each order's writer's before its read one. */
const both = (where: string) =>
  `SELECT ${COLUMNS}, 'write' AS access FROM ${TABLES.write} ${where}
   UNION ALL SELECT ${COLUMNS}, 'read' AS access FROM ${TABLES.read} ${where}
   ORDER BY workstream_id, checkout_machine_id, checkout_project_id, access DESC`;

function rowToKept(row: KeptRow): Kept {
  const k: Kept = {
    r: { machineId: row.machine_id, projectId: row.project_id },
    order: row.workstream_id,
    checkout: { machineId: row.checkout_machine_id, projectId: row.checkout_project_id },
    access: row.access === "read" ? "read" : "write",
    host: row.host as TokenHost,
    expiresMs: row.expires_ms,
    marginMs: row.margin_ms,
    blocked: row.blocked !== 0,
  };
  if (row.repo_id !== null) k.repoId = row.repo_id;
  return k;
}

/** Every order's delivered token (or only those on `machine` when specified). */
export function kept(hub: Hub, machine?: MachineId): Kept[] {
  const rows =
    machine === undefined
      ? hub.db.conn.query<KeptRow, []>(both("")).all()
      : hub.db.conn.query<KeptRow, [string, string]>(both("WHERE checkout_machine_id = ?")).all(machine, machine);
  return rows.map(rowToKept);
}

function keptAt(hub: Hub, at: At): Kept | undefined {
  const row = hub.db.conn
    .query<Omit<KeptRow, "access">, [string, string, string]>(`SELECT ${COLUMNS} FROM ${TABLES[at.access]} WHERE workstream_id = ? AND checkout_machine_id = ? AND checkout_project_id = ?`)
    .get(at.order, at.checkout.machineId, at.checkout.projectId);
  return row ? rowToKept({ ...row, access: at.access }) : undefined;
}

/** The bot's repos by fleetd's names; none when they can't be read. */
function reposOf(hub: Hub, r: ProjectRef): { repo: string; repoId: RepoId; checkout: ProjectRef }[] {
  try {
    return seams.reposOf(hub.db.conn, r).flatMap((x) => {
      const repo = x.repoKey === undefined ? undefined : repoOfKey(x.repoKey);
      return repo === undefined ? [] : [{ repo, repoId: x.repoId, checkout: x.checkout }];
    });
  } catch {
    return [];
  }
}

/** The task's repo when it is on GitCafe or Origin, that host, and the checkout its sessions run in. */
export function repoAt(hub: Hub, r: ProjectRef, repoId?: RepoId): { host: TokenHost; repo: string; checkout: ProjectRef } | undefined {
  let rows;
  try {
    rows = seams.reposOf(hub.db.conn, r);
  } catch {
    return undefined;
  }
  const row = repoId !== undefined ? rows.find((x) => x.repoId === repoId) : (rows.find((x) => seams.sameRef(x.checkout, r)) ?? rows[0]);
  const repo = row?.repoKey === undefined ? undefined : repoOfKey(row.repoKey);
  const host = repo === undefined ? undefined : tokenHostOf(repo);
  return row && repo && host ? { host, repo, checkout: row.checkout } : undefined;
}

/**
 * The bot's repos of `repo`'s account on its host, `repo` first: all a token handed for `repo` reaches, never another
 * repo the installation can, nor one of another account (an installation is one account's) or host.
 */
export function botRepos(hub: Hub, r: ProjectRef, repo: string): string[] {
  const host = tokenHostOf(repo);
  const owner = ownerOf(repo).toLowerCase();
  const same = reposOf(hub, r)
    .map((x) => x.repo)
    .filter((k) => tokenHostOf(k) === host && ownerOf(k).toLowerCase() === owner && k.toLowerCase() !== repo.toLowerCase());
  return [repo, ...new Set(same)];
}

const marginOf = (host: TokenHost) => marginMs(host, APP_MARGIN_MS);

/**
 * The shared token of `host` reaching `repos` alone, with the scopes agents of that access get; undefined: not
 * connected there.
 */
async function tokenFor(hub: Hub, host: TokenHost, repos: string[], access: RepoAccess = "write"): Promise<HostToken | undefined> {
  const t = hostTokens(hub);
  if (!t.source) return undefined;
  const scopes = access === "read" ? LOGINS[host].read : LOGINS[host].scopes;
  return t.shared.get(t.source, { host, repos, scopes }, () => hub.clock.now(), marginOf(host));
}

/**
 * Throws unless machine `m` can take a token of `host` now: a node that doesn't list `git_hosts` is refused
 * (`NodeTooOld`), one offline waits. Asked before any token is made for the machine.
 */
function ready(hub: Hub, m: MachineId, host: TokenHost, access: RepoAccess = "write"): void {
  if (!seams.machine(hub.db.conn, m)) {
    throw new Error(`${m} isn't one of the workspace's machines now (removed, or enrolled again under another id): the token waits until it's back`);
  }
  if (seams.nodeLacks(hub, m, CAP_GIT_HOSTS) || seams.nodeLacks(hub, m, CAP_ORDER_ENV)) throw new NodeTooOld(m, host);
  if (access === "read" && seams.nodeLacks(hub, m, CAP_REPO_ACCESS)) throw new NodeTooOld(m, host);
  if (!seams.nodeCan(hub, m, CAP_GIT_HOSTS)) throw new NodeCommandError(m, "offline", `${m} is offline: it gets the token soon after it reconnects`);
}

/**
 * Seals `token` to the checkout machine's box key and has its node keep it there: as the order's `FLEETD_GIT_TOKEN`,
 * or, a read one, under the name its sessions that only read or review take theirs from.
 */
async function put(hub: Hub, at: At, host: TokenHost, token: string): Promise<void> {
  const { checkout: r, order } = at;
  const envName = keptName(GIT_TOKEN_ENV, at.access);
  const m = r.machineId;
  const name = HOSTS[host].name;
  ready(hub, m, host, at.access);
  let result: Record<string, unknown>;
  try {
    result = (await seams.link(hub).commands.deliverSecret(m, {
      sink: `order:${m}:${order}`,
      sealed: sealedTo(hub, m, token),
      secretKey: "git.token",
      envName,
      projectId: r.projectId,
    })) as unknown as Record<string, unknown>;
  } catch (error) {
    if (error instanceof NodeCommandError) {
      if (error.reason === "offline") throw error;
      if (error.reason === "lost" && !seams.link(hub).commands.linked(m)) throw new NodeCommandError(m, "offline", scrubbed(error.message));
    }
    throw new Error(`fleetd on ${m} didn't take the ${name} token: ${scrubbed((error as Error).message)}`);
  }
  const fingerprint = result.fingerprint;
  if (typeof fingerprint !== "string") {
    const e = result.error as { message?: string } | string | undefined;
    const words = e === undefined ? "" : typeof e === "string" ? e : (e.message ?? JSON.stringify(e));
    throw new Error(`fleetd on ${m} didn't keep the ${name} token: ${scrubbed(words)}`);
  }
  // Recorded as the order's other variables are, so it goes when the order closes.
  seams.orderEnv.save(hub.db.conn, r, order, {
    name: envName,
    fingerprint,
    bytes: Buffer.byteLength(token),
    requestId: REQUEST_ID,
    updatedAt: seams.isoMs(hub.clock.now()),
  });
}

/**
 * Hands the sessions of the order's task in that repo their token, when the repo is on GitCafe or Origin and the
 * workspace is connected to its account. Where it isn't, a token handed there before is withdrawn. Throws why it
 * couldn't; with `wait`, a host that gives none now is waited for instead (false: the agents hold none yet).
 */
async function hand(
  hub: Hub,
  r: ProjectRef,
  order: WorkstreamId,
  repoId: RepoId | undefined,
  on: ProjectRef | undefined,
  wait: boolean,
  access: RepoAccess,
): Promise<boolean> {
  if (offlineBench(hub)) return true;
  const at = repoAt(hub, r, repoId);
  if (!at) return true;
  const checkout = on && on.machineId !== at.checkout.machineId ? on : at.checkout;
  if (!hostTokens(hub).source) {
    await withdrawAt(hub, { checkout, order, access });
    return true;
  }
  const name = HOSTS[at.host].name;
  const pending: Kept = { r, order, checkout, access, host: at.host, expiresMs: hub.clock.now(), marginMs: marginOf(at.host), blocked: true };
  if (repoId !== undefined) pending.repoId = repoId;
  ready(hub, checkout.machineId, at.host, access);
  let token: HostToken | undefined;
  try {
    token = await tokenFor(hub, at.host, botRepos(hub, r, at.repo), access);
  } catch (error) {
    const e = `${name} gave the workspace no token for ${pathOf(at.repo)}: ${(error as Error).message}`;
    if (!wait) throw new Error(e);
    const k = keptAt(hub, pending);
    // The order's agents there hold one that still works: this one reads it too.
    if (k && !k.blocked && k.expiresMs > hub.clock.now()) return true;
    if (!k?.blocked) {
      console.warn(`git hosts: no token for the order's launch yet, the next check hands it: ${e} (order ${order})`);
      keep(hub, pending);
    }
    return false;
  }
  if (!token) {
    await withdrawAt(hub, pending);
    return true;
  }
  await put(hub, pending, at.host, token.token);
  keep(hub, { ...pending, expiresMs: token.expiresMs, blocked: false });
  hostTokens(hub).warned.delete(toldKey(pending));
  return true;
}

/** Hands the order's token for a task launched or renewed in the checkout `on`; throws why it couldn't. */
export async function deliverOn(
  hub: Hub,
  r: ProjectRef,
  order: WorkstreamId,
  repoId: RepoId | undefined,
  on: ProjectRef | undefined,
  access: RepoAccess = "write",
): Promise<void> {
  await hand(hub, r, order, repoId, on, false, access);
}

/**
 * `deliverOn` at a task's launch: a host giving no token now doesn't stop it; what the task is told then (rules.ts
 * `tokenPending`), after its prompt. A node too old or offline still throws.
 */
export async function deliverAtLaunch(
  hub: Hub,
  r: ProjectRef,
  order: WorkstreamId,
  repoId: RepoId | undefined,
  on: ProjectRef,
  access: RepoAccess = "write",
): Promise<string | undefined> {
  if (await hand(hub, r, order, repoId, on, true, access)) return undefined;
  const at = repoAt(hub, r, repoId);
  return at && tokenPending(at.host);
}

/**
 * Has the checkout's node forget the order's token of that access, if it holds one, and forgets it here once it has. A
 * node offline keeps the record, and the next check tries again. Whether nothing is left there.
 */
async function withdrawAt(hub: Hub, at: At): Promise<boolean> {
  const { checkout, order } = at;
  const envName = keptName(GIT_TOKEN_ENV, at.access);
  let held;
  try {
    held = seams.orderEnv.list(hub.db.conn, checkout, order).find((v) => v.name === envName);
  } catch {
    held = undefined;
  }
  if (!held) {
    forget(hub, at);
    return true;
  }
  const WITHDRAWN = "the order's token not withdrawn yet";
  try {
    const reply = (await seams.link(hub).request(checkout.machineId, {
      t: "session_call",
      call: { op: "order_env_drop", projectId: checkout.projectId, orderId: order, name: envName, fingerprint: held.fingerprint },
    } as never)) as unknown as Record<string, unknown>;
    const error = reply.error as { message?: string } | string | undefined;
    if (error !== undefined && error !== null) throw new Error(typeof error === "string" ? error : (error.message ?? JSON.stringify(error)));
  } catch (error) {
    warnOnce(hub, at, WITHDRAWN, (error as Error).message);
    return false;
  }
  warnOnce(hub, at, WITHDRAWN, undefined);
  try {
    seams.orderEnv.forgetOne(hub.db.conn, checkout, order, envName);
  } catch (error) {
    console.warn(`git hosts: the withdrawn token's row stays: ${error} (order ${order})`);
  }
  forget(hub, at);
  return true;
}

function isOpen(hub: Hub, order: WorkstreamId): boolean {
  try {
    return seams.workstream(hub.db.conn, order)?.state === "open";
  } catch {
    return false;
  }
}

/**
 * Checks each open order's token: withdrawn where the workspace is no longer connected or the repo left the host,
 * handed again with less than its margin left, and its lead told once when it ended unrenewed. Forgets closed orders'.
 */
export async function renew(hub: Hub, machine?: MachineId): Promise<void> {
  if (offlineBench(hub)) return;
  for (const listed of kept(hub, machine)) {
    const k = keptAt(hub, listed);
    if (!k) continue;
    if (!isOpen(hub, k.order)) {
      forget(hub, k);
      continue;
    }
    if (!repoAt(hub, k.r, k.repoId)) {
      await withdrawAt(hub, k);
      continue;
    }
    const now = hub.clock.now();
    if (!k.blocked && k.expiresMs - now >= k.marginMs) continue;
    const RENEWED = "the order's token not renewed";
    try {
      await deliverOn(hub, k.r, k.order, k.repoId, k.checkout, k.access);
      warnOnce(hub, k, RENEWED, undefined);
    } catch (error) {
      const e = (error as Error).message;
      warnOnce(hub, k, RENEWED, e);
      if (k.expiresMs > now || k.blocked) continue;
      // Ended unrenewed: the lead hears it once. The ended token stays with the agents, so git is refused by the host.
      try {
        keep(hub, { ...k, blocked: true });
      } catch (kept) {
        console.warn(`git hosts: the ended token's record not kept: ${kept} (order ${k.order})`);
      }
      // The order's other token at this checkout, ended too, said it already.
      const warned = hostTokens(hub).warned;
      if (warned.has(toldKey(k))) continue;
      warned.set(toldKey(k), e);
      seams.leadWakes(hub).trigger(k.r, { kind: "line", line: "request", text: endedLine(k.order, k.host, e) });
    }
  }
}

/** A node linked: `renew` for the checkouts on it, at most LINK_RENEW_MS, before the hub reads or wakes its sessions. */
export async function renewOnLink(hub: Hub, machine: MachineId): Promise<void> {
  if (kept(hub, machine).length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, LINK_RENEW_MS);
  });
  const renewed = renew(hub, machine).catch((error) => console.warn(`git hosts: the orders' tokens on ${machine} not renewed at its link: ${scrubbed(String(error))}`));
  try {
    await Promise.race([renewed, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cuts access: every token handed out (of `host` alone, when named) is taken out of each machine's order script
 * again, and none in hand is reused. For a disconnect: its caller first has the source answer undefined for what it
 * disconnects, so nothing is handed again. Returns the checkouts that still hold one (their node is offline, and its
 * token ends within 15 minutes by itself); the next checks take those out as their nodes come back.
 */
export async function cut(hub: Hub, host?: TokenHost): Promise<Kept[]> {
  hostTokens(hub).shared.clear(host);
  const left: Kept[] = [];
  for (const k of kept(hub)) {
    if (host !== undefined && k.host !== host) continue;
    if (await withdrawAt(hub, k)) continue;
    // Due at the next check, whatever life its token had left.
    keep(hub, { ...k, expiresMs: hub.clock.now(), blocked: true });
    left.push(k);
  }
  return left;
}

/**
 * The bot's token for one of its repos on GitCafe or Origin, sealed to machine `m`'s box key: what the node's own git
 * there (a fetch, the merge train's push) reads through `withGithubTokens`, limited as an order's is. Undefined for a
 * GitHub repo, a repo that isn't the bot's, and while the workspace isn't connected; a node too old is refused.
 */
export async function sealedFor(hub: Hub, m: MachineId, r: ProjectRef, repo: string): Promise<string | undefined> {
  const host = tokenHostOf(repo);
  if (!host || !hostTokens(hub).source) return undefined;
  if (!reposOf(hub, r).some((x) => x.repo.toLowerCase() === repo.toLowerCase())) return undefined;
  ready(hub, m, host);
  const token = await tokenFor(hub, host, botRepos(hub, r, repo));
  return token && sealedTo(hub, m, token.token);
}

/**
 * The token a clone of `url` on machine `m` reads with, reaching that repo alone and only to read it, sealed to the
 * machine. Undefined for any address but these hosts' own, and while the workspace isn't connected; a node too old is
 * refused.
 */
export async function cloneToken(hub: Hub, m: MachineId, url: string): Promise<string | undefined> {
  const at = tokenRemote(url);
  if (!at || !hostTokens(hub).source) return undefined;
  ready(hub, m, at.host);
  const token = await tokenFor(hub, at.host, [at.repo], "read");
  return token && sealedTo(hub, m, token.token);
}

/** Checks the orders' tokens every minute, and a machine's at each link of its node after what was settled before. */
export function start(hub: Hub): void {
  every(hub, RENEW_EVERY_MS, () => renew(hub));
  const before = executors(hub).sinks.beforeSubscribe;
  executors(hub).sinks.beforeSubscribe = async (machine) => {
    await before?.(machine);
    await renewOnLink(hub, machine);
  };
}
