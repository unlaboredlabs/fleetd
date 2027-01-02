// fleetd_status (the hub's executor/tools.ts with the hooks the slot board and the chat add to it): the team's
// machines and projects the key reads, its latest attention events, the event cursor, and each project's chat
// state. One transaction as the team; nothing is kept between calls.
//
// The hub scans its event log forward in pages from 1000 events back; here one query reads the attention events
// among the team's last 1000.
import { cap } from "fleetd/hub/api/refusals";
import type { FleetdStatusOutput, HubEvent, Machine, ProjectChatState, SlotState } from "fleetd/contracts";
import { allows, type Call, type Caller, isHuman, together, type Tx } from "../../area.ts";
import { cardsFor } from "../../chat/cards.ts";
import { chatStates, waitingCards } from "../../chat/messages.ts";
import { refKey } from "../../chat/owners.ts";
import { ports as chatPorts } from "../../chat/ports.ts";
import { LIMITS } from "./fresh.ts";
import { SOURCES as DEFAULT_SOURCES, type Sources } from "./sources.ts";

export const ATTENTION_TYPES = ["thread.failed", "thread.waiting", "thread.usage_limited", "usage.breaker", "change.needs_rebase", "change.ci_failed"];
/** How far back fleetd_status looks for attention events. */
const ATTENTION_LOOKBACK = 1000;

/** Events without a machine are the whole team's, and every key reads them. */
const canRead = (caller: Caller, event: HubEvent) => event.machineId === undefined || allows(caller, "read", event.machineId);

/** The team's newest event's number; 0 for none. Only what the asker sees: it says up to where they have read what they see. */
export async function head(tx: Tx): Promise<number> {
  const [row] = await tx<{ seq: string | null }[]>`select max(seq) as seq from events`;
  return Number(row?.seq ?? 0);
}

/** The latest attention events the caller may see, oldest first. Only what the asker sees: what needs somebody is said of the bots of whoever asks. */
async function attention(tx: Tx, caller: Caller, cursor: number): Promise<HubEvent[]> {
  const rows = await tx<{ seq: string; data: Omit<HubEvent, "seq"> }[]>`
    select seq, data from events where seq > ${Math.max(0, cursor - ATTENTION_LOOKBACK)} and seq <= ${cursor}
      and type = any (string_to_array(${ATTENTION_TYPES.join(",")}, ',')) order by seq`;
  const latest: HubEvent[] = [];
  for (const row of rows) {
    const e = { seq: Number(row.seq), ...row.data } as HubEvent;
    if (canRead(caller, e)) latest.push(e);
  }
  return latest.slice(-LIMITS.ATTENTION);
}

/** The slot board, its rows kept to the machines the caller reads. */
export function slotBoard(caller: Caller, board: SlotState): SlotState {
  return {
    ...board,
    perProject: board.perProject.filter((row) => allows(caller, "read", row.projectRef.machineId)),
    ...(board.perMachine ? { perMachine: board.perMachine.filter((row) => allows(caller, "read", row.machineId)) } : {}),
  };
}

/** Only what the asker sees: the chats in the list are of the bots of whoever asks. */
export async function fleetdStatus({ tx, caller, clock, service }: Call, sources: Sources): Promise<FleetdStatusOutput> {
  // Independent reads sent together, in this order on the transaction's connection: the cursor first, as before.
  const [cursor, machineRows, all, notify] = await together(
    head(tx),
    tx<{ data: Machine }[]>`select data from machines order by machine_id`,
    sources.projects(tx, { shown: true }),
    sources.notify(tx, clock),
  );
  // By itself: it counts every bot's agents, the hidden ones' too.
  const board = await sources.slots(tx, clock);
  const machines = machineRows.map((row) => row.data).filter((m) => allows(caller, "read", m.machineId));
  const readable = (p: { machineId: string; projectId: string }) => allows(caller, "read", p.machineId);
  // The apps also use the snapshot to restore archived bots. Agents read a shorter answer as text.
  const projects = all.filter(readable).sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)
    || a.machineId.localeCompare(b.machineId) || a.projectId.localeCompare(b.projectId));
  const shown = cap(projects, isHuman(caller) ? LIMITS.APP_PROJECTS : LIMITS.PROJECTS);
  if (shown.truncated && isHuman(caller)) {
    // An open card can bring back even an archived bot. Keep active chats with a read
    // mark in the list too, so an already connected app can show their next reply.
    const extra = await tx<{ machine_id: string; project_id: string }[]>`
      select machine_id, project_id from chat_messages where ${waitingCards(tx)}
      union select r.machine_id, r.project_id from chat_reads r
        where r.person_id = ${caller.person?.personId ?? null} and not exists (
          select 1 from project_settings s where s.machine_id = r.machine_id and s.project_id = r.project_id and s.archived_ms is not null)`;
    const keep = new Set(extra.map((r) => `${r.machine_id}/${r.project_id}`));
    for (const p of projects.slice(LIMITS.APP_PROJECTS)) if (keep.has(refKey(p))) shown.items.push(p);
  }
  const chatRefs = shown.items.map((p) => ({ machineId: p.machineId, projectId: p.projectId }));
  // When using the default leads seam (which reads leads+threads), chatStates derives leadWorking from its own
  // leads+threads query so attention + all chat states complete in ONE single round trip!
  const useIntegratedWorking = sources.leadsWorking === DEFAULT_SOURCES.leadsWorking && chatPorts(service).leads.workingMany !== undefined;
  let latest: HubEvent[];
  let chats: ProjectChatState[];
  if (useIntegratedWorking) {
    [latest, chats] = await together(attention(tx, caller, cursor), chatStates(tx, clock, chatRefs));
  } else {
    const [att, working] = await together(
      attention(tx, caller, cursor),
      sources.leadsWorking
        ? sources.leadsWorking(service, tx, chatRefs)
        : together(...chatRefs.map((r) => sources.leadWorking(service, tx, r))).then(
            (flags) => new Set(chatRefs.filter((_, i) => flags[i]).map((r) => `${r.machineId}/${r.projectId}`)),
          ),
    );
    latest = att;
    chats = await chatStates(tx, clock, chatRefs, working);
  }
  return {
    machines,
    projects: shown.items,
    attention: latest,
    cursor,
    ...(notify ? { notify } : {}),
    next: `Call events_wait with cursor ${cursor} to wait for changes, or project_get for one bot's outcome.`,
    ...(board ? { slots: slotBoard(caller, board) } : {}),
    chats: chats.map((s) => cardsFor(caller, s)),
    ...(shown.truncated ? { truncated: true } : {}),
  };
}
