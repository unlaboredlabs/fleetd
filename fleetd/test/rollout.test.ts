// The rollout of numbered builds (D701): which build a hub picks (src/update/rollout.ts), how a version reads, and the
// release side's pure rules (.github/release/rollout.ts): what's new in plain words, which builds stay listed, the
// first ring's gate and the desktop app's stage feeds.
import { expect, test } from "bun:test";
import { feedBuild, prune } from "../../.github/release/rollout.ts";
import { parseSpeed, pick, type Picker, type Rollout, type RolloutBuild } from "../src/update/rollout.ts";

const NOW = Date.parse("2026-11-23T12:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const sha = "a".repeat(64);
const b = (n: number, more: Partial<RolloutBuild> = {}): RolloutBuild => ({
  build: `2026.11.23.${n}`,
  version: `0.0.0-edge.2026112310${String(n).padStart(2, "0")}.${n}+abc${n}def`,
  commit: String(n).repeat(40),
  publishedAt: ago(5 - n / 10),
  sha256: { "fleetd-bun-linux-x64": sha },
  ...more,
});
const fast = (bucket: number): Picker => ({ ring: "everyone", bucket, speed: "fast" });

test("a hub takes the newest build that reached its bucket, never an older one than it runs", () => {
  const r: Rollout = { builds: [b(3, { passedAt: ago(0.5) }), b(2, { passedAt: ago(1.5) }), b(1, { passedAt: ago(4) })] };
  const running = b(1).version;
  expect(pick(r, fast(5), running, NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.3" }, back: false });
  expect(pick(r, fast(30), running, NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.2" } });
  expect(pick(r, fast(80), running, NOW)).toMatchObject({ kind: "stay" });
  // On build 3 already (say by `fleetd update` by hand), a bucket 2 hasn't reached keeps it.
  expect(pick(r, fast(30), b(3).version, NOW)).toMatchObject({ kind: "stay", why: "it runs a newer build than the ones that reach it" });
  // A build that never passed the first ring reaches only the first ring's throwaway workspace.
  const fresh: Rollout = { builds: [b(4), ...r.builds] };
  expect(pick(fresh, fast(0), running, NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.3" } });
  expect(pick(fresh, { ring: "first", bucket: 99, speed: "fast" }, running, NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.4" } });
  // A hub on a build from before rollouts (not listed, older) moves; one on a newer unlisted build stays.
  expect(pick(r, fast(99), "0.0.0-edge.202611200000+abcdef0", NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.1" } });
  expect(pick(r, fast(99), "0.0.0-edge.202611240000.1+abcdef0", NOW)).toMatchObject({ kind: "stay" });
});

test("halted builds go to nobody new; a pulled one sends its hubs back to the build before", () => {
  const halted: Rollout = { builds: [b(2, { passedAt: ago(4), haltedAt: ago(1) }), b(1, { passedAt: ago(5) })] };
  expect(pick(halted, fast(0), b(1).version, NOW)).toMatchObject({ kind: "stay" });
  // A hub already on the halted build keeps it.
  expect(pick(halted, fast(0), b(2).version, NOW)).toMatchObject({ kind: "stay" });
  const pulled: Rollout = { builds: [b(2, { passedAt: ago(4), pulledAt: ago(1) }), b(1, { passedAt: ago(5) })] };
  expect(pick(pulled, fast(70), b(2).version, NOW)).toMatchObject({ kind: "move", back: true, build: { build: "2026.11.23.1" } });
  expect(pick(pulled, fast(70), b(1).version, NOW)).toMatchObject({ kind: "stay" });
});

test("an app pulled alone leaves the desktop feeds for the app before it, and its hubs keep the build", () => {
  const r: Rollout = { builds: [b(2, { passedAt: ago(4), appPulledAt: ago(1) }), b(1, { passedAt: ago(5) })] };
  const all = () => true;
  expect(feedBuild(r, 100, NOW, all)).toBe("2026.11.23.1");
  expect(feedBuild({ builds: [b(2, { passedAt: ago(4) }), b(1, { passedAt: ago(5) })] }, 100, NOW, all)).toBe("2026.11.23.2");
  // A later build that ships the same app (no desktop change) is off the feeds with it.
  const carried: Rollout = { builds: [b(3, { passedAt: ago(4), appVersion: b(2).version }), ...r.builds] };
  expect(feedBuild(carried, 100, NOW, all)).toBe("2026.11.23.1");
  // Pulled by naming a later build that only carries it (no desktop change since): off the feeds all the same.
  const byCarrier: Rollout = {
    builds: [b(3, { passedAt: ago(4), appVersion: b(2).version, appPulledAt: ago(1) }), b(2, { passedAt: ago(5), appVersion: b(2).version }), b(1, { passedAt: ago(6), appVersion: b(1).version })],
  };
  expect(feedBuild(byCarrier, 100, NOW, all)).toBe("2026.11.23.1");
  // Hubs never read it: a hub on build 2 stays, one on build 1 moves up to it.
  expect(pick(r, fast(70), b(2).version, NOW)).toMatchObject({ kind: "stay" });
  expect(pick(r, fast(70), b(1).version, NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.2" } });
});

test("Update speed Steady takes only builds out 2 days and never halted; old channel names map to speeds", () => {
  const steady: Picker = { ring: "everyone", bucket: 0, speed: "steady" };
  const r: Rollout = {
    builds: [b(3, { passedAt: ago(5) }), b(2, { publishedAt: ago(49), passedAt: ago(48), haltedAt: ago(40) }), b(1, { publishedAt: ago(50), passedAt: ago(49) })],
  };
  expect(pick(r, steady, "0.0.0-edge.202611200000.1+abc", NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.1" } });
  // Halted once and resumed: Fast hubs take it again, Steady ones never.
  const resumed: Rollout = { builds: [b(2, { publishedAt: ago(49), passedAt: ago(48), wasHalted: true }), b(1, { publishedAt: ago(50), passedAt: ago(49) })] };
  expect(pick(resumed, steady, "0.0.0-edge.202611200000.1+abc", NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.1" } });
  expect(pick(resumed, fast(0), "0.0.0-edge.202611200000.1+abc", NOW)).toMatchObject({ kind: "move", build: { build: "2026.11.23.2" } });
  expect(parseSpeed("stable")).toBe("steady");
  expect(parseSpeed("edge")).toBe("fast");
  expect(parseSpeed("nightly")).toBe("fast");
  expect(parseSpeed("weird")).toBeUndefined();
});

test("day-numbered builds stay listed for good, so a hub still on one moves to 0.9.x however long it was away", () => {
  const nine = (n: number, more: Partial<RolloutBuild>) => ({ ...b(n, more), build: `0.9.${n}`, version: `0.9.${n}+20261124.abc1234` });
  const builds = [nine(1, { publishedAt: ago(1), passedAt: ago(0.5) }), nine(0, { publishedAt: ago(5), passedAt: ago(4) }), b(3, { publishedAt: ago(30), passedAt: ago(29) }), b(2, { publishedAt: ago(31), passedAt: ago(30) }), b(1, { publishedAt: ago(32), passedAt: ago(31) })];
  // 0.9.0 reached everyone: everything older would go but the day-numbered builds, kept for hubs still on them.
  expect(prune(builds, NOW).map((x) => x.build)).toEqual(["0.9.1", "0.9.0", "2026.11.23.3", "2026.11.23.2", "2026.11.23.1"]);
  // A year on, past the Steady window and the cap on listed builds alike, they are all still there.
  const many = Array.from({ length: 70 }, (_, i) => nine(100 - i, { publishedAt: ago(i), passedAt: ago(i) }));
  const later = prune([...many, ...builds.slice(2)], NOW + 365 * 24 * 3_600_000);
  expect(later.map((x) => x.build).slice(-3)).toEqual(["2026.11.23.3", "2026.11.23.2", "2026.11.23.1"]);
  // A hub on one of them, its build listed, takes 0.9.0.
  expect(pick({ builds: prune(builds, NOW) }, fast(80), b(1).version, NOW)).toMatchObject({ kind: "move", build: { build: "0.9.0" } });
});
