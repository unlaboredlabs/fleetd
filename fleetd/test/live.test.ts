import { afterAll, expect, test } from "bun:test";
import { Pump } from "../src/hub/app_ws/live/pump.ts";
import { build } from "../src/hub/serve/index.ts";
import { hubHome } from "./helpers.ts";

const home = hubHome();
const { hub } = build(home.dir, { host: "127.0.0.1", port: 0 });
afterAll(() => {
  hub.shutdown.abort();
  hub.db.close();
  home.done();
});

test("the live board clears a stopped parked lead even when it leaves the board", () => {
  const pump = new Pump();
  const laneId = "lead:devbox/exports";
  pump.frame({ nowMs: 1, boardComplete: true, lanes: [{ lane: { laneId, status: "parked" } }] });
  expect(pump.frame({ nowMs: 2, boardComplete: false, lanes: [] })).toBeUndefined();
  expect(pump.frame({ nowMs: 3, boardComplete: true, lanes: [] })?.lanes).toEqual([{ laneId, status: "idle" }]);
  expect(pump.frame({ nowMs: 4, boardComplete: true, lanes: [] })).toBeUndefined();
});

test("live frames carry the slot board, cut to what the key may see", async () => {
  const { slots } = await import("../src/hub/app_ws/live/lanes.ts");
  const { state } = await import("../src/hub/slots/index.ts");
  const board = state(hub);
  const rows = [
    { projectRef: { machineId: "devbox", projectId: "p1" } },
    { projectRef: { machineId: "devbox", projectId: "theirs" } },
    { projectRef: { machineId: "other", projectId: "p9" } },
  ];
  const fake = { ...board, perProject: rows, perMachine: [{ machineId: "devbox" }, { machineId: "other" }] } as never;
  const area = (hub as unknown as { areas: Map<string, { state(): unknown }> }).areas.get("slots");
  if (!area) throw new Error("no slot board");
  const real = area.state.bind(area);
  area.state = () => fake;
  hub.db.conn.run(
    "INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ownerown', 'Own', 'owner', 1), ('p_otherrrr', 'Oth', 'member', 2)",
  );
  hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, only_me, owner_person) VALUES ('devbox', 'theirs', 1, 'p_otherrrr')");
  const reader = { keyId: "k", name: "r", prefix: "fld_aaaaaa", createdAt: "2026-11-08T00:00:00.000Z", grants: [{ role: "read" as const, machines: ["devbox"] }] };
  const cut = slots(hub, reader);
  area.state = real;
  // A project that was another person's Only me one is everyone's now (D491): only the machine cuts.
  expect(cut?.perProject as unknown).toEqual([rows[0], rows[1]]);
  expect(cut?.perMachine as unknown).toEqual([{ machineId: "devbox" }]);
});

