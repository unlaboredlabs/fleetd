import { expect, test } from "bun:test";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { OPS } from "../../src/leads/calls.ts";
import { erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { project } from "../harness.ts";
import { until } from "../link/fixtures.ts";
import { setup, Machine, a, db, leadOf, one, two, work } from "./deliver_kit.ts";

setup();

// The node refuses the new value or says nothing while it holds the first one, or keeps a value and says nothing: it is
// asked to drop the variable by the fingerprint of each value it may hold.
for (const [how, held] of [["refuse", true], ["silent", true], ["mute", true], ["mute", false]] as const) {
  const name = `an order of another bot loses a deleted bot's variable ${held ? "it held" : "first sent to it"}, the pass that sent it having failed (${how})`;
  test(name, async () => {
    const { t, owner, forProject, save } = await a(`failed-${how}-${held}`);
    const theirs = (await project(db, t.id, "devbox-two", "p3")).workstreamId;
    const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
    await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${JSON.stringify(brief)}::jsonb) where team_id = ${t.id}`;
    await new Machine(t).link(0);
    const other = await new Machine(t, "devbox-two").link(1);
    const P1 = { machineId: "devbox", projectId: "p1" };
    const prod = await forProject("PROD_KEY", "prod-made-up-1", { reach: "orders" });
    await owner.call("vault_save", { itemId: prod.itemId, usedBy: [{ machineId: "devbox-two", projectId: "p3" }] });
    if (held) {
      await OPS.vault_share!(one.service, t.id, leadOf("p3", "devbox-two"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs });
      await work(one);
    }
    other.slowTake = true;
    if (held) await save({ itemId: prod.itemId }, "prod-made-up-2");
    else await OPS.vault_share!(one.service, t.id, leadOf("p3", "devbox-two"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs });
    const passing = work(two);
    const resume = await until(() => other.resumeTake, "the ask");
    await one.service.db.transaction(t.id, async (tx) => {
      await erase(tx, STAND_INS.erasing, P1);
      await projectForget(tx, P1);
    });
    other.slowTake = false;
    other.mode = how;
    resume();
    await passing;
    other.mode = "keep";
    await work(two);
    const drops = held ? ["prod-made-up-1", "prod-made-up-2"] : ["prod-made-up-1"];
    expect(other.calls.filter((c) => c.op === "order_env_drop").map((c) => [c.name, c.fingerprint])).toEqual(drops.map((value) => ["PROD_KEY", fingerprintOf(value)]));
    expect([...other.file.keys()]).toEqual([]);
    expect(await db.admin`select item_id from vault_deliveries where team_id = ${t.id} and machine_id = 'devbox-two'`).toEqual([]);
  }, 60_000);
}
