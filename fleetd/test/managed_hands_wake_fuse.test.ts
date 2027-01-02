// Writes through hard links after a long sleep, and how copying to the keeper pauses on FUSE.
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { hashOf, outgoing } from "../src/managed/hands/out.ts";
import { TOOL_STARVE_MS } from "../src/managed/hands/place.ts";
import { Run } from "../src/managed/hands/run.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import type { Entry } from "../src/shared/managed/files.ts";
import { CHECKOUTS_MOST } from "../src/shared/managed/parts.ts";
import { LIMITS } from "../src/shared/managed/wire.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { alike, done, OK, setup, useCgroup } from "./managed_hands_kit.ts";
import { folder, first, last, drainTools, slowClock, sleep } from "./managed_hands_wake_kit.ts";

const hasCgroup = !!useCgroup();

describe.skipIf(!hasCgroup)("a computer after a long sleep", () => {
  test.each(["restored", "ephemeral"])("concurrent same-size write through a %s hard link in an unwatched deferred subfolder paired with chmod on source refuses stale incoming edits", async (kind) => {
    const extra = kind === "restored" ? `printf 'HELLO\\n' > source; ln source ${folder}/z/hl` : `printf 'HELLO\\n' > source`;
    const { a, rested } = await sleep(extra);
    if (kind === "restored") {
      renameSync(a.work, a.work + ".old");
      expect(Bun.spawnSync(["cp", "-a", a.work + ".old", a.work]).exitCode).toBe(0);
    }
    await a.open({ rested });
    a.join();
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual({ ...OK, left: "size" });

    const readyFlag = join(a.dir, "touch-hl-ready");
    const releaseFlag = join(a.dir, "touch-hl-release");
    const conc =
      kind === "restored"
        ? `set -e; chmod 644 source; printf 'CONCR\\n' > ${folder}/z/hl; touch ${JSON.stringify(readyFlag)}; while [ ! -f ${JSON.stringify(releaseFlag)} ]; do sleep 0.02; done`
        : `set -e; chmod 644 source; ln source ${folder}/z/hl; printf 'CONCR\\n' > ${folder}/z/hl; rm ${folder}/z/hl; touch ${JSON.stringify(readyFlag)}; while [ ! -f ${JSON.stringify(releaseFlag)} ]; do sleep 0.02; done`;
    a.begin("concurrent", conc);
    await waitFor(() => existsSync(readyFlag), 5_000, "concurrent chmod+hardlink write");
    const beforeUs = a.record.us;
    a.edit({ [a.file("source")]: "STALE\n" });
    await waitFor(() => a.record.us > beforeUs, 5_000, "incoming edit answered");
    expect(a.record.refused.get(a.record.us)).toEqual([a.file("source")]);
    writeFileSync(releaseFlag, "");
    expect(await a.end("concurrent")).toEqual(kind === "restored" ? OK : { ...OK, left: "size" });
    expect(a.has("source")).toBe("CONCR\n");
    if (kind === "ephemeral") {
      await drainTools(a, "concurrent");
      expect(a.op("concurrent").home).toBe(true);
    }
    await a.gate();
    expect(a.has("source")).toBe("CONCR\n");
    await alike(a);
  }, 25_000);

  test.each(["ephemeral", "restored_unlinked", "restored_kept"] as const)(
    "long-running command (%s) writing same-size bytes via an unwatched deferred hard link after chmod is not lost to #tick",
    async (kind) => {
      const extra = kind === "ephemeral" ? `printf 'HELLO\\n' > source` : `printf 'HELLO\\n' > source; ln source ${folder}/z/hl`;
      const { a, rested } = await sleep(extra);
      if (kind !== "ephemeral") {
        renameSync(a.work, a.work + ".old");
        expect(Bun.spawnSync(["cp", "-a", a.work + ".old", a.work]).exitCode).toBe(0);
      }
      await a.open({ rested });
      a.join();
      a.begin("noop", "true");
      expect(await a.end("noop")).toEqual({ ...OK, left: "size" });

      // Run past QUIET_MS (200 ms) so #tick() -> look(false) processes source's TOUCHED notice mid-command.
      const cmd =
        kind === "ephemeral"
          ? `set -e; chmod 644 source; ln source ${folder}/z/hl; printf 'WORLD\\n' > ${folder}/z/hl; rm ${folder}/z/hl; sleep 0.45`
          : kind === "restored_unlinked"
            ? `set -e; chmod 644 source; printf 'WORLD\\n' > ${folder}/z/hl; rm ${folder}/z/hl; sleep 0.45`
            : `set -e; chmod 644 source; printf 'WORLD\\n' > ${folder}/z/hl; sleep 0.45`;
      a.begin("long", cmd);
      expect(await a.end("long")).toEqual(kind === "restored_kept" ? OK : { ...OK, left: "size" });
      expect(a.has("source")).toBe("WORLD\n");
      if (kind !== "restored_kept") {
        await drainTools(a, "long");
        expect(a.op("long").home).toBe(true);
      }
      await a.gate();
      expect(a.has("source")).toBe("WORLD\n");
      await alike(a);
    },
    25_000,
  );

  test("unrelated incoming edit (caughtUp) during a same-size unwatched deferred hard-link write after chmod does not lose source", async () => {
    const { a, rested } = await sleep(`printf 'HELLO\\n' > source; printf 'other\\n' > other`);
    await a.open({ rested });
    a.join();
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual({ ...OK, left: "size" });

    // Trigger chmod + unwatched deferred hard-link write right before `caughtUp("other")` runs during `#moves()`,
    // so the queued TOUCHED notice on `source` is processed by `caughtUp("other")` without `#checkSource()`.
    let injected = false;
    const origCaughtUp = Files.prototype.caughtUp;
    using caughtUpSpy = spyOn(Files.prototype, "caughtUp").mockImplementation(function* (this: Files, path) {
      if (!injected && path === a.file("other")) {
        injected = true;
        const src = a.file("source");
        const hl = a.file(`${folder}/z/hl`);
        chmodSync(src, 0o644);
        linkSync(src, hl);
        writeFileSync(hl, "WORLD\n");
        unlinkSync(hl);
        Bun.sleepSync(40);
      }
      yield* origCaughtUp.call(this, path);
    });
    a.edit({ [a.file("other")]: "UPDATED\n" });
    await waitFor(() => readFileSync(a.file("other"), "utf8") === "UPDATED\n", 5_000, "unrelated incoming edit applied");
    caughtUpSpy.mockRestore();
    expect(injected).toBe(true);
    a.begin("after", "true");
    expect(await a.end("after")).toEqual({ ...OK, left: "size" });
    expect(a.has("source")).toBe("WORLD\n");
    await drainTools(a, "after");
    expect(a.op("after").home).toBe(true);
    await a.gate();
    expect(a.has("source")).toBe("WORLD\n");
    await alike(a);
  }, 25_000);

  test.each(["delete", "add"] as const)("persisted fit flag survives Place.close() after incoming %s and defaults owed on older databases", async (dir) => {
    const a = await setup();
    const workMost = { bytes: 2_000_000, things: 100_000 };
    const dbPath = join(a.options.state, "state.sqlite");
    const staysInDb = () => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return db.query<{ dir: string; name: string }, []>("SELECT dir, name FROM file WHERE held = 5 ORDER BY dir, name").all().map((r) => `${r.dir}/${r.name}`);
      } finally {
        db.close();
      }
    };
    await a.place.close();
    await a.open({ workMost });
    a.join();

    a.begin("init", `set -e
git init -q
printf 'node_modules/\\n' > .gitignore
mkdir -p node_modules
truncate -s 1500000 node_modules/pkg.bin
${dir === "delete" ? "truncate -s 1000000 big.bin" : ""}`);
    expect(await a.end("init")).toEqual(OK);
    await a.gate();
    expect(staysInDb()).toEqual(dir === "delete" ? [a.file("node_modules")] : []);

    // Incoming edit crosses workMost without calling fitWork(); Place.close() must stay quick (no fitWork)
    // and reopening must still run fitWork() from the persisted fit flag.
    const beforeUs = a.record.us;
    a.edit({ [a.file("big.bin")]: dir === "delete" ? null : "x".repeat(1_000_000) });
    await waitFor(() => a.record.us > beforeUs && existsSync(a.file("big.bin")) === (dir === "add"), 5_000, "incoming edit applied");
    {
      using fitSpy = spyOn(Files.prototype, "fitWork");
      await a.place.close();
      expect(fitSpy).not.toHaveBeenCalled();
    }
    await a.open({ workMost });
    a.join();
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual(OK);
    await a.gate();
    expect(staysInDb()).toEqual(dir === "delete" ? [] : [a.file("node_modules")]);
    if (dir === "delete") expect(a.has("node_modules/pkg.bin")?.length).toBe(1_500_000);

    // Older database without the persisted fit column must treat fit as owed on open even when closed = 1.
    if (dir === "add") {
      const beforeUs2 = a.record.us;
      a.edit({ [a.file("big.bin")]: null });
      await waitFor(() => a.record.us > beforeUs2 && !existsSync(a.file("big.bin")), 5_000, "incoming delete before legacy open");
      await a.place.close();
      {
        const db = new Database(dbPath);
        if (db.query("SELECT 1 FROM pragma_table_info('meta') WHERE name = 'fit'").get()) db.run("ALTER TABLE meta DROP COLUMN fit");
        expect(db.query<{ closed: number }, []>("SELECT closed FROM meta").get()!.closed).toBe(1);
        db.close();
      }
      await a.open({ workMost });
      a.join();
      a.begin("noop2", "true");
      expect(await a.end("noop2")).toEqual(OK);
      await a.gate();
      expect(staysInDb()).toEqual([]);
      expect(a.has("node_modules/pkg.bin")?.length).toBe(1_500_000);
    }
  }, 30_000);

  test("restored cold wake with new directory inodes and folder mode change keeps cached waking size without re-measuring deferred rows", async () => {
    const a = await setup();
    const rested = join(a.dir, "commands-rested");
    const workMost = { bytes: 1 << 30, things: 500_000 };
    const dbPath = join(a.options.state, "state.sqlite");
    await a.place.close();
    await a.open({ rested, workMost });
    const [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));
    a.begin("install", `set -e
git init -q
printf 'node_modules/\\n' > .gitignore
mkdir -p ${folder}/z
echo source > source
truncate -s 1500000 ${folder}/z/big.bin`);
    expect(await a.end("install")).toEqual(OK);
    await a.gate();
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "clean rest with workMost");
    await a.place.close();

    // Clone work with cp -a so every directory (including node_modules) receives a new inode, as on a restored mount.
    const oldDirIno = statSync(a.file(folder)).ino;
    renameSync(a.work, a.work + ".old");
    expect(Bun.spawnSync(["cp", "-a", a.work + ".old", a.work]).exitCode).toBe(0);
    expect(statSync(a.file(folder)).ino).not.toBe(oldDirIno);
    {
      const db = new Database(dbPath);
      db.run("UPDATE meta SET kernel = 'before-restored'");
      db.close();
    }

    const fullScans: string[] = [];
    let measureCalls = 0;
    let outsideCalls = 0;
    let checking = true;
    const origQuery = Database.prototype.query;
    using querySpy = spyOn(Database.prototype, "query").mockImplementation((function (this: Database, sql: string) {
      const stmt = origQuery.call(this, sql);
      if (/\bFROM\s+file\b/i.test(sql) && !/EXPLAIN/i.test(sql)) {
        const isMeasure = /coalesce\(sum\(size\), 0\) AS bytes, count\(\*\) AS things FROM file WHERE kind != 'gone' AND \(dir = \$path/.test(sql);
        const isOutside = /coalesce\(sum\(size\), 0\) AS bytes, count\(\*\) AS things FROM file WHERE kind != 'gone' AND \(held < 4 OR/.test(sql);
        const obj = stmt as unknown as Record<string, unknown>;
        for (const fn of ["all", "get", "run", "iterate"] as const) {
          const orig = obj[fn];
          if (typeof orig === "function") {
            obj[fn] = (...args: unknown[]) => {
              if (checking) {
                if (isMeasure) measureCalls++;
                if (isOutside) outsideCalls++;
                const ex = this.prepare(`EXPLAIN QUERY PLAN ${sql}`);
                try {
                  const plan = ex.all(...(args as [])) as { detail: string }[];
                  if (plan.some((p) => p.detail === "SCAN file")) fullScans.push(sql.replace(/\s+/g, " ").trim());
                } finally {
                  ex.finalize();
                }
              }
              return (orig as (...a: unknown[]) => unknown).apply(stmt, args);
            };
          }
        }
      }
      return stmt;
    }) as Database["query"]);

    a.keeper = new FakeKeeper(a.record, { tools: true });
    await a.open({ rested, workMost });
    a.join();
    expect(fullScans).toEqual([]);
    expect(measureCalls).toBe(0);

    // First command edits a source file: fitWork() must use cached #wakingSize (0 measure queries, 0 SCAN file).
    a.begin("first", "echo hi > source");
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    expect(a.has("source")).toBe("hi\n");
    expect(fullScans).toEqual([]);
    expect(outsideCalls).toBeGreaterThan(0);
    expect(measureCalls).toBe(0);

    // Changing only the deferred folder's own mode must also keep #wakingSize without re-measuring its rows.
    const beforeChmod = outsideCalls;
    a.begin("chmod", `chmod 750 ${folder}`);
    expect(await a.end("chmod")).toEqual({ ...OK, left: "size" });
    expect(fullScans).toEqual([]);
    expect(outsideCalls).toBeGreaterThan(beforeChmod);
    expect(measureCalls).toBe(0);

    // Writing a file inside the deferred folder must drop #wakingSize so fitWork() measures it again.
    a.begin("inside", `echo inside > ${folder}/added.txt`);
    expect(await a.end("inside")).toEqual({ ...OK, left: "size" });
    expect(measureCalls).toBeGreaterThan(0);

    checking = false;
    querySpy.mockRestore();
    await a.gate();
    await alike(a);
  }, 25_000);

  test("bringing back a /tmp file in #fit does not mark meta.deferred stale for saveDeferred", async () => {
    const a = await setup();
    const tmpDir = join(a.dir, "tmp-part");
    mkdirSync(tmpDir);
    const rested = join(a.dir, "commands-rested");
    const workMost = { bytes: 1 << 30, things: 500_000 };
    const files = [{ path: a.work, dir: a.work }, { path: "/tmp", dir: tmpDir }];
    await a.place.close();
    await a.open({ files, rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true, also: ["/tmp"] });
    let [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(ours);

    a.begin("install", `set -e
git init -q
printf 'node_modules/\\n' > .gitignore
mkdir -p ${folder}
echo source > source
truncate -s 1500000 ${folder}/pkg.bin`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "first clean rest");
    await a.place.close();

    await a.open({ files, rested, workMost });
    a.keeper = new FakeKeeper(a.record, { tools: true, also: ["/tmp"] });
    [ours, theirs] = link();
    a.place.join(theirs);
    a.keeper.join(ours);

    // Create a file under /tmp (triggers #fit -> #bring("/tmp/scratch.txt")) and rest cleanly again.
    writeFileSync(join(tmpDir, "scratch.txt"), "hello\n");
    a.begin("noop", "true");
    expect(await a.end("noop")).toEqual({ ...OK, left: "size" });
    await a.gate();

    let fullCandidateScans = 0;
    const origQuery = Database.prototype.query;
    using querySpy = spyOn(Database.prototype, "query").mockImplementation((function (this: Database, sql: string) {
      if (/coalesce\(sum\(size\), 0\) AS bytes, count\(\*\) AS things FROM file WHERE kind != 'gone' GROUP BY dir/.test(sql)) {
        fullCandidateScans++;
      }
      return origQuery.call(this, sql);
    }) as Database["query"]);

    rmSync(rested, { force: true });
    ours.close();
    await waitFor(() => existsSync(rested), 10_000, "second clean rest");
    querySpy.mockRestore();
    expect(fullCandidateScans).toBe(0);
  }, 25_000);
});

describe.skipIf(!hasCgroup)("FUSE background outgoing pause", () => {
  const FUSE_SUPER_MAGIC = 0x65735546;

  function onFuse(work: string) {
    const origStatfs = fs.statfsSync;
    const spy = spyOn(fs, "statfsSync").mockImplementation(((path: fs.PathLike, options?: fs.StatFsOptions) => {
      const st = origStatfs(path, options as never);
      if (String(path) === work) return { ...st, type: FUSE_SUPER_MAGIC } as never;
      return st;
    }) as typeof fs.statfsSync);
    done.push(() => spy.mockRestore());
  }

  test.each(["unchanged", "lost write", "known write", "write during scan"])("a watch overflow after sleep reports only the comparison until it finds a change (%s)", async (how) => {
    const a = await setup();
    await a.place.close();
    onFuse(a.work);
    const rested = join(a.dir, "rested");
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    const [keeper, computer] = link();
    a.place.join(computer);
    a.keeper.join(a.copy.beside(keeper, a.record));
    a.begin("install", `git init -q; echo node_modules/ > .gitignore; mkdir -p ${folder}/.vite-temp ${folder}/pkg
echo old > ${first}
for i in $(seq 2500); do echo old > ${folder}/pkg/f$i; done`);
    await a.end("install");
    await a.gate();
    a.begin("build", `echo config > ${folder}/.vite-temp/config; rm ${folder}/.vite-temp/config`);
    await a.end("build");
    const n = a.keeper.gate(true, true);
    await waitFor(() => a.keeper.gated.has(n), 5_000, "sleep gate");
    keeper.close();
    await waitFor(() => existsSync(rested), 10_000, "clean rest");

    // Reading enough files can overflow inotify. Drop the events explicitly so the test
    // doesn't depend on the machine's queue size. Even a write can be among the lost events.
    const changed = how !== "unchanged";
    if (changed && how !== "write during scan") a.write(first, "new\n");
    const read = Notices.prototype.read;
    using overflow = spyOn(Notices.prototype, "read").mockImplementationOnce(function (this: Notices) {
      read.call(this);
      if (how === "lost write") this.paths.clear();
      this.lost = true;
    });
    // An open file seen during the read isn't evidence of an edit.
    using opened = spyOn(Notices.prototype, "open").mockImplementationOnce(() => {
      if (how === "write during scan") a.write(first, "new\n");
      return [a.file(first)];
    });
    const reports: unknown[] = [];
    a.join((head) => {
      if ((head.t === "end" || head.t === "gated") && head.tools) reports.push(head.comparing);
      return undefined;
    });
    a.begin("probe", "pwd -P; cat /proc/sys/kernel/random/boot_id");
    await a.end("probe");
    expect(reports).toEqual([changed && how !== "lost write" ? undefined : true]);
    await drainTools(a, "probe");
    expect(reports).toContain(changed ? undefined : true);
    if (!changed) expect(reports).not.toContain(undefined);
    expect(a.has(first)).toBe(changed ? "new\n" : "old\n");
  }, 20_000);

  test.each(["cold wake", "helper restart"])("an unscanned reinstall stays dirty across a %s", async (how) => {
    const a = await setup();
    await a.place.close();
    onFuse(a.work);
    const rested = join(a.dir, "rested");
    await a.open({ rested });
    a.keeper = new FakeKeeper(a.record, { tools: true });
    const [keeper, computer] = link();
    a.place.join(computer);
    a.keeper.join(a.copy.beside(keeper, a.record));
    a.begin("install", `git init -q; echo node_modules/ > .gitignore; mkdir -p ${folder}/z
for i in $(seq 2500); do echo old > ${folder}/f$i; done`);
    await a.end("install");
    await a.gate();
    a.begin("reinstall", `rm -rf ${folder} && mkdir -p ${folder}/z && echo new > ${last}`);
    expect(await a.end("reinstall")).toEqual({ ...OK, left: "size" });
    keeper.close();
    await waitFor(() => existsSync(rested), 10_000, "rest before the first batch");
    await a.place.close();
    if (how === "cold wake") {
      const db = new Database(join(a.options.state, "state.sqlite"));
      db.run("UPDATE meta SET kernel = 'before'");
      db.close();
      await a.open({ rested });
    } else await a.open();
    const reports: unknown[] = [];
    a.join((head) => {
      if (head.t === "ready" || head.t === "end" || head.t === "gated") reports.push([head.t, head.tools, head.comparing]);
      return undefined;
    });
    a.begin("read", "true");
    await a.end("read");
    const n = a.keeper.gate(false, true, "later");
    await waitFor(() => a.keeper.gated.has(n), 5_000, "gate before the scan");
    expect(a.has(last)).toBeUndefined();
    expect(reports).toEqual([["ready", true, undefined], ["end", true, undefined], ["gated", true, undefined]]);
    await a.gate();
    expect(a.has(last)).toBe("new\n");
  }, 20_000);

  test.each(["reinstall", "queued write"])("an interrupted full scan remembers a %s on retry", async (how) => {
    const { a } = await fuseSetup();
    const reports: unknown[] = [];
    a.join((head) => {
      if (head.t === "gated") reports.push([head.incomplete, head.tools, head.comparing]);
      return undefined;
    });
    await seedIgnored(a);
    await a.gate();
    reports.length = 0;
    if (how === "reinstall") {
      a.begin("reinstall", `rm -rf ${folder} && mkdir -p ${folder} && echo new > ${first}`);
      expect(await a.end("reinstall")).toEqual({ ...OK, left: "size" });
    } else a.write(first, "new\n");

    const read = Notices.prototype.read;
    using overflow = spyOn(Notices.prototype, "read").mockImplementationOnce(function (this: Notices) {
      read.call(this);
      this.lost = true;
    });
    using interrupted = spyOn(Files.prototype, "steps").mockImplementationOnce(async function (this: Files) {
      this.notices.lost = true;
      return false;
    });
    for (let i = 0; i < 2; i++) {
      const n = a.keeper.gate(false, true, "later");
      await waitFor(() => a.keeper.gated.has(n), 5_000, "gate before the scan");
    }
    expect(a.has(first)).toBe("one\n");
    expect(reports).toEqual([[true, undefined, undefined], [false, true, undefined]]);
    await a.gate();
    expect(a.has(first)).toBe("new\n");
  }, 20_000);

  test("a paused write during a cold comparison is pending tool output", async () => {
    const { a, rested } = await sleep();
    onFuse(a.work);
    await a.open({ rested });
    const reports: unknown[] = [];
    a.join((head) => {
      if (head.t === "ready" || head.t === "gated") reports.push([head.t, head.tools, head.comparing]);
      return undefined;
    });
    a.begin("writer", `echo changed > ${first}; while [ ! -f ../stop ]; do sleep .05; done`);
    await waitFor(() => a.read(first) === "changed\n", 5_000, "write to the ignored folder");
    const n = a.keeper.gate(false, true, "later");
    await waitFor(() => a.keeper.gated.has(n), 5_000, "gate beside the writer");
    expect(reports).toEqual([["ready", true, true], ["gated", true, undefined]]);
    expect(a.has(first)).toBe("one\n");
    writeFileSync(join(a.dir, "stop"), "");
    await a.end("writer");
    await a.gate();
    expect(a.has(first)).toBe("changed\n");
  }, 20_000);

  /** Opens a Place whose work root is detected as FUSE (`FUSE_SUPER_MAGIC`). */
  async function fuseSetup(workMost?: typeof CHECKOUTS_MOST) {
    const a = await setup({ workMost });
    await a.place.close();
    onFuse(a.work);
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    const isNm = (p: string) => p === a.file(folder) || p.startsWith(a.file(folder) + "/");
    return { a, isNm };
  }

  /** Seeds a git repo with an ignored `packages/a/node_modules` spanning multiple 4 MiB tool batches so it enters `notices.ignored`. */
  async function seedIgnored(a: Awaited<ReturnType<typeof setup>>, extra = "") {
    a.begin("install", `set -e
git init -q
printf 'node_modules/\\nvendor/\\n' > .gitignore
mkdir -p ${folder}/z ${folder}/bg
echo source > source
git add source
echo one > ${first}
echo last > ${last}
${extra}
for i in $(seq 300); do printf '%04096d' "$i" > ${folder}/f$(printf '%04d' "$i"); done
dd if=/dev/zero bs=1048576 count=3 of=${folder}/z_pad1.bin 2>/dev/null
dd if=/dev/zero bs=1048576 count=3 of=${folder}/z_pad2.bin 2>/dev/null`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    expect(a.op("install").end?.tools).toBe(true);
  }

  async function replace(a: Awaited<ReturnType<typeof setup>>) {
    await a.place.close();
    a.keeper.lost("d2");
    const b = await setup({}, "d2", a.work);
    const [ours, theirs] = link();
    b.place.join(theirs);
    a.keeper.join(ours);
    return b;
  }

  test.each(["existing", "temporary"])("reinstall writes through %s hard links survive computer loss before the next batch", async (kind) => {
    const { a } = await fuseSetup(CHECKOUTS_MOST);
    a.join();
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
echo initial > source
git add source
mkdir -p node_modules/pkg
${kind === "existing" ? "ln source node_modules/pkg/file" : ""}`);
    expect((await a.end("install")).result).toEqual(OK.result);
    await a.gate();
    a.begin("again", `set -e
rm -rf node_modules
mkdir -p node_modules/pkg
ln source node_modules/pkg/file
echo updated > node_modules/pkg/file
${kind === "temporary" ? "rm node_modules/pkg/file" : ""}`);
    expect((await a.end("again")).result).toEqual(OK.result);
    expect(a.op("again").end?.tools).toBe(true);
    expect(a.read("source")).toBe("updated\n");
    expect(a.has("source")).toBe("updated\n");
    const b = await replace(a);
    await waitFor(() => existsSync(b.file("source")), 5_000, "restored source");
    expect(b.read("source")).toBe("updated\n");
  });

  test("saving a slow checkout cannot use up the search time of another saved package folder", async () => {
    const { a } = await fuseSetup(CHECKOUTS_MOST);
    a.join();
    a.begin("install", "git init -q && printf 'node_modules/\\n.venv/\\n' > .gitignore && mkdir node_modules .venv");
    expect((await a.end("install")).result).toEqual(OK.result);
    await a.gate();
    const now = performance.now.bind(performance);
    let elapsed = 0;
    using clock = spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    const names = Tree.prototype.names;
    using list = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, first, forGit) {
      // Charge the full walk of the first checkout (25,000 files on the slow disk).
      if (!forGit && path === a.file(".venv/a")) elapsed += 1_800;
      return names.call(this, path, first, forGit);
    });
    a.begin("commit", `set -e
git init -q .venv/a
git init -q node_modules/lib
echo important > node_modules/lib/file
git -C node_modules/lib add file
git -C node_modules/lib -c user.email=x@example.org -c user.name=x commit -qm saved`);
    expect((await a.end("commit")).result).toEqual(OK.result);
    expect(elapsed).toBeGreaterThan(1_000);
    expect(a.has(".venv/a/.git/HEAD")).toBeDefined();
    expect(a.has("node_modules/lib/file")).toBe("important\n");
    expect(a.has("node_modules/lib/.git/HEAD")).toBeDefined();
    const b = await replace(a);
    await waitFor(() => existsSync(b.file(".gitignore")), 5_000, "restored checkout");
    await a.gate();
    expect(Bun.spawnSync(["git", "show", "HEAD:file"], { cwd: b.file("node_modules/lib") }).stdout.toString()).toBe("important\n");
  });

  test.each([
    ["vendor", "new"], ["vendor/sub", "new"], [".cache/a/sub", "new"], ["node_modules", "new"], ["node_modules/sub", "new"],
    ["node_modules/@scope/lib", "new"], [".venv/src/lib", "new"], ["node_modules/lib", "many siblings"],
    ["node_modules/@scope/lib", "saved"], ["node_modules/lib", "saved empty"],
    ["node_modules", "concurrent"], ["node_modules/lib", "concurrent"], ["node_modules/lib", "saved concurrent"], ["node_modules", "saved concurrent replacement"],
  ])("a checkout in %s (%s) survives loss before any package batch", async (dir, kind) => {
    const { a } = await fuseSetup(CHECKOUTS_MOST);
    a.join();
    const init = `git init -q && echo ${dir.split("/")[0]}/ > .gitignore`;
    if (kind.startsWith("saved")) {
      a.begin("install", `${init} && mkdir node_modules${kind === "saved" ? " && mkdir node_modules/previous" : ""}`);
      expect((await a.end("install")).result).toEqual(OK.result);
      await a.gate();
    }
    if (kind.includes("concurrent")) {
      a.begin("other", "while [ ! -e ../stop ]; do sleep .03; done");
      await waitFor(() => a.ran().includes("other"), 5_000, "other command running");
    }
    a.begin("init", `set -e
${kind.startsWith("saved") ? "" : init}
${kind === "saved empty" ? "mkdir node_modules/aaa" : ""}
${kind.endsWith("replacement") ? "rm -rf node_modules" : ""}
${kind === "many siblings" ? "mkdir -p node_modules; for n in $(seq 64); do mkdir node_modules/pkg$n; done" : ""}
git init -q ${dir}
echo important > ${dir}/file
git -C ${dir} add file
git -C ${dir} -c user.email=x@example.org -c user.name=x commit -qm saved`);
    expect((await a.end("init")).result).toEqual(OK.result);
    if (kind.includes("concurrent")) {
      writeFileSync(join(a.dir, "stop"), "");
      expect((await a.end("other")).result).toEqual(OK.result);
    }
    expect(a.has(dir + "/file")).toBe("important\n");
    expect(a.has(dir + "/.git/HEAD")).toBeDefined();
    const b = await replace(a);
    await waitFor(() => existsSync(b.file(dir + "/file")), 5_000, "restored checkout");
    await a.gate();
    expect(b.read(dir + "/file")).toBe("important\n");
    expect(b.read(dir + "/.git/HEAD")).toBe(a.has(dir + "/.git/HEAD")!);
    expect(Bun.spawnSync(["git", "show", "HEAD:file"], { cwd: b.file(dir) }).stdout.toString()).toBe("important\n");
  });

  test.each(["link", "helper", "computer"])("losing the %s before the first package lookup preserves the result", async (lost) => {
    const { a } = await fuseSetup();
    a.join();
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir node_modules
echo installed > node_modules/pkg
echo lock > bun.lock`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    expect(a.op("install").end?.tools).toBe(true);
    expect(a.has("bun.lock")).toBe("lock\n");
    expect(a.has("node_modules/pkg")).toBeUndefined();
    if (lost === "computer") {
      const b = await replace(a);
      await waitFor(() => existsSync(b.file("bun.lock")), 5_000, "restored lockfile");
      expect(b.read("bun.lock")).toBe("lock\n");
      expect(existsSync(b.file("node_modules/pkg"))).toBe(false);
      expect(a.ran()).toEqual(["install"]);
      return;
    }
    if (lost === "helper") {
      await a.place.close();
      await a.open();
    }
    let pending = false;
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join((head) => {
      if (head.t === "ready" || head.t === "gated") pending = !!head.tools;
      return undefined;
    });
    await waitFor(() => pending, 5_000, "pending on reconnect");
    const gate = a.keeper.gate(true, true);
    await waitFor(() => a.keeper.gated.has(gate), 5_000, "sleep after saving packages");
    expect(a.keeper.gatedIncomplete.get(gate)).toBeFalsy();
    expect(pending).toBe(false);
    expect(a.has("node_modules/pkg")).toBe("installed\n");
    expect(a.record.owner()).toBe("box");
    expect(a.ran()).toEqual(["install"]);
  });

  test("the starvation turn advances a long package scan one batch at a time across short commands", async () => {
    const { a, isNm } = await fuseSetup();
    a.join();
    await seedIgnored(a, 'for i in $(seq 5000); do echo "$i" > ' + folder + '/x$i; done');
    const real = Date.now;
    let offset = 0;
    using clock = spyOn(Date, "now").mockImplementation(() => real() + offset);
    using stat = spyOn(Tree.prototype, "stat");
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      offset += TOOL_STARVE_MS + 1;
      const op = "short" + i;
      a.begin(op, `echo ${op} > source`);
      expect(await a.end(op)).toEqual({ ...OK, left: "size" });
      expect(a.op(op).end?.tools).toBe(true);
      expect(a.has("source")).toBe(op + "\n");
      const before = seen.size;
      for (const [path] of stat.mock.calls) if (isNm(path)) seen.add(path);
      if (i) expect(seen.size).toBeGreaterThan(before);
      expect(seen.size - before).toBeLessThanOrEqual(1024);
    }
    await a.gate();
    expect(a.has(folder + "/x5000")).toBe("5000\n");
  }, 20_000);

  test("pauses mid-copy tool batches (including multi-part files) on FUSE when a command starts without delaying source or losing files across restart", async () => {
    const { a, isNm } = await fuseSetup();
    const gatedTools = new Map<number, boolean>();
    a.join((head, to) => {
      if (to === 0 && head.t === "gated") gatedTools.set(head.n as number, !!head.tools);
      return undefined;
    });

    const bigPath = `${folder}/a_big.bin`;
    const bigSize = LIMITS.dataBytes + (128 << 10);
    await seedIgnored(a, `dd if=/dev/zero bs=1048576 count=9 of=${bigPath} 2>/dev/null`);
    const bigData = Buffer.alloc(bigSize, 0x62);
    bigData[0] = 0x41;
    bigData[bigSize - 1] = 0x5a;
    writeFileSync(a.file(bigPath), bigData);
    a.begin("touch_big", `echo v1 > source`);
    expect(await a.end("touch_big")).toEqual({ ...OK, left: "size" });

    // 1. Multi-part pause: start an active command right after part 0 of a_big.bin is opened.
    const origOpen = Tree.prototype.open;
    let cmd1Running = false;
    let cmd1Started = false;
    const opensDuringCmd1: string[] = [];
    let openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (cmd1Running && isNm(path)) opensDuringCmd1.push(path);
      if (!cmd1Started && path === a.file(bigPath)) {
        cmd1Started = true;
        cmd1Running = true;
        a.begin("cmd1", `sleep 0.35 && echo after-cmd1 > source`);
      }
      return origOpen.call(this, path);
    });
    done.push(() => openSpy.mockRestore());

    // A slow comparison can finish several gates before the first copy starts.
    // Keep the gate that actually opens part 0 outstanding during cmd1.
    let n1: number;
    {
      using clock = slowClock();
      do {
        expect(gatedTools.size).toBeLessThan(5_000);
        n1 = a.keeper.gate(false, true, "next");
        await waitFor(() => cmd1Started || a.keeper.gated.has(n1), 5_000, "part 0 or the next comparison batch");
        if (!cmd1Started) expect(gatedTools.get(n1)).toBe(true);
      } while (!cmd1Started);
    }
    // gate({ tools: "later" }) must not wait on the paused tool batch.
    const nLater = a.keeper.gate(false, true, "later");
    await waitFor(() => a.keeper.gated.has(nLater), 5_000, "later gate during active command");
    expect(await a.end("cmd1")).toEqual({ ...OK, left: "size" });
    cmd1Running = false;
    openSpy.mockRestore();

    expect(opensDuringCmd1).toEqual([]);
    expect(a.has("source")).toBe("after-cmd1\n");
    await waitFor(() => a.keeper.gated.has(n1), 5_000, "paused batch gated reply");
    expect(gatedTools.get(n1)).toBe(true);

    // Drain a_big.bin cleanly now that no command runs.
    const n2 = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(n2), 5_000, "multi-part file resent whole");
    expect(a.record.files.get(a.file(bigPath))?.length).toBe(bigSize);
    expect(a.record.files.get(a.file(bigPath))?.[0]).toBe(0x41);
    expect(a.record.files.get(a.file(bigPath))?.[bigSize - 1]).toBe(0x5a);

    // 2. Multi-file pause: pause between files inside a small-file tool batch, then restart Place.
    let cmd2Running = false;
    let cmd2Started = false;
    const opensDuringCmd2: string[] = [];
    let openedBeforeCmd2 = 0;
    openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (isNm(path)) {
        if (cmd2Running) opensDuringCmd2.push(path);
        else if (!cmd2Started) {
          openedBeforeCmd2++;
          cmd2Started = true;
          // Force the outgoing time slice to yield so cmd2's begin enters #live before the next file.
          const until = performance.now() + 12;
          while (performance.now() < until) {}
          a.begin("cmd2", `sleep 0.35 && echo after-cmd2 > source`);
          // Wait until cmd2 is recorded as open in the keeper before marking active window.
          cmd2Running = true;
        }
      }
      return origOpen.call(this, path);
    });
    const n3 = a.keeper.gate(false, true, "next");
    await waitFor(() => cmd2Started, 5_000, "first file of batch 2 opened");
    expect(await a.end("cmd2")).toEqual({ ...OK, left: "size" });
    cmd2Running = false;
    openSpy.mockRestore();

    expect(openedBeforeCmd2).toBe(1);
    expect(opensDuringCmd2).toEqual([]);
    expect(a.has("source")).toBe("after-cmd2\n");
    await waitFor(() => a.keeper.gated.has(n3), 5_000, "batch 2 gated reply");
    expect(gatedTools.get(n3)).toBe(true);

    // Restart Place and reconnect: every deferred file must still be delivered cleanly.
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    let ready = false;
    a.join((head, to) => {
      if (to === 0 && head.t === "ready") ready = true;
      return undefined;
    });
    await waitFor(() => ready, 5_000, "ready after restart");
    await drainTools(a, "install");
    expect(a.op("install").home).toBe(true);
    expect(a.has(last)).toBe("last\n");
    expect(a.record.files.get(a.file(bigPath))).toEqual(bigData);
    // a.copy.lot() in alike() puts the whole disk in one message, so remove the >8 MiB file after verifying it byte-for-byte.
    unlinkSync(a.file(bigPath));
    await alike(a);
  }, 30_000);

  test("parks gate(next) without spinning or blocking #turn while active, resumes on command end, and announces newly paused notices once", async () => {
    const { a, isNm } = await fuseSetup();
    const gatedCounts = new Map<number, number>();
    let homeToolsCount = 0;
    let comparing = false;
    a.join((head, to) => {
      if (to === 0 && head.t === "gated") {
        const n = head.n as number;
        gatedCounts.set(n, (gatedCounts.get(n) ?? 0) + 1);
      }
      if (to === 0 && head.t === "home" && head.tools) {
        homeToolsCount++;
        comparing ||= "comparing" in head;
      }
      return undefined;
    });
    await seedIgnored(a);

    // Start a long-running active command controlled by a stop file.
    const stop1 = a.file("stop1");
    a.begin("hold", `while [ ! -f ${JSON.stringify(stop1)} ]; do sleep 0.05; done`);
    await waitFor(() => a.ran().includes("hold"), 5_000, "hold command started");

    const nmTouches: string[] = [];
    const origOpen = Tree.prototype.open;
    const origNames = Tree.prototype.names;
    const origStat = Tree.prototype.stat;
    using openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (isNm(path)) nmTouches.push(`open:${path}`);
      return origOpen.call(this, path);
    });
    using namesSpy = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, firstFn) {
      if (isNm(path)) nmTouches.push(`names:${path}`);
      return origNames.call(this, path, firstFn);
    });
    using statSpy = spyOn(Tree.prototype, "stat").mockImplementation(function (this: Tree, path) {
      if (isNm(path)) nmTouches.push(`stat:${path}`);
      return origStat.call(this, path);
    });

    // Park gate(next) while hold runs.
    const nParked = a.keeper.gate(false, true, "next");
    await Bun.sleep(250);
    expect(gatedCounts.get(nParked) ?? 0).toBe(0);
    expect(a.keeper.gated.has(nParked)).toBe(false);

    // #turn must stay unblocked: gate(later), short command, and incoming edit all complete immediately.
    const nLater = a.keeper.gate(false, true, "later");
    await waitFor(() => a.keeper.gated.has(nLater), 5_000, "later gate while next is parked");
    a.begin("short", "echo quick > source2");
    expect(await a.end("short")).toEqual({ ...OK, left: "size" });
    expect(a.has("source2")).toBe("quick\n");
    const usBefore = a.record.us;
    a.edit({ [a.file("from_keeper")]: "hello\n" });
    await waitFor(() => a.record.us > usBefore && existsSync(a.file("from_keeper")), 5_000, "incoming edit while next is parked");

    expect(gatedCounts.get(nParked) ?? 0).toBe(0);
    expect(nmTouches).toEqual([]);
    openSpy.mockRestore();
    namesSpy.mockRestore();
    statSpy.mockRestore();

    // Ending hold must automatically resume and answer the parked gate(next).
    writeFileSync(stop1, "1");
    expect(await a.end("hold")).toEqual({ ...OK, left: "size" });
    await waitFor(() => a.keeper.gated.has(nParked), 5_000, "parked gate resumed automatically");
    expect(gatedCounts.get(nParked)).toBe(1);

    // Drain everything so no tool work is pending and toldTools is false.
    await drainTools(a, "install");
    expect(a.op("install").home).toBe(true);

    // Newly paused notice on an existing file in a cached ignored root while a command stays active must announce home({ tools: true }) once.
    homeToolsCount = 0;
    const stop2 = a.file("stop2");
    a.begin("watcher", `echo live-paused > ${first} && while [ ! -f ${JSON.stringify(stop2)} ]; do sleep 0.05; done`);
    await waitFor(() => homeToolsCount >= 1, 5_000, "home.tools announced for paused notice");
    await Bun.sleep(300);
    expect(homeToolsCount).toBe(1);
    expect(comparing).toBe(false);

    // Responding with gate(next) parks until watcher ends, then delivers the edited file.
    const nLive = a.keeper.gate(false, true, "next");
    await Bun.sleep(200);
    expect(a.keeper.gated.has(nLive)).toBe(false);
    expect(a.has(first)).toBe("one\n");

    writeFileSync(stop2, "1");
    expect(await a.end("watcher")).toEqual(OK);
    await waitFor(() => a.keeper.gated.has(nLive), 5_000, "edited ignored file gate resumed after watcher ended");
    expect(a.has(first)).toBe("live-paused\n");
    await alike(a);
  }, 30_000);

  test("detached dev server saves an ignored file within ~65s without ending, and a foreground reinstall beside it never opens node_modules", async () => {
    const { a, isNm } = await fuseSetup();
    a.join();
    await seedIgnored(a);
    await drainTools(a, "install");
    expect(a.op("install").home).toBe(true);

    // Start a detached dev server that outlives its command.
    const stopServer = a.file("stop-server");
    a.begin("server", `sh -c 'while [ ! -f "$1" ]; do sleep 0.05; done' _ ${JSON.stringify(stopServer)} </dev/null >/dev/null 2>&1 &`);
    expect(await a.end("server")).toEqual({ ...OK, left: "running" });
    done.push(() => {
      try {
        writeFileSync(stopServer, "1");
      } catch {}
    });

    const realNow = Date.now;
    let offset = 0;
    using clock = spyOn(Date, "now").mockImplementation(() => realNow() + offset);

    const origOpen = Tree.prototype.open;
    const origNames = Tree.prototype.names;
    const opened: string[] = [];
    const listed: string[] = [];
    using openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (isNm(path)) opened.push(path);
      return origOpen.call(this, path);
    });
    using namesSpy = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, firstFn) {
      if (isNm(path)) listed.push(path);
      return origNames.call(this, path, firstFn);
    });

    // Write an ignored file while only the detached dev server runs.
    writeFileSync(a.file(`${folder}/dev.db`), "dev-state-1\n");
    offset = 55_000;
    await Bun.sleep(250);
    expect(opened).toEqual([]);
    expect(a.has(`${folder}/dev.db`)).toBeUndefined();

    // Past 60s owed + 5s quiet: saved automatically without ending the server.
    offset = 65_000;
    await waitFor(() => a.has(`${folder}/dev.db`) === "dev-state-1\n", 5_000, "ignored file saved at ~65s while dev server runs");
    expect(a.op("server").home).toBe(false);

    // Now run a foreground reinstall while the dev server is still running (even at +120s).
    offset = 120_000;
    opened.length = 0;
    listed.length = 0;
    const stopReinstall = a.file("stop-reinstall");
    a.begin(
      "reinstall",
      `set -e
rm -rf ${folder}
mkdir -p ${folder}
for i in $(seq 60); do echo "r$i" > ${folder}/r$i; done
while [ ! -f ${JSON.stringify(stopReinstall)} ]; do sleep 0.05; done`,
    );
    await waitFor(() => existsSync(a.file(`${folder}/r60`)), 5_000, "reinstall files written");
    await Bun.sleep(300);
    expect(opened).toEqual([]);
    expect(listed).toEqual([]);

    writeFileSync(stopReinstall, "1");
    expect(await a.end("reinstall")).toEqual({ ...OK, left: "size" });
    clock.mockRestore();
    openSpy.mockRestore();
    namesSpy.mockRestore();

    writeFileSync(stopServer, "1");
    await drainTools(a, "reinstall", "server");
    expect(a.op("server").home).toBe(true);
    expect(a.op("reinstall").home).toBe(true);
    expect(a.has(`${folder}/r60`)).toBe("r60\n");
    await alike(a);
  }, 30_000);

  test("sleep answers a parked package gate and saves each file once while a detached writer continues", async () => {
    const { a } = await fuseSetup();
    const replies: { n: number; tools: boolean }[] = [];
    const sent: string[] = [];
    const bg = a.file(`${folder}/bg`);
    const count = () => readdirSync(bg).length;
    a.join((head, to) => {
      if (to === 0 && head.t === "gated") replies.push({ n: head.n as number, tools: !!head.tools });
      if (to === 0 && head.t === "lot" && Array.isArray(head.entries)) {
        for (const entry of head.entries as Entry[]) if (entry.path.startsWith(bg + "/w")) sent.push(entry.path);
      }
      return undefined;
    });
    await seedIgnored(a);
    await drainTools(a, "install");
    expect(a.op("install").home).toBe(true);

    replies.length = 0;
    const stopServer = a.file("stop-sleep-server");
    a.begin("server", `sh -c 'n=0; while [ ! -f "$1" ]; do n=$((n+1)); echo "$n" > "$2/w$n"; sleep 0.05; done' _ ${JSON.stringify(stopServer)} ${JSON.stringify(bg)} </dev/null >/dev/null 2>&1 &`);
    expect(await a.end("server")).toEqual({ ...OK, left: "running" });
    done.push(() => {
      try {
        writeFileSync(stopServer, "1");
      } catch {}
    });

    await waitFor(() => count() >= 2, 5_000, "writer started");
    const nNext = a.keeper.gate(false, true, "next");
    const start = count();
    await waitFor(() => count() >= start + 3, 5_000, "writer still active with next parked");
    expect(replies).toEqual([]);
    expect(sent).toEqual([]);
    mkdirSync(a.file(`${folder}/sub`), { recursive: true });
    writeFileSync(a.file(`${folder}/fresh.db`), "must-survive-sleep\n");
    writeFileSync(a.file(`${folder}/sub/unquiet.txt`), "fresh-subdir\n");

    // The newest file may still be open. All earlier writes finished before sleep.
    const completed = count() - 1;
    const nSleep = a.keeper.gate(true, true);
    await waitFor(() => a.keeper.gated.has(nSleep), 5_000, "sleep gate while detached server runs");
    expect(replies).toEqual([{ n: nNext, tools: false }, { n: nSleep, tools: false }]);
    for (const { n } of replies) expect(a.keeper.gatedIncomplete.get(n)).toBe(false);
    for (let i = 1; i <= completed; i++) expect(a.has(`${folder}/bg/w${i}`)).toBe(`${i}\n`);
    expect(new Set(sent).size).toBe(sent.length);
    expect(a.has(`${folder}/fresh.db`)).toBe("must-survive-sleep\n");
    expect(a.has(`${folder}/sub/unquiet.txt`)).toBe("fresh-subdir\n");
    expect(a.op("server").home).toBe(false);

    writeFileSync(stopServer, "1");
    await waitFor(() => a.op("server").home, 5_000, "detached server exited after sleep gate");
  }, 30_000);

  test("detached background install that keeps writing is never opened while it writes, even past 60s, and saves once it stops", async () => {
    const { a, isNm } = await fuseSetup();
    a.join();
    await seedIgnored(a);
    await drainTools(a, "install");
    expect(a.op("install").home).toBe(true);

    const stopBg = a.file("stop-bg");
    const bgDir = a.file(`${folder}/bg`);
    const countBg = () => readdirSync(bgDir).length;

    const realNow = Date.now;
    let offset = 0;
    using clock = spyOn(Date, "now").mockImplementation(() => realNow() + offset);

    const origOpen = Tree.prototype.open;
    const origNames = Tree.prototype.names;
    const opened: string[] = [];
    const listed: string[] = [];
    using openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (isNm(path)) opened.push(path);
      return origOpen.call(this, path);
    });
    using namesSpy = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, firstFn) {
      if (isNm(path)) listed.push(path);
      return origNames.call(this, path, firstFn);
    });

    a.begin(
      "bg",
      `sh -c 'n=0; while [ ! -f "$1" ]; do n=$((n+1)); echo "$n" > "$2/w$n"; sleep 0.06; done' _ ${JSON.stringify(stopBg)} ${JSON.stringify(bgDir)} </dev/null >/dev/null 2>&1 &`,
    );
    expect(await a.end("bg")).toEqual({ ...OK, left: "running" });
    done.push(() => {
      try {
        writeFileSync(stopBg, "1");
      } catch {}
    });

    // Advance well past 60s in 2.5s steps while confirming fresh writes arrive on every step (never 5s quiet).
    for (let step = 0; step < 26; step++) {
      const before = countBg();
      await waitFor(() => countBg() > before, 5_000, `bg write at step ${step}`);
      await Bun.sleep(110);
      offset += 2_500;
    }
    expect(offset).toBeGreaterThanOrEqual(65_000);
    expect(opened).toEqual([]);
    expect(listed).toEqual([]);

    // Stop the background writer: once it finishes, all written files must be saved.
    writeFileSync(stopBg, "1");
    clock.mockRestore();
    openSpy.mockRestore();
    namesSpy.mockRestore();

    await waitFor(() => a.op("bg").home, 10_000, "bg writer home after stopping");
    const total = countBg();
    expect(total).toBeGreaterThanOrEqual(26);
    expect(a.has(`${folder}/bg/w${total}`)).toBe(`${total}\n`);
    await alike(a);
  }, 30_000);

  test("2-minute starvation exception runs one batch strictly in a gap before the next begin, never under an overlapping command", async () => {
    const { a, isNm } = await fuseSetup();
    a.join();
    await seedIgnored(a);

    const realNow = Date.now;
    let offset = 0;
    using clock = spyOn(Date, "now").mockImplementation(() => realNow() + offset);

    // Part 1: overlapping commands with NO gap past TOOL_STARVE_MS must never open node_modules.
    const stopHold = a.file("stop-hold");
    a.begin("hold", `while [ ! -f ${JSON.stringify(stopHold)} ]; do sleep 0.05; done`);
    await waitFor(() => a.ran().includes("hold"), 5_000, "hold running");

    offset = TOOL_STARVE_MS + 5_000;
    const origOpen = Tree.prototype.open;
    const origNames = Tree.prototype.names;
    const duringOverlap: string[] = [];
    const openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (isNm(path)) duringOverlap.push(`open:${path}`);
      return origOpen.call(this, path);
    });
    const namesSpy = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, firstFn) {
      if (isNm(path)) duringOverlap.push(`names:${path}`);
      return origNames.call(this, path, firstFn);
    });

    a.begin("overlap", "echo ok > source2");
    expect(await a.end("overlap")).toEqual({ ...OK, left: "size" });
    expect(a.has("source2")).toBe("ok\n");
    expect(duringOverlap).toEqual([]);
    openSpy.mockRestore();
    namesSpy.mockRestore();

    // End hold so we enter a genuine gap (!running()) while past TOOL_STARVE_MS.
    writeFileSync(stopHold, "1");
    expect(await a.end("hold")).toEqual({ ...OK, left: "size" });

    // Part 2: next begin in the gap must complete one tool batch BEFORE spawning after_gap.
    // Keep this small scan within one comparison turn so the gap reaches the copy.
    const compare = Files.prototype.compare;
    using gapCompare = spyOn(Files.prototype, "compare").mockImplementationOnce(async function (this: Files, when) {
      using scanClock = spyOn(performance, "now").mockReturnValue(performance.now());
      return await compare.call(this, when);
    });
    const events: string[] = [];
    const afterGapStarted = a.file("after-gap-started");
    let afterGapRunning = false;
    const opensDuringAfterGap: string[] = [];
    using gapOpenSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      if (isNm(path)) {
        if (existsSync(afterGapStarted) || afterGapRunning) opensDuringAfterGap.push(path);
        else if (!events.includes("batch")) events.push("batch");
      }
      return origOpen.call(this, path);
    });

    a.begin("after_gap", `echo started > ${JSON.stringify(afterGapStarted)} && sleep 0.2 && echo done > source3`);
    await waitFor(() => existsSync(afterGapStarted), 5_000, "after_gap started after gap batch");
    afterGapRunning = true;
    events.push("after_gap");
    expect(await a.end("after_gap")).toEqual({ ...OK, left: "size" });
    afterGapRunning = false;
    gapOpenSpy.mockRestore();
    clock.mockRestore();

    expect(events).toEqual(["batch", "after_gap"]);
    expect(opensDuringAfterGap).toEqual([]);
    expect(a.has("source3")).toBe("done\n");
    // Exactly one batch ran in the gap: batch 1 reached the keeper, later batches stayed in LATER.
    expect(a.has(`${folder}/f0001`)).toBeDefined();
    expect(a.has(`${folder}/z_pad2.bin`)).toBeUndefined();
    await drainTools(a, "install");
    await alike(a);
  }, 30_000);

  test("Files.running is O(1) without per-file Run.running checks and clears before command-end saves", async () => {
    const { a } = await fuseSetup();
    a.join();
    await seedIgnored(a);

    const runRunningSpy = spyOn(Run.prototype, "running");
    done.push(() => runRunningSpy.mockRestore());

    const stop = a.file("stop-o1");
    a.begin("active", `echo edited > source && while [ ! -f ${JSON.stringify(stop)} ]; do sleep 0.05; done`);
    await waitFor(() => existsSync(a.file("source")) && a.read("source") === "edited\n", 5_000, "active command wrote source");
    // Send a parked gate(next) and wait a couple ticks while 300+ LATER rows sit in node_modules.
    a.keeper.gate(false, true, "next");
    await Bun.sleep(250);
    const callsWhileActive = runRunningSpy.mock.calls.length;
    // Must stay bounded by ticks/boundaries, never scaling with the 300+ files in node_modules.
    expect(callsWhileActive).toBeLessThan(20);

    writeFileSync(stop, "1");
    expect(await a.end("active")).toEqual({ ...OK, left: "size" });
    // running() cleared before command-end look, so source was saved with the end.
    expect(a.has("source")).toBe("edited\n");
    runRunningSpy.mockRestore();
    await drainTools(a, "install");
    await alike(a);
  }, 30_000);

  test("re-checks pause after piece-cut yields before opening files or reading/statting links", async () => {
    // 1. Deterministic outgoing() checks for all three post-yield disk-access paths.
    const tmp = await setup();
    await tmp.place.close();
    const stateDir = join(tmp.dir, "out-yield-state");
    mkdirSync(join(stateDir, "bin"), { recursive: true });
    const tree = new Tree([{ path: tmp.work, dir: tmp.work }], join(stateDir, "bin"));
    const notices = new Notices();
    const state = new State(join(stateDir, "state.sqlite"), "d-yield", 0, tmp.work);
    const files = new Files(state, tree, notices, (p) => hashOf(tree, p), () => []);
    done.push(() => {
      notices.close();
      tree.close();
      state.close();
    });
    await files.first();

    // Case A: PIECE_BYTES yield right before tree.link(path).
    writeFileSync(join(tmp.work, "a_full.bin"), Buffer.alloc(LIMITS.dataBytes, 0x41));
    symlinkSync("target-a", join(tmp.work, "b_link"));
    await files.look(true);
    let lotNo = files.seal();
    let paused = false;
    const deferredA: string[] = [];
    const linkCallsA: string[] = [];
    const origLink = Tree.prototype.link;
    const origStat = Tree.prototype.stat;
    const origOpen = Tree.prototype.open;
    let linkSpy = spyOn(Tree.prototype, "link").mockImplementation(function (this: Tree, p) {
      linkCallsA.push(p);
      return origLink.call(this, p);
    });
    done.push(() => linkSpy.mockRestore());
    const genA = outgoing(files, tree, { no: lotNo, after: 0, seen: 0 }, {
      slice: true,
      pause: (p) => paused && p.endsWith("/b_link"),
      onPause: (rows) => deferredA.push(...rows.map((r) => `${r.dir}/${r.name}`)),
    });
    let piecesA = 0;
    for (const piece of genA) {
      if (!piece) continue;
      piecesA++;
      if (!piece.message.last && piece.message.entries.some((e) => e.path.endsWith("/a_full.bin"))) paused = true;
    }
    linkSpy.mockRestore();
    expect(piecesA).toBeGreaterThanOrEqual(2);
    expect(linkCallsA).toEqual([]);
    expect(deferredA).toEqual([join(tmp.work, "b_link")]);

    // Case B: needsCut(path, row.size) yield right before tree.open(path).
    rmSync(join(tmp.work, "a_full.bin"));
    rmSync(join(tmp.work, "b_link"));
    writeFileSync(join(tmp.work, "c_half.bin"), Buffer.alloc(5_000_000, 0x42));
    writeFileSync(join(tmp.work, "d_cut.bin"), Buffer.alloc(4_000_000, 0x43));
    await files.look(true);
    const afterB = lotNo;
    lotNo = files.seal();
    paused = false;
    const deferredB: string[] = [];
    const openCallsB: string[] = [];
    let openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, p) {
      openCallsB.push(p);
      return origOpen.call(this, p);
    });
    done.push(() => openSpy.mockRestore());
    const genB = outgoing(files, tree, { no: lotNo, after: afterB, seen: 0 }, {
      slice: true,
      pause: (p) => paused && p.endsWith("/d_cut.bin"),
      onPause: (rows) => deferredB.push(...rows.map((r) => `${r.dir}/${r.name}`)),
    });
    for (const piece of genB) {
      if (!piece) continue;
      if (!piece.message.last && piece.message.entries.some((e) => e.path.endsWith("/c_half.bin"))) paused = true;
    }
    openSpy.mockRestore();
    expect(openCallsB.filter((p) => p.endsWith("/d_cut.bin"))).toEqual([]);
    expect(deferredB).toEqual([join(tmp.work, "d_cut.bin")]);

    // Case C: needsCut(path, target.length) yield between tree.link and tree.stat.
    rmSync(join(tmp.work, "c_half.bin"));
    rmSync(join(tmp.work, "d_cut.bin"));
    writeFileSync(join(tmp.work, "e_almost.bin"), Buffer.alloc(LIMITS.dataBytes - 4, 0x44));
    symlinkSync("long-target-name", join(tmp.work, "f_link"));
    await files.look(true);
    const afterC = lotNo;
    lotNo = files.seal();
    paused = false;
    const deferredC: string[] = [];
    const statCallsC: string[] = [];
    const emittedLinksC: string[] = [];
    let statSpy = spyOn(Tree.prototype, "stat").mockImplementation(function (this: Tree, p) {
      statCallsC.push(p);
      return origStat.call(this, p);
    });
    done.push(() => statSpy.mockRestore());
    const genC = outgoing(files, tree, { no: lotNo, after: afterC, seen: 0 }, {
      slice: true,
      pause: (p) => paused && p.endsWith("/f_link"),
      onPause: (rows) => deferredC.push(...rows.map((r) => `${r.dir}/${r.name}`)),
    });
    for (const piece of genC) {
      if (!piece) continue;
      for (const e of piece.message.entries) if (e.path.endsWith("/f_link")) emittedLinksC.push(e.path);
      if (!piece.message.last && piece.message.entries.some((e) => e.path.endsWith("/e_almost.bin"))) paused = true;
    }
    statSpy.mockRestore();
    expect(statCallsC.filter((p) => p.endsWith("/f_link"))).toEqual([]);
    expect(emittedLinksC).toEqual([]);
    expect(deferredC).toEqual([join(tmp.work, "f_link")]);

    // 2. End-to-end Place check: active command starts during a needsCut(path, row.size) piece yield -> zero opens on node_modules.
    const { a, isNm } = await fuseSetup();
    let cutCmdStarted = false;
    let cutCmdRunning = false;
    const gatedTools = new Map<number, boolean>();
    a.join((head, to) => {
      if (to === 0 && head.t === "gated") gatedTools.set(head.n as number, !!head.tools);
      if (
        to === 0 &&
        head.t === "lot" &&
        !head.last &&
        !cutCmdStarted &&
        Array.isArray(head.entries) &&
        (head.entries as Entry[]).some((e) => e.path === a.file("a_fill.bin"))
      ) {
        cutCmdStarted = true;
        cutCmdRunning = true;
        a.begin("cut_cmd", "sleep 0.25 && echo ok > source_cut");
      }
      return undefined;
    });
    await seedIgnored(a);
    await drainTools(a, "install");
    expect(a.op("install").home).toBe(true);

    // Stage a 3.5 MiB ignored file + symlink in LATER, then write a 5 MiB non-ignored file that sorts before it.
    a.begin(
      "make_cut",
      `set -e
dd if=/dev/zero bs=100000 count=35 of=${folder}/b_cut.bin 2>/dev/null
ln -s one ${folder}/b_cut_link`,
    );
    expect(await a.end("make_cut")).toEqual({ ...OK, left: "size" });
    writeFileSync(a.file("a_fill.bin"), Buffer.alloc(5_000_000, 0x45));

    const nmDuringCut: string[] = [];
    const e2eOpenSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, p) {
      if (cutCmdRunning && isNm(p)) nmDuringCut.push(`open:${p}`);
      return origOpen.call(this, p);
    });
    const e2eLinkSpy = spyOn(Tree.prototype, "link").mockImplementation(function (this: Tree, p) {
      if (cutCmdRunning && isNm(p)) nmDuringCut.push(`link:${p}`);
      return origLink.call(this, p);
    });
    done.push(() => {
      e2eOpenSpy.mockRestore();
      e2eLinkSpy.mockRestore();
    });

    const nCut = a.keeper.gate(false, true, "next");
    await waitFor(() => cutCmdStarted, 5_000, "needsCut piece 0 started cut_cmd");
    expect(await a.end("cut_cmd")).toEqual({ ...OK, left: "size" });
    cutCmdRunning = false;
    e2eOpenSpy.mockRestore();
    e2eLinkSpy.mockRestore();

    expect(nmDuringCut).toEqual([]);
    await waitFor(() => a.keeper.gated.has(nCut), 5_000, "paused cut gate answered");
    expect(gatedTools.get(nCut)).toBe(true);
    expect(a.has("source_cut")).toBe("ok\n");

    await drainTools(a, "make_cut");
    expect(a.op("make_cut").home).toBe(true);
    expect(a.record.files.get(a.file(`${folder}/b_cut.bin`))?.length).toBe(3_500_000);
    await alike(a);
  }, 30_000);

  async function pauseRefusalOnFuse() {
    const { a } = await fuseSetup();
    const stay = `${folder}/z/stay`;
    a.join();
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p ${folder}/z
echo source > source
echo v1 > ${folder}/a_big1.bin
echo v1 > ${folder}/a_big2.bin
echo v1 > ${last}
echo v1 > ${stay}`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();

    // Stage two 5 MiB files (forcing a 2-piece refusal lot), z/last (refused), and z/stay (2 MiB, stays LATER).
    a.begin("mod", `set -e
truncate -s 5M ${folder}/a_big1.bin
truncate -s 5M ${folder}/a_big2.bin
truncate -s 2M ${stay}
echo LOCAL_V1 > ${last}`);
    expect(await a.end("mod")).toEqual({ ...OK, left: "size" });

    // Pause piece 0 of the refusal lot before piece 1 reads a_big2.bin and z/last.
    const [ours, theirs] = link();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let caught = false;
    const rawTheirs = theirs.send.bind(theirs);
    theirs.send = (message) => {
      const len = new DataView(message.buffer, message.byteOffset).getUint32(0);
      const head = JSON.parse(new TextDecoder().decode(message.subarray(8, 8 + len))) as {
        t: string;
        piece?: number;
        last?: boolean;
        entries?: { path: string }[];
      };
      if (!caught && head.t === "lot" && head.piece === 0 && !head.last && Array.isArray(head.entries) && head.entries.some((e) => e.path === a.file(`${folder}/a_big1.bin`))) {
        caught = true;
        paused.resolve();
        return resume.promise.then(() => rawTheirs(message));
      }
      return rawTheirs(message);
    };
    a.place.join(theirs);
    a.keeper.join(a.copy.beside(ours, a.record));

    const beforeUs = a.record.us;
    a.edit({
      [a.file(`${folder}/a_big1.bin`)]: "S_1",
      [a.file(`${folder}/a_big2.bin`)]: "S_2",
      [a.file(last)]: "S_REFUSED",
    });
    await waitFor(() => a.record.us > beforeUs, 5_000, "refusal answer reached keeper");
    await paused.promise;

    const dbPath = join(a.options.state, "state.sqlite");
    const readState = () => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return {
          meta: db.query<{ own: number; got: number }, []>("SELECT own, got FROM meta").get()!,
          owed: db.query<{ path: string; lot: number }, []>("SELECT path, lot FROM owed ORDER BY path").all(),
        };
      } finally {
        db.close();
      }
    };
    const readEnd = (op: string) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return db.query<{ end: string | null }, [string]>("SELECT end FROM op WHERE op = ?").get(op)?.end;
      } finally {
        db.close();
      }
    };

    // End a no-op command to re-populate notices.ignored, then start a no-op command with a stop file outside work.
    a.begin("reignore", "true");
    await waitFor(() => !!readEnd("reignore"), 5_000, "reignore finished look");
    const stopCmd = join(a.dir, "stop-noop-cmd");
    a.begin("cmd", `while [ ! -f ${JSON.stringify(stopCmd)} ]; do sleep 0.02; done`);
    await waitFor(() => a.ran().includes("cmd"), 5_000, "cmd running");

    // Resume piece 0 so piece 1 hits shouldPause and defers a_big2.bin and z/last with owed.lot = 0.
    resume.resolve();
    const expectedOwed = [
      { path: a.file(`${folder}/a_big2.bin`), lot: 0 },
      { path: a.file(last), lot: 0 },
    ];
    await waitFor(
      () => {
        const s = readState();
        return s.meta.got === s.meta.own && s.owed.length === 2 && s.owed.every((r) => r.lot === 0);
      },
      5_000,
      "piece 1 paused and deferred refused paths with owed.lot = 0",
    );
    expect(readState().owed).toEqual(expectedOwed);
    expect(a.has(last)).toBe("S_REFUSED");
    return { a, stay, stopCmd, readState, expectedOwed };
  }

  test("refused files paused mid-copy on FUSE still seal and deliver when the blocking command ends without writes", async () => {
    const { a, stay, stopCmd, readState } = await pauseRefusalOnFuse();
    writeFileSync(stopCmd, "1");
    expect(await a.end("cmd")).toEqual({ ...OK, left: "size" });
    const nLater = a.keeper.gate(false, true, "later");
    await waitFor(() => a.keeper.gated.has(nLater), 5_000, "later gate after no-op cmd");
    expect(a.has(last)).toBe("LOCAL_V1\n");
    expect(a.record.files.get(a.file(`${folder}/a_big2.bin`))?.length).toBe(5 << 20);
    await waitFor(() => readState().owed.length === 0, 5_000, "owed cleared after no-op cmd end");
    expect(a.has(stay)).toBe("v1\n");
    await alike(a);
  }, 30_000);

  test("refused files skipped by #waitsOwed on FUSE seal and deliver on warm reconnect without new writes or gate", async () => {
    const { a, stay, stopCmd, readState, expectedOwed } = await pauseRefusalOnFuse();
    // Trigger a fresh lot for an unrelated source file while cmd still holds node_modules resting so seal() hits #waitsOwed.
    const beforeOwn = readState().meta.own;
    a.begin("other", "echo changed > source");
    expect(await a.end("other")).toEqual({ ...OK, left: "size" });
    await waitFor(
      () => {
        const s = readState();
        return s.meta.own > beforeOwn && s.meta.got === s.meta.own;
      },
      5_000,
      "unrelated lot sealed and acknowledged while owed stayed resting",
    );
    expect(a.has("source")).toBe("changed\n");
    expect(readState().owed).toEqual(expectedOwed);
    expect(a.has(last)).toBe("S_REFUSED");

    // Close Place (stopping cmd cleanly with no worktree writes) and reconnect warm with meta.own === meta.got === record.own.
    writeFileSync(stopCmd, "1");
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    await waitFor(() => a.has(last) === "LOCAL_V1\n", 5_000, "owed file delivered on warm reconnect without new writes or gate");
    expect(a.record.files.get(a.file(`${folder}/a_big2.bin`))?.length).toBe(5 << 20);
    await waitFor(() => readState().owed.length === 0, 5_000, "owed cleared after warm reconnect");
    expect(a.has(stay)).toBe("v1\n");
    await alike(a);
  }, 30_000);

  test("refused file disappearing before outgoing opens it does not spin lots and clears on the next gate", async () => {
    const a = await setup();
    let lots = 0;
    let cut = false;
    a.join((head, to) => {
      if (to === 0 && head.t === "lot" && cut && ++lots >= 8) return "drop";
    });
    a.begin("seed", "echo old > f");
    expect(await a.end("seed")).toEqual(OK);
    await a.gate();
    a.write("f", "LOCAL");
    const seal = Files.prototype.seal;
    using _seal = spyOn(Files.prototype, "seal").mockImplementation(function (this: Files) {
      const no = seal.call(this);
      if (!cut && this.state.owed().includes(a.file("f"))) {
        cut = true;
        rmSync(a.file("f"));
      }
      return no;
    });
    a.edit({ [a.file("f")]: "REFUSED" });
    await waitFor(() => cut && lots > 0, 5_000, "refusal lot attempted after vanish");
    await Bun.sleep(200);
    expect(lots).toBe(1);
    await a.gate();
    expect(a.has("f")).toBeUndefined();
    const db = new Database(join(a.options.state, "state.sqlite"), { readonly: true });
    try {
      expect(db.query("SELECT path FROM owed").all()).toEqual([]);
    } finally {
      db.close();
    }
    await alike(a);
  }, 20_000);
});
