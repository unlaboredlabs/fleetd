// An order's agents on GitHub (D187). On a repository the hub's App
// reaches, an order's sessions get `GH_TOKEN`: its starter's own token (people.ts), so the PRs its agents open are that
// person's, or, for work nobody started, the App's own installation token; either one limited to the bot's own
// repositories (`botRepos`), so no other repository the App or the person reaches is open to them. It travels as one of the order's variables
// (an `order:` sink) at each repo's checkout: sealed to the checkout machine's box key, masked in what the agents
// report, read again at each command, and dropped with the order's other variables when it closes. The hub delivers it
// at each task launch (`deliver`) and checks every order's on each sweep (`renew`), from what it keeps in
// `github_order_tokens`, so running agents keep getting fresh tokens across a hub restart. A refresh of a person's token
// ends the one before at GitHub, so whichever of those made it hands the new one to every open order of theirs before
// it goes on (`spread`).
//
// What a token may do follows its agent's kind of work (shared/repo_access.ts). A writer's is the order's `GH_TOKEN`.
// An agent that only reads or reviews gets one of its own that can only read, kept on its node under another name, and
// its sessions read it as `GH_TOKEN` in place of the writer's. Each is kept, renewed and taken back by itself. A node
// from before read tokens (no `repo_access`) holds one token an order, as before.
//
// Never anyone else's account (D187). A writer whose order's starter hasn't connected GitHub is refused at spawn
// (`refusal`) and at launch. When a person's token is taken back (they disconnect, GitHub lapses it, or they leave
// the hub), their orders' agents get `BLOCKED_TOKEN` in its place, so `gh` fails there rather than run on the
// machine's own login, and the order's lead is told. A token that ends before the hub could renew it is replaced with
// `UNRENEWED_TOKEN` until a sweep renews it. Only where the App doesn't reach do agents use the machine's own login.
// A node that links (after its restart, or the hub's) gets the tokens that ended or came near their end while it or
// the hub was away before the hub reads its sessions or sends its agents anything (`renewOnLink`).
import { githubRepoOfKey, ownerOf } from "../../shared/git_host.ts";
import type { MachineId, PersonId, ProjectRef, RepoId, TaskKind, WorkstreamId } from "../../shared/contracts.ts";
import { CAP_REPO_ACCESS } from "../../shared/node_link.ts";
import { keptName, type RepoAccess } from "../../shared/repo_access.ts";
import { seal } from "../../shared/sealed_box.ts";
import type { Hub } from "../api/hub.ts";
import { marginMs } from "../host_tokens/rules.ts";
import { offlineBench } from "../train/bench.ts";
import { executors } from "../executor/index.ts";
import { NodeCommandError } from "../link/commands.ts";
import * as seams from "../train/seams.ts";
import { leadCalls } from "../lead_calls/index.ts";
import { TaskRecords } from "../tasks/records.ts";
import { ToolError } from "../../shared/errors.ts";
import { GITHUB_CONNECT_REFUSAL, GITHUB_TOKEN_ENV, githubApps } from "./index.ts";
import { account, disconnect, scopedUserToken, SESSION_MARGIN_MS, userToken } from "./people.ts";
import { type Block, BLOCKED_TOKEN, blockedLine, CAP_ORDER_ENV, TOKEN_PENDING, UNRENEWED_TOKEN } from "./session_rules.ts";

export { type Block, BLOCKED_TOKEN, blockedLine, CAP_ORDER_ENV, TOKEN_PENDING, UNRENEWED_TOKEN } from "./session_rules.ts";

/** An App token handed to sessions has at least this long left; it is delivered again once it has less. Never more
 * than half a token's life on its host (host_tokens/rules.ts `marginMs`): GitHub's last an hour, so 30 minutes it is. */
export const APP_MARGIN_MS = marginMs("github", 30 * 60_000);
/** The longest a node's link waits for its orders' tokens before the hub reads its sessions and sends to them. */
export const LINK_RENEW_MS = 30_000;
/** What the hub keeps under an order's variables for its token, in place of a request id. */
const REQUEST_ID = "github";
/** Whose GitHub an order's agents use: the person who started it, or the App's own. */
export type GithubAs = { kind: "person"; person: PersonId } | { kind: "app" };

/** An order's delivered token, as `github_order_tokens` keeps it, or, a read one, `github_order_read_tokens`. */
export type Kept = {
  /** The order's project. */
  r: ProjectRef;
  order: WorkstreamId;
  checkout: ProjectRef;
  /** What it may do: a writer's, or one for the order's agents that only read or review. */
  access: RepoAccess;
  repoId?: RepoId;
  person?: PersonId;
  expiresMs: number;
  marginMs: number;
  /** The agents hold a placeholder: `BLOCKED_TOKEN` or `UNRENEWED_TOKEN`. */
  blocked: boolean;
};

type At = Pick<Kept, "checkout" | "order" | "access">;
/** One token's place: its checkout, order and access. */
const placeOf = (at: At) => `${seams.refKey(at.checkout)}\u0000${at.order}\u0000${at.access}`;
/** Under `warned`: the line the order's lead last got about its tokens at a checkout, so its two tokens say it once. */
const toldKey = (at: At) => `${seams.refKey(at.checkout)}\u0000${at.order}\u0000told`;

/** Logs that `what` failed for the order's token at `at`, once per change of why; undefined: a try that worked. */
function warnOnce(hub: Hub, at: At, what: string, e: string | undefined): void {
  const { order } = at;
  const warned = githubApps(hub).warned;
  const key = `${placeOf(at)}\u0000${what}`;
  if (e === undefined) {
    warned.delete(key);
  } else if (warned.get(key) !== e) {
    console.warn(`github: ${what}: ${e} (order ${order})`);
    warned.set(key, e);
  }
}

/** The table an access's records are rows of. */
const TABLES: Record<RepoAccess, string> = { write: "github_order_tokens", read: "github_order_read_tokens" };

export function keep(hub: Hub, k: Kept): void {
  hub.db.conn
    .query(
      `INSERT INTO ${TABLES[k.access]} (machine_id, project_id, workstream_id, checkout_machine_id,
         checkout_project_id, repo_id, person_id, expires_ms, margin_ms, blocked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workstream_id, checkout_machine_id, checkout_project_id) DO UPDATE SET
         repo_id = excluded.repo_id, person_id = excluded.person_id, expires_ms = excluded.expires_ms,
         margin_ms = excluded.margin_ms, blocked = excluded.blocked`,
    )
    .run(
      k.r.machineId,
      k.r.projectId,
      k.order,
      k.checkout.machineId,
      k.checkout.projectId,
      k.repoId ?? null,
      k.person ?? null,
      k.expiresMs,
      k.marginMs,
      k.blocked ? 1 : 0,
    );
}

function forget(hub: Hub, at: At): void {
  const { checkout, order } = at;
  const baseKey = placeOf(at);
  const prefix = `${baseKey}\u0000`;
  const warned = githubApps(hub).warned;
  for (const key of [...warned.keys()]) if (key.startsWith(prefix)) warned.delete(key);
  warned.delete(toldKey(at));
  asked.get(hub)?.delete(baseKey);
  try {
    hub.db.conn
      .query(`DELETE FROM ${TABLES[at.access]} WHERE workstream_id = ? AND checkout_machine_id = ? AND checkout_project_id = ?`)
      .run(order, checkout.machineId, checkout.projectId);
  } catch (error) {
    console.warn(`github: the order's token not forgotten: ${error} (order ${order})`);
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
  person_id: string | null;
  expires_ms: number;
  margin_ms: number;
  blocked: number;
};

const COLUMNS = "machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id, person_id, expires_ms, margin_ms, blocked";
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
    expiresMs: row.expires_ms,
    marginMs: row.margin_ms,
    blocked: row.blocked !== 0,
  };
  if (row.repo_id !== null) k.repoId = row.repo_id;
  if (row.person_id !== null) k.person = row.person_id;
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

/** The task's repository on GitHub (`owner/name`), and the checkout its sessions run in. */
export function repoAt(hub: Hub, r: ProjectRef, repoId?: RepoId): { repo: string; checkout: ProjectRef } | undefined {
  let repos;
  try {
    repos = seams.reposOf(hub.db.conn, r);
  } catch {
    return undefined;
  }
  const repo =
    repoId !== undefined ? repos.find((x) => x.repoId === repoId) : (repos.find((x) => seams.sameRef(x.checkout, r)) ?? repos[0]);
  const github = githubRepoOfKey(repo?.repoKey);
  return repo && github ? { repo: github, checkout: repo.checkout } : undefined;
}

export const repoOf = (hub: Hub, r: ProjectRef, repoId?: RepoId) => repoAt(hub, r, repoId)?.repo;

/**
 * The bot's repositories on GitHub (`owner/name`) of `repo`'s owner, `repo` first: all a token handed to its agents for
 * `repo` reaches, never another repository the App or the person can.
 */
export function botRepos(hub: Hub, r: ProjectRef, repo: string): string[] {
  const owner = ownerOf(repo).toLowerCase();
  let keys: string[] = [];
  try {
    keys = seams.reposOf(hub.db.conn, r).flatMap((x) => githubRepoOfKey(x.repoKey) ?? []);
  } catch {}
  const same = keys.filter((k) => ownerOf(k).toLowerCase() === owner && k.toLowerCase() !== repo.toLowerCase());
  return [repo, ...new Set(same)];
}

/**
 * Whose work a task of `order` is (claude_accounts `whose_for_task`): the person who started the order (while on the
 * hub), else nobody's: the hub's.
 */
function whoseForTask(hub: Hub, order?: WorkstreamId): PersonId | undefined {
  const active = seams.people.active(hub.db.conn);
  const started = order === undefined ? undefined : seams.workstream(hub.db.conn, order)?.startedBy;
  return started && active.some((p) => p.personId === started.personId) ? started.personId : undefined;
}

/** Whose GitHub the order's agents use on `repo`; undefined when the App doesn't reach it. */
export function githubAs(hub: Hub, r: ProjectRef, order: WorkstreamId | undefined, repo: string): GithubAs | undefined {
  if (!githubApps(hub).reaches(repo)) return undefined;
  try {
    const person = whoseForTask(hub, order);
    return person === undefined ? { kind: "app" } : { kind: "person", person };
  } catch {
    return undefined;
  }
}

const nameOf = (hub: Hub, person: PersonId | undefined) =>
  (person === undefined ? undefined : seams.people.get(hub.db.conn, person)?.name) ?? "The person who started it";

/**
 * Why a task of `kind` can't be spawned for the order: a writer, on a repository the App reaches, for a person who
 * hasn't connected GitHub (or whose connection lapsed). The message, and its fix.
 */
export function refusal(
  hub: Hub,
  r: ProjectRef,
  order: WorkstreamId,
  kind: TaskKind,
  repoId?: RepoId,
): { message: string; fix: string } | undefined {
  if (kind !== "write") return undefined;
  const repo = repoOf(hub, r, repoId);
  if (repo === undefined) return undefined;
  const as = githubAs(hub, r, order, repo);
  if (as?.kind !== "person") return undefined;
  const name = nameOf(hub, as.person);
  let a;
  try {
    a = account(githubApps(hub), as.person);
  } catch {
    a = undefined;
  }
  if (a && a.lapsed !== true) return undefined;
  if (a) {
    return {
      message: `GitHub no longer takes ${name}'s connection (${a.login}): connect GitHub again to open this order's PRs.`,
      fix: `Ask ${name} to press Connect again in Settings › Account › GitHub in their fleetd app; then spawn the writer again.`,
    };
  }
  return {
    message: `${GITHUB_CONNECT_REFUSAL} ${name} started it and hasn't connected their GitHub, and its PRs open as them.`,
    fix: `Ask ${name} to connect GitHub in Settings › Account › GitHub in their fleetd app (one sign-in); then spawn the writer again.`,
  };
}

/**
 * Hands the sessions of the order's task in that repo their GitHub token, when the App reaches it. Where it doesn't,
 * a token handed there before is withdrawn. Throws why it couldn't, for a launch to refuse rather than run as the
 * machine's login.
 */
export async function deliver(hub: Hub, r: ProjectRef, order: WorkstreamId, repoId: RepoId | undefined, writer: boolean, access: RepoAccess = "write"): Promise<void> {
  await deliverOn(hub, r, order, repoId, writer, undefined, access);
}

/**
 * The access of the token a task of `kind` launched on `machine` gets: a writer's, or a read one for a task that only
 * reads or reviews. A node from before read tokens holds one an order, which that task reads as before; a node that is
 * offline now isn't taken for one.
 */
export const accessFor = (hub: Hub, machine: MachineId, kind: TaskKind): RepoAccess =>
  kind !== "write" && !seams.nodeLacks(hub, machine, CAP_REPO_ACCESS) ? "read" : "write";

/** `deliver`, for a task launched in the checkout `on`. */
export async function deliverOn(
  hub: Hub,
  r: ProjectRef,
  order: WorkstreamId,
  repoId: RepoId | undefined,
  writer: boolean,
  on: ProjectRef | undefined,
  access: RepoAccess = "write",
): Promise<void> {
  await hand(hub, r, order, repoId, writer, on, false, access);
}

/** `deliverOn` at a task's launch: GitHub giving no token now doesn't stop it; `TOKEN_PENDING` is what it is told. */
export async function deliverAtLaunch(
  hub: Hub,
  r: ProjectRef,
  order: WorkstreamId,
  repoId: RepoId | undefined,
  writer: boolean,
  on: ProjectRef,
  access: RepoAccess = "write",
): Promise<string | undefined> {
  return (await hand(hub, r, order, repoId, writer, on, true, access)) ? undefined : TOKEN_PENDING;
}

async function hand(
  hub: Hub,
  r: ProjectRef,
  order: WorkstreamId,
  repoId: RepoId | undefined,
  writer: boolean,
  on: ProjectRef | undefined,
  wait: boolean,
  access: RepoAccess,
): Promise<boolean> {
  if (offlineBench(hub)) return true;
  const at = repoAt(hub, r, repoId);
  if (!at) return true;
  const checkout = on && on.machineId !== at.checkout.machineId ? on : at.checkout;
  const github = githubAs(hub, r, order, at.repo);
  if (!github) {
    await withdrawAt(hub, { checkout, order, access });
    return true;
  }
  const person = github.kind === "person" ? github.person : undefined;
  const marginMs = github.kind === "person" ? SESSION_MARGIN_MS : APP_MARGIN_MS;
  const pending: Kept = { r, order, checkout, access, expiresMs: hub.clock.now(), marginMs, blocked: true };
  if (repoId !== undefined) pending.repoId = repoId;
  if (person !== undefined) pending.person = person;
  const apps = githubApps(hub);
  let token: { token: string; expiresMs: number };
  /** The person's own token the one handed was narrowed from. */
  let raw: string | undefined;
  if (github.kind === "person") {
    let got: { token: string; expiresMs: number } | undefined;
    let failed: string | undefined;
    try {
      got = await personToken(hub, github.person);
    } catch (error) {
      failed = (error as Error).message;
    }
    // A lapsed connection says so as a failure; any other (GitHub unreachable) is the launch's to report.
    let lapsed = false;
    try {
      lapsed = account(apps, github.person)?.lapsed === true;
    } catch {}
    if (got) {
      raw = got.token;
      try {
        token = await scopedUserToken(apps, github.person, got, botRepos(hub, r, at.repo), access);
      } catch (error) {
        const e = (error as Error).message;
        if (wait) return waitForToken(hub, pending, e);
        throw error;
      }
    } else if (failed !== undefined && !lapsed && wait) {
      return waitForToken(hub, pending, failed);
    } else if (failed !== undefined && !lapsed) {
      throw new Error(failed);
    } else if (writer) {
      throw new Error(`${GITHUB_CONNECT_REFUSAL} Its starter connects GitHub in Settings › Account › GitHub`);
    } else {
      // A reader or reviewer opens no PR: it goes on, but never on a token of theirs taken back. The order's first one
      // that only reads, where its writer's was taken back, holds the same placeholder.
      const k = keptAt(hub, pending) ?? (access === "read" && keptAt(hub, { ...pending, access: "write" }) ? { ...pending, blocked: false } : undefined);
      if (k) await blockAt(hub, k, { kind: "disconnected" });
      return true;
    }
  } else {
    const got = await apps.installationToken(at.repo, APP_MARGIN_MS, botRepos(hub, r, at.repo), access);
    if (!got) {
      const e = `GitHub gave the workspace's App no token for ${at.repo}`;
      if (wait) return waitForToken(hub, pending, e);
      throw new Error(e);
    }
    token = got;
  }
  await put(hub, pending, token.token);
  keep(hub, { ...pending, expiresMs: token.expiresMs, blocked: false });
  apps.warned.delete(toldKey(pending));
  if (person !== undefined) {
    // A refresh while this was handed over ended this token, and handed the new one to the records it read, maybe
    // before this one was kept: this checkout gets it too.
    const now = await personToken(hub, person).catch(() => undefined);
    const narrowed = now && now.token !== raw ? await scopedUserToken(apps, person, now, botRepos(hub, r, at.repo), access).catch(() => undefined) : undefined;
    if (narrowed) {
      await put(hub, pending, narrowed.token);
      keep(hub, { ...pending, expiresMs: narrowed.expiresMs, blocked: false });
    }
  }
  return true;
}

/** The person's token (people.ts `userToken`): when it is refreshed, every open order of theirs has the new one first. */
const personToken = (hub: Hub, person: PersonId) =>
  userToken(githubApps(hub), person, (token, expiresMs) => spread(hub, person, token, expiresMs));

/** A launch GitHub gave no token for: its agents hold `UNRENEWED_TOKEN` under a blocked record the sweep renews. */
async function waitForToken(hub: Hub, pending: Kept, e: string): Promise<boolean> {
  const k = keptAt(hub, pending);
  // The order's agents there hold one that still works: this one reads it too.
  if (k && !k.blocked && k.expiresMs > hub.clock.now()) return true;
  // They already wait for one.
  if (k?.blocked) return false;
  console.warn(`github: no token for the order's launch yet, the sweep delivers it: ${e} (order ${pending.order})`);
  await put(hub, pending, UNRENEWED_TOKEN);
  keep(hub, pending);
  return false;
}

/**
 * Hands a person's refreshed token to every checkout of each of their open orders: the refresh ended the one before.
 * A checkout whose node can't take it now keeps its record as it was, within its margin of the old token's end (a
 * refresh comes only then), so the first sweep after its node links hands it over.
 */
async function spread(hub: Hub, person: PersonId, token: string, expiresMs: number): Promise<void> {
  const apps = githubApps(hub);
  const holders = kept(hub).filter((k) => k.person === person && isOpen(hub, k.order) && apps.reaches(repoAt(hub, k.r, k.repoId)?.repo ?? ""));
  let handed = 0;
  for (const k of holders) {
    let narrowed: { token: string; expiresMs: number };
    try {
      const repo = repoAt(hub, k.r, k.repoId)?.repo ?? "";
      narrowed = await scopedUserToken(apps, person, { token, expiresMs }, botRepos(hub, k.r, repo), k.access);
      await put(hub, k, narrowed.token);
    } catch (error) {
      warnOnce(hub, k, "the refreshed token not handed over yet", (error as Error).message);
      continue;
    }
    warnOnce(hub, k, "the refreshed token not handed over yet", undefined);
    handed++;
    try {
      keep(hub, { ...k, expiresMs: narrowed.expiresMs, blocked: false });
    } catch (error) {
      console.warn(`github: the refreshed token's record not kept: ${error} (order ${k.order})`);
    }
  }
  console.info(`github: ${person}'s token was refreshed and handed to ${handed} of ${holders.length} checkouts of their open orders`);
}

function isOpen(hub: Hub, order: WorkstreamId): boolean {
  try {
    return seams.workstream(hub.db.conn, order)?.state === "open";
  } catch {
    return false;
  }
}

function keptAt(hub: Hub, at: At): Kept | undefined {
  const row = hub.db.conn
    .query<Omit<KeptRow, "access">, [string, string, string]>(
      `SELECT ${COLUMNS} FROM ${TABLES[at.access]}
       WHERE workstream_id = ? AND checkout_machine_id = ? AND checkout_project_id = ?`,
    )
    .get(at.order, at.checkout.machineId, at.checkout.projectId);
  return row ? rowToKept({ ...row, access: at.access }) : undefined;
}

/**
 * Has the checkout's node forget the order's token of that access, if it holds one, and forgets it here once it has. A
 * node offline keeps the record, and the next sweep tries again.
 */
async function withdrawAt(hub: Hub, at: At): Promise<void> {
  const { checkout, order } = at;
  const name = keptName(GITHUB_TOKEN_ENV, at.access);
  let held;
  try {
    held = seams.orderEnv.list(hub.db.conn, checkout, order).find((v) => v.name === name);
  } catch {
    held = undefined;
  }
  if (!held) return forget(hub, at);
  try {
    await orderEnvDrop(hub, checkout, order, name, held.fingerprint);
    try {
      seams.orderEnv.forgetOne(hub.db.conn, checkout, order, name);
    } catch (error) {
      console.warn(`github: the withdrawn token's row stays: ${error} (order ${order})`);
    }
    forget(hub, at);
  } catch (error) {
    warnOnce(hub, at, "the order's token not withdrawn yet", (error as Error).message);
  }
}

/** The node drops one of the order's variables (`SessionCall::OrderEnvDrop`). */
async function orderEnvDrop(hub: Hub, r: ProjectRef, order: WorkstreamId, name: string, fingerprint: string): Promise<void> {
  const reply = (await seams.link(hub).request(r.machineId, {
    t: "session_call",
    call: { op: "order_env_drop", projectId: r.projectId, orderId: order, name, fingerprint },
  } as never)) as unknown as Record<string, unknown>;
  const error = reply.error as { message?: string } | string | undefined;
  if (error !== undefined && error !== null) throw new Error(typeof error === "string" ? error : (error.message ?? JSON.stringify(error)));
}

/** Takes a token back from one order's agents: they get a placeholder GitHub refuses, and the lead is told why. */
async function blockAt(hub: Hub, k: Kept, why: Block): Promise<void> {
  const TAKEN_BACK = "the order's token not taken back yet";
  if (k.blocked) return;
  try {
    await put(hub, k, why.kind === "disconnected" ? BLOCKED_TOKEN : UNRENEWED_TOKEN);
  } catch (error) {
    return warnOnce(hub, k, TAKEN_BACK, (error as Error).message);
  }
  warnOnce(hub, k, TAKEN_BACK, undefined);
  try {
    keep(hub, { ...k, blocked: true });
  } catch (error) {
    console.warn(`github: the blocked token's record not kept: ${error} (order ${k.order})`);
  }
  const name = nameOf(hub, k.person);
  const text = blockedLine(k.order, name, why);
  // The order's other token at this checkout, taken back for the same reason, said it already.
  const warned = githubApps(hub).warned;
  if (warned.get(toldKey(k)) === text) return;
  warned.set(toldKey(k), text);
  seams.leadWakes(hub).trigger(k.r, { kind: "line", line: "request", text });
}

/** Takes a person's token back from every one of their open orders' agents: they disconnected, or left the hub. */
export async function withdrawPerson(hub: Hub, person: PersonId): Promise<void> {
  for (const k of kept(hub).filter((k) => k.person === person)) await blockAt(hub, k, { kind: "disconnected" });
}

/** A person leaves the hub: their GitHub token is revoked at GitHub and forgotten, and taken back from their orders. */
export async function forgetPerson(hub: Hub, person: PersonId): Promise<void> {
  try {
    await disconnect(githubApps(hub), person);
  } catch (error) {
    console.warn(`github: a removed person's token not revoked: ${(error as Error).message}`);
  }
  await withdrawPerson(hub, person);
}

/** Takes back every token the App handed out: it was removed. */
export async function withdrawAll(hub: Hub): Promise<void> {
  for (const k of kept(hub)) await withdrawAt(hub, k);
}

/** `token` sealed to machine `m`'s box key, standard base64: only its node opens it. */
export function sealedTo(hub: Hub, m: MachineId, token: string): string {
  const key = seams.machine(hub.db.conn, m)?.boxPubKey;
  if (key === undefined) throw new Error(`fleetd on ${m} can't take secrets yet: it has no encryption key`);
  const pub = new Uint8Array(Buffer.from(key, "base64"));
  if (pub.length !== 32) throw new Error(`${m}'s box key isn't one`);
  return Buffer.from(seal(pub, new TextEncoder().encode(token))).toString("base64");
}

/**
 * Seals `token` to the checkout machine's box key and has its node keep it there: as the order's `GH_TOKEN`, or, a
 * read one, under the name its sessions that only read or review take theirs from.
 */
async function put(hub: Hub, at: At, token: string): Promise<void> {
  const { checkout: r, order } = at;
  const name = keptName(GITHUB_TOKEN_ENV, at.access);
  const m = r.machineId;
  if (!seams.machine(hub.db.conn, m)) {
    throw new Error(
      `${m} isn't one of the workspace's machines now (removed, or enrolled again under another id): the token waits until it's back`,
    );
  }
  if (seams.nodeLacks(hub, m, CAP_ORDER_ENV) || (at.access === "read" && seams.nodeLacks(hub, m, CAP_REPO_ACCESS))) {
    throw new Error(`fleetd on ${m} is too old to hand agents a GitHub token: update fleetd there`);
  }
  if (!seams.nodeCan(hub, m, CAP_ORDER_ENV)) {
    throw new NodeCommandError(m, "offline", `${m} is offline: it gets the token soon after it reconnects`);
  }
  let result: Record<string, unknown>;
  try {
    result = (await seams.link(hub).commands.deliverSecret(m, {
      sink: `order:${m}:${order}`,
      sealed: sealedTo(hub, m, token),
      secretKey: "github.token",
      envName: name,
      projectId: r.projectId,
    })) as unknown as Record<string, unknown>;
  } catch (error) {
    if (error instanceof NodeCommandError) {
      if (error.reason === "offline") throw error;
      if (error.reason === "lost" && !seams.link(hub).commands.linked(m)) throw new NodeCommandError(m, "offline", error.message);
    }
    throw new Error(`fleetd on ${m} didn't take the GitHub token: ${(error as Error).message}`);
  }
  const fingerprint = result.fingerprint;
  if (typeof fingerprint !== "string") {
    const e = result.error as { message?: string } | string | undefined;
    const words = e === undefined ? "" : typeof e === "string" ? e : (e.message ?? JSON.stringify(e));
    throw new Error(`fleetd on ${m} didn't keep the GitHub token: ${words}`);
  }
  // Recorded as the order's other variables are, so it goes when the order closes.
  seams.orderEnv.save(hub.db.conn, r, order, {
    name,
    fingerprint,
    bytes: Buffer.byteLength(token),
    requestId: REQUEST_ID,
    updatedAt: seams.isoMs(hub.clock.now()),
  });
}

/**
 * Checks each open order's token on every sweep: withdrawn where the App no longer reaches, taken back from a person
 * no longer connected, delivered again within its margin of its end, and replaced by `UNRENEWED_TOKEN` once it ends
 * unrenewed. Forgets closed orders'.
 */
export async function renew(hub: Hub, machine?: MachineId): Promise<void> {
  if (offlineBench(hub)) return;
  const now = hub.clock.now();
  const apps = githubApps(hub);
  for (const listed of kept(hub, machine)) {
    // Read again: a refresh for an order before it in this sweep may have handed it its token already.
    const k = keptAt(hub, listed);
    if (!k) continue;
    if (!isOpen(hub, k.order)) {
      forget(hub, k);
      continue;
    }
    const at = repoAt(hub, k.r, k.repoId);
    if (!at || !apps.reaches(at.repo)) {
      await withdrawAt(hub, k);
      continue;
    }
    if (k.person !== undefined) {
      // Only the person's own state decides: a store that can't be read now decides nothing.
      let connected: boolean;
      try {
        const a = account(apps, k.person);
        connected = a !== undefined && a.lapsed !== true;
      } catch (error) {
        console.warn(`github: ${k.person}'s connection not read: ${error}`);
        continue;
      }
      if (!connected) {
        await blockAt(hub, k, { kind: "disconnected" });
        continue;
      }
    }
    if (!k.blocked && k.expiresMs - now >= k.marginMs) continue;
    const RENEWED = "the order's token not renewed";
    try {
      await deliverOn(hub, k.r, k.order, k.repoId, false, k.checkout, k.access);
      warnOnce(hub, k, RENEWED, undefined);
    } catch (error) {
      const e = (error as Error).message;
      warnOnce(hub, k, RENEWED, e);
      // Ended unrenewed: the agents are told so, never left to fall back to the machine's login.
      if (k.expiresMs <= now) await blockAt(hub, k, { kind: "not_renewed", why: e });
    }
  }
}

/**
 * A node linked: `renew` for the checkouts on it, at most LINK_RENEW_MS. Its tokens ended or came within their margin
 * while it or the hub was away (a person's lasts 8 hours, and the first sweep comes 5 minutes after a start), so the
 * hub settles this before it subscribes to the node's sessions and before any send there (executor `beforeSubscribe`):
 * no agent is resumed or woken, by the hub or by its node, on a token GitHub refuses.
 */
export async function renewOnLink(hub: Hub, machine: MachineId): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`github: the orders' tokens on ${machine} not renewed within ${LINK_RENEW_MS / 1000} s of its link; its agents go on, and the sweep renews them`);
      resolve();
    }, LINK_RENEW_MS);
  });
  const renewed = renew(hub, machine).catch((error) => console.warn(`github: the orders' tokens on ${machine} not renewed at its link: ${error}`));
  try {
    await Promise.race([renewed, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The least time between two renewals one order's agents on one machine ask for (`renewNow`). */
export const ASK_GAP_MS = 20_000;
/** Per checkout and order: when its last ask went to GitHub, and that ask while it runs (its problem, or none). */
const asked = new WeakMap<Hub, Map<string, { atMs: number; running?: Promise<string | undefined> }>>();

/** What an agent's ask for its order's token now came to: `yes`, the machine holds a new one. */
export type RenewedNow = { renewed: "yes" | "no"; problem?: string };

/**
 * An agent of `order` on `machine` found its `GH_TOKEN` a placeholder GitHub refuses (its `git` or `gh`, through
 * `github_token_renew`): the order's token there is handed again now, to the machine before this answers, rather than
 * at the next sweep, five minutes on. An ask while another for the same checkout runs (the order's other agents
 * pushing at once) waits for it and answers as it did; one within `ASK_GAP_MS` of the last (an agent pushing in a loop)
 * doesn't ask GitHub again: it answers yes when the order holds a working token there.
 */
export async function renewNow(hub: Hub, order: WorkstreamId, machine: MachineId): Promise<RenewedNow> {
  if (offlineBench(hub)) return { renewed: "no", problem: "Offline Bench agents have no GitHub token" };
  const here = hub.db.conn
    .query<KeptRow, [string, string, string, string]>(both("WHERE workstream_id = ? AND checkout_machine_id = ?"))
    .all(order, machine, order, machine)
    .map(rowToKept);
  if (here.length === 0) return { renewed: "no", problem: "the workspace hands this order no GitHub token on this machine" };
  let asks = asked.get(hub);
  if (!asks) asked.set(hub, (asks = new Map()));
  const problems: string[] = [];
  let renewed = false;
  for (const k of here) {
    const key = placeOf(k);
    const last = asks.get(key);
    let problem: string | undefined;
    if (last?.running) {
      problem = await last.running;
    } else if (last !== undefined && hub.clock.now() - last.atMs < ASK_GAP_MS) {
      problem = working(hub, k) ? undefined : "it was asked for moments ago";
    } else {
      const ask = { atMs: hub.clock.now(), running: undefined as Promise<string | undefined> | undefined };
      ask.running = deliverOn(hub, k.r, k.order, k.repoId, false, k.checkout, k.access).then(
        () => {
          // Handed, or taken back (the App reaches the repository no more): only a working one is a yes.
          if (!working(hub, k)) return "GitHub no longer gives the workspace a token for this order's repository";
          warnOnce(hub, k, "the order's token not renewed", undefined);
          return undefined;
        },
        (error: unknown) => (error as Error).message,
      );
      asks.set(key, ask);
      try {
        problem = await ask.running;
      } finally {
        delete ask.running;
      }
    }
    if (problem === undefined) renewed = true;
    else problems.push(problem);
  }
  return renewed ? { renewed: "yes" } : { renewed: "no", problem: problems.join("; ") };
}

/** Whether the order's agents at `k`'s checkout hold a token GitHub takes, as its record says now. */
function working(hub: Hub, k: Kept): boolean {
  const held = keptAt(hub, k);
  return held !== undefined && !held.blocked && held.expiresMs > hub.clock.now();
}

/** Renews the orders' tokens on every sweep, and a machine's at each link of its node, and when an agent asks. */
export function run(hub: Hub): void {
  seams.sweep(hub).register({ name: "github-tokens", run: () => renew(hub) });
  leadCalls(hub).register("github_token_renew", async (caller) => {
    if (caller.agent.kind !== "task") {
      throw new ToolError("forbidden", "github_token_renew is a task's agent's call: only a task's session holds its order's GitHub token.", "Push from a task's session, or from your own shell.");
    }
    const task = TaskRecords.get(hub.db.conn, caller.agent.taskId)?.task;
    const machine = task?.threadRef?.machineId ?? caller.via;
    if (!task || machine === undefined) throw new ToolError("not_found", `No running task ${caller.agent.taskId}.`, "Push from a task's session.");
    return renewNow(hub, task.workstreamId, machine as MachineId);
  });
  executors(hub).sinks.beforeSubscribe = (machine) => renewOnLink(hub, machine);
}
