import { describe, expect, it } from "vitest";
import { applyFrame, ingest, initialState, VIDEO_KEPT, type DataState } from "./store";
import { projectStateWord, selectConnection, selectNeedsYou, selectProjectRow, selectProjectWork } from "./selectors";
import { card, event, live, project, snapshot } from "./fixtures.test-util";
import type { HubFrame } from "../../../shared/hub";

const run = (frames: readonly HubFrame[], from: DataState = initialState()): DataState =>
  frames.reduce((s, f) => applyFrame(s, f, Date.parse("2026-10-19T10:00:00.000Z"))[0], from);

const work = selectProjectWork("devbox/storefront");

const withBoard = (s: DataState, cards = [card("W1")]): DataState =>
  ingest(s, { tool: "orders_board", input: {}, output: { at: "2026-10-19T10:00:00.000Z", orders: cards, trains: [] } });

describe("connection", () => {
  it("shows skeletons until a snapshot lands after every (re)connect, and drops the old connection's call data", () => {
    let s = run([live()]);
    expect(selectConnection(s).view).toBe("skeleton");
    s = withBoard(run([snapshot(10)], s));
    expect(selectConnection(s).view).toBe("live");
    expect(work(s)?.orders).toEqual(["W1"]);

    s = run([{ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } }, live()], s);
    expect(selectConnection(s).view).toBe("skeleton");
    expect(s.live.stale).toBe(true);
    s = run([snapshot(12)], s);
    expect(selectConnection(s).view).toBe("live");
    expect(work(s)).toBeUndefined();
  });

  it("shows the watched session's newest frame and drops an older one a slow link brings late", () => {
    const frame = (seq: number) => ({ t: "browser_frame" as const, frame: { sessionId: "B1", seq, jpegB64: `f${String(seq)}`, width: 2, height: 2, control: "agent" } });
    const s = run([live(), frame(2), frame(1)]);
    expect(s.browserFrame?.jpegB64).toBe("f2");
    expect(run([frame(3)], s).browserFrame?.jpegB64).toBe("f3");
  });

  it("keeps every H.264 frame since the last keyframe, in order, for the decoder, however many land in one render", () => {
    const h264 = (seq: number, key = false) => ({ t: "browser_frame" as const, frame: { sessionId: "B1", seq, h264B64: `h${String(seq)}`, ...(key ? { key: true } : {}), width: 2, height: 2, control: "agent" } });
    const seqs = (s: DataState) => s.browserVideo?.frames.map((f) => f.seq);
    // Three in one batch: the picture is the newest, the decoder has all three.
    let s = run([live(), h264(1, true), h264(2), h264(3)]);
    expect(s.browserFrame?.seq).toBe(3);
    expect(seqs(s)).toEqual([1, 2, 3]);
    expect(s.browserVideo?.dropped).toBe(-1);
    // A JPEG between is the picture, not the decoder's; a keyframe starts the list again.
    s = run([{ t: "browser_frame", frame: { sessionId: "B1", seq: 4, jpegB64: "j", width: 2, height: 2, control: "agent" } }, h264(5), h264(6, true), h264(7)], s);
    expect(seqs(s)).toEqual([6, 7]);
    // Past VIDEO_KEPT, the oldest go, and the newest of them is said.
    s = run(Array.from({ length: VIDEO_KEPT + 2 }, (_, i) => h264(8 + i)), s);
    expect(s.browserVideo?.frames).toHaveLength(VIDEO_KEPT);
    expect(s.browserVideo?.dropped).toBe(9);
    // Another session's starts its own list.
    expect(run([{ ...h264(1, true), frame: { ...h264(1, true).frame, sessionId: "B2" } }], s).browserVideo).toMatchObject({ sessionId: "B2", dropped: -1 });
  });

  it("ignores an event it already applied", () => {
    const s = run([live(), snapshot(10), event(9, "workstream.state", { workstreamId: "W1", state: "stopped" })]);
    expect(s.cursor).toBe(10);
    expect(s.events).toHaveLength(0);
  });
});

describe("events patch what they change", () => {
  it("moves an order's state", () => {
    let s = withBoard(run([live(), snapshot(1)]), [card("W1"), card("W2")]);
    s = run([event(2, "workstream.state", { workstreamId: "W2", state: "stopped" })], s);
    expect(s.orders?.["W2"]?.state).toBe("stopped");
    expect(s.orderEvents["W2"]).toHaveLength(1);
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

describe("one state word per bot", () => {
  // The typical fixture's billing project: the Status row (status_get) said "idle" while its lead was
  // waiting on a reply. The hub's chat state is the one source, so the dot, the header and the row agree.
  it("takes needs-you from the hub's chat state only, whatever the Status row says", () => {
    let s = withBoard(run([live(), snapshot(1)]), []);
    s = run([{ t: "event", event: { seq: 2, at: "2026-10-19T10:00:00.000Z", type: "chat.waiting", summary: "", data: { projectRef: project, needsYou: true, leadWorking: false, lastSeq: 9 } } }], s);
    const row = selectProjectRow("devbox/storefront")(s);
    expect([row?.needsYou, row?.state]).toEqual([true, "waiting_on_you"]);
    expect(selectNeedsYou("devbox/storefront")(s)).toBe(row?.needsYou);
    expect(projectStateWord(row?.needsYou ?? false, row?.working ?? false, "idle")).toBe("waiting_on_you");
    // The row's own "waiting on you" never counts on its own; its blocked and working do.
    expect(projectStateWord(false, false, "waiting_on_you")).toBe("idle");
    expect(projectStateWord(false, false, "blocked")).toBe("blocked");
    expect(projectStateWord(false, false, "working")).toBe("working");
    expect(projectStateWord(false, true, "idle")).toBe("working");
  });
});

describe("unread chats", () => {
  const waiting = (seq: number, lastSeq: number): HubFrame => ({
    t: "event",
    event: { seq, at: "2026-10-19T10:00:00.000Z", type: "chat.waiting", summary: "", data: { projectRef: project, needsYou: false, leadWorking: true, lastSeq } },
  });
  const message = (seq: number, chatSeq: number): HubFrame => ({
    t: "event",
    event: { seq, at: "2026-10-19T10:00:00.000Z", type: "chat.message", summary: "", data: { projectRef: project, messageId: `m${chatSeq}`, seq: chatSeq, author: "lead", state: "final" } },
  });

  it("follows each bot's newest message, opened or not, and never moves back", () => {
    let s = withBoard(run([live(), snapshot(1), waiting(2, 4)]), []);
    expect(selectProjectRow("devbox/storefront")(s)?.lastSeq).toBe(4);
    s = run([message(3, 5)], s);
    expect(selectProjectRow("devbox/storefront")(s)?.lastSeq).toBe(5);
    // An older message read again (a gap filled) leaves it.
    s = run([message(4, 3)], s);
    expect(selectProjectRow("devbox/storefront")(s)?.lastSeq).toBe(5);
  });
});
