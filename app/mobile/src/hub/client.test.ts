import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANSWER_DUE_MS, backoff, FRONT_BACKOFF_CAP_MS, HubClient, RACE_AFTER_BEHIND_MS, READY_TIMEOUT_MS, REPLAY_MAX, RESTART_FAST_MS, RESTART_RETRY_MS, SILENT_DEAD_FRONT_MS, WAKE_PROBE_MS, type HubFrame } from "./client";
import { fakeHub } from "./fake";

const HUB = "http://devbox:4790";

const setup = () => {
  const hub = fakeHub();
  const frames: HubFrame[] = [];
  const client = new HubClient({ hub: HUB, key: "key_abc", transport: hub.transport, emit: (f) => frames.push(f), random: () => 0.5 });
  const states = () => frames.flatMap((f) => (f.t === "state" ? [f.state] : []));
  return { hub, client, frames, states };
};

const snapshot = { t: "snapshot", cursor: 7, attention: [], machines: [], projects: [] };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("HubClient", () => {
  it("authenticates, then asks for a snapshot and streams events from its cursor", () => {
    const { hub, client, frames, states } = setup();
    client.start();
    expect(hub.link.url).toBe("ws://devbox:4790/app");
    // The auth rides the upgrade too, for a hub that answers it a round trip sooner.
    expect(hub.link.headers).toEqual({ authorization: "Bearer key_abc", "x-fleetd-features": "deflate" });
    hub.link.open();
    // The snapshot goes with the auth, not a round trip after it: the hub reads them in order.
    expect(hub.link.sent).toEqual([{ t: "auth", key: "key_abc", features: ["deflate"] }, { t: "snapshot" }]);
    hub.link.frame({ t: "ready", protocol: 1, version: "0.1.0" });
    expect(states().at(-1)).toMatchObject({ phase: "live", protocol: 1, version: "0.1.0" });
    expect(hub.sentOf("snapshot")).toHaveLength(1);
    hub.link.frame(snapshot);
    expect(hub.sentOf("events")).toEqual([{ t: "events", cursor: 7 }]);
    expect(frames.some((f) => f.t === "snapshot")).toBe(true);
  });

  it("keeps the cloud's word on usage and errors with the live link alone", () => {
    const { hub, client, states } = setup();
    const analytics = { host: "https://eu.i.posthog.com", token: "phc_test", distinctId: "a", workspaceId: "b" };
    client.start();
    hub.link.open();
    hub.link.frame({ t: "ready", protocol: 1, analytics });
    expect(states().at(-1)).toMatchObject({ phase: "live", analytics });
    hub.link.close(1006);
    expect(states().at(-1)).not.toHaveProperty("analytics");
  });

  it("skips events at or before the cursor", () => {
    const { hub, client, frames } = setup();
    client.start();
    hub.ready();
    hub.link.frame(snapshot);
    for (const seq of [6, 7, 8, 8]) hub.link.frame({ t: "event", seq, type: "chat.message", at: "2026-10-28T10:00:00Z" });
    expect(frames.filter((f) => f.t === "event").map((f) => (f.t === "event" ? f.event.seq : 0))).toEqual([8]);
  });

  it("retries with backoff after a drop, and stops for good on a refused key", () => {
    const { hub, client, states } = setup();
    client.start();
    hub.link.close(1006);
    expect(states().at(-1)).toMatchObject({ phase: "retrying", reason: `Can't reach ${HUB}` });
    vi.advanceTimersByTime(backoff(0));
    expect(hub.links).toHaveLength(2);
    hub.link.open();
    hub.link.close(4401, "revoked");
    expect(states().at(-1)).toEqual({ phase: "refused", hub: HUB, message: "The workspace refused the key (revoked)." });
    vi.advanceTimersByTime(60_000);
    expect(hub.links).toHaveLength(2);
  });

  // S10 (iPhone S1): a deleted workspace's phone said "Connecting…" forever.
  it("stops for good on fleetd cloud's close for a deleted workspace, a dial after it included, and says it was deleted", () => {
    const { hub, client, states } = setup();
    client.start();
    hub.link.open();
    hub.link.close(4401, "This workspace was deleted.");
    expect(states().at(-1)).toEqual({ phase: "refused", hub: HUB, message: "This workspace was deleted." });
    vi.advanceTimersByTime(60_000);
    expect(hub.links).toHaveLength(1);
    // While the delete runs, a drop like any other: dialled again.
    const again = setup();
    again.client.start();
    again.hub.link.close(1008, "This workspace is being deleted.");
    expect(again.states().at(-1)).toMatchObject({ phase: "retrying" });
  });

  it("gives up on a hub that never says ready", () => {
    const { hub, client, states } = setup();
    client.start();
    hub.link.open();
    vi.advanceTimersByTime(READY_TIMEOUT_MS);
    expect(hub.link.closed).toBe(true);
    expect(states().at(-1)).toMatchObject({ phase: "retrying" });
  });

  it("asks for a sign of life when a call alone on the link hears nothing back, and sends it again on a fresh link", async () => {
    const { hub, client } = setup();
    client.start();
    const first = hub.ready();
    const probes = () => first.sent.filter((m) => m.t === "call" && m.tool === "hub_info");
    // The person sends into a link that died quietly: its answer would be the next frame.
    const sent = client.call("chat_send", { projectRef: { machineId: "m", projectId: "p" }, text: "hi", clientRequestId: "x" });
    vi.advanceTimersByTime(ANSWER_DUE_MS - 1);
    expect(probes()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(probes()).toHaveLength(1);
    // Nothing back: dialled again a few seconds after the send, not after 15 s of silence.
    vi.advanceTimersByTime(WAKE_PROBE_MS);
    expect(first.closed).toBe(true);
    expect(hub.links).toHaveLength(2);
    await expect(sent).resolves.toMatchObject({ ok: false, error: { code: "disconnected" } });
    expect(ANSWER_DUE_MS + WAKE_PROBE_MS).toBeLessThan(SILENT_DEAD_FRONT_MS / 2);
  });

  it("on a network change dials a fresh link beside the live one, and keeps whichever shows life first", () => {
    // The old link was on the network left behind: the fresh one is ready first.
    {
      const { hub, client, states } = setup();
      client.start();
      const first = hub.ready();
      client.networkChanged();
      expect(first.sent.filter((m) => m.t === "call" && m.tool === "hub_info")).toHaveLength(1);
      expect(hub.links).toHaveLength(2);
      hub.ready();
      expect(first.closed).toBe(true);
      expect(states().at(-1)).toMatchObject({ phase: "live" });
      client.stop();
    }
    // The old one still works (the change didn't touch it): it answers first, and the fresh one goes.
    {
      const { hub, client } = setup();
      client.start();
      const first = hub.ready();
      client.networkChanged();
      const fresh = hub.link;
      const probe = first.sent.filter((m) => m.t === "call" && m.tool === "hub_info").at(-1);
      first.frame({ t: "result", id: probe?.id, output: {} });
      expect(fresh.closed).toBe(true);
      expect(first.closed).toBe(false);
      client.stop();
    }
  });

  it("dials again when a link silent since the app slept doesn't answer on waking", () => {
    const { hub, client, states } = setup();
    client.start();
    const first = hub.ready();
    client.sleep();
    vi.advanceTimersByTime(1000);
    client.wake();
    vi.advanceTimersByTime(WAKE_PROBE_MS - 1);
    expect(hub.links).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(first.closed).toBe(true);
    expect(hub.links).toHaveLength(2);
    expect(states().at(-1)).toMatchObject({ phase: "connecting" });
  });

  describe("back from a long time behind", () => {
    // iOS stops the timers behind: the clock jumps, and nothing ticked meanwhile.
    const behind = (client: HubClient, ms: number) => {
      client.sleep();
      vi.setSystemTime(Date.now() + ms);
      client.wake();
    };

    it("takes a fresh link that is ready before the old one says a word, and replays what was missed", () => {
      const { hub, client, frames, states } = setup();
      client.start();
      const first = hub.ready();
      first.frame(snapshot);
      first.frame({ t: "event", seq: 8, type: "task.started" });
      behind(client, RACE_AFTER_BEHIND_MS + 1);
      // The probe on the old link and a fresh link, at once.
      expect(first.sent.filter((m) => m.t === "call" && m.tool === "hub_info")).toHaveLength(1);
      expect(hub.links).toHaveLength(2);
      const fresh = hub.link;
      fresh.open();
      expect(fresh.sent.map((m) => m.t)).toEqual(["auth", "snapshot"]);
      // Its frames wait until it is the link: the app still reads the old one meanwhile.
      fresh.frame({ t: "ready", protocol: 1, version: "0.1.0" });
      expect(first.closed).toBe(true);
      expect(states().at(-1)).toMatchObject({ phase: "live" });
      fresh.frame({ ...snapshot, cursor: 9 });
      // Back from the last event applied, so the one missed replays.
      expect(fresh.sent.at(-1)).toEqual({ t: "events", cursor: 8 });
      expect(frames.at(-1)).toMatchObject({ t: "snapshot", replay: true });
      // No third link when the probe's wait runs out.
      vi.advanceTimersByTime(WAKE_PROBE_MS);
      expect(hub.links).toHaveLength(2);
      expect(fresh.closed).toBe(false);
    });

  });

  it.each([1012, 1001])("says a hub that closes with %i is restarting, redials it every 250 ms for 60 s, then backs off as usual", (code) => {
    const { hub, client, frames, states } = setup();
    client.start();
    hub.ready();
    hub.link.close(code, "service restart");
    expect(frames.at(-2)).toEqual({ t: "restart", code, reason: "service restart" });
    expect(states().at(-1)).toMatchObject({ phase: "retrying", reason: `${HUB} is restarting` });
    for (let i = 0; i < 20; i++) {
      const retrying = states().at(-1);
      expect(retrying?.phase === "retrying" ? retrying.retryAt - Date.now() : 0).toBe(RESTART_RETRY_MS);
      vi.advanceTimersByTime(RESTART_RETRY_MS);
      expect(hub.links).toHaveLength(i + 2);
      hub.link.close(1006);
    }
    vi.advanceTimersByTime(RESTART_FAST_MS);
    const links = hub.links.length;
    hub.link.close(1006);
    // Past the fast minute: the backoff starts where it would have, not where 20 fast tries would put it.
    const retrying = states().at(-1);
    expect(retrying?.phase === "retrying" ? retrying.retryAt - Date.now() : 0).toBe(backoff(0));
    expect(hub.links).toHaveLength(links);
  });

  it("reads everything again after a drop that missed too many events, and after a stop", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready();
    hub.link.frame(snapshot);
    hub.link.close(1006);
    vi.advanceTimersByTime(FRONT_BACKOFF_CAP_MS);
    hub.ready();
    hub.link.frame({ ...snapshot, cursor: 7 + REPLAY_MAX + 1 });
    expect(hub.sentOf("events")).toEqual([{ t: "events", cursor: 7 + REPLAY_MAX + 1 }]);
    client.stop();
    client.start();
    hub.ready();
    hub.link.frame({ ...snapshot, cursor: 7 + REPLAY_MAX + 2 });
    expect(hub.sentOf("events")).toEqual([{ t: "events", cursor: 7 + REPLAY_MAX + 2 }]);
  });

  it("resumes the event stream after a session error", () => {
    const { hub, client, frames } = setup();
    client.start();
    hub.ready();
    hub.link.frame(snapshot);
    hub.link.frame({ t: "event", seq: 9, type: "x", at: "2026-10-28T10:00:00Z" });
    hub.link.frame({ t: "error", code: "internal", message: "stream ended" });
    expect(frames.at(-1)).toMatchObject({ t: "error" });
    vi.advanceTimersByTime(backoff(0));
    expect(hub.sentOf("events").at(-1)).toEqual({ t: "events", cursor: 9 });
  });
});

describe("compressed frames", () => {
  it("drops a link whose frame won't inflate, and asks the next for plain text", () => {
    const { hub, client, states } = setup();
    client.start();
    const first = hub.ready(["deflate"]);
    hub.link.binary(new Uint8Array([0xff, 0xff, 0xff, 0x00]));
    expect(first.closed).toBe(true);
    expect(states().at(-1)).toMatchObject({ phase: "retrying", reason: "A frame from the workspace didn't inflate" });
    vi.advanceTimersByTime(backoff(0));
    hub.link.open();
    expect(hub.sentOf("auth")).toEqual([{ t: "auth", key: "key_abc" }]);
    expect(hub.link.headers).toEqual({ authorization: "Bearer key_abc", "x-fleetd-features": "" });
  });
});

describe("watching a screen", () => {
  it("drops a touch while the link is down, rather than land it later", () => {
    const { hub, client } = setup();
    client.start();
    hub.ready(["browser_sessions"]);
    hub.link.close(1006);
    client.input("Bsee", { kind: "text", text: "late" });
    expect(hub.links.flatMap((l) => l.sent).filter((m) => m.t === "browser_input")).toEqual([]);
  });
});
