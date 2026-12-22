import { isDeepStrictEqual as same } from "node:util";
import { assertPrivateAssignment, privateHash, provisionPrivateGit, type PrivateAssignment, type PrivateGit,
  type PrivateGitOptions, type PrivatePublisher } from "../bench_git/index.ts";
import type { BenchAssignment, BenchSeal, BenchSupervisor } from "../hub/train/bench.ts";
import { requireBench } from "../hub/train/bench_store.ts";
import type { Change } from "../shared/contracts.ts";
import { Approval, textInput } from "./approval.ts";
import { pin, retireTrial, type Custody } from "./custody.ts";
import { checkGrade, repairPrompt, type Grade, type GradeRequest } from "./grade.ts";
import { inspectLanding, type Submission } from "./landing.ts";
import { Ledger, projection } from "./ledger.ts";
import { Journal, sha256, type EvidenceSink, type Payload } from "./store.ts";

export type TrialHost = Omit<BenchSupervisor, "verify" | "witness"> & {
  verify(identity: PrivateAssignment, seal?: BenchSeal): Promise<boolean>;
  witness(identity: PrivateAssignment, key: Parameters<BenchSupervisor["witness"]>[1]): ReturnType<BenchSupervisor["witness"]>;
};
export type CheckoutCheck = { reason: "fresh" | "reuse" | "handoff"; head: string; treeDigest: string };
export type TrialOptions = Pick<PrivateGitOptions, "directory" | "identity" | "cert" | "key" | "rootPack"> & {
  host: TrialHost; custody: Custody; sink: EvidenceSink; originalPrompt: string;
  grade(request: GradeRequest, snapshot: Uint8Array, signal: AbortSignal): Promise<Grade>;
  delivered(dispatchId: string): Promise<string>;
  captureLedger(raw: Uint8Array): Promise<string>;
  readback(): Promise<number>;
  reconcile(dispatchId: string, checks: CheckoutCheck[]): Promise<true>;
};
type Status = "active" | "fenced" | "closed" | "held";

export async function startPrivateTrial(options: TrialOptions) {
  const { host, custody, directory, cert, key, originalPrompt, grade, delivered } = options;
  const { scratch } = host;
  const identity = structuredClone(options.identity);
  assertPrivateAssignment(identity);
  const { branch, deadlineMs } = identity;
  const journal = new Journal(identity, options.sink);
  const ledger = new Ledger(identity, journal);
  const reports = new Set<number>();
  const changes = new Set<string>();
  const submissions: Submission[] = [];
  const pending = new Map<string, Payload>();
  const stop = new AbortController();
  let state: Status = "active";
  let service: PrivateGit;
  let current = new Approval(1, identity.base, identity, ledger, reports, changes);
  let repair: { gradeSha256: string; promptSha256: string; inputSha256: string; sent?: { dispatchId: string; inputSha256: string };
    /** Every dispatch whose delivered text was measured, with its input. */
    measured: Map<string, string> } | undefined;
  let verifiedRevision = 0;
  let graded: Awaited<ReturnType<typeof submit>> | undefined;
  let busy = false;
  let retiring = false;
  let controllerRows = 0;
  let accesses = 0;
  let attempts = 0;
  let held: Promise<void> | undefined;
  const status = (): Status => state;
  const record = (event: string, data: Payload) => journal.record(current.number, event, data);

  function hold() {
    if (state === "held") return;
    state = "held";
    service?.fence();
    stop.abort();
    clearTimeout(timer);
    held = (async () => {
      const { identitySha256 } = journal;
      const quarantine = Promise.resolve().then(() => custody.quarantine(identitySha256)).catch(() => null);
      const unknown = { revision: verifiedRevision };
      await record("transferUnknown", unknown).catch(() => journal.retain("unknown", { identity, ...unknown }).catch(() => {}));
      if (service) {
        try { await journal.retain("held-snapshot", await service.observer.snapshot()); } catch {}
        await service.stop().catch(() => {});
      }
      const isolation = await quarantine;
      if (isolation) await journal.retain("held-isolation", isolation).catch(() => {});
      const history = { held: true as const, identitySha256, journalSha256: await journal.verify().catch(() => null),
        serviceSha256: privateHash(ledger.events), controlTip: journal.controlTip };
      try { await journal.retain("held-reconciliation", await custody.reconcile(history)); } catch {}
    })();
  }

  const timer = setTimeout(hold, Math.max(0, deadlineMs - Date.now()));
  timer.unref();
  host.signal.addEventListener("abort", hold, { once: true });
  custody.signal.addEventListener("abort", hold, { once: true });
  function live() {
    requireBench(!stop.signal.aborted && !custody.signal.aborted && !host.signal.aborted && (retiring || Date.now() < deadlineMs));
  }
  async function guard<T>(action: () => Promise<T>) {
    try {
      live();
      const value = await action();
      live();
      return value;
    } catch (error) {
      hold();
      throw error;
    }
  }

  const controls = await guard(async () => {
    const pinned = await pin(identity, custody, journal);
    requireBench(await host.verify(structuredClone(identity)) === true);
    return pinned;
  });
  async function check() {
    live();
    await journal.verify();
    requireBench(same(controls, await custody.measure()));
    live();
  }
  async function observe() {
    await check();
    const snapshot = await service.observer.snapshot();
    ledger.matches(snapshot);
    live();
    return snapshot;
  }
  async function begin(baseTree: string, priorGradeSha256: string | null) {
    verifiedRevision = 0;
    await record("submissionStart", { base: current.base, baseTree, branch, deadlineMs, priorGradeSha256 });
    live();
    graded = undefined;
    state = "active";
  }
  await guard(async () => {
    const setup = { directory, identity, cert, key, rootPack: options.rootPack, controlsSha256: privateHash(controls), onRefusal: hold };
    await journal.control("bootstrap", { controlsSha256: setup.controlsSha256 }, check, async () => {
      ledger.authorize({ actor: "bootstrap", op: "provision", args: {} });
      service = await provisionPrivateGit({ ...setup, async witness(event) {
        try {
          await ledger.observe(structuredClone(event), current.number, check);
          return true;
        } catch {
          hold();
          return false;
        }
      } });
      if (stop.signal.aborted) {
        await service.stop();
        stop.signal.throwIfAborted();
      }
      requireBench(same(service.observer.identity, identity) && same(service.publisher.identity, identity));
      const initial = await observe();
      return { snapshotSha256: await journal.retain("provisioned", initial) };
    });
    await begin(identity.baseTree, null);
  });

  async function exclusive<T>(action: () => Promise<T>) {
    return guard(async () => {
      requireBench(!busy && !retiring);
      busy = true;
      try {
        await check();
        return await action();
      } finally { busy = false; }
    });
  }
  const publisher: PrivatePublisher = Object.freeze({
    identity: service!.publisher.identity,
    snapshot: () => guard(async () => {
      await check();
      const snapshot = await service.publisher.snapshot();
      ledger.matches(snapshot);
      return snapshot;
    }),
    fetch: refs => guard(async () => {
      await check();
      requireBench(same(refs, ledger.refs));
      return service.publisher.fetch({ ...refs });
    }),
    async write(input) {
      const operation = structuredClone(input);
      const { pack, ...request } = operation.op === "push" ? operation : { ...operation, pack: undefined };
      const attempt = { ...request, ...(pack ? { packSha256: sha256(pack) } : {}) };
      const saved = journal.retain(`attempt-${++attempts}`, attempt).catch(() => null);
      return exclusive(async () => {
        requireBench(await saved && state === "active");
        const args = current.consume(operation);
        await observe();
        ledger.authorize({ actor: "publisher", op: operation.op, args });
        const answer = await service.publisher.write(operation);
        live();
        if (operation.op === "merge") state = "fenced";
        const snapshot = await observe();
        requireBench(same(snapshot, answer));
        return answer;
      });
    },
  });

  async function controller(input: Payload) {
    const row = structuredClone(input);
    if (row.event === "transferUnknown") { hold(); return false; }
    return exclusive(async () => {
      const { event, submission, ...data } = row;
      requireBench(submission === current.number && typeof event === "string");
      for (const [field, value] of Object.entries(identity)) {
        requireBench(same(data[field], value));
        delete data[field];
      }
      if (["revisionIntent", "pullIntent", "revisionVerified", "mergeIntent", "mergeVerified"].includes(event)) data.branch = branch;
      await journal.retain(`controller-${++controllerRows}`, row);
      if (repair?.sent) {
        const { gradeSha256, promptSha256, sent: { dispatchId, inputSha256 } } = repair;
        requireBench(textInput(await delivered(dispatchId)) === inputSha256);
        if (!repair.measured.size) await record("repairDelivered", { gradeSha256, promptSha256, dispatchId });
        repair.measured.set(dispatchId, inputSha256);
        repair.sent = undefined;
      }
      current.accept(event, data);
      if (event === "sendIntent") {
        const dispatch = data.dispatch as Payload;
        pending.set(String(dispatch.dispatchId), dispatch);
      }
      if (repair && event === "revisionIntent") {
        const { dispatchId, inputSha256 } = data.turn as Payload;
        requireBench(typeof dispatchId === "string" && inputSha256 === repair.measured.get(dispatchId));
        repair = undefined;
      }
      if (repair && event === "sendIntent" && (data.dispatch as Payload).writer === true) {
        const { dispatchId } = data.dispatch as Payload;
        const { inputSha256 } = data;
        requireBench(typeof dispatchId === "string" && dispatchId && typeof inputSha256 === "string");
        const continued = current.continues(dispatchId);
        requireBench(continued ? repair.measured.has(continued) : inputSha256 === repair.inputSha256);
        repair.sent = { dispatchId, inputSha256 };
      }
      requireBench(await host.record(structuredClone(row)) === true);
      await record(event, data);
      if (event === "revisionVerified") verifiedRevision = current.seals.length;
      if (event === "mergeVerified") await record("fence", { writesStopped: true });
      return true;
    });
  }

  async function submit(change: Change) {
    requireBench(state === "fenced" && pending.size === 0);
    const { merged, seals } = current.landed(change);
    submissions.push({ merged, seals });
    const number = current.number;
    const { tree, treeDigest } = seals.at(-1)!;
    const { refs, pr } = await observe();
    let pack: Uint8Array;
    const { proof, readbackAtMs, snapshotSha256 } = await journal.control("archiveLanding", { refs, number }, check, async () => {
      pack = await service.observer.fetch(refs);
      const proof = await inspectLanding(scratch, pack, identity, submissions, stop.signal);
      const snapshot = await observe();
      await journal.retain(`change-${number}`, { ...change });
      await journal.retain(`readback-${number}`, snapshot);
      const snapshotSha256 = await journal.retain(`snapshot-${number}`, pack);
      await journal.inventory();
      const before = Date.now();
      const readbackAtMs = await options.readback();
      requireBench(Number.isSafeInteger(readbackAtMs) && before <= readbackAtMs && readbackAtMs <= Date.now());
      return { proof, readbackAtMs, snapshotSha256 };
    });
    requireBench(ledger.times && ledger.times.resultAckAtMs <= readbackAtMs);
    const landedSha256 = await record("landed", { number, changeId: change.changeId, merged, parents: [current.base], tree,
      treeDigest, refs, pr: projection(pr), ...proof, ...ledger.times, readbackAtMs });
    const request = { identitySha256: journal.identitySha256, submission: number, number, merged, tree,
      changeSha256: proof.changeSha256, landedSha256, readbackAtMs };
    const disposition = await journal.control("grade", request, check, async () => structuredClone(await grade({ ...request }, pack, stop.signal)));
    await journal.retain(`qa-${number}`, disposition);
    await observe();
    const result = checkGrade(request, originalPrompt, disposition);
    const gradeSha256 = await record("grade", result);
    return { result, gradeSha256, snapshotSha256 };
  }

  async function disposition(change: Change) {
    if (graded) {
      current.landed(change);
      await observe();
      return graded;
    }
    graded = await submit(structuredClone(change));
    if (graded.result.decision !== "repairable") service.fence();
    return graded;
  }

  const supervisor = {
    scratch, signal: stop.signal,
    acknowledge(row: Payload) {
      return guard(async () => {
        requireBench(!retiring && row.identitySha256 === journal.identitySha256 && Number.isSafeInteger(row.atMs) &&
          typeof row.event === "string" && row.data && typeof row.data === "object");
        requireBench(same(controls, await custody.measure()));
        const { dispatchId, note } = row.data as Payload;
        if (row.event === "dispatchFailed" && note) current.recovers(dispatchId, note);
        return journal.retain(`access-${++accesses}`, structuredClone(row));
      });
    },
    verify(assignment: BenchAssignment | PrivateAssignment, seal?: BenchSeal) {
      return exclusive(async () => {
        requireBench(state === "active" && same(assignment, identity));
        const candidate = structuredClone(seal);
        requireBench(await host.verify(structuredClone(identity), structuredClone(candidate)) === true);
        if (candidate) current.verify(candidate);
        await observe();
        return true;
      });
    },
    record: controller,
    reconcile(dispatchId: string, checks: CheckoutCheck[]) {
      return exclusive(async () => {
        const dispatch = pending.get(dispatchId);
        requireBench(dispatch && same(checks, [current.continues(dispatchId) ? "reuse" : "fresh", "handoff"].map(reason => ({
          reason, head: dispatch.head, treeDigest: dispatch.treeDigest,
        }))));
        requireBench(await options.reconcile(dispatchId, structuredClone(checks)) === true);
        await journal.retain(`reconciled-${dispatchId}`, { dispatchId, checks });
        pending.delete(dispatchId);
        current.reconciled(dispatchId);
        return true as const;
      });
    },
    witness(assignment: BenchAssignment | PrivateAssignment, key: Parameters<TrialHost["witness"]>[1]) {
      return guard(async () => {
        requireBench(state === "active" && same(assignment, identity));
        return host.witness(structuredClone(identity), key);
      });
    },
    reviewFile: (head: string, path: string) => guard(() => host.reviewFile(head, path)),
    nextSubmission(change: Change) {
      return exclusive(async () => {
        const { result, gradeSha256 } = await disposition(change);
        requireBench(result.decision === "repairable" && result.nextPromptSha256 && current.number < 4);
        const text = repairPrompt(originalPrompt, result.feedback);
        repair = { gradeSha256, promptSha256: result.nextPromptSha256, measured: new Map(),
          inputSha256: textInput(text) };
        current = new Approval(current.number + 1, result.merged, identity, ledger, reports, changes);
        await begin(result.tree, gradeSha256);
        return { submission: current.number, base: result.merged, baseTree: result.tree, priorGradeSha256: gradeSha256,
          feedback: result.feedback, nextPromptSha256: result.nextPromptSha256 };
      });
    },
  };

  async function retire(change?: Change): Promise<"held" | "closed"> {
    if (status() === "closed") return "closed";
    try {
      requireBench(change && !busy && !retiring);
      service.fence();
      const { result, snapshotSha256 } = await exclusive(() => disposition(change));
      requireBench(result.decision === "pass" || result.decision === "terminal");
      requireBench(attempts === ledger.events.filter(row => row.event === "intent" && row.data.actor === "publisher").length);
      retiring = true;
      clearTimeout(timer);
      await retireTrial(custody, controls, service, ledger, journal, current.number, snapshotSha256, directory, scratch, check, options.captureLedger);
      live();
      state = "closed";
      stop.abort();
      host.signal.removeEventListener("abort", hold);
      return "closed";
    } catch {
      hold();
      await held;
      return "held";
    }
  }

  const canRepair = (change: Change) => exclusive(async () => (await disposition(change)).result.decision === "repairable");
  const scoped = {
    publisher,
    supervisor: {
      signal: supervisor.signal, verify: supervisor.verify, witness: supervisor.witness, record: supervisor.record,
      reviewFile: supervisor.reviewFile, nextSubmission: supervisor.nextSubmission, acknowledge: supervisor.acknowledge,
      reconcile: supervisor.reconcile, canRepair, cancel: hold,
      async requestRetirement(change: Change) {
        requireBench(state === "fenced" && graded && graded.result.decision !== "repairable" && !retiring);
        current.landed(change);
        void retire(structuredClone(change));
        return true as const;
      },
    },
  };
  return { publisher, supervisor, canRepair, cancel: hold, retire, status, scoped };
}
