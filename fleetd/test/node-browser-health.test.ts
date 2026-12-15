import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { pageCheck } from "../src/node/browser/broker.ts";
import { Cdp, type Transport } from "../src/node/browser/cdp.ts";
import { Broker, start } from "../src/node/browser/index.ts";
import { restoreTiming, SessionSignins } from "../src/node/browser/signins.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

// A test's own waits: short, so a browser that never answers costs a test well under a second.
const was = { page: pageCheck.ms, call: restoreTiming.callMs };
beforeAll(() => {
  pageCheck.ms = 300;
  restoreTiming.callMs = 300;
});
afterAll(() => {
  pageCheck.ms = was.page;
  restoreTiming.callMs = was.call;
});

type Fake = Transport & { got: { method: string; sessionId?: string; params?: { targetId?: string } }[]; closed: boolean };

/**
 * A stand-in browser with one page, P1. A `healthy` one answers everything. A broken one is as the devbox's spare Chrome
 * was on 8 Dec: it answers on its pipe, and the broker's commands to the page it starts with, but a new page never
 * comes up and nothing else on a page ever answers, so its agent's commands wait in vain.
 */
function browser(healthy: boolean): Fake {
  let deliver: (text: string) => void = () => {};
  const got: Fake["got"] = [];
  let attaches = 0;
  const fake: Fake = {
    got,
    closed: false,
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string; sessionId?: string; params?: { targetId?: string } };
      got.push(m);
      let result: Record<string, unknown> | undefined;
      if (m.method === "Target.getTargets") result = { targetInfos: [{ targetId: "P1", type: "page", url: "about:blank" }] };
      else if (m.method === "Target.createTarget") result = healthy ? { targetId: "C1" } : undefined;
      else if (m.method === "Target.attachToTarget") {
        if (m.params?.targetId === "C1") result = { sessionId: "check-s" };
        else result = ++attaches === 1 ? { sessionId: "broker-s" } : healthy ? { sessionId: "driver-s" } : undefined;
      } else if (m.sessionId && m.sessionId !== "broker-s") result = healthy ? { echo: m.method } : undefined;
      else result = { echo: m.method };
      if (result) queueMicrotask(() => deliver(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })));
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
  return fake;
}

function nodeWith(browsers: Fake[]) {
  const t = testNode();
  const launched: Fake[] = [];
  const launcher = async () => {
    const b = browsers[launched.length] ?? browsers[browsers.length - 1]!;
    launched.push(b);
    return {
      cdp: new Cdp(b),
      close: async () => {
        b.closed = true;
      },
    };
  };
  const broker = start(t.node, new Broker(t.node, launcher));
  cleanups.push(async () => {
    await broker.shutdown();
    t.done();
  });
  return { local: t.local, launched };
}

const driver = async (url: string) => {
  const ws = new WebSocket(url);
  const got: Record<string, unknown>[] = [];
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  cleanups.push(() => ws.close());
  const call = async (id: number, method: string, params: Record<string, unknown> = {}) => {
    ws.send(JSON.stringify({ id, method, params }));
    for (const end = Date.now() + 3_000; Date.now() < end; ) {
      const answer = got.find((m) => m.id === id);
      if (answer) return answer;
      await Bun.sleep(5);
    }
    throw new Error(`no answer to ${method}`);
  };
  return { call };
};

test("a browser that opens no page is let go before a session gets it, and the session gets a working one in its place", async () => {
  const broken = browser(false);
  const healthy = browser(true);
  const { local, launched } = nodeWith([broken, healthy]);
  const started = (await local.call("session_start", { purpose: "a page" }, "t1")) as { cdp: string };
  expect(launched).toEqual([broken, healthy]);
  expect(broken.closed).toBe(true);
  expect(healthy.closed).toBe(false);
  // The agent's first command is answered, where the broken browser's would wait until agent-browser gives up.
  const d = await driver(started.cdp);
  expect(await d.call(1, "Target.attachToTarget", { targetId: "P1", flatten: true })).toMatchObject({ id: 1, result: { sessionId: "driver-s" } });
  await local.call("session_end", {}, "t1");
});

test("a sign-ins' restore the browser stops answering ends at its hidden pages' first unanswered commands, and closes them", async () => {
  // Answers everything but a navigate, as a browser whose new pages never come up.
  let deliver: (text: string) => void = () => {};
  const got: { method: string; params?: { targetId?: string } }[] = [];
  const open = new Set<string>();
  let made = 0;
  const b: Transport = {
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string; sessionId?: string; params?: { targetId?: string } };
      got.push(m);
      if (m.method === "Page.navigate") return true;
      const target = m.method === "Target.createTarget" ? `R${++made}` : m.params?.targetId;
      if (m.method === "Target.createTarget") open.add(target!);
      if (m.method === "Target.closeTarget") open.delete(target!);
      const result =
        m.method === "Target.createTarget"
          ? { targetId: target }
          : m.method === "Target.attachToTarget"
            ? { sessionId: `restore-${target}` }
            : m.method === "Target.getTargets"
              ? { targetInfos: [{ targetId: "P1", type: "page" }, ...[...open].map((targetId) => ({ targetId, type: "page" }))] }
              : m.method === "Storage.getCookies"
                ? { cookies: [] }
                : {};
      queueMicrotask(() => deliver(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })));
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
  const origins = ["a", "b", "c", "d", "e", "f"].map((site) => ({ origin: `https://${site}.test`, items: [["k", "v"]] as [string, string][], at: 1 }));
  await SessionSignins.restore(new Cdp(b), { epoch: 1, sealTo: new Uint8Array(32), set: { v: 1, cookies: [], gone: [], origins } });
  // Each hidden page's one navigate went unanswered, side by side, and the restore stopped there: no page took its next
  // site.
  expect(made).toBe(4);
  expect(got.filter((m) => m.method === "Page.navigate").length).toBe(made);
  expect(got.filter((m) => m.method === "Target.closeTarget").map((m) => m.params?.targetId).sort()).toEqual(["R1", "R2", "R3", "R4"]);
  expect(open.size).toBe(0);
});

test("a site whose page isn't the restore's own (a service worker answered for it) still gets its storage, without a wait", async () => {
  // Answers every command, and pauses no request: no page of the restore's runs, as when a kept profile's service
  // worker answers for the site.
  let deliver: (text: string) => void = () => {};
  const evaluated: string[] = [];
  let made = 0;
  const b: Transport = {
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string; sessionId?: string; params?: { expression?: string } };
      if (m.method === "Runtime.evaluate") evaluated.push(m.params?.expression ?? "");
      const result =
        m.method === "Target.createTarget"
          ? { targetId: `R${++made}` }
          : m.method === "Target.attachToTarget"
            ? { sessionId: "restore-s" }
            : m.method === "Target.getTargets"
              ? { targetInfos: [{ targetId: "P1", type: "page" }] }
              : m.method === "Storage.getCookies"
                ? { cookies: [] }
                : m.method === "Page.navigate"
                  ? { frameId: "F" }
                  : {};
      queueMicrotask(() => deliver(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })));
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
  const origins = ["https://a.test", "https://b.test"].map((origin) => ({ origin, items: [["k", `v-${origin}`]] as [string, string][], at: 1 }));
  const began = Date.now();
  const s = await SessionSignins.restore(new Cdp(b), { epoch: 1, sealTo: new Uint8Array(32), set: { v: 1, cookies: [], gone: [], origins } });
  expect(Date.now() - began).toBeLessThan(restoreTiming.callMs);
  expect(s.restored?.problem).toBeUndefined();
  expect(evaluated.length).toBe(2);
  for (const o of origins) expect(evaluated.some((e) => e.includes(`v-${o.origin}`) && e.includes("localStorage.setItem"))).toBe(true);
});

test("a cookie read that runs out of time during a restore waits for every site's storage before the browser is handed on", async () => {
  // The first read of the cookies outlasts a call; the sites go in two rounds of hidden pages, each slower than half one.
  let deliver: (text: string) => void = () => {};
  let reads = 0;
  let made = 0;
  let written = 0;
  const open = new Set<string>();
  const b: Transport = {
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string; sessionId?: string; params?: { targetId?: string } };
      const answer = (result: object = {}) => deliver(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
      if (m.method === "Storage.getCookies") setTimeout(() => answer({ cookies: [] }), ++reads === 1 ? restoreTiming.callMs + 50 : 1);
      else if (m.method === "Target.createTarget") {
        const targetId = `R${++made}`;
        open.add(targetId);
        queueMicrotask(() => answer({ targetId }));
      } else if (m.method === "Target.attachToTarget") queueMicrotask(() => answer({ sessionId: `s-${m.params?.targetId}` }));
      else if (m.method === "Page.navigate") setTimeout(() => answer({ frameId: "F" }), restoreTiming.callMs * 0.7);
      else if (m.method === "Runtime.evaluate") {
        written++;
        queueMicrotask(() => answer());
      } else if (m.method === "Target.closeTarget") {
        open.delete(m.params?.targetId ?? "");
        queueMicrotask(() => answer());
      } else if (m.method === "Target.getTargets") queueMicrotask(() => answer({ targetInfos: [...open].map((targetId) => ({ targetId, type: "page" })) }));
      else queueMicrotask(() => answer());
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
  const origins = Array.from({ length: 8 }, (_, i) => ({ origin: `https://site${i}.test`, items: [["k", "v"]] as [string, string][], at: 1 }));
  const s = await SessionSignins.restore(new Cdp(b), { epoch: 1, sealTo: new Uint8Array(32), set: { v: 1, cookies: [], gone: [], origins } });
  expect(written).toBe(8);
  expect(open.size).toBe(0);
  expect(reads).toBe(2);
  expect(s.restored?.problem).toBeUndefined();
});
