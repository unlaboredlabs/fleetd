// fleetd's own OpenCode copy: both checksums and the version are checked before it lands, a damaged one is replaced, and
// starts at the same time share one download. On a stand-in archive (a script printing the version). And the computer
// whose OpenCode has settings for everyone.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensure, managed, managedPaths, pinnedPath } from "../../src/node/runner/opencode.ts";
import { RELEASE, type Release } from "../../src/node/runner/opencode_release.ts";

const scratch = mkdtempSync(join(tmpdir(), "opencode-install-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = join(scratch, String(n++));
  mkdirSync(dir);
  return dir;
};
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const target = `${process.platform === "darwin" ? "macos" : process.platform}-${process.arch === "x64" ? "x86_64" : "aarch64"}`;

function fake(printed: string = RELEASE.version) {
  const dir = fresh();
  const binary = `#!/bin/sh\necho 'opencode v${printed}'\n`;
  writeFileSync(join(dir, "opencode"), binary);
  chmodSync(join(dir, "opencode"), 0o755);
  expect(Bun.spawnSync(["tar", "-czf", join(dir, "a.tar.gz"), "-C", dir, "opencode"]).exitCode).toBe(0);
  const archive = new Uint8Array(readFileSync(join(dir, "a.tar.gz")));
  const release: Release = { ...RELEASE, sha256: { [target]: sha(archive) }, binarySha256: { [target]: sha(binary) } };
  const got: string[] = [];
  return { archive, binary, release, got, get: async (url: string) => (got.push(url), archive) };
}

test("a download, a binary or a version off the pin never lands", async () => {
  const root = fresh();
  const { release, get, archive } = fake();
  const refuses = async (r: Release, g: typeof get, why: string) => {
    await expect(ensure(root, r, g)).rejects.toThrow(why);
    expect(readdirSync(root)).toEqual([]);
  };
  await refuses(release, async () => archive.slice(1), "the download doesn't match its checksum");
  await refuses({ ...release, binarySha256: { [target]: "0".repeat(64) } }, get, "the binary in the download doesn't match");
  const old = fake("1.0.0");
  await refuses(old.release, old.get, "says 1.0.0, not");
  await refuses({ ...release, sha256: {} }, get, "no official build");
  await refuses(release, async () => Promise.reject(new Error("offline")), "couldn't install it: offline");
});

test("starts together share one download, a whole copy is kept and a damaged one replaced", async () => {
  const root = fresh();
  const { release, get, got, binary } = fake();
  const at = pinnedPath(root, release);
  expect(await Promise.all([ensure(root, release, get), ensure(root, release, get)])).toEqual([at, at]);
  expect(await ensure(root, release, get)).toBe(at);
  expect(got).toEqual([RELEASE.url(target)]);
  writeFileSync(at, "#!/bin/sh\necho other\n");
  expect(await ensure(root, release, get)).toBe(at);
  expect(readFileSync(at, "utf8")).toBe(binary);
  expect(got).toHaveLength(2);
  expect(readdirSync(root)).toEqual([release.version]);
});

test("a computer with OpenCode settings for everyone is named with their place", () => {
  const dir = fresh();
  expect(managed([join(dir, "none")])).toBeUndefined();
  expect(managed([join(dir, "none"), dir])).toContain(`in ${dir}. `);
  expect(managedPaths("linux")).toEqual(["/etc/opencode"]);
  expect(managedPaths("darwin", "ann")).toContain("/Library/Managed Preferences/ann/ai.opencode.managed.plist");
});
