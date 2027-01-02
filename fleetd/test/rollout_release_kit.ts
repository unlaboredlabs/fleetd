// .github/release/rollout.ts run for real against a stand-in `gh` that keeps each release as a directory: a build
// added by publish, its pass on the first ring's self-check and the gate (the cloud saying nothing), the desktop
// app's stage feeds, and a halt, a pull and a resume, each read back from rollout.json as hubs read it; an urgent fix
// sent to everyone at once, and launch day's drill: a dry-run halt, then a real halt and resume.
import { afterAll, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifySigned } from "../src/update/signed.ts";
import { tempHome } from "./helpers.ts";
import { signerEnv, testKey } from "./release_signing.ts";

export const ROOT = resolve(import.meta.dir, "../..");
export const KEY = testKey();

/** `gh release …` over `releases/<tag>/<file>`, and `gh api` on a file's own address (`<dir>/#<inode>`, whatever its
 * name): what rollout.ts and replace.sh ask of it. */
const gh = (releases: string) => `#!/usr/bin/env bun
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
// GH_LANDS=<dir>: another run's whole write (the files in <dir>) lands in the middle of this run's, once: right after
// this one first reads rollout.signed or, by GH_LANDS_AT, once its own new one is up beside the old ("sent"), or as it
// takes the old one's name away ("named").
const landed = (at, when) => {
  const lands = process.env.GH_LANDS;
  if (!lands || !existsSync(lands) || (process.env.GH_LANDS_AT ?? "read") !== when) return;
  for (const f of readdirSync(lands)) {
    // A file of its own, as each upload is on GitHub: the one it replaces keeps its address under another name.
    if (existsSync(join(at, f))) renameSync(join(at, f), join(at, "old-20200101T000000Z-1-" + f));
    copyFileSync(join(lands, f), join(at, f));
  }
  rmSync(lands, { recursive: true });
};
if (group === "api") {
  const [, , , , method, address, , name] = process.argv;
  const [at, id] = address.split("/#");
  const file = readdirSync(at).find((n) => String(statSync(join(at, n)).ino) === id);
  if (!file) fail("HTTP 404: Not Found");
  if (method === "DELETE") rmSync(join(at, file));
  else {
    const to = name.slice("name=".length);
    if (to.startsWith("old-") && file === "rollout.signed") landed(at, "named");
    if (existsSync(join(at, to))) fail("HTTP 422: Validation Failed, already_exists");
    renameSync(join(at, readdirSync(at).find((n) => String(statSync(join(at, n)).ino) === id)), join(at, to));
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
  if (name === "rollout.signed") landed(dir, "read");
} else if (cmd === "upload") {
  if (!existsSync(dir)) fail("release not found");
  for (const f of rest.filter((a) => !a.startsWith("--"))) copyFileSync(f, join(dir, basename(f)));
  if (rest.some((f) => basename(f) === "rollout.json")) crossed(dir);
  if (rest.some((f) => basename(f).endsWith("-rollout.signed"))) landed(dir, "sent");
  // GH_ALWAYS=<dir>: another run's rollout.signed is there before each of this run's, one of that directory's two in turn.
  const turns = process.env.GH_ALWAYS;
  if (turns && rest.some((f) => basename(f).endsWith("-rollout.signed"))) {
    const is = readFileSync(join(dir, "rollout.signed"));
    const next = readdirSync(turns).map((f) => readFileSync(join(turns, f))).find((f) => !f.equals(is));
    rmSync(join(dir, "rollout.signed"));
    writeFileSync(join(dir, "rollout.signed"), next);
  }
} else if (cmd === "edit") {
  writeFileSync(join(dir, ".notes"), flag("--notes") ?? "");
} else if (cmd === "create") {
  mkdirSync(dir, { recursive: true });
} else if (cmd === "delete-asset") {
  rmSync(join(dir, rest[0]), { force: true });
} else fail("unknown " + cmd);
`;

export function setup(realTime: boolean) {
  // Each write waits 3 s nightly or 10 ms here, where a stand-in gh crosses no write.
  setDefaultTimeout(60_000);
  const home = tempHome();
  afterAll(home.done);
  const releases = join(home.dir, "releases");
  const bin = join(home.dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), gh(releases));
  chmodSync(join(bin, "gh"), 0o755);
  // The cloud's /version: not there yet, as before fleetd-cloud ships it.
  const cloud = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("not found", { status: 404 }) });
  afterAll(() => cloud.stop(true));

  // fleetd's own repo signs every rollout it writes: with a key made here, and the list that names it.
  const signer = signerEnv(home.dir, KEY.key, [KEY.cert]);
  const env = { ...process.env, ...signer, PATH: `${bin}:${process.env.PATH ?? ""}`, FLEETD_CLOUD_VERSION_URL: `http://127.0.0.1:${cloud.port}/version`, GITHUB_REPOSITORY: "unlaboredlabs/fleetd", ROLLOUT_GH_RETRY_MS: "10", ...(realTime ? {} : { ROLLOUT_SETTLE_MS: "10" }) };
  /** Run apart from this process, whose fake cloud answers meanwhile. */
  const rollout = async (args: string[], cwd = ROOT, more: Record<string, string> = {}) => {
    const child = Bun.spawn(["bun", join(ROOT, ".github/release/rollout.ts"), ...args], { cwd, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if ((await child.exited) !== 0) throw new Error(`rollout.ts ${args.join(" ")}: ${out}${err}`);
    return out;
  };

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
  return { home, releases, rollout, fresh };
}
