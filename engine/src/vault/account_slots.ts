import type { ClaudeAccount } from "fleetd/contracts";
import { accountKey, accountOf, newAccountId, type Setup } from "fleetd/hub/claude_accounts/setup";
import { ToolError } from "fleetd/shared/errors";
import { CAP_ACCOUNT_SLOTS } from "fleetd/shared/node_link";
import type { Tx } from "../area.ts";
import { machineLink } from "../link/area.ts";

export const ACCOUNT_SLOTS = "vault.account_slots";
/** How long a started sign-in waits for its code (the hub's own wait is 10 minutes), the whole life of the computer it
 * runs on, and how long its start has to answer (the computer comes up and the program prints its link). Tests shorten
 * them. */
export const LOGIN = { waitMs: 10 * 60_000, boxMs: 12 * 60_000, startMs: 120_000 };
type Target = { add?: true; accountId?: string };

export function ownAccount(personId: string, key: string): ClaudeAccount {
  if (key === personId) return { kind: "person", personId };
  if (!accountOf(personId, key)) throw new ToolError("invalid", "That isn't one of your accounts.");
  return { kind: "person", personId, accountId: key };
}

export function named(setup: Setup, person: string, id?: string): ClaudeAccount {
  return id === undefined ? setup.accountsOf(person)[0] ?? ownAccount(person, person) : ownAccount(person, id);
}

export async function connect(tx: Tx, setup: Setup, person: string, input: Target, machines: string[]): Promise<string> {
  if (input.add && input.accountId !== undefined) throw new ToolError("invalid", "Give add or accountId, not both.");
  const key = accountKey(named(setup, person, input.accountId));
  const existing = setup.subscriptions.has(key);
  if (key !== person && !existing) throw new ToolError("invalid", "That isn't one of your accounts.");
  if (existing && key === person && !input.add) return key;
  const capable = (await Promise.all(machines.map(machine => machineLink(tx, machine)))).every(link => link?.capabilities.includes(CAP_ACCOUNT_SLOTS));
  if (capable) return input.add || !existing ? newAccountId(person) : key;
  if (input.add || key !== person) throw new ToolError("invalid", "Update fleetd on this computer to connect another account.");
  return key;
}

export type Pending = { machine: string; slot: string; attempt: string | null };

export async function begin(tx: Tx, provider: string, person: string, machine: string, slot: string, until: number, attempt: string = crypto.randomUUID()): Promise<Pending> {
  await tx`insert into model_signin_on (provider, person_id, machine_id, until_ms, account, attempt) values (${provider}, ${person}, ${machine}, ${until}, ${slot}, ${attempt})
    on conflict (team_id, provider, person_id) do update set machine_id = excluded.machine_id, until_ms = excluded.until_ms, account = excluded.account, attempt = excluded.attempt`;
  return { machine, slot, attempt };
}

export async function waiting(tx: Tx, provider: string, person: string, now: number, starting = false): Promise<Pending | undefined> {
  const [row] = await tx<(Pending & { until_ms: string })[]>`select machine_id as machine, coalesce(account,person_id) as slot, attempt, until_ms from model_signin_on
    where provider = ${provider} and person_id = ${person}`;
  if (row && Number(row.until_ms) < now) {
    if (starting) return;
    throw new ToolError("invalid", `Your sign-in on ${row.machine} waited too long.`, "Try again.");
  }
  return row;
}

/** Its page came: the code is waited for from now on, however long the machine took to get Claude Code. */
export async function pageCame(tx: Tx, provider: string, person: string, pending: Pending, until: number) {
  const kept = await tx`update model_signin_on set until_ms = ${until} where provider = ${provider} and person_id = ${person} and attempt is not distinct from ${pending.attempt} returning 1`;
  if (!kept.length) throw new ToolError("invalid", "This sign-in has been replaced. Start it again.");
}

export async function completed(tx: Tx, provider: string, person: string, pending: Pending) {
  const gone = await tx`delete from model_signin_on where provider = ${provider} and person_id = ${person} and attempt is not distinct from ${pending.attempt} returning 1`;
  if (!gone.length) throw new ToolError("invalid", "This sign-in has been replaced. Start it again.");
}
