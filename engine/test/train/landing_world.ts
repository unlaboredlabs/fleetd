// Drive the service's own review, queue and merge jobs. Advance the test clock and Postgres job deadlines
// together whenever nothing is due. The GitHub side of a restart keeps its branches, checks and PRs.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Change, ProjectSettingsGetOutput, KnownLanding } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { prUrl } from "fleetd/shared/git_host";
import type { Instance } from "../../src/instance.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { MERGE_MODE, REVIEW_TASKS, WHO_MERGES } from "../../src/train/host.ts";
import { choice } from "../../src/train/how_lands.ts";
import { handIn, ready } from "../../src/train/hand_in.ts";
import { withOwn } from "../../src/train/own_host.ts";
import { runOf } from "../../src/train/plan.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { AREAS, instance, mcpClient, personKey, type TestDb } from "../harness.ts";
import { GitStandin } from "./git_standin.ts";
import { allowLanding, seedTrainTeam, simulated } from "./standin.ts";

export const REPO = "acme/web";
const START = Date.UTC(2031, 4, 6, 7, 8, 9);

type Server = { instance: Instance; deps: TrainDeps };

export class World {
  private skipped = 0;
  private readonly root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "landing-"));
  private server!: Server;
  private dead = false;
  private readonly reviewed = new Set<string>();
  private checkedMs = 0;
  readonly now = () => START + this.skipped;
  /** What the writers were told. */
  readonly told: string[] = [];
  /** Every call to the git host, in order: its method and what it was asked. */
  readonly calls: string[] = [];
  /** Runs before and after each call to the git host, where a test makes the server die. */
  onCall?: (at: string, server: string) => void | Promise<unknown>;
  readonly host: GitStandin;
  private readonly teamName = `landing${crypto.randomUUID().slice(0, 6)}`;
  private client?: Awaited<ReturnType<typeof mcpClient>>;
  teamId!: string;
  private projectRef!: { machineId: string; projectId: string };
  private author!: string;
  private workstreamId!: string;
  private readonly repos = new Map<string, GitStandin>();

  private constructor(readonly db: TestDb, checkMs: number) {
    this.host = new GitStandin(this.root, REPO, this.now, checkMs);
    this.repos.set(REPO, this.host);
  }
  static async make(db: TestDb, { checkMs = 0, mergeMode = "test_first" } = {}): Promise<World> {
    const w = new World(db, checkMs);
    await w.host.init({ "README.md": "start\n", "shared.txt": "one\ntwo\nthree\n" });
    await w.start("one");
    const seeded = await seedTrainTeam(db, w.server.instance, { now: w.now }, w.teamName, { merges: "fleetd", mergeMode });
    w.teamId = seeded.teamId;
    w.projectRef = seeded.projectRef;
    w.author = seeded.author;
    w.workstreamId = seeded.workstreamId;
    await db.admin`update tasks set data = data || ${{ branch: "agent" }}::jsonb where team_id = ${w.teamId} and data ->> 'taskId' = ${w.author}`;
    // The default branch, as the train's look at main's CI has it.
    await db.admin`insert into train_main_ci (team_id, repo, base) values (${w.teamId}, ${REPO}, 'main') on conflict (team_id, repo) do update set base = 'main'`;
    return w;
  }

  get service() { return this.server.instance.service; }
  get httpPort() { return this.server.instance.httpPort; }

  async addRepo(repo: string): Promise<GitStandin> {
    const host = new GitStandin(join(this.root, repo), repo, this.now, this.host.checkMs);
    await host.init({ "README.md": "another repo\n" });
    this.repos.set(repo, host);
    return host;
  }

  /** A person using the real settings calls. Only the repo facts come from the stand-in. */
  async admin() {
    if (this.client) return this.client;
    const { service, httpPort } = this;
    const offered = choice(service);
    offered.offered = true;
    offered.reads = { facts: async (_s, _t, repo) => {
      const host = this.repos.get(repo)!;
      return { base: "main", rules: [], landRules: [], archived: false, files: host.workflows, required: host.requires };
    } };
    await service.db.transaction(this.teamId, async (tx) => {
      for (const repo of this.repos.keys()) {
        const name = repo.split("/")[1]!;
        await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
          values ('m1', 'p1', ${name}, 'm1', ${repo === REPO ? "p1" : name}, ${"github.com/" + repo}, 'main')`;
      }
    });
    this.client = await mcpClient([httpPort], this.teamName, await personKey(this.db, this.teamId, "Ada", "p_ada"));
    return this.client;
  }

  async landing(how?: KnownLanding) {
    const client = await this.admin();
    const result = await client.call<ProjectSettingsGetOutput>(how ? "project_settings_set" : "project_settings_get",
      how ? { ...this.projectRef, landing: { repo: REPO, how } } : this.projectRef);
    return Object.fromEntries(result.settings.landing!.map((entry) => [entry.repo, entry.how]));
  }

  private async start(name: string): Promise<void> {
    /** The host's methods, each telling the test before and after. */
    const heard = <T extends "github" | "own">(port: T): GitStandin[T] =>
      Object.fromEntries(
        Object.keys(this.host[port]).map((method) => [method, async (...args: unknown[]) => {
          if (this.dead) throw new Error("server stopped");
          this.calls.push(`${method} ${JSON.stringify(args.slice(2))}`);
          await this.onCall?.(`before ${method}`, name);
          const host = this.repos.get(args[2] as string);
          if (!host) throw new Error("Unknown repo " + args[2]);
          const call = host[port][method as keyof GitStandin[T]];
          const answer = await (call as (...a: unknown[]) => Promise<unknown>)(...args);
          await this.onCall?.(`after ${method}`, name);
          return answer;
        }]),
      ) as GitStandin[T];
    // A crash between recording an outstanding write and sending it must be recoverable too.
    this.host.beforeAdvance = () => this.onCall?.("before updateRefs", name);
    const deps: TrainDeps = {
      host: { ...simulated, githubRepos: async () => [...this.repos.keys()], whoMerges: WHO_MERGES, mergeMode: MERGE_MODE, branchPrefix: async () => "agent-" },
      github: withOwn(heard("github"), heard("own")),
      reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, _task, text) => void this.told.push(text) },
    };
    const train = trainArea(deps, {
      github: {
        defaultBranch: async () => "main", checkRuns: async () => [], shaRunEvents: async () => [],
        rerunJob: async () => {}, rerunFailedJobs: async () => {}, jobLog: async () => "",
        scheduledRuns: async () => [], runJobs: async () => [], commitsSince: async () => ({ commits: [], total: 0 }),
        mergedPulls: async () => [], mergedBy: async () => undefined,
      },
      settings: async () => ({ fastChecks: [], afterMerge: [] }),
      reverts: {
        pull: async () => ({ base: { ref: "main" }, title: "", body: "" }),
        compare: async () => ({ base: "main", mergeBaseAt: START, files: [] }), history: async () => [], commitFiles: async () => [],
      },
    });
    const areas = AREAS.map((area) => area.name === "train" ? train : area);
    const made = await instance(this.db, `${name}-${crypto.randomUUID().slice(0, 8)}`, { clock: { now: this.now }, areas });
    allowLanding(made);
    this.server = { instance: made, deps };
  }

  /** Cut off the interrupted job's access to both GitHub and Postgres, including its error handling.
   * Let it unwind so the test leaves no listeners, connections or job renewal timers behind. */
  die(): never {
    this.dead = true;
    const stopped = (): never => { throw new Error("server stopped"); };
    this.server.instance.service.db.transaction = stopped;
    return stopped();
  }
  private async restart(): Promise<void> {
    await this.server.instance.stop();
    // Expire the dead instance's leases. Leave started_at intact for the real job recovery path.
    await this.db.admin`delete from leases where team_id = ${this.teamId}`;
    await this.db.admin`update jobs set leased_until = null, claim = null where team_id = ${this.teamId}`;
    this.dead = false;
    await this.start("two");
  }

  private async ask<T>(call: (server: Server) => Promise<T>): Promise<T> {
    try {
      return await call(this.server);
    } catch (error) {
      if (!this.dead) throw error;
      await this.restart();
      return await call(this.server);
    }
  }

  /** A writer pushes `files` on `branch`, cut from `from` (main as it is). */
  async write(branch: string, files: Record<string, string | null>, from?: string): Promise<string> {
    const sha = await this.host.commit(from ?? (await this.host.tip("main")), files, `work on ${branch}`);
    await this.host.push(branch, sha);
    return sha;
  }
  /** A writer hands in a branch and the service chooses how it lands. */
  async ready(branch: string, title: string, repo = REPO): Promise<string> {
    const input = { repo, branch, title, base: "main", body: "", taskId: this.author };
    return (await this.ask(({ instance, deps }) => ready(deps, instance.service, this.teamId, this.projectRef, input))).changeId;
  }
  /** A direct submission through the service. */
  async direct(branch: string, title: string, { base = "main", body = "" } = {}): Promise<string> {
    const input = { repo: REPO, branch, title, base, body, taskId: this.author };
    return (await this.ask(({ instance, deps }) => handIn(deps, instance.service, this.teamId, this.projectRef, input))).changeId;
  }
  /** An outside contributor has no writer task. Their PR joins the same order. */
  async pr(branch: string, title: string, { host = this.host, outside = false, base = "main" } = {}): Promise<string> {
    const { service } = this.server.instance;
    const n = await host.github.openPull(service, this.teamId, host.repo, branch, base, title, "");
    return this.enqueuePr(n, host, outside);
  }
  async mergeOutside(n: number) {
    const p = this.host.pulls.get(n)!;
    p.draft = false;
    this.host.checks.get(p.head)!.doneMs = this.now();
    return this.host.github.merge(this.server.instance.service, this.teamId, REPO, n, p.head, "squash");
  }
  async enqueuePr(n: number, host = this.host, outside = false): Promise<string> {
    const input = { prUrl: prUrl(host.repo, n), ...(outside ? { workstreamId: this.workstreamId } : { taskId: this.author }) };
    return (await this.ask(({ instance: i, deps }) => enqueue(deps, i.service, this.teamId, this.projectRef, input))).changeId;
  }
  /** The lead assigns a reviewer when the train asks for one on an outside PR. */
  async plan(id: string): Promise<void> {
    const { instance: { service }, deps } = this.server;
    const pending = () => service.db.transaction(this.teamId, async (tx) => (await runOf(tx, id))?.pending);
    await this.until(async () => (await pending())?.kind === "plan");
    const { repo, prNumber, headSha } = await this.change(id);
    const lead: LeadCaller = { projectRef: this.projectRef, by: "lead:m1/p1", agent: { kind: "lead" } };
    await leadCalls(deps).review_plan!(service, this.teamId, lead, {
      repo, number: prNumber, headSha, request: (await pending())!.request, action: "plan", reviewers: [{ model: "claude-opus-5-5", effort: "high" }],
    });
  }
  async pull(id: string) {
    const { repo, prNumber } = await this.change(id);
    return this.server.deps.github.pull(this.server.instance.service, this.teamId, repo, prNumber);
  }
  async retarget(id: string, base: string): Promise<void> {
    const { repo, prNumber } = await this.change(id);
    await this.server.deps.github.retarget(this.server.instance.service, this.teamId, repo, prNumber, base);
  }
  /** What a person does to the change: a hold put on or taken off, or it is withdrawn. */
  async person(changeId: string, does: "hold" | "release" | "withdraw"): Promise<void> {
    const { prNumber } = await this.change(changeId);
    await this.ask(({ instance: { service }, deps: { github } }) =>
      does === "withdraw" ? github.close(service, this.teamId, REPO, prNumber, "Not needed.") : github[does === "hold" ? "addLabel" : "removeLabel"](service, this.teamId, REPO, prNumber, "hold"));
  }
  async change(changeId: string): Promise<Change> {
    return (await this.db.admin<{ data: Change }[]>`select data from changes where team_id = ${this.teamId} and n = ${Number(changeId.slice(1))}`)[0]!.data;
  }
  async records(): Promise<Change[]> {
    return (await this.db.admin<{ data: Change }[]>`select data from changes where team_id = ${this.teamId} order by n`).map((row) => row.data);
  }

  private async reviews(): Promise<number> {
    const rows = await this.db.admin<{ task_id: string }[]>`
      select r.task_id from review_tasks r join changes c on c.team_id = r.team_id and 'X' || c.n = r.change_id
      where r.team_id = ${this.teamId} and c.data ->> 'state' = 'reviewing' order by r.task_id`;
    const due = rows.filter((r) => !this.reviewed.has(r.task_id));
    for (const { task_id: taskId } of due) {
      this.reviewed.add(taskId);
      const caller: LeadCaller = { projectRef: this.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId } };
      await this.ask(({ instance: i, deps }) => leadCalls(deps).review_verdict!(i.service, this.teamId, caller, { findings: [], summary: "Read the whole diff and ran the tests near it. Nothing to fix was found." } as never));
    }
    return due.length;
  }
  /** Runs what is due; whether anything was. */
  private async round(): Promise<boolean> {
    const ran = await this.ask((s) => s.instance.jobs());
    if (this.dead) {
      await this.restart();
      return true;
    }
    return ran + (await this.reviews()) > 0;
  }
  /** Goes on until `done`; `each` runs once a turn, before it is asked. */
  async until(done: () => Promise<boolean>, each?: () => Promise<void>, strideMs = 5): Promise<void> {
    for (let turn = 0; turn < 200; turn++) {
      // A check that ended wakes the train, as GitHub's webhook does.
      const now = this.now();
      const checks = [...this.repos.values()].flatMap((host) => [...host.checks.values()]);
      const ended = checks.some((c) => c.doneMs > this.checkedMs && c.doneMs <= now);
      this.checkedMs = now;
      if (ended) await this.db.admin`update jobs set due_at = least(due_at, now()) where team_id = ${this.teamId} and kind in ('train.step', 'train.pass')`;
      await each?.();
      if (await done()) return;
      if (await this.round()) continue;
      const [job] = await this.db.admin<{ ms: number | null }[]>`
        select extract(epoch from min(greatest(due_at, coalesce(leased_until, due_at))) - now())::float8 * 1000 ms from jobs
        where team_id = ${this.teamId} and kind like 'train.%' and kind <> 'train.watch'`;
      const at = this.now();
      const waits = [...(typeof job?.ms === "number" ? [job.ms] : []), ...checks.filter((c) => c.doneMs > at).map((c) => c.doneMs - at)];
      if (waits.length === 0) throw new Error("nothing is left to wait for");
      const ms = Math.max(strideMs, Math.min(...waits) + 1);
      this.skipped += ms;
      await this.db.admin`update jobs set due_at = due_at - make_interval(secs => ${ms / 1000}), leased_until = leased_until - make_interval(secs => ${ms / 1000}) where team_id = ${this.teamId}`;
      // One the dead server was taking as it died is held until it runs out.
      await this.db.admin`update leases set expires_at = expires_at - make_interval(secs => ${ms / 1000}) where team_id = ${this.teamId}`;
    }
    throw new Error(`not done: ${(await this.records()).map((c) => `${c.changeId} ${c.state} ${c.lastError ?? ""}`).join("; ")}`);
  }
  /** The repo worker gets the line once all the reviews have arrived. This also fixes the order of
   * concurrent outside jobs (`train.people` before `train.spawn*`, `train.post` before `train.step`)
   * for the ordered GitHub transcript. */
  async finishReviews(): Promise<void> {
    await this.until(async () => (await this.records()).every((c) => c.state === "ready") &&
      !(await this.db.admin`select 1 from jobs where team_id = ${this.teamId} and kind = 'train.post'`).length, async () => {
      // The people read and reviewer launch are due together. Give the read its own turn so the
      // host transcript is reproducible even when the two workers get their connections in reverse.
      await this.db.admin`update jobs set due_at = case when exists (
        select 1 from jobs where team_id = ${this.teamId} and kind = 'train.people' and due_at <= now()
      ) then 'infinity'::timestamptz else now() end where team_id = ${this.teamId}
        and kind in ('train.spawn', 'train.spawn_restored', 'train.spawn_required')
        and (due_at <= now() or due_at = 'infinity'::timestamptz)`;
      await this.db.admin`update jobs set due_at = 'infinity' where team_id = ${this.teamId} and kind = 'train.step'`;
    });
    await this.db.admin`update jobs set due_at = now() where team_id = ${this.teamId}
      and (kind = 'train.step' or (kind in ('train.spawn', 'train.spawn_restored', 'train.spawn_required') and due_at = 'infinity'::timestamptz))`;
  }
  /** Goes on for `ms` of the world's time. */
  async pass(ms: number): Promise<void> {
    const end = this.now() + ms;
    await this.until(async () => this.now() >= end);
  }

  async stop(): Promise<void> {
    await this.db.admin`delete from jobs where team_id = ${this.teamId}`;
    await this.server.instance.stop();
    rmSync(this.root, { recursive: true, force: true });
  }
}
