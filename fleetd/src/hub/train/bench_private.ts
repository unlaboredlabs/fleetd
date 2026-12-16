import { isDeepStrictEqual as same } from "node:util";
import { assertPrivateAssignment, privateHash, privatePolicy, type PrivateAssignment, type PrivatePublisher,
  type PrivateSnapshot, type PrivateWrite } from "../../bench_git/index.ts";
import type { Hub } from "../api/hub.ts";
import { type BenchSupervisor, BenchTrain, offlineBench } from "./bench.ts";
import { BODY, TITLE, type Published, type Request } from "./bench_mirror.ts";
import { privateObjects, type Objects } from "./bench_private_objects.ts";
import { privateRead } from "./bench_private_reads.ts";
import { type BenchPush, oid, packRevision, requireBench, withBenchPack } from "./bench_store.ts";
import type { GhOut, GhRunner } from "./gh.ts";
import { parseApi } from "./gh_api.ts";

export async function installPrivateBenchTrain(hub: Hub, assignment: PrivateAssignment, supervisor: BenchSupervisor,
  publisher: PrivatePublisher): Promise<BenchTrain> {
  requireBench(!hub.peek("merge_train") && !offlineBench(hub));
  assertPrivateAssignment(assignment);
  requireBench(!/(^|\.)github\.com$/.test(new URL(assignment.endpoint).hostname) && same(publisher.identity, assignment));
  const signal = AbortSignal.any([supervisor.signal, hub.shutdown.signal]);
  const remote: PrivateMirror = new PrivateMirror(structuredClone(assignment), publisher, supervisor.scratch, () => control.live());
  const control: BenchTrain = new BenchTrain(assignment, supervisor, remote.request, remote.push, signal, remote);
  hub.area("offline_bench_train", () => control);
  await control.admit();
  return control;
}

const main = "refs/heads/main";

export class PrivateMirror {
  submission = 1;
  base: string;
  priorHead?: string;
  private observed?: PrivateSnapshot;
  private objects?: Objects;
  private readonly closed: PrivateSnapshot["prs"] = [];

  constructor(readonly identity: PrivateAssignment, private readonly publisher: PrivatePublisher, private readonly scratch: string,
    private readonly live: () => AbortSignal) {
    this.base = identity.base;
  }

  advance(landed: string, previous: Published) {
    const pr = this.observed?.pr;
    requireBench(pr?.merged === landed && pr.number === this.submission && pr.head === previous.head);
    this.closed.push(pr);
    this.priorHead = previous.head;
    this.base = landed;
    this.submission++;
  }

  private async snapshot() {
    this.live();
    requireBench(same(this.publisher.identity, this.identity));
    const state = await this.publisher.snapshot();
    this.live();
    requireBench(same(Object.keys(state).sort(), ["events", "identity", "policy", "pr", "prs", "refs", "refusals"]) &&
      same(state.identity, this.identity) && same(state.refusals, []) &&
      same(state.policy, privatePolicy(state.policy.controlsSha256)) && privateHash(state.policy) === this.identity.policySha256 &&
      (!this.observed || same(state, this.observed)));
    return state;
  }

  private async write(operation: PrivateWrite) {
    const before = this.observed;
    this.live();
    requireBench(before && same(this.publisher.identity, this.identity));
    const result = await this.publisher.write(operation);
    this.live();
    requireBench(result.events.length === before.events.length + 2 && same(result.events.slice(0, -2), before.events));
    const intent = result.events.at(-2);
    requireBench(intent?.event === "intent" && intent.data.op === operation.op && intent.submission === this.submission);
    this.observed = structuredClone(result);
    return result;
  }

  readonly push: BenchPush = async (store, signal, slug, branch, head, old, revision) => {
    requireBench(slug === this.identity.slug && branch === this.identity.branch && revision.head === head &&
      old === (this.observed?.refs[`refs/heads/${branch}`] ?? null));
    await this.write({ op: "push", branch, old, revision, submission: this.submission, pack: await packRevision(store, signal, head) });
  };

  async open(branch: string) {
    const head = this.objects?.head;
    requireBench(head && branch === this.identity.branch && !this.observed?.pr);
    await this.write({ op: "open", branch, head, submission: this.submission });
    return this.submission;
  }

  async inspect(expected?: Published, landed?: { sha: string; method: string }) {
    const state = await this.snapshot();
    const { branch, snapshotTags, repositoryId, policySha256 } = this.identity;
    const { pr, events, refs } = state;
    const intent = events.at(-2);
    const result = events.at(-1);
    requireBench(intent?.event === "intent" && result?.event === "result" && result.data.ok === true &&
      intent.seq === events.length - 1 && result.seq === events.length && result.previous === privateHash(intent) &&
      result.submission === intent.submission && intent.previous === (events.length === 2 ? null : privateHash(events.at(-3))) &&
      result.data.intentSha256 === privateHash(intent) && same(result.data.refs, refs) && same(result.data.pr, pr) &&
      [intent, result].every(row => row.policySha256 === policySha256 && row.identitySha256 === privateHash(this.identity)));
    if (!this.observed) requireBench(events.length === 2 && intent.submission === 1 && intent.data.op === "provision");
    const allowed: Record<string, string> = { [main]: landed?.sha ?? this.base };
    for (const tag of snapshotTags) allowed[tag] = this.identity.base;
    for (const row of this.closed) allowed[`refs/pull/${row.number}/head`] = row.head;
    const head = expected?.head ?? this.priorHead;
    if (head) allowed[`refs/heads/${branch}`] = head;
    if (expected?.number) {
      requireBench(pr && expected.branch === branch && expected.number === this.submission &&
        Number.isSafeInteger(pr.createdAtMs) && pr.createdAtMs <= pr.updatedAtMs && pr.updatedAtMs < this.identity.deadlineMs &&
        same(pr, { number: this.submission, submission: this.submission, branch, head, base: allowed[main], repositoryId,
          title: TITLE, body: BODY, draft: false, state: landed ? "closed" : "open", merged: landed?.sha ?? null,
          mergeable: !landed, createdAtMs: pr.createdAtMs, updatedAtMs: pr.updatedAtMs }));
      allowed[`refs/pull/${this.submission}/head`] = expected.head;
    } else requireBench(same(pr, expected ? null : this.closed.at(-1) ?? null));
    requireBench(same(refs, allowed) && same(state.prs, expected?.number ? [...this.closed, pr] : this.closed));
    if (!this.objects || this.objects.main !== allowed[main] || this.objects.head !== head) {
      const pack = await this.publisher.fetch({ ...refs });
      this.objects = await withBenchPack(this.scratch, this.live(), pack, read => privateObjects(read, state));
    }
    if (expected) {
      const commit = this.objects.commits.get(expected.head);
      requireBench(commit?.tree.sha === expected.tree && this.objects.history(expected.head).some(row => row.sha === this.base));
      if (landed) {
        const merged = this.objects.commits.get(landed.sha);
        requireBench(landed.method === "squash" && merged?.tree.sha === expected.tree && same(merged.parents, [{ sha: this.base }]));
      }
    }
    this.observed = structuredClone(state);
  }

  readonly request: Request = async call => {
    if (call.method !== "PUT") {
      requireBench(this.objects);
      return privateRead(call, await this.snapshot(), this.objects);
    }
    const pr = this.observed?.pr;
    requireBench(pr?.state === "open" && pr.number === this.submission && !call.include &&
      call.path === `repos/${this.identity.slug}/pulls/${pr.number}/merge` && same(call.fields,
        [["merge_method", "squash"], ["sha", pr.head], ["commit_message", BODY], ["commit_title", TITLE]]));
    const tree = this.objects?.commits.get(pr.head)?.tree.sha;
    requireBench(tree);
    const state = await this.write({ op: "merge", submission: this.submission, number: pr.number, head: pr.head,
      base: this.base, tree, method: "squash" });
    const sha = state.pr?.merged;
    requireBench(sha && oid(sha) && state.refs[main] === sha);
    return { exitCode: 0, stdout: JSON.stringify({ merged: true, sha }), stderr: "" };
  };

  reader(available: () => void, merge: Request, checked: (read: () => Promise<GhOut>) => Promise<GhOut>): GhRunner {
    return { run: async args => {
      available();
      const call = parseApi(args);
      if (!call || call.input !== undefined || call.headers.length > 1 || (call.headers.length && call.headers[0]?.[0] !== "Accept")) {
        return checked(async () => { throw new Error("Unsupported private Bench request"); });
      }
      if (call.method !== "PUT") return checked(() => this.request(call));
      requireBench(call.include && call.headers[0]?.[1] === "application/vnd.github+json" && call.fields.length === 4 &&
        call.fields.every(([key, value], index) => typeof value === "string" && key === ["merge_method", "sha", "commit_title", "commit_message"][index]) &&
        call.fields[0]?.[1] === "squash");
      const result = await merge(call);
      return { ...result, stdout: `HTTP/1.1 200 OK\r\n\r\n${result.stdout}` };
    } };
  }
}
