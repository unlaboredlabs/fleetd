import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Change, Task } from "../../shared/contracts.ts";
import { isCallId } from "../../shared/lead_once.ts";
import type { BenchReport } from "../lead_calls/types.ts";
import { runOf } from "../reviews/run.ts";
import type { BenchAssignment, BenchSeal, BenchSupervisor } from "./bench.ts";
import type { Published } from "./bench_mirror.ts";
import { oid, requireBench } from "./bench_store.ts";
import { task } from "./seams.ts";
import type { Train } from "./service.ts";

type Identity = { taskId: string; attempt: number; sessionId: string };
type Turn = Identity & {
  generation: string; dispatchId: string; runId: string; alias: string | null;
  threadId: string; requestId: number; turnId: string; inputSha256: string;
};
export type BenchDispatch = {
  trialId: string; projectId: string; repoId: string; role: string; writer: boolean; review: boolean;
  head: string; treeDigest: string; taskId: string | null; attempt: number | null;
  generation: string; dispatchId: string; sessionId: string; runId: string; alias: string | null;
};
type Launch = { argsSha256: string; nodeConfigSha256: string; configSha256: string; listenerPort: number };
export type BenchPin = ({ op: "launchIntent"; continues?: string } & Launch) | { op: "sendIntent"; inputSha256: string };
export type BenchWitness = Turn & BenchDispatch & Launch & Pick<BenchAssignment, "binding" | "profile"> &
  ({ event: "turnCompleted"; writer: true; review: false; status: "completed" } |
  { event: "reviewSubmitted"; writer: false; review: true; callId: string });

type Submission = Identity & { callId: string; head: string; argsSha256: string; verdictSha256: string };
type Link = { revision: number; head: string; dispatch: string; reportIds: number[] };
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const text = (value: unknown) => typeof value === "string" && !!value.trim();
const sha = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export class BenchEvidence {
  private readonly turns = new Set<string>();
  private readonly threads = new Set<string>();
  private readonly plans = new Map<string, { dispatch: BenchDispatch; launch: Launch; inputSha256?: string; joined?: boolean }>();
  private readonly submissions = new Map<number, Submission>();
  private readonly links: Link[] = [];

  constructor(private readonly assignment: BenchAssignment, private readonly supervisor: BenchSupervisor) {}

  nextSubmission() {
    this.links.length = 0;
    for (const plan of this.plans.values()) plan.joined = true;
  }

  pin(identity: BenchDispatch, pin: BenchPin) {
    const { trialId, projectId, repoId, role, writer, review, head, treeDigest, taskId, attempt, generation, dispatchId, sessionId, runId, alias } = identity;
    const dispatch = { trialId, projectId, repoId, role, writer, review, head, treeDigest, taskId, attempt, generation, dispatchId, sessionId, runId, alias };
    const plan = this.plans.get(dispatchId);
    if (pin.op === "launchIntent") {
      const { argsSha256, nodeConfigSha256, configSha256, listenerPort, continues } = pin;
      requireBench(!plan && trialId === this.assignment.trialId && projectId === this.assignment.project.projectId &&
        [repoId, generation, dispatchId, sessionId, runId].every(text) && (alias === null || text(alias)) &&
        ["worker", "lead", "assistant"].includes(role) && typeof writer === "boolean" && typeof review === "boolean" && !(writer && review) &&
        (taskId === null ? !writer && !review && attempt === null : text(taskId) && attempt && Number.isSafeInteger(attempt) && attempt > 0) &&
        oid(head) && [treeDigest, argsSha256, nodeConfigSha256, configSha256].every(sha) &&
        Number.isSafeInteger(listenerPort) && listenerPort >= 0 && listenerPort <= 65535 && (continues === undefined || this.plans.has(continues)));
      const launch = { argsSha256, nodeConfigSha256, configSha256, listenerPort };
      this.plans.set(dispatchId, { dispatch, launch });
      return { dispatch, ...launch, ...(continues !== undefined ? { continues } : {}) };
    }
    requireBench(pin.op === "sendIntent" && plan && !plan.joined && !plan.inputSha256 && isDeepStrictEqual(plan.dispatch, dispatch) && sha(pin.inputSha256));
    plan.inputSha256 = pin.inputSha256;
    return { dispatch, inputSha256: pin.inputSha256 };
  }

  private async witness(key: { dispatchId: string } | { callId: string }, expected: Identity) {
    const candidates = await this.supervisor.witness(this.assignment, key);
    requireBench(Array.isArray(candidates) && candidates.length === 1);
    const observed = candidates[0]!;
    const { taskId, attempt, sessionId, generation, dispatchId, runId, alias, threadId, requestId, turnId, inputSha256 } = observed;
    const plan = this.plans.get(dispatchId);
    requireBench(plan && !plan.joined && plan.inputSha256 && plan.inputSha256 === inputSha256 &&
      Object.entries({ ...plan.dispatch, ...plan.launch }).every(([field, value]) => observed[field as keyof BenchWitness] === value));
    requireBench(isDeepStrictEqual(observed.binding, this.assignment.binding) && observed.profile === this.assignment.profile &&
      expected.taskId === taskId && expected.attempt === attempt && expected.sessionId === sessionId &&
      text(threadId) && text(turnId) && Number.isSafeInteger(requestId) && !this.turns.has(turnId));
    plan.joined = true;
    if (this.assignment.profile === "offline-native-private-git-v1") {
      requireBench(!this.threads.has(threadId));
      this.threads.add(threadId);
    }
    this.turns.add(turnId);
    const turn: Turn = { taskId, attempt, sessionId, generation, dispatchId, runId, alias, threadId, requestId, turnId, inputSha256 };
    return { observed, turn };
  }

  async writer(train: Train, seal: BenchSeal, current: Published | undefined, base: string) {
    const { revision, head, dispatch } = seal;
    const { observed, turn } = await this.witness({ dispatchId: dispatch }, seal);
    const writer = task(train.records.db.conn, seal.taskId);
    requireBench(writer?.state === "running" && writer.kind === "write" && writer.attempt === seal.attempt && writer.threadRef?.threadId === seal.sessionId &&
      writer.threadRef.machineId === this.assignment.project.machineId && this.links.length === revision - 1);
    if (current) this.checkChain(train, current);
    requireBench(observed.event === "turnCompleted" && observed.status === "completed" && observed.writer === true && observed.review === false &&
      observed.head === (current?.head ?? base) && (!current || observed.treeDigest === current.treeDigest) &&
      turn.dispatchId === dispatch && turn.runId === seal.runId && turn.alias === seal.alias && turn.generation === seal.generation);
    this.links.push({ revision, head, dispatch, reportIds: [] });
    return turn;
  }

  submitted(reportId: number, report: BenchReport | undefined, sessionId: string | undefined, reviewer: Task, head: string, data: string) {
    requireBench(report && isCallId(report.callId) && sessionId && sessionId === reviewer.threadRef?.threadId && !this.submissions.has(reportId));
    this.submissions.set(reportId, { callId: report.callId, sessionId, taskId: reviewer.taskId, attempt: reviewer.attempt, head,
      argsSha256: digest(report.argsJcs), verdictSha256: digest(data) });
  }

  private retained(train: Train, reportId: number, head: string) {
    const submitted = this.submissions.get(reportId);
    requireBench(submitted?.head === head && sha(submitted.argsSha256));
    const rows = train.records.db.conn.query<{ n: number; sha: string; data: string }, [string]>(
      "SELECT n, sha, data FROM review_verdicts WHERE task_id = ?").all(submitted.taskId);
    requireBench(rows.length === 1 && rows[0]!.n === reportId && rows[0]!.sha === head && digest(rows[0]!.data) === submitted.verdictSha256);
    return submitted;
  }

  async accept(train: Train, current: Published, change: Change, taskId: string, reportId: number, blocked: boolean) {
    const { head, treeDigest, number } = current;
    const { changeId, patchId } = change;
    const link = this.links.at(-1);
    const submitted = this.retained(train, reportId, head);
    requireBench(link?.head === head && submitted.taskId === taskId && change.headSha === head && change.prNumber === number &&
      change.repo === this.assignment.slug && patchId);
    if (link.reportIds.includes(reportId)) return;
    const { callId, argsSha256, verdictSha256 } = submitted;
    const { observed, turn } = await this.witness({ callId }, submitted);
    requireBench(observed.event === "reviewSubmitted" && observed.callId === callId && observed.writer === false && observed.review === true &&
      observed.head === head && observed.treeDigest === treeDigest);
    const db = train.records.db.conn;
    const run = runOf(db, changeId);
    const live = train.records.openFor(change.repo, number);
    requireBench(live?.changeId === changeId && live.headSha === head && live.patchId === patchId &&
      run?.headSha === head && run.patchId === patchId && !run.settled &&
      run.slots.filter(slot => slot.taskId === taskId && !slot.failure).length === 1 &&
      db.query(`SELECT 1 FROM review_tasks WHERE role = 'reviewer' AND task_id = ? AND head_sha = ? AND patch_id = ? AND change_id = ?`)
        .get(taskId, head, patchId, changeId));
    const { round } = db.query<{ round: number }, [string]>(
      "SELECT COALESCE(MAX(round), 0) + 1 AS round FROM review_rounds WHERE change_id = ?").get(changeId)!;
    link.reportIds.push(reportId);
    return { revision: link.revision, number, changeId, patchId, head, round, reportId, callId, turn, argsSha256, verdictSha256,
      disposition: blocked ? "blocked" : "approved" };
  }

  checkChain(train: Train, current: Published, landing?: Change) {
    const last = this.links.at(-1);
    requireBench(last?.head === current.head);
    for (const link of this.links) {
      requireBench(link.reportIds.length);
      for (const reportId of link.reportIds) this.retained(train, reportId, link.head);
    }
    if (landing) {
      const run = runOf(train.records.db.conn, landing.changeId);
      requireBench(run?.settled && run.headSha === current.head && run.patchId === landing.patchId && !run.pending && run.slots.length &&
        new Set(run.slots.map(slot => slot.reportId)).size === run.slots.length && run.slots.every(slot => slot.reportId && !slot.failure &&
          last.reportIds.includes(slot.reportId) && this.submissions.get(slot.reportId)?.taskId === slot.taskId));
    }
    return this.links;
  }
}
