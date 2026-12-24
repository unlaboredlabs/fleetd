import { GhError, type HostPulls, type HostReviews } from "../hub/train/host_types.ts";
import { type PersonFinding, said } from "../hub/reviews/people_rules.ts";
import { TRAIN_MARK } from "../hub/train/text.ts";
import { actor, type Api, count, date, ensure, flag, list, missing, numberOf, repoPath, type Row, row, segment, sha, string, text } from "./origin_api.ts";
import { change } from "./origin_code.ts";
import { policy } from "./origin_checks.ts";
import { pathOf } from "../shared/git_host.ts";

export const pulls = (repo: string) => repoPath(repo) + "/pulls";
export const pr = (repo: string, n: number) => pulls(repo) + "/" + numberOf(String(n));
const labels = (v: unknown) => list(v).map(l => ({ name: text(row(l).name) }));

// Origin omits a deleted account. Check reporters still require an identified actor.
const authorOf = (v: Row) => v.author === undefined ? undefined : actor(v.author);

function ref(v: unknown) {
  const value = row(v);
  return { ref: text(value.ref).replace(/^refs\/heads\//, ""), sha: sha(value.sha) };
}

/**
 * The repo a PR's head is in. Origin's contract has no PR from another repo: a head is a branch of the PR's own, named
 * without one. A head that names another repo all the same is a fork's: null.
 */
function headRepo(head: Row, repo: string) {
  const named = head.repository ?? head.repo;
  if (named === undefined) return { full_name: repo };
  const { fullName } = row(named);
  return typeof fullName === "string" && fullName.toLowerCase() === pathOf(repo).toLowerCase() ? { full_name: repo } : null;
}

/** `repo`: the one it was read from. */
export function readPull(value: unknown, repo: string, n?: number) {
  const v = row(value);
  const number = numberOf(v.number);
  ensure(n === undefined || n === number);
  const head = { ...ref(v.head), repo: headRepo(row(v.head), repo) }, base = ref(v.base), version = row(v.version);
  ensure(version.headSha === head.sha && version.baseSha === base.sha);
  const merged = flag(v.merged), draft = flag(v.draft);
  ensure(v.state === "open" || v.state === "closed");
  if (merged) ensure(v.state === "closed" && !draft);
  else ensure(!v.mergedAt && !v.mergeCommitSha);
  const stack = v.stack === undefined ? undefined : row(v.stack);
  if (stack) text(stack.id);
  return {
    number, title: text(v.title), body: string(v.body), state: v.state, merged, draft, head, base, labels: labels(v.labels),
    created_at: date(v.createdAt), merged_at: merged ? date(v.mergedAt) : undefined, merge_commit_sha: merged ? sha(v.mergeCommitSha) : undefined,
    updated: date(v.updatedAt), closed: v.closedAt ? date(v.closedAt) : undefined,
    author: authorOf(v), url: text(v.webUrl), additions: count(v.additions), deletions: count(v.deletions), changed: count(v.changedFiles),
    parent: stack?.parentPullRequest === undefined ? undefined : numberOf(row(stack.parentPullRequest).number),
  };
}
export type OriginPull = ReturnType<typeof readPull>;

export function review(v: Row) {
  const verdict = text(v.verdict);
  ensure(["approve", "request_changes", "comment"].includes(verdict));
  if (v.dismissal !== undefined) date(row(v.dismissal).dismissedAt);
  const state = v.dismissal ? "DISMISSED" : verdict === "approve" ? "APPROVED" : verdict === "request_changes" ? "CHANGES_REQUESTED" : "COMMENTED";
  return { id: text(v.id), author: authorOf(v), body: string(v.body), submittedAt: date(v.submittedAt),
    commit: { oid: sha(row(v.pullRequestVersion).headSha) }, state };
}
function comment(v: Row) {
  const thread = row(v.thread);
  return { id: text(v.id), author: authorOf(v), body: string(v.body), createdAt: date(v.createdAt),
    thread: text(thread.id), resolved: thread.resolvedAt === undefined ? undefined : date(thread.resolvedAt),
    path: thread.path ? text(thread.path) : undefined, line: count(thread.endLine ?? 0) || count(thread.startLine ?? 0) || undefined };
}

export function originPulls(api: Api, appId?: string) {
  const pull = async (repo: string, n: number) => readPull(await api.get(pr(repo, n)), repo, n);
  const reviews = async (repo: string, n: number) => (await api.all(pr(repo, n) + "/reviews", "reviews")).map(review);
  const comments = async (repo: string, n: number) => (await api.all(pr(repo, n) + "/comments", "comments")).map(comment);
  async function post(repo: string, n: number, body: string, threadId?: string) {
    const data = threadId === undefined ? { body } : { body, threadId: text(threadId) };
    const c = comment(row(await api.request("POST", pr(repo, n) + "/comments", data)));
    ensure(threadId === undefined || c.thread === threadId);
    ensure(c.body === body && c.author?.kind === "app" && (!appId || c.author.id === appId));
    return c.id;
  }
  async function once(repo: string, n: number, message: string) {
    const body = message + "\n\n" + TRAIN_MARK;
    const existing = await comments(repo, n);
    if (!existing.some(c => c.author?.kind === "app" && (!appId || c.author.id === appId) && c.body === body)) await post(repo, n, body);
  }
  async function update(repo: string, n: number, fields: [string, string][]) {
    ensure(fields.every(([key]) => ["title", "body", "state", "base", "draft"].includes(key)));
    const data: Row = Object.fromEntries(fields);
    if (data.draft !== undefined) {
      ensure(data.draft === "true" || data.draft === "false");
      data.draft = data.draft === "true";
    } else if (data.state === "open") data.draft = (await pull(repo, n)).draft; // Omission publishes a draft.
    const edited = readPull(await api.request("PATCH", pr(repo, n), data), repo, n);
    for (const [k, value] of Object.entries(data)) ensure((k === "base" ? edited.base.ref : row(edited)[k]) === value);
  }
  async function byHead(repo: string, branch: string, state: string) {
    ensure(["open", "closed", "all"].includes(state));
    const data = await api.all(`${pulls(repo)}?head=${segment(branch)}&state=${state}`, "pullRequests");
    return data.map(r => {
      const p = readPull(r, repo);
      ensure(p.head.ref === branch && (state === "all" || p.state === state));
      return p;
    });
  }
  async function files(repo: string, n: number) {
    return (await api.all(pr(repo, n) + "/files", "files")).map(f => {
      const { path, previous, status } = change(f);
      return { path, previousPath: previous, status, additions: count(f.additions), deletions: count(f.deletions),
        patch: f.patchTooLarge || !f.patch ? undefined : string(f.patch) };
    });
  }
  const methods: HostPulls & HostReviews = {
    pull, pullsFor: byHead, editPull: update, commentOnce: once, postReviewComment: post, pullFiles: files,
    async openPullFor(repo, branch) { return (await byHead(repo, branch, "open"))[0]?.number; },
    async openPull(repo, head, base, title, body, draft) {
      const existing = await this.openPullFor(repo, head);
      if (existing) {
        await update(repo, existing, [["title", title], ["body", body]]);
        return existing;
      }
      const p = readPull(await api.request("POST", pulls(repo), { head, base, title, body, draft }), repo);
      ensure(p.state === "open" && p.head.ref === head && p.base.ref === base && p.draft === draft && !p.parent);
      return p.number;
    },
    async openPulls(repo) {
      return (await api.page(pulls(repo) + "?state=open&pageSize=100", "pullRequests")).items.map(v => {
        const p = readPull(v, repo);
        ensure(p.state === "open");
        return { ...p, labels: p.labels.map(l => l.name) };
      });
    },
    async close(repo, n, message, deduplicate) {
      if (deduplicate) await once(repo, n, message);
      else await post(repo, n, message + "\n\n" + TRAIN_MARK);
      await update(repo, n, [["state", "closed"]]);
    },
    async reopen(repo, n, message) {
      await once(repo, n, message);
      await update(repo, n, [["state", "open"]]);
    },
    async closedBy() { return undefined; }, // No timeline over REST.
    async pullEvents() { return undefined; },
    async labelActor() { return undefined; },
    async pullComments(repo, n, sinceMs) {
      return (await comments(repo, n))
        .map((c) => ({ atMs: Date.parse(c.createdAt), body: c.body }))
        .filter((c) => Number.isFinite(c.atMs) && c.atMs >= sinceMs);
    },
    async recentPulls() { return { pulls: [], more: false }; },
    async editReviewComment(repo, id, body, n) {
      ensure(typeof id === "string");
      if (!(await comments(repo, n)).some(c => c.id === id && c.author?.kind === "app" && (!appId || c.author.id === appId))) return false;
      try {
        const c = comment(row(await api.request("PATCH", pulls(repo) + "/comments/" + segment(id), { body })));
        ensure(c.id === id && c.body === body);
        return true;
      } catch (e) { if (missing(e)) return false; throw e; }
    },
    async createLabel(repo, name, color, description) {
      const path = repoPath(repo) + "/labels";
      try {
        ensure(row(await api.request("POST", path, { name, color, description })).name === name);
      } catch (e) {
        if (!(e instanceof GhError && e.answer?.status === 409)) throw e;
        ensure((await api.get(path + "/" + segment(name))).name === name);
      }
    },
    async addLabel(repo, n, name) {
      const r = row(await api.request("POST", pr(repo, n) + "/labels", { labels: [name] }));
      ensure(labels(r.labels).some(l => l.name === name));
    },
    async removeLabel(repo, n, name) {
      const r = row(await api.request("DELETE", pr(repo, n) + "/labels/" + segment(name)));
      ensure(!labels(r.labels).some(l => l.name === name));
    },
    async labelledPulls(repo, name) {
      const data = await api.page(pulls(repo) + "?state=open&labels=" + segment(name), "pullRequests");
      return data.items.map(v => {
        const p = readPull(v, repo);
        ensure(p.state === "open" && p.labels.some(l => l.name === name));
        return p.number;
      });
    },
    async addedFiles(repo, n) { return (await files(repo, n)).filter(f => f.status === "added").map(f => f.path); },
    async reviewDecision(repo, n) {
      const p = await pull(repo, n);
      if ((await reviews(repo, n)).some(r => r.state === "CHANGES_REQUESTED")) return "CHANGES_REQUESTED";
      // An app opened the PR. Origin can't tell us whether the approver ordered the work.
      return (await policy(api, repo, p.base.ref, appId)).config.rules.approval ? "REVIEW_REQUIRED" : undefined;
    },
    async people(repo, numbers) {
      const out = new Map<number, PersonFinding[]>();
      for (const n of numbers) {
        const { url, author } = await pull(repo, n);
        const findings: PersonFinding[] = [];
        for (const r of await reviews(repo, n)) {
          if (r.state !== "CHANGES_REQUESTED" || !r.author || r.author.bot) continue;
          const by = r.author.login;
          findings.push({ kind: "changes", by, url, said: r.body ? [said(by, r.body)] : [], keys: ["review:" + r.id] });
        }
        const threads = new Map<string, PersonFinding & { threadId: string }>();
        for (const c of await comments(repo, n)) {
          if (c.resolved || !c.author || c.author.bot) continue;
          const by = c.author.login;
          const f = threads.get(c.thread) ?? { kind: "thread", threadId: c.thread, by, url, said: [], keys: [], path: c.path, line: c.line };
          f.said.push(said(by, c.body));
          if (!f.keys.length || c.author.id !== author?.id) f.keys.push("comment:" + c.id);
          threads.set(c.thread, f);
        }
        out.set(n, [...findings, ...threads.values()]);
      }
      return out;
    },
  };
  async function replyToReview(repo: string, n: number, replyTo: string, body: string) {
    await post(repo, n, body, replyTo);
  }
  return { methods, pull, files, reviews, comments, replyToReview };
}
