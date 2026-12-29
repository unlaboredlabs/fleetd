import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout } from "../src/update/rollout.ts";
import { REAL_TIME } from "./real_time.ts";
import { testKey } from "./release_signing.ts";
import { ROOT, setup } from "./rollout_release_kit.ts";

const { fresh, rollout } = setup(REAL_TIME);

test("a write another run's signed file crossed is made again: the build is in both files when add ends", async () => {
  const f = fresh("crossed");
  await rollout(["add"], f.dist, f.add);
  // Another run's rollout.signed, from before this build, lands right after this run's rollout.json.
  const cross = join(f.root, "crossing.signed");
  writeFileSync(cross, readFileSync(f.edge("rollout.signed")));
  mkdirSync(join(f.root, "build-0.9.21"), { recursive: true });
  const out = await rollout(["add"], f.dist, { ...f.add, BUILD: "0.9.21", VERSION: "0.9.21+20261224.2222222", RELEASE_SHA: "2".repeat(40), GH_CROSS: cross });
  expect(existsSync(cross)).toBe(false);
  expect(out).toContain("another write crossed this one; trying again");
  expect(parseRollout(f.signed()).builds.map((b) => b.build)).toEqual(["0.9.21", "0.9.20"]);
  expect(f.signed()).toBe(readFileSync(f.edge("rollout.json"), "utf8"));
});

test("a tick with nothing to change leaves what another run wrote while it ran: a build added, a halt", async () => {
  const f = fresh("mid-tick");
  await rollout(["add"], f.dist, f.add);
  await rollout(["urgent", "0.9.20"], ROOT, { GH_ROOT: f.root });
  const files = ["rollout.signed", "rollout.json"];
  const held = () => files.map((name) => readFileSync(f.edge(name)));
  const was = held();
  mkdirSync(join(f.root, "build-0.9.21"), { recursive: true });
  const writes = [
    () => rollout(["halt", "0.9.20"], ROOT, { GH_ROOT: f.root }),
    () => rollout(["add"], f.dist, { ...f.add, BUILD: "0.9.21", VERSION: "0.9.21+20261224.2222222", RELEASE_SHA: "2".repeat(40) }),
  ];
  for (const [i, write] of writes.entries()) {
    // What the other run writes, kept aside, with edge back as the tick first reads it.
    await write();
    const wrote = held();
    const lands = join(f.root, `lands-${i}`);
    mkdirSync(lands);
    for (const [n, name] of files.entries()) {
      writeFileSync(join(lands, name), wrote[n]!);
      writeFileSync(f.edge(name), was[n]!);
    }
    await rollout(["tick"], ROOT, { GH_ROOT: f.root, GH_LANDS: lands });
    expect(existsSync(lands)).toBe(false);
    expect([i, ...held().map((bytes, n) => Buffer.from(bytes).equals(Buffer.from(wrote[n]!)))]).toEqual([i, true, true]);
    for (const [n, name] of files.entries()) writeFileSync(f.edge(name), was[n]!);
  }
});

test("a key the programs' list doesn't name, or no key in fleetd's own repo, stops the write before anything goes up", async () => {
  const other = testKey();
  for (const more of [{ UPDATES_PRIVATE_KEY_PEM: other.key }, { UPDATES_PRIVATE_KEY_PEM: "" }]) {
    const f = fresh(`refused-${more.UPDATES_PRIVATE_KEY_PEM === "" ? "none" : "other"}`);
    await expect(rollout(["add"], f.dist, { ...f.add, ...more })).rejects.toThrow(more.UPDATES_PRIVATE_KEY_PEM === "" ? "UPDATES_PRIVATE_KEY_PEM is not set" : "isn't the key fleetd's programs take releases from");
    expect([existsSync(f.edge("rollout.json")), existsSync(f.edge("rollout.signed"))]).toEqual([false, false]);
  }
});

test("a fork without the key lists its builds unsigned, as before", async () => {
  const f = fresh("fork");
  await rollout(["add"], f.dist, { ...f.add, UPDATES_PRIVATE_KEY_PEM: "", GITHUB_REPOSITORY: "someone/fleetd" });
  expect(parseRollout(readFileSync(f.edge("rollout.json"), "utf8")).builds.map((b) => b.build)).toEqual(["0.9.20"]);
  expect(existsSync(f.edge("rollout.signed"))).toBe(false);
  await rollout(["tick"], ROOT, { GH_ROOT: f.root, UPDATES_PRIVATE_KEY_PEM: "", GITHUB_REPOSITORY: "someone/fleetd" });
  expect(existsSync(f.edge("rollout.signed"))).toBe(false);
});
