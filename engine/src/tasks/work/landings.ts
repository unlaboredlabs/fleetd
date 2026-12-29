// The landing scanner (the hub's hub/work/landings.ts): every commit that reaches a watched base is recorded, however
// it got there (the merge train, a PR merged by hand or by another tool, or a direct push), with plain git on one of
// the team's machines over the machine link. Each landing ends the active claims it matches exactly (branch, PR, a
// closing reference to its issue), and a direct push ends its own author's claim when it strongly matches the
// claim's title; outside the train it wakes every lead on the scope. The rules are the hub's own, imported
// (`fleetd/hub/work/landing_rules`).
//
// What the hub keeps in memory or runs on its own timer, and what does here:
// - Its pass every SCAN_EVERY_MS over every project: the job `tasks.landings`, one chain per team, its job named on
//   the follower's row (`work_follow.pass_job`), which queues a bind of each machine with a project (./bind.ts) and
//   a scan of each repo and base some project lands on. The chain ends when the team has no project, and the
//   follower starts it again (./follow.ts) at a machine's next link.
// - One scan of a base at a time: the job `tasks.scan`, an outside job keyed per repo and base, so no transaction is
//   open while a node answers, two never run at once on any instance, and an offline machine holds up its own repo
//   only. The scope's row of `work_scopes` names it while it is queued or runs (`scan_job`): one per scope, whoever
//   queues it.
// - How far each base was read: the hub's own `landing_watch` row, moved with each landing in the transaction that
//   records it, and the landing its `landings` row, keyed by its commit. A scan whose instance dies runs again from
//   there: what it recorded stays, a commit already recorded isn't read again, and a claim ends once.
// - Its bounds: SCAN_MAX commits per base per scan, each answer of a node its last OUTPUT_TAIL_MAX characters, so no
//   history is ever read whole.
// - The failures to read a project's base (`scanFailures`): columns of its `work_projects` row, so its lead is told
//   once per outage whichever instance scans, and at most once in OUTAGE_GAP_MS (./store.ts `scanFailed`). The hub
//   starts that wait again at each failure, so an outage that begins within an hour of another is never told there.
// - Whether git on a machine reaches GitHub (`down`, and the link's own flag): one column of the machine's link row,
//   changed under that row's lock (./seams.ts `githubReached`), so the agents running there are told once
//   (`githubReach`) whichever instances scan.
// - What a pass found of each machine, gathered in a map over all its scans, where an answer from any of a machine's
//   repos counts over another's failure. Here each scan is a job of its own, so a scan that reaches GitHub says so
//   at once, and one whose git fails as offline only has the machine asked: the job `tasks.reach`, an outside job
//   keyed per machine, asks its other GitHub repos with one `ls-remote` each until one answers (REACH_ASKS of them
//   at most), and calls it down when none does. One repo that fails beside another that answers never tells the
//   agents anything.
// - Its probe of the machines no scan asked (`askTheRest`), while they have running agents or were found down: the
//   pass queues `tasks.reach` for each machine found down, and for each with running agents that is the first root
//   of no GitHub scope (a scan asks its scope's first root, and the next only when that one doesn't answer).
//
// What the hub has none of:
// - A base every bot of which is in the archive isn't read. Its watch stays where it is, so a bot taken out again goes on
//   from there.
// - A repo that only bots on fleetd's own computers work in has no checkout on any machine to run git in. One on GitHub
//   is read as the team's App (`Scanner.scanApp`), at the same pace: one conditional read a pass, which GitHub doesn't
//   count while nothing landed. One on GitCafe or Origin isn't read.
import { prUrl as hostPrUrl, repoOfKey } from "fleetd/shared/git_host";
import type { Change, Claim, LandingRoute, ProjectRef, Task } from "fleetd/contracts";
import { trainLine } from "fleetd/hub/api/lead_lines";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { isLine, isWorkPath } from "fleetd/hub/work/view";
import { redact } from "fleetd/shared/redact";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { jsPrefix } from "fleetd/shared/text";
import { addJob, append, failure, type Job, type JobHandler, outsideJob, type Service, type Tx } from "../../area.ts";
import { type BaseReads, landedSince, NO_COMMIT, type Push } from "../../github/base_reads.ts";
import { GithubError, rateLimitedUntil, unanswered } from "../../github/index.ts";
import { holdLanding, tellLandings, wakeLead } from "../../leads/lead_wakes.ts";
import * as changes from "../../train/records.ts";
import { runsOn } from "../github_reach.ts";
import { BIND_JOB, git } from "./bind.ts";
import {
  claimMatch,
  type Commit,
  COMMIT_FORMAT,
  cutLines,
  type FetchError,
  fetchError,
  type GitOut,
  gitOk,
  type Landing,
  LANDING_PATHS_MAX,
  landingEvent,
  LOCK_RETRY_MS,
  lsRemoteSha,
  MERGED_CHANGES,
  MERGED_LOOKBACK_MS,
  type MergedPull,
  MERGING_GRACE_MS,
  onGithub,
  originOf,
  OUTPUT_TAIL_MAX,
  parseCommit,
  prUrl,
  rewriteKey,
  SCAN_EVERY_MS,
  SCAN_MAX,
  scanFailedLine,
  unsureLine,
  wakeLine,
} from "fleetd/hub/work/landing_rules";
import { end, renew } from "./ledger.ts";
import { sameScope, type WorkScope } from "./rules.ts";
import { taskById, type WorkNode } from "./seams.ts";
import * as store from "./store.ts";

export const PASS_JOB = "tasks.landings";
export { SCAN_JOB } from "./store.ts";
export const REACH_JOB = "tasks.reach";
/** How many of a machine's repos one ask of it tries: its git is offline for all of GitHub or for none. */
const REACH_ASKS = 3;

/**
 * Starts the team's pass unless one is queued or under way (the follower's row names its job, and the job still
 * exists), when the team has a project: its first a pass's time from now, as the hub's. The caller holds the
 * follower's row (./follow.ts).
 */
export async function startPass(tx: Tx): Promise<void> {
  const [project] = await tx`select 1 from projects limit 1`;
  if (!project) return;
  const [row] = await tx<{ live: boolean }[]>`select exists (select 1 from jobs where job_id = f.pass_job) as live from work_follow f for update`;
  if (!row || row.live) return;
  const jobId = await addJob(tx, PASS_JOB, {}, SCAN_EVERY_MS / 1000);
  await tx`update work_follow set pass_job = ${jobId}`;
}

/** Queues a bind of the machine's projects, due in `dueInSeconds`, unless one is queued already. */
export async function queueBind(tx: Tx, machineId: string, dueInSeconds = 0): Promise<void> {
  const [queued] = await tx`select 1 from jobs where kind = ${BIND_JOB} and data ->> 'machineId' = ${machineId} and (leased_until is null or leased_until < now()) limit 1`;
  if (!queued) await addJob(tx, BIND_JOB, { machineId }, dueInSeconds);
}

/**
 * Queues the machine's ask whether git there reaches GitHub, unless one is queued already. `but`: the scope a scan
 * just found failing there, which is not asked again.
 */
async function queueReach(tx: Tx, machineId: string, but?: WorkScope): Promise<void> {
  const [queued] = await tx`select 1 from jobs where kind = ${REACH_JOB} and data ->> 'machineId' = ${machineId} and (leased_until is null or leased_until < now()) limit 1`;
  if (!queued) await addJob(tx, REACH_JOB, { machineId, ...(but ? { but } : {}) });
}

/**
 * `tasks.landings`: one pass, then the next in SCAN_EVERY_MS while the team has a project. A run of a job the
 * follower's row no longer names (a chain replaced while this one waited out its backoff) ends without one.
 */
export function passJob(node: WorkNode): JobHandler {
  return async ({ tx, clock }, job) => {
    const [row] = await tx<{ pass_job: string | null }[]>`select pass_job from work_follow for update`;
    if (row?.pass_job !== job.jobId) return;
    const machines = await tx<{ machine_id: string }[]>`select distinct machine_id from projects order by machine_id`;
    for (const { machine_id } of machines) await queueBind(tx, machine_id);
    const scopes = await store.scopes(tx);
    for (const scope of scopes) await store.queueScan(tx, scope);
    await askTheRest(tx, node, scopes, clock.now());
    const next = machines.length > 0 ? await addJob(tx, PASS_JOB, {}, SCAN_EVERY_MS / 1000) : null;
    await tx`update work_follow set pass_job = ${next}`;
  };
}

/**
 * Has each machine asked whether git there reaches GitHub that was found down, or that the pass's scans don't ask
 * while it has running agents: else its agents would never hear that GitHub is down, or that it is back. One found
 * down is asked whatever its scans do: a scan whose git fails for another reason says nothing of GitHub.
 */
async function askTheRest(tx: Tx, node: WorkNode, scopes: WorkScope[], nowMs: number): Promise<void> {
  const scanned = new Set<string>();
  const machines = new Set<string>();
  for (const scope of scopes) {
    if (!onGithub(scope)) continue;
    // On fleetd's own computers no scan runs git, so none says what git there reaches.
    const roots = (await store.rootsIn(tx, scope, nowMs)).filter((r) => r.project.machineId !== RUNNER_ID);
    if (roots[0]) scanned.add(roots[0].project.machineId);
    for (const { project } of roots) machines.add(project.machineId);
  }
  for (const machine of machines) {
    if ((await node.githubDown(tx, machine)) || (!scanned.has(machine) && (await runsOn(tx, machine)))) await queueReach(tx, machine);
  }
}

/**
 * `tasks.scan`: the scope's base read once, through the first of its projects whose node answers; where none of a
 * machine of the team's does, for those on fleetd's own computers, as the team's App.
 */
export function scanJob(node: WorkNode) {
  return outsideJob(
    async ({ team, service, clock }, job) => {
      const scope = job.data as WorkScope;
      // Before the first ask: what lands while a read is failing is of the watch it begins.
      const started = clock.now();
      const roots = await service.db.transaction(team, async (tx) => {
        await store.watchFailing(tx, scope, NO_COMMIT);
        return store.rootsIn(tx, scope, started);
      });
      let read = false;
      const hosted = roots.filter((r) => r.project.machineId === RUNNER_ID).map((r) => r.project);
      // Whether git on each machine this scan asked reached GitHub: one answer from it is enough.
      const reach = new Map<string, boolean>();
      for (const { project, root } of roots) {
        try {
          const scanner = new Scanner(service, team, node, scope, project, root, reach);
          if (project.machineId === RUNNER_ID) {
            // One read for all of them, and the last: they come after every machine's.
            await scanner.scanApp(hosted);
            read = !scanner.unread;
            break;
          }
          read = await scanner.scan();
          if (read || scanner.waits) break;
        } catch (error) {
          console.warn(`landings: scan failed: ${failure(error)}`);
          break;
        }
      }
      // The watch of a base never read starts here, so what lands from now on is told once it is.
      if (roots.length > 0 && !read) await service.db.transaction(team, (tx) => store.startWatch(tx, scope, NO_COMMIT, started));
      for (const [machine, reached] of reach) {
        try {
          if (reached) await found(service, team, node, machine, true);
          // One repo's failure isn't the machine's: its other repos are asked first, unless it is known down.
          else await service.db.transaction(team, async (tx) => ((await node.githubDown(tx, machine)) ? undefined : queueReach(tx, machine, scope)));
        } catch (error) {
          console.warn(`landings: whether GitHub answers the machine was not kept: ${failure(error)}`);
        }
      }
    },
    { key: scanKey },
  );
}

/** Keeps what was found of git on the machine reaching GitHub, and tells the agents running there when that flipped. */
async function found(service: Service, team: string, node: WorkNode, machine: string, reached: boolean): Promise<void> {
  if (await service.db.transaction(team, (tx) => node.githubReached(tx, service.clock, machine, reached))) await node.githubReach(service, team, machine, reached);
}

/**
 * `tasks.reach`: whether git on the machine reaches GitHub, asked with one `ls-remote` in a root of each of its
 * GitHub repos, REACH_ASKS at most, until one answers. Down when none does and one failed as offline (the scope of
 * `but` did, in its scan). A node that doesn't answer says nothing of GitHub.
 */
export function reachJob(node: WorkNode) {
  return outsideJob(
    async ({ team, service }, job) => {
      const { machineId, but } = job.data as { machineId: string; but?: WorkScope };
      const bound = await service.db.transaction(team, (tx) => store.boundOn(tx, machineId));
      let reached = but ? false : undefined;
      let last: WorkScope | undefined;
      let asks = 0;
      for (const { scope, root } of bound) {
        // One root of each repo and base, and not the one whose scan just failed.
        if (!onGithub(scope) || sameScope(scope, last) || sameScope(scope, but)) continue;
        if (asks++ === REACH_ASKS) break;
        last = scope;
        const out = await git(node, service, team, machineId, root, ["ls-remote", "origin", `refs/heads/${scope.base}`]);
        if (!out) return;
        if (gitOk(out)) {
          reached = true;
          break;
        }
        if (fetchError(out.out).kind === "offline") reached = false;
      }
      if (reached !== undefined) await found(service, team, node, machineId, reached);
    },
    { key: reachKey },
  );
}

/** One ask of a machine at a time; the lease is the team's own row, so another team's machine of the name is apart. */
const reachKey = (job: Job) => `tasks.reach:${(job.data as { machineId: string }).machineId}`;

/** One scan of a base at a time; the lease is the team's own row, so another team's repo of the same name is apart. */
const scanKey = (job: Job) => {
  const { repoKey, base } = job.data as WorkScope;
  return `tasks.scan:${repoKey}\n${base}`;
};

/** Notes whether git on `machine` reached GitHub: an answer from any of its repos counts over another's failure. */
function note(reach: Map<string, boolean>, machine: string, reached: boolean): void {
  reach.set(machine, (reach.get(machine) ?? reached) || reached);
}

/** git's or a host's words for the log, with nothing in them that names a repo, a folder or a login. */
const unnamed = (why: string) => jsPrefix(redact(why).replace(/'[^']*'|"[^"]*"|\S*[/@\\]\S*/g, "…"), 200);

/** Why GitHub's API gave no answer to use: "refused" is its word, the others pass. */
function notRead(error: GithubError): FetchError {
  const kind = unanswered(error) ? "unanswered" : rateLimitedUntil(error) !== undefined ? "rate_limited" : "refused";
  return { kind, why: kind === "refused" ? error.message : kind };
}

/** What a bot that comes to a base already failing for a reason that lasts hears of it, after what this scan met. */
const earlier = ({ base }: WorkScope, kind: FetchError["kind"]): string => {
  const was: Partial<Record<FetchError["kind"], string>> = {
    gone: "the folder didn't exist there",
    no_app: "fleetd's GitHub App didn't reach the repo",
    no_branch: `the repo had no branch ${base}`,
    refused: "GitHub refused fleetd's GitHub App",
  };
  return ` When it was last checked, ${was[kind] ?? "git there had no access to the repo"}.`;
};

/** What one scan of a base read once and reuses for each commit. */
type Context = {
  projects: ProjectRef[];
  /** The scope's repo as fleetd names it, on a host it knows: where the train's Changes are. */
  repo?: string;
  merged: Change[];
  /** The train has been merging a Change on the repo for under MERGING_GRACE_MS: a commit not recorded yet waits. */
  merging: boolean;
  pulls?: MergedPull[];
  /** GitHub's history of the base's pushes, newest first: null when it doesn't say. */
  pushes?: Push[] | null;
  /** The base's first-parent commits from the first one asked for (`lineOf`), oldest first. */
  line?: string[];
};

/** A commit read for a landing. `mergedMs`: when its PR was merged, where the host said. */
type Read = { landing: Landing; rewriteKey: string; body: string; mergedMs?: number };

class Scanner {
  /** This scan said why the base wasn't read. */
  unread = false;
  /** GitHub doesn't answer the App now: it wouldn't for the base's other checkouts either, so none asks again. */
  waits = false;

  constructor(
    private readonly service: Service,
    private readonly team: string,
    private readonly node: WorkNode,
    private readonly scope: WorkScope,
    private readonly project: ProjectRef,
    private readonly root: string,
    private readonly reach: Map<string, boolean>,
  ) {}

  private git(args: string[], repo?: string): Promise<GitOut | undefined> {
    return git(this.node, this.service, this.team, this.project.machineId, this.root, args, repo);
  }

  /** Read origin with the team's token where needed. Retry only while another git holds a lock in this checkout. */
  private async remote(args: string[]): Promise<GitOut | undefined> {
    const repo = repoOfKey(this.scope.repoKey);
    let out = await this.git(args, repo);
    for (const ms of LOCK_RETRY_MS) {
      if (!out || gitOk(out) || fetchError(out.out).kind !== "busy") return out;
      await this.node.sleep(ms);
      out = await this.git(args, repo);
    }
    return out;
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.service.db.transaction(this.team, work);
  }

  private now(): number {
    return this.service.clock.now();
  }

  /** What origin lists of its branches, asked with `args`; undefined when it wasn't read, which is said. */
  private async listed(args: string[]): Promise<string | undefined> {
    const remote = await this.remote(["ls-remote", ...args]);
    if (!remote) return undefined;
    if (!gitOk(remote)) {
      await this.unreachable(remote);
      return undefined;
    }
    this.reached(true);
    return remote.out;
  }

  /** False when the base wasn't read here (from another project's root it may be). */
  async scan(): Promise<boolean> {
    const baseRef = `refs/heads/${this.scope.base}`;
    const watch = await this.tx((tx) => store.watch(tx, this.scope));
    // For a base never read, every branch: a repo with no commit yet has nothing to read, one with others has lost it.
    const never = !watch || watch.lastSha === NO_COMMIT;
    let out = await this.listed(never ? ["--heads", "origin"] : ["origin", baseRef]);
    if (out === undefined) return false;
    if (never && out.trim() === "") return true;
    let head = lsRemoteSha(out, baseRef);
    if (never && head === undefined && out.length >= OUTPUT_TAIL_MAX) {
      // More branches than the node's answer keeps.
      out = await this.listed(["origin", baseRef]);
      if (out === undefined) return false;
      head = lsRemoteSha(out, baseRef);
    }
    if (head === undefined) {
      await this.failed({ kind: "no_branch", why: "no_branch" }, [this.project]);
      return false;
    }
    if (!watch) {
      // The watch starts now: nothing older is reported.
      await this.tx((tx) => store.watchAt(tx, this.scope, head, this.now()));
      return true;
    }
    if (watch.lastSha === head) {
      await this.tx(async (tx) => {
        await store.scanOk(tx, this.project);
        await tellLandings(tx, this.service.clock, this.scope);
      });
      return true;
    }
    const fetched = await this.remote(["fetch", "--no-tags", "--quiet", "origin", `+${baseRef}:refs/remotes/origin/${this.scope.base}`]);
    if (!fetched) return false;
    if (!gitOk(fetched)) {
      await this.unreachable(fetched);
      return false;
    }
    const cx = await this.tx((tx) => this.context(tx));
    let last = watch.lastSha;
    let missing = false;
    // For a watch a failed first read began.
    let first: string[] | undefined;
    if (last === NO_COMMIT) {
      const found = await this.sinceFailed(head, watch.sinceMs, cx);
      if (!found) return false;
      [first, missing] = [found.shas, found.unsure];
    }
    await this.tx((tx) => store.scanOk(tx, this.project));
    let read = 0;
    while (read < SCAN_MAX) {
      const listed: [string[], boolean] | undefined = first ? [first.slice(0, SCAN_MAX), false] : await this.newCommits(last, head, watch.sinceMs);
      if (!listed) return false;
      const [shas, rewritten] = listed;
      if (shas.length === 0) {
        await this.moveTo(head, cx, missing ? watch.sinceMs : undefined);
        await this.tell();
        break;
      }
      for (const sha of shas) {
        const one = await this.read(sha, cx);
        if (!one) return false;
        // Likely the train's own merge, not recorded yet: the next scan reads it again.
        if (cx.merging && one.landing.route !== "train") {
          await this.tell();
          return true;
        }
        const landedMs = await this.landedMs(one, cx, () => this.lineOf(sha, head, cx));
        if (landedMs === undefined) return false;
        await this.land(one, cx, rewritten, landedMs, missing ? watch.sinceMs : undefined);
        missing = false;
        last = sha;
        read++;
      }
      // More than one scan reads: the next goes on from the last recorded.
      if (first && read === first.length) last = head;
      first = undefined;
    }
    return true;
  }

  /**
   * The base read as the team's App, for `projects`, the bots on fleetd's own computers whose work lands there: what
   * `scan` does with git, with GitHub's own comparison in place of a fetch. A repo of another host isn't read, which is said.
   */
  async scanApp(projects: ProjectRef[]): Promise<void> {
    const repo = repoOfKey(this.scope.repoKey);
    if (repo === undefined || !onGithub(this.scope)) return await this.failed({ kind: "not_read", why: "not_read" }, projects);
    // Before the first ask: what lands while GitHub is still answering is of this watch.
    const started = this.now();
    try {
      const app = await this.node.app(this.service, this.team, repo);
      if (!app) return await this.failed({ kind: "no_app", why: "no_app" }, projects);
      const head = await app.tip(this.scope.base);
      const watch = await this.tx((tx) => store.watch(tx, this.scope));
      // A repo with no commit yet has nothing to read; one that had one lost the branch.
      if (head === null && (!watch || watch.lastSha === NO_COMMIT)) return;
      if (!head) return await this.failed({ kind: "no_branch", why: "no_branch" }, projects);
      let more = false;
      if (watch && watch.lastSha !== head) {
        const { commits, rewritten, unsure } = await app.since(this.scope.base, watch.lastSha, head, watch.sinceMs);
        const line = commits.map((c) => c.sha);
        const recorded = await this.tx((tx) => store.landed(tx, this.scope, line));
        const fresh = commits.filter((c) => !recorded.has(c.sha));
        const cx = await this.tx((tx) => this.context(tx));
        let missing = unsure;
        for (const commit of fresh.slice(0, SCAN_MAX)) {
          const one = await this.landingOf(commit, await app.paths(commit.sha), cx);
          // Likely the train's own merge, not recorded yet: the next scan reads it again.
          if (cx.merging && one.landing.route !== "train") return await this.tell();
          const landedMs = await this.landedMs(one, cx, async () => line.slice(line.indexOf(commit.sha)), app);
          if (landedMs === undefined) return;
          await this.land(one, cx, rewritten, landedMs, missing ? watch.sinceMs : undefined);
          missing = false;
        }
        // The rest at the next scan, from the last one recorded.
        more = fresh.length > SCAN_MAX;
        if (!more) await this.moveTo(head, cx, missing ? watch.sinceMs : undefined);
      } else if (!watch) await this.tx((tx) => store.watchAt(tx, this.scope, head, started));
      await this.tx(async (tx) => {
        for (const project of projects) await store.scanOk(tx, project);
        if (!more) await tellLandings(tx, this.service.clock, this.scope);
      });
    } catch (error) {
      if (!(error instanceof GithubError)) throw error;
      await this.failed(notRead(error), projects);
    }
  }

  /** Tells the scope's leads what this read found landed, with what the ones before it left untold. */
  private tell(): Promise<void> {
    return this.tx((tx) => tellLandings(tx, this.service.clock, this.scope));
  }

  /** Moves the watch to `head`. `unsureSinceMs`: as `land`'s. */
  private moveTo(head: string, cx: Context, unsureSinceMs: number | undefined): Promise<void> {
    return this.tx(async (tx) => {
      await store.watchAt(tx, this.scope, head, this.now());
      await this.unsure(tx, cx, unsureSinceMs);
    });
  }

  /**
   * Tells every lead on the scope that what landed since `sinceMs` may not all be recorded, in the transaction that
   * moves the watch off the commit it couldn't be read from: once.
   */
  private async unsure(tx: Tx, cx: Context, sinceMs: number | undefined): Promise<void> {
    if (sinceMs === undefined) return;
    for (const project of cx.projects) {
      console.warn(`landings: what landed since ${isoMs(sinceMs)} may not all be recorded project=${project.projectId}`);
      await holdLanding(tx, this.service.clock, project, this.scope, { unsure: unsureLine(this.scope, isoMs(sinceMs)) });
    }
  }

  /** Git on this project's machine can't read the base. */
  private async unreachable(out: GitOut): Promise<void> {
    const error = fetchError(out.out);
    if (error.kind === "offline") this.reached(false);
    await this.failed(error, [this.project]);
  }

  /** The base wasn't read for `projects`: the log says of what kind, and the leads at work in each are told once, with why. */
  private async failed(error: FetchError, projects: ProjectRef[]): Promise<void> {
    this.unread = true;
    const line = scanFailedLine(this.scope, this.project.machineId, this.root, error);
    const said = error.kind === "other" || error.kind === "not_run" || error.kind === "refused" ? ` (${unnamed(error.why)})` : "";
    for (const project of projects) console.warn(`landings: the base was not read project=${project.projectId}: ${error.kind}${said}`);
    await this.tx(async (tx) => {
      const told = new Map<string, { bot: ProjectRef; text: string }>();
      for (const project of projects) {
        const { bots, before } = await store.scanFailed(tx, project, error, this.now());
        const text = before ? line + earlier(this.scope, before) : line;
        for (const bot of bots) told.set(store.botKey(bot), { bot, text });
      }
      for (const { bot, text } of told.values()) await wakeLead(tx, this.service.clock, bot, trainLine(text));
    });
  }

  /** Notes whether git on this project's machine reached GitHub, for a scope there. */
  private reached(reached: boolean): void {
    if (onGithub(this.scope)) note(this.reach, this.project.machineId, reached);
  }

  private async context(tx: Tx): Promise<Context> {
    const projects = await store.projectsIn(tx, this.scope);
    const repo = repoOfKey(this.scope.repoKey);
    if (repo === undefined) return { projects, merged: [], merging: false };
    const now = this.now();
    return {
      projects,
      repo,
      merged: await changes.list(tx, { repo, state: "merged", limit: MERGED_CHANGES }),
      merging: (await changes.inTrain(tx, repo, ["merging"])).some((c) => {
        const at = parseMs(c.updatedAt);
        return at !== undefined && now - at < MERGING_GRACE_MS;
      }),
    };
  }

  /**
   * The base's first-parent commits after `last` that aren't recorded yet, oldest first, as many as the node's output
   * kept, and whether the base was rewritten. Undefined when the node didn't answer.
   */
  private async newCommits(last: string, head: string, sinceMs: number): Promise<[string[], boolean] | undefined> {
    const ancestor = await this.git(["merge-base", "--is-ancestor", last, head]);
    if (!ancestor) return undefined;
    let range: string;
    if (gitOk(ancestor)) range = `${last}..${head}`;
    else {
      // Rewritten: the new line from where it left the old one, if git still has the old one; never older than the watch.
      const fork = await this.git(["merge-base", last, head]);
      const forkSha = fork && gitOk(fork) ? fork.out.trim() : undefined;
      range = forkSha !== undefined && forkSha.length === head.length ? `${forkSha}..${head}` : head;
    }
    const args = ["rev-list", "--first-parent", range];
    if (!gitOk(ancestor)) args.push(`--since=${Math.floor(sinceMs / 1000)}`);
    const listed = await this.git(args);
    if (!listed) return undefined;
    if (!gitOk(listed)) return [[], false];
    // Newest first, so the tail the node kept is the oldest; a cut first line is shorter than a sha.
    const shas = listed.out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length === head.length && /^[0-9a-fA-F]+$/.test(l))
      .reverse();
    const recorded = await this.tx((tx) => store.landed(tx, this.scope, shas));
    return [shas.filter((sha) => !recorded.has(sha)), !gitOk(ancestor)];
  }

  /** The landing `sha` is, with its route and links; undefined when the node didn't answer. */
  private async read(sha: string, cx: Context): Promise<Read | undefined> {
    // The body first: when the node keeps only the tail, the fields after it are whole.
    const header = await this.git(["show", "-s", COMMIT_FORMAT, sha]);
    if (!header) return undefined;
    const commit = parseCommit(header.out);
    if (!commit) return undefined;
    let paths: string[] = [];
    const parent = commit.parents[0];
    if (parent !== undefined) {
      const diff = await this.git(["diff", "--name-only", "--no-renames", parent, sha]);
      if (!diff) return undefined;
      if (gitOk(diff)) paths = cutLines(diff.out);
    }
    return await this.landingOf(commit, paths, cx);
  }

  /** The landing `commit` is, with its route and links. */
  private async landingOf(commit: Commit, paths: string[], cx: Context): Promise<Read> {
    const origin = originOf(commit.subject, commit.body);
    let mergedMs: number | undefined;
    let change = cx.merged.find((c) => c.mergedSha === commit.sha);
    let route: LandingRoute = change ? "train" : origin.pr !== undefined ? "pr_outside" : "direct_push";
    if (cx.repo !== undefined) {
      const repo = cx.repo;
      if (origin.head === undefined || origin.pr === undefined) {
        let pull = (await this.pulls(repo, cx)).find((p) => origin.pr === p.number || p.mergeSha?.toLowerCase() === commit.sha);
        // One the message names may have been merged elsewhere, or as another commit.
        let own = pull !== undefined && this.mergedAs(pull, commit.sha);
        if (!pull && route === "direct_push") {
          // A rebase merge's earlier commits: the host names only its last one as the merge commit.
          pull = ((await this.node.mergedPullsOf(this.service, this.team, repo, commit.sha)) ?? []).find((p) => p.base === this.scope.base);
          own = true;
        }
        if (pull) {
          if (own) mergedMs = parseMs(pull.mergedAt);
          origin.pr = pull.number;
          origin.head ??= pull.head;
          origin.host ??= "github";
          if (route === "direct_push") route = "pr_outside";
        }
      }
      if (!change && origin.pr !== undefined) {
        const pr = origin.pr;
        change = await this.tx((tx) => changes.latestFor(tx, repo, pr));
        if (change?.state === "merged") route = "train";
      }
    }
    const head = origin.head ?? change?.branch;
    let task: Task | undefined;
    try {
      const taskId = change?.taskId;
      if (taskId !== undefined) task = await this.tx((tx) => taskById(tx, taskId));
      else if (head !== undefined) task = await this.tx((tx) => store.taskOnBranch(tx, cx.projects, head));
    } catch {}
    // A host beside GitHub words its merges as GitHub does, so which one it is comes from the repo, not the message.
    const other = cx.repo !== undefined && !onGithub(this.scope) ? cx.repo : undefined;
    const prUrlOf = origin.pr === undefined ? undefined : other !== undefined ? hostPrUrl(other, origin.pr) : prUrl(this.scope.repoKey, origin.host, origin.pr);
    const email = jsPrefix(commit.email, 200);
    const landing: Landing = {
      repoKey: this.scope.repoKey,
      base: this.scope.base,
      sha: commit.sha,
      at: isoMs(commit.atSecs * 1000),
      seenAt: isoMs(this.now()),
      route,
      ...(origin.pr !== undefined && origin.pr >= 1 ? { prNumber: origin.pr } : {}),
      ...(prUrlOf !== undefined ? { prUrl: prUrlOf } : {}),
      ...(head !== undefined && isLine(head, 250) ? { headBranch: head } : {}),
      subject: jsPrefix(commit.subject, 300),
      ...(isLine(email, 200) ? { authorEmail: email } : {}),
      paths: paths.filter(isWorkPath).slice(0, LANDING_PATHS_MAX),
      ...(change ? { changeId: change.changeId } : {}),
      ...(task ? { taskId: task.taskId } : {}),
      claimIds: [],
    };
    return { landing, rewriteKey: rewriteKey(commit), body: commit.body, ...(mergedMs !== undefined ? { mergedMs } : {}) };
  }

  /** The repo's PRs merged lately, asked for once a scan. */
  private async pulls(repo: string, cx: Context): Promise<MergedPull[]> {
    return (cx.pulls ??= (await this.node.mergedPulls(this.service, this.team, repo, this.now() - MERGED_LOOKBACK_MS)) ?? []);
  }

  /** The PR was merged into this base as the commit. */
  private mergedAs(pull: MergedPull, sha: string): boolean {
    return pull.base === this.scope.base && pull.mergeSha?.toLowerCase() === sha;
  }

  /**
   * When the commit reached the base, asked only for one that would end a claim: the claims made later are of work begun
   * since, on a branch used again. Its PR's merge says it, else GitHub's history of the base's pushes. Where neither
   * does, when it was made: a claim made after that may be of new work, so it is left alone.
   * `lineOf`: the base's first-parent commits from it on. `app`: the base as this scan reads it, which fails when
   * GitHub doesn't answer now. Undefined when the node didn't answer.
   */
  private async landedMs({ landing, body, mergedMs }: Read, cx: Context, lineOf: () => Promise<string[] | undefined>, app?: BaseReads): Promise<number | undefined> {
    // git's and the hosts' times are in whole seconds: to the end of each.
    if (mergedMs !== undefined) return mergedMs + 999;
    const now = this.now();
    const claims = await this.tx((tx) => store.activeIn(tx, this.scope));
    if (!claims.some((c) => claimMatch(c, landing, body)?.ends !== undefined)) return now;
    // A message that names its PR and branch had nothing to look up until here.
    const merged = cx.repo !== undefined && landing.prNumber !== undefined ? (await this.pulls(cx.repo, cx)).find((p) => this.mergedAs(p, landing.sha)) : undefined;
    const mergedAt = merged && parseMs(merged.mergedAt);
    if (mergedAt !== undefined) return mergedAt + 999;
    const made = (parseMs(landing.at) ?? 0) + 999;
    if (cx.pushes === undefined) {
      const pushes = app ? await app.pushes(this.scope.base) : await this.pushes(cx);
      cx.pushes = Array.isArray(pushes) ? pushes : null;
    }
    if (!cx.pushes?.length) return made;
    const line = await lineOf();
    if (!line) return undefined;
    // The first push that left the base at the commit, or at one after it.
    const on = new Set(line);
    const pushed = cx.pushes.findLast((p) => on.has(p.after.toLowerCase()));
    // One that found it there already is only the oldest GitHub still lists.
    if (!pushed || on.has(pushed.before.toLowerCase())) return made;
    return (parseMs(pushed.timestamp) ?? 0) + 999;
  }

  /** The base's first-parent commits from `sha` to `head`, oldest first; undefined when the node didn't answer. */
  private async lineOf(sha: string, head: string, cx: Context): Promise<string[] | undefined> {
    if (!cx.line) {
      const line = await this.firstParents(`${sha}..${head}`);
      if (!line) return undefined;
      cx.line = [sha, ...line.map((c) => c.sha)];
    }
    return cx.line.slice(cx.line.indexOf(sha));
  }

  /** The first-parent commits of `range`, oldest first, with when each was made; undefined when the node didn't answer. */
  private async firstParents(range: string, ...only: string[]): Promise<{ sha: string; atSecs: number }[] | undefined> {
    const line: { sha: string; atSecs: number }[] = [];
    // As many at a time as the node's answer keeps: a time, a sha of up to 64 and two separators each.
    const each = Math.floor(OUTPUT_TAIL_MAX / 78);
    for (let read = each; read === each; ) {
      const listed = await this.git(["rev-list", "--first-parent", "--timestamp", `--max-count=${each}`, `--skip=${line.length}`, ...only, range]);
      if (!listed || !gitOk(listed)) return undefined;
      const rows = listed.out.split("\n").filter(Boolean).map((row) => row.trim().split(" "));
      line.push(...rows.map(([at, sha]) => ({ sha: sha!, atSecs: Number(at) })));
      read = rows.length;
    }
    return line.reverse();
  }

  /**
   * What landed on a base never read since its first read failed, as git here lists it by GitHub's history of its
   * pushes. Undefined when the node didn't answer, or GitHub doesn't now, which is said: the watch stays where it is,
   * so a later scan finds it all.
   */
  private async sinceFailed(head: string, sinceMs: number, cx: Context): Promise<{ shas: string[]; unsure: boolean } | undefined> {
    const pushes = await this.pushes(cx);
    if (pushes instanceof GithubError) {
      const error = notRead(pushes);
      if (error.kind !== "refused") {
        this.waits = true;
        await this.failed(error, [this.project]);
        return undefined;
      }
    }
    cx.pushes = Array.isArray(pushes) ? pushes : null;
    let silent = false;
    const listed = async (range: string, ...only: string[]) => {
      const line = await this.firstParents(range, ...only);
      silent ||= line === undefined;
      return line ?? [];
    };
    const { commits, unsure } = await landedSince(cx.pushes ?? [], sinceMs, {
      after: async (sha) => {
        const on = await this.git(["merge-base", "--is-ancestor", sha, head]);
        silent ||= on === undefined;
        // 1: on another line. Else git here doesn't have it.
        return on && (gitOk(on) || on.code === 1) ? { commits: await listed(`${sha}..${head}`), on: gitOk(on) } : undefined;
      },
      dated: (sha = head) => listed(sha, `--since=${Math.floor(sinceMs / 1000)}`),
    });
    if (silent) return undefined;
    const shas = commits.map((c) => c.sha);
    const recorded = await this.tx((tx) => store.landed(tx, this.scope, shas));
    return { shas: shas.filter((sha) => !recorded.has(sha)), unsure };
  }

  /** GitHub's history of the base's pushes, for a base git on a machine reads: its error when it gave none, undefined when GitHub can't be asked. */
  private async pushes({ repo }: Context): Promise<Push[] | GithubError | undefined> {
    if (repo === undefined || !onGithub(this.scope)) return undefined;
    try {
      return await (await this.node.app(this.service, this.team, repo))?.pushes(this.scope.base);
    } catch (error) {
      if (!(error instanceof GithubError)) throw error;
      return error;
    }
  }

  /**
   * In one transaction: records the landing and moves the watch to it, ends the claims it matches, renews those its
   * author's push goes on with, and holds a line for the scope's leads for an outside route (`tell`). A commit
   * rewritten from one already recorded (after a force push) only moves the watch. A commit recorded already, by a
   * scan before this one, ends nothing again. The scope's row is locked first, as a claim's decision does (./ledger.ts
   * says the order). Each lead's wake row comes next, before any event (`holdLanding`).
   * `landedMs`: when it reached the base; a claim made since isn't its. `unsureSinceMs`: when what landed since then couldn't all be found, which is told too.
   */
  private async land(read: Read, cx: Context, rewritten: boolean, landedMs: number, unsureSinceMs?: number): Promise<void> {
    const { clock } = this.service;
    const landing = read.landing;
    await this.tx(async (tx) => {
      await store.lockScope(tx, this.scope);
      await store.watchAt(tx, this.scope, landing.sha, this.now());
      await this.unsure(tx, cx, unsureSinceMs);
      if (rewritten && (await store.rewriteOf(tx, this.scope, read.rewriteKey, landing.prNumber))) return;
      const ending: [Claim, string][] = [];
      const renewing: Claim[] = [];
      for (const claim of await store.activeIn(tx, this.scope)) {
        const m = claimMatch(claim, landing, read.body);
        if (m?.renews) renewing.push(claim);
        else if (m?.ends !== undefined && (parseMs(claim.createdAt) ?? 0) <= landedMs) ending.push([claim, m.ends]);
      }
      landing.claimIds = ending.map(([c]) => c.claimId);
      if (!(await store.insertLanding(tx, landing, read.rewriteKey))) return;
      if (landing.route !== "train") for (const project of cx.projects) await holdLanding(tx, clock, project, this.scope, { line: wakeLine(landing) });
      const how = landing.route === "train" ? "landed by the merge train" : landing.route === "pr_outside" ? "merged without the merge train" : `pushed straight to ${landing.base}`;
      await append(tx, clock, {
        at: isoMs(this.now()),
        type: "work.landed",
        machineId: this.project.machineId,
        projectId: this.project.projectId,
        summary: [...`${landing.sha.slice(0, 7)} ${how}: ${landing.subject}`].slice(0, 200).join(""),
        data: landingEvent(landing),
      });
      const short = landing.sha.slice(0, 7);
      for (const [claim, why] of ending) await end(tx, clock, claim.claimId, "landed", `${short} landed on ${landing.base}: ${why}`, landing.sha);
      for (const claim of renewing) await renew(tx, clock, claim.claimId);
    });
  }
}
