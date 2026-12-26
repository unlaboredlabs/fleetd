// A secret variable kept for the orders that name it, where it reaches another bot (shared with it, or that bot is a
// repo checkout of its own) and that bot's computer links again: the link takes in what the node holds
// (src/hub/vault/migrate.ts `adopt`) and then delivers. What the vault itself put in the other bot's file is not that
// bot's to take in, so the variable stays one variable and the other bot's file follows it. The node here is the real
// one's file code (applyProjectEnv, projectVars, adopt), so both ends are the code that ships. Every value is made up.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { NodePort } from "../src/hub/link/node_port.ts";
import { nodePort } from "../src/hub/link/node_port.ts";
import { erase } from "../src/hub/project_lead/erase.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { type DeliveryPort, deliveries, envRows } from "../src/hub/vault/deliver.ts";
import { takeIn } from "../src/hub/vault/loops.ts";
import { dropCopies } from "../src/hub/vault/migrate.ts";
import { loadOrCreateBoxKey } from "../src/node/identity.ts";
import { adopt } from "../src/node/secrets/adopt.ts";
import { applyProjectEnv, projectVars } from "../src/node/secrets/env.ts";
import { seal } from "../src/shared/sealed_box.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";
import { workstream } from "./work-kit.ts";

const NAME = "PROD_KEY";
const VALUE = "planted-relink-value-never-shown";

let k: VaultHub;
let home: string;
beforeEach(async () => {
  k = vaultHub();
  await k.v.load();
  home = join(k.home, "node");
  mkdirSync(home);
  const box = loadOrCreateBoxKey(home);
  const port = k.hub.area<DeliveryPort>("vault.port", () => {
    throw new Error("vault-kit sets the port");
  });
  port.projectEnv = async (_m, projectId, set, remove) => {
    if (!k.node.online) throw new Error("offline");
    applyProjectEnv(home, projectId, set, remove, box);
  };
  port.boxKey = () => new Uint8Array(Buffer.from(box.publicKey(), "base64"));
  const np: NodePort = nodePort(k.hub);
  np.call = async (_m, _operation, c) =>
    c.op === "vault_adopt" ? { kind: "vault_adopted", ...adopt({ home, roots: [home], machineId: M }, c.to as string) } : {};
});
afterEach(() => k.done());

const save = (input: Record<string, unknown>) =>
  k.call<{ item: { itemId: string } }>(k.ownerDevice, "vault_save", { kind: "env", scope: "project", ...input }).then((o) => o.item.itemId);
const sync = () => deliveries(k.hub).reconcile(M);
/** The computer links: what its node holds is taken in, then what it's missing goes out. */
const link = () => takeIn(k.hub, M);
/** The other bot becomes a repo checkout of the first: the first bot's variables reach it. */
const checkout = () =>
  k.hub.db.conn.run("INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) VALUES ('devbox','p1','lib','devbox','p2')");
const own = (r = OTHER) => k.v.store.select("kind = 'env' AND scope = 'project' AND machine_id = ? AND project_id = ?", [r.machineId, r.projectId]);
/** What the other bot's file holds, and what an agent of an order nobody named anything for starts with there. */
const others = (order: string) => ({ file: projectVars(home, OTHER.projectId), agentStartsWith: envRows(k.hub, OTHER, order).map((r) => r.envName) });

for (const kind of ["shared", "checkout"] as const) {
  for (const how of ["its computer linked again before", "its computer was offline meanwhile", "its computer stayed linked"] as const) {
    test(`kept for named orders, a variable leaves the file of a bot it reaches (${kind}; ${how})`, async () => {
      if (kind === "checkout") checkout();
      const id = await save({ ...PROJECT, envName: NAME, sealed: k.sealToHub({ value: VALUE }), ...(kind === "shared" ? { usedBy: [OTHER] } : {}) });
      await sync();
      expect(projectVars(home, OTHER.projectId)).toEqual([[NAME, VALUE]]);
      if (how === "its computer linked again before") await link();
      if (how === "its computer was offline meanwhile") k.node.online = false;
      await k.call(k.ownerDevice, "vault_save", { itemId: id, reach: "orders" });
      await sync();
      if (how === "its computer was offline meanwhile") {
        k.node.online = true;
        await link();
      }
      await sync();
      const order = workstream(k.hub, kind === "shared" ? OTHER : PROJECT, "Unrelated").workstreamId;
      expect(k.v.store.get(id)?.meta.orders).toEqual([]);
      // Still one variable, the first bot's: the link made the other bot none of its own.
      expect(own()).toEqual([]);
      expect(others(order)).toEqual({ file: [], agentStartsWith: [] });
    });
  }
}

test("a deleted bot's variable leaves the file of a bot it reached whose computer was offline meanwhile, and that bot gets none of its own", async () => {
  await save({ ...PROJECT, envName: NAME, sealed: k.sealToHub({ value: VALUE }), usedBy: [OTHER] });
  await sync();
  expect(projectVars(home, OTHER.projectId)).toEqual([[NAME, VALUE]]);
  k.node.online = false;
  store(k.hub).projectRemove(PROJECT);
  erase(k.hub, PROJECT);
  await sync();
  expect(projectVars(home, OTHER.projectId)).toEqual([[NAME, VALUE]]);
  k.node.online = true;
  await link();
  expect(own()).toEqual([]);
  expect(projectVars(home, OTHER.projectId)).toEqual([]);
});

test("a bot's own secret its node holds is still taken in, beside another bot's of that name with another value", async () => {
  // Its node's file holds its own, with its own value, and the vault has delivered it none: its computer was away.
  k.node.online = false;
  await save({ ...PROJECT, envName: NAME, sealed: k.sealToHub({ value: VALUE }), usedBy: [OTHER] });
  await sync();
  applyProjectEnv(home, OTHER.projectId, [{ kind: "secret", name: NAME, sealed: sealToNode("its-own-value-never-shown") }], [], loadOrCreateBoxKey(home));
  k.node.online = true;
  await link();
  expect(own().map((row) => [row.envName, row.meta.source])).toEqual([[NAME, { kind: "adopted", from: "project_env" }]]);
  // Its own wins there, as before.
  expect(projectVars(home, OTHER.projectId)).toEqual([[NAME, "its-own-value-never-shown"]]);
  expect(dropCopies(k.hub)).toBe(0);
  expect(own()).toHaveLength(1);
});

test("a copy an earlier link made of a variable that reaches a bot goes to the trash, and the bot follows the variable again", async () => {
  // As an earlier link left it: the other bot holds, as its own, the very value the first bot's variable gives it.
  applyProjectEnv(home, OTHER.projectId, [{ kind: "secret", name: NAME, sealed: sealToNode(VALUE) }], [], loadOrCreateBoxKey(home));
  await link();
  const [copy] = own();
  expect(copy?.meta.source).toEqual({ kind: "adopted", from: "project_env" });
  const id = await save({ ...PROJECT, envName: NAME, sealed: k.sealToHub({ value: VALUE }), usedBy: [OTHER] });
  await sync();

  expect(dropCopies(k.hub)).toBe(1);
  expect(own()).toEqual([]);
  expect(k.v.store.get(copy!.itemId)?.deletedMs).toBeNumber();
  await sync();
  // Every agent of the other bot still gets it, now from the one variable.
  expect(projectVars(home, OTHER.projectId)).toEqual([[NAME, VALUE]]);
  expect(dropCopies(k.hub)).toBe(0);

  await k.call(k.ownerDevice, "vault_save", { itemId: id, reach: "orders" });
  await sync();
  const order = workstream(k.hub, OTHER, "Unrelated").workstreamId;
  expect(others(order)).toEqual({ file: [], agentStartsWith: [] });
});

test("a vault under a passphrase clears such a copy when it is unlocked", async () => {
  applyProjectEnv(home, OTHER.projectId, [{ kind: "secret", name: NAME, sealed: sealToNode(VALUE) }], [], loadOrCreateBoxKey(home));
  await link();
  await save({ ...PROJECT, envName: NAME, sealed: k.sealToHub({ value: VALUE }), usedBy: [OTHER] });
  await sync();
  expect(own()).toHaveLength(1);
  // The hub starts again with a passphrase on its vault: locked until an owner unlocks it.
  const passphrase = crypto.randomUUID();
  await k.v.keys.store("passphrase", passphrase);
  await k.v.reload();
  expect(k.v.keys.locked).toBe(true);

  await k.call(k.ownerDevice, "vault_unlock", { sealed: k.sealToHub({ passphrase }) });
  expect(own()).toEqual([]);
});

for (const kind of ["shared", "checkout"] as const) {
  for (const narrow of ["before its computer links again", "after its computer links again"] as const) {
    test(`a changed value that didn't arrive, then kept for named orders ${narrow} (${kind})`, async () => {
      if (kind === "checkout") checkout();
      const port = k.hub.area<DeliveryPort>("vault.port", () => {
        throw new Error("vault-kit sets the port");
      });
      const id = await save({ ...PROJECT, envName: NAME, sealed: k.sealToHub({ value: VALUE }), ...(kind === "shared" ? { usedBy: [OTHER] } : {}) });
      await sync();
      // Its computer still counts as linked and doesn't answer: the file keeps the earlier value.
      const projectEnv = port.projectEnv;
      port.projectEnv = async () => {
        throw new Error("the machine did not answer");
      };
      await k.call(k.ownerDevice, "vault_save", { itemId: id, sealed: k.sealToHub({ value: "changed-value-never-shown" }) });
      await sync();
      const narrowed = async () => {
        await k.call(k.ownerDevice, "vault_save", { itemId: id, reach: "orders" });
        await sync();
      };
      if (narrow === "before its computer links again") await narrowed();
      port.projectEnv = projectEnv;
      await link();
      await sync();
      if (narrow === "after its computer links again") {
        // Linked again, it got the changed value, from the one variable still.
        expect(projectVars(home, OTHER.projectId)).toEqual([[NAME, "changed-value-never-shown"]]);
        await narrowed();
        await link();
      }
      const order = workstream(k.hub, kind === "shared" ? OTHER : PROJECT, "Unrelated").workstreamId;
      expect(own()).toEqual([]);
      expect(others(order)).toEqual({ file: [], agentStartsWith: [] });
    });
  }
}

/** `value` sealed to the node's box key, as a hub sends a secret. */
function sealToNode(value: string): string {
  return Buffer.from(seal(new Uint8Array(Buffer.from(loadOrCreateBoxKey(home).publicKey(), "base64")), Buffer.from(value))).toString("base64");
}
