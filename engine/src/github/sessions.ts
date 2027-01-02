// An order's agents on GitHub (the hub's hub/github_app/sessions.ts). On a repository the team's App reaches, an
// order's sessions get `GH_TOKEN`: its starter's own token (./people.ts `userToken`) as GitHub narrowed it to the bot's
// repos on the checkout's account, without Administration (./scoped.ts; the whole one stays with the service), so the
// PRs its agents open are that person's, or, for work nobody started, the App's own installation token for those repos,
// without Administration (./app.ts `reposToken`). It travels as one of the order's variables (an `order:` sink) at each
// repo's checkout, sealed to the checkout machine's box key, and is recorded in `github_order_tokens` so it is renewed
// before it ends and taken back when its person's is. A refresh of a person's token ends the one before at GitHub, so
// whichever caller made it, on whichever instance, hands the new one to every checkout of each of their open orders
// before it goes on (`spreadRefreshed`). Never anyone else's account: an order whose starter has no working GitHub
// (never connected, disconnected, lapsed) works as the App, its PRs fleetd[bot]'s, its running agents switched to the
// App's token with the lead told; one whose starter left the team gets `BLOCKED_TOKEN`, so `gh` fails rather than run
// as someone else. The rules and words are the hub's own, imported (fleetd/hub/github_app/session_rules).
//
// What the hub leans on that an instance doesn't have:
// - Its sweep, every 5 minutes in its one process. Here the job `github.tokens` repeats per team while the team has
//   tokens out; it only starts a pass in the background under the lease `github.tokens` (one pass per team across
//   instances) and holds no transaction while GitHub or a machine answers. A pass that dies with its instance leaves
//   the lease to run out; the next job's pass takes over.
// - Its in-memory "logged once" map. Here a warning is logged at each try; the lead is woken once per block, as the
//   record's `blocked` says.
// - Its node link, order variables and lead wakes in the same process. Here they are other areas': the link's
//   capabilities and box key (src/link), the lead's wake (src/leads), and, through ./ports.ts, the delivery to a
//   machine (src/vault), the order's variables (src/projects) and their drop (src/tasks).
//
// What a token may do follows its agent's kind of work (fleetd/shared/repo_access). A writer's is the order's
// `GH_TOKEN`. An agent that only reads or reviews gets one of its own that can only read, kept under another name
// (`keptName`), which its sessions read as `GH_TOKEN` in place of the writer's; its record is a row of
// `github_order_read_tokens`. Each is kept, renewed and taken back by itself. A machine whose node is from before
// read tokens (no `repo_access`) holds one token an order, as before.
import { githubRepoOfKey, ownerOf } from "fleetd/shared/git_host";
import { randomUUID } from "node:crypto";
import type { ProjectRef, TaskKind } from "fleetd/contracts";
import { GITHUB_CONNECT_REFUSAL, GITHUB_TOKEN_ENV } from "fleetd/hub/github_app/app_rules";
import { BLOCKED_TOKEN, type Block, blockedLine, CAP_ORDER_ENV, SESSION_MARGIN_MS, TOKEN_PENDING, UNRENEWED_TOKEN } from "fleetd/hub/github_app/session_rules";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { CAP_REPO_ACCESS } from "fleetd/shared/node_link";
import { keptName, type RepoAccess } from "fleetd/shared/repo_access";
import { isoMs } from "fleetd/hub/store/time";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { acquireLease, addJob, type Job, keepingLease, perInstance, releaseLease, type Run, type Service, type Tx } from "../area.ts";
import { bySystem, viewing } from "../viewer.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { machine, machineBoxKey, machineLink } from "../link/rows.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { listPeople } from "../people/store.ts";
import { repos } from "../projects/store.ts";
import { sealTo } from "../vault/team_keys.ts";
import { type Deps, reaches, reposToken, revokeOne } from "./app.ts";
import { account, checkUserToken, userToken } from "./people.ts";
import { scopedToken } from "./scoped.ts";
import { handedAs, handedScope, record, reusable } from "./handed.ts";
import { PORTS, type Ports } from "./ports.ts";
import { hosts } from "../hosts/deps.ts";
import * as hostTokens from "../hosts/order_tokens.ts";

/** An App token handed to sessions has at least this long left; it is delivered again once it has less. */
const APP_MARGIN_MS = 30 * 60_000;
/** What the hub keeps under an order's variables for its token, in place of a request id. */
const REQUEST_ID = "github";
/** How often the orders' tokens are checked. */
export const SWEEP_SECONDS = 5 * 60;
export const TOKENS_JOB = "github.tokens";
const SWEEP_LEASE = "github.tokens";
/** How long one hand-over to a checkout holds it (renewed while it runs), and how often one waiting for it looks. */
/** How long one narrowed before must still last for an order's agents to get it when GitHub won't narrow one now. */
const REUSE_MIN_MS = 15 * 60_000;
const HAND_LEASE_SECONDS = 60;
const HAND_WAIT_MS = 250;
/** What a node answers for each placeholder GitHub refuses: its fingerprint (every node's, 8 hex of SHA-256) and size. */
const PLACEHOLDERS = [UNRENEWED_TOKEN, BLOCKED_TOKEN].map((t) => ({ fingerprint: fingerprintOf(t), bytes: Buffer.byteLength(t) }));

const portsOf = (deps: Deps): Ports => deps.ports ?? PORTS;
const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** Whose GitHub an order's agents use: the person who started it, or the App's own. */
type GithubAs = { kind: "person"; person: string } | { kind: "app" };

/** An order's delivered token, as `github_order_tokens` keeps it, or, a read one, `github_order_read_tokens`. */
export type Kept = { r: ProjectRef; order: string; checkout: ProjectRef; access: RepoAccess; repoId?: string; scope?: string; person?: string; expiresMs: number; marginMs: number; blocked: boolean };

type KeptRow = {
  machine_id: string;
  project_id: string;
  workstream_id: string;
  checkout_machine_id: string;
  checkout_project_id: string;
  repo_id: string | null;
  repo_scope: string | null;
  person_id: string | null;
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
  ...(row.repo_scope !== null ? { scope: row.repo_scope } : {}),
  ...(row.person_id !== null ? { person: row.person_id } : {}),
  expiresMs: Number(row.expires_ms),
  marginMs: Number(row.margin_ms),
  blocked: Number(row.blocked) !== 0,
});

/**
 * The team's sweep is due while it has tokens out: added when none is waiting. Called wherever a token is recorded
 * and at the end of every pass, so rows that came without one (a hub's export loaded, a chain lost to a race) get
 * theirs at the next launch or pass.
 */
/** One token's place: its checkout, order and access. */
type At = Pick<Kept, "checkout" | "order" | "access">;
const ACCESSES: RepoAccess[] = ["write", "read"];
/** The table an access's records are rows of. */
const tableOf = (tx: Tx, access: RepoAccess) => tx(access === "read" ? "github_order_read_tokens" : "github_order_tokens");
/** Only what the asker sees: the sweep sees every bot's, and an agent that asks for a token has just had its own recorded. */
const anyOut = async (tx: Tx) => (await tx`select 1 from github_order_tokens union all select 1 from github_order_read_tokens limit 1`).length > 0;

async function ensureSweep(tx: Tx): Promise<void> {
  if (!(await anyOut(tx))) return;
  if ((await tx`select 1 from jobs where kind = ${TOKENS_JOB} limit 1`).length === 0) await addJob(tx, TOKENS_JOB, {}, SWEEP_SECONDS);
}

/** Records an order's token, and keeps the team's sweep due while any is out. */
async function keep(tx: Tx, k: Kept): Promise<void> {
  await tx`insert into ${tableOf(tx, k.access)} (machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id, repo_scope, person_id, expires_ms, margin_ms, blocked)
    values (${k.r.machineId}, ${k.r.projectId}, ${k.order}, ${k.checkout.machineId}, ${k.checkout.projectId}, ${k.repoId ?? null}, ${k.scope ?? null}, ${k.person ?? null}, ${k.expiresMs}, ${k.marginMs}, ${k.blocked ? 1 : 0})
    on conflict (team_id, workstream_id, checkout_machine_id, checkout_project_id) do update set
      repo_id = excluded.repo_id, repo_scope = excluded.repo_scope, person_id = excluded.person_id, expires_ms = excluded.expires_ms, margin_ms = excluded.margin_ms, blocked = excluded.blocked`;
  await ensureSweep(tx);
}

async function forget(tx: Tx, { checkout, order, access }: At): Promise<void> {
  await tx`delete from ${tableOf(tx, access)} where workstream_id = ${order} and checkout_machine_id = ${checkout.machineId} and checkout_project_id = ${checkout.projectId}`;
}

/** Every order's delivered token, or that of `order` alone: each order's writer's before its read one. */
export async function keptAll(tx: Tx, order?: string): Promise<Kept[]> {
  const out: Kept[] = [];
  for (const access of ACCESSES) {
    const rows = await tx<KeptRow[]>`select machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id, repo_scope, person_id, expires_ms, margin_ms, blocked
      from ${tableOf(tx, access)} ${order === undefined ? tx`` : tx`where workstream_id = ${order}`} order by workstream_id, checkout_machine_id, checkout_project_id`;
    out.push(...rows.map((row) => keptOf(row, access)));
  }
  return out;
}

async function keptAt(tx: Tx, { checkout, order, access }: At): Promise<Kept | undefined> {
  const [row] = await tx<KeptRow[]>`select machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id, repo_scope, person_id, expires_ms, margin_ms, blocked
    from ${tableOf(tx, access)} where workstream_id = ${order} and checkout_machine_id = ${checkout.machineId} and checkout_project_id = ${checkout.projectId}`;
  return row && keptOf(row, access);
}

/** The order's other token at the same checkout: its read one beside its writer's. */
const otherOf = (at: At): At => ({ checkout: at.checkout, order: at.order, access: at.access === "read" ? "write" : "read" });

/**
 * Whether a line to the lead about the order's GitHub at a checkout is this token's to say: its writer's, or its read
 * one's where the order has no writer's there. So its two tokens, switched or renewed together, say it once.
 */
const tells = async (tx: Tx, at: At) => at.access === "write" || (await keptAt(tx, otherOf(at))) === undefined;

/** The task's repository on GitHub (`owner/name`), the checkout its sessions run in, and what its token may do. */
type RepoAt = { repo: string; checkout: ProjectRef; names: string[]; access: RepoAccess; scope: string };
async function repoAt(tx: Tx, r: ProjectRef, repoId: string | undefined, access: RepoAccess): Promise<RepoAt | undefined> {
  const all = await repos.of(tx, r);
  const repo = repoId !== undefined ? all.find((x) => x.repoId === repoId) : (all.find((x) => sameRef(x.checkout, r)) ?? all[0]);
  const githubName = (key?: string) => githubRepoOfKey(key)?.toLowerCase();
  const primary = githubName(repo?.repoKey);
  if (!repo || !primary) return undefined;
  const owner = ownerOf(primary);
  const names = new Set([primary]);
  for (const other of all) {
    const name = githubName(other.repoKey);
    if (name && ownerOf(name) === owner) names.add(name);
  }
  return { repo: primary, checkout: repo.checkout, names: [...names], access, scope: handedScope([...names], access) };
}

/** Whose work a task of `order` is: the person who started the order while still on the team, else nobody's: the App's. */
async function whoseForTask(tx: Tx, order?: string): Promise<string | undefined> {
  const active = await listPeople(tx, false);
  const started = order === undefined ? undefined : (await workstreamGet(tx, order))?.startedBy;
  return started && active.some((p) => p.personId === started.personId) ? started.personId : undefined;
}

/** Whether the order was started by someone no longer on the team: its agents are cut off, never carried on as the App. */
async function starterLeft(tx: Tx, order: string): Promise<boolean> {
  const started = (await workstreamGet(tx, order))?.startedBy?.personId;
  return started !== undefined && !(await listPeople(tx, false)).some((p) => p.personId === started);
}

/**
 * Whose GitHub the order's agents use on `repo`; undefined when the App doesn't reach it. A starter with no working
 * GitHub (never connected, disconnected, or a connection that lapsed: refused at refresh or revoked on GitHub) has
 * their order's agents work and open PRs as fleetd's App, as a lead's are, never refused; one connected keeps theirs.
 */
async function githubAs(tx: Tx, r: ProjectRef, order: string | undefined, repo: string): Promise<GithubAs | undefined> {
  if (!(await reaches(tx, repo))) return undefined;
  const person = await whoseForTask(tx, order);
  const a = person === undefined ? undefined : await account(tx, person);
  return person === undefined || !a || a.lapsed === true ? { kind: "app" } : { kind: "person", person };
}

const nameOf = async (tx: Tx, person: string | undefined) =>
  (person === undefined ? undefined : (await listPeople(tx, true)).find((p) => p.personId === person)?.name) ?? "The person who started it";

/**
 * Why a task of `kind` can't be spawned for the order (the tasks area asks at spawn). None is left here: a writer whose
 * starter has no working GitHub works as fleetd's App (`githubAs`), so nothing is refused for it.
 */
export async function refusal(_tx: Tx, _r: ProjectRef, _order: string, _kind: TaskKind, _repoId?: string): Promise<{ message: string; fix: string } | undefined> {
  return undefined;
}

// --- handing the token to a machine ---

/**
 * A token a computer may hold: an installation token without Administration (./app.ts `reposToken`), a placeholder
 * GitHub refuses, or a person's token narrowed by GitHub to the bot's repos, without Administration (./scoped.ts). A
 * person's whole token is never one (it can hold Administration on everything they reach), so it can't be
 * handed to `put`.
 */
type BoxToken = string & { readonly box: unique symbol };
const boxToken = (token: string) => token as BoxToken;

/**
 * `person`'s `token` (it ends at `endsMs`) as the checkout's agents get it: narrowed by GitHub to the bot's repos,
 * and recorded as handed (./handed.ts), so removing the App from the team, or the person disconnecting or leaving it,
 * revokes it. One that can't be recorded (the App removed or the person disconnected meanwhile, or the database
 * failing) is revoked at once and never handed. When GitHub makes none, one it
 * narrowed before from the same token for the same repos, still live and not cut, is handed instead: the agents of one
 * order on two computers, or of two orders, hold the same one, rather than a placeholder GitHub refuses.
 */
async function narrowed(deps: Deps, service: Service, team: string, person: string, token: string, endsMs: number, { repo, names, scope, access }: RepoAt): Promise<{ token: BoxToken; expiresMs: number }> {
  const account = ownerOf(repo);
  let got: { token: string; expiresMs: number };
  try {
    got = await scopedToken(deps, service, token, endsMs, names, access);
  } catch (error) {
    const before = await reusable(deps.sealing, service, team, { person, account, scope, source: token, afterMs: service.clock.now() + REUSE_MIN_MS }).catch(() => undefined);
    if (!before) throw error;
    console.warn(`github: team ${team}: GitHub didn't narrow a token for ${repo}, so one it narrowed before for ${account} is handed: ${(error as Error).message}`);
    return { token: boxToken(before.token), expiresMs: before.expiresMs };
  }
  let kept: boolean;
  try {
    kept = await record(deps.sealing, service, team, { kind: "scoped", person, account, scope, source: token, token: got.token, expiresMs: got.expiresMs });
  } catch (error) {
    await revokeOne(deps, service, "scoped", got.token);
    throw new Error(`the token GitHub narrowed for ${repo} wasn't recorded, so it was revoked: ${(error as Error).message}`);
  }
  if (!kept) {
    await revokeOne(deps, service, "scoped", got.token);
    throw new Error(`fleetd's GitHub App was removed from the workspace, or GitHub disconnected, while a token for ${repo} was made: it was revoked`);
  }
  return { token: boxToken(got.token), expiresMs: got.expiresMs };
}

/**
 * Seals `token` to the checkout machine's box key and has its node keep it there, as the order's `GH_TOKEN` or, a read
 * one, under the name its sessions that only read or review take theirs from, then records it with the order's other
 * variables, so it goes when the order closes. Throws why it couldn't.
 */
async function put(deps: Deps, service: Service, team: string, at: At, token: BoxToken): Promise<void> {
  const { checkout: r, order } = at;
  const name = keptName(GITHUB_TOKEN_ENV, at.access);
  const m = r.machineId;
  const { box, link } = await service.db.transaction(team, async (tx) => ({
    box: (await machine(tx, m)) ? await machineBoxKey(tx, m) : null,
    link: await machineLink(tx, m),
  }));
  if (box === null) throw new Error(`${m} isn't one of the workspace's machines now (removed, or enrolled again under another id): the token waits until it's back`);
  if (link?.linked && !(link.capabilities.includes(CAP_ORDER_ENV) && (at.access === "write" || link.capabilities.includes(CAP_REPO_ACCESS)))) throw new Error(`${m}'s node is too old to hand agents a GitHub token: update fleetd there`);
  if (!link?.linked) throw new NodeCommandError(m, "offline", `${m}'s node is offline: it gets the token at the first sweep after it links again`);
  if (box === undefined) throw new Error(`${m}'s node takes no secrets: it publishes no box key`);
  const pub = new Uint8Array(Buffer.from(box, "base64"));
  if (pub.length !== 32) throw new Error(`${m}'s box key isn't one`);
  const sealed = Buffer.from(sealTo(pub, new TextEncoder().encode(token))).toString("base64");
  let result: { fingerprint?: string; error?: string };
  try {
    result = await portsOf(deps).deliverSecret(service, team, m, { sink: `order:${m}:${order}`, sealed, secretKey: "github.token", envName: name, projectId: r.projectId });
  } catch (error) {
    if (error instanceof NodeCommandError && (error.reason === "offline" || error.reason === "lost")) throw error;
    throw new Error(`${m}'s node didn't take the GitHub token: ${(error as Error).message}`);
  }
  if (typeof result.fingerprint !== "string") throw new Error(`${m}'s node didn't keep the GitHub token: ${result.error ?? ""}`);
  const fingerprint = result.fingerprint;
  await service.db.transaction(team, (tx) =>
    portsOf(deps).orderEnv.save(tx, r, order, { name, fingerprint, bytes: Buffer.byteLength(token), requestId: REQUEST_ID, updatedAt: isoMs(service.clock.now()) }),
  );
}

/**
 * Runs `work`, a hand-over to the checkout's node and its record, while no other hand-over of the order's tokens to
 * that checkout runs, on any instance. Two at once (two of the order's agents launched together, a sweep or a refresh
 * beside a launch) would let the node keep the one sent last while the record says the other: its agents left on a
 * placeholder GitHub refuses, under a record that says they work, which the sweep leaves until its end. One that dies
 * holding it lets it run out, and the next takes it then.
 */
async function handing<T>(deps: Deps, service: Service, team: string, checkout: ProjectRef, order: string, work: () => Promise<T>): Promise<T> {
  const name = `github.hand:${order}:${checkout.machineId}:${checkout.projectId}`;
  const holder = randomUUID();
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  while (!(await service.db.transaction(team, (tx) => acquireLease(tx, name, holder, HAND_LEASE_SECONDS)))) await sleep(HAND_WAIT_MS);
  try {
    return await keepingLease(service, team, name, holder, HAND_LEASE_SECONDS, work);
  } finally {
    await service.db.transaction(team, (tx) => releaseLease(tx, name, holder)).catch(() => {});
  }
}

/** Whether the order's agents at the checkout were last handed a placeholder GitHub refuses, as their node answered. */
async function placeholderHeld(deps: Deps, tx: Tx, { checkout, order, access }: At): Promise<boolean> {
  const held = (await portsOf(deps).orderEnv.list(tx, checkout, order)).find((v) => v.name === keptName(GITHUB_TOKEN_ENV, access));
  return held !== undefined && PLACEHOLDERS.some((p) => p.fingerprint === held.fingerprint && p.bytes === held.bytes);
}

/** Has the checkout's node forget the order's token of that access, if it holds one, and forgets it here once it has. */
async function withdrawAt(deps: Deps, service: Service, team: string, at: At): Promise<void> {
  const { checkout, order } = at;
  const name = keptName(GITHUB_TOKEN_ENV, at.access);
  const ports = portsOf(deps);
  const held = await service.db.transaction(team, async (tx) => (await ports.orderEnv.list(tx, checkout, order)).find((v) => v.name === name));
  if (!held) return service.db.transaction(team, (tx) => forget(tx, at));
  try {
    await ports.dropOrderEnv(service, team, checkout, order, name, held.fingerprint);
  } catch (error) {
    // A node offline keeps the record, and the next sweep tries again.
    console.warn(`github: team ${team}: the order's token not withdrawn yet: ${(error as Error).message} (order ${order})`);
    return;
  }
  await service.db.transaction(team, async (tx) => {
    await ports.orderEnv.forgetOne(tx, checkout, order, name);
    await forget(tx, at);
  });
}

/** Why an order's token is taken back: `left` when the person who started it, or whose token it held, left the team. */
type Cut = Block | { kind: "left" };

/** The lead's line when an order's agents lose GitHub because the person behind it left the team: no reconnecting helps. */
const leftLine = (order: string) => `${order}: this order's GitHub access ended because the person who started it left the team; someone on the team can start it again.`;

/**
 * Takes a token back from one order's agents: they get a placeholder GitHub refuses, and the lead is told why, once
 * (the order's other token there, taken back before, said it already).
 * With `strict` (a launch), a placeholder the machine didn't take throws, as `hand` does, so no writer starts without it.
 */
async function blockAt(deps: Deps, service: Service, team: string, k: Kept, why: Cut, strict = false): Promise<void> {
  if (k.blocked) return;
  await handing(deps, service, team, k.checkout, k.order, async () => {
    try {
      await put(deps, service, team, k, boxToken(why.kind === "not_renewed" ? UNRENEWED_TOKEN : BLOCKED_TOKEN));
    } catch (error) {
      if (strict) throw error;
      console.warn(`github: team ${team}: the order's token not taken back yet: ${(error as Error).message} (order ${k.order})`);
      return;
    }
    await service.db.transaction(team, async (tx) => {
      await keep(tx, { ...k, blocked: true });
      if ((await keptAt(tx, otherOf(k)))?.blocked) return;
      await wakeLead(tx, service.clock, k.r, { kind: "line", line: "request", text: why.kind === "left" ? leftLine(k.order) : blockedLine(k.order, await nameOf(tx, k.person), why) });
    });
  });
}

/**
 * At a launch: whether the order's agents at the checkout go on with the token they were handed there before, so GitHub
 * isn't asked for another at each. Only the same order's, on the same computer, for the same repos and the same person
 * (`source`, their whole token as it is now) or the App, neither cut off nor within its margin of its end; anything
 * else is handed anew. The hosted machine's variables are fleetd's own rows, so one there is left as it is; another
 * machine may have lost what it was sent (set up again), so it is sent the same token again.
 */
async function goesOn(deps: Deps, service: Service, team: string, want: Kept, source: string | undefined): Promise<boolean> {
  const { checkout, order, scope, person, marginMs } = want;
  const name = keptName(GITHUB_TOKEN_ENV, want.access);
  if (scope === undefined || (person === undefined) !== (source === undefined)) return false;
  const env = portsOf(deps).orderEnv;
  return handing(deps, service, team, checkout, order, async () => {
    const found = await service.db.transaction(team, async (tx) => {
      const atMs = service.clock.now() + marginMs;
      const k = await keptAt(tx, want);
      if (!k || k.blocked || !sameRef(k.r, want.r) || k.repoId !== want.repoId || k.scope !== scope || k.person !== person || k.expiresMs < atMs) return undefined;
      const held = (await env.list(tx, checkout, order)).find((v) => v.name === name && v.requestId === REQUEST_ID);
      if (!held) return undefined;
      const as = person !== undefined && source !== undefined ? { person: { id: person, source } } : {};
      const token = await handedAs(deps.sealing, { tx, service }, { fingerprint: held.fingerprint, scope, atMs, ...as });
      return token && { token: boxToken(token.token), here: await env.keptHere(tx, checkout, order, name, held.fingerprint) };
    });
    if (!found) return false;
    if (!found.here) await put(deps, service, team, want, found.token);
    return true;
  });
}

type Handed = { at: RepoAt; github: GithubAs; checkout: ProjectRef } | { withdraw: ProjectRef } | undefined;

/**
 * Hands the sessions of the order's task in that repo their GitHub token of that access, when the App reaches it;
 * where it doesn't, one handed there before is withdrawn. True when the agents hold a working token. With `wait` (a launch), one
 * the order already has there that still holds is kept (`goesOn`), and GitHub giving no token now leaves the agents
 * `UNRENEWED_TOKEN` under a blocked record the sweep renews; without, it throws why.
 */
async function hand(deps: Deps, service: Service, team: string, r: ProjectRef, order: string, repoId: string | undefined, writer: boolean, on: ProjectRef | undefined, wait: boolean, access: RepoAccess): Promise<boolean> {
  const plan: Handed = await service.db.transaction(team, async (tx) => {
    const at = await repoAt(tx, r, repoId, access);
    if (!at) return undefined;
    const checkout = on && on.machineId !== at.checkout.machineId ? on : at.checkout;
    const github = await githubAs(tx, r, order, at.repo);
    return github ? { at, github, checkout } : { withdraw: checkout };
  });
  if (!plan) return true;
  if ("withdraw" in plan) {
    await withdrawAt(deps, service, team, { checkout: plan.withdraw, order, access });
    return true;
  }
  const { at, github, checkout } = plan;
  const person = github.kind === "person" ? github.person : undefined;
  const marginMs = github.kind === "person" ? SESSION_MARGIN_MS : APP_MARGIN_MS;
  const pending: Kept = { r, order, checkout, access, scope: at.scope, expiresMs: service.clock.now(), marginMs, blocked: true, ...(repoId !== undefined ? { repoId } : {}), ...(person !== undefined ? { person } : {}) };
  let token: { token: BoxToken; expiresMs: number };
  /** The person's whole token, which the service keeps: never handed to a computer. */
  let whole: { token: string; expiresMs: number } | undefined;
  if (github.kind === "person") {
    let got: { token: string; expiresMs: number } | undefined;
    let failed: string | undefined;
    try {
      got = await userToken(deps, service, team, github.person);
    } catch (error) {
      failed = (error as Error).message;
    }
    // A lapsed connection says so as a failure; any other (GitHub unreachable) is the launch's to report.
    const lapsed = (await service.db.transaction(team, (tx) => account(tx, github.person)))?.lapsed === true;
    if (got) {
      if (wait && !lapsed && (await goesOn(deps, service, team, pending, got.token))) return true;
      whole = got;
      try {
        token = await narrowed(deps, service, team, github.person, got.token, got.expiresMs, at);
      } catch (error) {
        const e = `GitHub didn't narrow ${await service.db.transaction(team, (tx) => nameOf(tx, github.person))}'s token for ${at.repo}: ${(error as Error).message}`;
        if (wait) return waitForToken(deps, service, team, pending, e);
        throw new Error(e);
      }
    } else if (failed !== undefined && !lapsed && wait) return waitForToken(deps, service, team, pending, failed);
    else if (failed !== undefined && !lapsed) throw new Error(failed);
    else if (lapsed) {
      // Its connection lapsed just now (GitHub refused its refresh): the order goes on as the App from here, as
      // `githubAs` now reads it, the lead told.
      const done = await hand(deps, service, team, r, order, repoId, writer, on, wait, access);
      await service.db.transaction(team, async (tx) => {
        if (await tells(tx, pending)) await wakeLead(tx, service.clock, r, { kind: "line", line: "recovery", text: asAppLine(order, await nameOf(tx, github.person)) });
      });
      return done;
    } else if (writer) throw new Error(`${GITHUB_CONNECT_REFUSAL} Its starter connects GitHub in Settings › Account › GitHub`);
    else {
      // A reader or reviewer opens no PR: it goes on, but never on a token of theirs taken back. The order's first one
      // that only reads, where its writer's was taken back, holds the same placeholder.
      const k = await service.db.transaction(team, async (tx) =>
        (await keptAt(tx, pending)) ?? (access === "read" && (await keptAt(tx, otherOf(pending))) ? { ...pending, blocked: false } : undefined));
      if (k) await blockAt(deps, service, team, k, { kind: "disconnected" });
      return true;
    }
  } else {
    if (wait && (await goesOn(deps, service, team, pending, undefined))) return true;
    const got = await reposToken(deps, service, team, at.names, APP_MARGIN_MS, access);
    if (!got || !("token" in got)) {
      const e = `GitHub gave fleetd's App no token for ${at.repo}`;
      if (wait) return waitForToken(deps, service, team, pending, e);
      throw new Error(e);
    }
    token = { token: boxToken(got.token), expiresMs: got.expiresMs };
  }
  await handing(deps, service, team, checkout, order, async () => {
    await put(deps, service, team, pending, token.token);
    await service.db.transaction(team, (tx) => keep(tx, { ...pending, expiresMs: token.expiresMs, blocked: false }));
  });
  if (person !== undefined && whole) {
    // A refresh while this was handed over (another instance's, or one past its margin on another's clock) ended the
    // person's token this was narrowed from, and handed the new one to the records it read, maybe before this one was
    // kept: this checkout gets it too. One GitHub won't narrow now waits for the sweep, the record within its margin.
    const now = await userToken(deps, service, team, person).catch(() => undefined);
    if (now && now.token !== whole.token) {
      try {
        const one = await narrowed(deps, service, team, person, now.token, now.expiresMs, at);
        await handing(deps, service, team, checkout, order, async () => {
          await put(deps, service, team, pending, one.token);
          await service.db.transaction(team, (tx) => keep(tx, { ...pending, expiresMs: one.expiresMs, blocked: false }));
        });
      } catch (error) {
        console.warn(`github: team ${team}: the refreshed token not handed over yet: ${(error as Error).message} (order ${order})`);
      }
    }
  }
  return true;
}

/**
 * A launch GitHub gave no token for: its agents hold `UNRENEWED_TOKEN` under a blocked record the sweep renews. Read
 * and written as one hand-over, so one handed meanwhile is either read here or sent after the placeholder.
 */
async function waitForToken(deps: Deps, service: Service, team: string, pending: Kept, e: string): Promise<boolean> {
  return handing(deps, service, team, pending.checkout, pending.order, async () => {
    const { k, refused } = await service.db.transaction(team, async (tx) => ({
      k: await keptAt(tx, pending),
      refused: await placeholderHeld(deps, tx, pending),
    }));
    // The order's agents there hold one that still works: this one reads it too.
    if (k && k.scope === pending.scope && k.person === pending.person && !k.blocked && k.expiresMs > service.clock.now() && !refused) return true;
    // They already wait for one.
    if (k?.blocked) return false;
    console.warn(`github: team ${team}: no token for the order's launch yet, the sweep delivers it: ${e} (order ${pending.order})`);
    await put(deps, service, team, pending, boxToken(UNRENEWED_TOKEN));
    await service.db.transaction(team, (tx) => keep(tx, pending));
    return false;
  });
}

/**
 * Hands a person's refreshed token, narrowed again for each one's repository, to every checkout of each of their open
 * orders on a repository the App reaches, blocked ones too (./people.ts `userToken` calls it, before it returns): the refresh ended the one before. A
 * checkout whose machine can't take it now keeps its record as it was, within its margin of the old token's end (a
 * refresh comes only then), so the first sweep after its node links hands it over. One line says how many got it.
 * For every bot's orders, whoever's work refreshed it: the one before ended for all of them.
 */
export const spreadRefreshed = (deps: Deps, service: Service, team: string, person: string, token: string, expiresMs: number): Promise<void> =>
  viewing(bySystem("a person's refreshed token goes to all of their open orders"), () => spread(deps, service, team, person, token, expiresMs));

async function spread(deps: Deps, service: Service, team: string, person: string, token: string, expiresMs: number): Promise<void> {
  const holders = await service.db.transaction(team, async (tx) => {
    const out: { k: Kept; at: RepoAt }[] = [];
    for (const k of (await keptAll(tx)).filter((k) => k.person === person)) {
      if ((await workstreamGet(tx, k.order))?.state !== "open") continue;
      const at = await repoAt(tx, k.r, k.repoId, k.access);
      if (at && (await reaches(tx, at.repo))) out.push({ k, at });
    }
    return out;
  });
  let handed = 0;
  for (const { k, at } of holders) {
    let one: { token: BoxToken; expiresMs: number };
    try {
      one = await narrowed(deps, service, team, person, token, expiresMs, at);
    } catch (error) {
      console.warn(`github: team ${team}: the refreshed token not handed over yet: ${(error as Error).message} (order ${k.order})`);
      continue;
    }
    const kept = await handing(deps, service, team, k.checkout, k.order, async () => {
      try {
        await put(deps, service, team, k, one.token);
      } catch (error) {
        console.warn(`github: team ${team}: the refreshed token not handed over yet: ${(error as Error).message} (order ${k.order})`);
        return false;
      }
      try {
        await service.db.transaction(team, (tx) => keep(tx, { ...k, scope: at.scope, expiresMs: one.expiresMs, blocked: false }));
      } catch (error) {
        console.warn(`github: team ${team}: the refreshed token's record not kept: ${(error as Error).message} (order ${k.order})`);
      }
      return true;
    });
    if (kept) handed++;
  }
  console.info(`github: team ${team}: ${person}'s token was refreshed and handed to ${handed} of ${holders.length} checkouts of their open orders`);
}

/**
 * At a task's launch (the tasks area calls it, holding no transaction): hands the order's agents in `on` their
 * GitHub token of that access (a writer's, or a read one for a task that only reads or reviews). GitHub giving none now doesn't stop the launch: what comes back is `TOKEN_PENDING`, for the task to
 * be told after its prompt; undefined when the agents hold a working token or need none.
 */
export async function deliverAtLaunch(deps: Deps, service: Service, team: string, r: ProjectRef, order: string, repoId: string | undefined, writer: boolean, on: ProjectRef, access: RepoAccess): Promise<string | undefined> {
  // A repo on GitCafe or Origin: its own token, from the team's installation there (src/hosts). GitHub's goes on below.
  const other = await hostTokens.deliverAtLaunch(hosts(service).deps, service, team, r, order, repoId, on, access);
  if (other.handled) return other.told;
  // Its starter left the team: no token, the agents get BLOCKED_TOKEN (never the machine's login), and the task is told
  // why. Only on a repo the App reaches: elsewhere fleetd hands no token at all, and `hand` withdraws any it did.
  const left = await service.db.transaction(team, async (tx) => {
    const at = (await starterLeft(tx, order)) ? await repoAt(tx, r, repoId, access) : undefined;
    if (!at || !(await reaches(tx, at.repo))) return undefined;
    const checkout = on.machineId !== at.checkout.machineId ? on : at.checkout;
    const k = await keptAt(tx, { checkout, order, access });
    return k ?? { r, order, checkout, access, expiresMs: service.clock.now(), marginMs: APP_MARGIN_MS, blocked: false, ...(repoId !== undefined ? { repoId } : {}) };
  });
  if (left) {
    await blockAt(deps, service, team, left, { kind: "left" }, true);
    return leftLine(order);
  }
  return (await hand(deps, service, team, r, order, repoId, writer, on, true, access)) ? undefined : TOKEN_PENDING;
}

/** The lead's line when an order's agents go on as fleetd's App: its person's GitHub disconnected or lapsed. */
const asAppLine = (order: string, name: string) =>
  `${order}: ${name}'s GitHub is no longer connected, so its agents push and open PRs as fleetd's App from their next command. For them to work as ${name} again, ${name} connects GitHub again in Settings › Account › GitHub.`;

/** The lead's line when GitHub stopped taking the person's token and fleetd handed the order's agents a fresh one. */
const renewedLine = (order: string, name: string) => `${order}: GitHub stopped taking ${name}'s token, so fleetd handed its agents a fresh one: their next command works again.`;

/** Takes a person's token back from every one of their open orders' agents: they disconnected, or left the team. */
export async function withdrawPerson(deps: Deps, service: Service, team: string, person: string): Promise<void> {
  for (const k of (await service.db.transaction(team, keptAll)).filter((k) => k.person === person)) await asAppOrBlock(deps, service, team, k);
  // The orders they started that run on the App's token, once they left the team: cut off now, not at the next sweep.
  const started = await service.db.transaction(team, async (tx) => {
    const out: Kept[] = [];
    for (const k of await keptAll(tx)) if (k.person === undefined && !k.blocked && (await workstreamGet(tx, k.order))?.startedBy?.personId === person && (await starterLeft(tx, k.order))) out.push(k);
    return out;
  });
  for (const k of started) await blockAt(deps, service, team, k, { kind: "left" });
}

/**
 * An order whose person's token is gone: when they are still on the team (they disconnected GitHub, or its connection
 * lapsed), its running agents go on as fleetd's App, as one started now would, the lead told once; never on the
 * person's login again. One whose person left the team, or the App's token not had now, is blocked as before.
 */
async function asAppOrBlock(deps: Deps, service: Service, team: string, k: Kept): Promise<void> {
  const next = await service.db.transaction(team, async (tx): Promise<"app" | "left" | "block"> => {
    if (k.person === undefined) return "block";
    // Still on the team: a person removed from it has their orders' agents cut off, never carried on as the App.
    if (!(await listPeople(tx, false)).some((p) => p.personId === k.person)) return "left";
    const at = await repoAt(tx, k.r, k.repoId, k.access);
    return at !== undefined && (await githubAs(tx, k.r, k.order, at.repo))?.kind === "app" ? "app" : "block";
  });
  if (next === "left") return blockAt(deps, service, team, k, { kind: "left" });
  if (next === "app") {
    try {
      await hand(deps, service, team, k.r, k.order, k.repoId, false, k.checkout, false, k.access);
      await service.db.transaction(team, async (tx) => {
        if (await tells(tx, k)) await wakeLead(tx, service.clock, k.r, { kind: "line", line: "recovery", text: asAppLine(k.order, await nameOf(tx, k.person)) });
      });
      return;
    } catch (error) {
      console.warn(`github: team ${team}: the order's agents didn't switch to the App's token: ${(error as Error).message} (order ${k.order})`);
    }
  }
  await blockAt(deps, service, team, k, { kind: "disconnected" });
}

/** Takes back every token the App handed out: it was removed. */
export async function withdrawAll(deps: Deps, service: Service, team: string): Promise<void> {
  for (const k of await service.db.transaction(team, keptAll)) await withdrawAt(deps, service, team, k);
}

// --- the sweep ---

/**
 * Checks each open order's token: withdrawn where the App no longer reaches, taken back from a person no longer
 * connected, delivered again within its margin of its end, and replaced by `UNRENEWED_TOKEN` once it ends unrenewed.
 * One whose agents were last handed a placeholder GitHub refuses is delivered again whatever its record says, so an
 * agent is never left refused under a record that says it works. Forgets closed orders'. Each order on its own: one
 * that fails is told in the log, and the pass goes on with the rest.
 */
export async function renew(deps: Deps, service: Service, team: string): Promise<void> {
  const now = service.clock.now();
  await checkPeople(deps, service, team);
  for (const listed of await service.db.transaction(team, keptAll)) {
    try {
      await renewOne(deps, service, team, listed, now);
    } catch (error) {
      console.warn(`github: team ${team}: the order's token not checked: ${(error as Error).message} (order ${listed.order})`);
    }
  }
}

async function renewOne(deps: Deps, service: Service, team: string, listed: Kept, now: number): Promise<void> {
  // Read again: a refresh for an order before it in this pass may have handed it its token already.
  const state = await service.db.transaction(team, async (tx) => {
    const k = await keptAt(tx, listed);
    if (!k) return undefined;
    const w = await workstreamGet(tx, k.order);
    if (!w || w.state !== "open") {
      await forget(tx, k);
      return undefined;
    }
    const at = await repoAt(tx, k.r, k.repoId, k.access);
    const reached = at !== undefined && (await reaches(tx, at.repo));
    const a = k.person === undefined ? undefined : await account(tx, k.person);
    const refused = !k.blocked && (await placeholderHeld(deps, tx, k));
    const changed = at?.scope !== k.scope;
    const starterGone = await starterLeft(tx, k.order);
    return { k, reached, connected: k.person === undefined || (a !== undefined && a.lapsed !== true), refused, changed, starterGone };
  });
  if (!state) return;
  const { k } = state;
  if (!state.reached) return withdrawAt(deps, service, team, k);
  // Its starter removed from the team: cut off, as `renewNow` and `asAppOrBlock` say, never renewed as the App.
  if (state.starterGone) return blockAt(deps, service, team, k, { kind: "left" });
  if (!state.connected) return asAppOrBlock(deps, service, team, k);
  if (!k.blocked && !state.refused && !state.changed && k.expiresMs - now >= k.marginMs) return;
  if (state.refused) console.warn(`github: team ${team}: the order's agents hold a token GitHub refuses though its record says a working one: handed one again (order ${k.order})`);
  try {
    await hand(deps, service, team, k.r, k.order, k.repoId, false, k.checkout, false, k.access);
  } catch (error) {
    const e = (error as Error).message;
    console.warn(`github: team ${team}: the order's token not renewed: ${e} (order ${k.order})`);
    // Ended unrenewed: the agents are told so, never left to fall back to someone else's login.
    if (state.changed || k.expiresMs <= now) await blockAt(deps, service, team, k, { kind: "not_renewed", why: e });
  }
}

/** `renewNow`'s answer: `yes` once the machine holds a token GitHub takes, else `no` with why. */
export type RenewedNow = { renewed: "yes" | "no"; problem?: string };

/**
 * An agent of `order` on `machine` found its `GH_TOKEN` a placeholder GitHub refuses (its `git` or `gh`, through the
 * node's `github_token_renew`, the hub's hub/github_app/sessions.ts `renewNow`): the order's token there is handed
 * again now, to the machine before this answers, rather than at the next sweep, five minutes on. One the order's agents
 * there already hold that works (another agent's ask, or a sweep, got it first) is answered yes without asking GitHub;
 * two asks at once take turns under the hand-over's lease, so the second reads the first's. As the sweep, it never
 * hands one to a closed order, nor to one whose starter was removed from the team (cut off, as `asAppOrBlock` says,
 * never carried on as the App).
 */
export async function renewNow(deps: Deps, service: Service, team: string, order: string, machine: string): Promise<RenewedNow> {
  const here = (await service.db.transaction(team, (tx) => keptAll(tx, order))).filter((k) => k.checkout.machineId === machine);
  if (here.length === 0) return { renewed: "no", problem: "the workspace hands this order no GitHub token on this machine" };
  const problems: string[] = [];
  let renewed = false;
  for (const listed of here) {
    const state = await service.db.transaction(team, async (tx) => {
      const w = await workstreamGet(tx, listed.order);
      const active = await listPeople(tx, false);
      const gone = (p: string | undefined) => p !== undefined && !active.some((x) => x.personId === p);
      return {
        k: await keptAt(tx, listed),
        open: w?.state === "open",
        // Its starter, or the person whose token it held, removed from the team: cut off, never carried on as the App.
        cutOff: gone(listed.person) || gone(w?.startedBy?.personId),
        scope: (await repoAt(tx, listed.r, listed.repoId, listed.access))?.scope,
        refused: await placeholderHeld(deps, tx, listed),
      };
    });
    const k = state.k;
    if (!k) continue;
    if (!state.open) {
      problems.push("the order is closed");
      continue;
    }
    if (state.cutOff) {
      problems.push("the person who started this order is no longer on the team, so its agents get no GitHub token");
      continue;
    }
    if (k.scope && k.scope === state.scope && !k.blocked && k.expiresMs > service.clock.now() && !state.refused) {
      renewed = true;
      continue;
    }
    try {
      await hand(deps, service, team, k.r, k.order, k.repoId, false, k.checkout, false, k.access);
      // Handed, or taken back (GitHub no longer reaches the repository): only a working one is a yes.
      const after = await service.db.transaction(team, (tx) => keptAt(tx, k));
      if (after && !after.blocked && after.expiresMs > service.clock.now()) renewed = true;
      else problems.push("GitHub no longer gives the workspace a token for this order's repository");
    } catch (error) {
      const e = (error as Error).message;
      console.warn(`github: team ${team}: the order's token not renewed at its agent's ask: ${e} (order ${k.order})`);
      problems.push(e);
    }
  }
  return renewed ? { renewed: "yes" } : { renewed: "no", problem: problems.join("; ") };
}

/**
 * Each person whose token the team's orders' agents hold is checked at GitHub first: one GitHub no longer takes (a
 * revoke there, a grant deleted) is refreshed now and handed on, each order's lead told; one whose refresh GitHub
 * refuses too lapses, and the pass after this check switches their orders to fleetd's App, the lead told how to
 * connect again. Never left with the agents until its end, refused at every command.
 */
async function checkPeople(deps: Deps, service: Service, team: string): Promise<void> {
  const held = await service.db.transaction(team, keptAll);
  for (const person of new Set(held.flatMap((k) => (k.person === undefined ? [] : [k.person])))) {
    if ((await checkUserToken(deps, service, team, person)) !== "renewed") continue;
    await service.db
      .transaction(team, async (tx) => {
        const name = await nameOf(tx, person);
        for (const k of (await keptAll(tx)).filter((k) => k.person === person && !k.blocked)) {
          if ((await workstreamGet(tx, k.order))?.state !== "open" || !(await tells(tx, k))) continue;
          await wakeLead(tx, service.clock, k.r, { kind: "line", line: "recovery", text: renewedLine(k.order, name) });
        }
      })
      .catch((error) => console.warn(`github: team ${team}: the leads not told of ${person}'s renewed token: ${(error as Error).message}`));
  }
}

/** Each instance's work in the background, by what it is. */
const passes = perInstance(() => new Map<string, Promise<void>>());

/**
 * `github.tokens`: the next sweep is due in 5 minutes while the team has tokens out, and this one runs in the
 * background under the lease, one per team across instances, holding no transaction.
 */
export const tokensJob =
  (deps: Deps) =>
  async ({ tx, team, service }: Run, job: Job): Promise<void> => {
    if (!(await anyOut(tx))) return;
    // The next one, unless another of the kind already waits: two chains (two adds that raced) become one.
    const others = await tx`select 1 from jobs where kind = ${TOKENS_JOB} and job_id <> ${job.jobId}::uuid limit 1`;
    if (others.length === 0) await addJob(tx, TOKENS_JOB, {}, SWEEP_SECONDS);
    background(service, `${team}/sweep`, () => sweep(deps, service, team));
  };

/** One pass of the sweep under the lease, holding no transaction: none when another pass holds it. */
export async function sweep(deps: Deps, service: Service, team: string): Promise<void> {
  // The lease in a transaction of its own, committed before the pass: one the pass releases is one it holds.
  const holder = randomUUID();
  if (!(await service.db.transaction(team, (t) => acquireLease(t, SWEEP_LEASE, holder, SWEEP_SECONDS)))) return;
  try {
    await renew(deps, service, team);
  } catch (error) {
    console.warn(`github: team ${team}: the orders' tokens not swept: ${(error as Error).message}`);
  } finally {
    await service.db
      .transaction(team, async (t) => {
        await releaseLease(t, SWEEP_LEASE, holder);
        // Two jobs that ran at once each left the next to the other: the pass puts one back.
        await ensureSweep(t);
      })
      .catch(() => {});
  }
}

/** Takes a removed person's token back from their orders' agents (people's FORGETS made it due). */
export const WITHDRAW_JOB = "github.withdraw";

/**
 * `github.withdraw`: the person's orders' agents get `BLOCKED_TOKEN` now, in the background with no transaction held
 * and no lease to wait for, rather than at the next sweep. One a machine didn't take, the next sweep blocks: the
 * person's connection is lapsed or gone.
 */
export const withdrawJob =
  (deps: Deps) =>
  async ({ team, service }: Run, job: Job): Promise<void> => {
    const person = (job.data as { personId?: unknown } | null)?.personId;
    if (typeof person !== "string") return;
    background(service, `${team}/withdraw/${person}`, async () => {
      try {
        await withdrawPerson(deps, service, team, person);
      } catch (error) {
        console.warn(`github: team ${team}: a removed person's tokens not taken back yet: ${(error as Error).message}`);
      }
    });
  };

/** Starts `work` on this instance unless the same is already under way here. */
export function background(service: Service, key: string, work: () => Promise<void>): void {
  const running = passes(service);
  if (running.has(key)) return;
  running.set(
    key,
    work().finally(() => running.delete(key)),
  );
}

/** A stopping instance lets its passes end before its sockets close. */
export async function drainPasses(service: Service): Promise<void> {
  await Promise.allSettled([...passes(service).values()]);
}
