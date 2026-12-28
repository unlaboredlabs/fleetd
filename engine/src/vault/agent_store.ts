// `vault_store` (the hub's vault/agent_store.ts): an agent saves a secret it holds as a variable of its bot. fleetd's
// tool server in the agent's session reads the agent's file (on fleetd's computers as on a person's own machine), asks
// here for the team's box key (a call with no `sealed`, which stores nothing), seals the value to it and sends that.
// The service opens it with the team's box key, saves a secret variable of the caller's bot with no ask, through
// saveItem (its audit row names the task, its events, its delivery to the bot's machines), and answers the name and
// fingerprint. No call hands the value to an agent: only a person reveals it, on their own device. A variable of that
// name is never replaced, no name that runs code in later sessions (LD_PRELOAD, BASH_ENV, GIT_SSH_COMMAND) is taken,
// and the value is in no row but the sealed item. The name's and the value's rules are the hub's, imported
// (fleetd/hub/vault/fields), so both ends work the value out of the file's bytes the same way.
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { checkStoreName, storedValue } from "fleetd/hub/vault/fields";
import { ToolError } from "fleetd/shared/errors";
import type { Caller, Service } from "../area.ts";
import type { Viewer } from "./access.ts";
import { personFor } from "./fills.ts";
import { openRawToHub, saveItem } from "./items.ts";
import { select, vaultOf } from "./store.ts";
import { boxPublicKey } from "./team_keys.ts";

type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** `vault_store`: the team's box key without `sealed`; with it, the value saved as a secret variable of the bot. */
const store: LeadCallHandler = (service, team, caller, call) =>
  service.db.transaction(team, async (tx) => {
    const agent = caller.agent;
    if (agent.kind !== "task" && agent.kind !== "lead") {
      throw new ToolError("forbidden", "vault_store is an agent's: a person saves variables in the app.", "Settings › Vault, or the bot's Vault tab.");
    }
    const name = String(call.name ?? "");
    checkStoreName(name);
    const r = caller.projectRef;
    // Two stores of one name at once, on two instances: the second waits, then sees the first's and is refused.
    await tx`select pg_advisory_xact_lock(hashtextextended(current_setting('fleetd.team') || ' vault store ' || ${r.machineId} || '/' || ${r.projectId} || ' ' || ${name}, 0))`;
    const have = await select(tx, "kind = 'env' and scope = 'project' and machine_id = $1 and project_id = $2 and env_name = $3", [r.machineId, r.projectId, name]);
    if (have.length > 0) {
      throw new ToolError("invalid", `This bot has a variable ${name} already.`, "Store it under another name; only a person replaces or deletes a variable.");
    }
    if (call.sealed === undefined) return { name, sealTo: await boxPublicKey({ tx, service }) };
    // The file's bytes as the agent's tool server read them.
    const bytes = await openRawToHub({ tx, service }, String(call.sealed));
    let value: string;
    try {
      value = storedValue(bytes);
    } finally {
      bytes.fill(0);
    }
    const taskId = agent.kind === "task" ? agent.taskId : undefined;
    const { personId, workstreamId } = await personFor(tx, taskId);
    // Saved as the agent's, on behalf of whose work it is (so they may reveal it), allowed only this bot's machine.
    const key = taskId ?? "lead";
    const v: Viewer = {
      caller: { keyId: key, name: key, prefix: "", grants: [{ role: "operate", machines: [r.machineId] }], createdAt: new Date(0).toISOString() } as Caller,
      ...(personId !== undefined ? { person: personId } : {}),
      admin: false,
      human: false,
      system: true,
    };
    const note = typeof call.note === "string" ? call.note.slice(0, 300) : undefined;
    const row = await saveItem(
      { ...(await vaultOf({ tx, service })), clock: service.clock, v },
      {
        kind: "env",
        scope: "project",
        machineId: r.machineId,
        projectId: r.projectId,
        envName: name,
        secret: true,
        fields: { value },
        agent: { ...(taskId !== undefined ? { taskId } : {}), ...(workstreamId !== undefined ? { workstreamId } : {}), ...(note !== undefined ? { note } : {}) },
      },
    );
    return { name, itemId: row.itemId, fingerprint: row.meta.fingerprint ?? "", bytes: row.meta.bytes ?? 0 };
  });

export const LEAD_CALLS: Readonly<Record<"vault_store", LeadCallHandler>> = { vault_store: store };
