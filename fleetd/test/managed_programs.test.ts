import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureClaude } from "../src/managed/programs.ts";
import { TESTED } from "../src/node/runner/claude_pins.ts";
import { CLAUDE_DOWNLOADS, CLAUDE_LINUX_X64 } from "../src/sandbox/providers/recipe.ts";

const bytes = "stand-in program";
const sum = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "program-"));
  dirs.push(dir);
  const target = join(dir, TESTED, "claude");
  const calls: string[] = [];
  const start = () => ensureClaude(dir, async url => {
    calls.push(url);
    return new Response(bytes);
  }, sum);
  return { dir, target, calls, start };
}

test("starts share one verified Claude download and repair a changed file", async () => {
  const { dir, start, calls, target } = fixture();
  expect(CLAUDE_LINUX_X64[TESTED]).toMatch(/^[a-f0-9]{64}$/);
  await Promise.all([start(), start(), start()]);
  await start();
  expect(calls).toEqual([`${CLAUDE_DOWNLOADS}/${TESTED}/linux-x64/claude`]);
  expect(statSync(target).mode & 0o777).toBe(0o755);
  expect(readFileSync(target, "utf8")).toBe(bytes);
  writeFileSync(target, "damaged");
  await start();
  expect(calls).toHaveLength(2);
  expect(readFileSync(target, "utf8")).toBe(bytes);
  expect(readdirSync(dir)).toEqual([TESTED]);
});

test("a failed or truncated download leaves nothing mounted and a later start can retry", async () => {
  const { dir, start, target } = fixture();
  await expect(ensureClaude(dir, async () => new Response(null, { status: 503 }), sum)).rejects.toThrow("HTTP 503");
  await expect(ensureClaude(dir, async () => new Response("short"), sum)).rejects.toThrow("checksum");
  expect(existsSync(target)).toBe(false);
  expect(readdirSync(dir)).toEqual([TESTED]);
  await start();
  expect(readFileSync(target, "utf8")).toBe(bytes);
});
