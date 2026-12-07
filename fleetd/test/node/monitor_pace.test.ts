// A Monitor's lines wake its agent at most once a minute: the session's hook pipes a Monitor's stdout through
// `fleetd monitor-pace`, which batches lines and lets what it holds out the moment the command exits.
import { expect, test } from "bun:test";
import { Pacer } from "../../src/node/monitor_pace.ts";

/** A pacer on a clock the test moves. */
function rig() {
  let now = 1_000_000;
  let timer: { at: number; fn: () => void } | undefined;
  const out: { at: number; lines: string[] }[] = [];
  const pacer = new Pacer({
    now: () => now,
    setTimer: (fn, ms) => (timer = { at: now + ms, fn }),
    clearTimer: () => (timer = undefined),
    emit: (text) => out.push({ at: now, lines: text.replace(/\n$/, "").split("\n") }),
  });
  /** Moves the clock to `ms` after the start, firing the timer on the way. */
  const at = (ms: number) => {
    const to = 1_000_000 + ms;
    while (timer && timer.at <= to) {
      const t = timer;
      timer = undefined;
      now = t.at;
      t.fn();
    }
    now = to;
  };
  const wakes = () => out.map((o) => [o.at - 1_000_000, o.lines]);
  return { pacer, at, wakes };
}

test("a one-line Monitor wakes the agent the moment its command exits", () => {
  const { pacer, at, wakes } = rig();
  at(25 * 60_000);
  pacer.write("done exit=1\n");
  pacer.end();
  expect(wakes()).toEqual([[25 * 60_000, ["done exit=1"]]]);
  // Nothing more goes out after it.
  at(30 * 60_000);
  expect(wakes()).toHaveLength(1);
});
