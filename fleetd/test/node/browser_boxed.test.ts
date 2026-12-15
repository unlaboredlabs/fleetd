// A hosted agent's browser and its box's dial (src/node/sandbox/box.ts `dial`): connections the guest makes from inside
// the box, and the browser of an agent in a hosted box kept on its own node, which alone reaches the box.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { leadChannel, type LeadSocketHooks } from "../../src/node/lead/index.ts";
import { Box } from "../../src/node/sandbox/box.ts";
import { GUEST_PROTOCOL } from "../../src/node/sandbox/guest.ts";
import { Mux, NODE_CHANNELS } from "../../src/node/sandbox/mux.ts";
import type { ScreenBox } from "../../src/node/place/box_screens.ts";
import { Cdp, type Transport } from "../../src/node/browser/cdp.ts";
import { Broker, start } from "../../src/node/browser/index.ts";
import { Router, start as startRoute } from "../../src/node/session_route/index.ts";
import { NodeBoxKey } from "../../src/node/identity.ts";
import { testNode } from "../node_helpers.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-boxed-"));
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const noLead = {} as LeadSocketHooks;

test("a guest from before dials refuses one plainly, and a channel it opens in the node's range is refused", async () => {
  const dir = join(root, "old");
  mkdirSync(dir);
  const sock = join(dir, "link.sock");
  let guest!: Mux;
  const srv = createServer((s) => {
    guest = new Mux(s, {
      control: (m) => guest.control({ id: m.id, ok: null }),
      open: () => undefined,
      closed: () => {},
    });
    guest.control({ op: "hello", protocol: GUEST_PROTOCOL, host: null });
  });
  await new Promise<void>((r) => srv.listen(sock, () => r()));
  cleanups.push(() => void srv.close());
  const dial = () => new Promise<Duplex>((resolve, reject) => {
    const socket = connect(sock);
    socket.once("connect", () => resolve(socket)).once("error", reject);
  });
  const box = await Box.open({ session: "s-old", dial, nodeSock: join(dir, "node.sock"), tcp: [7], lead: (s) => leadChannel(s, noLead) });
  cleanups.push(() => box.close());
  await expect(box.dial("localhost", 80)).rejects.toThrow("a guest from before dials");
  // The guest's side opening a channel numbered as the node's: ended at once, never piped anywhere.
  const end = new Duplex({ read() {}, write: (_c, _e, cb) => cb() });
  const closed = new Promise<void>((resolve) => end.once("finish", resolve));
  guest.open(NODE_CHANNELS + 5, { tcp: 7 }, end);
  await closed;
  expect(end.writableFinished).toBe(true);
});

/** A browser that answers every command with its method, and has one page (node-browser.test.ts's). */
function fakeBrowser(): Transport {
  let deliver: (text: string) => void = () => {};
  let attaches = 0;
  return {
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string; params?: { targetId?: string } };
      const result =
        m.method === "Target.getTargets"
          ? { targetInfos: [{ targetId: "P1", type: "page", url: "about:blank" }] }
          : m.method === "Target.createTarget"
            ? { targetId: "C1" }
            : m.method === "Target.attachToTarget"
              ? { sessionId: m.params?.targetId === "C1" ? "check-s" : ++attaches === 1 ? "broker-s" : "driver-s" }
              : { echo: m.method };
      queueMicrotask(() => deliver(JSON.stringify({ id: m.id, result })));
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
}

test("a hosted agent's browser runs in its box and stays on its own node, which alone reaches the box, wherever the hub would place it", async () => {
  const t = testNode();
  const routes: Record<string, unknown>[] = [];
  t.link.answer = async (op, args) => {
    if (op === "session_route") routes.push(args);
    return op === "session_route" ? { runner: "box2", here: false, sealTo: "AAAA" } : {};
  };
  const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  startRoute(t.node, new Router(t.node, broker, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32)))));
  cleanups.push(async () => {
    await broker.shutdown();
    t.done();
  });
  const box: ScreenBox = { run: async () => ({ exitCode: 0, outputTail: "", timedOut: false }), write: async () => {}, dial: async () => Promise.reject(new Error("ECONNREFUSED")) };
  broker.boxed = (thread) => (thread === "boxed" ? { box } : undefined);
  broker.inBox = async () => ({ cdp: new Cdp(fakeBrowser()) });
  const started = (await t.local.call("session_start", { purpose: "p" }, "boxed")) as { sessionId: string };
  expect(broker.live("boxed")?.id).toBe(started.sessionId);
  expect(routes).toEqual([]);
  // Another agent's goes where the hub says.
  await t.local.call("session_start", { purpose: "p" }, "plain").catch(() => {});
  expect(routes.length).toBeGreaterThan(0);
  expect(broker.live("plain")).toBeUndefined();
});

test("a hosted agent's policy goes into its box as its browser launches, timed to when it went in", async () => {
  const t = testNode();
  const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  cleanups.push(async () => {
    await broker.shutdown();
    t.done();
  });
  const timings: Record<string, number>[] = [];
  (broker as unknown as { host: { browserTiming?: (t: Record<string, number>) => void } }).host.browserTiming = (timing) => timings.push(timing);
  const box: ScreenBox = { run: async () => ({ exitCode: 0, outputTail: "", timedOut: false }), write: async () => {}, dial: async () => Promise.reject(new Error("ECONNREFUSED")) };
  broker.boxed = (thread) => (thread === "boxed" ? { box } : undefined);
  const order: string[] = [];
  broker.policy = async () => {
    order.push("policy");
  };
  broker.inBox = async () => {
    await Bun.sleep(40);
    order.push("launched");
    return { cdp: new Cdp(fakeBrowser()) };
  };
  await t.local.call("session_start", { purpose: "p" }, "boxed");
  expect(order).toEqual(["policy", "launched"]);
  const begun = timings.find((x) => x.launchMs !== undefined)!;
  // One done at once is no launch's length.
  expect(begun.policyMs).toBeLessThan(begun.launchMs!);
});
