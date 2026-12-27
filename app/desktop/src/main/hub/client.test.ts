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
  WAKE_PROBE_MS,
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
const AUTH = { t: "auth", key: "k1", features: ["deflate", "review_split", "held_time"] };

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

describe("whose key it is", () => {
  it("is what the workspace said on connecting, in every state after, beside which key it is; not known for a new key, and left out by an older workspace", () => {
    const { hub, frames, client } = setup();
    const said = () => frames.flatMap((f) => (f.t === "state" && f.state.phase !== "unpaired" ? [f.state.me] : [])).at(-1);
    client.start();
    expect("me" in client.state).toBe(false);
    hub.open();
    hub.frame({ t: "ready", protocol: 1, me: "p_samsamsa" });
    expect(said()).toBe("p_samsamsa");
    hub.close(4401);
    expect(client.state).toMatchObject({ phase: "refused", me: "p_samsamsa" });

    const next = new HubClient({ hub: "http://devbox:4790", key: "k2", keyId: "id2", transport: hub.transport, emit: (f) => frames.push(f) });
    next.start();
    expect(next.state).toMatchObject({ key: "id2" });
    expect(said()).toBeUndefined();
    hub.open();
    hub.frame({ t: "ready", protocol: 1 });
    expect(said()).toBeUndefined();
    hub.frame({ t: "ready", protocol: 1, me: "p_samsamsa" });
    expect(next.state).toMatchObject({ phase: "live", key: "id2", me: "p_samsamsa" });
    next.stop();
  });
});

describe("HubClient", () => {
  it("authenticates, snapshots, then streams events from the snapshot's cursor", () => {
    const { hub, frames, client, states } = setup();
    client.start();
    expect(hub.urls).toEqual(["ws://devbox:4790/app"]);
    // The auth rides the upgrade too, for a hub that answers it a round trip sooner.
    expect(hub.headers).toEqual([{ authorization: "Bearer k1", "x-fleetd-features": "deflate,review_split,held_time" }]);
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
    reads.hub.frame({ t: "ready", protocol: 1, features: ["deflate", "review_split", "held_time"] });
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

  it("tells a removed person they are no longer in the workspace, on the open link and on the next dial", () => {
    const refused = { phase: "refused", hub: "http://devbox:4790", message: "You're no longer in this workspace." };
    const open = setup();
    open.client.start();
    open.hub.ready();
    open.hub.close(4401, "You're no longer in this workspace.");
    expect(open.client.state).toEqual(refused);
    const next = setup();
    next.client.start();
    next.hub.open();
    next.hub.frame({ t: "error", code: "forbidden", message: "You're no longer in this workspace.", fix: "Ask its owner if that's a mistake." });
    expect(next.client.state).toEqual(refused);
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

  it("dials beside a link silent when the window comes back, and takes the new one as it opens", async () => {
    const { hub, client } = asleep();
    hub.answers = false;
    const old = hub.events;
    const inFlight = client.call({ tool: "x", input: {} });
    const from = Date.now();
    client.check();
    vi.advanceTimersByTime(WAKE_PROBE_MS - 1);
    expect(hub.urls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    // Beside it: what shows stays live, and the old link is still open.
    expect(hub.urls).toHaveLength(2);
    expect(hub.closedByClient).toBe(0);
    expect(client.state.phase).toBe("live");
    vi.advanceTimersByTime(135);
    hub.ready(11);
    await expect(inFlight).resolves.toMatchObject({ ok: false, error: { code: "disconnected" } });
    expect(hub.closedByClient).toBe(1);
    expect(client.state.phase).toBe("live");
    expect(Date.now() - from).toBeLessThan(QUIET_PONG_MS / 2);
    // The stream picks up after the last event the dead link gave, and that one says nothing more.
    expect(hub.sent.at(-1)).toEqual({ t: "events", cursor: 11 });
    old?.onClose(1006, "");
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS);
    expect(hub.urls).toHaveLength(2);
  });

  it("keeps a slow link that answers before the new one opens, and the call in flight on it", async () => {
    const { hub, client, states } = asleep();
    hub.answers = false;
    const old = hub.events;
    const inFlight = client.call({ tool: "x", input: {} });
    const id = hub.sent.at(-1)?.["id"];
    client.check();
    // Three seconds a round trip: the pong is in long before a new link's handshakes are.
    vi.advanceTimersByTime(3000);
    expect(hub.urls).toHaveLength(2);
    old?.onHeard();
    expect(hub.closedByClient).toBe(1);
    // The one given up opening late changes nothing.
    hub.open();
    old?.onText(JSON.stringify({ t: "result", id, output: "done" }));
    await expect(inFlight).resolves.toEqual({ ok: true, output: "done" });
    expect(client.state.phase).toBe("live");
    expect(states()).toEqual([]);
    hub.answers = true;
    vi.advanceTimersByTime(QUIET_PONG_MS);
    expect(hub.urls).toHaveLength(2);
  });

  it("gives a silent link up as before when no new one gets through either", () => {
    const { hub, client } = asleep();
    vi.advanceTimersByTime(1);
    hub.answers = false;
    client.check();
    vi.advanceTimersByTime(WAKE_PROBE_MS);
    hub.close(1006);
    expect(client.state.phase).toBe("live");
    vi.advanceTimersByTime(QUIET_PONG_MS - WAKE_PROBE_MS);
    expect(client.state).toMatchObject({ phase: "retrying", reason: expect.stringContaining("stopped answering") as string });
  });

  it("dials nothing beside a link that answers, or one busy with a file's piece", () => {
    const { hub, client } = asleep();
    client.check();
    vi.advanceTimersByTime(WAKE_PROBE_MS);
    hub.answers = false;
    void client.call({ tool: "attachment_put", input: {}, timeoutMs: 120_000 });
    client.check();
    vi.advanceTimersByTime(QUIET_PONG_MS - 1);
    expect(hub.urls).toHaveLength(1);
    client.stop();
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
});
