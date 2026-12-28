// The factory bridge between projects (the hub's project_lead/bridge.ts): a project's lead texts another project's lead
// (`project_message`) and reads the factory in one call (`factory_status`). Each message is an ask `N<n>`. The other
// lead may answer it with the same call (`reply: "N<n>"`), which wakes the first; both chats show each text as a quiet
// line. A pair that trades PAIR_RUNAWAY texts in a row with nothing else happening in either bot (no person's
// message, no order, no agent) is held, and both chats say so as the last of them lands. An order opened for an ask, or one it
// is folded into, is linked to it in the order's own transaction, and the asking lead hears what becomes of the order
// in the transaction that changes it (asks.ts `askerNews`). The hub follows the event log in a loop for that; nothing
// here does.
//
// Everything is the team's: a project named by its title is found among this team's projects only, so another
// team's project of the same title is never reached.
import type { LeadText, ProjectRef, TodoItem } from "fleetd/contracts";
import { RETRY_MS } from "fleetd/hub/project_lead/asks";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { type Caller, projectExists, type Service, type Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { lastHumanMs } from "../chat/messages.ts";
import { outsideReply, outsideTarget } from "../plugs.ts";
import { lastTaskAt } from "../tasks/tasks.ts";
import { askByHandle, asksFrom, clip } from "./asks.ts";
import { visibleChecklist } from "./checklist.ts";
import { SOURCES, type Shown, type Sources } from "./sources.ts";
import { lastOrderAt, workstreamsList } from "./workstreams.ts";

/** Asks per project `factory_status` lists, newest first. */
const ASKS_SHOWN = 5;

/**
 * The texts in a row two bots' leads trade, both ways together, with no person's message, no order and no agent in
 * either bot since the first of them, before fleetd holds the pair (the hub's PAIR_RUNAWAY): a loop, not work.
 */
export const PAIR_RUNAWAY = 20;
export type ProjectMessageCall = { project: string; text: string; reply?: string };
export type ProjectMessageResult = { handle: string; projectRef: ProjectRef; title: string; leadWaiting?: string; next?: string };
export type FactoryStatusCall = { project?: string };
export type FactoryOrder = { workstreamId: string; title: string; headline?: string; asked?: string };
export type FactoryAsk = { handle: string; text: string; at: string; orders: string[] };
export type FactoryProject = {
  projectRef: ProjectRef;
  title: string;
  state: string;
  blockedReason?: string;
  warning?: string;
  agentsRunning: number;
  openOrders: FactoryOrder[];
  checklist: TodoItem[];
  lastMerged?: unknown;
  merged7d?: number;
  asks: FactoryAsk[];
};
export type FactoryStatusResult = { projects: FactoryProject[]; next?: string };

const refOf = (p: { machineId: string; projectId: string }): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });
const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** Every project's lead works with other projects, except an archived one's or one the team doesn't have. */
export async function mayUse(tx: Tx, r: ProjectRef, sources: Sources = SOURCES): Promise<void> {
  if ((await projectExists(tx, r)) && !(await sources.archived(tx, r))) return;
  throw new ToolError("forbidden", "This bot is archived, or the workspace doesn't have it: its lead works with no other bot.", "Bring it back from the app first.");
}

/** The project `name` names, by project id or title, other than the caller's own. */
async function target(tx: Tx, from: ProjectRef, name: string, sources: Sources): Promise<Shown> {
  const all = await sources.projectsShown(tx);
  const byId = all.filter((p) => p.projectId === name);
  const found = byId.length > 0 ? byId : all.filter((p) => p.title.trim().toLowerCase() === name.trim().toLowerCase());
  if (found.length === 0) {
    const refusal = await outsideTarget(tx, name);
    if (refusal) throw new ToolError("invalid", refusal.message, refusal.fix);
    throw new ToolError("not_found", `No bot ${name} in this workspace.`, "Call factory_status to see the bots, and name one by its title.");
  }
  if (found.length > 1) throw new ToolError("invalid", `${found.length} bots are called ${name}.`, "Name it by its bot id, from factory_status.");
  const p = found[0] as Shown;
  if (same(from, refOf(p))) throw new ToolError("invalid", "That is this lead's own bot.", "project_message writes to another bot's lead; say it in your own reply.");
  return p;
}

/** The status area reads rows for a key: the asker reads them on every machine; `target` and the filter after it narrow that as the hub does. */
const READER: Caller = { keyId: "", name: "", prefix: "", grants: [{ role: "read", machines: "*" }], createdAt: "" };

const title = async (tx: Tx, r: ProjectRef, sources: Sources) => (await sources.projectTitle(tx, r)) ?? r.projectId;

/** The text `reply` answers: one `to`'s lead sent this lead's project on this team. Its handle. */
async function answering(tx: Tx, from: ProjectRef, to: Shown, reply: string, sources: Sources): Promise<string> {
  const fix = "reply takes the handle at the end of the text it answers; without reply, the message starts a new exchange.";
  const a = await askByHandle(tx, reply);
  if (!a || !same(a.to, from)) {
    throw new ToolError("not_found", `${reply} is not a text this bot's lead got from another bot here.`, fix);
  }
  if (!same(a.from, refOf(to))) {
    const sender = await title(tx, a.from, sources);
    throw new ToolError("invalid", `${reply} came from ${sender}, not ${to.title}.`, `Answer it with project "${sender}".`);
  }
  return a.handle;
}

/** Whether bot `r` had a person's chat message, an order or an agent made at or after `sinceMs`: each its newest. */
async function movedSince(tx: Tx, r: ProjectRef, sinceMs: number): Promise<boolean> {
  const since = isoMs(sinceMs);
  const [human, order, agent] = await Promise.all([lastHumanMs(tx, r), lastOrderAt(tx, r), lastTaskAt(tx, r)]);
  return (human !== undefined && human >= sinceMs) || (order !== undefined && order >= since) || (agent !== undefined && agent >= since);
}

/**
 * Whether the pair is held (the hub's `runaway`): its last PAIR_RUNAWAY texts, both ways, with no person's message,
 * order or agent in either bot since the oldest of them.
 */
export async function runaway(tx: Tx, a: ProjectRef, b: ProjectRef): Promise<boolean> {
  const last = await tx<{ at_ms: string }[]>`
    select at_ms from project_asks
      where (from_machine_id = ${a.machineId} and from_project_id = ${a.projectId} and to_machine_id = ${b.machineId} and to_project_id = ${b.projectId})
        or (from_machine_id = ${b.machineId} and from_project_id = ${b.projectId} and to_machine_id = ${a.machineId} and to_project_id = ${a.projectId})
    order by n desc limit ${PAIR_RUNAWAY}`;
  if (last.length < PAIR_RUNAWAY) return false;
  const oldest = Number(last[last.length - 1]?.at_ms);
  return !(await movedSince(tx, a, oldest)) && !(await movedSince(tx, b, oldest));
}

/** The refusal of a held pair's next text, as the hub words it. */
export const heldError = (name: string) =>
  new ToolError(
    "invalid",
    `This bot's lead and ${name}'s have traded ${PAIR_RUNAWAY} texts in a row with nothing else happening, so fleetd holds this pair.`,
    "It resumes once a person writes in either chat, or either bot opens an order or starts an agent. Put what needs the person in your own chat and end your turn.",
  );

/** The line both chats get as the text that holds the pair lands, once per text (`pair-held:N<n>`). */
export const heldLine = (from: string, to: string) =>
  `${from}'s and ${to}'s leads traded ${PAIR_RUNAWAY} texts in a row with no message from you, no order and no agent in between, so fleetd holds their texts. They resume once you write in either chat, or either bot opens an order or starts an agent.`;

/**
 * The text a lead's call repeats, if it is a retry (the hub's `retried`): the newest text between the two bots either
 * way, from this lead, within RETRY_MS, with the same words and answering the same text (`reply`'s n, or none).
 */
export async function retried(tx: Tx, from: ProjectRef, to: ProjectRef, text: string, reply: number | null, now: number): Promise<string | undefined> {
  const [last] = await tx<{ n: string; from_machine_id: string; from_project_id: string; text: string; at_ms: string; reply: string | null }[]>`
    select n, from_machine_id, from_project_id, text, at_ms, reply from project_asks
      where (from_machine_id = ${from.machineId} and from_project_id = ${from.projectId} and to_machine_id = ${to.machineId} and to_project_id = ${to.projectId})
        or (from_machine_id = ${to.machineId} and from_project_id = ${to.projectId} and to_machine_id = ${from.machineId} and to_project_id = ${from.projectId})
    order by n desc limit 1`;
  if (!last || !same({ machineId: last.from_machine_id, projectId: last.from_project_id }, from)) return undefined;
  const answers = last.reply === null ? null : Number(last.reply);
  return last.text === text && Number(last.at_ms) >= now - RETRY_MS && answers === reply ? last.n : undefined;
}

/**
 * `project_message`: the ask, kept once (the same words to the same project within RETRY_MS, while nothing went
 * between the two bots since, are the first ask), and posted in the project's chat as its asker, in this transaction:
 * the text in plain, its handle beside it, with a copy in the sender's own chat.
 */
export async function projectMessage(tx: Tx, service: Service, from: ProjectRef, call: ProjectMessageCall, sources: Sources = SOURCES): Promise<ProjectMessageResult> {
  const clock = service.clock;
  if (call.reply !== undefined && outsideReply.filled()) {
    const asked = await askByHandle(tx, call.reply);
    if (asked && same(asked.to, from)) {
      const replied = await outsideReply(tx, service, from, asked, call.text, {
        title: () => title(tx, from, sources),
        noteSent: async (by, requestId, lead) => {
          await sources.noteSent({ tx, clock, service }, from, by, call.text, requestId, lead);
        },
      });
      if (replied) return replied;
    }
  }
  const to = await target(tx, from, call.project, sources);
  const toRef = refOf(to);
  const replied = call.reply !== undefined ? await answering(tx, from, to, call.reply, sources) : undefined;
  const now = clock.now();
  const answers = replied === undefined ? null : Number(replied.slice(1));
  // A retry is the first text: its message isn't posted again.
  const first = await retried(tx, from, toRef, call.text, answers, now);
  if (first === undefined && (await runaway(tx, from, toRef))) throw heldError(to.title);
  const n =
    first ??
    (
      await tx<{ n: string }[]>`
      insert into project_asks (from_machine_id, from_project_id, to_machine_id, to_project_id, text, at_ms, reply)
      values (${from.machineId}, ${from.projectId}, ${toRef.machineId}, ${toRef.projectId}, ${call.text}, ${now}, ${answers}) returning n`
    )[0]?.n;
  const handle = `N${n}`;
  const run = { tx, clock, service };
  const by = await title(tx, from, sources);
  // One lead's text to another: the other lead reads its handle and how to answer it; the person reads the words in
  // both chats, as quiet lines, and the sender's copy goes to no lead.
  const lead: LeadText = { handle, ...(replied !== undefined ? { reply: replied } : {}) };
  const sent = await sources.sendAsAgent(run, toRef, by, call.text, `ask:${handle}`, lead);
  await sources.noteSent(run, from, by, call.text, `sent:${handle}`, { ...lead, to: to.title });
  // The text that holds the pair: both chats say so, in plain words, once.
  const holds = first === undefined && (await runaway(tx, from, toRef));
  if (holds) {
    const text = heldLine(by, to.title);
    for (const r of [from, toRef]) {
      await recordActivity(tx, clock, r, { kind: "automation", tone: "warning", label: "Bot messages held", detail: text, text, source: `pair-held:${handle}` });
    }
  }
  const waiting = typeof sent.leadWaiting === "string" ? sent.leadWaiting : undefined;
  return {
    handle,
    projectRef: toRef,
    title: to.title,
    ...(waiting !== undefined ? { leadWaiting: waiting } : {}),
    next: `Sent to ${to.title}'s lead, and shown in both chats. It reads it as input, never as the person's word. Its reply, if the work needs one, wakes you with its own handle; an order it opens for ${handle} wakes you as it opens, closes, merges or fails. End your turn instead of waiting.${holds ? ` That was ${PAIR_RUNAWAY} texts in a row with nothing else happening, so fleetd now holds this pair until a person writes in either chat, or either bot opens an order or starts an agent.` : ""}`,
  };
}

/** `factory_status`: every other project of the team (or the one it names), with its open orders, checklist and asks. */
export async function factoryStatus(tx: Tx, service: Service, from: ProjectRef, call: FactoryStatusCall, sources: Sources = SOURCES): Promise<FactoryStatusResult> {
  const only = call.project !== undefined ? refOf(await target(tx, from, call.project, sources)) : undefined;
  const rows = await sources.statusRows(service, tx, READER, service.clock);
  const asks = await asksFrom(tx, from);
  const projects: FactoryProject[] = [];
  for (const row of rows) {
    const r = row.projectRef;
    if (same(from, r) || (only && !same(only, r))) continue;
    const orders = await workstreamsList(tx, { projectRef: r, state: "open", limit: 20 });
    const checklist = (await visibleChecklist(tx, r, service.clock.now())).items;
    const toIt = asks.filter((a) => same(a.to, r));
    const askedFor = (w: string) => toIt.find((a) => a.orders.includes(w))?.handle;
    projects.push({
      projectRef: r,
      title: row.title,
      state: row.state,
      ...(row.blockedReason !== undefined ? { blockedReason: row.blockedReason } : {}),
      ...(row.warning !== undefined ? { warning: row.warning } : {}),
      agentsRunning: row.agentsRunning,
      openOrders: orders.map((w) => {
        const asked = askedFor(w.workstreamId);
        return { workstreamId: w.workstreamId, title: w.title, ...(w.headline ? { headline: w.headline } : {}), ...(asked !== undefined ? { asked } : {}) };
      }),
      checklist: checklist.filter((i) => i.state !== "done"),
      ...(row.lastMerged !== undefined ? { lastMerged: row.lastMerged } : {}),
      ...(row.merged7d !== undefined ? { merged7d: row.merged7d } : {}),
      asks: toIt.slice(0, ASKS_SHOWN).map((a) => ({ handle: a.handle, text: clip(a.text.split(/\r?\n/)[0] ?? "", 120), at: new Date(a.atMs).toISOString(), orders: a.orders })),
    });
  }
  const next =
    projects.length === 0
      ? "No other bot in this workspace yet."
      : only
        ? "Write to its lead with project_message; what it needs the person for is in its own chat."
        : "factory_status with project reads one. Write to a bot's lead with project_message.";
  return { projects, next };
}

