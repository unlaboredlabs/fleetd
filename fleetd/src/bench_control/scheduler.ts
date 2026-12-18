import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { check, privateHash, sha256 } from "../bench_git/contract.ts";
import type { Hub } from "../hub/api/hub.ts";
import { toThread, toThreadSummary } from "../hub/executor/shell_mapper.ts";
import { link } from "../hub/link/index.ts";
import { store } from "../hub/store/hub_store.ts";
import type { BenchTrain } from "../hub/train/bench.ts";
import type { TasksPort } from "../hub/train/hub_host.ts";
import { trainArea } from "../hub/train/index.ts";
import { start } from "../hub/train/loops.ts";
import type { Change, Task } from "../shared/contracts.ts";
import { CAP_EXACT_REVIEW } from "../shared/node_link.ts";
import type { SessionCall, SessionLaunch, SessionOutput } from "../shared/sessions.ts";
import type { Approval, Authority } from "./authority.ts";
import { Gate, snapshot } from "./gate.ts";

const root = "/var/lib/fleetd-bench-trial/repo";
const model = { model: "gpt-6.3-astra", effort: "medium" } as const;
const writerRules = "Use only the staged local files. Make exactly one clean commit on the assigned branch. Do not fetch, push, open a PR or merge; the protected train publishes your commit.";

export class Scheduler {
  private readonly pending: Task[] = [];
  private readonly scratch: string;
  private readonly identity;
  private writer: Task;
  private nextId: number;
  private index = 0;
  private prior?: string;
  private revision = 0;
  private submission = 1;
  gate?: Gate;

  constructor(private hub: Hub, private approval: Approval, private authority: Authority, private bench: BenchTrain,
    private consume: (id: string) => void) {
    this.scratch = join(hub.config.home, "scratch");
    this.identity = authority.scope.publisher.identity;
    const { branch, order, project, slug } = this.identity;
    const { projectId, machineId } = project;
    const taskId = branch.split("/")[1]!.split("-")[0]!;
    this.nextId = Number(taskId.slice(1));
    check(/^W[1-9][0-9]*$/.test(order) && Number.isSafeInteger(Number(order.slice(1))) && Number.isSafeInteger(this.nextId));
    const at = new Date(hub.clock.now()).toISOString();
    const brief = { goal: approval.originalPrompt, constraints: [], doneWhen: [], pointers: [] };
    const workstream = { projectRef: project, workstreamId: order, state: "open", brief };
    hub.db.transaction(db => {
      db.run("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', ?, ?)",
        [machineId, projectId, at, JSON.stringify({ ...project, title: slug, workspaceRoot: root })]);
      db.run("INSERT INTO project_settings (machine_id, project_id, merges) VALUES (?, ?, 'fleetd')", [machineId, projectId]);
      db.run("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (?, ?, ?, 'open', ?)",
        [Number(order.slice(1)), machineId, projectId, JSON.stringify(workstream)]);
    });
    this.writer = this.queue({ taskId, projectRef: project, workstreamId: order, state: "running", title: "Writer", branch,
      kind: "write", prompt: approval.originalPrompt, attempt: 1, createdAt: at });
    hub.area<TasksPort>("tasks", () => ({
      spawn: async (caller, input: Parameters<TasksPort["spawn"]>[1] & { onReviewCreated?: (id: string) => void }) => {
        check(same(caller.projectRef, project) && input.kind === "review" && input.workstreamId === order &&
          input.pr === bench.privatePr && input.onReviewCreated && !this.pending.length);
        const reviewer = this.queue({ taskId: `T${++this.nextId}`, projectRef: project, workstreamId: order,
          kind: "review", state: "running", attempt: 1, title: input.title, prompt: input.prompt, pr: input.pr,
          createdAt: new Date(hub.clock.now()).toISOString() });
        input.onReviewCreated(reviewer.taskId);
        return reviewer;
      },
      message: async (caller, id, text) => {
        check(same(caller.projectRef, project) && id === taskId && !this.pending.length && text.trim());
        return this.resume(text);
      },
      waitingOn: () => undefined,
      holdMessage: async () => { throw new Error("Unscheduled Bench delivery"); },
      cancel: async () => { throw new Error("Cannot replace a Bench reviewer"); },
    }));
    trainArea(hub).train.options.autoRun = false;
    start(hub);
  }

  private queue(input: Task) {
    const { taskId, projectRef, workstreamId } = input;
    const { machineId, projectId } = projectRef;
    const threadId = crypto.randomUUID();
    const task = { ...input, threadRef: { machineId, threadId } };
    this.hub.db.conn.query(`INSERT INTO tasks (n, machine_id, project_id, thread_id, workstream_id, state, data, reviewers)
      VALUES (?, ?, ?, ?, ?, 'running', ?, ?) ON CONFLICT(n) DO UPDATE SET thread_id=excluded.thread_id, data=excluded.data`)
      .run(Number(taskId.slice(1)), machineId, projectId, threadId, workstreamId, JSON.stringify(task), JSON.stringify([model]));
    this.pending.push(task);
    return task;
  }

  private resume(prompt: string) {
    this.prior = this.writer.threadRef!.threadId;
    this.writer = this.queue({ ...this.writer, prompt, attempt: this.writer.attempt + 1 });
    return this.writer;
  }

  private async call(call: SessionCall) {
    this.authority.live();
    const { machineId } = this.identity.project;
    const answer = await link(this.hub).commands.sessionCall(machineId, call, 120);
    this.authority.live();
    const { ok } = answer.result as { ok?: SessionOutput };
    check(ok);
    return ok;
  }

  async dispatch() {
    const { machineId, projectId } = this.identity.project;
    check(link(this.hub).can(machineId, CAP_EXACT_REVIEW));
    check((await this.call({ op: "project_upsert", projectId, title: this.identity.slug, workspaceRoot: root })).kind === "done");
    await this.authority.record("originalOrder", { order: this.identity.order, promptSha256: sha256(this.approval.originalPrompt) });
  }

  private async turn(task: Task) {
    const { project, order, branch } = this.identity;
    const { machineId, projectId } = project;
    const { taskId, attempt, title, prompt } = task;
    const sessionId = task.threadRef!.threadId;
    const writer = task.kind === "write";
    const uid = this.approval.sessionUids[this.index++];
    check(uid && this.bench.privateGit && same(task.projectRef, project));
    this.bench.dispatch(project, order, project);
    const { refs } = await this.authority.scope.publisher.snapshot();
    const head = writer ? refs[this.revision ? `refs/heads/${branch}` : "refs/heads/main"] : this.bench.privateReviewHead(taskId, task.pr!);
    check(head);
    const copy = await snapshot(this.authority, this.scratch, this.bench.live(), head, writer);
    const runId = crypto.randomUUID();
    const launch: SessionLaunch = { sessionId, projectId, title, prompt, runId, role: "worker", orderId: order,
      runtimeMode: "full-access", task: { taskId, attempt }, ...model, exactModel: true,
      workspace: writer ? { type: "worktree", baseRef: "refs/heads/main", branch } :
        { type: "detached", baseRef: "refs/heads/main", head },
      ...(writer ? { systemPrompt: writerRules } : { exactReview: true }),
    };
    if (writer && this.prior) {
      check(copy.result.lease);
      launch.benchAdvance = { sessionId: this.prior, published: copy.result.lease, head, ...(!this.revision ? { commit: copy.commit } : {}) };
    }
    const intent = await this.authority.record("dispatchIntent", { taskId, attempt, sessionId, runId, head, uid,
      launchSha256: privateHash(launch), packSha256: copy.pack.sha256 });
    const gate = this.gate = new Gate(this.bench, this.authority, launch, copy, uid, this.revision, this.consume);
    const result = await this.call({ op: "launch", ...launch });
    check(result.kind === "launched");
    const { summary } = result;
    check(summary.model === model.model && summary.effort === model.effort && summary.sessionId === sessionId &&
      summary.projectId === projectId && summary.latestRun?.id === runId &&
      summary.worktreePath === `/home/fleetd-bench/.bench-vm-node/worktrees/${projectId}/${sessionId}`);
    store(this.hub).threadUpsert({ thread: toThread(toThreadSummary(machineId, summary, undefined, new Date().toISOString())) });
    await gate.reconcile();
    this.gate = undefined;
    await this.authority.record("dispatchReconciled", { intent });
    if (writer) this.revision++;
    else {
      const { reviews } = trainArea(this.hub);
      check(this.hub.db.conn.query("SELECT 1 FROM review_verdicts WHERE task_id = ?").get(taskId));
      await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId } });
      await reviews.posted();
      this.hub.db.conn.run("UPDATE tasks SET state='done', data=json_set(data,'$.state','done') WHERE n=?", [Number(taskId.slice(1))]);
    }
  }

  async run(): Promise<Change> {
    const { train } = trainArea(this.hub);
    const { slug } = this.identity;
    for (;;) {
      const task = this.pending.shift();
      check(task && !this.pending.length && await this.authority.refresh() === "running");
      await this.turn(task);
      if (!this.pending.length) await train.step(slug);
      if (!this.bench.awaitingGrade) continue;
      const change = train.records.latestFor(slug, this.submission);
      check(change?.state === "merged" && !this.pending.length && !this.gate);
      await this.authority.record("workFenced", { changeSha256: privateHash(change) });
      const repair = await this.authority.scope.supervisor.canRepair(change);
      this.authority.live();
      if (repair === false) return change;
      check(repair === true && this.submission < 4);
      const prompt = await this.bench.nextSubmission(this.approval.originalPrompt);
      this.submission++;
      this.revision = 0;
      this.resume(prompt);
    }
  }
}
