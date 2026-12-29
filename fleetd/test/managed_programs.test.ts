import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TESTED as AGY } from "../src/node/runner/antigravity_spec.ts";
import { fetched } from "../src/managed/download.ts";
import { DOWNLOADS, ensureAntigravity, ensureClaude, kept } from "../src/managed/programs.ts";
import { disks } from "../src/managed/vm/hypervisor.ts";
import { ensureCodex } from "../src/node/runner/codex_install.ts";
import { ensure as ensureOpenCode } from "../src/node/runner/opencode.ts";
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

test.skipIf(process.platform !== "linux" || process.arch !== "x64")("a download the server's image holds is read from the programs' disk by its sum, and one it lacks is not", async () => {
  // Every installer's first address is in the one list the image is made from.
  expect(DOWNLOADS.every(({ url, sha256 }) => url.startsWith("https://") && /^[a-f0-9]{64}$/.test(sha256))).toBe(true);
  expect(new Set(DOWNLOADS.map(({ sha256 }) => sha256)).size).toBe(6);
  const { dir, calls, start } = fixture();
  await start();
  const stop = async (url: string): Promise<Uint8Array> => {
    calls.push(url);
    throw new Error("far enough");
  };
  await ensureCodex(stop, join(dir, "codex")).catch(() => {});
  await ensureOpenCode(join(dir, "opencode"), undefined, stop).catch(() => {});
  const listed = new Set(DOWNLOADS.map(({ url }) => url));
  expect([calls.length, calls.filter((url) => !listed.has(url))]).toEqual([3, []]);

  // The disk as the image script makes it: a plain tar, each download under its sum. A big one first, to be jumped over.
  const made = join(dir, "made");
  const other = "f".repeat(64);
  mkdirSync(made);
  writeFileSync(join(made, other), new Uint8Array(3 << 20).fill(1));
  writeFileSync(join(made, sum), bytes);
  const disk = join(dir, "programs.tar");
  expect(Bun.spawnSync(["tar", "-cf", disk, "-C", made, other, sum]).exitCode).toBe(0);
  const to = join(dir, "got");
  // GNU's dd, as in the machine's image: where a computer's own is another make, GNU's lies beside it.
  const dd = ["/usr/bin/gnudd", "/usr/bin/dd"].find((path) => existsSync(path))!;
  expect([await kept(sum, to, disk, dd), readFileSync(to, "utf8")]).toEqual([true, bytes]);
  // One that ends on no block's edge comes whole and no longer, read past the cache as it is.
  const odd = new Uint8Array((2 << 20) + 77).map((_, i) => i % 251);
  const oddSum = new Bun.CryptoHasher("sha256").update(odd).digest("hex");
  writeFileSync(join(made, oddSum), odd);
  expect(Bun.spawnSync(["tar", "-rf", disk, "-C", made, oddSum]).exitCode).toBe(0);
  expect([await kept(oddSum, to, disk, dd), new Bun.CryptoHasher("sha256").update(readFileSync(to)).digest("hex")]).toEqual([true, oddSum]);
  rmSync(to);
  // One that is there and can't be read says so and leaves nothing: it isn't taken as absent, which would fetch it.
  expect(await kept(sum, to, disk, "/bin/false").catch((e: Error) => e.message)).toBe(`the programs' disk holds ${sum} and it can't be read: dd ended with 1`);
  expect(existsSync(to)).toBe(false);
  expect([await kept("0".repeat(64), to, disk, dd), existsSync(to)]).toEqual([false, false]);
  expect([await kept(sum, to, join(dir, "no disk"), dd), existsSync(to)]).toEqual([false, false]);

  // A machine's disks by their place: the programs' is the fifth, and never stands in the tools' place.
  const vm = { name: "v1", rootImage: "/root", code: "/code", dataDisk: "/data", tools: "/tools", programs: disk };
  expect(disks(vm)).toEqual(["path=/root,readonly=on,image_type=raw", "path=/code,readonly=on,image_type=raw", "path=/data,image_type=raw", "path=/tools,readonly=on,image_type=raw", `path=${disk},readonly=on,image_type=raw`]);
  expect(disks({ ...vm, programs: undefined })).toHaveLength(4);
  expect(() => disks({ ...vm, tools: undefined })).toThrow("needs the tools' disk before it");
});
