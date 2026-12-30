import { expect, test } from "bun:test";
import { whereLine } from "../../src/leads/where_line.ts";
import { providedOn } from "../../src/plugs.ts";
import { heldNow, pickOf } from "../../src/plugs/tasks.ts";
import { database, instance, stopCluster, team } from "../harness.ts";

test("the lead keeps the workspace line until the host answers for this bot", async () => {
  const db = await database();
  const one = await instance(db, "one");
  const id = await team(db, "where");
  const bot = { machineId: "devbox", projectId: "shop" };
  const line = () => one.service.db.transaction(id, (tx) => whereLine(tx, 0, bot));
  try {
    await db.admin`insert into machines (team_id, machine_id, data) values (${id}, 'devbox', '{"machineId":"devbox","name":"Dev","status":"online"}')`;
    const machines = "the workspace's machines: Dev (online)";
    expect(await line()).toBe(`where agents run now: ${machines}`);
    providedOn.fill(async () => true);
    heldNow.fill(async () => ({ reason: "out of credits", line: "" }));
    pickOf.fill(async () => "own_only");
    expect(await line()).toBe(`where agents run now: fleetd's computers start no agent now (out of credits); ${machines}; agents go to Your machines only`);

    pickOf.fill(async (_, forLine) => {
      if (forLine) forLine.placement = "own_only";
      return "own_only";
    });
    expect(await line()).toBe(`where agents run now: ${machines}; agents go to Your machines only`);

    pickOf.fill(async (_, forLine) => {
      if (forLine) {
        forLine.placement = "hosted_default";
        forLine.programs = ["Codex"];
      }
      return "own_only";
    });
    expect(await line()).toBe(`where agents run now: Codex agents wait for fleetd's computers (out of credits); ${machines}; other agents go to Your machines only; placement "own" runs on Dev`);
    pickOf.fill(async (_, forLine) => {
      if (forLine) forLine.placement = "local";
      return "hosted_only";
    });
    expect(await line()).toBe(`where agents run now: ${machines}; no agent can start by default because it needs Dev and the workspace is set to "fleetd's computers only"`);

    await db.admin`insert into project_settings (team_id, machine_id, project_id, own_machines_only) values (${id}, 'devbox', 'shop', true)`;
    expect(await line()).toBe(`where agents run now: ${machines}; agents run only on Dev`);
    await db.admin`insert into machine_roles (team_id, machine_id, agents, sessions) values (${id}, 'devbox', 0, 1)`;
    expect(await line()).toBe("where agents run now: the workspace's machines: Dev (online, no agents); agents wait for Dev");
  } finally {
    providedOn.fill(async () => false);
    heldNow.fill(async () => undefined);
    pickOf.fill(async () => "own_only");
    await stopCluster(db, one);
  }
});
