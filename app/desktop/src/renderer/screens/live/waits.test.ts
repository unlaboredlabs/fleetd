import { describe as group, expect, it } from "vitest";
import type { AgentLane, LaneStatus } from "./contracts";
import { STUCK_AFTER_MS } from "./waits";
import { atTime, describe } from "./words";

// The agents list's waiting rows: what each waits for in plain words, how long, and only a stuck one in the warning
// tone. The reasons are the hub's and the cloud's own (slots/board.ts, the cloud's still_up.ts and where.ts).

const NOW = Date.parse("2026-12-11T21:30:00.000Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const lane = (status: LaneStatus, extra: Partial<AgentLane> = {}): AgentLane => ({ laneId: "T1", role: "implementer", title: "task", status, ...extra });
/** The row's line as it reads now. */
const row = (l: AgentLane) => {
  const line = atTime(describe(l), NOW);
  return { words: line.words, tone: line.tone };
};

/** Words no row may say: fleetd's internals. */
const JARGON = /Monitor|\bbox\b|working copy|\bcap\b/iu;

group("a waiting row", () => {
  it("says what an agent waits on of its own in plain words, with how long, from its Monitor's description", () => {
    const own = (watch: string, min = 6) => row(lane("idle", { statusReason: `waiting on its Monitor ${watch}`, waitingSince: ago(min) }));
    expect(own('"pre-push check"')).toEqual({ words: "running its checks before pushing · 6 min", tone: "quiet" });
    expect(own('"hub fix pre-push check", "desktop fix pre-push check"', 14).words).toBe("running its checks before pushing · 14 min");
    expect(own('"cloud deploy with the boot service" in its box').words).toBe("waiting for the cloud's next deploy · 6 min");
    expect(own('"Baseline bench run ends (pid 3065654)"').words).toBe("running a benchmark · 6 min");
    expect(own('"PR #2701 merges"').words).toBe("waiting for its PR to merge · 6 min");
    // A description of no kind it knows is the agent's own words, quoted.
    expect(own('"Wait for part branches moving on origin"').words).toBe("waiting for “part branches moving on origin” · 6 min");
    expect(row(lane("idle", { statusReason: "its box is still up", waitingSince: ago(3) })).words).toBe("still running on fleetd's computers · 3 min");
  });

  it("says an agent's wait on its PR (the hub's wait_ci) plainly", () => {
    const ci = (reason: string) => row(lane("idle", { statusReason: reason, waitingSince: ago(9) }));
    expect(ci("waiting on wait_ci for https://github.com/acme/app/pull/7 (until it merges)")).toEqual({ words: "waiting for its PR to merge · 9 min", tone: "quiet" });
    expect(ci("waiting on wait_ci for https://github.com/acme/app/pull/7").words).toBe("waiting for its PR's checks · 9 min");
  });

  it("says a queued agent's wait for a slot plainly, naming the machine, with no internals", () => {
    const queued = (reason: string) => row(lane("queued", { statusReason: reason, waitingSince: ago(25) }));
    const devbox = queued("machine cap: 15 of 15 running on devbox (set); its working copy and any work it hasn't pushed are on devbox, so it goes on there once that machine has room for another agent");
    expect(devbox).toEqual({ words: "waiting for a free slot on devbox (15 of 15 busy) · 25 min", tone: "quiet" });
    expect(queued("machine cap: 2 of 2 running on air-box (memory 18 GB), and fleetd's computers are full: 2 of 2 at once").words).toBe(
      "waiting for a free slot on air-box or on fleetd's computers (all busy) · 25 min",
    );
    expect(queued("its work is on fleetd's computers, and they are full: 3 of 3 at once").words).toBe("waiting for a free slot on fleetd's computers (3 of 3 busy) · 25 min");
    expect(queued("fleet cap: 40 of 40 running").words).toBe("waiting for a free slot (40 of 40 agents running) · 25 min");
    expect(queued("Max agents: 4 of 4 running").words).toBe("waiting for a free slot: this bot runs up to 4 agents at once · 25 min");
    expect(queued("Max agents: 1 of 1 running").words).toBe("waiting for a free slot: this bot runs up to 1 agent at once · 25 min");
    for (const r of [devbox.words, queued("machine cap: 1 of 1 running on big (memory 18 GB); hosted sandboxes take only agents on a Claude account, not this machine's own login").words])
      expect(r).not.toMatch(JARGON);
  });

  it("puts a reason it has no words for plainly, never in the board's internal words", () => {
    const queued = (reason: string) => row(lane("queued", { statusReason: reason })).words;
    const other = queued("its repo isn't on GitHub; its working copy and any work it hasn't pushed are on devbox; machine cap reached");
    expect(other).toBe("waiting to start: its repo isn't on GitHub; its unpushed work is on devbox; the machine's limit reached");
    expect(other).not.toMatch(JARGON);
  });

  it("says how long from the first moment, and hours and days as they pass", () => {
    const at = (min: number) => row(lane("queued", { statusReason: "fleet cap: 1 of 1 running", waitingSince: ago(min) })).words;
    expect(at(0.5)).toBe("waiting for a free slot (1 of 1 agents running) · under a minute");
    // A start a little after the app's now (the hub's clock ahead): only just begun, never a negative time.
    expect(at(-2)).toBe("waiting for a free slot (1 of 1 agents running) · under a minute");
    expect(at(72)).toMatch(/· 1 h 12 min$/u);
    expect(at(60 * 27)).toMatch(/· 1 d 3 h$/u);
  });
});

group("a stuck row", () => {
  it("stands out once it has waited on its own job past the limit; a queued wait never does by time alone", () => {
    const own = (min: number) => row(lane("idle", { statusReason: 'waiting on its Monitor "pre-push check"', waitingSince: ago(min) })).tone;
    expect(STUCK_AFTER_MS).toBe(60 * 60_000);
    expect(own(59)).toBe("quiet");
    expect(own(61)).toBe("warning");
    expect(row(lane("queued", { statusReason: "machine cap: 15 of 15 running on devbox (set)", waitingSince: ago(600) })).tone).toBe("quiet");
  });

  it("never stands out for a wait on its PR, which the merge train moves, however long", () => {
    for (const reason of ["waiting on wait_ci for https://github.com/acme/app/pull/7 (until it merges)", 'waiting on its Monitor "PR #2701 merges"'])
      expect(row(lane("idle", { statusReason: reason, waitingSince: ago(300) })).tone).toBe("quiet");
  });

  it("stands out when it can't start until an admin changes a setting", () => {
    const kept = row(
      lane("queued", {
        statusReason:
          "the workspace's agents run on fleetd's computers only, and its working copy and any work it hasn't pushed are on devbox: an admin picks Your machines first for Linux machine in Settings › Machines",
      }),
    );
    expect(kept).toEqual({ words: "can't start until an admin lets it run on your machines: its unpushed work is on devbox", tone: "warning" });
    // Full is a wait for a slot, not a setting.
    expect(row(lane("queued", { statusReason: "the workspace's agents run on fleetd's computers only, and they are full: 3 of 3 at once" })).tone).toBe("quiet");
  });

  it("stands out when it waits for a machine that is offline, or its own machine is", () => {
    expect(row(lane("queued", { statusReason: "machine devbox is offline" }))).toEqual({ words: "waiting for devbox to come back online", tone: "warning" });
    // Only the hub's whole sentence: another reason with a clause ending "is offline" isn't read as one.
    expect(row(lane("queued", { statusReason: "machine cap: 2 of 2 running on devbox (set); its other machine is offline" })).tone).toBe("quiet");
    expect(atTime(describe(lane("idle", { statusReason: 'waiting on its Monitor "pre-push check"' }), true), NOW)).toMatchObject({ words: "its machine is offline", tone: "warning" });
    expect(row(lane("stalled"))).toEqual({ words: "stalled", tone: "warning" });
  });
});
