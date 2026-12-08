import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { Cdp, type Transport } from "../src/node/browser/cdp.ts";
import { findChrome } from "../src/node/browser/chrome.ts";
import { AGENT_BROWSER_METHODS, COOKIE_HIDDEN, cssPlain, refusal, revealingSelector, scrubCookies } from "../src/node/browser/guard.ts";
import { Broker, start } from "../src/node/browser/index.ts";
import { NO_SESSION } from "../src/node/browser/cdp_proxy.ts";
import { Proxy } from "../src/node/browser/proxy.ts";
import { playwrightDirs } from "./browser_rig.ts";
import { tempHome } from "./helpers.ts";
import { HUB_CAP_BROWSER_GONE } from "../src/shared/node_link.ts";
import type { LinkContext } from "../src/node/link/index.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const plain = { isOwn: () => false, isOwnTarget: () => false, sealed: () => false };

test("the proxy lets through only the commands agent-browser sends", () => {
  expect(refusal(plain, { method: "Runtime.evaluate", params: { expression: "1" } })).toBeUndefined();
  expect(refusal(plain, { method: "Input.dispatchKeyEvent" })).toBeUndefined();
  for (const method of ["Debugger.enable", "Target.exposeDevToolsProtocol", "Target.sendMessageToTarget", "Network.setRequestInterception", "HeapProfiler.takeHeapSnapshot", "Storage.getCookies", ""]) {
    expect(refusal(plain, { method })).toContain("is refused here");
  }
  expect(refusal(plain, { method: "Target.attachToTarget", params: { targetId: "x" } })).toContain("flatten: true");
  expect(refusal(plain, { method: "Target.attachToTarget", params: { targetId: "x", flatten: true } })).toBeUndefined();
  const own = { isOwn: (s: string) => s === "mine", isOwnTarget: (t: string) => t === "T", sealed: () => false };
  expect(refusal(own, { method: "Runtime.evaluate", sessionId: "mine" })).toBe("No session with given id");
  expect(refusal(own, { method: "Target.detachFromTarget", params: { sessionId: "mine" } })).toBe("No session with given id");
  expect(refusal(own, { method: "Target.detachFromTarget", params: { targetId: "T" } })).toContain("by targetId is refused");
  expect(AGENT_BROWSER_METHODS.size).toBe(78);
  // The bot's saved sign-ins are in every session: their cookies aren't read back, sealed or not.
  for (const method of ["Network.getCookies", "Network.getAllCookies"]) {
    expect(refusal(plain, { method })).toContain("saved sign-ins");
    expect(refusal({ ...plain, sealed: () => true }, { method })).toContain("saved sign-ins");
  }
  expect(refusal(plain, { method: "Network.setCookies", params: { cookies: [] } })).toBeUndefined();
});

test("the cookies a network event carries are hidden from the driver; the rest of it stays", () => {
  const S = "s3cret-c00kie";
  const sent = {
    method: "Network.requestWillBeSentExtraInfo",
    sessionId: "drv",
    params: {
      requestId: "1",
      associatedCookies: [{ blockedReasons: [], cookie: { name: "sid", value: S, domain: "a.example", httpOnly: true } }],
      headers: { Cookie: `sid=${S}`, accept: "text/html" },
      headersText: `GET / HTTP/1.1\r\ncookie: sid=${S}\r\nHost: a.example\r\n`,
    },
  };
  const out = scrubCookies(sent) as typeof sent;
  expect(JSON.stringify(out)).not.toContain(S);
  expect(out.params.associatedCookies[0]!.cookie).toEqual({ name: "sid", value: COOKIE_HIDDEN, domain: "a.example", httpOnly: true });
  expect(out.params.headers).toEqual({ Cookie: COOKIE_HIDDEN, accept: "text/html" });
  expect(out.params.headersText).toContain("Host: a.example");
  expect(sent.params.headers.Cookie).toBe(`sid=${S}`);
  const back = {
    method: "Network.responseReceivedExtraInfo",
    params: { headers: { "Set-Cookie": `sid=${S}; HttpOnly` }, blockedCookies: [{ blockedReasons: ["x"], cookieLine: `sid=${S}`, cookie: { name: "sid", value: S } }], headersText: `HTTP/1.1 200\nSet-Cookie: sid=${S}\n` },
  };
  expect(JSON.stringify(scrubCookies(back))).not.toContain(S);
  const paused = { method: "Fetch.requestPaused", params: { request: { headers: { Cookie: `a=${S}` } }, responseHeaders: [{ name: "set-cookie", value: `a=${S}` }, { name: "x", value: "y" }] } };
  const p = scrubCookies(paused) as typeof paused;
  expect(JSON.stringify(p)).not.toContain(S);
  expect(p.params.responseHeaders[1]).toEqual({ name: "x", value: "y" });
  // Anything else goes as it came, the same message.
  const other = { method: "Page.frameNavigated", params: { frame: { url: `https://a.example/?c=${S}` } } };
  expect(scrubCookies(other)).toBe(other);
  const plainNet = { method: "Network.requestWillBeSent", params: { request: { headers: { accept: "x" } } } };
  expect(scrubCookies(plainNet)).toBe(plainNet);
});

test("a session that filled a login keeps a narrower list, and its selectors may not test a field's state", () => {
  const sealed = { ...plain, sealed: () => true };
  for (const method of ["Page.printToPDF", "Fetch.enable", "Network.getResponseBody", "Page.addScriptToEvaluateOnNewDocument", "Tracing.start"]) {
    expect(refusal(sealed, { method })).toContain("is off in this browser session");
  }
  expect(refusal(sealed, { method: "Accessibility.getFullAXTree" })).toBeUndefined();
  expect(refusal(sealed, { method: "Page.navigate", params: { url: " JavaScript:alert(1)" } })).toContain("is off");
  expect(refusal(sealed, { method: "Page.navigate", params: { url: "https://example.com" } })).toBeUndefined();
  expect(refusal(sealed, { method: "Page.reload", params: { scriptToEvaluateOnLoad: "x" } })).toContain("is off");
  expect(refusal(sealed, { method: "DOM.querySelectorAll", params: { selector: "input:Inv\\61 lid" } })).toContain(":invalid");
  expect(refusal(sealed, { method: "DOM.querySelectorAll", params: { selector: "#login" } })).toBeUndefined();
  // agent-browser's own scripts run; others don't (node-shapes.test.ts has the rest).
  expect(refusal(sealed, { method: "Runtime.evaluate", params: { expression: "document.title" } })).toBeUndefined();
  expect(refusal(sealed, { method: "Runtime.evaluate", params: { expression: "document.cookie" } })).toContain("not one of agent-browser");
  expect(cssPlain("A /* c */ [Val\\75 e]")).toBe("a[value]");
  expect(revealingSelector("[data-x]")).toBeUndefined();
});

test("the proxy's URL is signed and survives a node restart on the same port", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const first = Proxy.start(home.dir, { live: () => undefined });
  const url = first.url("thread-1");
  first.stop();
  await Bun.sleep(20);
  const again = Proxy.start(home.dir, { live: () => undefined });
  cleanups.push(() => again.stop());
  expect(again.url("thread-1")).toBe(url);
  const token = url.slice(url.lastIndexOf("/") + 1);
  expect(again.threadOf(token)).toBe("thread-1");
  expect(again.threadOf(`thread-2.${token.split(".")[1]}`)).toBeUndefined();
  expect(again.threadOf("thread-1.zz")).toBeUndefined();
  // No session open: agent-browser hears why as its command's error (an HTTP refusal shows it only "409 Conflict").
  const none = await driver(url);
  expect(await none.call(1, "Target.setDiscoverTargets", { discover: true })).toMatchObject({ id: 1, error: { message: NO_SESSION } });
  const http = url.replace("ws://", "http://");
  expect((await fetch(http.replace(/\.[0-9a-f]+$/, ".00"), { headers: { upgrade: "websocket" } })).status).toBe(403);
  expect((await Bun.file(join(home.dir, "browser", "proxy.json")).stat()).mode & 0o777).toBe(0o600);
});

/** A browser that answers every command with its method, and has one page. */
function fakeBrowser(): Transport & { got: Record<string, unknown>[]; emit: (method: string, params: Record<string, unknown>) => void } {
  let deliver: (text: string) => void = () => {};
  const got: Record<string, unknown>[] = [];
  return {
    got,
    emit: (method, params) => deliver(JSON.stringify({ method, params })),
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string; params: { targetId?: string } };
      got.push(m);
      const result =
        m.method === "Target.getTargets"
          ? { targetInfos: [{ targetId: "P1", type: "page", url: "about:blank" }] }
          : m.method === "Target.createTarget"
            ? { targetId: "C1" }
            : m.method === "Target.attachToTarget"
              ? {
                  sessionId:
                    m.params.targetId === "C1"
                      ? "check-s"
                      : m.params.targetId === "P1" && got.filter((g) => g.method === "Target.attachToTarget" && (g.params as { targetId?: string }).targetId === "P1").length === 1
                        ? "broker-s"
                        : "driver-s",
                }
              : { echo: m.method };
      queueMicrotask(() => deliver(JSON.stringify({ id: m.id, result })));
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
}

function nodeWith(launcher: () => Promise<{ cdp: Cdp }>) {
  const t = testNode();
  // The hub's answer to a recording's piece: what it holds after it.
  t.link.answer = async (op, args) =>
    op === "browser_recording_part" ? { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length } : {};
  const broker = start(t.node, new Broker(t.node, launcher));
  cleanups.push(async () => {
    await broker.shutdown();
    t.done();
  });
  return { node: t.node, broker, link: t.link, local: t.local };
}

const driver = async (url: string) => {
  const ws = new WebSocket(url);
  const got: Record<string, unknown>[] = [];
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  const call = async (id: number, method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    // A real Chrome on a loaded machine can take seconds to answer a navigate.
    for (const end = Date.now() + 10_000; Date.now() < end; ) {
      const answer = got.find((m) => m.id === id);
      if (answer) return answer;
      await Bun.sleep(5);
    }
    throw new Error(`no answer to ${method}`);
  };
  return { ws, got, call };
};

const chrome = playwrightDirs.map(findChrome).find((c) => c !== undefined);

test.skipIf(!chrome)("a real headless Chrome: launched on its pipe, driven through the proxy, its frames to a watcher", async () => {
  const { launch } = await import("../src/node/browser/chrome.ts");
  const home = tempHome();
  cleanups.push(home.done);
  const { link, local } = nodeWith(() => launch(chrome!, join(home.dir, "profiles"), true));
  const started = (await local.call("session_start", { purpose: "a page" }, "t2")) as { sessionId: string; cdp: string };
  link.deliver({ t: "browser_watch", sessionId: started.sessionId, on: true });
  const d = await driver(started.cdp);
  const targets = (await d.call(1, "Target.getTargets")) as { result: { targetInfos: { targetId: string; type: string }[] } };
  const page = targets.result.targetInfos.find((t) => t.type === "page")!;
  const attached = (await d.call(2, "Target.attachToTarget", { targetId: page.targetId, flatten: true })) as { result: { sessionId: string } };
  const s = attached.result.sessionId;
  await d.call(3, "Page.navigate", { url: "data:text/html,<title>fleetd</title><h1 style='font-size:90px'>hello</h1>" }, s);
  // The navigate answers once it starts, not once the page is in: read the title until it is, or the deadline passes.
  let title = "";
  for (let id = 4, end = Date.now() + 10_000; title !== "fleetd" && Date.now() < end; id++) {
    const read = (await d.call(id, "Runtime.evaluate", { expression: "document.title", returnByValue: true }, s)) as { result: { result: { value: string } } };
    title = read.result.result.value;
    if (title !== "fleetd") await Bun.sleep(50);
  }
  expect(title).toBe("fleetd");
  for (const end = Date.now() + 10_000; Date.now() < end && !link.sent.some((f) => f.t === "browser_frame"); ) await Bun.sleep(20);
  const frame = link.sent.find((f) => f.t === "browser_frame") as { sessionId: string; jpegB64: string; width: number; height: number };
  expect(frame).toMatchObject({ sessionId: started.sessionId });
  expect(frame.width).toBeGreaterThan(0);
  d.ws.close();
  await local.call("session_end", {}, "t2");
}, 30_000);

test("after each of the agent's commands the page's DOM goes into the trace, once per change, scrubbed", async () => {
  let html = '<html><body><input value="hunter2-value"></body></html>';
  let deliver: (text: string) => void = () => {};
  const browser: Transport = {
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string };
      const result =
        m.method === "Target.getTargets"
          ? { targetInfos: [{ targetId: "P1", type: "page", url: "https://shop.test/" }] }
          : m.method === "Target.createTarget"
            ? { targetId: "C1" }
            : m.method === "Target.attachToTarget"
            ? { sessionId: "broker-s" }
            : m.method === "DOM.getDocument"
              ? { root: { nodeId: 1 } }
              : m.method === "DOM.getOuterHTML"
                ? { outerHTML: html }
                : m.method === "Target.getTargetInfo"
                  ? { targetInfo: { url: "https://shop.test/", title: "Shop" } }
                  : {};
      queueMicrotask(() => deliver(JSON.stringify({ id: m.id, result })));
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
  const { broker, link, local, node } = nodeWith(async () => ({ cdp: new Cdp(browser) }));
  const parts: Record<string, unknown>[] = [];
  link.answer = async (op, args) => {
    if (op !== "browser_recording_part") return {};
    parts.push(args);
    return { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length };
  };
  broker.secretsFor("t7", [["LOGIN", "hunter2-value"]]);
  await local.call("session_start", { purpose: "buy" }, "t7");
  const at = "2026-11-08T12:00:00.000Z";
  const item = (command: string) => ({ id: command, status: "completed", title: command, startedAt: at, completedAt: at, updatedAt: at, kind: { type: "command", command, exitCode: 0 } });
  node.area("items").ended("t7", item("agent-browser snapshot") as never);
  node.area("items").ended("t7", item("agent-browser snapshot -i") as never);
  await broker.live("t7")!.flushCaptures();
  html = "<html><body>Thanks</body></html>";
  node.area("items").ended("t7", item("agent-browser click @e1") as never);
  const ended = (await local.call("session_end", {}, "t7")) as { files: { file: string }[] };
  expect(ended.files.map((f) => f.file).sort()).toEqual(["actions", "dom"]);
  for (let i = 0; i < 200 && !parts.some((p) => p.file === "dom"); i++) await Bun.sleep(10);
  const dom = parts
    .filter((p) => p.file === "dom")
    .map((p) => Buffer.from(String(p.dataB64), "base64").toString())
    .join("")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { seq: number; url: string; title: string; html: string });
  // The page as the first command left it, unchanged by the second, then changed by the third.
  expect(dom.map((d) => d.seq)).toEqual([1, 3]);
  expect(dom[0]).toMatchObject({ url: "https://shop.test/", title: "Shop", html: '<html><body><input value="***LOGIN***"></body></html>' });
  expect(dom[1]!.html).toBe("<html><body>Thanks</body></html>");
});

test("a sealed session's DOM write whose check fails is refused, never let through, and the commands after it go on", async () => {
  const browser = fakeBrowser();
  const { broker, local } = nodeWith(async () => ({ cdp: new Cdp(browser) }));
  const started = (await local.call("session_start", { purpose: "sign in" }, "t8")) as { cdp: string };
  broker.live("t8")!.credentialsFilled = 1;
  broker.writeRefusal = async () => {
    throw new Error("the check broke");
  };
  const d = await driver(started.cdp);
  expect(await d.call(51, "DOM.setFileInputFiles", { nodeId: 4, files: [] }, "driver-s")).toMatchObject({
    id: 51,
    error: { message: expect.stringContaining("couldn't tell which element this write is for, so it didn't make it") },
  });
  expect(browser.got.some((m) => m.method === "DOM.setFileInputFiles")).toBe(false);
  expect(await d.call(52, "Page.reload", {}, "driver-s")).toEqual({ id: 52, result: { echo: "Page.reload" } });
  d.ws.close();
});

test("a Take over of a screen this node doesn't have tells the hub it's gone, only a hub that takes the word", async () => {
  const { node, link } = nodeWith(async () => {
    throw new Error("no browser in this test");
  });
  const control = { t: "browser_control", sessionId: "B33333333333333333333333333333333", control: "human", by: "human:laptop" };
  link.deliver(control);
  await Bun.sleep(0);
  // An older hub drops a link on a frame it doesn't know.
  expect(link.sent.filter((f) => f.t === "browser_gone")).toEqual([]);
  node.area("link").linked({ send: (f: Record<string, unknown>) => link.sent.push(f), hubCaps: [HUB_CAP_BROWSER_GONE] } as unknown as LinkContext);
  link.deliver(control);
  await Bun.sleep(0);
  expect(link.sent.filter((f) => f.t === "browser_gone")).toEqual([{ t: "browser_gone", sessionId: control.sessionId }]);
});

test("a browser whose Chrome exits under a live session tells the hub it's gone, and its agent why", async () => {
  // Chrome on its own pipe, which closes as it exits; and one held past the node, whose launcher goes with it while its
  // connection may still be up.
  let pipeCloses = () => {};
  let launcherExits = () => {};
  const launches = [
    async () => ({ cdp: new Cdp({ ...fakeBrowser(), onClose: (fn) => (pipeCloses = fn) }) }),
    async () => ({ cdp: new Cdp(fakeBrowser()), exited: new Promise<void>((r) => (launcherExits = r)) }),
  ];
  const { broker, link, local, node } = nodeWith(() => launches.shift()!());
  node.area("link").linked({ send: (f: Record<string, unknown>) => link.sent.push(f), hubCaps: [HUB_CAP_BROWSER_GONE] } as unknown as LinkContext);
  const gone = async (sessionId: string) => {
    for (let i = 0; i < 200 && !link.sent.some((f) => f.t === "browser_gone" && f.sessionId === sessionId); i++) await Bun.sleep(5);
    return link.sent.filter((f) => f.t === "browser_gone" && f.sessionId === sessionId);
  };
  for (const [thread, exits] of [["t10", () => pipeCloses()], ["t11", () => launcherExits()]] as const) {
    const { sessionId } = (await local.call("session_start", { purpose: "sign in" }, thread)) as { sessionId: string };
    await local.call("request_takeover", { reason: "a captcha" }, thread).catch(() => {});
    expect(await gone(sessionId)).toEqual([]);
    exits();
    expect(await gone(sessionId)).toEqual([{ t: "browser_gone", sessionId }]);
    expect(broker.live(thread)).toBeUndefined();
    expect(broker.endedRefusal(thread)?.message).toContain("the browser went: its Chrome exited");
  }
});
