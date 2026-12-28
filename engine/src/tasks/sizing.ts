// A machine's size on the slot board, from its node's heartbeats: how many agents it fits on its own measure and
// how many new ones its free disk takes. The measure is the hub's own (hub/slots/sizing, imported).
//
// On the hub that is a listener on the link (hub/slots/loops.ts): every heartbeat with a load goes to the one Board
// in memory, under the hub's lock, and a machine that takes more than before has its queued agents started in the
// same call. Here the heartbeat arrives on the instance holding the machine's link, the board is the team's rows
// behind the lock every start of the team takes (./slots.ts), and the starts are the team's retry job. So a
// heartbeat that says what the machine's row already says takes no lock and writes nothing: only a new size, name
// or disk room takes the board, in the heartbeat's own transaction, after the link's row (which one heartbeat of a
// machine holds at a time, so the row read here is the last one's).
//
// Later than on the hub: a start's ten minutes running out is no heartbeat's news, so a task queued for disk room
// starts then with the team's next retry (./tasks.ts, a minute apart at most), where the hub's next heartbeat starts
// it.
import { TROUBLE_FRESH_MS } from "fleetd/hub/slots/board";
import { type Auto, autoCap, diskRoom } from "fleetd/hub/slots/sizing";
import type { Clock } from "fleetd/shared/clock";
import type { NodeLoad, SandboxTrouble } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../area.ts";
import { type Hosting, observeMachine } from "./slots.ts";
import { retryDue } from "./tasks.ts";

/** How old a machine's unchanged word on its live sessions may get before a heartbeat writes its time again: well
 * inside the Board's PLACES_FRESH_MS, past which it stops counting them. */
const PLACES_RENEW_MS = 5 * 60_000;
/** The same, while it says a provider is in trouble: well inside the Board's TROUBLE_FRESH_MS. */
const TROUBLE_RENEW_MS = TROUBLE_FRESH_MS / 3;

/** The heartbeat's hosted sandboxes, as the hub's `slots(hub).observeMachine` reads them. */
function hostingOf(load: NodeLoad): Required<Hosting> {
  const sandboxes = Array.isArray(load.sandboxes) ? load.sandboxes.filter((p): p is string => typeof p === "string") : [];
  const places: Record<string, string> = {};
  if (load.places && typeof load.places === "object") for (const [thread, at] of Object.entries(load.places)) if (typeof at === "string") places[thread] = at;
  const trouble = Array.isArray(load.sandboxTrouble)
    ? load.sandboxTrouble.filter((t): t is SandboxTrouble => typeof t?.provider === "string" && typeof t.why === "string" && typeof t.reason === "string" && (t.what === "start" || t.what === "keep_alive"))
    : [];
  return { sandboxes, places, trouble };
}

/** `value` with every object's keys in order: a jsonb column hands them back in an order of its own. */
const canon = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canon)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, canon(v)]))
      : value;
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

/** A heartbeat's load of machine `machineId`, which people call `name`: the board's row for it, when it says something new. */
export async function sized(tx: Tx, clock: Clock, machineId: string, name: string, load: NodeLoad): Promise<void> {
  // Agents on fleetd's computers each have one of their own, counted apart from any machine's room.
  const auto: Auto = machineId === RUNNER_ID ? { cap: 0, why: "hosted sandboxes only" } : autoCap(load);
  const room = diskRoom(load);
  const hosting = hostingOf(load);
  const [row] = await tx<
    { name: string; auto: string; why: string; disk_room: string | null; sandboxes: string[] | null; places: Record<string, string> | null; places_ms: string | null; trouble: unknown }[]
  >`select name, auto, why, disk_room, sandboxes, places, places_ms, trouble from slot_machine_caps where machine_id = ${machineId}`;
  const known =
    row !== undefined &&
    row.name === name &&
    Number(row.auto) === auto.cap &&
    row.why === auto.why &&
    (row.disk_room === null ? undefined : Number(row.disk_room)) === room &&
    same(row.sandboxes ?? [], hosting.sandboxes) &&
    same(row.places ?? {}, hosting.places) &&
    same(row.trouble ?? [], hosting.trouble);
  if (known) {
    // The same live sessions, or trouble, still: their time is renewed, so the board keeps counting them.
    const age = clock.now() - Number(row.places_ms ?? 0);
    if ((Object.keys(hosting.places).length > 0 && age > PLACES_RENEW_MS) || (hosting.trouble.length > 0 && age > TROUBLE_RENEW_MS)) {
      await tx`update slot_machine_caps set places_ms = ${clock.now()} where machine_id = ${machineId}`;
    }
    return;
  }
  if (await observeMachine(tx, clock, machineId, name, auto, room, hosting)) await retryDue(tx);
}
