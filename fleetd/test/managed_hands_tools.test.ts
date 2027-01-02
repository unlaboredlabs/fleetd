// Commands beside large ignored tool folders. Goes on in managed_hands_tools_scan and _removal.
import { describe, expect, test } from "bun:test";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { keeperward } from "../src/shared/managed/operation.ts";
import { Reader } from "../src/shared/managed/wire.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { OK, setup, useCgroup } from "./managed_hands_kit.ts";
import { writer } from "./managed_hands_tools_kit.ts";

describe.skipIf(!useCgroup())("ignored tool folders on a computer", () => {
  test.each(["FUSE", "copy", "reconnect", "deletion", "detached", "detached FUSE", "vendor", "target", "external index", "global ignore"])("a short command passes a gigabyte of ignored test files during %s", async (during) => {
    const detached = during.startsWith("detached");
    const external = during === "external index" || during === "global ignore";
    const parent = during === "vendor" || during === "target" ? during : "packages/a";
    const paused = during.endsWith("FUSE") || parent !== "packages/a";
    const a = await writer(paused || external);
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    const stalled = Promise.withResolvers<void>();
    let pending = false, pieces = 0;
    function join() {
      const [keeper, computer] = link();
      const reader = new Reader(keeperward);
      a.place.join({
        ...computer,
        async send(bytes) {
          const { message } = reader.push(bytes)[0]!;
          if (message.t === "home" && message.tools) pending = true;
          if (message.t === "lot" && message.entries.some((e) => e.kind === "file" && e.path.endsWith(".db"))) {
            // A slow first piece, then a link that cannot take a second one before the deadline.
            if (++pieces > 1) return stalled.promise;
            await Bun.sleep(400);
          }
          computer.send(bytes);
        },
      });
      a.keeper.join(keeper);
      return computer;
    }
    let computer = join();
    a.begin("tests", `set -e
git init -q ${during === "external index" ? "--separate-git-dir=../repo" : ""}
${during === "global ignore" ? 'git config core.excludesFile "$PWD/../ignore"; echo scratch/ > ../ignore' : "echo scratch/ > .gitignore"}
echo original > tracked
git add tracked
${detached ? "(until test -f ../go; do sleep .01; done" : ""}
mkdir -p ${parent}/scratch
for n in 1 2 3 4 5 6; do truncate -s 210M ${parent}/scratch/$n.db; done
touch ../ready
sleep 60${detached ? ") >/dev/null 2>&1 &" : ""}`);
    if (detached) {
      expect(await a.end("tests")).toEqual({ ...OK, left: "running" });
      writeFileSync(a.dir + "/go", "");
      await waitFor(() => existsSync(a.dir + "/ready"), 5_000);
    } else {
      await waitFor(() => pending, 10_000, "the notice");
      a.keeper.gate(false, true, "next");
      if (!paused) await waitFor(() => pieces > 0, 5_000);
    }
    if (during === "reconnect") {
      computer.close();
      pieces = 0;
      computer = join();
      await waitFor(() => pieces > 0, 5_000, "the replay");
    }
    if (during === "deletion") unlinkSync(a.file("packages/a/scratch/1.db"));
    const start = Date.now();
    a.begin("short", "echo edited > tracked; echo new > result; git add result tracked; git -c user.email=a@example.org -c user.name=test commit -qm result");
    try {
      expect(await a.end("short", 5_000)).toEqual({ ...OK, left: "size" });
      expect(Date.now() - start).toBeLessThan(5_000);
      if (paused) expect(pieces).toBe(0);
      expect(a.op("short").end?.tools).toBe(true);
      expect(a.op("short").end).not.toHaveProperty("comparing");
      expect(a.has(`${parent}/scratch/1.db`)).toBeUndefined();
    } finally {
      computer.close();
      stalled.resolve();
    }
    // Lose the computer and restart the keeper from its record while the databases are still pending.
    await a.place.close();
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    a.keeper.lost("d2");
    const b = await setup({}, "d2", a.work);
    const [replacement, disk] = link();
    b.place.join(disk);
    a.keeper.join(replacement);
    await waitFor(() => a.record.us === a.record.lot, 5_000);
    expect(b.read("tracked")).toBe("edited\n");
    expect(b.read("result")).toBe("new\n");
    // The separate Git directory is outside the recovered checkout.
    if (during !== "external index") expect(Bun.spawnSync(["git", "log", "-1", "--format=%s"], { cwd: b.work }).stdout.toString()).toBe("result\n");
  }, 30_000);

  test.each([false, true])("a detached writer streams source and announces ignored changes without another end (FUSE %s)", async (fuse) => {
    const a = await writer(fuse);
    a.keeper = new FakeKeeper(a.record, { tools: true, ignored: true });
    let pending = false;
    a.join((head) => {
      if (head.t === "home" && head.tools) pending = true;
      return undefined;
    });
    a.begin("launch", `git init -q; echo scratch/ > .gitignore
(until test -f ../go; do sleep .01; done
mkdir -p packages/a/scratch; truncate -s 2M packages/a/scratch/1.db
echo source > packages/a/file; sleep 60) >/dev/null 2>&1 &`);
    expect(await a.end("launch")).toEqual({ ...OK, left: "running" });
    writeFileSync(a.dir + "/go", "");
    await waitFor(() => pending && !!a.has("packages/a/file"), 5_000, "the notice and source");
    expect(a.has("packages/a/scratch/1.db")).toBeUndefined();
  }, 10_000);
});
