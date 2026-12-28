// The workspace's copy of a bot's lead session on its machine, so the lead can carry on on fleetd's computers when the
// machine goes down: after each of the lead's turns, `leads.copy` pulls what is new of
// claude's transcript from the node (`session_copy`, fleetd's shared/session_copy.ts) and keeps it sealed in the
// team's objects. Only on a team that can use fleetd's computers, and only
// from a node that lists CAP_SESSION_COPY: a lead that could never move isn't copied.
//
// The node masks the transcript (the session's secrets, the values filled into its browsers, private keys and every
// well-known credential's shape) and answers whole lines only. The workspace sends back how many bytes it holds and
// their SHA-256; while the node's text still starts with them it answers only what is new, else (a scrub or a resume
// rewrote an earlier line) the whole text from 0, which the copy then holds instead.
// A lead on a model endpoint the team added has OpenCode's database for a transcript: bytes, whole again once changed.
// One on OpenAI, Antigravity or Grok keeps no transcript the node can answer, so none is asked for: it moves with the
// recent chat instead (./failover.ts).
//
// Layout: `lead_copies` holds one row a bot, for its newest lead session on its machine (its thread, the folder it ran
// in, how many bytes the copy holds and their hash, its pieces' generation and count, and how many bytes those full
// pieces hold). Its objects are `leads/copy/<thread>/<gen>/<i>`, the full pieces in order, each at least FILL bytes
// (or what one answer of an older copy held), then `leads/copy/<thread>/<gen>/t<bytes>`, the tail: what is past the
// full pieces, up to `bytes`, under FILL. Each pull adds its answer to the tail: once that is FILL, it is the next full
// piece and the tail is empty. So a lead's copy is as big as its transcript, in about one object a MiB, however many
// turns it took, and the workspace's storage counts it as that. Each object is sealed under the team's `seal` key.
// An object is written before the row names it, and what it replaces (the tail before, an older generation) goes in the
// transaction that names it: a pull cut off halfway leaves the copy before it readable, and the next pull carries on.
// A put the workspace's storage refuses (full) leaves the copy as it was, for the next turn's pull.
//
// Which messages the copy holds is recorded, never searched for in its text: each turn end's `leads.copy` carries the
// ids of the person's and agents' messages handed to the lead by then (`handedOn`, `sent`). A write handed in just as
// a turn ended can still be on its way into the session when that turn's pull reads it, but by the next turn's end
// the session has taken it. So the row's `holds` is the list the turn end before brought, and a move carries exactly
// the messages handed on that aren't in it (./failover.ts): one is at worst carried again, never lost.
import type { ChatMessage, ProjectRef } from "fleetd/contracts";
import { CAP_SESSION_COPY } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { failure, type Job, outsideJob, type Service, type Tx } from "../area.ts";
import { flush, objects } from "../artifacts/objects.ts";
import { stoppedAfter } from "../chat/activity.ts";
import { machineLink } from "../link/area.ts";
import { ExecutorError, executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { providerOfModel } from "../tasks/model_provider.ts";
import { chatRequestId } from "../tasks/queue/queue.ts";
import { open, seal } from "../vault/team_keys.ts";
import { threadModel } from "./fresh.ts";
import { leadGet, threadOf } from "./lead_wakes.ts";
import { ownWaiting } from "./own_turn.ts";
import { hasFallbackPlace } from "./place.ts";

export const COPY_JOB = "leads.copy";

/** The most answers one pull takes: a transcript far past any real one (each answer is up to 4 MiB) stops there. */
const PULLS = 1000;

/** How big the tail grows before it is a full piece: a copy is about one object a MiB of transcript. */
export const FILL = 1024 * 1024;

/** Where a lead session's copy is in the team's objects. */
export const copyPath = (threadId: string, ...rest: string[]): string[] => ["leads", "copy", threadId, ...rest];

/**
 * A bot's copy of its lead session: which session, the folder it ran in, how many bytes and their hash; its pieces'
 * generation, how many full pieces it has and how many bytes they hold (the tail holds the rest); the ids of the
 * messages handed to the lead by the last pull's turn end (`sent`), and of those the copy holds (`holds`).
 */
export type LeadCopy = { threadId: string; cwd: string; bytes: number; sha256: string; gen: number; parts: number; fullBytes: number; copiedMs: number; sent: string[]; holds: string[] };

type Row = { thread_id: string; cwd: string; bytes: string; sha256: string; gen: number; parts: number; full_bytes: string | null; copied_ms: string; sent: string[]; holds: string[] };

/** The bot's copy of its lead session; undefined when there is none. */
export async function copyGet(tx: Tx, r: ProjectRef): Promise<LeadCopy | undefined> {
  const [row] = await tx<Row[]>`select thread_id, cwd, bytes, sha256, gen, parts, full_bytes, copied_ms, sent, holds from lead_copies where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return (
    row && {
      threadId: row.thread_id,
      cwd: row.cwd,
      bytes: Number(row.bytes),
      sha256: row.sha256,
      gen: row.gen,
      parts: row.parts,
      // NULL: the release before wrote it, its pieces holding all of it.
      fullBytes: Number(row.full_bytes ?? row.bytes),
      copiedMs: Number(row.copied_ms),
      sent: row.sent,
      holds: row.holds,
    }
  );
}

/** How many ids a turn end records as handed on at most: the newest, far past what a move carries. */
export const SENT_MAX = 50;

/**
 * The person's and agents' messages handed on to bot `r`'s lead since it last answered, the newest `limit`, oldest
 * first. One still in the write queue is not among them, by itself or as its person's own turn, nor one held, or not
 * yet handed on.
 */
export async function handedOn(tx: Tx, r: ProjectRef, limit: number): Promise<ChatMessage[]> {
  const rows = await tx<{ data: ChatMessage }[]>`
    select data from chat_messages c
    where c.machine_id = ${r.machineId} and c.project_id = ${r.projectId} and c.held = 0
      and c.seq > coalesce((select max(seq) from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'lead'), 0)
      and c.data ->> 'author' in ('human', 'agent') and (c.data #>> '{lead,to}') is null and c.data ? 'delivery'
      and not ${stoppedAfter(tx)}
      and not exists (select 1 from queued_writes q where q.client_request_id = ${chatRequestId("")} || (c.data ->> 'messageId'))
      and not exists (select 1 from lead_unsent_messages u where u.bot_machine_id = ${r.machineId} and u.bot_project_id = ${r.projectId} and u.message_id = c.data ->> 'messageId')
    order by c.seq desc limit ${limit}`;
  const own = await ownWaiting(tx, r);
  return rows.map((row) => row.data).filter((m) => !own.has(m.messageId)).reverse();
}

/** Where the copy's tail is; undefined when its full pieces hold all of it. */
const tailPath = (copy: LeadCopy): string[] | undefined => (copy.bytes > copy.fullBytes ? copyPath(copy.threadId, String(copy.gen), `t${copy.bytes}`) : undefined);

/** One of the copy's objects, opened; undefined when it is missing or isn't the team's to open. */
async function opened(service: Service, team: string, path: string[]): Promise<Uint8Array | undefined> {
  const sealed = await objects(service, team).get(path);
  return sealed && (await service.db.transaction(team, (tx) => open({ tx, service }, sealed)));
}

/** The copy's text, piece by piece, opened, its tail last; throws when a piece is missing or isn't the team's to open. */
export async function* copyPieces(service: Service, team: string, copy: LeadCopy): AsyncIterable<Uint8Array> {
  for (let i = 0; i < copy.parts; i++) {
    const plain = await opened(service, team, copyPath(copy.threadId, String(copy.gen), String(i)));
    if (!plain) throw new Error(`the copy of lead session ${copy.threadId} is missing its piece ${i}`);
    yield plain;
  }
  const tail = tailPath(copy);
  if (!tail) return;
  const plain = await opened(service, team, tail);
  if (!plain) throw new Error(`the copy of lead session ${copy.threadId} is missing its tail`);
  yield plain;
}

/**
 * `leads.copy`: pulls what is new of lead session `threadId` from the own machine it runs on (`threadOf(lead)`) into
 * the workspace's copy. Nothing when the bot's lead is another session by now, runs on fleetd's computers, has no
 * fallback place to move to, or its machine is away or can't answer `session_copy`. One a bot at a time; safe to run
 * again, as each pull starts from what the copy holds. Nothing either for a model whose sessions have no copy.
 */
export const copyJob = outsideJob(
  async ({ team, service, clock }, job: Job) => {
    const { projectRef: r, threadId, sent = [] } = job.data as { projectRef: ProjectRef; threadId: string; sent?: string[] };
    const held = await service.db.transaction(team, async (tx) => {
      const lead = await leadGet(tx, r);
      const on = lead ? threadOf(lead).machineId : undefined;
      if (!lead || lead.threadId !== threadId || !on || on === RUNNER_ID || !(await hasFallbackPlace(tx, clock.now(), on))) return undefined;
      const link = await machineLink(tx, on);
      if (!link?.linked || !link.capabilities.includes(CAP_SESSION_COPY)) return undefined;
      if (providerOfModel((await threadModel(tx, service, r, lead)) ?? "") !== undefined) return undefined;
      return { on, copy: await copyGet(tx, r) };
    });
    if (!held) return;
    await pull(service, team, () => clock.now(), held.on, r, threadId, held.copy, sent);
  },
  { key: (job) => `${COPY_JOB}:${(job.data as { projectRef: ProjectRef }).projectRef.machineId}/${(job.data as { projectRef: ProjectRef }).projectRef.projectId}` },
);

/** Pulls session `threadId` from machine `on` into the copy `before` (the bot's, of any session) until the node has
 * no more; `sent`: the messages handed on by the turn end it follows. */
async function pull(service: Service, team: string, now: () => number, on: string, r: ProjectRef, threadId: string, before: LeadCopy | undefined, sent: string[]): Promise<void> {
  const store = objects(service, team);
  // The copy carried on: this session's, or none yet.
  let copy = before?.threadId === threadId ? before : undefined;
  // Taken by the session by now: those handed on by the turn end the copy's last pull followed (the file's head).
  const holds = copy?.sent ?? [];
  for (let n = 0; n < PULLS; n++) {
    let out;
    try {
      out = await executors(service).call(
        team,
        on,
        "read",
        { op: "session_copy", sessionId: threadId, ...(copy ? { offset: copy.bytes, sha256: copy.sha256 } : {}) },
        READ_TIMEOUT_MS,
      );
    } catch (error) {
      // Its machine went, or no longer has the session: the copy stays as it is, for the next turn's pull.
      const why = error instanceof ExecutorError && typeof error.cause === "string" ? error.cause : failure(error);
      console.warn(`leads: ${team}: the lead session of ${r.projectId} on ${on} wasn't copied: ${why}`);
      return;
    }
    if (out.kind !== "session_copy") return;
    const data = Buffer.from(out.dataB64, "base64");
    // From 0 again (the node's text no longer starts with the copy's): a new generation replaces it.
    const fresh = copy === undefined || out.offset !== copy.bytes;
    if (fresh && out.offset !== 0) throw new Error(`session_copy answered from ${out.offset}, neither the copy's end nor 0`);
    if (data.length === 0) return;
    const was: LeadCopy | undefined = fresh ? undefined : copy;
    const gen = was ? was.gen : (before?.threadId === threadId ? before.gen : 0) + 1;
    const parts = was ? was.parts : 0;
    const fullBytes = was ? was.fullBytes : 0;
    const bytes = out.offset + data.length;
    // The tail before, and this answer after it.
    const oldTail = was && tailPath(was);
    const tail = oldTail ? await opened(service, team, oldTail) : new Uint8Array(0);
    if (!tail) {
      // Its tail is gone: the next answer is the whole text from 0, in a new generation.
      console.warn(`leads: ${team}: the copy of lead session ${threadId} is missing its tail: copied again from the start`);
      copy = undefined;
      continue;
    }
    const merged = tail.length === 0 ? data : Buffer.concat([tail, data]);
    const full = merged.length >= FILL;
    const next: LeadCopy = { threadId, cwd: out.cwd, bytes, sha256: out.sha256, gen, parts: full ? parts + 1 : parts, fullBytes: full ? bytes : fullBytes, copiedMs: now(), sent, holds };
    const at = full ? copyPath(threadId, String(gen), String(parts)) : (tailPath(next) as string[]);
    try {
      const sealed = await service.db.transaction(team, (tx) => seal({ tx, service }, merged));
      await store.put(at, sealed);
    } catch (error) {
      // The workspace's storage is full, or the store failed: the copy stays as it is, for the next turn's pull.
      console.warn(`leads: ${team}: the lead session of ${r.projectId} on ${on} wasn't copied: ${failure(error)}`);
      return;
    }
    const gone = fresh ? (before === undefined ? undefined : before.threadId === threadId ? copyPath(threadId, String(before.gen)) : copyPath(before.threadId)) : undefined;
    await service.db.transaction(team, async (tx) => {
      await tx`insert into lead_copies (machine_id, project_id, thread_id, cwd, bytes, sha256, gen, parts, full_bytes, copied_ms, sent, holds)
        values (${r.machineId}, ${r.projectId}, ${threadId}, ${next.cwd}, ${next.bytes}, ${next.sha256}, ${next.gen}, ${next.parts}, ${next.fullBytes}, ${next.copiedMs}, ${sent}::jsonb, ${holds}::jsonb)
        on conflict (team_id, machine_id, project_id) do update set thread_id = excluded.thread_id, cwd = excluded.cwd, bytes = excluded.bytes,
          sha256 = excluded.sha256, gen = excluded.gen, parts = excluded.parts, full_bytes = excluded.full_bytes, copied_ms = excluded.copied_ms,
          sent = excluded.sent, holds = excluded.holds`;
      // The copy it replaces: an older generation of this session's, or another session's whole; or the tail before.
      // (Its path names its generation and its end, so `<gen>/` is never a prefix of another generation's.)
      if (gone) await objects(service, team, tx).dropUnder(gone);
      if (oldTail) await objects(service, team, tx).drop(oldTail);
    });
    // A whole copy's bytes now, rather than at the objects' next pass (a tail's go then).
    if (gone) await flush(service, team).catch((error: unknown) => console.warn(`leads: ${team}: an older copy of a lead session stays for the objects' job: ${failure(error)}`));
    before = next;
    copy = next;
    if (!out.more) return;
  }
  console.warn(`leads: ${team}: the lead session of ${r.projectId} on ${on} is past ${PULLS} pieces: its copy stops there`);
}
