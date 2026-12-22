import { isDeepStrictEqual as same } from "node:util";
import { check, digest, exact, privateHash, sha256 } from "../bench_git/contract.ts";
import { textInput } from "../bench_witness/approval.ts";
import type { CheckoutCheck } from "../bench_witness/index.ts";
import type { recoverFields } from "../hub/tasks/recover_note.ts";
import type { BenchSeal, BenchTrain } from "../hub/train/bench.ts";
import type { BenchDispatch, BenchPin } from "../hub/train/bench_evidence.ts";
import { links, withBenchPack } from "../hub/train/bench_store.ts";
import { RETRY_MESSAGE, type RunFailure, type SessionLaunch } from "../shared/sessions.ts";
import type { Authority } from "./authority.ts";

export const uuid = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export type Pack = { size: number; sha256: string; data: string };
export type Callback = { request: Record<string, unknown>; pack?: Pack; proof?: {
  base: string; branch: string; parent: string; lease: string | null; seal: BenchSeal;
} };
const limit = 32 << 20;

export function encodePack(bytes: Uint8Array): Pack {
  check(bytes.length > 0 && bytes.length <= limit);
  return { size: bytes.length, sha256: sha256(bytes), data: Buffer.from(bytes).toString("base64") };
}

export function unpack(pack: Pack) {
  exact(pack, "size sha256 data");
  check(Number.isSafeInteger(pack.size) && pack.size > 0 && pack.size <= limit && typeof pack.data === "string");
  const bytes = Buffer.from(pack.data, "base64");
  check(bytes.length === pack.size && bytes.toString("base64") === pack.data && sha256(bytes) === pack.sha256);
  return bytes;
}

export async function snapshot(authority: Authority, scratch: string, signal: AbortSignal, head: string, writer: boolean) {
  const { publisher } = authority.scope;
  const { branch, snapshotTags: tags } = publisher.identity;
  const { refs } = await publisher.snapshot();
  const base = refs["refs/heads/main"]!;
  const lease = refs[`refs/heads/${branch}`] ?? null;
  check(base && (head === base || head === lease));
  const bytes = await publisher.fetch(refs);
  const pack = encodePack(bytes);
  const { treeDigest, commit } = await withBenchPack(scratch, signal, bytes, async read => ({
    treeDigest: sha256(await read("ls-tree", "-rz", head)), commit: (await read("cat-file", "commit", base)).toString(),
  }));
  return { pack, treeDigest, commit, result: { base, head, tags, branch: writer ? branch : null, parent: head, lease } };
}

/** A request this trial may not make now. It is refused, and the attempt goes on. */
export class Refused extends Error {}
function allow(value: unknown): asserts value { if (!value) throw new Refused(); }

type Failure = Pick<RunFailure, "class" | "apiStatus">;
/** One dispatch of the planned turn: the first, or one that carries a failed one on. */
type Dispatched = {
  id: string; runId: string; text: string; checks: CheckoutCheck[]; sent: boolean;
  /** The failed dispatch it carries on. The node sends such a run under a new alias, a parked one as a new run. */
  continues?: string; aliased?: boolean;
  dispatch?: BenchDispatch; launch?: Extract<BenchPin, { op: "launchIntent" }>;
};

/** The attempt is over, and why. */
export class Ended extends Error {
  constructor(readonly code: string) { super(code); }
}

/** Records why the attempt is over; the error stops the controller with the same code. */
export async function endAttempt(authority: Authority, code: string): Promise<never> {
  await authority.record("attemptEnded", { code });
  throw new Ended(code);
}

export class Gate {
  private readonly dispatches: Dispatched[] = [];
  private generation?: string;
  private parked?: { runId: string; text: string };
  private retries = 0;
  private sealed = false;
  /** The turn did what it was for, so nothing carries it on. */
  settled = false;
  readonly published = Promise.withResolvers<void>();
  constructor(private bench: BenchTrain, private authority: Authority, private planned: SessionLaunch,
    private copy: Awaited<ReturnType<typeof snapshot>>, private scratch: string, private uid: number, private revision: number,
    private consume: (id: string) => void,
    /** Why the node is about to try `runId` again, for the `n`th time; undefined when it isn't. */
    private retrying: (runId: string, n: number) => Promise<Failure | undefined>) {}

  private get last(): Dispatched | undefined { return this.dispatches.at(-1); }
  /** Whether the last dispatch's turn was sent, so that another may follow it. */
  get sent() { return !!this.last?.sent; }

  async handle(op: string, callback: Callback) {
    const { request } = callback;
    check(op === "verify" || op === "revision");
    allow(!this.sealed && uuid(request.generation) && uuid(request.dispatchId) && (!this.generation || request.generation === this.generation));
    if (op === "verify") return this.verify(request);
    if (request.op === "publish") return this.publish(callback);
    return this.pin(request);
  }

  private fields({ id, runId, continues }: Dispatched, alias: unknown) {
    const { trialId, repoId } = this.authority.enrollment;
    const { projectId, sessionId, task } = this.planned;
    const { taskId, attempt } = task!;
    const { result: { head, branch }, treeDigest } = this.copy;
    const writer = branch !== null;
    const common = { trialId, projectId, repoId, generation: this.generation!, sessionId, taskId, attempt, runId, head };
    const checkout = { path: `/home/fleetd-bench/.bench-vm-node/worktrees/${projectId}/${sessionId}`, parentTaskId: null };
    const dispatch = { ...common, dispatchId: id, alias, role: "worker", writer, review: !writer, treeDigest } as BenchDispatch;
    const work = { ...dispatch, ...checkout, gitlinksUnchanged: true, uid: this.uid, workPath: `/usr/lib/fleetd-bench/sessions/${this.uid}/work` };
    return { common, checkout, dispatch, work, carried: continues ? { continues } : {} };
  }

  private async verify(request: Callback["request"]) {
    const { head } = this.copy.result;
    const { treeDigest } = this.copy;
    const id = request.dispatchId as string;
    const last = this.last;
    const first = last?.id !== id;
    const now = first ? this.next(id) : last!;
    const reason = first ? now.continues ? "reuse" : "fresh" : "handoff";
    allow(now.checks.length === (first ? 0 : 1));
    const generation = this.generation ?? request.generation as string;
    const { common, checkout } = this.fields(now, null);
    allow(same(request, { ...common, generation, ...checkout, dispatchId: id, reason }));
    if (first) {
      if (last) await this.failed(last);
      else this.consume(generation);
      this.consume(id);
      this.generation = generation;
      this.parked = undefined;
      this.dispatches.push(now);
    }
    now.checks.push({ reason, head, treeDigest });
    return { result: { ok: true, head, treeDigest, gitlinksUnchanged: true } };
  }

  /** The dispatch that may follow the last one: the same run under the node's own retry, or the run a limit's end starts. */
  private next(id: string): Dispatched {
    const last = this.last;
    if (!last) return { id, runId: this.planned.runId, text: this.planned.prompt, checks: [], sent: false };
    allow(last.sent && !this.settled && this.dispatches.every(other => other.id !== id));
    return { id, runId: last.runId, text: RETRY_MESSAGE, aliased: true, ...this.parked, ...(this.parked ? { aliased: false } : {}),
      checks: [], sent: false, continues: last.id };
  }

  /** The owner confirms from the protected journal that the last dispatch is over before another may follow it. */
  private async failed(last: Dispatched) {
    if (!this.parked) {
      const failure = await this.kept();
      allow(failure);
      this.retries++;
      await this.ended(failure, "retry");
    }
    await this.settle(last);
  }

  /** Why the last turn failed, when the node keeps it to try again. */
  kept() {
    return this.retrying(this.last!.runId, this.retries + 1);
  }

  private async settle({ id, checks }: Dispatched) {
    this.authority.live();
    check(await this.authority.scope.supervisor.reconcile(id, checks) === true);
    this.authority.live();
  }

  /** Records how the last dispatch failed and what follows it: for the hub's own recovery, with what its note says. */
  async ended(failure: Failure, next: "retry" | "limit" | "recover" | "end", note?: ReturnType<typeof recoverFields>) {
    const last = this.last;
    await this.authority.record("dispatchFailed", { dispatchId: last?.id ?? null, runId: last?.runId ?? this.planned.runId,
      class: failure.class, apiStatus: failure.apiStatus ?? null, next, tries: this.dispatches.length, ...(note ? { note } : {}) });
  }

  /** The wait the last run ended on is over: `runId` goes on with `text`. */
  resume(runId: string, text: string) {
    check(this.last?.sent && !this.sealed && !this.settled && !this.parked);
    this.parked = { runId, text };
    this.retries = 0;
  }

  private async pin(request: Callback["request"]) {
    const { op: action, dispatchId } = request;
    const now = this.last;
    allow(now && now.id === dispatchId && now.checks.length === 2);
    if (action === "stage") {
      const alias = now.aliased ? request.alias : null;
      allow(!now.dispatch && (alias === null || uuid(alias) && this.dispatches.every(other => other.runId !== alias && other.dispatch?.alias !== alias)));
      const { dispatch, work, carried } = this.fields(now, alias);
      allow(same(request, { ...work, ...carried, op: action }));
      now.dispatch = dispatch;
      return { result: this.copy.result, pack: this.copy.pack };
    }
    allow(now.dispatch && (action === "launchIntent" || action === "sendIntent"));
    const { dispatch, checkout, carried } = this.fields(now, now.dispatch.alias);
    const { argsSha256, configSha256, listenerPort, nodeConfigSha256, inputSha256 } = request;
    const pin = (action === "launchIntent" ? { op: action, argsSha256, configSha256, listenerPort, nodeConfigSha256, ...carried } :
      { op: action, inputSha256 }) as BenchPin;
    allow(same(request, { ...dispatch, ...checkout, ...pin }));
    if (pin.op === "launchIntent") {
      allow(!now.launch && pin.listenerPort > 0);
      now.launch = pin;
    } else {
      allow(now.launch && !now.sent && inputSha256 === textInput(now.text));
      now.sent = true;
    }
    await this.bench.pin(dispatch, pin);
    return { result: { ok: true, dispatchId, ...pin } };
  }

  private async publish({ request, pack, proof }: Callback) {
    const now = this.last;
    const { base, branch, lease, parent, head } = this.copy.result;
    check(now && now.id === request.dispatchId && now.dispatch?.writer && now.launch && now.sent && proof && pack);
    const { work } = this.fields(now, now.dispatch.alias);
    const { pid, start, leaf, mountNsIno, pidNsIno, netnsIno, checkoutIno, entrypointSha256 } = request;
    check(same(request, { ...work, op: "publish", configSha256: now.launch.configSha256, listenerPort: now.launch.listenerPort,
      pid, start, leaf, mountNsIno, pidNsIno, netnsIno, checkoutIno, entrypointSha256 }) &&
      Number.isSafeInteger(pid) && Number(pid) > 1 && leaf === now.id && typeof entrypointSha256 === "string" && digest(entrypointSha256) &&
      [start, mountNsIno, pidNsIno, netnsIno, checkoutIno].every(value => typeof value === "string" && /^[0-9]+$/.test(value)));
    const { taskId, attempt, sessionId, runId, alias, generation } = now.dispatch;
    const { seal } = proof;
    exact(seal, "taskId attempt sessionId runId alias generation dispatch revision previous checks head tree treeDigest metadataSha256");
    check(same(proof, { base, branch, parent, lease, seal }) && same(seal, { ...seal, taskId, attempt, sessionId, runId,
      alias, generation, dispatch: now.id, revision: this.revision + 1, previous: this.revision ? head : null }));
    this.sealed = true;
    const bytes = unpack(pack);
    const code = await this.unpublished(seal, bytes, base);
    if (code) return endAttempt(this.authority, code);
    await this.bench.publish(seal, bytes);
    return { result: { ok: true, head: seal.head, treeDigest: seal.treeDigest, gitlinksUnchanged: true } };
  }

  /** Why a sealed commit is not published, if so. */
  private async unpublished({ head, treeDigest }: BenchSeal, bytes: Uint8Array, base: string) {
    const { scratch, bench, copy } = this;
    return withBenchPack(scratch, bench.live(), bytes, async read => {
      const [initial, entries] = await Promise.all([read("ls-tree", "-rz", base), read("ls-tree", "-rz", head)]);
      check(sha256(entries) === treeDigest);
      // Ordinary fleetd's train lands no pull request without a change either.
      if (treeDigest === copy.treeDigest) return "turn_no_commit";
      return same(links(initial, true), links(entries, true)) ? undefined : "publish_refused";
    });
  }

  acknowledged() {
    if (this.sealed) this.published.resolve();
  }

  /** The planned turn is done and has ended: the owner confirms its last dispatch is over, and no other may follow it. */
  async reconcile() {
    this.settled = true;
    check(this.last?.sent);
    await this.settle(this.last);
  }
}
