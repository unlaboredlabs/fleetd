// The limited bots somebody doesn't see (`fleetd_hidden`, src/viewer.ts), for what no query can leave out: an event on
// its way to a socket, a frame, a list made in memory. A row of a table is left out where it is read.
//
// Most workspaces limit no bot, so the text is then `{}` for everyone: `NOTHING`, and nothing here is asked again.
import type { ProjectRef } from "fleetd/contracts";
import type { Tx } from "./db.ts";
import { botKey, bySystem, type Viewer, viewerText, viewing } from "./viewer.ts";

/** `text` is the database's own (its keys in one order), so two of the same bots are the same text. */
export type Hidden = { readonly text: string; readonly bots: ReadonlySet<string> };

export const NOTHING: Hidden = { text: "{}", bots: new Set() };

/** What `fleetd_hidden` answered. */
export const hiddenOf = (text: string): Hidden => (text === NOTHING.text ? NOTHING : { text, bots: new Set(Object.keys(JSON.parse(text) as object)) });

/** Whether a hidden bot works or worked in `r`'s own folder too: a sum of the work in it is then kept from the viewer. */
export const sharesFolder = (hidden: Hidden, r: ProjectRef): boolean => {
  const computers = (JSON.parse(hidden.text) as Record<string, Record<string, boolean> | undefined>)[`~${r.projectId}`];
  return computers !== undefined && computers[r.machineId] !== true;
};

/** The bots hidden from this transaction's viewer. */
export async function hiddenHere(tx: Tx): Promise<Hidden> {
  // Sent at once, so what a caller sends after it stays after it (src/call.ts holds a savepoint there).
  const [row] = await tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`.execute();
  return hiddenOf(row!.hidden);
}

/**
 * The bots hidden from each of `viewers`, whoever the transaction's own is, read in one query. A viewer it wasn't asked
 * about has no answer: whoever asks takes that as not knowing, never as nothing hidden.
 */
export async function hiddenFrom(tx: Tx, viewers: readonly Viewer[]): Promise<(viewer: Viewer) => Hidden | undefined> {
  const asked = [...new Set(viewers.map((who) => viewerText(who) as string))];
  // No row at all while the workspace limits no bot.
  const rows = asked.length === 0 ? [] : await tx<{ who: string; hidden: string }[]>`
    select v.who, fleetd_hidden((nullif(current_setting('fleetd.team', true), ''))::uuid, v.who::jsonb) as hidden
    from unnest(${tx.array(asked, "text")}) as v(who) where exists (select 1 from bot_limits)`;
  const found = new Map(asked.map((who) => [who, NOTHING]));
  for (const row of rows) found.set(row.who, hiddenOf(row.hidden));
  return (viewer) => found.get(viewerText(viewer) as string);
}

/**
 * Runs `work` in `tx` with no bot hidden, then hides them again: for finding whose something is, to leave it out, and `forEveryBot`.
 * Nothing else may be sent on `tx` meanwhile. They are hidden again when `work` fails too: who asked may
 * catch that and go on. A failed statement ended the transaction, or its savepoint, and the setting with it.
 */
export async function seeingAll<T>(tx: Tx, hidden: Hidden, work: () => Promise<T>): Promise<T> {
  await tx`select set_config('fleetd.hidden', ${NOTHING.text}, true)`;
  const hide = async () => void (await tx`select set_config('fleetd.hidden', ${hidden.text}, true)`);
  let found: T;
  try {
    found = await work();
  } catch (error) {
    await hide().catch(() => {});
    throw error;
  }
  await hide();
  return found;
}

/**
 * Runs `work` in `tx` for every bot, whoever set it off: what one person or bot changed for all of them, told to each.
 * Nothing it finds is for its asker. `why`: as `bySystem`'s. Where nobody said what is hidden, `work` runs as it is: the
 * row rules refuse such a transaction by themselves.
 */
export async function forEveryBot<T>(tx: Tx, why: string, work: () => Promise<T>): Promise<T> {
  const [row] = await tx<{ hidden: string | null }[]>`select nullif(current_setting('fleetd.hidden', true), '') as hidden`.execute();
  const hidden = hiddenOf(row!.hidden ?? NOTHING.text);
  return hidden === NOTHING ? await work() : await viewing(bySystem(why), () => seeingAll(tx, hidden, work));
}

/** In SQL: that this transaction's viewer sees the bot of the two columns (or values) `machine` and `project`. */
export const seen = (tx: Tx, machine: unknown, project: unknown) => tx`not jsonb_exists(current_setting('fleetd.hidden')::jsonb, ${machine} || '/' || ${project})`;

/** Whether this transaction's viewer sees `r`. A limited bot it doesn't see is answered as one that doesn't exist. */
export const sees = async (tx: Tx, r: ProjectRef): Promise<boolean> => !(await hiddenHere(tx)).bots.has(botKey(r));

/** In SQL: that the person of the column (or value) `person` may be on `r`: anyone on an open bot, its own people on a limited one. */
export const onBot = (tx: Tx, person: unknown, r: ProjectRef) => tx`(
  not exists (select 1 from bot_limits l where l.machine_id = ${r.machineId} and l.project_id = ${r.projectId})
  or exists (select 1 from bot_people b where b.machine_id = ${r.machineId} and b.project_id = ${r.projectId} and b.person_id = ${person}))`;
