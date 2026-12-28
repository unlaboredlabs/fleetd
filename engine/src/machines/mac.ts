// The agents' Mac: its six-digit setup codes (the hub's hub/pair/codes.ts and tools.ts
// mac_code_create, mac_code_status), POST /pair/mac where the Mac trades one for an enroll token (hub/pair/http.ts
// `macPair`), and agents' `mac` calls through it (hub/mac_tool: the lead calls mac_where and mac_send, and the
// `mac_call` each sends down the Mac's link, answered by its `mac_result`).
//
// The hub keeps one Mac code open at a time under its one write lock, and counts wrong codes per address in memory.
// Here a new code first takes the team's `mac_code` counter row, held until commit, so two admins asking on two
// instances revoke and mint one after the other; a code is burned in one conditional UPDATE, so two Macs racing on
// it can't both win; and wrong codes are rows (src/pair/limiter.ts), the same for /pair and /pair/mac. A `mac_call`
// goes to the Mac's link wherever it is held (src/link `links(service).request`). A `mac sim start` goes with the
// screen its simulator shows as (./places.ts `simPlace`).
//
// An agent's `fleetd mac` itself is the lead call `mac`, which its own node answers and never sends on (the hub's
// node/lead/index.ts turns it into `mac_where` and `mac_send`): the hub registers no handler for it, and nor does
// this area, so one that arrives is refused by the dispatch as the hub refuses it.
//
// Which Mac is `macFor`'s (the hub's machine_roles/mac.ts): an agent on a Mac that runs agents (its node lists
// `own_mac`) uses that Mac itself, whatever else joined, and `mac_where` says so (`here`); an agent on any other
// machine uses the agents' Mac, as before. No machine's agents reach another's own Mac. Each `mac_call` carries how
// many simulators the Mac runs at once, as its screens settings say, and whether agents may borrow its iPhone
// (./roles.ts `simsOn`).
import type { MacCodeState } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { CAP_MAC_TOOL, CAP_OWN_MAC, type MacCaller, type MacSendCall } from "fleetd/shared/screens_wire";
import { allowsEverywhere, type Call, type Caller, isHuman, next, type Service, type Tx } from "../area.ts";
import { sha256 } from "../keys/index.ts";
import { createEnrollToken, links, machine, machineLink, nodeKey } from "../link/area.ts";
import { pairBody } from "../pair/http.ts";
import { blocked, failed, teamFailed } from "../pair/limiter.ts";
import { simPlace } from "./places.ts";
import { requireHome } from "./own.ts";
import { keepTelling } from "./mac_ended.ts";
import { offeringMac, offersMac, simsOn, toolOn } from "./roles.ts";
import { settingsPath } from "../settings_path.ts";
import { body } from "../web/request.ts";

export const MAC_CODE_TTL_MS = 10 * 60_000;
/**
 * Wrong six-digit codes, from every address together, that close the open Mac code;
 * `mac_code_status` then says `closed`. Each wrong one also counts for its address and in the team's hour of wrong
 * pairing codes (src/pair/limiter.ts `teamFailed`), which tells the owners at its limit; past it a wrong code is
 * answered "too many" and still counts here.
 */
export const MAX_CODE_FAILURES = 200;
/** The most of POST /pair/mac's body read, as sign-in's (src/login/http.ts): a code and a fingerprint are about 100 bytes. */
const MAX_BODY = 4 * 1024;
/** The machine id of a team's first agents' Mac. */
export const FIRST_MAC = "mac";
/** The longest step: a first push indexes a whole tree on the Mac. The agent's node waits a little longer. */
export const SEND_WAIT_SEC = 170;
/**
 * The fleetd the Mac installs, as /pair/mac answers it. The hub answers its own release and the Mac installs that
 * build; the service is no fleetd release (its fleetd package says 0.0.0, which has no build), so it answers an edge
 * version: the Mac's app then installs the edge release's newest build.
 */
export const MAC_BUILD = "0.0.0-edge.0";
const NEW_MAC_CODE_FIX = "On your main machine, open Add machine › A Mac for agents for a new code, then type it here.";

/** Six random digits. */
export function newMacCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] as number;
  return String(n % 1_000_000).padStart(6, "0");
}

/** The code's six digits, typed with spaces or a hyphen between them or not. Undefined when it can't be one. */
export function normalizeMac(input: string): string | undefined {
  const digits = [...input].filter((c) => !/^\s$/u.test(c) && c !== "-").join("");
  return /^[0-9]{6}$/.test(digits) ? digits : undefined;
}

/** Its own namespace: a Mac code's hash never meets a pairing code's. */
const macHash = (canon: string) => sha256(`mac ${canon}`);

/** Setting up the agents' Mac is an owner's or admin's, from their own device, as Add machine is. */
function macAdmin(caller: Caller): void {
  if (isHuman(caller) && allowsEverywhere(caller, "admin")) return;
  throw new ToolError(
    "forbidden",
    "Setting up the agents' Mac is for the workspace's owners and admins, from their own device.",
    "Ask an owner or admin of the workspace to open Add machine › A Mac for agents.",
  );
}

/**
 * The machine a new Mac code is for: the team's agents' Mac (the first by id, should there be two), else `mac`,
 * else `agents-mac` when a machine that isn't the Mac has that name.
 */
async function macMachineId(tx: Tx): Promise<string> {
  const rows = await tx<{ machine_id: string; mac: boolean }[]>`
    select machine_id, coalesce((data ->> 'agentsMac')::boolean, false) as mac from machines order by machine_id`;
  const mac = rows.find((row) => row.mac);
  if (mac) return mac.machine_id;
  return rows.some((row) => row.machine_id === FIRST_MAC) ? "agents-mac" : FIRST_MAC;
}

export async function macCodeCreate({ tx, team, caller, clock, service }: Call) {
  macAdmin(caller);
  // One open code at a time: a second ask waits here for the first to commit, then revokes its code.
  await next(tx, "mac_code");
  const machineId = await macMachineId(tx);
  const now = clock.now();
  const expires = now + MAC_CODE_TTL_MS;
  const code = newMacCode();
  const h = macHash(code);
  await tx`update pair_codes set revoked_ms = ${now} where machine_id is not null and used_ms is null and revoked_ms is null and expires_ms > ${now}`;
  // Every other code of these digits is spent now: the old row of a code drawn again makes way.
  await tx`delete from pair_codes where hash = ${h}`;
  await tx`insert into pair_codes (hash, name, expires_ms, role, created_ms, machine_id) values (${h}, null, ${expires}, 'read', ${now}, ${machineId})`;
  // The team's address is public: the Mac always reaches it.
  const hubUrl = await service.hubUrl(team);
  return {
    code,
    expiresAt: isoMs(expires),
    hubUrl,
    machineId,
    next: `In the fleetd app on the Mac, choose Set up this Mac for agents and type the code. It works once, for 10 minutes; should the app not find the workspace, give it ${hubUrl}.`,
  };
}

export async function macCodeStatus({ tx, caller, clock }: Call, input: { code: string }): Promise<{ state?: MacCodeState }> {
  macAdmin(caller);
  const canon = normalizeMac(input.code);
  if (canon === undefined) return {};
  const [row] = await tx<{ expires_ms: string; used_ms: string | null; revoked_ms: string | null; failures: string }[]>`
    select expires_ms, used_ms, revoked_ms, failures from pair_codes where hash = ${macHash(canon)} and machine_id is not null`;
  if (!row) return {};
  if (row.used_ms !== null) return { state: "used" };
  if (row.revoked_ms !== null) return { state: Number(row.failures) >= MAX_CODE_FAILURES ? "closed" : "revoked" };
  return { state: Number(row.expires_ms) <= clock.now() ? "expired" : "open" };
}

/** Spent Mac codes, a day after they ended (the hub's spent-codes sweep, whose /pair half is the pair area's). */
export async function pruneMacCodes(tx: Tx, now: number): Promise<number> {
  return (await tx`delete from pair_codes where machine_id is not null and coalesce(used_ms, revoked_ms, expires_ms) < ${now - 24 * 60 * 60_000} returning 1`).length;
}

const pairError = (status: number, code: string, message: string, fix: string) => Response.json({ code, message, fix }, { status });

/**
 * `POST /pair/mac`: the agents' Mac trades its six digits for a one-time enroll token. The check, the burn and the
 * token are one transaction as the team in the address; a wrong code's count commits with the answer.
 */
export async function macPair(service: Service, request: Request, team: string, address: string | undefined): Promise<Response> {
  const raw = await body(request, MAX_BODY);
  const clock: Clock = service.clock;
  const hubUrl = await service.hubUrl(team);
  return await service.db.transaction(team, async (tx) => {
    const now = clock.now();
    if (await blocked(tx, address, now)) return pairError(429, "pair_rate_limited", "too many wrong setup codes", "Wait a minute, then type the code again.");
    const sent = raw === undefined ? `the body is over ${MAX_BODY} bytes` : pairBody(new TextDecoder().decode(raw), "fingerprint");
    if (typeof sent === "string") {
      return pairError(400, "invalid", `expected {"code": "123456"}: ${sent}`, "Send the 6-digit code from Add machine › A Mac for agents as JSON.");
    }
    const wrong = async (expired: boolean) => {
      await failed(tx, address, now);
      // It counts against the open Mac code, which closes at its MAX_CODE_FAILURES th.
      await tx`update pair_codes set failures = failures + 1, revoked_ms = case when failures + 1 >= ${MAX_CODE_FAILURES} then ${now}::bigint else null end
        where machine_id is not null and used_ms is null and revoked_ms is null and expires_ms > ${now}`;
      // And in the team's hour of wrong pairing codes, as POST /pair's do (src/pair/http.ts).
      if (await teamFailed(tx, now)) {
        return pairError(429, "pair_rate_limited", "too many wrong pairing codes reached this workspace in the last hour", "Wait a while, then type the code again: a right code still pairs.");
      }
      return expired ? pairError(401, "pair_code_expired", "that code expired", NEW_MAC_CODE_FIX) : pairError(401, "pair_code_invalid", "that code isn't open in this workspace", NEW_MAC_CODE_FIX);
    };
    const canon = normalizeMac(sent.code);
    // What can't be six digits guesses nothing: refused, and counted nowhere.
    if (canon === undefined) return pairError(401, "pair_code_invalid", "that code isn't open in this workspace", NEW_MAC_CODE_FIX);
    const h = macHash(canon);
    const [row] = await tx<{ machine_id: string; expires_ms: string; used_ms: string | null; revoked_ms: string | null }[]>`
      select machine_id, expires_ms, used_ms, revoked_ms from pair_codes where hash = ${h} and machine_id is not null`;
    if (!row || row.used_ms !== null || row.revoked_ms !== null) return await wrong(false);
    if (Number(row.expires_ms) <= now) return await wrong(true);
    const m = row.machine_id;
    // A code for an agents' Mac that is another computer would enroll nothing: said now, before the code is spent.
    const theirs = (await nodeKey(tx, m))?.fingerprint;
    if (sent.fingerprint !== undefined && theirs !== undefined && sent.fingerprint !== theirs) {
      return pairError(
        409,
        "mac_other_computer",
        "this workspace's agents' Mac is another computer",
        `To make this Mac the agents' Mac instead, remove the old one on your main machine (${settingsPath()} › Machines › the Mac › Remove), then type this code again.`,
      );
    }
    const burned = await tx`update pair_codes set used_ms = ${now}
      where hash = ${h} and machine_id is not null and used_ms is null and revoked_ms is null and expires_ms > ${now} returning 1`;
    if (burned.length !== 1) return await wrong(false);
    const existing = (await machine(tx, m)) !== undefined;
    // Made for the agents' Mac: its code was an owner's or admin's (`macAdmin`).
    const token = await createEnrollToken(tx, clock, m, false, true);
    console.info(`the agents' Mac ${m} traded its setup code`);
    return Response.json({
      hubUrl,
      // As the link's welcome names the hub.
      hubName: `fleetd-${new URL(hubUrl).host}`,
      machineId: m,
      token: token.token,
      expiresAt: isoMs(token.expiresMs),
      version: MAC_BUILD,
      existing,
    });
  });
}

// ---- agents' mac calls (hub/mac_tool) ----

/** A lead call this area answers: in the team of the machine that made it, for the agent the link found. */
export type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Who may use the Mac: an agent's session (a lead's or a task's), never a person's shell. */
function agentOnly(caller: LeadCaller): void {
  if (caller.agent.kind === "person" || caller.agent.kind === "memory_refresh") {
    throw new ToolError("forbidden", "The agents' Mac is for agents' sessions, and this call comes from none.");
  }
}

/** The machine agents' `mac` calls go to: the online agents' Mac whose node lists `mac_tool`, while the switch is on. */
export async function macMachine(tx: Tx): Promise<string | undefined> {
  if (!(await toolOn(tx))) return undefined;
  const macs = await tx<{ machine_id: string }[]>`
    select machine_id from machines where coalesce((data ->> 'agentsMac')::boolean, false) and data ->> 'status' != 'offline' order by machine_id`;
  for (const { machine_id } of macs) {
    const link = await machineLink(tx, machine_id);
    if (link?.linked && link.capabilities.includes(CAP_MAC_TOOL)) return machine_id;
  }
  return undefined;
}

/** Whether `m` is a Mac that runs agents and lends them its tool: online, not the agents' Mac, its node lists `own_mac`. */
export async function isOwnMac(tx: Tx, m: string): Promise<boolean> {
  const found = await machine(tx, m);
  if (found === undefined || found.agentsMac === true || found.status === "offline") return false;
  const link = await machineLink(tx, m);
  return link?.linked === true && link.capabilities.includes(CAP_OWN_MAC);
}

/** Where the `mac` calls of an agent on machine `origin` go: that machine itself when it is a Mac that lends its tool
 * (`here`), else the agents' Mac; undefined when neither is there. */
export async function macFor(tx: Tx, origin: string): Promise<{ machineId: string; here: boolean } | undefined> {
  if (await isOwnMac(tx, origin)) return { machineId: origin, here: true };
  const mac = await macMachine(tx);
  return mac === undefined ? undefined : { machineId: mac, here: false };
}

/** The refusal where the workspace has no agents' Mac to go to, with the Mac that offers to be it, if one does. */
export async function noMac(tx: Tx): Promise<ToolError> {
  const [offers] = await offeringMac(tx);
  return new ToolError(
    "machine_offline",
    "No agents' Mac is online: none joined this workspace, it's turned off, or it's waiting for its account to log in again after a restart.",
    offers === undefined ? `do without the Mac and say so in your result; an admin connects one in ${settingsPath()} › Machines` : `do without the Mac and say so in your result. ${offersMac(offers)}`,
  );
}

/** The machines that hold the agents' Mac role, by id: the workspace's word (a Mac code, or an admin's), online or not. */
export async function agentsMacs(tx: Tx): Promise<string[]> {
  const rows = await tx<{ machine_id: string }[]>`select machine_id from machines where coalesce((data ->> 'agentsMac')::boolean, false) order by machine_id`;
  return rows.map((row) => row.machine_id);
}

export async function theMac(tx: Tx, origin: string): Promise<{ machineId: string; here: boolean; key: string | undefined; name: string }> {
  const mac = await macFor(tx, origin);
  if (!mac) throw await noMac(tx);
  const found = await machine(tx, mac.machineId);
  return { ...mac, key: found?.boxPubKey, name: found?.name ?? mac.machineId };
}

async function callerMac(tx: Tx, caller: LeadCaller) {
  const mac = await theMac(tx, caller.projectRef.machineId);
  await requireHome(tx, caller.projectRef, mac.here ? caller.via ?? mac.machineId : mac.machineId);
  return mac;
}

async function macWhere(service: Service, team: string, caller: LeadCaller) {
  agentOnly(caller);
  const { machineId, here, key, name } = await service.db.transaction(team, (tx) => callerMac(tx, caller));
  if (!key) throw new ToolError("failed", `${machineId}, ${here ? "this Mac" : "the agents' Mac"}, has no key to seal to.`, "ask an admin to update fleetd on the Mac");
  return { machineId, boxPubKey: key, name, ...(here ? { here: true } : {}) };
}

/** Passes one sealed step on to the Mac with who the caller is, and brings back its sealed answer: the service opens neither. */
async function macSend(service: Service, team: string, caller: LeadCaller, call: MacSendCall) {
  agentOnly(caller);
  // Read in a transaction of its own: the wait for the Mac holds none.
  const { machineId, here, sims, phone } = await service.db.transaction(team, async (tx) => {
    const mac = await callerMac(tx, caller);
    // Its folder for this task is there from now: the Mac hears when the task ends.
    await keepTelling(tx);
    return { ...mac, ...(await simsOn(tx, mac.machineId)) };
  });
  const named = here ? "this Mac" : "the agents' Mac";
  if (machineId !== call.machineId) {
    throw new ToolError("invalid", `${call.machineId} is not the Mac your mac commands use any more; ${machineId} is.`, "run the command again");
  }
  const who: MacCaller = {
    machineId: caller.projectRef.machineId,
    projectId: caller.projectRef.projectId,
    ...(caller.agent.kind === "task" ? { taskId: caller.agent.taskId } : {}),
    threadId: call.threadId,
  };
  // A `mac sim start` (or `mac phone start`) goes with the screen its simulator (or the Mac's iPhone) shows as: a
  // hosted session of the agent's on the Mac.
  const screen =
    call.sim === true
      ? await service.db.transaction(team, (tx) => simPlace(tx, machineId, caller.projectRef, call.threadId, who.taskId, service.clock.now(), call.phone === true))
      : undefined;
  let answer: { sealed?: string; error?: { code: string; message: string; fix?: string } };
  try {
    const frame = { t: "mac_call" as const, id: "", caller: who, sealed: call.sealed, ...(screen ? { screen: { hostKey: screen.key, sessionId: screen.sessionId } } : {}), sims, phone };
    answer = (await links(service).request(team, machineId, frame, { waitSec: SEND_WAIT_SEC })) as typeof answer;
  } catch (e) {
    throw new ToolError(
      "machine_offline",
      `${machineId}, ${named}, did not answer: ${(e as Error).message}.`,
      "try again shortly; if it keeps failing, do without the Mac and say so in your result",
    );
  }
  if (answer.sealed !== undefined) return { sealed: answer.sealed };
  if (answer.error) throw new ToolError(answer.error.code as ConstructorParameters<typeof ToolError>[0], answer.error.message, answer.error.fix);
  throw new ToolError("failed", `${machineId}, ${named}, sent an empty answer.`);
}

/** The lead calls this area answers, for whoever answers the link's `lead_call` (the leads area), by op. */
export const LEAD_CALLS: Readonly<Record<"mac_where" | "mac_send", LeadCallHandler>> = {
  mac_where: (service, team, caller) => macWhere(service, team, caller),
  mac_send: (service, team, caller, call) => macSend(service, team, caller, call as unknown as MacSendCall),
};
