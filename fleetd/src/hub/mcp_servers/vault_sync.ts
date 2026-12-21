// An MCP server's vault values on its machines: the hub opens each item, seals its value to every machine that runs
// the server (a bot's machine, or for the team's every machine it knows a box key of) and hands it to that node's
// `mcp_secrets`, keeping the server's other secrets there. It runs after each save and each minute, so a changed item,
// a machine that was offline, or a deleted item (taken back, with the problem on the row) reach the nodes without a
// save. Each sealing is a vault_audit row; the value is never logged or kept.
import type { McpSealedOn, McpServer, McpValue } from "../../shared/contracts.ts";
import { seal } from "../../shared/sealed_box.ts";
import type { Hub } from "../api/hub.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import { store } from "../store/hub_store.ts";
import { fingerprintOf } from "../vault/fields.ts";
import { vault } from "../vault/index.ts";
import type { ItemRow } from "../vault/store.ts";
import { type McpField, mcpServers, secretScope, valuesOf } from "./index.ts";
import { canonical } from "./model.ts";
import { CAP_MCP_SERVERS } from "./rules.ts";
import { keptVaultValue, vaultAudit, vaultProblem, vaultSetOf, vaultValue } from "./vault_values.ts";

const VAULT_SYNC_CONCURRENCY = 16;

type PreloadedSync = {
  allMachines: [string, Uint8Array][];
  boxByMachine: Map<string, Uint8Array>;
  items: Map<string, ItemRow | undefined>;
  opened: Map<string, Record<string, string>>;
};

/** Each machine's box key, by id, of the machines a server runs on. */
function machinesOf(hub: Hub, s: McpServer, preloaded?: PreloadedSync): [string, Uint8Array][] {
  if (preloaded) {
    if (s.scope.kind === "project") {
      const k = preloaded.boxByMachine.get(s.scope.machineId);
      return k ? [[s.scope.machineId, k]] : [];
    }
    return preloaded.allMachines;
  }
  const all = store(hub).machinesList();
  if (s.scope.kind === "project") {
    const mid = s.scope.machineId;
    const k = all.find((x) => x.machineId === mid)?.boxPubKey;
    return k ? [[mid, new Uint8Array(Buffer.from(k, "base64"))]] : [];
  }
  const out: [string, Uint8Array][] = [];
  for (const x of all) {
    if (x.boxPubKey) out.push([x.machineId, new Uint8Array(Buffer.from(x.boxPubKey, "base64"))]);
  }
  return out;
}

type Want = { field: McpField; v: McpValue; item: ItemRow | undefined; value: string | undefined; problem: string | undefined; fp: string | undefined };

/** Brings `s`'s vault values up to date on every machine that runs it; the row as saved after. */
export async function syncVault(hub: Hub, s: McpServer, preloaded?: PreloadedSync): Promise<McpServer> {
  const vaulted = valuesOf(s).filter(([, v]) => v.kind === "vault");
  if (vaulted.length === 0) return s;
  const v = vault(hub);
  const getItem = (itemId: string): ItemRow | undefined => {
    if (!preloaded) return v.store.get(itemId);
    if (preloaded.items.has(itemId)) return preloaded.items.get(itemId);
    const got = v.store.get(itemId);
    preloaded.items.set(itemId, got);
    return got;
  };
  const openItem = (item: ItemRow): Record<string, string> => {
    if (!preloaded) return v.store.open(item);
    const hit = preloaded.opened.get(item.itemId);
    if (hit !== undefined) return hit;
    const plain = v.store.open(item);
    preloaded.opened.set(item.itemId, plain);
    return plain;
  };
  const wants: Want[] = vaulted.map(([field, val]) => {
    const item = val.itemId ? getItem(val.itemId) : undefined;
    let problem = vaultProblem(s.scope, item, val.field);
    let value: string | undefined;
    if (problem === undefined && item) {
      try {
        value = vaultValue(item.kind, openItem(item), val.field, val.prefix);
        if (value === undefined) problem = `${item.label} has no ${item.kind === "env" ? "value" : "password"}.`;
      } catch {
        // A locked vault or a lost key: the machines keep what they hold until it opens again.
        return { field, v: val, item, value: undefined, problem: undefined, fp: undefined };
      }
    }
    return { field, v: val, item, value, problem, fp: value === undefined ? undefined : fingerprintOf(value) };
  });
  const held = new Map<string, McpSealedOn[]>(wants.map((w) => [`${w.field}\u0000${w.v.name}`, [...(w.v.sealedOn ?? [])]]));
  const allValues = valuesOf(s);
  const sScope = secretScope(s.scope);
  type MachineWork = { m: string; box: Uint8Array; send: Want[]; drop: Want[]; keep: { field: McpField; name: string }[] };
  const work: MachineWork[] = [];
  for (const [m, box] of machinesOf(hub, s, preloaded)) {
    if (!linked(hub, m) || !nodeCan(hub, m, CAP_MCP_SERVERS)) continue;
    const on = (w: Want) => (w.v.sealedOn ?? []).find((x) => x.machineId === m);
    // Sealed again: a value the machine doesn't hold as it is now. Taken back: one with a problem it still holds.
    const send = wants.filter((w) => w.value !== undefined && on(w)?.fingerprint !== w.fp);
    const drop = wants.filter((w) => w.problem !== undefined && on(w) !== undefined);
    if (send.length === 0 && drop.length === 0) continue;
    const resent = new Set([...send, ...drop].map((w) => `${w.field}\u0000${w.v.name}`));
    const keep = allValues
      .filter(([f, x]) => x.kind !== "plain" && !resent.has(`${f}\u0000${x.name}`) && (x.sealedOn ?? []).some((y) => y.machineId === m))
      .map(([field, x]) => ({ field, name: x.name }));
    work.push({ m, box, send, drop, keep });
  }
  const results = await Promise.all(
    work.map(async ({ m, box, send, drop, keep }) => {
      const set = send.map((w) => ({ field: w.field, name: w.v.name, sealed: Buffer.from(seal(box, Buffer.from(w.value!, "utf8"))).toString("base64") }));
      const atMs = hub.clock.now();
      try {
        const out = await sessionCall(hub, m, { op: "mcp_secrets", scope: sScope, server: s.name, set, keep });
        const prints = (out.secrets as { field: McpField; name: string; fingerprint: string }[] | undefined) ?? [];
        return { m, send, drop, atMs, prints, error: undefined as string | undefined };
      } catch (e) {
        const msg = (e as Error).message;
        console.warn(`MCP vault values of ${s.name} not sealed on ${m}:`, msg);
        return { m, send, drop, atMs, prints: undefined, error: msg };
      }
    }),
  );
  let changed = false;
  for (const r of results) {
    if (r.prints !== undefined) {
      for (const w of [...r.send, ...r.drop]) {
        const key = `${w.field}\u0000${w.v.name}`;
        const fp = r.prints.find((p) => p.field === w.field && p.name === w.v.name)?.fingerprint;
        const rest = (held.get(key) ?? []).filter((x) => x.machineId !== r.m);
        held.set(key, fp === undefined ? rest : [...rest, { machineId: r.m, fingerprint: fp }].sort((a, b) => (a.machineId < b.machineId ? -1 : 1)));
      }
      for (const w of r.send) v.used(vaultAudit(w.item ?? v.store.get(w.v.itemId!)!, r.m, s.scope, s.name, r.atMs));
      changed = true;
    } else if (r.error !== undefined) {
      for (const w of r.send) v.used(vaultAudit(w.item ?? v.store.get(w.v.itemId!)!, r.m, s.scope, s.name, r.atMs, r.error.slice(0, 300)));
    }
  }
  const kept = (field: McpField, list: McpValue[] | undefined) =>
    (list ?? []).map((x) => {
      if (x.kind !== "vault") return x;
      const w = wants.find((y) => y.field === field && y.v.name === x.name)!;
      return keptVaultValue(vaultSetOf(x), w.item, held.get(`${field}\u0000${x.name}`) ?? [], w.problem);
    });
  const next: McpServer = { ...s, env: kept("env", s.env), headers: kept("header", s.headers) };
  if (!changed && JSON.stringify(next) === JSON.stringify(s)) return s;
  // Saved over the row as it is now, so a renewal or a save while the nodes answered isn't undone.
  const now = mcpServers(hub).get(s.scope, s.name);
  if (now === undefined || JSON.stringify(canonical(now)) !== JSON.stringify(canonical(s))) return now ?? s;
  mcpServers(hub).put(next);
  return next;
}

/** Every server's vault values, each minute. */
export async function syncAllVault(hub: Hub): Promise<void> {
  const servers = mcpServers(hub).withVaultValues();
  if (servers.length === 0) return;
  const allMachines: [string, Uint8Array][] = [];
  const boxByMachine = new Map<string, Uint8Array>();
  for (const x of store(hub).machinesList()) {
    if (!x.boxPubKey) continue;
    const key = new Uint8Array(Buffer.from(x.boxPubKey, "base64"));
    allMachines.push([x.machineId, key]);
    boxByMachine.set(x.machineId, key);
  }
  const preloaded: PreloadedSync = { allMachines, boxByMachine, items: new Map(), opened: new Map() };
  try {
    let next = 0;
    const workers = Array.from({ length: Math.min(VAULT_SYNC_CONCURRENCY, servers.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= servers.length) return;
        const server = servers[i]!;
        try {
          await syncVault(hub, server, preloaded);
        } catch (e) {
          console.warn(`MCP vault values of ${server.name} not synced:`, (e as Error).message);
        }
      }
    });
    await Promise.all(workers);
  } finally {
    preloaded.opened.clear();
  }
}
