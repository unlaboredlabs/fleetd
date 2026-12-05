import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Cdp, type Transport } from "../src/node/browser/cdp.ts";
import { findChrome } from "../src/node/browser/chrome.ts";
import { AGENT_BROWSER_METHODS, COOKIE_HIDDEN, cssPlain, refusal, revealingSelector, scrubCookies } from "../src/node/browser/guard.ts";
import { Broker, start } from "../src/node/browser/index.ts";
import { findFfmpeg, readMeta, recordingsDir, VideoSink } from "../src/node/browser/record.ts";
import { TAKING_OVER } from "../src/node/browser/broker.ts";
import { NO_SESSION } from "../src/node/browser/cdp_proxy.ts";
import { Proxy } from "../src/node/browser/proxy.ts";
import { PAUSED, Session, cdpInput } from "../src/node/browser/session.ts";
import { downloadsDir } from "../src/node/browser/downloads.ts";
import { playwrightDirs } from "./browser_rig.ts";
import { tempHome } from "./helpers.ts";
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

test("a person's input becomes the CDP command for it, scaled to the page", () => {
  expect(cdpInput({ kind: "mouse", action: "pressed", x: 10, y: 20, button: "left", clickCount: 1 }, 2, 2)).toEqual([
    "Input.dispatchMouseEvent",
    { type: "mousePressed", x: 20, y: 40, button: "left", clickCount: 1, deltaX: 0, deltaY: 0, modifiers: 0 },
  ]);
  expect(cdpInput({ kind: "key", action: "down", key: "Enter" }, 1, 1)).toEqual([
    "Input.dispatchKeyEvent",
    { type: "keyDown", key: "Enter", modifiers: 0, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" },
  ]);
  expect(cdpInput({ kind: "text", text: "hi" }, 1, 1)).toEqual(["Input.insertText", { text: "hi" }]);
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
          : m.method === "Target.attachToTarget"
            ? { sessionId: m.params.targetId === "P1" && got.filter((g) => g.method === "Target.attachToTarget").length === 1 ? "broker-s" : "driver-s" }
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

test("the agent's driver reaches its browser through the proxy, and waits while a person drives", async () => {
  const browser = fakeBrowser();
  const { link, local } = nodeWith(async () => ({ cdp: new Cdp(browser) }));
  const started = (await local.call("session_start", { purpose: "look" }, "t1")) as { sessionId: string; cdp: string };
  // The bot's saved sign-ins first (none here: the workspace answers nothing), then the session's report.
  expect(link.calls[0]!.op).toBe("browser_signins_get");
  expect(link.calls[1]).toMatchObject({ op: "browser_session", args: { threadId: "t1", state: "live", control: "agent", purpose: "look" } });
  const d = await driver(started.cdp);
  // Under the proxy's own id, answered under the driver's.
  expect(await d.call(41, "Page.navigate", { url: "https://example.com" }, "driver-s")).toEqual({ id: 41, result: { echo: "Page.navigate" } });
  expect(await d.call(42, "Debugger.enable")).toMatchObject({ id: 42, error: { code: -32000 } });
  // The broker's own session to the page is as if it didn't exist.
  expect(await d.call(43, "Runtime.evaluate", { expression: "1" }, "broker-s")).toMatchObject({ error: { message: "No session with given id" } });
  link.deliver({ t: "browser_control", sessionId: started.sessionId, control: "human", by: "human:phone" });
  expect(link.calls.at(-1)).toMatchObject({ op: "browser_session", args: { control: "human" } });
  expect(await d.call(44, "Page.reload")).toMatchObject({ error: { message: PAUSED } });
  // Handed back: the agent's next command takes control again.
  link.deliver({ t: "browser_control", sessionId: started.sessionId, control: "agent", by: "human:phone" });
  expect(link.calls.at(-1)).toMatchObject({ args: { control: "handing_back" } });
  expect(await d.call(45, "Page.reload", {}, "driver-s")).toMatchObject({ result: { echo: "Page.reload" } });
  expect(link.calls.at(-1)).toMatchObject({ args: { control: "agent" } });
  d.ws.close();
  const ended = (await local.call("session_end", {}, "t1")) as { sessionId: string; files: { file: string; bytes: number }[] };
  expect(ended.sessionId).toBe(started.sessionId);
  // Its recording goes to the hub: uploading, its action log in pieces, then recorded with what the hub holds.
  for (let i = 0; i < 100 && link.calls.at(-1)?.args.state !== "recorded"; i++) await Bun.sleep(10);
  const ops = link.calls.slice(-3).map((c) => `${c.op}:${String(c.args.state ?? c.args.file)}`);
  expect(ops).toEqual(["browser_session:uploading", "browser_recording_part:actions", "browser_session:recorded"]);
  const log = Buffer.from(String(link.calls.at(-2)!.args.dataB64), "base64").toString().trim().split("\n").map((l) => JSON.parse(l));
  expect(log.map((a: { tool: string }) => a.tool)).toEqual(["takeover", "handback", "agent_resumed"]);
  expect(link.calls.at(-1)!.args.files).toEqual([{ file: "actions", bytes: ended.files[0]!.bytes }]);
});

test("a session's browser saves its downloads in a folder of its own, and the hub hears of each one that completes", async () => {
  const browser = fakeBrowser();
  const { link, local, node } = nodeWith(async () => ({ cdp: new Cdp(browser) }));
  const started = (await local.call("session_start", { purpose: "get the PDF" }, "t1")) as { sessionId: string };
  const dir = downloadsDir(node.home, started.sessionId);
  expect(browser.got.find((m) => m.method === "Browser.setDownloadBehavior")).toMatchObject({ params: { behavior: "allow", downloadPath: dir, eventsEnabled: true } });
  browser.emit("Browser.downloadWillBegin", { frameId: "F", guid: "g1", url: "https://example.org/dummy.pdf", suggestedFilename: "dummy.pdf" });
  writeFileSync(join(dir, "dummy.pdf"), "%PDF-1.7");
  browser.emit("Browser.downloadProgress", { guid: "g1", totalBytes: 8, receivedBytes: 8, state: "completed", filePath: join(dir, "dummy.pdf") });
  for (let i = 0; i < 100 && link.calls.at(-1)?.args.downloads === undefined; i++) await Bun.sleep(10);
  expect(link.calls.at(-1)).toMatchObject({ op: "browser_session", args: { state: "live", downloads: [{ name: "dummy.pdf", bytes: 8 }] } });
  // The end's reports leave it out; the hub keeps the list it had (hub-browser-downloads.test.ts).
  await local.call("session_end", {}, "t1");
  expect(existsSync(join(dir, "dummy.pdf"))).toBe(true);
});

test("a download list its host makes elsewhere (a hosted box's) has its folder ready before Chrome is told to save there", async () => {
  const browser = fakeBrowser();
  const session = new Session("B1", "t1", new Cdp(browser));
  const order: string[] = [];
  await session.downloadTo({
    dir: "/box/downloads/B1",
    list: () => [],
    began: () => {},
    progress: () => false,
    ready: async () => {
      await Bun.sleep(5);
      order.push(`ready, then ${String(browser.got.filter((m) => m.method === "Browser.setDownloadBehavior").length)} told`);
    },
  });
  expect(order).toEqual(["ready, then 0 told"]);
  expect(browser.got.find((m) => m.method === "Browser.setDownloadBehavior")).toMatchObject({ params: { downloadPath: "/box/downloads/B1" } });
});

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

test("the hub's session_end ends the screen of a task that ended, and a person's input lands on the page", async () => {
  const { start: startScreens } = await import("../src/node/screens/index.ts");
  const browser = fakeBrowser();
  const { node, link, local } = nodeWith(async () => ({ cdp: new Cdp(browser) }));
  startScreens(node);
  const started = (await local.call("session_start", { purpose: "look" }, "t3")) as { sessionId: string };
  link.deliver({ t: "browser_control", sessionId: started.sessionId, control: "human", by: "human:phone" });
  link.deliver({ t: "browser_input", sessionId: started.sessionId, input: { kind: "text", text: "hi" } });
  await Bun.sleep(20);
  expect(browser.got.at(-1)).toMatchObject({ method: "Input.insertText", params: { text: "hi" }, sessionId: "broker-s" });
  // Another screen's id ends nothing; its own does.
  link.deliver({ t: "session_end", threadId: "t3", sessionId: "B-other" });
  link.deliver({ t: "session_end", threadId: "t3", sessionId: started.sessionId });
  for (let i = 0; i < 100 && link.calls.at(-1)?.args.state !== "recorded"; i++) await Bun.sleep(10);
  expect(link.calls.at(-1)).toMatchObject({ args: { sessionId: started.sessionId, state: "recorded" } });
});

test("an agent's agent-browser command is a step of its session: in its action log and the heartbeat", async () => {
  const browser = fakeBrowser();
  const t = testNode();
  const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(browser) })));
  cleanups.push(async () => {
    await broker.shutdown();
    t.done();
  });
  await t.local.call("session_start", { purpose: "look" }, "t4");
  const item = (command: string, status: string) => ({
    id: "i1",
    status,
    title: command,
    startedAt: "2026-11-08T12:00:00.000Z",
    completedAt: "2026-11-08T12:00:01.500Z",
    updatedAt: "2026-11-08T12:00:01.500Z",
    kind: { type: "command", command, output: "clicked", exitCode: 0 },
  });
  const items = t.node.area("items");
  items.ended("t4", item("agent-browser click @e3", "completed") as never);
  items.ended("t4", item("ls -la", "completed") as never);
  items.ended("t4", item("agent-browser snapshot", "running") as never);
  const hb = { steps: [] as unknown[], busy: { threads: 0, screens: 0, uploads: 0, hosted: 0 } };
  await t.node.area("hb").fill(hb as never);
  expect(hb.steps).toEqual([
    {
      sessionId: expect.stringMatching(/^B[0-9a-f]{32}$/),
      step: expect.objectContaining({ seq: 1, tool: "agent-browser", args: { command: "agent-browser click @e3" }, ok: true, result: "clicked", durationMs: 1500 }),
    },
  ]);
  expect(hb.busy.screens).toBe(1);
});

const ffmpeg = playwrightDirs.map(findFfmpeg).find((f) => f !== undefined);

test.skipIf(!ffmpeg)("the screencast's frames become the session's video, through Playwright's ffmpeg", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const jpeg = await new Bun.Image(await new Bun.Image(png).resize(320, 200).png().bytes()).jpeg({ quality: 80 }).bytes();
  const out = join(home.dir, "video.webm");
  const video = new VideoSink(ffmpeg!, out, [320, 200]);
  for (let ms = 0; ms <= 400; ms += 40) video.frame(jpeg, ms);
  video.tick(2000);
  expect(await video.finish(2100)).toBeUndefined();
  expect((await Bun.file(out).arrayBuffer()).byteLength).toBeGreaterThan(100);
}, 30_000);

test("stopping the node ends its live sessions: reported, their browsers closed", async () => {
  const { stopAreas } = await import("../src/node/areas.ts");
  let closed = 0;
  const t = testNode();
  const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()), close: async () => void closed++ })));
  cleanups.push(t.done);
  await t.local.call("session_start", { purpose: "look" }, "t9");
  expect(broker.count()).toBe(1);
  await stopAreas(t.node);
  expect(broker.count()).toBe(0);
  expect(t.link.calls.at(-1)).toMatchObject({ op: "browser_session", args: { state: "recorded" } });
});

test("the node's hello lists what its screens answer: browsers on a node, and on the agents' Mac its own screen, hosted for agents elsewhere", async () => {
  const { host, start: startMac } = await import("../src/node/mac_tool/index.ts");
  const { Host } = await import("../src/node/mac_tool/host.ts");
  const listed = (agentsMac: boolean) => {
    const t = testNode("devbox", agentsMac ? { agentsMac: true } : {});
    const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
    // Its agents' folders in the test's home: the Mac's own are `~/work`, which starting it sweeps.
    host(t.node, new Host(join(t.node.home, "work"), { open: () => null }));
    startMac(t.node);
    cleanups.push(async () => {
      await broker.shutdown();
      t.done();
    });
    return t.node.area("caps").list();
  };
  expect(listed(false)).toEqual(["browser", "session_host", "session_seal", "session_end", "vault_fill"]);
  // As Rust's (node/link.rs `hello`, its Mac screen a session it hosts): without session_host and session_seal the hub
  // read the Mac as an older fleetd that hosts only its own agents' screens, and refused every agent's Mac screen.
  expect(listed(true)).toEqual(["browser", "session_host", "session_seal", "session_end", "vault_fill", "agents_mac", ...(process.platform === "darwin" ? ["mac_tool"] : [])]);
});

test("one recording has one upload at a time, however often housekeeping runs while it goes", async () => {
  const t = testNode();
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  let uploads = 0;
  t.link.answer = async (op, args) => {
    if (op === "browser_session" && args.state === "uploading") uploads += 1;
    if (op === "browser_recording_part") {
      await slow;
      return { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length };
    }
    return {};
  };
  const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  cleanups.push(async () => {
    await broker.shutdown();
    t.done();
  });
  const started = (await t.local.call("session_start", { purpose: "look" }, "t5")) as { sessionId: string };
  t.link.deliver({ t: "browser_control", sessionId: started.sessionId, control: "human", by: "human:phone" });
  await t.local.call("session_end", {}, "t5");
  // Its upload waits on the hub; housekeeping runs twice at once meanwhile.
  await Promise.all([broker.housekeep(), broker.housekeep()]);
  await broker.housekeep();
  release();
  for (let i = 0; i < 100 && t.link.calls.at(-1)?.args.state !== "recorded"; i++) await Bun.sleep(10);
  expect(uploads).toBe(1);
  expect(t.link.calls.at(-1)?.args.state).toBe("recorded");
});

test("a person's takeover and input keep a session from idling out", async () => {
  const t = testNode();
  const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  cleanups.push(async () => {
    await broker.shutdown();
    t.done();
  });
  const started = (await t.local.call("session_start", { purpose: "look" }, "t6")) as { sessionId: string };
  const session = broker.live("t6")!;
  const long = Date.now() - 31 * 60_000;
  session.touched = long;
  t.link.deliver({ t: "browser_control", sessionId: started.sessionId, control: "human", by: "human:phone" });
  expect(session.touched).toBeGreaterThan(long);
  session.touched = long;
  t.link.deliver({ t: "browser_input", sessionId: started.sessionId, input: { kind: "text", text: "hi" } });
  await Bun.sleep(20);
  expect(session.touched).toBeGreaterThan(long);
  // Handed back after a long takeover: still live until the idle limit passes from the handback.
  t.link.deliver({ t: "browser_control", sessionId: started.sessionId, control: "agent", by: "human:phone" });
  await broker.housekeep();
  expect(broker.live("t6")).toBeDefined();
  session.touched = long;
  await broker.housekeep();
  expect(broker.live("t6")).toBeUndefined();
});

test("any agent-browser command keeps a session from idling out, however it ran; one that idles out tells the agent why", async () => {
  const { broker, local } = nodeWith(async () => ({ cdp: new Cdp(fakeBrowser()) }));
  const started = (await local.call("session_start", { purpose: "look" }, "t7")) as { sessionId: string; cdp: string };
  const session = broker.live("t7")!;
  const long = Date.now() - 31 * 60_000;
  // A script's agent-browser (no shell command of the agent's names it): its commands reach the proxy all the same.
  const d = await driver(started.cdp);
  session.touched = long;
  await d.call(1, "Page.reload", {}, "driver-s");
  await broker.housekeep();
  expect(broker.live("t7")).toBe(session);

  // Nothing for the idle limit: it ends, and the driver's socket with it, so its next command connects again.
  session.touched = long;
  const closed = new Promise<void>((r) => d.ws.addEventListener("close", () => r()));
  await broker.housekeep();
  expect(broker.live("t7")).toBeUndefined();
  await closed;
  const why = `Your browser session ${started.sessionId} ended at `;
  const again = await driver(started.cdp);
  const told = (await again.call(1, "Target.setDiscoverTargets", { discover: true })) as { error: { message: string } };
  expect(told.error.message).toStartWith(why);
  expect(told.error.message).toEndWith(" UTC: no browser command for 30 minutes. Start a new one with session_start.");
  await expect(local.call("session_end", {}, "t7")).rejects.toThrow(why);
  await expect(broker.call("t7", { id: "1", cwd: "/", call: { op: "fill_credential", item: "x", field: "password", target: "#pw" } as never })).rejects.toThrow(why);

  // A new session: the agent drives it as before, and its own session_end leaves nothing to tell.
  const next = (await local.call("session_start", { purpose: "look again" }, "t7")) as { cdp: string };
  const d2 = await driver(next.cdp);
  expect(await d2.call(1, "Page.reload", {}, "driver-s")).toMatchObject({ result: { echo: "Page.reload" } });
  await local.call("session_end", {}, "t7");
  await expect(local.call("session_end", {}, "t7")).rejects.toThrow(/^No browser session is open\.$/);
});

test("a node that stops with browsers on its own pipe: the next node tells each agent why its session ended", async () => {
  const { stopAreas } = await import("../src/node/areas.ts");
  const t = testNode();
  cleanups.push(t.done);
  start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  const started = (await t.local.call("session_start", { purpose: "look" }, "t8")) as { sessionId: string; cdp: string };
  await stopAreas(t.node);
  // The node after the restart, on the same home: a process that never saw the session.
  const next = testNode("devbox", {}, t.node.home);
  const broker = start(next.node, new Broker(next.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  cleanups.push(() => broker.shutdown());
  const why = `Your browser session ${started.sessionId} ended at `;
  const d = await driver(started.cdp);
  const told = (await d.call(1, "Target.setDiscoverTargets", { discover: true })) as { error: { message: string } };
  expect(told.error.message).toStartWith(why);
  expect(told.error.message).toEndWith(" UTC: this machine's fleetd node stopped. Start a new one with session_start.");
  await expect(next.local.call("session_end", {}, "t8")).rejects.toThrow(why);
  // A new session clears it, for this node and the next.
  await next.local.call("session_start", { purpose: "look again" }, "t8");
  await next.local.call("session_end", {}, "t8");
  await expect(next.local.call("session_end", {}, "t8")).rejects.toThrow(/^No browser session is open\.$/);
  const third = testNode("devbox", {}, t.node.home);
  const after = start(third.node, new Broker(third.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  cleanups.push(() => after.shutdown());
  await expect(third.local.call("session_end", {}, "t8")).rejects.toThrow(/^No browser session is open\.$/);
});

test("while a restarted node takes a session over, the agent is told to try again in a moment, not to start another", async () => {
  const { broker, local } = nodeWith(async () => ({ cdp: new Cdp(fakeBrowser()) }));
  (broker as unknown as { takingOver: Set<string> }).takingOver.add("t10");
  const d = await driver(broker.proxy.url("t10"));
  expect(await d.call(1, "Target.setDiscoverTargets", { discover: true })).toMatchObject({ error: { message: TAKING_OVER } });
  await expect(local.call("session_start", { purpose: "look" }, "t10")).rejects.toThrow(TAKING_OVER);
  await expect(local.call("session_end", {}, "t10")).rejects.toThrow(TAKING_OVER);
});


test("an agent's claude launches with agent-browser at this node's proxy, under a policy that denies other browsers", async () => {
  const t = testNode();
  const broker = start(t.node, new Broker(t.node, async () => ({ cdp: new Cdp(fakeBrowser()) })));
  cleanups.push(async () => {
    await broker.shutdown();
    t.done();
  });
  const launch = t.node.area("launch");
  const env = Object.fromEntries(launch.env("t7", "/usr/bin"));
  expect(env).toEqual({
    PATH: `${join(t.node.home, "browser", "agent-browser", "bin")}:/usr/bin`,
    AGENT_BROWSER_CDP: broker.proxy.url("t7"),
    AGENT_BROWSER_SESSION: "fleetd-t7",
    AGENT_BROWSER_ACTION_POLICY: join(t.node.home, "sessions", "t7", "agent-browser-policy.json"),
  });
  await t.local.call("session_start", { purpose: "look" }, "t7");
  expect(JSON.parse(await Bun.file(env.AGENT_BROWSER_ACTION_POLICY!).text())).toEqual({ default: "allow", deny: ["connect"] });
});

test("after each of the agent's commands the page's DOM goes into the trace, once per change, scrubbed", async () => {
  let html = '<html><body><input value="hunter2-value"></body></html>';
  let deliver: (text: string) => void = () => {};
  const browser: Transport = {
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string };
      const result =
        m.method === "Target.getTargets"
          ? { targetInfos: [{ targetId: "P1", type: "page", url: "https://shop.test/" }] }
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

test("an agent's request_takeover reaches the hub after its session, and the session waits for the person", async () => {
  const { broker, link, local } = nodeWith(async () => ({ cdp: new Cdp(fakeBrowser()) }));
  await expect(broker.call("t9", { id: "1", cwd: "/", call: { op: "request_takeover", reason: "Solve the captcha" } as never })).rejects.toThrow("No browser session is open.");
  const started = (await local.call("session_start", { purpose: "sign up" }, "t9")) as { sessionId: string };
  const asked = await broker.call("t9", { id: "2", cwd: "/", call: { op: "request_takeover", reason: "Solve the captcha" } as never });
  expect(String(asked.message)).toStartWith("Asked: it shows under waiting on you.");
  expect(link.calls.map((c) => c.op)).toEqual(["browser_signins_get", "browser_session", "browser_takeover"]);
  expect(link.calls[2]!.args).toEqual({ sessionId: started.sessionId, reason: "Solve the captcha" });
  expect(broker.live("t9")!.idleFor(Date.now() + 3_600_000)).toBe(0);
  // Not a browser's: the desktop tool.
  await expect(broker.call("t9", { id: "3", cwd: "/", call: { op: "desktop", action: "screenshot" } as never })).rejects.toThrow("The desktop tool drives desktop sessions, not browsers.");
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

test("the minute's sweep leaves a session that is still ending alone: it goes once, as its end sends it", async () => {
  let release: () => void = () => {};
  const closing = new Promise<void>((r) => (release = r));
  const { broker, link, local, node } = nodeWith(async () => ({ cdp: new Cdp(fakeBrowser()), close: () => closing }));
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  link.answer = async (op, args) => {
    calls.push({ op, args });
    return op === "browser_recording_part" ? { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length } : {};
  };
  const started = (await local.call("session_start", { purpose: "look" }, "t8")) as { sessionId: string };
  const dir = join(recordingsDir(node.home), started.sessionId);
  // Its end waits on the browser's close; meanwhile the sweep runs, its clock past the time a new folder is spared.
  const ending = local.call("session_end", {}, "t8");
  for (let i = 0; i < 100 && broker.live("t8"); i++) await Bun.sleep(5);
  await broker.housekeep(Date.now() + 10 * 60_000);
  expect(readMeta(dir)?.endedAt).toBeUndefined();
  expect(calls.filter((c) => c.op === "browser_session" && c.args.state !== "live")).toEqual([]);
  release();
  await ending;
  for (let i = 0; i < 200 && existsSync(dir); i++) await Bun.sleep(10);
  const states = calls.filter((c) => c.op === "browser_session").map((c) => c.args.state);
  expect(states).toEqual(["live", "uploading", "recorded"]);
  expect(String(calls.find((c) => c.args.state === "recorded")?.args.note)).not.toContain("the node stopped");
});

test("a session's latest step leaves the heartbeat once its recording reached the hub and its folder went", async () => {
  const { broker, local, node } = nodeWith(async () => ({ cdp: new Cdp(fakeBrowser()) }));
  const started = (await local.call("session_start", { purpose: "look" }, "t9")) as { sessionId: string };
  broker.live("t9")!.stepAt("agent-browser", { command: "agent-browser open https://shop.test" }, true, undefined, 0);
  expect(broker.steps().map((s) => s.sessionId)).toEqual([started.sessionId]);
  await local.call("session_end", {}, "t9");
  const dir = join(recordingsDir(node.home), started.sessionId);
  for (let i = 0; i < 200 && existsSync(dir); i++) await Bun.sleep(10);
  expect(existsSync(dir)).toBe(false);
  expect(broker.steps()).toEqual([]);
});
