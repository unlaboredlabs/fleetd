import { isDeepStrictEqual as same } from "node:util";
import { privateHash, type PrivateAssignment, type PrivatePull, type PrivateRefs, type PrivateServiceEvent,
  type PrivateSnapshot } from "../bench_git/index.ts";
import { BODY, TITLE } from "../hub/train/bench_mirror.ts";
import { oid, requireBench } from "../hub/train/bench_store.ts";
import type { Journal } from "./store.ts";

type Intent = Extract<PrivateServiceEvent, { event: "intent" }>["data"];
type Result = Extract<PrivateServiceEvent, { event: "result" }>["data"];

export function projection(pull: PrivatePull | null) {
  if (!pull) return null;
  const { submission, number, repositoryId, branch, base, head, title, body, draft, state, merged } = pull;
  return { submission, number, repositoryId, branch, base, head, title, body, draft, state, merged };
}

export class Ledger {
  readonly events: PrivateServiceEvent[] = [];
  private readonly prs: PrivatePull[] = [];
  private expected?: Intent;
  private pending?: { intentSha256: string; ackSha256: string };
  refs: PrivateRefs = {};
  pr: PrivatePull | null = null;
  times?: { casAtMs: number; ledgerAtMs: number; resultAckAtMs: number };

  constructor(private readonly identity: PrivateAssignment, private readonly journal: Journal) {}

  authorize(intent: Intent) {
    requireBench(!this.expected && !this.pending);
    this.expected = intent;
  }

  private transition(submission: number, intent: Intent, result: Result) {
    const { branch, repositoryId, base, snapshotTags } = this.identity;
    const { op, args } = intent;
    const refs = { ...this.refs };
    const main = "refs/heads/main";
    const writer = `refs/heads/${branch}`;
    const pull = `refs/pull/${submission}/head`;
    const { pr } = result;
    if (op === "destroy") {
      requireBench(!pr && same(result.refs, {}));
      this.refs = {};
      this.pr = null;
      return;
    }
    if (op === "provision") {
      for (const tag of snapshotTags) refs[tag] = base;
      refs[main] = base;
    } else if (op === "push") {
      requireBench(args.old === (refs[writer] ?? null) && typeof args.head === "string" && oid(args.head));
      refs[writer] = args.head;
      if (refs[pull]) refs[pull] = args.head;
    } else if (op === "open") {
      requireBench(!refs[pull] && args.head === refs[writer] && this.pr === null);
      refs[pull] = refs[writer]!;
    } else {
      requireBench(op === "merge" && this.pr?.state === "open" && args.head === refs[pull] && args.base === refs[main] &&
        pr?.merged && oid(pr.merged) && !Object.values(refs).includes(pr.merged));
      refs[main] = pr.merged;
    }
    const closed = op === "merge";
    requireBench(same(refs, result.refs) && same(projection(pr), refs[pull] ? {
      submission, number: submission, repositoryId, branch, base: refs[main], head: refs[writer], title: TITLE, body: BODY,
      draft: false, state: closed ? "closed" : "open", merged: closed ? refs[main] : null,
    } : null));
    if (pr) {
      const last = this.prs[submission - 1];
      requireBench(Number.isSafeInteger(pr.createdAtMs) && Number.isSafeInteger(pr.updatedAtMs) &&
        pr.createdAtMs <= pr.updatedAtMs && (!last || pr.createdAtMs === last.createdAtMs && pr.updatedAtMs >= last.updatedAtMs) &&
        pr.mergeable === !closed && same(pr, { ...projection(pr), createdAtMs: pr.createdAtMs,
          updatedAtMs: pr.updatedAtMs, mergeable: pr.mergeable }));
      this.prs[submission - 1] = pr;
    }
    this.pr = pr;
    this.refs = refs;
  }

  async observe(row: PrivateServiceEvent, submission: number, check: () => Promise<void>) {
    const previous = this.events.at(-1);
    const intent = this.expected;
    requireBench(intent && row.seq === this.events.length + 1 && row.previous === (previous ? privateHash(previous) : null) &&
      row.identitySha256 === this.journal.identitySha256 && row.policySha256 === this.identity.policySha256 &&
      row.submission === submission && row.atMs >= (previous?.atMs ?? 0) && row.atMs <= Date.now() &&
      same(Object.keys(row).sort(), ["atMs", "data", "event", "identitySha256", "policySha256", "previous", "seq", "submission"]));
    await this.journal.retain(`service-${row.seq}`, row);
    await check();
    if (row.event === "intent") {
      requireBench(!this.pending && same(row.data, intent));
      const intentSha256 = await this.journal.record(submission, "intent", intent);
      const ackSha256 = await this.journal.record(submission, "ack", { intentSha256 });
      this.pending = { intentSha256, ackSha256 };
    } else {
      requireBench(row.event === "result" && this.pending && previous?.event === "intent" && row.data.ok === true &&
        row.data.intentSha256 === privateHash(previous));
      const { refs, pr, casAtMs, ledgerAtMs } = row.data;
      const times = intent.op === "merge" ? { casAtMs, ledgerAtMs } : {};
      requireBench(same(row.data, { intentSha256: privateHash(previous), ok: true, refs, pr, ...times }));
      this.transition(submission, intent, row.data);
      await this.journal.record(submission, "result", { ...this.pending, ok: true, refs, pr: projection(pr), ...times });
      if (intent.op === "merge") {
        requireBench(casAtMs && ledgerAtMs && previous.atMs <= casAtMs && casAtMs <= ledgerAtMs && ledgerAtMs <= row.atMs);
        this.times = { casAtMs, ledgerAtMs, resultAckAtMs: Date.now() };
      }
      this.expected = this.pending = undefined;
    }
    this.events.push(row);
    await check();
  }

  matches(snapshot: PrivateSnapshot) {
    this.complete();
    requireBench(privateHash(snapshot.policy) === this.identity.policySha256 && same(snapshot, { identity: this.identity,
      policy: snapshot.policy, refs: this.refs, pr: this.pr, prs: this.prs, events: this.events, refusals: [] }));
  }

  complete() {
    requireBench(!this.expected && !this.pending);
  }
}
