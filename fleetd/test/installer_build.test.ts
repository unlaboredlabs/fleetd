// Which build site/install.sh gives a newcomer: the newest one the signed rollout has with everyone, never the one
// still going out; and a worker (--version, as `fleetd pair --worker --mac` prints it): its workspace's own build while
// the rollout lists it. Run by `sh` from a copy of the script that lists a test key, against a release directory on
// disk (FLEETD_BASE_URL=file://…) whose "fleetd" is a stand-in that prints its version.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, run, script } from "./blackbox/kit.ts";
import { joinLine, macFlags } from "../src/cli/pair.ts";
import { versionLine } from "../src/cli/versions.ts";
import { tempHome } from "./helpers.ts";
import { signFile, testKey } from "./release_signing.ts";

setDefaultTimeout(60_000);

const INSTALLER = readFileSync(join(import.meta.dir, "../../site/install.sh"), "utf8");
const KEY = testKey();
const HOUR = 3_600_000;
const ASSETS = ["linux", "darwin"].flatMap((os) => ["x64", "arm64"].map((arch) => `fleetd-bun-${os}-${arch}`));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString().replace(/\.\d+Z$/, "Z");
const version = (build: string) => `${build}+20261224.${build.replace(/\D/g, "").padStart(7, "0")}`;
/** The CLI of `build`: each architecture's own bytes. */
const cli = (build: string, asset: string) => `#!/bin/sh\n# ${asset}\necho "${version(build)}"\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const shas = (build: string) => Object.fromEntries(ASSETS.map((asset) => [asset, sha256(cli(build, asset))]));

type Entry = { build: string; [field: string]: unknown };

/** A release directory: release.json with 0.9.907, the newest, and each of `builds` under its own build-<number>. */
function release(builds: Entry[] | undefined, opts: { floor?: string; key?: string } = {}) {
  const home = tempHome();
  cleanups.push(home.done);
  const base = join(home.dir, "assets");
  const put = (dir: string, build: string) => {
    mkdirSync(dir, { recursive: true });
    for (const [asset, sha] of Object.entries(shas(build))) writeFileSync(join(dir, `${asset}-${sha.slice(0, 16)}`), cli(build, asset));
  };
  put(base, "0.9.907");
  writeFileSync(join(base, "release.json"), JSON.stringify({ channel: "edge", build: "0.9.907", cliVersion: version("0.9.907"), sha256: shas("0.9.907") }, null, 2));
  if (builds) {
    for (const { build } of builds) put(join(base, `build-${build}`), build);
    const rollout = { serial: 7, builds: builds.map(({ build, ...rest }) => ({ build, version: version(build), sha256: shas(build), ...rest })) };
    writeFileSync(join(base, "rollout.signed"), signFile("rollout", `${JSON.stringify(rollout, null, 2)}\n`, opts.key ?? KEY.key));
  }
  const user = join(home.dir, "home");
  mkdirSync(user);
  const file = join(home.dir, "install.sh");
  writeFileSync(
    file,
    INSTALLER.replace(/(?<=\n {2}cat <<'CERTS'\n)[\s\S]*?(?=CERTS\n)/, KEY.cert).replace(/^min_build=.*$/m, `min_build=${opts.floor ?? "0.9.900"}`),
  );
  const install = (args = ["--no-init", "--no-app"], code?: string) =>
    run(
      ["sh", file, ...args],
      cleanEnv({ HOME: user, FLEETD_BASE_URL: `file://${base}`, FLEETD_JOIN_CODE: code, XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined, XDG_RUNTIME_DIR: undefined, ZDOTDIR: undefined, DISPLAY: undefined, WAYLAND_DISPLAY: undefined }),
    );
  /** A worker's install, joining a workspace that runs `named`. */
  const join_ = (named: string) => install(["--no-app", "--join", HUB, "--version", named], "code-1");
  const bin = join(user, ".fleetd/bin/fleetd");
  /** The version of the CLI in place. */
  const has = () => (existsSync(bin) ? /echo "(.*)"/.exec(readFileSync(bin, "utf8"))?.[1] : undefined);
  return { install, join: join_, has, bin };
}

const HUB = "http://devbox.example.ts.net:4790";
/** What a worker is told when it gets another build than its workspace runs. */
const other = (named: string, gets: string) => `the edge release doesn't offer your workspace's build (${named}), so this machine gets ${gets}.`;

test("a newcomer gets the newest build that has reached everyone, not one still going out, halted or pulled", async () => {
  const r = release([
    { build: "0.9.907", hubPassedAt: ago(9), notes: ['says "passedAt":"2020-01-01T00:00:00Z" and {"build":"0.9.1"}'] },
    { build: "0.9.906", passedAt: ago(2.9) },
    { build: "0.9.905", passedAt: ago(5), haltedAt: ago(4) },
    { build: "0.9.904", passedAt: ago(6), pulledAt: ago(1) },
    { build: "0.9.903", passedAt: ago(3.1), appVersion: version("0.9.902") },
    { build: "0.9.902", passedAt: ago(20) },
  ]);
  const out = await r.install();
  expect(out.code, out.stderr).toBe(0);
  expect(r.has()).toBe(version("0.9.903"));
  // What it says it installs is what it installed.
  expect(out.stdout + out.stderr).toContain(`edge · ${version("0.9.903")}`);
  expect(out.stdout + out.stderr).not.toContain("0.9.907");
});

test("a machine that has a newer fleetd is never taken back to an older one", async () => {
  const r = release([{ build: "0.9.907", passedAt: ago(1) }, { build: "0.9.903", passedAt: ago(9) }]);
  for (const [had, gets] of [["0.9.906", "0.9.907"], ["0.9.903", "0.9.903"], ["0.9.902", "0.9.903"]] as const) {
    mkdirSync(join(r.bin, ".."), { recursive: true });
    script(r.bin, `echo "${versionLine(version(had)).trim()}"\n`);
    const out = await r.install();
    expect(out.code, out.stderr).toBe(0);
    expect([had, r.has()]).toEqual([had, version(gets)]);
  }
});

test("a rollout someone else signed, one with no build for everyone, or one below the floor installs nothing", async () => {
  const old = [{ build: "0.9.903", passedAt: ago(9) }];
  for (const [r, why] of [
    [release(old, { key: testKey().key }), "rollout.signed isn't signed by fleetd's release key; nothing was changed"],
    [release([{ build: "0.9.907", passedAt: ago(1) }]), "has reached everyone yet; nothing was changed"],
    [release(old, { floor: "0.9.904" }), "older than this installer installs (0.9.904)"],
  ] as const) {
    const out = await r.install();
    expect(out.code).toBe(1);
    expect(out.stderr).toContain(why);
    expect(r.has()).toBeUndefined();
  }
});

test("a release directory of someone's own, with no rollout, gives its one build", async () => {
  const r = release(undefined);
  const out = await r.install();
  expect(out.code, out.stderr).toBe(0);
  expect(r.has()).toBe(version("0.9.907"));
});

test("a worker gets its workspace's own build while the signed rollout lists it, however far it has gone out", async () => {
  const r = release([
    { build: "0.9.907", hubPassedAt: ago(1) },
    { build: "0.9.906", passedAt: ago(1) },
    { build: "0.9.905", passedAt: ago(5), haltedAt: ago(4) },
    { build: "0.9.903", passedAt: ago(9) },
  ]);
  for (const build of ["0.9.903", "0.9.905", "0.9.906", "0.9.907"]) {
    const out = await r.join(version(build));
    expect(out.code, out.stderr).toBe(0);
    expect(r.has()).toBe(version(build));
    expect(out.stdout + out.stderr).toContain(`edge · ${version(build)}`);
    expect(out.stdout + out.stderr).not.toContain("doesn't offer");
  }
});

test("a workspace's build that was pulled, is below the installer's floor or isn't listed gives the newest build that has reached everyone, and says so", async () => {
  const r = release([
    { build: "0.9.907", hubPassedAt: ago(1) },
    { build: "0.9.906", passedAt: ago(1) },
    { build: "0.9.904", passedAt: ago(6), pulledAt: ago(1) },
    { build: "0.9.903", passedAt: ago(9) },
    { build: "0.9.899", passedAt: ago(30) },
  ]);
  for (const named of [version("0.9.904"), version("0.9.899"), version("0.9.850"), `${version("0.9.903")}0`, "0.0.0-edge.202611231746.5+fb28642"]) {
    const out = await r.join(named);
    expect(out.code, out.stderr).toBe(0);
    expect([named, r.has()]).toEqual([named, version("0.9.903")]);
    expect(out.stdout + out.stderr).toContain(other(named, version("0.9.903")));
  }
});

test("a worker whose machine has a newer fleetd than its workspace runs is never taken back to the workspace's build", async () => {
  const r = release([{ build: "0.9.907", passedAt: ago(1) }, { build: "0.9.903", passedAt: ago(9) }]);
  mkdirSync(join(r.bin, ".."), { recursive: true });
  script(r.bin, `echo "${versionLine(version("0.9.906")).trim()}"\n`);
  const out = await r.join(version("0.9.903"));
  expect(out.code, out.stderr).toBe(0);
  expect(r.has()).toBe(version("0.9.907"));
  expect(out.stdout + out.stderr).toContain(other(version("0.9.903"), version("0.9.907")));
});

test("a worker whose machine has a fleetd between its workspace's build and the newest with everyone gets that newest, not one that was pulled", async () => {
  const r = release([
    { build: "0.9.907", passedAt: ago(4), pulledAt: ago(1) },
    { build: "0.9.906", passedAt: ago(6) },
    { build: "0.9.905", passedAt: ago(9) },
    { build: "0.9.903", passedAt: ago(20) },
  ]);
  mkdirSync(join(r.bin, ".."), { recursive: true });
  script(r.bin, `echo "${versionLine(version("0.9.905")).trim()}"\n`);
  const out = await r.join(version("0.9.903"));
  expect(out.code, out.stderr).toBe(0);
  expect(r.has()).toBe(version("0.9.906"));
  expect(out.stdout + out.stderr).toContain(other(version("0.9.903"), version("0.9.906")));
});

test("the line `fleetd pair --worker --mac` prints names the workspace's version as a build has it today, and the install line installs that build", async () => {
  const named = version("0.9.906");
  expect(named).toMatch(/^0\.\d+\.\d+\+\d{8}\.[0-9a-f]{7}$/);
  const line = joinLine(HUB, "code-1", "mac") + macFlags(named);
  expect(line).toEndWith(` --join ${HUB} --machine-id mac --mac --version ${named}`);
  // The line's own arguments, as a shell reads them; --mac's checks need a Mac at its screen, so it runs without it.
  const read = await run(["sh", "-c", `printf '%s\\n' ${line.slice(line.indexOf(" sh -s -- ") + " sh -s -- ".length)}`], cleanEnv({}));
  const args = read.stdout.split("\n").slice(0, -1);
  expect(args).toEqual(["--join", HUB, "--machine-id", "mac", "--mac", "--version", named]);
  const r = release([{ build: "0.9.907", hubPassedAt: ago(1) }, { build: "0.9.906", passedAt: ago(1) }, { build: "0.9.903", passedAt: ago(9) }]);
  const out = await r.install(["--no-app", ...args.filter((arg) => arg !== "--mac")], "code-1");
  expect(out.code, out.stderr).toBe(0);
  expect(r.has()).toBe(named);
});
