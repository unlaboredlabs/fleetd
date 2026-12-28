// The vault's background work (the hub's vault/loops.ts), as jobs per team:
//
// - `vault.sweep`, the hub's `vault` sweep every five minutes: empties a 30-day trash, drops audit rows past a year
//   and an order's variables once it closes, and queues a pass over every machine, which sends again what failed.
//   A chain of jobs, one due at a time, held by a lease named for it (its holder the chain's own id, renewed at
//   each run), so a second chain finds the lease another's and ends. Every audit row starts the chain when none
//   runs (./store.ts); it ends when the team's vault is empty.
// - `vault.follow`, what the hub does at each `machine.online`: the machine gets a pass (./deliver.ts). The job
//   reads the team's `machine.online` events past its cursor (`vault_follow`), so an event is acted on once
//   whichever instance runs it. What wakes it: an instance's `events` hook, for a team with new events; it looks
//   past the cursor and, when there is one, marks the follower due and queues the job, once.
//
// The sweep also makes the copies the one-team-vault upgrade left to make (`copyTeamVars`): a person's variable that
// became more than one project's (the one-team-vault upgrade, or the hub's own migration in an export
// that moved in) is one row, and `vault_settings` `team_vault_copies` lists the other projects it goes to.
//
// Left out for good: the hub's move from before the vault (its vault/migrate.ts: `adopt`, `migratePlain`,
// `migrateCards`), a linking node handing over the variables it held. A hosted team starts on the vault, and one that
// moves in brings its items in the export (./README.md).
import { AUDIT_KEEP_MS } from "fleetd/hub/vault/audit_entry";
import type { HumanRequest } from "fleetd/contracts";
import { projectKey } from "fleetd/hub/approvals/request";
import { isAnswer, type ItemRow, TRASH_MS } from "fleetd/hub/vault/item";
import { ordersOf } from "fleetd/hub/vault/share";
import { ToolError } from "fleetd/shared/errors";
import { acquireLease, addJob, type JobHandler, projectExists, releaseLease, type Run, type Service, type Tx } from "../area.ts";
import { follower } from "../follower.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { systemViewer } from "./access.ts";
import { GONE, reconcileAll, reconcileSoon } from "./deliver.ts";
import { botAnswers, type On, saveItem } from "./items.ts";
import { get, open, purge, SWEEP_EVERY_SECONDS, SWEEP_HOLD_SECONDS, SWEEP_JOB, select, updateMeta, vaultOf } from "./store.ts";
import { forAll } from "../seeing.ts";

/** The `vault_settings` key of the copies still to make. */
export const TEAM_COPIES = "team_vault_copies";
type TeamCopy = { itemId: string; machineId: string; projectId: string };

/**
 * The copies of a person's variable the one-team-vault upgrade left to make (the hub's `copyTeamVars`): each into its
 * project unless that has a variable of the name by now. One the vault refuses (its project is full) stays listed.
 */
export async function copyTeamVars(run: Pick<Run, "tx" | "clock" | "service">): Promise<number> {
  const { tx } = run;
  const [held] = await tx<{ value: string }[]>`select value from vault_settings where key = ${TEAM_COPIES} for update`;
  if (!held) return 0;
  let todo: TeamCopy[];
  try {
    todo = JSON.parse(held.value) as TeamCopy[];
  } catch {
    todo = [];
  }
  const on: On = { ...(await vaultOf(run)), clock: run.clock, v: await systemViewer(tx) };
  const left: TeamCopy[] = [];
  let n = 0;
  for (const c of todo) {
    const row = await get(tx, c.itemId);
    if (!row || row.kind !== "env" || row.deletedMs !== undefined || !(await projectExists(tx, c))) continue;
    const there = await select(tx, "kind = 'env' and scope = 'project' and machine_id = $1 and project_id = $2 and env_name = $3 and meta::jsonb ->> 'sink' is null", [
      c.machineId,
      c.projectId,
      row.envName as string,
    ]);
    if (there.length > 0) continue;
    try {
      const value = open(on, row).value ?? "";
      await saveItem(on, {
        kind: "env",
        scope: "project",
        machineId: c.machineId,
        projectId: c.projectId,
        envName: row.envName as string,
        secret: row.meta.secret !== false,
        fields: { value },
        ...(row.meta.source !== undefined ? { source: row.meta.source } : {}),
      });
      n++;
    } catch (e) {
      // What the vault itself refuses wrote nothing; anything else fails the run, which is tried again.
      if (!(e instanceof ToolError)) throw e;
      console.warn(`vault: ${row.envName} not copied into ${c.projectId} yet: ${e.message}`);
      left.push(c);
    }
  }
  if (left.length > 0) await tx`update vault_settings set value = ${JSON.stringify(left)} where key = ${TEAM_COPIES}`;
  else await tx`delete from vault_settings where key = ${TEAM_COPIES}`;
  return n;
}

/**
 * Order variables of orders now closed go for good, as their node files do; but for the value a person entered for
 * the bot's newest request for a key (`isAnswer`): the vault keeps that one, delivered nowhere, so the bot's next
 * order that asks for the key gets it and nobody enters it twice (./items.ts `reuseSecret`). It goes once a newer
 * answer to its key takes its place, or when a person deletes it on the bot's Vault page: a deleted variable of a
 * closed order stays in the trash its 30 days, as any item. A bot's variable kept for the orders that name it loses
 * the closed ones from its list.
 */
export async function dropClosed(tx: Tx): Promise<void> {
  const open = new Map<string, boolean>();
  const isOpen = async (order: string) => {
    if (!open.has(order)) open.set(order, (await workstreamGet(tx, order))?.state === "open");
    return open.get(order) as boolean;
  };
  // Each bot's answer per key (the value a person last entered for it, `keyAnswers`), read once per bot.
  const answers = new Map<string, HumanRequest[]>();
  const kept = async (row: ItemRow | undefined): Promise<boolean> => {
    if (!row || row.machineId === undefined || row.projectId === undefined) return false;
    // One in the trash stays there its 30 days, to restore, the bot's answer still or not (`sweepOnce` purges it after).
    if (row.deletedMs !== undefined) return true;
    const bot = projectKey({ machineId: row.machineId, projectId: row.projectId });
    if (!answers.has(bot)) answers.set(bot, await botAnswers(tx, bot));
    return (answers.get(bot) as HumanRequest[]).some((answer) => isAnswer(answer, row));
  };
  const items = await tx<{ item_id: string; workstream_id: string | null }[]>`select item_id, workstream_id from vault_items where scope = 'order'`;
  for (const x of items) if (!(await isOpen(x.workstream_id ?? "")) && !(await kept(await get(tx, x.item_id)))) await purge(tx, x.item_id);
  // A closed order no longer names a variable kept for named orders: opened again, it doesn't get it back by itself.
  for (const row of await select(tx, "kind = 'env' and scope = 'project' and meta::jsonb -> 'orders' -> 0 is not null", [])) {
    const still: string[] = [];
    for (const o of ordersOf(row.meta)) if (await isOpen(o)) still.push(o);
    if (still.length !== (row.meta.orders ?? []).length) await updateMeta(tx, row, { ...row.meta, orders: still }, row.updatedBy, row.updatedMs);
  }
  const targets = await tx<{ target: string }[]>`select distinct target from vault_deliveries where target like 'order:%'`;
  for (const { target } of targets) {
    // What a machine still holds of a variable deleted with its bot stays on record until its pass took it back (GONE).
    if (!(await isOpen(target.slice(target.indexOf("/") + 1)))) await tx`delete from vault_deliveries where target = ${target} and not starts_with(item_id, ${GONE})`;
  }
}

/** One sweep; whether the team's vault still holds anything a later one would look at. */
async function sweepOnce({ tx, clock, service }: Run): Promise<boolean> {
  const now = clock.now();
  const old = await tx<{ item_id: string }[]>`select item_id from vault_items where deleted_ms is not null and deleted_ms < ${now - TRASH_MS}`;
  for (const x of old) await purge(tx, x.item_id);
  await tx`delete from vault_audit where at_ms < ${now - AUDIT_KEEP_MS}`;
  await dropClosed(tx);
  await copyTeamVars({ tx, clock, service });
  const [left] = await tx<{ variables: boolean; anything: boolean }[]>`
    select exists (select 1 from vault_items where kind = 'env' and deleted_ms is null) or exists (select 1 from vault_deliveries) as variables,
      exists (select 1 from vault_items) or exists (select 1 from vault_audit) or exists (select 1 from vault_deliveries) as anything`;
  if (left?.variables) await reconcileAll(tx);
  return left?.anything === true;
}

/** `vault.sweep`: a run of the chain `job.data` names, then its next run, unless another chain holds the loop. */
export const sweep: JobHandler = async (run, job) => {
  const { chain } = job.data as { chain: string };
  if (!(await acquireLease(run.tx, SWEEP_JOB, chain, SWEEP_HOLD_SECONDS))) return;
  if (await sweepOnce(run)) await addJob(run.tx, SWEEP_JOB, { chain }, SWEEP_EVERY_SECONDS);
  else await releaseLease(run.tx, SWEEP_JOB, chain);
};

export const FOLLOW_JOB = "vault.follow";
const FOLLOWED = "machine.online";
/** Events a run of the job takes; more are left to the next run. */
const BATCH = 200;

/** The `events` hook, which queues the follower when a machine of the team came online past its cursor, and the look it makes. */
export const { wake, check } = follower([FOLLOWED], forAll("every bot's events are followed in one pass", look));

async function look(service: Service, team: string): Promise<void> {
  try {
    await service.db.transaction(team, async (tx) => {
      await tx`insert into vault_follow (cursor) values (0) on conflict do nothing`;
      // Locked: while a run of the follower is under way this waits for its end, and then looks past where it got.
      const [row] = await tx<{ cursor: string; due: boolean }[]>`select cursor, due from vault_follow for update`;
      if (!row || row.due) return;
      const [found] = await tx`select 1 from events where seq > ${row.cursor} and type = ${FOLLOWED} limit 1`;
      if (!found) return;
      const [flipped] = await tx`update vault_follow set due = true where not due returning 1`;
      if (flipped) await addJob(tx, FOLLOW_JOB, {});
    });
  } catch (error) {
    console.error(`vault: following the events failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `vault.follow`: a pass queued for each machine that came online past the cursor, and the cursor past them. */
export const follow: JobHandler = async ({ tx }) => {
  // First: a notice from now on queues the next run, and waits for this one's end to do it.
  const [row] = await tx<{ cursor: string }[]>`update vault_follow set due = false returning cursor`;
  if (!row) return;
  const events = await tx<{ seq: string; machine_id: string | null }[]>`
    select seq, coalesce(machine_id, data #>> '{data,machineId}') as machine_id from events
    where seq > ${row.cursor} and type = ${FOLLOWED} order by seq limit ${BATCH}`;
  await reconcileSoon(tx, events.map((e) => e.machine_id).filter((m): m is string => m !== null));
  const last = events[events.length - 1];
  if (last) await tx`update vault_follow set cursor = ${last.seq}`;
  if (events.length === BATCH) {
    await tx`update vault_follow set due = true`;
    await addJob(tx, FOLLOW_JOB, {});
  }
};
