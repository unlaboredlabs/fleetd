// `app_error_report` (the hub's app_errors/tools.ts): the phone app's errors into the team's own log, one row each
// (`app_errors`), where the hub writes a line to its log. Only a person's key of the team
// sends them; a key keeps at most REPORTS_PER_HOUR in an hour, and the rest are dropped, as the hub counts them and
// doesn't log them. Nothing of a report leaves the team's rows but a count: a team's first fatal report on an
// over-the-air update adds one to the teams that had a fatal report on it, and its first caught one to those that had
// a caught one (`app_error_totals`). fleetd's rollout reads them at /phone-errors
// (`updateTotals`) to pull an update whose reports spike, and a fatal count shows there only once FATAL_TEAMS teams
// sent one: one team, a fresh sign-up flooding reports most of all, can't pull an update from everyone's phones.
//
// Who is one in those counts, for fatal and caught reports alike (`countsAs`): a team that pays or is more than
// NEW_TEAM_MS old, at its first report of that kind on the update, and the teams of one account together once
// (`app_error_accounts`). A team's reports are kept in its own log either way.
import { createHash } from "node:crypto";
import type { SQL } from "bun";
import type { AppErrorReportInput, AppErrorReportOutput } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { type Call, isHuman, type Tx } from "../area.ts";
import { errorReporter } from "../plugs.ts";

const REPORTS_PER_HOUR = 60;
const HOUR_MS = 3_600_000;
/** How long a report is kept: older ones go as the next comes. */
const KEPT_MS = 30 * 24 * HOUR_MS;
/** An over-the-air update's id: a build's own bundle ("embedded") or none has nothing to pull. */
const UPDATE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** Teams that must have sent a fatal report on an update before /phone-errors shows it: fleetd pulls on any. */
const FATAL_TEAMS = 3;
/** Updates /phone-errors lists at most, newest first reported. */
const TOTALS_LISTED = 200;
/** A team younger than this adds to the totals across teams only when it pays. */
export const NEW_TEAM_MS = 7 * 24 * HOUR_MS;

/**
 * What the team is counted under in the totals across teams, as app_error_accounts keeps it: its account, else
 * itself. None for a team that neither pays nor is NEW_TEAM_MS old: it adds nothing to them.
 */
async function countsAs(tx: Tx, team: string, now: number): Promise<string | undefined> {
  const who = await errorReporter(tx, now);
  if (!who.pays) {
    const [row] = await tx<{ old: boolean }[]>`select (extract(epoch from created_at) * 1000)::bigint <= ${now - NEW_TEAM_MS} as old from teams where team_id = ${team}::uuid`;
    if (row?.old !== true) return undefined;
  }
  return createHash("sha256").update(who.account === undefined ? `team ${team}` : `account ${who.account}`).digest("hex");
}

export async function appErrorReport(call: Call, input: AppErrorReportInput): Promise<AppErrorReportOutput> {
  const { tx, caller } = call;
  if (!isHuman(caller)) throw new ToolError("forbidden", "The app's errors come from a person's phone, and this is an agent key.", "Send them from the fleetd app, paired with the workspace.");
  const now = call.clock.now();
  // One key's reports one after another, so two at once can't both fit in what is left of its hour.
  await tx`select pg_advisory_xact_lock(hashtextextended(${`app_errors ${call.team} ${caller.keyId}`}, 0))`;
  const [sent] = await tx<{ n: string }[]>`select count(*) as n from app_errors where key_id = ${caller.keyId} and at_ms > ${now - HOUR_MS}`;
  const kept = input.errors.slice(0, Math.max(0, REPORTS_PER_HOUR - Number(sent?.n ?? 0)));
  if (kept.length === 0) return { kept: 0 };
  await tx`delete from app_errors where at_ms <= ${now - KEPT_MS}`;
  const from = caller.person === undefined ? caller.name : `${caller.name} (${caller.person.name})`;
  // What this team adds to each update's totals across teams: one fatal and one caught at most, ever. The team's rows
  // say whether it sent either before; one of its calls at a time per update, so two keys can't both be its first.
  // And only what its account hasn't added yet (`countsAs`): the account's row for the update is held to the end of
  // the transaction, so two of its teams can't both be its first, and updates are taken in one order by all.
  const sends = new Map<string, { fatal: boolean; caught: boolean }>();
  for (const r of kept) {
    if (r.update === undefined || !UPDATE_ID.test(r.update)) continue;
    const s = sends.get(r.update) ?? { fatal: false, caught: false };
    if (r.fatal) s.fatal = true;
    else s.caught = true;
    sends.set(r.update, s);
  }
  const adds = new Map<string, { fatal: number; caught: number }>();
  const as = sends.size > 0 ? await countsAs(tx, call.team, now) : undefined;
  for (const [id, s] of [...sends].sort(([a], [b]) => (a < b ? -1 : 1))) {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`app_error_totals ${call.team} ${id}`}, 0))`;
    const [had] = await tx<{ fatal: boolean | null; caught: boolean | null }[]>`
      select bool_or(fatal) as fatal, bool_or(not fatal) as caught from app_errors where update_id = ${id}`;
    let fatal = as !== undefined && s.fatal && had?.fatal !== true;
    let caught = as !== undefined && s.caught && had?.caught !== true;
    if (as !== undefined && (fatal || caught)) {
      const [counted] = await tx<{ fatal: boolean; caught: boolean }[]>`
        insert into app_error_accounts (update_id, account, first_at_ms) values (${id}, ${as}, ${now})
        on conflict (update_id, account) do update set first_at_ms = app_error_accounts.first_at_ms
        returning fatal, caught`;
      fatal &&= counted?.fatal !== true;
      caught &&= counted?.caught !== true;
      if (fatal || caught) await tx`update app_error_accounts set fatal = fatal or ${fatal}, caught = caught or ${caught} where update_id = ${id} and account = ${as}`;
    }
    adds.set(id, { fatal: fatal ? 1 : 0, caught: caught ? 1 : 0 });
  }
  for (const r of kept) {
    await tx`insert into app_errors (at_ms, key_id, from_name, fatal, message, stack, screen, wide, window_size, build, update_id, platform, os, device, reported_at)
      values (${now}, ${caller.keyId}, ${from}, ${r.fatal}, ${r.message}, ${r.stack}, ${r.screen ?? null}, ${r.wide}, ${r.window}, ${r.build}, ${r.update ?? null}, ${r.platform}, ${r.os ?? null}, ${r.device ?? null}, ${r.at})`;
  }
  if (adds.size > 0) {
    await tx`delete from app_error_totals where first_at_ms <= ${now - KEPT_MS}`;
    await tx`delete from app_error_accounts where first_at_ms <= ${now - KEPT_MS}`;
  }
  for (const [id, c] of adds) {
    // One that adds nothing leaves the update's row, and when it was first reported, to those that count.
    if (c.fatal + c.caught === 0) continue;
    await tx`insert into app_error_totals (update_id, first_at_ms, fatal_teams, caught_teams) values (${id}, ${now}, ${c.fatal}, ${c.caught})
      on conflict (update_id) do update set fatal_teams = app_error_totals.fatal_teams + excluded.fatal_teams, caught_teams = app_error_totals.caught_teams + excluded.caught_teams`;
  }
  return { kept: kept.length };
}

/** What /phone-errors answers: each update's teams that sent a fatal and a caught report on it (as `countsAs` counts
 * them), newest first reported, as fleetd's rollout reads them (its phone-rollout.ts, `CloudErrors`); a fatal count under
 * FATAL_TEAMS shows as none. */
export async function updateTotals(sql: SQL, now: number): Promise<{ updates: { id: string; firstAt: number; fatal: number; caught: number }[] }> {
  const rows = await sql<{ update_id: string; first_at_ms: string; fatal_teams: string; caught_teams: string }[]>`
    select update_id, first_at_ms, fatal_teams, caught_teams from app_error_totals where first_at_ms > ${now - KEPT_MS}
    order by first_at_ms desc limit ${TOTALS_LISTED}`;
  return {
    updates: rows.map((r) => {
      const fatal = Number(r.fatal_teams);
      return { id: r.update_id, firstAt: Number(r.first_at_ms), fatal: fatal >= FATAL_TEAMS ? fatal : 0, caught: Number(r.caught_teams) };
    }),
  };
}
