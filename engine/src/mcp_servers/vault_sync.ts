// An MCP server's values from the team's vault (`kind: "vault"`) on its machines (the hub's
// hub/mcp_servers/vault_sync.ts): the service opens each item under the team's vault key, seals its value to every
// machine that runs the server (a bot's machine, and the hosted one while an agent of the bot is on fleetd's computers:
// ./on_hosted.ts; for the team's, every machine with a box key) and hands it to that node's `mcp_secrets`, keeping the
// server's other secrets there, as an app's typed secret reaches it. The hosted machine answers `mcp_secrets` too, so
// fleetd's computers get the value the same way. The rules (which items a server may use, the value an item gives, what
// the row keeps, each sealing's audit row) are the package's (fleetd/hub/mcp_servers/vault_values), never a copy.
//
// What changes in the service: the hub's minute loop is a job per team (`mcp_servers.vault`), added by a save that
// keeps a vault value and repeating while any server has one. No transaction is open while a node answers: the items
// are read and opened in one short transaction, the nodes are called, and the row is written in another under its
// lock, only when no save came in between. The audit rows go in that last one. A value is never logged or kept.
import type { McpSealedOn, McpServer, McpValue } from "fleetd/contracts";
import { keptVaultValue, vaultAudit, vaultProblem, vaultSetOf, vaultValue } from "fleetd/hub/mcp_servers/vault_values";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import type { NewAudit } from "fleetd/hub/vault/audit_entry";
import type { ItemRow } from "fleetd/hub/vault/item";
import { addJob, outsideJob, type Service, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { used } from "../vault/access.ts";
import { get as itemGet, open as itemOpen, vaultOf } from "../vault/store.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { hostedKey, hostedServers } from "./on_hosted.ts";
import { ports } from "./ports.ts";
import { botServers, canonical, get, list, type McpField, put, secretScope, valuesOf } from "./store.ts";
import { CAP_MCP_SERVERS } from "fleetd/hub/mcp_servers/rules";

export const VAULT_JOB = "mcp_servers.vault";
const VAULT_EVERY_SECONDS = 60;

const key = (field: McpField, name: string) => `${field}\u0000${name}`;
const vaulted = (s: McpServer) => valuesOf(s).some(([, v]) => v.kind === "vault");

type Want = { field: McpField; v: McpValue; item: ItemRow | undefined; value: string | undefined; problem: string | undefined; fp: string | undefined };

/** Each vault value of `s` as it should be on the machines: its item, its value or why there is none. */
async function wanted(tx: Tx, service: Service, s: McpServer): Promise<Want[]> {
  const vt = await vaultOf({ tx, service });
  const out: Want[] = [];
  for (const [field, v] of valuesOf(s)) {
    if (v.kind !== "vault") continue;
    const item = v.itemId ? await itemGet(tx, v.itemId) : undefined;
    let problem = vaultProblem(s.scope, item, v.field);
    let value: string | undefined;
    if (problem === undefined && item) {
      try {
        value = vaultValue(item.kind, itemOpen(vt, item) as Record<string, string>, v.field, v.prefix);
        if (value === undefined) problem = `${item.label} has no ${item.kind === "env" ? "value" : "password"}.`;
      } catch {
        // An item that doesn't open under the team's key: the machines keep what they hold.
        out.push({ field, v, item, value: undefined, problem: undefined, fp: undefined });
        continue;
      }
    }
    out.push({ field, v, item, value, problem, fp: value === undefined ? undefined : fingerprintOf(value) });
  }
  return out;
}

/** Each machine's box key of the machines `s` runs on: its bot's, or for the team's every machine with one. */
async function machinesOf(service: Service, team: string, s: McpServer): Promise<[string, Uint8Array][]> {
  const { machines } = ports(service);
  // A bot's agents on fleetd's computers run on the hosted machine: its servers' values go there while one is there,
  // and back after (`syncVault`'s `hosted`).
  const ids = s.scope.kind === "project" ? [...new Set([s.scope.machineId, RUNNER_ID])] : await machines.ids(team);
  const out: [string, Uint8Array][] = [];
  for (const m of ids) {
    const k = await machines.boxKey(team, m);
    const pub = k ? new Uint8Array(Buffer.from(k, "base64")) : undefined;
    if (pub && pub.length === 32) out.push([m, pub]);
  }
  return out;
}

/**
 * Brings `s`'s vault values up to date on every machine that runs it; the server as saved after. `hosted`: a bot's
 * server an agent of the bot on the hosted machine gets now (./on_hosted.ts), read when not given; while not, the
 * hosted machine gives back what it holds of them.
 */
export async function syncVault(service: Service, team: string, s: McpServer, hosted?: boolean): Promise<McpServer> {
  if (!vaulted(s)) return s;
  const { machines, box } = ports(service);
  const [wants, there] = await service.db.transaction(team, async (tx) => [
    await wanted(tx, service, s),
    hosted ?? (s.scope.kind === "project" && (await forEveryBot(tx, "whether the server's bot has work on fleetd's computers", () => hostedServers(tx))).has(hostedKey(s.scope, s.name))),
  ] as const);
  const held = new Map<string, McpSealedOn[]>(wants.map((w) => [key(w.field, w.v.name), [...(w.v.sealedOn ?? [])]]));
  const audits: NewAudit[] = [];
  let changed = false;
  for (const [m, pub] of await machinesOf(service, team, s)) {
    if (!(await machines.linked(team, m)) || !(await machines.can(team, m, CAP_MCP_SERVERS))) continue;
    const on = (w: Want) => (w.v.sealedOn ?? []).find((x) => x.machineId === m);
    // Sealed again: a value the machine doesn't hold as it is now. Taken back: one with a problem it still holds, and
    // on the hosted machine a guest bot's server none of its agents there gets now. A bot that lives on the hosted
    // machine is no guest there: its own servers' values stay.
    const away = m === RUNNER_ID && s.scope.kind === "project" && s.scope.machineId !== RUNNER_ID && !there;
    const send = away ? [] : wants.filter((w) => w.value !== undefined && on(w)?.fingerprint !== w.fp);
    const drop = wants.filter((w) => (away || w.problem !== undefined) && on(w) !== undefined);
    if (send.length === 0 && drop.length === 0) continue;
    const resent = new Set([...send, ...drop].map((w) => key(w.field, w.v.name)));
    const keep = valuesOf(s)
      .filter(([f, x]) => x.kind !== "plain" && !resent.has(key(f, x.name)) && (x.sealedOn ?? []).some((y) => y.machineId === m))
      .map(([field, x]) => ({ field, name: x.name }));
    const set = send.map((w) => ({ field: w.field, name: w.v.name, sealed: Buffer.from(box.sealTo(pub, new TextEncoder().encode(w.value))).toString("base64") }));
    const atMs = service.clock.now();
    try {
      const out = await machines.sessionCall(team, m, { op: "mcp_secrets", scope: secretScope(s.scope), server: s.name, set, keep });
      const prints = (out.secrets as { field: McpField; name: string; fingerprint: string }[] | undefined) ?? [];
      for (const w of [...send, ...drop]) {
        const k = key(w.field, w.v.name);
        const fp = prints.find((p) => p.field === w.field && p.name === w.v.name)?.fingerprint;
        const rest = (held.get(k) ?? []).filter((x) => x.machineId !== m);
        held.set(k, fp === undefined ? rest : [...rest, { machineId: m, fingerprint: fp }].sort((a, b) => (a.machineId < b.machineId ? -1 : 1)));
      }
      for (const w of send) audits.push(vaultAudit(w.item!, m, s.scope, s.name, atMs));
      changed = true;
    } catch (e) {
      console.warn(`mcp_servers: ${team}: vault values of ${s.name} not sealed on ${m}: ${(e as Error).message}`);
      for (const w of send) audits.push(vaultAudit(w.item!, m, s.scope, s.name, atMs, (e as Error).message.slice(0, 300)));
    }
  }
  const kept = (field: McpField, list: McpValue[] | undefined) =>
    (list ?? []).map((x) => {
      if (x.kind !== "vault") return x;
      const w = wants.find((y) => y.field === field && y.v.name === x.name);
      return keptVaultValue(vaultSetOf(x), w?.item, held.get(key(field, x.name)) ?? [], w?.problem);
    });
  const next: McpServer = { ...s, env: kept("env", s.env), headers: kept("header", s.headers) };
  if (!changed && audits.length === 0 && JSON.stringify(next) === JSON.stringify(s)) return s;
  return service.db.transaction(team, async (tx) => {
    for (const a of audits) await used({ tx, clock: service.clock }, a);
    // Saved over the row as it is now, so a renewal or a save while the nodes answered isn't undone.
    const now = await get(tx, s.scope, s.name, true);
    if (now === undefined || JSON.stringify(canonical(now)) !== JSON.stringify(canonical(s))) return now ?? s;
    if (JSON.stringify(next) !== JSON.stringify(s)) await put(tx, next);
    return next;
  });
}

/** The vault job, once per team: whoever saves a vault value calls it. */
export async function ensureVaultSync(tx: Tx): Promise<void> {
  const [found] = await tx`select 1 from jobs where kind = ${VAULT_JOB} limit 1`;
  if (!found) await addJob(tx, VAULT_JOB, {}, VAULT_EVERY_SECONDS);
}

/**
 * `mcp_servers.vault`: every server's vault values, each minute while any server has one, so a changed or deleted
 * item and a machine that was offline at the save reach the nodes without a save. It holds no transaction while a
 * node answers; run again, it only seals what is still missing.
 */
export const vaultJob = outsideJob(async ({ service, team }) => {
  const [servers, hosted] = await service.db.transaction(team, async (tx) => {
    const all = [...(await list(tx, { kind: "global" })), ...(await botServers(tx))].filter(vaulted);
    return [all, all.some((s) => s.scope.kind === "project") ? await hostedServers(tx) : new Set<string>()] as const;
  });
  for (const s of servers) {
    try {
      await syncVault(service, team, s, hosted.has(hostedKey(s.scope, s.name)));
    } catch (e) {
      console.warn(`mcp_servers: ${team}: vault values of ${s.name} not synced: ${(e as Error).message}`);
    }
  }
  if (servers.length > 0) await service.db.transaction(team, (tx) => addJob(tx, VAULT_JOB, {}, VAULT_EVERY_SECONDS));
});
