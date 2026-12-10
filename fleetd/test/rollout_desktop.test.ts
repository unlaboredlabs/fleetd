// The desktop app's feeds (.github/release/rollout.ts `stageSources`): every app takes a build as soon as it is listed,
// without the first ring's self-check (a check of the hub and the node), the cloud's half of the gate or the stages,
// which still hold hubs (src/update/rollout.ts `pick`). The app stops a bad build itself
// (app/desktop/src/main/update-guard.ts).
import { expect, test } from "bun:test";
import { stageSources } from "../../.github/release/rollout.ts";
import { pick, type Rollout, type RolloutBuild } from "../src/update/rollout.ts";

const NOW = Date.parse("2026-12-09T16:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const b = (n: number, more: Partial<RolloutBuild> = {}): RolloutBuild => ({
  build: `0.9.${n}`,
  version: `0.9.${n}+20261209.abc${n}def`,
  appVersion: `0.9.${n}+20261209.abc${n}def`,
  commit: String(n % 10).repeat(40),
  publishedAt: ago(30),
  sha256: { "fleetd-bun-linux-x64": "a".repeat(64) },
  ...more,
});
const all = () => true;
const feeds = (r: Rollout) => Object.fromEntries(stageSources(r, NOW, all).map((s) => [s.feed, s.from]));

test("every desktop feed offers a build as soon as it is listed, while hubs still wait on the first ring, the cloud and the stages", () => {
  // 0.9.232 was just published, before the first ring's self-check; 0.9.231 passed it a minute ago and waits on the
  // cloud; 0.9.230 passed it all 2 hours ago.
  const r: Rollout = { builds: [b(232), b(231, { hubPassedAt: ago(1) }), b(230, { hubPassedAt: ago(130), passedAt: ago(120) })] };
  expect(feeds(r)).toEqual({ stage10: "0.9.232", stage50: "0.9.232", latest: "0.9.232" });
  // Hubs: none takes 0.9.232 before the self-check, nor 0.9.231 before the cloud's half; 0.9.230 reached only the first
  // two stages.
  expect(pick(r, { ring: "everyone", bucket: 5, speed: "fast" }, b(230).version, NOW)).toMatchObject({ kind: "stay" });
  expect(pick(r, { ring: "everyone", bucket: 80, speed: "fast" }, "0.9.229+20261209.abc229def", NOW)).toMatchObject({ kind: "stay" });
});

test("a halted or pulled build is on no desktop feed, passed or not, and an urgent one is on every feed at once", () => {
  for (const passed of [{}, { hubPassedAt: ago(5) }]) {
    expect(feeds({ builds: [b(231, { ...passed, haltedAt: ago(1) }), b(230, passed)] }).latest).toBe("0.9.230");
    expect(feeds({ builds: [b(231, { ...passed, pulledAt: ago(1) }), b(230, passed)] }).latest).toBe("0.9.230");
  }
  expect(feeds({ builds: [b(231, { urgentAt: ago(1), passedAt: ago(200) }), b(230)] }).stage10).toBe("0.9.231");
  // Every build halted: edge's own latest stays as it is.
  expect(feeds({ builds: [b(231, { haltedAt: ago(1) })] }).latest).toBeUndefined();
});
