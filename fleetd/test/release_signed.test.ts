// A release's signed files: release.signed and rollout.signed, as .github/release/sign.sh writes them with the updates
// key and src/update/signed.ts reads them in fleetd's programs. Each rule on files signed here with a key made for the
// test: the JSON comes back byte for byte only when a listed key signed that file as that kind; and the release
// scripts put the signed file up beside every release.json they write. (rollout.json's: rollout_release.test.ts.)
import { afterAll, expect, test } from "bun:test";
import { X509Certificate, createPublicKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RELEASE_CERTS, certificates, signedHeader, signedName, verifySigned } from "../src/update/signed.ts";
import { tempHome } from "./helpers.ts";
import { signFile, signerEnv, testKey } from "./release_signing.ts";
import { RELEASE_ASSETS } from "./release_stand_in.ts";

const home = tempHome();
afterAll(home.done);
const ROOT = resolve(import.meta.dir, "../..");
const SIGN = join(ROOT, ".github/release/sign.sh");
const KEY = testKey();
const OTHER = testKey();
const JSON_TEXT = `${JSON.stringify({ channel: "edge", build: "0.9.20", cliVersion: "0.9.20+20261224.1111111", sha256: { "fleetd-bun-linux-x64": "e".repeat(64) } }, null, 2)}\n`;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** sign.sh as a release job runs it: its exit status and what it said. */
function sign(args: string[], env: Record<string, string>): { status: number; said: string } {
  const ran = Bun.spawnSync(["bash", SIGN, ...args], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });
  return { status: ran.exitCode, said: `${ran.stdout.toString()}${ran.stderr.toString()}` };
}

test("a file a listed key signed gives back the JSON byte for byte; anything else is refused", () => {
  const file = signFile("release", JSON_TEXT, KEY.key);
  expect(text(file).split("\n")[0]).toBe("fleetd release v1");
  expect(text(verifySigned("release", file, [KEY.cert]))).toBe(JSON_TEXT);
  // One byte of the JSON changed: a checksum's last digit.
  const changed = Uint8Array.from(file);
  const at = text(file).lastIndexOf("e");
  changed[at] = "f".charCodeAt(0);
  expect(() => verifySigned("release", changed, [KEY.cert])).toThrow("release.signed isn't signed by fleetd's release key");
  // JSON added after the signed bytes, or cut short.
  expect(() => verifySigned("release", Buffer.concat([file, Buffer.from("{}\n")]), [KEY.cert])).toThrow("isn't signed by fleetd's release key");
  expect(() => verifySigned("release", file.subarray(0, file.length - 1), [KEY.cert])).toThrow("isn't signed by fleetd's release key");
  // Another key's signature, however well formed.
  expect(() => verifySigned("release", signFile("release", JSON_TEXT, OTHER.key), [KEY.cert])).toThrow("isn't signed by fleetd's release key");
  // No signature at all: release.json as it is, under the signed file's name.
  expect(() => verifySigned("release", Buffer.from(JSON_TEXT), [KEY.cert])).toThrow("release.signed isn't a signed release file");
  expect(() => verifySigned("release", new Uint8Array(), [KEY.cert])).toThrow("isn't a signed release file");
  // A signature line that isn't one.
  const lines = text(file).split("\n");
  expect(() => verifySigned("release", Buffer.from([lines[0], "not base64!", ...lines.slice(2)].join("\n")), [KEY.cert])).toThrow("signature line isn't base64");
  expect(() => verifySigned("release", Buffer.from([lines[0], "", ...lines.slice(2)].join("\n")), [KEY.cert])).toThrow("signature line isn't base64");
  // No list to check against: nothing passes.
  expect(() => verifySigned("release", file, [])).toThrow("isn't signed by fleetd's release key");
});

test("a signature of one kind never passes for the other, nor for the updates key's other signatures", () => {
  const rollout = signFile("rollout", JSON_TEXT, KEY.key);
  expect(text(verifySigned("rollout", rollout, [KEY.cert]))).toBe(JSON_TEXT);
  expect(() => verifySigned("release", rollout, [KEY.cert])).toThrow("release.signed isn't a signed release file (its first line isn't `fleetd release v1`)");
  // The same signature under the other kind's first line.
  const lines = text(rollout).split("\n");
  expect(() => verifySigned("release", Buffer.from([signedHeader("release"), ...lines.slice(1)].join("\n")), [KEY.cert])).toThrow("isn't signed by fleetd's release key");
  // The first lines the key's other signatures are made under (the desktop app's pages, the web bundle) are not these.
  for (const kind of ["release", "rollout"] as const) {
    expect(signedHeader(kind)).toBe(`fleetd ${kind} v1`);
    expect(signedName(kind)).toBe(`${kind}.signed`);
  }
  const bundles = readFileSync(join(ROOT, "app/desktop/src/main/renderer-bundle.ts"), "utf8");
  expect(bundles).not.toContain(signedHeader("release"));
  expect(bundles).not.toContain(signedHeader("rollout"));
});

test("a second certificate in the list signs too, so the key can change: listed one build, signing the next", () => {
  const old = signFile("release", JSON_TEXT, KEY.key);
  const next = signFile("release", JSON_TEXT, OTHER.key);
  const both = certificates(`${KEY.cert}${OTHER.cert}`);
  expect(both).toEqual([KEY.cert.trim(), OTHER.cert.trim()]);
  // A build that lists both takes a release signed by either.
  expect(text(verifySigned("release", old, both))).toBe(JSON_TEXT);
  expect(text(verifySigned("release", next, both))).toBe(JSON_TEXT);
  // One entry that isn't a key doesn't stop the others from being read.
  expect(text(verifySigned("release", next, ["-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", OTHER.cert]))).toBe(JSON_TEXT);
  // Once the old key has left the list, its releases are refused.
  expect(() => verifySigned("release", old, [OTHER.cert])).toThrow("isn't signed by fleetd's release key");
});

test("the list built into the program is fleetd's updates certificate: an RSA key, read whatever its dates say", () => {
  expect(RELEASE_CERTS.length).toBeGreaterThan(0);
  expect(RELEASE_CERTS).toEqual(certificates(readFileSync(join(ROOT, "fleetd/src/update/release-certs.pem"), "utf8")));
  for (const cert of RELEASE_CERTS) {
    const key = createPublicKey(cert);
    expect(key.asymmetricKeyType).toBe("rsa");
    expect(key.asymmetricKeyDetails?.modulusLength).toBeGreaterThanOrEqual(2048);
  }
  // The one the desktop app's page updates are checked with (its SHA-256 fingerprint, as `openssl x509 -fingerprint` says it).
  expect(new X509Certificate(RELEASE_CERTS[0]!).fingerprint256).toBe("34:9C:8F:DD:32:25:58:41:E8:E3:C3:19:4E:F6:C5:7A:88:AA:53:29:C7:C2:30:73:F5:CC:41:64:3C:E3:76:16");
  // Nothing signed with a test's key passes it.
  expect(() => verifySigned("release", signFile("release", JSON_TEXT, KEY.key))).toThrow("isn't signed by fleetd's release key");
});

test("a certificate past its dates still checks: only its key is read", () => {
  const dir = join(home.dir, "expired");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "key.pem"), KEY.key, { mode: 0o600 });
  // Valid for one day from 2001: long past, as the real one will be for a machine switched on again years from now.
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-new", "-key", join(dir, "key.pem"), "-subj", "/CN=test", "-days", "1", "-set_serial", "1", "-not_before", "20010101000000Z", "-not_after", "20010102000000Z", "-out", join(dir, "cert.pem")]);
  // An openssl from before -not_before (LibreSSL, OpenSSL 1.1): a certificate of one day, checked as it is.
  if (made.exitCode !== 0) Bun.spawnSync(["openssl", "req", "-x509", "-new", "-key", join(dir, "key.pem"), "-subj", "/CN=test", "-days", "1", "-out", join(dir, "cert.pem")]);
  const cert = readFileSync(join(dir, "cert.pem"), "utf8");
  expect(certificates(cert)).toHaveLength(1);
  if (made.exitCode === 0) expect(Date.parse(new X509Certificate(cert).validTo)).toBeLessThan(Date.now());
  const file = signFile("release", JSON_TEXT, KEY.key);
  expect(text(verifySigned("release", file, certificates(cert)))).toBe(JSON_TEXT);
  // sign.sh's own check (openssl, as the installer's) reads it the same way.
  writeFileSync(join(dir, "release.signed"), file);
  expect(sign(["verify", "release", join(dir, "release.signed")], { RELEASE_CERTS: join(dir, "cert.pem") }).status).toBe(0);
});

test("sign.sh and the program agree: each takes what the other's signer wrote, and refuses the same files", () => {
  const dir = join(home.dir, "interop");
  mkdirSync(dir, { recursive: true });
  const env = signerEnv(dir, KEY.key, [KEY.cert]);
  writeFileSync(join(dir, "release.json"), JSON_TEXT);
  for (const kind of ["release", "rollout"] as const) {
    // sign.sh's file, read by the program.
    const made = sign([kind, join(dir, "release.json"), join(dir, `${kind}.signed`)], env);
    expect([made.status, made.said]).toEqual([0, expect.stringContaining(`signed ${kind}.signed`)]);
    expect(made.said).not.toContain("PRIVATE KEY");
    const file = readFileSync(join(dir, `${kind}.signed`));
    expect(text(verifySigned(kind, file, [KEY.cert]))).toBe(JSON_TEXT);
    // The same bytes as the test's own signer makes: one format, not two that happen to check.
    expect(Buffer.from(file).equals(Buffer.from(signFile(kind, JSON_TEXT, KEY.key)))).toBe(true);
    // And back out through openssl, the JSON whole.
    const back = sign(["verify", kind, join(dir, `${kind}.signed`), join(dir, "back.json")], { RELEASE_CERTS: env.RELEASE_CERTS });
    expect([back.status, readFileSync(join(dir, "back.json"), "utf8")]).toEqual([0, JSON_TEXT]);
  }
  const refused = (name: string, bytes: Uint8Array, kind: "release" | "rollout" = "release", certs = [KEY.cert]) => {
    writeFileSync(join(dir, name), bytes);
    const list = join(dir, `${name}.certs.pem`);
    writeFileSync(list, certs.join(""));
    expect(() => verifySigned(kind, bytes, certificates(certs.join("")))).toThrow();
    expect([name, sign(["verify", kind, join(dir, name)], { RELEASE_CERTS: list }).status]).toEqual([name, 1]);
  };
  const file = readFileSync(join(dir, "release.signed"));
  const changed = Uint8Array.from(file);
  changed[changed.length - 3] = changed[changed.length - 3]! ^ 1;
  refused("changed", changed);
  refused("unsigned", Buffer.from(JSON_TEXT));
  refused("other-key", signFile("release", JSON_TEXT, OTHER.key));
  refused("other-kind", file, "rollout");
  refused("no-list", file, "release", []);
  // A list of two: sign.sh's check takes either key's file, as the program does.
  const both = signerEnv(dir, OTHER.key, [KEY.cert, OTHER.cert]);
  expect(sign(["verify", "release", join(dir, "release.signed")], { RELEASE_CERTS: both.RELEASE_CERTS }).status).toBe(0);
  expect(sign(["release", join(dir, "release.json"), join(dir, "next.signed")], both).status).toBe(0);
  expect(text(verifySigned("release", readFileSync(join(dir, "next.signed")), [KEY.cert, OTHER.cert]))).toBe(JSON_TEXT);
});

test("sign.sh signs only with a key the programs' list names; without one fleetd's own repo stops and a fork goes unsigned", () => {
  const dir = join(home.dir, "keys");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "release.json"), JSON_TEXT);
  const out = join(dir, "release.signed");
  const run = (env: Record<string, string>) => sign(["release", join(dir, "release.json"), out], env);
  // A key that isn't the list's: no file, and the publish stops.
  const wrong = run({ ...signerEnv(dir, OTHER.key, [KEY.cert]), GITHUB_REPOSITORY: "unlaboredlabs/fleetd" });
  expect([wrong.status, existsSync(out)]).toEqual([1, false]);
  expect(wrong.said).toContain("UPDATES_PRIVATE_KEY_PEM isn't the key fleetd's programs take releases from");
  // The list the program carries is the default: a test's key never signs against it.
  expect(run({ UPDATES_PRIVATE_KEY_PEM: KEY.key }).status).toBe(1);
  // No key.
  const none = run({ GITHUB_REPOSITORY: "unlaboredlabs/fleetd" });
  expect([none.status, existsSync(out)]).toEqual([1, false]);
  expect(none.said).toContain("UPDATES_PRIVATE_KEY_PEM is not set");
  const fork = run({ GITHUB_REPOSITORY: "someone/fleetd" });
  expect([fork.status, existsSync(out)]).toEqual([0, false]);
  expect(fork.said).toContain("::notice::");
  // A signed file left from an earlier run never stands in for one this run didn't make.
  writeFileSync(out, "stale");
  expect([run({ GITHUB_REPOSITORY: "someone/fleetd" }).status, existsSync(out)]).toEqual([0, false]);
});

/** publish.sh run for edge build 0.9.20 (a CLI build in dist/) against a stand-in gh that keeps each release's uploads
 * as a directory, and serves `was` as the files edge held before: its status, what it said, and the directory of
 * releases. */
async function publish(more: Record<string, string>, was: Record<string, Uint8Array | string> = {}) {
  const dir = join(home.dir, `publish-${Math.random().toString(36).slice(2)}`);
  const env = { PATH: `${dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.invalid", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.invalid" };
  const run = (args: string[]) => Bun.spawnSync(args, { cwd: dir, env }).stdout.toString().trim();
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "dist"), { recursive: true });
  run(["git", "init", "-q", "-b", "main"]);
  run(["git", "commit", "-q", "--allow-empty", "-m", "one"]);
  run(["git", "init", "-q", "--bare", `${dir}/origin.git`]);
  run(["git", "remote", "add", "origin", `${dir}/origin.git`]);
  writeFileSync(join(dir, "dist/fleetd-bun-linux-x64"), "cli\n");
  mkdirSync(join(dir, "was/edge"), { recursive: true });
  for (const [name, bytes] of Object.entries(was)) writeFileSync(join(dir, "was/edge", name), bytes);
  // gh: a download gives the files was/<tag>/ holds of the ones asked for, and fails as GitHub's does when it holds
  // none (no release yet); an upload lands in releases/<tag>/. The
  // build's own release is a draft once it was created.
  writeFileSync(
    join(dir, "bin/gh"),
    `#!/bin/sh\ncase "$*" in *" create "*" --draft "*) : > "${dir}/draft"; exit 0;; *isDraft*) [ ! -e "${dir}/draft" ] || { echo true; exit 0; }; echo "release not found" >&2; exit 1;; *--json*) exit 0;; esac\n` +
      `if [ "$2" = download ]; then tag="$3"; shift 3; dest=.; names=""; got=1\n` +
      `  while [ $# -gt 0 ]; do case "$1" in -p) names="$names $2"; shift 2;; -D) dest="$2"; shift 2;; *) shift;; esac; done\n` +
      `  for n in $names; do if [ -f "${dir}/was/$tag/$n" ]; then mkdir -p "$dest"; cp "${dir}/was/$tag/$n" "$dest/"; got=0; fi; done\n` +
      `  [ $got = 0 ] || echo "no assets match the file pattern" >&2\n  exit $got\nfi\n` +
      `case "$2" in view) exit 1;; esac\n` +
      `if [ "$2" = upload ]; then mkdir -p "${dir}/releases/$3"; tag="$3"; shift 3; for f in "$@"; do case "$f" in --*) ;; *) cp "$f" "${dir}/releases/$tag/";; esac; done; fi\n`,
    { mode: 0o755 },
  );
  // rollout.ts add: rollout_release.test.ts runs it for real.
  writeFileSync(join(dir, "bin/bun"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const ran = Bun.spawn(["bash", join(ROOT, ".github/release/publish.sh")], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...env, CHANNEL: "edge", VERSION: "0.9.20+20261224.1111111", BUILD: "0.9.20", APP_BUILT: "false", CLI_PUBLISH: "true", RELEASE_SHA: run(["git", "rev-parse", "HEAD"]), GH_TOKEN: "x", ...more },
  });
  const [status, out, err] = await Promise.all([ran.exited, new Response(ran.stdout).text(), new Response(ran.stderr).text()]);
  return { status, said: out + err, releases: join(dir, "releases") };
}

test("a publish puts release.signed on edge, holding the release.json beside it; the copy for old builds stays as it was", async () => {
  const dir = join(home.dir, "publish-key");
  mkdirSync(dir, { recursive: true });
  const ran = await publish({ ...signerEnv(dir, KEY.key, [KEY.cert]), GITHUB_REPOSITORY: "unlaboredlabs/fleetd" });
  expect([ran.status, ran.said]).toEqual([0, expect.stringContaining("signed release.signed")]);
  const edge = join(ran.releases, "edge");
  const json = readFileSync(join(edge, "release.json"), "utf8");
  expect(text(verifySigned("release", readFileSync(join(edge, "release.signed")), [KEY.cert]))).toBe(json);
  // What it lists is what the build's files are: the CLI under its pinned name.
  expect(Object.keys((JSON.parse(json) as { sha256: Record<string, string> }).sha256)).toContain("fleetd-bun-linux-x64");
  // The files the builds from before read are all still there, unchanged in shape.
  expect(readdirSync(edge)).toEqual(expect.arrayContaining(["SHA256SUMS", "release.json", "release.signed", "changes.json"]));
  // nightly: only builds from before the rename read it, and they read release.json and SHA256SUMS.
  expect(readdirSync(join(ran.releases, "nightly"))).toEqual(expect.arrayContaining(["SHA256SUMS", "release.json"]));
  expect(existsSync(join(ran.releases, "nightly/release.signed"))).toBe(false);
  // The build's own release holds the same for the next publish, should this one stop before edge has it; machines take
  // their checksums from edge's signed rollout.
  expect(readFileSync(join(ran.releases, "build-0.9.20/release.signed"))).toEqual(readFileSync(join(edge, "release.signed")));
});

test("a publish of fleetd's own repo without the key, or with another, uploads nothing; a fork's goes up unsigned", async () => {
  const dir = join(home.dir, "publish-refused");
  mkdirSync(dir, { recursive: true });
  for (const more of [{ GITHUB_REPOSITORY: "unlaboredlabs/fleetd" }, { ...signerEnv(dir, OTHER.key, [KEY.cert]), GITHUB_REPOSITORY: "unlaboredlabs/fleetd" }]) {
    const ran = await publish(more);
    expect(ran.status).not.toBe(0);
    expect(existsSync(ran.releases)).toBe(false);
  }
  const fork = await publish({ GITHUB_REPOSITORY: "someone/fleetd" });
  expect(fork.status).toBe(0);
  expect(existsSync(join(fork.releases, "edge/release.json"))).toBe(true);
  expect(existsSync(join(fork.releases, "edge/release.signed"))).toBe(false);
});

test("a publish that didn't build the app carries its checksums on from the signed file, never from a release.json that holds others", async () => {
  const dir = join(home.dir, "publish-carry");
  mkdirSync(dir, { recursive: true });
  const env = { ...signerEnv(dir, KEY.key, [KEY.cert]), GITHUB_REPOSITORY: "unlaboredlabs/fleetd" };
  const app = "fleetd-desktop-linux-x86_64.AppImage";
  const zip = "fleetd-desktop-macos-universal.zip";
  const before = (sum: string, appVersion: string) =>
    `${JSON.stringify({ channel: "edge", version: "0.9.19+20261223.2222222", build: "0.9.19", cliVersion: "0.9.19+20261223.2222222", appVersion, appCommit: "3".repeat(40), sha256: { [app]: sum, [zip]: "c".repeat(64), "fleetd-bun-linux-x64": "d".repeat(64) } }, null, 2)}\n`;
  const signedJson = before("a".repeat(64), "0.9.18+20261222.3333333");
  const otherJson = before("b".repeat(64), "0.9.17+20261221.4444444");
  type Release = { build: string; cliVersion: string; appVersion: string; sha256: Record<string, string> };
  const read = (releases: string) => {
    const json = readFileSync(join(releases, "edge/release.json"), "utf8");
    expect(text(verifySigned("release", readFileSync(join(releases, "edge/release.signed")), [KEY.cert]))).toBe(json);
    return JSON.parse(json) as Release;
  };
  // Edge's signed file says one thing, the release.json beside it another: what was signed carries on.
  const ran = await publish(env, { "release.signed": signFile("release", signedJson, KEY.key), "release.json": otherJson, SHA256SUMS: "" });
  expect(ran.status).toBe(0);
  const now = read(ran.releases);
  expect([now.build, now.cliVersion, now.appVersion]).toEqual(["0.9.20", "0.9.20+20261224.1111111", "0.9.18+20261222.3333333"]);
  expect([now.sha256[app], now.sha256[zip]]).toEqual(["a".repeat(64), "c".repeat(64)]);
  // The CLI is this run's own build, not the one carried.
  expect(now.sha256["fleetd-bun-linux-x64"]).not.toBe("d".repeat(64));
  // A signed file that doesn't check: the publish stops with nothing uploaded, whatever the release.json says.
  const unchecked = [signFile("release", signedJson, OTHER.key), signFile("rollout", signedJson, KEY.key), `${signedJson}`, signFile("release", signedJson, KEY.key).slice(0, -9)];
  const check = async (file: Uint8Array | string) => {
    const stopped = await publish(env, { "release.signed": file, "release.json": signedJson, SHA256SUMS: "" });
    expect(stopped.status).not.toBe(0);
    expect(stopped.said).toContain("edge's release.signed doesn't check against fleetd's release certificates");
    expect(existsSync(stopped.releases)).toBe(false);
  };
  // Each publish has its own checkout and releases. Keep at most two going at once.
  for (let i = 0; i < unchecked.length; i += 2) await Promise.all(unchecked.slice(i, i + 2).map(check));
  // A release.json with no signed file beside it: fleetd's own repo stops with nothing uploaded, never signing what
  // it holds.
  const unsigned = await publish(env, { "release.json": otherJson, SHA256SUMS: "" });
  expect([unsigned.status, unsigned.said]).toEqual([1, expect.stringContaining("has a release.json and no release.signed: nothing is carried on from an unsigned file")]);
  expect(existsSync(unsigned.releases)).toBe(false);
  // A fork's carries on, into its first signed file once it has a key, and unsigned without one.
  const [first, plain] = await Promise.all([
    publish({ ...env, GITHUB_REPOSITORY: "someone/fleetd" }, { "release.json": otherJson, SHA256SUMS: "" }),
    publish({ GITHUB_REPOSITORY: "someone/fleetd" }, { "release.json": otherJson, SHA256SUMS: "" }),
  ]);
  expect(first.status).toBe(0);
  expect([read(first.releases).sha256[app], read(first.releases).appVersion]).toEqual(["b".repeat(64), "0.9.17+20261221.4444444"]);
  expect([plain.status, existsSync(join(plain.releases, "edge/release.signed"))]).toEqual([0, false]);
  expect((JSON.parse(readFileSync(join(plain.releases, "edge/release.json"), "utf8")) as Release).sha256[app]).toBe("b".repeat(64));
});

/** staple-sign.sh for the app zip on a release set of its own (releases/edge/ under `dir`, a stand-in gh over it). */
function stapleSign(dir: string, args: string[], more: Record<string, string>): { status: number; said: string } {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "releases/edge"), { recursive: true });
  writeFileSync(
    join(dir, "bin/gh"),
    `#!/bin/sh\n${RELEASE_ASSETS}\nif [ "$1" = api ]; then shift; release_asset_api "$@"; exit; fi\nif [ "$1 $2 $4" = "release view --json" ]; then release_assets "${dir}/releases/$3"; exit; fi\n[ "$1 $2" = "release download" ] || [ "$1 $2" = "release upload" ] || { echo "unknown $*" >&2; exit 1; }\ncmd="$2"; tag="$3"; shift 3\n` +
      `if [ "$cmd" = download ]; then [ -f "${dir}/releases/$tag/$2" ] || { echo "no assets match the file pattern" >&2; exit 1; }; mkdir -p "$4"; cp "${dir}/releases/$tag/$2" "$4/"; exit 0; fi\n` +
      `for f in "$@"; do case "$f" in --*) ;; *) cp "$f" "${dir}/releases/$tag/";; esac; done\n`,
    { mode: 0o755 },
  );
  const ran = Bun.spawnSync(["bash", join(ROOT, ".github/release/staple-sign.sh"), ...args], { env: { PATH: `${dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, TAG: "edge", GH_TOKEN: "x", ...more } });
  return { status: ran.exitCode, said: `${ran.stdout.toString()}${ran.stderr.toString()}` };
}

test("after stapling, the signed release file gets the stapled zip's checksum and nothing else: from the signed file, checked", () => {
  const dir = join(home.dir, "staple-sign");
  mkdirSync(join(dir, "releases/edge"), { recursive: true });
  const env = { ...signerEnv(dir, KEY.key, [KEY.cert]), GITHUB_REPOSITORY: "unlaboredlabs/fleetd" };
  const zip = "fleetd-desktop-macos-universal.zip";
  const [was, now, other] = ["a".repeat(64), "b".repeat(64), "f".repeat(64)];
  const json = (sum: string, cli = "d".repeat(64)) => `${JSON.stringify({ channel: "edge", build: "0.9.20", cliVersion: "0.9.20+20261224.1111111", sha256: { [zip]: sum, "fleetd-bun-linux-x64": cli } }, null, 2)}\n`;
  const edge = (name: string) => join(dir, "releases/edge", name);
  const put = (signed: Uint8Array | string | undefined, plain: string) => {
    for (const name of ["release.signed", "release.json"]) if (existsSync(edge(name))) rmSync(edge(name));
    if (signed !== undefined) writeFileSync(edge("release.signed"), signed);
    writeFileSync(edge("release.json"), plain);
  };
  const held = () => text(verifySigned("release", readFileSync(edge("release.signed")), [KEY.cert]));
  // The published zip was stapled: its line changes in the signed file, and release.json holds the same JSON. The
  // release.json that was there (the stapling's own, here with a CLI checksum that was never signed) is not read.
  put(signFile("release", json(was), KEY.key), json(now, other));
  const ran = stapleSign(dir, [zip, was, now], env);
  expect([ran.status, ran.said]).toEqual([0, expect.stringContaining(`signed edge's release.json with the stapled ${zip}`)]);
  expect(ran.said).not.toContain("PRIVATE KEY");
  expect([held(), readFileSync(edge("release.json"), "utf8")]).toEqual([json(now), json(now)]);
  // Again: nothing to do.
  const before = readFileSync(edge("release.signed"));
  expect(stapleSign(dir, [zip, was, now], env)).toEqual({ status: 0, said: expect.stringContaining("names the stapled") });
  expect(Buffer.from(readFileSync(edge("release.signed"))).equals(Buffer.from(before))).toBe(true);
  // A build published another app meanwhile: its files stay.
  put(signFile("release", json(other), KEY.key), json(other));
  expect(stapleSign(dir, [zip, was, now], env)).toEqual({ status: 0, said: expect.stringContaining("names another") });
  expect([held(), readFileSync(edge("release.json"), "utf8")]).toEqual([json(other), json(other)]);
  // A signed file that doesn't check stops it, with both files as they were.
  for (const unchecked of [signFile("release", json(was), OTHER.key), signFile("rollout", json(was), KEY.key), json(was)]) {
    put(unchecked, json(was, other));
    const stopped = stapleSign(dir, [zip, was, now], env);
    expect([stopped.status, stopped.said]).toEqual([1, expect.stringContaining("edge's release.signed doesn't check against fleetd's release certificates")]);
    expect([Buffer.from(readFileSync(edge("release.signed"))).equals(Buffer.from(unchecked)), readFileSync(edge("release.json"), "utf8")]).toEqual([true, json(was, other)]);
  }
  // No signed file: fleetd's own repo stops, and none is made from release.json; a fork's next publish signs its first.
  put(undefined, json(now, other));
  expect(stapleSign(dir, [zip, was, now], env)).toEqual({ status: 1, said: expect.stringContaining("edge has no release.signed: the stapled") });
  expect(stapleSign(dir, [zip, was, now], { ...env, GITHUB_REPOSITORY: "someone/fleetd" })).toEqual({ status: 0, said: expect.stringContaining("has no release.signed yet") });
  expect([existsSync(edge("release.signed")), readFileSync(edge("release.json"), "utf8")]).toEqual([false, json(now, other)]);
  // Without the key fleetd's own repo stops, and a fork's files stay unsigned.
  put(signFile("release", json(was), KEY.key), json(was));
  expect(stapleSign(dir, [zip, was, now], { RELEASE_CERTS: env.RELEASE_CERTS, GITHUB_REPOSITORY: "unlaboredlabs/fleetd" }).status).toBe(1);
  expect(stapleSign(dir, [zip, was, now], { RELEASE_CERTS: env.RELEASE_CERTS, GITHUB_REPOSITORY: "someone/fleetd" }).status).toBe(0);
  expect(held()).toBe(json(was));
  // Only an app zip and two SHA-256s.
  for (const args of [[zip, was], ["fleetd-bun-linux-x64", was, now], [zip, "abc", now], [zip, was, `${now}\n`]]) expect(stapleSign(dir, args, env).status).toBe(2);
});

test("every release job that writes release.json or rollout.json has the key to sign it, on main's scripts only", () => {
  type Step = { uses?: string; run?: string; env?: Record<string, string> };
  const jobs = (file: string) => (Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows", file), "utf8")) as Record<string, any>).jobs as Record<string, { if?: string; needs?: string; steps: Step[] }>;
  const steps = (file: string, job: string) => jobs(file)[job]!.steps;
  const key = (file: string, job: string, runs: string) => steps(file, job).find((s) => s.run?.includes(runs))?.env?.["UPDATES_PRIVATE_KEY_PEM"];
  // Edge publishes from main alone (edge.yml) and a release from its tag: the calling workflow decides.
  expect(key("build-release.yml", "publish", ".github/release/publish.sh")).toBe("${{ secrets.UPDATES_PRIVATE_KEY_PEM }}");
  const main = "${{ github.ref == 'refs/heads/main' && secrets.UPDATES_PRIVATE_KEY_PEM || '' }}";
  expect(key("rollout.yml", "flag", ".github/release/rollout.ts")).toBe(main);
  expect(key("rollout.yml", "ticker", ".github/release/rollout.ts")).toBe(main);
  // Stapling installs npm packages (electron-builder, for the blockmap), so the key is in none of its steps, and its
  // script signs nothing: it says which zip it replaced, and a job of its own signs, on main, with no package or
  // program of npm's in it.
  const staple = jobs("staple.yml");
  expect(steps("staple.yml", "staple").some((s) => JSON.stringify(s.env ?? {}).includes("UPDATES_PRIVATE_KEY_PEM"))).toBe(false);
  const stapling = readFileSync(join(ROOT, ".github/release/macos-staple.sh"), "utf8");
  expect(stapling).not.toContain("/sign.sh");
  expect(stapling).not.toContain("UPDATES_PRIVATE_KEY_PEM");
  expect(stapling).toContain('echo "now=$sum"');
  expect(staple["sign"]!.needs).toBe("staple");
  expect(staple["sign"]!.if).toContain("github.ref == 'refs/heads/main'");
  expect(key("staple.yml", "sign", ".github/release/staple-sign.sh")).toBe("${{ secrets.UPDATES_PRIVATE_KEY_PEM }}");
  expect(steps("staple.yml", "sign").map((s) => s.uses ?? "run")).toEqual(["actions/checkout@v7", "run"]);
  const signs = steps("staple.yml", "sign")[1]!;
  expect(signs.run).toBe('.github/release/staple-sign.sh "$ASSET" "$WAS" "$NOW"');
  expect([signs.env?.["WAS"], signs.env?.["NOW"]]).toEqual(["${{ needs.staple.outputs.was }}", "${{ needs.staple.outputs.now }}"]);
  for (const script of ["staple-sign.sh", "sign.sh"]) expect(readFileSync(join(ROOT, ".github/release", script), "utf8")).not.toMatch(/\b(npx|npm|pnpm|node|bun)\b/);
});
