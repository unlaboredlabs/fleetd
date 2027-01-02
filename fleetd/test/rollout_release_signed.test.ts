import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout } from "../src/update/rollout.ts";
import { REAL_TIME } from "./real_time.ts";
import { signFile, testKey } from "./release_signing.ts";
import { KEY, ROOT, setup } from "./rollout_release_kit.ts";

const { fresh, rollout } = setup(REAL_TIME);

test("the rollout is read from its signed file: a rollout.json that holds anything else is written again from it, never signed", async () => {
  const f = fresh("mend");
  await rollout(["add"], f.dist, f.add);
  const tick = () => rollout(["tick"], ROOT, { GH_ROOT: f.root });
  // Nothing to mend: a tick that changes nothing writes nothing.
  await rollout(["urgent", "0.9.20"], ROOT, { GH_ROOT: f.root });
  const settled = readFileSync(f.edge("rollout.json"), "utf8");
  await tick();
  expect(readFileSync(f.edge("rollout.json"), "utf8")).toBe(settled);
  // A rollout.json that isn't the signed one, in a checksum, a version or a flag: the signed one comes back.
  const sum = "e".repeat(64);
  for (const other of [settled.replace(sum, "f".repeat(64)), settled.replace('"version": "0.9.20+20261224.1111111"', '"version": "0.9.20+20261224.2222222"'), "not a rollout", ""]) {
    expect(other).not.toBe(settled);
    const before = f.signed();
    writeFileSync(f.edge("rollout.json"), other);
    await tick();
    const mended = parseRollout(f.signed());
    expect(f.signed()).toBe(readFileSync(f.edge("rollout.json"), "utf8"));
    expect(mended.serial!).toBeGreaterThan(parseRollout(before).serial!);
    expect({ ...mended, serial: 0 }).toEqual({ ...parseRollout(before), serial: 0 });
    expect([mended.builds[0]!.sha256, mended.builds[0]!.version]).toEqual([{ "fleetd-bun-linux-x64": sum }, "0.9.20+20261224.1111111"]);
  }
  // A flag reads the signed file too: the other rollout.json's checksum never reaches what it signs.
  writeFileSync(f.edge("rollout.json"), readFileSync(f.edge("rollout.json"), "utf8").replace(sum, "f".repeat(64)));
  await rollout(["halt", "0.9.20"], ROOT, { GH_ROOT: f.root });
  expect(f.signed()).toBe(readFileSync(f.edge("rollout.json"), "utf8"));
  expect([parseRollout(f.signed()).builds[0]!.sha256, parseRollout(f.signed()).builds[0]!.haltedAt !== undefined]).toEqual([{ "fleetd-bun-linux-x64": sum }, true]);
});

test("a signed file that doesn't check stops every run, with both files left as they were", async () => {
  const f = fresh("unchecked");
  await rollout(["add"], f.dist, f.add);
  const good = readFileSync(f.edge("rollout.signed"));
  const json = readFileSync(f.edge("rollout.json"), "utf8");
  const changed = Uint8Array.from(good);
  changed[changed.length - 3] = changed[changed.length - 3]! ^ 1;
  const others = [changed, signFile("rollout", json, testKey().key), signFile("release", json, KEY.key), Buffer.from(json)];
  for (const [i, other] of others.entries()) {
    writeFileSync(f.edge("rollout.signed"), other);
    // The rollout.json beside it holds a build's other checksum: nothing of it is signed.
    writeFileSync(f.edge("rollout.json"), json.replace("e".repeat(64), "f".repeat(64)));
    for (const args of [["tick"], ["halt", "0.9.20"], ["urgent", "0.9.20"]]) {
      await expect(rollout(args, ROOT, { GH_ROOT: f.root })).rejects.toThrow("edge's rollout.signed doesn't check against fleetd's release certificates");
    }
    await expect(rollout(["add"], f.dist, { ...f.add, BUILD: "0.9.21", VERSION: "0.9.21+20261224.2222222", RELEASE_SHA: "2".repeat(40) })).rejects.toThrow("doesn't check");
    expect([i, Buffer.from(readFileSync(f.edge("rollout.signed"))).equals(Buffer.from(other)), readFileSync(f.edge("rollout.json"), "utf8").includes("f".repeat(64))]).toEqual([i, true, true]);
  }
});

test("fleetd's own repo never reads a rollout.json that has no signed file beside it: the run waits for it, then stops", async () => {
  const f = fresh("unsigned");
  await rollout(["add"], f.dist, f.add);
  await rollout(["urgent", "0.9.20"], ROOT, { GH_ROOT: f.root });
  const good = readFileSync(f.edge("rollout.signed"));
  const settled = readFileSync(f.edge("rollout.json"), "utf8");
  // The signed file is gone, its old copies too, and the rollout.json left holds a build's other checksum: nothing of
  // it is signed.
  const other = settled.replace("e".repeat(64), "f".repeat(64));
  const stopped = "edge has a rollout.json and no rollout.signed: an unsigned rollout is not read, and nothing is written from it";
  mkdirSync(join(f.root, "build-0.9.21"), { recursive: true });
  const next = { ...f.add, BUILD: "0.9.21", VERSION: "0.9.21+20261224.2222222", RELEASE_SHA: "2".repeat(40) };
  for (const args of [["tick"], ["halt", "0.9.20"], ["add"]]) {
    for (const name of readdirSync(f.edge(""))) if (name.endsWith("rollout.signed")) rmSync(f.edge(name));
    writeFileSync(f.edge("rollout.json"), other);
    await expect(rollout(args, args[0] === "add" ? f.dist : ROOT, args[0] === "add" ? next : { GH_ROOT: f.root })).rejects.toThrow(stopped);
    expect([args[0], existsSync(f.edge("rollout.signed")), readFileSync(f.edge("rollout.json"), "utf8")]).toEqual([args[0], false, other]);
  }
  // Another run's upload has the signed file off the release for a moment: it is read once it is back.
  const back = join(f.root, "back.signed");
  writeFileSync(back, good);
  await rollout(["halt", "0.9.20"], ROOT, { GH_ROOT: f.root, GH_BACK: back });
  expect(existsSync(back)).toBe(false);
  expect(f.signed()).toBe(readFileSync(f.edge("rollout.json"), "utf8"));
  expect([parseRollout(f.signed()).builds[0]!.sha256, parseRollout(f.signed()).builds[0]!.haltedAt !== undefined]).toEqual([{ "fleetd-bun-linux-x64": "e".repeat(64) }, true]);
  // A fork that signs reads its rollout.json until it has a signed file: its first signed write.
  rmSync(f.edge("rollout.signed"));
  const before = readFileSync(f.edge("rollout.json"), "utf8");
  await rollout(["tick"], ROOT, { GH_ROOT: f.root, GITHUB_REPOSITORY: "someone/fleetd" });
  expect(f.signed()).toBe(readFileSync(f.edge("rollout.json"), "utf8"));
  expect(parseRollout(f.signed()).serial!).toBeGreaterThan(parseRollout(before).serial!);
  expect({ ...parseRollout(f.signed()), serial: 0 }).toEqual({ ...parseRollout(before), serial: 0 });
  // In real time each stop waits three settles first.
}, 120_000);

test("a rollout.signed that a killed publish left under its old name comes back for a pull, a pass and a tick, and a drill leaves it there", async () => {
  const f = fresh("left");
  await rollout(["add"], f.dist, f.add);
  const was = f.edge("old-20261230T010000Z-121-rollout.signed");
  const leave = () => renameSync(f.edge("rollout.signed"), was);
  leave();
  await expect(rollout(["pull", "0.9.20"], ROOT, { GH_ROOT: f.root, ROLLOUT_DRY_RUN: "1" })).rejects.toThrow("no rollout.signed");
  expect([existsSync(was), existsSync(f.edge("rollout.signed"))]).toEqual([true, false]);
  renameSync(was, f.edge("rollout.signed"));
  for (const args of [["pass", "0.9.20"], ["tick"], ["pull", "0.9.20"]]) {
    leave();
    await rollout(args, ROOT, { GH_ROOT: f.root });
    expect([args, f.signed()]).toEqual([args, readFileSync(f.edge("rollout.json"), "utf8")]);
  }
  expect(parseRollout(f.signed()).builds[0]).toMatchObject({ hubPassedAt: expect.any(String), pulledAt: expect.any(String) });
  // In real time all four missing-file checks wait three settles each, before repairs and writes.
}, 150_000);
