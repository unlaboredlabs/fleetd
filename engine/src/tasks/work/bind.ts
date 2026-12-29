// Which repo and base a project's work lands on (the hub's hub/work/bind.ts), read from its root on its machine with
// plain git over the machine link: the repo key from `remote.origin.url` as configured, the base from `origin/HEAD`
// (what the node branches worktrees from). A project whose origin goes away is unbound.
//
// The hub binds every unbound project at its start, then a machine's unbound projects each time its node connects,
// one at a time, each for at most BIND_TIMEOUT_MS; its scanner binds every project again at each pass. Here that is
// the job `tasks.bind`, an outside job keyed per machine (no transaction open while the node answers, and two of one
// machine never run at once on any instance): the follower queues it at `machine.online`, `machine.linked` and
// `project.added` (./follow.ts), and each pass of the scanner for every machine with a project (./landings.ts). A
// machine that doesn't answer is skipped until then, and holds up no other machine or team. A bind that finds a new
// repo or base queues its scan at once, as the hub's pass reads a base right after it binds it. On GitCafe and Origin
// that scan may wait long for its turn (the background's share of the host's tokens), so where the base is as its repo
// is added is read then, and saved with the binding (`baseNow`): what lands from there on is told however late it is.
//
// On those two hosts the connected host's word is the base (`readBase`). One the folder alone named (the host didn't
// answer, or wasn't connected) serves meanwhile, and every pass asks the host again until it answers; then the watch
// starts on the host's branch. As a default branch can change there, the host is asked again every hour, and at every
// pass while the folder says another. Those asks take the background's share of the host's tokens, never the pushes'.
import type { ProjectRef } from "fleetd/contracts";
import { repoKeyOf } from "fleetd/hub/work/repo_key";
import { isLine } from "fleetd/hub/work/view";
import { hostOf, repoOfKey } from "fleetd/shared/git_host";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { byBot, failure, type Job, outsideJob, type Service, viewing } from "../../area.ts";
import { access, type OtherHostId } from "../../hosts/index.ts";
import { bound } from "../../hosts/rows.ts";
import { apart } from "../../db.ts";
import { bindWork, repos } from "../../projects/store.ts";
import { type GitOut, gitOk, remoteHead } from "fleetd/hub/work/landing_rules";
import type { WorkScope } from "./rules.ts";
import type { WorkNode } from "./seams.ts";
import * as store from "./store.ts";

export const BIND_JOB = "tasks.bind";
/** How long one project's bind may take before the pass moves on to the next. */
const BIND_TIMEOUT_MS = 20_000;
/** How long of that a bind waits for GitCafe or Origin, so one that hangs still leaves it the time to go by the folder. */
const HOST_WAIT_MS = 6000;
/** How long a base the host named is taken as it was, while the folder says no other. */
const CONFIRMED_MS = 60 * 60_000;

/** git on the machine, its output with no NUL (which no row takes); undefined when the node didn't answer. */
export async function git(node: WorkNode, service: Service, team: string, machineId: string, cwd: string, args: string[], repo?: string): Promise<GitOut | undefined> {
  const out = await node.git(service, team, machineId, cwd, args, repo);
  return out && { code: out.code, out: out.out.includes("\u0000") ? out.out.replaceAll("\u0000", "") : out.out };
}

/** Resolves to undefined after `ms` unless `p` settles first. */
export function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * Records the project's repo and base, and its own repo with them (the hub's `bindProject`), and queues the scan of
 * that base, as the hub's pass reads a base right after it binds it. `start`: the commit the base is at, where known.
 */
async function record(service: Service, team: string, project: ProjectRef, scope: store.Binding | undefined, start?: string): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    if (scope) await bindWork(tx, project, scope, service.clock.now(), scope.confirmed);
    else await store.unbind(tx, project);
    await repos.ensureOwn(tx, project);
    if (scope && start !== undefined) await store.startWatch(tx, scope, start, service.clock.now());
    if (scope) await store.queueScan(tx, scope);
  });
}

/**
 * The repo on GitCafe or Origin whose host is asked for its base, where the workspace has connected it. Undefined
 * where the folder's own word counts: GitHub's repos, and fleetd's own computers, whose clones the host itself named.
 */
export function askedOfHost(machineId: string, repoKey: string): { repo: string; host: OtherHostId } | undefined {
  const repo = repoOfKey(repoKey);
  if (repo === undefined || machineId === RUNNER_ID) return undefined;
  const { id } = hostOf(repo);
  return id === "github" ? undefined : { repo, host: id };
}

/**
 * The commit the base of a GitCafe or Origin repo being added is at now, as its host tells the workspace's own app:
 * where its watch starts. "unread" when the host didn't say. Undefined where nothing starts here: a repo the scan
 * reads with no token of the workspace's (GitHub's, or a host it hasn't connected), whose first scan waits for none and
 * starts the watch as ever; one on fleetd's computers, which is never scanned on these two hosts; a base already watched, or with no
 * commit yet. `background`: for a bind, not a person's add, with the background's tokens.
 */
export async function baseNow(service: Service, team: string, machineId: string, scope: WorkScope, background = false): Promise<{ sha: string } | "unread" | undefined> {
  const on = askedOfHost(machineId, scope.repoKey);
  if (!on || (await service.db.transaction(team, (tx) => store.watch(tx, scope)))) return undefined;
  try {
    const client = await access(service).hosts.open(service, team, on.host, on.repo, background);
    if (!client) return undefined;
    const tip = await within(client.branchTip(on.repo, scope.base).then((sha) => ({ sha })), background ? HOST_WAIT_MS : BIND_TIMEOUT_MS);
    if (!tip) return "unread";
    return tip.sha === undefined ? undefined : { sha: tip.sha };
  } catch (error) {
    console.warn(`work: where the base of a repo being added is wasn't read: ${failure(error)}`);
    return "unread";
  }
}

/**
 * The default branch of a GitCafe or Origin repo as its connected host names it, asked with the background's tokens:
 * every pass may ask. "unread" when the host didn't say; undefined where no host is asked (`askedOfHost`, or a host
 * not connected).
 */
async function hostBase(service: Service, team: string, machineId: string, repoKey: string): Promise<{ base: string } | "unread" | undefined> {
  const on = askedOfHost(machineId, repoKey);
  if (!on) return undefined;
  try {
    const client = await access(service).hosts.open(service, team, on.host, on.repo, true);
    // Connected, but held by the host for now (paused, suspended): it answers again once that is lifted.
    if (!client) return (await service.db.transaction(team, (tx) => bound(tx, on.host)))?.held === undefined ? undefined : "unread";
    const base = await within(client.defaultBranch(on.repo), HOST_WAIT_MS);
    return base !== undefined && isLine(base, 250) ? { base } : "unread";
  } catch (error) {
    console.warn(`work: a repo's default branch wasn't read from its host: ${failure(error)}`);
    return "unread";
  }
}

/**
 * Reads the project's repo key and base from `root` on its own node, records them when they changed or the host just
 * confirmed the base, and returns them: undefined when the project has no remote. While its node can't answer, or git
 * couldn't read the checkout, what was recorded before.
 */
export async function bindWith(service: Service, team: string, node: WorkNode, project: ProjectRef, root: string): Promise<WorkScope | undefined> {
  const was = await service.db.transaction(team, (tx) => store.bindingOf(tx, project));
  const bound = was && { repoKey: was.repoKey, base: was.base };
  const machine = project.machineId;
  const run = (args: string[], repo?: string) => git(node, service, team, machine, root, args, repo);
  const remote = await run(["config", "--get", "remote.origin.url"]);
  if (!remote) return bound;
  // `config --get` exits 1 when the key is unset: a checkout with no origin. Any other failure (git refused or not
  // run, or an unreadable .git) says nothing of the origin, so the binding stays.
  if (!gitOk(remote) && remote.code !== 1) return bound;
  const repoKey = gitOk(remote) ? repoKeyOf(remote.out.trim()) : undefined;
  if (repoKey === undefined) {
    // Its origin went away: its work no longer lands anywhere fleetd can see.
    if (bound) await record(service, team, project, undefined);
    return undefined;
  }
  const read = await readBase(run, repoKey, was, service.clock.now(), () => hostBase(service, team, machine, repoKey));
  if (read === undefined) {
    // Pointed at another repo whose base can't be read yet: the old scope is wrong either way.
    if (bound && bound.repoKey !== repoKey) {
      await record(service, team, project, undefined);
      return undefined;
    }
    return bound;
  }
  const scope = { repoKey, base: read.base };
  if (!was || was.repoKey !== repoKey || was.base !== read.base || was.confirmed?.head !== read.confirmed?.head) {
    const start = read.confirmed === undefined ? undefined : await baseNow(service, team, machine, scope, true);
    await record(service, team, project, { ...scope, ...read }, typeof start === "object" ? start.sha : undefined);
  } else if (read.confirmed && was.confirmed && read.confirmed.atMs - was.confirmed.atMs >= CONFIRMED_MS) {
    const { atMs } = read.confirmed;
    await service.db.transaction(team, (tx) => store.confirmedAgain(tx, project, scope, atMs));
  }
  return scope;
}

/** `bindWith` at the project's root as its node last said; undefined for a project not known. */
export async function bindFromRoot(service: Service, team: string, node: WorkNode, project: ProjectRef): Promise<WorkScope | undefined> {
  const root = await service.db.transaction(team, (tx) => store.rootOf(tx, project));
  return root === undefined ? undefined : await bindWith(service, team, node, project, root);
}

/** How long a machine's word that a project has no repo answers the calls after it before it is asked again. */
const ASKED_MS = 10_000;
/** How long the calls of a project never asked about before wait on its machine. */
const FIRST_WAIT_MS = 1000;

type Ask = { at: number; read: Promise<WorkScope | undefined>; settled: boolean; first: boolean };
const asks = new WeakMap<Service, Map<string, Ask>>();

/**
 * `bindFromRoot` for a call that only shows what is recorded, of a project with nothing recorded: a bot with no
 * remote would have its machine asked again and again, and the app that shows it would wait each time, for as long as a
 * busy machine takes. Here the first ask on this instance is waited on for at most FIRST_WAIT_MS. After it a call answers
 * at once with nothing, as the machine last said, and asks again behind it; a repo found then is recorded, so the
 * next call reads it.
 */
export async function bindBehind(service: Service, team: string, node: WorkNode, project: ProjectRef): Promise<WorkScope | undefined> {
  let known = asks.get(service);
  if (!known) asks.set(service, (known = new Map()));
  const key = `${team}/${project.machineId}/${project.projectId}`;
  let ask = known.get(key);
  // One read of a project at a time: a machine that doesn't answer isn't sent another meanwhile.
  if (!ask || (ask.settled && performance.now() - ask.at >= ASKED_MS)) {
    const next: Ask = { at: performance.now(), settled: false, first: ask === undefined, read: Promise.resolve(undefined) };
    next.read = apart(() => viewing(byBot(project), () => within(bindFromRoot(service, team, node, project), BIND_TIMEOUT_MS)))
      .catch((error: unknown) => {
        console.warn(`work: repo and base not read project=${project.projectId}: ${failure(error)}`);
        return undefined;
      })
      .then((scope) => {
        next.settled = true;
        if (scope) known.delete(key);
        return scope;
      });
    known.set(key, (ask = next));
  }
  const left = ask.first ? ask.at + FIRST_WAIT_MS - performance.now() : 0;
  return ask.settled || left > 0 ? await within(ask.read, Math.max(left, 1)) : undefined;
}

/**
 * `origin/HEAD` as the checkout has it; else what was recorded for the same repo; else the remote's own HEAD. On GitCafe
 * and Origin the connected host's word (`said`) goes first, as the checkout's may be old or a branch of its own:
 * - It is asked until it answers. Meanwhile a base recorded before stays, and a repo new here goes by the checkout.
 * - Once it named the base, it is asked again after CONFIRMED_MS, as the default may have changed there; at every pass
 *   while the checkout says another branch than that base, the sooner sign of such a change.
 * - While it can't be read, what it said stays. While it isn't connected, so does that, until the checkout says
 *   something else than it did when the host was last asked (`confirmed.head`).
 */
async function readBase(
  run: (args: string[], repo?: string) => Promise<GitOut | undefined>,
  repoKey: string,
  bound: store.Binding | undefined,
  nowMs: number,
  said: () => Promise<{ base: string } | "unread" | undefined>,
): Promise<Omit<store.Binding, "repoKey"> | undefined> {
  const head = await run(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (!head) return undefined;
  const trimmed = head.out.trim();
  const own = gitOk(head) && trimmed.startsWith("origin/") && isLine(trimmed.slice(7), 250) ? trimmed.slice(7) : undefined;
  const was = bound?.repoKey === repoKey ? { base: bound.base, ...(bound.confirmed === undefined ? {} : { confirmed: bound.confirmed }) } : undefined;
  const agrees = was !== undefined && (own ?? was.base) === was.base;
  const confirmed = { head: own ?? "", atMs: nowMs };
  if (was?.confirmed && agrees && was.confirmed.head === confirmed.head && nowMs - was.confirmed.atMs < CONFIRMED_MS) return was;
  const host = await said();
  if (typeof host === "object") return { base: host.base, confirmed };
  if (was && (host === "unread" || agrees || was.confirmed?.head === confirmed.head)) return was;
  if (own !== undefined) return { base: own };
  // With the team's token for it where its host takes one, as the scanner's reads (./landings.ts).
  const remote = await run(["ls-remote", "--symref", "origin", "HEAD"], repoOfKey(repoKey));
  if (!remote || !gitOk(remote)) return undefined;
  const base = remoteHead(remote.out);
  return base !== undefined && isLine(base, 250) ? { base } : undefined;
}

/**
 * `tasks.bind`: every project of the machine read again from its root, one at a time, each for at most
 * BIND_TIMEOUT_MS. A machine away answers each at once (offline), keeps what was recorded, and is asked again at its
 * next `machine.online` or the scanner's next pass.
 */
export function bindJob(node: WorkNode) {
  return outsideJob(
    async ({ team, service }, job) => {
      const { machineId } = job.data as { machineId: string };
      const roots = await service.db.transaction(team, (tx) => store.rootsOn(tx, machineId));
      for (const { project, root } of roots) {
        try {
          const done = await within(bindWith(service, team, node, project, root).then(() => true), BIND_TIMEOUT_MS);
          if (done === undefined) console.warn(`work: bind timed out project=${project.projectId}`);
        } catch (error) {
          console.warn(`work: bind failed project=${project.projectId}: ${failure(error)}`);
        }
      }
    },
    { key: bindKey },
  );
}

/** Two binds of one machine never run at once; the lease is the team's own row, so another team's machine of the name is apart. */
const bindKey = (job: Job) => `tasks.bind:${(job.data as { machineId: string }).machineId}`;
