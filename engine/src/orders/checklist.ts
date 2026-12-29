// Each project's checklist (table `checklists`, the hub's hub/checklist): the lead's to-do list for the person,
// one row per project with its items as JSON in order. The lead changes it with `checklist` (`checklistCall`), the
// app reads it with `checklist_get`, a person takes items off with `checklist_remove`, and the lead's digest shows
// what is still open (`digestFor`), with what runs behind each item's link read off the tasks, orders and train rows.
//
// The hub's one write transaction keeps two changes of a list from crossing; here the list's row is locked for the
// change, and the first change of a project with no list yet inserts it under the table's key, so a second one
// racing it waits, then reads the list the first wrote. The list's rules (an edit, the lead's call's checks, the
// digest's lines) are the hub's own, fleetd/hub/checklist/list.
import type { ChecklistGetInput, ChecklistGetOutput, ChecklistRemoveInput, ChecklistRemoveOutput, PersonRef, ProjectRef, TodoItem } from "fleetd/contracts";
import { statusLineProblem } from "fleetd/hub/chat/status_line";
import { type Checklist, CHECKLIST_MAX, checkCall, digestOf, doneCount, edited, item, type Liveness } from "fleetd/hub/checklist/list";
import type { LeadCall } from "fleetd/hub/lead_calls/types";
import { renderEvent } from "fleetd/hub/leads/events";
import { isoMs } from "fleetd/hub/store/time";
import { parsePrUrl } from "fleetd/shared/git_host";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { append, type Caller, failure, projectExists, requireHuman, requireRole, type Tx, unknownProject } from "../area.ts";
import { retell, setStatus } from "../chat/messages.ts";
import { liveTasks } from "../tasks/tasks.ts";
import { openFor } from "../train/records.ts";
import { planRules, present } from "./checklist_rules.ts";
import { linkStatus } from "./checklist_status.ts";
import { SOURCES, type Sources } from "./sources.ts";
import { workstreamGet } from "./workstreams.ts";

const same = (a: TodoItem[], b: TodoItem[]) => JSON.stringify(a.map(item)) === JSON.stringify(b.map(item));
const view = (list: Checklist) => planRules?.checklistView(list) ?? { items: list.items };

async function presented(tx: Tx, ref: ProjectRef, list: Checklist, now: number): Promise<Checklist> {
  if (!planRules?.presentChecklist || !list.items.some((entry) => entry.state === "doing" && entry.link?.workstreamId)) return list;
  return present(list, await linkStatus(tx, ref, list, now));
}

export const visibleChecklist = async (tx: Tx, ref: ProjectRef, now: number) => presented(tx, ref, await read(tx, ref), now);

/** The project's list; with `lock`, its row stays locked until commit. */
export async function read(tx: Tx, r: ProjectRef, lock = false): Promise<Checklist> {
  const query = lock
    ? tx<{ next_id: string; items: string; updated_ms: string }[]>`select next_id, items, updated_ms from checklists where machine_id = ${r.machineId} and project_id = ${r.projectId} for update`
    : tx<{ next_id: string; items: string; updated_ms: string }[]>`select next_id, items, updated_ms from checklists where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const [row] = await query;
  if (!row) return { items: [], nextId: 1 };
  return { items: JSON.parse(row.items) as TodoItem[], nextId: Number(row.next_id), updatedMs: Number(row.updated_ms) };
}

/** Writes `next` as the project's list: over its locked row, or as its first, unless another got there first (false). */
async function write(tx: Tx, r: ProjectRef, next: Checklist, nowMs: number, first: boolean): Promise<boolean> {
  const items = JSON.stringify(next.items.map(item));
  if (!first) {
    await tx`update checklists set next_id = ${next.nextId}, items = ${items}, updated_ms = ${nowMs} where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    return true;
  }
  const done = await tx`insert into checklists (machine_id, project_id, next_id, items, updated_ms) values (${r.machineId}, ${r.projectId}, ${next.nextId}, ${items}, ${nowMs})
    on conflict (team_id, machine_id, project_id) do nothing returning 1`;
  return done.length > 0;
}

/**
 * `edit` on the project's list with its row held: the list after it, and whether it changed. Nothing is written when
 * `edit` answers undefined, or the items as they were on a list the lead already set.
 */
async function change(tx: Tx, r: ProjectRef, nowMs: number, edit: (list: Checklist) => Checklist | undefined | Promise<Checklist>): Promise<{ list: Checklist; before: Checklist; changed: boolean }> {
  for (;;) {
    const before = await read(tx, r, true);
    const next = await edit(before);
    if (next === undefined || (same(next.items, before.items) && before.updatedMs !== undefined)) return { list: before, before, changed: false };
    // A list nobody wrote yet: the insert waits for one another transaction is making, then finds it there.
    if (await write(tx, r, next, nowMs, before.updatedMs === undefined)) return { list: { ...next, updatedMs: nowMs }, before, changed: true };
  }
}

/** `checklist.changed`, which tells the app to read the list again; `person` made the change (undefined: the lead). */
async function changed(tx: Tx, clock: Clock, r: ProjectRef, list: Checklist, by: string, person: PersonRef | undefined): Promise<void> {
  const [done, total] = [doneCount(list), list.items.length];
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "checklist.changed",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `checklist: ${done} of ${total} done`,
    data: { projectRef: r, done, total, by, ...(person === undefined ? {} : { person }) },
  });
}

/** The lead's `checklist` on its project's list (`by` is who sent it, as the lead's channel names it). */
export async function checklistCall(tx: Tx, clock: Clock, r: ProjectRef, by: string, call: Record<string, unknown>): Promise<{ items?: TodoItem[]; next: string }> {
  // With it the bot's status line (the hub's checklist/calls.ts `answer`): a bad one refuses the call before the list changes.
  const status = call.status;
  if (status !== undefined) {
    const problem = statusLineProblem(status);
    if (problem !== undefined) throw new ToolError("invalid", problem);
  }
  // A status line alone leaves the list as it is: agent-mcp fills in `items` as [] when the lead leaves it out.
  const items = call.items;
  const listed = status === undefined || (Array.isArray(items) && items.length > 0) || call.replace !== undefined;
  let out: { items?: TodoItem[]; next: string } | undefined;
  if (listed) {
    const checked = checkCall(call as LeadCall);
    const now = clock.now();
    const at = isoMs(now);
    const { list, before, changed: changedNow } = await change(tx, r, now, async (before) => {
      if (planRules?.presentChecklist && before.items.length - doneCount(before) + checked.items.length > CHECKLIST_MAX) {
        return planRules.edited(before, checked, at, await linkStatus(tx, r, before, now));
      }
      if (!planRules && checked.replace && before.items.length > CHECKLIST_MAX) {
        throw new ToolError("invalid", "Cannot replace checklist history on this release.");
      }
      if (!planRules && before.items.length > CHECKLIST_MAX && checked.items.every((edit) => edit.id !== undefined && (edit.remove || edit.state === "done"))) {
        const ids = new Set(checked.items.map((edit) => edit.id));
        const slice = edited({ ...before, items: before.items.filter((entry) => ids.has(entry.id)) }, checked, at);
        const kept = new Map(slice.items.map((entry) => [entry.id, entry]));
        return { ...before, items: before.items.flatMap((entry) => ids.has(entry.id) ? kept.get(entry.id) ?? [] : entry) };
      }
      return edited(before, checked, at);
    });
    if (changedNow) {
      const inactive = new Set(before.items.filter((entry) => entry.state !== "doing").map((entry) => entry.id));
      const reopened = list.items.filter((entry) => entry.state === "doing" && inactive.has(entry.id)).map((entry) => `checklist:${entry.id}`);
      if (reopened.length) await tx`delete from lead_follow_up where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and evidence = 'unlinked' and obligation = any(${tx.array(reopened, "text")})`;
      await changed(tx, clock, r, list, by, undefined);
    }
    const next = changedNow ? "The human sees it in the panel's Checklist tab." : "No change: the checklist was already so.";
    out = planRules?.checklistReply(await presented(tx, r, list, now), at, next) ?? { items: list.items, next };
  }
  if (status === undefined) return out as { items: TodoItem[]; next: string };
  await setStatus(tx, clock, r, (status as string).trim());
  await retell(tx, clock, r);
  const kept = "Status kept: the chat list shows it under your bot's name until you write another, or the person writes.";
  return out ? { ...out, next: `${out.next} ${kept}` } : { next: kept };
}

export async function checklistGet(tx: Tx, caller: Caller, clock: Clock, input: ChecklistGetInput): Promise<ChecklistGetOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  if (!(await projectExists(tx, r))) throw unknownProject(r);
  const list = await visibleChecklist(tx, r, clock.now());
  return {
    projectRef: r,
    ...view(list),
    ...(list.updatedMs === undefined ? {} : { updatedAt: isoMs(list.updatedMs) }),
    ...(list.items.length === 0 ? { next: "The bot's lead keeps this list; it is empty until the lead sets one." } : {}),
  };
}

/**
 * A person takes items off (Delete, Clear done); one already gone is skipped. Ids stay used, so the lead can't hand
 * one out again, and the lead hears of the removal at its next wake so it leaves those items off.
 */
export async function checklistRemove(tx: Tx, caller: Caller, clock: Clock, input: ChecklistRemoveInput, sources: Sources = SOURCES): Promise<ChecklistRemoveOutput> {
  const r = input.projectRef;
  requireRole(caller, "operate", r.machineId);
  requireHuman(caller, "checklist_remove");
  if (!(await projectExists(tx, r))) throw unknownProject(r);
  const ids = input.ids ?? [];
  const now = clock.now();
  const { list, before, changed: changedNow } = await change(tx, r, now, (l) => (l.items.some((i) => ids.includes(i.id)) ? { ...l, items: l.items.filter((i) => !ids.includes(i.id)) } : undefined));
  if (changedNow) {
    const removed = before.items.filter((i) => ids.includes(i.id));
    await changed(tx, clock, r, list, `human:${caller.name}`, caller.person);
    await sources.wakeLead(tx, clock, r, { kind: "line", line: "quiet", text: renderEvent({ kind: "checklist_removed", items: removed.map((i) => [i.id, i.text]) }) });
  }
  return { projectRef: r, ...view(await presented(tx, r, list, now)), ...(list.updatedMs === undefined ? {} : { updatedAt: isoMs(list.updatedMs) }) };
}

/**
 * What runs behind the project's links now (the hub's checklist `liveness`): an open order with a queued, running or
 * idle agent, such a task itself, and a PR whose Change is still on the train (not merged, refused or abandoned). Read
 * for the links the list names, so the hub's own rule (`digestOf`) asks synchronously.
 */
async function liveness(tx: Tx, r: ProjectRef, list: Checklist): Promise<Liveness> {
  const tasks = new Set(await liveTasks(tx, r));
  const orders = new Set<string>();
  const prs = new Set<string>();
  for (const { link } of list.items) {
    const w = link?.workstreamId;
    if (w !== undefined && !orders.has(w) && (await workstreamGet(tx, w))?.state === "open" && (await liveTasks(tx, r, w)).length > 0) orders.add(w);
    const pr = link?.pr === undefined ? undefined : parsePrUrl(link.pr);
    if (link?.pr !== undefined && pr !== undefined && (await openFor(tx, pr.repo, pr.number)) !== undefined) prs.add(link.pr);
  }
  return { order: (id) => orders.has(id), task: (id) => tasks.has(id), pr: (url) => prs.has(url) };
}

/** The lead's digest's Checklist section at `nowMs`, with what runs behind its links now. Undefined while empty. */
export async function digestFor(tx: Tx, r: ProjectRef, nowMs: number): Promise<string[] | undefined> {
  const list = await read(tx, r);
  const live = planRules ? await linkStatus(tx, r, list, nowMs) : await liveness(tx, r, list);
  return digestOf(present(list, live), nowMs, live);
}

export async function checklistReminder(tx: Tx, r: ProjectRef, workstreamId: string, clock: Clock, by: string): Promise<string | undefined> {
  if (!planRules) return undefined;
  await tx`savepoint checklist_reminder`;
  try {
    const list = await read(tx, r);
    const live = await linkStatus(tx, r, list, clock.now());
    const visible = present(list, live);
    if (visible.items.some((entry, index) => entry.link?.workstreamId === workstreamId && entry.state !== list.items[index]?.state)) {
      await changed(tx, clock, r, visible, by, undefined);
    }
    const reminder = planRules.closeReminder(visible, workstreamId, live);
    await tx`release savepoint checklist_reminder`;
    return reminder;
  } catch (error) {
    await tx`rollback to savepoint checklist_reminder`;
    console.warn(`orders: checklist not read on close: ${failure(error)}`);
    return undefined;
  }
}
