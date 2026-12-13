// A project's checklist as the lead keeps it, without the database (index.ts stores it): an edit and a call checked
// as the contracts do, the list after an edit, and its lines in the lead's digest.
import type { TodoItem, TodoLink, TodoState, Workstream } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { LeadCall } from "../lead_calls/types.ts";
import { oneLine } from "../leads/text.ts";

export const CHECKLIST_MAX = 50;
export const CHECKLIST_OPEN_MAX = 50;

/** One change: without `id` it adds an item, with `id` it sets that item's text, state or link, or removes it. */
export type TodoEdit = { id?: number; text?: string; state?: TodoState; link?: TodoLink; remove?: boolean };
export type ChecklistCall = { items: TodoEdit[]; replace?: boolean };

/** A project's list as stored. */
export type Checklist = {
  items: TodoItem[];
  /** The id the next new item gets. */
  nextId: number;
  /** Undefined while the lead has never set one. */
  updatedMs?: number;
};

export const doneCount = (list: Checklist) => list.items.filter((i) => i.state === "done").length;

export function checklistView(list: Checklist): { items: TodoItem[]; truncated?: boolean; next?: string } {
  if (list.items.length <= CHECKLIST_MAX) return { items: list.items };
  const open = list.items.filter((entry) => entry.state !== "done");
  const recent = list.items.filter((entry) => entry.state === "done")
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.id - left.id)
    .slice(0, CHECKLIST_MAX - open.length);
  return {
    items: [...open, ...recent],
    truncated: true,
    next: `Showing all open items and ${recent.length} of ${list.items.length - open.length} done. Older completions are kept.`,
  };
}

export function checklistReply(list: Checklist, at: string, next: string) {
  const view = checklistView(list);
  const items = view.items.filter((entry) => entry.state !== "done" || entry.updatedAt === at);
  const doneIds = view.items.filter((entry) => entry.state === "done" && entry.updatedAt !== at).map((entry) => entry.id);
  if (view.truncated) next += ` ${view.next} Edit by id, not replace.`;
  if (doneIds.length) next += " Earlier done items shown by id only in doneIds.";
  return { items, ...(doneIds.length ? { doneIds } : {}), ...(view.truncated ? { truncated: true } : {}), next };
}

export const linkEmpty = (l: TodoLink) => l.pr === undefined && l.taskId === undefined && l.workstreamId === undefined;

/** Keys in the Rust struct's order, absent fields left out, so stored rows read the same. */
export function item(i: TodoItem): TodoItem {
  const out: Record<string, unknown> = { id: i.id, text: i.text, state: i.state };
  if (i.link !== undefined) out.link = i.link;
  out.updatedAt = i.updatedAt;
  if (i.person !== undefined) out.person = i.person;
  return out as TodoItem;
}

export function idsFix(list: Checklist): string {
  if (list.items.length === 0) return "The checklist is empty: add items without an id.";
  const view = checklistView(list);
  return `Its visible items are ${view.items.map((entry) => entry.id).join(", ")}.${view.next ? ` ${view.next}` : ""}`;
}

/**
 * The call's edits, in order, on `list`; a refusal (thrown) leaves it as it was. Ids are never reused, so an id the
 * lead still holds from a removed item can't name a new one.
 */
export function edited(list: Checklist, call: ChecklistCall, at: string, live?: Liveness): Checklist {
  if (call.replace && list.items.length > CHECKLIST_MAX) {
    throw new ToolError("invalid", "Cannot replace a checklist with hidden completions.", "Edit or remove items by id instead.");
  }
  const next: Checklist = { ...list, items: call.replace === true ? [] : list.items.map((i) => ({ ...i })) };
  for (const edit of call.items) {
    if (edit.id === undefined) {
      if (edit.text === undefined) continue;
      const link = edit.link !== undefined && !linkEmpty(edit.link) ? edit.link : undefined;
      next.items.push(item({ id: next.nextId, text: edit.text, state: edit.state ?? "todo", link, updatedAt: at } as TodoItem));
      next.nextId += 1;
      continue;
    }
    const at_ = next.items.findIndex((i) => i.id === edit.id);
    if (at_ < 0) throw new ToolError("not_found", `No item ${edit.id} on this bot's checklist.`, idsFix(next));
    if (edit.remove === true) {
      next.items.splice(at_, 1);
      continue;
    }
    const before = next.items[at_] as TodoItem;
    const after: TodoItem = { ...before };
    if (edit.text !== undefined) after.text = edit.text;
    if (edit.state !== undefined) after.state = edit.state;
    if (edit.link !== undefined) {
      if (linkEmpty(edit.link)) delete after.link;
      else after.link = edit.link;
    }
    if (JSON.stringify(item(after)) !== JSON.stringify(item(before))) {
      after.updatedAt = at;
      delete after.person;
    }
    next.items[at_] = item(after);
  }
  let open = next.items.length - doneCount(next);
  if (open > CHECKLIST_OPEN_MAX && live) open = next.items.length - doneCount(presentChecklist(next, live));
  if (open > CHECKLIST_OPEN_MAX) {
    throw new ToolError(
      "invalid",
      `The checklist holds ${CHECKLIST_OPEN_MAX} open items; this would make it ${open}.`,
      "Update outcomes you have verified, or combine related items. Done items don't count.",
    );
  }
  return next;
}

export function linkWords(link: TodoLink | undefined): string {
  if (!link) return "";
  const words: string[] = [];
  if (link.workstreamId !== undefined) words.push(link.workstreamId);
  if (link.taskId !== undefined) words.push(link.taskId);
  if (link.pr !== undefined) {
    const at = link.pr.lastIndexOf("/pull/");
    words.push(at < 0 ? link.pr : `PR #${link.pr.slice(at + 6)}`);
  }
  return ` (${words.join(", ")})`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** An item not done, unchanged this long with nothing live behind its link, is stale. */
export const STALE_MS = 3 * DAY_MS;
/** Stale items the digest lists by name; the rest it counts. */
export const STALE_SHOWN = 10;

/** What runs behind a link, as the hub stores it: an open order with a queued, running or idle agent, a live task, a PR on the train. */
export type Liveness = {
  order(workstreamId: string): boolean;
  orderRecord?(workstreamId: string): Workstream | undefined;
  task(taskId: string): boolean;
  pr(url: string): boolean;
  closed?(workstreamId: string): boolean;
  ended?(link: TodoLink): boolean;
  waiting?(link: TodoLink): boolean;
  belongs?(link: TodoLink, workstreamId: string): boolean;
};

export function presentChecklist(list: Checklist, live: Liveness): Checklist {
  const items = list.items.map((entry): TodoItem => {
    const link = entry.link;
    if (entry.state !== "doing" || entry.person || !link?.workstreamId || link.taskId || link.pr) return entry;
    const order = live.orderRecord?.(link.workstreamId);
    if (order?.state !== "done" || !(Date.parse(entry.updatedAt) < Date.parse(order.updatedAt)) || linkLive(link, live)) return entry;
    if (order.brief?.incident && order.recovery?.recovered?.trim() && !order.recovery.blocker && order.title === entry.text) {
      return { ...entry, state: "done" };
    }
    return { ...entry, state: "todo", text: oneLine(`Verify: ${entry.text}`, 200) };
  });
  return { ...list, items };
}

/** Whether any part of the item's link has something live behind it; no link has nothing. */
export function linkLive(link: TodoLink | undefined, live: Liveness): boolean {
  if (!link) return false;
  return (
    (link.workstreamId !== undefined && live.order(link.workstreamId)) ||
    (link.taskId !== undefined && live.task(link.taskId)) ||
    (link.pr !== undefined && live.pr(link.pr)) ||
    live.waiting?.(link) === true
  );
}

/** Whole days the item has been unchanged at `nowMs` when it is stale; undefined when it isn't. */
export function staleDays(i: TodoItem, nowMs: number, live: Liveness): number | undefined {
  if (i.state === "done" || linkLive(i.link, live)) return undefined;
  return ageDays(i, nowMs);
}

function ageDays(i: TodoItem, nowMs: number): number | undefined {
  const age = nowMs - Date.parse(i.updatedAt);
  return age >= STALE_MS ? Math.floor(age / DAY_MS) : undefined;
}

const itemLine = (i: TodoItem) => `- ${i.id} ${i.state === "doing" ? "doing" : "todo"}: ${i.text}${linkWords(i.link)}`;

function reconcile(entry: TodoItem, reason: string) {
  const link = oneLine(linkWords(entry.link), 80);
  return `- Reconcile ${entry.id} ${entry.state}: ${oneLine(entry.text, 100)}${link ? ` ${link}` : ""} (${reason})`;
}

const verify = "Check the outcome. Use `checklist` to mark verified items done or correct stale links and states. Ending work is not proof.";

export function closeReminder(list: Checklist, workstreamId: string, live: Liveness): string | undefined {
  const pending = list.items.filter(({ state, link }) => state !== "done" && link &&
    (link.workstreamId === workstreamId || live.belongs?.(link, workstreamId)) && !linkLive(link, live));
  if (!pending.length) return undefined;
  const lines = pending.slice(0, STALE_SHOWN).map((entry) => reconcile(entry, "order closed"));
  if (pending.length > lines.length) lines.push(`Also check items ${pending.slice(lines.length).map((entry) => entry.id).join(", ")}.`);
  return [verify, ...lines].join("\n");
}

export function digestOf(list: Checklist, nowMs: number, live: Liveness): string[] | undefined {
  if (list.items.length === 0) return undefined;
  const ended: { entry: TodoItem; reason: string }[] = [];
  const stale: typeof ended = [];
  const rest: string[] = [];
  for (const entry of list.items) {
    if (entry.state === "done") continue;
    const link = entry.link;
    if (!linkLive(link, live)) {
      if (link?.workstreamId && live.closed?.(link.workstreamId)) {
        ended.push({ entry, reason: "order closed" });
        continue;
      }
      if (link && live.ended?.(link)) {
        ended.push({ entry, reason: "linked work ended" });
        continue;
      }
      const days = ageDays(entry, nowMs);
      if (days !== undefined) {
        stale.push({ entry, reason: `unchanged ${days} d, nothing running` });
        continue;
      }
    }
    rest.push(itemLine(entry));
  }
  const flagged = [...ended, ...stale];
  const others = flagged.slice(1).map(({ entry }) => entry.id);
  const also = others.length ? ` Also check: ${others.join(", ")}.` : "";
  const lines = [`${doneCount(list)} of ${list.items.length} done; ${flagged.length ? verify + also : "keep it current with `checklist`"}`];
  for (const { entry, reason } of flagged.slice(0, STALE_SHOWN)) lines.push(reconcile(entry, reason));
  return [...lines, ...rest];
}

export const invalid = (why: string) => new ToolError("invalid", `Invalid checklist call: ${why}.`);

/** The contracts' checks on a `checklist` call. */
export function checkCall(call: LeadCall): ChecklistCall {
  const items = (call.items ?? []) as TodoEdit[];
  const replace = call.replace as boolean | undefined;
  if (!Array.isArray(items) || items.length > CHECKLIST_MAX) throw invalid(`items holds at most ${CHECKLIST_MAX}`);
  for (const edit of items) {
    const removing = edit.remove === true;
    if (edit.id === undefined && removing) throw invalid("remove needs the item's id");
    if (edit.id === undefined && edit.text === undefined) throw invalid("a new item needs text");
    if (edit.id !== undefined && removing && (edit.text !== undefined || edit.state !== undefined || edit.link !== undefined)) {
      throw invalid("remove takes only the id");
    }
    if (edit.text !== undefined && (edit.text.length < 1 || edit.text.length > 200 || /[\r\n]/.test(edit.text))) {
      throw invalid("an item's text is one line of 1 to 200 characters");
    }
  }
  if (replace === true) {
    if (items.some((e) => e.id !== undefined)) throw invalid("replace sets the whole list: leave ids out");
  } else if (items.length === 0) {
    throw invalid("give items to change, or replace to set the whole list");
  }
  return { items, ...(replace === undefined ? {} : { replace }) };
}
