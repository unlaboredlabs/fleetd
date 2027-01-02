import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { chrome, driver as connectDriver } from "./browser_rig.ts";
import { launch } from "../src/node/browser/chrome.ts";
import { Session } from "../src/node/browser/session.ts";
import { Steps } from "../src/node/browser/recording.ts";
import { by, Cdp, type Transport } from "../src/node/browser/cdp.ts";
import { AGENT_BROWSER_METHODS, COOKIE_HIDDEN, refusal, scrubCookies } from "../src/node/browser/guard.ts";
import { Broker, start } from "../src/node/browser/index.ts";
import { NO_SESSION } from "../src/node/browser/cdp_proxy.ts";
import { Proxy } from "../src/node/browser/proxy.ts";
import { tempHome } from "./helpers.ts";
import { HUB_CAP_BROWSER_GONE } from "../src/shared/node_link.ts";
import type { LinkContext } from "../src/node/link/index.ts";
import { fakeBrowser, testNode } from "./node_helpers.ts";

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
  expect(AGENT_BROWSER_METHODS.size).toBe(80);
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

const site = { targetId: "P1", type: "page", url: "https://shop.test/" };
const intercept = { targetId: "P2", type: "page", url: "chrome://signin-dice-web-intercept.top-chrome/chrome-signin" };

async function expectTakeoverOnSite(session: Session, browser: ReturnType<typeof fakeBrowser>) {
  const live: string[] = [];
  const video: number[] = [];
  session.setWatcher({ kbps: undefined, send: (frame) => live.push(frame.url!) });
  session.recording = {
    steps: new Steps(),
    to: {
      append() {}, filled() {}, end: async () => ({ files: [] }),
      video: { frame: (jpeg) => video.push(jpeg.at(-1)!), tick() {}, finish: async () => undefined },
    },
  };
  // A frame from each renderer, identified by its last byte.
  const frame = (id: number) => ({ data: Buffer.from([255, 216, 255, 192, 0, 11, 8, 0, 80, 0, 80, 1, id]).toString("base64") });
  browser.emit("Page.screencastFrame", frame(1), "broker-s");
  browser.emit("Page.screencastFrame", frame(2), "driver-s");
  session.setControl("human");
  await session.input({ kind: "mouse", action: "pressed", x: 10, y: 10, button: "left", clickCount: 1 });
  const click = browser.got.findLast((m) => m.method === "Input.dispatchMouseEvent");
  expect({ live, video, click: click?.sessionId }).toEqual({ live: [site.url], video: [1], click: "broker-s" });
}

test("Chromium's sign-in window cannot take the live view, recording or a person's click", async () => {
  const browser = fakeBrowser([site]);
  const session = new Session("screen", "thread", new Cdp(browser));
  cleanups.push(() => session.end());
  await session.start();
  browser.emit("Target.targetCreated", { targetInfo: intercept });
  await Bun.sleep(0);
  await expectTakeoverOnSite(session, browser);
});

const second = { targetId: "P2", type: "page", url: "https://login.test/" };

test("the agent selects an older tab and takeover shows, records and clicks that tab", async () => {
  const browser = fakeBrowser([site, second]);
  const session = new Session("screen", "thread", new Cdp(browser));
  cleanups.push(() => session.end());
  await session.start();
  const proxy = Proxy.serve("a".repeat(64), { live: () => session });
  cleanups.push(() => proxy.stop());
  const agent = await connectDriver(proxy.url("thread"));
  cleanups.push(agent.close);
  browser.emit("Target.attachedToTarget", { targetInfo: site, sessionId: "old" });
  browser.emit("Target.attachedToTarget", { targetInfo: second, sessionId: "new" });
  expect(session.page()?.[0]).toBe("P2");
  await agent.ok("Page.bringToFront", {}, "old");
  await agent.ok("Target.getTargets");
  await agent.ok("Page.enable", {}, "new");
  await agent.evaluate("new", "document.title");
  await agent.ok("Runtime.callFunctionOn", { executionContextId: 7 }, "new");
  expect(browser.got.filter((m) => m.method === "Page.startScreencast")).toHaveLength(2);
  await expectTakeoverOnSite(session, browser);
  expect((await agent.send("Target.activateTarget", { targetId: "P2" })).error).toBeDefined();
  expect(session.page()?.[0]).toBe("P1");
  session.setControl("handing_back");
  await agent.ok("Target.activateTarget", { targetId: "P2" });
  expect(session.page()?.[0]).toBe("P2");
  await agent.ok("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10 }, "old");
  expect(session.page()?.[0]).toBe("P1");
  browser.emit("Target.targetCreated", { targetInfo: { ...second, targetId: "oauth" } });
  await Bun.sleep(0);
  await agent.ok("Input.dispatchMouseEvent", { type: "mouseReleased", x: 10, y: 10 }, "old");
  expect(session.page()?.[0]).toBe("oauth");
  browser.emit("Target.targetDestroyed", { targetId: "oauth" });
  expect(session.page()?.[0]).toBe("P1");
});

test("takeover follows a timed popup from the viewed page but leaves unrelated tabs behind", async () => {
  const browser = fakeBrowser([site]);
  const session = new Session("screen", "thread", new Cdp(browser));
  cleanups.push(() => session.end());
  await session.start();
  session.setControl("human");
  browser.emit("Target.targetCreated", { targetInfo: second });
  await Bun.sleep(0);
  expect(session.page()?.[0]).toBe("P1");
  browser.emit("Target.targetInfoChanged", { targetInfo: intercept });
  browser.emit("Target.targetInfoChanged", { targetInfo: second });
  expect(session.page()?.[0]).toBe("P1");
  browser.emit("Target.targetCreated", { targetInfo: { ...second, targetId: "timed", openerId: "P1" } });
  await Bun.sleep(0);
  expect(session.page()?.[0]).toBe("timed");
  browser.emit("Target.targetDestroyed", { targetId: "timed" });
  expect(session.page()?.[0]).toBe("P1");
  browser.emit("Target.targetDestroyed", { targetId: "P1" });
  expect(session.page()?.[0]).toBe("P2");
});

test("detaching a closed page rejects only that page's in-flight calls, and a click that closes its own popup counts as done", async () => {
  // Cdp: only calls on the detached session reject; calls on other sessions and browser-level calls stay alive.
  let deliver: (text: string) => void = () => {};
  const sent: { id: number; method: string; sessionId?: string }[] = [];
  const transport: Transport = {
    send(text) {
      sent.push(JSON.parse(text) as { id: number; method: string; sessionId?: string });
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
  const cdp = new Cdp(transport);
  const closed = cdp.call("S1", "Input.dispatchMouseEvent", { type: "mouseReleased" });
  const other = cdp.call("S2", "Runtime.evaluate", { expression: "1" });
  const root = cdp.call(undefined, "Target.getTargets");
  deliver(JSON.stringify({ method: "Target.detachedFromTarget", params: { sessionId: "S1", targetId: "T1" } }));
  await expect(by(closed, Date.now() + 500, "detached call")).rejects.toThrow("the page closed");
  const otherState = await Promise.race([other.then(() => "resolved", () => "rejected"), Bun.sleep(20).then(() => "pending")]);
  const rootState = await Promise.race([root.then(() => "resolved", () => "rejected"), Bun.sleep(20).then(() => "pending")]);
  expect([otherState, rootState]).toEqual(["pending", "pending"]);
  for (const m of sent) {
    if (m.sessionId !== "S1") deliver(JSON.stringify({ id: m.id, result: { ok: m.method } }));
  }
  expect(await other).toEqual({ ok: "Runtime.evaluate" });
  expect(await root).toEqual({ ok: "Target.getTargets" });

  // Session.input: a click that closes its own popup before Chrome replies to Input.dispatchMouseEvent counts as done.
  const browser = fakeBrowser([site]);
  const origSend = browser.send.bind(browser);
  browser.send = (text) => {
    const m = JSON.parse(text) as { id: number; method: string; sessionId?: string };
    if (m.method === "Input.dispatchMouseEvent" && m.sessionId === "driver-s") {
      browser.got.push(m);
      queueMicrotask(() => {
        browser.emit("Target.detachedFromTarget", { sessionId: "driver-s", targetId: "popup" });
        browser.emit("Target.targetDestroyed", { targetId: "popup" });
      });
      return true;
    }
    return origSend(text);
  };
  const session = new Session("screen", "thread", new Cdp(browser));
  cleanups.push(() => session.end());
  await session.start();
  session.setControl("human");
  browser.emit("Target.targetCreated", { targetInfo: { ...second, targetId: "popup", openerId: "P1" } });
  await Bun.sleep(0);
  expect(session.page()).toEqual(["popup", "driver-s"]);
  await by(session.input({ kind: "mouse", action: "released", x: 10, y: 10, button: "left", clickCount: 1 }), Date.now() + 500, "click closing popup");
  expect(session.page()?.[0]).toBe("P1");
});

const fullChrome = chrome ?? Bun.which("google-chrome");
test.skipIf(!fullChrome || fullChrome.includes("headless-shell"))("takeover follows sign-in popups from the viewed tab and returns to each opener", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const browser = await launch(fullChrome!, home.dir, false, undefined, ["--host-resolver-rules=MAP *.test 127.0.0.1", "--no-proxy-server"]);
  cleanups.push(() => browser.close());
  const session = new Session("screen", "thread", browser.cdp);
  cleanups.push(() => session.end());
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname, port } = new URL(req.url);
      // Let Chrome acknowledge the click before closing its DevTools session.
      const finish = `<button onclick="requestAnimationFrame(() => window.close())">Finish sign-in</button>`;
      const signIn = `<button onclick="window.open('/popup','signin','popup,width=410,height=480')">Sign in in a window</button>`;
      const body = pathname === "/"
        ? `<a href="/tab" target="_blank" rel="noopener">Sign in in a tab</a>
           ${signIn}
           <iframe style="display:block;height:100px" src="http://widget.test:${port}/button"></iframe>
           <a href="/login" target="_blank">Sign in in another tab</a>
           <button onclick="const w=window.open('about:blank'); w.document.body.innerHTML='<a href=/popup>Continue</a>'">Open blank</button>
           <a href="/login">Continue</a>`
        : pathname === "/button" ? signIn
        : pathname === "/login" ? `<body onload="window.open('/oauth')">${finish}</body>`
        : finish;
      return new Response(`<style>button,a { display:block; width:100%; height:100px }</style>${body}`, { headers: { "content-type": "text/html" } });
    },
  });
  cleanups.push(() => void site.stop(true));
  await session.start();
  session.setControl("human");
  const [opener, original] = session.page()!;
  const windowOf = async (targetId: string) => (await browser.cdp.call(undefined, "Browser.getWindowForTarget", { targetId })).windowId;
  const parentWindow = await windowOf(opener);
  const shop = `http://shop.test:${site.port}/`;
  let shown = Promise.withResolvers<void>();
  let expected = shop;
  session.setWatcher({
    kbps: undefined,
    send: (f) => {
      if (f.url === expected && f.jpegB64 && f.control === "human") shown.resolve();
    },
  });
  const clickTo = async (y: number, path: string) => {
    expected = new URL(path, shop).href;
    shown = Promise.withResolvers<void>();
    for (const action of ["pressed", "released"] as const) {
      await session.input({ kind: "mouse", action, x: 20, y, button: "left", clickCount: 1 });
    }
    await by(shown.promise, Date.now() + 5000, `live frame for ${path}`);
  };
  // The URL can already be on a live frame before the opener's links are laid out.
  const loaded = Promise.withResolvers<void>();
  const stop = browser.cdp.events((e) => {
    if (e.sessionId === original && e.method === "Page.loadEventFired") loaded.resolve();
  });
  await session.input({ kind: "navigate", url: shop });
  await by(Promise.all([shown.promise, loaded.promise]), Date.now() + 5000, "opener");
  stop();
  for (const [path, y] of [["/tab", 20], ["/popup", 140], [`http://widget.test:${site.port}/popup`, 250]] as const) {
    await clickTo(y, path);
    const child = session.page()![0];
    expect(child).not.toBe(opener);
    expect((await windowOf(child)) === parentWindow).toBe(path === "/tab");
    // Only the child's button can close it. The next click must work on the original page again.
    await clickTo(20, "/");
    expect(session.page()?.[0]).toBe(opener);
  }
  // The new tab may already be loading when the broker attaches to it.
  await clickTo(350, "/oauth");
  await clickTo(20, "/login");
  expect(session.page()?.[0]).not.toBe(opener);
  await clickTo(20, "/");
  expect(session.page()?.[0]).toBe(opener);
  await clickTo(450, "about:blank");
  const blank = session.page()![0];
  await clickTo(15, "/popup");
  expect(session.page()?.[0]).toBe(blank);
  // The original tab can still open windows while the person is in the new tab.
  const opened = Promise.withResolvers<string>();
  const off = browser.cdp.events((e) => {
    if (e.method !== "Target.targetInfoChanged") return;
    const info = e.params.targetInfo as { url: string; openerId: string };
    if (info.url === shop + "background") opened.resolve(info.openerId);
  });
  await browser.cdp.call(original, "Runtime.evaluate", { expression: "window.open('/background')" });
  expect(await by(opened.promise, Date.now() + 5000, "background popup")).toBe(opener);
  off();
  expect(session.ownPages().some(([, url]) => url === shop + "background")).toBe(true);
  expect(session.page()?.[0]).toBe(blank);
  await clickTo(20, "/");
  // The same login page can also open authorization in the original tab.
  await clickTo(550, "/oauth");
  expect(session.page()?.[0]).not.toBe(opener);
  await clickTo(20, "/login");
  expect(session.page()?.[0]).toBe(opener);
}, 30_000);

test("a blank popup can become browser UI, then a site again, and closing it returns to the opener", async () => {
  const browser = fakeBrowser([site]);
  const session = new Session("screen", "thread", new Cdp(browser));
  cleanups.push(() => session.end());
  await session.start();
  browser.emit("Target.targetCreated", { targetInfo: { ...intercept, url: "about:blank" } });
  await Bun.sleep(0);
  expect(session.page()?.[0]).toBe("P2");
  for (const url of [intercept.url, "devtools://devtools/", "chrome-untrusted://new-tab-page/"]) {
    browser.emit("Target.targetInfoChanged", { targetInfo: { ...intercept, url } });
    expect(session.page()?.[0]).toBe("P1");
  }
  for (const url of ["https://login.test/", "", "chrome-error://chromewebdata/", "file:///a", "data:,ok", "blob:https://shop.test/id"]) {
    browser.emit("Target.targetInfoChanged", { targetInfo: { ...intercept, url } });
    expect(session.page()?.[0]).toBe("P2");
  }
  browser.emit("Target.targetDestroyed", { targetId: "P2" });
  expect(session.page()?.[0]).toBe("P1");
});

test("start prefers the site even when Chromium's window is first", async () => {
  const browser = fakeBrowser([intercept, site]);
  const session = new Session("screen", "thread", new Cdp(browser));
  cleanups.push(() => session.end());
  await session.start();
  expect(session.page()?.[0]).toBe("P1");
  browser.emit("Target.targetInfoChanged", { targetInfo: { ...intercept, url: "https://login.test/" } });
  expect(session.page()?.[0]).toBe("P2");
});

test("resume skips a Chromium window that opened while disconnected, but can show it alone", async () => {
  const targets = [site];
  const browser = fakeBrowser(targets);
  const session = new Session("screen", "thread", new Cdp(browser));
  await session.start();
  session.end();
  targets.push(intercept);
  const resumed = Session.restore(session.state(), session.cdp);
  cleanups.push(() => resumed.end());
  await resumed.resume();
  expect(resumed.page()?.[0]).toBe("P1");
  browser.emit("Target.targetDestroyed", { targetId: "P1" });
  expect(resumed.page()?.[0]).toBe("P2");
});

test.skipIf(!chrome || chrome.includes("headless-shell"))("a foreground Chrome intercept over a clickable HTTP site leaves live and recorded frames updating", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const browser = await launch(chrome!, home.dir, false);
  cleanups.push(() => browser.close());
  const { cdp } = browser;
  const session = new Session("screen", "thread", cdp);
  cleanups.push(() => session.end());
  await session.start();
  const [, page] = session.page()!;
  const navigate = async (via: string, url: string) => {
    const loaded = Promise.withResolvers<void>();
    const stop = cdp.events((e) => {
      if (e.sessionId === via && e.method === "Page.loadEventFired") loaded.resolve();
    });
    await cdp.call(via, "Page.navigate", { url });
    await loaded.promise;
    stop();
  };
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(`<body style="height:100vh;background:blue" onclick="this.style.background=this.style.background==='blue'?'red':'blue'">Click</body>`, {
      headers: { "content-type": "text/html" },
    }),
  });
  cleanups.push(() => void site.stop(true));
  const recorded = new Set<string>();
  session.recording = {
    steps: new Steps(),
    to: {
      append() {}, filled() {}, end: async () => ({ files: [] }),
      video: { frame: (jpeg) => recorded.add(Buffer.from(jpeg).toString("base64")), tick() {}, finish: async () => undefined },
    },
  };
  // Check the actual pixels in the live frame and the recording. A hidden tab can accept clicks without painting.
  const painted = (color: "red" | "blue") => {
    const seen = Promise.withResolvers<string>();
    session.setWatcher({
      kbps: undefined,
      send: (frame) => {
        if (frame.url !== site.url.href || !frame.jpegB64) return;
        const jpeg = frame.jpegB64;
        const expression = `(async () => {
          const image = new Image();
          image.src = "data:image/jpeg;base64,${jpeg}";
          await image.decode();
          const canvas = new OffscreenCanvas(1, 1).getContext("2d");
          canvas.drawImage(image, 0, 0);
          const [r, , b] = canvas.getImageData(0, 0, 1, 1).data;
          return r > b + 100 ? "red" : b > r + 100 ? "blue" : "";
        })()`;
        void cdp.call(page, "Runtime.evaluate", { expression, awaitPromise: true }).then(({ result }) => {
          if ((result as { value?: string }).value === color) seen.resolve(jpeg);
        }, seen.reject);
      },
    });
    return by(seen.promise, Date.now() + 4000, `live ${color} frame`);
  };
  await navigate(page, site.url.href);
  expect(recorded.has(await painted("blue"))).toBe(true);
  // Chrome 151 crashes when the intercept loads without its sign-in controller. Use another foreground WebUI there.
  const { product } = await cdp.call(undefined, "Browser.getVersion");
  const url = String(product).startsWith("Chrome/151.") ? "chrome://version/" : intercept.url;
  const { targetId } = await cdp.call(undefined, "Target.createTarget", { url });
  const popup = await cdp.attach(String(targetId));
  await cdp.call(popup, "Page.enable");
  session.setControl("human");
  const click = async () => {
    recorded.clear();
    for (const action of ["pressed", "released"] as const) {
      await session.input({ kind: "mouse", action, x: 20, y: 20, button: "left", clickCount: 1 });
    }
  };
  await click();
  expect(recorded.has(await painted("red"))).toBe(true);
  // Chrome can also report the foreground popup as blank before its internal URL is known.
  session.setControl("agent");
  await navigate(popup, "about:blank");
  expect(session.page()?.[0]).toBe(String(targetId));
  await navigate(popup, url);
  session.setControl("human");
  await click();
  expect(recorded.has(await painted("blue"))).toBe(true);
  session.setWatcher(undefined);
  await navigate(popup, "chrome://prefs-internals/");
  expect(await cdp.call(popup, "Runtime.evaluate", { expression: "JSON.parse(document.body.innerText).signin.allowed.value" }))
    .toMatchObject({ result: { value: false } });
  const shown = (id: string) => new Promise<void>((resolve) => {
    const stop = cdp.events((e) => {
      if (e.method === "Page.screencastFrame" && e.sessionId === session.page()?.[1] && session.page()?.[0] === id) {
        stop();
        resolve();
      }
    });
  });
  const opener = session.page()![0];
  session.setControl("agent");
  const opened = shown(String(targetId));
  await navigate(popup, "data:text/html,Site popup");
  await opened;
  const returned = shown(opener);
  await cdp.call(undefined, "Target.closeTarget", { targetId });
  await returned;
}, 15_000);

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
  await new Promise((r) => (ws.onopen = r));
  const call = async (id: number, method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    const answer = Promise.withResolvers<Record<string, unknown>>();
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id === id) answer.resolve(message);
    };
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return answer.promise;
  };
  return { ws, call };
};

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
  const captured = Promise.withResolvers<void>();
  link.answer = async (op, args) => {
    if (op !== "browser_recording_part") return {};
    parts.push(args);
    if (args.file === "dom") captured.resolve();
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
  await local.call("session_end", {}, "t7");
  await broker.finished("t7");
  await captured.promise;
  expect([...new Set(parts.map((p) => String(p.file)))].sort()).toEqual(["actions", "dom"]);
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
  let closed = Promise.withResolvers<void>();
  node.area("link").linked({
    send(frame: Record<string, unknown>) {
      link.sent.push(frame);
      if (frame.t === "browser_gone") closed.resolve();
    },
    hubCaps: [HUB_CAP_BROWSER_GONE],
  } as unknown as LinkContext);
  for (const [thread, exits] of [["t10", () => pipeCloses()], ["t11", () => launcherExits()]] as const) {
    const { sessionId } = (await local.call("session_start", { purpose: "sign in" }, thread)) as { sessionId: string };
    await local.call("request_takeover", { reason: "a captcha" }, thread).catch(() => {});
    const gone = () => link.sent.filter((frame) => frame.t === "browser_gone" && frame.sessionId === sessionId);
    expect(gone()).toEqual([]);
    exits();
    await closed.promise;
    closed = Promise.withResolvers<void>();
    expect(gone()).toEqual([{ t: "browser_gone", sessionId }]);
    expect(broker.live(thread)).toBeUndefined();
    expect(broker.endedRefusal(thread)?.message).toContain("the browser went: its Chrome exited");
  }
});
