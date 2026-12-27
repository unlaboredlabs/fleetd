// One line of the workspace's audit log (the hub's audit_log, which its audit_list reads): who did what, when, on
// which bot or item. Every area that writes one calls `audit` in its own transaction as the team, so the change and
// its line commit together or not at all. The line keeps the names at the time (a person renamed or removed later
// still shows as they were), a plain summary and a few ids; never a value, a token or chat text.
import type { ProjectRef } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";
import { armPrune } from "./prune.ts";

/**
 * Who did it: a person of the workspace (their name is read as the line is written), staff of whoever runs the
 * service, the workspace itself and what acted for it (`name`, say an automation), or an agent, with the person it
 * acted for (`personId`: their line too, which their account's deletion rewrites).
 */
export type Actor = { kind: "person"; personId: string } | { kind: "staff" } | { kind: "workspace"; name: string } | { kind: "agent"; name: string; personId?: string };

export type Outcome = "ok" | "refused" | "failed";

export type AuditLine = {
  /** `<group>.<what>`: `bot.settings` or `signin`, say. */
  kind: string;
  actor: Actor;
  /** The bot it was on, if any: its name is read as the line is written. */
  bot?: ProjectRef;
  /** What it acted on, by name: a person, a domain, a setting, a vault item's label. */
  target?: string;
  /** Absent: ok. */
  outcome?: Outcome;
  /** One plain line a person reads: no values, no chat text, no internal ids. */
  summary: string;
  /** Ids and plain facts a filter or export may want: names, on/off, amounts. */
  data?: Record<string, string | number | boolean | null>;
};

/** What staff show as in the log. */
const STAFF_NAME = "fleetd staff";
/** What a person who deleted their account is called in the log, whose lines stay. */
export const FORMER_NAME = "A former member";
/** An agent's, for a person who deleted their account. */
export const FORMER_AGENT = "A former member's agent";

async function actorName(tx: Tx, actor: Actor): Promise<{ personId: string | null; name: string }> {
  switch (actor.kind) {
    case "person": {
      const [row] = await tx<{ name: string }[]>`select name from people where person_id = ${actor.personId}`;
      return { personId: actor.personId, name: row?.name ?? "Someone removed" };
    }
    case "agent":
      return { personId: actor.personId ?? null, name: actor.name };
    case "staff":
      return { personId: null, name: STAFF_NAME };
    default:
      return { personId: null, name: actor.name };
  }
}

/**
 * A person who deleted their account (src/people/store.ts `anonymise`): their lines stay, their name goes from them,
 * as who did it, what it was done to, and in the summaries of those lines, a whole word only.
 */
export async function forgetName(tx: Tx, personId: string, name: string): Promise<void> {
  const word = `(?<![[:alnum:]_])${name.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&")}(?![[:alnum:]_])`;
  await tx`update audit_log set
      actor_name = case when person_id is distinct from ${personId} then actor_name when actor_kind = 'agent' then ${FORMER_AGENT} else ${FORMER_NAME} end,
      target = case when target = ${name} then ${FORMER_NAME} else target end,
      summary = regexp_replace(summary, ${word}, ${FORMER_NAME}, 'g')
    where person_id = ${personId} or target = ${name}`;
}

/** Writes one line, in the caller's transaction. */
export async function audit(tx: Tx, clock: Clock, line: AuditLine): Promise<void> {
  const who = await actorName(tx, line.actor);
  let botName: string | null = null;
  if (line.bot) {
    const [row] = await tx<{ title: string | null }[]>`
      select data->>'title' as title from projects where machine_id = ${line.bot.machineId} and project_id = ${line.bot.projectId}`;
    botName = row?.title ?? null;
  }
  await tx`insert into audit_log (at_ms, kind, actor_kind, person_id, actor_name, machine_id, project_id, bot_name, target, outcome, summary, data)
    values (${clock.now()}, ${line.kind}, ${line.actor.kind}, ${who.personId}, ${who.name}, ${line.bot?.machineId ?? null}, ${line.bot?.projectId ?? null},
      ${botName}, ${line.target ?? null}, ${line.outcome ?? "ok"}, ${line.summary}, ${line.data ?? {}}::jsonb)`;
  await armPrune(tx);
}
