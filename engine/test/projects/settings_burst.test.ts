// Opening a bot's settings reads them twice, quick and full, for the bot and for each of its repos, all at once. The
// apps' client keeps to what a socket runs at once (MAX_CALLS_IN_FLIGHT, src/app/channel.ts), but an app still open on
// an older build sends them all straight away: the socket holds the ones past that until a running one finishes, so a
// bot with many repos gets every answer and none of its repos' Computer sections is lost to a refusal.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { MAX_CALLS_IN_FLIGHT } from "../../src/app/channel.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, key, project, socket, type TestDb, team, stopCluster } from "../harness.ts";

let db: TestDb;
let one: Instance;
let a: string;
const REPOS = Array.from({ length: 18 }, (_, i) => `r${i + 1}`);

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one");
  await project(db, a, "m1", "bot");
  for (const repo of REPOS) {
    await project(db, a, "m1", repo);
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${a}, true)`;
      await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, base) values ('m1', 'bot', ${repo}, 'm1', ${repo}, 'main')`;
    });
  }
});

afterAll(() => stopCluster(db, one));

test("a bot with 18 more repos, its 38 settings reads sent at once, gets every one answered", async () => {
  const { ws } = await socket(one.httpPort, "/app", "a", await key(db, a, "desk", { role: "admin", human: true }));
  try {
    const bot = { machineId: "m1", projectId: "bot" };
    const inputs: { machineId: string; projectId: string; repo?: string; machine?: boolean }[] = [bot, ...REPOS.map((repo) => ({ ...bot, repo }))].flatMap((input) => [{ ...input, machine: false }, input]);
    expect(inputs.length).toBeGreaterThan(MAX_CALLS_IN_FLIGHT);
    for (const [i, input] of inputs.entries()) await ws.send({ t: "call", id: `s${i}`, tool: "project_settings_get", input });
    const answers = await Promise.all(inputs.map((_, i) => ws.next((f) => f.id === `s${i}` && (f.t === "result" || f.t === "error"))));
    expect(answers.flatMap((f, i) => (f.t === "result" ? [] : [`${inputs[i]?.repo ?? "bot"}: ${f.message}`]))).toEqual([]);
  } finally {
    ws.close();
  }
});
