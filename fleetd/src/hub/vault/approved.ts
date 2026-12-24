// An approved command (`gated_run`) that names a bot's Vault variable kept for the orders that name it: no file on
// the node holds that one, so its value goes with the run. Once a person approved the card (which shows the
// variable's name, the command and the computer), the hub looks the name up in the Vault itself, by the rule delivery
// follows (deliver.ts `reaching`): only a variable that reaches the command's own bot. It is sealed to the run
// machine's key for that one run (shared/gated_secret.ts) and put in the frame to the node, nowhere else: not in the
// request, its outcome, a notification or a log. A variable every agent gets is read from the bot's file, as before.
import type { ProjectRef } from "../../shared/contracts.ts";
import { sealForRun, VAULT_ENV_KEY } from "../../shared/gated_secret.ts";
import { CAP_GATED_SEALED } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import type { ApprovedRun, SecretEnv as RunEntry } from "../approvals/ports.ts";
import { nodePort } from "../link/node_port.ts";
import { store } from "../store/hub_store.ts";
import { reaching } from "./deliver.ts";
import { vault } from "./index.ts";
import { namedOnly } from "./share.ts";

/** The entry's variable when the Vault keeps it for the orders that name it and it reaches `r`. */
const kept = (hub: Hub, r: ProjectRef, name: string | undefined) => {
  const row = name === undefined ? undefined : reaching(hub, r).get(name);
  return row && namedOnly(row) ? row : undefined;
};

/**
 * `env` as the run's node gets it: each entry naming such a variable carries its value sealed for this run. A string:
 * why the command isn't run, nothing sent.
 */
export function sentWithRun(hub: Hub, run: ApprovedRun, env: RunEntry[]): (RunEntry & { sealed?: string })[] | string {
  const vt = vault(hub);
  const m = run.machineId;
  const out: (RunEntry & { sealed?: string })[] = [];
  for (const e of env) {
    const row = e.secretKey === VAULT_ENV_KEY ? kept(hub, run.project, e.envName) : undefined;
    if (!row) {
      out.push(e);
      continue;
    }
    const envName = row.envName!;
    if (vt.keys.locked) return `fleetd's vault is locked, so ${envName} can't be read: unlock it, then ask for the approval again`;
    if (!nodePort(hub).can(m, CAP_GATED_SEALED)) {
      return `fleetd on ${m} is too old to take ${envName}, which is kept for the orders that name it: update fleetd on ${m}, then ask for the approval again`;
    }
    const box = store(hub).machineGet(m)?.boxPubKey;
    if (!box) return `${m} takes no secrets, so ${envName} wasn't sent`;
    const value = vt.store.open(row).value ?? "";
    out.push({ ...e, sealed: sealForRun(new Uint8Array(Buffer.from(box, "base64")), { requestId: run.requestId, argv: run.argv, cwd: run.cwd, name: e.name, envName }, value) });
    vt.used({
      atMs: hub.clock.now(),
      itemId: row.itemId,
      action: "deliver",
      outcome: "ok",
      machineId: m,
      projectId: run.project.projectId,
      ...(run.person ? { personId: run.person.personId } : {}),
      ...(run.order !== undefined ? { workstreamId: run.order } : {}),
      data: { label: row.label, kind: row.kind, names: [envName], host: m, via: "gated_run" },
    });
  }
  return out;
}

/**
 * What a lead is told when the node didn't run its command for want of a secret (`error`) and that entry means such a
 * variable under another key: the entry that reads it. Undefined: nothing to add.
 */
export function keptHint(hub: Hub, r: ProjectRef, env: RunEntry[], error: string): string | undefined {
  for (const e of env) {
    if ((e.secretKey === VAULT_ENV_KEY && e.envName !== undefined) || !error.includes(`secret ${e.secretKey} was never delivered`)) continue;
    const name = [e.envName, e.name].find((n) => kept(hub, r, n) !== undefined);
    if (name === undefined) continue;
    const entry = { name: e.name, secretKey: VAULT_ENV_KEY, envName: name };
    return `${name} is this bot's Vault variable kept for the orders that name it: no file on the computer holds it. Replace that secretEnv entry with ${JSON.stringify(entry)} and ask again`;
  }
  return undefined;
}
