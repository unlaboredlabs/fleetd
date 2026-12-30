// A person's inbox (the hub's hub/inbox): what waits for them in a bot's chat, and their answers, each held some seconds
// so Undo can take it back on any of their devices. Off unless they switched it on (`people.inbox_ms`). The rules and
// the list itself are the hub's (fleetd/hub/inbox/rules).
//
// The hub's timer is a job here (`chat.inbox_answer`), queued in the transaction that holds the answer: no closed app
// and no instance's end loses one. It marks the answer sent in the transaction that adds its message (or dismisses what
// it dismisses), under the row Undo takes too, so an answer goes out once or comes back, never both. The hub's
// `sending` is that transaction.
import type { BrowserSession, ChatJob, InboxAnswerInput, InboxAnswerOutput, InboxItem, InboxListInput, InboxListOutput, InboxSetInput, InboxSetOutput, InboxUndoInput, InboxUndoOutput, PersonId, PersonRef, ProjectRef } from "fleetd/contracts";
import { offersConnect } from "fleetd/hub/chat/rules";
import { type Answer, type AnswerState, answered, backOf, cardItem, checkAnswer, checkKind, failureItem, heldOf, KEEP_MS, type Kept, listed, notAPerson, questionItems, questionTarget, screenItem, sent, UNDO_MS } from "fleetd/hub/inbox/rules";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { allows, append, type Call, type Caller, eventsFirst, type Job, messageKind, projectExists, requireRole, type Run, together, type Tx, unknownProject } from "../area.ts";
import { admins, heldLines } from "../artifacts/memory_lines.ts";
import { onBot } from "../hidden.ts";
import { asksDismissed, chatSend } from "./flow.ts";
import { byId, dismissAsk, inboxes, openCardRows, openInbox, state, staying } from "./messages.ts";
import { ports } from "./ports.ts";
import { me } from "./prefs.ts";
import { approvalAnswer, get, signInDismiss } from "./requests.ts";

export const INBOX_JOB = "chat.inbox_answer";
messageKind(INBOX_JOB);

type Row = { item: string; person_id: string; request: string; state: AnswerState; until_ms: string; data: Stored };
/** What a held row keeps to send it as its person would have. */
type Stored = Answer & { caller: Caller };
type Due = { projectRef: ProjectRef; item: string; person: string; request: string };
/** What the list is read with: a call, or the job sending an answer. */
type At = Pick<Run, "tx" | "clock" | "service">;
const keptOf = (row: Row): Kept => ({ person: row.person_id, request: row.request, state: row.state, untilMs: Number(row.until_ms), answer: row.data });

/** The caller, who can reach the bot: to anyone else it doesn't exist. */
async function inBot({ tx, caller }: Call, r: ProjectRef): Promise<PersonId> {
  const [id, there] = await together(me(tx, caller), projectExists(tx, r));
  if (id === undefined) throw notAPerson();
  if (!allows(caller, "read", r.machineId) || !there) throw unknownProject(r);
  return id;
}

export async function inboxSet({ tx, clock, caller }: Call, { on }: InboxSetInput): Promise<InboxSetOutput> {
  const id = await me(tx, caller);
  if (id === undefined) throw notAPerson();
  await eventsFirst(tx);
  const [is] = await tx<{ on: boolean }[]>`select inbox_ms is not null as on from people where person_id = ${id}`;
  if (is?.on === on) return { on };
  if (on) {
    await openInbox(tx, id);
    const now = clock.now();
    await tx`update people set inbox_ms = coalesce(inbox_since_ms, ${now}), inbox_since_ms = coalesce(inbox_since_ms, ${now}) where person_id = ${id}`;
  } else await tx`update people set inbox_ms = null where person_id = ${id}`;
  await append(tx, clock, { at: isoMs(clock.now()), type: "inbox.changed", summary: "Inbox changed", data: { personId: id } });
  return { on };
}

export async function inboxList(call: Call, { projectRef: r }: InboxListInput): Promise<InboxListOutput> {
  return { items: await list(call, r, await inBot(call, r)) };
}

async function list(at: At, r: ProjectRef, person: PersonId): Promise<InboxItem[]> {
  const who = await inboxes(at.tx);
  if (!who.on.some((p) => p.personId === person)) return [];
  const [items, rows] = await together(waiting(at, r, person, who), at.tx<Row[]>`select item, person_id, request, state, until_ms, data from chat_inbox_answers where machine_id = ${r.machineId} and project_id = ${r.projectId} and state <> 'undone'`);
  return listed(items, new Map(rows.map((row) => [row.item, keptOf(row)])), person);
}

/** Holds the caller's answer. The same request again gives the same result; an item answered already, by whomever, is refused. */
export async function inboxAnswer(call: Call, input: InboxAnswerInput): Promise<InboxAnswerOutput> {
  const { tx, clock, caller, service } = call;
  const r = input.projectRef;
  const person = await inBot(call, r);
  requireRole(caller, "operate", r.machineId);
  checkAnswer(input);
  // From here the team's writers of events go one after the other: two devices answering at once too.
  await eventsFirst(tx);
  const [kept] = await tx<Row[]>`select item, person_id, request, state, until_ms, data from chat_inbox_answers
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and item = ${input.id} and person_id = ${person} and request = ${input.clientRequestId}`;
  if (kept) {
    if (kept.state === "undone") throw answered();
    return kept.state === "held" ? { held: heldOf(keptOf(kept), person) } : {};
  }
  const item = (await list(call, r, person)).find((i) => i.id === input.id);
  if (!item || item.held) throw answered();
  checkKind(item, input.dismiss);
  const files = ports(service).attachments;
  const ids = input.attachments ?? [];
  if (ids.length > 0) await files.check(tx, caller, ids, clock.now(), true);
  const [refs, [by]] = await together(
    ids.length > 0 ? files.refs(tx, ids) : Promise.resolve([]),
    tx<PersonRef[]>`select person_id as "personId", name from people where person_id = ${person}`,
  );
  const now = clock.now();
  const untilMs = now + UNDO_MS;
  const data: Stored = {
    ...(input.dismiss ? { dismiss: true } : { text: input.text ?? "", ...(refs.length ? { attachments: refs } : {}) }),
    ...(by ? { by } : {}),
    ...(input.tz === undefined ? {} : { tz: input.tz }),
    ...(input.client === undefined ? {} : { client: input.client }),
    caller,
  };
  await tx`delete from chat_inbox_answers where state in ('sent', 'dismissed', 'undone') and until_ms < ${now - KEEP_MS}`;
  await tx`insert into chat_inbox_answers (machine_id, project_id, item, person_id, request, state, until_ms, data)
    values (${r.machineId}, ${r.projectId}, ${input.id}, ${person}, ${input.clientRequestId}, 'held', ${untilMs}, ${data}::jsonb)`;
  await schedule(tx, { projectRef: r, item: input.id, person, request: input.clientRequestId }, untilMs);
  await changedIn(call, r);
  return { held: heldOf({ person, request: input.clientRequestId, state: "held", untilMs, answer: data }, person) };
}

/** A relative delay from Postgres now() would start before the wait for the team's event lock. */
const schedule = (tx: Tx, due: Due, untilMs: number) =>
  tx`insert into jobs (kind, data, due_at) values (${INBOX_JOB}, ${due}::jsonb, ${isoMs(untilMs)}::timestamptz)`;

/** Takes the caller's own answer back, and gives its words. */
export async function inboxUndo(call: Call, { projectRef: r, id, clientRequestId }: InboxUndoInput): Promise<InboxUndoOutput> {
  const { tx, caller } = call;
  const person = await inBot(call, r);
  requireRole(caller, "operate", r.machineId);
  await eventsFirst(tx);
  const mine = tx`machine_id = ${r.machineId} and project_id = ${r.projectId} and item = ${id} and person_id = ${person} and request = ${clientRequestId}`;
  const [row] = await tx<Pick<Row, "data" | "state">[]>`select data, state from chat_inbox_answers where ${mine} for update`;
  if (row?.state === "undone") return backOf(row.data);
  if (row?.state !== "held") throw sent();
  await tx`update chat_inbox_answers set state = 'undone' where ${mine}`;
  await changedIn(call, r);
  return backOf(row.data);
}

/** An answer's time for Undo is over: it goes out, in one transaction. Run again, it finds none held and does nothing. */
export const inboxJob = ({ service, team, clock }: Omit<Run, "tx">, job: Job): Promise<void> =>
  service.db.transaction(team, (tx) => deliver({ tx, team, clock, service }, job.data as Due));

async function deliver(run: Run, due: Due): Promise<void> {
  const { tx, clock } = run;
  const { projectRef: r, item, person, request } = due;
  await eventsFirst(tx);
  const mine = tx`machine_id = ${r.machineId} and project_id = ${r.projectId} and item = ${item} and person_id = ${person} and request = ${request}`;
  const [row] = await tx<Row[]>`select item, person_id, request, state, until_ms, data from chat_inbox_answers where ${mine} and state = 'held' for update`;
  if (!row) return;
  if (clock.now() < Number(row.until_ms)) {
    await schedule(tx, due, Number(row.until_ms));
    return;
  }
  const { caller, ...answer } = row.data;
  // Whoever left the workspace or the bot since says nothing in it any more.
  const there = await tx`select 1 from people where person_id = ${row.person_id} and removed_ms is null and ${onBot(tx, row.person_id, r)}`;
  if (there.length === 0) {
    await tx`delete from chat_inbox_answers where ${mine}`;
    return changedIn(run, r);
  }
  await tx`savepoint inbox_answer`;
  try {
    await apply({ ...run, caller }, r, row, answer);
    await tx`release savepoint inbox_answer`;
    // Once it went out, its words are kept no longer.
    await tx`update chat_inbox_answers set state = ${answer.dismiss ? "dismissed" : "sent"}, data = '{}'::jsonb where ${mine}`;
  } catch (error) {
    // Refused, it waits in the inbox again. Anything else is tried again, as the job's own failure.
    if (!(error instanceof ToolError)) throw error;
    await tx`rollback to savepoint inbox_answer`;
    console.warn(`inbox: ${item} not answered: ${error.code}`);
    await tx`update chat_inbox_answers set state = 'undone' where ${mine}`;
  }
  await changedIn({ tx, clock }, r);
}

async function apply(call: Call, r: ProjectRef, row: Row, answer: Answer): Promise<void> {
  const replyTo = questionTarget(row.item);
  if (!replyTo) return dismiss(call, r, row);
  const message = answer.dismiss ? await byId(call.tx, replyTo.messageId) : undefined;
  const part = message?.parts?.[replyTo.part];
  // A chat reply, even from an older server during the hold, answers a question but leaves Connect open.
  const [replied] = await call.tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and data ? 'replyTo' and data -> 'replyTo' = ${replyTo}::jsonb and data ->> 'author' = 'human' and data -> 'history' is null limit 1`;
  if (replied && !(part && offersConnect(part))) return;
  if (answer.dismiss) {
    const { tx, clock } = call;
    if (message) await asksDismissed(tx, clock, call.service, r, await dismissAsk(tx, clock, message, replyTo.part, true));
    return;
  }
  await chatSend(
    call,
    {
      projectRef: r,
      text: answer.text ?? "",
      clientRequestId: row.request,
      replyTo,
      ...(answer.attachments ? { attachments: answer.attachments.map((a) => a.attachmentId) } : {}),
      ...(answer.tz === undefined ? {} : { tz: answer.tz }),
      ...(answer.client === undefined ? {} : { client: answer.client }),
    },
    undefined,
    true,
  );
}

/** Dismisses the way each kind has. A failure has none: its row alone keeps it away. The areas that keep a kind import this one as they load. */
async function dismiss(call: Call, r: ProjectRef, row: Row): Promise<void> {
  const { tx, clock, caller } = call;
  const item = (await waiting(call, r, row.person_id, await inboxes(tx))).find((i) => i.id === row.item);
  if (!item || item.kind === "failure") return;
  if (item.sessionId !== undefined) return (await import("../browser/tools.ts")).dismissTakeover(call, item.sessionId, item.at);
  const message = await byId(tx, item.messageId ?? "");
  if (!message) return;
  if (message.item?.kind === "secret_request") await signInDismiss(call, { requestId: message.item.requestId });
  else if (message.item) await approvalAnswer(call, { requestId: message.item.requestId, decision: "deny" });
  else if (message.vaultImport) await (await import("../vault/import.ts")).dismissImport(tx, clock, caller, message.vaultImport.proposalId);
  else if (message.remembered) await (await import("../artifacts/memory.ts")).memoryHoldAnswer(call, { projectRef: r, messageId: message.messageId, keep: false });
}

/** Everything that waits for `person` in the bot, whatever was answered here. */
async function waiting({ tx, clock, service }: At, r: ProjectRef, person: PersonId, who: Awaited<ReturnType<typeof inboxes>>): Promise<InboxItem[]> {
  const mine = (id: string | null | undefined) => id == null || id === person || !who.people.has(id);
  const [asks, cards, held, screens, { waitEndedNotice: notice }, keepers] = await together(
    staying(tx, r, who, person),
    openCardRows(tx, r),
    heldLines(tx, r),
    tx<{ data: BrowserSession; w: string | null }[]>`select s.data, (select t.workstream_id from tasks t where 'T' || t.n = s.data ->> 'taskId') as w from browser_sessions s
      where s.machine_id = ${r.machineId} and s.project_id = ${r.projectId} and s.state = 'live' and s.data ->> 'control' = 'agent' and s.data ->> 'takeoverReason' is not null`,
    ports(service).leads.working(tx, r).then((working) => state(tx, clock, r, working)),
    admins(tx),
  );
  const admin = keepers.includes(person);
  const theirs = cards.flatMap(({ data: { importFor, ...m } }) => ((m.vaultImport ? importFor === person : mine(m.for?.personId)) ? [m] : []));
  const requests = await together(...theirs.map((m) => (m.item ? get(tx, m.item.requestId) : Promise.resolve(undefined))));
  const jobs = await jobsOf(tx, r, [...requests.map((q) => q?.workstreamId), ...screens.map((s) => s.w)]);
  return [
    ...asks.flatMap(questionItems),
    ...theirs.flatMap((m, i) => (m.item && requests[i]?.state !== "open" ? [] : (cardItem(m, requests[i]?.text, jobs.get(requests[i]?.workstreamId ?? "")) ?? []))),
    ...(admin ? held.flatMap((m) => cardItem(m) ?? []) : []),
    ...screens.map((s) => screenItem(s.data, jobs.get(s.w ?? ""))),
    ...(notice?.tone === "danger" && (notice.stop ? (notice.stop.person === undefined ? admin : notice.stop.person === person) : mine(await lastWriter(tx, r))) ? [failureItem(notice)] : []),
  ];
}

/** Who wrote last: a failed turn is theirs to send again. */
async function lastWriter(tx: Tx, r: ProjectRef): Promise<string | null | undefined> {
  const [human] = await tx<{ person: string | null }[]>`select data #>> '{person,personId}' as person from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and data ->> 'author' = 'human' and data -> 'history' is null order by seq desc limit 1`;
  return human?.person;
}

/** This bot's own orders of `ids`, by id: a card's job, when it is known for certain. */
async function jobsOf(tx: Tx, r: ProjectRef, ids: readonly (string | null | undefined)[]): Promise<Map<string, ChatJob>> {
  const ns = [...new Set(ids.filter((id) => id != null))].map((id) => id.slice(1));
  if (ns.length === 0) return new Map();
  const rows = await tx<{ n: string; title: string }[]>`select n, data ->> 'title' as title from workstreams
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and n = any(${tx.array(ns, "text")}::bigint[])`;
  return new Map(rows.map((row) => [`W${row.n}`, { title: row.title, workstreamId: `W${row.n}` } as ChatJob]));
}

/** Tells everyone on the bot who has the inbox on that something in it changed. */
async function changedIn({ tx, clock }: Pick<Run, "tx" | "clock">, r: ProjectRef): Promise<void> {
  const people = await tx<{ person_id: string }[]>`select person_id from people where inbox_ms is not null and removed_ms is null and ${onBot(tx, tx`people.person_id`, r)}`;
  for (const { person_id: personId } of people) await append(tx, clock, { at: isoMs(clock.now()), type: "inbox.changed", ...r, summary: "Inbox changed", data: { personId, projectRef: r } });
}
