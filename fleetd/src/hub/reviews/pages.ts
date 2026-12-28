import { createHash } from "node:crypto";
import { ToolError } from "../../shared/errors.ts";
import type { StoredFinding } from "./council_view.ts";
import type { PeopleFinding, ReviewFindings } from "./findings.ts";
import type { Run } from "./plan.ts";
import { parsePrUrl } from "../../shared/git_host.ts";
import { prKey } from "./verdict_input.ts";

export type ReviewReadCall = { op?: unknown; pr?: unknown; index?: unknown; item?: unknown; cursor?: unknown };
export type PrReviews = { pr: string; open?: StoredFinding[]; decision?: unknown; reviews: ReviewFindings[]; people?: PeopleFinding[] };
export type ReviewRound = { run?: Run; headSha?: string; patchId?: string; changeId?: string };
type Entry = { row: { kind: string; item: string; pr: string; id?: string }; value: unknown };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
const MCP_ENVELOPE_BYTES = 512;
const PAGE_BYTES = 8 * 1024 - MCP_ENVELOPE_BYTES;
const encodedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
const preview = (value: string) => Array.from(value).slice(0, 80).join("");
const stale = () => new ToolError("invalid", "Unknown or stale review item or cursor. Read review_read with index:true again.");

/** The PR's number an item, or the cursor of a long one, starts with: an agent often names it without the PR it came from. */
export const itemPr = (call: ReviewReadCall) => /^(\d+)-[0-9a-f]{32}(?:\.|$)/.exec(String(call.item ?? call.cursor ?? ""))?.[1];

function incomplete(run: Run, result: PrReviews) {
  return !run.settled || result.reviews.length < run.slots.length;
}

function entries(result: PrReviews, round: ReviewRound): Entry[] {
  const { pr, reviews, open, decision, people } = result;
  const { run, headSha, patchId, changeId } = round;
  const revision = digest([pr, changeId, headSha, patchId, run?.headSha, run?.patchId, run?.generation, run?.slots.map(slot => slot.taskId)]);
  const status = run ? {
    headSha: run.headSha, assigned: run.slots.length, submitted: reviews.length,
    incomplete: incomplete(run, result),
    ...(headSha && headSha !== run.headSha ? { currentHeadSha: headSha } : {}),
  } : { headSha };
  const list: Entry[] = [];
  const number = parsePrUrl(`https://${prKey(pr)}`)?.number;
  const add = (kind: string, key: unknown, value: unknown, label: object) => {
    const item = `${number === undefined ? "" : `${number}-`}${digest([revision, kind, key, value])}`;
    const row = { pr, ...status, kind, item, ...label };
    list.push({ row, value });
  };
  if (decision !== undefined) add("decision", null, decision, encodedBytes(decision) <= PAGE_BYTES / 2 ? { decision } : {});
  for (const { items, ...review } of reviews) {
    const { taskId, prHeadSha, blocking, nonBlocking } = review;
    const report = digest([review, items]);
    add("review", report, review, { taskId, prHeadSha, blocking, nonBlocking });
    items?.forEach((finding, position) => {
      add("finding", [report, position], finding, { taskId, prHeadSha, number: position + 1, severity: finding.severity,
        claim: preview(finding.claim), ...(finding.repro ? { repro: true } : {}) });
    });
  }
  open?.forEach((finding, position) => add("open", position, finding, { id: finding.id, claim: preview(finding.claim) }));
  people?.forEach((person, position) => add("people", position, person, { by: preview(person.by) }));
  if (!list.length) add("pr", null, { pr, ...status }, {});
  return list;
}

export function reviewPages(call: ReviewReadCall, result: { prs: PrReviews[]; next?: string }, rounds: ReviewRound[], reviewer: boolean) {
  const { index, item, cursor } = call;
  if (index !== undefined && typeof index !== "boolean" || item !== undefined && typeof item !== "string" ||
      cursor !== undefined && typeof cursor !== "string" || [index === true, item !== undefined, cursor !== undefined].filter(Boolean).length > 1) {
    throw new ToolError("invalid", "Use one of index:true, item or cursor with the same pr selection.");
  }
  if (!index && item === undefined && cursor === undefined) {
    if (reviewer) return result;
    const prs = result.prs.map((row, position) => {
      const { run } = rounds[position]!;
      return run && incomplete(run, row) ? { ...row, incomplete: true } : row;
    });
    const whole = { ...result, prs };
    if (encodedBytes(whole) <= PAGE_BYTES) return whole;
  }
  if (reviewer) throw new ToolError("forbidden", "Review independently. Leave out index, item and cursor to read earlier findings.");

  const all = result.prs.flatMap((row, position) => entries(row, rounds[position]!));
  const match = cursor === undefined ? undefined : /^(index|(?:\d+-)?[0-9a-f]{32})\.(\d{1,10})\.([0-9a-f]{32})$/.exec(cursor);
  if (cursor !== undefined && !match) throw stale();
  // A must-fix's own id ("M1") names it too, within one PR.
  const byId = item !== undefined && result.prs.length === 1 ? all.find(entry => entry.row.id === item) : undefined;
  const key = match?.[1] ?? byId?.row.item ?? item ?? "index";
  // An item opened without its PR, by its id too, goes on under the PR its own cursor names.
  const picked = typeof call.pr === "string" ? call.pr.trim() : itemPr({ item: key });
  const scope = picked === undefined ? {} : { pr: picked };
  const start = Number(match?.[2] ?? 0);
  const version = key === "index" ? digest(all.map(entry => entry.row)) : key;
  const nextCall = (offset: number) => ({ ...scope, cursor: `${key}.${offset}.${digest([scope, version, offset])}` });
  if (match && (!start || nextCall(start).cursor !== cursor)) throw stale();

  if (key === "index" && item === undefined) {
    if (start && start >= all.length) throw stale();
    const rows: Entry["row"][] = [];
    const next = all.length ? "Keep the same pr selection. Pass item to review_read for one full entry. Use nextCall for more index entries. Only open ids apply to review_plan." : result.next;
    const page = () => ({ index: rows, next, ...(start + rows.length < all.length ? { nextCall: nextCall(start + rows.length) } : {}) });
    for (let position = start; position < all.length; position++) {
      rows.push(all[position]!.row);
      if (encodedBytes(page()) > PAGE_BYTES) {
        rows.pop();
        if (!rows.length) throw new ToolError("invalid", "Review entry too large to index. Select one PR by number.");
        break;
      }
    }
    return page();
  }

  const entry = all.find(entry => entry.row.item === key);
  if (!entry) throw stale();
  const { kind } = entry.row;
  const detail = { item: key, kind, value: entry.value };
  if (!start && encodedBytes(detail) <= PAGE_BYTES) return detail;
  const text = Array.from(JSON.stringify(entry.value));
  if (start >= text.length) throw stale();
  const part = (end: number) => ({ item: key, kind, part: text.slice(start, end).join(""),
    next: "Follow review_read nextCall until absent. Join part strings in order, then parse as JSON.",
    ...(end < text.length ? { nextCall: nextCall(end) } : {}) });
  let low = start, high = Math.min(start + PAGE_BYTES, text.length);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encodedBytes(part(mid)) <= PAGE_BYTES) low = mid;
    else high = mid - 1;
  }
  if (low === start) throw new ToolError("invalid", "Select one PR by number.");
  return part(low);
}
