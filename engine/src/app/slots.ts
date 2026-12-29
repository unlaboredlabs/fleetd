// The slot board to the team's open apps as it changes: Settings › Machines' row of fleetd's computers reads its limit
// and how many run off the board's `hosted` (the live frame's copy over the snapshot's). The hub sends the board in its
// `live` frames once a second; here it goes as one of them, a delta with no lane and the board, whenever the limits
// change, and after each snapshot, so a reconnect's board is never hidden behind an older pushed one. Without it an
// open app would show the limits as they were until it dialed again. And as the hub's, whenever the board
// as the apps show it moved (src/tasks/slots.ts `change`: an agent starting, ending or waiting), at most once a second
// a team: the running counts follow on an open page, with nothing sent while the board stands still.
//
// Each socket gets its caller's own board (perProject and perMachine cut to what it reads, as fleetd_status's). This
// instance's sockets are sent to here; another instance holding a socket of the team's reads the board itself
// (POST /app/slots), so the board never crosses the peer path.
//
// A send can be lost: another instance that doesn't answer is asked once more a second later, and every RECHECK_MS
// each instance reads the board of every team it holds a socket of and sends it to a socket whose last board differs.
// The hub sends its board each second while it differs; here a lost send (leaving an open page showing a stale slot
// count) is put right within half a minute, at one board read per team with an app open.
import type { PersonId } from "fleetd/contracts";
import { type Caller, failure, perInstance, type Service, together, type Tx } from "../area.ts";
import { type Hidden, hiddenFrom } from "../hidden.ts";
import { slotBoard } from "../tasks/reads/status.ts";
import { slotBoards, watchBoard } from "../tasks/slots.ts";
import { byConnector, byKey, byPerson, bySystem, viewing } from "../viewer.ts";

export const SLOTS_PATH = "/app/slots";

// The app area serves SLOTS_PATH from here: its channel loads at the first use.
const app = () => import("./area.ts");

/** The board is read once for all of a team's sockets; each is sent it without the bots its person doesn't see. */
const everyRow = bySystem("one slot board for every socket of the workspace, cut to what each sees");

/** How long another instance gets before it is asked again to send the board, once. */
export const PEER_RETRY_MS = 1000;
/** How often an instance sends the board again to its sockets whose last board differs. */
export const RECHECK_MS = 30_000;

/** What is hidden from each caller a socket of the team may have; one not known as it was read sees the open bots alone. */
async function hiddenFromEach(tx: Tx): Promise<(caller: Caller) => Hidden> {
  // Nobody is asked about while the workspace limits no bot.
  const people = await tx<{ person_id: string }[]>`select person_id from people where exists (select 1 from bot_limits)`;
  const of = await hiddenFrom(tx, [byConnector(), ...people.map((p) => byPerson(p.person_id as PersonId))]);
  return (caller) => of(byKey(caller)) ?? of(byConnector())!;
}

/**
 * The board to this instance's app sockets of `team`, each its caller's: how many took it. No socket, no read.
 * `changed`: only to the sockets whose last board was another (a recheck).
 */
export async function slotsHere(service: Service, team: string, changed = false): Promise<number> {
  const channel = (await app()).appChannel(service);
  if (!channel.holds(team)) return 0;
  // What each may see is read with the rows: a socket's own list may be older, when the notice of a change was lost.
  const [boards, hidden] = await viewing(everyRow, () => service.db.transaction(team, (tx) => together(slotBoards(tx, service.clock), hiddenFromEach(tx))));
  return channel.deliverSlots(team, (caller) => slotBoard(caller, boards(hidden(caller))), changed);
}

/** Asks the instance at `address` to send the team's board to its sockets; one that doesn't answer, once more. */
async function slotsThere(service: Service, address: string, team: string): Promise<void> {
  if ((await service.peer(address, SLOTS_PATH, { team }))?.ok) return;
  await Bun.sleep(PEER_RETRY_MS);
  if (!(await service.peer(address, SLOTS_PATH, { team }))?.ok) console.warn(`app: an instance didn't take the team's slot board twice: its next recheck sends it`);
}

/** The board to the team's app sockets on every instance, off the caller's way: a failure is logged. */
export function showSlots(service: Service, team: string): void {
  void (async () => {
    const elsewhere = await service.db.one(team, (tx) => tx<{ address: string }[]>`
      select distinct i.address from connections c join instances i using (instance_id)
      where c.kind = 'app' and c.instance_id <> ${service.instance.id} and i.seen_at > now() - interval '15 seconds'`);
    await Promise.all([slotsHere(service, team), ...elsewhere.map(({ address }) => slotsThere(service, address, team))]);
  })().catch((e: unknown) => console.warn(`app: the slot board wasn't sent to the team's apps: ${failure(e)}`));
}

/** When this instance last rechecked its sockets' boards, and whether a recheck runs. */
const rechecks = perInstance(() => ({ atMs: 0, running: false }));

/**
 * At the app area's beat: every RECHECK_MS, the board of each team this instance holds a socket of, to the sockets
 * whose last board differs. One team's failure doesn't stop the others.
 */
export async function recheckSlots(service: Service): Promise<void> {
  const r = rechecks(service);
  const now = service.clock.now();
  if (r.running || now - r.atMs < RECHECK_MS) return;
  r.running = true;
  r.atMs = now;
  try {
    for (const team of (await app()).appChannel(service).held()) {
      await slotsHere(service, team, true).catch((e: unknown) => console.warn(`app: the slot board wasn't rechecked for a team: ${failure(e)}`));
    }
  } finally {
    r.running = false;
  }
}

/** The most often a team's open apps get its board as it moves (the hub's slots, once a second when changed). */
export const MOVED_EVERY_MS = 1000;

/** Each team's board that moved and waits for its send, and when the last went. */
const moving = perInstance(() => ({ due: new Map<string, ReturnType<typeof setTimeout>>(), sent: new Map<string, number>() }));

/** The board moved: it goes to the team's open apps now, or once MOVED_EVERY_MS has passed since the last; a burst, once. */
export function boardMoved(service: Service, team: string): void {
  const { due, sent } = moving(service);
  if (due.has(team)) return;
  const wait = Math.max(0, (sent.get(team) ?? 0) + MOVED_EVERY_MS - Date.now());
  due.set(
    team,
    setTimeout(() => {
      due.delete(team);
      sent.set(team, Date.now());
      showSlots(service, team);
    }, wait),
  );
}

/** The instance's start: its board changes reach the apps. Its drain: none waits any more. */
export const watchMoves = (service: Service): void => watchBoard(service.db, (team) => boardMoved(service, team));
export function stopMoves(service: Service): void {
  const { due } = moving(service);
  for (const timer of due.values()) clearTimeout(timer);
  due.clear();
}
