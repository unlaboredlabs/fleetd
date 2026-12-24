import { prUrl } from "../../shared/git_host.ts";
import type { HostPulls, HostReviews, Pull } from "../../hub/train/host_types.ts";
import { TRAIN_MARK } from "../../hub/train/text.ts";
import { type PersonFinding, said } from "../../hub/reviews/people_rules.ts";
import {
  type Api,
  type Row,
  bool,
  date,
  ensure,
  key,
  list,
  name,
  nullable,
  number,
  oid,
  one,
  part,
  pr,
  query,
  root,
  row,
  rows,
  string,
} from "./api.ts";
import { rules } from "./rules.ts";

export function actor(value: unknown) {
  const a = row(value);
  switch (one(a.kind, "github", "local", "unavailable")) {
    case "local":
      return { login: name(a.handle), bot: a.bot === undefined ? false : bool(a.bot) };
    case "github":
      return { login: name(a.login), bot: one(a.accountType, "user", "organization", "bot") === "bot" };
    case "unavailable":
      return { login: name(a.actorId), bot: undefined };
  }
}

export function readPull(p: Row, repo: string, n?: number) {
  const state = one(p.state, "open", "closed", "merged");
  const merged = state === "merged";
  ensure(n === undefined || p.number === n);
  const source = p.sourceRepo === null ? null : row(p.sourceRepo);
  const headRepo = source ? key(`${name(source.owner)}/${name(source.name)}`) : bool(p.isCrossFork) ? undefined : key(repo);
  const mergedAt = p.mergedAt === null ? null : date(p.mergedAt);
  const result = p.mergeResultOid === null ? null : oid(p.mergeResultOid);
  ensure(merged === !!mergedAt && merged === !!result);
  const pull: Pull = {
    number: number(p.number),
    title: name(p.title),
    state: merged ? "closed" : state,
    draft: bool(p.draft),
    merged,
    merged_at: mergedAt,
    merge_commit_sha: result,
    created_at: date(p.createdAt),
    body: nullable(p.description),
    head: { ref: name(p.sourceBranch), sha: oid(p.headOid), repo: headRepo ? { full_name: headRepo } : null },
    base: { ref: name(p.targetBranch), sha: p.observedBaseOid === null ? undefined : oid(p.observedBaseOid) },
    labels: [],
    additions: p.additions === null ? undefined : number(p.additions, 0),
    deletions: p.deletions === null ? undefined : number(p.deletions, 0),
  };
  return { pull, state, id: name(p.id), version: number(p.version, 0), updated: date(p.updatedAt), raw: p };
}
export type Detail = ReturnType<typeof readPull>;
export async function detail(api: Api, repo: string, n: number) {
  return readPull(await api.get(pr(repo, n)), repo, n);
}

// Lists omit the body, repository of the head, merge result and observed base.
export async function* details(api: Api, repo: string, state: string, branch?: string) {
  const states = state === "all" ? ["open", "closed", "merged"] : state === "closed" ? ["closed", "merged"] : [one(state, "merged", "open")];
  const path = query(root(repo) + "/pulls/", {
    states: JSON.stringify(states),
    sort: "newest",
    ...(branch && { sourceBranches: JSON.stringify([branch]) }),
  });
  for await (const page of api.pages(path)) {
    for (const item of rows(page.items)) {
      if (branch && name(item.sourceBranch) !== branch) continue;
      const d = await detail(api, repo, number(item.number));
      if (!states.includes(d.state)) continue;
      if (branch && (d.pull.head.ref !== branch || d.pull.head.repo?.full_name !== key(repo))) continue;
      yield d;
    }
  }
}

const label = (l: Row) => ({ id: name(l.id), name: name(l.name) });
const labels = async (api: Api, path: string) => (await api.items(path + "/labels")).map(label);

export function pulls(api: Api): Omit<HostPulls, "pullFiles" | "addedFiles"> {
  async function setLabel(repo: string, n: number, title: string, add: boolean) {
    const path = pr(repo, n);
    const { version } = await detail(api, repo, n);
    const current = await labels(api, path);
    if (current.some((l) => l.name === title) === add) return;
    const ids = current.filter((l) => l.name !== title).map((l) => l.id);
    if (add) ids.push(name((await labels(api, root(repo))).find((l) => l.name === title)?.id));
    const result = await api.request("PUT", path + "/labels", { expectedVersion: version, labelIds: ids });
    const kept = rows(result.items).map(label);
    ensure(number(result.version, 0) >= version && kept.length === ids.length && ids.every((id) => kept.some((l) => l.id === id)));
  }
  async function post(repo: string, n: number, body: string, once = false) {
    if (once) {
      const me = name(api.call.installation?.actorId);
      if ((await comments(api, repo, n)).some((c) => c.body === body && c.authorActorId === me)) return;
    }
    await postComment(api, repo, n, body);
  }
  async function change(repo: string, n: number, d: Detail, action: "close" | "reopen" | "draft" | "ready") {
    const result = await api.request("POST", pr(repo, n) + "/" + action, { expectedVersion: d.version });
    const next = readPull(result, repo, n);
    ensure(next.id === d.id && next.state === (action === "close" ? "closed" : "open"));
    if (action === "draft" || action === "ready") ensure(next.pull.draft === (action === "draft"));
    return next;
  }
  return {
    async pull(repo, n) {
      const { pull } = await detail(api, repo, n);
      pull.labels = await labels(api, pr(repo, n));
      return pull;
    },
    async openPullFor(repo, branch) {
      for await (const d of details(api, repo, "open", branch)) return d.pull.number;
    },
    async openPull(repo, head, base, title, body, draft) {
      const n = await this.openPullFor(repo, head);
      if (n !== undefined) {
        await this.editPull(repo, n, [
          ["title", title],
          ["body", body],
        ]);
        return n;
      }
      const id = name((await api.get(root(repo) + "/")).id);
      const made = await api.request(
        "POST",
        root(repo) + "/pulls/",
        {
          repo: id,
          source: head,
          target: base,
          title,
          description: body,
          submissionKey: crypto.randomUUID(),
        },
        201,
      );
      const d = readPull(made, repo);
      ensure(d.state === "open" && d.pull.head.ref === head && d.pull.base.ref === base && d.raw.repoId === id);
      if (draft && !d.pull.draft) await change(repo, d.pull.number, d, "draft");
      return d.pull.number;
    },
    async pullsFor(repo, branch, state) {
      const out: Pull[] = [];
      for await (const { pull } of details(api, repo, state, branch)) {
        pull.labels = await labels(api, pr(repo, pull.number));
        out.push(pull);
      }
      return out;
    },
    async openPulls(repo) {
      const out = [];
      for await (const { pull } of details(api, repo, "open")) {
        const { number, title, head, body, draft } = pull;
        out.push({ number, title, head, body: body ?? "", draft, labels: (await labels(api, pr(repo, number))).map((l) => l.name) });
      }
      return out;
    },
    async editPull(repo, n, fields) {
      let d = await detail(api, repo, n);
      const patch: Row = {};
      let state, draft;
      for (const [k, v] of fields) {
        if (k === "state") state = one(v, "open", "closed");
        else if (k === "draft") draft = one(v, "true", "false") === "true";
        else patch[{ title: "title", body: "description", base: "targetBranch" }[one(k, "title", "body", "base")]] = v;
      }
      if (Object.keys(patch).length) {
        d = readPull(await api.request("PATCH", pr(repo, n), { ...patch, expectedVersion: d.version }), repo, n);
        ensure(Object.entries(patch).every(([k, v]) => d.raw[k] === v));
      }
      if (state === "open" && d.state !== state) d = await change(repo, n, d, "reopen");
      if (draft !== undefined && d.pull.draft !== draft) d = await change(repo, n, d, draft ? "draft" : "ready");
      if (state === "closed" && d.state !== state) await change(repo, n, d, "close");
    },
    async close(repo, n, comment, once) {
      if (comment) await post(repo, n, `${comment}\n\n${TRAIN_MARK}`, once);
      await this.editPull(repo, n, [["state", "closed"]]);
    },
    async reopen(repo, n, comment) {
      await this.editPull(repo, n, [["state", "open"]]);
      if (comment) await this.commentOnce(repo, n, comment);
    },
    // No PR timeline or automatic close attribution.
    async pullEvents() {
      return undefined;
    },
    async labelActor() {
      return undefined;
    },
    async pullComments(repo, n, sinceMs) {
      return (await comments(api, repo, n))
        .map((c) => ({ atMs: Date.parse(date(c.createdAt)), body: nullable(c.body) ?? "" }))
        .filter((c) => Number.isFinite(c.atMs) && c.atMs >= sinceMs);
    },
    async recentPulls() {
      return { pulls: [], more: false };
    },
    async closedBy() {
      return undefined;
    },
    commentOnce: (repo, n, comment) => post(repo, n, `${comment}\n\n${TRAIN_MARK}`, true),
    async createLabel(repo, title, color, description) {
      const path = root(repo);
      if ((await labels(api, path)).some((l) => l.name === title)) return;
      const made = await api.request("POST", path + "/labels", { name: title, color: "#" + color.replace(/^#/, ""), description }, 201);
      ensure(label(made).name === title);
    },
    addLabel: (repo, n, title) => setLabel(repo, n, title, true),
    removeLabel: (repo, n, title) => setLabel(repo, n, title, false),
    async labelledPulls(repo, title) {
      const items = await api.items(query(root(repo) + "/pulls/", { state: "open" }));
      return items
        .filter(
          (p) =>
            one(p.state, "open") &&
            rows(p.labels)
              .map(label)
              .some((l) => l.name === title),
        )
        .map((p) => number(p.number));
    },
  };
}

async function postComment(api: Api, repo: string, n: number, body: string) {
  const c = await api.request("POST", pr(repo, n) + "/comments/", { body }, 201);
  ensure(c.body === body);
  return name(c.id);
}
const comments = (api: Api, repo: string, n: number) => api.items(pr(repo, n) + "/comments/");

export async function reviews(api: Api, repo: string, n: number) {
  return (await api.items(pr(repo, n) + "/reviews"))
    .map((r) => ({
      ...actor(r.author),
      id: name(r.id),
      actor: name(r.authorActorId),
      at: date(r.createdAt),
      dismissed: r.dismissedAt !== null && !!date(r.dismissedAt),
      verdict: one(r.verdict, "approve", "request_changes", "comment"),
      body: nullable(r.body) ?? "",
      sha: oid(r.commitOid),
    }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function reviewApi(api: Api): HostReviews & {
  replyToReview(repo: string, n: number, replyTo: string, body: string): Promise<void>;
} {
  return {
    async reviewDecision(repo, n) {
      const d = await detail(api, repo, n);
      const status = await api.get(pr(repo, n) + "/status");
      ensure(status.id === d.id && status.version === d.version && status.headOid === d.pull.head.sha && status.baseOid === d.pull.base.sha);
      const merge = row(status.merge);
      if (list(merge.reasons).map(name).includes("changes-requested")) return "CHANGES_REQUESTED";
      const r = await rules(api, repo, d.pull.base.ref);
      // The app opened the PR. Until fleetd knows the starter's account, even a
      // host approval cannot prove the starter didn't approve their own work.
      if (r.approvals) return "REVIEW_REQUIRED";
    },
    async people(repo, numbers) {
      const result = new Map<number, PersonFinding[]>();
      for (const n of numbers) {
        const findings: PersonFinding[] = [];
        const url = prUrl(key(repo), n);
        const latest = new Map<string, Awaited<ReturnType<typeof reviews>>[number]>();
        for (const r of await reviews(api, repo, n)) {
          if (!r.bot && !r.dismissed && r.verdict !== "comment") latest.set(r.actor, r);
        }
        for (const r of latest.values())
          if (r.verdict === "request_changes") {
            findings.push({ kind: "changes", by: r.login, url, said: [said(r.login, r.body)], keys: [`review:${r.id}`] });
          }
        const threads = new Map<string, Row[]>();
        for (const c of await comments(api, repo, n)) {
          if (nullable(c.path) === null) continue;
          const id = name(c.threadId);
          if (!threads.has(id)) threads.set(id, []);
          threads.get(id)!.push(c);
        }
        for (const thread of threads.values()) {
          thread.sort((a, b) => Date.parse(date(a.createdAt)) - Date.parse(date(b.createdAt)));
          const first = thread[0]!;
          const { login, bot } = actor(first.author);
          if (bot || (first.resolvedAt !== null && date(first.resolvedAt))) continue;
          const people = thread.filter((c) => !actor(c.author).bot && nullable(c.deletedAt) === null && nullable(c.hiddenAt) === null);
          if (!people.length) continue;
          const finding: PersonFinding = {
            kind: "thread",
            by: login,
            url,
            path: name(first.path),
            line: first.line === null ? undefined : number(first.line),
            said: people.map((c) => said(actor(c.author).login, string(c.body))),
            keys: people.map((c) => `comment:${name(c.id)}`),
          };
          findings.push(Object.assign(finding, { replyTo: name(first.id) }));
        }
        result.set(n, findings);
      }
      return result;
    },
    async replyToReview(repo, n, replyTo, body) {
      const c = await api.request("POST", pr(repo, n) + "/comments/" + part(replyTo) + "/replies", { body }, 201);
      ensure(name(c.id) && c.body === body);
    },
    async postReviewComment(repo, n, body) {
      return "gc-" + (await postComment(api, repo, n, body));
    },
    async editReviewComment(repo, id, body, n) {
      ensure(typeof id === "string" && id.startsWith("gc-"));
      const path = pr(repo, n) + "/comments/" + part(id.slice(3));
      const answer = await api.call("GET", path + "/detail");
      if (answer.status === 404) return false;
      ensure(answer.status === 200);
      const c = row(answer.body);
      ensure(c.id === id.slice(3));
      const updated = await api.request("PATCH", path, { body, expectedVersion: number(c.version, 0) });
      ensure(updated.id === c.id && updated.body === body);
      return true;
    },
  };
}
