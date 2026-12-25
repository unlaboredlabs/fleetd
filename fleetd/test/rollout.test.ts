// The rollout of numbered builds (D701): which build a hub picks (src/update/rollout.ts), how a version reads, and the
// release side's pure rules (.github/release/rollout.ts): what's new in plain words, which builds stay listed, the
// first ring's gate and the desktop app's stage feeds.
import { expect, test } from "bun:test";
import { feedBuild, prune } from "../../.github/release/rollout.ts";
import { pick, type Picker, type Rollout, type RolloutBuild } from "../src/update/rollout.ts";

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

test("a build newer than the one going out stays, and the reason says which is which", () => {
  const r: Rollout = { builds: [b(2), b(1, { passedAt: ago(5) })] };
  expect(pick(r, fast(70), b(2).version, NOW)).toEqual({ kind: "stay", why: "it runs a newer build than the one going out to workspaces now" });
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

test("a build everyone gets at once leaves the ones it follows listed for 2 hours, so a download begun on one ends", () => {
  const nine = (n: number, hours: number, more: Partial<RolloutBuild> = {}) => b(n, { build: `0.9.${n}`, version: `0.9.${n}+20261124.abc1234`, publishedAt: ago(hours), ...more });
  // 0.9.7's next build came out an hour ago, 0.9.6's 3 hours ago. None before the urgent one passed.
  const builds = [nine(9, 0.5, { passedAt: ago(24), urgentAt: ago(0.4) }), nine(8, 1), nine(7, 3), nine(6, 6), nine(5, 7)];
  expect(prune(builds, NOW).map((x) => x.build)).toEqual(["0.9.9", "0.9.8", "0.9.7"]);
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
