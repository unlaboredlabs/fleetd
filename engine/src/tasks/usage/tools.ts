// usage_status and usage_resume (the hub's hub/usage/tools.ts), and the machine's login as its runner reports it
// (its wire.ts `readLogin`). Each asks the machine with no transaction open, then reads or changes the team's usage
// state in one op (./usage.ts). The hub's words are written again here: its files come with its own process.
import type { LoginKind } from "fleetd/contracts";
import { READ_TIMEOUT_MS } from "fleetd/hub/executor/rules";
import { ToolError } from "fleetd/shared/errors";
import { allows, type Caller, outside, requireRole, type Service, type Tx } from "../../area.ts";
import { links } from "../../link/links.ts";
import { machine, machineIds } from "../../link/rows.ts";
import { type Reading, resume, statuses } from "./usage.ts";

/** The hub's executor READ_TIMEOUT_MS, in seconds. */
const READ_WAIT_SEC = READ_TIMEOUT_MS / 1000;

/** `RunnerInfo.loginKind`: "subscription", "api_key", "token" (a gateway with its own base URL) or "none". */
function loginKindOf(runnerLoginKind: string | undefined): LoginKind {
  switch (runnerLoginKind) {
    case "subscription":
      return "subscription";
    case "api_key":
      return "api_key";
    case "token":
      return "custom_base_url";
    default:
      return "unknown";
  }
}

/** The machine's login, from its runner, wherever its link is; an error when the machine is offline. */
export async function readLogin(service: Service, team: string, machineId: string): Promise<Reading> {
  try {
    const reply = await links(service).request(team, machineId, { t: "session_call", id: "", call: { op: "runner_info" } }, { waitSec: READ_WAIT_SEC });
    const result = (reply as { result?: { ok?: { kind?: string; loginKind?: string }; err?: { message?: string } } }).result;
    if (result?.err) return { error: result.err.message ?? "the node refused the read" };
    if (result?.ok?.kind !== "runner_info") return { error: "the node sent no runner info" };
    return { login: loginKindOf(result.ok.loginKind) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const unknownMachine = (machineId: string) => new ToolError("not_found", `No machine ${machineId}.`, "Call fleetd_status to list machines.");

async function known(tx: Tx, machineId: string): Promise<void> {
  if (!(await machine(tx, machineId))) throw unknownMachine(machineId);
}

const run = (service: Service, team: string, tx: Tx) => ({ tx, team, clock: service.clock, service });

export const usageStatus = outside<"usage_status">(async ({ service, team, caller }, input) => {
  const machines = await service.db.transaction(team, async (tx) => {
    if (input.machineId !== undefined) {
      requireRole(caller, "read", input.machineId);
      await known(tx, input.machineId);
    }
    return (await machineIds(tx)).filter((m) => allows(caller, "read", m) && (input.machineId === undefined || input.machineId === m));
  });
  const readings = await Promise.all(machines.map(async (m): Promise<[string, Reading]> => [m, await readLogin(service, team, m)]));
  const views = await service.db.transaction(team, (tx) => statuses(run(service, team, tx), readings));
  const open = views.filter((s) => s.breaker.state === "open").map((s) => s.machineId);
  const next =
    open.length === 0
      ? "No login is paused."
      : `Paused: ${open.join(", ")}. It lifts at the reset; once the login has capacity, press Resume at the end of the "Blocked: …" line above the message box in a paused bot's chat.`;
  return { machines: views, next };
});

export const usageResume = outside<"usage_resume">(async ({ service, team, caller }, input) => {
  const m = input.machineId;
  requireRole(caller, "operate", m);
  await service.db.transaction(team, (tx) => known(tx, m));
  const reading = await readLogin(service, team, m);
  const { resumed, status } = await service.db.transaction(team, (tx) => resume(run(service, team, tx), m, nameOf(caller), reading));
  return {
    resumed,
    status,
    next: "Queued tasks start as slots allow. If the limit is still there, the breaker trips again on the next failures.",
  };
});

const nameOf = (caller: Caller) => caller.name;
