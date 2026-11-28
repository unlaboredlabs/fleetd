// The browser's WebSocket as the hub client's transport, with the socket faked.
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubClient, PING_EVERY_MS, PONG_WAIT_MS, QUIET_PING_MS, QUIET_PONG_MS } from "../main/hub/client";
import type { ConnectionEvents } from "../main/hub/link";
import type { HubFrame } from "../shared/hub";
import type { EarlySocket } from "./first";
import { browserTransport } from "./hub";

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
  it("takes the socket the page's first script opened to the same address, with what it heard, once", async () => {
    FakeSocket.made = [];
    const opened = new FakeSocket("wss://app.fleetd.dev/t/t1/app");
    opened.readyState = FakeSocket.OPEN;
    const early: EarlySocket = { url: opened.url, socket: opened as unknown as WebSocket, heard: ['{"t":"ready","protocol":1}', '{"t":"snapshot","cursor":3}'], opened: true, closed: null };
    vi.stubGlobal("window", { fleetdSocket: early });
    try {
      const { e, heard } = events();
      const link = transport("wss://app.fleetd.dev/t/t1/app", e);
      // As a new socket's events, they come once the caller holds the connection.
      expect(heard).toEqual([]);
      await Promise.resolve();
      expect(heard).toEqual(["open", "heard", 'text:{"t":"ready","protocol":1}', "heard", 'text:{"t":"snapshot","cursor":3}']);
      opened.onmessage?.({ data: '{"t":"event","seq":4}' });
      expect(heard.at(-1)).toBe('text:{"t":"event","seq":4}');
      link.send('{"t":"auth","key":""}');
      expect(opened.sent).toEqual(['{"t":"auth","key":""}']);
      expect(FakeSocket.made).toEqual([opened]);
      // Taken: the next dial makes its own.
      transport("wss://app.fleetd.dev/t/t1/app", events().e);
      expect(FakeSocket.made).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("dials its own when the early socket is for another team, or closed already", () => {
    FakeSocket.made = [];
    const other = new FakeSocket("wss://app.fleetd.dev/t/t2/app");
    const early: EarlySocket = { url: other.url, socket: other as unknown as WebSocket, heard: [], opened: true, closed: null };
    vi.stubGlobal("window", { fleetdSocket: early });
    try {
      transport("wss://app.fleetd.dev/t/t1/app", events().e);
      expect(FakeSocket.made.map((s) => s.url)).toEqual(["wss://app.fleetd.dev/t/t2/app", "wss://app.fleetd.dev/t/t1/app"]);
      expect((globalThis as unknown as { window: Window }).window.fleetdSocket).toBe(early);
      early.closed = { code: 1006, reason: "gone" };
      transport("wss://app.fleetd.dev/t/t2/app", events().e);
      expect(FakeSocket.made).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("asks for the client's features in the query, without deflate, and sends no key", () => {
    FakeSocket.made = [];
    transport("wss://app.fleetd.dev/t/t1/app", events().e, { authorization: "Bearer k", "x-fleetd-features": "deflate" });
    transport("wss://app.fleetd.dev/t/t1/app", events().e, { "x-fleetd-features": "deflate,presence" });
    expect(FakeSocket.made.map((s) => s.url)).toEqual(["wss://app.fleetd.dev/t/t1/app", "wss://app.fleetd.dev/t/t1/app?features=presence"]);
  });

  it("pings with a frame the cloud answers, since a browser can't send a WebSocket ping", () => {
    FakeSocket.made = [];
    const { e, heard } = events();
    const link = transport("wss://app.fleetd.dev/t/t1/app", e);
    const socket = FakeSocket.made[0];
    link.ping();
    expect(socket?.sent).toEqual([]);
    socket?.open();
    link.ping();
    expect(socket?.sent).toEqual(['{"t":"ping"}']);
    socket?.onmessage?.({ data: '{"t":"pong"}' });
    expect(heard).toEqual(["open", "heard", 'text:{"t":"pong"}']);
  });

  it("drops the link on a Binary frame, and reports one close only", () => {
    FakeSocket.made = [];
    const { e, heard } = events();
    transport("wss://app.fleetd.dev/t/t1/app", e);
    const socket = FakeSocket.made[0];
    socket?.open();
    socket?.onmessage?.({ data: new ArrayBuffer(4) });
    socket?.onclose?.({ code: 1003, reason: "" });
    expect(socket?.closed).toBe(1003);
    expect(heard.filter((h) => h.startsWith("close"))).toEqual(["close:1006:the workspace sent a frame this page can't read"]);
  });

  it("closes at once when the client drops it, as the desktop's terminate does", () => {
    FakeSocket.made = [];
    const { e, heard } = events();
    const link = transport("wss://app.fleetd.dev/t/t1/app", e);
    link.close();
    FakeSocket.made[0]?.onclose?.({ code: 1000, reason: "" });
    expect(heard).toEqual(["close:1006:closed by the app"]);
  });
});

describe("the hub client over the browser's WebSocket", () => {
  afterEach(() => {
    vi.useRealTimers();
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

  it("keeps a slow link whose call's answer takes past the quiet ping's wait to cross", async () => {
    const { client, socket, hub } = live();
    hub({ t: "snapshot", cursor: 41, machines: [] });
    // A page of long messages at 256 kbit/s: seconds on its way, heard only once it has all come, the ping behind it.
    const answer = client.call({ tool: "chat_history", input: {} });
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS + 1000);
    expect(client.state.phase).toBe("live");
    const asked = JSON.parse(socket.sent.find((t) => t.includes("chat_history")) ?? "{}") as { id: string };
    hub({ t: "result", id: asked.id, output: { messages: [] } });
    hub({ t: "pong" });
    await expect(answer).resolves.toMatchObject({ ok: true });
    expect(client.state.phase).toBe("live");
    expect(FakeSocket.made).toHaveLength(1);
  });

  it("gives up a link that died under calls at the steady ping's wait, not its whole cycle", () => {
    const { client, hub } = live();
    hub({ t: "snapshot", cursor: 41, machines: [] });
    // A reply streaming, then the link dies; the page's reads go into it and are never answered.
    hub({ t: "event", seq: 42, type: "task.started" });
    void client.call({ tool: "agents_list", input: {} });
    void client.call({ tool: "chat_history", input: {} });
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS);
    expect(client.state.phase).toBe("live");
    vi.advanceTimersByTime(PONG_WAIT_MS - QUIET_PONG_MS);
    expect(client.state.phase).toBe("retrying");
    expect(QUIET_PING_MS + PONG_WAIT_MS).toBeLessThan(PING_EVERY_MS + PONG_WAIT_MS);
  });

  it("gives up a link that died after traffic with nothing due within the quiet ping's seconds", () => {
    const { client, hub } = live();
    hub({ t: "snapshot", cursor: 41, machines: [] });
    hub({ t: "event", seq: 42, type: "task.started" });
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS);
    expect(client.state.phase).toBe("retrying");
  });

  it("holds the quiet ping for a snapshot asked for again, until it comes", () => {
    const { client, hub } = live();
    hub({ t: "snapshot", cursor: 41, machines: [] });
    client.resync();
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS + 1000);
    expect(client.state.phase).toBe("live");
    hub({ t: "snapshot", cursor: 43, machines: [] });
    // Come, nothing is due: a link quiet after it is judged in the quiet ping's seconds again.
    vi.advanceTimersByTime(QUIET_PING_MS + QUIET_PONG_MS);
    expect(client.state.phase).toBe("retrying");
  });
});
