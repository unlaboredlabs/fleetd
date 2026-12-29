// The lead call `review_read` (the hub's hub/reviews/read.ts): an author reads every finding of its PRs' latest
// reviews, whole, and people's reviews on GitHub still open on them, and of any other PR of its project it names (one
// it builds on); a reviewer those of the one PR it reviews; a lead its project's. Read-only, in one transaction as
// the team; another project's PR is refused, and so is any PR but its own for a reviewer.
//
// Its types and its match of a PR by URL or number are the hub's (`fleetd/hub/reviews/findings`). People's reviews
// are the `review_people` rows the gate's read of GitHub keeps (./people.ts).
import { hostOf } from "fleetd/shared/git_host";
import type { Change, ProjectRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { findingText, findingsText } from "fleetd/hub/reviews/finding_text";
import { at as where, names, type PeopleFinding, peopleFinding, type ReviewFindings, type ReviewItem } from "fleetd/hub/reviews/findings";
import { itemPr, reviewPages, type ReviewReadCall, type ReviewRound } from "fleetd/hub/reviews/pages";
import { asFinding, evaluateRound } from "fleetd/hub/reviews/plan";
import type { Lane } from "fleetd/hub/reviews/panel_rules";
import type { PersonFinding } from "fleetd/hub/reviews/people_rules";
import { prKey, type ReviewFinding, type ReviewVerdict } from "fleetd/hub/reviews/verdict_input";
import { isoMs } from "fleetd/hub/store/time";
import { clip } from "fleetd/hub/train/text";
import { ToolError } from "fleetd/shared/errors";
import { redact } from "fleetd/shared/redact";
import type { Service, Tx } from "../area.ts";
import type { TrainDeps } from "./changes.ts";
import type { StoredFinding } from "fleetd/hub/reviews/council_view";
import { mergedAsIs } from "./council.ts";
import { answerable } from "./review_lead.ts";
import { remaining } from "./panel.ts";
import { decisionOf, type Pending, roster, runOf, type Slot } from "./plan.ts";
import * as records from "./records.ts";

const readRoster = (slots: readonly Slot[]) => roster(slots).map((reviewer, index) => {
  const { substitutedFor } = slots[index]!;
  return substitutedFor ? { ...reviewer, substitutedFor, substitutionReason: "usage or credit limit" } : reviewer;
});

type PrReviews = { pr: string; reviews: ReviewFindings[]; people?: PeopleFinding[]; open?: StoredFinding[]; decision?: Pending & { repo: string; number: number; headSha: string; reviewers: ReturnType<typeof readRoster> } };

const short = (sha: string) => sha.slice(0, 12);

/**
 * The PR's latest reviews: each review task's newest verdict on the newest head reviewed, newest first, with its lane
 * on a review panel and each finding it listed; a panel lane's blocking one says whether it counts, and why, merged as
 * the gate merges them (the hub's `latest`).
 */
export async function latest(tx: Tx, pr: string, reports?: number[]): Promise<ReviewFindings[]> {
  if (reports?.length === 0) return [];
  const rows = await tx<{ task_id: string; sha: string; at_ms: string; data: ReviewVerdict & { effort?: string }; lane: string | null }[]>`
    select v.task_id, v.sha, v.at_ms, v.data, t.lane from review_verdicts v left join review_tasks t on t.task_id = v.task_id
    where v.pr_key = ${prKey(pr)} and t.lane is distinct from 'check' and coalesce(t.role, '') not in ('resolved', 'superseded', 'dropped')
      ${reports ? tx`and v.n = any(${tx.array(reports, "bigint")})` : tx``} order by v.n desc`;
  const head = rows[0]?.sha;
  if (head === undefined) return [];
  const seen = new Set<string>();
  const kept: { r: (typeof rows)[number]; lane: Lane }[] = [];
  for (const r of rows) {
    if (r.sha !== head || seen.has(r.task_id)) continue;
    seen.add(r.task_id);
    kept.push({
      r,
      lane:
        r.lane === "breaker" || r.lane === "second" || r.lane === "check" || r.lane === "claude" || r.lane === "google" || r.lane === "openai" || r.lane === "xai"
          ? r.lane
          : "reviewer",
    });
  }
  return kept.map(({ r, lane }) => {
    const v = r.data;
    const items: ReviewItem[] = evaluateRound([{ taskId: r.task_id, lane, findings: v.findings ?? [] }], []).merged
      .map(({ finding, counts, why }) => ({ ...redactFinding(finding), counts, why }));
    const blocking = items.length ? items.filter((f) => f.counts).length : v.blocking;
    return {
      taskId: r.task_id,
      ...(lane !== "reviewer" ? { lane } : {}),
      ...(v.prHeadSha !== undefined ? { prHeadSha: v.prHeadSha } : {}),
      ...(v.model ? { model: v.model } : {}),
      ...(v.effort ? { effort: v.effort } : {}),
      ...(v.resolved?.length ? { resolved: v.resolved.map(({ id, status, why }) => ({ id, status, ...(why ? { why: redact(why) } : {}) })) } : {}),
      blocking,
      nonBlocking: items.length ? items.length - blocking : v.nonBlocking,
      findings: clip(redact(v.summary), 4000),
      ...(items.length ? { items: sorted(items) } : {}),
      at: isoMs(Number(r.at_ms)),
    };
  });
}

/** Blocking findings first, each kind in the reviewer's order. */
const sorted = <T extends ReviewFinding>(findings: T[]) => [...findings.filter((f) => f.severity === "blocking"), ...findings.filter((f) => f.severity !== "blocking")];

/** A finding with any secret in its text replaced. */
function redactFinding(f: ReviewFinding): ReviewFinding {
  const out: ReviewFinding = { ...f, claim: redact(f.claim) };
  if (f.evidence !== undefined) out.evidence = redact(f.evidence);
  if (f.repro !== undefined) {
    out.repro = { command: redact(f.repro.command), output: redact(f.repro.output) };
    if (f.repro.test !== undefined) out.repro.test = redact(f.repro.test);
  }
  return out;
}

/** People's reviews on GitHub still open on the PR, as the gate's last read of it kept them. */
async function openOf(tx: Tx, pr: string): Promise<PersonFinding[]> {
  const [row] = await tx<{ data: PersonFinding[] }[]>`select data from review_people where pr_key = ${prKey(pr)}`;
  return Array.isArray(row?.data) ? row.data : [];
}

/**
 * The caller's PRs, newest first, and whether it is a reviewer: a task's own, a review task's one PR, a lead's
 * project's in the merge queue. With `all`, a lead and an author get every PR the project knows too, after an
 * author's own; a reviewer still gets only the PR it reviews.
 */
async function callerPrs(tx: Tx, deps: TrainDeps, project: ProjectRef, task: string | undefined, picked: string | undefined): Promise<{ prs: string[]; reviewer: boolean }> {
  // A named or pending decision can be older than every page in the activity feed.
  const all = picked !== undefined;
  const parsed = picked ? records.parsePrUrl(`https://${prKey(picked)}`) : undefined;
  const number = parsed?.number ?? (picked && /^#?\d+$/.test(picked) ? Number(picked.replace("#", "")) : undefined);
  const changes = Number.isSafeInteger(number) || (!all && !task)
    ? (await tx<{ data: Change }[]>`select data from changes where machine_id = ${project.machineId} and project_id = ${project.projectId}
        ${parsed ? tx`and repo = ${parsed.repo.toLowerCase()}` : tx``}
        ${number === undefined ? tx`and state not in ('merged','refused','abandoned')` : tx`and pr_number = ${number}`} order by n desc`).map((r) => r.data)
    : await records.list(tx, { projectRef: project, limit: 1000 });
  const prs: string[] = [];
  if (task !== undefined) {
    const own = await deps.host.task(tx, task);
    if (!own || own.projectRef.machineId !== project.machineId || own.projectRef.projectId !== project.projectId) {
      throw new ToolError("not_found", `No task ${task} in this bot.`);
    }
    // A reviewer reads the earlier reviews of the one PR it reviews, and no other PR's.
    if (own.kind === "review") return { prs: own.pr !== undefined ? [own.pr] : [], reviewer: true };
    prs.push(...changes.filter((c) => c.taskId === task).map((c) => c.prUrl));
    if (own.pr !== undefined) prs.push(own.pr);
  } else if (!all) {
    prs.push(...changes.filter((c) => !records.TERMINAL_STATES.includes(c.state)).map((c) => c.prUrl));
  }
  // A PR named, the lead and an author may read any of the project's: an author the one it is stacked on, say.
  if (all) {
    prs.push(...changes.map((c) => c.prUrl));
    if (!changes.length || number === undefined) prs.push(...(await deps.host.projectPrs(tx, project)));
  }
  const seen = new Set<string>();
  const unique = prs.filter((pr) => {
    const k = prKey(pr);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { prs: unique, reviewer: false };
}

/** `review_read`: the PRs the caller may read, each with its latest reviews and people's reviews still open. */
export async function reviewRead(deps: TrainDeps, service: Service, team: string, caller: LeadCaller, call: ReviewReadCall) {
  const task = caller.agent.kind === "task" ? caller.agent.taskId : undefined;
  const picked = typeof call.pr === "string" ? call.pr.trim() : itemPr(call);
  return await service.db.transaction(team, async (tx) => {
    const { prs: mine, reviewer } = await callerPrs(tx, deps, caller.projectRef, task, picked);
    let prs = mine;
    if (picked !== undefined) {
      prs = mine.filter((pr) => names(picked, pr));
      if (prs.length === 0) {
        const whose = task !== undefined && reviewer ? `${task}'s` : "this bot's";
        throw new ToolError("forbidden", `PR ${picked} is not one of ${whose} PRs; another bot's reviews are not yours to read.`, "Leave out pr to list the PRs you can read.");
      }
    }
    const out: { prs: PrReviews[]; next?: string } = { prs: [] };
    const rounds: ReviewRound[] = [];
    for (const pr of prs) {
      const parsed = records.parsePrUrl(pr);
      const change = parsed && await records.latestFor(tx, parsed.repo, parsed.number);
      if (change && (change.projectRef.projectId !== caller.projectRef.projectId || change.projectRef.machineId !== caller.projectRef.machineId)) {
        if (picked) throw new ToolError("forbidden", "Only read reviews of your bot's PRs.");
        continue;
      }
      const people = (await openOf(tx, pr)).map(peopleFinding);
      const run = change ? await runOf(tx, change.changeId) : undefined;
      const ids = run?.slots.flatMap((s) => s.reportId ? [s.reportId] : []);
      // A reviewer sees the prior open list, never a peer's report on this round.
      const reviews = reviewer ? [] : await latest(tx, pr, ids);
      const result: PrReviews = { pr, reviews, ...(people.length > 0 ? { people } : {}) };
      if (run && change) {
        result.open = reviewer ? run.earlier : (await mergedAsIs(tx, change)) ? [] : await remaining(tx, change, run);
        const pending = decisionOf(run);
        if (caller.agent.kind === "lead" && pending && await answerable(tx, change, run, service)) {
          result.decision = { ...pending, repo: change.repo, number: change.prNumber, headSha: change.headSha, reviewers: readRoster(run.slots) };
        }
      }
      out.prs.push(result);
      rounds.push({ run: run && { ...run, generation: undefined }, changeId: change?.changeId, headSha: change?.headSha, patchId: change?.patchId });
    }
    if (prs.length === 0) {
      out.next = task !== undefined ? "You have no PR yet: open it and the train reviews it." : "No PR of this bot is in the merge queue: pass pr to read an earlier one.";
    }
    return reviewPages(picked === undefined ? call : { ...call, pr: picked }, out, rounds, reviewer);
  });
}

/**
 * The PR's still-open blocking findings, for a message about it (the hub's `openBlocking`): each blocking verdict of
 * its latest review, under its reviewer and head. Empty when its latest review blocks nothing.
 */
export async function openBlocking(tx: Tx, pr: string): Promise<string> {
  const parsed = records.parsePrUrl(pr);
  const change = parsed && await records.latestFor(tx, parsed.repo, parsed.number);
  const run = change && await runOf(tx, change.changeId);
  const open = change && await mergedAsIs(tx, change) ? [] : run && change
    ? (await remaining(tx, change, run)).map((f) => `${f.id}: ${findingText(asFinding(f), undefined, f.by)}`)
    : (await latest(tx, pr))
        .filter((r) => r.blocking > 0)
        .map((r) => `${r.taskId} at ${short(r.prHeadSha ?? "")} (${r.blocking} blocking):\n${r.items ? findingsText(r.items.filter((f) => f.counts)) : r.findings}`);
  const host = hostOf(parsed?.repo ?? "").name;
  for (const f of await openOf(tx, pr)) {
    const what = f.kind === "changes" ? `@${f.by} requested changes on ${host}` : `@${f.by}'s unresolved thread on ${host} at ${where(f)}`;
    open.push(`${what} (blocking) ${f.url}${f.said.map((s) => `\n@${s.by}: ${s.text}`).join("")}`);
  }
  if (open.length === 0) return "";
  return `Its latest review's blocking findings are still open: fix them too, unless your head already does (\`review_read\` reads them whole).\n\n${open.join("\n\n")}`;
}
