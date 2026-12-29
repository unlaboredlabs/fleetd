// A Mac's real iPhone (the hub's hub/machine_roles/iphone.ts; the Mac's half is the node's device/ios/phone.ts): the
// switch on the Mac's machine page (`machine_roles_set phone`, admins, ./roles.ts), what the Mac sees of the phone and
// who holds it as its heartbeat says (`phoneOf`, on `machine_roles`' entry: the setup checklist, the Phone tab), and a
// person's own acts from the Phone tab (`phone_set`: I'm using it, Hand back, End).
//
// Who holds it reads as people may read it: a task's title where the caller may read its machine and sees its bot, else
// "An agent of another bot", and the lend's screen (to watch it live) and the app it has open only then too.
//
// The hub keeps the report a person's act brought back in memory for 20 seconds, over an older heartbeat's. Here it is
// written into the Mac's last load (machine_links), which any instance reads, until the Mac's next heartbeat, which
// says the same or newer.
import type { Machine, MachinePhone, PhoneAct, PhoneHolder, PhoneSetInput, PhoneSetOutput, ProjectRef } from "fleetd/contracts";
import { whoOf } from "fleetd/hub/api/grants";
import { ToolError } from "fleetd/shared/errors";
import type { NodeActionResult, PhoneParty, PhoneReport } from "fleetd/shared/node_link";
import { allows, type Caller, numberOf, outside, requireRole, type Tx } from "../area.ts";
import { hiddenFrom } from "../hidden.ts";
import { links, machine as machineOf, type MachineLink, machineLink } from "../link/area.ts";
import { settingsPath } from "../settings_path.ts";
import { botKey, byKey } from "../viewer.ts";

/** How long the Mac may take over a person's act. */
const ACT_WAIT_SEC = 15;

/** The key a person goes by on the Mac: their person, else their key (a key with no person). */
const personKey = (caller: Caller) => (caller.person ? `person-${caller.person.personId}` : `key-${caller.keyId}`);

/** Who `p` is, as `caller` may read it. */
async function party(tx: Tx, caller: Caller, p: PhoneParty & { since?: string; app?: string; sessionId?: string; paused?: boolean }): Promise<PhoneHolder> {
  const out: PhoneHolder = { title: "An agent of another bot" };
  let shown = true;
  if (p.person !== undefined) {
    out.title = p.person;
    out.person = true;
    if (p.agent === personKey(caller)) out.you = true;
  } else {
    const n = numberOf("T", p.agent);
    const [task] =
      n === undefined
        ? []
        : await tx<{ machine_id: string; project_id: string; title: string | null }[]>`select machine_id, project_id, data ->> 'title' as title from tasks where n = ${n}`;
    let projectMachine = task?.machine_id ?? p.machineId;
    const projectId = task?.project_id ?? p.projectId;
    if (projectMachine === undefined && projectId !== undefined) {
      const [project] = await tx<{ machine_id: string }[]>`select machine_id from projects where project_id = ${projectId} limit 1`;
      projectMachine = project?.machine_id;
    }
    // `machine_roles` reads as the workspace: whose agent it is, and the app it has open, only for who sees that bot. An
    // agent nobody can tell the bot of may be any hidden one's.
    const who = byKey(caller);
    const { bots } = (await hiddenFrom(tx, [who]))(who)!;
    const hidden = projectMachine !== undefined && projectId !== undefined ? bots.has(botKey({ machineId: projectMachine, projectId } as ProjectRef)) : bots.size > 0;
    shown = projectMachine !== undefined && !hidden && allows(caller, "read", projectMachine);
    if (shown) {
      out.title = task?.title ?? "A lead";
      if (p.sessionId !== undefined) out.sessionId = p.sessionId as PhoneHolder["sessionId"];
    }
  }
  if (p.since !== undefined) out.since = p.since as PhoneHolder["since"];
  if (p.app !== undefined && shown) out.app = p.app;
  if (p.paused === true) out.paused = true;
  return out;
}

/** Mac `m`'s phone as `caller` reads it: its switch (`on`) and, while on, what the Mac last said of it. */
export async function phoneOf(tx: Tx, caller: Caller, m: string, on: boolean, mac: Machine, link: MachineLink | undefined): Promise<MachinePhone> {
  if (!on) return { on, checks: [], line: [] };
  const r = link?.linked ? (link.load as { phone?: PhoneReport } | undefined)?.phone : undefined;
  if (!r) {
    return {
      on,
      checks: [],
      line: [],
      problem:
        mac.status !== "offline"
          ? "Waiting for the Mac to say what it sees: it does within a minute."
          : "The Mac is offline or asleep: agents can't borrow its iPhone until it is back.",
    };
  }
  const line: PhoneHolder[] = [];
  for (const p of r.line) line.push(await party(tx, caller, p));
  return {
    on,
    ...(r.phone ? { name: r.phone.name, ...(r.phone.model ? { model: r.phone.model } : {}), ...(r.phone.os ? { os: r.phone.os } : {}) } : {}),
    connection: r.connection,
    ...(r.locked !== undefined ? { locked: r.locked } : {}),
    ...(r.lastSeen !== undefined ? { lastSeen: r.lastSeen as MachinePhone["lastSeen"] } : {}),
    ...(r.problem !== undefined ? { problem: r.problem } : {}),
    checks: r.checks,
    ...(r.holder ? { holder: await party(tx, caller, r.holder) } : {}),
    line,
  };
}

/** Whether agents may borrow Mac `m`'s iPhone: its switch (./roles.ts reads it with the rest of its roles). */
const switchOn = async (tx: Tx, m: string) => Number((await tx<{ phone: string }[]>`select phone from machine_roles where machine_id = ${m}`)[0]?.phone ?? 0) === 1;

/** Mac `m`'s phone as `caller` reads it, its switch and link read here. */
async function phoneNow(tx: Tx, caller: Caller, m: string): Promise<MachinePhone | undefined> {
  const mac = await machineOf(tx, m);
  if (!mac) return undefined;
  return await phoneOf(tx, caller, m, await switchOn(tx, m), mac, await machineLink(tx, m));
}

const ACTS: PhoneAct[] = ["use", "hand_back", "end"];

/**
 * `phone_set`: a person's act on Mac `machineId`'s phone, from the Phone tab: the Mac does it and says what happened.
 * It takes Operate on the Mac, as the hub's does. It waits on the Mac, so it holds no transaction meanwhile.
 */
export const phoneSet = outside<"phone_set">(async ({ team, caller, service }, input: PhoneSetInput): Promise<PhoneSetOutput> => {
  const m = input.machineId;
  requireRole(caller, "operate", m);
  if (!ACTS.includes(input.act)) throw new ToolError("invalid", `act: one of ${ACTS.join(", ")}.`);
  const mac = await service.db.transaction(team, async (tx) => {
    const found = await machineOf(tx, m);
    if (!found) throw new ToolError("not_found", `No machine ${m}.`, "machine_roles lists the machines.");
    if (!(await switchOn(tx, m))) {
      throw new ToolError("invalid", `Agents' use of ${found.name}'s iPhone is turned off.`, `an admin turns it on in ${settingsPath()} › Machines › ${found.name}`);
    }
    if (found.status === "offline") throw new ToolError("machine_offline", `${found.name} is offline or asleep.`, "wake the Mac, then try again");
    return found;
  });
  let result: NodeActionResult;
  try {
    const act = { act: input.act, key: personKey(caller), name: whoOf(caller), projectId: "" };
    result = (await links(service).request(team, m, { t: "node_action", id: "", action: "mac_phone", act }, { waitSec: ACT_WAIT_SEC })) as unknown as NodeActionResult;
  } catch (e) {
    throw new ToolError("machine_offline", `${mac.name} did not answer: ${(e as Error).message}.`, "try again shortly");
  }
  let said: { next?: string; report?: PhoneReport } = {};
  try {
    said = JSON.parse(result.message) as typeof said;
  } catch {
    said = { next: result.message };
  }
  if (!result.ok) throw new ToolError("failed", said.next ?? result.message);
  const phone = await service.db.transaction(team, async (tx) => {
    // What the Mac sees now stands until its next heartbeat says it again.
    if (said.report) await tx`update machine_links set load = jsonb_set(load, '{phone}', ${said.report}::jsonb) where machine_id = ${m} and load is not null`;
    return await phoneNow(tx, caller, m);
  });
  return { next: said.next ?? "Done.", ...(phone ? { phone } : {}) };
});
