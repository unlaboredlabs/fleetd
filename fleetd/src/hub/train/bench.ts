import { createHash } from "node:crypto";
import { privateBot } from "../../bench_git/contract.ts";
import type { PrivateAssignment } from "../../bench_git/index.ts";
import type { Change, ProjectRef } from "../../shared/contracts.ts";
import { isCallId } from "../../shared/lead_once.ts";
import type { Hub } from "../api/hub.ts";
import type { LeadCallFrame } from "../lead_calls/types.ts";
import { reviewCanResume } from "../reviews/run.ts";
import { type BenchDispatch, BenchEvidence, type BenchPin, type BenchWitness } from "./bench_evidence.ts";
import { BenchMirror, benchRequest, BODY, TITLE, type Mirror, type Published, type Request } from "./bench_mirror.ts";
import type { PrivateMirror } from "./bench_private.ts";
import { benchPush, type BenchPush, type BenchRevision, oid, requireBench, withBenchStore } from "./bench_store.ts";
import type { GhOut, GhRunner } from "./gh.ts";
import type { ApiCall } from "./gh_api.ts";
import { Mutex } from "./mutex.ts";
import { sameRef } from "./seams.ts";
import type { Train } from "./service.ts";

export type GitHubAssignment = Mirror & {
  profile: "offline-native-train-v1";
  trialId: string;
  binding: { workspaceId: string; botId: string; attemptRef: string; jobId: string; allocationId: string; manifestSha256: string };
  project: ProjectRef;
  order: string;
  deadlineMs: number;
};

export type BenchAssignment = GitHubAssignment | PrivateAssignment;
export type NextSubmission = {
  submission: number; base: string; baseTree: string; priorGradeSha256: string; nextPromptSha256: string;
  feedback: { failedGates: string[]; blockers: string[] };
};

export type BenchSeal = BenchRevision & {
  taskId: string; attempt: number; sessionId: string; runId: string; alias: string | null; generation: string; dispatch: string;
  revision: number; previous: string | null; checks: "passed" | "not-configured";
};

export type BenchSupervisor = {
  scratch: string;
  signal: AbortSignal;
  verify(assignment: BenchAssignment, seal?: BenchSeal): Promise<boolean>;
  witness(assignment: BenchAssignment, key: { dispatchId: string } | { callId: string }): Promise<BenchWitness[]>;
  record(record: Record<string, unknown>): Promise<boolean>;
  reviewFile(head: string, path: string): Promise<string | undefined | null>;
  nextSubmission?(change: Change): Promise<NextSubmission>;
};

export const benchBranch = (taskId: string) => `fleetd/${taskId}-bench`;
export const offlineBench = (hub: Hub) => hub.peek<BenchTrain>("offline_bench_train");

export async function installBenchTrain(hub: Hub, assignment: BenchAssignment, supervisor: BenchSupervisor, token: () => Promise<string>): Promise<BenchTrain> {
  requireBench(!hub.peek("merge_train") && !offlineBench(hub));
  const signal = AbortSignal.any([supervisor.signal, hub.shutdown.signal]);
  const control: BenchTrain = new BenchTrain(assignment, supervisor, benchRequest(token, () => control.live()), benchPush(token), signal);
  hub.area("offline_bench_train", () => control);
  await control.admit();
  return control;
}

export class BenchTrain {
  readonly assignment: BenchAssignment;
  readonly reader: GhRunner;
  private readonly mirror: BenchMirror | PrivateMirror;
  private readonly evidence: BenchEvidence;
  private readonly operations = new Mutex();
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private current: Published | undefined;
  private landed: string | undefined;
  private revision = 0;
  private mirrorBusy = false;
  private admitted = false;
  private train?: Train;

  constructor(assignment: BenchAssignment, private readonly supervisor: BenchSupervisor, private readonly request: Request,
    private readonly push: BenchPush, signal = supervisor.signal, private readonly remote?: PrivateMirror) {
    const { binding, profile, project, deadlineMs } = assignment;
    requireBench((remote ? profile === "offline-native-private-git-v1" : profile === "offline-native-train-v1") && assignment.trialId && assignment.order &&
      binding.workspaceId && binding.jobId && binding.attemptRef && binding.allocationId && /^[a-f0-9]{64}$/.test(binding.manifestSha256) &&
      (remote ? privateBot(assignment) : binding.botId === JSON.stringify([project.machineId, project.projectId])) &&
      Number.isSafeInteger(deadlineMs) && deadlineMs > Date.now());
    this.assignment = structuredClone(assignment);
    Object.freeze(this.assignment.binding);
    Object.freeze(this.assignment.project);
    Object.freeze(this.assignment.snapshotTags);
    Object.freeze(this.assignment);
    this.signal = AbortSignal.any([signal, this.stop.signal, AbortSignal.timeout(Math.max(0, deadlineMs - Date.now()))]);
    this.evidence = new BenchEvidence(this.assignment, supervisor);
    this.mirror = remote ?? new BenchMirror(this.assignment, request);
    this.reader = this.mirror.reader(() => this.available(), call => this.merge(call), read => this.checked(read, "evidence"));
  }

  get privateGit() { return this.assignment.profile === "offline-native-private-git-v1" ? this.assignment : undefined; }
  get awaitingGrade() { return this.landed !== undefined; }
  get privatePr() {
    const target = this.privateGit;
    return target && this.current ? `${target.endpoint}/${target.slug}/pull/${this.current.number}` : undefined;
  }

  parsePrivatePr(url: string) {
    if (this.privateGit && this.current && url === this.privatePr) return { repo: this.assignment.slug, number: this.current.number };
  }

  privateReviewHead(taskId: string, pr: string): string {
    this.available();
    const parsed = this.parsePrivatePr(pr);
    const change = parsed && this.train?.records.openFor(parsed.repo, parsed.number);
    const row = this.train?.records.db.conn.query<{ head_sha: string; change_id: string }, [string]>(
      "SELECT head_sha, change_id FROM review_tasks WHERE role = 'reviewer' AND task_id = ?").get(taskId);
    requireBench(!this.landed && change && row?.change_id === change.changeId && row.head_sha === change.headSha &&
      this.current?.head === change.headSha && change.prUrl === pr && change.workstreamId === this.assignment.order &&
      sameRef(change.projectRef, this.assignment.project));
    return change.headSha;
  }
  private get base() { return this.remote?.base ?? this.assignment.base; }

  live(): AbortSignal {
    this.signal.throwIfAborted();
    requireBench(Date.now() < this.assignment.deadlineMs);
    return this.signal;
  }

  private available(): void {
    this.live();
    requireBench(this.admitted && !this.mirrorBusy && !this.landed);
  }

  private async record(event: string, data: Record<string, unknown> = {}): Promise<void> {
    const scope = this.remote ? { submission: this.remote.submission } : {};
    requireBench(await this.supervisor.record(structuredClone({ ...this.assignment, ...scope, event, ...data })) === true);
    this.live();
  }

  private checked<T>(operation: () => Promise<T>, kind: "mirror" | "evidence" = "mirror"): Promise<T> {
    return this.operations.run(async () => {
      this.live();
      this.mirrorBusy = kind === "mirror";
      try {
        return await operation();
      } catch (error) {
        this.stop.abort();
        await this.supervisor.record({ ...this.assignment, ...(this.remote ? { submission: this.remote.submission } : {}),
          event: "transferUnknown", revision: this.revision }).catch(() => false);
        throw error;
      } finally {
        this.mirrorBusy = false;
      }
    });
  }

  async nextSubmission(originalPrompt: string): Promise<string> {
    return this.checked(async () => {
      const { remote, train, current, landed } = this;
      requireBench(remote && train && current && landed && remote.submission < 4 && this.supervisor.nextSubmission);
      const change = train.records.latestFor(this.assignment.slug, current.number);
      requireBench(change?.state === "merged" && change.mergedSha === landed && change.headSha === current.head);
      const next = await this.supervisor.nextSubmission(change);
      this.live();
      requireBench(next.submission === remote.submission + 1 && next.base === landed && next.baseTree === current.tree &&
        /^[a-f0-9]{64}$/.test(next.priorGradeSha256));
      const { failedGates, blockers } = next.feedback;
      requireBench(Array.isArray(failedGates) && failedGates.length &&
        JSON.stringify(failedGates) === JSON.stringify(["hidden", "ci", "judge"].filter(name => failedGates.includes(name))) &&
        Array.isArray(blockers) && failedGates.includes("judge") === (blockers.length > 0) &&
        blockers.every(text => typeof text === "string" && text.trim() && !text.includes("\0")));
      const prompt = `${originalPrompt}\nRepair this submission. Failed gates: ${failedGates.join(", ")}\n${blockers.join("\n")}`;
      requireBench(createHash("sha256").update(prompt).digest("hex") === next.nextPromptSha256);
      remote.advance(landed, current);
      this.current = this.landed = undefined;
      this.revision = 0;
      this.evidence.nextSubmission();
      await remote.inspect();
      await this.record("mirrorVerified");
      return prompt;
    });
  }

  async admit(): Promise<void> {
    await this.checked(async () => {
      requireBench(!this.admitted && await this.supervisor.verify(this.assignment) === true);
      await this.mirror.inspect();
      await this.record("mirrorVerified");
      this.admitted = true;
    });
  }

  attach(train: Train): void {
    this.available();
    requireBench(!this.train && !train.records.trains().length);
    this.train = train;
  }

  dispatch(project: ProjectRef, order: string, checkout: ProjectRef): void {
    this.live();
    requireBench(this.admitted && !this.landed && sameRef(this.assignment.project, project) && sameRef(project, checkout) && order === this.assignment.order);
  }

  async pin(identity: BenchDispatch, pin: BenchPin) {
    const dispatch = structuredClone(identity);
    const intent = structuredClone(pin);
    await this.checked(async () => {
      requireBench(this.admitted && !this.landed);
      await this.record(intent.op, this.evidence.pin(dispatch, intent));
    }, "evidence");
  }

  allowsReport(machineId: string, frame: LeadCallFrame): boolean {
    return this.admitted && !this.landed && !this.signal.aborted && Date.now() < this.assignment.deadlineMs && !!this.current &&
      machineId === this.assignment.project.machineId && !!frame.threadId && isCallId(frame.callId) && frame.call?.op === "review_verdict" &&
      Array.isArray(frame.call.findings) && Object.keys(frame.call).every(key => ["op", "summary", "findings", "resolved"].includes(key));
  }

  reviewer(project: ProjectRef, taskId: string): boolean {
    const task = this.train?.host.task(taskId);
    if (!this.train || !this.current || task?.kind !== "review" || task.workstreamId !== this.assignment.order ||
      (this.remote && task.pr !== this.privatePr) ||
      !sameRef(project, this.assignment.project) || !sameRef(project, task.projectRef)) return false;
    const db = this.train.records.db;
    const binding = db.conn.query<{ head_sha: string }, [string]>("SELECT head_sha FROM review_tasks WHERE role = 'reviewer' AND task_id = ?").get(taskId);
    return binding?.head_sha === this.current.head && reviewCanResume(db, taskId);
  }

  submitted(...args: Parameters<BenchEvidence["submitted"]>) {
    this.evidence.submitted(...args);
  }

  async acceptReview(change: Change, taskId: string, reportId: number, blocked: boolean) {
    await this.checked(async () => {
      requireBench(this.train && this.current);
      const accepted = await this.evidence.accept(this.train, this.current, change, taskId, reportId, blocked);
      if (accepted) await this.record("reviewAccepted", accepted);
    }, "evidence");
  }

  async publish(seal: BenchSeal, pack: Uint8Array): Promise<void> {
    this.available();
    const train = this.train;
    const { project, order, slug } = this.assignment;
    requireBench(train);
    seal = structuredClone(seal);
    await this.checked(async () => {
      const { taskId, revision, previous, head, tree, treeDigest, metadataSha256 } = seal;
      const task = train.host.task(taskId);
      const branch = this.current?.branch ?? benchBranch(taskId);
      requireBench(!this.landed && (!this.remote || (branch === this.remote.identity.branch && benchBranch(taskId) === branch)));
      requireBench(task?.kind === "write" && task.state === "running" && task.workstreamId === order && sameRef(task.projectRef, project) &&
        /^T[1-9][0-9]*$/.test(taskId) && train.host.writers(project).some(([id, ref]) => id === taskId && ref === branch) &&
        Number.isSafeInteger(seal.attempt) && seal.attempt > 0 && seal.sessionId && seal.runId && seal.generation && seal.dispatch &&
        ["passed", "not-configured"].includes(seal.checks) && previous === (this.current?.head ?? null) && revision === this.revision + 1);
      requireBench(await this.supervisor.verify(this.assignment, seal) === true);
      const output = { branch, head, tree, treeDigest, metadataSha256, number: this.current?.number ?? 0 };
      await withBenchStore(this.supervisor.scratch, this.live(), pack, this.assignment, previous ?? this.base, seal, !!this.remote, async store => {
        await this.mirror.inspect(this.current);
        const turn = await this.evidence.writer(train, seal, this.current, this.base);
        await this.record("revisionIntent", { seal, turn, branch, number: output.number });
        await this.push(store, this.live(), slug, branch, head, previous ?? this.remote?.priorHead ?? null,
          { head, tree, treeDigest, metadataSha256 });
        await this.mirror.inspect(output);
        if (!output.number) {
          await this.record("pullIntent", { revision, head, branch });
          output.number = await this.mirror.open(branch);
          await this.mirror.inspect(output);
        }
        await this.record("revisionVerified", { revision, ...output });
        this.current = output;
        this.revision = revision;
      });
    });
    await train.writerOpenedPr(project);
  }

  match(repo: string, number: number, head: string): Published {
    this.available();
    requireBench(repo === this.assignment.slug && this.current?.number === number && this.current.head === head);
    return this.current;
  }

  review(change: Change, prompt: string): string {
    this.match(change.repo, change.prNumber, change.headSha);
    return prompt.replace(/`gh pr diff [^`]+`/g, `\`git diff ${this.base}...${change.headSha}\``)
      .replace(/`git fetch origin [^`]+` and /g, "").replace("CI runs the full suite on this head and gates the merge", "QA grades the merged tree separately") +
      "\nOffline Bench: use only the assigned local snapshots. Never fetch, use GitHub or follow remote links. Report internally.";
  }

  reviewFile(head: string, path: string) {
    this.available();
    return this.supervisor.reviewFile(head, path);
  }

  async currentBase(change: Change): Promise<"current"> {
    const current = this.match(change.repo, change.prNumber, change.headSha);
    await this.checked(() => {
      requireBench(current === this.current);
      return this.mirror.inspect(current);
    });
    return "current";
  }

  private async merge(call: ApiCall): Promise<GhOut> {
    const train = this.train;
    const { slug } = this.assignment;
    const base = this.base;
    const current = this.current;
    requireBench(train && current && call.path === `repos/${slug}/pulls/${current.number}/merge`);
    const { sha, merge_method: method } = Object.fromEntries(call.fields);
    requireBench(sha === current.head && (method === "squash" || method === "merge"));
    return this.checked(async () => {
      requireBench(!this.landed && current === this.current);
      requireBench(await this.supervisor.verify(this.assignment) === true);
      await this.mirror.inspect(current);
      const candidate = train.records.openFor(slug, current.number);
      requireBench(candidate?.state === "merging" && candidate.headSha === sha);
      const chain = this.evidence.checkChain(train, current, candidate);
      await this.record("mergeIntent", { ...current, method, chain });
      const latest = train.records.openFor(slug, current.number);
      requireBench(latest?.state === "merging" && latest.headSha === sha && train.gate.gateReady?.(latest) === true);
      this.evidence.checkChain(train, current, latest);
      const fields: ApiCall["fields"] = [["merge_method", method], ["sha", sha], ["commit_message", BODY]];
      if (method === "squash") fields.push(["commit_title", TITLE]);
      const result = await this.request({ ...call, fields, include: false });
      requireBench(result.exitCode === 0);
      const merged = JSON.parse(result.stdout);
      requireBench(merged.merged === true && oid(merged.sha));
      await this.mirror.inspect(current, { sha: merged.sha, method });
      if (this.remote) {
        const final = train.records.openFor(slug, current.number);
        requireBench(final?.state === "merging" && final.changeId === latest.changeId && final.headSha === sha &&
          final.patchId === latest.patchId && train.gate.gateReady?.(final) === true);
      }
      this.evidence.checkChain(train, current, latest);
      await this.record("mergeVerified", { ...current, method, chain, merged: merged.sha, parents: method === "merge" ? [base, sha] : [base] });
      if (this.remote) this.landed = merged.sha;
      else this.stop.abort();
      return result;
    });
  }
}
