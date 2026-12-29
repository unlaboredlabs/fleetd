// What the work ledger asks of other areas, in one place: a task by its id, what the hub asks a machine (a writer's
// changed paths, git in a project's checkout for its remote, its base and what landed on it) and GitHub (a commit's
// merged PR, as the team's App). `LINKED` is all of it for real: the machine link (src/link), the executor
// (./executor) and the github area.
//
// Whether git on a machine reaches GitHub is kept on its link's row (src/link/rows.ts `githubReached`), and the
// agents running there are told when that flips (../github_reach.ts): the hub's link `githubReached` and tasks
// `githubReach`.
import type { Task, ThreadRef } from "fleetd/contracts";
import type { CmdCheck, CmdResult } from "fleetd/shared/node_link";
import type { Clock } from "fleetd/shared/clock";
import { failure, type Service, type Tx } from "../../area.ts";
import { appBase, type BaseReads } from "../../github/base_reads.ts";
import { forRepo } from "../../github/index.ts";
import { type HostReads, readsOf } from "../../github/reads.ts";
import { access, connected, onGithub } from "../../hosts/index.ts";
import { otherReads } from "../../hosts/reads.ts";
import { links } from "../../link/links.ts";
import { githubDown, githubReached, holder } from "../../link/rows.ts";
import { executors, READ_TIMEOUT_MS } from "../executor/index.ts";
import { githubReach } from "../github_reach.ts";
import type { GitOut, MergedPull } from "fleetd/hub/work/landing_rules";

/** Long enough for a fetch of a busy base (the hub's bind.ts GIT_TIMEOUT_SEC). */
const GIT_TIMEOUT_SEC = 300;

/** What the hub asks the team's machines and GitHub for the ledger (hub/work/index.ts `WorkPorts`, bind.ts `NodeGit`, landings.ts `LandingPorts`). */
export type WorkNode = {
  /** The paths a thread's worktree has changed so far; undefined when its node couldn't say. */
  changedPaths(service: Service, team: string, thread: ThreadRef): Promise<string[] | undefined>;
  /**
   * git in `cwd` on the machine; undefined when its node didn't answer (offline, or the link dropped). Never in a
   * transaction. `repo`: the repo a command that talks to `origin` reads, so that on GitCafe or Origin it carries the
   * team's own token for it, which reads and can't push. Undefined too while those tokens have had their share of the
   * host's hour: a later round reads it.
   */
  git(service: Service, team: string, machineId: string, cwd: string, args: string[], repo?: string): Promise<GitOut | undefined>;
  /**
   * A GitHub repo's base read as the team's App, where no machine has a checkout; undefined when the App doesn't reach
   * the repo. GitHub's refusals, and its silence, are thrown. Never in a transaction.
   */
  app(service: Service, team: string, repo: string): Promise<BaseReads | undefined>;
  /** Waits before the scanner retries a git lock race. */
  sleep(ms: number): Promise<void>;
  /** The repo's PRs merged since `sinceMs`; undefined when they could not be read. */
  mergedPulls(service: Service, team: string, repo: string, sinceMs: number): Promise<MergedPull[] | undefined>;
  /** The merged PRs the commit came from; undefined when they could not be read. */
  mergedPullsOf(service: Service, team: string, repo: string, sha: string): Promise<MergedPull[] | undefined>;
  /** What a scan found of git on the machine reaching GitHub, kept on its link; true when that flipped. */
  githubReached(tx: Tx, clock: Clock, machineId: string, reached: boolean): Promise<boolean>;
  /** Git on the machine was last found unable to reach GitHub. */
  githubDown(tx: Tx, machineId: string): Promise<boolean>;
  /** Tells the agents running on the machine that git there can't reach GitHub now, or can again. No transaction open. */
  githubReach(service: Service, team: string, machineId: string, reached: boolean): Promise<void>;
};

/** The answer of the repo's host as the team's App there; undefined when it has none on the repo, or the host refused or didn't answer. */
async function asApp<T>(service: Service, team: string, repo: string, what: string, read: (host: HostReads) => Promise<T>): Promise<T | undefined> {
  try {
    if (!onGithub(repo)) return (await connected(service, team, repo)) ? await read(await otherReads(service, team, repo)) : undefined;
    const at = await forRepo(service, team, repo);
    if (!at) return undefined;
    return await read(readsOf(at));
  } catch (error) {
    console.warn(`landings: ${what} not read: ${failure(error)}`);
    return undefined;
  }
}

/** The team's machines through the link, and the repo's host as the team's App there. */
export const LINKED: WorkNode = {
  sleep: (ms) => Bun.sleep(ms),
  async changedPaths(service, team, thread) {
    try {
      const out = await executors(service).call(team, thread.machineId, "read", { op: "changes", sessionId: thread.threadId }, READ_TIMEOUT_MS);
      return out.kind === "changes" ? out.paths : undefined;
    } catch {
      return undefined;
    }
  },
  async git(service, team, machineId, cwd, args, repo) {
    try {
      const other = repo !== undefined && !onGithub(repo);
      // Before a token is made: a machine that is away would never use it.
      if (other && !(await service.db.transaction(team, (tx) => holder(tx, machineId)))) return undefined;
      const token = other ? await access(service).hosts.gitToken?.(service, team, repo, machineId, { read: true, background: true }) : undefined;
      const frame: CmdCheck & { t: "cmd_check" } = { t: "cmd_check", id: "", cwd, argv: ["git", ...args], timeoutSec: GIT_TIMEOUT_SEC, ...(token === undefined ? {} : { token }) };
      const out = (await links(service).request(team, machineId, frame)) as unknown as CmdResult;
      return { code: out.exitCode, out: out.outputTail };
    } catch {
      return undefined;
    }
  },
  app: (service, team, repo) => appBase(service, team, repo),
  mergedPulls: (service, team, repo, sinceMs) => asApp(service, team, repo, "merged PRs", (host) => host.mergedPulls(repo, sinceMs)),
  mergedPullsOf: (service, team, repo, sha) => asApp(service, team, repo, "a commit's PRs", (host) => host.mergedPullsOf(repo, sha)),
  githubReached,
  githubDown,
  githubReach,
};

/** A task by id, in any state. */
export async function taskById(tx: Tx, taskId: string): Promise<Task | undefined> {
  const n = /^T[1-9][0-9]*$/.test(taskId) ? Number(taskId.slice(1)) : undefined;
  if (n === undefined) return undefined;
  const [row] = await tx<{ data: Task }[]>`select data from tasks where n = ${n}`;
  return row?.data;
}
