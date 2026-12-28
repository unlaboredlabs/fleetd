// An order's agents on GitCafe and Origin (the hub's hub/host_tokens/index.ts, on rows any
// instance reads). On a repo there, an order's sessions get `FLEETD_GIT_TOKEN`: a token of the team's installation on
// that host alone, limited to the bot's own repos of that account with contents write and nothing else
// (fleetd/shared/git_login), as GitHub's `GH_TOKEN` is (src/github/sessions.ts). It travels the same way: one of the
// order's variables (an `order:` sink) at each repo's checkout, sealed to the checkout machine's box key, and dropped
// with the order's other variables when it closes. Orders of the same reach share one token (./tokens.ts).
//
// What a token may do follows its agent's kind of work (fleetd/shared/repo_access), as GitHub's does: a writer's is the
// order's `FLEETD_GIT_TOKEN`; an agent that only reads or reviews gets one of its own with contents read alone, kept
// under another name (`keptName`), which its sessions read in place of the writer's. Its record is a row of
// `host_order_read_tokens`. Each is kept, renewed and taken back by itself.
//
// These tokens last 15 minutes, so the team's tick (./area.ts, every minute, one pass per team across instances)
// checks them and hands a new one with half its life left. An ended one is left where it is rather than replaced:
// git's helper for the host stays bound to it, so the host refuses it and the machine's own login is never tried in
// its place. A node that doesn't list `git_hosts` is refused before a token is made for it. What is kept is in
// `host_order_tokens` (the hub's own table): when each ends, never the token.
import { randomUUID } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { type AppHost, hostName } from "fleetd/hub/host_apps/rules";
import { endedLine, type HostToken, marginMs, NodeTooOld, scrubbed, tokenPending } from "fleetd/hub/host_tokens/rules";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { isoMs } from "fleetd/hub/store/time";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { ownerOf, pathOf, repoOfKey } from "fleetd/shared/git_host";
import { GIT_TOKEN_ENV, LOGINS, tokenHostOf } from "fleetd/shared/git_login";
import { CAP_GIT_HOSTS, CAP_ORDER_ENV, CAP_REPO_ACCESS } from "fleetd/shared/node_link";
import { keptName, type RepoAccess } from "fleetd/shared/repo_access";
import { acquireLease, addJob, keepingLease, releaseLease, type Service, type Tx } from "../area.ts";
import { PORTS, type Ports } from "../github/ports.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { machine, machineBoxKey, machineLink } from "../link/rows.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { listPeople } from "../people/store.ts";
import { repos } from "../projects/store.ts";
import { sealTo } from "../vault/team_keys.ts";
import { type Deps, KITS } from "./deps.ts";
import { bound, ensureTick, TICK_JOB } from "./rows.ts";
import { ASK_TRIES, changedSince, gitScopes, reaching, tokenFor } from "./tokens.ts";

/** GitHub's margin for the same kind of token (src/github/sessions.ts), which fleetd's `marginMs` cuts to half a token's life here. */
const APP_MARGIN_MS = 30 * 60_000;
/** What is kept under an order's variables for its token, in place of a request id (the hub's own). */
export const REQUEST_ID = "git-host";
const HAND_LEASE_SECONDS = 60;
const HAND_WAIT_MS = 250;

const portsOf = (deps: Deps): Ports => deps.ports ?? PORTS;
const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const marginOf = (host: AppHost) => marginMs(host, APP_MARGIN_MS);

/**
 * Whether the order was started by someone no longer on the team: its agents are cut off, as GitHub's are
 * (src/github/sessions.ts). With `hold`, the starter's own row is held until the transaction ends: a removal waits
 * for it, and so finds what this transaction recorded (`forgetPerson`, which runs after the removal marks the row).
 */
async function starterLeft(tx: Tx, order: string, hold = false): Promise<boolean> {
  const started = (await workstreamGet(tx, order))?.startedBy?.personId;
  if (started === undefined) return false;
  if (hold) return (await tx`select 1 from people where person_id = ${started} and removed_ms is null for share`).length === 0;
  return !(await listPeople(tx, false)).some((p) => p.personId === started);
}

/**
 * What an order's agents hold in place of a token once its starter left the team: nothing the host takes, but of the
 * host's own kind, so the machine's git still asks that host with this alone and is refused, and never falls back to
 * a login of the machine's own (fleetd's node clears the other helpers only while the variable holds one of the
 * host's; GitHub's orders get `BLOCKED_TOKEN` for the same reason, src/github/sessions.ts).
 */
export const blockedToken = (host: AppHost): string => `${LOGINS[host].prefix}blocked-by-fleetd`;

/** The lead's line, and a task's at its launch, when an order's token is taken back because its starter left the team. */
const leftLine = (order: string, host: AppHost) => `${order}: this order's ${hostName(host)} access ended because the person who started it left the team; someone on the team can start it again.`;

/** An order's delivered token, as `host_order_tokens` keeps it, or, a read one, `host_order_read_tokens`. `blocked`: the agents hold none that works. */
export type Kept = { r: ProjectRef; order: string; checkout: ProjectRef; access: RepoAccess; repoId?: string; host: AppHost; expiresMs: number; marginMs: number; blocked: boolean };

type KeptRow = {
  machine_id: string;
  project_id: string;
  workstream_id: string;
  checkout_machine_id: string;
  checkout_project_id: string;
  repo_id: string | null;
  host: string;
  expires_ms: string;
  margin_ms: string;
  blocked: string;
};

const keptOf = (row: KeptRow, access: RepoAccess): Kept => ({
  r: { machineId: row.machine_id, projectId: row.project_id },
  order: row.workstream_id,
  checkout: { machineId: row.checkout_machine_id, projectId: row.checkout_project_id },
  access,
  ...(row.repo_id !== null ? { repoId: row.repo_id } : {}),
  host: row.host as AppHost,
  expiresMs: Number(row.expires_ms),
  marginMs: Number(row.margin_ms),
  blocked: Number(row.blocked) !== 0,
});

/** One token's place: its checkout, order and access. */
type At = Pick<Kept, "checkout" | "order" | "access">;
const ACCESSES: RepoAccess[] = ["write", "read"];
/** The table an access's records are rows of. */
const tableOf = (tx: Tx, access: RepoAccess) => tx(access === "read" ? "host_order_read_tokens" : "host_order_tokens");
/** The order's other token at the same checkout: its read one beside its writer's. */
const otherOf = (at: At): At => ({ checkout: at.checkout, order: at.order, access: at.access === "read" ? "write" : "read" });

async function keep(tx: Tx, k: Kept): Promise<void> {
  await tx`insert into ${tableOf(tx, k.access)} (machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id, host, expires_ms, margin_ms, blocked)
    values (${k.r.machineId}, ${k.r.projectId}, ${k.order}, ${k.checkout.machineId}, ${k.checkout.projectId}, ${k.repoId ?? null}, ${k.host}, ${k.expiresMs}, ${k.marginMs}, ${k.blocked ? 1 : 0})
    on conflict (team_id, workstream_id, checkout_machine_id, checkout_project_id) do update set
      repo_id = excluded.repo_id, host = excluded.host, expires_ms = excluded.expires_ms, margin_ms = excluded.margin_ms, blocked = excluded.blocked`;
  // The team's minute is due while a token is out (./passes.ts).
  await ensureTick(tx, k.expiresMs);
}

async function forget(tx: Tx, { checkout, order, access }: At): Promise<void> {
  await tx`delete from ${tableOf(tx, access)} where workstream_id = ${order} and checkout_machine_id = ${checkout.machineId} and checkout_project_id = ${checkout.projectId}`;
}

/** Every order's delivered token: each order's writer's before its read one. */
export async function keptAll(tx: Tx): Promise<Kept[]> {
  const out: Kept[] = [];
  for (const access of ACCESSES) {
    const rows = await tx<KeptRow[]>`select machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id, host, expires_ms, margin_ms, blocked
      from ${tableOf(tx, access)} order by workstream_id, checkout_machine_id, checkout_project_id`;
    out.push(...rows.map((row) => keptOf(row, access)));
  }
  return out;
}

async function keptAt(tx: Tx, { checkout, order, access }: At): Promise<Kept | undefined> {
  const [row] = await tx<KeptRow[]>`select machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id, host, expires_ms, margin_ms, blocked
    from ${tableOf(tx, access)} where workstream_id = ${order} and checkout_machine_id = ${checkout.machineId} and checkout_project_id = ${checkout.projectId}`;
  return row && keptOf(row, access);
}

/**
 * The task's repo when it is on GitCafe or Origin, that host, the checkout its sessions run in, and all its token
 * reaches: the bot's repos of that account on that host, `repo` first, never another repo the installation can reach,
 * nor one of another account or host, nor more than one token may name.
 */
export type RepoAt = { host: AppHost; repo: string; checkout: ProjectRef; repos: string[] };
export async function repoAt(tx: Tx, r: ProjectRef, repoId?: string): Promise<RepoAt | undefined> {
  const all = await repos.of(tx, r);
  const row = repoId !== undefined ? all.find((x) => x.repoId === repoId) : (all.find((x) => sameRef(x.checkout, r)) ?? all[0]);
  const repo = row?.repoKey === undefined ? undefined : repoOfKey(row.repoKey);
  const host = repo === undefined ? undefined : tokenHostOf(repo);
  if (!row || !repo || !host) return undefined;
  const owner = ownerOf(repo).toLowerCase();
  const same = new Map<string, string>();
  for (const other of all) {
    const name = other.repoKey === undefined ? undefined : repoOfKey(other.repoKey);
    if (name !== undefined && tokenHostOf(name) === host && ownerOf(name).toLowerCase() === owner && name.toLowerCase() !== repo.toLowerCase()) same.set(name.toLowerCase(), name);
  }
  const rest = [...same.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([, name]) => name);
  return { host, repo, checkout: row.checkout, repos: [repo, ...rest.slice(0, KITS[host].maxRepos - 1)] };
}

/**
 * Throws unless machine `m` can take a token of `host` now: a node that doesn't list `git_hosts` is refused
 * (`NodeTooOld`), as is one that doesn't list `repo_access` asked to hold a read token; one offline waits. Asked before
 * any token is made for the machine. The key its secrets are sealed to.
 */
async function ready(service: Service, team: string, m: string, host: AppHost, access: RepoAccess): Promise<Uint8Array> {
  const { box, link } = await service.db.transaction(team, async (tx) => ({
    box: (await machine(tx, m)) ? await machineBoxKey(tx, m) : null,
    link: await machineLink(tx, m),
  }));
  if (box === null) throw new Error(`${m} isn't one of the workspace's machines now (removed, or enrolled again under another id): the token waits until it's back`);
  const can = (cap: string) => link?.capabilities.includes(cap) === true;
  if (link?.linked && !(can(CAP_GIT_HOSTS) && can(CAP_ORDER_ENV) && (access === "write" || can(CAP_REPO_ACCESS)))) throw new NodeTooOld(m, host);
  if (!link?.linked) throw new NodeCommandError(m, "offline", `${m} is offline: it gets the token soon after it reconnects`);
  if (box === undefined) throw new Error(`fleetd on ${m} takes no secrets: it publishes no box key`);
  const pub = new Uint8Array(Buffer.from(box, "base64"));
  if (pub.length !== 32) throw new Error(`${m}'s box key isn't one`);
  return pub;
}

/**
 * Seals `token` to the checkout machine's box key and has its node keep it there: as the order's `FLEETD_GIT_TOKEN`,
 * or, a read one, under the name its sessions that only read or review take theirs from.
 */
async function put(deps: Deps, service: Service, team: string, at: At, host: AppHost, token: string): Promise<void> {
  const { checkout: r, order } = at;
  const envName = keptName(GIT_TOKEN_ENV, at.access);
  const m = r.machineId;
  const name = hostName(host);
  const pub = await ready(service, team, m, host, at.access);
  const sealed = Buffer.from(sealTo(pub, new TextEncoder().encode(token))).toString("base64");
  let result: { fingerprint?: string; error?: string };
  try {
    result = await portsOf(deps).deliverSecret(service, team, m, { sink: `order:${m}:${order}`, sealed, secretKey: "git.token", envName, projectId: r.projectId });
  } catch (error) {
    if (error instanceof NodeCommandError && (error.reason === "offline" || error.reason === "lost")) throw new NodeCommandError(m, "offline", scrubbed(error.message));
    throw new Error(`fleetd on ${m} didn't take the ${name} token: ${scrubbed((error as Error).message)}`);
  }
  if (typeof result.fingerprint !== "string") throw new Error(`fleetd on ${m} didn't keep the ${name} token: ${scrubbed(result.error ?? "")}`);
  const fingerprint = result.fingerprint;
  // Recorded as the order's other variables are, so it goes when the order closes.
  await service.db.transaction(team, (tx) =>
    portsOf(deps).orderEnv.save(tx, r, order, { name: envName, fingerprint, bytes: Buffer.byteLength(token), requestId: REQUEST_ID, updatedAt: isoMs(service.clock.now()) }),
  );
}

/**
 * Runs `work`, a hand-over to the checkout's node and its record, while no other hand-over of the order's tokens to
 * that checkout runs, on any instance: two at once would let the node keep the one sent last while the record says
 * the other. One that dies holding it lets it run out, and the next takes it then.
 */
async function handing<T>(deps: Deps, service: Service, team: string, checkout: ProjectRef, order: string, work: () => Promise<T>): Promise<T> {
  const name = `hosts.hand:${order}:${checkout.machineId}:${checkout.projectId}`;
  const holder = randomUUID();
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  while (!(await service.db.transaction(team, (tx) => acquireLease(tx, name, holder, HAND_LEASE_SECONDS)))) await sleep(HAND_WAIT_MS);
  try {
    return await keepingLease(service, team, name, holder, HAND_LEASE_SECONDS, work);
  } finally {
    await service.db.transaction(team, (tx) => releaseLease(tx, name, holder)).catch(() => {});
  }
}

/**
 * Has the checkout's node forget the order's token of that access, if it holds one, and forgets it here once it has. A
 * node offline keeps the record, and the next check tries again. Whether nothing is left there.
 */
async function withdrawAt(deps: Deps, service: Service, team: string, at: At): Promise<boolean> {
  const { checkout, order } = at;
  const envName = keptName(GIT_TOKEN_ENV, at.access);
  const ports = portsOf(deps);
  return handing(deps, service, team, checkout, order, async () => {
    const held = await service.db.transaction(team, async (tx) => (await ports.orderEnv.list(tx, checkout, order)).find((v) => v.name === envName));
    if (!held) {
      await service.db.transaction(team, (tx) => forget(tx, at));
      return true;
    }
    try {
      await ports.dropOrderEnv(service, team, checkout, order, envName, held.fingerprint);
    } catch (error) {
      console.warn(`git hosts: team ${team}: the order's token not withdrawn yet: ${scrubbed((error as Error).message)} (order ${order})`);
      return false;
    }
    await service.db.transaction(team, async (tx) => {
      await ports.orderEnv.forgetOne(tx, checkout, order, envName);
      await forget(tx, at);
    });
    return true;
  });
}

/** What a hand-over ended with: the agents hold a token that works (or the repo takes none of these); none yet, the host gave none; or `blockedToken`, the order's starter left. */
type Handed = "handed" | "pending" | "left";

/**
 * Decides what the sessions of the order's task in that repo hold as their token of that access, and has the
 * checkout's node hold it. The one place that does, for a launch and for the team's check alike:
 *
 * - the repo is on GitCafe or Origin and the team is connected to its account: a token of the installation, with
 *   contents write for a writer and contents read alone for an agent that only reads or reviews;
 * - the order's starter left the team: `blockedToken` in its place (`leave`), and the lead told once;
 * - the team isn't connected to the repo's account: nothing, and a token handed there before is withdrawn.
 *
 * What it decided by (the starter, the installation and its count of changes) is read again under the hand-over's
 * lease, just before the node is given the token: the host takes a while to make one, and anything may have changed
 * on another instance meanwhile (the starter removed and the placeholder put there, the installation changed and a new
 * token handed, the team disconnected). Whatever did, the hand-over decides again from the start rather than write
 * over it. The record is then written holding the installation's row, which a change and a disconnect take first: a
 * token of the installation as it was before either is never recorded or reported as one that works. It is handed
 * again from the start, and when the installation keeps changing under it, the answer is `pending`.
 *
 * Throws why it couldn't; with `wait`, a host that gives none now is waited for instead (`pending`).
 */
async function hand(deps: Deps, service: Service, team: string, r: ProjectRef, order: string, repoId: string | undefined, on: ProjectRef | undefined, wait: boolean, access: RepoAccess): Promise<Handed> {
  const at = await service.db.transaction(team, (tx) => repoAt(tx, r, repoId));
  if (!at) return "handed";
  const checkout = on && on.machineId !== at.checkout.machineId ? on : at.checkout;
  const name = hostName(at.host);
  const pending: Kept = { r, order, checkout, access, host: at.host, expiresMs: service.clock.now(), marginMs: marginOf(at.host), blocked: true, ...(repoId !== undefined ? { repoId } : {}) };
  if (!deps.apps[at.host]) {
    await withdrawAt(deps, service, team, pending);
    return "handed";
  }
  for (let asked = 1; ; asked++) {
    // A team that hasn't connected the repo's account gets no token, whatever its node is: asked before the node is,
    // so one too old for a token is refused only where there is one to hand.
    const { b, left } = await service.db.transaction(team, async (tx) => {
      const b = await bound(tx, at.host);
      if (!b || b.state !== "connected" || ownerOf(at.repo).toLowerCase() !== b.account.toLowerCase()) return {};
      return { b, left: (await starterLeft(tx, order)) ? ((await keptAt(tx, pending)) ?? { ...pending, blocked: false }) : undefined };
    });
    if (!b) {
      await withdrawAt(deps, service, team, pending);
      return "handed";
    }
    if (left) {
      // At a launch a node that didn't take the placeholder throws, so no session starts without it.
      await leave(deps, service, team, left, wait);
      return "left";
    }
    await ready(service, team, checkout.machineId, at.host, access);
    let token: HostToken | undefined;
    try {
      // The task's repo, and the bot's others of that account the installation reaches: one it doesn't is left out,
      // not a reason to hand none.
      const reached = await reaching(deps, service, team, at.host, at.repo, at.repos.slice(1));
      token = await tokenFor(deps, service, team, { host: at.host, repos: reached, scopes: gitScopes(at.host, access === "read") }, marginOf(at.host));
    } catch (error) {
      // The installation changed under the ask (the repos it named may be others now, and a token made across the
      // change is never kept): decided again, from the start.
      if (asked < ASK_TRIES && (await changedSince(service, team, b).catch(() => false))) continue;
      const e = `${name} gave the workspace no token for ${pathOf(at.repo)}: ${(error as Error).message}`;
      if (!wait) throw new Error(e);
      return service.db.transaction(team, async (tx) => {
        const k = await keptAt(tx, pending);
        // The order's agents there hold one that still works: this one reads it too.
        if (k && !k.blocked && k.expiresMs > service.clock.now()) return "handed";
        if (!k?.blocked) {
          console.warn(`git hosts: team ${team}: no token for the order's launch yet, the next check hands it: ${e} (order ${order})`);
          await keep(tx, pending);
        }
        return "pending";
      });
    }
    if (!token) {
      await withdrawAt(deps, service, team, pending);
      return "handed";
    }
    const made = token;
    const done = await handing(deps, service, team, checkout, order, async () => {
      const seen = await service.db.transaction(team, async (tx) => ({ now: await bound(tx, at.host), left: await starterLeft(tx, order) }));
      // The starter left, or the installation is no longer this one: decided again, from the start.
      if (seen.left || seen.now?.state !== "connected" || seen.now.installationId !== b.installationId) return false;
      // The installation changed at the host while this token was asked for: it may be one the change ended, and
      // another instance may have handed the order its new one meanwhile, which this one must not replace. Asked again;
      // after the last ask it is handed as it is, and recorded as due below, as one that doesn't work yet.
      if (seen.now.changes !== b.changes && asked < ASK_TRIES) return false;
      await put(deps, service, team, pending, at.host, made.token);
      return service.db.transaction(team, async (tx) => {
        // Its starter left while the node took it: nothing records it as one that works, and the placeholder replaces
        // it. One removed from here on waits for this record, and the removal's own check then takes the token back.
        if (await starterLeft(tx, order, true)) return false;
        // Held until this commits. A change or a disconnect that comes after finds this record, and has it due or
        // takes the token out itself. One that came first shows here: the machine holds a token the host may have
        // ended, so it is recorded as due and handed again from the start, of the installation as it is now. After
        // the last ask the agents hold none that works yet, and a launch says so (`pending`); the next check hands it.
        const [still] = await tx<{ changes: string }[]>`select changes from host_installations where host = ${at.host} and installation_id = ${b.installationId} and state = 'connected' for share`;
        const asAsked = still !== undefined && Number(still.changes) === b.changes;
        await keep(tx, { ...pending, expiresMs: asAsked ? made.expiresMs : service.clock.now(), blocked: false });
        if (asAsked) return "handed" as const;
        return still !== undefined && asked >= ASK_TRIES ? ("pending" as const) : false;
      });
    });
    if (done) return done;
  }
}

/**
 * An order whose starter left the team: its token is never handed or renewed again, its agents get `blockedToken` in
 * its place (never nothing, which would leave git to the machine's own login), and its lead is told why, once (the
 * order's other token there, taken back before, said it already). A node
 * offline keeps the record, blocked, and the next check puts it there. With `strict` (a launch), a node that didn't
 * take it throws, as `hand` does, so no session starts without it.
 */
async function leave(deps: Deps, service: Service, team: string, k: Kept, strict = false): Promise<void> {
  const ports = portsOf(deps);
  const placeholder = blockedToken(k.host);
  const there = (tx: Tx) => ports.orderEnv.list(tx, k.checkout, k.order).then((all) => all.find((v) => v.name === keptName(GIT_TOKEN_ENV, k.access))?.fingerprint === fingerprintOf(placeholder));
  if (!k.blocked) {
    await service.db.transaction(team, async (tx) => {
      await keep(tx, { ...k, expiresMs: service.clock.now(), blocked: true });
      if ((await keptAt(tx, otherOf(k)))?.blocked) return;
      await wakeLead(tx, service.clock, k.r, { kind: "line", line: "request", text: leftLine(k.order, k.host) });
    });
  } else if (await service.db.transaction(team, there)) return;
  await handing(deps, service, team, k.checkout, k.order, async () => {
    if (await service.db.transaction(team, there)) return;
    try {
      await put(deps, service, team, k, k.host, placeholder);
    } catch (error) {
      if (strict) throw error;
      console.warn(`git hosts: team ${team}: the order's token not taken back yet: ${scrubbed((error as Error).message)} (order ${k.order})`);
    }
  });
}

/**
 * At a task's launch (src/github/sessions.ts `deliverAtLaunch` passes it on for a repo that isn't GitHub's): hands the
 * order's agents in `on` their token of that access. A host giving none now doesn't stop the launch: what the task is told then
 * (fleetd's `tokenPending`), after its prompt. An order whose starter left gets `blockedToken` and the task is told
 * why. A node too old or offline still throws. `handled` false: the repo is on neither host, and GitHub's own answer
 * stands.
 */
export async function deliverAtLaunch(deps: Deps, service: Service, team: string, r: ProjectRef, order: string, repoId: string | undefined, on: ProjectRef, access: RepoAccess): Promise<{ handled: boolean; told?: string }> {
  // With neither host's app set up on the service, nothing is read and nothing changes.
  if (Object.keys(deps.apps).length === 0) return { handled: false };
  const at = await service.db.transaction(team, (tx) => repoAt(tx, r, repoId));
  if (!at) return { handled: false };
  const handed = await hand(deps, service, team, r, order, repoId, on, true, access);
  if (handed === "left") return { handled: true, told: leftLine(order, at.host) };
  return handed === "pending" ? { handled: true, told: tokenPending(at.host) } : { handled: true };
}

/**
 * Checks each open order's token: withdrawn where the team is no longer connected or the repo left the host, handed
 * again with less than its margin left, and its lead told once when it ended unrenewed. Forgets closed orders'. Each
 * order on its own: one that fails is told in the log, and the pass goes on with the rest.
 */
export async function renew(deps: Deps, service: Service, team: string): Promise<void> {
  for (const listed of await service.db.transaction(team, keptAll)) {
    try {
      await renewOne(deps, service, team, listed);
    } catch (error) {
      console.warn(`git hosts: team ${team}: the order's token not checked: ${scrubbed((error as Error).message)} (order ${listed.order})`);
    }
  }
}

async function renewOne(deps: Deps, service: Service, team: string, listed: Kept): Promise<void> {
  const state = await service.db.transaction(team, async (tx) => {
    const k = await keptAt(tx, listed);
    if (!k) return undefined;
    const w = await workstreamGet(tx, k.order);
    if (!w || w.state !== "open") {
      await forget(tx, k);
      return undefined;
    }
    return { k, there: (await repoAt(tx, k.r, k.repoId)) !== undefined, starterGone: await starterLeft(tx, k.order) };
  });
  if (!state) return;
  const { k } = state;
  if (!state.there) {
    await withdrawAt(deps, service, team, k);
    return;
  }
  const now = service.clock.now();
  // One whose starter was removed from the team is cut off now, whatever life its token has left (`hand` puts the
  // placeholder in its place, and never a token again).
  if (!state.starterGone && !k.blocked && k.expiresMs - now >= k.marginMs) return;
  try {
    await hand(deps, service, team, k.r, k.order, k.repoId, k.checkout, false, k.access);
  } catch (error) {
    const e = (error as Error).message;
    console.warn(`git hosts: team ${team}: the order's token not renewed: ${scrubbed(e)} (order ${k.order})`);
    if (k.expiresMs > now || k.blocked) return;
    // Ended unrenewed: the lead hears it once. The ended token stays with the agents, so git is refused by the host.
    // By the record as it is now, not as this check first read it: another instance may have handed one meanwhile.
    await service.db.transaction(team, async (tx) => {
      const cur = await keptAt(tx, k);
      if (!cur || cur.blocked || cur.expiresMs > service.clock.now()) return;
      await keep(tx, { ...cur, blocked: true });
      if ((await keptAt(tx, otherOf(k)))?.blocked) return;
      await wakeLead(tx, service.clock, k.r, { kind: "line", line: "request", text: endedLine(k.order, k.host, e) });
    });
  }
}

/**
 * Cuts access: every token handed to an order's agents on `host` is taken out of each machine's order script again.
 * For a disconnect, whose caller first has the tokens' source answer nothing, so none is handed again. The machines
 * that still hold one (their node is offline, and its token ends within 15 minutes by itself): the next passes take
 * those out as their nodes come back.
 */
export async function cut(deps: Deps, service: Service, team: string, host: AppHost): Promise<string[]> {
  const left = new Set<string>();
  for (const k of await service.db.transaction(team, keptAll)) {
    if (k.host !== host) continue;
    if (await withdrawAt(deps, service, team, k).catch(() => false)) continue;
    // Due at the next check, whatever life its token had left.
    await service.db.transaction(team, (tx) => keep(tx, { ...k, expiresMs: service.clock.now(), blocked: true })).catch(() => {});
    left.add(k.checkout.machineId);
  }
  return [...left].sort();
}

/** The machines whose order scripts still hold a token of `host`. */
export async function holding(tx: Tx, host: AppHost): Promise<string[]> {
  const rows = await tx<{ m: string }[]>`select checkout_machine_id as m from host_order_tokens where host = ${host}
    union select checkout_machine_id from host_order_read_tokens where host = ${host} order by 1`;
  return rows.map((r) => r.m);
}

/**
 * A person leaves the team (people's FORGETS, in the removal's transaction): where an open order they started holds a
 * token, the team's check is due now rather than within its minute, and takes it out (`renewOne`). Row work only.
 */
export async function forgetPerson(tx: Tx, personId: string): Promise<void> {
  const held = await tx`select 1 from (select workstream_id from host_order_tokens union all select workstream_id from host_order_read_tokens) t
    join workstreams w on t.workstream_id = 'W' || w.n where w.data -> 'startedBy' ->> 'personId' = ${personId} limit 1`;
  if (held.length > 0) await addJob(tx, TICK_JOB, {});
}

/**
 * The host may have ended the tokens of `host` it made for the team (GitCafe ends an installation's when its repos
 * change): each order's is due at the next check, which hands a new one, whatever life its record still shows.
 */
export async function due(tx: Tx, host: AppHost, nowMs: number): Promise<void> {
  await tx`update host_order_tokens set expires_ms = ${nowMs} where host = ${host} and expires_ms > ${nowMs}`;
  await tx`update host_order_read_tokens set expires_ms = ${nowMs} where host = ${host} and expires_ms > ${nowMs}`;
}
