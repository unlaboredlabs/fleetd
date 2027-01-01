import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout } from "../src/update/rollout.ts";
import { REAL_TIME } from "./real_time.ts";
import { signFile } from "./release_signing.ts";
import { KEY, ROOT, setup } from "./rollout_release_kit.ts";

const { fresh, home, releases, rollout } = setup(REAL_TIME);

test("a build number listed for one commit is never listed for another: the publish fails, rollout.json stays", async () => {
  mkdirSync(join(releases, "edge"), { recursive: true });
  mkdirSync(join(releases, "build-0.9.12"), { recursive: true });
  const dist = join(home.dir, "dist-reused");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "release.json"), JSON.stringify({ sha256: { "fleetd-bun-linux-x64": "e".repeat(64) } }));
  await rollout(["add"], dist, { BUILD: "0.9.12", VERSION: "0.9.12+20261125.274dd98", RELEASE_SHA: "1".repeat(40) });
  const before = readFileSync(join(releases, "edge/rollout.json"), "utf8");
  // This publish run again: nothing new.
  await rollout(["add"], dist, { BUILD: "0.9.12", VERSION: "0.9.12+20261125.274dd98", RELEASE_SHA: "1".repeat(40) });
  expect(readFileSync(join(releases, "edge/rollout.json"), "utf8")).toBe(before);
  // As on Nov 27: a later build that got 0.9.12 again.
  await expect(rollout(["add"], dist, { BUILD: "0.9.12", VERSION: "0.9.12+20261127.6c77787", RELEASE_SHA: "2".repeat(40) })).rejects.toThrow(
    `0.9.12 is already listed as ${"1".repeat(40)}'s build, not ${"2".repeat(40)}'s`,
  );
  // Nor is an older build listed after it, whatever let it come this far (publish.sh gives way first).
  await expect(rollout(["add"], dist, { BUILD: "0.9.3", VERSION: "0.9.3+20261125.3333333", RELEASE_SHA: "3".repeat(40) })).rejects.toThrow("0.9.12 is listed, which is newer than 0.9.3");
  expect(readFileSync(join(releases, "edge/rollout.json"), "utf8")).toBe(before);
});

test("a build lists the app commits of its range, and its pull or its app's pull pulls every hot update they sent out", async () => {
  // As desktop-renderer.yml put them on edge: pages of b, then c, on Dec 10 (renderer-plan.sh), c's replacing b's.
  const pageB = "0.9.13+20261210.bbbbbbb";
  const pageC = "0.9.13+20261210.ccccccc";
  const dist = join(home.dir, "dist-pages");
  mkdirSync(dist, { recursive: true });
  const app = "0.9.13+20261211.ddddddd";
  const change = (commit: string, areas: string[]) => ({ commit, subject: `s ${commit.slice(0, 3)}`, areas });
  const list = async (build: string, appVersion: string, ...changes: ReturnType<typeof change>[]) => {
    mkdirSync(join(releases, `build-${build}`), { recursive: true });
    writeFileSync(join(dist, "release.json"), JSON.stringify({ sha256: { "fleetd-bun-linux-x64": "e".repeat(64) }, appVersion }));
    writeFileSync(join(dist, "changes.json"), JSON.stringify({ changes }));
    const head = changes[0]?.commit ?? "";
    await rollout(["add"], dist, { BUILD: build, VERSION: `${build}+20261211.${head.slice(0, 7)}`, RELEASE_SHA: head });
  };
  // Edge built the newest commit d in their place (the queue keeps the newest), after midnight: its app's version
  // differs from both pages in its commit and its day. 1 is the build before's.
  const d = "d".repeat(40);
  const c = "c".repeat(40);
  const b = "b".repeat(40);
  const h = "9".repeat(40);
  const one = "1".repeat(40);
  await list("0.9.13", app, change(d, ["app"]), change(h, ["hub"]), change(c, ["app", "hub"]), change(b, ["app"]), change(one, ["app"]));
  // The next build changed only the hub and kept the app.
  await list("0.9.14", app, change("f".repeat(40), ["hub"]), change(d, ["app"]));
  const listed = () => JSON.parse(readFileSync(join(releases, "edge/rollout.json"), "utf8")) as { builds: { build: string; appCommits?: string[] }[] };
  expect(listed().builds.find((x) => x.build === "0.9.13")?.appCommits).toEqual([d, c, b]);
  expect(listed().builds.find((x) => x.build === "0.9.14")?.appCommits).toBeUndefined();
  // The app's own check, as it reads rollout.json: the pages go with their build's pull, and only then.
  const { pulled } = await import("../../app/desktop/src/main/update-stage.ts");
  const all = () => [pulled(listed(), pageB), pulled(listed(), pageC), pulled(listed(), app)];
  expect(all()).toEqual([false, false, false]);
  // The app-pull may name the later build that kept the app: the pages go with the app.
  await rollout(["app-pull", "0.9.14"]);
  expect(all()).toEqual([true, true, true]);
  await rollout(["resume", "0.9.14"]);
  expect(all()).toEqual([false, false, false]);
  await rollout(["pull", "0.9.13"]);
  // Both pages; the app stays, as 0.9.14 still carries it (a pull is the whole build's).
  expect(all()).toEqual([true, true, false]);
});

test("every rollout.json written goes up signed too, the same bytes, under a higher serial each time", async () => {
  const f = fresh("signed");
  await rollout(["add"], f.dist, f.add);
  const first = readFileSync(f.edge("rollout.json"), "utf8");
  expect(f.signed()).toBe(first);
  const serial = parseRollout(first).serial!;
  expect(Math.abs(serial - Date.now())).toBeLessThan(60_000);
  // A flag, then the tick it ends with: whatever was written last is what the signed file holds.
  await rollout(["halt", "0.9.20"], ROOT, { GH_ROOT: f.root });
  const halted = readFileSync(f.edge("rollout.json"), "utf8");
  expect(f.signed()).toBe(halted);
  expect(parseRollout(halted).builds[0]!.haltedAt).toBeDefined();
  expect(parseRollout(halted).serial!).toBeGreaterThan(serial);
  // A write in the same millisecond, or on a clock set back, still goes higher: one past the signed rollout's own.
  const ahead = Date.now() + 86_400_000;
  const later = `${JSON.stringify({ ...JSON.parse(halted), serial: ahead }, null, 2)}\n`;
  writeFileSync(f.edge("rollout.signed"), signFile("rollout", later, KEY.key));
  writeFileSync(f.edge("rollout.json"), later);
  await rollout(["resume", "0.9.20"], ROOT, { GH_ROOT: f.root });
  expect(parseRollout(f.signed()).serial).toBe(ahead + 1);
});

test("a build lists its Linux desktop package's checksum beside the CLI's, each under its own name", async () => {
  const f = fresh("app");
  await rollout(["add"], f.dist, f.add);
  const listed = parseRollout(f.signed()).builds[0]!;
  expect(listed.sha256).toEqual({ "fleetd-bun-linux-x64": "e".repeat(64) });
  expect(listed.appSha256).toEqual({ [f.linux]: "a".repeat(64) });
});
