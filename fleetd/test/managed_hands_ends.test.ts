import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { Files } from "../src/managed/hands/files.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { Run } from "../src/managed/hands/run.ts";
import { type GitTime, ignored } from "../src/managed/hands/tools.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { CHECKOUTS_MOST } from "../src/shared/managed/parts.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { alike, OK, setup, useCgroup } from "./managed_hands_kit.ts";

const cgroup = useCgroup();

describe.skipIf(!cgroup)("commands finishing together", () => {
  test("eight queued ends share a walk after they exited, never the walk already under way", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    const ops = Array.from({ length: 8 }, (_, i) => "short" + i);
    const exited = new Set<string>();
    const exitsAtWalk: number[] = [];
    let completed = 0;
    // A later walk could hide an early end, so check the keeper's files as each end arrives.
    const atEnd = new Map<string, { walks: number; file: string | undefined }>();
    a.join((head) => {
      if (head.t === "end" && typeof head.op === "string") {
        atEnd.set(head.op, { walks: completed, file: a.has(head.op) });
      }
      return undefined;
    });
    await a.gate();
    const before = Files.prototype.look, left = Run.prototype.left;
    const scanned = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    using leaving = spyOn(Run.prototype, "left").mockImplementation(async function (this: Run) {
      const remaining = await left.call(this);
      if (ops.includes(this.command.op)) exited.add(this.command.op);
      return remaining;
    });
    using looking = spyOn(Files.prototype, "look").mockImplementation(async function (this: Files, all) {
      if (!all) return before.call(this, all);
      // Exactly what overflowing the inotify queue does. Even if it overflows before every scan.
      this.notices.lost = true;
      const n = exitsAtWalk.push(exited.size);
      const result = await before.call(this, all);
      if (n === 1) {
        scanned.resolve();
        await finish.promise;
      }
      completed++;
      return result;
    });

    try {
      // A sparse 1.395 GB install. Hold its walk after it has seen the tree.
      a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
echo lock > lock
python3 - <<'PY'
import os
for i in range(900):
    d = 'node_modules/d%d' % i
    os.makedirs(d)
    for j in range(100):
        with open(d + '/f%d' % j, 'wb') as f: f.truncate(15500)
PY`);
      await scanned.promise;
      for (const op of ops) a.begin(op, `echo ${op} > ${op}`);
      await waitFor(() => exited.size === ops.length, 30_000, "all eight commands to exit");
      finish.resolve();
      await Promise.all(["install", ...ops].map((op) => a.end(op, 30_000)));
      expect(exitsAtWalk).toEqual([0, ops.length]);
      expect(a.op("install").end?.result).toEqual(OK.result);
      expect(a.has("lock")).toBe("lock\n");
      expect(a.has("node_modules/d0/f0")).toBeUndefined();
      for (const op of ops) {
        expect(atEnd.get(op)).toEqual({ walks: 2, file: op + "\n" });
        expect(a.op(op).end?.timing?.looking).toBeDefined();
      }
    } finally {
      finish.resolve();
    }
  }, 90_000);

  test("the wait for a command's files on a slow link counts as sending", async () => {
    const a = await setup();
    const [keeper, computer] = link();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.place.join({ ...computer, async send(bytes) {
      if (bytes.length > 100_000) await Bun.sleep(200);
      computer.send(bytes);
    } });
    a.keeper.join(keeper);
    a.begin("write", "head -c 256K /dev/urandom > mine");
    await a.end("write");
    expect(a.op("write").end?.timing?.sending).toBeGreaterThanOrEqual(190);
    expect(a.record.files.has(a.file("mine"))).toBe(true);
  }, 30_000);
});

const fill = (folder: string, files: number, text: string) => `python3 - <<'PY'
import os
for i in range(${files}):
    d = '${folder}/d%d' % (i // 100)
    if i % 100 == 0: os.makedirs(d, exist_ok=True)
    with open(d + '/f%d' % i, 'w') as f: f.write('${text}%d\\n' % i)
PY`;

describe.skipIf(!cgroup)("a command's end on a slow disk", () => {
  /** A checkout with its packages installed and still waiting for their first batch, so files can change unseen. */
  async function checkout(source: number, rules = "node_modules/\nvendor/\n", workMost = CHECKOUTS_MOST) {
    const watch = Notices.prototype.watch;
    using watches = spyOn(Notices.prototype, "watch").mockImplementation(function (this: Notices, ...args) {
      this.fuse.add(a?.work ?? args[0]);
      return watch.apply(this, args);
    });
    let a: Awaited<ReturnType<typeof setup>> | undefined;
    a = await setup({ workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    a.join();
    a.begin("install", `set -e\ngit init -q\nprintf '${rules}' > .gitignore\n${fill("src", source, "s")}\n${fill("node_modules", 2_000, "old")}`);
    await a.end("install", 60_000);
    return a;
  }
  const reinstall = `set -e\nrm -rf node_modules\n${fill("node_modules", 2_000, "new")}\necho edited > src/d0/f7\necho lock > package-lock.json`;

  /** Every question to Git (or only one kind) that begins once `file` is there stays without an answer, as on a disk that
   * doesn't read. */
  function silentGit(file: string, only = "/usr/bin/git") {
    const real = Bun.spawn;
    const asked: string[][] = [];
    const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options: object) => {
      if (!Array.isArray(cmd) || !cmd.includes("/usr/bin/git") || !cmd.includes(only) || !existsSync(file)) return real(cmd, options);
      asked.push(cmd);
      return real(["/bin/sleep", "60"], options);
    }) as typeof Bun.spawn);
    return { asked, [Symbol.dispose]: () => spy.mockRestore() };
  }

  test("Git that doesn't answer holds a result for five seconds in all, with every change to source in it", async () => {
    const a = await checkout(40_000);
    {
      using git = silentGit(a.file("../silent"));
      a.begin("again", `${reinstall}\nmkdir vendor\nhead -c 2M /dev/zero > vendor/ours\ntouch ../silent`);
      expect(await a.end("again", 50_000)).toEqual({ ...OK, left: "size" });
      const { timing, tools } = a.op("again").end!;
      expect(timing!.looking).toBeLessThan(12_000);
      // A look in the background can have asked just before the command ended.
      expect(git.asked.length).toBeLessThanOrEqual(2);
      expect(timing!.git).toBeGreaterThanOrEqual(4_900);
      expect(timing!.git).toBeLessThan(6_000);
      // The agent is told that packages still come.
      expect(tools).toBe(true);
      expect(a.has("src/d0/f7")).toBe("edited\n");
      expect(a.has("package-lock.json")).toBe("lock\n");
      // Only folders that hold packages by name wait without an answer.
      expect(a.record.files.has(a.file("vendor/ours"))).toBe(true);
      expect(a.has("node_modules/d19/f1999")).not.toBe("new1999\n");
    }
    // What waits outlives the helper, also halfway through.
    await a.gate();
    await a.place.close();
    await a.open();
    a.join();
    for (let n = 0; n < 200 && !a.op("again").home; n++) await a.gate();
    expect(a.has("node_modules/d19/f1999")).toBe("new1999\n");
    await alike(a);
  }, 120_000);

  test("a package folder that Git last said isn't ignored goes with the result, also when Git doesn't answer", async () => {
    const a = await checkout(100, "dist/\n");
    expect(a.has("node_modules/d19/f1999")).toBe("old1999\n");
    using git = silentGit(a.file("../silent"));
    a.begin("again", `${reinstall}\ntouch ../silent`);
    await a.end("again", 50_000);
    expect(a.op("again").end!.timing!.looking).toBeLessThan(8_000);
    expect(a.has("node_modules/d19/f1999")).toBe("new1999\n");
    expect(a.has("src/d0/f7")).toBe("edited\n");
  }, 60_000);

  test("a file that Git began to track in a waiting package folder goes with the result, also when Git then falls silent", async () => {
    const a = await checkout(100);
    expect(a.op("install").end!.tools).toBe(true);
    using git = silentGit(a.file("../silent"), "check-ignore");
    a.begin("track", "touch ../silent; git add -f node_modules/d0/f7; echo edited > node_modules/d0/f7; echo edited > src/d0/f7");
    await a.end("track", 50_000);
    expect(git.asked.length).toBeGreaterThan(0);
    expect(a.has("node_modules/d0/f7")).toBe("edited\n");
    expect(a.has("src/d0/f7")).toBe("edited\n");
  }, 60_000);

  test("a comparison that loses count of changes is followed by another full look", async () => {
    const a = await checkout(1, "");
    a.begin("init", `set -e
echo 'node_modules/' > ../rules
git config core.excludesFile "$(pwd)/../rules"
mkdir node_modules/sub
head -c 2M /dev/zero > node_modules/sub/big
echo orig > node_modules/sub/one
ln node_modules/sub/one node_modules/sub/two`);
    await a.end("init", 30_000);
    for (let n = 0; n < 200 && !a.op("init").home; n++) await a.gate();
    expect(a.has("node_modules/sub/one")).toBe("orig\n");
    const rested = a.dir + "/rested";
    await a.place.close();
    writeFileSync(rested, "");
    {
      const watch = Notices.prototype.watch;
      using watches = spyOn(Notices.prototype, "watch").mockImplementation(function (this: Notices, ...args) {
        this.fuse.add(a.work);
        return watch.apply(this, args);
      });
      await a.open({ rested });
    }
    a.join();
    a.begin("unignore", ": > ../rules; sleep 0.05; echo updated > node_modules/sub/one; echo new > node_modules/sub/new");
    expect(await a.end("unignore", 30_000)).toEqual(OK);
    expect(a.op("unignore").end!.tools).toBeUndefined();
    expect(a.has("node_modules/sub/one")).toBe("updated\n");
    expect(a.has("node_modules/sub/new")).toBe("new\n");
  }, 60_000);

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

  test("source goes with the result and what stayed still stays, when Git doesn't answer for a folder over its limit", async () => {
    const a = await checkout(100, "node_modules/\\nbuild/\\n", { bytes: 3 << 20, things: 100_000 });
    a.begin("build", "mkdir build; head -c 4M /dev/zero > build/out");
    await a.end("build");
    expect(a.op("build").end!.stays).toEqual([a.file("build")]);
    {
      using git = silentGit(a.file("../silent"));
      a.begin("again", `${reinstall}\nhead -c 5M /dev/zero > build/out\ntouch ../silent`);
      await a.end("again", 50_000);
      expect(a.op("again").end!.timing!.looking).toBeLessThan(8_000);
      // A look in the background can have asked just before the command ended.
      expect(git.asked.length).toBeLessThanOrEqual(2);
      expect(a.has("src/d0/f7")).toBe("edited\n");
      expect(a.op("again").end!.stays).toEqual([a.file("build")]);
      expect(a.record.files.has(a.file("build/out"))).toBe(false);
    }
    // Once Git answers, what stays is decided again.
    a.begin("less", "echo small > build/out");
    await a.end("less");
    for (let n = 0; n < 200 && !a.op("less").home; n++) await a.gate();
    expect(a.op("less").end!.stays ?? []).toEqual([]);
    expect(a.has("build/out")).toBe("small\n");
    await alike(a);
  }, 60_000);

  test.each([["ignored", "node_modules/\\nout/\\n"], ["not ignored", "node_modules/\\n"]])("new output that takes the folder over its limit waits until Git answers: %s", async (kind, rules) => {
    const a = await checkout(100, rules, { bytes: 3 << 20, things: 100_000 });
    {
      using git = silentGit(a.file("../silent"));
      a.begin("build", "touch ../silent; mkdir -p out/deep; head -c 4M /dev/zero > out/deep/new; echo edited > src/d0/f7; echo hi > marker");
      expect(await a.end("build", 50_000)).toEqual({ ...OK, left: "size" });
      expect(git.asked.length).toBeGreaterThan(0);
      expect(a.op("build").end!.tools).toBe(true);
      expect(a.has("src/d0/f7")).toBe("edited\n");
      expect(a.has("marker")).toBe("hi\n");
      expect(a.record.files.has(a.file("out/deep/new"))).toBe(false);
    }
    for (let n = 0; n < 200 && !a.op("build").home; n++) await a.gate();
    expect(a.record.files.has(a.file("out/deep/new"))).toBe(kind === "not ignored");
    // Once it is decided, only ignored folders stay behind.
    a.begin("after", "true");
    await a.end("after");
    expect(a.op("after").end!.stays).toEqual([a.file(kind === "ignored" ? "out" : "node_modules")]);
  }, 60_000);

  /** A small checkout with a limit of 40,000 bytes and 100 things, whose Git stays silent from the next command on. */
  async function small(init: string, rules = "build/\\nout/\\n") {
    const a = await setup({ workMost: { bytes: 40_000, things: 100 }, returnBytes: Infinity });
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    a.join();
    a.begin("init", `set -e; git init -q --template=; printf '${rules}' > .gitignore; mkdir -p src; ${init}`);
    await a.end("init", 30_000);
    return a;
  }

  test("an edit goes with the result when new output doesn't fit and Git doesn't answer", async () => {
    const a = await small("mkdir out; truncate -s 30000 src/data; git add src/data");
    using git = silentGit(a.file("../silent"));
    a.begin("build", "touch ../silent; echo edited > src/data; truncate -s 30000 src/data; truncate -s 20000 out/new; echo new > src/new; echo hi > marker");
    expect(await a.end("build", 30_000)).toEqual({ ...OK, left: "size" });
    expect(a.op("build").end!.tools).toBe(true);
    expect(a.has("src/data")).toStartWith("edited\n");
    expect(a.has("src/new")).toBe("new\n");
    expect(a.has("marker")).toBe("hi\n");
    expect(a.record.files.has(a.file("out/new"))).toBe(false);
  }, 60_000);

  test("output that grows past the limit in place waits, and not the edit beside it, when Git doesn't answer", async () => {
    const a = await small("mkdir out; echo small > out/app; echo old > src/data");
    using git = silentGit(a.file("../silent"));
    a.begin("build", "touch ../silent; truncate -s 80000 out/app; echo edited > src/data");
    expect(await a.end("build", 30_000)).toEqual({ ...OK, left: "size" });
    expect(a.has("src/data")).toBe("edited\n");
    expect(a.has("out/app")).toBe("small\n");
  }, 60_000);

  test.each([
    ["links", "import os; [os.symlink('../src/data', f'out/{i}') for i in range(100)]"],
    ["folders", "import os; [os.makedirs(f'out/new/{i}') for i in range(100)]"],
  ])("new output of many %s waits when Git doesn't answer", async (_, python) => {
    const a = await small("mkdir out; echo data > src/data");
    {
      using git = silentGit(a.file("../silent"));
      a.begin("build", `touch ../silent; python3 -c "${python}"; echo hi > marker`);
      expect(await a.end("build", 30_000)).toEqual({ ...OK, left: "size" });
      expect(a.op("build").end!.tools).toBe(true);
      expect(a.has("marker")).toBe("hi\n");
      expect([...a.record.files.keys()].filter((path) => path.startsWith(a.file("out/")))).toEqual([]);
    }
    for (let n = 0; n < 200 && !a.op("build").home; n++) await a.gate();
    a.begin("after", "true");
    await a.end("after");
    expect(a.op("after").end!.stays).toEqual([a.file("out")]);
  }, 60_000);

  test.each([
    ["more in a folder that stayed", "truncate -s 60000 build/sub/more; truncate -s 55000 out/new", ["build"]],
    ["a folder that stayed, built again", "rm -rf build; sleep 1; mkdir -p build/sub; truncate -s 50000 build/old", undefined],
  ])("new output over the limit waits when Git doesn't answer: %s", async (_, build, stays) => {
    const a = await small("mkdir -p build/sub out; truncate -s 50000 build/old");
    expect(a.op("init").end!.stays).toEqual([a.file("build")]);
    using git = silentGit(a.file("../silent"));
    a.begin("build", `touch ../silent; ${build}; echo hi > marker`);
    expect(await a.end("build", 30_000)).toEqual({ ...OK, left: "size" });
    expect(a.op("build").end!.tools).toBe(true);
    expect(a.op("build").end!.stays).toEqual(stays?.map(a.file));
    expect(a.has("marker")).toBe("hi\n");
    for (const path of ["out/new", "build/old", "build/sub/more"]) expect(a.record.files.has(a.file(path))).toBe(false);
  }, 60_000);

  test("a new checkout in the folder comes whole but for what doesn't fit, when Git doesn't answer", async () => {
    const a = await small("echo data > src/data");
    using git = silentGit(a.file("../silent"));
    a.begin("clone", "touch ../silent; git init -q --template= sub; mkdir sub/lib sub/out; echo lib > sub/lib/a; truncate -s 60000 sub/out/big");
    expect(await a.end("clone", 30_000)).toEqual({ ...OK, left: "size" });
    expect(a.has("sub/lib/a")).toBe("lib\n");
    expect(a.record.files.has(a.file("sub/.git/HEAD"))).toBe(true);
    expect(a.record.files.has(a.file("sub/out/big"))).toBe(false);
    git[Symbol.dispose]();
    for (let n = 0; n < 200 && !a.op("clone").home; n++) await a.gate();
    expect(a.record.files.has(a.file("sub/out/big"))).toBe(true);
  }, 60_000);

  test("checks every file once, so a slow disk holds the result for one check and not two", async () => {
    const a = await checkout(1_000);
    const stat = Tree.prototype.stat;
    const checked = new Map<string, number>();
    let slow = 0;
    using stats = spyOn(Tree.prototype, "stat").mockImplementation(function (this: Tree, path) {
      if (path.startsWith(a.file("src/")) && /\/f\d+$/.test(path) && existsSync(a.file("done"))) {
        checked.set(path, (checked.get(path) ?? 0) + 1);
        const from = performance.now();
        Bun.sleepSync(3);
        slow += performance.now() - from;
      }
      return stat.call(this, path);
    });
    a.begin("touch", "echo edited > src/d0/f7; touch done");
    await a.end("touch", 50_000);
    const { looking, source } = a.op("touch").end!.timing!;
    const once = (slow / [...checked.values()].reduce((sum, n) => sum + n, 0)) * 1_000;
    expect(checked.size).toBe(1_000);
    expect(looking).toBeLessThan(once * 1.5);
    expect(source).toBeGreaterThan(once * 0.9);
    expect(a.has("src/d0/f7")).toBe("edited\n");
  }, 60_000);

  test("doesn't wait for a Git that outlives its kill, nor ask it again", async () => {
    const a = await setup();
    const real = Bun.spawn;
    let asked = 0;
    const gone: Bun.Subprocess[] = [];
    using git = spyOn(Bun, "spawn").mockImplementation(((_: unknown, options: object) => {
      asked++;
      const child = real(["/bin/sleep", "60"], { ...options, timeout: undefined });
      gone.push(child);
      return child;
    }) as typeof Bun.spawn);
    try {
      const time: GitTime = { left: 200, took: 0 };
      const from = performance.now();
      const ask = () => ignored({ path: a.work, dir: a.work }, undefined, [a.file("node_modules")], undefined, time);
      expect(await ask()).toBeUndefined();
      expect(await ask()).toBeUndefined();
      expect(performance.now() - from).toBeLessThan(2_000);
      expect(time.late).toBe(true);
      expect(asked).toBe(1);
    } finally {
      for (const child of gone) child.kill("SIGKILL");
    }
  }, 10_000);
});
