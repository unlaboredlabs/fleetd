import { describe, expect, test } from "bun:test";
import { RTCPeerConnection } from "werift";
import { start as startRtc } from "../../src/node/rtc/index.ts";
import type { Node } from "../../src/node/api.ts";
import type { BrowserRtcFrame } from "../../src/shared/screens_wire.ts";

/** Minimal fake Node whose link area mirrors src/node/api.ts chaining semantics. */
function fakeNode() {
  const handlers = new Map<string, (frame: Record<string, unknown>, ctx: unknown) => unknown>();
  const ended: (() => void)[] = [];
  const sent: Record<string, unknown>[] = [];
  const areas = new Map<string, unknown>();
  const link = {
    current: {},
    handler: (tag: string) => handlers.get(tag),
    on: (tag: string, fn: (frame: Record<string, unknown>, ctx: unknown) => unknown) => {
      handlers.set(tag, fn);
    },
    onEnded: (fn: () => void) => {
      ended.push(fn);
    },
    send: (frame: Record<string, unknown>) => {
      sent.push(frame);
      return true;
    },
    screens: () => {},
  };
  areas.set("link", link);
  areas.set("caps", { contribute: () => {} });
  const node = {
    area: (name: string, init?: () => unknown) => {
      if (!areas.has(name) && init) areas.set(name, init());
      return areas.get(name);
    },
  } as unknown as Node;
  return { node, link, sent, fireEnd: () => ended.forEach((fn) => fn()) };
}

describe("node/rtc browser_rtc routing across all screen kinds", () => {
  test("routes boxed browser, Android, and desktop offers to their in-box bridges and falls back to node Peers otherwise", async () => {
    const { node, link, sent, fireEnd } = fakeNode();
    const routed: string[] = [];
    let closedCount = 0;

    // 1. Browser broker registers first (returns true for boxed browser session B1)
    link.on("browser_rtc", (f) => {
      const frame = f as unknown as BrowserRtcFrame;
      if (frame.sessionId === "B1") {
        routed.push(`browser:${frame.peer}`);
        return true;
      }
      return false;
    });
    link.onEnded(() => {
      closedCount++;
    });

    // 2. Real AndroidSessions instance (routed by fleetd-cloud src/hosted/devices.ts on hosted boxes)
    const { AndroidSessions } = await import("../../src/node/device/devices.ts");
    const androidSessions = new AndroidSessions({
      call: async () => ({}),
      send: () => {},
      secrets: () => [],
      recordings: { open: () => ({ append: () => {}, filled: () => {}, end: async () => ({ files: [] }) }) },
    } as never);
    (androidSessions as unknown as { sessions: Map<string, unknown> }).sessions.set("t-android-box", {
      id: "A1",
      rtcLink: {
        rtc: (f: { peer: string }) => routed.push(`android:${f.peer}`),
        closePeers: () => {
          closedCount++;
        },
      },
    });
    (androidSessions as unknown as { sessions: Map<string, unknown> }).sessions.set("t-android-unboxed", {
      id: "A_unboxed",
    });
    const beforeAndroid = link.handler("browser_rtc");
    link.on("browser_rtc", (f, ctx) => (androidSessions.rtc(f as unknown as BrowserRtcFrame) ? true : beforeAndroid?.(f, ctx)));
    link.onEnded(() => androidSessions.closeRtcPeers());

    // 3. Desktop sessions chains before Android (returns true for boxed desktop session D1)
    const beforeDesktop = link.handler("browser_rtc");
    link.on("browser_rtc", (f, ctx) => {
      const frame = f as unknown as BrowserRtcFrame;
      if (frame.sessionId === "D1") {
        routed.push(`desktop:${frame.peer}`);
        return true;
      }
      return beforeDesktop?.(f, ctx);
    });

    let localPeerCalls = 0;
    // 4. node/rtc starts last and wraps browser_rtc, delegating to the chain first
    startRtc(node, () => {
      localPeerCalls++;
      return new RTCPeerConnection({ iceServers: [] });
    });

    const dispatch = link.handler("browser_rtc")!;
    dispatch({ t: "browser_rtc", sessionId: "B1", peer: "p-browser", offer: "v=0" }, {});
    dispatch({ t: "browser_rtc", sessionId: "A1", peer: "p-android", offer: "v=0" }, {});
    dispatch({ t: "browser_rtc", sessionId: "D1", peer: "p-desktop", offer: "v=0" }, {});

    expect(routed).toEqual(["browser:p-browser", "android:p-android", "desktop:p-desktop"]);
    // None of the three boxed offers should have reached node-level Peers
    expect(localPeerCalls).toBe(0);
    expect(sent.length).toBe(0);

    // 5. Unboxed Android session and unknown session both fall through to node-level Peers
    expect(androidSessions.rtc({ sessionId: "A_unboxed", peer: "p-unboxed", offer: "v=0" })).toBe(false);
    dispatch({ t: "browser_rtc", sessionId: "L1", peer: "p-local", offer: "invalid-sdp" }, {});
    expect(localPeerCalls).toBe(1);

    // 6. link.onEnded fires all cleanup hooks
    fireEnd();
    expect(closedCount).toBe(2);
  });

  test("AndroidSessions.rtc routes to in-box rtcLink and closeRtcPeers closes it", async () => {
    const { AndroidSessions } = await import("../../src/node/device/devices.ts");
    const sessions = new AndroidSessions({
      call: async () => ({}),
      send: () => {},
      secrets: () => [],
      recordings: { open: () => ({ append: () => {}, filled: () => {}, end: async () => ({ files: [] }) }) },
    } as never);
    const received: unknown[] = [];
    let closed = 0;
    const fakeEntry = {
      id: "A_hosted_1",
      rtcLink: {
        rtc: (f: unknown) => received.push(f),
        closePeers: () => {
          closed++;
        },
      },
    };
    (sessions as unknown as { sessions: Map<string, unknown> }).sessions.set("t1", fakeEntry);

    expect(sessions.rtc({ sessionId: "A_hosted_1", peer: "p1", offer: "v=0", input: true })).toBe(true);
    expect(received).toEqual([{ peer: "p1", offer: "v=0", input: true }]);
    expect(sessions.rtc({ sessionId: "A_unknown", peer: "p2", offer: "v=0" })).toBe(false);

    sessions.closeRtcPeers();
    expect(closed).toBe(1);
  });

  test("seal() immediately notifies broker.sealRtc before filledMeta", async () => {
    const { seal } = await import("../../src/node/browser/credentials.ts");
    let sealedCalled = false;
    const fakeBroker = {
      credentials: { filled: () => {} },
      policy: async () => {},
      sealRtc: () => {
        sealedCalled = true;
      },
    };
    const fakeSession = {
      id: "B_seal_1",
      threadId: "t1",
      credentialsFilled: 0,
      addSecret: () => {},
    };
    seal(fakeBroker as never, fakeSession as never, "password", "SuperSecret123");
    expect(sealedCalled).toBe(true);
    expect(fakeSession.credentialsFilled).toBe(1);
  });
});
