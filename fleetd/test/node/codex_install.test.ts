// fleetd's own Codex copy: the pinned release's facts, an install that checks the archive's and the binary's sha256 and
// the version before it lands, damaged and partial copies replaced, concurrent starts sharing one verified file, and no
// `codex` but fleetd's own ever chosen. Installs run on a stand-in archive (a script printing the pinned version);
// FLEETD_CODEX_REAL_INSTALL=1 installs the real release too.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureCodex, foundCodex, installCodex, pinnedPath, STALE_STAGING_MS, type Release } from "../../src/node/runner/codex_install.ts";
import { platform, VERSION_LINE } from "../../src/node/runner/codex_release.ts";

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

function artifact(name: string, binary: string) {
  const dir = fresh("release");
  const member = `${name}-${triple}`;
  writeFileSync(join(dir, member), binary);
  chmodSync(join(dir, member), 0o755);
  const tar = Bun.spawnSync(["tar", "-czf", join(dir, "a.tar.gz"), "-C", dir, member]);
  expect(tar.exitCode).toBe(0);
  const archive = new Uint8Array(readFileSync(join(dir, "a.tar.gz")));
  return {
    archive,
    binary,
    release: {
      url: (target: string) => `https://example.test/${name}-${target}.tar.gz`,
      member: (target: string) => `${name}-${target}`,
      sha256: { [triple]: sha(archive) },
      binarySha256: { [triple]: sha(binary) },
    },
  };
}

function fakeRelease(printed = VERSION_LINE) {
  const cli = artifact("codex", `#!/bin/sh\necho '${printed}'\n`);
  const host = artifact("codex-code-mode-host", "#!/bin/sh\necho host\n");
  const release: Release = { ...cli.release, codeModeHost: host.release };
  const got: string[] = [];
  return {
    ...cli, host, release,
    got,
    get: async (url: string) => {
      got.push(url);
      return url === release.codeModeHost.url(triple) ? host.archive : cli.archive;
    },
  };
}

test("an archive, a binary or a version off the pin never lands, and what was there stays", async () => {
  const root = fresh("root");
  const good = fakeRelease();
  const target = pinnedPath(root);

  const tampered = new Uint8Array(good.archive);
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
  await expect(installCodex(async () => tampered, root, good.release, triple)).rejects.toThrow("doesn't match its checksum");
  expect(existsSync(target)).toBe(false);

  const wrongBinary = { ...good.release, binarySha256: { [triple]: "0".repeat(64) } };
  await expect(installCodex(good.get, root, wrongBinary, triple)).rejects.toThrow("binary in the download doesn't match");
  expect(existsSync(target)).toBe(false);

  const wrongHost = { ...good.release, codeModeHost: { ...good.release.codeModeHost, binarySha256: { [triple]: "0".repeat(64) } } };
  await expect(installCodex(good.get, root, wrongHost, triple)).rejects.toThrow("binary in the download doesn't match");
  await expect(installCodex(async () => good.archive, root, good.release, triple)).rejects.toThrow("doesn't match its checksum");
  expect(existsSync(target)).toBe(false);

  const old = fakeRelease("codex-cli 0.1.0");
  await expect(installCodex(old.get, root, old.release, triple)).rejects.toThrow("says codex-cli 0.1.0");
  expect(existsSync(target)).toBe(false);

  await expect(installCodex(good.get, root, good.release, "sparc-unknown-linux-musl")).rejects.toThrow("has no release for sparc");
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

test("a missing or damaged Code Mode host is repaired even when the CLI is intact", async () => {
  const root = fresh("root");
  const { get, release, host, got } = fakeRelease();
  const cli = await ensureCodex(get, root, release);
  const sibling = join(cli, "..", "codex-code-mode-host");
  expect(readFileSync(sibling, "utf8")).toBe(host.binary);
  await ensureCodex(get, root, release);
  expect(got).toHaveLength(2);
  rmSync(sibling);
  expect(foundCodex(root)).toBeUndefined();
  await ensureCodex(get, root, release);
  expect(readFileSync(sibling, "utf8")).toBe(host.binary);
  writeFileSync(sibling, "damaged");
  await ensureCodex(get, root, release);
  expect(readFileSync(sibling, "utf8")).toBe(host.binary);
});

test("sessions starting together share one install; installs racing from two processes both end on the verified file", async () => {
  const root = fresh("root");
  const { release, binary, get, got } = fakeRelease();
  const paths = await Promise.all([ensureCodex(get, root, release), ensureCodex(get, root, release), ensureCodex(get, root, release)]);
  expect(new Set(paths)).toEqual(new Set([pinnedPath(root)]));
  expect(got).toEqual([release.url(triple), release.codeModeHost.url(triple)]);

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
  const { release, get } = fakeRelease();
  await installCodex(get, root, release, triple);
  expect(existsSync(dead)).toBe(false);
  expect(existsSync(live)).toBe(true);
});

test("a codex on PATH or a person's own is never chosen, and nothing is found until fleetd installs its copy", async () => {
  const root = fresh("root");
  const bin = fresh("path-bin");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho '${VERSION_LINE}'\n`);
  chmodSync(join(bin, "codex"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved ?? ""}`;
  try {
    expect(foundCodex(root)).toBeUndefined();
    const { release, get } = fakeRelease();
    const path = await ensureCodex(get, root, release);
    expect(path).toBe(pinnedPath(root));
    expect(foundCodex(root)).toBe(pinnedPath(root));
    expect(readFileSync(join(bin, "codex"), "utf8")).toContain(VERSION_LINE);
  } finally {
    process.env.PATH = saved;
  }
});
