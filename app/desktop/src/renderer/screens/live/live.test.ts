import { beforeAll, describe, expect, it } from "vitest";
import { loadStepWords } from "../../src/stepWords";
import type { FleetStatus, LiveFrame, OrderCard } from "../../../shared/contracts";
import { applyFrame, ingest, initialState } from "../../src/data/store";
import type { AgentLane, LaneStatus } from "./contracts";
import { selectProjectRow } from "../../src/data/selectors";
import { projectKey } from "./lanes";
import { selectStrip, stripHeadline } from "./strip";

// The agents' lines say their steps in plain words once the labeller has loaded (src/stepWords.ts).
beforeAll(() => loadStepWords());

const T0 = "2026-10-18T10:00:00.000Z";
const project = { machineId: "devbox", projectId: "storefront" } as const;

const lane = (laneId: string, status: LaneStatus, extra: Partial<AgentLane> = {}): AgentLane => ({
  laneId,
  role: "implementer",
  title: `task ${laneId}`,
  status,
  ...extra,
});

const card = (workstreamId: string, lanes: AgentLane[]): OrderCard => ({
  workstreamId,
  projectRef: project,
  title: "Round cart totals once",
  state: "open",
  phase: "working",
  needsYou: 0,
  settled: 0,
  total: lanes.length,
  lanes,
  prs: [],
  createdAt: T0,
  updatedAt: T0,
});

const snapshot: FleetStatus = {
  cursor: 0,
  attention: [],
  machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: T0, tags: [] }],
  projects: [
    { ...project, title: "storefront", workspaceRoot: "/srv/storefront", lastActivityAt: T0, threads: { running: 0, waiting: 0, idle: 0, failed: 0 } },
  ],
};

const state = (orders: OrderCard[] | undefined, frames: LiveFrame[] = []) => {
  let s = initialState();
  [s] = applyFrame(s, { t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } }, 0);
  [s] = applyFrame(s, { t: "snapshot", snapshot }, 0);
  if (orders !== undefined) s = ingest(s, { tool: "orders_board", input: {}, output: { orders, trains: [], at: T0 } });
  for (const f of frames) [s] = applyFrame(s, { t: "live", frame: f }, Date.parse(f.at));
  return s;
};

describe("the live strip", () => {
  // The lab saw the strip say one more agent than max agents allows for a moment: a finished agent's session stops
  // (its slot frees and the next agent starts) a beat before its task books the result.
  it("counts an agent as working until its session stops, as max agents does, never one too many", () => {
    const at = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();
    const base = state(
      [card("W1", [lane("T1", "working"), lane("T2", "queued")])],
      [{ at: at(1), full: true, lanes: [{ laneId: "T1", status: "working" }] }],
    );
    // T1's session stopped (its task still running, so the hub says idle) and T2 took the freed slot.
    const [next] = applyFrame(
      base,
      { t: "live", frame: { at: at(2), full: false, lanes: [{ laneId: "T1", status: "idle" }, { laneId: "T2", status: "starting" }] } },
      Date.parse(at(2)),
    );
    const s = selectStrip(project)(next);
    expect(s && stripHeadline(s)).toBe("1 agent working");
    expect(s?.agents).toBe(1);
    expect(s?.working).toBe(selectProjectRow(projectKey(project))(next)?.running);
  });
});
