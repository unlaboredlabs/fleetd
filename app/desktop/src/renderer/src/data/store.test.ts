import { describe, expect, it } from "vitest";
import { applyFrame, ingest, initialState, type DataState } from "./store";
import { leadLaneId, selectConnection, selectLeadAtWork, selectLiveAgent, selectLiveAgents, selectProjectRow, selectProjectWork } from "./selectors";
import { AT, card, event, lane, live, liveLane, project, snapshot } from "./fixtures.test-util";
import type { HubFrame } from "../../../shared/hub";

const run = (frames: readonly HubFrame[], from: DataState = initialState()): DataState =>
  frames.reduce((s, f) => applyFrame(s, f, Date.parse("2026-10-19T10:00:00.000Z"))[0], from);

const work = selectProjectWork("devbox/storefront");

const withBoard = (s: DataState, cards = [card("W1")]): DataState =>
  ingest(s, { tool: "orders_board", input: {}, output: { at: "2026-10-19T10:00:00.000Z", orders: cards, trains: [] } });

describe("connection", () => {
  it("a parked lead stays stoppable without a running session until its live lane clears", () => {
    const key = "devbox/storefront";
    const loaded = snapshot(1);
    if (loaded.t !== "snapshot") throw new Error("expected a snapshot");
    const chats = [{ projectRef: project, needsYou: false, lastSeq: 1, leadWorking: false }];
    const paused = run([live(), { ...loaded, snapshot: { ...loaded.snapshot, chats } }, {
      t: "live", frame: { at: AT, full: true, lanes: [liveLane(leadLaneId(project), "parked")] },
    }]);
    expect(selectLeadAtWork(key)(paused)).toBe("live");
    const stopped = run([{ t: "live", frame: { at: AT, full: true, lanes: [] } }], paused);
    expect(selectLeadAtWork(key)(stopped)).toBeUndefined();
  });

  it("a billing-held start restored on reconnect is not working or stoppable, until it resumes", () => {
    const key = "devbox/storefront";
    const loaded = snapshot(1);
    if (loaded.t !== "snapshot") throw new Error("expected a snapshot");
    const chats = [{ projectRef: project, needsYou: false, lastSeq: 1, leadWorking: true }];
    const frame = (failed?: { reason: string; retryAt?: string }): HubFrame => ({
      t: "live",
      frame: { at: AT, full: true, lanes: [liveLane(leadLaneId(project), "working", {
        activity: { since: AT, activity: { kind: "starting", text: "Starting", ...(failed && { failed }) } },
      })] },
    });
    const blocked = withBoard(run([live(), { ...loaded, snapshot: { ...loaded.snapshot, chats } }, frame({ reason: "This workspace has no plan or credits" })]), []);
    expect(selectLeadAtWork(key)(blocked)).toBeUndefined();
    expect(selectProjectRow(key)(blocked)).toMatchObject({ leadWorking: false, status: "Blocked" });
    for (const resumed of [frame(), frame({ reason: "No computer free", retryAt: AT })]) {
      expect(selectLeadAtWork(key)(run([resumed], blocked))).toBe("live");
    }
  });

  it("reads nothing until a snapshot lands after every (re)connect, and keeps the last connection's board meanwhile", () => {
    let s = run([live()]);
    expect(selectConnection(s).view).toBe("skeleton");
    s = withBoard(run([snapshot(10)], s));
    expect(selectConnection(s).view).toBe("live");
    expect(work(s)?.orders).toEqual(["W1"]);

    s = run([{ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } }, live()], s);
    expect(selectConnection(s).view).toBe("skeleton");
    expect(s.live.stale).toBe(true);
    expect(work(s)?.orders).toEqual(["W1"]);
    s = run([snapshot(12)], s);
    expect(selectConnection(s).view).toBe("live");
    expect(work(s)?.orders).toEqual(["W1"]);
  });

  it("ignores an event it already applied", () => {
    const s = run([live(), snapshot(10), event(9, "workstream.state", { workstreamId: "W1", state: "stopped" })]);
    expect(s.cursor).toBe(10);
    expect(s.events).toHaveLength(0);
  });
});

describe("events patch what they change", () => {
  it("drops the idle wait in both the list and the detail panel when a reply queues the agent before the next list read", () => {
    const row = { ...lane("T1", "idle"), projectRef: project, projectTitle: "Storefront", statusReason: "waiting on its lead's answer", waitingSince: AT };
    const waiting = ingest(run([live(), snapshot(1)]), { tool: "agents_list", input: {}, output: { at: AT, agents: [row] } });
    const detail = selectLiveAgent("devbox/storefront/T1");
    expect(detail(waiting)?.row.statusReason).toBe(row.statusReason);
    const queued = run([event(2, "steer.queued", { taskId: "T1" }), { t: "live", frame: { at: AT, full: true, lanes: [liveLane("T1", "queued")] } }], waiting);
    const agent = detail(queued);
    expect(agent).toBe(selectLiveAgents(queued)?.[0]);
    expect(agent?.row.status).toBe("queued");
    expect(agent?.row.statusReason).toBeUndefined();
    expect(agent?.row.waitingSince).toBeUndefined();
  });

  it("scoped boards replace only their bot's orders", () => {
    let s = withBoard(run([live(), snapshot(1)]), [card("W1"), card("W9", { projectRef: { machineId: "buildbox", projectId: "acme" } })]);
    s = ingest(s, {
      tool: "orders_board",
      input: { projectRef: project },
      output: { at: "2026-10-19T10:00:00.000Z", orders: [card("W3")], trains: [] },
    });
    expect(Object.keys(s.orders ?? {}).sort()).toEqual(["W3", "W9"]);
  });
});
