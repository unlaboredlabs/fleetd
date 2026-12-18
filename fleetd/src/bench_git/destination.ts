import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { BODY, TITLE } from "../hub/train/bench_mirror.ts";
import { oid } from "../hub/train/bench_store.ts";
import { check, exact, privateHash, type PrivateGitOptions, type PrivatePull, type PrivateSnapshot, type PrivateWrite } from "./contract.ts";
import { Ledger, syncDirectory } from "./ledger.ts";
import { main, pull, Repository } from "./repository.ts";

export class Destination {
  private readonly repo: Repository;
  readonly ledger: Ledger;
  private readonly cancellation = new AbortController();

  constructor(private readonly options: Pick<PrivateGitOptions, "directory" | "identity" | "controlsSha256" | "witness">) {
    this.repo = new Repository(options.directory, options.identity);
    this.ledger = new Ledger(options, this.cancellation.signal);
  }

  private get fenced() { return this.cancellation.signal.aborted; }
  fence = () => this.cancellation.abort();
  live = () => check(!this.fenced && Date.now() < this.options.identity.deadlineMs);

  async provision(rootPack: Uint8Array) {
    await this.ledger.intent(1, { actor: "bootstrap", op: "provision", args: {} }, this.live);
    const root = await this.repo.init(rootPack);
    this.ledger.prepare(root);
    const { refs } = await this.repo.update({}, root, this.live);
    syncDirectory(this.options.directory);
    await this.ledger.result(refs, null);
    this.live();
    await this.snapshot();
  }

  async snapshot(observer = false): Promise<PrivateSnapshot> {
    const refs = await this.repo.refs();
    const { events, prepared, refusals } = this.ledger.read();
    const last = events.at(-1);
    const result = events.findLast(row => row.event === "result");
    check(last && result && (last.event === "result" || observer && this.fenced));
    check(privateHash(result.data.refs) === privateHash(refs) || prepared && privateHash(prepared) === privateHash(refs));
    const prs: PrivatePull[] = [];
    for (const row of events) {
      if (row.event === "result" && row.data.pr) prs[row.submission - 1] = row.data.pr;
    }
    const pr = prs[last.submission - 1] ?? null;
    if (last.event === "result") {
      for (const saved of prs) check(saved.head === refs[pull(saved.number)]);
      if (pr) check(pr.head === refs[this.repo.writer] && pr.base === refs[main]);
    }
    return { identity: this.options.identity, policy: this.ledger.policy, refs, pr, prs, events, refusals };
  }

  async fetch(refs: PrivateSnapshot["refs"], observer: boolean) {
    const before = await this.snapshot(observer);
    check(privateHash(before.refs) === privateHash(refs));
    const pack = await this.repo.pack(before.refs);
    check(privateHash((await this.snapshot(observer)).refs) === privateHash(refs));
    return pack;
  }

  async write(operation: PrivateWrite) {
    this.live();
    const { refs, events, identity, pr } = await this.snapshot();
    const { op, submission } = operation;
    const { writer } = this.repo;
    const { branch, repositoryId } = identity;
    const base = refs[main]!;
    const head = refs[writer] ?? null;
    const current = events.at(-1)!.submission;
    check(submission === (pr?.merged ? current + 1 : current) && submission <= 4);
    const next = { ...refs };
    const intent = (args: Record<string, unknown>) => this.ledger.intent(submission, { actor: "publisher", op, args }, this.live);
    let updated: PrivatePull | null;
    switch (op) {
      case "push": {
        exact(operation, "op submission branch old revision pack");
        exact(operation.revision, "head tree treeDigest metadataSha256");
        const { old, revision, pack } = operation;
        check(operation.branch === branch && old === head && oid(revision.head) && (!head || pr));
        const count = events.filter(row => row.submission === submission && row.event === "intent" && row.data.op === "push").length;
        await intent({ branch, revision: count + 1, old, head: revision.head });
        const repair = pr?.state === "open";
        await this.repo.revision(pack, revision, repair ? pr.head : base, refs);
        next[writer] = revision.head;
        if (repair) next[pull(submission)] = revision.head;
        updated = repair ? { ...pr, head: revision.head } : null;
        break;
      }
      case "open":
        exact(operation, "op submission branch head");
        check(!pr && head && operation.head === head && operation.branch === branch);
        await intent({ branch, head });
        next[pull(submission)] = head;
        updated = { submission, number: submission, repositoryId, branch, head, base, title: TITLE, body: BODY,
          draft: false, state: "open", merged: null, mergeable: true, createdAtMs: Date.now(), updatedAtMs: Date.now() };
        break;
      case "merge": {
        exact(operation, "op submission number base head tree method");
        const { number, method, tree } = operation;
        check(pr?.state === "open" && number === submission && this.ledger.policy.methods.includes(method) && operation.head === head &&
          operation.base === base && pr.number === number && pr.repositoryId === repositoryId && head === pr.head);
        await intent({ number, head, base, method });
        const merged = await this.repo.squash(base, head, tree);
        next[main] = merged;
        updated = { ...pr, state: "closed", base: merged, merged, mergeable: false };
        break;
      }
      default: throw new Error("Unsupported private Git operation");
    }
    this.live();
    this.ledger.prepare(next);
    const result = await this.repo.update(refs, next, this.live);
    if (op === "merge") await this.repo.verifyLanding(result.refs[main]!, base, operation.tree);
    if (updated) updated.updatedAtMs = result.casAtMs;
    await this.ledger.result(result.refs, updated, result.casAtMs);
    this.live();
    return this.snapshot();
  }

  async destroy(capture: (ledger: Uint8Array) => Promise<string>) {
    const { events, refs, refusals } = await this.snapshot();
    check(!refusals.length);
    await this.ledger.intent(events.at(-1)!.submission, { actor: "retirement", op: "destroy", args: {} }, () => check(this.fenced));
    check(privateHash(await this.repo.refs()) === privateHash(refs));
    await this.ledger.capture(capture);
    rmSync(this.options.directory, { recursive: true });
    syncDirectory(dirname(this.options.directory));
    await this.ledger.result({}, null);
  }
}
