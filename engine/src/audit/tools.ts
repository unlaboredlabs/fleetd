// `audit_list` (the hub's audit/tools.ts and store.ts `list`): the workspace's audit log, newest first, a page at a
// time, for an owner's or admin's device only (Settings › Workspace › Audit log). A member's device and every other
// key are refused, in the hub's words. Its filters: who did it, the bot, a kind or a group of kinds (the part before
// the dot: `vault` is every `vault.*`, `signin` is `signin` and every `signin.*`), and a time window.
import type { AuditEvent, AuditListInput, AuditListOutput } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { type Call, isHuman, together } from "../area.ts";
import { administrator } from "../people/tools.ts";

type Raw = {
  n: string;
  at_ms: string;
  kind: string;
  actor_kind: AuditEvent["actor"]["kind"];
  person_id: string | null;
  actor_name: string;
  machine_id: string | null;
  project_id: string | null;
  bot_name: string | null;
  target: string | null;
  outcome: AuditEvent["outcome"];
  summary: string;
};

const eventOf = (x: Raw): AuditEvent => ({
  n: Number(x.n),
  at: new Date(Number(x.at_ms)).toISOString(),
  kind: x.kind,
  actor: { kind: x.actor_kind, name: x.actor_name, ...(x.person_id !== null ? { personId: x.person_id } : {}) },
  ...(x.project_id !== null ? { bot: { ...(x.machine_id !== null ? { machineId: x.machine_id } : {}), projectId: x.project_id, name: x.bot_name ?? "" } } : {}),
  ...(x.target !== null ? { target: x.target } : {}),
  outcome: x.outcome,
  summary: x.summary,
});

function timeOf(name: string, at: string | undefined): number | undefined {
  if (at === undefined) return undefined;
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) throw new ToolError("invalid", `${name} is a time, like 2026-11-26T12:00:00Z.`);
  return ms;
}

const NOT_ADMIN = () =>
  new ToolError(
    "forbidden",
    "Only the workspace's owners and admins see its audit log.",
    `Ask an owner or admin of the workspace: it is in the app's Settings › Audit log.`,
  );

/** Only what the asker sees: the audit log tells of the bots of whoever reads it. */
export async function auditList({ tx, caller }: Call, input: AuditListInput): Promise<AuditListOutput> {
  if (!isHuman(caller) || caller.person === undefined) throw NOT_ADMIN();
  const since = timeOf("since", input.since);
  const until = timeOf("until", input.until);
  const limit = Math.max(1, Math.min(500, input.limit ?? 100));
  const kind = input.kind === undefined || input.kind === "" ? undefined : input.kind;
  const group = kind !== undefined && !kind.includes(".") ? kind : undefined;
  // Build only the active predicates so Postgres picks the matching index directly instead of a generic plan.
  const where: string[] = [];
  const params: (string | number)[] = [];
  const p = (v: string | number) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (input.before !== undefined) where.push(`n < ${p(input.before)}`);
  if (input.personId !== undefined) where.push(`person_id = ${p(input.personId)}`);
  if (input.projectId !== undefined) where.push(`project_id = ${p(input.projectId)}`);
  if (since !== undefined) where.push(`at_ms >= ${p(since)}`);
  if (until !== undefined) where.push(`at_ms < ${p(until)}`);
  if (kind !== undefined) {
    if (group !== undefined) {
      // Under C collation (raw byte order), '.' (0x2E) is immediately followed by '/' (0x2F), so >= 'g.' and < 'g/' matches starts_with(kind, 'g.') using audit_log_kind_c.
      where.push(`(kind COLLATE "C" = ${p(kind)} or (kind COLLATE "C" >= ${p(`${group}.`)} and kind COLLATE "C" < ${p(`${group}/`)}))`);
    } else {
      where.push(`kind COLLATE "C" = ${p(kind)}`);
    }
  }
  const lim = p(limit + 1);
  const sql = `select n, at_ms, kind, actor_kind, person_id, actor_name, machine_id, project_id, bot_name, target, outcome, summary from audit_log${
    where.length > 0 ? ` where ${where.join(" and ")}` : ""
  } order by n desc limit ${lim}`;
  const [admin, rows] = await together(administrator(tx, caller), tx.unsafe<Raw[]>(sql, params));
  if (!admin) throw NOT_ADMIN();
  return { events: rows.slice(0, limit).map(eventOf), more: rows.length > limit };
}
