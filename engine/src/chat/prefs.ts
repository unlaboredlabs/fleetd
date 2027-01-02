// A person's own chat list, the same on each of their devices (the hub's hub/chat_pins, hub/chat_sections and
// hub/sidebar_order): the chats they pinned, their named sections, their sidebar order, how far they read each chat and
// which they marked unread by hand. Changes commit with the event that only that person's devices see.
import type { ChatPinsGetOutput, ChatPinsSetInput, ChatPinsSetOutput, ChatReadsGetOutput, ChatReadsSetInput, ChatReadsSetOutput, ChatSection, ChatSectionsGetOutput, ChatSectionsSetInput, ChatSectionsSetOutput, ProjectRef, SidebarOrderGetOutput, SidebarOrderSetInput, SidebarOrderSetOutput } from "fleetd/contracts";
import { HIDDEN_SECTION, kept, named } from "fleetd/hub/chat_sections/rules";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { allows, append, type Call, type Caller, eventsFirst, together, type Tx } from "../area.ts";
import { refKey } from "./owners.ts";

/** The live person behind a human key; undefined for an agent's key or a removed person's. */
export async function me(tx: Tx, caller: Caller): Promise<string | undefined> {
  if (caller.kind !== "human" || !caller.person) return undefined;
  const [row] = await tx<{ removed: boolean }[]>`select removed_ms is not null as removed from people where person_id = ${caller.person.personId}`;
  return row && !row.removed ? caller.person.personId : undefined;
}

type RefsTable = "chat_pins" | "sidebar_orders";

async function putRefs(tx: Tx, table: RefsTable, person: string, refs: ProjectRef[]): Promise<void> {
  const text = JSON.stringify(refs.map((r) => ({ machineId: r.machineId, projectId: r.projectId })));
  if (table === "chat_pins") await tx`insert into chat_pins (person_id, refs) values (${person}, ${text}) on conflict (team_id, person_id) do update set refs = excluded.refs`;
  else await tx`insert into sidebar_orders (person_id, refs) values (${person}, ${text}) on conflict (team_id, person_id) do update set refs = excluded.refs`;
}

/** The event only the person's own devices see. */
async function told(call: Call, person: string, type: "chat.reads" | "chat.pins" | "chat.sections" | "sidebar.order", summary: string): Promise<void> {
  await append(call.tx, call.clock, { at: isoMs(call.clock.now()), type, summary, data: { personId: person } });
}

const nobody = (message: string, fix: string) => new ToolError("forbidden", message, fix);

async function myRefs(tx: Tx, caller: Caller, table: RefsTable): Promise<ProjectRef[] | undefined> {
  if (caller.kind !== "human" || !caller.person) return undefined;
  const pid = caller.person.personId;
  const [row] =
    table === "chat_pins"
      ? await tx<{ refs: string | null }[]>`
          select r.refs from people p left join chat_pins r on r.team_id = p.team_id and r.person_id = p.person_id
          where p.person_id = ${pid} and p.removed_ms is null`
      : await tx<{ refs: string | null }[]>`
          select r.refs from people p left join sidebar_orders r on r.team_id = p.team_id and r.person_id = p.person_id
          where p.person_id = ${pid} and p.removed_ms is null`;
  if (!row || row.refs === null) return undefined;
  try {
    return JSON.parse(row.refs) as ProjectRef[];
  } catch {
    return [];
  }
}

export async function pinsGet({ tx, caller }: Call): Promise<ChatPinsGetOutput> {
  const kept = await myRefs(tx, caller, "chat_pins");
  return { set: kept !== undefined, pins: kept ?? [] };
}

export async function pinsSet(call: Call, input: ChatPinsSetInput): Promise<ChatPinsSetOutput> {
  const person = await me(call.tx, call.caller);
  if (person === undefined) throw nobody("Only a person pins chats, from one of their own devices.", "Pair the app as yourself, then pin a chat in its list.");
  await putRefs(call.tx, "chat_pins", person, input.pins);
  await told(call, person, "chat.pins", "Pinned chats changed");
  return { pins: input.pins };
}

export async function sidebarGet({ tx, caller }: Call): Promise<SidebarOrderGetOutput> {
  // Nobody's: the sidebar keeps its own order.
  return { order: (await myRefs(tx, caller, "sidebar_orders")) ?? [] };
}

export async function sidebarSet(call: Call, input: SidebarOrderSetInput): Promise<SidebarOrderSetOutput> {
  const person = await me(call.tx, call.caller);
  if (person === undefined) throw nobody("Only a person keeps a sidebar order, from one of their own devices.", "Pair the app as yourself, then drag a bot in its sidebar.");
  await putRefs(call.tx, "sidebar_orders", person, input.order);
  await told(call, person, "sidebar.order", "Sidebar order changed");
  return { order: input.order };
}

/**
 * The chats `caller` has: every project still there on a machine the key reads.
 * Only what the asker sees: the chats somebody orders are their own.
 */
async function theirs(tx: Tx, caller: Caller): Promise<(r: ProjectRef) => boolean> {
  const there = new Set((await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from projects`).map((p) => refKey({ machineId: p.machine_id, projectId: p.project_id })));
  return (r) => allows(caller, "read", r.machineId) && there.has(refKey(r));
}

async function sectionsOf(tx: Tx, person: string): Promise<ChatSection[]> {
  const [row] = await tx<{ sections: string }[]>`select sections from chat_sections where person_id = ${person}`;
  if (!row) return [];
  try {
    const list = JSON.parse(row.sections) as ChatSection[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function hiddenChats(tx: Tx, person: string | undefined): Promise<Set<string>> {
  const sections = person ? await sectionsOf(tx, person) : [];
  return new Set(sections.flatMap((s) => s.id === HIDDEN_SECTION ? s.chats.map(refKey) : []));
}

export async function sectionsGet({ tx, caller }: Call): Promise<ChatSectionsGetOutput> {
  if (caller.kind !== "human" || !caller.person) return { sections: [] };
  const pid = caller.person.personId;
  // A deleted project, or one no longer theirs to see, is left out as it is read: nothing is written here.
  const [[row], has] = await together(
    tx<{ sections: string | null }[]>`
      select s.sections from people p left join chat_sections s on s.team_id = p.team_id and s.person_id = p.person_id
      where p.person_id = ${pid} and p.removed_ms is null`,
    theirs(tx, caller),
  );
  if (!row || row.sections === null) return { sections: [] };
  let list: ChatSection[];
  try {
    const parsed = JSON.parse(row.sections) as ChatSection[];
    list = Array.isArray(parsed) ? parsed : [];
  } catch {
    list = [];
  }
  return { sections: kept(list, has) };
}

export async function sectionsSet(call: Call, input: ChatSectionsSetInput): Promise<ChatSectionsSetOutput> {
  const { tx, caller } = call;
  const person = await me(tx, caller);
  if (person === undefined) throw nobody("Only a person keeps chat sections, from one of their own devices.", "Pair the app as yourself, then move a chat to a section in its list.");
  const sections = kept(named(input.sections), await theirs(tx, caller));
  const text = JSON.stringify(sections.map((s) => ({ id: s.id, name: s.name, chats: s.chats })));
  await tx`insert into chat_sections (person_id, sections) values (${person}, ${text}) on conflict (team_id, person_id) do update set sections = excluded.sections`;
  await told(call, person, "chat.sections", "Chat sections changed");
  return { sections };
}

type Mark = { m: string; p: string; seq: number; unread: number | null };

export const readsGet = (call: Call): Promise<ChatReadsGetOutput> => readMarks(call);

/** Only what the asker sees: read marks are of the chats their person has. */
async function readMarks({ tx, caller }: Call, sent?: Mark[]): Promise<ChatReadsGetOutput> {
  if (caller.kind !== "human" || !caller.person) return { reads: [] };
  const rows = await tx<{ machine_id: string; project_id: string; seq: string; unread: string }[]>`
    select r.machine_id, r.project_id, r.seq, r.unread from chat_reads r
    join people u using (team_id, person_id)
    join projects p using (team_id, machine_id, project_id)
    where u.person_id = ${caller.person.personId} and u.removed_ms is null
      and not exists (select 1 from project_erases e where e.machine_id = r.machine_id and e.project_id = r.project_id)
      ${sent ? tx`and (r.machine_id, r.project_id) in (select m, p from jsonb_to_recordset(${sent}::jsonb) as k(m text, p text))` : tx``}
    order by r.machine_id, r.project_id`;
  const reads = rows.filter((r) => allows(caller, "read", r.machine_id))
    .map((r) => ({ projectRef: { machineId: r.machine_id, projectId: r.project_id }, seq: Number(r.seq), ...(Number(r.unread) ? { unread: true } : {}) }));
  return { reads };
}

export async function readsSet(call: Call, input: ChatReadsSetInput): Promise<ChatReadsSetOutput> {
  const { tx, caller } = call;
  const person = await me(tx, caller);
  if (!person) throw nobody("Only a person marks chats read.", "Pair the app as yourself.");
  // A chat named more than once goes in as the hub would take them one after another.
  const folded = new Map<string, Mark>();
  for (const { projectRef: r, seq, unread } of input.reads) {
    if (!allows(caller, "read", r.machineId)) continue;
    const before = folded.get(refKey(r));
    const by = unread === undefined ? null : Number(unread);
    if (!before || seq > before.seq || (seq === before.seq && by !== null)) folded.set(refKey(r), { m: r.machineId, p: r.projectId, seq, unread: by });
  }
  const marks = [...folded.values()];
  if (!marks.length) return { reads: [] };
  // Human sends also advance this row, with the events counter already locked.
  await eventsFirst(tx);
  // Clamp against the newest stored seq, including hidden lines.
  // A retry that made no progress gets the current marks back without another event.
  const changed = await tx`
    insert into chat_reads (person_id, machine_id, project_id, seq, unread)
    select ${person}, p.machine_id, p.project_id, upto.seq,
      -- Not said: as it was, or read once the mark moves on.
      coalesce(r.unread, (select k.unread from chat_reads k where k.person_id = ${person} and k.machine_id = p.machine_id and k.project_id = p.project_id and k.seq >= upto.seq), 0)
    from jsonb_to_recordset(${marks}::jsonb) as r(m text, p text, seq bigint, unread bigint)
    join projects p on p.machine_id = r.m and p.project_id = r.p
    cross join lateral (select least(r.seq, coalesce((select seq from chat_messages where machine_id = p.machine_id and project_id = p.project_id order by seq desc limit 1), 0)) as seq) upto
    where not exists (select 1 from project_erases e where e.machine_id = p.machine_id and e.project_id = p.project_id)
    on conflict (team_id, person_id, machine_id, project_id) do update set seq = excluded.seq, unread = excluded.unread
      where excluded.seq > chat_reads.seq or (excluded.seq = chat_reads.seq and excluded.unread <> chat_reads.unread)
    returning 1`;
  if (changed.length) await told(call, person, "chat.reads", "Chats read");
  return readMarks(call, marks);
}
