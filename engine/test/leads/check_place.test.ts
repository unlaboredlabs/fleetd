// Where the lead of the service's own check starts (src/leads/place.ts `pickForNewLead`): on fleetd's computers, which it
// is there to test, whatever the workspace picked for its own agents, and never on a person's machine.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { pickForNewLead } from "../../src/leads/place.ts";
import * as provided from "../../src/plugs.ts";
import * as plugs from "../../src/plugs/tasks.ts";
import { asTeam, database, instance, project, stopCluster, team, type TestDb } from "../harness.ts";
import { standIn } from "../stand_in.ts";

let db: TestDb;
let one: Instance;
let t: string;

beforeAll(async () => {
  db = await database();
  one = await instance(db, "one");
  t = await team(db, "a");
  for (const id of ["check", "ordinary"]) await project(db, t, RUNNER_ID, id);
  await asTeam(db, t, async (tx) => {
    await tx`update projects set check_made_ms = 1 where project_id = 'check'`;
    await tx`insert into machines (machine_id, data) values ('devbox', '{"machineId":"devbox","name":"devbox","status":"online"}')`;
    for (const [n, m] of ["devbox", RUNNER_ID].entries()) {
      await tx`with linked as (insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', ${m}) returning connection_id)
        insert into machine_links (machine_id, connection_id, link_id, seen_ms, capabilities) select ${m}, connection_id, ${n + 1}, 0, '[]'::jsonb from linked`;
    }
  });
});
afterAll(() => stopCluster(db));

test("the check's lead starts on fleetd's computers whatever the workspace picked, and nowhere while they take none", async () => {
  let max = 1;
  using _on = standIn(provided, "providedOn", async () => true);
  using _limits = standIn(provided, "providedLimits", async () => [{ provider: "fleetd", max }] as never);
  const starts = async (projectId: string, pick: plugs.AgentsOn) => {
    using _pick = standIn(plugs, "pickOf", async () => pick);
    return await asTeam(db, t, (tx: Tx) => pickForNewLead(tx, 0, { machineId: RUNNER_ID, projectId }));
  };
  const status = (s: string) => asTeam(db, t, (tx) => tx`update machines set data = data || ${{ status: s }}::jsonb where machine_id = 'devbox'`);

  for (const pick of ["own_only", "own_first", "hosted_only"] as const) expect([pick, await starts("check", pick)]).toEqual([pick, RUNNER_ID]);
  expect(await starts("ordinary", "own_only")).toBe("devbox");

  // With the workspace's own machine away, the check goes on; any other bot of such a workspace waits for that machine.
  await status("offline");
  expect(await starts("check", "own_only")).toBe(RUNNER_ID);
  await expect(starts("ordinary", "own_only")).rejects.toThrow("No machine is online");

  await status("online");
  max = 0;
  for (const pick of ["own_only", "own_first"] as const) await expect(starts("check", pick)).rejects.toThrow("No machine is online");
});
