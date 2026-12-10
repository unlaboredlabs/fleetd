// .github/release/rollout.ts run for real against a stand-in `gh` that keeps each release as a directory: a build
// added by publish, its pass on the first ring's self-check and the gate (the cloud saying nothing), the desktop
// app's stage feeds, and a halt, a pull and a resume, each read back from rollout.json as hubs read it; an urgent fix
// sent to everyone at once, and launch day's drill: a dry-run halt, then a real halt and resume.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempHome } from "./helpers.ts";
import { REAL_TIME } from "./real_time.ts";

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
const root = ${JSON.stringify(releases)};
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

const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FLEETD_CLOUD_VERSION_URL: `http://127.0.0.1:${cloud.port}/version`, GITHUB_REPOSITORY: "unlaboredlabs/fleetd", ROLLOUT_GH_RETRY_MS: "10", ...(REAL_TIME ? {} : { ROLLOUT_SETTLE_MS: "10" }) };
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
