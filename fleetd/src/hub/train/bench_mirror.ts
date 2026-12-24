import type { GhOut, GhRunner } from "./gh.ts";
import { parseApi, requestOf, type ApiCall } from "./gh_api.ts";
import { CLASSIC_RULE, type MergeMethod, READ_TRIES } from "./github.ts";
import { type BenchBase, type BenchRevision, oid, requireBench, trialSlug } from "./bench_store.ts";

export type Mirror = BenchBase & { slug: string; repositoryId: number; snapshotTags: string[] };
export type Published = BenchRevision & { branch: string; number: number };
export const TITLE = "Offline Bench submission";
export const BODY = "Verified offline trial revision.";

type Commit = { sha: string; tree: { sha: string }; parents: { sha: string }[] };
type PullRef = { ref: string; sha: string; repo: { id: number; full_name: string } };
type MirrorPull = {
  number: number; title: string; body: string; draft: boolean; state: string; head: PullRef; base: PullRef;
  labels: unknown[]; merged: boolean; merge_commit_sha: string | null; comments: number; review_comments: number;
};

export type Request = (call: ApiCall) => Promise<GhOut>;

export function benchRequest(token: () => Promise<string>, live: () => AbortSignal): Request {
  return async call => {
    const credential = await token();
    requireBench(credential);
    const { url, init } = requestOf(call, credential);
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.any([live(), AbortSignal.timeout(30_000)]) });
    if (!call.include && call.method === "GET") requireBench(response.status === 200 && !response.headers.has("link"));
    const head = call.include ? `HTTP/1.1 ${response.status} ${response.statusText}\r\n\r\n` : "";
    return { exitCode: response.ok ? 0 : 1, stdout: head + await response.text(), stderr: response.ok ? "" : `HTTP ${response.status}` };
  };
}

function empty(value: unknown): void {
  requireBench(Array.isArray(value) && value.length === 0);
}

export class BenchMirror {
  private readonly revisions = new Set<string>();
  private lastOpen?: Published;

  constructor(readonly target: Mirror, private readonly request: Request) {
    requireBench(trialSlug(target.slug) && Number.isSafeInteger(target.repositoryId) &&
      target.repositoryId > 0 && oid(target.base) && oid(target.baseTree));
    requireBench(Array.isArray(target.snapshotTags) && new Set(target.snapshotTags).size === target.snapshotTags.length &&
      target.snapshotTags.every(tag => /^refs\/tags\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(tag) && !tag.includes("..") && !tag.endsWith(".lock") && !tag.endsWith(".")));
  }

  private async api<T>(path: string, fields: ApiCall["fields"] = []): Promise<T> {
    const result = await this.request({ method: fields.length ? "POST" : "GET", path: `repos/${this.target.slug}${path}`,
      fields, include: false, headers: [] });
    requireBench(result.exitCode === 0);
    return JSON.parse(result.stdout);
  }

  async inspect(expected?: Published, landed?: { sha: string; method: MergeMethod }, attempt = 1): Promise<void> {
    const { slug, repositoryId, base, baseTree } = this.target;
    const repo = await this.api<{ id: number; full_name: string; private: boolean; archived: boolean; default_branch: string }>("");
    requireBench(repo.id === repositoryId && repo.full_name === slug && repo.private === true && repo.archived === false && repo.default_branch === "main");
    const main = await this.api<{ protected: boolean; commit: { sha: string }; protection?: { required_status_checks?: { contexts?: string[]; checks?: unknown[] } } }>("/branches/main");
    requireBench(main.protected === false && main.commit.sha === (landed?.sha ?? base));
    const required = main.protection?.required_status_checks;
    if (required) {
      empty(required.contexts);
      if (required.checks !== undefined) empty(required.checks);
    }
    empty(await this.api("/rulesets?includes_parents=true"));
    empty(await this.api("/rules/branches/main"));
    const workflows = await this.api<{ total_count: number; workflows: unknown[] }>("/actions/workflows?per_page=1");
    requireBench(workflows.total_count === 0);
    empty(workflows.workflows);
    const refs = await this.api<{ ref: string; object: { sha: string; type: string } }[]>("/git/matching-refs/");
    const allowed = new Map(this.target.snapshotTags.map(tag => [tag, base]));
    allowed.set("refs/heads/main", main.commit.sha);
    if (expected) allowed.set(`refs/heads/${expected.branch}`, expected.head);
    requireBench(Array.isArray(refs));
    let preview: string | undefined;
    if (expected?.number) {
      allowed.set(`refs/pull/${expected.number}/head`, expected.head);
      const mergeRef = `refs/pull/${expected.number}/merge`;
      const generated = !landed && refs.find(ref => ref.ref === mergeRef);
      if (generated) {
        preview = generated.object.sha;
        requireBench(oid(preview));
        allowed.set(mergeRef, preview);
      }
    }
    requireBench(refs.length === allowed.size);
    for (const ref of refs) {
      requireBench(ref.object.type === "commit" && allowed.get(ref.ref) === ref.object.sha && allowed.delete(ref.ref));
    }
    const root = await this.api<Commit>(`/git/commits/${base}`);
    requireBench(root.sha === base && root.tree.sha === baseTree);
    empty(root.parents);
    const tree = await this.api<{ truncated: boolean; tree: { path: string }[] }>(`/git/trees/${baseTree}?recursive=1`);
    requireBench(tree.truncated === false && Array.isArray(tree.tree) && tree.tree.every(entry =>
      typeof entry.path === "string" && entry.path.length && !/^\.github\/workflows(?:\/|$)/i.test(entry.path)));
    this.revisions.add(base);
    if (expected) this.revisions.add(expected.head);
    if (landed) this.revisions.add(landed.sha);
    for (const sha of this.revisions) {
      const checks = await this.api<{ total_count: number; check_runs: unknown[] }>(`/commits/${sha}/check-runs?filter=all&per_page=1`);
      requireBench(checks.total_count === 0);
      empty(checks.check_runs);
      empty(await this.api(`/commits/${sha}/statuses?per_page=1`));
    }
    const pulls = await this.api<{ number: number }[]>("/pulls?state=all&per_page=2");
    if (!expected) return empty(pulls);
    const head = await this.api<Commit>(`/git/commits/${expected.head}`);
    requireBench(head.sha === expected.head && head.tree.sha === expected.tree);
    if (!expected.number) return empty(pulls);
    requireBench(Array.isArray(pulls) && pulls.length === 1 && pulls[0]?.number === expected.number);
    const pull = await this.api<MirrorPull>(`/pulls/${expected.number}`);
    requireBench(pull.number === expected.number && pull.title === TITLE && pull.body === BODY && pull.draft === false &&
      pull.head.ref === expected.branch && pull.head.sha === expected.head && pull.base.ref === "main" &&
      [pull.head, pull.base].every(ref => ref.repo.id === repositoryId && ref.repo.full_name === slug) &&
      pull.comments === 0 && pull.review_comments === 0);
    empty(pull.labels);
    empty(await this.api(`/pulls/${expected.number}/reviews?per_page=1`));
    if (!landed) {
      requireBench(pull.state === "open" && pull.merged === false && pull.base.sha === base);
      if (preview) {
        const commit = await this.api<Commit>(`/git/commits/${preview}`);
        requireBench(commit.sha === preview && commit.parents.length === 2 && commit.parents[0]?.sha === base);
        const previous = this.lastOpen;
        const stale = previous?.number === expected.number && previous.head !== expected.head &&
          commit.parents[1]?.sha === previous.head && commit.tree.sha === previous.tree;
        requireBench(stale || (commit.parents[1]?.sha === expected.head && commit.tree.sha === expected.tree));
        if (stale || pull.merge_commit_sha === null) {
          requireBench(attempt < READ_TRIES);
          return this.inspect(expected, landed, attempt + 1);
        }
        requireBench(pull.merge_commit_sha === preview);
      }
      this.lastOpen = expected;
      return;
    }
    requireBench(pull.state === "closed" && pull.merged === true && pull.merge_commit_sha === landed.sha);
    const merged = await this.api<Commit>(`/git/commits/${landed.sha}`);
    const parents = landed.method === "merge" ? [base, expected.head] : [base];
    requireBench(merged.sha === landed.sha && merged.tree.sha === expected.tree &&
      JSON.stringify(merged.parents.map(parent => parent.sha)) === JSON.stringify(parents));
  }

  async open(branch: string): Promise<number> {
    const pull = await this.api<{ number: number }>("/pulls", [["head", branch], ["base", "main"], ["title", TITLE], ["body", BODY], ["draft", false]]);
    requireBench(Number.isSafeInteger(pull.number) && pull.number > 0);
    return pull.number;
  }

  reader(live: () => void, merge: (call: ApiCall) => Promise<GhOut>): GhRunner {
    const repo = `repos/${this.target.slug}`;
    return { run: async args => {
      live();
      const call = parseApi(args);
      requireBench(call && !call.input && call.include && call.headers.every(([key]) => ["Accept", "If-None-Match"].includes(key)));
      if (call.method === "PUT") return merge(call);
      if (call.path === "graphql") {
        const [owner, name] = this.target.slug.split("/");
        requireBench(call.method === "POST" && JSON.stringify(call.fields) === JSON.stringify([
          ["query", CLASSIC_RULE], ["owner", owner], ["name", name], ["ref", "refs/heads/main"],
        ]));
      } else {
        requireBench(call.method === "GET" && !call.fields.length && (call.path === repo || call.path.startsWith(`${repo}/`)) &&
          (call.path === repo || /^\/(?:pulls|commits|activity|compare|git\/(?:ref|commits)|branches\/main|rules\/branches\/main|actions\/(?:workflows|runs)|contents\/\.(?:github\/workflows|fleetd))(?:[/?]|$)/.test(call.path.slice(repo.length))) &&
          !/(?:\\|#|%2e|%5c|\/\.\.?\/|\/comments|\/reviews|\/issues|\/logs)/i.test(call.path) &&
          new URL(call.path, "https://api.github.com/").pathname === `/${call.path.split("?")[0]}`);
      }
      const result = await this.request(call);
      if (call.path === `${repo}/rules/branches/main`) requireBench(result.exitCode === 0);
      return result;
    } };
  }
}
