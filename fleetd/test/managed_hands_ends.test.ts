import { describe, expect, spyOn, test } from "bun:test";
import { Files } from "../src/managed/hands/files.ts";
import { Run } from "../src/managed/hands/run.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { OK, setup, useCgroup } from "./managed_hands_kit.ts";

describe.skipIf(!useCgroup())("commands finishing together", () => {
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
