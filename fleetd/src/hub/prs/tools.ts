// pr_list, pr_get, pr_files and pr_diff. All read-only.
import { commitUrl, hostOf, prUrl as buildPrUrl } from "../../shared/git_host.ts";
import type { Change, PrMergeOutput, PrPriorityOutput, PrReviewEntry, PrRow, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { redact } from "../../shared/redact.ts";
import { allows } from "../auth/allows.ts";
import { isHuman, requireRole, whoOf } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { intOr, optionalText, positive, projectRef, repo as repoInput, text } from "../train/input.ts";
import { clip, isoMs, project as projectRow } from "../train/seams.ts";
import { GhError, hostApi, UNSUPPORTED, type HostApi } from "../train/host_api.ts";
import { trainArea } from "../train/index.ts";
import { hubReviewChoose } from "../reviews/choose.ts";
import { amendReview, ownerAssignment } from "../reviews/amend.ts";
import { dbStamp } from "../store/table_version.ts";
import { TaskRecords } from "../tasks/records.ts";
import {
  agentReview,
  count,
  fillCouncils,
  fillCtx,
  fillHolds,
  history,
  listTasksCtx,
  ownerOf,
  pageLandings,
  personReview,
  prChanges,
  prsGithub,
  projectChanges,
  projectRepos,
  projectTasks,
  verdicts,
} from "./index.ts";
import * as join from "./join.ts";
import type { PrPages, Read } from "./shapes.ts";
import { listPage, PR_FILES_PAGE } from "./page.ts";

export { listPage, PR_FILES_PAGE, PR_LIST_MAX } from "./page.ts";

export function register(tools: Registry): void {
  tools.add("pr_list", (hub, caller, input) => prList(hub, caller, input as Record<string, unknown>));
  tools.add("pr_get", (hub, caller, input) => prGet(hub, caller, input as Record<string, unknown>));
  tools.add("pr_files", (hub, caller, input) => prFiles(hub, caller, input as Record<string, unknown>));
  tools.add("pr_diff", (hub, caller, input) => prDiff(hub, caller, input as Record<string, unknown>));
  tools.add("pr_priority", (hub, caller, input) => prPriority(hub, caller, input as Record<string, unknown>));
  tools.add("pr_merge", (hub, caller, input) => prMerge(hub, caller, input as Record<string, unknown>));
  tools.add("review_choose", (hub, caller, input) => hubReviewChoose(hub, caller, input as Record<string, unknown>));
  tools.add("review_amend", amendReview);
}

const URGENT_PERSON_ONLY = "Only a person may mark a PR urgent.";
const URGENT_PERSON_ONLY_FIX = "Ask a person to change this PR's priority from the app.";

function parseUrgent(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  throw new ToolError("invalid", `urgent: expected boolean, got ${String(raw)}`, "Pass urgent: true or false.");
}

async function prPriority(hub: Hub, caller: Caller, input: Record<string, unknown>): Promise<PrPriorityOutput> {
  const repo = repoInput(input, "repo");
  const number = positive(input, "number");
  const urgent = parseUrgent(input.urgent);
  const project = ownerOf(hub, repo);
  if (!project) {
    throw new ToolError("not_found", `No bot of this workspace lands PRs on ${repo}.`, "pr_list shows a bot's PRs.");
  }
  requireRole(caller, "operate", project.machineId);
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", URGENT_PERSON_ONLY, URGENT_PERSON_ONLY_FIX);
  }
  trainArea(hub).train.setUrgent(repo, number, urgent);
  return {
    urgent,
    next: urgent
      ? `Marked ${repo}#${number} urgent in the merge train.`
      : `Returned ${repo}#${number} to normal priority in the merge train.`,
  };
}

/** Whether `caller` may press Merge on a PR of `project`: a person who may operate it, never a lead or an agent. */
const mayMerge = (caller: Caller, project: ProjectRef): boolean => isHuman(caller) && caller.person !== undefined && allows(caller, "operate", project.machineId);

/** A row as `caller` reads it: only who may merge the PR is offered to (`PrQueue.canMerge`). */
const forCaller = (caller: Caller, project: ProjectRef, row: PrRow): PrRow => {
  if (row.queue?.canMerge === undefined || mayMerge(caller, project)) return row;
  const { canMerge: _, ...queue } = row.queue;
  return { ...row, queue };
};

/**
 * A person's Merge button: the merge train merges the PR for them, with the checks it makes of every other. Never a lead's
 * or an agent's call, whoever's turn it runs in.
 */
async function prMerge(hub: Hub, caller: Caller, input: Record<string, unknown>): Promise<PrMergeOutput> {
  const repo = repoInput(input, "repo");
  const number = positive(input, "number");
  const project = ownerOf(hub, repo, number);
  if (!project) throw new ToolError("not_found", `No bot of this workspace lands PRs on ${repo}.`, "pr_list shows a bot's PRs.");
  requireRole(caller, "operate", project.machineId);
  if (caller.person === undefined || !mayMerge(caller, project)) {
    throw new ToolError("forbidden", "Only a person may merge this PR.", "Don't merge it or ask another agent to: the person presses Merge in the chat or on the PR.");
  }
  const { personId } = caller.person;
  trainArea(hub).train.askMerge(repo, number, { personId, name: whoOf(caller) });
  return { asked: true, next: `fleetd is merging ${repo}#${number}.` };
}

/** GitHub keeps its own cached reader. A missing reader on another host must never fall back to GitHub. */
async function readPages<T>(hub: Hub, repo: string, read: (pages: Partial<PrPages>) => Promise<Read<T>> | undefined): Promise<Read<T>> {
  const host = hostOf(repo);
  try {
    const client: HostApi & Partial<PrPages> | PrPages = host.id === "github" ? prsGithub(hub) : hostApi(trainArea(hub).train, repo);
    const answer = await read(client) ?? UNSUPPORTED;
    if ("kind" in answer) throw new ToolError("failed", `${host.name} doesn’t support this PR view.`, undefined, answer.kind);
    return answer;
  } catch (error) {
    if (error instanceof GhError) return { error: error.message };
    throw error;
  }
}

const errorText = (error: string | undefined) => (error === undefined ? {} : { githubError: clip(error, 300) });

type PrListEntry = {
  prs: PrRow[];
  nextCursor?: string;
  githubError?: string;
  truncated?: true;
  pagesRead: [string, boolean, string | undefined][];
};

const prListCache = new WeakMap<Hub, { stamp: string; entries: Map<string, PrListEntry> }>();
const PR_LIST_CACHE_MAX = 32;

async function prList(hub: Hub, caller: Caller, input: Record<string, unknown>) {
  const project = projectRef(input, "projectRef");
  requireRole(caller, "read", project.machineId);
  if (projectRow(hub.db.conn, project) === undefined) {
    throw new ToolError(
      "not_found",
      `No bot ${project.projectId} on ${project.machineId}.`,
      `Call project_get with machineId ${project.machineId} and no projectId.`,
      undefined,
      "It was removed, or its machine was: the list of bots has the ones that are left.",
    );
  }
  const now = hub.clock.now();
  // No closedSince: every PR, so later pages reach the oldest.
  const since = optionalText(input, "closedSince", 1, 100);
  const closedSince = since === undefined ? "" : join.normalizeIso(since);
  const cursor = optionalText(input, "cursor", 1, 400);
  let after: join.RowKey | undefined;
  if (cursor !== undefined) {
    after = join.keyOfCursor(cursor);
    if (!after) {
      throw new ToolError(
        "invalid",
        "That cursor is not one pr_list gave.",
        "Pass a page's nextCursor as it came, or leave cursor out for the first page.",
      );
    }
  }
  const gh = prsGithub(hub);
  const beforeDb = dbStamp(hub.db.conn);
  const stamp = `${beforeDb}:${gh.listGeneration()}`;
  const cacheKey = `${project.machineId}\u0000${project.projectId}|${closedSince}|${cursor ?? ""}`;
  let cached = prListCache.get(hub);
  if (cached?.stamp === stamp) {
    const hit = cached.entries.get(cacheKey);
    if (hit && hit.pagesRead.every(([repo, closed, afterCur]) => gh.isPageFresh(repo, closed, afterCur))) {
      return {
        prs: hit.prs.map((r) => forCaller(caller, project, r)),
        ...(hit.nextCursor !== undefined ? { nextCursor: hit.nextCursor } : {}),
        ...errorText(hit.githubError),
        at: isoMs(now),
        next: "pr_get with a row's repo and number reads it in full.",
        ...(hit.truncated ? { truncated: true } : {}),
      };
    }
  } else {
    cached = { stamp, entries: new Map() };
    prListCache.set(hub, cached);
  }
  const changes = projectChanges(hub, project);
  const repos = projectRepos(hub, project, changes);
  const ctx = listTasksCtx(hub, project);
  fillCtx(hub, ctx, repos);
  fillCouncils(hub, ctx, changes);
  const clockDependent = fillHolds(hub, ctx, changes);
  const localDb = dbStamp(hub.db.conn);
  const pagesRead: [string, boolean, string | undefined][] = [];
  const page = await listPage(
    { page: (repo, closed, cursor) => readPages(hub, repo, (p) => p.page?.(repo, closed, cursor)) },
    repos, changes, closedSince, ctx, after, (pulls) => pageLandings(hub, pulls), pagesRead,
  );
  const last = page.rows.at(-1);
  const nextCursor = last && page.more ? join.cursorOf(join.rowKey(last)) : undefined;
  const afterDb = dbStamp(hub.db.conn);
  if (
    !clockDependent &&
    afterDb === localDb &&
    afterDb.slice(afterDb.indexOf(":")) === beforeDb.slice(beforeDb.indexOf(":"))
  ) {
    const afterStamp = `${localDb}:${gh.listGeneration()}`;
    let target = prListCache.get(hub);
    if (target?.stamp !== afterStamp) {
      target = { stamp: afterStamp, entries: new Map() };
      prListCache.set(hub, target);
    }
    if (target.entries.size >= PR_LIST_CACHE_MAX) {
      const oldest = target.entries.keys().next().value;
      if (oldest !== undefined) target.entries.delete(oldest);
    }
    target.entries.set(cacheKey, {
      prs: page.rows,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      ...(page.error !== undefined ? { githubError: page.error } : {}),
      ...(page.more ? { truncated: true } : {}),
      pagesRead,
    });
  }
  return {
    prs: page.rows.map((r) => forCaller(caller, project, r)),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...errorText(page.error),
    at: isoMs(now),
    next: "pr_get with a row's repo and number reads it in full.",
    ...(page.more ? { truncated: true } : {}),
  };
}

/** The project whose PRs `repo` holds, refused unless the key may read it. */
function owner(hub: Hub, caller: Caller, repo: string): ProjectRef {
  const project = ownerOf(hub, repo);
  if (!project) throw new ToolError("not_found", `No bot of this fleet lands PRs on ${repo}.`, "pr_list shows a bot's PRs.");
  requireRole(caller, "read", project.machineId);
  return project;
}

async function prGet(hub: Hub, caller: Caller, input: Record<string, unknown>) {
  const repo = repoInput(input, "repo");
  const number = positive(input, "number");
  const project = owner(hub, caller, repo);
  const changes = prChanges(hub, repo, number);
  const read = await readPages(hub, repo, (p) => p.detail?.(repo, number));
  const detail = read.value;
  if (!detail && changes.length === 0) {
    throw new ToolError("not_found", `${repo}#${number}: ${read.error ?? `${hostOf(repo).name} has no such PR.`}`, "pr_list shows the bot's PRs.");
  }
  const change = join.changeFor(detail?.pull, changes);
  const prUrl = change?.prUrl ?? buildPrUrl(repo, number);
  const rawVerdicts = verdicts(hub, prUrl);
  // Load only the tasks referenced by this PR's changes and verdicts; fall back to projectTasks only when
  // no Change exists and GitHub gave a branch name to match a pre-queue writer task.
  let ctxTasks;
  if (change === undefined && detail?.pull.headRefName) {
    ctxTasks = projectTasks(hub, project);
  } else {
    const taskIds: string[] = [];
    for (const c of changes) {
      if (c.taskId) taskIds.push(c.taskId);
      for (const r of c.reviews ?? []) if (r.taskId) taskIds.push(r.taskId);
    }
    for (const v of rawVerdicts) if (v.taskId) taskIds.push(v.taskId);
    ctxTasks = TaskRecords.byIds(hub.db.conn, taskIds);
  }
  const ctx = join.rowCtx(ctxTasks);
  fillCtx(hub, ctx, [repo]);
  if (change) {
    fillCouncils(hub, ctx, [change]);
    fillHolds(hub, ctx, [change]);
  }
  const pr = join.row(repo, detail?.pull, change, ctx);
  if (!pr) throw new ToolError("failed", `${repo}#${number} could not be read.`);
  const head = detail?.pull.headRefOid ?? change?.headSha ?? "";
  const reviewAssignment = change && detail?.pull.state.toUpperCase() === "OPEN" && !detail.pull.isDraft && head === change.headSha
    ? ownerAssignment(hub, caller, change) : undefined;
  // When `pr.council` is present, it replaces the clipped 2,000-character agent review text walls;
  // `reviews` keeps people's GitHub reviews (and falls back to agent reviews only when no council exists).
  const reviews: PrReviewEntry[] =
    pr.council === undefined
      ? rawVerdicts.map((v) => {
          const current = change && change.headSha === head ? join.isCurrent(change, v.taskId, v.sha) : v.sha === head;
          return agentReview(v.verdict, v.at, ctx.tasksById.get(v.taskId), current);
        })
      : [];
  if (detail) for (const r of detail.reviews) {
    const entry = personReview(r, head);
    if (entry) reviews.push(entry);
  }
  reviews.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const checks = detail ? detail.pull.statusCheckRollup.map(join.check).filter((c) => c !== undefined).slice(0, 60) : [];
  const mergeSha = change?.state === "merged" ? change.mergedSha ?? detail?.mergeCommit?.oid : detail?.mergeCommit?.oid;
  // Only GitHub documents separate links for these tabs.
  const github = hostOf(repo).id === "github";
  const links = {
    files: github ? `${pr.url}/files` : pr.url,
    checks: github ? `${pr.url}/checks` : pr.url,
    pr: pr.url,
    ...(mergeSha ? { mergeCommit: commitUrl(repo, mergeSha) } : {}),
  };
  return {
    pr: forCaller(caller, project, pr),
    ...(reviewAssignment ? { reviewAssignment } : {}),
    body: clip(redact(detail?.body ?? ""), 8000),
    ...(detail && detail.baseRefName !== "" ? { baseBranch: detail.baseRefName } : {}),
    ...(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) ? { headSha: head } : {}),
    ...(detail ? { additions: count(detail.additions), deletions: count(detail.deletions), changedFiles: count(detail.changedFiles) } : {}),
    checks,
    reviews: reviews.slice(0, 30),
    history: history(hub, changes.map((c) => c.changeId)),
    links,
    ...errorText(read.error),
    next: "pr_files lists its changed files; pr_diff pages one file's diff.",
  };
}

/** The PR's head and changed-file count from its detail, or why GitHub couldn't say. */
async function headOf(hub: Hub, repo: string, number: number): Promise<{ head: string; files: number }> {
  const read = await readPages(hub, repo, (p) => p.detail?.(repo, number));
  const d = read.value;
  if (d && d.pull.headRefOid !== "") return { head: d.pull.headRefOid, files: Math.max(d.changedFiles, 0) };
  throw new ToolError(
    "failed",
    read.error ?? `${hostOf(repo).name} has no files for ${repo}#${number}.`,
    "Try again in a minute; pr_get shows what fleetd records meanwhile.",
  );
}

const readFailed = (repo: string, error: string | undefined) => new ToolError("failed", error ?? `${hostOf(repo).name} couldn't be read.`, "Try again in a minute.");
const sha = (head: string) => (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) ? { headSha: head } : {});

async function prFiles(hub: Hub, caller: Caller, input: Record<string, unknown>) {
  const repo = repoInput(input, "repo");
  const number = positive(input, "number");
  const offset = intOr(input, "offset", 0, 3000, 0);
  owner(hub, caller, repo);
  const page = Math.floor(offset / PR_FILES_PAGE);
  const filesAt = (head: string) => readPages(hub, repo, (p) => p.files?.(repo, number, head, page));
  // Both reads take the host most of a second, so the files at the head fleetd last saw are asked with the detail that
  // says the head: still the head, and they are the answer (the same cached read); moved on, and the new head's are read.
  const seen = prChanges(hub, repo, number)[0]?.headSha;
  const ahead = seen ? filesAt(seen) : undefined;
  ahead?.catch(() => undefined);
  const { head, files: total } = await headOf(hub, repo, number);
  const read = await filesAt(head);
  if (!read.value) throw readFailed(repo, read.error);
  const next = (page + 1) * PR_FILES_PAGE;
  return {
    files: read.value.map(join.file).filter((f) => f !== undefined),
    total: count(total),
    ...(next < total && read.value.length === PR_FILES_PAGE ? { nextOffset: next } : {}),
    ...sha(head),
  };
}

async function prDiff(hub: Hub, caller: Caller, input: Record<string, unknown>) {
  const repo = repoInput(input, "repo");
  const number = positive(input, "number");
  const path = text(input, "path", 1, 1000);
  const offsetIn = intOr(input, "offset", 0, 1_000_000, 0);
  const limit = intOr(input, "limit", 1, 400, 200);
  owner(hub, caller, repo);
  const { head, files: totalFiles } = await headOf(hub, repo, number);
  const pages = Math.max(Math.ceil(totalFiles / PR_FILES_PAGE), 1);
  let found;
  for (let page = 0; page < pages; page++) {
    const read = await readPages(hub, repo, (p) => p.files?.(repo, number, head, page));
    if (!read.value) throw readFailed(repo, read.error);
    found = read.value.find((f) => f.filename === path);
    if (found || read.value.length < PR_FILES_PAGE) break;
  }
  if (!found) throw new ToolError("not_found", `${repo}#${number} doesn't change ${path}.`, "pr_files lists the files it changes.");
  const lines = found.patch != null ? join.diffLines(found.patch) : [];
  const total = lines.length;
  const offset = Math.min(offsetIn, total);
  const shown = lines.slice(offset, offset + limit);
  const end = offset + shown.length;
  return {
    lines: shown,
    total: count(total),
    ...(end < total ? { nextOffset: end } : {}),
    ...(found.patch == null ? { noDiff: true } : {}),
    ...sha(head),
  };
}
