// Where commands run (src/managed/hands), against the keeper of the test pair, with real processes and files.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Leaf } from "../src/managed/hands/leaf.ts";
import { type Options, Place } from "../src/managed/hands/place.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { answer } from "../src/shared/managed/files.ts";
import { type Begin, keeperward, type Placeward } from "../src/shared/managed/operation.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { testCgroup } from "./cgroup.ts";
import { FakeKeeper, FakeRecord, type Fault, type Faults, link } from "./fake-managed.ts";
import { Copy, tree } from "./hands-copy.ts";
import type { Dies } from "./hands-process.ts";
import { tempHome, waitFor } from "./helpers.ts";

const cgroup = testCgroup();
let places = 0;
const done: (() => unknown)[] = [];
async function tidy(): Promise<void> {
  for (const one of done.splice(0).reverse()) await one();
}
// Each place waits for the disk as it closes, and that may be busy.
afterEach(tidy, 30_000);
afterAll(() => cgroup?.done());

/** A disk with its folders, and a keeper that means it. */
async function setup(more: Partial<Options> = {}, disk = "d1", path?: string) {
  const home = tempHome();
  done.push(home.done);
  const dir = realpathSync(home.dir);
  const work = join(dir, "work");
  const own = join(cgroup!.dir, `${++places}`);
  mkdirSync(own);
  writeFileSync(join(own, "cgroup.subtree_control"), "+memory");
  const ran = join(dir, "ran");
  mkdirSync(work);
  const options: Options = { disk, state: join(dir, "state"), files: [{ path: path ?? work, dir: work }], cgroup: own, output: { path: join(dir, "output"), dir: join(dir, "output") }, ...more };
  const at = {
    dir,
    work,
    options,
    record: new FakeRecord(disk),
    copy: new Copy(work),
    keeper: undefined as unknown as FakeKeeper,
    place: undefined as unknown as Place,
    /** The place in a process of its own, if it is in one. */
    apart: undefined as Pick<Place, "join"> | undefined,
    file: (name: string) => join(work, name),
    write: (name: string, text: string) => writeFileSync(join(work, name), text),
    read: (name: string) => readFileSync(join(work, name), "utf8"),
    /** What the record has of a file. */
    has: (name: string) => at.record.text(join(work, name)),
    async open(some: Partial<Options> = {}) {
      at.place = await Place.open({ ...options, ...some });
      const { place } = at;
      done.push(() => place.close());
    },
    /** Opens it in a process of its own, to be killed. */
    async helper(dies?: Dies) {
      const socket = join(dir, "s");
      rmSync(socket, { force: true });
      const helper = Bun.spawn([process.execPath, join(import.meta.dir, "hands-process.ts"), socket, JSON.stringify(options), ...(dies ? [JSON.stringify(dies)] : [])], { stdout: "pipe", stderr: "inherit" });
      done.push(async () => {
        helper.kill("SIGKILL");
        await helper.exited;
        for (const leaf of Leaf.left(own)) leaf.signal("SIGKILL");
      });
      for await (const _ of helper.stdout) break;
      at.apart = {
        join(end) {
          const reader = new Reader(keeperward);
          const s = connect(socket);
          s.on("error", () => {}).on("close", () => end.close());
          s.on("data", (chunk: Buffer) => {
            for (const { message, data } of reader.push(chunk)) void end.send(encode(message, data));
          });
          end.listen({ bytes: (chunk) => void s.write(chunk), closed: () => void s.destroy() });
        },
      };
      return helper;
    },
    join(faults?: Faults) {
      const [a, b] = link(faults);
      (at.apart ?? at.place).join(b);
      at.keeper.join(at.copy.beside(a, at.record));
    },
    edit(changes: Record<string, string | null>) {
      at.copy.edit(changes);
      at.keeper.edit(changes);
    },
    /** Runs a script, which also writes its name down, once for each time it runs. */
    begin(op: string, script: string, some: Partial<Begin> = {}) {
      at.keeper.begin(op, ["/bin/sh", "-c", `echo ${op} >> ${ran}\n${script}`], { cwd: work, env: { PATH: process.env.PATH! }, ...some });
    },
    op: (op: string) => at.record.ops.get(op)!,
    async end(op: string, ms = 10_000) {
      await waitFor(() => !!at.op(op).end, ms, `the end of ${op}`);
      const { result, limit, over, left } = at.op(op).end!;
      return { result, ...(limit && { limit }), ...(over && { over }), ...(left && { left }) };
    },
    /** Until every change up to now is in the record. */
    async gate() {
      // One asked before the link is ready goes nowhere.
      const from = at.keeper.gate();
      await waitFor(() => [...at.keeper.gated].some((n) => n >= from) || !at.keeper.gate(), 10_000, "the gate", 50);
    },
    ran: () => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : []),
  };
  await at.open();
  at.keeper = new FakeKeeper(at.record);
  return at;
}

const once = (t: string, fault: Fault): Faults => {
  let hit = false;
  return (head) => (!hit && head.t === t && (hit = true) ? fault : undefined);
};
/** Random runs: a number chooses what happens in one, though never quite when. */
const SEED = Number(process.env.SEED ?? Math.ceil(Math.random() * 1_000_000));
const SEEDS = Number(process.env.SEEDS ?? 3);
const OK = { result: { how: "exit" as const, code: 0 } };
/** As long as a name can be, and what is left of it with another end. */
const LONG = `l${"é".repeat(127)}`;
const SHORTER = `l${"é".repeat(126)}`;
const HUNDRED = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`d.${i + 1}`, `${i + 1}`]));

describe.skipIf(!cgroup)("a place where commands run", () => {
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
    at.join((head, to) => (to === 0 && ["output", "end", "lot"].includes(head.t) ? "drop" : undefined));
    at.begin("1.1", "echo all of it; echo done > done");
    await waitFor(() => existsSync(at.file("done")), 5_000);
    await Bun.sleep(200);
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

  test("the end of a command that wasn't run comes after all of the files that are the reason", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a")]: "0" });
    // More than one message, and the file it is about in the last of them.
    at.begin("1.1", "head -c 20000000 /dev/zero > a; echo there >> a; echo > ok; sleep 60 & wait");
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("ok")), 5_000);
    await Bun.sleep(300);
    at.keeper.edit({ [at.file("a")]: "here" });
    await waitFor(() => at.record.refused.size > 0, 5_000, "the refusal");
    let before: number | undefined;
    at.begin("2.1", "cat a", { edits: { after: 1, to: at.record.lot } });
    at.join((head) => {
      if (head.t === "end" && (head as { op?: string }).op === "2.1") before ??= at.has("a")?.length;
      return undefined;
    });
    expect((await at.end("2.1")).result).toMatchObject({ how: "not run" });
    expect(before).toBe(20_000_006);
  });

  test("removed here while only its time changed there: it stays gone, and what comes after is taken", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a")]: "1", [at.file("d/b")]: "1", [at.file("c")]: "1" });
    at.begin("1.1", "rm -r a d; echo > ok; sleep 60 & wait");
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("ok")), 5_000);
    const { place } = at;
    const [mine, its] = link();
    const got: { no: number; refused: string[] }[] = [];
    let closed = false;
    const reader = new Reader(keeperward);
    mine.listen({ closed: () => (closed = true), bytes: (chunk) => reader.push(chunk).forEach(({ message: m }) => m.t === "got" && got.push(m)) });
    place.join(its);
    const { disk, own } = at.record;
    const us = at.record.lot;
    const head = { t: "lot", seen: own, piece: 0, last: true } as const;
    const same = (name: string) => ({ path: at.file(name), kind: "same", mode: 0o600, mtime: 1_000, size: 0 }) as const;
    mine.send(encode({ t: "hello", protocol: PROTOCOL, holder: 9, disk, us, own }));
    mine.send(encode({ ...head, no: us + 1, after: us, entries: [same("a"), same("d/b"), same("c")] }));
    mine.send(encode({ ...head, no: us + 2, after: us + 1, entries: [{ path: at.file("e"), kind: "file", mode: 0o644, mtime: 1_000, size: 1 }] }, new Uint8Array([49])));
    await waitFor(() => closed || got.some((m) => m.no === us + 2), 5_000, "both lots to be taken");
    expect(got.find((m) => m.no === us + 1)?.refused).toEqual([at.file("a"), at.file("d/b")]);
    expect([existsSync(at.file("a")), existsSync(at.file("d")), at.read("e")]).toEqual([false, false, "1"]);
    // One nobody removed is another copy than the sender thinks.
    mine.send(encode({ ...head, no: us + 3, after: us + 2, entries: [same("never")] }));
    await waitFor(() => closed, 5_000, "the link to be closed");
  });

  test("both wrote one file: what is there stands, and the command that needed the edit doesn't run", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a")]: "a", [at.file("d/one")]: "1", [at.file("d/two")]: "2", [at.file("same")]: "0" });
    at.begin("1.1", "echo there > a; rm -r d; echo new > same; echo $? > ok; sleep 60 & wait");
    // A command's own changes that the keeper hasn't seen: its messages are lost.
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("ok")), 5_000);
    at.keeper.edit({ [at.file("a")]: "here", [at.file("d/one")]: "changed", [at.file("same")]: "new\n", [at.file("other")]: "o" });
    await waitFor(() => at.record.refused.size > 0, 5_000);
    expect([...at.record.refused.values()]).toEqual([[at.file("a"), at.file("d/one")]]);
    expect([at.read("a"), existsSync(at.file("d")), at.read("other")]).toEqual(["there\n", false, "o"]);
    at.keeper.begin("2.1", ["/bin/sh", "-c", "echo no"], { cwd: at.work, edits: { after: 1, to: at.record.lot } });
    // Its version comes with the next link, and before the end. The refusal is still known after a restart.
    at.join();
    await at.end("2.1");
    expect(at.op("2.1").end!.result).toEqual({ how: "not run", why: "files changed there since" });
    await waitFor(() => at.has("a") === "there\n" && at.has("d/one") === undefined, 5_000);
    at.keeper.signal("1.1", "SIGKILL");
    await at.end("1.1");
    await at.place.close();
    await at.open();
    at.join();
    at.keeper.begin("2.2", ["/bin/sh", "-c", "echo no"], { cwd: at.work, edits: { after: 1, to: at.record.lot } });
    expect((await at.end("2.2")).result.how).toBe("not run");
    at.begin("1.3", "cat a");
    expect((await at.end("1.3")).result).toEqual({ how: "exit", code: 0 });
  });

  test("both sides made the same of a file, and ours didn't know when it changed it again", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("a")]: "1", [at.file("b")]: "1", [at.file("d/a")]: "1" });
    at.begin("1.1", "true");
    await at.end("1.1");
    let held = false;
    at.join((head, to) => (to === 0 && head.t === "lot" && !held && (held = true) ? "late" : undefined));
    at.begin("1.2", "rm a; printf 2 > b; rm -r d; mkdir d; sleep 60 & wait");
    await waitFor(() => held, 5_000);
    at.keeper.edit({ [at.file("a")]: null, [at.file("b")]: "2", [at.file("d/a")]: null });
    at.keeper.edit({ [at.file("a")]: "3", [at.file("b")]: "3", [at.file("d/a")]: "3" });
    // The first answer lets the lot go that was held up.
    await at.gate();
    const both = ["a", "b", "d/a"].map((name) => [at.has(name), existsSync(at.file(name)) ? at.read(name) : undefined]);
    expect(both).toEqual([[undefined, undefined], ["2", "2"], [undefined, undefined]]);
  });

  test("what is refused goes back whole, as it is there", async () => {
    const at = await setup();
    at.join();
    at.keeper.edit({ [at.file("d/a")]: "a", [at.file("d/b")]: "b", [at.file("e/a")]: "a" });
    at.begin("1.1", "echo new > d/x; rm -r e; echo ok > ok; sleep 60 & wait");
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("ok")), 5_000);
    await Bun.sleep(400);
    at.keeper.edit({ [at.file("d")]: null, [at.file("e/a")]: "edited" });
    await waitFor(() => at.record.refused.size > 0, 5_000);
    expect([...at.record.refused.values()]).toEqual([[at.file("d"), at.file("e/a")]]);
    expect([at.has("d/a"), at.has("e/a")]).toEqual([undefined, "edited"]);
    at.join();
    await at.gate();
    expect([at.has("d/a"), at.has("d/b"), at.has("d/x"), at.has("e/a")]).toEqual(["a", "b", "new\n", undefined]);
  });

  test("passes a place's files on to another as they are", async () => {
    const at = await setup();
    const { b, step } = await relay(at.place);
    const sh = (script: string) => Bun.$`/bin/sh -c ${script}`.cwd(at.work).quiet();
    const same = async () => {
      await step();
      expect(tree(b.work)).toEqual(tree(at.work));
    };
    await sh(`mkdir -p a/b/c .git node_modules/.bin; echo ignored > .gitignore; echo x > ignored; echo 1 > a/b/c/1; chmod 640 a/b/c/1; echo '#!/bin/sh' > node_modules/run; chmod 755 node_modules/run
      ln -s ../run node_modules/.bin/run; ln -s /etc/passwd out; ln -s nowhere lost; touch -d '2001-02-03 04:05:06.789' old; chmod 500 a/b; ln a/b/c/1 hard; : > empty; mkdir none; echo "with space" > "a name
of two lines"; head -c 20000000 /dev/urandom > big`);
    await same();
    await sh("chmod 755 a/b; chmod 600 a/b/c/1; mv a z; rm out; mkdir out; echo in > out/in; rm -r node_modules; echo file > node_modules; touch old; echo more >> hard; rm ignored; mv big out/big; printf x | dd of=out/big bs=1 seek=9000000 conv=notrunc");
    await same();
    await sh("mv z y; mkdir z; echo another > z/b; rm -r out; mv y/b out; ln -sfn . lost; chmod 000 empty; chmod 644 empty; mkdir -p deep/er; mv deep y/deep; echo in > y/deep/er/in; mv old old2; echo 1 > old");
    await same();
    // The same size and time, by one who sets the time back.
    await sh("echo 2 > t; touch -r old t; mv t old; mkdir -p q/w; chmod 555 q/w");
    await same();
    // A file mapped into memory: no write of it is seen, only its new time, and that it is let go of.
    await Bun.$`${process.execPath} -e ${'const m = Bun.mmap("hard"); m[5] = 88'}`.cwd(at.work).quiet();
    await same();
  }, 30_000);

  // The system says nothing of these writes: only that the file was opened, and at some time that it was closed. `also`: what
  // the program does right after the first write, before anyone here can have seen the file.
  test.each([
    { name: "that was there", path: "map", also: "" },
    { name: "that others read meanwhile", path: "map", also: 'fs.readFileSync("map")' },
    { name: "that it has just made", path: "new", also: "" },
    { name: "that it has just made and read", path: "new", also: 'fs.readFileSync("new")' },
    { name: "that it has just renamed", path: "new", as: "named", also: 'fs.renameSync("new", "named")' },
    { name: "in a folder it has just made", path: "d/new", also: "" },
  ])("brings back what a command writes through a memory map of a file $name", async ({ path, as = path, also }) => {
    const at = await setup();
    at.join();
    at.begin("1.1", "head -c 100000 /dev/zero | tr '\\0' - > map");
    await at.end("1.1");
    const script = `const fs = require("node:fs");
      if ("${path}" !== "map") { fs.mkdirSync("d"); fs.writeFileSync("${path}", "-".repeat(100_000)); }
      const m = Bun.mmap("${path}");
      m[5] = 65; ${also}
      for (const go of ["B", "C"]) {
        fs.writeFileSync("../ready" + go, "");
        while (!fs.existsSync("../go" + go)) await Bun.sleep(5);
        m[5] = go.charCodeAt(0);
      }
      fs.writeFileSync("../readyD", "");
      while (!fs.existsSync("../goD")) await Bun.sleep(5);
      m[5] = 68;`;
    at.begin("1.2", `exec '${process.execPath}' -e '${script}'`);
    for (const [has, go] of ["AB", "BC", "CD"].map((two) => [...two])) {
      await waitFor(() => existsSync(at.file(`../ready${go}`)), 10_000);
      await at.gate();
      expect(at.has(as)?.slice(0, 7)).toBe(`-----${has}-`);
      // Longer than two changes can have the same time.
      await Bun.sleep(50);
      writeFileSync(at.file(`../go${go}`), "");
    }
    expect((await at.end("1.2")).result).toEqual({ how: "exit", code: 0 });
    expect(at.has(as)?.slice(0, 7)).toBe("-----D-");
  }, 30_000);

  test("takes a file that a command has mapped and leaves alone for unchanged", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", `exec '${process.execPath}' -e 'require("node:fs").writeFileSync("map", "small"); globalThis.m = Bun.mmap("map"); m[0] = 83; await Bun.write("../ready", ""); await Bun.sleep(60_000)'`);
    await waitFor(() => existsSync(at.file("../ready")), 10_000);
    await at.gate();
    expect(at.has("map")).toBe("Small");
    const { own } = at.record;
    await at.gate();
    expect(at.record.own).toBe(own);
    at.keeper.edit({ [at.file("map")]: "edited" });
    await waitFor(() => at.read("map") === "edited", 5_000);
    expect(at.record.refused.size).toBe(0);
  });

  test("reads a file that a program has mapped again only if that ran since", async () => {
    const at = await setup();
    at.join();
    const size = 30_000_000;
    at.begin("1.1", `mkfifo ../go; exec '${process.execPath}' -e 'const fs = require("node:fs"); fs.writeFileSync("map", "-".repeat(${size})); globalThis.m = Bun.mmap("map"); m[5] = 65; fs.writeFileSync("../ready", ""); fs.readFileSync("../go"); m[5] = 66; fs.writeFileSync("../ready2", ""); await Bun.sleep(60_000)'`);
    await waitFor(() => existsSync(at.file("../ready")), 10_000);
    await at.gate();
    expect(at.has("map")?.slice(0, 7)).toBe("-----A-");
    const read = () => Number(/^rchar: (\d+)/.exec(readFileSync("/proc/self/io", "utf8"))![1]);
    // It may still be busy with itself at first.
    for (let i = 0, much = size; much > size / 2; i++) {
      expect(i).toBeLessThan(100);
      await Bun.sleep(20);
      const before = read();
      await at.gate();
      much = read() - before;
    }
    writeFileSync(at.file("../go"), "");
    await waitFor(() => existsSync(at.file("../ready2")), 10_000);
    await at.gate();
    expect(at.has("map")?.slice(0, 7)).toBe("-----B-");
  }, 30_000);

  test("sees what git does, and brings an old pack back by its time alone", async () => {
    const at = await setup();
    const { b, step, sent } = await relay(at.place);
    // Without what a commit goes on doing in the background, with a lock of its own.
    const git = (script: string) => Bun.$`/bin/sh -c ${script}`.cwd(at.work).env({ ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b", GIT_CONFIG_GLOBAL: "/dev/null" }).quiet();
    await git("git init -q -b main .; git config maintenance.auto false; head -c 3000000 /dev/urandom | base64 > data; git add .; git commit -qm one; git gc -q");
    await step();
    const pack = (await git("ls .git/objects/pack/*.pack")).stdout.toString().trim();
    // What git does as an object it is to write is in a pack already.
    await git(`touch ${pack}; echo two > two; git add two; git commit -qm two`);
    const { bytes, same } = await step().then(() => sent());
    expect(same).toContain(at.file(pack));
    expect(bytes).toBeLessThan(200_000);
    expect(tree(b.work)).toEqual(tree(at.work));
    const status = await Bun.$`git -c core.trustctime=false -c core.checkStat=minimal status --porcelain && git log --oneline | wc -l`.cwd(b.work).quiet();
    expect(status.stdout.toString().trim()).toBe("2");
  }, 30_000);

  test("finds every change after more of them than there are notices for", async () => {
    const at = await setup();
    at.join();
    at.begin("1.0", "head -c 300000 /dev/zero > big; mkdir d; echo 0 > d/old; echo 1 > gone");
    await at.end("1.0");
    const { max } = { max: Number(readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8")) };
    // This process hears nothing while it waits for these, so its queue is full.
    const script = `const fs = require("node:fs"); for (let i = 0; i < ${max + 10}; i++) fs.utimesSync("big", i, i % 2); fs.mkdirSync("d/e"); fs.writeFileSync("d/e/new", "new"); fs.writeFileSync("d/old", "newer"); fs.rmSync("gone")`;
    expect(Bun.spawnSync([process.execPath, "-e", script], { cwd: at.work }).exitCode).toBe(0);
    await at.gate();
    expect([at.has("d/e/new"), at.has("d/old"), at.has("gone")]).toEqual(["new", "newer", undefined]);
  }, 30_000);

  test("leaves what is too large to bring back, and brings it once it is small again", async () => {
    const at = await setup();
    await at.place.close();
    await at.open({ returnBytes: 1 << 20 });
    at.join();
    at.begin("1.1", "echo small > small; mkdir -p t/a t/b; head -c 700000 /dev/zero > t/a/1; head -c 700000 /dev/zero > t/b/1; head -c 9000 /dev/zero > 9");
    expect(await at.end("1.1")).toMatchObject({ result: { how: "exit", code: 0 }, left: "size" });
    expect(at.record.owner()).toBe("computer");
    expect([at.has("small"), at.has("9")?.length, at.has("t/a/1")?.length ?? at.has("t/b/1")?.length]).toEqual(["small\n", 9_000, 700_000]);
    at.begin("1.2", "rm t/a/1 t/b/1; echo now > t/b/1");
    expect((await at.end("1.2")).left).toBeUndefined();
    await waitFor(() => at.op("1.1").home, 5_000);
    expect([at.has("t/a/1"), at.has("t/b/1"), at.record.owner()]).toEqual([undefined, "now\n", "box"]);
  });

  describe("the temporary folder", () => {
    /** A place with one, and a keeper that takes its changes unless it says otherwise. */
    async function temporary(most = { bytes: 1_000, things: 6 }) {
      const at = await setup();
      await at.place.close();
      const tmp = join(at.dir, "tmp");
      mkdirSync(tmp);
      const options = { state: join(at.dir, "other"), files: [{ path: "/work", dir: at.work }, { path: "/tmp", dir: tmp }], part: most, stays: "stays" };
      await at.open(options);
      const join_ = (also: string[] | undefined = ["/tmp"]) => {
        at.keeper = new FakeKeeper(at.record, also.length ? { also } : {});
        const [a, b] = link();
        at.place.join(b);
        at.keeper.join(a);
      };
      const run = async (op: string, script: string) => {
        at.begin(op, `cd ${tmp}\n${script}`);
        await at.end(op);
        return { stays: at.op(op).end!.stays, said: at.record.output(op)[1] };
      };
      const has = () => [...at.record.files.keys()].filter((path) => path.startsWith("/tmp/")).sort();
      return { ...at, tmp, options, join: join_, run, has, at };
    }
    const file = (name: string, bytes: number) => `head -c ${bytes} /dev/zero > ${name}`;

    test("goes both ways, without what is fleetd's or a cache", async () => {
      const at = await temporary();
      at.join();
      expect(await at.run("1.1", "echo a > a; mkdir d .fleetd-box bunx-1; echo b > d/b; echo x | tee .fleetd-box/x > bunx-1/x; mkfifo pipe")).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(["/tmp/a", "/tmp/d/b"]);
      at.at.keeper.edit({ "/tmp/a": "new", "/tmp/e/c": "c", "/tmp/d/b": null });
      await at.run("1.2", "cat a e/c > both; ls d bunx-1 >> both");
      expect(at.record.text("/tmp/both")).toBe("newcbunx-1:\nx\n\nd:\n");
    });

    test("what is too much of it stays, each thing whole, and the agent hears of it", async () => {
      const at = await temporary();
      at.join();
      expect(await at.run("1.1", `${file("small", 100)}; mkdir clone; ${file("clone/a", 600)}; ${file("clone/b", 500)}; mkdir many; touch many/1 many/2 many/3 many/4 many/5 many/6; echo in > ${at.work}/in`)).toEqual({ stays: ["/tmp/clone", "/tmp/many"], said: "fleetd: /tmp stays: /tmp/clone, /tmp/many\n" });
      expect([at.has(), at.record.text("/work/in"), at.record.owner()]).toEqual([["/tmp/small"], "in\n", "box"]);
      // It is said when it changes, and stays while it is there.
      expect(await at.run("1.2", "echo more > ../work/more")).toEqual({ stays: ["/tmp/clone", "/tmp/many"], said: "" });
      // What the keeper puts in it is there, and it stays all the same.
      at.at.keeper.edit({ "/tmp/clone/c": "c" });
      expect(await at.run("1.3", "rm -r many; cat clone/c")).toEqual({ stays: ["/tmp/clone"], said: "" });
      expect(at.record.output("1.3")[0]).toBe("c");
      // A place opened again knows of it.
      await at.place.close();
      await at.open(at.options);
      at.join();
      expect((await at.run("1.4", "echo x > x")).stays).toEqual(["/tmp/clone"]);
      // Once it is small enough it goes along.
      expect(await at.run("1.5", "rm clone/a; echo d > clone/d")).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(["/tmp/clone/b", "/tmp/clone/c", "/tmp/clone/d", "/tmp/small", "/tmp/x"]);
      // One that was there and grows too large isn't left there as it was.
      expect(await at.run("1.6", file("clone/d", 900))).toEqual({ stays: ["/tmp/clone"], said: "fleetd: /tmp stays: /tmp/clone\n" });
      expect(at.has()).toEqual(["/tmp/small", "/tmp/x"]);
    });

    test("a keeper that knows nothing of it hears nothing, and the next one that does gets all", async () => {
      const at = await temporary();
      at.join([]);
      expect(await at.run("1.1", `echo a > a; ${file("large", 2_000)}; echo in > ${at.work}/in`)).toEqual({ stays: undefined, said: "" });
      expect([...at.record.files.keys()]).toEqual(["/work/in"]);
      at.join();
      expect((await at.run("1.2", "echo b > b")).stays).toEqual(["/tmp/large"]);
      expect(at.has()).toEqual(["/tmp/a", "/tmp/b"]);
    });
  });

  describe("a bot's home", () => {
    const HOME = "/home/fleetd";
    /** A place with one, in which the bot's own folder lies as it does on a computer. `before`: what a new disk comes with. */
    async function homely(before = "true", most: { bytes: number; things: number } | null = { bytes: 100_000, things: 20 }) {
      const at = await setup();
      await at.place.close();
      const home = join(at.dir, "home");
      const work = join(home, "src/bot");
      mkdirSync(work, { recursive: true });
      expect(Bun.spawnSync(["/bin/sh", "-c", before], { cwd: home }).exitCode).toBe(0);
      const options = { state: join(at.dir, "other"), files: [{ path: `${HOME}/src/bot`, dir: work }, { path: HOME, dir: home }], ...(most ? { part: most } : {}), stays: "stays" };
      await at.open(options);
      const copy = new Copy(HOME);
      const join_ = (also: string[] = [HOME]) => {
        at.keeper = new FakeKeeper(at.record, { also });
        const [a, b] = link();
        at.place.join(b);
        at.keeper.join(copy.beside(a, at.record));
      };
      const run = async (op: string, script: string) => {
        at.begin(op, `cd ${home}\n${script}`);
        await at.end(op);
        return { stays: at.op(op).end!.stays, said: at.record.output(op)[1] };
      };
      const has = () => [...at.record.files.keys()].map((path) => path.slice(HOME.length + 1)).sort();
      return { ...at, home, work, copy, options, join: join_, run, has, at };
    }
    const file = (name: string, bytes: number) => `mkdir -p $(dirname ${name}); head -c ${bytes} /dev/zero > ${name}`;

    test("another repository of the bot's has room of its own beside all else", async () => {
      const at = await homely("true", null);
      at.join();
      const many = (folder: string) => `mkdir -p ${folder}; (cd ${folder}; seq 10001 | xargs touch)`;
      expect(await at.run("1.1", `${many("src/other")}; ${many("data")}; echo key > .key`)).toEqual({ stays: [`${HOME}/data`], said: `fleetd: ${HOME} stays: ${HOME}/data\n` });
      const has = at.has();
      expect([has.filter((path) => path.startsWith("src/other/")).length, has.includes(".key"), has.some((path) => path.startsWith("data/"))]).toEqual([10_001, true, false]);
    }, 60_000);

    test("goes both ways with its rights and links, beside the bot's folder and not through it", async () => {
      const at = await homely();
      at.join();
      expect(await at.run("1.1", `umask 077; mkdir .ssh; echo key > .ssh/id; umask 022; ln -s /etc/hostname .host; echo env > src/bot/.env; mkdir src/other; echo o > src/other/o; mkdir -p .config/gh; echo c > .config/gh/config.yml`)).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual([".config/gh/config.yml", ".ssh/id", "src/bot/.env", "src/other/o"]);
      expect(at.copy.tree().map(([path, kind, mode]) => `${path} ${kind} ${mode.toString(8)}`)).toEqual([".config dir 755", ".config/gh dir 755", ".config/gh/config.yml file 644", ".host link 0", ".ssh dir 700", ".ssh/id file 600", "src dir 755", "src/bot dir 755", "src/bot/.env file 644", "src/other dir 755", "src/other/o file 644"]);
      at.at.keeper.edit({ [`${HOME}/.ssh/id`]: "new", [`${HOME}/.aws/credentials`]: "aws", [`${HOME}/src/bot/.env`]: null });
      await at.run("1.2", "cat .ssh/id .aws/credentials > both; ls -A src/bot >> both");
      expect(at.record.text(`${HOME}/both`)).toBe("newaws");
    });

    test("nothing of it goes that fleetd or a coding program keeps there, nor a cache", async () => {
      const at = await homely();
      at.join();
      const left = [".fleetd/s/x", "src/.fleetd-copy/x", ".claude/projects/p.jsonl", ".claude.json", ".codex/auth.json", ".gemini/oauth.json", ".grok/auth.json", ".config/opencode/x", ".local/share/opencode/auth.json", ".git-credentials", ".gitconfig.lock", ".config/gh/hosts.yml", ".cache/x", ".npm/x", ".cargo/registry/x", "go/pkg/x", ".config/google-chrome/Default/Cookies", ".Xauthority"];
      const goes = [".gitconfig", ".npmrc", ".cargo/credentials.toml", ".config/gcloud/token", ".local/bin/mine", ".claims"];
      expect(await at.run("1.1", [...left, ...goes].map((path) => `mkdir -p $(dirname ${path}); echo x > ${path}`).join("\n"))).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(goes.toSorted());
    });

    test("small things go first, so a large one can't push a sign-in out; what is too much stays, by name", async () => {
      const at = await homely("true", { bytes: 3 << 20, things: 200 });
      at.join();
      expect(await at.run("1.1", file(".local/share/big/a", 2 << 20))).toEqual({ stays: undefined, said: "" });
      expect(await at.run("1.2", `${file("clone/a", 2 << 20)}; ${file(".local/share/big/b", 900_000)}; echo k > .netrc; echo t > .local/bin`)).toEqual({ stays: [`${HOME}/clone`], said: `fleetd: ${HOME} stays: ${HOME}/clone\n` });
      expect(at.has()).toEqual([".local/bin", ".local/share/big/a", ".local/share/big/b", ".netrc"]);
      // Many files count as much as large ones, and what is there already gives way to a sign-in too.
      expect(await at.run("1.3", `mkdir many; cd many; touch $(seq 250); cd ..; ${file(".aws/credentials", 100)}`)).toEqual({ stays: [`${HOME}/clone`, `${HOME}/many`], said: `fleetd: ${HOME} stays: ${HOME}/many\n` });
      expect(at.has()).toEqual([".aws/credentials", ".local/bin", ".local/share/big/a", ".local/share/big/b", ".netrc"]);
      // A place opened again knows of it.
      await at.place.close();
      await at.open(at.options);
      at.join();
      expect(await at.run("1.4", "rm -r many clone; echo x > x")).toEqual({ stays: undefined, said: "" });
    });

    test("what a new disk came with is no news, and isn't taken away; a thing of it that changed goes whole", async () => {
      const at = await homely("echo rc > .bashrc; mkdir -p .config/tool .nvm; echo 1 > .config/tool/a; echo 2 > .config/tool/b; echo n > .nvm/n");
      at.join();
      await at.run("1.1", "true");
      expect(at.has()).toEqual([]);
      expect(readFileSync(join(at.home, ".bashrc"), "utf8")).toBe("rc\n");
      await at.run("1.2", "echo 3 > .config/tool/b; rm .bashrc");
      expect(at.has()).toEqual([".config/tool/a", ".config/tool/b"]);
      at.at.keeper.edit({ [`${HOME}/.nvm/n`]: "theirs" });
      await at.run("1.3", "cat .nvm/n > got");
      expect(at.record.text(`${HOME}/got`)).toBe("theirs");
    });

    test("a keeper that doesn't name it hears nothing of it, and the next one that does gets all but what came", async () => {
      const at = await homely("echo rc > .bashrc");
      at.join(["/tmp"]);
      expect(await at.run("1.1", "echo k > .netrc; echo in > src/bot/in")).toEqual({ stays: undefined, said: "" });
      expect(at.has()).toEqual(["src/bot/in"]);
      at.join();
      await at.run("1.2", "true");
      expect(at.has()).toEqual([".netrc", "src/bot/in"]);
    });

    test("the way to the bot's folder can't be taken away by a lot", async () => {
      const at = await homely();
      at.join();
      let closed = false;
      const [a, b] = link();
      at.place.join(b);
      a.listen({ bytes: () => {}, closed: () => void (closed = true) });
      a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 99, disk: "d1", us: 0, own: 0, also: [HOME] }));
      a.send(encode({ t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries: [{ path: `${HOME}/src`, kind: "gone", size: 0 }] }));
      await waitFor(() => closed, 5_000, "the link to end");
      expect(existsSync(at.work)).toBe(true);
    });
  });

  test("goes through no link that somebody puts in the place of a folder", async () => {
    const at = await setup();
    const outside = join(at.dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "x"), "theirs");
    at.join();
    at.keeper.edit({ [at.file("d/x")]: "1" });
    at.begin("1.1", `rm -r d; ln -s ${outside} d; ln -s ${outside} e; echo in > e/made`);
    await at.end("1.1");
    at.keeper.edit({ [at.file("d/x")]: "2", [at.file("e/y")]: "3" });
    at.begin("1.2", "cat d/x e/y; ls e");
    await at.end("1.2");
    expect(at.record.output("1.2")[0]).toBe("23y\n");
    expect([readFileSync(join(outside, "x"), "utf8"), existsSync(join(outside, "y"))]).toEqual(["theirs", false]);
  });

  test("reads and writes nothing outside while a command swaps a folder for a link again and again", async () => {
    const at = await setup();
    const outside = join(at.dir, "outside");
    const names = ["0", "1", "2", "3", "4"];
    mkdirSync(outside);
    for (const name of names) writeFileSync(join(outside, name), "theirs");
    at.join();
    at.edit({ [at.file("d/0")]: "ours", [at.file("l")]: "ours" });
    const swap = `echo $((i += 1)) > d/$((i % 5)); mkdir -p d/$i; mv d e; ln -s ${outside} d; rm d; mv e d; rmdir d/$i`;
    at.begin("1.1", `exec 2>/dev/null; rm l; ln -s ${outside}/0 l; echo > ready; i=0; while :; do ${swap}; done`, { timeoutMs: 1_500 });
    await waitFor(() => existsSync(at.file("ready")), 5_000);
    for (let i = 0; !at.op("1.1").end; i++) {
      at.edit({ [at.file(`d/${i % 5}`)]: `ours ${i}`, [at.file(`d/new${i}/f`)]: `${i}`, [at.file(`d/${(i + 1) % 5}`)]: null, [at.file("l")]: `${i}` });
      await Bun.sleep(1);
    }
    expect(at.op("1.1").end!.limit).toBe("time");
    expect(readdirSync(outside).toSorted()).toEqual(names);
    for (const name of names) expect(readFileSync(join(outside, name), "utf8")).toBe("theirs");
    // Whatever stands, all have the same.
    await alike(at);
    expect(at.copy.heard.size).toBeGreaterThan(3);
    expect(at.copy.heard).not.toContain("theirs");
  }, 20_000);

  test.each(["../x", "d/../../x", "/etc/x", "./x", "d//x", ""])("takes no file named %p", async (name) => {
    const at = await setup();
    const [a, b] = link();
    at.place.join(b);
    let closed = false;
    a.listen({ bytes: () => {}, closed: () => void (closed = true) });
    a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
    const path = name.startsWith("/") ? name : `${at.work}/${name}`;
    a.send(encode({ t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries: [{ path, kind: "file", mode: 0o644, mtime: 1, size: 1 }] }, new Uint8Array(1)));
    await waitFor(() => closed, 5_000);
    expect([readdirSync(at.work), existsSync(join(at.dir, "x"))]).toEqual([[], false]);
  });

  test("opens no pipe, which would let go of whoever waits on it", async () => {
    const at = await setup();
    at.join();
    at.begin("1.1", "mkfifo p; (echo x > p; echo > opened) & sleep 0.5; echo ok > ok; rm p; kill $!");
    expect(await at.end("1.1")).toMatchObject(OK);
    await at.gate();
    expect([at.has("ok"), at.has("p"), at.has("opened")]).toEqual(["ok\n", undefined, undefined]);
    expect(tree(at.work).map(([path]) => path)).toEqual(["ok"]);
  });

  test("a file stays one though the other side made a folder of it twice, once before it heard and once after", async () => {
    const at = await setup();
    at.edit({ [at.file("d/b")]: "b" });
    let lots = 0;
    // The first comes only after the next message, and none after it.
    at.join((head, to) => (to === 0 && head.t === "lot" ? (lots++ ? "drop" : "late") : undefined));
    at.begin("1.1", "echo file > d/a; sleep 60 & wait");
    await waitFor(() => lots > 0, 5_000);
    at.edit({ [at.file("d/a/x")]: "1" });
    await waitFor(() => at.has("d/a") === "file\n", 5_000);
    at.edit({ [at.file("d/a/x")]: "2" });
    await waitFor(() => at.record.refused.size === 2, 5_000);
    at.join();
    await alike(at);
    expect(at.read("d/a")).toBe("file\n");
  });

  // What a command did in the moment between the last look and our own step, which a test can only be sure to hit from inside.
  for (const [what, step, ready, act, edit, there, then] of [
    ["a folder moved to where ours makes one", "make", { "x/theirs": "t" }, (at) => renameSync(at("x"), at("d")), { "d/ours": "o" }, { "d/theirs": "t", "d/ours": "o" }],
    ["a folder moved to where ours puts a file", "put", { "x/theirs": "t" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { "d/theirs": "t" }],
    ["a file moved to where ours puts one", "put", { x: "t" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { d: "t" }],
    ["a file moved over one that ours puts anew", "put", { x: "t", d: "old" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { d: "t" }],
    ["a file written to that ours puts anew", "put", { d: "old" }, (at) => appendFileSync(at("d"), " more"), { d: "o" }, { d: "old more" }],
    ["a file made in a folder that ours puts a file for", "put", { "d/old": "old" }, (at) => writeFileSync(at("d/theirs"), "t"), { d: "o" }, { "d/old": "old", "d/theirs": "t" }],
    ["a file made in a folder that ours removes", "clear", { "d/old": "old" }, (at) => writeFileSync(at("d/theirs"), "t"), { d: null }, { "d/old": "old", "d/theirs": "t" }],
    ["a file written to deep in a folder that ours removes", "clear", { "d/e/f/old": "old" }, (at) => appendFileSync(at("d/e/f/old"), " more"), { d: null }, { "d/e/f/old": "old more" }],
    ["a file moved over one that ours removes", "clear", { x: "t", d: "old" }, (at) => renameSync(at("x"), at("d")), { d: null }, { d: "t" }],
    // And once more while that is out of its place, to be looked at.
    ["a file moved over one that ours puts anew, and another over ours,", "put", { x: "t", y: "u", d: "old" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { d: "u", "d.1": "t" }, (at) => renameSync(at("y"), at("d"))],
    ["a file moved over one that ours puts anew, and ours removed,", "put", { x: "t", d: "old" }, (at) => renameSync(at("x"), at("d")), { d: "o" }, { d: "t" }, (at) => rmSync(at("d"))],
    ["a file moved over one that ours puts anew, and its folder moved,", "put", { x: "t", "e/d": "old" }, (at) => renameSync(at("x"), at("e/d")), { "e/d": "o" }, { "f/d": "t" }, (at) => renameSync(at("e"), at("f"))],
    ["a file moved over one that ours puts anew, and its folder removed,", "put", { x: "t", "e/d": "old" }, (at) => renameSync(at("x"), at("e/d")), { "e/d": "o" }, { "e/d": "t" }, (at) => rmSync(at("e"), { recursive: true })],
    ["a file written to that ours removes, and another moved there,", "clear", { y: "u", d: "old" }, (at) => appendFileSync(at("d"), " more"), { d: null }, { d: "u", "d.1": "old more" }, (at) => renameSync(at("y"), at("d"))],
    ["a file written to that ours removes, and its folder moved,", "clear", { "e/d": "old" }, (at) => appendFileSync(at("e/d"), " more"), { "e/d": null }, { "f/d": "old more" }, (at) => renameSync(at("e"), at("f"))],
    ["a file written to that ours removes, and a file in its folder's place,", "clear", { y: "u", "e/d": "old" }, (at) => appendFileSync(at("e/d"), " more"), { "e/d": null }, { e: "u", "e.1/d": "old more" }, (at) => (rmSync(at("e"), { recursive: true }), renameSync(at("y"), at("e")))],
    ["a file with the longest of names that ours removes, written to, and another moved there,", "clear", { y: "u", [LONG]: "old" }, (at) => appendFileSync(at(LONG), " more"), { [LONG]: null }, { [LONG]: "u", [`${SHORTER}.1`]: "old more" }, (at) => renameSync(at("y"), at(LONG))],
    ["a file with a hundred beside it that ours removes, written to, and another moved there,", "clear", { ...HUNDRED, y: "u", d: "old" }, (at) => appendFileSync(at("d"), " more"), { d: null }, { ...HUNDRED, d: "u", "d.101": "old more" }, (at) => renameSync(at("y"), at("d"))],
  ] as [string, "make" | "put" | "clear", Record<string, string>, (at: (name: string) => string) => void, Record<string, string | null>, Record<string, string>, ((at: (name: string) => string) => void)?][]) {
    test(`${what} in that very moment isn't lost`, async () => {
      const at = await setup();
      at.join();
      const named = (files: Record<string, string | null>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [at.file(name), text]));
      at.edit(named(ready));
      await at.gate();
      const spy = Tree.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const own = spy[step]!;
      done.push(() => (spy[step] = own));
      let acted = 0;
      spy[step] = function (this: unknown, ...args) {
        if (!acted++) act(at.file);
        return own.apply(this, args);
      };
      const { known } = Files.prototype;
      done.push(() => (Files.prototype.known = known));
      let looked = 0;
      Files.prototype.known = function (...args) {
        if (!looked++) then?.(at.file);
        return known.apply(this, args);
      };
      at.edit(named(edit));
      await waitFor(() => acted > 0 && at.record.us === at.record.lot, 5_000, "the edit to be answered");
      const files = tree(at.work).filter(([, kind]) => kind === "file").map(([name]) => [name, at.read(name)]);
      expect(Object.fromEntries(files)).toEqual(there);
      await alike(at);
    });
  }

  // The helper is killed while what it took from its place is still to be looked at. What a command did there comes first
  // again, and nothing that isn't is made of what the record knows.
  for (const [what, ready, dies, edit, there] of [
    ["a file moved to where ours puts one", { x: "t", d: "old" }, { step: "put", acts: [["mv", "x", "d"]] }, { d: "o" }, { d: "t" }],
    ["one of two files moved to where ours puts one", { x: "t", y: "u", d: "old" }, { step: "put", acts: [["mv", "x", "d"]], then: [["mv", "y", "d"]] }, { d: "o" }, { d: "u", "d.1": "t" }],
    ["a folder moved to where ours puts a file", { "x/theirs": "t" }, { step: "put", acts: [["mv", "x", "d"]] }, { d: "o" }, { "d/theirs": "t" }],
    ["a file moved to where ours removes one", { x: "t", d: "old" }, { step: "clear", acts: [["mv", "x", "d"]] }, { d: null }, { d: "t" }],
    ["a file moved into a folder that ours removes", { x: "t", "d/e/old": "old" }, { step: "clear", acts: [["mv", "x", "d/e/x"]] }, { d: null }, { "d/e/old": "old", "d/e/x": "t" }],
    ["a file of a folder that is gone by then", { x: "t", "e/d": "old" }, { step: "clear", acts: [["mv", "x", "e/d"]], then: [["rm", "-r", "e"]] }, { "e/d": null }, { "e/d": "t" }],
    ["one of two files moved to where one with the longest of names is removed", { x: "t", y: "u", [LONG]: "old" }, { step: "clear", acts: [["mv", "x", LONG]], then: [["mv", "y", LONG]] }, { [LONG]: null }, { [LONG]: "u", [`${SHORTER}.1`]: "t" }],
    ["nothing where ours puts a file", { d: "old" }, { step: "put", acts: [] }, { d: "o" }, { d: "o" }],
    ["nothing where ours removes a folder", { "d/e/old": "old", x: "t" }, { step: "clear", acts: [] }, { d: null }, { x: "t" }],
  ] as [string, Record<string, string>, Dies, Record<string, string | null>, Record<string, string>][]) {
    test(`a helper killed in that very moment loses ${what}`.replace("loses nothing", "changes nothing").replace("loses", "doesn't lose"), async () => {
      const at = await setup();
      at.join();
      const named = (files: Record<string, string | null>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [at.file(name), text]));
      at.edit(named(ready));
      await at.gate();
      await at.place.close();
      const helper = await at.helper(dies);
      at.join();
      at.edit(named(edit));
      await helper.exited;
      expect(helper.signalCode).toBe("SIGKILL");
      await at.helper();
      at.join();
      await waitFor(() => at.record.us === at.record.lot, 5_000, "the edit to be answered");
      await alike(at);
      const files = tree(at.work).filter(([, kind]) => kind === "file").map(([name]) => [name, at.read(name)]);
      expect(Object.fromEntries(files)).toEqual(there);
    });
  }

  // The disk is full, say, just when what was taken from its place is looked at. The lot comes again, and then another one.
  for (const [what, act, edit, there] of [
    ["a file put in the place of a folder stays", undefined, { d: "o" }, { d: "o", z: "z2" }],
    ["a folder that was removed stays away", undefined, { d: null }, { z: "z2" }],
    ["a file made in a folder that ours removes isn't lost", (at) => writeFileSync(at("d/e/theirs"), "t"), { d: null }, { "d/e/old": "old", "d/e/theirs": "t", z: "z2" }],
  ] as [string, ((at: (name: string) => string) => void) | undefined, Record<string, string | null>, Record<string, string>][]) {
    test(`${what} when that failed halfway`, async () => {
      const at = await setup();
      at.join();
      const named = (files: Record<string, string | null>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [at.file(name), text]));
      at.edit(named({ "d/e/old": "old", z: "z" }));
      await at.gate();
      const { clear } = Tree.prototype;
      const { known } = Files.prototype;
      done.push(() => ((Tree.prototype.clear = clear), (Files.prototype.known = known)));
      let acted = 0;
      Tree.prototype.clear = function (...args) {
        if (!acted++) act?.(at.file);
        return clear.apply(this, args);
      };
      let failed = 0;
      Files.prototype.known = function (...args) {
        if (!failed++) throw new Error("database or disk is full");
        return known.apply(this, args);
      };
      at.edit(named(edit));
      await waitFor(() => failed > 0, 5_000);
      at.join();
      await waitFor(() => at.record.us === at.record.lot, 5_000, "the edit to be answered");
      at.edit(named({ z: "z2" }));
      await waitFor(() => at.record.us === at.record.lot, 5_000, "the next one to be answered");
      await alike(at);
      const files = tree(at.work).filter(([, kind]) => kind === "file").map(([name]) => [name, at.read(name)]);
      expect(Object.fromEntries(files)).toEqual(there);
      expect(readdirSync(join(at.options.state, "bin")).filter((name) => name === "taken")).toEqual([]);
    });
  }

  test("what stays though its removal was refused refuses only once that is said again", async () => {
    const at = await setup();
    at.join();
    at.edit({ [at.file("d/a")]: "a", [at.file("d/b")]: "b" });
    at.begin("1.1", "echo new > d/x; echo ok > ok; sleep 60 & wait");
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("ok")), 5_000);
    await Bun.sleep(400);
    // Nobody changed the second there, and nothing of ours says so by then.
    at.edit({ [at.file("d")]: null, [at.file("d/b")]: "edited" });
    await waitFor(() => at.record.us === at.record.lot, 5_000);
    expect([...at.record.refused.values()]).toEqual([[at.file("d")]]);
    expect(at.read("d/b")).toBe("edited");
    // Our next lot has said all of it, and was lost: from here on it does.
    at.edit({ [at.file("d/a")]: "edited" });
    await waitFor(() => at.record.refused.size === 2, 5_000);
    at.join();
    await alike(at);
    expect(tree(at.work).map(([path]) => path)).toEqual(["d", "d/a", "d/b", "d/x", "ok"]);
  });

  // As this test's own user, whose rights are all there is. With another's to go by, test/hands-root.ts has more.
  test.skipIf(process.getuid?.() === 0)("names what can't be read, once, and brings it back when it can", async () => {
    const at = await setup();
    at.join();
    at.edit({ [at.file("known/deep/a")]: "a", [at.file("still")]: "still" });
    await at.gate();
    done.push(() => Bun.spawnSync(["chmod", "-R", "u+rwX", at.work]));
    at.begin("1.1", "echo f > f; mkdir -p new/e; echo x > new/e/x; echo changed > known/deep/a; chmod 000 f still new known; printf said >&2");
    expect(await at.end("1.1")).toEqual(OK);
    expect(at.record.output("1.1")).toEqual(["", `said\nfleetd: can't be read, so not brought back: ${["f", "known", "new"].map(at.file).join(", ")}\n`]);
    expect([at.has("f"), at.has("known/deep/a"), at.has("still"), at.has("new/e/x")]).toEqual([undefined, "a", "still", undefined]);
    // An edit can't get there either, and what is there stands.
    at.edit({ [at.file("known/deep/b")]: "b", [at.file("known/deep/a")]: null, [at.file("ok")]: "ok" });
    at.begin("1.2", "cat ok", { edits: { after: at.record.lot, to: at.record.lot } });
    expect(await at.end("1.2")).toEqual(OK);
    expect([...at.record.refused.values()]).toEqual([[at.file("known/deep/b"), at.file("known/deep/a")]]);
    at.begin("1.3", "chmod 600 f; chmod 700 new known");
    expect(await at.end("1.3")).toEqual(OK);
    // Which is said, as the record has it gone.
    expect([at.record.output("1.2"), at.record.output("1.3")]).toEqual([["ok", `fleetd: can't be read, so not brought back: ${at.file("known")}\n`], ["", ""]]);
    expect([at.has("f"), at.has("known/deep/a"), at.has("new/e/x")]).toEqual(["f\n", "changed\n", "x\n"]);
    at.begin("1.4", "chmod 600 still");
    await at.end("1.4");
    await alike(at);
  });

  test("a folder that went and was made again doesn't take a file of who hadn't heard", async () => {
    const at = await setup();
    at.join();
    at.edit({ [at.file("d/a")]: "a", [at.file("ok")]: "" });
    at.begin("1.1", "rm -r d ok; sleep 0.5; mkdir d; echo b > d/b; sleep 60 & wait");
    at.join((head, to) => (to === 0 && head.t === "lot" ? "drop" : undefined));
    await waitFor(() => existsSync(at.file("d/b")), 5_000);
    at.edit({ [at.file("d/y")]: "y" });
    await waitFor(() => at.record.refused.size > 0, 5_000);
    expect([...at.record.refused.values()]).toEqual([[at.file("d/y")]]);
    at.join();
    await alike(at);
    expect(tree(at.work).map(([path]) => path)).toEqual(["d", "d/b"]);
  });

  test("takes no lot with a path outside, and what the disk was made with is no change", async () => {
    const at = await setup();
    await at.place.close();
    rmSync(at.options.state, { recursive: true });
    at.write("cloned", "from elsewhere");
    await at.open({ base: 5 });
    Object.assign(at.record, { line: 5, lot: 5, us: 5 });
    at.join();
    at.begin("1.1", "cat cloned; echo x > x");
    await at.end("1.1");
    expect([at.record.output("1.1")[0], ...at.record.files.keys()]).toEqual(["from elsewhere", at.file("x")]);
    at.keeper.edit({ [join(at.dir, "state/state.sqlite")]: "" });
    await Bun.sleep(100);
    at.join();
    at.begin("1.2", "echo x");
    await Bun.sleep(200);
    expect([at.op("1.2").end, at.record.us]).toEqual([undefined, 5]);
  });

  test("its own writing doesn't come back as changes", async () => {
    const at = await setup();
    at.join();
    for (let i = 0; i < 5; i++) at.keeper.edit({ [at.file("a/b")]: `${i}`, [at.file(`a/c${i}`)]: "c", [at.file(`a/c${i - 1}`)]: null });
    at.begin("1.1", "ls a; sleep 0.5");
    await at.end("1.1");
    expect([at.record.output("1.1")[0], at.record.own]).toEqual(["b\nc4\n", 0]);
  });

  test("sets the variables whose values no message holds, or says which it lacks", async () => {
    const at = await setup();
    await at.place.close();
    await at.open({ secret: (name) => (name === "KEY" ? "value" : undefined) });
    at.join();
    at.begin("1.1", "echo $KEY; echo two >&2; echo three", { secrets: ["KEY"], merge: true });
    await at.end("1.1");
    expect(at.record.output("1.1")).toEqual(["value\ntwo\nthree\n", ""]);
    at.begin("1.2", "echo", { secrets: ["OTHER"] });
    expect((await at.end("1.2")).result).toEqual({ how: "not run", why: "OTHER isn't known here" });
    at.begin("1.3", "echo", { cwd: at.file("none") });
    expect((await at.end("1.3")).result).toMatchObject({ how: "not run" });
    expect(at.ran()).toEqual(["1.1"]);
  });

  test("answers the newest keeper only", async () => {
    const at = await setup();
    at.join();
    at.keeper = new FakeKeeper(at.record);
    at.join();
    at.begin("1.1", "echo x");
    await at.end("1.1");
    const [a, b] = link();
    at.place.join(b);
    const said: unknown[] = [];
    const reader = new Reader(keeperward);
    a.listen({ bytes: (chunk) => said.push(...reader.push(chunk).map((m) => m.message)), closed: () => said.push("closed") });
    a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 }));
    await waitFor(() => said.length > 1, 5_000);
    expect(said).toEqual([{ t: "refused", why: "holder" }, "closed"]);
    at.begin("1.2", "echo y");
    expect(await at.end("1.2")).toMatchObject(OK);
  });

  test.each([false, true])("ends as the record has it whatever a bad link does while both sides change the same files, the helper killed as well: %p", async (kills) => {
    console.log(`the random runs are SEED=${SEED} SEEDS=${SEEDS}`);
    for (let seed = SEED; seed < SEED + SEEDS; seed++) {
      let state = seed;
      const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
      const pick = (n: number) => Math.floor(random() * n);
      const bad: Faults = () => (random() < 0.1 ? (["drop", "repeat", "late", "cut"] as const)[pick(4)] : undefined);
      const at = await setup();
      if (kills) await at.place.close();
      let helper = kills ? await at.helper() : undefined;
      const folder = () => `d${pick(3)}${random() < 0.3 ? `/${pick(4)}` : ""}`;
      const some = () => `${folder()}/${pick(4)}`;
      for (let n = 1; n <= 8; n++) {
        if (random() < 0.2) at.keeper = new FakeKeeper(at.record);
        at.join(bad);
        at.edit({ [at.file(some())]: `edit ${n}`, [at.file(random() < 0.2 ? folder() : some())]: random() < 0.5 ? null : `edit ${n}b` });
        const act = Array.from({ length: 8 }, () => {
          const [a, b, d] = [some(), some(), folder()];
          const acts = [
            `mkdir -p ${d}`,
            `echo ${n} > ${a}`,
            `rm -rf ${d}`,
            `mv ${a} ${b}`,
            `mv ${d} ${folder()}`,
            `rm -f ${a}`,
            `sleep 0.0${pick(9)}`,
            `echo ${n} >> ${a}`,
            `head -c ${pick(300_000)} /dev/zero >> ${a}`,
            `ln -s ${at.file(folder())} ${a}`,
            `chmod 7${pick(8)}0 ${d}`,
            `chmod 7${pick(8)}0 ${a}`,
            `touch -c ${b}`,
            `cp -r ${d} ${b}`,
          ];
          return acts[pick(acts.length)];
        }).join("; ");
        at.begin(`1.${n}`, `exec 2>/dev/null; ${act}; true`);
        await Bun.sleep(pick(120));
        if (random() < 0.5) at.join(bad);
        if (helper && random() < 0.4) {
          helper.kill("SIGKILL");
          await helper.exited;
          helper = await at.helper();
        }
      }
      for (let i = 0; i < 2; i++) {
        at.join();
        for (let n = 1; n <= 8; n++) await at.end(`1.${n}`);
      }
      await alike(at, { seed });
      expect({ seed, ran: new Set(at.ran()).size }).toEqual({ seed, ran: at.ran().length });
      if (process.env.STATS) console.log(seed, at.record.own, [...at.record.refused.values()].map((r) => r.length).join(), [...at.record.ops.values()].map((o) => o.end?.result.how).join());
      await tidy();
    }
  }, SEEDS * 15_000);
});

/** Both sides have the same, and so has a new disk filled from the record. */
async function alike(at: Awaited<ReturnType<typeof setup>>, what: object = {}): Promise<void> {
  await at.gate();
  const record = at.copy.tree();
  expect({ ...what, there: tree(at.work) }).toEqual({ ...what, there: record });
  const b = await setup({}, "d2", at.work);
  const [mine, its] = link();
  b.place.join(its);
  let us = 0;
  const reader = new Reader(keeperward);
  mine.listen({ closed: () => {}, bytes: (chunk) => reader.push(chunk).forEach(({ message: m }) => m.t === "got" && m.last && (us = m.no)) });
  mine.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "d2", us: 0, own: 0 }));
  for (const { message, data } of at.copy.lot()) mine.send(encode(message, data));
  await waitFor(() => us === 1, 5_000, "the new disk to have everything");
  expect({ ...what, filled: tree(b.work) }).toEqual({ ...what, filled: record });
}

/** A second place, and a keeper that only passes the first one's lots on to it. `step` ends once all changes up to now are there. */
async function relay(from: Place) {
  // The same paths for both, in folders of their own.
  const b = await setup({}, "d2", from.options.files[0]!.path);
  const ends = [from, b.place].map((place) => {
    const [mine, its] = link();
    place.join(its);
    return mine;
  });
  let gates = 0;
  let seen = { bytes: 0, same: [] as string[] };
  let own = 0;
  let us = 0;
  let through = 0;
  const say = (i: 0 | 1, m: Placeward, data?: Uint8Array) => ends[i]!.send(encode(m, data));
  ends.forEach((end, i) => {
    const reader = new Reader(keeperward);
    end.listen({
      closed: () => {},
      bytes: (chunk) => {
        for (const { message: m, data } of reader.push(chunk)) {
          if (m.t === "gated") through = m.n;
          if (m.t === "got" && m.last) us = m.no;
          if (m.t !== "lot") continue;
          if (i === 1) throw new Error("the second place changed something");
          seen.bytes += data.length;
          seen.same.push(...m.entries.filter((e) => e.kind === "same").map((e) => e.path));
          say(1, { ...m, seen: 0 }, data);
          if (m.last) for (const piece of answer({ no: (own = m.no), after: m.after }, [])) say(0, piece);
        }
      },
    });
  });
  say(0, { t: "hello", protocol: PROTOCOL, holder: 1, disk: "d1", us: 0, own: 0 });
  say(1, { t: "hello", protocol: PROTOCOL, holder: 1, disk: "d2", us: 0, own: 0 });
  return {
    b,
    async step() {
      seen = { bytes: 0, same: [] };
      const n = ++gates;
      say(0, { t: "gate", n });
      await waitFor(() => through === n && us === own, 20_000, "the changes to be there");
    },
    sent: () => seen,
  };
}
