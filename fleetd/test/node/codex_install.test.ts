// fleetd's own Codex copy: the pinned release's facts, an install that checks the archive's and the binary's sha256 and
// the version before it lands, damaged and partial copies replaced, concurrent starts sharing one verified file, and no
// `codex` but fleetd's own ever chosen. Installs run on a stand-in archive (a script printing the pinned version);
// FLEETD_CODEX_REAL_INSTALL=1 installs the real release too.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BIN_ENV, codexVersion, ensureCodex, foundCodex, installCodex, pinnedPath, STALE_STAGING_MS, versionOk, type Release } from "../../src/node/runner/codex_install.ts";
import { platform, RELEASE, TESTED, VERSION_LINE } from "../../src/node/runner/codex_release.ts";

const scratch = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "codex-install-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => {
  const dir = join(scratch, `${name}-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const triple = platform(process.platform, process.arch)!;

/** A release of one script, `codex-<triple>`, printing `printed` for `--version`. */
function fakeRelease(printed = VERSION_LINE): { release: Release; archive: Uint8Array; binary: string } {
  const dir = fresh("release");
  const member = `codex-${triple}`;
  const binary = `#!/bin/sh\necho '${printed}'\n`;
  writeFileSync(join(dir, member), binary);
  chmodSync(join(dir, member), 0o755);
  const tar = Bun.spawnSync(["tar", "-czf", join(dir, "a.tar.gz"), "-C", dir, member]);
  expect(tar.exitCode).toBe(0);
  const archive = new Uint8Array(readFileSync(join(dir, "a.tar.gz")));
  return {
    archive,
    binary,
    release: {
      url: (t) => `https://example.test/${t}.tar.gz`,
      member: (t) => `codex-${t}`,
      sha256: { [triple]: sha(archive) },
      binarySha256: { [triple]: sha(binary) },
    },
  };
}

/** A fetch answering `archive`, counting its calls. */
function serving(archive: Uint8Array) {
  const got: string[] = [];
  return {
    got,
    get: async (url: string) => {
      got.push(url);
      return archive;
    },
  };
}

test("the pin names the official release's archive and binary sums for every machine fleetd runs Codex on", () => {
  expect(TESTED).toMatch(/^\d+\.\d+\.\d+$/);
  expect(VERSION_LINE).toBe(`codex-cli ${TESTED}`);
  const machines = [
    ["linux", "x64"],
    ["linux", "arm64"],
    ["darwin", "x64"],
    ["darwin", "arm64"],
  ] as const;
  const triples = machines.map(([os, arch]) => platform(os, arch)!);
  expect(triples).toEqual(["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl", "x86_64-apple-darwin", "aarch64-apple-darwin"]);
  for (const t of triples) {
    expect(RELEASE.sha256[t]).toMatch(/^[0-9a-f]{64}$/);
    expect(RELEASE.binarySha256[t]).toMatch(/^[0-9a-f]{64}$/);
    expect(RELEASE.url(t)).toBe(`https://github.com/openai/codex/releases/download/rust-v${TESTED}/codex-${t}.tar.gz`);
  }
  expect(new Set(Object.values(RELEASE.sha256)).size).toBe(4);
  expect(platform("win32", "x64")).toBeUndefined();
  expect(platform("linux", "ia32")).toBeUndefined();
});

test("only the pinned version's own line passes", () => {
  expect(versionOk(`${VERSION_LINE}\n`)).toBe(true);
  expect(versionOk("codex-cli 0.177.0")).toBe(false);
  expect(versionOk(`codex-cli ${TESTED}-alpha.1`)).toBe(false);
  expect(versionOk(`fx ${TESTED}`)).toBe(false);
});

test("an install lands the checked binary at the pinned path and leaves no staging behind", async () => {
  const root = fresh("root");
  const { release, archive, binary } = fakeRelease();
  const { get, got } = serving(archive);
  const path = await installCodex(get, root, release, triple);
  expect(path).toBe(pinnedPath(root));
  expect(path).toBe(join(root, TESTED, "codex"));
  expect(got).toEqual([`https://example.test/${triple}.tar.gz`]);
  expect(readFileSync(path, "utf8")).toBe(binary);
  expect(await codexVersion(path, join(root, "probe-home"))).toBe(VERSION_LINE);
  expect(readdirSync(root).filter((name) => name.startsWith(".staging-"))).toEqual([]);
});

test("an archive, a binary or a version off the pin never lands, and what was there stays", async () => {
  const root = fresh("root");
  const good = fakeRelease();
  const target = pinnedPath(root);

  const tampered = new Uint8Array(good.archive);
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
  await expect(installCodex(serving(tampered).get, root, good.release, triple)).rejects.toThrow("doesn't match its checksum");
  expect(existsSync(target)).toBe(false);

  const wrongBinary = { ...good.release, binarySha256: { [triple]: "0".repeat(64) } };
  await expect(installCodex(serving(good.archive).get, root, wrongBinary, triple)).rejects.toThrow("binary in the download doesn't match");
  expect(existsSync(target)).toBe(false);

  const old = fakeRelease("codex-cli 0.1.0");
  await expect(installCodex(serving(old.archive).get, root, old.release, triple)).rejects.toThrow("says codex-cli 0.1.0");
  expect(existsSync(target)).toBe(false);

  await expect(installCodex(serving(good.archive).get, root, good.release, "sparc-unknown-linux-musl")).rejects.toThrow("has no release for sparc");
  await expect(
    installCodex(
      async () => {
        throw new Error("offline");
      },
      root,
      good.release,
      triple,
    ),
  ).rejects.toThrow("offline");
  expect(existsSync(target)).toBe(false);
  expect(readdirSync(root).filter((name) => name.startsWith(".staging-"))).toEqual([]);
});

test("a whole copy starts without a download; a damaged or partial one is installed over", async () => {
  const root = fresh("root");
  const { release, archive, binary } = fakeRelease();
  const target = pinnedPath(root);
  mkdirSync(join(root, TESTED), { recursive: true });
  writeFileSync(target, binary.slice(0, 5));
  chmodSync(target, 0o755);

  const first = serving(archive);
  expect(await ensureCodex(first.get, root, release)).toBe(target);
  expect(first.got.length).toBe(1);
  expect(readFileSync(target, "utf8")).toBe(binary);

  const second = serving(archive);
  expect(await ensureCodex(second.get, root, release)).toBe(target);
  expect(second.got.length).toBe(0);

  // Damaged after this process checked it: its file changed, so it is checked again and replaced.
  writeFileSync(target, "#!/bin/sh\necho 'codex-cli 9.9.9'\n");
  const third = serving(archive);
  expect(await ensureCodex(third.get, root, release)).toBe(target);
  expect(third.got.length).toBe(1);
  expect(readFileSync(target, "utf8")).toBe(binary);
});

test("sessions starting together share one install; installs racing from two processes both end on the verified file", async () => {
  const root = fresh("root");
  const { release, archive, binary } = fakeRelease();
  const { get, got } = serving(archive);
  const paths = await Promise.all([ensureCodex(get, root, release), ensureCodex(get, root, release), ensureCodex(get, root, release)]);
  expect(new Set(paths)).toEqual(new Set([pinnedPath(root)]));
  expect(got.length).toBe(1);

  const racing = fresh("root");
  const both = await Promise.all([installCodex(get, racing, release, triple), installCodex(get, racing, release, triple)]);
  expect(both[0]).toBe(both[1]);
  expect(readFileSync(both[0], "utf8")).toBe(binary);
  expect(readdirSync(racing).filter((name) => name.startsWith(".staging-"))).toEqual([]);
});

test("an install sweeps a dead install's staging but not one still under way", async () => {
  const root = fresh("root");
  const dead = join(root, ".staging-1-deadbeef");
  const live = join(root, ".staging-2-cafef00d");
  mkdirSync(dead, { recursive: true });
  mkdirSync(live, { recursive: true });
  writeFileSync(join(dead, "codex.tar.gz"), "partial");
  const old = (Date.now() - STALE_STAGING_MS - 60_000) / 1000;
  utimesSync(dead, old, old);
  const { release, archive } = fakeRelease();
  await installCodex(serving(archive).get, root, release, triple);
  expect(existsSync(dead)).toBe(false);
  expect(existsSync(live)).toBe(true);
});

test("a codex on PATH or a person's own is never chosen, and nothing is found until fleetd installs its copy", async () => {
  const root = fresh("root");
  const bin = fresh("path-bin");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho '${VERSION_LINE}'\n`);
  chmodSync(join(bin, "codex"), 0o755);
  const saved = { path: process.env.PATH, standIn: process.env[BIN_ENV] };
  process.env.PATH = `${bin}:${saved.path ?? ""}`;
  delete process.env[BIN_ENV];
  try {
    expect(foundCodex(root)).toBeUndefined();
    const { release, archive } = fakeRelease();
    const path = await ensureCodex(serving(archive).get, root, release);
    expect(path).toBe(pinnedPath(root));
    expect(foundCodex(root)).toBe(pinnedPath(root));
    expect(readFileSync(join(bin, "codex"), "utf8")).toContain(VERSION_LINE);
  } finally {
    process.env.PATH = saved.path;
    if (saved.standIn !== undefined) process.env[BIN_ENV] = saved.standIn;
  }
});

test("a test's stand-in runs only when it prints the pinned version", async () => {
  const root = fresh("root");
  const dir = fresh("stand-in");
  const good = join(dir, "good");
  const bad = join(dir, "bad");
  writeFileSync(good, `#!/bin/sh\necho '${VERSION_LINE}'\n`);
  writeFileSync(bad, "#!/bin/sh\necho 'codex-cli 0.1.0'\n");
  chmodSync(good, 0o755);
  chmodSync(bad, 0o755);
  const saved = process.env[BIN_ENV];
  const never = async (): Promise<Uint8Array> => {
    throw new Error("a stand-in never downloads");
  };
  try {
    process.env[BIN_ENV] = good;
    expect(await ensureCodex(never, root)).toBe(good);
    expect(foundCodex(root)).toBe(good);
    process.env[BIN_ENV] = bad;
    await expect(ensureCodex(never, root)).rejects.toThrow(`doesn't run as ${VERSION_LINE}`);
  } finally {
    if (saved === undefined) delete process.env[BIN_ENV];
    else process.env[BIN_ENV] = saved;
  }
});

test.skipIf(process.env.FLEETD_CODEX_REAL_INSTALL !== "1")(
  "the real release installs, checks out and runs as the pinned version",
  async () => {
    const root = fresh("real");
    const path = await installCodex(undefined, root);
    expect(await codexVersion(path, join(root, "probe-home"))).toBe(VERSION_LINE);
  },
  600_000,
);
