// The first ring's self-check on a throwaway workspace (.github/release/first-ring.ts, first-ring.yml): which build a
// run checks and which it starts from, read from rollout.json as edge lists it; and how a finished update run is judged.
// Before it, the check ran on fleetd's own self-hosted workspace alone, and once that was off nothing passed.
import { expect, test } from "bun:test";
import { ASSET, judge, linked, plan, planLines } from "../../.github/release/first-ring.ts";
import type { UpdatePart, UpdateRun } from "../src/shared/contracts.ts";
import type { Rollout, RolloutBuild } from "../src/update/rollout.ts";

const sha = (n: number) => String(n % 10).repeat(64);
const b = (n: number, more: Partial<RolloutBuild> = {}): RolloutBuild => ({
  build: `0.9.${n}`,
  version: `0.9.${n}+20261203.abc${n}`,
  commit: String(n % 10).repeat(40),
  publishedAt: "2026-12-03T08:00:00Z",
  sha256: { [ASSET]: sha(n), "fleetd-bun-darwin-arm64": sha(n + 1) },
  ...more,
});
const passed = { hubPassedAt: "2026-12-03T07:44:25Z", passedAt: "2026-12-03T07:59:38Z" };

test("edge as it stood on Dec 3: the newest build is checked, from the newest that passed, and the ones between are skipped", () => {
  const r: Rollout = { builds: [156, 155, 154, 153, 152, 151, 150, 149, 148].map((n) => b(n)).concat([b(147, passed), b(146, passed)]) };
  const p = plan(r, undefined, false);
  expect(p).toMatchObject({ kind: "check", build: { build: "0.9.156" }, from: { build: "0.9.147" } });
  expect(planLines(p)).toBe(
    [
      "check=true",
      "build=0.9.156",
      "version=0.9.156+20261203.abc156",
      `commit=${"6".repeat(40)}`,
      "from=0.9.147",
      "from_version=0.9.147+20261203.abc147",
      `from_asset=${ASSET}-${"7".repeat(16)}`,
      `from_sha256=${"7".repeat(64)}`,
      "",
    ].join("\n"),
  );
});

test("a build already passed is nothing to do, but a dry run checks it all the same; a halted or pulled one is skipped", () => {
  const r: Rollout = { builds: [b(3, passed), b(2, passed), b(1, passed)] };
  expect(plan(r, undefined, false)).toEqual({ kind: "none", why: "0.9.3 already passed the first ring's self-check" });
  expect(plan(r, undefined, true)).toMatchObject({ kind: "check", build: { build: "0.9.3" }, from: { build: "0.9.2" } });
  expect(planLines(plan(r, undefined, false))).toBe("check=false\nwhy=0.9.3 already passed the first ring's self-check\n");

  // The newest is halted: the one before it is checked, from a passed build that wasn't pulled.
  const held: Rollout = { builds: [b(5, { haltedAt: "x" }), b(4), b(3, { ...passed, pulledAt: "x" }), b(2, passed)] };
  expect(plan(held, undefined, false)).toMatchObject({ kind: "check", build: { build: "0.9.4" }, from: { build: "0.9.2" } });
  expect(plan(held, "0.9.5", false)).toEqual({ kind: "none", why: "0.9.5 is halted" });
  expect(plan(held, "0.9.9", false)).toEqual({ kind: "none", why: "0.9.9 isn't in rollout.json" });
});

test("a build named by hand is checked; with no passed build before it, from the one before; with none, nothing", () => {
  const r: Rollout = { builds: [b(3), b(2), b(1)] };
  expect(plan(r, "0.9.2", false)).toMatchObject({ kind: "check", build: { build: "0.9.2" }, from: { build: "0.9.1" } });
  expect(plan(r, "0.9.1", false)).toEqual({ kind: "none", why: "no build before 0.9.1 to update from" });
  // A build without the runner's CLI can be neither.
  const mac: Rollout = { builds: [b(2, { sha256: { "fleetd-bun-darwin-arm64": sha(1) } }), b(1)] };
  expect(plan(mac, undefined, false)).toEqual({ kind: "none", why: `0.9.2 has no ${ASSET}` });
});

const part = (p: Partial<UpdatePart> & Pick<UpdatePart, "part" | "state">): UpdatePart => ({ name: p.part === "hub" ? "the hub" : "first-ring", from: "0.9.147+20261203.abc147", ...p });
const run = (parts: UpdatePart[], to = "0.9.156+20261203.abc156"): UpdateRun => ({
  id: "u1",
  channel: "edge",
  startedAt: "2026-12-03T14:00:00Z",
  finishedAt: "2026-12-03T14:04:00Z",
  to,
  parts,
});
const V = "0.9.156+20261203.abc156";

test("it passes once the workspace passed its self-check on the build and its node took it; Claude Code's part doesn't count", () => {
  const ok = judge(run([part({ part: "hub", state: "done", message: "runs 0.9.156" }), part({ part: "node", machineId: "first-ring", state: "done" }), part({ part: "claude", state: "failed" })]), V);
  expect(ok).toEqual({ pass: true, words: "the hub: done (runs 0.9.156); first-ring: done" });
});

test("a failed self-check, a node that didn't take it, no node, or another build: it fails, saying why", () => {
  const node = part({ part: "node", machineId: "first-ring", state: "done" });
  expect(judge(run([part({ part: "hub", state: "rolled_back", stage: "health", message: "0.9.156 failed its self-check (first-ring didn't relink within 3 min), so 0.9.147 was put back" }), node]), V)).toEqual({
    pass: false,
    words: "the workspace didn't pass its self-check: the hub: rolled_back (0.9.156 failed its self-check (first-ring didn't relink within 3 min), so 0.9.147 was put back)",
  });
  expect(judge(run([part({ part: "hub", state: "done" }), part({ part: "node", machineId: "first-ring", state: "rolled_back", message: "didn't come up" })]), V)).toEqual({
    pass: false,
    words: "a node didn't take it: first-ring: rolled_back (didn't come up)",
  });
  expect(judge(run([part({ part: "hub", state: "done" })]), V)).toEqual({ pass: false, words: "no node took part, so nothing relinked" });
  expect(judge(run([part({ part: "hub", state: "done" }), node], "0.9.157+20261203.abc157"), V)).toEqual({
    pass: false,
    words: `the workspace went to 0.9.157+20261203.abc157, not ${V}`,
  });
  expect(judge(run([node]), V)).toEqual({ pass: false, words: "the run has no part for the workspace" });
});

test("the update starts only once the worker is past \"starting\": at its welcome its session stream isn't live yet", () => {
  const m = { machineId: "first-ring", nodeVersion: "0.9.147+20261203.abc147" };
  // What the workspace writes at the welcome: an update started then skipped the node as offline (First ring's run on
  // this change's first head).
  expect(linked({ ...m, status: "degraded", degradedCause: "starting" })).toBe(false);
  expect(linked({ ...m, status: "offline" })).toBe(false);
  expect(linked(undefined)).toBe(false);
  // Its runner check answered: online, or degraded as the stand-in claude isn't logged in.
  expect(linked({ ...m, status: "online" })).toBe(true);
  expect(linked({ ...m, status: "degraded", degradedCause: "claude_login" })).toBe(true);
});
