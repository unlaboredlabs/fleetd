// The agent's CDP next to its Chrome in a hosted box (src/node/browser/box_driver.ts): its commands run here under the
// holder's own refusals, the holder's sessions stay hidden, a fill (seal) ends local driving, and every other path, or
// any connection after a seal, goes to the holder's proxy through the guest's upstream port.
import { afterEach, expect, test } from "bun:test";
import { BoxDriver, DRIVER_ID_START, driverFirstId, SEALED_IN_FLIGHT } from "../../src/node/browser/box_driver.ts";
import { Cdp } from "../../src/node/browser/cdp.ts";
import { Proxy } from "../../src/node/browser/cdp_proxy.ts";
import { outgoing } from "../../src/node/browser/credentials.ts";
import { Session } from "../../src/node/browser/session.ts";

const PATH = "/devtools/browser/t1.sig";
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out: ${what}`)))]);

/** A driver whose Chrome is this test: what it was sent, and a way to answer as Chrome. */
function rig(over: Partial<ConstructorParameters<typeof BoxDriver>[0]> = {}) {
  const toChrome: Record<string, unknown>[] = [];
  const toHolder: Record<string, unknown>[] = [];
  const driver = new BoxDriver({
    path: PATH,
    chrome: (text) => (toChrome.push(JSON.parse(text) as Record<string, unknown>), true),
    holder: (m) => toHolder.push(m),
    ...over,
  });
  const port = driver.listen();
  stops.push(() => driver.stop());
  const chrome = (m: unknown) => driver.fromChrome(Buffer.from(JSON.stringify(m)));
  return { driver, port, toChrome, toHolder, chrome };
}

/** An agent's websocket: what it got, and the next message. */
async function agent(port: number, path = PATH) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const got: Record<string, unknown>[] = [];
  let wake: (() => void) | undefined;
  ws.onmessage = (e) => {
    got.push(JSON.parse(String(e.data)) as Record<string, unknown>);
    wake?.();
  };
  const closed = new Promise<void>((r) => (ws.onclose = () => r()));
  await within(new Promise<void>((r, j) => ((ws.onopen = () => r()), (ws.onerror = () => j(new Error("ws error"))))), 2_000, "open");
  stops.push(() => ws.close());
  const next = async (): Promise<Record<string, unknown>> => {
    const at = got.length;
    while (got.length <= at) await within(new Promise<void>((r) => (wake = r)), 2_000, "a message");
    return got[at]!;
  };
  return { ws, got, next, closed };
}

const settle = async (until: () => boolean) => {
  for (let i = 0; !until(); i++) {
    if (i > 200) throw new Error("never settled");
    await Bun.sleep(5);
  }
};

test("the proxy's refusals hold here: cookie reads, methods off the allowlist, the holder's own sessions and targets", async () => {
  const r = rig({ own: { sessions: ["HOLD"], targets: ["T-HOLD"] } });
  const a = await agent(r.port);
  const ask = async (m: Record<string, unknown>) => {
    const n = a.next();
    a.ws.send(JSON.stringify(m));
    return n;
  };
  expect(((await ask({ id: 1, method: "Network.getAllCookies" })).error as { message: string }).message).toBeString();
  expect((await ask({ id: 2, method: "Storage.getCookies" })).error).toBeDefined();
  expect((await ask({ id: 3, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "HOLD" })).error).toBeDefined();
  expect((await ask({ id: 4, method: "Target.detachFromTarget", params: { targetId: "T-HOLD" } })).error).toBeDefined();
  expect(r.toChrome).toEqual([]);
  expect(r.driver.counts.localRefusals).toBe(4);
});

test("events on the holder's sessions, and pages attached under them, never reach the driver; cookies are scrubbed", async () => {
  const r = rig({ own: { sessions: ["HOLD"], targets: [] } });
  const a = await agent(r.port);
  r.chrome({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "HOLD" });
  r.chrome({ method: "Target.attachedToTarget", params: { sessionId: "CHILD", targetInfo: { targetId: "T9" } }, sessionId: "HOLD" });
  r.chrome({ method: "Page.frameNavigated", params: {}, sessionId: "CHILD" });
  const seen = a.next();
  r.chrome({
    method: "Network.responseReceivedExtraInfo",
    params: { headers: { "set-cookie": "sid=secret-value", "content-type": "text/html" } },
    sessionId: "S1",
  });
  const e = await seen;
  expect(e.method).toBe("Network.responseReceivedExtraInfo");
  expect(JSON.stringify(e)).not.toContain("secret-value");
  expect(a.got).toHaveLength(1);
});

test("the holder's own attach hides the session it answers with, and holds that target's events until then", async () => {
  const r = rig();
  const a = await agent(r.port);
  r.driver.fromHolder(Buffer.from(JSON.stringify({ id: 40, method: "Target.attachToTarget", params: { targetId: "T1", flatten: true } })));
  // Chrome's event for the holder's attach comes before its answer: held.
  r.chrome({ method: "Target.attachedToTarget", params: { sessionId: "HS", targetInfo: { targetId: "T1" }, waitingForDebugger: false } });
  r.chrome({ id: 40, result: { sessionId: "HS" } });
  expect(r.driver.isOwn("HS")).toBe(true);
  expect(r.driver.isOwnTarget("T1")).toBe(true);
  // The driver's own attach on another target reaches it, and goes to the holder in a batch.
  const ev = a.next();
  r.chrome({ method: "Target.attachedToTarget", params: { sessionId: "DS", targetInfo: { targetId: "T2" }, waitingForDebugger: false } });
  expect(((await ev).params as { sessionId: string }).sessionId).toBe("DS");
  expect(a.got).toHaveLength(1);
  await settle(() => r.toHolder.some((m) => "driverTargets" in m));
  expect(r.toHolder.find((m) => "driverTargets" in m)).toEqual({ driverTargets: [["DS", "T2"]] });
});

test("the box reports a selected tab with its attachment before the next popup, ignoring title reads and refusals", async () => {
  const r = rig();
  const a = await agent(r.port);
  r.chrome({ method: "Target.attachedToTarget", params: { sessionId: "DS", targetInfo: { targetId: "T1" } } });
  a.ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "document.title" }, sessionId: "DS" }));
  a.ws.send(JSON.stringify({ id: 2, method: "Page.bringToFront", sessionId: "DS" }));
  await settle(() => r.toChrome.length === 2);
  expect(r.toHolder.filter((m) => m.driverTargets || m.driverPage)).toEqual([
    { driverTargets: [["DS", "T1"]] },
    { driverPage: { sessionId: "DS" } },
  ]);
  r.driver.setControl("human");
  a.ws.send(JSON.stringify({ id: 3, method: "Target.activateTarget", params: { targetId: "T2" } }));
  await settle(() => r.driver.counts.localRefusals === 1);
  expect(r.toHolder.filter((m) => m.driverPage)).toHaveLength(1);
});

test("a seal through the holder's real proxy: the command in flight is interrupted and no event is lost on the way", async () => {
  // Chrome as the holder's connection sees it: every message the bridge passes on.
  let receive: (text: string) => void = () => {};
  const cdp = new Cdp({
    onMessage: (fn) => void (receive = fn),
    onClose: () => {},
    close: () => {},
    send: (text) => (receive(JSON.stringify({ id: (JSON.parse(text) as { id: number }).id, result: {} })), true),
  });
  const session = new Session("s1", "t1", cdp);
  session.outgoingHook = outgoing;
  const proxy = Proxy.serve("a".repeat(64), { live: () => session });
  stops.push(() => proxy.stop());
  const r = rig({
    path: new URL(proxy.url("t1")).pathname,
    // As the broker does on the bridge's word (broker.ts `rtcFor`).
    holder: (m) => void (m.driverSealed && session.holdForProxy()),
  });
  r.driver.setUpstream(proxy.port);
  const a = await agent(r.port, new URL(proxy.url("t1")).pathname);
  a.ws.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: "https://example.test/" }, sessionId: "page" }));
  await settle(() => r.toChrome.length === 1);
  session.credentialsFilled = 1;
  r.driver.seal();
  const fromChrome = (m: unknown) => {
    const raw = JSON.stringify(m);
    if (!r.driver.fromChrome(Buffer.from(raw))) receive(raw);
  };
  fromChrome({ id: r.toChrome[0]!.id, result: { frameId: "page" }, sessionId: "page" });
  fromChrome({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "page" });
  a.ws.send(JSON.stringify({ id: 2, method: "Browser.getVersion" }));
  await settle(() => a.got.some((f) => f.id === 2));
  expect(a.got).toEqual([
    { id: 1, error: { code: -32000, message: SEALED_IN_FLIGHT } },
    { method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "page" },
    { id: 2, result: {} },
  ]);
  expect(a.ws.readyState).toBe(WebSocket.OPEN);
});

test("each connection generation's driver takes ids of its own: a late answer to the one before matches none", async () => {
  expect(driverFirstId(0)).toBe(DRIVER_ID_START);
  expect(new Set(Array.from({ length: 10 }, (_, g) => driverFirstId(g))).size).toBe(10);
  expect(driverFirstId(9)).toBeLessThan(2 ** 31 - 1);
  const before = rig({ gen: 3 });
  const b = await agent(before.port);
  b.ws.send(JSON.stringify({ id: 11, method: "Page.captureScreenshot", sessionId: "page" }));
  await settle(() => before.toChrome.length === 1);
  before.driver.stop();
  const now = rig({ gen: 4 });
  const a = await agent(now.port);
  a.ws.send(JSON.stringify({ id: 12, method: "Page.getFrameTree", sessionId: "page" }));
  await settle(() => now.toChrome.length === 1);
  expect(now.toChrome[0]!.id).not.toBe(before.toChrome[0]!.id);
  const answer = a.next();
  // The old command's late answer: the driver's range, so the holder never sees it, but it reaches no one.
  expect(now.chrome({ id: before.toChrome[0]!.id, result: { data: "old screenshot" }, sessionId: "page" })).toBe(true);
  now.chrome({ id: now.toChrome[0]!.id, result: { frameTree: {} }, sessionId: "page" });
  expect(await answer).toEqual({ id: 12, result: { frameTree: {} }, sessionId: "page" });
});
