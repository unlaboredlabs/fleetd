import { createSocket } from "node:dgram";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Locator } from "@playwright/test";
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

// A page's Save button in the real app: the fence hands the file's bytes over and the app saves them where the person
// picks, however the page's script makes its link; nothing without a press, and a download link to a web address sends nothing.
test("an HTML artifact's button saves its file, and still sends nothing", async () => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.end("ok");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const out = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const dir = mkdtempSync(path.join(tmpdir(), "fleetd-page-file-"));
  const html = `<!doctype html><button id="now">Export</button><button id="later">Export later</button><button id="loose">Export loose</button><button id="sent">Export sent</button><button id="web">Web</button>
    <a id="plain" download="plain.txt" href="data:,from%20a%20link">Plain</a>
    <script>
      const link = (name, href) => Object.assign(document.createElement("a"), { download: name, href });
      const blob = (text) => URL.createObjectURL(new Blob([text], { type: "text/csv" }));
      const kept = (a) => { document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(a.href); };
      kept(link("unasked.csv", blob("unasked")));
      now.onclick = () => kept(link("now.csv", blob("a,b\\n1,2")));
      later.onclick = () => setTimeout(() => kept(link("later.csv", blob("later"))), 300);
      loose.onclick = () => link("loose.csv", blob("loose")).click();
      sent.onclick = () => link("sent.csv", blob("sent")).dispatchEvent(new MouseEvent("click"));
      web.onclick = () => { kept(link("x", "${out}/kept?secret")); link("x", "${out}/loose?secret").click(); };
    </script>`;
  const { app, page, settled, close } = await launch("artifacts-published");
  try {
    await settled();
    await app.evaluate(
      ({ dialog, ipcMain }, given) => {
        dialog.showSaveDialog = ((...args: unknown[]) => Promise.resolve({ canceled: false, filePath: `${given.dir}/${(args.at(-1) as { defaultPath: string }).defaultPath}` }));
        // The report the app shows is this page.
        const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers;
        const frame = handlers.get("app:artifact-frame");
        if (frame === undefined) throw new Error("no artifact frame handler");
        handlers.set("app:artifact-frame", (event, _html, ...rest) => frame(event, given.html, ...rest));
      },
      { dir, html },
    );
    await show(page, "shell", "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22/artifacts/build-times");
    const report = page.frameLocator('iframe[sandbox="allow-scripts"]');
    for (const [id, name, holds] of [["now", "now.csv", "a,b\n1,2"], ["later", "later.csv", "later"], ["loose", "loose.csv", "loose"], ["sent", "sent.csv", "sent"], ["plain", "plain.txt", "from a link"]] as const) {
      await report.locator(`#${id}`).click();
      await expect(page.getByText(`Saved ${name}`, { exact: true })).toBeVisible();
      expect(readFileSync(path.join(dir, name), "utf8")).toBe(holds);
    }
    await report.locator("#web").click();
    await page.waitForTimeout(500);
    expect(hits, "requests that reached the network from a download link").toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(["later.csv", "loose.csv", "now.csv", "plain.txt", "sent.csv"]);
  } finally {
    await close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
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

// The window made small enough for a phone's layout has its sidebar and panel for one more frame, which left the chat no
// width: Chromium took it back to its first message, where it stayed, and every later opening went there again.
test("a chat at its newest message is still there in a window made small, and opened again", async () => {
  const LIST = '[aria-label="Conversation with the bot"]';
  const { page, settled, close } = await launch("found-club");
  const fromEnd = () => page.locator(LIST).evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
  try {
    await settled();
    await page.setViewportSize({ width: 1440, height: 600 });
    await show(page, "shell", "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22");
    await expect.poll(() => page.locator(LIST).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect.poll(fromEnd).toBe(0);
    // A press in the chat, as anyone reading it makes: it no longer holds its end by itself.
    await page.locator(LIST).click({ position: { x: 4, y: 300 } });
    await page.setViewportSize({ width: 393, height: 852 });
    await expect.poll(fromEnd).toBe(0);
    await page.reload();
    await settled();
    await expect.poll(fromEnd).toBe(0);
  } finally {
    await close();
  }
});

// At a phone's width the panel fills the screen beside its tools: its tabs keep their whole words there, as in the panel
// at its narrowest, and none runs out of the row.
test("every tab of a bot's panel can be read on a phone", async () => {
  const { page, settled, close } = await launch("found-club");
  try {
    await settled();
    // As the web app is laid out for a finger (src/web/main.tsx, src/web/touch.ts): no Mac window buttons, and the
    // tools beside the tabs are as wide as a finger.
    await page.evaluate(() => Object.assign(document.documentElement.dataset, { shell: "web", phone: "", touch: "" }));
    await page.addStyleTag({ path: path.join(import.meta.dirname, "..", "src", "web", "touch.css") });
    for (const width of [393, 375, 360]) {
      await page.setViewportSize({ width, height: 852 });
      await show(page, "shell", "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22/artifacts");
      const row = page.getByRole("tablist", { name: "Panel" });
      await expect(row.getByRole("tab")).toHaveText([/^Agents/, /^Shipping/, /^Plan/, /^Artifacts/, /^History/]);
      const cut = await row.evaluate((el) => {
        const { left, right } = el.getBoundingClientRect();
        return [...el.querySelectorAll<HTMLElement>("[role=tab]")].flatMap((tab) => {
          const at = tab.getBoundingClientRect();
          const short = [...tab.querySelectorAll("*")].some((x) => x.scrollWidth > x.clientWidth && getComputedStyle(x).overflowX !== "visible");
          return short || at.left < left - 0.5 || at.right > right + 0.5 ? [tab.innerText] : [];
        });
      });
      expect(cut, `tab names cut off at ${String(width)} px`).toEqual([]);
    }
  } finally {
    await close();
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

// Click through both formats in the built app. Pick the menu action and save path in main.
test("a picture in an HTML or Markdown artifact copies pixels and saves its own file", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fleetd-picture-"));
  const { app, page, settled, close } = await launch("artifacts-published");
  try {
    await settled();
    const src = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 200;
      canvas.getContext("2d")?.fillRect(0, 0, 200, 80);
      return canvas.toDataURL();
    });
    await app.evaluate(({ dialog, ipcMain, Menu }, { dir, src }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers;
      const call = handlers.get("hub:call");
      if (!call) throw new Error("no hub call handler");
      handlers.set("hub:call", async (...args) => {
        const result = await call(...args);
        if ((args[2] as { tool: string }).tool !== "artifact_get") return result;
        const { output } = result as { output: { artifact: { format: string }; content: string } };
        output.content = output.artifact.format === "html"
          ? `<style>img { width: 90px }</style><a download="plot.png" href="${src}"><img src="${src}"></a><img id="blob">
             <script>
               const bytes = Uint8Array.fromBase64("${src.split(",")[1]}");
               blob.src = URL.createObjectURL(new Blob([bytes]));
               for (const method of ["property", "attribute", "markup"]) {
                 const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
                 const link = document.createElement("a");
                 link.download = method + ".png";
                 if (method === "markup") link.innerHTML = '<img src="' + url + '">';
                 else {
                   const img = new Image();
                   if (method === "property") img.src = url;
                   else img.setAttribute("src", url);
                   link.append(img);
                 }
                 link.firstChild.decode().then(() => {
                   URL.revokeObjectURL(url);
                   document.body.append(link);
                 });
               }
             </script>`
          : `![Plot](${src})\n\n![Remote](https://example.org/plot.png)`;
        return result;
      });
      dialog.showSaveDialog = (...args: unknown[]) => Promise.resolve({ canceled: false, filePath: `${dir}/${(args.at(-1) as { defaultPath: string }).defaultPath}` });
      let save = false;
      Menu.prototype.popup = function () {
        const item = this.items.find((i) => i.label === (save ? "Save image…" : "Copy image"));
        if (!item) throw new Error("missing image action");
        save = !save;
        (item.click as () => void)();
      };
    }, { dir, src });
    // Keep the machine's clipboard untouched, even when the suite runs in a real desktop session.
    const copies = await app.evaluateHandle(({ clipboard, nativeImage }) => {
      const sizes: number[] = [];
      clipboard.write = async ([item]) => {
        if (item === undefined) throw new Error("empty clipboard");
        const blob = await item.getType("image/png");
        sizes.push(nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer())).getSize().width);
      };
      return sizes;
    });
    const route = "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22/artifacts";
    const report = page.frameLocator('iframe[sandbox="allow-scripts"]');
    const checkPicture = async (picture: Locator, file: string, expected = src.split(",")[1]) => {
      await expect(picture).toHaveCount(1);
      await picture.evaluate((img: HTMLImageElement) => img.decode());
      await picture.click({ button: "right" });
      await expect.poll(() => copies.evaluate((sizes) => sizes.shift())).toBe(200);
      await picture.click({ button: "right" });
      await expect(page.getByText(`Saved ${file}`, { exact: true })).toBeVisible();
      expect(readFileSync(path.join(dir, file)).toString("base64")).toBe(expected);
    };
    await show(page, "shell", `${route}/build-times`);
    await checkPicture(report.locator("a[href] img"), "plot.png");
    await checkPicture(report.locator("#blob"), "Build times.png");
    for (const file of ["property.png", "attribute.png", "markup.png"]) {
      await checkPicture(report.locator(`[download="${file}"] img`), file);
    }
    // Chromium refuses canvas export for a blob SVG containing HTML. The report still has the original.
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="64"><foreignObject width="200" height="64"><div xmlns="http://www.w3.org/1999/xhtml">Chart label</div></foreignObject></svg>';
    await report.locator("body").evaluate(async (body, svg) => {
      const chart = new Image();
      chart.id = "chart";
      const file = new Blob([svg], { type: "image/svg+xml" });
      Object.assign(window, { chartFile: file });
      chart.src = URL.createObjectURL(file);
      body.append(chart);
      await chart.decode();
      URL.revokeObjectURL(chart.src);
    }, svg);
    await checkPicture(report.locator("#chart"), "Build times.svg", Buffer.from(svg).toString("base64"));
    await report.locator("body").evaluate(() => {
      HTMLCanvasElement.prototype.getContext = () => null;
    });
    await report.locator('[download="markup.png"] img').click({ button: "right" });
    await expect(page.getByText("Couldn’t read this image", { exact: true })).toBeVisible();
    await show(page, "shell", `${route}/dependency-sweep`);
    await checkPicture(page.locator('[data-screen="artifact"] img'), "Dependency sweep.png");
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
