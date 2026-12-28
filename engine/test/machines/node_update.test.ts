// A team's own machines run the node build of the fleetd the service runs (src/machines/node_update.ts, the
// hub's `update` loop's node parts): a machine that links on an older build is held between its agents' steps, asked to
// update to that build by number and checksums, and done once it links again on it. One whose
// self-check failed links again on the build before: rolled back, and never asked for that build again. A machine on
// the build or newer, and the team's RUNNER_ID machine, are left alone.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PROTOCOL as HOST_PROTOCOL } from "fleetd/box/host_link";
import { FakeNode, type Frame, nodeKey } from "fleetd/fakes/node";
import type { Instance } from "../../src/instance.ts";
import { NODE_UPDATE, type NodeTarget, nodeUpdateRow, nodeUpdates } from "../../src/machines/node_update.ts";
import { type TestDb, stopNodesCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];

const sum = (c: string) => c.repeat(64);
const PIN: NodeTarget = {
  version: "0.9.155+20261203.2ae4233",
  build: "0.9.155",
  sha256: { "fleetd-bun-linux-x64": sum("a"), "fleetd-bun-darwin-arm64": sum("b") },
};
const OLD = "0.9.122+20261202.5877c50";
const CAPS = ["self_update", "update_hold", "update_build", "update_fetch", "build_bun"];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  for (const i of [one, two]) {
    const u = nodeUpdates(i.service);
    u.source = async () => PIN;
    Object.assign(u.timings, { pollSeconds: 0, spreadMs: 0 });
  }
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopNodesCluster(nodes, teams, db, one, two));

/** Answers each `node_action` the node gets with what `reply` gives (undefined: no answer). */
function answering(node: FakeNode, reply: (f: Frame) => Record<string, unknown> | undefined) {
  const answered = new Set<string>();
  let on = true;
  void (async () => {
    while (on) {
      for (const f of node.frames) {
        if (f.t !== "node_action" || answered.has(f.id as string)) continue;
        answered.add(f.id as string);
        const r = reply(f);
        if (r) node.send({ t: "node_action_result", id: f.id, ...r });
      }
      await Bun.sleep(5);
    }
  })();
  return () => (on = false);
}

/** Both instances run the team's due jobs until `done` gives something, at most 10 s. */
async function runJobs<T>(done: () => Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 1000; i++) {
    await Promise.all([one.jobs(), two.jobs()]);
    const seen = await done();
    if (seen) return seen;
    await Bun.sleep(10);
  }
  throw new Error(`${what} never happened`);
}

async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const link = async (machineId: string, version: string, options: { key?: ReturnType<typeof nodeKey>; n?: number; caps?: string[] } = {}) => {
    const key = options.key ?? nodeKey();
    const node = new FakeNode(t.at(options.n ?? 0).link, {
      machineId,
      key,
      ...(options.key ? {} : { enrollToken: await t.code(machineId) }),
      capabilities: options.caps ?? CAPS,
      nodeVersion: version,
    });
    nodes.push(node);
    await node.tag("welcome");
    await until(async () => (await t.machine(machineId))?.nodeVersion === version && (await t.link(machineId))?.connection_id, `${machineId} linked on ${version}`);
    return { node, key };
  };
  const row = (machineId: string) => one.service.db.transaction(t.id, (tx) => nodeUpdateRow(tx, machineId));
  const queued = async (machineId: string) => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${NODE_UPDATE} and data ->> 'machineId' = ${machineId}`).length;
  return { t, link, row, queued };
}

const updates = (node: FakeNode) => node.frames.filter((f) => f.t === "node_action" && f.action === "update");

test("a failed self-check puts the build before back: rolled back, and that build is never asked of the machine again", async () => {
  const { link, row, queued } = await a("nodeback");
  const { node, key } = await link("mac", OLD, { n: 1 });
  const stop = answering(node, (f) => (f.action === "hold" ? { ok: true, message: "held", steps: 0, hosted: HOST_PROTOCOL } : { ok: true, message: "restarting" }));
  await runJobs(async () => updates(node)[0], "the update asked");
  await until(async () => (await row("mac"))?.state === "restarting", "the answer written");
  stop();

  // Its watcher found the new build unhealthy and put the old one back: it links again on it.
  node.close();
  const back = await link("mac", OLD, { key });
  const rolled = await runJobs(async () => ((await row("mac"))?.state === "rolled_back" ? await row("mac") : undefined), "rolled back");
  expect(rolled).toMatchObject({ to: PIN.version, stage: "health", message: "0.9.155 didn't come up healthy, so 0.9.122 was put back and runs again" });

  // Linking again later asks nothing more of it.
  back.node.close();
  const later = await link("mac", OLD, { key });
  await runJobs(async () => (await queued("mac")) === 0, "the job ended");
  expect(updates(back.node)).toEqual([]);
  expect(updates(later.node)).toEqual([]);
  expect((await row("mac"))?.state).toBe("rolled_back");
}, 30_000);
