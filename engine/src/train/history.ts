// The durable part of pr_get. A change keeps its number over a withdrawal and a new hand-in.
// A landing keeps the checks the train actually saw, including on a batch's head.
import type { Change, ChangeCheck, ChangeRecord, ChangeStep, ChangeWho, PersonRef, PrRow, Task } from "fleetd/contracts";
import { askedToMerge } from "fleetd/hub/train/notes";
import { agentOf, roleOf } from "fleetd/hub/prs/join";
import type { Tx } from "../area.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import type { Judged } from "./settings.ts";
import type { Pull } from "./host.ts";

type Entry = ChangeStep & {
  base?: string;
  orderedBy?: PersonRef;
  otherHeads?: string[];
  checks?: ChangeCheck[];
  sha?: string;
  rule?: string;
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

// Checks are visible while someone decides whether to merge. Passing them
// does not authorize a landing. The last policy check can still send it back.
type Checked = { base: string; checks: ChangeCheck[]; otherHeads?: string[] };
export async function checked(tx: Tx, c: Change, base: string, checks: ChangeCheck[], otherHeads?: string[]): Promise<void> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${c.changeId}, 'change_checks', ${c.repo}, ${c.headSha}, ${Date.parse(c.updatedAt)}, ${JSON.stringify({ base, checks, otherHeads })})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, state = excluded.state, since_ms = excluded.since_ms
    where train_waits.head <> excluded.head or train_waits.state <> excluded.state`;
}

/** A PR found merged after an interruption can be ours only if the final
 * policy check passed and we went on to request the merge at this head. */
export async function attempting(tx: Tx, c: Change): Promise<void> {
  await tx`update train_waits set state = (state::jsonb || '{"attempted":true}'::jsonb)::text
    where change_id = ${c.changeId} and kind = 'change_checks' and head = ${c.headSha}`;
}

export async function attempted(tx: Tx, c: Change): Promise<boolean> {
  return (await tx`select 1 from train_waits where change_id = ${c.changeId} and kind = 'change_checks'
    and head = ${c.headSha} and state::jsonb ->> 'attempted' = 'true'`).length > 0;
}

async function allowed(tx: Tx, c: Change, { base, checks }: Checked): Promise<void> {
  const press = askedToMerge(c) ? c.mergeAsked : undefined;
  const rule = c.mergeRule ?? "Merge train";
  await remember(tx, c.repo, c.prNumber, {
    what: "allowed", at: press?.at ?? c.updatedAt, base, checks, sha: c.headSha,
    ...(press ? { who: { person: press.by } } : { rule }), text: press ? "Requested merge" : rule,
  });
}

export async function landed(tx: Tx, c: Change, sha: string, hand?: Record<string, unknown>): Promise<void> {
  const [last] = await tx<{ head: string; saved: Checked }[]>`delete from train_waits
    where change_id = ${c.changeId} and kind = 'change_checks' returning head, state::jsonb as saved`;
  const saved = !hand && last?.head === c.headSha ? last.saved : undefined;
  if (saved) await allowed(tx, c, saved);
  const who = typeof hand?.mergedBy === "string" ? { login: hand.mergedBy } : undefined;
  await remember(tx, c.repo, c.prNumber, {
    what: "landed", at: typeof hand?.mergedAt === "string" ? hand.mergedAt : c.updatedAt,
    ...(saved?.otherHeads && { otherHeads: saved.otherHeads }),
    sha, text: `Merged as ${sha.slice(0, 7)}`, ...(who && { who }),
  });
}

export async function entries(tx: Tx, repo: string, number: number): Promise<Entry[]> {
  const rows = await tx<{ data: Entry }[]>`select data from change_history where repo = ${repo.toLowerCase()} and number = ${number} order by seq`;
  return rows.map(({ data }) => data);
}

export async function recordOf(tx: Tx, pr: PrRow, base: string, head: string, held: boolean | undefined, change?: Change): Promise<ChangeRecord> {
  const rows = await entries(tx, pr.repo, pr.number);
  const wrote = rows.findLast((e) => e.what === "written");
  const allow = rows.findLast((e) => e.what === "allowed" && e.sha === head);
  const landed = rows.findLast((e) => e.what === "landed");
  const [current] = !change || landed ? [] : await tx<{ saved: Checked }[]>`select state::jsonb as saved from train_waits
    where change_id = ${change.changeId} and kind = 'change_checks' and head = ${head}`;
  const stop = rows.findLast((e) => e.what === "held" || e.what === "released");
  if (held ?? (stop ? stop.what === "held" : pr.queue?.heldFor === "hold")) {
    pr.hold = stop?.what === "held" ? { at: stop.at, ...(stop.who && { by: stop.who }), ...(stop.why && { why: stop.why }) } : { at: pr.updatedAt };
  }
  const author = pr.author.taskId ? { agent: pr.author } : pr.author.login ? { login: pr.author.login } : {};
  const record: ChangeRecord = {
    writtenBy: wrote?.who?.agent || wrote?.who?.login ? wrote.who : author,
    ...(wrote?.orderedBy && { orderedBy: wrote.orderedBy }),
    baseBranch: base || allow?.base || wrote?.base || "",
    checks: allow?.checks ?? current?.saved.checks ?? [], reviewers: [],
    history: rows.map(({ at, what, text, who }) => ({ at, what, text, ...(who && { who }) })),
  };
  if (allow) record.allowedBy = { at: allow.at, ...(allow.who?.person && { person: allow.who.person }), ...(allow.rule && { rule: allow.rule }) };
  if (landed?.sha) {
    record.landed = { at: landed.at, sha: landed.sha };
    const undo = rows.findLast((e) => e.undo)?.undo;
    if (undo && (await tx`select 1 from change_history where repo = ${pr.repo.toLowerCase()} and number = ${undo} and data ->> 'what' = 'landed'`).length) record.landed.undoneBy = undo;
  }
  return record;
}
