import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Place } from "../src/managed/hands/place.ts";
import { FULL_OUTPUT } from "../src/managed/hands/run.ts";
import { State } from "../src/managed/hands/state.ts";
import { type Fault, type Faults, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { OK, useCgroup, done, setup } from "./managed_hands_kit.ts";

const once = (t: string, fault: Fault): Faults => {
  let hit = false;
  return (head) => (!hit && head.t === t && (hit = true) ? fault : undefined);
};

describe.skipIf(!useCgroup())("a place where commands run", () => {
  test("a full disk during the last scan reports the failure and leaves unsaved work for the next scan", async () => {
    const at = await setup();
    at.join();
    const scan = spyOn(Files.prototype, "weigh").mockImplementation(() => {
      throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    });
    try {
      at.begin("1", "echo mine > edit");
      expect(await at.end("1", 2500)).toEqual({ result: { how: "exit", code: 0 }, left: "size" });
      expect(at.record.output("1")[1]).toContain("disk is full");
      expect(at.read("edit")).toBe("mine\n");
    } finally {
      scan.mockRestore();
    }
    await at.gate();
    expect(at.has("edit")).toBe("mine\n");
  });

  test("with no user blocks left, commands still run and keep 256 KiB of output without SIGTERM", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("big.bin")]: "payload" });
    await at.gate();
    const orig = fs.statfsSync;
    const stat = spyOn(fs, "statfsSync").mockImplementation(((path: fs.PathLike, opts?: fs.StatFsOptions) => ({ ...(orig(path, opts) as fs.StatsFs), bavail: 0 })) as typeof fs.statfsSync);
    try {
      at.begin("ls", `ls -la "${at.work}"`);
      expect(await at.end("ls")).toEqual(OK);
      expect(at.record.output("ls")[0]).toContain("big.bin");
      expect(at.record.output("ls")[1]).toBe("");

      at.begin("noisy", "head -c 350000 /dev/zero; echo survived > /dev/null");
      expect(await at.end("noisy")).toEqual(OK);
      expect(at.op("noisy").out[0].length).toBe(FULL_OUTPUT);
      expect(at.record.output("noisy")[1]).toContain("disk is full");
      expect(at.record.output("noisy")[1]).toContain("output was cut");

      at.begin("clean", `echo cleaning && sleep 0.2 && rm "${at.file("big.bin")}"`);
      expect(await at.end("clean")).toMatchObject({ result: { how: "exit", code: 0 } });
      expect(at.record.output("clean")).toEqual(["cleaning\n", ""]);
      expect(existsSync(at.file("big.bin"))).toBe(false);
    } finally {
      stat.mockRestore();
    }
    await at.gate();
    expect(at.has("big.bin")).toBeUndefined();
  });

  test("State.ended throwing SQLITE_FULL does not end the process, delivers the end once when room returns, and saved deletes files first", async () => {
    const at = await setup();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    let ends = 0;
    const readyOpen: string[][] = [];
    const origEnded = State.prototype.ended;
    const origSaved = State.prototype.saved;
    let blockEnd = true;
    let filesAtSaved: string[] | undefined;
    const endedSpy = spyOn(State.prototype, "ended").mockImplementation(function (this: State, end) {
      if (blockEnd) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      return origEnded.call(this, end);
    });
    const savedSpy = spyOn(State.prototype, "saved").mockImplementation(function (this: State, name) {
      filesAtSaved = fs.readdirSync(join(at.options.state, "output")).filter((f) => f.startsWith(`${name}.`));
      return origSaved.call(this, name);
    });
    try {
      at.join((head) => {
        if (head.t === "end") ends++;
        if (head.t === "ready") readyOpen.push(head.open as string[]);
        return undefined;
      });
      at.begin("1", "echo hello");
      await waitFor(() => at.record.output("1")[0] === "hello\n", 5_000);
      await Bun.sleep(250);
      expect(at.op("1").end).toBeUndefined();
      expect(ends).toBe(0);
      expect(rejections).toEqual([]);

      blockEnd = false;
      expect(await at.end("1", 5_000)).toEqual(OK);
      await at.gate();
      expect(ends).toBe(1);
      expect(at.record.output("1")).toEqual(["hello\n", ""]);
      expect(filesAtSaved).toEqual([]);

      // Reconnect after saved is quiet: ready.open is empty and no duplicate end arrives.
      readyOpen.length = 0;
      at.join((head) => {
        if (head.t === "end") ends++;
        if (head.t === "ready") readyOpen.push(head.open as string[]);
        return undefined;
      });
      await at.gate();
      expect(readyOpen).toEqual([[]]);
      expect(ends).toBe(1);
      expect(rejections).toEqual([]);
    } finally {
      endedSpy.mockRestore();
      savedSpy.mockRestore();
      process.off("unhandledRejection", onRejection);
    }
  });

  test("Files.steps closes its generator when stopped early for disk room, leaking no file descriptors", async () => {
    const at = await setup();
    await at.place.close();
    const openFds = (needle: string) =>
      fs.readdirSync("/proc/self/fd").flatMap((fd) => {
        try {
          const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
          return target.includes(needle) ? [target] : [];
        } catch {
          return [];
        }
      });
    const state = join(at.dir, "state-fdleak");
    const big = at.file("big.bin");
    writeFileSync(big, Buffer.alloc(128 << 20));
    const orig = fs.statfsSync;
    let flip = Infinity;
    let n = 0;
    const spy = spyOn(fs, "statfsSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatFsOptions) => {
      const st = orig(p, opts) as fs.StatsFs;
      return String(p).startsWith(state) && ++n >= flip ? { ...st, bavail: 0 } : st;
    }) as typeof fs.statfsSync);
    try {
      const place = await Place.open({ ...at.options, state, base: 1, rested: join(at.dir, "rested") });
      done.push(() => place.close());
      at.record.us = 1;
      const [a, b] = link();
      place.join(a);
      at.keeper.join(b);
      await at.gate();
      n = 0;
      flip = 3;
      a.close();
      await waitFor(() => n >= flip, 5_000, "statfs check during rest");
      await Bun.sleep(100);
      expect(openFds("big.bin")).toEqual([]);
      await place.close();
      expect(openFds("big.bin")).toEqual([]);
      rmSync(big);
      expect(openFds("big.bin")).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test("runs a command and brings back what it wrote, before its end", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a/in")]: "in" });
    at.begin("1.1", "cat a/in; echo err >&2; mkdir b; echo made > b/out; rm a/in; exit 3");
    expect(await at.end("1.1")).toMatchObject({ result: { how: "exit", code: 3 } });
    expect(at.record.output("1.1")).toEqual(["in", "err\n"]);
    expect([at.has("b/out"), at.has("a/in")]).toEqual(["made\n", undefined]);
    expect(at.ran()).toEqual(["1.1"]);
    expect(at.record.owner()).toBe("box");
  });

  for (const fault of ["drop", "repeat", "late", "cut"] as const) {
    test(`runs once and loses nothing with any one message ${{ drop: "lost", repeat: "repeated", late: "late", cut: "cut off" }[fault]}`, async () => {
      // Each message in turn, until there is none so late.
      for (let hit = 1, reached = true; reached; hit++) {
        const at = await setup();
        const edited = { [at.file("in")]: "one" };
        reached = false;
        at.join((_, __, n) => (n === hit && (reached = true) ? fault : undefined));
        at.keeper.edit(edited);
        at.begin("1.1", "cat in -; echo made > out; rm in", { input: true });
        at.keeper.input("1.1", " two");
        at.keeper.input("1.1", " three", true);
        await waitFor(() => !!at.op("1.1").end || at.ran().length > 0 || reached, 5_000);
        await Bun.sleep(30);
        at.join();
        expect({ hit, end: await at.end("1.1") }).toMatchObject({ hit, end: OK });
        expect([hit, at.record.output("1.1")[0], at.has("out"), at.has("in"), at.ran()]).toEqual([hit, "one two three", "made\n", undefined, ["1.1"]]);
        expect(hit).toBeLessThan(40);
      }
    }, 60_000);
  }

  test("goes on through a link cut again and again while a command runs", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "for i in 1 2 3 4 5 6 7 8 9 10; do echo $i; echo $i > f$i; echo $i > last; sleep 0.1; done; rm f1");
    for (let i = 0; i < 12; i++) {
      await Bun.sleep(80);
      at.join(i % 2 ? once("lot", "cut") : once("output", "cut"));
    }
    at.join();
    expect(await at.end("1.1")).toMatchObject(OK);
    expect(at.record.output("1.1")[0]).toBe("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
    expect([at.has("f1"), at.has("f2"), at.has("f10"), at.has("last")]).toEqual([undefined, "2\n", "10\n", "10\n"]);
    expect(at.ran()).toEqual(["1.1"]);
  });

  test("ends what ran as unknown after a crash, with its output and files, and never runs it again", async () => {
    const at = await setup();
    await at.place.close();
    let helper = await at.helper();
    at.join();
    at.begin("1.0", "echo whole; echo kept > kept");
    await at.end("1.0");
    at.begin("1.1", "echo some; echo half > half; (sleep 1; echo late > late) & rm kept; sleep 60");
    await waitFor(() => at.record.output("1.1")[0] !== "" && !existsSync(at.file("kept")), 5_000);
    helper.kill("SIGKILL");
    await helper.exited;
    helper = await at.helper();
    at.join();
    expect(await at.end("1.1")).toEqual({ result: { how: "unknown" } });
    expect(at.record.output("1.1")[0]).toBe("some\n");
    expect([at.has("half"), at.has("kept"), existsSync(at.file("late"))]).toEqual(["half\n", undefined, false]);
    at.begin("1.2", "echo again");
    expect(await at.end("1.2")).toMatchObject(OK);
    expect(at.ran()).toEqual(["1.0", "1.1", "1.2"]);
  }, 20_000);

  test("keeps an end and its output that nobody heard, over a restart", async () => {
    const at = await setup();
    let ended = false;
    at.join((head, to) => {
      if (to !== 0 || !["output", "end", "lot"].includes(head.t)) return;
      if (head.t === "end") ended = true;
      return "drop";
    });
    at.begin("1.1", "echo all of it; echo done > done");
    await waitFor(() => ended && existsSync(at.file("done")), 5_000, "the dropped end");
    await at.place.close();
    await at.open();
    at.join();
    expect(await at.end("1.1")).toMatchObject(OK);
    expect([at.record.output("1.1")[0], at.has("done"), at.ran()]).toEqual(["all of it\n", "done\n", ["1.1"]]);
  });

  test("is no other disk, and one that lost what it held isn't used again", async () => {
    const at = await setup();
    await at.place.close();
    expect(Place.open({ ...at.options, disk: "d2" })).rejects.toThrow("this disk is d1");
    // Its machine went down while it was in use.
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(at.options.state, "state.sqlite"));
    db.run("UPDATE meta SET kernel = 'another'");
    await at.open();
    await at.place.close();
    db.run("UPDATE meta SET kernel = 'another', closed = 0");
    db.close();
    expect(Place.open(at.options)).rejects.toThrow("went down");
  });

  test("a computer gone midway leaves its command unknown, and the next one starts from the record", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("src")]: "src" });
    at.begin("1.1", "echo a > a; sleep 1; echo b > b; sleep 60");
    await waitFor(() => at.has("a") === "a\n", 5_000);
    const next = await setup({ files: [{ path: at.work, dir: at.work }] }, "d2");
    await at.place.close();
    rmSync(at.work, { recursive: true });
    mkdirSync(at.work);
    const place = await Place.open({ ...next.options, disk: "d2", state: `${next.options.state}2` });
    done.push(() => place.close());
    at.keeper.lost("d2");
    at.place = place;
    at.join();
    expect(at.op("1.1").end).toMatchObject({ result: { how: "unknown" } });
    at.begin("1.2", "cat src a");
    expect(await at.end("1.2")).toMatchObject(OK);
    expect(at.record.output("1.2")[0]).toBe("srca\n");
    expect(at.ran()).toEqual(["1.1", "1.2"]);
  });

  test("brings 3,000 changed files back, and takes them", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit(Object.fromEntries(Array.from({ length: 3_000 }, (_, i) => [at.file(`in/${i % 50}/${i}`), `${i}`])));
    at.begin("1.1", 'mkdir out; cp -r in/* out; rm -r in; for i in $(seq 0 49); do echo $i > "out/$i/more"; done');
    await at.end("1.1", 30_000);
    const files = [...at.record.files.keys()];
    expect([files.length, files.filter((f) => f.startsWith(at.file("in"))).length]).toEqual([3_050, 0]);
    expect([at.has("out/49/2999"), at.has("out/49/more")]).toEqual(["2999", "49\n"]);
  }, 40_000);

  test("passes 50 MB of output on without holding it", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "head -c 52428800 /dev/zero; echo end >&2");
    expect(await at.end("1.1", 30_000)).toEqual({ result: { how: "exit", code: 0 } });
    expect(at.op("1.1").out.map((b) => b.length)).toEqual([52_428_800, 4]);
  }, 40_000);

  test("passes on so much, and keeps the whole where commands can read it", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "echo first >&2; head -c 70000000 /dev/zero; echo last >&2");
    const end = await at.end("1.1", 30_000);
    const [out, err] = at.op("1.1").out;
    expect(out.length + err.length).toBe(64 << 20);
    expect(end.over).toEqual([
      { fd: 1, path: join(at.options.output.path, "1.1.1"), size: 70_000_000 },
      { fd: 2, path: join(at.options.output.path, "1.1.2"), size: 11 },
    ]);
    at.begin("1.2", `stat -c %s ${end.over![0]!.path}; cat ${end.over![1]!.path}`);
    await at.end("1.2");
    expect(at.record.output("1.2")[0]).toBe("70000000\nfirst\nlast\n");
  }, 40_000);

  test("ends a command that writes or takes too much, or too long, with all that it started", async () => {
    const at = await setup();
    await at.place.close();
    await at.open({ outputBytes: 1 << 20, memory: 64 << 20 });
    at.join();
    at.begin("1.1", "yes");
    expect(await at.end("1.1")).toMatchObject({ limit: "output" });
    at.begin("1.2", "trap '' TERM; (trap '' TERM; setsid sleep 60 & echo $! > pid); echo on; sleep 60", { timeoutMs: 300 });
    expect(await at.end("1.2")).toMatchObject({ limit: "time" });
    await waitFor(() => !existsSync(`/proc/${at.read("pid").trim()}`), 5_000);
    at.begin("1.3", "head -c 200000000 /dev/zero | tail -c 200000000 > /dev/null; echo not reached");
    expect(await at.end("1.3")).toMatchObject({ limit: "memory", result: { how: "signal", signal: "SIGKILL" } });
    at.begin("1.4", "echo fine");
    expect(await at.end("1.4")).toEqual({ result: { how: "exit", code: 0 } });
  }, 20_000);

  test("says that something still runs, brings back what it does, and says when it is gone", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "(while [ ! -e stop ]; do sleep 0.05; done; echo late > late; echo nobody reads this) & echo started");
    expect(await at.end("1.1")).toEqual({ result: { how: "exit", code: 0 }, left: "running" });
    expect([at.record.output("1.1")[0], at.record.owner()]).toEqual(["started\n", "computer"]);
    at.join();
    await Bun.sleep(150);
    expect(at.op("1.1").home).toBe(false);
    at.begin("1.2", "touch stop");
    await at.end("1.2");
    await waitFor(() => at.op("1.1").home, 5_000);
    expect([at.has("late"), at.record.owner()]).toEqual(["late\n", "box"]);
  });

  test("counts a container that a command started, which no cgroup of the command's has, as left running until it is gone", async () => {
    const name = `box-${process.pid}`;
    const at = await setup({ containers: [name] });
    at.join();
    // As Docker does it: a process that isn't the command's, made because it asked.
    symlinkSync("/bin/sh", join(at.dir, name));
    const container = () => {
      const child = Bun.spawn([join(at.dir, name), "-c", "read _; exit"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      done.push(() => child.kill("SIGKILL"));
      return child;
    };
    const before = container();
    await Bun.sleep(30);
    at.begin("1.1", "echo nothing of mine runs");
    expect(await at.end("1.1")).toEqual(OK);

    at.begin("1.2", "touch up; until [ -e is-up ]; do sleep 0.02; done; echo up");
    await waitFor(() => existsSync(at.file("up")), 5_000);
    const app = container();
    await Bun.sleep(30);
    at.write("is-up", "");
    expect(await at.end("1.2")).toEqual({ ...OK, left: "running" });
    at.begin("1.3", "echo the next command is there with it");
    expect(await at.end("1.3")).toEqual(OK);
    // The computer has the files, so every command goes there, a lone `sleep 20` too (./managed_placement.test.ts).
    expect([at.op("1.2").home, at.record.owner()]).toEqual([false, "computer"]);

    app.kill("SIGKILL");
    await waitFor(() => at.op("1.2").home, 5_000);
    expect([at.record.owner(), before.exitCode]).toEqual(["box", null]);
  });

  test("stops a command, and all that it started", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "trap 'echo got it; exit 7' INT; echo ready; while :; do sleep 0.05; done");
    await waitFor(() => at.record.output("1.1")[0] !== "", 5_000);
    at.keeper.signal("1.1", "SIGINT");
    expect(await at.end("1.1")).toMatchObject({ result: { how: "exit", code: 7 } });
    expect(at.record.output("1.1")[0]).toBe("ready\ngot it\n");
    at.begin("1.2", "setsid sleep 60 & echo $! > pid; echo ready; sleep 60");
    await waitFor(() => at.record.output("1.2")[0] !== "", 5_000);
    at.keeper.signal("1.2", "SIGKILL");
    expect(await at.end("1.2")).toEqual({ result: { how: "signal", signal: "SIGKILL" } });
    await waitFor(() => !existsSync(`/proc/${at.read("pid").trim()}`), 5_000);
  });

  test("gives a command a terminal, with its size, input and Ctrl-C", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "stty size; read a; echo got $a; read b; stty size; cat; echo on", { tty: { cols: 80, rows: 24 }, input: true });
    await waitFor(() => at.record.output("1.1")[0].includes("24 80"), 5_000);
    at.keeper.input("1.1", "one\n");
    await waitFor(() => at.record.output("1.1")[0].includes("got one"), 5_000);
    at.keeper.signal("1.1", "132x50");
    at.keeper.input("1.1", "two\n");
    await waitFor(() => at.record.output("1.1")[0].includes("50 132"), 5_000);
    at.keeper.input("1.1", "", true);
    expect(await at.end("1.1")).toMatchObject(OK);
    expect(at.record.output("1.1")[0].replaceAll("\r", "")).toBe("24 80\none\ngot one\ntwo\n50 132\non\n");
    // A shell that is just starting a program can miss a Ctrl-C, so not before that program answers.
    at.begin("1.2", "cat", { tty: { cols: 80, rows: 24 }, input: true });
    at.keeper.input("1.2", "one\n");
    await waitFor(() => at.record.output("1.2")[0].replaceAll("\r", "") === "one\none\n", 5_000);
    at.keeper.input("1.2", "\x03");
    expect(await at.end("1.2")).toMatchObject({ result: { how: "signal", signal: "SIGINT" } });
  }, 30_000);

  // Ctrl-C does so once, right after its signal: the command may have ended by then.
  test("sees a command end whose terminal is emptied in that moment", async () => {
    const at = await setup();
    at.join();
    writeFileSync(
      join(at.dir, "empty.ts"),
      `import { dlopen } from "bun:ffi";
      const { symbols } = dlopen("libc.so.6", { tcflush: { args: ["int", "int"], returns: "int" } });
      const TCOFLUSH = 1;
      symbols.tcflush(1, TCOFLUSH);
      await Bun.write("emptying", "");
      for (const end = performance.now() + 700; performance.now() < end; ) symbols.tcflush(1, TCOFLUSH);`,
    );
    at.begin("1.1", `trap "" HUP; ${process.execPath} ${at.dir}/empty.ts & until [ -e emptying ]; do sleep 0.01; done`, { tty: { cols: 80, rows: 24 } });
    expect(await at.end("1.1")).toMatchObject(OK);
  }, 30_000);

  test("takes more input than a command reads", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "sleep 0.3; md5sum", { input: true });
    const some = "0123456789abcdef".repeat(65_536);
    for (let i = 0; i < 8; i++) at.keeper.input("1.1", some, i === 7);
    await at.end("1.1");
    expect(at.record.output("1.1")[0]).toBe(`${new Bun.CryptoHasher("md5").update(some.repeat(8)).digest("hex")}  -\n`);
    at.begin("1.2", "head -c 4", { input: true });
    for (let i = 0; i < 8; i++) at.keeper.input("1.2", some, i === 7);
    expect(await at.end("1.2")).toMatchObject(OK);
    expect(at.record.output("1.2")[0]).toBe("0123");
  });

  test("says when there is room for more input, though nothing else comes", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "sleep 0.5; wc -c", { input: true });
    const some = "x".repeat(1 << 20);
    for (let i = 0; i < 4; i++) {
      at.keeper.input("1.1", some, i === 3);
      await Bun.sleep(20);
    }
    expect(await at.end("1.1")).toMatchObject(OK);
    expect(at.record.output("1.1")[0].trim()).toBe(String(4 << 20));
  });
});
