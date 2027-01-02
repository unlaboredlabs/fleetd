// The slot board: how many agents run at once, and who waits. Its rules are the hub's own (hub/slots/board,
// imported); what is here is where the board lives.
//
// The hub keeps one Board in memory for as long as it runs, changes it under its in-process lock and saves each
// change after. Here the board is rows, and a change is one transaction: it takes the team's board (a counter row,
// locked until commit), loads the Board from the rows, lets the hub's rules decide and writes what they changed.
// Two instances changing one team's board do it one after the other, each on what the other committed.
//
// Of what the hub's Board keeps in memory only, a machine's disk room is kept: the room its last heartbeat left
// (`slot_machine_caps.disk_room`, ./sizing.ts) and the local starts of the last ten minutes that count against it (a
// claim's `granted_ms`: a Board loaded from the rows has none of its own, so the room it is given is what those
// starts leave). When a project's held slots last changed (`moved`, a line for its lead) is a row a project
// (`slot_moves`), written by the change that took or freed one of its slots. A machine's last word on its hosted
// sandboxes is kept too (`slot_machine_caps.sandboxes`, `places` and `places_ms`): the providers its node makes boxes
// in and where each of its live sessions runs, which the hub's Board keeps from the heartbeat, what its node found wrong
// with a provider (`trouble`, counted while `places_ms` is fresh). The team's hosted
// limits, and whether and when its agents go to fleetd's computers, are the `hostedRoom` plug's (src/plugs.ts).
// Each claim keeps its agent's computer size (`slot_claims.size`).
import type { ProjectRef, SlotState, Task, ThreadRef } from "fleetd/contracts";
import { isProvider, ORDER, RUNNER_ID } from "fleetd/shared/sandbox";
import { Board, type Claim, LOCAL, type Machine, type MaxSource, type Op, parseClaimState, parsePriority, SETTLE_MS, slotState as shown } from "fleetd/hub/slots/board";
import type { Auto } from "fleetd/hub/slots/sizing";
import type { Clock } from "fleetd/shared/clock";
import type { SandboxTrouble } from "fleetd/shared/node_link";
import { afterCommit, type Db, next, together, type Tx } from "../area.ts";
import { forEveryBot, type Hidden, hiddenHere, NOTHING } from "../hidden.ts";
import { noneOfOurs } from "../leads/runs_on.ts";
import { cantRunAgents } from "../machines/own_runners.ts";
import { type AgentsOn, hostedRoom, pickOf, spills } from "../plugs/tasks.ts";
import { botKey } from "../viewer.ts";
import type { Machines } from "./tasks.ts";

type ClaimRow = {
  holder: string;
  machine_id: string;
  project_id: string;
  /** Of a bot with no computer of its own: the computer its agent's thread is on, and the one the bot's lead runs on. */
  thread_on?: string | null;
  lead_on?: string | null;
  priority: string;
  thread_id: string | null;
  state: string;
  order_n: string;
  granted_ms: string | null;
  place: string | null;
  hostable: string;
  size: string | null;
  provider: string | null;
};
type MachineRow = {
  machine_id: string;
  name: string;
  auto: string;
  why: string;
  max_agents: string | null;
  disk_room: string | null;
  sandboxes: string[] | null;
  places: Record<string, string> | null;
  places_ms: string | null;
  trouble: SandboxTrouble[] | null;
};

/** New agents started on each machine in the last SETTLE_MS: their worktrees are not in its free disk yet. */
export type Settling = ReadonlyMap<string, number>;

/** What a machine's disk takes after the starts still settling on it. */
const left = (room: number, settling: Settling, machineId: string) => Math.max(room - (settling.get(machineId) ?? 0), 0);

/** A computer's exact size (fleetd's sandbox `Size`). */
type Size = NonNullable<Claim["size"]>;

const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;

/** A kept size, `{"cpu","memGb"}`; undefined for none or one that doesn't read as one (the hub's `parseSize`). */
export function parseSize(json: string | null | undefined): Size | undefined {
  if (!json) return undefined;
  try {
    const v = JSON.parse(json) as Partial<Size>;
    return whole(v.cpu) && whole(v.memGb) ? { cpu: v.cpu, memGb: v.memGb } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A lead always gets its box, and never counts against what the team runs at once: the hosted machine's places
 * are its agents' alone on the board. The heartbeat itself still names every box, leads' too.
 */
const agentsOnly = (places: Record<string, string>, leads: ReadonlySet<string>): Record<string, string> =>
  Object.fromEntries(Object.entries(places).filter(([thread]) => !leads.has(thread)));

/** The board's name for fleetd's computers. */
export const HOSTED = ORDER[0]!;
/** The team's pick of where its agents run, in the board's own words (the hub's `setHosted`). */
const PICKED: Record<AgentsOn, string> = { own_only: "ours_only", own_first: "ours_first", hosted_only: HOSTED };

const localCheckout = (spill: boolean, place: string | null | undefined) => !spill || !place || !isProvider(place);

/** The machine whose place the task's agent takes when it runs on `on`: its bot's, also for one that spilled onto fleetd's
 * computers. A bot whose own computer was removed has none, and its agents count where they run. */
export const countsOn = (task: Pick<Task, "projectRef">, on: string): string =>
  task.projectRef.machineId === RUNNER_ID ? on : task.projectRef.machineId;

type Continuation = Pick<Claim, "holder" | "projectRef" | "priority"> & { thread: ThreadRef; hostable: boolean };

/** Why the board is read and changed for every bot, whoever asks: what it says to one who doesn't see them all is counts. */
const EVERY_BOTS = "the slots of a computer and of the workspace are shared by all its bots";

/** `own`: the task being placed. The slot already taken for it (`homeSlot`) is its own try's, never one before it. */
async function load(tx: Tx, nowMs: number, resume?: Continuation, own?: string): Promise<{ board: Board; bots: ProjectRef[]; spill: boolean; settling: Settling; whys: Map<string, string>; pick: AgentsOn }> {
  // Independent reads sent together, pipelined on the transaction's connection: one round trip, not eight.
  const [[cap], shares, machines, claims, sessionsOnly, { limits, pick, spill, unable: cant }, homeOnly, leadThreads] = await together(
    tx<{ value: string }[]>`select value from slot_settings where key = 'cap'`,
    tx<{ machine_id: string; project_id: string; share: string }[]>`select machine_id, project_id, share from slot_shares order by machine_id, project_id`,
    tx<MachineRow[]>`select machine_id, name, auto, why, max_agents, disk_room, sandboxes, places, places_ms, trouble from slot_machine_caps order by machine_id`,
    // `countsOn`: where its agent's thread is, or, before it has one, where the bot's lead is (`runMachine` below).
    tx<ClaimRow[]>`select holder, machine_id, project_id, priority, thread_id, state, order_n, granted_ms, place, hostable, size, provider,
      case when away.is then (select t.data #>> '{threadRef,machineId}' from tasks t where c.holder = 'T' || t.n and (t.thread_id = c.thread_id or (c.thread_id is null and t.state = 'running'))) end as thread_on,
      case when away.is then (select l.thread_machine from leads l where l.machine_id = c.machine_id and l.project_id = c.project_id) end as lead_on
      from slot_claims c cross join lateral (select c.machine_id = ${RUNNER_ID} and exists (select 1 from project_checkouts k
        where k.bot_machine_id = c.machine_id and k.bot_project_id = c.project_id and k.run_machine_id <> ${RUNNER_ID}) as is) away
      order by order_n`,
    // The hosted runner takes no roles or max of its own (src/machines/roles.ts, ./cap.ts): one set before is not read.
    tx<{ machine_id: string }[]>`select machine_id from machine_roles where agents = 0 and machine_id <> ${RUNNER_ID}`,
    hostedRoom(tx, nowMs),
    tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from project_settings where own_machines_only order by machine_id, project_id`,
    tx<{ thread_id: string }[]>`select thread_id from leads where coalesce(thread_machine, machine_id) = ${RUNNER_ID} and thread_id is not null`,
  );
  const follows = noneOfOurs(pick, limits);
  const runMachine = (c: ClaimRow) => c.thread_on ?? (follows ? c.lead_on : undefined) ?? undefined;
  if (spill && resume && (resume.thread.machineId !== RUNNER_ID || (resume.hostable && limits.some((limit) => limit.provider === HOSTED && limit.max > 0)))) {
    const prior = claims.find((claim) => claim.holder === resume.holder);
    const place = resume.thread.machineId === RUNNER_ID ? HOSTED : null;
    if (!prior) {
      claims.push({
        holder: resume.holder, machine_id: resume.projectRef.machineId, project_id: resume.projectRef.projectId,
        priority: resume.priority, thread_id: resume.thread.threadId, state: "idle", order_n: "0", granted_ms: null, place, hostable: "0", size: null, provider: null,
        thread_on: resume.projectRef.machineId === RUNNER_ID ? resume.thread.machineId : null,
      });
    } else if (prior.state !== "held") {
      prior.thread_id ??= resume.thread.threadId;
      prior.place ??= place;
    }
  }
  if (spill) spillable(machines, claims);
  unable(machines, cant);
  const whys = new Map(machines.map((m) => [m.machine_id, m.why]));
  const leads = new Set(leadThreads.map((l) => l.thread_id));
  const placed = (r: MachineRow) => (r.machine_id === RUNNER_ID && r.places ? agentsOnly(r.places, leads) : r.places);
  const settling = new Map<string, number>();
  for (const c of claims) {
    if (c.holder === own && c.thread_id === null) continue;
    const m = runMachine(c) ?? c.machine_id;
    if (c.granted_ms !== null && localCheckout(spill, c.place) && nowMs - Number(c.granted_ms) < SETTLE_MS) settling.set(m, (settling.get(m) ?? 0) + 1);
  }
  const board = new Board(
    cap ? Number(cap.value) : undefined,
    shares.map((r): [ProjectRef, number] => [{ machineId: r.machine_id, projectId: r.project_id }, Number(r.share)]),
    machines.map(
      (r): Machine => {
        const places = placed(r);
        return {
        machineId: r.machine_id,
        name: r.name,
        auto: { cap: Number(r.auto), why: r.why },
        ...(r.max_agents !== null && r.machine_id !== RUNNER_ID ? { maxAgents: Number(r.max_agents) } : {}),
        ...(r.disk_room !== null ? { diskRoom: left(Number(r.disk_room), settling, r.machine_id) } : {}),
        ...(r.sandboxes?.length ? { sandboxes: r.sandboxes } : {}),
        ...(places && Object.keys(places).length ? { places } : {}),
        ...(r.places_ms !== null ? { placesAt: Number(r.places_ms) } : {}),
        ...(r.trouble?.length ? { trouble: r.trouble } : {}),
        };
      },
    ),
    claims.map(
      (r): Claim => {
        const size = parseSize(r.size);
        const on = runMachine(r);
        return {
        holder: r.holder,
        projectRef: { machineId: r.machine_id, projectId: r.project_id },
        ...(on ? { runMachine: on } : {}),
        priority: parsePriority(r.priority),
        ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
        state: parseClaimState(r.state),
        order: Number(r.order_n),
        ...(r.place !== null ? { place: r.place } : {}),
        ...(Number(r.hostable) ? { hostable: true } : {}),
        ...(size ? { size } : {}),
        ...(r.provider ? { provider: r.provider } : {}),
        };
      },
    ),
  );
  if (spill) board.setRemoteCheckouts(true);
  for (const row of sessionsOnly) board.setRunsAgents(row.machine_id, false);
  board.setHosted(limits, PICKED[pick]);
  for (const row of homeOnly) board.setOwnMachinesOnly({ machineId: row.machine_id, projectId: row.project_id }, true);
  const bots = [...shares, ...claims].map((r) => ({ machineId: r.machine_id, projectId: r.project_id }));
  return { board, bots, spill, settling, whys, pick };
}

export async function needsHosted(tx: Tx, nowMs: number, task: Task, machines: Machines): Promise<boolean | undefined> {
  if (task.placement === "own") return false;
  const machine = (await machines.runsOn?.(tx, task)) ?? task.projectRef.machineId;
  if (machine === RUNNER_ID) return true;
  if (task.projectRef.machineId === RUNNER_ID) return false; // where its bot's lead runs (`worksIn`)
  const { board, spill, pick } = await forEveryBot(tx, EVERY_BOTS, () => load(tx, nowMs));
  if (!spill || pick === "own_only" || board.ownMachinesOnly(task.projectRef)) return false;
  const hostable = await machines.hostable?.(tx, task, machine);
  if (!hostable) return false;
  if (pick === "hosted_only") return true;
  const paused = await machines.paused?.(tx, machine);
  if (paused && (!paused.guard || paused.brake)) return false;
  board.tick(nowMs);
  await forEveryBot(tx, EVERY_BOTS, () => eligibility(tx, board, paused && { holder: task.taskId, text: paused.text }));
  const used = board.hostedState().find((state) => state.provider === HOSTED)?.running ?? 0;
  board.setHosted([{ provider: HOSTED, max: used + 1 }], PICKED[pick]);
  board.acquire(task.taskId, task.projectRef, task.kind === "review" ? "review" : "work", hostable);
  const place = board.placeOf(task.taskId);
  return place === undefined ? undefined : isProvider(place);
}

/**
 * The team's own computers as the board sees them once their agents may spill onto fleetd's computers:
 * each that runs agents makes their boxes in its stead, as the board places a claim there
 * only on a machine that does, and a spilled agent's box, which the `hosted` machine reports, is its claim's machine's
 * (the board finds a live session where its claim is). So the box counts once against fleetd's computers, and the
 * agent's next run goes back to it. A bot that may not spill is held back by its claim (`hostable`).
 */
function spillable(machines: MachineRow[], claims: ClaimRow[]): void {
  const runner = machines.find((m) => m.machine_id === RUNNER_ID);
  for (const m of machines) {
    if (m.machine_id === RUNNER_ID) continue;
    if (!(m.sandboxes ?? []).includes(HOSTED)) m.sandboxes = [...(m.sandboxes ?? []), HOSTED];
  }
  if (!runner?.places) return;
  const byMachine = new Map(machines.map((m) => [m.machine_id, m]));
  for (const c of claims) {
    if (c.machine_id === RUNNER_ID || c.thread_id === null) continue;
    const at = runner.places[c.thread_id];
    const own = byMachine.get(c.machine_id);
    if (at === undefined || !own) continue;
    own.places = { ...(own.places ?? {}), [c.thread_id]: at };
    // Its word on the box is the runner's, as fresh as the runner's.
    if (runner.places_ms !== null && Number(runner.places_ms) > Number(own.places_ms ?? 0)) own.places_ms = runner.places_ms;
    const { [c.thread_id]: _moved, ...rest } = runner.places;
    runner.places = rest;
  }
}

/**
 * Your machines first, on a computer of the team's that can't run agents now (src/machines/own_runners.ts `cantRunAgents`):
 * none of its own slots, whatever its setting, so its bots' agents run on fleetd's computers rather than wait for it.
 */
function unable(machines: MachineRow[], cant: Map<string, string>): void {
  for (const m of machines) {
    const why = cant.get(m.machine_id);
    if (why === undefined) continue;
    m.auto = "0";
    m.why = unableWhy(why);
    m.max_agents = null;
  }
}

const unableWhy = (why: string) => `${why}, so its agents run on fleetd's computers`;

/** What a heartbeat's measure of `machineId` counts for (`unable`): none of its own while it can't run agents. */
async function measured(tx: Tx, machineId: string, auto: Auto): Promise<Auto> {
  if (!(await spills(tx)) || (await pickOf(tx)) !== "own_first") return auto;
  const why = (await cantRunAgents(tx)).get(machineId);
  return why === undefined ? auto : { cap: 0, why: unableWhy(why) };
}

async function apply(tx: Tx, op: Op, nowMs: number, spill: boolean): Promise<void> {
  switch (op.op) {
    case "save": {
      const c = op.claim;
      // A slot held with no thread yet is a new agent's, granted now: a row that held it already keeps what it says,
      // so a save of a held claim never makes an old start a new one.
      const granted = c.state === "held" && c.threadId === undefined && localCheckout(spill, c.place) ? nowMs : null;
      const size = c.size ? JSON.stringify({ cpu: c.size.cpu, memGb: c.size.memGb }) : null;
      await tx`insert into slot_claims (holder, machine_id, project_id, priority, thread_id, state, order_n, granted_ms, place, hostable, size, provider)
        values (${c.holder}, ${c.projectRef.machineId}, ${c.projectRef.projectId}, ${c.priority}, ${c.threadId ?? null}, ${c.state}, ${c.order}, ${granted}, ${c.place ?? null}, ${c.hostable ? 1 : 0}, ${size}, ${c.provider ?? null})
        on conflict (team_id, holder) do update set machine_id = excluded.machine_id, project_id = excluded.project_id,
          priority = excluded.priority, thread_id = excluded.thread_id, state = excluded.state, order_n = excluded.order_n,
          place = excluded.place, hostable = excluded.hostable, size = excluded.size, provider = excluded.provider,
          granted_ms = case when slot_claims.state = 'held' then slot_claims.granted_ms else excluded.granted_ms end`;
      return;
    }
    case "remove":
      await tx`delete from slot_claims where holder = ${op.holder}`;
      return;
    case "cap":
      await tx`insert into slot_settings (key, value) values ('cap', ${op.cap}) on conflict (team_id, key) do update set value = excluded.value`;
      return;
    case "max_agents":
      if (op.maxAgents === undefined) await tx`delete from slot_shares where machine_id = ${op.projectRef.machineId} and project_id = ${op.projectRef.projectId}`;
      else
        await tx`insert into slot_shares (machine_id, project_id, share) values (${op.projectRef.machineId}, ${op.projectRef.projectId}, ${op.maxAgents})
          on conflict (team_id, machine_id, project_id) do update set share = excluded.share`;
      return;
    case "machine":
      await tx`insert into slot_machine_caps (machine_id, name, auto, why) values (${op.machineId}, ${op.name}, ${op.auto.cap}, ${op.auto.why})
        on conflict (team_id, machine_id) do update set name = excluded.name, auto = excluded.auto, why = excluded.why`;
      return;
    case "machine_max": {
      const m = op.machine;
      await tx`insert into slot_machine_caps (machine_id, name, auto, why, max_agents) values (${m.machineId}, ${m.name}, ${m.auto.cap}, ${m.auto.why}, ${m.maxAgents ?? null})
        on conflict (team_id, machine_id) do update set max_agents = excluded.max_agents`;
      return;
    }
  }
}

/**
 * What hears, once a change commits, that the team's board as the apps show it moved (a slot taken or freed, one
 * waiting more or less): per database, the app area's (src/app/slots.ts), which sends it to the team's open apps.
 */
const watchers = new WeakMap<Db, (team: string) => void>();
export const watchBoard = (db: Db, fn: (team: string) => void): void => void watchers.set(db, fn);

async function eligibility(tx: Tx, board: Board, guard?: { holder: string; text: string }) {
  const refusals = await (await import("./review_places.ts")).reviewPlaces(tx);
  if (guard) refusals.set(guard.holder, { ...refusals.get(guard.holder), local: guard.text });
  if (refusals.size) board.setFreshEligibility((holder, place) => {
    const refusal = refusals.get(holder);
    return (place === LOCAL ? refusal?.local : refusal?.hosted) === undefined;
  });
  return refusals;
}

/**
 * One change of the team's board, in the caller's transaction: `body` answers its result and whether it freed a
 * slot, and a freed slot goes to whoever waits first, as on the hub. Nothing else of the team's board changes
 * until the transaction ends, so take it last: after the task's row, never before.
 */
export async function change<R>(tx: Tx, ...asked: Change<R>): Promise<R> {
  await next(tx, "slots");
  return forEveryBot(tx, EVERY_BOTS, () => changed(tx, ...asked));
}

type Change<R> = [
  clock: Clock, body: (board: Board, settling: Settling, spill: boolean) => [R, boolean],
  resume?: Continuation, guard?: { holder: string; text: string }, own?: string,
];

async function changed<R>(tx: Tx, ...[clock, body, resume, guard, own]: Change<R>): Promise<R> {
  const nowMs = clock.now();
  const { board, spill, settling, whys, pick } = await load(tx, nowMs, resume, own);
  board.tick(nowMs);
  const held = board.heldCounts();
  const was = JSON.stringify(shown(board.state()));
  const before = new Map(board.claims().map((c) => [c.holder, { state: c.state, place: c.place }]));
  const refusals = await eligibility(tx, board, guard);
  const [result, freed] = body(board, settling, spill);
  if (freed) board.evaluate();
  for (const c of board.claims()) {
    const prior = before.get(c.holder);
    if (c.state !== "held" || prior?.state === "held" || c.place === undefined || !isProvider(c.place) || c.projectRef.machineId === RUNNER_ID) continue;
    const why = refusals.get(c.holder)?.local ?? whyOff(board, whys, pick, c, prior?.place);
    console.info(`slots: ${c.holder} placed on fleetd's computers, off ${c.projectRef.machineId}: ${why}`);
  }
  for (const op of board.takeOps()) {
    if (spill && resume?.thread.machineId === RUNNER_ID && op.op === "save" && op.claim.holder === resume.holder && op.claim.state === "queued") {
      delete op.claim.threadId;
    }
    await apply(tx, op, nowMs, spill);
  }
  await noteMoves(tx, held, board.heldCounts(), nowMs);
  if (JSON.stringify(shown(board.state())) !== was) afterCommit(tx, (db, team) => watchers.get(db)?.(team));
  return result;
}

/** Whether a slot is free for a task on its bot's own computer: not for its bot now (`no`), or for no bot's agent (`full`). */
export type AtHome = "free" | "no" | "full";

/** Takes `task`'s slot on its bot's own computer on `board`, given up where it holds one, and says how that went. */
function homeOn(board: Board, task: Task): AtHome {
  const home = task.projectRef.machineId;
  // Read first: the slot it gives up may go to one waiting on that computer, whose last room is then free all the same.
  const row = board.state().perMachine.find((m) => m.machineId === home);
  const full = row !== undefined && (row.diskRoom === 0 || row.running >= (board.machineFacts(home)?.cap ?? Infinity));
  board.release(task.taskId);
  const grant = board.acquire(task.taskId, task.projectRef, task.kind === "review" ? "review" : "work");
  if (grant.granted && board.placeOf(task.taskId) === LOCAL) return "free";
  return full ? "full" : "no";
}

/**
 * Whether `task`, which holds a slot on fleetd's computers, would get one of its bot's own computer: when that has one
 * free with disk room for a new agent and nobody waits before it. Only reads, without the board's lock.
 */
export async function atHome(tx: Tx, clock: Clock, task: Task): Promise<AtHome> {
  const nowMs = clock.now();
  const board = await forEveryBot(tx, EVERY_BOTS, async () => {
    const { board } = await load(tx, nowMs);
    board.tick(nowMs);
    await eligibility(tx, board);
    return board;
  });
  return homeOn(board, task);
}

/** Thrown out of `homeSlot`'s change, so nothing of that is written. */
class NoSlot extends Error {
  constructor(readonly found: AtHome) {
    super("no slot free on its bot's computer");
  }
}

/** Moves `task`'s slot there when it would get one (`atHome`), under the board's lock. Nothing changed when it wouldn't. */
export async function homeSlot(tx: Tx, clock: Clock, task: Task): Promise<AtHome> {
  try {
    return await change(tx, clock, (board) => {
      const found = homeOn(board, task);
      if (found !== "free") throw new NoSlot(found);
      return [found, true];
    });
  } catch (error) {
    if (error instanceof NoSlot) return error.found;
    throw error;
  }
}

/**
 * Why the board placed claim `c` of a bot on a computer of the team's on fleetd's computers (the board's `freePlace`),
 * for the logs: where it ran last, the team's pick, or its computer with no room of its own, with its
 * agents and limit and why that limit is what it is (offline after its lead moved, its runner's problem, its measure).
 */
function whyOff(board: Board, whys: ReadonlyMap<string, string>, pick: AgentsOn, c: Claim, last: string | undefined): string {
  const m = c.projectRef.machineId;
  if (last !== undefined && isProvider(last)) return "its last run was there";
  if (pick === "hosted_only") return "the workspace runs agents on fleetd's computers only";
  const facts = board.machineFacts(m);
  const own = board.claims().filter((x) => x.state === "held" && x.projectRef.machineId === m && (x.place ?? LOCAL) === LOCAL).length;
  const why = whys.get(m);
  const limit = facts ? `${own} of ${facts.cap} of its own slots held` : "not seen by the board yet";
  if (facts && own < facts.cap) {
    if (board.state().perMachine.find((x) => x.machineId === m)?.diskRoom === 0) return `${limit}, but no disk room there for another agent`;
    // Room of its own, yet placed there: only an agent whose work is on fleetd's computers is (./launch.ts `acquireThere`).
    return "its work is there already";
  }
  return `${limit}${why ? ` (${why})` : ""}`;
}

/** Every project whose held slots differ from `before` had a slot taken or freed now (the Board's `noteMoves`). */
async function noteMoves(tx: Tx, before: [ProjectRef, number][], after: [ProjectRef, number][], nowMs: number): Promise<void> {
  const keyOf = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;
  const [was, is] = [before, after].map((counts) => new Map(counts.map(([r, n]) => [keyOf(r), n])));
  const moved = new Map([...before, ...after].filter(([r]) => was?.get(keyOf(r)) !== is?.get(keyOf(r))).map(([r]) => [keyOf(r), r]));
  for (const r of moved.values()) {
    await tx`insert into slot_moves (machine_id, project_id, moved_ms) values (${r.machineId}, ${r.projectId}, ${nowMs})
      on conflict (team_id, machine_id, project_id) do update set moved_ms = excluded.moved_ms`;
  }
}

/** What a machine's node says of its hosted sandboxes: the providers it makes boxes in, where each live session runs,
 * and what it found wrong with a provider. */
export type Hosting = { sandboxes: string[]; places: Record<string, string>; trouble?: SandboxTrouble[] };

/**
 * A heartbeat's facts about a machine, as the hub's `slots(hub).observeMachine` takes them: what it fits on its own
 * measure, the new agents its free disk takes (undefined: its node reports no disk) and its hosted sandboxes. True
 * when it takes more than before (a box gone frees its provider's room too): the queued claims that now fit are
 * granted, and the caller has the team's queue tried.
 */
export async function observeMachine(tx: Tx, clock: Clock, machineId: string, name: string, auto: Auto, room: number | undefined, hosting: Hosting = { sandboxes: [], places: {} }): Promise<boolean> {
  const trouble = hosting.trouble ?? [];
  const counted = await measured(tx, machineId, auto);
  // The runner's places as the board loads them (`load`): its leads' boxes left out, including a lead moved there while
  // its bot's machine is down. Given whole, a heartbeat's change would count the leads' boxes as fleetd's computers in
  // use, so an agent's box that ended would leave the count off and apps would never see it move.
  const leads = machineId === RUNNER_ID ? new Set((await tx<{ thread_id: string }[]>`select thread_id from leads where coalesce(thread_machine, machine_id) = ${RUNNER_ID} and thread_id is not null`).map((l) => l.thread_id)) : undefined;
  const places = leads ? agentsOnly(hosting.places, leads) : hosting.places;
  const more = await change(tx, clock, (board, settling) => {
    const more = board.observeMachine(machineId, name, counted, room === undefined ? undefined : left(room, settling, machineId), hosting.sandboxes, places, trouble);
    return [more, more];
  });
  // After the board's own write: a machine it had not seen has its row by now.
  await tx`update slot_machine_caps set disk_room = ${room ?? null}, sandboxes = ${hosting.sandboxes}::jsonb, places = ${hosting.places}::jsonb, places_ms = ${clock.now()},
      trouble = ${trouble.length ? trouble : null}::jsonb
    where machine_id = ${machineId}`;
  return more;
}

/** Forgets what the team's machines said is wrong with `provider` (the hub's `slots(hub).clearTrouble`: a test of its
 * key just worked, and they were sent it again), until a heartbeat says it again. */
export async function clearTrouble(tx: Tx, provider: string): Promise<void> {
  await tx`update slot_machine_caps set trouble = (select jsonb_agg(t) from jsonb_array_elements(trouble) t where t->>'provider' <> ${provider})
    where trouble is not null`;
}

/** The held claim that follows the thread on `machineId`: its own; on the team's runner, a spilled agent's too, whose
 * claim is its bot's machine's (`spillable`). */
async function heldFor(tx: Tx, machineId: string, threadId: string): Promise<{ place: string | null; size: string | null } | undefined> {
  const [row] =
    machineId === RUNNER_ID
      ? await tx<{ place: string | null; size: string | null }[]>`select place, size from slot_claims where thread_id = ${threadId} and state = 'held' order by machine_id <> ${RUNNER_ID} limit 1`
      : await tx<{ place: string | null; size: string | null }[]>`select place, size from slot_claims where machine_id = ${machineId} and thread_id = ${threadId} and state = 'held' limit 1`;
  return row;
}

/** Where the slot board placed the task's held slot: LOCAL or a hosted provider; undefined while it holds none. */
export async function placeOf(tx: Tx, holder: string): Promise<string | undefined> {
  const [row] = await tx<{ place: string | null }[]>`select place from slot_claims where holder = ${holder} and state = 'held'`;
  return row ? (row.place ?? LOCAL) : undefined;
}

/** Where the held slot that follows the thread runs (the hub's `placeOfThread`); undefined while none is held for it. */
export async function placeOfThread(tx: Tx, machineId: string, threadId: string): Promise<string | undefined> {
  const row = await heldFor(tx, machineId, threadId);
  return row ? (row.place ?? LOCAL) : undefined;
}

/** The size the task's held slot's computer starts at: the agent's size where it is placed (the hub's `sizeOf`); undefined
 * while it holds none, or at the default there. */
export async function sizeOf(tx: Tx, holder: string): Promise<Size | undefined> {
  const [row] = await tx<{ size: string | null }[]>`select size from slot_claims where holder = ${holder} and state = 'held'`;
  return parseSize(row?.size);
}

/** The size of the held slot that follows the thread (the hub's `sizeOfThread`). */
export async function sizeOfThread(tx: Tx, machineId: string, threadId: string): Promise<Size | undefined> {
  const row = await heldFor(tx, machineId, threadId);
  return parseSize(row?.size);
}

/**
 * A tool-only Mac's hello (the hub's slots `keepToolOnly`): its agents role goes off for good, so it runs no
 * agent even after a person turned the role on, and its projects' agents wait. The role is the machines area's row,
 * which the board reads (`load`); its sessions role stays as it was.
 */
export async function keepToolOnly(tx: Tx, machineId: string): Promise<void> {
  await tx`
    insert into machine_roles (machine_id, agents, sessions, max_sessions) values (${machineId}, 0, 1, null)
    on conflict (team_id, machine_id) do update set agents = 0 where machine_roles.agents <> 0`;
}

/** The most bots a board names (the hub's Board). */
const BOARD_BOTS = 50;

/**
 * The team's board, read once for readers who don't see the same bots: each gets it without the rows of those hidden
 * from them, left out before the BOARD_BOTS busiest are picked, so a hidden bot never takes a visible one's place. The
 * counts stay everyone's: how busy the workspace's computers are is no bot's secret, and says why an agent waits.
 */
export async function slotBoards(tx: Tx, clock: Clock): Promise<(hidden: Hidden) => SlotState> {
  const { board, bots } = await forEveryBot(tx, EVERY_BOTS, () => load(tx, clock.now()));
  board.tick(clock.now());
  const state = board.state();
  const cut = new Map([[NOTHING.text, shown(state)]]);
  return (hidden) => {
    const made = cut.get(hidden.text);
    if (made) return made;
    const rows = [...new Map(bots.map((r) => [botKey(r), r])).values()].filter((r) => !hidden.bots.has(botKey(r))).map((r) => {
      const [running, queued] = board.agents(r);
      return { projectRef: r, maxAgents: board.maxAgentsOf(r), own: board.maxSource(r).kind === "project", running, queued };
    });
    const busiest = rows.filter((r) => r.own || r.running + r.queued > 0).sort((a, b) => b.running - a.running).slice(0, BOARD_BOTS);
    const left = shown({ ...state, perProject: busiest });
    cut.set(hidden.text, left);
    return left;
  };
}

/**
 * The team's board as the apps and `cap_set` show it (the hub's `slots(hub).state()`, its mapping from the Board's
 * own state imported), without the bots hidden from the transaction's viewer. A read: no lock is taken and nothing is
 * written. Nothing else may be sent on `tx` meanwhile (`forEveryBot`).
 */
export async function slotState(tx: Tx, clock: Clock): Promise<SlotState> {
  const boards = await slotBoards(tx, clock);
  return boards(await hiddenHere(tx));
}

/** A project's agents as its lead is told them (the hub's `Agents`, which the package doesn't export). */
export type Agents = { running: number; maxAgents: number; queued: number; source: MaxSource; movedMs: number };

/**
 * The project's agents holding a slot and waiting for one, against its max agents and what sets it, and when one of
 * its slots was last taken or freed (the hub's `slots(hub).agents(r)`). A project whose slots never moved counts from
 * the first time it is asked of, as the hub's counts from its own start: that is kept, so every instance says the
 * same moment after. No board lock is taken; a transaction that asks takes the board (`change`) before, never after.
 * Like `slotState` it looks at every bot's rows: nothing else may be sent on `tx` meanwhile (`forEveryBot`).
 */
export async function agentsOf(tx: Tx, clock: Clock, r: ProjectRef): Promise<Agents> {
  const nowMs = clock.now();
  const { board } = await forEveryBot(tx, EVERY_BOTS, () => load(tx, nowMs));
  board.tick(nowMs);
  const [running, queued] = board.agents(r);
  const moved = () => tx<{ moved_ms: string }[]>`select moved_ms from slot_moves where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  let [row] = await moved();
  if (!row) {
    await tx`insert into slot_moves (machine_id, project_id, moved_ms) values (${r.machineId}, ${r.projectId}, ${nowMs}) on conflict do nothing`;
    // Another instance's first ask, or a change of the board, may have written it meanwhile: theirs stands.
    [row] = await moved();
  }
  return { running, maxAgents: board.maxAgentsOf(r), queued, source: board.maxSource(r), movedMs: Number(row?.moved_ms ?? nowMs) };
}
