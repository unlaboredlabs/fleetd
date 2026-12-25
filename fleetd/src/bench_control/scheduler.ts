import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { check, privateHash, sha256 } from "../bench_git/contract.ts";
import type { Hub } from "../hub/api/hub.ts";
import { toThread, toThreadSummary } from "../hub/executor/shell_mapper.ts";
import { executors } from "../hub/executor/index.ts";
import { link } from "../hub/link/index.ts";
import { localUsageKey } from "../hub/model_accounts/index.ts";
import { prompts } from "../hub/prompts/store.ts";
import { events } from "../hub/store/events.ts";
import { store } from "../hub/store/hub_store.ts";
import { isoMs, parseMs } from "../hub/store/time.ts";
import { hubTaskPorts } from "../hub/tasks/ports.ts";
import { doing, recoverFields, recoverNote } from "../hub/tasks/recover_note.ts";
import { type Action, death, decide, type Kind, RECOVERY_MAX } from "../hub/tasks/recovery.ts";
import type { BenchTrain } from "../hub/train/bench.ts";
import type { TasksPort } from "../hub/train/hub_host.ts";
import { trainArea } from "../hub/train/index.ts";
import { start } from "../hub/train/loops.ts";
import { usage } from "../hub/usage/wire.ts";
import type { Change, HubEvent, HubEventType, Task, TaskRecovery } from "../shared/contracts.ts";
import { CAP_EXACT_REVIEW } from "../shared/node_link.ts";
import type { FailureClass, SessionCall, SessionLaunch, SessionOutput } from "../shared/sessions.ts";
import type { Approval, Authority } from "./authority.ts";
import { stopIn } from "../hub/usage/classify.ts";
import { endAttempt, Gate, snapshot } from "./gate.ts";

const root = "/var/lib/fleetd-bench-trial/repo";
const model = { model: "gpt-6.3-astra", effort: "medium" } as const;
const writerRules = "Use only the staged local files. Commit your work on the assigned branch; only committed work is published. Do not fetch, push, open a PR or merge; the protected train publishes your work.";

const over: HubEventType[] = ["thread.completed", "thread.failed", "thread.interrupted", "thread.usage_limited"];
/** How often the node is asked whether it kept a failed turn, which sends no end for its run; its first try comes well after this. */
const keptMs = 5000;

type Data = Record<string, unknown>;
const dataOf = ({ data }: HubEvent) => (data ?? {}) as Data;
const failureOf = (event: HubEvent) => (dataOf(event).error ?? {}) as { class?: FailureClass };

/** The failures of a turn the hub's own recovery carries on in its thread. After any other the harness itself is gone. */
const recovers: Kind[] = ["Overloaded", "Flagged"];

/** How a turn that isn't carried on ends the attempt. */
function endCode(kind: Kind, action: Action["kind"] | undefined, cls: FailureClass | undefined, apiStatus: number | undefined) {
  if (cls === "tries_spent") return "turn_tries_spent";
  if (kind === "Declined") return "turn_refused";
  if (recovers.includes(kind) && action === "escalate") return "turn_recoveries_spent";
  // Here the product goes on in some way this attempt can't, such as a new thread.
  if (kind !== "Fatal") return "turn_private_unsupported";
  if (cls === "auth") return "turn_auth";
  return cls === "invalid_request" || apiStatus === 400 ? "turn_invalid_request" : "turn_other";
}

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
    void usage(hub).serve(hub.shutdown.signal);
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
    // As in the product, a message keeps the count of recoveries used, and forgets the last failure.
    const { signature: _s, resumedAt: _r, ...kept } = this.writer.recovery ?? {};
    this.writer = this.queue({ ...this.writer, ...(this.writer.recovery ? { recovery: kept as TaskRecovery } : {}), prompt, attempt: this.writer.attempt + 1 });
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
    await this.clear(machineId, this.hub.shutdown.signal);
    const gate = this.gate = new Gate(this.bench, this.authority, launch, copy, this.scratch, uid, this.revision, this.consume,
      (run, n) => this.retrying(sessionId, run, n));
    const from = events(this.hub).head();
    const result = await this.turnCall({ op: "launch", ...launch });
    check(result.kind === "launched");
    const { summary } = result;
    check(summary.model === model.model && summary.effort === model.effort && summary.sessionId === sessionId &&
      summary.projectId === projectId && summary.latestRun?.id === runId &&
      summary.worktreePath === `/home/fleetd-bench/.bench-vm-node/worktrees/${projectId}/${sessionId}`);
    store(this.hub).threadUpsert({ thread: toThread(toThreadSummary(machineId, summary, undefined, new Date().toISOString())) });
    await this.follow(gate, task, runId, from);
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

  /** Waits, as a new task does, while a limit two agents hit holds back every new turn. */
  private async clear(machineId: string, signal: AbortSignal) {
    const log = events(this.hub);
    for (;;) {
      const cursor = log.head();
      this.authority.live();
      if (!usage(this.hub).gateFor(machineId, localUsageKey(model.model))) return;
      await log.wait({ cursor, types: ["usage.resumed", "thread.started"], machineId, timeoutSec: 3600 }, signal);
    }
  }

  /** A turn that can't even start has no failure of the model's to go by. */
  private turnCall(call: SessionCall) {
    return this.call(call).catch(async error => {
      this.authority.live();
      await this.end("turn_private_unsupported");
      throw error;
    });
  }

  private end(code: string) {
    return endAttempt(this.authority, code);
  }

  /** The node's own note that it tries `runId` again, for the `n`th time. */
  private async retrying(sessionId: string, runId: string, n: number) {
    const { machineId } = this.identity.project;
    const answer = await link(this.hub).commands.sessionCall(machineId, { op: "read_item", sessionId, itemId: `node-retry-${runId}-${n}` }, 30);
    const { ok } = answer.result as { ok?: SessionOutput };
    return ok?.kind === "item" && ok.item.kind.type === "node_retry" ? ok.item.kind.reason : undefined;
  }

  /** The thread's next event of `types` after `cursor` that `wanted` accepts. */
  private async next(cursor: number, types: HubEventType[], wanted: (event: HubEvent) => boolean, timeoutMs = Infinity) {
    const { hub } = this;
    const { machineId } = this.identity.project;
    const until = hub.clock.now() + timeoutMs;
    for (;;) {
      this.authority.live();
      const timeoutSec = Math.min(3600, (until - hub.clock.now()) / 1000);
      if (timeoutSec <= 0) return;
      const page = await events(hub).wait({ cursor, types, machineId, timeoutSec }, hub.shutdown.signal);
      const event = page.events.find(wanted);
      if (event) return event;
      cursor = page.cursor;
    }
  }

  /** Follows a turn until it has done its work, carrying it on after a limit or by the hub's own recovery as the product does. */
  private async follow(gate: Gate, task: Task, runId: string, cursor: number) {
    const { hub } = this;
    const thread = task.threadRef!;
    const { taskId, attempt } = task;
    const { machineId, threadId: sessionId } = thread;
    const writer = task.kind === "write";
    const verdict = (event: HubEvent) => event.type === "review.verdict" && dataOf(event).taskId === taskId;
    for (;;) {
      const ended = (event: HubEvent) => over.includes(event.type) && event.threadId === sessionId && dataOf(event).runId === runId;
      const event = await Promise.race([
        ...(writer ? [gate.published.promise] : []),
        this.next(cursor, writer ? over : [...over, "review.verdict"], event => ended(event) || !writer && verdict(event)),
      ]);
      if (!event || verdict(event)) {
        // The reviewer still says its closing words, as in the product. A turn that breaks off now isn't tried again.
        gate.settled = true;
        while (event && !await this.next(cursor, over, ended, keptMs)) {
          if (!await gate.kept()) continue;
          await this.call({ op: "interrupt", sessionId });
          break;
        }
        return gate.reconcile();
      }
      if (event.type === "thread.completed") await this.end(writer ? "turn_private_unsupported" : "review_no_verdict");
      const { class: cls = "other" } = failureOf(event);
      const apiStatus = executors(hub).tracked(thread)?.apiStatus;
      // A login refused until a person acts never comes back within an attempt.
      const limited = event.type === "thread.usage_limited" && stopIn(dataOf(event)) === undefined;
      let text: string;
      cursor = event.seq;
      if (limited) {
        await gate.ended({ class: cls, apiStatus }, "limit");
        const resumed = await this.next(cursor, ["usage.resumed"], resume =>
          ((dataOf(resume).threads ?? []) as { threadId: string; limitSeq: number }[]).some(item => item.threadId === sessionId && item.limitSeq === event.seq));
        cursor = resumed!.seq;
        text = prompts(hub.db).forThread(machineId, sessionId).render("usage.continue", {});
      } else {
        const died = (last?: string) => death(event.type, dataOf(event), machineId, last);
        const { kind } = died();
        const stop = async (action?: Action) => {
          await gate.ended({ class: cls, apiStatus }, "end");
          return this.end(endCode(kind, action?.kind, cls, apiStatus));
        };
        if (!recovers.includes(kind) || !gate.sent) return stop();
        const [last, , steppedAt] = (await hubTaskPorts(hub).actionTexts(thread, 1))[0] ?? [];
        const action = decide(died(last), task.recovery, false, hub.clock.now(), Math.random(), RECOVERY_MAX, steppedAt);
        if (action.kind !== "resume" || action.recovery.mode !== "resume") return stop(action);
        const { nextAt, ...recovery } = action.recovery;
        const note = recoverFields(recovery, doing(hub, thread, last));
        await gate.ended({ class: cls, apiStatus }, "recover", note);
        await this.next(cursor, over, () => false, parseMs(nextAt!)! - hub.clock.now());
        await this.clear(machineId, hub.shutdown.signal);
        task.recovery = { ...recovery, resumedAt: isoMs(hub.clock.now()) };
        text = recoverNote(hub, thread, note);
      }
      runId = crypto.randomUUID();
      gate.resume(runId, text);
      const sent = await this.turnCall({ op: "send", sessionId, runId, text, taskAttempt: attempt });
      check(sent.kind === "sent");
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
