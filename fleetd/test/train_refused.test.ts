// What a host keeps refusing is asked for again at once a few times, then only at the train's pause between passes: on a
// repo whose batch branch GitHub refused, the train asked for it again without end.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Kit, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);
let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

const PAUSE = 15_000;
/** How long that is in the test, whose clock otherwise moves at once. */
const PAUSED = 60;
/** Where the test stops a train that never pauses. */
const CAP = 30;

/**
 * `prs` ready in a repo whose own loop runs, GitHub refusing the calls `refuses` names until 7 were made, and allowing
 * them from then on: how many tries had been made as each of the first four pauses began.
 */
async function run(prs: number[], refuses: (args: string[]) => boolean, mode?: "verify_after") {
  const tries: number[] = [];
  const waited: number[] = [];
  let last = performance.now();
  const g = { refusing: true, asked: 0 };
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  const k: Kit = new Kit(
    {
      pollIntervalMs: PAUSE,
      sleep: async (ms) => {
        if (ms === PAUSE) tries.push(g.asked);
        await Bun.sleep(ms === PAUSE ? PAUSED : 0);
        k.clock.ms += ms;
        if (tries.at(-1) === 7) g.refusing = false;
        if (prs.every((n) => k.change(n).state === "merged")) {
          k.train.stop();
          end();
        }
      },
    },
    (fake) => ({
      run: async (args) => {
        if (!refuses(args)) return fake.run(args);
        // A refused rebase is asked for once more as a merge of the base: one try.
        if (args[1] !== "update-branch" || args.includes("--rebase")) {
          g.asked++;
          waited.push(performance.now() - last);
          last = performance.now();
        }
        if (g.asked === CAP) {
          k.train.stop();
          end();
        }
        return g.refusing ? { exitCode: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)\n" } : fake.run(args);
      },
    }),
  );
  kits.push(k);
  if (mode) k.host.mode = mode;
  for (const n of prs) {
    k.pr(n, `fleetd/T${n}-pr`, { [`${n}.md`]: `${n}\n` });
    await k.enqueue(n);
  }
  // Behind its base, a PR that goes alone is rebased first.
  k.commitMain({ "main.md": "main\n" });
  k.train.options.autoRun = true;
  k.train.ensureLoop(REPO);
  await ended;
  // From the fifth try on, each comes a whole pause after the one before; allowed, what waited lands with the next.
  expect(waited.slice(4, 7).map((ms) => ms >= PAUSED - 2)).toEqual([true, true, true]);
  expect(prs.map((n) => k.change(n).state)).toEqual(prs.map(() => "merged"));
  return tries.filter((n, i) => n > 0 && n !== tries[i - 1]).slice(0, 4);
}

const branchMade = (args: string[]) => args.includes("POST") && args.some((a) => a.endsWith("/git/refs"));
const rebased = (args: string[]) => args[1] === "update-branch";

test("a batch branch GitHub keeps refusing is asked for again at once three times, then only at the train's pause", async () => {
  expect(await run([13, 14], branchMade)).toEqual([4, 5, 6, 7]);
});

test("so is one PR GitHub keeps refusing to bring up to date, on its own", async () => {
  expect(await run([13], rebased)).toEqual([4, 5, 6, 7]);
});

test('and in "Merge, then verify", whose places in the line each start the next pass as they end', async () => {
  await run([13], rebased, "verify_after");
});
