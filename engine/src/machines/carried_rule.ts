// What a bot's own computer alone holds that its agents take to fleetd's computers when its node seals it again
// (../vault/carried.ts), also read during placement: kept apart so placement doesn't load the link's machinery.
import type { McpServer } from "fleetd/contracts";
import { CAP_BOT_SECRETS_RESEAL } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../area.ts";
import { forBot, isOauthToken, serversFor, valuesOf } from "../mcp_servers/store.ts";
import { liveSince } from "../tasks/executor/store.ts";

export { CAP_BOT_SECRETS_RESEAL };

/** The targets of the variables carried from a bot's computer, in `vault_deliveries`. */
export const CARRIED = "carried:";

/** A variable of a bot saved on its computer before the vault kept them: a secret sealed to that computer alone. */
export type OnlyThere = { name: string; kind: "secret" | "plain"; value: string | null; fingerprint: string | null };

/** Whether machine `m`'s node said, as it last linked, that it seals a bot's variables and keys again. */
export async function reseals(tx: Tx, m: string): Promise<boolean> {
  const [link] = await tx<{ capabilities: string[] }[]>`select capabilities from machine_links where machine_id = ${m}`;
  return (link?.capabilities ?? []).includes(CAP_BOT_SECRETS_RESEAL);
}

/** Bot `r`'s variables only its computer holds: saved before the vault kept them, and not saved there since. */
export async function onlyThere(tx: Tx, r: { machineId: string; projectId: string }): Promise<OnlyThere[]> {
  return tx<OnlyThere[]>`
    select e.name, e.kind, e.value, e.fingerprint from project_env e where e.machine_id = ${r.machineId} and e.project_id = ${r.projectId}
      and not exists (select 1 from vault_items v where v.deleted_ms is null and v.kind = 'env' and v.scope = 'project'
        and v.machine_id = e.machine_id and v.project_id = e.project_id and v.env_name = e.name)
    order by e.name collate "C"`;
}

/**
 * In a bot's carried target, besides its variables by name: a key of one of the workspace's servers carried for it
 * (`key/<server>/<field>/<name>`), taken back once no agent there gets the server; and what its computer refused to seal
 * again (`refused/<what it lacks>`, ../vault/carried.ts), its fingerprint as it was asked for. Neither is a variable.
 */
export const KEY = "key/";
export const REFUSED = "refused/";
export const keyId = (server: string, field: string, name: string) => `${server}/${field}/${name}`;
/** Whether a carried row is one of the bot's variables: a variable's name has no `/`. */
export const isVariable = (id: string) => !id.includes("/");

/** The targets of bot `r`'s variables carried to the hosted machine, in `vault_deliveries`. */
export const carriedTarget = (r: { machineId: string; projectId: string }) => `${CARRIED}${r.machineId}/${r.projectId}`;

/** A server's keys typed in the app: not from the vault, not a sign-in's token. */
export const typed = (s: McpServer) => valuesOf(s).filter(([f, v]) => v.kind === "secret" && !isOauthToken(s, f, v));

/** The fingerprint of what machine `m` holds of a value, by its `sealedOn`. */
export const on = (sealedOn: { machineId: string; fingerprint: string }[] | undefined, m: string) => (sealedOn ?? []).find((x) => x.machineId === m)?.fingerprint;

/** What the hosted machine lacks of a bot, that only its computer can seal again: `what` names it (a variable, or an MCP
 * server with a key typed in the app), `id` is how a refusal of it is on record, `print` its fingerprint there. */
export type Lack = { what: string; id: string; print: string };

/** What of bot `r` only its computer can seal again for the hosted machine and the hosted machine lacks as it is now. */
export async function lacking(tx: Tx, r: { machineId: string; projectId: string }): Promise<Lack[]> {
  const held = new Map(
    (await tx<{ item_id: string; fingerprint: string | null }[]>`
      select item_id, fingerprint from vault_deliveries where machine_id = ${RUNNER_ID} and target = ${carriedTarget(r)} and error is null`).map((d) => [d.item_id, d.fingerprint]),
  );
  const out: Lack[] = [];
  for (const e of await onlyThere(tx, r)) {
    if (e.kind === "secret" && e.fingerprint !== null && held.get(e.name) !== e.fingerprint) out.push({ what: e.name, id: e.name, print: e.fingerprint });
  }
  for (const s of await serversFor(tx, r)) {
    if (!s.enabled || !forBot(s, r) || (s.scope.kind === "project" && s.scope.machineId === RUNNER_ID)) continue;
    for (const [field, v] of typed(s)) {
      const home = on(v.sealedOn, r.machineId);
      if (home !== undefined && on(v.sealedOn, RUNNER_ID) !== home) out.push({ what: s.name, id: `mcp/${keyId(s.name, field, v.name)}`, print: home });
    }
  }
  return out;
}

/**
 * What of `lacks` (by default, what bot `r` lacks now) its computer refused to seal again, as it is now, since it last
 * linked: the first, by what it names. A new link, or the value saved again, asks it again.
 */
export async function refusedThere(tx: Tx, r: { machineId: string; projectId: string }, lacks?: Lack[]): Promise<string | undefined> {
  const live = await liveSince(tx, r.machineId);
  if (live === undefined) return undefined;
  const rows = await tx<{ item_id: string; fingerprint: string | null }[]>`
    select item_id, fingerprint from vault_deliveries
      where machine_id = ${RUNNER_ID} and target = ${carriedTarget(r)} and item_id like ${`${REFUSED}%`} and at_ms >= ${live.sinceMs}`;
  if (rows.length === 0) return undefined;
  const refused = new Map(rows.map((d) => [d.item_id.slice(REFUSED.length), d.fingerprint]));
  return (lacks ?? (await lacking(tx, r))).find((l) => refused.get(l.id) === l.print)?.what;
}
