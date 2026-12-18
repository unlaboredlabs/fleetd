import { isDeepStrictEqual as same } from "node:util";
import { check, digest, exact, privateHash, sha256 } from "../bench_git/contract.ts";
import type { CheckoutCheck } from "../bench_witness/index.ts";
import type { BenchSeal, BenchTrain } from "../hub/train/bench.ts";
import type { BenchDispatch, BenchPin } from "../hub/train/bench_evidence.ts";
import { withBenchPack } from "../hub/train/bench_store.ts";
import type { SessionLaunch } from "../shared/sessions.ts";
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

export class Gate {
  private readonly checks: CheckoutCheck[] = [];
  private generation?: string;
  private dispatch?: BenchDispatch;
  private launch?: Extract<BenchPin, { op: "launchIntent" }>;
  private sent = false;
  private sealed = false;
  readonly finished = Promise.withResolvers<void>();
  constructor(private bench: BenchTrain, private authority: Authority, private planned: SessionLaunch,
    private copy: Awaited<ReturnType<typeof snapshot>>, private uid: number, private revision: number,
    private consume: (id: string) => void) {}

  async handle(op: string, { request, pack, proof }: Callback) {
    const { trialId, repoId } = this.authority.enrollment;
    const { projectId, sessionId, runId, task, prompt } = this.planned;
    const { taskId, attempt } = task!;
    const { result, treeDigest } = this.copy;
    const { head, branch, base, lease, parent } = result;
    const writer = branch !== null;
    const { generation, dispatchId } = request;
    check(!this.sealed && uuid(generation) && (!this.generation || generation === this.generation));
    const path = `/home/fleetd-bench/.bench-vm-node/worktrees/${projectId}/${sessionId}`;
    const common = { trialId, projectId, repoId, generation, sessionId, taskId, attempt, runId, head };
    const checkout = { path, parentTaskId: null };
    if (op === "verify") {
      const reason = this.checks.length ? "handoff" : "fresh";
      check(this.checks.length < 2 && same(request, { ...common, ...checkout, reason }));
      if (!this.generation) this.consume(generation);
      this.generation = generation;
      this.checks.push({ reason, head, treeDigest });
      return { result: { ok: true, head, treeDigest, gitlinksUnchanged: true } };
    }
    check(op === "revision" && this.checks.length === 2 && uuid(dispatchId));
    const dispatch = { ...common, dispatchId, alias: null, role: "worker", writer, review: !writer, treeDigest };
    const work = { ...dispatch, ...checkout, gitlinksUnchanged: true, uid: this.uid, workPath: `/usr/lib/fleetd-bench/sessions/${this.uid}/work` };
    const action = request.op;
    if (action === "stage") {
      check(!this.dispatch && same(request, { ...work, op: action }));
      this.consume(dispatchId);
      this.dispatch = dispatch;
      return { result, pack: this.copy.pack };
    }
    check(same(this.dispatch, dispatch));
    if (action === "launchIntent" || action === "sendIntent") {
      const { argsSha256, configSha256, listenerPort, nodeConfigSha256, inputSha256 } = request;
      const pin = (action === "launchIntent" ? { op: action, argsSha256, configSha256, listenerPort, nodeConfigSha256 } :
        { op: action, inputSha256 }) as BenchPin;
      check(same(request, { ...dispatch, ...checkout, ...pin }));
      if (pin.op === "launchIntent") {
        check(!this.launch && pin.listenerPort > 0);
        this.launch = pin;
      } else {
        check(this.launch && !this.sent && inputSha256 === privateHash([{ type: "text", text: prompt, text_elements: [] }]));
        this.sent = true;
      }
      await this.bench.pin(dispatch, pin);
      return { result: { ok: true, dispatchId, ...pin } };
    }
    check(action === "publish" && writer && this.launch && this.sent && proof && pack);
    const { pid, start, leaf, mountNsIno, pidNsIno, netnsIno, checkoutIno, entrypointSha256 } = request;
    check(same(request, { ...work, op: action, configSha256: this.launch.configSha256, listenerPort: this.launch.listenerPort,
      pid, start, leaf, mountNsIno, pidNsIno, netnsIno, checkoutIno, entrypointSha256 }) &&
      Number.isSafeInteger(pid) && Number(pid) > 1 && leaf === dispatchId && typeof entrypointSha256 === "string" && digest(entrypointSha256) &&
      [start, mountNsIno, pidNsIno, netnsIno, checkoutIno].every(value => typeof value === "string" && /^[0-9]+$/.test(value)));
    const { seal } = proof;
    exact(seal, "taskId attempt sessionId runId alias generation dispatch revision previous checks head tree treeDigest metadataSha256");
    check(same(proof, { base, branch, parent, lease, seal }) && same(seal, { ...seal, taskId, attempt, sessionId, runId,
      alias: null, generation, dispatch: dispatchId, revision: this.revision + 1, previous: this.revision ? head : null }));
    this.sealed = true;
    await this.bench.publish(seal, unpack(pack));
    return { result: { ok: true, head: seal.head, treeDigest: seal.treeDigest, gitlinksUnchanged: true } };
  }

  acknowledged() {
    if (this.sealed || this.dispatch?.review && this.sent) this.finished.resolve();
  }

  async reconcile() {
    await this.finished.promise;
    this.authority.live();
    const dispatch = this.dispatch!;
    check(await this.authority.scope.supervisor.reconcile(dispatch.dispatchId, this.checks) === true);
    this.authority.live();
  }
}
