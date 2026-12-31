import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { closeQuietly, folderBeneath, O_CLOEXEC } from "../src/managed/hands/libc.ts";
import { Place } from "../src/managed/hands/place.ts";
import { FULL_OUTPUT, Run } from "../src/managed/hands/run.ts";
import { State } from "../src/managed/hands/state.ts";
import { keeperward, placeward } from "../src/shared/managed/operation.ts";
import { BadMessage, encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { FakeKeeper, type Fault, type Faults, link } from "./fake-managed.ts";
import { tempHome, waitFor } from "./helpers.ts";
import { OK, useCgroup, done, setup } from "./managed_hands_kit.ts";

const once = (t: string, fault: Fault): Faults => {
  let hit = false;
  return (head) => (!hit && head.t === t && (hit = true) ? fault : undefined);
};

describe.skipIf(!useCgroup())("a place where commands run", () => {
  test("a restored mount still has the incoming folder after removal: reconnect and restart discard only unfinished files", async () => {
    const at = await setup();
    at.join();
    await at.gate();
    const dir = join(at.options.state, "in");
    // On the old mount removal succeeds but mkdir at the same path gets EEXIST.
    const remove = fs.rmSync;
    const mount = spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (path !== dir) remove(path, options);
    });
    try {
      writeFileSync(join(dir, "0"), "unfinished");
      at.join();
      at.keeper.edit({ [at.file("a")]: "whole" });
      await waitFor(() => existsSync(at.file("a")), 2_000, "a file after reconnect");
      expect(at.read("a")).toBe("whole");
      await at.place.close();
      writeFileSync(join(dir, "0"), "unfinished again");
      await at.open();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      mount.mockRestore();
    }
  });

  test("a failed greeting logs the error and leaves a rested disk safe for another boot", async () => {
    const at = await setup();
    await at.place.close();
    await at.open();
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(at.options.state, "state.sqlite"), { readonly: true });
    const read = spyOn(State.prototype, "left").mockImplementation(() => {
      throw Object.assign(new Error("private path"), { code: "EIO" });
    });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const [keeper, place] = link();
      let closed = false;
      keeper.listen({ bytes: () => {}, closed: () => { closed = true; } });
      at.place.join(place);
      keeper.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: at.record.disk, us: 0, own: 0 }));
      await waitFor(() => closed, 2_000, "the failed greeting");
      expect(db.query("SELECT closed FROM meta").get()).toEqual({ closed: 1 });
      expect(log.mock.calls.flat().join(" ")).toContain("EIO");
      expect(log.mock.calls.flat().join(" ")).not.toContain("private path");
    } finally {
      log.mockRestore();
      read.mockRestore();
      db.close();
    }
  });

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

  test("small edits are saved when user space is below 2 MiB", async () => {
    const at = await setup();
    at.join();
    const orig = fs.statfsSync;
    const stat = spyOn(fs, "statfsSync").mockImplementation(((path: fs.PathLike, opts?: fs.StatFsOptions) => ({ ...(orig(path, opts) as fs.StatsFs), bavail: 256, bsize: 4096 })) as typeof fs.statfsSync);
    try {
      at.begin("1", "echo mine > edit");
      expect(await at.end("1")).toEqual(OK);
      at.write("direct", "by-program\n");
      const g = at.keeper.gate(false, true);
      await waitFor(() => at.keeper.gated.has(g), 5_000, "gate under 2 MiB");
      expect(at.keeper.gatedIncomplete.get(g)).toBe(false);
      expect(at.has("edit")).toBe("mine\n");
      expect(at.has("direct")).toBe("by-program\n");
    } finally {
      stat.mockRestore();
    }
  });

  test("a completely full disk reports incomplete on checked gate, closes unchecked gate without ack, never loses edits, and saves once space is free", async () => {
    const at = await setup();
    const restedPath = join(at.dir, "rested");
    await at.place.close();
    await at.open({ rested: restedPath });
    at.join();
    await at.gate();

    const orig = fs.statfsSync;
    const stat = spyOn(fs, "statfsSync").mockImplementation(((path: fs.PathLike, opts?: fs.StatFsOptions) => ({ ...(orig(path, opts) as fs.StatsFs), bavail: 0 })) as typeof fs.statfsSync);
    try {
      at.write("unsaved", "keep-me\n");
      // New cloud: gate with check: true gets incomplete: true and keeps link open, without enabling sleep cutoff.
      let closed = false;
      const [a1, b1] = link();
      at.place.join(b1);
      const msgs1: Record<string, unknown>[] = [];
      const reader1 = new Reader(keeperward);
      a1.listen({
        bytes: (c) => {
          for (const f of reader1.push(c)) msgs1.push(f.message as unknown as Record<string, unknown>);
        },
        closed: () => {
          closed = true;
        },
      });
      a1.send(encode({ t: "hello", protocol: PROTOCOL, holder: 10, disk: "d1", us: at.record.us, own: at.record.own }));
      await waitFor(() => msgs1.some((m) => m.t === "ready"), 5_000, "ready on full disk");
      a1.send(encode({ t: "gate", n: 1, sleep: true, check: true }));
      await waitFor(() => msgs1.some((m) => m.t === "gated" && m.n === 1), 5_000, "incomplete gated");
      expect(msgs1.find((m) => m.t === "gated")).toMatchObject({ t: "gated", n: 1, incomplete: true });
      expect(closed).toBe(false);
      expect(at.read("unsaved")).toBe("keep-me\n");
      a1.close();
      await Bun.sleep(60);
      expect(existsSync(restedPath)).toBe(false);

      // Older cloud: gate without check closes link without acknowledging so the cloud keeps the disk.
      let oldClosed = false;
      const [a2, b2] = link();
      at.place.join(b2);
      const msgs2: Record<string, unknown>[] = [];
      const reader2 = new Reader(keeperward);
      a2.listen({
        bytes: (c) => {
          for (const f of reader2.push(c)) msgs2.push(f.message as unknown as Record<string, unknown>);
        },
        closed: () => {
          oldClosed = true;
        },
      });
      a2.send(encode({ t: "hello", protocol: PROTOCOL, holder: 11, disk: "d1", us: at.record.us, own: at.record.own }));
      await waitFor(() => msgs2.some((m) => m.t === "ready"), 5_000, "ready for older cloud");
      a2.send(encode({ t: "gate", n: 2, sleep: true }));
      await waitFor(() => oldClosed, 5_000, "unchecked gate closes link");
      expect(msgs2.some((m) => m.t === "gated")).toBe(false);
      expect(at.read("unsaved")).toBe("keep-me\n");
    } finally {
      stat.mockRestore();
    }

    // SQLITE_FULL during gate also reports incomplete on checked gate and closes unchecked gate.
    const weighSpy = spyOn(Files.prototype, "weigh").mockImplementation(() => {
      throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    });
    try {
      const [a3, b3] = link();
      at.place.join(b3);
      const msgs3: Record<string, unknown>[] = [];
      const reader3 = new Reader(keeperward);
      let closed3 = false;
      a3.listen({
        bytes: (c) => {
          for (const f of reader3.push(c)) msgs3.push(f.message as unknown as Record<string, unknown>);
        },
        closed: () => {
          closed3 = true;
        },
      });
      a3.send(encode({ t: "hello", protocol: PROTOCOL, holder: 12, disk: "d1", us: at.record.us, own: at.record.own }));
      await waitFor(() => msgs3.some((m) => m.t === "ready"), 5_000, "ready for sqlite_full gate");
      a3.send(encode({ t: "gate", n: 3, check: true }));
      await waitFor(() => msgs3.some((m) => m.t === "gated" && m.n === 3), 5_000, "sqlite_full checked gate");
      expect(msgs3.find((m) => m.t === "gated")).toMatchObject({ t: "gated", n: 3, incomplete: true });
      expect(closed3).toBe(false);
      a3.send(encode({ t: "gate", n: 4 }));
      await waitFor(() => closed3, 5_000, "sqlite_full unchecked gate closes");
      expect(msgs3.some((m) => m.t === "gated" && m.n === 4)).toBe(false);
    } finally {
      weighSpy.mockRestore();
    }

    // Once space is free, saving works again and delivers the previously unsaved edit.
    at.record.holder = 20;
    at.keeper = new FakeKeeper(at.record);
    let ready = false;
    at.join((head) => {
      if (head.t === "ready") ready = true;
      return undefined;
    });
    await waitFor(() => ready, 5_000, "ready after space returns");
    const g = at.keeper.gate(false, true);
    await waitFor(() => at.keeper.gated.has(g), 5_000, "saving after space returns");
    expect(at.keeper.gatedIncomplete.get(g)).toBe(false);
    expect(at.has("unsaved")).toBe("keep-me\n");
  });

  test("weigh holding back a large file still reports gated.incomplete: false", async () => {
    const at = await setup({ returnBytes: 32 });
    at.join();
    at.begin("big", "head -c 128 /dev/zero > big.bin");
    expect(await at.end("big")).toEqual({ result: { how: "exit", code: 0 }, left: "size" });
    const g = at.keeper.gate(false, true);
    await waitFor(() => at.keeper.gated.has(g), 5_000, "gate with intentional returnBytes hold");
    expect(at.keeper.gatedIncomplete.get(g)).toBe(false);
  });

  test("a restore that runs out of space refuses with room, cleans up staged files, and poisons only initial restores", async () => {
    // 1. Initial restore (Lot.initial: true) failing in in.add (ENOSPC) refuses room, cleans aside, and poisons disk.
    const at1 = await setup();
    const [a1, b1] = link();
    at1.place.join(b1);
    const msgs1: Record<string, unknown>[] = [];
    let closed1 = false;
    const reader1 = new Reader(keeperward);
    a1.listen({
      bytes: (c) => {
        for (const f of reader1.push(c)) msgs1.push(f.message as unknown as Record<string, unknown>);
      },
      closed: () => {
        closed1 = true;
      },
    });
    a1.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
    await waitFor(() => msgs1.some((m) => m.t === "ready"), 5_000, "ready 1");
    const origAppend = fs.appendFileSync;
    let failAdd = true;
    const appendSpy = spyOn(fs, "appendFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
      if (failAdd && String(p).startsWith("/proc/self/fd/")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return origAppend(p, data, opts);
    }) as typeof fs.appendFileSync);
    try {
      a1.send(
        encode(
          {
            t: "lot",
            no: 1,
            after: 0,
            seen: 0,
            piece: 0,
            last: false,
            initial: true,
            entries: [{ path: at1.file("a"), kind: "file", mode: 0o644, mtime: 1, size: 5 }],
          },
          Buffer.from("hello"),
        ),
      );
      // Pipelined follow-up piece should be ignored once poisoned.
      a1.send(
        encode(
          {
            t: "lot",
            no: 1,
            after: 0,
            seen: 0,
            piece: 1,
            last: true,
            entries: [{ path: at1.file("b"), kind: "file", mode: 0o644, mtime: 1, size: 5 }],
          },
          Buffer.from("world"),
        ),
      );
      await waitFor(() => msgs1.some((m) => m.t === "refused" && m.why === "room"), 5_000, "refused room on initial add");
      expect(closed1).toBe(false);
      expect(readdirSync(join(at1.options.state, "in"))).toEqual([]);
    } finally {
      failAdd = false;
      appendSpy.mockRestore();
    }
    // Reconnecting hello on poisoned disk gets refused room and closes.
    const [r1, r2] = link();
    at1.place.join(r2);
    const reconn1: unknown[] = [];
    const readerR1 = new Reader(keeperward);
    r1.listen({
      bytes: (c) => {
        for (const f of readerR1.push(c)) reconn1.push(f.message);
      },
      closed: () => reconn1.push("closed"),
    });
    r1.send(encode({ t: "hello", protocol: PROTOCOL, holder: 2, disk: "d1", us: 0, own: 0 }));
    await waitFor(() => reconn1.includes("closed"), 5_000, "poisoned hello closed");
    expect(reconn1).toEqual([{ t: "refused", why: "room" }, "closed"]);

    // 2. Initial restore failing partway in in.apply (ENOSPC/SQLITE_FULL) cleans aside, poisons disk, and never scans half-restored files.
    const at2 = await setup();
    const [a2, b2] = link();
    at2.place.join(b2);
    const msgs2: Record<string, unknown>[] = [];
    const reader2 = new Reader(keeperward);
    a2.listen({
      bytes: (c) => {
        for (const f of reader2.push(c)) msgs2.push(f.message as unknown as Record<string, unknown>);
      },
      closed: () => {},
    });
    a2.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
    await waitFor(() => msgs2.some((m) => m.t === "ready"), 5_000, "ready 2");
    const origPut = Files.prototype.put;
    let puts = 0;
    const putSpy = spyOn(Files.prototype, "put").mockImplementation(function (this: Files, ...args) {
      if (++puts === 2) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      return origPut.apply(this, args);
    });
    try {
      a2.send(
        encode(
          {
            t: "lot",
            no: 1,
            after: 0,
            seen: 0,
            piece: 0,
            last: true,
            initial: true,
            entries: [
              { path: at2.file("first"), kind: "file", mode: 0o644, mtime: 1, size: 3 },
              { path: at2.file("second"), kind: "file", mode: 0o644, mtime: 1, size: 3 },
            ],
          },
          Buffer.from("onetwo"),
        ),
      );
      await waitFor(() => msgs2.some((m) => m.t === "refused" && m.why === "room"), 5_000, "refused room on partial apply");
      expect(readdirSync(join(at2.options.state, "in"))).toEqual([]);
      // Half-applied file exists in work/, but gate/hello are refused with room so it is never treated as agent edits.
      expect(existsSync(at2.file("first"))).toBe(true);
      a2.send(encode({ t: "gate", n: 1, check: true }));
      await waitFor(() => msgs2.filter((m) => m.t === "refused" && m.why === "room").length >= 2, 5_000, "gate refused on poisoned disk");
      expect(msgs2.some((m) => m.t === "lot" || m.t === "gated")).toBe(false);
    } finally {
      putSpy.mockRestore();
    }
    const [r3, r4] = link();
    at2.place.join(r4);
    const reconn2: unknown[] = [];
    const readerR2 = new Reader(keeperward);
    r3.listen({
      bytes: (c) => {
        for (const f of readerR2.push(c)) reconn2.push(f.message);
      },
      closed: () => reconn2.push("closed"),
    });
    r3.send(encode({ t: "hello", protocol: PROTOCOL, holder: 2, disk: "d1", us: 0, own: 0 }));
    await waitFor(() => reconn2.includes("closed"), 5_000, "poisoned apply hello closed");
    expect(reconn2).toEqual([{ t: "refused", why: "room" }, "closed"]);

    // 3. Live disk (non-initial lot) failing on full disk refuses room, keeps link open, does NOT poison, and replays once space returns.
    const at3 = await setup();
    at3.join();
    at3.keeper.edit({ [at3.file("seed")]: "ok" });
    await at3.gate();
    const origStatfs = fs.statfsSync;
    const statSpy = spyOn(fs, "statfsSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatFsOptions) => ({ ...(origStatfs(p, opts) as fs.StatsFs), bavail: 0 })) as typeof fs.statfsSync);
    try {
      // Unscanned local edit + full disk causes pre-apply look(true) to stop and refuse room without overwriting local edit.
      at3.write("local", "keep");
      at3.keeper.edit({ [at3.file("incoming")]: "from-cloud" });
      await waitFor(() => at3.keeper.refusals.some((r) => r.why === "room"), 5_000, "refused room on live lot");
      expect(readdirSync(join(at3.options.state, "in"))).toEqual([]);
      // Commands still run on the live disk so the agent can free space.
      at3.begin("free", "echo freed", { edits: { after: at3.record.us, to: at3.record.us } });
      expect(await at3.end("free")).toMatchObject({ result: { how: "exit", code: 0 } });
      expect(at3.record.output("free")[0]).toBe("freed\n");
    } finally {
      statSpy.mockRestore();
    }
    // Reconnect replays the lot cleanly and also preserves the local edit.
    at3.join();
    await waitFor(() => existsSync(at3.file("incoming")), 5_000, "replayed lot after space returns");
    expect(at3.read("incoming")).toBe("from-cloud");
    expect(at3.read("local")).toBe("keep");
    await at3.gate();
    expect(at3.has("local")).toBe("keep");
  });

  test("compatibility: older cloud ignoring unknown gated fields and rejecting unknown refused.why still stays safe with new Place", async () => {
    const at = await setup();
    // Simulate older keeperward: ignores extra fields on gated, rejects "room" on refused.
    const oldKeeperward = (m: Record<string, unknown>, data: Uint8Array) => {
      if (m.t === "refused" && m.why === "room") throw new BadMessage("unknown why");
      const parsed = keeperward(m, data);
      if (parsed.t === "gated") return { t: "gated" as const, n: parsed.n, own: parsed.own };
      return parsed;
    };

    // 1. Nearly full disk (1 MiB): older cloud gets gated (ignoring incomplete: false) and receives the edit.
    const orig = fs.statfsSync;
    const stat1 = spyOn(fs, "statfsSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatFsOptions) => ({ ...(orig(p, opts) as fs.StatsFs), bavail: 256, bsize: 4096 })) as typeof fs.statfsSync);
    try {
      at.write("compat", "saved\n");
      const [a, b] = link();
      at.place.join(b);
      const got: Record<string, unknown>[] = [];
      const reader = new Reader(oldKeeperward);
      a.listen({
        bytes: (c) => {
          for (const f of reader.push(c)) got.push(f.message as unknown as Record<string, unknown>);
        },
        closed: () => {},
      });
      a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
      await waitFor(() => got.some((m) => m.t === "ready"), 5_000, "older cloud ready");
      a.send(encode({ t: "gate", n: 1 }));
      await waitFor(() => got.some((m) => m.t === "gated" && m.n === 1), 5_000, "older cloud gated");
      expect(got.some((m) => m.t === "lot")).toBe(true);
      a.close();
    } finally {
      stat1.mockRestore();
    }

    // 2. Incoming lot ENOSPC: older cloud rejects unknown "room" as BadMessage and closes link; disk is NOT poisoned.
    const [a2, b2] = link();
    at.place.join(b2);
    let badMessage = false;
    let closed2 = false;
    const got2: Record<string, unknown>[] = [];
    const reader2 = new Reader(oldKeeperward);
    a2.listen({
      bytes: (c) => {
        try {
          for (const f of reader2.push(c)) got2.push(f.message as unknown as Record<string, unknown>);
        } catch (e) {
          if (e instanceof BadMessage) badMessage = true;
          a2.close();
        }
      },
      closed: () => {
        closed2 = true;
      },
    });
    a2.send(encode({ t: "hello", protocol: PROTOCOL, holder: 2, disk: "d1", us: 0, own: 1 }));
    await waitFor(() => got2.some((m) => m.t === "ready"), 5_000, "older cloud ready 2");
    const origAppend = fs.appendFileSync;
    const appendSpy = spyOn(fs, "appendFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
      if (String(p).startsWith("/proc/self/fd/")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      return origAppend(p, data, opts);
    }) as typeof fs.appendFileSync);
    try {
      a2.send(encode({ t: "lot", no: 1, after: 0, seen: 1, piece: 0, last: true, entries: [{ path: at.file("x"), kind: "file", mode: 0o644, mtime: 1, size: 1 }] }, Buffer.from("x")));
      await waitFor(() => closed2, 5_000, "older cloud closes on unknown room");
      expect(badMessage).toBe(true);
    } finally {
      appendSpy.mockRestore();
    }
    // Reconnect succeeds because older cloud did not send initial: true.
    at.record.holder = 5;
    at.keeper = new FakeKeeper(at.record);
    at.join();
    await at.gate();

    // 3. New cloud -> older machine: older placeward ignores gate.check and lot.initial; new keeperward accepts gated without incomplete.
    const oldPlace = new Reader((m, data) => {
      const rest = { ...m };
      delete rest.check;
      delete rest.initial;
      return placeward(rest, data);
    });
    const gateMsg = oldPlace.push(encode({ t: "gate", n: 9, sleep: true, check: true }))[0]!.message;
    expect(gateMsg).toEqual({ t: "gate", n: 9, sleep: true });
    const lotMsg = oldPlace.push(encode({ t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, initial: true, entries: [] }))[0]!.message;
    expect(lotMsg).toEqual({ t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries: [] });
    const oldGated = new Reader(keeperward).push(encode({ t: "gated", n: 9, own: 1 }))[0]!.message;
    expect(oldGated).toEqual({ t: "gated", n: 9, own: 1 });
  });

  test("small edits keep saving across WAL autocheckpoint and repeated edits on a nearly full disk", async () => {
    // 1. Pre-existing uncheckpointed WAL pages + PASSIVE autocheckpoint at 1 MiB user free.
    const at = await setup();
    at.join();
    await at.gate();
    for (let i = 0; i < 600; i++) at.write(`f${i}.ts`, `export const x${i} = ${i};\n`);
    await at.gate();
    const orig = fs.statfsSync;
    const stat1 = spyOn(fs, "statfsSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatFsOptions) => ({ ...(orig(p, opts) as fs.StatsFs), bsize: 4096, bavail: 256, bfree: 5120 })) as typeof fs.statfsSync);
    try {
      for (let i = 1; i <= 12; i++) {
        at.write("f0.ts", `export const v = ${i};\n`);
        const n = at.keeper.gate(false, true);
        await waitFor(() => at.keeper.gated.has(n), 5_000, `autocheckpoint edit ${i}`);
        expect(at.keeper.gatedIncomplete.get(n)).toBe(false);
      }
      expect(at.has("f0.ts")).toBe("export const v = 12;\n");
    } finally {
      stat1.mockRestore();
    }

    // 2. Repeated small edits from a clean WAL past 26 edits / 512 KiB of WAL growth at 1.5 MiB user free.
    const at2 = await setup({}, "d2");
    at2.join();
    await at2.gate();
    const stat2 = spyOn(fs, "statfsSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatFsOptions) => ({ ...(orig(p, opts) as fs.StatsFs), bsize: 4096, bavail: 384, bfree: 384 })) as typeof fs.statfsSync);
    try {
      for (let i = 1; i <= 35; i++) {
        at2.write("tiny.txt", `v${i}\n`);
        const n = at2.keeper.gate(false, true);
        await waitFor(() => at2.keeper.gated.has(n), 5_000, `repeated edit ${i}`);
        expect(at2.keeper.gatedIncomplete.get(n)).toBe(false);
      }
      expect(at2.has("tiny.txt")).toBe("v35\n");
    } finally {
      stat2.mockRestore();
    }

    // 3. Pending DB growth stops before exhausting disk space, regardless of path length or checkpoint timing.
    // main's low-disk guard checks every 64 steps and doesn't pre-reserve uncommitted WAL frames, so a slice plus
    // checkpoint can dip ~200 KiB under SAVE_KEEP (512 KiB) while still stopping well above zero.
    const SAVE_KEEP = 512 << 10;
    const MAIN_OVERSHOOT = 256 << 10;
    for (const checkpoint of ["before", "during", "after"] as const) {
      // Short virtual root path so DB row size never depends on $TMPDIR length (e.g. /tmp on CI).
      const at3 = await setup({}, `d3-${checkpoint}`, "/w");
      at3.join();
      await at3.gate();
      for (let i = 0; i < 650; i++) at3.write(`seed${i}.ts`, `export const s = ${i};\n`);
      await at3.gate();
      const db3 = join(at3.options.state, "state.sqlite");
      const wal3 = `${db3}-wal`;
      const dbDisk3 = () => (fs.statSync(db3, { throwIfNoEntry: false })?.size ?? 0) + (fs.statSync(wal3, { throwIfNoEntry: false })?.size ?? 0);
      for (let i = 0; i < 40 && (fs.statSync(db3, { throwIfNoEntry: false })?.size ?? 0) < 200_000; i++) {
        at3.write("seed0.ts", `export const wrap = ${i};\n`);
        await at3.gate();
      }
      if (checkpoint === "before") {
        const ck = new Database(db3);
        ck.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
        ck.close();
      }
      const baseDisk3 = dbDisk3();
      const availBytes3 = () => Math.max(0, 200 - Math.ceil(Math.max(0, dbDisk3() - baseDisk3) / 4096)) * 4096;
      let minAvail3 = Infinity;
      let statCalls3 = 0;
      let midCheckpointed = false;
      const stat3 = spyOn(fs, "statfsSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatFsOptions) => {
        const availBytes = availBytes3();
        if (availBytes < minAvail3) minAvail3 = availBytes;
        statCalls3++;
        if (checkpoint === "during" && !midCheckpointed && statCalls3 > 8) {
          midCheckpointed = true;
          try {
            const ck = new Database(db3);
            ck.query("PRAGMA busy_timeout = 10").run();
            ck.query("PRAGMA wal_checkpoint(PASSIVE)").get();
            ck.close();
          } catch {}
          const postMid = availBytes3();
          if (postMid < minAvail3) minAvail3 = postMid;
        }
        const avail = Math.floor(availBytes / 4096);
        return { ...(orig(p, opts) as fs.StatsFs), bsize: 4096, bavail: avail, bfree: avail };
      }) as typeof fs.statfsSync);
      try {
        // 3,000 long-named files exceed the 288 KiB headroom several times over regardless of free pages or checkpoint timing.
        for (let i = 0; i < 3000; i++) at3.write(`bulk-entry-with-long-name-to-exceed-headroom-${String(i).padStart(4, "0")}.ts`, `export const b = ${i};\n`);
        const n = at3.keeper.gate(false, true);
        await waitFor(() => at3.keeper.gated.has(n), 15_000, `pendingDb overshoot gate (${checkpoint})`);
        expect(at3.keeper.gatedIncomplete.get(n)).toBe(true);
        const postGate = availBytes3();
        if (postGate < minAvail3) minAvail3 = postGate;
        const ck = new Database(db3);
        ck.query("PRAGMA busy_timeout = 1000").run();
        ck.query("PRAGMA wal_checkpoint(PASSIVE)").get();
        ck.close();
        const postCk = availBytes3();
        if (postCk < minAvail3) minAvail3 = postCk;
        expect(minAvail3).toBeGreaterThanOrEqual(SAVE_KEEP - MAIN_OVERSHOOT);
      } finally {
        stat3.mockRestore();
      }
      // Once disk space returns, the next checked gate completes cleanly and syncs every file.
      const n2 = at3.keeper.gate(false, true);
      await waitFor(() => at3.keeper.gated.has(n2), 15_000, `recovery gate (${checkpoint})`);
      expect(at3.keeper.gatedIncomplete.get(n2)).toBe(false);
      expect(at3.record.text("/w/bulk-entry-with-long-name-to-exceed-headroom-2999.ts")).toBe("export const b = 2999;\n");
    }
  }, 45_000);

  test("deleting a folder out of 10,000 files with 3 MiB free still saves edits and receives incoming lots", async () => {
    const root = "/home/agent/work/repo";
    const at = await setup({}, "d-del", root);
    at.join();
    await at.gate();
    for (let i = 0; i < 9800; i++) {
      const dir = at.file(`node_modules/@pkg-${Math.floor(i / 50)}/dist/esm`);
      if (i % 50 === 0) mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `module-${i}.js`), "x");
    }
    mkdirSync(at.file("dist"), { recursive: true });
    for (let i = 0; i < 200; i++) writeFileSync(at.file(`dist/c-${i}.js`), "x");
    await at.gate();

    const orig = fs.statfsSync;
    const stat = spyOn(fs, "statfsSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatFsOptions) => ({
      ...(orig(p, opts) as fs.StatsFs),
      bsize: 4096,
      bavail: 768, // 3 MiB free
      bfree: 768,
    })) as typeof fs.statfsSync);
    try {
      at.begin("del", "rm -rf dist && printf 'X\\n' > e.ts");
      expect(await at.end("del")).toEqual(OK);
      const n = at.keeper.gate(false, true);
      await waitFor(() => at.keeper.gated.has(n), 10_000, "delete + edit gate");
      expect(at.keeper.gatedIncomplete.get(n)).toBe(false);
      expect(at.record.text(`${root}/e.ts`)).toBe("X\n");

      at.edit({ [`${root}/in.ts`]: "incoming\n" });
      await waitFor(() => existsSync(at.file("in.ts")), 5_000, "incoming edit arrives");
      expect(at.read("in.ts")).toBe("incoming\n");
      expect(at.keeper.refusals).toEqual([]);
      expect(at.record.refused.size).toBe(0);
    } finally {
      stat.mockRestore();
    }
  }, 30_000);

  test("rolled-back SQLite transactions keep State.meta in sync with SQLite on disk full", async () => {
    // 1. Files.steps rolls back meta.own on SQLITE_FULL: no phantom empty lot is sent, and post-reopen edits are not lost.
    const at = await setup();
    at.join();
    await at.gate();
    at.write("seed.txt", "seed\n");
    await at.gate();
    const ownBefore = at.record.own;
    expect(ownBefore).toBe(1);

    // Two edits in one transaction: first calls Files.lot() -> State.set({ own: 2 }), second triggers SQLITE_FULL so SQLite rolls back meta.own to 1.
    const origLstat = fs.lstatSync;
    let failOnB = true;
    const lstatSpy = spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      if (failOnB && String(p).endsWith("/b.txt")) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      return origLstat(p, opts as never);
    }) as typeof fs.lstatSync);
    try {
      at.write("a.txt", "aaa\n");
      at.write("b.txt", "bbb\n");
      const n = at.keeper.gate(false, true);
      await waitFor(() => at.keeper.gated.has(n), 5_000, "rollback gate");
      expect(at.keeper.gatedIncomplete.get(n)).toBe(true);
      // No phantom lot 2 was sent; record.own stays at 1.
      expect(at.record.own).toBe(ownBefore);
    } finally {
      failOnB = false;
      lstatSpy.mockRestore();
    }
    // Reopen Place (simulating helper restart) and confirm new edits are saved rather than discarded as "again".
    await at.place.close();
    await at.open();
    at.record.holder++;
    at.keeper = new FakeKeeper(at.record);
    at.join();
    await at.gate();
    at.write("important.txt", "MUST NOT BE LOST\n");
    const n2 = at.keeper.gate(false, true);
    await waitFor(() => at.keeper.gated.has(n2), 5_000, "post-reopen gate");
    expect(at.keeper.gatedIncomplete.get(n2)).toBe(false);
    expect(at.has("important.txt")).toBe("MUST NOT BE LOST\n");

    // 2. State.took rolls back meta.us if COMMIT fails after State.set({ us }): meta.us stays at the committed value.
    const dbFile = join(at.dir, "took-rollback.sqlite");
    const state = new State(dbFile, "d-took", 0, "r");
    try {
      state.took(1, []);
      expect(state.meta.us).toBe(1);
      // Force COMMIT to fail AFTER State.set({ us: 2 }) succeeds inside State.took's transaction.
      state.db.run("PRAGMA foreign_keys = ON");
      state.db.run("CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY)");
      state.db.run("CREATE TEMP TABLE child(pid INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)");
      state.db.run("CREATE TEMP TRIGGER fail_commit AFTER UPDATE OF us ON meta WHEN NEW.us = 2 BEGIN INSERT INTO child VALUES (999); END");
      expect(() => state.took(2, ["x"])).toThrow();
      expect(state.meta.us).toBe(1);
      state.db.run("DROP TRIGGER fail_commit");
      state.took(2, ["x"]);
      expect(state.meta.us).toBe(2);
    } finally {
      state.close();
    }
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

describe("Run descriptor ownership", () => {
  test.each([false, true])("opening the second output file failing does not double-close a reused descriptor (input=%p)", async (input) => {
    const home = tempHome();
    const held: number[] = [];
    try {
      const cg = join(home.dir, "cg");
      const out0 = join(home.dir, "out0");
      const out1Dir = join(home.dir, "out1");
      mkdirSync(cg);
      mkdirSync(out1Dir);

      // Probe the lowest free descriptor number right before Run allocates its pipes.
      const probe = fs.openSync(home.dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | O_CLOEXEC);
      fs.closeSync(probe);

      expect(
        () =>
          new Run(
            { op: "fail-second-sink", argv: ["/bin/sh", "-c", "sleep 0.05"], cwd: home.dir, env: { PATH: process.env.PATH ?? "/bin:/usr/bin" }, secrets: [], input, merge: false },
            {
              cgroup: cg,
              launch: ({ argv, env, cwd }) => ({ argv, env, cwd }),
              files: [out0, out1Dir],
              outputBytes: 1 << 20,
              more: () => {},
              room: () => {},
              full: () => {},
            },
          ),
      ).toThrow();

      // Immediately open fresh descriptors that reuse the freed descriptor numbers (including `probe`,
      // which was Run's first pipe read fd `mine[0]`, plus `ends[0]` / `write`).
      for (let i = 0; i < 8; i++) {
        held.push(fs.openSync(home.dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | O_CLOEXEC));
      }
      expect(held).toContain(probe);

      // Wait long enough for any leaked child / Cut.read / putMark cleanup to run.
      await Bun.sleep(250);

      // Every descriptor we opened must still be open and owned by us (no EBADF).
      for (const fd of held) {
        expect(fs.fstatSync(fd).isDirectory()).toBe(true);
        const sub = folderBeneath(fd, ".");
        expect(sub).toBeDefined();
        fs.closeSync(sub!);
      }
      // Closing our own descriptors must succeed (none was already closed behind our back).
      for (const fd of held.splice(0)) fs.closeSync(fd);
    } finally {
      for (const fd of held) closeQuietly(fd);
      home.done();
    }
  });

  test("launch failing with input=true closes all pipes and sinks without leaking or double-closing", async () => {
    const home = tempHome();
    const held: number[] = [];
    try {
      const cg = join(home.dir, "cg");
      mkdirSync(cg);
      const before = readdirSync("/proc/self/fd").length;
      const probe = fs.openSync(home.dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | O_CLOEXEC);
      fs.closeSync(probe);

      expect(
        () =>
          new Run(
            { op: "fail-launch", argv: ["/bin/true"], cwd: home.dir, env: {}, secrets: [], input: true, merge: false },
            {
              cgroup: cg,
              launch: () => {
                throw new Error("launch failed");
              },
              files: [join(home.dir, "out0"), join(home.dir, "out1")],
              outputBytes: 1 << 20,
              more: () => {},
              room: () => {},
              full: () => {},
            },
          ),
      ).toThrow("launch failed");

      expect(readdirSync("/proc/self/fd").length).toBe(before);
      for (let i = 0; i < 8; i++) {
        held.push(fs.openSync(home.dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | O_CLOEXEC));
      }
      expect(held).toContain(probe);
      await Bun.sleep(50);
      for (const fd of held.splice(0)) {
        expect(fs.fstatSync(fd).isDirectory()).toBe(true);
        fs.closeSync(fd);
      }
    } finally {
      for (const fd of held) closeQuietly(fd);
      home.done();
    }
  });
});
