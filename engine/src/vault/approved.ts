// An approved command (`gated_run`) that names a bot's Vault variable kept for the orders that name it (the hub's
// vault/approved.ts): no file on a machine holds that one, so its value goes with the run. Once a person approved
// the card (which shows the variable's name, the command and the computer), the name is looked up in the Vault itself,
// by the rule delivery follows (./deliver.ts `reachingOf`): only a variable that reaches the command's own bot.
//
// - A linked machine: the value is sealed to that machine's key for that one run (fleetd/shared/gated_secret) and put
//   in the frame to its node, nowhere else: not in the request, its outcome, a notification or a log.
// - fleetd's computers: the command is run by the host service, which reads the value here as it
//   starts the command (`readForRun`); no frame carries it.
//
// Each use is one `deliver` audit row (`via` "gated_run"). A variable every agent gets is read where it always was.
import type { ProjectRef } from "fleetd/contracts";
import type { ApprovedRun, SecretEnv } from "fleetd/hub/approvals/ports";
import type { ItemRow } from "fleetd/hub/vault/item";
import { namedOnly } from "fleetd/hub/vault/share";
import { ToolError } from "fleetd/shared/errors";
import { sealForRun, VAULT_ENV_KEY } from "fleetd/shared/gated_secret";
import { CAP_GATED_SEALED } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Run, Tx } from "../area.ts";
import { machineBoxKey } from "../link/area.ts";
import { used } from "./access.ts";
import { reachingOf } from "./deliver.ts";
import { open, vaultOf } from "./store.ts";

type At = Pick<Run, "tx" | "clock" | "service">;
/** The run a value is read for: its bot, its computer, and who approved it. */
type For = Pick<ApprovedRun, "project" | "machineId" | "order"> & { person?: { personId: string } };

/** The entry's variable when the Vault keeps it for the orders that name it and it reaches `r`. */
async function kept(tx: Tx, r: ProjectRef, name: string | undefined): Promise<ItemRow | undefined> {
  const row = name === undefined ? undefined : (await reachingOf(tx, r)).get(name);
  return row && namedOnly(row) ? row : undefined;
}

/** `row`'s value, opened for `run`, and the audit row of that use; a string: why it can't be read now. */
async function valueFor(at: At, run: For, row: ItemRow): Promise<{ value: string } | string> {
  const envName = row.envName as string;
  let value: string;
  try {
    value = open(await vaultOf(at), row).value ?? "";
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    return `fleetd's vault can't be read just now, so ${envName} wasn't sent: ask for the approval again in a minute`;
  }
  await used(at, {
    atMs: at.clock.now(),
    itemId: row.itemId,
    action: "deliver",
    outcome: "ok",
    machineId: run.machineId,
    projectId: run.project.projectId,
    ...(run.person ? { personId: run.person.personId } : {}),
    ...(run.order !== undefined ? { workstreamId: run.order } : {}),
    data: { label: row.label, kind: row.kind, names: [envName], host: run.machineId, via: "gated_run" },
  });
  return { value };
}

/**
 * `env` as the run's node gets it (the hub's `sentWithRun`): each entry naming such a variable carries its value sealed
 * for this run. A string: why the command isn't run, nothing sent. `capabilities`: what the machine's node can do. On
 * fleetd's computers nothing is added: the value is read where the command starts (`readForRun`).
 */
export async function sentWithRun(at: At, run: ApprovedRun, env: SecretEnv[], capabilities: readonly string[]): Promise<(SecretEnv & { sealed?: string })[] | string> {
  if (run.machineId === RUNNER_ID) return env;
  const m = run.machineId;
  const out: (SecretEnv & { sealed?: string })[] = [];
  for (const e of env) {
    const row = e.secretKey === VAULT_ENV_KEY ? await kept(at.tx, run.project, e.envName) : undefined;
    if (!row) {
      out.push(e);
      continue;
    }
    const envName = row.envName as string;
    if (!capabilities.includes(CAP_GATED_SEALED)) {
      return `fleetd on ${m} is too old to take ${envName}, which is kept for the orders that name it: update fleetd on ${m}, then ask for the approval again`;
    }
    const box = await machineBoxKey(at.tx, m);
    if (!box) return `${m} takes no secrets, so ${envName} wasn't sent`;
    const read = await valueFor(at, run, row);
    if (typeof read === "string") return read;
    out.push({ ...e, sealed: sealForRun(new Uint8Array(Buffer.from(box, "base64")), { requestId: run.requestId, argv: run.argv, cwd: run.cwd, name: e.name, envName }, read.value) });
  }
  return out;
}

/**
 * The value of the bot's variable `name` for an approved command this service runs itself, on fleetd's computers:
 * only one the Vault keeps for the orders that name it, that reaches the command's own bot. Undefined: no such
 * variable. Throws why it can't be read now.
 */
export async function readForRun(at: At, run: For, name: string): Promise<string | undefined> {
  const row = await kept(at.tx, run.project, name);
  if (!row) return undefined;
  const read = await valueFor(at, run, row);
  if (typeof read === "string") throw new Error(read);
  return read.value;
}

/**
 * What a lead is told when its command wasn't run for want of a secret (`error`) and that entry means such a variable
 * under another key (the hub's `keptHint`): the entry that reads it. Undefined: nothing to add.
 */
export async function keptHint(tx: Tx, r: ProjectRef, env: SecretEnv[], error: string): Promise<string | undefined> {
  for (const e of env) {
    if ((e.secretKey === VAULT_ENV_KEY && e.envName !== undefined) || !error.includes(`secret ${e.secretKey} was never delivered`)) continue;
    let name: string | undefined;
    for (const n of [e.envName, e.name]) if (name === undefined && (await kept(tx, r, n)) !== undefined) name = n;
    if (name === undefined) continue;
    const entry = { name: e.name, secretKey: VAULT_ENV_KEY, envName: name };
    return `${name} is this bot's Vault variable kept for the orders that name it: no file on the computer holds it. Replace that secretEnv entry with ${JSON.stringify(entry)} and ask again`;
  }
  return undefined;
}
