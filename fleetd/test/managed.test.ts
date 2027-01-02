import { describe, expect, test } from "bun:test";
import { driverward, serviceward } from "../src/shared/managed/driver.ts";
import { answer, type Got, meets, named, owner, take, under } from "../src/shared/managed/files.ts";
import { type Begin, fresh, keeperward, placeward } from "../src/shared/managed/operation.ts";
import { FIRST_STAY_MS, PERMIT_MS, poolward, REPLACE_AFTER_MS, SAID_CHARS, serverward } from "../src/shared/managed/server.ts";
import { BadMessage, encode, LIMITS, OtherProtocol, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { type Fault, type FakeCommand, FakeDisk, FakeKeeper, FakePlace, FakePool, FakeRecord, FakeServer, type Faults, link } from "./fake-managed.ts";

const NONE = new Uint8Array(0);
const bytes = (s: string) => new TextEncoder().encode(s);

/** Joins the two ends anew, on a link with these faults. */
function join(keeper: FakeKeeper, place: FakePlace, faults?: Faults): void {
  const [a, b] = link(faults);
  place.join(b);
  keeper.join(a);
}
function pair(command?: (c: FakeCommand) => void, entriesAPiece?: number) {
  const disk = new FakeDisk("disk-1");
  const record = new FakeRecord("disk-1");
  return { disk, record, place: new FakePlace(disk, command, { entriesAPiece }), keeper: new FakeKeeper(record, { entriesAPiece }) };
}
/** One fault, for the first message of this kind. */
const once = (t: string, fault: Fault): Faults => {
  let done = false;
  return (head) => (!done && head.t === t && (done = true) ? fault : undefined);
};
const hello = (c: FakeCommand) => {
  c.write(1, "hello ");
  c.write(2, "oops");
  c.write(1, "world");
  c.change("/work/made", "by the command");
  c.exit(3);
};

describe("an operation", () => {
  test("runs, passes on its output and files, and is let go once saved", () => {
    const { disk, record, place, keeper } = pair(hello);
    keeper.edit({ "/work/a": "1" });
    join(keeper, place);
    keeper.begin("1.1", ["make"]);
    expect(record.ops.get("1.1")!.end!.result).toEqual({ how: "exit", code: 3 });
    expect(record.output("1.1")).toEqual(["hello world", "oops"]);
    expect(disk.text("/work/a")).toBe("1");
    expect(record.text("/work/made")).toBe("by the command");
    expect(disk.ops.get("1.1")!.saved).toBe(true);
    expect([...disk.lots]).toEqual([]);
  });

  // Every message of the whole exchange, with each thing that can happen to it.
  for (const fault of ["drop", "repeat", "late", "cut"] as const) {
    test(`runs once and loses nothing with any one message ${{ drop: "lost", repeat: "repeated", late: "late", cut: "cut off" }[fault]}`, () => {
      let hit = 0;
      let seen = 0;
      while (seen >= hit) {
        hit++;
        seen = 0;
        const { disk, record, place, keeper } = pair((c) => {
          if (c.input() === "" && !c.signals().length) c.write(1, "ready ");
          if (c.closed() && c.signals().length === 2) {
            c.write(1, c.input());
            c.write(2, c.signals().join());
            c.change("/work/made", c.input());
            c.exit();
          }
        }, 1);
        const [a, b] = link(() => (++seen === hit ? fault : undefined));
        keeper.edit({ "/work/a": "1", "/work/b": "2" });
        place.join(b);
        keeper.join(a);
        keeper.begin("1.1", ["cat"], { input: true });
        keeper.input("1.1", "one ");
        keeper.signal("1.1", "SIGWINCH");
        keeper.input("1.1", "two", true);
        keeper.signal("1.1", "80x24");
        for (let i = 0; i < 2; i++) join(keeper, place);
        expect({ hit, ran: place.ran }).toEqual({ hit, ran: ["1.1"] });
        expect(record.ops.get("1.1")!.end!.result).toEqual({ how: "exit", code: 0 });
        expect(record.output("1.1")).toEqual(["ready one two", "SIGWINCH,80x24"]);
        expect(record.text("/work/made")).toBe("one two");
        expect(disk.text("/work/b")).toBe("2");
        expect(disk.ops.get("1.1")!.saved).toBe(true);
      }
      expect(hit).toBeGreaterThan(15);
    });
  }

  test("runs once and loses nothing whatever a bad link does", () => {
    for (let seed = 1; seed <= 300; seed++) {
      // A small generator, so that a seed that fails fails again.
      let state = seed;
      const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
      const bad: Faults = () => (random() < 0.25 ? (["drop", "repeat", "late", "cut"] as const)[Math.floor(random() * 4)] : undefined);
      const { disk, record, keeper: first, ...rest } = pair(undefined, 2);
      let { place } = rest;
      let keeper = first;
      const command = (c: FakeCommand) => {
        if (!c.closed()) return;
        c.write(1, `${c.begin.op}:${c.input()}`);
        c.change(`/work/${c.begin.op}`, c.input());
        c.exit();
      };
      place = new FakePlace(disk, command, { entriesAPiece: 2 });
      for (let n = 1; n <= 6; n++) {
        join(keeper, place, bad);
        keeper.edit({ [`/work/in${n}`]: `${n}`, "/work/x": `${n}`, "/work/y": n % 2 ? "odd" : null });
        keeper.begin(`1.${n}`, ["run"], { input: true });
        keeper.input(`1.${n}`, "some ");
        if (random() < 0.3) keeper = new FakeKeeper(record, { entriesAPiece: 2 });
        if (random() < 0.5) join(keeper, place, bad);
        keeper.input(`1.${n}`, "input", true);
      }
      for (let i = 0; i < 3; i++) join(keeper, place);
      expect({ seed, ran: place.ran.toSorted() }).toEqual({ seed, ran: ["1.1", "1.2", "1.3", "1.4", "1.5", "1.6"] });
      for (const op of place.ran) expect([seed, record.output(op)[0]]).toEqual([seed, `${op}:some input`]);
      expect([...disk.files].toSorted()).toEqual([...record.files].toSorted());
      expect(record.owner()).toBe("box");
    }
  });

  test("goes on through a break, its output from the last piece received", () => {
    const { disk, record, place, keeper } = pair();
    join(keeper, place);
    keeper.begin("1.1", ["serve"]);
    place.running("1.1").write(1, "one ");
    join(keeper, place, once("output", "cut"));
    place.running("1.1").write(1, "two ");
    place.running("1.1").write(1, "three");
    expect(record.output("1.1")[0]).toBe("one ");
    const from: unknown[] = [];
    join(keeper, place, (head) => void (head.t === "output" && from.push(head.at)));
    expect(from).toEqual([4]);
    place.running("1.1").exit();
    expect(record.output("1.1")[0]).toBe("one two three");
    expect(place.ran).toEqual(["1.1"]);
    expect(disk.ops.get("1.1")!.saved).toBe(true);
  });

  test("is never run again once saved, and its name is no other command's", () => {
    const { place, keeper, record } = pair(hello);
    join(keeper, place);
    keeper.begin("1.1", ["make"]);
    const { begin } = record.ops.get("1.1")!;
    const [a, b] = link();
    const answers: unknown[] = [];
    place.join(b);
    const reader = new Reader(keeperward);
    a.listen({ bytes: (chunk) => answers.push(...reader.push(chunk).map((f) => f.message)), closed: () => {} });
    a.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: "disk-1", us: 9, own: 9 }));
    answers.length = 0;
    a.send(encode(begin));
    a.send(encode({ ...begin, argv: ["other"] }));
    a.send(encode({ ...begin, op: "1.2", disk: "disk-2" }));
    a.send(encode({ t: "follow", op: "1.3", from: [0, 0] }));
    expect(answers).toEqual([
      { t: "refused", why: "saved", op: "1.1" },
      { t: "refused", why: "other", op: "1.1" },
      { t: "refused", why: "disk", op: "1.2" },
      { t: "unknown", op: "1.3" },
    ]);
    expect(place.ran).toEqual(["1.1"]);
  });
});

describe("two holders", () => {
  test("the older one is refused, on its open link and on a new one", () => {
    const { disk, record, place, keeper: old } = pair();
    join(old, place);
    old.begin("1.1", ["long"]);
    const keeper = new FakeKeeper(record);
    join(keeper, place);
    old.begin("1.2", ["late"]);
    old.signal("1.1", "SIGTERM");
    expect(place.ran).toEqual(["1.1"]);
    expect(place.running("1.1").signals()).toEqual([]);

    const [a, b] = link();
    const got: unknown[] = [];
    place.join(b);
    a.listen({ bytes: (chunk) => got.push(...new Reader(keeperward).push(chunk).map((f) => f.message)), closed: () => got.push("closed") });
    const refused: unknown[] = [];
    const reader = new Reader(keeperward);
    const [c, d] = link();
    place.join(d);
    c.listen({ bytes: (chunk) => refused.push(...reader.push(chunk).map((f) => f.message)), closed: () => refused.push("closed") });
    c.send(encode({ t: "hello", protocol: PROTOCOL, holder: old.holder, disk: "disk-1", us: 0, own: 0 }));
    expect(refused).toEqual([{ t: "refused", why: "holder" }, "closed"]);
    // A link that never said hello gets nothing, whatever it asks.
    a.send(encode({ t: "signal", op: "1.1", seq: 1, name: "SIGKILL" }));
    expect(got).toEqual([]);
    expect(place.running("1.1").signals()).toEqual([]);

    // The new one still has the place, and gets what runs there.
    place.running("1.1").write(1, "done");
    place.running("1.1").exit();
    expect(record.output("1.1")[0]).toBe("done");
    expect(disk.holder).toBe(2);
  });
});

describe("a restart", () => {
  test("of the keeper joins what runs and says a lost `saved` again", () => {
    const { disk, record, place, keeper } = pair();
    join(keeper, place, once("saved", "cut"));
    keeper.begin("1.1", ["a"]);
    keeper.begin("1.2", ["b"]);
    place.running("1.1").exit();
    expect(record.ops.get("1.1")!.end).toBeDefined();
    expect(disk.ops.get("1.1")!.saved).toBeUndefined();
    join(new FakeKeeper(record), place);
    expect(disk.ops.get("1.1")!.saved).toBe(true);
    place.running("1.2").exit();
    expect(record.ops.get("1.2")!.end!.result).toEqual({ how: "exit", code: 0 });
    expect(place.ran).toEqual(["1.1", "1.2"]);
  });

  test("of the place ends what ran as unknown, keeps an end it had, and starts what never came", () => {
    const { disk, record, place, keeper } = pair((c) => c.begin.argv[0] === "quick" && c.exit(7));
    join(keeper, place, once("end", "cut"));
    keeper.begin("1.1", ["long"]);
    place.running("1.1").write(1, "half");
    place.running("1.1").change("/work/half", "written");
    keeper.begin("1.2", ["quick"]);
    keeper.begin("1.3", ["quick"]);
    place.crash();
    const again = new FakePlace(disk, place.command, { ran: place.ran });
    join(keeper, again);
    expect(record.ops.get("1.1")!.end!.result).toEqual({ how: "unknown" });
    expect(record.output("1.1")[0]).toBe("half");
    expect(record.text("/work/half")).toBe("written");
    expect(record.ops.get("1.2")!.end!.result).toEqual({ how: "exit", code: 7 });
    expect(record.ops.get("1.3")!.end!.result).toEqual({ how: "exit", code: 7 });
    expect(again.ran).toEqual(["1.1", "1.2", "1.3"]);
  });

  test("on another disk ends what had been sent as unknown, and runs only what never was", () => {
    const { record, place, keeper } = pair();
    keeper.edit({ "/work/a": "1" });
    join(keeper, place);
    keeper.begin("1.1", ["long"]);
    place.crash();
    keeper.begin("1.2", ["later"]);
    keeper.lost("disk-2");
    expect(record.ops.get("1.1")!.end!.result).toEqual({ how: "unknown" });
    expect(record.owner()).toBe("box");
    const disk = new FakeDisk("disk-2");
    const other = new FakePlace(disk, (c) => c.exit());
    join(keeper, other);
    expect(other.ran).toEqual(["1.2"]);
    expect(disk.text("/work/a")).toBe("1");
  });
});

describe("the files", () => {
  test("belong to the computer from a begin there until its end is saved and nothing of it is left", () => {
    expect(owner([])).toBe("box");
    expect(owner([{ ended: true, left: false }, { ended: false, left: false }])).toBe("computer");
    expect(owner([{ ended: true, left: true }])).toBe("computer");

    const { record, place, keeper } = pair();
    join(keeper, place, once("home", "cut"));
    keeper.begin("1.1", ["serve &"]);
    expect(record.owner()).toBe("computer");
    place.running("1.1").exit(0, { left: "running" });
    expect(record.ops.get("1.1")!.end!.left).toBe("running");
    expect(record.owner()).toBe("computer");
    // The word that it is gone is lost with the link: the next `ready` says it again, with the change before it.
    place.running("1.1").change("/work/log", "bye");
    place.home();
    expect(record.owner()).toBe("computer");
    join(keeper, place);
    expect(record.owner()).toBe("box");
    expect(record.text("/work/log")).toBe("bye");
  });

  test("a hand-over cut halfway changes nothing on either side, and is sent again", () => {
    const { disk, record, place, keeper } = pair((c) => {
      for (const n of [1, 2, 3]) c.change(`/work/out${n}`, "new");
      c.exit();
    }, 1);
    const half: Faults = (head) => (head.t === "lot" && head.piece === 1 ? "cut" : undefined);
    keeper.edit({ "/work/a": "1", "/work/b": "2" });
    join(keeper, place, half);
    keeper.begin("1.1", ["make"]);
    expect([...disk.files]).toEqual([]);
    expect(place.ran).toEqual([]);

    join(keeper, place, (head, to) => (to === 0 && head.t === "lot" && head.piece === 1 ? "cut" : undefined));
    expect(place.ran).toEqual(["1.1"]);
    expect(disk.text("/work/b")).toBe("2");
    expect([...record.files.keys()]).toEqual(["/work/a", "/work/b"]);
    expect(record.owner()).toBe("computer");

    join(keeper, place);
    expect([...record.files.keys()]).toEqual(["/work/a", "/work/b", "/work/out1", "/work/out2", "/work/out3"]);
    expect(record.owner()).toBe("box");
    expect(place.ran).toEqual(["1.1"]);
  });

  test("a file a running process changed stays as it is there, and the command after that edit isn't run", () => {
    const { disk, record, place, keeper } = pair();
    keeper.edit({ "/work/a": "1", "/work/b": "1" });
    join(keeper, place);
    keeper.begin("1.1", ["serve"]);
    place.running("1.1").change("/work/a", "the process's");
    // The answer is lost too: it comes again after the next `ready`.
    join(keeper, place, once("got", "cut"));
    keeper.edit({ "/work/a": "ours", "/work/b": "2" });
    join(keeper, place);
    expect([...record.refused.values()]).toEqual([["/work/a"]]);
    keeper.gate();
    expect([...keeper.gated]).toEqual([1]);
    expect(record.text("/work/a")).toBe("the process's");
    expect([disk.text("/work/a"), disk.text("/work/b")]).toEqual(["the process's", "2"]);

    // This side hadn't heard yet when it asked.
    place.running("1.1").change("/work/b", "the process's");
    const after = record.us;
    keeper.edit({ "/work/b": "ours" });
    keeper.begin("1.2", ["next"], { edits: { after, to: record.lot } });
    expect(record.ops.get("1.2")!.end!.result).toEqual({ how: "not run", why: "files changed there since" });
    expect(record.refused.get(record.lot)).toEqual(["/work/b"]);
    // Once it has seen that version, its edit is taken.
    keeper.gate();
    keeper.edit({ "/work/b": "ours again" });
    keeper.begin("1.3", ["next"]);
    expect(disk.text("/work/b")).toBe("ours again");
    expect(place.ran).toEqual(["1.1", "1.3"]);
  });

  test("an edit in the command box and one on the computer: the computer's stands on both, ours is in the record", () => {
    const box = pair();
    const computer = pair();
    join(box.keeper, box.place);
    join(computer.keeper, computer.place);
    computer.keeper.begin("1.1", ["serve"]);
    box.place.change("/work/a", "the program's");
    computer.place.change("/work/a", "the process's");
    // The box is asked before anything of the computer's goes there, so its edit goes first and is refused.
    box.keeper.gate();
    computer.keeper.edit({ "/work/a": box.record.text("/work/a")! });
    expect([...computer.record.refused.values()]).toEqual([["/work/a"]]);
    computer.keeper.gate();
    box.keeper.edit({ "/work/a": computer.record.text("/work/a")! });
    expect(box.disk.text("/work/a")).toBe("the process's");
    expect(computer.disk.text("/work/a")).toBe("the process's");
    expect([...box.record.refused]).toEqual([]);
  });

  test("a begin that comes long after its edit was refused still isn't run", () => {
    const { record, place, keeper } = pair();
    keeper.edit({ "/work/a": "1" });
    join(keeper, place);
    const after = record.us;
    place.change("/work/a", "the process's");
    // Our side has the refusal in its record before the begin gets there.
    join(keeper, place, once("begin", "cut"));
    keeper.edit({ "/work/a": "ours" });
    expect([...record.refused.values()]).toEqual([["/work/a"]]);
    keeper.begin("1.1", ["make"], { edits: { after, to: record.lot } });
    expect(record.ops.get("1.1")!.end).toBeUndefined();
    join(keeper, place);
    expect(record.ops.get("1.1")!.end!.result).toMatchObject({ how: "not run" });
    expect(place.ran).toEqual([]);
  });

  test("changes meet on one path, or in a folder one of them removed or replaced", () => {
    const [folder, inside] = ["/work/d", "/work/d/a"];
    expect(meets({ path: inside, kind: "file" }, { path: inside, kind: "gone" })).toBe(true);
    for (const kind of ["gone", "file", "link"] as const) {
      expect(meets({ path: folder, kind }, { path: inside, kind: "file" })).toBe(true);
      expect(meets({ path: inside, kind: "file" }, { path: folder, kind })).toBe(true);
    }
    // Made, or given other rights.
    expect(meets({ path: folder, kind: "dir" }, { path: inside, kind: "file" })).toBe(false);
    expect(meets({ path: "/work/d2", kind: "gone" }, { path: folder, kind: "gone" })).toBe(false);

    const { disk, record, place, keeper } = pair();
    keeper.edit({ "/work/d/a": "1", "/work/d/b": "1" });
    join(keeper, place);
    place.change("/work/d/a", "the process's");
    keeper.edit({ "/work/d": null });
    expect([...record.refused.values()]).toEqual([["/work/d"]]);
    keeper.gate();
    expect(disk.text("/work/d/a")).toBe("the process's");
    expect(record.text("/work/d/a")).toBe("the process's");
  });

  // What our side did to a folder, and what the place did there meanwhile: the place's stands on both, all of it.
  const start = { "/work/d/a": "1", "/work/d/b": "1" };
  const crossing: { ours: Record<string, string | null>; theirs: Record<string, string | null>; stands: Record<string, string> }[] = [
    { ours: { "/work/d": null }, theirs: { "/work/d/x": "2" }, stands: { ...start, "/work/d/x": "2" } },
    { ours: { "/work/d": "a file" }, theirs: { "/work/d/x": "2" }, stands: { ...start, "/work/d/x": "2" } },
    { ours: { "/work/d/y": "2" }, theirs: { "/work/d": null }, stands: {} },
    { ours: { "/work/d/y": "2" }, theirs: { "/work/d": "a file" }, stands: { "/work/d": "a file" } },
    { ours: { "/work/d/y": "2" }, theirs: { "/work/d": null, "/work/d/b": "2" }, stands: { "/work/d/b": "2" } },
    { ours: { "/work/d": null, "/work/d/y": "3" }, theirs: { "/work/d": "a file" }, stands: { "/work/d": "a file" } },
    { ours: { "/work/d/a": null }, theirs: { "/work/d/a": "2" }, stands: { ...start, "/work/d/a": "2" } },
    { ours: { "/work/d": null, "/work/d/a": "3" }, theirs: { "/work/d/x": "2" }, stands: { "/work/d/a": "3", "/work/d/b": "1", "/work/d/x": "2" } },
  ];
  for (const sent of [false, true]) {
    test(`changes that cross leave both sides the same, ${sent ? "the place's already on its way" : "the place's not sent yet"}`, () => {
      for (const { ours, theirs, stands } of crossing) {
        const { disk, record, place, keeper } = pair();
        keeper.edit(start);
        join(keeper, place);
        for (const [path, data] of Object.entries(theirs)) place.change(path, data);
        if (sent) {
          // Its lot is lost, so our side doesn't know of it as it makes its own change.
          join(keeper, place, once("lot", "drop"));
          keeper.gate();
          expect(disk.own).toBe(1);
        }
        const after = record.us;
        keeper.edit(ours);
        if (sent) join(keeper, place);
        expect([...record.refused]).toHaveLength(1);
        // The agent is told with this end, and what stands is in the record by then.
        keeper.begin("1.1", ["next"], { edits: { after, to: record.lot } });
        expect(record.ops.get("1.1")!.end!.result).toMatchObject({ how: "not run" });
        for (const files of [disk.files, record.files]) expect(Object.fromEntries([...files].map(([path, data]) => [path, Buffer.from(data).toString()]))).toEqual(stands);
        // That lot was the last: nothing is left to send, and our next change there is taken.
        const { own } = disk;
        keeper.gate();
        expect(disk.own).toBe(own);
        keeper.edit({ "/work/d": null });
        expect([disk.files.size, record.files.size, record.refused.size]).toEqual([0, 0, 1]);
      }
    });
  }

  test("a folder that goes back is read as it is sent, and refuses nothing by itself until then", () => {
    for (const next of [false, true]) {
      const { disk, record, place, keeper } = pair();
      keeper.edit({ "/work/d/a": "1" });
      join(keeper, place);
      place.change("/work/d/x", "2");
      let after = record.us;
      keeper.edit({ "/work/d": null });
      // A new file of ours in it, in a lot of its own: only a command that needs the refused one isn't run.
      if (next) after = record.us;
      keeper.edit({ "/work/d/y": "3" });
      keeper.begin("1.1", ["next"], { edits: { after, to: record.lot } });
      keeper.gate();
      expect([...record.refused.values()]).toEqual([["/work/d"]]);
      expect(place.ran).toEqual(next ? ["1.1"] : []);
      for (const files of [disk.files, record.files]) expect([...files.keys()].sort()).toEqual(["/work/d/a", "/work/d/x", "/work/d/y"]);
    }
  });

  test("a folder on its way back removes nothing of ours that it doesn't have", () => {
    const { disk, record, place, keeper } = pair();
    keeper.edit({ "/work/d/a": "1" });
    join(keeper, place);
    place.change("/work/d/x", "2");
    keeper.edit({ "/work/d": null });
    join(keeper, place, once("lot", "drop"));
    keeper.gate();
    keeper.edit({ "/work/d/y": "3" });
    expect(record.refused.size).toBe(1);
    join(keeper, place);
    for (const files of [disk.files, record.files]) expect([...files.keys()].sort()).toEqual(["/work/d/a", "/work/d/x", "/work/d/y"]);
  });

  test("what both sides made the same isn't refused, but our next change there is until the place's was seen", () => {
    for (const made of [null, "2"]) {
      const { disk, record, place, keeper } = pair();
      keeper.edit({ "/work/a": "1" });
      join(keeper, place);
      place.change("/work/a", made);
      // Its lot is lost, so our side makes both of its changes without it.
      join(keeper, place, once("lot", "drop"));
      keeper.gate();
      keeper.edit({ "/work/a": made });
      expect(record.refused.size).toBe(0);
      keeper.edit({ "/work/a": "3" });
      expect([...record.refused.values()]).toEqual([["/work/a"]]);
      join(keeper, place);
      keeper.gate();
      expect([disk.text("/work/a"), record.text("/work/a")]).toEqual([made ?? undefined, made ?? undefined]);
    }
  });

  test("a lot's entries are applied in their order: a folder gone, then a file in it", () => {
    const { disk, place, keeper } = pair();
    keeper.edit({ "/work/d/a": "1", "/work/d/b": "1" });
    join(keeper, place);
    keeper.edit({ "/work/d": null, "/work/d/a": "2" });
    expect([...disk.files.keys()]).toEqual(["/work/d/a"]);
    expect(disk.text("/work/d/a")).toBe("2");
  });

  test("a file whose time alone changed goes without its bytes, and never makes an empty one", () => {
    const { disk, record, place, keeper } = pair();
    const pack = "p".repeat(1_000);
    keeper.edit({ "/work/pack": pack });
    const lots: [unknown, number][] = [];
    join(keeper, place, (head, to) => void (to === 0 && head.t === "lot" && lots.push([head.entries, head.no as number])));
    place.touch("/work/pack");
    keeper.gate();
    expect(lots).toEqual([[[{ path: "/work/pack", kind: "same", mode: 0o644, mtime: 1, size: 0 }], 1]]);
    expect(record.text("/work/pack")).toBe(pack);
    // Written as well since the last lot: then its bytes go.
    place.change("/work/pack", "new");
    place.touch("/work/pack");
    keeper.gate();
    expect(record.text("/work/pack")).toBe("new");
    // One the receiver hasn't: the lot isn't taken and the link ends.
    disk.files.set("/work/ghost", bytes("x"));
    place.touch("/work/ghost");
    keeper.gate();
    expect(record.files.has("/work/ghost")).toBe(false);
    expect(record.own).toBe(2);
    expect(keeper.gated.size).toBe(2);
  });

  test("a file whose time changed there while our side removed it comes back whole, and holds up nothing", () => {
    for (const removed of ["/work/d", "/work/d/a"]) {
      const { disk, record, place, keeper } = pair();
      keeper.edit({ "/work/d/a": "1" });
      join(keeper, place, (head, to) => (to === 0 && head.t === "lot" ? "cut" : undefined));
      place.touch("/work/d/a");
      keeper.gate();
      const after = record.us;
      keeper.edit({ [removed]: null });
      join(keeper, place);
      keeper.begin("1.1", ["next"], { edits: { after, to: record.lot } });
      expect(record.ops.get("1.1")!.end!.result).toMatchObject({ how: "not run" });
      expect([disk.text("/work/d/a"), record.text("/work/d/a"), disk.lots.size]).toEqual(["1", "1", 0]);
    }
  });

  test("what was only touched and then went with its folder isn't spoken of", () => {
    const { disk, record, place, keeper } = pair();
    keeper.edit({ "/work/d/a": "1" });
    join(keeper, place);
    place.touch("/work/d/a");
    place.change("/work/d", "a file");
    keeper.edit({ "/work/d": null });
    keeper.gate();
    expect([...disk.files.keys(), ...record.files.keys()]).toEqual(["/work/d", "/work/d"]);
  });

  test("a lot is taken on what it builds on, once", () => {
    expect(take({ no: 5, after: 3 }, 3)).toBe("take");
    expect(take({ no: 5, after: 3 }, 4)).toBe("take");
    expect(take({ no: 5, after: 3 }, 5)).toBe("again");
    expect(take({ no: 5, after: 3 }, 2)).toBe("gap");
    expect(take({ no: 5, after: 0 }, 0)).toBe("take");
    expect(under("/work/a", ["/work"])).toBe(true);
    expect(under("/workshop", ["/work"])).toBe(false);
  });

  test("a command whose edits aren't there isn't begun", () => {
    const { record, place, keeper } = pair((c) => c.exit());
    join(keeper, place);
    keeper.edit({ "/work/a": "1" });
    join(keeper, place, once("lot", "drop"));
    keeper.edit({ "/work/a": "2" });
    keeper.begin("1.1", ["make"]);
    expect(keeper.refusals).toEqual([{ t: "refused", why: "files", op: "1.1" }]);
    expect(place.ran).toEqual([]);
    join(keeper, place);
    expect(place.ran).toEqual(["1.1"]);
    expect(record.ops.get("1.1")!.end).toBeDefined();
  });
});

describe("limits", () => {
  const many = (dir: string, n: number, text: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}/p${i}`, text]));

  test("more refused paths than one message takes come in several, and the place goes on", () => {
    const { disk, record, place, keeper } = pair((c) => c.exit());
    keeper.edit({ "/work/node_modules/old": "1" });
    join(keeper, place);
    keeper.begin("1.1", ["x"]);
    place.change("/work/node_modules", null);
    // The answer breaks off between its pieces, and comes again whole.
    join(keeper, place, (head) => (head.t === "got" && head.piece === 1 ? "cut" : undefined));
    keeper.edit(many("/work/node_modules", LIMITS.entries + 1, "x"));
    expect(disk.us).toBe(record.lot);
    expect(record.us).toBeLessThan(record.lot);
    expect(record.refused.size).toBe(0);
    join(keeper, place);
    expect(record.us).toBe(record.lot);
    expect(record.refused.get(record.lot)!.length).toBe(LIMITS.entries + 1);
    keeper.begin("1.2", ["ls"]);
    expect(place.ran).toEqual(["1.1", "1.2"]);
  });

  test("a command whose lots together had more paths refused than one message takes still ends, once their answers are here", () => {
    const { record, place, keeper } = pair();
    join(keeper, place);
    keeper.begin("1.1", ["serve"]);
    const after = record.us;
    const each = LIMITS.entries / 2 + 1;
    for (const dir of ["/work/a", "/work/b"]) for (const path of Object.keys(many(dir, each, ""))) place.change(path, "the process's");
    // Of the two answers the first is lost, so the second isn't taken, nor the end.
    join(keeper, place, once("got", "drop"));
    keeper.edit(many("/work/a", each, "ours"));
    keeper.edit(many("/work/b", each, "ours"));
    keeper.begin("1.2", ["make"], { edits: { after, to: record.lot } });
    expect([record.us, record.ops.get("1.2")!.end]).toEqual([after, undefined]);
    join(keeper, place);
    expect(record.ops.get("1.2")!.end!.result).toEqual({ how: "not run", why: "files changed there since" });
    expect([...record.refused.values()].map((paths) => paths.length)).toEqual([each, each]);
    expect(place.ran).toEqual(["1.1"]);
  });

  test("an answer's pieces are each small enough to send, however long the paths", () => {
    const long = Array.from({ length: 3_000 }, (_, i) => `/${"\u0001".repeat(4_000)}${i}`);
    const pieces: Got[] = [...answer({ no: 2, after: 1 }, long)];
    for (const piece of pieces) expect(new Reader(keeperward).push(encode(piece))[0]!.message as unknown).toEqual(piece);
    expect(pieces.flatMap((piece) => piece.refused)).toEqual(long);
    expect(pieces.map((piece) => piece.last)).toEqual(pieces.map((_, i) => i === pieces.length - 1));
    expect([...answer({ no: 2, after: 1 }, [])]).toEqual([{ t: "got", no: 2, after: 1, piece: 0, last: true, refused: [] }]);
  });

  test("files that are too large for one message together, or alone, go in several", () => {
    const { disk, record, place, keeper } = pair();
    const file = (name: string, size: number) => name.repeat(size);
    keeper.edit({ "/work/d/a": file("a", 5 << 20) });
    join(keeper, place);
    keeper.edit({ "/work/d/b": file("b", 5 << 20) });
    keeper.edit({ "/work/d/c": file("c", LIMITS.dataBytes * 2 + 1), "/work/d/e": "" });
    place.change("/work/d/x", "2");
    const after = record.us;
    keeper.edit({ "/work/d": null });
    keeper.begin("1.1", ["next"], { edits: { after, to: record.lot } });
    expect(record.ops.get("1.1")!.end!.result).toMatchObject({ how: "not run" });
    for (const files of [disk.files, record.files]) expect([...files].map(([path, data]) => [path, data.length]).sort()).toEqual([["/work/d/a", 5 << 20], ["/work/d/b", 5 << 20], ["/work/d/c", LIMITS.dataBytes * 2 + 1], ["/work/d/e", 0], ["/work/d/x", 1]]);
  });

  test("an agent is told of folders where the paths are too many", () => {
    const few = Object.keys(many("/work/a", LIMITS.names, ""));
    expect(named([...few, few[0]!])).toEqual(few);
    expect(named(["/work/b/c", "/work/x", ...few])).toEqual(["/work/b", "/work/x", "/work/a"]);
    const top = Array.from({ length: LIMITS.names + 1 }, (_, i) => `/top${i}/a`);
    expect(named(top)).toEqual(["/"]);
    expect(named([...top, "/a".repeat(2_000)])).toEqual(["/"]);
    const gated = { t: "gated", n: 1, refused: named(top), kept: Array.from({ length: LIMITS.names }, (_, i) => `/${"\u0001".repeat(4_000)}${i}`) } as const;
    expect(new Reader(driverward).push(encode({ ...gated, refused: gated.kept }))[0]!.message as unknown).toEqual({ ...gated, refused: gated.kept });
    expect(driverward(gated, NONE) as unknown).toEqual(gated);
    expect(() => driverward({ ...gated, refused: [...few, "/work/more"] }, NONE)).toThrow(BadMessage);
    const end = { t: "end", op: "1", result: { how: "not run", why: "files changed there since" }, output: [0, 0], refused: ["/work/a"] };
    expect(driverward(end, NONE) as unknown).toEqual(end);
  });

  test("no more operations than may be open, until one is saved", () => {
    const { place, keeper } = pair();
    join(keeper, place);
    for (let n = 0; n <= LIMITS.open; n++) keeper.begin(`1.${n}`, ["x"]);
    expect(keeper.refusals).toEqual([{ t: "refused", why: "full", op: `1.${LIMITS.open}` }]);
    expect(place.ran.length).toBe(LIMITS.open);
    place.running("1.0").exit();
    join(keeper, place);
    expect(place.ran.at(-1)).toBe(`1.${LIMITS.open}`);
    expect(new Set(place.ran).size).toBe(LIMITS.open + 1);
  });

  test("output past what is passed on stays there, and the end names it", () => {
    const { record, place, keeper } = pair((c) => {
      c.write(1, new Uint8Array(LIMITS.outputBytes - 1).fill(65));
      c.write(2, "abc");
      c.exit();
    });
    join(keeper, place);
    keeper.begin("1.1", ["yes"]);
    const op = record.ops.get("1.1")!;
    expect(op.out.map((b) => b.length)).toEqual([LIMITS.outputBytes - 1, 1]);
    expect(op.end!.over).toEqual([{ fd: 2, path: "/output/1.1.2", size: 3 }]);
  });

  test("a message past them is neither sent nor read", () => {
    expect(() => encode({ t: "x" }, new Uint8Array(LIMITS.dataBytes + 1))).toThrow(BadMessage);
    expect(() => encode({ t: "x", much: "a".repeat(LIMITS.headBytes) })).toThrow(BadMessage);
    const lengths = new Uint8Array(8);
    new DataView(lengths.buffer).setUint32(0, LIMITS.headBytes + 1);
    expect(() => new Reader(placeward).push(lengths)).toThrow(BadMessage);
    // Small on the way and too large once unpacked.
    const small = Bun.zstdCompressSync(new Uint8Array(LIMITS.dataBytes + 1));
    const head = bytes(JSON.stringify({ t: "input", op: "1", at: 0, last: false, z: 1 }));
    const message = new Uint8Array([...lengths, ...head, ...small]);
    new DataView(message.buffer).setUint32(0, head.length);
    new DataView(message.buffer).setUint32(4, small.length);
    expect(() => new Reader(placeward).push(message)).toThrow(BadMessage);
  });
});

describe("what comes in", () => {
  const begin: Begin = { t: "begin", op: "1.1", disk: "d", argv: ["ls"], cwd: "/work", env: { A: "b" }, secrets: ["TOKEN"], tty: { cols: 80, rows: 24 }, merge: true, input: false, timeoutMs: 5, edits: { after: 1, to: 2 } };
  const file = { path: "/work/a", kind: "file", mode: 0o755, mtime: 5, size: 2, part: [0, 2] };
  const lotOf = (entry: object) => ({ t: "lot", no: 2, after: 1, seen: 0, piece: 0, last: true, entries: [entry] });

  test("is read back as it was sent, in whatever pieces it arrives", () => {
    const data = new Uint8Array(50_000).map((_, i) => i % 7);
    const wire = [encode(begin), encode({ t: "input", op: "1.1", at: 0, last: true }, data), encode(lotOf(file), bytes("hi"))];
    expect(wire[1]!.length).toBeLessThan(5_000);
    const all = new Uint8Array(Buffer.concat(wire));
    for (const size of [1, 7, 1_000, all.length]) {
      const reader = new Reader(placeward);
      const out = [];
      for (let at = 0; at < all.length; at += size) out.push(...reader.push(all.slice(at, at + size)));
      expect(out.map((f) => f.message) as unknown[]).toEqual([begin, { t: "input", op: "1.1", at: 0, last: true }, lotOf(file)]);
      expect(out[1]!.data).toEqual(data);
      expect(out[2]!.data).toEqual(bytes("hi"));
    }
  });

  test("between a driver and the service is the same operation, without what the service settles", () => {
    const { disk: _, edits: __, ...rest } = begin;
    const asked = { ...rest, command: "ls", hooked: ["commit"], by: "program" };
    expect(serviceward({ ...asked, disk: "d" }, NONE) as unknown).toEqual(asked);
    expect(serviceward({ t: "hello", protocol: PROTOCOL }, NONE)).toEqual({ t: "hello", protocol: PROTOCOL });
    expect(() => serviceward({ t: "hello", protocol: PROTOCOL + 1 }, NONE)).toThrow(OtherProtocol);
    expect(serviceward({ t: "input", op: "1", at: 0, last: true }, bytes("x"))).toEqual({ t: "input", op: "1", at: 0, last: true });
    const end = { t: "end", op: "1", result: { how: "exit", code: 0 }, limit: "output", output: [1, 0], over: [{ fd: 1, path: "/o", size: 2 }] };
    expect(driverward(end, NONE) as unknown).toEqual(end);
    expect(driverward({ t: "gated", n: 1, refused: ["/work/a"], kept: ["/work/b"] }, NONE)).toEqual({ t: "gated", n: 1, refused: ["/work/a"], kept: ["/work/b"] });
    expect(driverward({ t: "output", op: "1", fd: 1, at: 0 }, bytes("x"))).toEqual({ t: "output", op: "1", fd: 1, at: 0 });
    expect(() => driverward({ t: "gated", n: 1, refused: [] }, NONE)).toThrow(BadMessage);
    for (const m of [{ t: "hello", protocol: PROTOCOL, have: 0 }, { t: "talk", at: 5, last: true, turnEnded: true }, { t: "talk", at: 5, last: false }]) expect(serviceward(m, NONE) as unknown).toEqual(m);
    for (const m of [{ t: "talk", at: 5 }, { t: "ready", holder: 3, length: 9, notice: "while you were away" }, { t: "talked", length: 9 }]) expect(driverward(m, NONE) as unknown).toEqual(m);
    expect(() => driverward({ t: "ready", length: 9 }, NONE)).toThrow(BadMessage);
    expect(serviceward({ t: "talk", at: 0, last: true }, bytes("said"))).toEqual({ t: "talk", at: 0, last: true });
    expect(() => serviceward({ t: "talk", at: -1, last: true }, NONE)).toThrow(BadMessage);
    // The files' messages, and a place's first word, never go this way.
    expect(() => serviceward(lotOf(file), bytes("hi"))).toThrow(BadMessage);
    expect(() => driverward({ t: "home", ops: [], lot: 0 }, NONE)).toThrow(BadMessage);
    expect(() => serviceward({ ...asked, by: "me" }, NONE)).toThrow(BadMessage);
    expect(() => serviceward(asked, bytes("x"))).toThrow(BadMessage);
  });

  test("only a pending tool message can report a comparison", () => {
    for (const m of [
      { t: "ready", protocol: PROTOCOL, disk: "d", boot: "b", us: 0, own: 0, open: [], left: [] },
      { t: "end", op: "1", result: { how: "exit", code: 0 }, output: [0, 0], lot: 0 },
      { t: "gated", n: 1, own: 0 },
      { t: "home", ops: [], lot: 0 },
    ]) {
      for (const fields of [{}, { tools: true }, { tools: true, comparing: true }]) {
        const message = { ...m, ...fields };
        expect(keeperward(message, NONE) as unknown).toEqual(message);
      }
      expect(() => keeperward({ ...m, comparing: true }, NONE)).toThrow(BadMessage);
      expect(() => keeperward({ ...m, tools: true, comparing: false }, NONE)).toThrow(BadMessage);
    }
  });

  test("keeps only the fields it knows", () => {
    expect(placeward({ ...begin, later: 1 }, NONE)).toEqual(begin);
    expect(placeward({ t: "gate", n: 1, check: true }, NONE)).toEqual({ t: "gate", n: 1, check: true });
    expect(placeward({ t: "gate", n: 1 }, NONE)).toEqual({ t: "gate", n: 1 });
    expect(placeward({ ...lotOf(file), initial: true }, bytes("hi"))).toMatchObject({ ...lotOf(file), initial: true });
    expect(placeward({ ...lotOf(file), late: true }, bytes("hi"))).toMatchObject({ ...lotOf(file), late: true });
    const ready = { t: "ready", protocol: PROTOCOL, disk: "d", boot: "b", us: 0, own: 0, open: [], left: [], late: true };
    expect(keeperward(ready, NONE) as unknown).toEqual(ready);
    expect(keeperward({ t: "piece", no: 2, piece: 0, later: 1 }, NONE) as unknown).toEqual({ t: "piece", no: 2, piece: 0 });
    expect(keeperward({ t: "gated", n: 1, own: 0 }, NONE)).toEqual({ t: "gated", n: 1, own: 0 });
    expect(keeperward({ t: "gated", n: 1, own: 0, incomplete: false }, NONE)).toEqual({ t: "gated", n: 1, own: 0, incomplete: false });
    expect(keeperward({ t: "gated", n: 1, own: 0, incomplete: true }, NONE)).toEqual({ t: "gated", n: 1, own: 0, incomplete: true });
    expect(keeperward({ t: "refused", why: "room" }, NONE)).toEqual({ t: "refused", why: "room" });
    expect(() => placeward({ t: "gate", n: 1, check: 1 }, NONE)).toThrow(BadMessage);
    expect(() => placeward({ ...lotOf(file), initial: "yes" }, bytes("hi"))).toThrow(BadMessage);
    expect(() => keeperward({ t: "gated", n: 1, own: 0, incomplete: "yes" }, NONE)).toThrow(BadMessage);
  });

  test("takes / as the folder of a command, not as a file", () => {
    expect(placeward({ ...begin, cwd: "/" }, NONE)).toMatchObject({ cwd: "/" });
    expect(() => placeward(lotOf({ path: "/", kind: "gone", size: 0 }), NONE)).toThrow(BadMessage);
  });

  test("is refused when a field is wrong", () => {
    const bad: [object, Uint8Array?][] = [
      [{ t: "run away" }],
      [{ ...begin, op: "../x" }],
      [{ ...begin, op: "" }],
      [{ ...begin, argv: [] }],
      [{ ...begin, argv: ["a\0b"] }],
      [{ ...begin, cwd: "work" }],
      [{ ...begin, env: { "A=B": "c" } }],
      [{ ...begin, env: { A: 1 } }],
      [{ ...begin, tty: { cols: 0, rows: 1 } }],
      [{ ...begin, edits: { after: 3, to: 2 } }],
      [begin, bytes("data")],
      [{ t: "follow", op: "1.1", from: [1] }],
      [{ t: "follow", op: "1.1", from: [1, 2, 3] }],
      [{ t: "input", op: "1.1", at: -1, last: false }],
      [{ t: "signal", op: "1.1", seq: 0, name: "SIGTERM" }],
      [{ t: "signal", op: "1.1", seq: 1, name: "TERM; rm" }],
      [lotOf(file), bytes("one too many")],
      [{ ...lotOf(file), after: 2 }, bytes("hi")],
      [lotOf({ ...file, path: "/work/../etc" }), bytes("hi")],
      [lotOf({ ...file, path: "/work//a" }), bytes("hi")],
      [lotOf({ ...file, mode: 0o4755 }), bytes("hi")],
      [lotOf({ ...file, part: [2, 2] }), bytes("hi")],
      [lotOf({ path: "/work/d", kind: "dir", mode: 0o755, size: 2 }), bytes("hi")],
      [lotOf({ path: "/work/l", kind: "link", size: 0 })],
      [lotOf({ path: "/work/s", kind: "same", mode: 0o644, mtime: 1, size: 2 }), bytes("hi")],
      [lotOf({ path: "/work/s", kind: "same", mode: 0o644, size: 0 })],
    ];
    for (const [message, data = NONE] of bad) expect(() => placeward(message as Record<string, unknown>, data)).toThrow(BadMessage);
    const end = { t: "end", op: "1.1", result: { how: "exit", code: 0 }, output: [0, 0], lot: 0 };
    expect(keeperward(end, NONE) as unknown).toEqual(end);
    for (const wrong of [{ output: [LIMITS.outputBytes, 1] }, { result: { how: "exit", code: 256 } }, { result: { how: "gone" } }, { left: "yes" }]) {
      expect(() => keeperward({ ...end, ...wrong }, NONE)).toThrow(BadMessage);
    }
    expect(() => keeperward({ t: "output", op: "1.1", fd: 3, at: 0 }, NONE)).toThrow(BadMessage);
  });

  test("another protocol is told apart before anything else is read, and answered with this one's number", () => {
    expect(() => placeward({ t: "hello", protocol: PROTOCOL + 1 }, NONE)).toThrow(OtherProtocol);
    const { place } = pair();
    const [a, b] = link();
    const got: unknown[] = [];
    const reader = new Reader(keeperward);
    place.join(b);
    a.listen({ bytes: (chunk) => got.push(...reader.push(chunk).map((f) => f.message)), closed: () => got.push("closed") });
    a.send(encode({ t: "hello", protocol: PROTOCOL + 1 }));
    expect(got).toEqual([{ t: "refused", why: "protocol", protocol: PROTOCOL }, "closed"]);
  });

  test("bytes already here are left out, and ones past a gap aren't taken", () => {
    expect(fresh(2, bytes("cdef"), 4)).toEqual(bytes("ef"));
    expect(fresh(0, bytes("ab"), 4)).toEqual(NONE);
    expect(fresh(5, bytes("f"), 4)).toBeNull();
  });
});

describe("a server", () => {
  function servers(faults?: Faults, stayMs?: number) {
    const clock = { at: 1_000_000, now: () => clock.at };
    const server = new FakeServer("s1", 4_000, clock);
    const pool = new FakePool(clock, stayMs);
    const connect = (f?: Faults) => {
      const [a, b] = link(f);
      server.join(b);
      pool.join(a);
      server.report();
    };
    connect(faults);
    return { clock, server, pool, connect };
  }
  const vm = { workspace: "w1", part: 1, number: 1, memoryMb: 550 };
  const state = (server: FakeServer) => server.vms.get("w1/1")?.state;

  test("runs a machine, joins when asked again, resizes it and ends it", () => {
    const { server, pool } = servers();
    pool.want(vm);
    server.ready();
    pool.want(vm);
    expect(pool.last!.vms).toEqual([{ ...vm, state: "ready" }]);
    pool.want({ ...vm, memoryMb: 900 });
    expect(state(server)).toBe("ready");
    expect(server.freeMb).toBe(3_100);
    pool.want({ workspace: "w2", part: 1, number: 1, memoryMb: 3_101 });
    expect(pool.refusals.map((r) => [r.workspace, r.why])).toEqual([["w2", "room"]]);
    pool.end(vm);
    expect(server.freeMb).toBe(4_000);
  });

  test("a report says how far it takes in the orders", () => {
    const { server, pool } = servers(once("run", "drop"));
    pool.want(vm);
    expect(pool.current).toBe(false);
    server.report();
    // That report was older than the run it answers with.
    expect(pool.last!.vms).toEqual([]);
    server.report();
    expect(pool.last!.vms.map((v) => v.state)).toEqual(["starting"]);
  });

  test("freezes a machine alone when its permit ends, before another may start, and lets it go on", () => {
    const { clock, server, pool, connect } = servers();
    pool.want(vm);
    pool.want({ ...vm, workspace: "w2" });
    server.ready();
    clock.at += PERMIT_MS - 1;
    server.tick();
    expect(state(server)).toBe("ready");
    pool.wants.delete("w1/1");
    server.report();
    clock.at += 1;
    server.tick();
    expect(state(server)).toBe("frozen");
    expect(server.vms.get("w2/1")!.state).toBe("ready");
    expect(pool.mayReplace(vm)).toBe(false);
    clock.at += REPLACE_AFTER_MS - PERMIT_MS;
    expect(pool.mayReplace(vm)).toBe(true);
    pool.wants.set("w1/1", vm);
    connect();
    expect(state(server)).toBe("ready");
  });

  test("a permit counts from the report, so a run that comes late lengthens nothing", () => {
    const { clock, server, pool } = servers();
    pool.want(vm);
    server.ready();
    const { n } = pool.last!;
    const [a, b] = link();
    const got: unknown[] = [];
    const reader = new Reader(poolward);
    server.join(b);
    a.listen({ bytes: (chunk) => got.push(...reader.push(chunk).map((f) => f.message)), closed: () => {} });
    clock.at += PERMIT_MS;
    a.send(encode({ t: "run", ...vm, report: n, order: 100 }));
    expect(got).toEqual([{ t: "refused", why: "permit", workspace: "w1", part: 1, number: 1, order: 100 }]);
    expect(state(server)).toBe("frozen");
  });

  test("never runs an older number, one that ended, or an order that isn't newer", () => {
    const { server, pool } = servers();
    pool.want({ ...vm, number: 2 });
    pool.want(vm);
    pool.end({ ...vm, number: 2 });
    pool.want({ ...vm, number: 2 });
    expect(pool.refusals.map((r) => [r.number, r.why])).toEqual([[1, "number"], [2, "number"]]);
    expect(server.vms.size).toBe(0);
    pool.want({ ...vm, number: 3 });
    expect(server.vms.get("w1/1")!.number).toBe(3);
  });

  test("a rented one goes off by itself when nobody extends its time, and one of our own never does", () => {
    const { clock, server, pool, connect } = servers(undefined, 900_000);
    const own = servers();
    pool.want(vm);
    server.ready();
    clock.at += 600_000;
    server.report();
    clock.at += 899_999;
    // This report's answer is lost, and so gives no more time.
    connect((head) => (head.t === "stay" ? "drop" : undefined));
    expect(server.off).toBe(false);
    clock.at += 1;
    server.tick();
    expect([server.off, server.vms.size]).toEqual([true, 0]);
    const { n } = pool.last!;
    connect();
    expect(pool.last!.n).toBe(n);
    own.server.joined();
    own.clock.at += 1e9;
    own.server.tick();
    expect(own.server.off).toBe(false);
  });

  test("goes off ten minutes after its boot when nothing gave it another time", () => {
    const { clock, server } = servers((head) => (head.t === "stay" ? "cut" : undefined), 900_000);
    clock.at += FIRST_STAY_MS - 1;
    server.tick();
    expect(server.off).toBe(false);
    clock.at += 1;
    server.tick();
    expect(server.off).toBe(true);
    // One that is joined with a time has that, from then on.
    const rented = servers();
    rented.server.joined(900_000);
    rented.clock.at += 899_999;
    rented.server.tick();
    expect(rented.server.off).toBe(false);
    rented.clock.at += 1;
    rented.server.tick();
    expect(rented.server.off).toBe(true);
  });

  test("its time counts from the report, the newest one stands, and one for no report of its own gives none", () => {
    const { clock, server, pool } = servers();
    const [a, b] = link();
    server.join(b);
    a.listen({ bytes: () => {}, closed: () => {} });
    const stay = (forMs: number, report: number, order: number) => a.send(encode({ t: "stay", forMs, report, order }));
    const { n } = pool.last!;
    stay(900_000, n, 100);
    stay(60_000, n, 101);
    stay(900_000, n + 1, 102);
    stay(900_000, n, 101);
    clock.at += 59_999;
    server.tick();
    expect(server.off).toBe(false);
    clock.at += 1;
    server.tick();
    expect(server.off).toBe(true);
  });

  test("bad orders and reports are refused", () => {
    const stay = { t: "stay", forMs: 900_000, report: 1, order: 1 };
    expect(serverward(stay, NONE) as unknown).toEqual(stay);
    for (const wrong of [{ forMs: 0 }, { forMs: undefined }, { report: 0 }, { order: 0 }]) expect(() => serverward({ ...stay, ...wrong }, NONE)).toThrow(BadMessage);
    const run = { t: "run", ...vm, report: 1, order: 1 };
    expect(serverward(run, NONE) as unknown).toEqual(run);
    for (const wrong of [{ workspace: "a/b" }, { part: 0 }, { number: 1.5 }, { memoryMb: 0 }, { report: undefined }, { order: -1 }]) {
      expect(() => serverward({ ...run, ...wrong }, NONE)).toThrow(BadMessage);
    }
    const report = { t: "report", protocol: PROTOCOL, server: "s1", n: 1, order: 0, free: { memoryMb: 1, cpus: 0.5, diskGb: 2 }, vms: [{ ...vm, state: "ready" }] };
    expect(poolward(report, NONE) as unknown).toEqual(report);
    expect(() => poolward({ ...report, protocol: PROTOCOL + 1 }, NONE)).toThrow(OtherProtocol);
    expect(() => poolward({ ...report, vms: [{ ...vm, state: "asleep" }] }, NONE)).toThrow(BadMessage);
    expect(() => poolward({ ...report, free: { memoryMb: 1, cpus: -1, diskGb: 2 } }, NONE)).toThrow(BadMessage);
    // What a server says of a machine: there or not, cut when it is long, and only a list of texts. A field a service
    // doesn't know yet is left out, not refused: that is how one from before `said` takes a report with it.
    const said = [{ workspace: vm.workspace, part: vm.part, number: vm.number, why: "files: e423ec2bd763: nothing came for 5 s, try 7" }];
    expect(poolward({ ...report, said }, NONE) as unknown).toEqual({ ...report, said });
    expect(poolward({ ...report, said: [{ ...said[0], why: "x".repeat(SAID_CHARS + 100) }] }, NONE) as unknown).toEqual({ ...report, said: [{ ...said[0], why: "x".repeat(SAID_CHARS) }] });
    for (const wrong of ["a text", [{ ...said[0], why: 5 }], [{ why: "of no machine" }]]) expect(() => poolward({ ...report, said: wrong }, NONE)).toThrow(BadMessage);
    expect(poolward({ ...report, later: [1] }, NONE) as unknown).toEqual(report);
  });
});
