// As managed_hands_ends.test.ts: how long a result waits for a Git that is slow or silent, and what stays of a folder over its limit.
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { FakeKeeper } from "./fake-managed.ts";
import { OK, setup, useCgroup } from "./managed_hands_kit.ts";
import { checkout, reinstall, silentGit } from "./managed_hands_slow_kit.ts";

const cgroup = useCgroup();

describe.skipIf(!cgroup)("a command's end on a slow disk", () => {
  test("a look in the background that waits for Git holds the result for no longer than five seconds more", async () => {
    const a = await checkout(100);
    using git = silentGit(a.file("../silent"));
    a.begin("again", `touch ../silent\n${reinstall}\nsleep 1`);
    await a.end("again", 60_000);
    const { waiting, looking } = a.op("again").end!.timing!;
    expect(git.asked.length).toBe(2);
    expect(waiting).toBeGreaterThan(2_000);
    expect(waiting + looking).toBeLessThan(13_000);
    expect(a.has("src/d0/f7")).toBe("edited\n");
  }, 70_000);

  /** Every question to Git that begins once `file` is there is answered only after 5.5 s. */
  function slowGit(file: string) {
    const real = Bun.spawn;
    return spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options: object) =>
      Array.isArray(cmd) && cmd.includes("/usr/bin/git") && existsSync(file) ? real(["/bin/sh", "-c", 'sleep 5.5; exec "$@"', "--", ...cmd], options) : real(cmd, options)
    ) as typeof Bun.spawn);
  }

  /** A small checkout with a limit of 40,000 bytes and 100 things. */
  async function small(init: string) {
    const a = await setup({ workMost: { bytes: 40_000, things: 100 }, returnBytes: Infinity });
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    a.join();
    a.begin("init", `set -e; git init -q --template=; printf 'build/\\nout/\\n' > .gitignore; mkdir -p src out; ${init}`);
    await a.end("init", 30_000);
    return a;
  }

  test.each([
    ["an edit larger than the new output", "truncate -s 30000 src/data", "truncate -s 30000 src/data; truncate -s 20000 out/new", ["out"]],
    ["an edit that grows", "truncate -s 30000 src/data; truncate -s 9000 out/old", "truncate -s 32000 src/data", ["out"]],
    ["output that grows in place", "echo small > out/app", "truncate -s 80000 out/app", ["out"]],
    ["many links", "echo old > src/data", `python3 -c "import os; [os.symlink('../src/data', f'out/{i}') for i in range(100)]"`, ["out"]],
    ["many folders", "echo old > src/data", `python3 -c "import os; [os.makedirs(f'out/new/{i}') for i in range(100)]"`, ["out"]],
    ["more in a folder that stayed", "mkdir -p build/sub; truncate -s 50000 build/old", "truncate -s 60000 build/sub/more; truncate -s 55000 out/new", ["build", "out"]],
  ])("waits for Git longer than five seconds to say what stays of a folder over its limit, and every edit goes: %s", async (_, init, build, stays) => {
    const a = await small(`${init}; git add src`);
    using git = slowGit(a.file("../slow"));
    a.begin("build", `touch ../slow; echo edited > src/data; ${build}; echo hi > marker`);
    await a.end("build", 50_000);
    const { end } = a.op("build");
    expect([...end!.stays ?? []].sort()).toEqual(stays.map(a.file));
    expect(end!.timing!.git).toBeGreaterThan(5_400);
    expect(a.has("src/data")).toStartWith("edited\n");
    expect(a.has("marker")).toBe("hi\n");
    expect([...a.record.files.keys()].filter((path) => stays.some((dir) => path.startsWith(a.file(dir) + "/")))).toEqual([]);
  }, 60_000);

  test("keeps what stayed and every pending change for the next look when Git never says what stays of a folder over its limit", async () => {
    const a = await small("mkdir build; truncate -s 50000 build/old; echo old > src/data; git add src");
    expect(a.op("init").end!.stays).toEqual([a.file("build")]);
    {
      using git = silentGit(a.file("../silent"));
      a.begin("build", "touch ../silent; echo edited > src/data; truncate -s 60000 build/old; truncate -s 55000 out/new");
      expect(await a.end("build", 50_000)).toEqual({ ...OK, left: "size" });
      expect(git.asked.length).toBeGreaterThan(0);
      expect(a.op("build").end!.stays).toEqual([a.file("build")]);
      for (const path of ["build/old", "out/new"]) expect(a.record.files.has(a.file(path))).toBe(false);
    }
    a.begin("after", "true");
    // A look in the background can still be waiting for its last question.
    await a.end("after", 40_000);
    expect([...a.op("after").end!.stays!].sort()).toEqual([a.file("build"), a.file("out")]);
    expect(a.has("src/data")).toBe("edited\n");
  }, 90_000);
});
