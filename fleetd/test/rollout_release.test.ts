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
import { signFile, signerEnv, testKey } from "./release_signing.ts";

// Each write waits ROLLOUT_SETTLE_MS and reads rollout.json back: 3 s for real, as nightly (./real_time.ts) runs it;
// 10 ms here, where a stand-in `gh` crosses no write.
setDefaultTimeout(60_000);

const home = tempHome();
afterAll(home.done);
const ROOT = resolve(import.meta.dir, "../..");
const releases = join(home.dir, "releases");
const bin = join(home.dir, "bin");

/** `gh release …` over `releases/<tag>/<file>`, and `gh api` on a file's own address (`<dir>/#<inode>`, whatever its
 * name): what rollout.ts and replace.sh ask of it. */
const GH = `#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const root = process.env.GH_ROOT ?? ${JSON.stringify(releases)};
const [, , group, cmd, tag, ...rest] = process.argv;
const dir = join(root, tag ?? "");
const fail = (why) => { process.stderr.write(why + "\\n"); process.exit(1); };
// GH_CROSS=<file>: another run's rollout.signed lands right after this one's rollout.json, once.
const crossed = (at) => {
  const cross = process.env.GH_CROSS;
  if (!cross || !existsSync(cross)) return;
  copyFileSync(cross, join(at, "rollout.signed"));
  rmSync(cross);
};
if (group === "api") {
  const [, , , , method, address, , name] = process.argv;
  const [at, id] = address.split("/#");
  const file = readdirSync(at).find((n) => String(statSync(join(at, n)).ino) === id);
  if (!file) fail("HTTP 404: Not Found");
  if (method === "DELETE") rmSync(join(at, file));
  else {
    const to = name.slice("name=".length);
    if (existsSync(join(at, to))) fail("HTTP 422: Validation Failed, already_exists");
    renameSync(join(at, file), join(at, to));
    if (to === "rollout.json") crossed(at);
  }
  process.exit(0);
}
if (group !== "release") fail("only release and api");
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
  else {
    const assets = names.map((name) => {
      const { ino, size, mtime } = statSync(join(dir, name));
      const digest = "sha256:" + createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
      return { name, state: "uploaded", size, digest, createdAt: mtime.toISOString(), apiUrl: dir + "/#" + ino };
    });
    console.log(JSON.stringify(flag("-q") ? assets : { assets }));
  }
} else if (cmd === "download") {
  const name = flag("-p");
  // GH_BACK=<file>: a rollout.signed that isn't there is back (from <file>) right after this ask found none, once: the
  // moment another run's upload has it off the release.
  const back = process.env.GH_BACK;
  if (back && name === "rollout.signed" && !existsSync(join(dir, name)) && existsSync(back)) {
    copyFileSync(back, join(root, ".back"));
    rmSync(back);
    fail("no assets match the file pattern");
  }
  if (name === "rollout.signed" && existsSync(join(root, ".back"))) {
    copyFileSync(join(root, ".back"), join(dir, name));
    rmSync(join(root, ".back"));
  }
  if (!existsSync(join(dir, name))) fail("no assets match the file pattern");
  mkdirSync(flag("-D"), { recursive: true });
  copyFileSync(join(dir, name), join(flag("-D"), name));
  // GH_LANDS=<dir>: another run's whole write (the files in <dir>) lands right after this one first reads
  // rollout.signed, once.
  const lands = process.env.GH_LANDS;
  if (lands && name === "rollout.signed" && existsSync(lands)) {
    for (const f of readdirSync(lands)) copyFileSync(join(lands, f), join(dir, f));
    rmSync(lands, { recursive: true });
  }
} else if (cmd === "upload") {
  if (!existsSync(dir)) fail("release not found");
  for (const f of rest.filter((a) => !a.startsWith("--"))) copyFileSync(f, join(dir, basename(f)));
  if (rest.some((f) => basename(f) === "rollout.json")) crossed(dir);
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
  // The signed file is gone, and the rollout.json left holds a build's other checksum: nothing of it is signed.
  const other = settled.replace("e".repeat(64), "f".repeat(64));
  const stopped = "edge has a rollout.json and no rollout.signed: an unsigned rollout is not read, and nothing is written from it";
  mkdirSync(join(f.root, "build-0.9.21"), { recursive: true });
  const next = { ...f.add, BUILD: "0.9.21", VERSION: "0.9.21+20261224.2222222", RELEASE_SHA: "2".repeat(40) };
  for (const args of [["tick"], ["halt", "0.9.20"], ["add"]]) {
    rmSync(f.edge("rollout.signed"), { force: true });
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
