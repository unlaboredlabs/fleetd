import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { Files } from "../src/managed/hands/files.ts";
import { Run } from "../src/managed/hands/run.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { setup, useCgroup } from "./managed_hands_kit.ts";

describe.skipIf(!useCgroup())("commands finishing together", () => {
  test("eight queued ends share a walk after they exited, never the walk already under way", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    await a.gate();
    const before = Files.prototype.look, left = Run.prototype.left;
    let walks = 0, queued = 0;
    const scanned = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    using leaving = spyOn(Run.prototype, "left").mockImplementation(async function (this: Run) {
      const remaining = await left.call(this);
      if (this.command.op.startsWith("short")) queued++;
      return remaining;
    });
    using looking = spyOn(Files.prototype, "look").mockImplementation(async function (this: Files, all) {
      if (!all) return before.call(this, all);
      // Exactly what overflowing the inotify queue does. Even if it overflows before every scan.
      this.notices.lost = true;
      const n = ++walks;
      const result = await before.call(this, all);
      if (n === 1) {
        scanned.resolve();
        await finish.promise;
      }
      return result;
    });

    try {
      // Two busy workers and a sparse 1.395 GB install. Bound both the disk and the workers' lifetimes.
      for (const op of ["build", "tests"]) a.begin(op, `python3 - <<'PY'
import os, time
end = time.monotonic() + 40
while not os.path.exists('../done') and time.monotonic() < end:
    sum(range(10000))
PY`);
      a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
echo lock > lock
python3 - <<'PY'
import os, time
for i in range(900):
    d = 'node_modules/d%d' % i
    os.makedirs(d)
    for j in range(100):
        with open(d + '/f%d' % j, 'wb') as f: f.truncate(15500)
with open('../ended','w') as f: f.write(str(time.time()))
PY`);
      await Promise.race([scanned.promise, Bun.sleep(30_000).then(() => { throw new Error("install scan timed out"); })]);
      const ops = Array.from({ length: 8 }, (_, i) => "short" + i);
      for (const op of ops) a.begin(op, `echo ${op} > ${op}; date +%s%3N > ../${op}`);
      await waitFor(() => queued === ops.length, 5_000);
      finish.resolve();
      await a.end("install");
      expect(Date.now() - 1000 * Number(readFileSync(a.dir + "/ended", "utf8"))).toBeLessThan(5_000);
      expect(a.has("lock")).toBe("lock\n");
      expect(a.has("node_modules/d0/f0")).toBeUndefined();
      await Promise.all(ops.map(async (op) => {
        await a.end(op, 30_000);
        expect(Date.now() - Number(readFileSync(a.dir + "/" + op, "utf8"))).toBeLessThan(2_000);
        expect(a.op(op).end?.timing?.looking).toBeGreaterThan(0);
        expect(a.has(op)).toBe(op + "\n");
      }));
      expect(walks).toBe(2);
    } finally {
      finish.resolve();
      writeFileSync(a.dir + "/done", "");
    }
  }, 60_000);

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
  });
});
