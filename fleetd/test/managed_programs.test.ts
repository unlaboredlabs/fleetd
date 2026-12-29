import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TESTED as AGY } from "../src/node/runner/antigravity_spec.ts";
import { fetched } from "../src/managed/download.ts";
import { ensureAntigravity, ensureClaude } from "../src/managed/programs.ts";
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
  const start = () => ensureClaude(dir, async (url, path) => {
    calls.push(url);
    await Bun.write(path, bytes);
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

/** An address that fails in its own way the first `bad` times it is asked, then serves the program. */
// `giveUpMs`: far off where the file is to come in the end, so a busy devbox doesn't end it first.
function address(bad: number, how: "silent" | "503" | "late" | "wrong" | "slow", giveUpMs = 10_000) {
  let asked = 0;
  const from = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      if (++asked > bad) return new Response(bytes);
      if (how === "503") return new Response("", { status: 503 });
      if (how === "wrong") return new Response("another file");
      // Slow: it never stops coming, and never ends.
      if (how === "slow") {
        let open = true;
        return new Response(
          new ReadableStream({
            async pull(to) {
              await Bun.sleep(50);
              if (open) to.enqueue(new Uint8Array(1));
            },
            cancel: () => void (open = false),
          }),
        );
      }
      // Late: longer than the first try waits. Silent: a start, and nothing after it.
      if (how === "late") return await Bun.sleep(450), new Response(bytes);
      return new Response(new ReadableStream({ start: (to) => to.enqueue(new TextEncoder().encode(bytes.slice(0, 3))) }));
    },
  });
  const said: string[] = [];
  const times = { stallMs: 300, pauseMs: 50, giveUpMs };
  const get = (_: string, path: string) => fetched(`http://127.0.0.1:${from.port}/a/claude?signature=abc`, path, (line) => said.push(line), times);
  return { get, said, asked: () => asked, host: `127.0.0.1:${from.port}`, stop: () => from.stop(true) };
}

test("a program's download that goes silent, answers 503 or answers late is asked for again, and the start waits for it", async () => {
  for (const how of ["silent", "503", "late"] as const) {
    const { dir, target } = fixture();
    const from = address(how === "late" ? Infinity : 2, how);
    try {
      await ensureClaude(dir, from.get, sum);
      expect(readFileSync(target, "utf8")).toBe(bytes);
      // Each next try waits longer for the address, which is enough for the late one. Of the address only whose it is
      // is said.
      const why = (n: number) => (how === "503" ? "its address answers 503" : `nothing came for ${0.3 * n} s`);
      expect(from.said).toEqual((how === "late" ? [1] : [1, 2]).map((n) => `a program's download: ${from.host}: ${why(n)}, try ${n}`));
      expect(readdirSync(dir)).toEqual([TESTED]);
    } finally {
      from.stop();
    }
  }
});

test("a program's download that never comes fails the start with its last reason, and a wrong file is not asked for again", async () => {
  const { dir, start, target } = fixture();
  const never = address(Infinity, "503", 1_000);
  const wrong = address(Infinity, "wrong");
  try {
    const began = performance.now();
    const failed = await ensureClaude(dir, never.get, sum).catch((e: Error) => e.message);
    // It ends where the next pause would reach the end, not before most of the time is spent.
    expect(performance.now() - began).toBeGreaterThan(500);
    expect(never.said.length).toBeGreaterThan(2);
    expect(failed).toMatch(new RegExp(`^${never.host}: its address answers 503, after ${never.said.length + 1} tries in \\d s$`));
    // One that still comes when the time is over is cut there, or it would never end: an agent's end waits behind
    // its start.
    const slow = address(Infinity, "slow", 1_000);
    const cut = await ensureClaude(dir, slow.get, sum).catch((e: Error) => e.message);
    expect(cut).toMatch(new RegExp(`^${slow.host}: not all of it came in time, after 1 tries in \\d s$`));
    expect(slow.said).toEqual([]);
    slow.stop();
    await expect(ensureClaude(dir, wrong.get, sum)).rejects.toThrow("checksum");
    expect([wrong.asked(), wrong.said]).toEqual([1, []]);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(dir)).toEqual([TESTED]);
    // The next start asks anew.
    await start();
    expect(readFileSync(target, "utf8")).toBe(bytes);
  } finally {
    never.stop();
    wrong.stop();
  }
});

test("Antigravity verifies both the archive and extracted program before mounting it", async () => {
  const { dir } = fixture();
  writeFileSync(join(dir, "antigravity"), bytes);
  const zip = Bun.spawnSync(["tar", "-czf", "-", "-C", dir, "antigravity"]);
  expect(zip.exitCode).toBe(0);
  const pin = { version: AGY, url: "https://example.test/agy", archive: new Bun.CryptoHasher("sha256").update(zip.stdout).digest("hex"), binary: sum };
  const path = join(dir, AGY, "antigravity");
  let calls = 0;
  const get = async (_: string, to: string) => {
    calls++;
    await Bun.write(to, zip.stdout);
  };
  await expect(ensureAntigravity(dir, get, { ...pin, archive: "wrong" })).rejects.toThrow("archive failed its checksum");
  await expect(ensureAntigravity(dir, get, { ...pin, binary: "wrong" })).rejects.toThrow("download failed its checksum");
  expect(existsSync(path)).toBe(false);
  await Promise.all([ensureAntigravity(dir, get, pin), ensureAntigravity(dir, get, pin)]);
  await ensureAntigravity(dir, get, pin);
  expect(calls).toBe(3);
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(statSync(path).mode & 0o777).toBe(0o755);
});
