// Normal Chrome User-Agent and User-Agent Client Hints for browser sessions (src/node/browser/user_agent.ts):
// verifies the pure UA/client-hint builder and real Chrome sessions launched both directly (chrome.ts) and via
// boxChrome (box_chrome.ts, used on fleetd's computers and held Linux sessions), across pages, cross-origin
// navigations, same- and cross-origin iframes, popups, new tabs, dedicated/shared/service workers, and adopt/reconnect.
import { afterEach, expect, test } from "bun:test";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { type BrokerHost, BrowserBroker, type BrowserSnapshot } from "../src/node/browser/broker.ts";
import { findChrome, launch } from "../src/node/browser/chrome.ts";
import { EgressAuth, flags as egressFlags, newToken } from "../src/node/browser/egress.ts";
import { serveGate } from "../src/node/browser/gate.ts";
import { canHold, localBox } from "../src/node/browser/held.ts";
import { Broker, start } from "../src/node/browser/index.ts";
import type { Meta, Recording, RecordingStore } from "../src/node/browser/recording.ts";
import {
  buildUserAgent,
  hasUserAgentFlag,
  hostPlatformFrom,
  parseBoxProbe,
  parseChromeVersion,
  rewriteHintHeaders,
  userAgentFromVersion,
} from "../src/node/browser/user_agent.ts";
import { boxChrome } from "../src/node/place/box_chrome.ts";
import { playwrightDirs } from "./browser_rig.ts";
import { tempHome } from "./helpers.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const chromeDirs = [...playwrightDirs, join(homedir(), ".fleetd", "node", "browser", "ms-playwright")];
const chrome = process.env.FLEETD_TEST_CHROME || chromeDirs.map(findChrome).find((c) => c !== undefined);

const expectedHost = () => hostPlatformFrom(process.platform, process.arch);

test("parseChromeVersion, hostPlatformFrom, parseBoxProbe and hasUserAgentFlag", () => {
  expect(parseChromeVersion("Google Chrome for Testing 156.0.8078.4\n")).toBe("156.0.8078.4");
  expect(parseChromeVersion("Google Chrome 155.0.8059.84 ")).toBe("155.0.8059.84");
  expect(parseChromeVersion("HeadlessChrome/156.0.8078.4")).toBe("156.0.8078.4");
  expect(parseChromeVersion("StandIn/1")).toBeUndefined();

  expect(hostPlatformFrom("linux", "x64")).toEqual({ platform: "Linux", platformVersion: "", architecture: "x86", bitness: "64" });
  expect(hostPlatformFrom("Linux", "aarch64")).toEqual({ platform: "Linux", platformVersion: "", architecture: "arm", bitness: "64" });
  expect(hostPlatformFrom("darwin", "arm64", "15.3")).toEqual({ platform: "macOS", platformVersion: "15.3.0", architecture: "arm", bitness: "64" });
  expect(hostPlatformFrom("Darwin", "x86_64", "14.7.2")).toEqual({ platform: "macOS", platformVersion: "14.7.2", architecture: "x86", bitness: "64" });
  expect(hostPlatformFrom("win32", "x64")).toEqual({ platform: "Windows", platformVersion: "10.0.0", architecture: "x86", bitness: "64" });

  expect(parseBoxProbe("OS=Linux\nARCH=x86_64\nVER=Google Chrome for Testing 156.0.8078.4\nMAC=\n")).toEqual({
    version: "156.0.8078.4",
    host: { platform: "Linux", platformVersion: "", architecture: "x86", bitness: "64" },
  });
  expect(parseBoxProbe("")).toEqual({});

  expect(hasUserAgentFlag(["--mute-audio"])).toBe(false);
  expect(hasUserAgentFlag(["--user-agent=Custom/1"])).toBe(true);
  expect(hasUserAgentFlag(["--user-agent", "Custom/1"])).toBe(true);
});

test("buildUserAgent matches Chromium's reduced UA, GREASE brand and permutation order", () => {
  const linux156 = buildUserAgent("156.0.8078.4", hostPlatformFrom("linux", "x64"));
  expect(linux156.userAgent).toBe("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36");
  expect(linux156.userAgentMetadata.brands).toEqual([
    { brand: "Not:A-Brand", version: "8" },
    { brand: "Chromium", version: "156" },
    { brand: "Google Chrome", version: "156" },
  ]);
  expect(linux156.userAgentMetadata.fullVersionList).toEqual([
    { brand: "Not:A-Brand", version: "8.0.0.0" },
    { brand: "Chromium", version: "156.0.8078.4" },
    { brand: "Google Chrome", version: "156.0.8078.4" },
  ]);
  expect(linux156.userAgentMetadata).toMatchObject({
    fullVersion: "156.0.8078.4",
    platform: "Linux",
    platformVersion: "",
    architecture: "x86",
    bitness: "64",
    mobile: false,
    model: "",
    wow64: false,
  });

  const mac155 = buildUserAgent("155.0.8059.84", hostPlatformFrom("darwin", "arm64", "15.3.1"));
  expect(mac155.userAgent).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36");
  expect(mac155.userAgentMetadata.brands).toEqual([
    { brand: "Google Chrome", version: "155" },
    { brand: "Chromium", version: "155" },
    { brand: "Not(A:Brand", version: "24" },
  ]);
  expect(mac155.userAgentMetadata).toMatchObject({
    platform: "macOS",
    platformVersion: "15.3.1",
    architecture: "arm",
    bitness: "64",
  });
});

test("userAgentFromVersion skips non-Chrome stand-ins and extracts real Chrome versions", () => {
  expect(userAgentFromVersion({ product: "StandIn/1" })).toBeUndefined();
  expect(userAgentFromVersion({ echo: "Browser.getVersion" })).toBeUndefined();

  const fromHeadless = userAgentFromVersion({
    product: "HeadlessChrome/156.0.8078.4",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.8078.4 Safari/537.36",
  });
  expect(fromHeadless?.userAgent).not.toContain("Headless");
  expect(fromHeadless?.userAgent).toContain("Chrome/156.0.0.0");
  expect(fromHeadless?.userAgentMetadata.fullVersion).toBe("156.0.8078.4");
  expect(fromHeadless?.userAgentMetadata.platform).toBe("Linux");
});

test("rewriteHintHeaders rewrites only dirty present headers and leaves clean or absent ones untouched", () => {
  const override = buildUserAgent("156.0.8078.4", hostPlatformFrom("linux", "x64"));
  const clean = {
    Accept: "text/html",
    "User-Agent": override.userAgent,
    "sec-ch-ua": `"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"`,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": `"Linux"`,
  };
  expect(rewriteHintHeaders(clean, override)).toBeUndefined();

  const dirty = {
    Accept: "text/html",
    "User-Agent": override.userAgent,
    "sec-ch-ua": `"Not:A-Brand";v="8", "Chromium";v="156", "HeadlessChrome";v="156"`,
    "sec-ch-ua-full-version-list": `"Not:A-Brand";v="8.0.0.0", "Chromium", "HeadlessChrome"`,
    "sec-ch-ua-arch": `""`,
    "sec-ch-ua-bitness": `""`,
    "sec-ch-ua-full-version": `""`,
  };
  const rewritten = rewriteHintHeaders(dirty, override);
  expect(rewritten).toEqual([
    { name: "Accept", value: "text/html" },
    { name: "User-Agent", value: override.userAgent },
    { name: "sec-ch-ua", value: `"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"` },
    { name: "sec-ch-ua-full-version-list", value: `"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.4", "Google Chrome";v="156.0.8078.4"` },
    { name: "sec-ch-ua-arch", value: `"x86"` },
    { name: "sec-ch-ua-bitness", value: `"64"` },
    { name: "sec-ch-ua-full-version", value: `"156.0.8078.4"` },
  ]);
  // Never injects high-entropy headers that were not on the request.
  expect(rewritten!.some((h) => h.name.toLowerCase() === "sec-ch-ua-platform-version")).toBe(false);
});

const ACCEPT_CH =
  "Sec-CH-UA, Sec-CH-UA-Mobile, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Full-Version, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Model, Sec-CH-UA-WoW64";

function makeProbeServer(
  tag: string,
  recorded: Record<string, Record<string, string>>,
  reports: Record<string, { ua: string; brands: { brand: string; version: string }[] }> = {},
) {
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/report") {
        const body = (await req.json()) as { from: string; ua: string; brands: { brand: string; version: string }[] };
        reports[body.from] = { ua: body.ua, brands: body.brands };
        return new Response("ok");
      }
      recorded[`${tag}${url.pathname}`] = Object.fromEntries(req.headers.entries());
      const headers = {
        "content-type": url.pathname.endsWith(".js") ? "application/javascript" : "text/html",
        "accept-ch": ACCEPT_CH,
      };
      if (url.pathname === "/worker.js") {
        return new Response(
          `fetch("/from-worker").then(() => navigator.userAgentData.getHighEntropyValues(["architecture","bitness","brands","fullVersionList","mobile","platform","uaFullVersion"]).then((hi) => postMessage({ ua: navigator.userAgent, brands: navigator.userAgentData.brands, hi })));`,
          { headers },
        );
      }
      if (url.pathname === "/shared.js") {
        return new Response(
          `onconnect = async (e) => { const p = e.ports[0]; await fetch("/from-shared"); const hi = await navigator.userAgentData.getHighEntropyValues(["architecture","bitness","brands","fullVersionList","mobile","platform","uaFullVersion"]); p.postMessage({ ua: navigator.userAgent, brands: navigator.userAgentData.brands, hi }); };`,
          { headers },
        );
      }
      if (url.pathname === "/sw.js") {
        return new Response(
          `self.addEventListener("install", () => self.skipWaiting());
           self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
           self.addEventListener("message", async (e) => {
             await fetch("/from-sw");
             const hi = await navigator.userAgentData.getHighEntropyValues(["architecture","bitness","brands","fullVersionList","mobile","platform","uaFullVersion"]);
             e.source.postMessage({ ua: navigator.userAgent, brands: navigator.userAgentData.brands, hi });
           });`,
          { headers },
        );
      }
      if (url.pathname === "/iframe") {
        return new Response(
          `<!doctype html><script>window.parent.postMessage({ from: "${tag}-iframe", ua: navigator.userAgent, brands: navigator.userAgentData?.brands }, "*");</script>`,
          { headers },
        );
      }
      if (url.pathname === "/popup") {
        return new Response(
          `<!doctype html><script>window.opener.postMessage({ from: "popup", ua: navigator.userAgent, brands: navigator.userAgentData?.brands }, "*");</script>`,
          { headers },
        );
      }
      if (url.pathname === "/blank" || url.pathname === "/noopener") {
        return new Response(
          `<!doctype html><script>fetch("/report", { method: "POST", body: JSON.stringify({ from: "${tag}${url.pathname}", ua: navigator.userAgent, brands: navigator.userAgentData?.brands }) });</script>`,
          { headers },
        );
      }
      return new Response(`<!doctype html><html><head><title>${tag}${url.pathname}</title></head><body><a id="blank-link" target="_blank" href="/blank">blank</a></body></html>`, { headers });
    },
  });
  cleanups.push(() => void srv.stop(true));
  return srv;
}

async function connectDriver(url: string) {
  const ws = new WebSocket(url);
  const answers = new Map<number, (m: Record<string, unknown>) => void>();
  const events: Record<string, unknown>[] = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as Record<string, unknown>;
    if (typeof m.id === "number") answers.get(m.id)?.(m);
    else events.push(m);
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("proxy connection failed"));
  });
  cleanups.push(() => ws.close());
  let next = 1;
  const call = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => reject(new Error(`no answer to ${method} (${JSON.stringify(params).slice(0, 120)})`)), 10_000);
      answers.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return { ws, events, call };
}

function assertCleanUaAndHints(
  label: string,
  headers: Record<string, string> | undefined,
  expectedUa: string,
  expectedMajor: string,
  expectedFull: string,
  expectedPlatform: string,
  highEntropy = false,
) {
  expect(headers, `${label}: request was not received`).toBeDefined();
  const h = headers!;
  expect(h["user-agent"], `${label}: User-Agent`).toBe(expectedUa);
  expect(h["user-agent"], `${label}: no Headless in User-Agent`).not.toMatch(/headless/i);
  if (h["sec-ch-ua"] !== undefined) {
    expect(h["sec-ch-ua"], `${label}: no Headless in Sec-CH-UA`).not.toMatch(/headless/i);
    expect(h["sec-ch-ua"], `${label}: Google Chrome brand`).toContain(`"Google Chrome";v="${expectedMajor}"`);
    expect(h["sec-ch-ua"], `${label}: Chromium brand`).toContain(`"Chromium";v="${expectedMajor}"`);
    expect(h["sec-ch-ua-platform"], `${label}: Sec-CH-UA-Platform`).toBe(`"${expectedPlatform}"`);
    expect(h["sec-ch-ua-mobile"], `${label}: Sec-CH-UA-Mobile`).toBe("?0");
  }
  if (highEntropy) {
    expect(h["sec-ch-ua-full-version-list"], `${label}: no Headless in full-version-list`).not.toMatch(/headless/i);
    expect(h["sec-ch-ua-full-version-list"], `${label}: Google Chrome full version`).toContain(`"Google Chrome";v="${expectedFull}"`);
    expect(h["sec-ch-ua-full-version"], `${label}: Sec-CH-UA-Full-Version`).toBe(`"${expectedFull}"`);
    expect(h["sec-ch-ua-arch"], `${label}: Sec-CH-UA-Arch`).toBe(`"${expectedHost().architecture}"`);
    expect(h["sec-ch-ua-bitness"], `${label}: Sec-CH-UA-Bitness`).toBe(`"${expectedHost().bitness}"`);
  }
}

test.skipIf(!chrome)(
  "a browser session presents normal Chrome UA and client hints across pages, iframes, popups, tabs and workers",
  async () => {
    const home = tempHome();
    cleanups.push(home.done);
    const t = testNode();
    t.link.answer = async (op, args) =>
      op === "browser_recording_part" ? { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length } : {};
    const broker = start(t.node, new Broker(t.node, () => launch(chrome!, join(home.dir, "profiles"), false)));
    cleanups.push(async () => {
      await broker.shutdown();
      t.done();
    });

    const recorded: Record<string, Record<string, string>> = {};
    const reports: Record<string, { ua: string; brands: { brand: string; version: string }[] }> = {};
    const s1 = makeProbeServer("s1", recorded, reports);
    const s2 = makeProbeServer("s2", recorded, reports);

    const started = (await t.local.call("session_start", { purpose: "check UA" }, "t-ua")) as { sessionId: string; cdp: string };
    const d = await connectDriver(started.cdp);

    const ver = (await d.call("Browser.getVersion")) as { result: { product: string; userAgent: string } };
    const fullVersion = parseChromeVersion(ver.result.product)!;
    expect(fullVersion).toBeDefined();
    const major = fullVersion.split(".")[0]!;
    const host = expectedHost();
    const want = buildUserAgent(fullVersion, host);
    expect(ver.result.userAgent).toBe(want.userAgent);

    const targets = (await d.call("Target.getTargets")) as { result: { targetInfos: { targetId: string; type: string }[] } };
    const page = targets.result.targetInfos.find((ti) => ti.type === "page")!;
    const attached = (await d.call("Target.attachToTarget", { targetId: page.targetId, flatten: true })) as { result: { sessionId: string } };
    const ps = attached.result.sessionId;

    const navigateAndWait = async (sessionId: string, url: string, wantTitle: string) => {
      await d.call("Page.navigate", { url }, sessionId);
      for (const end = Date.now() + 10_000; Date.now() < end; ) {
        const res = (await d.call("Runtime.evaluate", { expression: "document.title", returnByValue: true }, sessionId)) as {
          result?: { result?: { value?: string } };
        };
        if (res.result?.result?.value === wantTitle) return;
        await Bun.sleep(25);
      }
      throw new Error(`page did not reach ${wantTitle}`);
    };

    // First navigation receives Accept-CH; second sends full high-entropy client hints too.
    await navigateAndWait(ps, `http://127.0.0.1:${s1.port}/p1`, "s1/p1");
    await navigateAndWait(ps, `http://127.0.0.1:${s1.port}/p2`, "s1/p2");

    const probed = (await d.call(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const hi = await navigator.userAgentData.getHighEntropyValues(["architecture","bitness","brands","fullVersionList","mobile","model","platform","platformVersion","uaFullVersion","wow64"]);
          const worker = await new Promise((res) => { const w = new Worker("/worker.js"); w.onmessage = (e) => res(e.data); });
          const shared = await new Promise((res) => { const w = new SharedWorker("/shared.js"); w.port.onmessage = (e) => res(e.data); w.port.start(); });
          const reg = await navigator.serviceWorker.register("/sw.js");
          await navigator.serviceWorker.ready;
          const sw = await new Promise((res) => {
            navigator.serviceWorker.addEventListener("message", (e) => res(e.data), { once: true });
            (reg.active || navigator.serviceWorker.controller).postMessage("hi");
          });
          const msgs = {};
          const iframesDone = new Promise((resolve) => {
            window.addEventListener("message", (e) => {
              msgs[e.data.from] = e.data;
              if (msgs["s1-iframe"] && msgs["s2-iframe"]) resolve();
            });
          });
          const f1 = document.createElement("iframe"); f1.src = "/iframe"; document.body.appendChild(f1);
          const f2 = document.createElement("iframe"); f2.src = "http://localhost:${s2.port}/iframe"; document.body.appendChild(f2);
          await iframesDone;
          const popupDone = new Promise((resolve) => {
            window.addEventListener("message", (e) => {
              if (e.data.from === "popup") {
                msgs.popup = e.data;
                resolve();
              }
            });
          });
          window.open("http://127.0.0.1:${s1.port}/popup");
          await popupDone;
          return { ua: navigator.userAgent, brands: navigator.userAgentData.brands, platform: navigator.userAgentData.platform, mobile: navigator.userAgentData.mobile, hi, worker, shared, sw, msgs };
        })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      ps,
    )) as {
      result: {
        result: {
          value: {
            ua: string;
            brands: { brand: string; version: string }[];
            platform: string;
            mobile: boolean;
            hi: Record<string, unknown>;
            worker: { ua: string; brands: { brand: string; version: string }[]; hi: Record<string, unknown> };
            shared: { ua: string; brands: { brand: string; version: string }[]; hi: Record<string, unknown> };
            sw: { ua: string; brands: { brand: string; version: string }[]; hi: Record<string, unknown> };
            msgs: Record<string, { ua: string; brands: { brand: string; version: string }[] }>;
          };
        };
      };
    };

    const val = probed.result.result.value;
    expect(val.ua).toBe(want.userAgent);
    expect(val.brands).toEqual(want.userAgentMetadata.brands);
    expect(val.platform).toBe(host.platform);
    expect(val.mobile).toBe(false);
    expect(val.hi).toMatchObject({
      architecture: host.architecture,
      bitness: host.bitness,
      brands: want.userAgentMetadata.brands,
      fullVersionList: want.userAgentMetadata.fullVersionList,
      mobile: false,
      platform: host.platform,
      uaFullVersion: fullVersion,
    });

    // Workers (dedicated, shared, service) all match with no Headless.
    for (const [name, w] of [
      ["dedicated worker", val.worker],
      ["shared worker", val.shared],
      ["service worker", val.sw],
    ] as const) {
      expect(w.ua, name).toBe(want.userAgent);
      expect(w.brands, name).toEqual(want.userAgentMetadata.brands);
      expect(w.hi.fullVersionList, name).toEqual(want.userAgentMetadata.fullVersionList);
    }

    // Same-origin iframe, cross-origin OOPIF, and popup JS all match.
    for (const key of ["s1-iframe", "s2-iframe", "popup"]) {
      expect(val.msgs[key]!.ua, key).toBe(want.userAgent);
      expect(val.msgs[key]!.brands, key).toEqual(want.userAgentMetadata.brands);
    }

    // New tab via Target.createTarget(about:blank) + Page.navigate gets the override before its first navigation fires.
    const tab = (await d.call("Target.createTarget", { url: "about:blank" })) as { result: { targetId: string } };
    const tabAtt = (await d.call("Target.attachToTarget", { targetId: tab.result.targetId, flatten: true })) as { result: { sessionId: string } };
    await navigateAndWait(tabAtt.result.sessionId, `http://127.0.0.1:${s1.port}/newtab`, "s1/newtab");
    const tabUa = (await d.call("Runtime.evaluate", { expression: "({ ua: navigator.userAgent, brands: navigator.userAgentData.brands })", returnByValue: true }, tabAtt.result.sessionId)) as {
      result: { result: { value: { ua: string; brands: { brand: string; version: string }[] } } };
    };
    expect(tabUa.result.result.value.ua).toBe(want.userAgent);
    expect(tabUa.result.result.value.brands).toEqual(want.userAgentMetadata.brands);

    // Direct Target.createTarget(url) (agent-browser tab new / click --new-tab), <a target="_blank">, and
    // window.open(..., "noopener") all send clean UA and Sec-CH-UA* client hints on their very first request.
    const directTab = (await d.call("Target.createTarget", { url: `http://127.0.0.1:${s1.port}/directtab` })) as { result: { targetId: string } };
    const directAtt = (await d.call("Target.attachToTarget", { targetId: directTab.result.targetId, flatten: true })) as { result: { sessionId: string } };
    for (const end = Date.now() + 10_000; Date.now() < end; ) {
      if (recorded["s1/directtab"]) {
        const ready = (await d.call("Runtime.evaluate", { expression: "document.title", returnByValue: true }, directAtt.result.sessionId).catch(() => ({}))) as {
          result?: { result?: { value?: string } };
        };
        if (ready.result?.result?.value === "s1/directtab") break;
      }
      await Bun.sleep(25);
    }
    const directUa = (await d.call("Runtime.evaluate", { expression: "({ ua: navigator.userAgent, brands: navigator.userAgentData.brands })", returnByValue: true }, directAtt.result.sessionId)) as {
      result: { result: { value: { ua: string; brands: { brand: string; version: string }[] } } };
    };
    expect(directUa.result.result.value.ua).toBe(want.userAgent);
    expect(directUa.result.result.value.brands).toEqual(want.userAgentMetadata.brands);

    await d.call(
      "Runtime.evaluate",
      {
        expression: `document.getElementById("blank-link").click(); window.open("http://127.0.0.1:${s1.port}/noopener", "_blank", "noopener");`,
        returnByValue: true,
      },
      ps,
    );
    for (
      const end = Date.now() + 10_000;
      Date.now() < end && (!recorded["s1/blank"] || !recorded["s1/noopener"] || !reports["s1/blank"] || !reports["s1/noopener"]);
    ) {
      await Bun.sleep(25);
    }
    for (const key of ["s1/blank", "s1/noopener"]) {
      expect(reports[key]?.ua, `${key} inline JS UA`).toBe(want.userAgent);
      expect(reports[key]?.brands, `${key} inline JS brands`).toEqual(want.userAgentMetadata.brands);
    }

    // Cross-origin navigation (renderer swap) keeps the override intact.
    await navigateAndWait(ps, `http://localhost:${s2.port}/after-swap`, "s2/after-swap");
    const afterSwap = (await d.call("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true }, ps)) as {
      result: { result: { value: string } };
    };
    expect(afterSwap.result.result.value).toBe(want.userAgent);

    // Every single HTTP request recorded by both servers agrees and has zero "Headless".
    assertCleanUaAndHints("s1/p1", recorded["s1/p1"], want.userAgent, major, fullVersion, host.platform);
    assertCleanUaAndHints("s1/p2", recorded["s1/p2"], want.userAgent, major, fullVersion, host.platform, true);
    assertCleanUaAndHints("s1/iframe", recorded["s1/iframe"], want.userAgent, major, fullVersion, host.platform, true);
    assertCleanUaAndHints("s2/iframe", recorded["s2/iframe"], want.userAgent, major, fullVersion, host.platform);
    assertCleanUaAndHints("s1/popup", recorded["s1/popup"], want.userAgent, major, fullVersion, host.platform, true);
    assertCleanUaAndHints("s1/newtab", recorded["s1/newtab"], want.userAgent, major, fullVersion, host.platform, true);
    assertCleanUaAndHints("s1/directtab", recorded["s1/directtab"], want.userAgent, major, fullVersion, host.platform, true);
    assertCleanUaAndHints("s1/blank", recorded["s1/blank"], want.userAgent, major, fullVersion, host.platform, true);
    assertCleanUaAndHints("s1/noopener", recorded["s1/noopener"], want.userAgent, major, fullVersion, host.platform, true);
    assertCleanUaAndHints("s2/after-swap", recorded["s2/after-swap"], want.userAgent, major, fullVersion, host.platform);
    assertCleanUaAndHints("s1/worker.js", recorded["s1/worker.js"], want.userAgent, major, fullVersion, host.platform);
    assertCleanUaAndHints("s1/from-worker", recorded["s1/from-worker"], want.userAgent, major, fullVersion, host.platform);
    assertCleanUaAndHints("s1/shared.js", recorded["s1/shared.js"], want.userAgent, major, fullVersion, host.platform);
    assertCleanUaAndHints("s1/from-shared", recorded["s1/from-shared"], want.userAgent, major, fullVersion, host.platform);
    assertCleanUaAndHints("s1/sw.js", recorded["s1/sw.js"], want.userAgent, major, fullVersion, host.platform);
    assertCleanUaAndHints("s1/from-sw", recorded["s1/from-sw"], want.userAgent, major, fullVersion, host.platform);

    // None of the broker's own UA auto-attach events leaked to the driver.
    const driverSessions = new Set([ps, tabAtt.result.sessionId, directAtt.result.sessionId]);
    const leaked = d.events.filter((e) => e.method === "Target.attachedToTarget" && !driverSessions.has(String((e.params as { sessionId?: string })?.sessionId ?? "")));
    expect(leaked).toEqual([]);

    await t.local.call("session_end", {}, "t-ua");
  },
  45_000,
);

const memoryStore = (): RecordingStore => ({
  open: async (meta: Meta): Promise<Recording> => ({
    key: meta.sessionId,
    append: () => {},
    filled: () => {},
    end: async () => ({ files: [] }),
  }),
});

test.skipIf(!chrome || !canHold())(
  "a boxed/held Chrome (boxChrome) keeps normal Chrome UA and client hints across snapshot and adopt",
  async () => {
    const home = tempHome();
    cleanups.push(home.done);
    const recorded: Record<string, Record<string, string>> = {};
    const srv = makeProbeServer("box", recorded);
    const key = "ab".repeat(32);
    const makeBroker = () => {
      const host: BrokerHost = {
        call: async () => ({}),
        send: () => {},
        secrets: () => [],
        boxKey: () => ({ open: () => null }),
        recordings: memoryStore(),
        policy: async () => {},
        proxyKey: key,
        boxed: (thread) => (thread === "t-box" ? { box: localBox } : undefined),
      };
      const b = new BrowserBroker(host);
      b.inBox = (box, profile, extra = []) => boxChrome(box, extra, { dir: join(home.dir, "box-chrome"), chrome: chrome!, ...(profile ? { profile } : {}) });
      return b;
    };

    const first = makeBroker();
    cleanups.push(() => first.shutdown());
    const started = (await first.call("t-box", { id: "1", cwd: "/", call: { op: "session_start", purpose: "box UA" } as never })) as unknown as { cdp: string };
    const d1 = await connectDriver(started.cdp);
    const ver = (await d1.call("Browser.getVersion")) as { result: { product: string } };
    const fullVersion = parseChromeVersion(ver.result.product)!;
    const major = fullVersion.split(".")[0]!;
    const host = expectedHost();
    const want = buildUserAgent(fullVersion, host);

    const targets = (await d1.call("Target.getTargets")) as { result: { targetInfos: { targetId: string; type: string }[] } };
    const page = targets.result.targetInfos.find((ti) => ti.type === "page")!;
    const att1 = (await d1.call("Target.attachToTarget", { targetId: page.targetId, flatten: true })) as { result: { sessionId: string } };
    await d1.call("Page.navigate", { url: `http://127.0.0.1:${srv.port}/before` }, att1.result.sessionId);
    for (const end = Date.now() + 10_000; Date.now() < end && !recorded["box/before"]; ) await Bun.sleep(25);
    assertCleanUaAndHints("box/before", recorded["box/before"], want.userAgent, major, fullVersion, host.platform);

    // Snapshot and adopt into a fresh BrowserBroker (replaces the earlier holder's UA auto-attach session).
    const snap = JSON.parse(JSON.stringify(first.snapshot("t-box"))) as BrowserSnapshot;
    expect(snap.session.uaSession).toBeTruthy();
    expect(snap.session.platform).toEqual(host);
    d1.ws.close();
    first.letGo();

    const second = makeBroker();
    cleanups.push(() => second.shutdown());
    expect(await second.adopt("t-box", snap)).toMatchObject({ adopted: true });

    const d2 = await connectDriver(second.proxy.url("t-box"));
    const att2 = (await d2.call("Target.attachToTarget", { targetId: page.targetId, flatten: true })) as { result: { sessionId: string } };
    await d2.call("Page.navigate", { url: `http://127.0.0.1:${srv.port}/after` }, att2.result.sessionId);
    for (const end = Date.now() + 10_000; Date.now() < end && !recorded["box/after"]; ) await Bun.sleep(25);
    assertCleanUaAndHints("box/after", recorded["box/after"], want.userAgent, major, fullVersion, host.platform, true);

    // A new tab opened after adopt also receives the normal Chrome UA and client hints before its first request.
    const tab = (await d2.call("Target.createTarget", { url: "about:blank" })) as { result: { targetId: string } };
    const tabAtt = (await d2.call("Target.attachToTarget", { targetId: tab.result.targetId, flatten: true })) as { result: { sessionId: string } };
    await d2.call("Page.navigate", { url: `http://127.0.0.1:${srv.port}/after-tab` }, tabAtt.result.sessionId);
    for (const end = Date.now() + 10_000; Date.now() < end && !recorded["box/after-tab"]; ) await Bun.sleep(25);
    assertCleanUaAndHints("box/after-tab", recorded["box/after-tab"], want.userAgent, major, fullVersion, host.platform, true);

    // Direct Target.createTarget(url) after adopt also gets clean UA and client hints on its first request.
    await d2.call("Target.createTarget", { url: `http://127.0.0.1:${srv.port}/after-direct` });
    for (const end = Date.now() + 10_000; Date.now() < end && !recorded["box/after-direct"]; ) await Bun.sleep(25);
    assertCleanUaAndHints("box/after-direct", recorded["box/after-direct"], want.userAgent, major, fullVersion, host.platform, true);

    await second.call("t-box", { id: "2", cwd: "/", call: { op: "session_end" } as never });
  },
  45_000,
);

test.skipIf(!chrome)(
  "UA client-hint Fetch rewriting coexists with EgressAuth proxy authentication on routed sessions",
  async () => {
    const home = tempHome();
    cleanups.push(home.done);
    const recorded: Record<string, Record<string, string>> = {};
    const origin = makeProbeServer("routed", recorded);

    const token = newToken();
    const gate = createServer((sock) => {
      void serveGate(sock, {
        token,
        route: async () => ({
          kind: "via",
          open: (_host, port) =>
            new Promise((resolve, reject) => {
              const s = connect(port, "127.0.0.1");
              s.once("connect", () => resolve(s)).once("error", reject);
            }),
        }),
      });
    });
    await new Promise<void>((r) => gate.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => void gate.close());
    const gatePort = (gate.address() as { port: number }).port;

    let egress: EgressAuth | undefined;
    const t = testNode();
    t.link.answer = async (op, args) =>
      op === "browser_recording_part" ? { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length } : {};
    const broker = start(
      t.node,
      new Broker(t.node, async () => {
        const b = await launch(chrome!, join(home.dir, "profiles"), false, undefined, egressFlags(gatePort));
        egress = await EgressAuth.start(b.cdp, token, gatePort);
        return b;
      }),
    );
    cleanups.push(async () => {
      egress?.end();
      await broker.shutdown();
      t.done();
    });

    const started = (await t.local.call("session_start", { purpose: "routed UA" }, "t-routed")) as { cdp: string };
    const d = await connectDriver(started.cdp);
    const ver = (await d.call("Browser.getVersion")) as { result: { product: string } };
    const fullVersion = parseChromeVersion(ver.result.product)!;
    const major = fullVersion.split(".")[0]!;
    const host = expectedHost();
    const want = buildUserAgent(fullVersion, host);

    // Non-loopback hostname goes through the proxy gate (requiring 407 Proxy-Authorization via EgressAuth).
    const targets = (await d.call("Target.getTargets")) as { result: { targetInfos: { targetId: string; type: string }[] } };
    const page = targets.result.targetInfos.find((ti) => ti.type === "page")!;
    const att = (await d.call("Target.attachToTarget", { targetId: page.targetId, flatten: true })) as { result: { sessionId: string } };
    await d.call("Page.navigate", { url: `http://site.test:${origin.port}/via-gate` }, att.result.sessionId);
    for (const end = Date.now() + 10_000; Date.now() < end && !recorded["routed/via-gate"]; ) await Bun.sleep(25);
    assertCleanUaAndHints("routed/via-gate", recorded["routed/via-gate"], want.userAgent, major, fullVersion, host.platform);

    await d.call("Target.createTarget", { url: `http://site.test:${origin.port}/via-gate-direct` });
    for (const end = Date.now() + 10_000; Date.now() < end && !recorded["routed/via-gate-direct"]; ) await Bun.sleep(25);
    assertCleanUaAndHints("routed/via-gate-direct", recorded["routed/via-gate-direct"], want.userAgent, major, fullVersion, host.platform);

    await t.local.call("session_end", {}, "t-routed");
  },
  45_000,
);
