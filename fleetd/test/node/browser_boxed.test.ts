// A hosted agent's browser and its box's dial (src/node/sandbox/box.ts `dial`): connections the guest makes from inside
// the box, and the browser of an agent in a hosted box kept on its own node, which alone reaches the box. The box here is
// `fleetd sandbox-guest` as a process beside the test (its "inside" is 127.0.0.2), or the test speaking a guest's side of
// the link.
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
const procs: Bun.Subprocess[] = [];
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
afterAll(async () => {
  for (const p of procs) p.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

const noLead = {} as LeadSocketHooks;

async function dialGuest(sock: string): Promise<Duplex> {
  for (let i = 0; ; i++) {
    try {
      return await new Promise<Duplex>((resolve, reject) => {
        const s = connect(sock);
        s.once("connect", () => resolve(s)).once("error", reject);
      });
    } catch (e) {
      if ((e as { code?: string }).code !== "ECONNREFUSED" || i > 100) throw e;
      await Bun.sleep(10);
    }
  }
}

test("a guest from before dials refuses one plainly, and a channel it opens in the node's range is refused", async () => {
  const dir = join(root, "old");
  mkdirSync(dir);
  const sock = join(dir, "link.sock");
  let guest!: Mux;
  const opened: number[] = [];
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
  const dial = () => dialGuest(sock);
  const box = await Box.open({ session: "s-old", dial, nodeSock: join(dir, "node.sock"), tcp: [7], lead: (s) => leadChannel(s, noLead) });
  cleanups.push(() => box.close());
  await expect(box.dial("localhost", 80)).rejects.toThrow("a guest from before dials");
  // The guest's side opening a channel numbered as the node's: ended at once, never piped anywhere.
  const end = new Duplex({ read() {}, write: (_c, _e, cb) => cb(), final: (cb) => (opened.push(1), cb()) });
  guest.open(NODE_CHANNELS + 5, { tcp: 7 }, end);
  for (let i = 0; i < 100 && !opened.length; i++) await Bun.sleep(10);
  expect(opened).toEqual([1]);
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

/** A box's bridge that can run the agent's driver (box_rtc_link.ts), or one from before that can't. */
function fakeLink(canDrive: boolean) {
  const said: unknown[] = [];
  const link = {
    transport: fakeBrowser(),
    watch() {},
    controlTo() {},
    rtc() {},
    closePeers() {},
    record() {},
    recordPort() {},
    sealed(on: boolean) {
      said.push({ sealed: on });
    },
    url() {},
    flush() {},
    drop() {},
    async driver(start: unknown) {
      said.push({ driver: start });
      return canDrive ? 41234 : undefined;
    },
    driverUpstream(port: number) {
      said.push({ driverUpstream: port });
    },
    driverOff() {
      said.push("driverOff");
    },
    pages(hooks: unknown) {
      said.push({ pages: hooks });
    },
    async driverCounts() {
      return { localCommands: 5, upstreamCommands: 1, localRefusals: 0, pageRequests: 7 };
    },
  };
  return { link, said };
}

for (const c of [
  { name: "a guest and bridge that can", canDrive: true, redirect: true, fastPath: 1 },
  { name: "a guest from before redirects", canDrive: true, redirect: false, fastPath: 0 },
  { name: "a bridge from before drivers", canDrive: false, redirect: true, fastPath: 0 },
]) {
  test(`a hosted agent's commands run next to its Chrome only where the box can: ${c.name}`, async () => {
    const t = testNode();
    const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
    cleanups.push(async () => {
      await broker.shutdown();
      t.done();
    });
    const timings: [Record<string, number>, string][] = [];
    const host = (broker as unknown as { host: { boxDriverPort?: { driver: number }; browserTiming?: (t: Record<string, number>, thread: string) => void } }).host;
    host.boxDriverPort = { driver: 9333 };
    host.browserTiming = (timing, thread) => timings.push([timing, thread]);
    const redirects: [number, number | null][] = [];
    const box: ScreenBox = {
      run: async () => ({ exitCode: 0, outputTail: "", timedOut: false }),
      write: async () => {},
      dial: async () => Promise.reject(new Error("ECONNREFUSED")),
      redirect: async (port: number, to: number | null) => {
        if (!c.redirect) throw new Error("no such op: redirect");
        redirects.push([port, to]);
        return to === null ? null : 45678;
      },
    };
    broker.boxed = (thread) => (thread === "boxed" ? { box } : undefined);
    const { link, said } = fakeLink(c.canDrive);
    broker.inBox = async () => ({ cdp: new Cdp(fakeBrowser()), rtcLink: link });
    await t.local.call("session_start", { purpose: "p" }, "boxed");
    const [begun, thread] = timings[0]!;
    expect(thread).toBe("boxed");
    expect(Object.keys(begun).sort()).toEqual(["fastPath", "fastPathMs", "followMs", "launchMs", "pageCheckMs", "policyMs", "recordingOpenMs", "restoreMs", "signinsMs", "startMs"]);
    expect(begun.fastPath).toBe(c.fastPath);
    // The restore's three parts run side by side: none takes longer than it.
    for (const part of ["signinsMs", "policyMs", "recordingOpenMs"]) expect(begun[part]).toBeLessThanOrEqual(begun.restoreMs!);
    const asked = said.find((m) => typeof m === "object" && m !== null && "driver" in m) as { driver: { path: string; control: string; gen: number } };
    expect(asked.driver.path).toStartWith("/devtools/browser/");
    expect(asked.driver.control).toBe("agent");
    // Its ids are its connection generation's own (box_driver.ts `driverFirstId`).
    expect(asked.driver.gen).toBeNumber();
    // Its page requests go on next to its Chrome where the bridge can (this one has no gate or UA hook to hand over).
    expect(said).toContainEqual({ pages: {} });
    if (c.fastPath) {
      expect(redirects).toEqual([[9333, 41234]]);
      expect(said).toContainEqual({ driverUpstream: 45678 });
    } else {
      // Every command stays on the proxy here, as before.
      expect(said).toContain("driverOff");
      expect(said.some((m) => typeof m === "object" && m !== null && "driverUpstream" in m)).toBe(false);
    }
    await t.local.call("session_end", {}, "boxed");
    const end = timings.find(([t]) => "endMs" in t)![0];
    expect(Object.keys(end).sort()).toEqual(["capturesMs", "closeMs", "endMs", "localCommands", "localRefusals", "pageRequests", "recordingMs", "saveMs", "upstreamCommands"]);
    if (c.fastPath) {
      expect(end.localCommands).toBe(5);
      expect(end.pageRequests).toBe(7);
      // The box's port goes to the proxy here alone again.
      expect(redirects.at(-1)).toEqual([9333, null]);
    } else expect(end.localCommands).toBe(0);
  });
}
