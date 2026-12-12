import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFrame } from "../../shared/hub";
import {
  DEFLATE_UP_BYTES,
  HubClient,
  MAX_CALLS_IN_FLIGHT,
  MAX_FRAME_BYTES,
  PING_EVERY_MS,
  PONG_WAIT_MS,
  QUIET_PING_MS,
  QUIET_PONG_MS,
  READY_TIMEOUT_MS,
  RESUME_MAX_EVENTS,
  STABLE_MS,
  WAKE_FAST_MS,
  WAKE_PROBE_MS,
  WAKE_READY_TIMEOUT_MS,
} from "./client";
import type { ConnectionEvents, Transport } from "./transport";

/** A hub on the other end of a fake transport: records what the client sends, lets the test answer. */
class FakeHub {
  readonly urls: Array<string> = [];
  readonly headers: Array<Readonly<Record<string, string>> | undefined> = [];
  sent: Array<Record<string, unknown>> = [];
  /** The tools of the frames sent compressed. */
  compressed: Array<unknown> = [];
  events: ConnectionEvents | null = null;
  closedByClient = 0;
  pings = 0;
  /** A hub's WebSocket answers every ping with a pong by itself; a dead link (false) answers none. */
  answers = true;

  readonly transport: Transport = (url, events, headers) => {
    this.urls.push(url);
    this.headers.push(headers);
    this.events = events;
    this.sent = [];
    return {
      send: (text, compress) => {
        const frame = JSON.parse(text) as Record<string, unknown>;
        this.sent.push(frame);
        if (compress === true) this.compressed.push(frame["tool"]);
      },
      ping: () => {
        this.pings++;
        if (this.answers) events.onHeard();
      },
      close: () => {
        this.closedByClient++;
      },
    };
  };

  open(): void {
    this.events?.onOpen();
  }

  pong(): void {
    this.events?.onHeard();
  }

  frame(frame: Record<string, unknown>): void {
    this.events?.onText(JSON.stringify(frame));
  }

  close(code: number, reason = ""): void {
    this.events?.onClose(code, reason);
  }

  /** Opens, accepts the key and answers the snapshot with `cursor`. */
  ready(cursor = 10): void {
    this.open();
    this.frame({ t: "ready", protocol: 1 });
    this.frame({ t: "snapshot", cursor, machines: [] });
  }
}

/** What every connection opens with: the auth, its opt-ins, and what every hub reads after it. */
const AUTH = { t: "auth", key: "k1", features: ["deflate"] };

const setup = (video = false) => {
  const hub = new FakeHub();
  const frames: Array<HubFrame> = [];
  // No jitter, so delays read exactly.
  const client = new HubClient({ hub: "http://devbox:4790", key: "k1", transport: hub.transport, emit: (f) => frames.push(f), random: () => 0.5, video });
  const states = () => frames.flatMap((f) => (f.t === "state" ? [f.state.phase] : []));
  return { hub, frames, client, states };
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("HubClient", () => {
  it("authenticates, snapshots, then streams events from the snapshot's cursor", () => {
    const { hub, frames, client, states } = setup();
    client.start();
    expect(hub.urls).toEqual(["ws://devbox:4790/app"]);
    // The auth rides the upgrade too, for a hub that answers it a round trip sooner.
    expect(hub.headers).toEqual([{ authorization: "Bearer k1", "x-fleetd-features": "deflate" }]);
    hub.open();
    // The snapshot and the live feed go with the auth, not a round trip after ready.
    expect(hub.sent).toEqual([AUTH, { t: "snapshot" }, { t: "live", board: true }]);
    hub.frame({ t: "ready", protocol: 1 });
    expect(hub.sent).toHaveLength(3);
    hub.frame({ t: "snapshot", cursor: 41, machines: [] });
    expect(hub.sent.at(-1)).toEqual({ t: "events", cursor: 41 });
    hub.frame({ t: "event", seq: 42, type: "task.started" });
    expect(states()).toEqual(["connecting", "live"]);
    expect(frames.filter((f) => f.t !== "state")).toEqual([
      { t: "snapshot", snapshot: { cursor: 41, machines: [] } },
      { t: "event", event: { seq: 42, type: "task.started" } },
    ]);
  });

  it("sends an upload's piece compressed, only to a hub whose ready said it reads them", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    const piece = { dataB64: "QUJD".repeat(DEFLATE_UP_BYTES) };
    void client.call({ tool: "attachment_part", input: piece });
    void client.call({ tool: "hub_info", input: {} });
    expect(hub.compressed).toEqual([]);
    const reads = setup();
    reads.client.start();
    reads.hub.open();
    reads.hub.frame({ t: "ready", protocol: 1, features: ["deflate"] });
    void reads.client.call({ tool: "attachment_part", input: piece });
    void reads.client.call({ tool: "hub_info", input: {} });
    expect(reads.hub.compressed).toEqual(["attachment_part"]);
  });

  it("resumes a reconnect after the last event the old link applied, when it missed few enough", () => {
    const { hub, frames, client } = setup();
    const snapshots = () => frames.flatMap((f) => (f.t === "snapshot" ? [f] : []));
    client.start();
    hub.ready(10);
    hub.frame({ t: "event", seq: 11, type: "x" });
    hub.close(1006);
    // A dial that fails before its snapshot keeps the point to resume from.
    vi.advanceTimersByTime(500);
    hub.open();
    hub.close(1006);
    vi.advanceTimersByTime(1000);
    hub.ready(15);
    expect(hub.sent.at(-1)).toEqual({ t: "events", cursor: 11 });
    expect(snapshots().at(-1)).toEqual({ t: "snapshot", snapshot: { cursor: 15, machines: [] }, resumed: true });
    // The missed events come through; a resync on the same link is a plain snapshot again.
    hub.frame({ t: "event", seq: 12, type: "x" });
    expect(frames.at(-1)).toEqual({ t: "event", event: { seq: 12, type: "x" } });
    client.resync();
    hub.frame({ t: "snapshot", cursor: 16, machines: [] });
    expect(snapshots().at(-1)).toEqual({ t: "snapshot", snapshot: { cursor: 16, machines: [] } });
    expect(hub.sent.at(-1)).toEqual({ t: "events", cursor: 16 });
  });

  it("reads everything again after a reconnect that missed too many events, or whose hub went back", () => {
    const { hub, frames, client } = setup();
    const last = () => frames.filter((f) => f.t === "snapshot").at(-1);
    client.start();
    hub.ready(10);
    hub.close(1006);
    vi.advanceTimersByTime(500);
    hub.ready(11 + RESUME_MAX_EVENTS);
    expect(last()).toEqual({ t: "snapshot", snapshot: { cursor: 11 + RESUME_MAX_EVENTS, machines: [] } });
    expect(hub.sent.at(-1)).toEqual({ t: "events", cursor: 11 + RESUME_MAX_EVENTS });
    hub.close(1006);
    vi.advanceTimersByTime(1000);
    // A hub whose log is behind the app's cursor (a restored database): nothing to resume from.
    hub.ready(5);
    expect(last()).toEqual({ t: "snapshot", snapshot: { cursor: 5, machines: [] } });
  });

  it("counts the hub's own pings as hearing from it", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(PING_EVERY_MS);
      hub.pong();
    }
    expect(client.state.phase).toBe("live");
  });

  it("drops events it already applied", () => {
    const { hub, frames, client } = setup();
    client.start();
    hub.ready(10);
    for (const seq of [11, 12, 12, 9, 13]) hub.frame({ t: "event", seq, type: "x" });
    expect(frames.flatMap((f) => (f.t === "event" ? [f.event.seq] : []))).toEqual([11, 12, 13]);
  });

  it("resumes the stream after the last event when the hub ends it with an error", () => {
    const { hub, frames, client } = setup();
    client.start();
    hub.ready(10);
    hub.frame({ t: "event", seq: 11, type: "x" });
    hub.frame({ t: "error", code: "internal", message: "events_wait failed" });
    expect(frames.at(-1)).toEqual({ t: "error", error: { code: "internal", message: "events_wait failed", fix: undefined } });
    vi.advanceTimersByTime(500);
    expect(hub.sent.at(-1)).toEqual({ t: "events", cursor: 11 });
  });

  it("answers calls by id, and times out the ones the hub never answers", async () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    const ok = client.call({ tool: "fleetd_status", input: {}, rid: "k3j2x8" });
    const refused = client.call({ tool: "task_cancel", input: { taskId: "t1" } });
    const slow = client.call({ tool: "events_wait", input: {}, timeoutMs: 1000 });
    const calls = hub.sent.filter((m) => m["t"] === "call");
    expect(calls.map((c) => c["id"])).toEqual(["c1", "c2", "c3"]);
    // The request id the hub times a call by goes with it; one sent none gets one from the hub.
    expect(calls.map((c) => c["rid"])).toEqual(["k3j2x8", undefined, undefined]);
    hub.frame({ t: "result", id: "c1", output: { cursor: 3 } });
    hub.frame({ t: "error", id: "c2", code: "forbidden", message: "This key lacks the operate role.", fix: "Use an operator key.", reason: "no_project" });
    await expect(ok).resolves.toEqual({ ok: true, output: { cursor: 3 } });
    // Which refusal it is goes through with it, for a screen that acts on one.
    await expect(refused).resolves.toMatchObject({ ok: false, error: { code: "forbidden", fix: "Use an operator key.", reason: "no_project" } });
    vi.advanceTimersByTime(1000);
    await expect(slow).resolves.toMatchObject({ ok: false, error: { code: "timeout" } });
    // A late answer to a timed-out call is ignored.
    hub.frame({ t: "result", id: "c3", output: {} });
  });

  it("fails calls at once while offline, and fails in-flight calls when the link drops", async () => {
    const { hub, client } = setup();
    await expect(client.call({ tool: "x", input: {} })).resolves.toMatchObject({ ok: false, error: { code: "offline" } });
    client.start();
    hub.ready();
    const inFlight = client.call({ tool: "x", input: {} });
    hub.close(1006);
    await expect(inFlight).resolves.toMatchObject({ ok: false, error: { code: "disconnected" } });
  });

  it("sends at most as many calls at once as the hub runs, and each waiting one in order as one is answered", async () => {
    // A bot's settings with 18 more repos: a quick and a full read for the bot and for each, 38 at once.
    const { hub, client } = setup();
    client.start();
    hub.ready();
    const calls = Array.from({ length: 38 }, (_, i) => client.call({ tool: "project_settings_get", input: { machineId: "m1", projectId: "bot", repo: `r${i}` } }));
    const sent = () => hub.sent.filter((m) => m["t"] === "call").map((m) => m["id"] as string);
    expect(sent()).toHaveLength(MAX_CALLS_IN_FLIGHT);
    // An answer, a refusal too, frees a place; the hub's answer to a call never made frees none.
    hub.frame({ t: "result", id: "c1", output: {} });
    hub.frame({ t: "error", id: "c2", code: "not_found", message: "No such repo." });
    hub.frame({ t: "result", id: "c999", output: {} });
    expect(sent().slice(MAX_CALLS_IN_FLIGHT)).toEqual(["c33", "c34"]);
    for (const id of sent().slice(2)) hub.frame({ t: "result", id, output: {} });
    for (const id of sent().slice(MAX_CALLS_IN_FLIGHT + 2)) hub.frame({ t: "result", id, output: {} });
    expect(sent()).toHaveLength(38);
    expect((await Promise.all(calls)).filter((c) => !c.ok)).toHaveLength(1);
  });

  it("keeps a timed-out call's place until the hub answers it, and starts a new link with none in flight", async () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    const first = client.call({ tool: "x", input: {}, timeoutMs: 1000 });
    for (let i = 1; i < MAX_CALLS_IN_FLIGHT; i++) void client.call({ tool: "x", input: {} });
    vi.advanceTimersByTime(1000);
    await expect(first).resolves.toMatchObject({ ok: false, error: { code: "timeout" } });
    // The hub still runs c1, so the next call waits for its answer rather than being refused.
    const next = client.call({ tool: "x", input: {} });
    expect(hub.sent.filter((m) => m["t"] === "call")).toHaveLength(MAX_CALLS_IN_FLIGHT);
    hub.frame({ t: "result", id: "c1", output: {} });
    expect(hub.sent.filter((m) => m["t"] === "call").at(-1)?.["id"]).toBe(`c${MAX_CALLS_IN_FLIGHT + 1}`);
    // A waiting call fails with the link, and the next link sends at once.
    const waiting = client.call({ tool: "x", input: {} });
    hub.close(1006);
    await expect(waiting).resolves.toMatchObject({ ok: false, error: { code: "disconnected" } });
    await expect(next).resolves.toMatchObject({ ok: false, error: { code: "disconnected" } });
    vi.runOnlyPendingTimers();
    hub.ready();
    void client.call({ tool: "x", input: {} });
    expect(hub.sent.filter((m) => m["t"] === "call")).toHaveLength(1);
  });

  it("reconnects with backoff, and resyncs on every new connection", () => {
    const { hub, client, states } = setup();
    client.start();
    hub.close(1006);
    expect(client.state).toMatchObject({ phase: "retrying", retryAt: Date.now() + 500 });
    vi.advanceTimersByTime(499);
    expect(hub.urls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(hub.urls).toHaveLength(2);
    hub.close(1006);
    expect(client.state).toMatchObject({ phase: "retrying", retryAt: Date.now() + 1000 });
    vi.advanceTimersByTime(1000);
    hub.open();
    hub.frame({ t: "ready", protocol: 1 });
    expect(hub.sent).toEqual([AUTH, { t: "snapshot" }, { t: "live", board: true }]);
    expect(states()).toEqual(["connecting", "retrying", "connecting", "retrying", "connecting", "live"]);
  });

  it("redials every 250 ms for a minute after the hub closes to restart, saying since when, then backs off", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    const at = Date.now();
    hub.close(1012);
    expect(client.state).toMatchObject({ phase: "retrying", retryAt: at + 250, restarting: at });
    // Down a while: each refused dial is tried again 250 ms later, still restarting since the close.
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(250);
      expect(client.state).toMatchObject({ phase: "connecting", attempt: 0, restarting: at });
      hub.close(1006);
      expect(client.state).toMatchObject({ phase: "retrying", retryAt: Date.now() + 250, restarting: at });
    }
    vi.advanceTimersByTime(60_000 - (Date.now() - at));
    hub.close(1006);
    expect(client.state).toMatchObject({ phase: "retrying", retryAt: Date.now() + 500, restarting: at });
    vi.advanceTimersByTime(500);
    hub.ready();
    expect(client.state).toMatchObject({ phase: "live" });
    // Back: the next drop that isn't a restart backs off as ever, and says nothing of one.
    hub.close(1006);
    expect(client.state).toMatchObject({ phase: "retrying", retryAt: Date.now() + 1000 });
    expect(client.state).not.toHaveProperty("restarting");
  });

  it("takes a hub's going-away close as a restart too, saying the build only when it updates, but not a close before the link opened", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    hub.close(1001, "workspace restarting");
    expect(client.state).toMatchObject({ phase: "retrying", retryAt: Date.now() + 250, restarting: Date.now() });
    expect(client.state).not.toHaveProperty("updatingTo");
    vi.advanceTimersByTime(250);
    hub.ready();
    hub.close(1001, "updating to 0.0.0-edge.202611082014+90e7a07");
    expect(client.state).toMatchObject({ phase: "retrying", restarting: Date.now(), updatingTo: "0.0.0-edge.202611082014+90e7a07" });
    client.stop();
    client.start();
    hub.close(1012);
    expect(client.state).toMatchObject({ phase: "retrying", retryAt: Date.now() + 500 });
    expect(client.state).not.toHaveProperty("restarting");
  });

  it("keeps backing off from a hub that accepts the key and then drops, and starts over after a stable link", () => {
    const { hub, client } = setup();
    client.start();
    const delays: Array<number> = [];
    for (let i = 0; i < 7; i++) {
      hub.ready();
      hub.close(1006);
      const state = client.state;
      if (state.phase !== "retrying") throw new Error(state.phase);
      delays.push(state.retryAt - Date.now());
      vi.advanceTimersByTime(state.retryAt - Date.now());
    }
    // Capped at 10 s, so a link back after a long outage is found again within that.
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
    hub.ready();
    for (let t = 0; t < STABLE_MS; t += PING_EVERY_MS) {
      vi.advanceTimersByTime(PING_EVERY_MS);
      hub.pong();
    }
    hub.close(1006);
    expect(client.state).toMatchObject({ phase: "retrying", retryAt: Date.now() + 500 });
  });

  it("pings the link and gives it up when nothing at all answers a ping", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    // The quiet ping after the ready's frames is answered; from then on the link answers only what the test says.
    vi.advanceTimersByTime(QUIET_PING_MS);
    expect(hub.pings).toBe(1);
    hub.answers = false;
    vi.advanceTimersByTime(PING_EVERY_MS - QUIET_PING_MS);
    expect(hub.pings).toBe(2);
    // Anything heard in time keeps it: bytes of a long frame still arriving count as much as the pong.
    vi.advanceTimersByTime(PONG_WAIT_MS - 1);
    hub.pong();
    vi.advanceTimersByTime(PING_EVERY_MS - PONG_WAIT_MS + 1);
    expect(client.state.phase).toBe("live");
    expect(hub.pings).toBe(3);
    vi.advanceTimersByTime(PONG_WAIT_MS - 1);
    expect(client.state.phase).toBe("live");
    // Nothing since the second ping: given up then, not a silence's 30 s later.
    vi.advanceTimersByTime(1);
    expect(client.state).toMatchObject({ phase: "retrying", reason: expect.stringContaining("stopped answering") as string });
    expect(hub.closedByClient).toBe(1);
    vi.advanceTimersByTime(500);
    expect(hub.urls).toHaveLength(2);
  });

  it("pings a link that goes quiet mid-reply, once, and gives it up when nothing answers: seconds, not a steady ping's 25", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    client.chat({ machineId: "m", projectId: "p" });
    hub.frame({ t: "chat_delta", projectRef: { machineId: "m", projectId: "p" }, messageId: "m1", seq: 1, offset: 0, append: "Hel" });
    // The link goes: nothing comes after the delta, nor answers.
    hub.answers = false;
    const pings = hub.pings;
    vi.advanceTimersByTime(QUIET_PING_MS - 1);
    expect(hub.pings).toBe(pings);
    vi.advanceTimersByTime(1);
    expect(hub.pings).toBe(pings + 1);
    vi.advanceTimersByTime(QUIET_PONG_MS - 1);
    expect(client.state.phase).toBe("live");
    vi.advanceTimersByTime(1);
    expect(client.state).toMatchObject({ phase: "retrying", reason: expect.stringContaining("stopped answering") as string });
    expect(QUIET_PING_MS + QUIET_PONG_MS).toBeLessThan((PING_EVERY_MS + PONG_WAIT_MS) / 3);
  });

  it("keeps a quiet link that answers, and pings it no more until traffic comes again", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    vi.advanceTimersByTime(QUIET_PING_MS);
    const pings = hub.pings;
    expect(pings).toBe(1);
    // Quiet from here: only the steady ping.
    vi.advanceTimersByTime(PING_EVERY_MS - QUIET_PING_MS - 1);
    expect(hub.pings).toBe(pings);
    expect(client.state.phase).toBe("live");
    // Frames that keep coming push the quiet ping back; it goes once they stop.
    for (let i = 0; i < 5; i++) {
      hub.frame({ t: "event", seq: 11 + i, type: "x" });
      vi.advanceTimersByTime(QUIET_PING_MS - 1);
    }
    expect(hub.pings).toBe(pings + 1); // the steady one, at PING_EVERY_MS
    vi.advanceTimersByTime(1);
    expect(hub.pings).toBe(pings + 2);
  });

  it("gives up a link a call went out on and nothing came back on, failing the call", async () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    vi.advanceTimersByTime(QUIET_PING_MS);
    hub.answers = false;
    const answer = client.call({ tool: "chat_send", input: {} });
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS);
    await expect(answer).resolves.toMatchObject({ ok: false, error: { code: "disconnected" } });
    expect(client.state.phase).toBe("retrying");
  });

  it("leaves a link with a file's piece on its way to the steady ping: the piece can hold the ping behind it", async () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    vi.advanceTimersByTime(QUIET_PING_MS);
    hub.answers = false;
    const piece = client.call({ tool: "attachment_part", input: {}, timeoutMs: 120_000 });
    hub.frame({ t: "event", seq: 11, type: "x" });
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS);
    expect(client.state.phase).toBe("live");
    hub.frame({ t: "result", id: hub.sent.at(-1)?.["id"], output: {} });
    await expect(piece).resolves.toMatchObject({ ok: true });
  });

  it("checks the link when a window comes to the front: kept when it answers, given up when it doesn't", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS);
    const pings = hub.pings;
    client.check();
    expect(hub.pings).toBe(pings + 1);
    vi.advanceTimersByTime(QUIET_PONG_MS);
    expect(client.state.phase).toBe("live");
    hub.answers = false;
    client.check();
    vi.advanceTimersByTime(QUIET_PONG_MS - 1);
    expect(client.state.phase).toBe("live");
    vi.advanceTimersByTime(1);
    expect(client.state.phase).toBe("retrying");
    // Not live: nothing to check, the retry dials.
    const before = hub.pings;
    client.check();
    expect(hub.pings).toBe(before);
  });

  it("gives up a connection that never gets ready", () => {
    const { hub, client } = setup();
    client.start();
    hub.open();
    vi.advanceTimersByTime(READY_TIMEOUT_MS);
    expect(client.state).toMatchObject({ phase: "retrying", reason: expect.stringContaining("never finished") as string });
    expect(hub.closedByClient).toBe(1);
    vi.advanceTimersByTime(500);
    expect(hub.urls).toHaveLength(2);
  });

  it("refuses a call frame over the size cap without sending it", async () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    const before = hub.sent.length;
    await expect(client.call({ tool: "x", input: "y".repeat(MAX_FRAME_BYTES) })).resolves.toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(hub.sent).toHaveLength(before);
  });

  it("stops for good when the hub closes with 4401", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    hub.close(4401, "unauthorized");
    expect(client.state).toEqual({ phase: "refused", hub: "http://devbox:4790", message: "The workspace refused the key (unauthorized)." });
    vi.advanceTimersByTime(60_000);
    expect(hub.urls).toHaveLength(1);
  });

  // S10: fleetd cloud's final close for a deleted workspace says so, not that the key was refused.
  it("stops for good on the close for a deleted workspace, and says it was deleted", () => {
    const { hub, client } = setup();
    client.start();
    hub.close(4401, "This workspace was deleted.");
    expect(client.state).toEqual({ phase: "refused", hub: "http://devbox:4790", message: "This workspace was deleted." });
    vi.advanceTimersByTime(60_000);
    expect(hub.urls).toHaveLength(1);
  });

  it("treats an error before ready as a refused key", () => {
    const { hub, client } = setup();
    client.start();
    hub.open();
    hub.frame({ t: "error", code: "forbidden", message: "Unknown agent key." });
    expect(client.state).toMatchObject({ phase: "refused", message: "Unknown agent key." });
    expect(hub.closedByClient).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(hub.urls).toHaveLength(1);
  });

  it("subscribes to live on every ready, keeps the focus across reconnects and re-sends it on window focus", () => {
    const { hub, client } = setup();
    client.start();
    client.focus("ws-1");
    hub.ready();
    expect(hub.sent).toContainEqual({ t: "live", board: true, focus: "ws-1" });
    hub.sent = [];
    client.refreshLive();
    expect(hub.sent).toEqual([{ t: "live", board: true, focus: "ws-1" }]);
    client.focus(null);
    expect(hub.sent.at(-1)).toEqual({ t: "live", board: true });
    hub.close(1006);
    vi.advanceTimersByTime(500);
    hub.open();
    hub.frame({ t: "ready", protocol: 1 });
    expect(hub.sent).toEqual([AUTH, { t: "snapshot" }, { t: "live", board: true }]);
  });

  it("keeps the chat subscription across reconnects and forwards its deltas", () => {
    const { hub, frames, client } = setup();
    const project = { machineId: "devbox", projectId: "storefront" };
    client.start();
    client.chat(project);
    hub.ready();
    expect(hub.sent).toContainEqual({ t: "chat", project });
    const delta = { projectRef: project, messageId: "m3", seq: 3, offset: 0, append: "On it" };
    hub.frame({ t: "chat_delta", ...delta });
    expect(frames.at(-1)).toEqual({ t: "chat_delta", delta });
    hub.close(1006);
    vi.advanceTimersByTime(500);
    hub.open();
    hub.frame({ t: "ready", protocol: 1 });
    expect(hub.sent).toEqual([AUTH, { t: "snapshot" }, { t: "live", board: true }, { t: "chat", project }]);
    client.chat(null);
    expect(hub.sent.at(-1)).toEqual({ t: "chat" });
  });

  it("sends presence only on a live link to a hub that reads it, as the three facts and nothing else", () => {
    const { hub, client } = setup();
    const project = { machineId: "devbox", projectId: "storefront" };
    const presences = () => hub.sent.filter((m) => m["t"] === "presence");
    client.start();
    // Not ready yet: dropped, never sent late.
    client.presence({ focused: true, input: true, project });
    hub.open();
    expect(hub.sent.filter((m) => m["t"] === "presence")).toEqual([]);
    // A hub that names no features is never sent presence.
    hub.frame({ t: "ready", protocol: 1 });
    client.presence({ focused: true, input: true, project });
    expect(presences()).toEqual([]);
    hub.close(1006);
    vi.advanceTimersByTime(500);
    hub.open();
    hub.frame({ t: "ready", protocol: 1, features: ["presence"] });
    client.presence({ focused: true, input: true, project });
    expect(hub.sent.at(-1)).toEqual({ t: "presence", id: "p1", focused: true, input: true, project });
    expect(presences()).toHaveLength(1);
    hub.close(1006);
    client.presence({ focused: true, input: false });
    expect(presences()).toHaveLength(1);
  });

  it("acks each frame of the watched session to a hub that paces them, and none to one that doesn't", () => {
    const { hub, frames, client } = setup();
    const session = "B68722f97b065412024c7cda6c636fd9a";
    const sent = () => hub.sent.filter((m) => m["t"] === "browser_watch" || m["t"] === "browser_frame_ack");
    const frame = { sessionId: session, seq: 7, jpegB64: "AA==", width: 1280, height: 800, control: "agent" };
    client.watch(session);
    client.start();
    hub.open();
    // An older hub: a plain watch, and its frames aren't acked.
    hub.frame({ t: "ready", protocol: 1, features: ["browser_sessions"] });
    hub.frame({ t: "browser_frame", ...frame });
    expect(sent()).toEqual([{ t: "browser_watch", session }]);
    hub.close(1006);
    vi.advanceTimersByTime(500);
    hub.open();
    hub.frame({ t: "ready", protocol: 1, features: ["browser_sessions", "frame_acks"] });
    hub.frame({ t: "browser_frame", ...frame, seq: 8 });
    // Another session's, on its way after a change: shown nowhere, acked never.
    hub.frame({ t: "browser_frame", ...frame, seq: 9, sessionId: "B9a63189230ff64d06936e60523503180" });
    expect(sent()).toEqual([{ t: "browser_watch", session, acks: true }, { t: "browser_frame_ack", seq: 8 }]);
    expect(frames.filter((f) => f.t === "browser_frame")).toHaveLength(2);
  });

  it("asks for H.264 only from a hub that sends it, and only when its window decodes it; its frames pass as the JPEGs do", () => {
    const session = "B68722f97b065412024c7cda6c636fd9a";
    const watches = (hub: FakeHub) => hub.sent.filter((m) => m["t"] === "browser_watch");
    const ready = { t: "ready", protocol: 1, features: ["browser_sessions", "frame_acks", "h264_frames"] };
    // A window without WebCodecs: never asked, even of a hub that sends it.
    const plain = setup(false);
    plain.client.watch(session);
    plain.client.start();
    plain.hub.open();
    plain.hub.frame(ready);
    expect(watches(plain.hub)).toEqual([{ t: "browser_watch", session, acks: true }]);

    const { hub, frames, client } = setup(true);
    client.watch(session);
    client.start();
    hub.open();
    // An older hub: no H.264 asked.
    hub.frame({ t: "ready", protocol: 1, features: ["browser_sessions", "frame_acks"] });
    expect(watches(hub)).toEqual([{ t: "browser_watch", session, acks: true }]);
    hub.close(1006);
    vi.advanceTimersByTime(500);
    hub.open();
    hub.frame(ready);
    expect(watches(hub).at(-1)).toEqual({ t: "browser_watch", session, acks: true, video: true });
    hub.frame({ t: "browser_frame", sessionId: session, seq: 3, h264B64: "AAAAAWc=", key: true, width: 1206, height: 2622, control: "agent" });
    expect(hub.sent.at(-1)).toEqual({ t: "browser_frame_ack", seq: 3 });
    // A window whose decoder failed: the watch again without H.264, and JPEG from then on, until it is asked again.
    client.setVideo(false);
    expect(watches(hub).at(-1)).toEqual({ t: "browser_watch", session, acks: true });
    const asked = watches(hub).length;
    client.setVideo(false);
    expect(watches(hub)).toHaveLength(asked);
    client.setVideo(true);
    expect(watches(hub).at(-1)).toEqual({ t: "browser_watch", session, acks: true, video: true });
    expect(frames.filter((f) => f.t === "browser_frame").map((f) => (f as { frame: { key?: boolean } }).frame.key)).toEqual([true]);
  });

  it("stops presence when the hub can't read a presence frame, without an error or a restarted stream, until the next connection", () => {
    const { hub, frames, client, states } = setup();
    const presences = () => hub.sent.filter((m) => m["t"] === "presence");
    client.start();
    hub.open();
    hub.frame({ t: "ready", protocol: 1, features: ["presence"] });
    hub.frame({ t: "snapshot", cursor: 10, machines: [] });
    hub.frame({ t: "event", seq: 11, type: "x" });
    client.presence({ focused: true, input: true });
    const sentBefore = hub.sent.length;
    const framesBefore = frames.length;
    // The refusal names the presence frame's id.
    hub.frame({ t: "error", id: "p1", code: "invalid", message: "Unknown or malformed message.", fix: "Send {t:auth|snapshot|events}." });
    // Minutes later: no more presence, no `events` resent, nothing shown, the same connection.
    for (let minute = 0; minute < 5; minute++) {
      for (let ping = 0; ping < 4; ping++) {
        vi.advanceTimersByTime(PING_EVERY_MS);
        hub.pong();
      }
      client.presence({ focused: true, input: true });
    }
    expect(presences()).toHaveLength(1);
    expect(hub.sent.slice(sentBefore).filter((m) => m["t"] !== "presence")).toEqual([]);
    expect(hub.closedByClient).toBe(0);
    expect(frames.slice(framesBefore)).toEqual([]);
    expect(hub.urls).toHaveLength(1);
    expect(states().at(-1)).toBe("live");
    // Any other session error still resumes the stream.
    hub.frame({ t: "error", code: "failed", message: "The workspace failed to answer that request." });
    vi.advanceTimersByTime(500);
    expect(hub.sent.at(-1)).toEqual({ t: "events", cursor: 11 });
    // A new connection asks again by what its `ready` says.
    hub.close(1006);
    vi.advanceTimersByTime(500);
    hub.open();
    hub.frame({ t: "ready", protocol: 1, features: ["presence"] });
    client.presence({ focused: true, input: true });
    // (The fake hub's record starts over with each connection.)
    expect(presences()).toEqual([{ t: "presence", id: "p2", focused: true, input: true }]);
  });

  it("handles any other malformed-message error as before: the stream resumes and presence stays on", () => {
    const { hub, frames, client } = setup();
    const presences = () => hub.sent.filter((m) => m["t"] === "presence");
    client.start();
    hub.open();
    hub.frame({ t: "ready", protocol: 1, features: ["presence"] });
    hub.frame({ t: "snapshot", cursor: 10, machines: [] });
    hub.frame({ t: "event", seq: 11, type: "x" });
    client.presence({ focused: true, input: true });
    // An error about something else, with no id, right after a presence frame.
    const error = { code: "invalid", message: "Unknown or malformed message.", fix: "Send {t:auth|snapshot|events}." };
    hub.frame({ t: "error", ...error });
    expect(frames.at(-1)).toEqual({ t: "error", error });
    vi.advanceTimersByTime(500);
    expect(hub.sent.at(-1)).toEqual({ t: "events", cursor: 11 });
    client.presence({ focused: true, input: false });
    expect(presences()).toEqual([
      { t: "presence", id: "p1", focused: true, input: true },
      { t: "presence", id: "p2", focused: true, input: false },
    ]);
    // A call's error, by its own id, settles the call and leaves presence on too.
    void client.call({ tool: "x", input: {} });
    hub.frame({ t: "error", id: "c1", ...error });
    client.presence({ focused: true, input: true });
    expect(presences()).toHaveLength(3);
  });

  it("dials again at once after the machine wakes, failing what was in flight", async () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    const inFlight = client.call({ tool: "x", input: {} });
    client.reconnectNow();
    await expect(inFlight).resolves.toMatchObject({ ok: false, error: { code: "disconnected" } });
    expect(hub.urls).toHaveLength(2);
    expect(client.state.phase).toBe("connecting");
  });
});

// A laptop waking (scripts/wake-repro.ts has the same on real sockets): powerMonitor's resume, or the network back, calls
// woke(). Until the tailnet is back, the hub accepts nothing it answers: each attempt then is held, as a SYN or an
// upgrade lost on a tunnel coming up, while a dial made once it is back gets through at once.
describe("HubClient after a wake", () => {
  /** A live link for `ms`, each ping answered. */
  const awake = (hub: FakeHub, ms: number) => {
    for (let left = ms; left > 0; left -= PING_EVERY_MS) {
      vi.advanceTimersByTime(Math.min(left, PING_EVERY_MS));
      hub.pong();
    }
  };

  /** Live for a while, then asleep: the link goes silent, nothing said. */
  const asleep = () => {
    const t = setup();
    t.client.start();
    t.hub.ready(10);
    t.hub.frame({ t: "event", seq: 11, type: "x" });
    awake(t.hub, STABLE_MS);
    t.frames.length = 0;
    return t;
  };

  /** Wakes, the network usable `stallMs` later; how long after that the link is live. */
  const wakeInto = ({ hub, client }: ReturnType<typeof asleep>, stallMs: number): number => {
    const usableAt = Date.now() + stallMs;
    let answered = hub.urls.length;
    client.woke();
    for (let ms = 0; ms < 3 * WAKE_FAST_MS && client.state.phase !== "live"; ms += 10) {
      // A dial made once the network is usable is answered; one made before it never is.
      if (hub.urls.length > answered) {
        answered = hub.urls.length;
        if (Date.now() >= usableAt) hub.ready(11);
      }
      vi.advanceTimersByTime(10);
    }
    return Date.now() - usableAt;
  };

  it("drops the dead link at once and dials again in the same moment", () => {
    const t = asleep();
    t.client.woke();
    expect(t.hub.closedByClient).toBe(1);
    expect(t.hub.urls).toHaveLength(2);
    expect(t.client.state).toMatchObject({ phase: "connecting", waking: Date.now() });
  });

  it("is live within about a second of the network being usable, however long it took", () => {
    // Tailscale on a Mac can take most of a minute after a sleep.
    for (const stallMs of [0, 400, 3_000, 7_700, 34_000, 95_500]) {
      const lag = wakeInto(asleep(), stallMs);
      expect(lag, `network usable ${String(stallMs)} ms after the wake`).toBeLessThanOrEqual(WAKE_READY_TIMEOUT_MS + 10);
    }
  });

  it("resumes the stream after the last event the old link applied: what it missed comes as events", () => {
    const t = asleep();
    wakeInto(t, 3_000);
    expect(t.hub.sent).toContainEqual({ t: "events", cursor: 11 });
    expect(t.frames).toContainEqual(expect.objectContaining({ t: "snapshot", resumed: true }));
  });

  it("gives a link as slow as the last one room to make it", () => {
    const { hub, client } = setup();
    client.start();
    vi.advanceTimersByTime(2_000);
    hub.ready();
    awake(hub, STABLE_MS);
    client.woke();
    vi.advanceTimersByTime(3 * 2_000 - 1);
    expect(hub.urls).toHaveLength(2);
    hub.ready();
    expect(client.state.phase).toBe("live");
  });

  it("keeps a link that came up since: macOS unlocks the screen right after it resumes", () => {
    const t = asleep();
    wakeInto(t, 0);
    const dials = t.hub.urls.length;
    t.client.woke();
    expect(t.hub.urls).toHaveLength(dials);
    expect(t.client.state.phase).toBe("live");
  });

  it("drops a link that came up just before the computer slept", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    vi.advanceTimersByTime(1_000);
    client.woke();
    expect(hub.closedByClient).toBe(1);
    expect(hub.urls).toHaveLength(2);
  });

  it("keeps a healthy link through a screen unlock with no sleep, and the call in flight on it", async () => {
    const { hub, client } = asleep();
    const inFlight = client.call({ tool: "x", input: {} });
    const id = hub.sent.at(-1)?.["id"];
    client.probe();
    expect(hub.pings).toBeGreaterThan(0);
    hub.pong();
    vi.advanceTimersByTime(WAKE_PROBE_MS);
    hub.frame({ t: "result", id, output: "done" });
    await expect(inFlight).resolves.toEqual({ ok: true, output: "done" });
    expect(hub.closedByClient).toBe(0);
    expect(hub.urls).toHaveLength(1);
    expect(client.state.phase).toBe("live");
  });

  it("redials a link that doesn't answer the unlock's ping, then as fast as after a wake", () => {
    const t = asleep();
    t.hub.answers = false;
    const usableAt = Date.now();
    t.client.probe();
    vi.advanceTimersByTime(WAKE_PROBE_MS - 1);
    expect(t.hub.urls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(t.hub.closedByClient).toBe(1);
    expect(t.hub.urls).toHaveLength(2);
    expect(t.client.state).toMatchObject({ phase: "connecting", waking: Date.now() });
    t.hub.ready(11);
    expect(t.client.state.phase).toBe("live");
    expect(Date.now() - usableAt).toBe(WAKE_PROBE_MS);
  });

  it("gives an unlock's ping as long as the last link took to get ready, on a slow link", () => {
    const { hub, client } = setup();
    client.start();
    hub.open();
    vi.advanceTimersByTime(3_000);
    hub.frame({ t: "ready", protocol: 1 });
    hub.frame({ t: "snapshot", cursor: 10, machines: [] });
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS);
    hub.answers = false;
    client.probe();
    vi.advanceTimersByTime(2_999);
    expect(hub.urls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(hub.urls).toHaveLength(2);
  });

  it("dials at once on an unlock or the network back while the link is down", () => {
    const { hub, client } = setup();
    client.start();
    hub.close(1006);
    expect(client.state.phase).toBe("retrying");
    client.probe();
    expect(hub.urls).toHaveLength(2);
  });

});
