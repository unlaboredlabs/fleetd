// .github/release/rollout.ts run for real against a stand-in `gh` that keeps each release as a directory: a build
// added by publish, its pass on the first ring's self-check and the gate (the cloud saying nothing), the desktop
// app's stage feeds, and a halt, a pull and a resume, each read back from rollout.json as hubs read it; an urgent fix
// sent to everyone at once, and launch day's drill: a dry-run halt, then a real halt and resume.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseRollout } from "../src/update/rollout.ts";
import { verifySigned } from "../src/update/signed.ts";
import { tempHome } from "./helpers.ts";
import { REAL_TIME } from "./real_time.ts";
import { signerEnv, testKey } from "./release_signing.ts";

// Each write waits ROLLOUT_SETTLE_MS and reads rollout.json back: 3 s for real, as nightly (./real_time.ts) runs it;
// 10 ms here, where a stand-in `gh` crosses no write.
setDefaultTimeout(60_000);

const home = tempHome();
afterAll(home.done);
const ROOT = resolve(import.meta.dir, "../..");
const releases = join(home.dir, "releases");
const bin = join(home.dir, "bin");

/** `gh release …` over `releases/<tag>/<file>`: what rollout.ts asks of it. */
const GH = `#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const root = process.env.GH_ROOT ?? ${JSON.stringify(releases)};
const [, , group, cmd, tag, ...rest] = process.argv;
const dir = join(root, tag ?? "");
const fail = (why) => { process.stderr.write(why + "\\n"); process.exit(1); };
if (group !== "release") fail("only release");
const flag = (f) => { const i = rest.indexOf(f); return i < 0 ? undefined : rest[i + 1]; };
// GH_FAIL="<cmd> <status> <times>": that many of <cmd>'s calls answer HTTP <status> first; each call is counted.
const [failCmd, failStatus, failTimes] = (process.env.GH_FAIL ?? "").split(" ");
if (cmd === failCmd) {
  const counter = join(root, ".calls-" + cmd);
  const calls = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
  writeFileSync(counter, String(calls));
  if (calls <= Number(failTimes)) fail("HTTP " + failStatus + ": (https://api.github.com/repos/unlaboredlabs/fleetd/releases/426013942)");
}
if (cmd === "view") {
  if (!existsSync(dir)) fail("release not found");
  const names = readdirSync(dir).filter((n) => !n.startsWith("."));
  if (flag("-q") === ".assets[].name") console.log(names.join("\\n"));
  else console.log(JSON.stringify(names.map((name) => ({ name, createdAt: statSync(join(dir, name)).mtime.toISOString() }))));
} else if (cmd === "download") {
  const name = flag("-p");
  if (!existsSync(join(dir, name))) fail("no assets match the file pattern");
  mkdirSync(flag("-D"), { recursive: true });
  copyFileSync(join(dir, name), join(flag("-D"), name));
} else if (cmd === "upload") {
  if (!existsSync(dir)) fail("release not found");
  for (const f of rest.filter((a) => !a.startsWith("--"))) copyFileSync(f, join(dir, basename(f)));
} else if (cmd === "edit") {
  writeFileSync(join(dir, ".notes"), flag("--notes") ?? "");
} else if (cmd === "create") {
  mkdirSync(dir, { recursive: true });
} else if (cmd === "delete-asset") {
  rmSync(join(dir, rest[0]), { force: true });
} else fail("unknown " + cmd);
`;

mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, "gh"), GH);
chmodSync(join(bin, "gh"), 0o755);
// The cloud's /version: not there yet, as before fleetd-cloud ships it.
const cloud = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("not found", { status: 404 }) });
afterAll(() => cloud.stop(true));

// fleetd's own repo signs every rollout it writes: with a key made here, and the list that names it.
const KEY = testKey();
const signer = signerEnv(home.dir, KEY.key, [KEY.cert]);
const env = { ...process.env, ...signer, PATH: `${bin}:${process.env.PATH ?? ""}`, FLEETD_CLOUD_VERSION_URL: `http://127.0.0.1:${cloud.port}/version`, GITHUB_REPOSITORY: "unlaboredlabs/fleetd", ROLLOUT_GH_RETRY_MS: "10", ...(REAL_TIME ? {} : { ROLLOUT_SETTLE_MS: "10" }) };
/** Run apart from this process, whose fake cloud answers meanwhile. */
const rollout = async (args: string[], cwd = ROOT, more: Record<string, string> = {}) => {
  const child = Bun.spawn(["bun", join(ROOT, ".github/release/rollout.ts"), ...args], { cwd, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if ((await child.exited) !== 0) throw new Error(`rollout.ts ${args.join(" ")}: ${out}${err}`);
  return out;
};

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

/** A release set of its own (GH_ROOT) with build 0.9.20 on its way in: what to add it with, and how to read edge. */
function fresh(name: string) {
  const root = join(home.dir, name);
  mkdirSync(join(root, "edge"), { recursive: true });
  mkdirSync(join(root, "build-0.9.20"), { recursive: true });
  const dist = join(root, "dist");
  mkdirSync(dist, { recursive: true });
  const linux = "fleetd-desktop-linux-x86_64.AppImage";
  writeFileSync(
    join(dist, "release.json"),
    JSON.stringify({ sha256: { "fleetd-bun-linux-x64": "e".repeat(64), [linux]: "a".repeat(64), "fleetd-desktop-macos-universal.zip": "b".repeat(64) }, appVersion: "0.9.20+20261224.1111111" }),
  );
  const add = { GH_ROOT: root, BUILD: "0.9.20", VERSION: "0.9.20+20261224.1111111", RELEASE_SHA: "1".repeat(40) };
  const edge = (file: string) => join(root, "edge", file);
  /** edge's rollout.signed, checked as a machine checks it: the rollout.json it holds. */
  const signed = () => new TextDecoder().decode(verifySigned("rollout", readFileSync(edge("rollout.signed")), [KEY.cert]));
  return { root, dist, add, edge, signed, linux };
}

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
  // A write in the same millisecond, or on a clock set back, still goes higher: one past the rollout's own.
  const ahead = Date.now() + 86_400_000;
  writeFileSync(f.edge("rollout.json"), JSON.stringify({ ...JSON.parse(halted), serial: ahead }));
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

test("a tick writes the rollout again when its signed file is gone or holds another rollout", async () => {
  const f = fresh("mend");
  await rollout(["add"], f.dist, f.add);
  const tick = () => rollout(["tick"], ROOT, { GH_ROOT: f.root });
  // Nothing to mend: a tick that changes nothing writes nothing.
  await rollout(["urgent", "0.9.20"], ROOT, { GH_ROOT: f.root });
  const settled = readFileSync(f.edge("rollout.json"), "utf8");
  await tick();
  expect(readFileSync(f.edge("rollout.json"), "utf8")).toBe(settled);
  // An upload cut short after GitHub removed the old file.
  rmSync(f.edge("rollout.signed"));
  await tick();
  expect(f.signed()).toBe(readFileSync(f.edge("rollout.json"), "utf8"));
  expect(parseRollout(f.signed()).serial!).toBeGreaterThan(parseRollout(settled).serial!);
  // Two writes that crossed: the signed file of one, the rollout.json of the other.
  const mine = readFileSync(f.edge("rollout.json"), "utf8");
  writeFileSync(f.edge("rollout.json"), mine.replace('"version": "0.9.20+20261224.1111111"', '"version": "0.9.20+20261224.2222222"'));
  await tick();
  expect(f.signed()).toBe(readFileSync(f.edge("rollout.json"), "utf8"));
  expect(parseRollout(f.signed()).builds[0]!.version).toBe("0.9.20+20261224.2222222");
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
