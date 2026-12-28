// The browser's WebSocket as the hub client's transport, with the socket faked.
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubClient, QUIET_PING_MS, QUIET_PONG_MS, WAKE_PROBE_MS } from "../main/hub/client";
import type { ConnectionEvents } from "../main/hub/link";
import type { HubFrame } from "../shared/hub";
import { earlySocketUrl } from "./first";
import { browserTransport, WebHub } from "./hub";
import { socketUrl } from "./shell";

class FakeSocket {
  static readonly OPEN = 1;
  static made: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  readonly sent: string[] = [];
  closed: number | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.made.push(this);
  }
  send(text: string) {
    this.sent.push(text);
  }
  close(code = 1000) {
    this.closed = code;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
}

const events = () => {
  const heard: string[] = [];
  const e: ConnectionEvents = {
    onOpen: () => heard.push("open"),
    onText: (text) => heard.push(`text:${text}`),
    onHeard: () => heard.push("heard"),
    onClose: (code, reason) => heard.push(`close:${String(code)}:${reason}`),
  };
  return { e, heard };
};

const transport = browserTransport(FakeSocket as unknown as typeof WebSocket);

describe("browserTransport", () => {
  it("asks for the client's features in the query, without deflate, and sends no key", () => {
    FakeSocket.made = [];
    transport("wss://app.fleetd.dev/t/t1/app", events().e, { authorization: "Bearer k", "x-fleetd-features": "deflate" });
    transport("wss://app.fleetd.dev/t/t1/app", events().e, { "x-fleetd-features": "deflate,presence" });
    expect(FakeSocket.made.map((s) => s.url)).toEqual(["wss://app.fleetd.dev/t/t1/app", "wss://app.fleetd.dev/t/t1/app?features=presence"]);
  });
});

describe("the hub client over the browser's WebSocket", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("dials the address the page's first script opened, so that socket is taken", () => {
    FakeSocket.made = [];
    const leave = new WebHub("https://acme.fleetd.dev", socketUrl("https://app.fleetd.dev", "t/1"), transport, () => undefined, () => undefined).subscribe(() => undefined);
    expect(FakeSocket.made.map((x) => x.url)).toEqual([earlySocketUrl("https://app.fleetd.dev", "t/1")]);
    leave();
  });

  it("lost, says fleetd's cloud is out of reach, never a machine of the workspace's", () => {
    vi.useFakeTimers();
    FakeSocket.made = [];
    const frames: HubFrame[] = [];
    const leave = new WebHub("https://acme.fleetd.dev", socketUrl("https://app.fleetd.dev", "t/1"), transport, () => undefined, () => undefined).subscribe((f) => frames.push(f));
    FakeSocket.made[0]?.onclose?.({ code: 1006, reason: "" });
    const said = JSON.stringify(frames);
    expect(said).toContain("Can't reach fleetd's cloud");
    expect(said).not.toContain("machine");
    leave();
  });

  it("dials a lost link at once as the page comes back into view, and leaves one that dials as it is hidden", () => {
    vi.useFakeTimers();
    FakeSocket.made = [];
    const hub = new WebHub("https://acme.fleetd.dev", socketUrl("https://app.fleetd.dev", "t/1"), transport, () => undefined, () => undefined);
    const leave = hub.subscribe(() => undefined);
    const first = FakeSocket.made[0];
    first?.open();
    first?.onmessage?.({ data: JSON.stringify({ t: "ready", protocol: 1 }) });
    // A phone: its photo picker covers the page, and the link goes with it.
    hub.shown(false);
    first?.onclose?.({ code: 1006, reason: "" });
    expect(hub.state.phase).toBe("retrying");
    expect(FakeSocket.made).toHaveLength(1);
    hub.shown(true);
    expect(FakeSocket.made).toHaveLength(2);
    // Quiet, as after a wake (wakeQuiet): no banner while it is about to be back.
    expect(hub.state).toMatchObject({ waking: Date.now() });
    leave();
  });

  /** A web client on a fake socket, opened and `ready`: what it shows, and the socket's frames from the hub. */
  const live = () => {
    vi.useFakeTimers();
    FakeSocket.made = [];
    const frames: HubFrame[] = [];
    const client = new HubClient({ hub: "https://t1.fleetd.dev", key: "", transport: transport, emit: (f) => frames.push(f), random: () => 0.5 });
    client.start();
    const socket = FakeSocket.made[0];
    if (socket === undefined) throw new Error("no socket made");
    const hub = (frame: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(frame) });
    socket.open();
    hub({ t: "ready", protocol: 1 });
    return { client, socket, hub, frames };
  };

  it("keeps a link whose first snapshot takes longer than the quiet ping's wait to cross a slow link", () => {
    const { client, socket, hub, frames } = live();
    // A big hub at 256 kbit/s: the snapshot is seconds on its way, the page hears nothing of it until it has all come,
    // and the quiet ping's frame waits behind it.
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS + 1000);
    expect(socket.sent).toContain('{"t":"ping"}');
    expect(client.state.phase).toBe("live");
    expect(socket.closed).toBeNull();
    hub({ t: "snapshot", cursor: 41, machines: [] });
    hub({ t: "pong" });
    expect(frames.filter((f) => f.t === "snapshot")).toHaveLength(1);
    expect(client.state.phase).toBe("live");
    expect(FakeSocket.made).toHaveLength(1);
  });

  it("leaves a link whose answer may still be crossing alone as the page comes back, and dials beside one that owes none", () => {
    const { client, hub } = live();
    hub({ t: "snapshot", cursor: 41, machines: [] });
    void client.call({ tool: "x", input: {} });
    client.check();
    vi.advanceTimersByTime(QUIET_PONG_MS - 1);
    expect(FakeSocket.made).toHaveLength(1);
    hub({ t: "result", id: "c1", output: {} });
    client.check();
    vi.advanceTimersByTime(WAKE_PROBE_MS);
    expect(FakeSocket.made).toHaveLength(2);
    // It answers after all: the new one goes.
    hub({ t: "pong" });
    expect(FakeSocket.made[1]?.closed).toBe(1000);
    expect(client.state.phase).toBe("live");
    client.stop();
  });
});
