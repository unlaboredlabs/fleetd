// The durable part of pr_get. A change keeps its number over a withdrawal and a new hand-in.
import { randomUUID } from "node:crypto";
import { askedToMerge } from "fleetd/hub/train/notes";
import { isGitHubRepo, isOwn } from "fleetd/shared/git_host";
import type { Change, ChangeCheck, ChangeRecord, ChangeStep, ChangeWho, PersonRef, PrRow, Task } from "fleetd/contracts";
import { agentOf, roleOf } from "fleetd/hub/prs/join";
import type { Tx } from "../area.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import type { Judged } from "./settings.ts";
import { get } from "./records.ts";
import type { Read } from "./who_merges.ts";
import type { Pull } from "./host.ts";

type Entry = ChangeStep & {
  base?: string;
  head?: string;
  orderedBy?: PersonRef;
  allowedBy?: ChangeRecord["allowedBy"];
  otherHeads?: string[];
  checks?: ChangeCheck[];
  sha?: string;
  undo?: number;
  why?: string;
};

export async function remember(tx: Tx, repo: string, number: number, entry: Entry): Promise<void> {
  await tx`insert into change_history (repo, number, data) values (${repo.toLowerCase()}, ${number}, ${entry}::jsonb)`;
}

export async function written(tx: Tx, c: Change, pull: Pull): Promise<void> {
  const [row] = c.taskId ? await tx<{ data: Task }[]>`select data from tasks where n = ${Number(c.taskId.slice(1))}` : [];
  const writer = row?.data;
  const agent = writer?.title ? agentOf(writer, roleOf(writer)) : c.taskId ? { taskId: c.taskId } : undefined;
  const who: ChangeWho = agent ? { agent } : pull.user?.login ? { login: pull.user.login } : {};
  const orderedBy = (await workstreamGet(tx, c.workstreamId))?.startedBy;
  await remember(tx, c.repo, c.prNumber, {
    what: "written", at: c.createdAt, text: "Submitted for review", who, base: pull.base.ref, ...(orderedBy && { orderedBy }),
  });
}

export function evidence(ci: Judged, sha: string): ChangeCheck[] {
  return [
    ...ci.reported.map((r) => ({
      name: r.name, result: r.conclusion ?? r.status, sha,
      ...(r.html_url && { url: r.html_url }), ...(r.completed_at && { at: r.completed_at }),
    })),
    ...ci.unreported.map((name) => ({ name, result: "not_started", sha })),
  ];
}

// Keep the checked revision separate from an attempt to land it.
// No attempt is ever used to decide whether to retry.
type Head = { checks: ChangeCheck[] } | { batchPr: number; batchSha: string; batchChecks: ChangeCheck[]; otherHeads: string[] };
type Attempt = { id: string; at: string; advance?: string; allowedBy: NonNullable<ChangeRecord["allowedBy"]>; result?: string };
type Saved = Head & { base: string; attempt?: Attempt };
export async function saveHead(tx: Tx, c: Change, base: string, head: Head): Promise<void> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${c.changeId}, 'change_checks', ${c.repo}, ${c.headSha}, ${Date.parse(c.updatedAt)}, ${JSON.stringify({ base, ...head })})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, state = excluded.state, since_ms = excluded.since_ms
    where train_waits.head <> excluded.head or train_waits.state <> excluded.state`;
}

/** Save the decision after the last policy check, before sending the pinned request.
 * Save the reply before any more host reads. A later retry has its own id. */
export async function startMerge(write: Read, changes: Change[], at: string) {
  const id = randomUUID();
  await write(async (tx) => {
    for (const change of changes) {
      const current = await get(tx, change.changeId);
      if (!current || current.headSha !== change.headSha || current.state !== "merging") continue;
      const press = askedToMerge(current) ? current.mergeAsked : undefined;
      const allowedBy = press ? { person: press.by, at: press.at } : { rule: current.mergeRule ?? "Merge train", at };
      await tx`update train_waits set state = (state::jsonb || ${{ attempt: { id, at, allowedBy } }}::jsonb)::text
        where change_id = ${change.changeId} and kind = 'change_checks' and head = ${change.headSha}`;
    }
  });
  return (result: string) => write(async (tx) => {
    for (const c of changes) await tx`update train_waits set state = jsonb_set(state::jsonb, '{attempt,result}', to_jsonb(${result}::text))::text
      where change_id = ${c.changeId} and kind = 'change_checks' and state::jsonb #>> '{attempt,id}' = ${id}`;
  });
}

/** Consume the checks once, for the matching member and batch. */
export async function landingEvidence(tx: Tx, c: Change, sha: string, head: string, batchPr?: number, observed?: Pull) {
  const [last] = await tx<{ head: string; saved: Saved }[]>`delete from train_waits
    where change_id = ${c.changeId} and kind = 'change_checks' returning head, state::jsonb as saved`;
  if (!last || last.head !== head.toLowerCase()) return;
  const saved = last.saved;
  const batch = "batchPr" in saved ? saved : undefined;
  if (batch?.batchPr !== batchPr || (batch?.batchSha && observed && batch.batchSha !== observed.head.sha.toLowerCase())) return;
  const { attempt } = saved;
  const direct = isOwn(c.prNumber) && attempt?.advance && sha === last.head && !observed?.merged_by && observed?.merge_commit_sha === sha;
  // Compare at the precision GitHub supplies. REST normally drops the fractional second.
  const precision = observed?.merged_at?.includes(".") ? 1 : 1000;
  const recovered = attempt && !attempt.result && observed?.trainBotId && observed.merged_by?.id === observed.trainBotId
    && observed.merged_at && Date.parse(observed.merged_at) >= Math.floor(Date.parse(attempt.at) / precision) * precision;
  // Other hosts already require an exact read-back of a recovered train merge (landing.proven).
  const confirmed = direct || (!observed && !isGitHubRepo(c.repo)) || attempt?.result === sha
    || ((recovered || attempt?.result === "accepted") && observed?.merge_commit_sha?.toLowerCase() === sha);
  return {
    base: saved.base, checks: "checks" in saved ? saved.checks : saved.batchChecks,
    ...(batch && { otherHeads: batch.otherHeads }),
    ...(confirmed && attempt && { allowedBy: attempt.allowedBy }),
  };
}

export async function entries(tx: Tx, repo: string, number: number): Promise<Entry[]> {
  const rows = await tx<{ data: Entry }[]>`select data from change_history where repo = ${repo.toLowerCase()} and number = ${number} order by seq`;
  return rows.map(({ data }) => data);
}

export async function recordOf(tx: Tx, pr: PrRow, base: string, head: string, held: boolean | undefined, change?: Change): Promise<ChangeRecord> {
  const rows = await entries(tx, pr.repo, pr.number);
  const wrote = rows.findLast((e) => e.what === "written");
  const landed = rows.findLast((e) => e.what === "landed" && (!e.head || e.head === head));
  const [current] = !change || landed ? [] : await tx<{ checks: ChangeCheck[] }[]>`select state::jsonb -> 'checks' as checks from train_waits
    where change_id = ${change.changeId} and kind = 'change_checks' and head = ${head}`;
  const stop = rows.findLast((e) => e.what === "held" || e.what === "released");
  if (held ?? (stop ? stop.what === "held" : pr.queue?.heldFor === "hold")) {
    pr.hold = stop?.what === "held" ? { at: stop.at, ...(stop.who && { by: stop.who }), ...(stop.why && { why: stop.why }) } : { at: pr.updatedAt };
  }
  const author = pr.author.taskId ? { agent: pr.author } : pr.author.login ? { login: pr.author.login } : {};
  const record: ChangeRecord = {
    writtenBy: wrote?.who?.agent || wrote?.who?.login ? wrote.who : author,
    ...(wrote?.orderedBy && { orderedBy: wrote.orderedBy }),
    baseBranch: base || landed?.base || wrote?.base || "",
    checks: landed?.checks ?? current?.checks ?? [], reviewers: [],
    history: rows.map(({ at, what, text, who }) => ({ at, what, text, ...(who && { who }) })),
  };
  if (landed?.sha) {
    record.landed = { at: landed.at, sha: landed.sha };
    if (landed.allowedBy) record.allowedBy = landed.allowedBy;
    const undo = rows.findLast((e) => e.undo)?.undo;
    if (undo && (await tx`select 1 from change_history where repo = ${pr.repo.toLowerCase()} and number = ${undo} and data ->> 'what' = 'landed'`).length) record.landed.undoneBy = undo;
  }
  return record;
}
