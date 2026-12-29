import { expect, test } from "bun:test";
import type { FleetdStatusOutput, ProjectGetOutput } from "fleetd/contracts";
import { list, putOn } from "../../src/browser/store.ts";
import { projectsUpsert, repos, setSimpleMode } from "../../src/projects/store.ts";
import { database, instance, key, mcpClient, project, team } from "../harness.ts";

test("Simple mode is a person's per-bot choice across devices and repeated saves only announce changes", async () => {
  const db = await database();
  const teamId = await team(db, "a");
  const first = await instance(db, "one");
  const second = await instance(db, "two");
  try {
    await db.admin`insert into machines (team_id, machine_id, data) values (${teamId}, 'm1', ${{ machineId: "m1", status: "offline" }}::jsonb)`;
    const ref = (await project(db, teamId, "m1", "errands")).projectRef;
    await project(db, teamId, "m1", "other");
    const desk = await mcpClient([first.httpPort], "a", await key(db, teamId, "desk", { role: "operate", human: true }));
    const phone = await mcpClient([second.httpPort], "a", await key(db, teamId, "phone", { role: "operate", human: true }));
    const agent = await mcpClient([second.httpPort], "a", await key(db, teamId, "agent", { role: "admin" }));
    const change = (client: typeof desk, simpleMode: unknown, title?: string) =>
      client.call<{ refused?: { code: string } }>("project_settings_set", { ...ref, simpleMode, title });
    const get = async () => (await phone.call<ProjectGetOutput>("project_get", ref)).project!;
    const initial = await get();
    expect(initial).toMatchObject({ simpleMode: false });
    expect((await change(agent, true, "Renamed")).refused?.code).toBe("forbidden");
    expect((await change(desk, "true")).refused?.code).toBe("invalid");
    expect(await get()).toEqual(initial);
    for (const result of await Promise.all([change(desk, true), change(phone, true)])) expect(result.refused).toBeUndefined();
    await first.service.db.transaction(teamId, (tx) => projectsUpsert(tx, ref.machineId, [initial]));
    const enabled = { ...initial, simpleMode: true };
    expect(await get()).toEqual(enabled);
    const { projects } = await phone.call<FleetdStatusOutput>("fleetd_status");
    expect(projects.find((bot) => bot.projectId === ref.projectId)).toMatchObject({ simpleMode: true });
    expect(projects.find((bot) => bot.projectId === "other")).toMatchObject({ simpleMode: false });
    expect((await change(phone, false)).refused).toBeUndefined();
    expect((await change(desk, false)).refused).toBeUndefined();
    expect(await get()).toEqual(initial);
    expect(await db.admin`select data -> 'data' as change from events where team_id = ${teamId} and type = 'project.settings' order by seq`)
      .toEqual([{ change: { simpleMode: true } }, { change: { simpleMode: false } }]);
  } finally {
    await Promise.all([first.stop(), second.stop()]);
    await db.drop();
  }
});

test("a screen waiting for the person keeps its place in the list of a bot that is Simple for want of a repo, until it has one", async () => {
  const db = await database();
  const teamId = await team(db, "a");
  const one = await instance(db, "one");
  try {
    const ref = (await project(db, teamId, "m1", "notes")).projectRef;
    const inTeam = <T>(work: Parameters<typeof one.service.db.transaction<T>>[1]) => one.service.db.transaction(teamId, work);
    const screen = (sessionId: string, more: object) => ({ sessionId, projectRef: ref, machineId: "m1", state: "live", startedAt: new Date(0).toISOString(), ...more }) as never;
    await inTeam(async (tx) => {
      await putOn(tx, screen("00000000-0000-4000-8000-000000000001", { takeoverReason: "Pass the captcha" }), 1);
      await putOn(tx, screen("00000000-0000-4000-8000-000000000002", {}), 2);
    });
    const first = () => inTeam(async (tx) => (await list(tx, ref, 1)).map((s) => s.sessionId.slice(-1)));
    expect(await first()).toEqual(["2"]);
    await inTeam((tx) => setSimpleMode(tx, ref, "untilRepo"));
    expect(await first()).toEqual(["1"]);
    // Its own folder, a repo with no address, isn't one yet.
    await inTeam((tx) => repos.ensureOwn(tx, ref, "/work/notes"));
    expect(await first()).toEqual(["1"]);
    await db.admin`update repos set repo_key = 'github.com/acme/notes' where team_id = ${teamId}`;
    expect(await first()).toEqual(["2"]);
    await inTeam((tx) => setSimpleMode(tx, ref, true));
    expect(await first()).toEqual(["1"]);
  } finally {
    await one.stop();
    await db.drop();
  }
});
