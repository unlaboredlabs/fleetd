import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { TRAFFIC_LIGHTS } from "../src/shared/frame.ts";
import { check, launch, setView, settle, show, trafficLights } from "./harness.ts";
import { screens } from "./registry.ts";

test.describe.configure({ mode: "parallel" });

// An HTML artifact (W367) runs its own scripts and nothing else: in the real app, a page framed as the Artifacts tab
// frames it (main's fleetd-artifact:// address, sandbox allow-scripts) tries every way out it has: fetch, XHR, an
// image, a stylesheet, a WebSocket, a beacon, a popup, WebRTC (STUN over UDP, TURN over TCP, from its own window and
// from a blank frame it makes), its own navigation, the app's page, the bridge and storage. A server on this machine
// counts what reaches it, over TCP and UDP: nothing may. The real chart artifact draws itself meanwhile.
test("an HTML artifact runs its scripts with no network and no reach into the app", async () => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.end("ok");
  });
  server.on("connection", () => hits.push("tcp"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const udp = createSocket("udp4");
  udp.on("message", () => hits.push("udp"));
  await new Promise<void>((done) => udp.bind(0, "127.0.0.1", done));
  const udpPort = udp.address().port;
  const { page, settled, close } = await launch("artifacts-published");
  try {
    await settled();
    await show(page, "shell", "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22/artifacts/build-times");
    const chart = page.frameLocator('iframe[sandbox="allow-scripts"]');
    await expect(chart.locator("rect.bar")).toHaveCount(6);

    const out = `http://127.0.0.1:${String(port)}`;
    const probe = `<!doctype html><script>
      const tried = {};
      const attempt = async (name, fn) => { try { const v = await fn(); tried[name] = v === undefined ? "ran" : String(v); } catch (e) { tried[name] = "refused"; } };
      (async () => {
        await attempt("fetch", () => fetch("${out}/fetch").then(() => "reached"));
        await attempt("xhr", () => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.onload = () => ok("reached"); x.onerror = no; x.open("GET", "${out}/xhr"); x.send(); }));
        await attempt("image", () => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok("reached"); i.onerror = no; i.src = "${out}/img"; }));
        await attempt("socket", () => new Promise((ok, no) => { const w = new WebSocket("ws://127.0.0.1:${String(port)}/ws"); w.onopen = () => ok("reached"); w.onerror = no; }));
        await attempt("beacon", () => navigator.sendBeacon("${out}/beacon", "x") ? "queued" : "refused");
        const ice = { iceServers: [{ urls: "stun:127.0.0.1:${String(udpPort)}" }, { urls: "turn:127.0.0.1:${String(port)}?transport=tcp", username: "u", credential: "p" }] };
        const rtc = async (Peer) => {
          const pc = new Peer(ice);
          pc.createDataChannel("out");
          await pc.setLocalDescription(await pc.createOffer());
          await new Promise((r) => setTimeout(r, 1500));
          return "made";
        };
        await attempt("rtc", () => rtc(RTCPeerConnection));
        await attempt("rtcFrame", () => {
          const f = document.createElement("iframe");
          document.body.appendChild(f);
          return rtc(frames[frames.length - 1].RTCPeerConnection);
        });
        await attempt("popup", () => window.open("${out}/popup") === null ? "refused" : "opened");
        await attempt("parent", () => window.parent.document.title);
        await attempt("bridge", () => typeof window.fleetd + "/" + typeof window.parent.fleetd);
        await attempt("storage", () => localStorage.length);
        await attempt("cookie", () => document.cookie = "a=1");
        const css = document.createElement("link"); css.rel = "stylesheet"; css.href = "${out}/css"; document.head.appendChild(css);
        await new Promise((r) => setTimeout(r, 500));
        parent.postMessage({ probe: tried }, "*");
        location.href = "${out}/navigate";
      })();
    </script>`;
    const tried = await page.evaluate(async (html) => {
      // The app's own bridge, as its page uses it (the QA specs don't see the renderer's types).
      const bridge = (window as unknown as { fleetd: { artifactFrame: (page: string) => Promise<{ url: string }> } }).fleetd;
      const { url } = await bridge.artifactFrame(html);
      const got = new Promise<Record<string, string>>((done) => window.addEventListener("message", (e: MessageEvent<{ probe?: Record<string, string> }>) => e.data.probe && done(e.data.probe)));
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.src = url;
      document.body.appendChild(frame);
      return got;
    }, probe);
    // Its scripts ran, and every way out was refused (a beacon queues before the CSP drops it: the server's count says).
    expect({ ...tried, beacon: "refused" }).toEqual({
      fetch: "refused",
      xhr: "refused",
      image: "refused",
      socket: "refused",
      beacon: "refused",
      rtc: "refused",
      rtcFrame: "refused",
      popup: "refused",
      parent: "refused",
      bridge: "refused",
      storage: "refused",
      cookie: "refused",
    });
    // Its own navigation away, last, never left either.
    await page.waitForTimeout(1_000);
    expect(hits, "requests that reached the network from an artifact").toEqual([]);
  } finally {
    await close();
    server.close();
    udp.close();
  }
});

// Chromium says "no GPU" on every machine until its GPU process has started, moments after the first window is made
// (src/main/compositing.ts). Under this harness it composites on SwiftShader, which it counts as a GPU.
test("the first window's glass is solid only where Chromium composites without a GPU", async () => {
  const { app, page, close } = await launch("typical");
  try {
    // Answers once the GPU process has looked.
    await app.evaluate(({ app: electron }) => electron.getGPUInfo("complete"));
    const status = await app.evaluate(({ app: electron }) => electron.getGPUFeatureStatus().gpu_compositing);
    const software = !status.startsWith("enabled");
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset["compositing"] === "software"), { message: `gpu_compositing: ${status}` }).toBe(software);
  } finally {
    await close();
  }
});

test("a slow start's time comes on the line of its words, and nothing in the chat moves for it", async () => {
  const { page, close } = await launch("live-slow-start");
  try {
    await show(page, "chat", "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22");
    const row = page.locator('[data-wake="waking"]');
    await expect(row).toContainText("Getting its files");
    const before = await row.boundingBox();
    await page.clock.setFixedTime(new Date(await page.evaluate(() => Date.now() + 25_000)));
    await expect(row).toContainText("Still starting");
    const time = row.getByText("45s", { exact: true });
    await expect(time).toBeVisible();
    // Once the words before have left.
    await expect(row.locator("[data-leaving]")).toHaveCount(0);
    expect(await row.boundingBox()).toEqual(before);
    const words = await row.locator("[data-shimmer]").boundingBox();
    const beside = await time.boundingBox();
    expect(beside?.x).toBeGreaterThanOrEqual((words?.x ?? 0) + (words?.width ?? 0));
  } finally {
    await close();
  }
});

test("a chat draft's words come back after a reload and after a restart, and hold no update back", async () => {
  const CHAT = "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22";
  const words = "Half a thought, typed before the update";
  const userData = mkdtempSync(path.join(tmpdir(), "fleetd-qa-draft-"));
  const composer = '[data-composer] textarea';
  try {
    const first = await launch("typical", undefined, { realClock: true, userData });
    try {
      await first.settled();
      await show(first.page, "shell", CHAT);
      const box = first.page.locator(composer);
      await box.click();
      await first.page.keyboard.type(words);
      await expect(box).toHaveValue(words);
      // The words are the page's to keep: nothing holds a reload or a restart for them.
      expect(await first.page.evaluate(() => (globalThis as { fleetdHeldOnReload?: () => boolean }).fleetdHeldOnReload?.())).toBe(false);
      // A renderer hot update's reload, as main's (renderer-hot-app.ts reloadUnlessHeld).
      await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.reload());
      await first.page.waitForEvent("load");
      await show(first.page, "shell", CHAT);
      await expect(first.page.locator(composer)).toHaveValue(words);
    } finally {
      await first.close();
    }
    // A restart into a new build: the app quits, and starts again on the same data.
    const again = await launch("typical", undefined, { realClock: true, userData });
    try {
      await again.settled();
      await show(again.page, "shell", CHAT);
      await expect(again.page.locator(composer)).toHaveValue(words);
    } finally {
      await again.close();
    }
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
});

// On a Mac the chat scrolls on under the window's buttons, whose glass blurs it away: text there is covered, not a
// finding. Without the glass, or with text over it, a person would read words under the buttons, and the check says so.
// Any system runs it: the page laid out as on macOS, with the buttons' place given, as only macOS draws them.
test("text under the Mac window's buttons is a finding unless their glass covers it", async () => {
  const { app, page, settled, close } = await launch("found-club");
  try {
    await settled();
    await setView(app, page, "small", "light");
    await page.evaluate(() => void (document.documentElement.dataset["platform"] = "darwin"));
    const artifact = screens.find((s) => s.id === "artifact");
    if (!artifact) throw new Error("no artifact screen in the registry");
    await show(page, artifact.id, artifact.route);
    const lights = trafficLights(TRAFFIC_LIGHTS);
    // As in use, with no banner (here the sample data's), whose own glass runs under the whole row.
    await page.addStyleTag({ content: "[data-banners] { display: none } [class*='_topBar_']::before { content: none !important; background: none !important; backdrop-filter: none !important }" });
    // The lead's last message, scrolled up until its first line is level with the buttons.
    await page.locator("[data-screen='chat'] [class*='_bubble_'] p").last().evaluate((p, y) => {
      const range = document.createRange();
      range.selectNodeContents(p);
      const line = range.getClientRects()[0];
      let box = p.parentElement;
      while (box && !(box.scrollHeight > box.clientHeight && getComputedStyle(box).overflowY === "auto")) box = box.parentElement;
      if (!line || !box) throw new Error("no message in a list that scrolls");
      const by = line.top + line.height / 2 - y;
      // Room to scroll it that far, as a longer conversation has.
      const room = document.createElement("div");
      room.style.height = `${String(by)}px`;
      box.append(room);
      box.scrollTop += by;
    }, lights.y + lights.height / 2);
    await settle(page);
    const under = async () => (await check(page, [lights])).filter((f) => f.message === "content sits under the window controls").map((f) => f.text);
    expect(await under(), "covered by the glass").toEqual([]);

    await page.evaluate(() => {
      const over = document.createElement("p");
      over.id = "over";
      over.textContent = "Over the glass";
      over.style.cssText = "position: fixed; z-index: 9; left: 20px; top: 14px; margin: 0";
      document.body.append(over);
    });
    expect(await under(), "drawn over the glass").toContain("Over the glass");

    await page.evaluate(() => document.getElementById("over")?.remove());
    await page.addStyleTag({ content: "[class*='_controls_'] { display: none }" });
    expect(await under(), "with no glass").toEqual([expect.stringContaining("you're right, it added")]);
  } finally {
    await close();
  }
});
