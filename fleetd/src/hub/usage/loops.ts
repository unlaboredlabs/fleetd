import type { Hub } from "../api/hub.ts";
import { startApprovals } from "../approvals/serve.ts";
import { startDoctor } from "../doctor/loops.ts";
import { leads } from "../leads/index.ts";
import { leadWiring } from "../leads/ports.ts";
import { queuePorts } from "../leads/seams.ts";
import { threadOf } from "../leads/records.ts";
import { leadLogin, runningLogin } from "../leads/usage.ts";
import { statusInputs } from "../status/rows.ts";
import { registerLeadCalls } from "./calls.ts";
import { start as noteRuns } from "./last_test.ts";
import { usage } from "./wire.ts";

/**
 * Starts this module's loops (Rust: usage::wire::start); each stops on `hub.shutdown`: usage's replay and follower,
 * and approvals' (its `approvals.serve`). The doctor's 15-minute run is the doctor area's. Usage also answers the
 * write queue's and the leads area's hooks: a thread's hold, waiting for it to clear, a lead's park, and the pause on
 * the login a project's lead runs on (hooks.rs `usage_gate`), for its digest and its start; and the status rows' pause.
 */
export function start(hub: Hub): void {
  void usage(hub).serve(hub.shutdown.signal);
  noteRuns(hub);
  registerLeadCalls(hub);
  wireUsage(hub);
  startApprovals(hub);
  startDoctor(hub);
}

export function wireUsage(hub: Hub): void {
  const u = usage(hub);
  const ports = queuePorts(hub);
  const hold = (thread: { machineId: string; threadId: string }) => u.hold(thread);
  const whenClear = (thread: { machineId: string; threadId: string }) => u.whenClear(thread, hub.shutdown.signal);
  ports.usageHold = hold;
  ports.whenClear = whenClear;
  // A lead's wake (an agent's result) waits with it: sent into a refusal, what it says would never be told.
  const hooks = leadWiring(hub).hooks;
  hooks.usageHold = hold;
  hooks.whenClear = whenClear;
  leads(hub).parkedOf = (thread) => u.parkedOf(thread);
  hooks.usageGate = (r, runMachine, model, payer) => {
    const m = runMachine ?? leads(hub).runMachineOf(r) ?? r.machineId;
    // A turn with its own payer goes on their login (leads/payer.ts), whatever the running thread is on.
    const lead = model === undefined && payer === undefined && !leads(hub).records.handingOff(r) && leads(hub).records.leadGet(r);
    if (lead && !lead.removed && threadOf(lead).machineId === m) return u.gateFor(m, runningLogin(hub, threadOf(lead)).account);
    return u.gateFor(m, leadLogin(hub, r, m, model, payer).account);
  };
  statusInputs(hub).usageGate = (machineId, account) => u.gateFor(machineId, account);
}
