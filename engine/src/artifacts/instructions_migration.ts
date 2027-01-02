// Lossless migration of legacy instructions text into memory_files (shared by hub export import, deferred
// multi-person 0-bot delivery, and rolling-deploy drain of any late legacy instructions overrides). Kept as a leaf
// module so projects/store.ts can call deliverPendingInstructions without pulling in artifacts/memory.ts's chat/link imports.
import type { ProjectRef } from "fleetd/contracts";
import { INDEX_FILE, linesOf, USER_FILE } from "fleetd/hub/memory/target";
import type { Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";

/** Marker stored in prompt_overrides.base for multi-person shared rules waiting on a team's first bot. */
const DEFERRED_TEAM = "deferred:team";

/** A core's `- [topic](topic.md)` line, which lists a topic and is no entry. */
export const isIndexLine = (line: string) => line.startsWith("- [") && line.trimEnd().endsWith(".md)");

/**
 * Formats legacy instructions text (one `- ` bullet per nonblank line, prefixing link-only lines matching `isIndexLine`
 * with `Rule: ` so they stay editable entries rather than topic links) and appends only bullets not already present on
 * exact line boundaries in `existing` (deduplicating late rollout edits that re-save already-migrated lines alongside
 * new ones).
 */
export function appendMigratedRules(existing: string, raw: string): string | undefined {
  const normalized = existing.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const seen = new Set(linesOf(normalized));
  const bullets: string[] = [];
  for (const line of linesOf(raw)) {
    if (line.trim() === "") continue;
    const rawBullet = line.startsWith("- ") ? line : `- ${line}`;
    const bullet = isIndexLine(rawBullet) ? `- Rule: ${rawBullet.slice(2)}` : rawBullet;
    if (seen.has(bullet)) continue;
    seen.add(bullet);
    bullets.push(bullet);
  }
  if (bullets.length === 0) return undefined;
  const block = bullets.join("\n");
  if (!existing.trim()) return `${block}\n`;
  return existing.endsWith("\n") ? `${existing}${block}\n` : `${existing}\n${block}\n`;
}

/**
 * Migrates legacy instructions text (e.g. from an older hub export or rolling-deploy drain) into memory_files: per-bot
 * text into that bot's MEMORY.md; shared text into the sole active person's (or shared) user.md, or copied into every
 * bot's MEMORY.md on a multi-person team (deferred in prompt_overrides with base='deferred:team' when a multi-person
 * team has no bots yet).
 * Returns true when the text was deferred waiting on the team's first bot, false when delivered (or blank).
 */
export async function migrateInstructionsToMemory(
  tx: Tx,
  projects: readonly ProjectRef[],
  project: ProjectRef | undefined,
  raw: string,
  now: number,
): Promise<boolean> {
  const targets: [string, string, string, string][] = [];
  if (project) {
    targets.push([project.machineId, project.projectId, "", INDEX_FILE]);
  } else {
    const people = await tx<{ person_id: string }[]>`
      select person_id from people where removed_ms is null order by created_ms, person_id`;
    if (people.length === 0) targets.push(["", "", "", USER_FILE]);
    else if (people.length === 1) targets.push(["", "", people[0]!.person_id, USER_FILE]);
    else if (projects.length === 0) {
      if (raw.trim()) {
        await tx`insert into prompt_overrides (machine_id, project_id, id, text, base)
          values ('', '', 'instructions', ${raw}, ${DEFERRED_TEAM})
          on conflict (team_id, machine_id, project_id, id) do update set text = excluded.text, base = excluded.base`;
        return true;
      }
      return false;
    } else for (const p of projects) targets.push([p.machineId, p.projectId, "", INDEX_FILE]);
  }
  const [teamRow] = await tx<{ team_id: string | null }[]>`select nullif(current_setting('fleetd.team', true), '') as team_id`;
  const teamId = teamRow?.team_id ?? "";
  for (const [m, p, person, name] of targets) {
    if (teamId) await tx`select pg_advisory_xact_lock(hashtextextended(${`memory ${teamId} ${m}/${p}/${person}`}, 0))`;
    const [row] = await tx<{ text: string }[]>`
      select text from memory_files where machine_id = ${m} and project_id = ${p} and person_id = ${person} and name = ${name}`;
    const next = appendMigratedRules(row?.text ?? "", raw);
    if (next === undefined) continue;
    await tx`insert into memory_files (machine_id, project_id, person_id, name, text, updated_ms)
      values (${m}, ${p}, ${person}, ${name}, ${next}, ${now})
      on conflict (team_id, machine_id, project_id, person_id, name) do update set text = excluded.text, updated_ms = excluded.updated_ms`;
  }
  return false;
}

type Pending = { machine_id: string; project_id: string; text: string; base: string | null };

/**
 * Drains any pending instructions rows in prompt_overrides into memory_files:
 * - Deferred multi-person team rules (base='deferred:team') always go to every bot's MEMORY.md once a bot exists,
 *   never into a person's user.md even if membership later shrunk to one person.
 * - Any legacy global or per-bot instructions row written by a previous-release instance during rolling deploy is
 *   migrated into memory_files and removed.
 * Only what the asker sees: a limited bot's own row waits for somebody on that bot, and the workspace's is
 * everyone's.
 */
export async function deliverPendingInstructions(tx: Tx, now: number): Promise<void> {
  const rows = await tx<Pending[]>`
    select machine_id, project_id, text, base from prompt_overrides where id = 'instructions' order by machine_id, project_id for update`;
  if (rows.length === 0) return;
  await forEveryBot(tx, "the workspace's old instructions go to every bot", () => deliver(tx, rows, now));
}

async function deliver(tx: Tx, rows: readonly Pending[], now: number): Promise<void> {
  const bots = (
    await tx<{ machine_id: string; project_id: string }[]>`
      select machine_id, project_id from projects order by machine_id, project_id`
  ).map((b) => ({ machineId: b.machine_id, projectId: b.project_id }));
  const botKeys = new Set(bots.map((b) => `${b.machineId}\0${b.projectId}`));
  for (const row of rows) {
    if (row.machine_id !== "" && row.project_id !== "") {
      if (botKeys.has(`${row.machine_id}\0${row.project_id}`)) {
        await migrateInstructionsToMemory(tx, bots, { machineId: row.machine_id, projectId: row.project_id }, row.text, now);
      }
      await tx`delete from prompt_overrides where machine_id = ${row.machine_id} and project_id = ${row.project_id} and id = 'instructions'`;
    } else if (row.base === DEFERRED_TEAM) {
      if (bots.length === 0) continue;
      for (const b of bots) {
        await migrateInstructionsToMemory(tx, bots, b, row.text, now);
      }
      await tx`delete from prompt_overrides where machine_id = '' and project_id = '' and id = 'instructions'`;
    } else {
      const deferred = await migrateInstructionsToMemory(tx, bots, undefined, row.text, now);
      if (!deferred) {
        await tx`delete from prompt_overrides where machine_id = '' and project_id = '' and id = 'instructions'`;
      }
    }
  }
}
