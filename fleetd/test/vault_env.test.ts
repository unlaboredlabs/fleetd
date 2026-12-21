// Variables from the vault to the nodes (src/hub/vault/deliver.ts): through today's node files, the order's over the
// project's, at the bot and at each checkout of its repos; a variable set aside nowhere; caught up when an offline machine is back; taken back when deleted; the Rust mirror rows
// kept; one inject row per launch with names only.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { deliveries, orderSet, projectSet } from "../src/hub/vault/deliver.ts";
import { M, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";
import { AT, project } from "./work-kit.ts";

let k: VaultHub;
beforeEach(async () => {
  k = vaultHub();
  await k.v.load();
});
afterEach(() => k.done());

const save = (input: Record<string, unknown>, caller = k.ownerDevice) => k.call<{ item: { itemId: string } }>(caller, "vault_save", input).then((o) => o.item.itemId);
const sync = () => deliveries(k.hub).reconcile(M);
const file = (projectId: string) => Object.fromEntries(k.node.projectFiles.get(projectId) ?? []);
const mirror = (r = PROJECT) =>
  k.hub.db.all<{ name: string; kind: string; value: string | null; fingerprint: string | null }>(
    "SELECT name, kind, value, fingerprint FROM project_env WHERE machine_id = ? AND project_id = ? ORDER BY name",
    [r.machineId, r.projectId],
  );

function order(n: number, r = PROJECT, startedBy?: string, state = "open") {
  k.hub.db.conn
    .query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (?, ?, ?, ?, ?)")
    .run(n, r.machineId, r.projectId, state, JSON.stringify({ workstreamId: `W${n}`, projectRef: r, state, ...(startedBy ? { startedBy: { personId: startedBy } } : {}) }));
}

test("a bot's variables reach its node file sealed per delivery, and the Rust mirror rows stay in step", async () => {
  await save({ kind: "env", scope: "project", ...PROJECT, envName: "API_KEY", sealed: k.sealToHub({ value: "planted-env-1" }) });
  await save({ kind: "env", scope: "project", ...PROJECT, envName: "REGION", secret: false, sealed: k.sealToHub({ value: "eu" }) });
  await sync();
  expect(file("p1")).toEqual({ API_KEY: "planted-env-1", REGION: "eu" });
  expect(mirror().map((r) => [r.name, r.kind, r.value])).toEqual([
    ["API_KEY", "secret", null],
    ["REGION", "plain", "eu"],
  ]);
  expect(mirror()[0]!.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  // Nothing is sent again while the node holds the same version.
  const calls = k.node.calls.length;
  await sync();
  expect(k.node.calls.length).toBe(calls);
});

test("only same-machine holders of a checkout supply variables, newest first then insertion order", () => {
  const checkout = k.hub.db.conn.query(
    "INSERT INTO repos(machine_id, project_id, name, checkout_machine_id, checkout_project_id) VALUES (?, ?, 'extra', ?, ?)",
  );
  for (const projectId of ["older", "zeta", "alpha", "elsewhere", "orphan"]) {
    const ref = { machineId: M, projectId };
    if (projectId !== "orphan") project(k.hub, ref, { lastActivityAt: projectId === "older" ? "2026-01-01T00:00:00.000Z" : AT });
    checkout.run(M, projectId, projectId === "elsewhere" ? "other" : M, PROJECT.projectId);
    for (const scope of ["project", "order"] as const) {
      const envName = projectId === "elsewhere" || projectId === "orphan" ? "EXCLUDED" : "REGION";
      k.v.store.insert(
        { kind: "env", scope, ...ref, ...(scope === "order" ? { workstreamId: "W1" } : {}), envName, label: envName, meta: { secret: true, source: { kind: "typed" } } },
        { value: projectId }, k.member.personId, k.clock.now(),
      );
    }
  }
  for (const variables of [projectSet(k.hub, PROJECT), orderSet(k.hub, PROJECT, "W1")]) {
    expect([...variables.keys()]).toEqual(["REGION"]);
    expect(variables.get("REGION")?.projectId).toBe("zeta");
  }
});

test("an offline machine catches up once it's back; a deleted variable is taken back", async () => {
  k.node.online = false;
  const id = await save({ kind: "env", scope: "project", ...PROJECT, envName: "TOKEN", sealed: k.sealToHub({ value: "v1" }) });
  await sync();
  expect(file("p1")).toEqual({});
  k.node.online = true;
  await sync();
  expect(file("p1")).toEqual({ TOKEN: "v1" });
  await k.call(k.ownerDevice, "vault_save", { itemId: id, sealed: k.sealToHub({ value: "v2" }) });
  await sync();
  expect(file("p1")).toEqual({ TOKEN: "v2" });
  await k.call(k.ownerDevice, "vault_delete", { itemId: id });
  await sync();
  expect(file("p1")).toEqual({});
  expect(mirror()).toEqual([]);
});

test("a variable set aside is delivered nowhere, not even to its owner's own orders", async () => {
  order(8, PROJECT, k.member.personId);
  k.v.store.insert({ kind: "env", scope: "person", personId: k.member.personId, envName: "BO_ONLY", label: "BO_ONLY", meta: { secret: true, source: { kind: "typed" } } }, { value: "x" }, k.member.personId, k.clock.now());
  await sync();
  expect(k.node.orderFiles.get("p1/W8")).toBeUndefined();
  expect(file("p1")).toEqual({});
  expect(file("p2")).toEqual({});
});
