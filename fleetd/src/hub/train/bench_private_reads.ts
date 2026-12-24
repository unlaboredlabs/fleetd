import { isDeepStrictEqual } from "node:util";
import type { PrivatePull, PrivateSnapshot } from "../../bench_git/index.ts";
import type { Objects } from "./bench_private_objects.ts";
import { requireBench } from "./bench_store.ts";
import type { GhOut } from "./gh.ts";
import type { ApiCall } from "./gh_api.ts";
import { CLASSIC_RULE, encodeUrl } from "./github.ts";
import { historyQuery } from "./reverts.ts";

const json = "application/vnd.github+json";

function graph(call: ApiCall, { identity, policy }: PrivateSnapshot, objects: Objects) {
  const [owner, name] = identity.slug.split("/") as [string, string];
  requireBench(call.method === "POST");
  if (isDeepStrictEqual(call.fields, [["query", CLASSIC_RULE], ["owner", owner], ["name", name], ["ref", "refs/heads/main"]])) {
    requireBench(policy.rules.length === 0);
    return { data: { repository: { ref: { branchProtectionRule: null } } } };
  }
  const paths = call.fields.slice(4).map(([, value]) => String(value));
  const { query, vars } = historyQuery(owner, name, objects.main, paths);
  requireBench(paths.length && paths.length <= 50 && isDeepStrictEqual(call.fields, [["query", query], ...vars]));
  const object = Object.fromEntries(paths.map((path, index) => {
    requireBench(objects.compare?.files.some(file => file.filename === path));
    const nodes = objects.history(objects.main).flatMap(({ sha, parents, commit }) => {
      const blob = objects.trees.get(sha)!.get(path);
      const prior = parents[0] && objects.trees.get(parents[0].sha)!.get(path);
      return blob === prior ? [] : [{ oid: sha, messageHeadline: commit.message.split("\n")[0],
        committedDate: commit.committer.date, file: blob ? { oid: blob } : null }];
    });
    return [`f${index}`, { nodes }];
  }));
  return { data: { repository: { object } } };
}

export function privateRead(call: ApiCall, state: PrivateSnapshot, objects: Objects): GhOut {
  const { identity, refs, policy, prs } = state;
  const { main, head, commits, history, compare } = objects;
  const accept = call.headers[0]?.[1] ?? json;
  const answer = (value: unknown, type = json, missing = false) => {
    requireBench(value !== undefined && accept === type);
    const status = missing ? "404 Not Found" : "200 OK";
    const body = missing || type === json ? JSON.stringify(value) : String(value);
    return { exitCode: missing ? 1 : 0, stdout: call.include ? `HTTP/1.1 ${status}\r\n\r\n${body}` : body, stderr: missing ? "HTTP 404" : "" };
  };
  if (call.path === "graphql") return answer(graph(call, state, objects));
  const prefix = `repos/${identity.slug}`;
  requireBench(call.method === "GET" && !call.fields.length && (call.path === prefix || call.path.startsWith(`${prefix}/`)));
  const path = call.path.slice(prefix.length);
  const repo = { id: identity.repositoryId, full_name: identity.slug, default_branch: "main", private: policy.private };
  const pull = (row: PrivatePull) => ({
    number: row.number, title: row.title, body: row.body, state: row.state, draft: row.draft,
    head: { repo, ref: row.branch, sha: row.head }, base: { repo, ref: "main", sha: row.base },
    labels: policy.labels, comments: policy.comments.length, review_comments: policy.reviews.length,
    mergeable: row.mergeable, merged: !!row.merged, merge_commit_sha: row.merged,
    merged_at: row.merged ? new Date(row.updatedAtMs).toISOString() : null,
    created_at: new Date(row.createdAtMs).toISOString(), updated_at: new Date(row.updatedAtMs).toISOString(),
  });
  switch (path) {
    case "": return answer({ ...repo, archived: false, permissions: { admin: false }, allow_merge_commit: false,
      allow_rebase_merge: false, allow_squash_merge: policy.methods.includes("squash"),
      squash_merge_commit_title: "PR_TITLE", squash_merge_commit_message: "PR_BODY" });
    case "/branches/main": return answer({ protected: !!policy.rules.length, commit: { sha: main },
      protection: { required_status_checks: { contexts: policy.statuses, checks: policy.checks } } });
    case "/rules/branches/main": return answer(policy.rules);
    case "/rulesets?includes_parents=true": return answer(policy.rules);
    case "/actions/workflows?per_page=100": return answer({ total_count: policy.workflows.length, workflows: policy.workflows });
    case "/actions/runs?branch=main&event=schedule&status=completed&per_page=50": return answer({ workflow_runs: policy.jobs });
    case "/pulls?state=open&sort=created&direction=desc&per_page=100": return answer(prs.filter(row => row.state === "open").map(pull));
    // No push list is kept: a check seen before is waited for, as on hosts that tell none.
    case "/activity?per_page=100": return answer([]);
    case "/pulls?state=all&per_page=100": return answer([...prs].reverse().map(pull));
    case "/pulls?state=all&sort=updated&direction=desc&per_page=100": return answer([...prs].sort((a, b) => b.updatedAtMs - a.updatedAtMs).map(pull));
    case "/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1":
      return answer(prs.filter(row => row.state === "closed").reverse().map(pull));
  }
  for (const branch of ["main", identity.branch]) {
    if (path === `/activity?ref=${encodeUrl(`refs/heads/${branch}`, false)}&per_page=100`) return answer([]);
    if (path === `/git/ref/heads/${branch}`) {
      const sha = refs[`refs/heads/${branch}`];
      requireBench(sha);
      return answer({ object: { sha } });
    }
    for (const filter of ["open", "closed", "all"]) {
      if (path === `/pulls?head=${identity.slug.split("/")[0]}:${branch}&state=${filter}&per_page=10`) {
        return answer(prs.filter(row => row.branch === branch && (filter === "all" || row.state === filter)).reverse().map(pull));
      }
    }
  }
  const content = /^\/contents\/(\.github\/workflows|\.fleetd\/(?:train|regenerate)\.json)\?ref=(main|[0-9a-f]{40})$/.exec(path);
  if (content) {
    const sha = content[2] === "main" ? main : content[2]!;
    requireBench(sha === main || sha === head);
    const type = content[1] === ".github/workflows" ? json : "application/vnd.github.raw";
    const value = content[1] === ".fleetd/train.json" ? objects.settings.get(sha) : undefined;
    return value !== undefined ? answer(value, type) : answer({ message: "Not Found" }, type, true);
  }
  const recent = /^\/commits\?sha=(main|[0-9a-f]{40})&per_page=([1-9][0-9]?|100)$/.exec(path);
  if (recent) return answer(history(recent[1] === "main" ? main : recent[1]!).slice(0, Number(recent[2])));
  const ref = /^(?:\/git\/commits\/|\/commits\/|\/actions\/runs\?head_sha=)([0-9a-f]{40}|main)(.*)$/.exec(path);
  if (ref) {
    const sha = ref[1] === "main" ? main : ref[1]!;
    const commit = commits.get(sha);
    requireBench(commit);
    switch (path) {
      case `/git/commits/${sha}`: return answer(commit);
      case `/commits/${sha}`: {
        const change = objects.changes.get(sha);
        requireBench(change);
        return answer({ ...commit, files: change.files });
      }
      case `/commits/${ref[1]}/check-runs?filter=all&per_page=1`:
      case `/commits/${ref[1]}/check-runs?per_page=100`: return answer({ total_count: policy.checks.length, check_runs: policy.checks });
      case `/commits/${ref[1]}/statuses?per_page=1`: return answer(policy.statuses);
      case `/commits/${ref[1]}/status?per_page=100`: return answer({ statuses: policy.statuses });
      case `/actions/runs?head_sha=${ref[1]}&per_page=100`: return answer({ workflow_runs: policy.jobs });
    }
  }
  for (const row of prs) if (path === `/pulls/${row.number}`) return answer(pull(row));
  requireBench(compare && head && state.pr?.head === head);
  const ancestors = new Set(history(main).map(commit => commit.sha));
  const range = history(head);
  const common = range.findIndex(commit => ancestors.has(commit.sha));
  requireBench(common >= 0);
  const ordered = range.slice(0, common).reverse();
  if (path === `/compare/${main}...${head}` || path === `/compare/main...${head}`) {
    if (accept === "application/vnd.github.diff") return answer(compare.diff, accept);
    return answer({ base_commit: commits.get(main), merge_base_commit: range[common], commits: ordered,
      total_commits: ordered.length, files: compare.files });
  }
  const page = /^\/pulls\/([1-4])\/(files|commits)\?per_page=100&page=([1-9][0-9]*)$/.exec(path);
  requireBench(page && Number(page[1]) === state.pr.number && Number.isSafeInteger(Number(page[3])));
  const start = (Number(page[3]) - 1) * 100;
  const rows = page[2] === "files" ? compare.files : ordered;
  requireBench(start <= rows.length);
  return answer(rows.slice(start, start + 100));
}
