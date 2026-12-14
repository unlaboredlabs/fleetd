import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { addToPath } from "../../src/node/bun_copies.ts";
import { mounted, shareFiles, worktrees } from "../../src/node/worktree/clone.ts";
import { tempHome } from "../helpers.ts";

const data = "a".repeat(32768);
const key = createHash("sha1").update(`blob ${data.length}\0${data}`).digest("hex");
const tree = `100644 blob ${key}   ${data.length}\tasset\0`;
const copy = (from: string, to: string) => copyFile(from, to, constants.COPYFILE_EXCL);

test("the template shares only identical checkout bytes, with private modes and one generation of files", async () => {
  const home = tempHome();
  try {
    const template = join(home.dir, ".template");
    const first = join(home.dir, "first");
    const next = join(home.dir, "next");
    for (const dir of [first, next]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "asset"), data);
    }
    await shareFiles(first, template, tree, copy);
    expect(readdirSync(template)).toEqual([key]);
    const asset = join(next, "asset");
    chmodSync(asset, 0o755);
    const before = statSync(asset).ino;
    await shareFiles(next, template, tree, copy);
    expect(statSync(asset).ino).not.toBe(before);
    expect(statSync(asset).mode & 0o777).toBe(0o755);
    expect(statSync(asset).nlink).toBe(1);
    writeFileSync(asset, "b".repeat(data.length));
    expect(readFileSync(join(template, key), "utf8")).toBe(data);
    expect(readFileSync(join(first, "asset"), "utf8")).toBe(data);
    await shareFiles(next, template, tree, copy);
    expect(readFileSync(asset, "utf8")).toBe("b".repeat(data.length));
    expect(readdirSync(template)).toEqual([]);
  } finally {
    home.done();
  }
});

test("a failed clone, symlink or untrusted template cannot replace checkout content", async () => {
  const home = tempHome();
  try {
    const template = join(home.dir, ".template");
    const asset = join(home.dir, "asset");
    writeFileSync(asset, data);
    symlinkSync(asset, join(home.dir, "link"));
    await shareFiles(home.dir, template, tree.replace("asset", "link"), copy);
    expect(readdirSync(template)).toEqual([]);
    await shareFiles(home.dir, template, tree, async () => { throw new Error("clone refused"); });
    expect(readdirSync(template)).toEqual([]);
    writeFileSync(join(template, key), "b".repeat(data.length));
    const before = statSync(asset).ino;
    await shareFiles(home.dir, template, tree, copy);
    expect(statSync(asset).ino).toBe(before);
    expect(readFileSync(asset, "utf8")).toBe(data);
  } finally {
    home.done();
  }
});

test("an ordinary directory is not a mounted worktree volume; only volume installs get a local cache", () => {
  const home = tempHome();
  try {
    const root = join(home.dir, "worktrees");
    const volume = join(root, ".cow");
    mkdirSync(volume, { recursive: true });
    expect(mounted(home.dir)).toBe(false);
    expect(worktrees(home.dir, "project")).toBe(join(root, "project"));
    expect(existsSync(join(volume, "project"))).toBe(false);
    const env: Record<string, string> = {};
    addToPath(home.dir, env, join(root, "project", "old"));
    expect(env.BUN_INSTALL_CACHE_DIR).toBeUndefined();
    addToPath(home.dir, env, join(volume, "project", "new"));
    expect(env.BUN_INSTALL_CACHE_DIR).toBe(join(volume, "project", ".bun-cache"));
    env.BUN_INSTALL_CACHE_DIR = "custom";
    addToPath(home.dir, env, join(volume, "project", "new"));
    expect(env.BUN_INSTALL_CACHE_DIR).toBe("custom");
  } finally {
    home.done();
  }
});
