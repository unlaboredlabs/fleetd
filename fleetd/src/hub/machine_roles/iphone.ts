// A Mac's real iPhone, the hub's half (the Mac's is node/device/ios/phone.ts): the switch on the Mac's machine page
// (`machine_roles_set phone`, admins), what the Mac sees of the phone and who holds it as each heartbeat says
// (`phoneOf`, on `machine_roles`' entry: the setup checklist, the Phone tab), and a person's own acts from the Phone tab
// (`phone_set`: I'm using it, Hand back, End).
//
// Who holds it reads as people may read it: a task's title where the caller may read its machine, else "An agent of
// another bot", and the lend's screen (to watch it live) only then too.
import type { MachinePhone, PhoneAct, PhoneHolder, PhoneSetOutput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { NodeActionResult, PhoneParty, PhoneReport } from "../../shared/node_link.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import type { Hub } from "../api/hub.ts";
import { readable, requireRole, whoOf } from "../api/grants.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { ensureOwnerOn } from "../browser/reads.ts";
import { link } from "../link/index.ts";
import { store } from "../store/hub_store.ts";
import { request } from "./calls.ts";
import { rolesOn } from "./places.ts";

export function register(tools: Registry): void {
  tools.add("phone_set", phoneSet);
}

/** How long a report a person's act brought back stands for the heartbeat's, which may be older. */
const FRESH_MS = 20_000;
/** The reports a person's act brought back, by Mac, newer than its last heartbeat's for FRESH_MS. */
const fresh = new WeakMap<Hub, Map<string, { report: PhoneReport; atMs: number }>>();
const freshOf = (hub: Hub) => {
  let m = fresh.get(hub);
  if (!m) fresh.set(hub, (m = new Map()));
  return m;
};

/** The Mac's last word on its phone: a person's act's, while newer than its heartbeat's. */
function reportOf(hub: Hub, m: string): PhoneReport | undefined {
  const f = freshOf(hub).get(m);
  if (f && hub.clock.now() - f.atMs < FRESH_MS) return f.report;
  return link(hub).load(m)?.phone;
}

/** The key a person goes by on the Mac. */
const personKey = (personId: string) => `person-${personId}`;

type TaskRow = { machine_id: string; title: string | null };

/** Who `p` is, as `caller` may read it. */
function party(hub: Hub, caller: Caller, p: PhoneParty & { since?: string; app?: string; sessionId?: string; paused?: boolean }): PhoneHolder {
  const out: PhoneHolder = { title: "An agent of another bot" };
  let shown = p.person !== undefined;
  if (p.person !== undefined) {
    out.title = p.person;
    out.person = true;
    if (caller.person && p.agent === personKey(caller.person.personId)) out.you = true;
  } else {
    const task = /^T\d+$/.test(p.agent)
      ? hub.db.all<TaskRow>("SELECT machine_id, json_extract(data, '$.title') AS title FROM tasks WHERE n = ?1", [Number(p.agent.slice(1))])[0]
      : undefined;
    const projectMachine = task?.machine_id ?? p.machineId ?? (p.projectId !== undefined ? projectMachineOf(hub, p.projectId) : undefined);
    shown = projectMachine !== undefined && readable(caller, projectMachine);
    if (shown) {
      out.title = task?.title ?? "A lead";
      if (p.sessionId !== undefined) out.sessionId = p.sessionId as PhoneHolder["sessionId"];
    }
  }
  if (p.since !== undefined) out.since = p.since as PhoneHolder["since"];
  if (shown && p.app !== undefined) out.app = p.app;
  if (p.paused === true) out.paused = true;
  return out;
}

/** The machine a project lives on, by its id. */
function projectMachineOf(hub: Hub, projectId: string): string | undefined {
  return hub.db.all<{ machine_id: string }>("SELECT machine_id FROM projects WHERE project_id = ?1 LIMIT 1", [projectId])[0]?.machine_id;
}

/** Mac `m`'s phone as `caller` reads it: its switch and, while on, what the Mac last said of it. */
export function phoneOf(hub: Hub, caller: Caller, m: string): MachinePhone {
  const on = rolesOn(hub.db.conn, m).phone === true;
  if (!on) return { on, checks: [], line: [] };
  const r = reportOf(hub, m);
  if (!r) {
    const online = store(hub).machineGet(m)?.status !== "offline";
    return {
      on,
      checks: [],
      line: [],
      problem: online ? "Waiting for the Mac to say what it sees: it does within a minute." : "The Mac is offline or asleep: agents can't borrow its iPhone until it is back.",
    };
  }
  return {
    on,
    ...(r.phone ? { name: r.phone.name, ...(r.phone.model ? { model: r.phone.model } : {}), ...(r.phone.os ? { os: r.phone.os } : {}) } : {}),
    connection: r.connection,
    ...(r.locked !== undefined ? { locked: r.locked } : {}),
    ...(r.lastSeen !== undefined ? { lastSeen: r.lastSeen as MachinePhone["lastSeen"] } : {}),
    ...(r.problem !== undefined ? { problem: r.problem } : {}),
    checks: r.checks,
    ...(r.holder ? { holder: party(hub, caller, r.holder) } : {}),
    line: r.line.map((p) => party(hub, caller, p)),
  };
}

const ACTS: PhoneAct[] = ["use", "hand_back", "end"];

/** A person's act on Mac `machineId`'s phone, from the Phone tab: the Mac does it and says what happened. */
async function phoneSet(hub: Hub, caller: Caller, input: { machineId: string; act: PhoneAct }): Promise<PhoneSetOutput> {
  const m = input.machineId;
  requireRole(caller, "operate", m);
  if (!ACTS.includes(input.act)) throw new ToolError("invalid", `act: one of ${ACTS.join(", ")}.`);
  const machine = store(hub).machineGet(m);
  if (!machine) throw new ToolError("not_found", `No machine ${m}.`, "machine_roles lists the machines.");
  if (rolesOn(hub.db.conn, m).phone !== true) {
    throw new ToolError("invalid", `Agents' use of ${machine.name}'s iPhone is turned off.`, `an admin turns it on in ${settingsPath()} › Machines › ${machine.name}`);
  }
  if (machine.status === "offline") throw new ToolError("machine_offline", `${machine.name} is offline or asleep.`, "wake the Mac, then try again");
  const person = caller.person ?? hub.db.transaction((c) => ensureOwnerOn(c, caller.name, hub.clock.now()));
  let result: NodeActionResult;
  try {
    result = await request<NodeActionResult>(
      hub,
      m,
      { t: "node_action", action: "mac_phone", act: { act: input.act, key: personKey(person.personId), name: whoOf(caller), projectId: "" } },
      15_000,
    );
  } catch (e) {
    throw new ToolError("machine_offline", `${machine.name} did not answer: ${(e as Error).message}.`, "try again shortly");
  }
  let said: { next?: string; report?: PhoneReport } = {};
  try {
    said = JSON.parse(result.message) as typeof said;
  } catch {
    said = { next: result.message };
  }
  if (!result.ok) throw new ToolError("failed", said.next ?? result.message);
  if (said.report) freshOf(hub).set(m, { report: said.report, atMs: hub.clock.now() });
  return { next: said.next ?? "Done.", phone: phoneOf(hub, caller, m) };
}
