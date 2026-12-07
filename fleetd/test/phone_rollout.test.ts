// The phone's over-the-air updates in stages (.github/release/phone-rollout.ts): what each stage serves as an update
// ages, is halted or pulled, per runtime version, and the channel's directory written from the updates' packages.
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { phoneMoving, served, type PhoneUpdate } from "../../.github/release/phone-rollout.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-11-27T10:00:00Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();

/** An update published `ago` before T0, for runtime version `runtime` on both platforms. */
const u = (id: string, ago: number, runtime = "f1", more: Partial<PhoneUpdate> = {}): PhoneUpdate => ({
  id,
  platforms: { ios: { id, runtime }, android: { id: `${id}-a`, runtime: `${runtime}-a` } },
  commit: "c".repeat(40),
  publishedAt: at(-ago),
  ...more,
});

/** What each stage serves iOS for runtime `runtime`: everyone's, stage50's, stage10's. */
function ios(updates: PhoneUpdate[], runtime = "f1") {
  const s = served({ updates }, T0).filter((x) => x.platform === "ios" && x.runtime === runtime);
  const of = (dir: string) => {
    const x = s.find((x) => x.dir === dir);
    return x === undefined ? undefined : `${x.from}${x.back ? " back" : ""}`;
  };
  return { everyone: of(""), stage50: of("stage50"), stage10: of("stage10") };
}

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

test("a halted update reaches nobody new: each stage serves the newest one before it that reached it", () => {
  const halted = u("bad", 2 * HOUR, "f1", { haltedAt: at(0) });
  expect(ios([halted, u("good", 10 * HOUR)])).toEqual({ everyone: "good", stage50: "good", stage10: "good" });
  // One published after it moves on as usual.
  expect(ios([u("next", 0), halted, u("good", 10 * HOUR)])).toEqual({ everyone: "good", stage50: "good", stage10: "next" });
  expect(phoneMoving({ updates: [halted, u("good", 10 * HOUR)] }, T0)).toBe(false);
});

test("only the newest update advances: a revert stops a bad update from going on to 50% and everyone", () => {
  // Good U0 is everyone's; bad U1 went to the first stage 30 minutes before its revert U2 was published.
  const updates = [u("revert", 0), u("bad", 30 * 60_000), u("good", 10 * HOUR)];
  const later = (ms: number) => {
    const s = served({ updates }, T0 + ms).filter((x) => x.platform === "ios");
    return Object.fromEntries(s.map((x) => [x.dir || "everyone", x.from]));
  };
  // At T0 + 2h45m, the bad one would be 3h15m out and everyone's without the rule; it stays at its first stage, which
  // the revert has taken over, so it reaches nobody more.
  expect(later(2 * HOUR + 45 * 60_000)).toEqual({ stage10: "revert", stage50: "revert", everyone: "good" });
  expect(later(3 * HOUR)).toEqual({ stage10: "revert", stage50: "revert", everyone: "revert" });
  // The ticker stops once the newest is everyone's: the stopped one doesn't keep it going.
  expect(phoneMoving({ updates }, T0 + 2 * HOUR)).toBe(true);
  expect(phoneMoving({ updates }, T0 + 3 * HOUR)).toBe(false);
});

test("a pulled update takes back everyone who has it: every stage serves its back copy until a newer one", () => {
  const pulled = u("bad", 2 * HOUR, "f1", { pulledAt: at(0) });
  expect(ios([pulled, u("good", 10 * HOUR)])).toEqual({ everyone: "bad back", stage50: "bad back", stage10: "bad back" });
  // The next update goes out over it, stage by stage, the back copy serving the stages it hasn't reached.
  expect(ios([u("fix", 0), pulled, u("good", 10 * HOUR)])).toEqual({ everyone: "bad back", stage50: "bad back", stage10: "fix" });
});

test("each runtime version has its own stages: an update never reaches a build of another fingerprint", () => {
  const updates = [u("f2-new", 0, "f2"), u("f1-old", 10 * HOUR, "f1")];
  expect(ios(updates, "f1")).toEqual({ everyone: "f1-old", stage50: "f1-old", stage10: "f1-old" });
  expect(ios(updates, "f2")).toEqual({ everyone: undefined, stage50: undefined, stage10: "f2-new" });
  // Android's go by Android's runtime version.
  const android = served({ updates }, T0).filter((x) => x.platform === "android");
  expect(new Set(android.map((x) => x.runtime))).toEqual(new Set(["f1-a", "f2-a"]));
});
