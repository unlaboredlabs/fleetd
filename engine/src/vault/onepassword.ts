// Each person's 1Password service account token (the hub's onepassword/index.ts). The token comes sealed to
// each machine's box key; the service relays each box to its node and keeps only the fingerprint it answers
// (`onepassword_tokens`), never a box or the token.
//
// At a task's launch the caller names the person whose work it is (`forTask`: the Claude accounts' rule) when they
// saved a token; the node gives their token to the session's fill_credential when its project and order have no
// `OP_SERVICE_ACCOUNT_TOKEN` of their own. A lead falls back on nobody's.
import type { ClaudeSealedOn, OnePasswordTest, OnePasswordToken, PersonId } from "fleetd/contracts";
import { CAP_ONEPASSWORD } from "fleetd/hub/onepassword/caps";
import { offline } from "fleetd/hub/link/node_errors";
import { ToolError } from "fleetd/shared/errors";
import { addJob, outsideJob, type Service, type Tx } from "../area.ts";
import { machineLink } from "../link/area.ts";
import { forgetSecret, type NodeSecret, type Seen, setup, type Whose, whoseForTask } from "./claude_accounts.ts";

export { CAP_ONEPASSWORD, CAP_ONEPASSWORD_CARDS } from "fleetd/hub/onepassword/caps";

/** The person's saved token, as the tools show it. */
export async function token(tx: Tx, person: PersonId, lock = false): Promise<OnePasswordToken | undefined> {
  const [row] = await tx<{ data: OnePasswordToken }[]>`select data from onepassword_tokens where person_id = ${person} ${lock ? tx`for update` : tx``}`;
  return row?.data;
}

/** What a save reads of the token's row first. */
export async function seenToken(tx: Tx, person: PersonId, lock = false): Promise<Seen> {
  const [row] = await tx<{ on: ClaudeSealedOn[]; version: string }[]>`select data -> 'sealedOn' as on, xmin::text || ctid::text as version
    from onepassword_tokens where person_id = ${person} ${lock ? tx`for update` : tx``}`;
  return row ?? { on: [] };
}

export async function putToken(tx: Tx, person: PersonId, t: OnePasswordToken): Promise<void> {
  await tx`insert into onepassword_tokens (person_id, data) values (${person}, ${t as never}::jsonb)
    on conflict (team_id, person_id) do update set data = excluded.data`;
}

/** The token's row goes, and with it what its searches found (./import.ts). */
export async function removeToken(tx: Tx, person: PersonId): Promise<void> {
  await tx`delete from onepassword_tokens where person_id = ${person}`;
  await tx`delete from vault_import_seen where person_id = ${person}`;
}

/** A Test's outcome, on the token as it is now (the hub's rule): one removed meanwhile keeps nothing. */
export async function putLastTest(tx: Tx, person: PersonId, test: OnePasswordTest): Promise<void> {
  await tx`update onepassword_tokens set data = data || jsonb_build_object('lastTest', ${test as never}::jsonb) where person_id = ${person}`;
}

/**
 * `whose` work's person, when their token is held on `machine`. A machine the team no longer records as holding it
 * may still have an old one on disk: no launch there names the person, so it is never used.
 */
async function theirs(tx: Tx, whose: Whose, machine: string): Promise<string | undefined> {
  if (!("person" in whose)) return undefined;
  const held = await token(tx, whose.person);
  return held?.sealedOn.some((s) => s.machineId === machine) ? whose.person : undefined;
}

/** The person whose token a task of `order`, launched on `machine`, falls back on: whoever started the order. */
export async function forTask(tx: Tx, order: string | undefined, machine: string): Promise<string | undefined> {
  return theirs(tx, await whoseForTask(tx, await setup(tx), order), machine);
}

/** Whether the machine's node is online and said `cap` in its hello. */
export async function nodeCan(tx: Tx, machineId: string, cap: string): Promise<"yes" | "too_old" | "offline"> {
  const link = await machineLink(tx, machineId);
  if (!link?.linked) return "offline";
  return link.capabilities.includes(cap) ? "yes" : "too_old";
}

/** The node can take the token: online and new enough. */
export async function nodeReady(tx: Tx, m: string): Promise<void> {
  const can = await nodeCan(tx, m, CAP_ONEPASSWORD);
  if (can === "offline") throw offline(m);
  if (can === "too_old") {
    throw new ToolError("invalid", `${m}'s node is too old to keep a 1Password token.`, `Update fleetd on ${m} and restart its node.`);
  }
}

export const tokenSecret = (personId: PersonId): NodeSecret => ({ call: (set) => ({ op: "onepassword_token", personId, ...set }), ready: nodeReady });

/** Each online node of `machines` forgets the person's token, asked with no transaction open. One offline keeps it unused, as on the hub. */
export const forgetOn = (at: { service: Service; team: string }, person: PersonId, machines: string[]): Promise<void> =>
  forgetSecret(at, tokenSecret(person), machines, `1Password token of ${person}`);

/** The job that has the nodes forget a person's token once its row is gone. */
export const FORGET_JOB = "vault.onepassword_forget";
type ForgetData = { person: PersonId; machines: string[] };

/**
 * A removed person's token is forgotten everywhere (people's FORGETS, the hub's `forgetPerson`): the row goes in
 * the removal's transaction, so no launch names them again, and the job has the nodes drop the token.
 */
export async function forgetPerson(tx: Tx, personId: PersonId): Promise<void> {
  const held = await token(tx, personId, true);
  if (!held) return;
  await removeToken(tx, personId);
  await addJob(tx, FORGET_JOB, { person: personId, machines: held.sealedOn.map((s) => s.machineId) } satisfies ForgetData);
}

/** `vault.onepassword_forget`: it holds no transaction while a node answers; run again, it only asks the nodes again. */
export const forgetJob = outsideJob(async (run, job) => {
  const { person, machines } = job.data as ForgetData;
  await forgetOn(run, person, machines);
});
