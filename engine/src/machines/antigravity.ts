// antigravity_status (the hub's hub/machine_setup/tools.ts): where Google is connected, for the apps' Providers page and
// the model pickers, for anyone who reads the machines. Each machine that runs agents and signs Antigravity in from the
// app, and whether it is: fleetd's computers (`hosted`) from the plan the asker's own sign-in was kept with
// (src/vault/kept_signins.ts), read here so a sign-in on any instance shows at once; a machine of the team's from its
// node's own check (`antigravity_status`, which starts nothing), asked at most once a minute by each instance. Then
// where the team's Gemini key is held (../vault/gemini_tools.ts); `keyIn` stays empty for compatibility because a bot's
// GEMINI_API_KEY reaches its shell commands only, never Antigravity's login.
import type { AntigravityMachine, AntigravityStatusOutput } from "fleetd/contracts";
import type { NodeActionResult } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { allows, isHuman, type Outside, outside, together } from "../area.ts";
import { links } from "../link/area.ts";
import { geminiKey } from "../vault/claude_accounts.ts";
import { planOf } from "../vault/kept_signins.ts";
import { CHECKED_MS, checked, keyOf, type Seen } from "./agy_checked.ts";
import { machineEntries } from "./roles.ts";

/** The node's own check waits 30 s for agy to answer (the hub's AGY_STATUS_WAIT_SEC). */
const WAIT_SEC = 40;

export const antigravityStatus: Outside<"antigravity_status"> = outside<"antigravity_status">(async ({ service, team, caller, clock }) => {
  const { entries, teamKey, hostedPlan } = await service.db.transaction(team, async (tx) => {
    // The plan the asker's own sign-in on fleetd's computers was kept with (src/vault/kept_signins.ts): each person
    // signs in for their own work there, so one person's isn't another's.
    const person = isHuman(caller) ? caller.person?.personId : undefined;
    const [allEntries, teamKey, hostedPlan] = await together(
      machineEntries(tx, clock),
      geminiKey(tx),
      person === undefined ? Promise.resolve(undefined) : planOf(tx, "google", person),
    );
    const entries = allEntries.filter((e) => e.roles.includes("agents") && e.antigravityLogin && allows(caller, "read", e.machineId));
    return { entries, teamKey, hostedPlan };
  });
  const now = clock.now();
  const machines = await Promise.all(
    entries.map(async ({ machineId }): Promise<AntigravityMachine> => {
      if (machineId === RUNNER_ID) return { machineId, checked: true, ...(hostedPlan !== undefined ? { signedIn: hostedPlan } : {}) };
      const kept = checked(service).get(keyOf(team, machineId));
      if (kept !== undefined && now - kept.at < CHECKED_MS) return { machineId, checked: true, ...(kept.signedIn !== undefined ? { signedIn: kept.signedIn } : {}) };
      let said: NodeActionResult;
      try {
        said = (await links(service).request(team, machineId, { t: "node_action", id: "", action: "antigravity_status" }, { waitSec: WAIT_SEC })) as unknown as NodeActionResult;
      } catch {
        return { machineId, checked: false };
      }
      // A node too old to know the action says so: it didn't say.
      if (!said.ok) return { machineId, checked: false };
      const seen: Seen = { at: now, ...(said.signed_in !== undefined ? { signedIn: said.signed_in } : {}) };
      checked(service).set(keyOf(team, machineId), seen);
      return { machineId, checked: true, ...(seen.signedIn !== undefined ? { signedIn: seen.signedIn } : {}) };
    }),
  );
  return { machines, keyIn: [], ...(teamKey ? { teamKey } : {}) } satisfies AntigravityStatusOutput;
});
