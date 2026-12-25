// What site/install.sh takes a release from: its release.signed, and on edge its rollout.signed for the CLI's build
// (installer_build.test.ts says which one), each signed by a key the script lists, and nothing else of the release's.
// Run by `sh` as `curl … | sh -s -- --no-init --no-app` runs it, from a copy of the script that lists a
// test key's certificate where the script lists fleetd's. The release is a directory on disk that a stand-in `curl`
// answers GitHub's release addresses from, writing down each address asked for; its "fleetd" is a stand-in that
// prints its version. No network, nothing installed outside a throwaway HOME.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanEnv, run, script } from "./blackbox/kit.ts";
import { tempHome } from "./helpers.ts";
import { signFile, testKey } from "./release_signing.ts";

setDefaultTimeout(120_000);

const INSTALLER = readFileSync(join(import.meta.dir, "../../site/install.sh"), "utf8");
const KEY = testKey();
const OTHER = testKey();
const ASSETS = ["linux", "darwin"].flatMap((os) => ["x64", "arm64"].map((arch) => `fleetd-bun-${os}-${arch}`));
const RELEASES = "https://github.com/unlaboredlabs/fleetd/releases";
const EDGE = `${RELEASES}/download/edge`;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

const version = (build: string) => `${build}+20261224.${build.replace(/\D/g, "").padStart(7, "0")}`;
/** The CLI of `build`: each architecture's own bytes. */
const cli = (build: string, asset: string) => `#!/bin/sh\n# ${asset}\necho "${version(build)}"\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const shas = (build: string) => Object.fromEntries(ASSETS.map((asset) => [asset, sha256(cli(build, asset))]));
const releaseJson = (build: string, sums: Record<string, string> = shas(build)) => `${JSON.stringify({ channel: "edge", build, cliVersion: version(build), sha256: sums }, null, 2)}\n`;
const sumsFile = (build: string) => ASSETS.map((asset) => `${sha256(cli(build, asset))}  ${asset}\n`).join("");
/** A rollout whose one build, `build`, has been with everyone for hours. */
const rolloutJson = (build: string) =>
  `${JSON.stringify({ serial: 7, builds: [{ build, version: version(build), sha256: shas(build), passedAt: new Date(Date.now() - 9 * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z") }] }, null, 2)}\n`;

/** curl, as the installer calls it: GitHub's release addresses are files under $FEED (a tag's under its name, the
 * latest release's under `latest`), anything else isn't there (22, curl's own status for a 404); $CURL_EXIT is the
 * status of a curl that reached nothing. */
const CURL = `out="" url="" head=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -I) head=1 ;;
    --connect-timeout | --speed-limit | --speed-time | --retry | -w | -D | -r | --max-filesize) shift ;;
    -*) ;;
    *) url="$1" ;;
  esac
  shift
done
# A look at a file's size before its download (probe_range) is no download.
[ "$head" = 0 ] || exit 22
printf '%s\\n' "$url" >>"$FEED/asked"
[ -z "\${CURL_EXIT:-}" ] || exit "$CURL_EXIT"
case "$url" in
  https://github.com/unlaboredlabs/fleetd/releases/download/*) file="$FEED/\${url#https://github.com/unlaboredlabs/fleetd/releases/download/}" ;;
  https://github.com/unlaboredlabs/fleetd/releases/latest/download/*) file="$FEED/latest/\${url#https://github.com/unlaboredlabs/fleetd/releases/latest/download/}" ;;
  *) exit 22 ;;
esac
[ -f "$file" ] || exit 22
if [ -n "$out" ]; then cp "$file" "$out"; else cat "$file"; fi
`;

type Files = Record<string, Uint8Array | string>;

/** The pinned copies of `build`'s CLIs, as a release keeps them: in `dir`, beside the edge release's own files. */
const builds = (build: string, dir = ""): Files => Object.fromEntries(ASSETS.map((asset) => [`${dir}${asset}-${sha256(cli(build, asset)).slice(0, 16)}`, cli(build, asset)]));
/** `build`'s copies where a rollout's pick is downloaded from: its own release, and build-<number> in a directory of
 * someone's own. */
const kept = (build: string): Files => ({ ...builds(build, `../build-${build}/`), ...builds(build, `build-${build}/`) });
const put = (dir: string, files: Files) => {
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), bytes);
  }
};

/** fleetd's edge release holding `files` (a name that starts with `../` is another release's), and a copy of the installer that lists `certs` and holds builds from `floor` up. */
function release(files: Files, opts: { certs?: string[]; floor?: string } = {}) {
  const home = tempHome();
  cleanups.push(home.done);
  const feed = join(home.dir, "feed");
  const edge = join(feed, "edge");
  mkdirSync(edge, { recursive: true });
  put(edge, files);
  const user = join(home.dir, "home");
  mkdirSync(user);
  const bin = join(home.dir, "bin");
  mkdirSync(bin);
  script(join(bin, "curl"), CURL);
  // The installer's `sleep` is when a build going up finishes: what `sleep.next` holds is in the release after it.
  script(join(bin, "sleep"), 'echo "sleep $1" >>"$FEED/asked"\n[ ! -d "$FEED/next" ] || cp "$FEED/next/"* "$FEED/edge/"\n');
  const file = join(home.dir, "install.sh");
  writeFileSync(
    file,
    INSTALLER.replace(/(?<=\n {2}cat <<'CERTS'\n)[\s\S]*?(?=CERTS\n)/, (opts.certs ?? [KEY.cert]).join("")).replace(/^min_build=.*$/m, `min_build=${opts.floor ?? "0.9.900"}`),
  );
  const install = (env: Record<string, string | undefined> = {}, args = ["--no-init", "--no-app"]) =>
    run(
      ["sh", file, ...args],
      cleanEnv({
        HOME: user,
        FEED: feed,
        PATH: `${bin}:${process.env.PATH}`,
        XDG_DATA_HOME: undefined,
        XDG_CONFIG_HOME: undefined,
        XDG_RUNTIME_DIR: undefined,
        ZDOTDIR: undefined,
        DISPLAY: undefined,
        WAYLAND_DISPLAY: undefined,
        ...env,
      }),
    );
  const at = join(user, ".fleetd/bin/fleetd");
  /** The version of the CLI in place. */
  const has = () => (existsSync(at) ? /echo "(.*)"/.exec(readFileSync(at, "utf8"))?.[1] : undefined);
  /** What was asked of the release, in order: its files' names, and each wait. */
  const asked = () => (existsSync(join(feed, "asked")) ? readFileSync(join(feed, "asked"), "utf8").split("\n").slice(0, -1) : []).map((line) => line.replace(`${EDGE}/`, "").replace(`${RELEASES}/download/`, "../"));
  /** What the release holds once the installer has waited. */
  const next = (later: Files) => {
    mkdirSync(join(feed, "next"), { recursive: true });
    put(join(feed, "next"), later);
  };
  return { dir: home.dir, edge, bin, install, has, asked, next };
}

/** A release fleetd signed, of `build`, which its signed rollout has with everyone; the plain files beside them name
 * other builds: release.json and SHA256SUMS 0.9.999, rollout.json 0.9.998. */
const signedRelease = (build: string, key = KEY.key): Files => ({
  "release.signed": signFile("release", releaseJson(build), key),
  "rollout.signed": signFile("rollout", rolloutJson(build), key),
  "release.json": releaseJson("0.9.999"),
  "rollout.json": rolloutJson("0.9.998"),
  SHA256SUMS: sumsFile("0.9.999"),
  ...Object.fromEntries(ASSETS.map((asset) => [asset, cli("0.9.999", asset)])),
  ...builds("0.9.999"),
  ...kept("0.9.998"),
  ...builds(build),
  ...kept(build),
});

const plain = (names: string[]) => names.filter((name) => name === "release.json" || name === "rollout.json" || name === "SHA256SUMS" || ASSETS.includes(name));

test("the install line installs the build its release's signed files name, by the checksum there, and asks for no plain file", async () => {
  const r = release(signedRelease("0.9.905"));
  const out = await r.install();
  expect(out.code, out.stderr).toBe(0);
  expect(r.has()).toBe(version("0.9.905"));
  expect(out.stdout + out.stderr).toContain(`edge · ${version("0.9.905")}`);
  const mine = r.asked().filter((name) => name.includes("fleetd-bun-"));
  expect(mine).toHaveLength(1);
  expect(r.asked()).toEqual(["release.signed", "rollout.signed", mine[0]!]);
  expect(mine[0]).toMatch(/^\.\.\/build-0\.9\.905\/fleetd-bun-(linux|darwin)-(x64|arm64)-[0-9a-f]{16}$/);
});

test("a release.signed that a listed key didn't sign as it is installs nothing, and no plain file is asked for in its place", async () => {
  const good = signFile("release", releaseJson("0.9.905"), KEY.key);
  const at = (index: number) => {
    const changed = Uint8Array.from(good);
    changed[index] = changed[index]! ^ 1;
    return changed;
  };
  const notOurs = "fleetd: release.signed isn't signed by fleetd's release key; nothing was changed";
  const notSigned = "fleetd: release.signed isn't a signed release file (its first line isn't `fleetd release v1`); nothing was changed";
  const cases: [string, Uint8Array | string, string][] = [
    ["one byte of the JSON changed", at(good.length - 3), notOurs],
    ["one byte of the signature changed", at(30), notOurs],
    ["signed by another key", signFile("release", releaseJson("0.9.905"), OTHER.key), notOurs],
    ["a rollout's signature", signFile("rollout", releaseJson("0.9.905"), KEY.key), notSigned],
    ["release.json itself under the name", releaseJson("0.9.905"), notSigned],
    ["cut short", good.subarray(0, good.length - 20), notOurs],
    ["empty", "", notSigned],
  ];
  for (const [what, file, why] of cases) {
    const r = release({ ...signedRelease("0.9.905"), "release.signed": file });
    const out = await r.install();
    expect([what, out.code]).toEqual([what, 1]);
    expect([what, out.stderr]).toEqual([what, expect.stringContaining(why)]);
    expect([what, r.has()]).toEqual([what, undefined]);
    expect([what, r.asked()]).toEqual([what, ["release.signed"]]);
  }
});

test("a release of fleetd's with no release.signed installs nothing, whatever its release.json and SHA256SUMS say", async () => {
  const { "release.signed": signed, ...unsigned } = signedRelease("0.9.905");
  const r = release(unsigned);
  const out = await r.install();
  expect(out.code).toBe(1);
  expect(out.stderr).toContain(`fleetd: could not download ${EDGE}/release.signed\n`);
  expect(r.has()).toBeUndefined();
  // A build going up replaces the file: the installer looks once more, 10 s on.
  expect(r.asked()).toEqual(["release.signed", "sleep 10", "release.signed"]);

  const up = release(unsigned);
  up.next({ "release.signed": signed! });
  const then = await up.install();
  expect(then.code, then.stderr).toBe(0);
  expect(up.has()).toBe(version("0.9.905"));
  expect(plain(up.asked())).toEqual([]);
});

test("a release of fleetd's with no rollout.signed installs nothing, whatever its rollout.json says", async () => {
  const { "rollout.signed": signed, ...unsigned } = signedRelease("0.9.905");
  const r = release(unsigned);
  const out = await r.install();
  expect(out.code).toBe(1);
  expect(out.stderr).toContain(`fleetd: download failed: ${EDGE}/rollout.signed\n`);
  expect(r.has()).toBeUndefined();
  // A rollout's step replaces the file: the installer looks once more, 10 s on.
  expect(r.asked()).toEqual(["release.signed", "rollout.signed", "sleep 10", "rollout.signed"]);

  const up = release(unsigned);
  up.next({ "rollout.signed": signed! });
  const then = await up.install();
  expect(then.code, then.stderr).toBe(0);
  expect(up.has()).toBe(version("0.9.905"));
  expect(plain(up.asked())).toEqual([]);
});

test("a download that isn't the build the signed release names is refused, and nothing is installed", async () => {
  const files = signedRelease("0.9.905");
  // One changed byte in each build, under the name the signed files give it.
  for (const name of Object.keys({ ...builds("0.9.905"), ...kept("0.9.905") })) files[name] = `${files[name]}#`;
  const r = release(files);
  const out = await r.install();
  expect(out.code).toBe(1);
  expect(out.stderr).toMatch(/fleetd: checksum mismatch for fleetd-bun-\S+ \(expected [0-9a-f]{64}, got [0-9a-f]{64}\); not installing/);
  expect(r.has()).toBeUndefined();
  expect(plain(r.asked())).toEqual([]);
});

test("a signed release has no file its release.signed doesn't list: SHA256SUMS doesn't stand in", async () => {
  // A release with no rollout of its own, where the CLI is the release's: the latest stable one.
  const { "rollout.signed": _rollout, "rollout.json": _plain, ...files } = signedRelease("0.9.905");
  files["release.signed"] = signFile("release", releaseJson("0.9.905", { "fleetd-desktop-macos-universal.zip": "a".repeat(64) }), KEY.key);
  const r = release(Object.fromEntries(Object.entries(files).map(([name, bytes]) => [`../latest/${name}`, bytes])));
  const out = await r.install({ FLEETD_CHANNEL: "stable" });
  expect(out.code).toBe(1);
  expect(out.stderr).toContain("fleetd: nothing to install from");
  expect(r.has()).toBeUndefined();
  expect(r.asked()).toEqual([`${RELEASES}/latest/download/release.signed`]);
});

test("a signed release of a build older than the installer holds installs nothing", async () => {
  for (const [build, floor, installs] of [
    ["0.9.905", "0.9.906", false],
    ["0.9.905", "0.10.0", false],
    ["0.9.905", "0.9.905", true],
    ["0.9.905", "0.9.99", true],
  ] as const) {
    const r = release(signedRelease(build), { floor });
    const out = await r.install();
    expect([floor, out.code === 0]).toEqual([floor, installs]);
    expect([floor, r.has()]).toEqual([floor, installs ? version(build) : undefined]);
    if (!installs) expect(out.stderr).toContain(`fleetd: the release offers fleetd ${build}, older than this installer installs (${floor}); nothing was changed`);
  }
  // A signed release that names no build at all.
  const none = release({ ...signedRelease("0.9.905"), "release.signed": signFile("release", JSON.stringify({ cliVersion: version("0.9.905"), sha256: shas("0.9.905") }), KEY.key) });
  const out = await none.install();
  expect(out.code).toBe(1);
  expect(out.stderr).toContain("fleetd: the release offers fleetd a build with no number, older than this installer installs");
  expect(none.has()).toBeUndefined();
});

test("with a second certificate listed, either key's release is taken; a list of one takes only its own", async () => {
  for (const key of [KEY.key, OTHER.key]) {
    const r = release(signedRelease("0.9.905", key), { certs: [KEY.cert, OTHER.cert] });
    const out = await r.install();
    expect(out.code, out.stderr).toBe(0);
    expect(r.has()).toBe(version("0.9.905"));
  }
  const one = release(signedRelease("0.9.905", OTHER.key));
  expect((await one.install()).code).toBe(1);
  expect(one.has()).toBeUndefined();
});

test("without openssl the install line stops and names it; with no network it says so; neither installs anything", async () => {
  const r = release(signedRelease("0.9.905"));
  // Every tool of this machine but openssl. A name is linked once: /bin is often /usr/bin again, and a link there
  // that points nowhere exists without `existsSync` saying so.
  const tools = join(r.dir, "tools");
  mkdirSync(tools);
  const linked = new Set(["openssl"]);
  for (const dir of ["/usr/bin", "/bin"]) {
    for (const name of readdirSync(dir)) {
      if (linked.has(name)) continue;
      linked.add(name);
      symlinkSync(join(dir, name), join(tools, name));
    }
  }
  expect(Bun.which("openssl", { PATH: `${r.bin}:${tools}` })).toBeNull();
  const bare = await r.install({ PATH: `${r.bin}:${tools}` });
  expect(bare.code).toBe(1);
  expect(bare.stderr).toContain("fleetd: need openssl to check fleetd's release\nInstall it with this machine's package manager (sudo apt install openssl, say), then run the installer again.");
  expect(r.has()).toBeUndefined();
  expect(r.asked()).toEqual(["release.signed"]);

  const off = release(signedRelease("0.9.905"));
  const out = await off.install({ CURL_EXIT: "6" });
  expect(out.code).toBe(1);
  expect(out.stderr).toContain("fleetd: could not download fleetd: this machine can't look up github.com");
  expect(off.has()).toBeUndefined();
  // No answer is the network's: no second look, no other file.
  expect(off.asked()).toEqual(["release.signed"]);
});

test("a release directory of someone's own (FLEETD_BASE_URL): its release.signed is checked the same way, and without one its plain files are read", async () => {
  const dir = (files: Files) => {
    const r = release(files);
    // The real curl reads the directory: nothing here is GitHub's.
    const install = () => r.install({ FLEETD_BASE_URL: `file://${r.edge}`, PATH: process.env.PATH });
    return { ...r, install };
  };
  const { "release.signed": _signed, "rollout.signed": _rollout, ...unsigned } = signedRelease("0.9.905");
  const own = dir(unsigned);
  const out = await own.install();
  expect(out.code, out.stderr).toBe(0);
  expect(own.has()).toBe(version("0.9.999"));

  const ours = dir(signedRelease("0.9.905"));
  expect((await ours.install()).code).toBe(0);
  expect(ours.has()).toBe(version("0.9.905"));

  const theirs = dir(signedRelease("0.9.905", OTHER.key));
  const refused = await theirs.install();
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("fleetd: release.signed isn't signed by fleetd's release key; nothing was changed");
  expect(theirs.has()).toBeUndefined();
});

test("a script that lists no certificate (a fork that signs nothing) reads the plain files, as before", async () => {
  // The plain rollout has 0.9.998 with everyone; a release with no rollout gives its newest build.
  for (const [rollout, gets] of [
    [true, "0.9.998"],
    [false, "0.9.999"],
  ] as const) {
    const { "rollout.json": plainRollout, ...files } = signedRelease("0.9.905", OTHER.key);
    const r = release(rollout ? { ...files, "rollout.json": plainRollout! } : files, { certs: ["\n"] });
    const out = await r.install();
    expect(out.code, out.stderr).toBe(0);
    expect([rollout, r.has()]).toEqual([rollout, version(gets)]);
    expect(r.asked().filter((name) => name.endsWith(".signed"))).toEqual([]);
  }
});

test("a worker's --version is asked of fleetd's own releases: an edge build's of the signed rollout and that build's release, a tagged one's of its own", async () => {
  const going = { build: "0.9.906", version: version("0.9.906"), sha256: shas("0.9.906") };
  const rollout = `${JSON.stringify({ serial: 8, builds: [going, ...(JSON.parse(rolloutJson("0.9.905")) as { builds: unknown[] }).builds] }, null, 2)}\n`;
  const tagged = `${JSON.stringify({ channel: "stable", build: "1.2.3", cliVersion: "1.2.3", sha256: shas("1.2.3") }, null, 2)}\n`;
  const r = release({
    ...signedRelease("0.9.905"),
    "rollout.signed": signFile("rollout", rollout, KEY.key),
    ...kept("0.9.906"),
    "../v1.2.3/release.signed": signFile("release", tagged, KEY.key),
    ...builds("1.2.3", "../v1.2.3/"),
  });
  const join = (named: string) => r.install({ FLEETD_JOIN_CODE: "code-1" }, ["--no-app", "--join", "http://devbox.example.ts.net:4790", "--version", named]);
  for (const [named, files, has] of [
    [version("0.9.906"), ["release.signed", "rollout.signed", "../build-0.9.906/"], version("0.9.906")],
    ["1.2.3", ["../v1.2.3/release.signed", "../v1.2.3/"], version("1.2.3")],
  ] as const) {
    const from = r.asked().length;
    const out = await join(named);
    expect(out.code, out.stderr).toBe(0);
    expect(r.has()).toBe(has);
    const asked = r.asked().slice(from);
    expect(asked.map((name) => name.replace(/fleetd-bun-.*$/, ""))).toEqual([...files]);
    expect(plain(asked)).toEqual([]);
  }
});
