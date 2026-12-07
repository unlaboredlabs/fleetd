// `fleetd node leave` on a worker that isn't the agents' Mac: against a hub on a scratch home, it is refused and the
// node's config and key stay where they are.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Fleet } from "./fleet.ts";

setDefaultTimeout(30_000);
const fleets: Fleet[] = [];
// Side by side: one after another, its hubs' stops ran past the hook's time and left their homes in $TMPDIR.
afterAll(async () => {
  await Promise.all(fleets.map((f) => f.stop()));
}, 30_000);

// Every fleet with the stand-ins a real node starts: its joins and runs install nothing and check no real claude.
const fleet = (name: string) => {
  const f = new Fleet(name, { tools: true });
  fleets.push(f);
  return f;
};

test("a worker that isn't the agents' Mac doesn't leave by itself: nothing stops, nothing is told, nothing is deleted", async () => {
  const hub = fleet("leave-worker-hub");
  await hub.startHub();
  const worker = fleet("leave-worker");
  const home = join(worker.home, "node");
  const token = /fle_[a-z2-7]{52}/.exec((await hub.run(["pair", "--worker", "box-1"])).stdout)![0];
  expect((await worker.run(["node", "join", "--hub", hub.hubUrl, "--token-file", "-", "--machine", "box-1", "--home", home, "--enroll-only"], { stdin: `${token}\n` })).code).toBe(0);
  const refused = await worker.run(["node", "leave", "--home", home]);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("box-1 isn't the agents' Mac, so it doesn't leave by itself");
  expect(existsSync(join(home, "node.json"))).toBe(true);
  expect(existsSync(join(home, "node-key.pem"))).toBe(true);
});
