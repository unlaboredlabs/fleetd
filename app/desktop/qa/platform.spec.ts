// What the DOM checks can't see: the macOS app menu, an HTML artifact's sandbox (no network, no reach into the app), and
// a chat draft outliving what an update does to the window (a reload onto a renderer hot update, a restart).

import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { CHAT_SENDS } from "../fixtures/composer/sends.ts";
import { launch, setView, show } from "./harness.ts";

test.describe.configure({ mode: "parallel" });

test("sidebar highlights keep equal insets when the bot list starts scrolling", async () => {
  const { page, settled, close } = await launch("status-rows");
  try {
    await page.setViewportSize({ width: 1024, height: 800 });
    await settled();
    const sidebar = page.getByRole("navigation", { name: "Sidebar" });
    const selected = sidebar.getByRole("button", { name: /^billing/ });
    const hovered = sidebar.getByRole("button", { name: /^inventory/ });
    await selected.click();
    await expect(selected).toHaveAttribute("aria-current", "page");
    const list = sidebar.locator("section[aria-label='Bots']").locator("..");
    for (const gutter of ["", "auto"]) {
      await list.evaluate((el, value) => (el as HTMLElement).style.setProperty("scrollbar-gutter", value), gutter);
      for (const height of [800, 460]) {
        await page.setViewportSize({ width: 1024, height });
        await hovered.hover();
        expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(height === 460);
        const side = await sidebar.evaluate((el) => el.getBoundingClientRect());
        for (const row of [selected, hovered]) {
          const box = await row.evaluate((el) => el.getBoundingClientRect());
          expect([box.left - side.left, side.right - box.right]).toEqual([8, 8]);
        }
      }
    }
  } finally {
    await close();
  }
});

test("wrapping sends keep their width across 9:59 to 10:03, confirmation, later sends and failure", async () => {
  const { page, settled, close } = await launch("composer-sends");
  try {
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setLocaleOverride", { locale: "en-US" });
    await session.send("Emulation.setTimezoneOverride", { timezoneId: "Europe/London" });
    await page.clock.setFixedTime(new Date("2026-10-19T08:59:59.900Z"));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await settled();
    await show(page, "chat", "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22");
    const box = page.getByRole("textbox", { name: "Message the lead" });
    const send = async (text: string, receipt: string) => {
      await box.fill(text);
      await box.press("Enter");
      const row = page.locator("[data-mine]").filter({ hasText: text });
      await expect(row.locator(receipt)).toBeVisible();
      return row;
    };
    const width = (row: Locator) => row.locator("[data-bubble]").evaluate((bubble) => bubble.getBoundingClientRect().width);
    const sent = await send(CHAT_SENDS.queued, '[data-mark="delivered"]');
    await expect(sent.locator("[data-line-actions]")).toHaveText("10:03 AM");
    const confirmed = await width(sent);
    const pending = await send(CHAT_SENDS.sending, '[data-mark="sending"]');
    await expect(pending.locator("[data-line-actions]")).toHaveText("9:59 AM");
    const failed = await send(CHAT_SENDS.refused, '[data-receipt="failed"]');
    await expect(sent.locator("[data-mark]")).toHaveCount(0);
    await expect(sent.getByRole("button", { name: "Reply" })).toHaveCount(1);
    await expect(pending.getByRole("button", { name: "Reply" })).toHaveCount(0);
    for (const row of [pending, sent, failed]) expect(await width(row)).toBe(confirmed);
  } finally {
    await close();
  }
});

test("the macOS app menu has an Edit menu wired to the text actions", async () => {
  test.skip(process.platform !== "darwin", "macOS only");
  const { app, close } = await launch("typical");
  try {
    const roles = await app.evaluate(({ Menu }) => {
      const edit = Menu.getApplicationMenu()?.items.find((i) => i.role?.toLowerCase() === "editmenu" || i.label === "Edit");
      return (edit?.submenu?.items ?? []).map((i) => i.role?.toLowerCase() ?? "");
    });
    for (const role of ["undo", "redo", "cut", "copy", "paste", "selectall"]) expect(roles).toContain(role);
  } finally {
    await close();
  }
});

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

// An update reloads a window onto a renderer hot update, or restarts the app into a new build, once fleetd isn't in use
// (main/in-use.ts), without asking about the chat composer's words: the page keeps them itself (chat/drafts.ts), so they
// hold nothing (held.ts). Here they come back after both, in the real app: a reload, then a quit and a start again on
// the same data, as a quiet restart does.
test("a chat read scrolled back opens at the same line after a reload and after a restart, and holds no update back", async () => {
  const CHAT = "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22";
  const userData = mkdtempSync(path.join(tmpdir(), "fleetd-qa-place-"));
  const list = '[aria-label="Conversation with the lead"]';
  // The row at the list's top: its words, and how far down it the view's top is.
  const atTop = (page: Page) =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!(el instanceof HTMLElement)) return undefined;
      const top = el.getBoundingClientRect().top;
      const rows = [...el.querySelectorAll("[data-index]")].filter((r) => r.querySelector("[data-part]") !== null);
      const row = rows.find((r) => r.getBoundingClientRect().bottom > top);
      return row === undefined ? undefined : { words: row.textContent.slice(0, 80), down: Math.round(top - row.getBoundingClientRect().top), end: el.scrollHeight - el.scrollTop - el.clientHeight };
    }, list);
  try {
    const first = await launch("typical", undefined, { realClock: true, userData });
    let was: Awaited<ReturnType<typeof atTop>>;
    try {
      await first.settled();
      await show(first.page, "shell", CHAT);
      const scroller = first.page.locator(list);
      await scroller.hover();
      // Up from the end, mid-message: far from where the chat opens, and the top cuts a row.
      for (let i = 0; i < 4; i++) await first.page.mouse.wheel(0, -333);
      await expect.poll(async () => (await atTop(first.page))?.end ?? 0).toBeGreaterThan(100);
      await first.page.waitForTimeout(300);
      was = await atTop(first.page);
      expect(was).toBeDefined();
      // Scrolled back holds nothing: an update goes in at once.
      expect(await first.page.evaluate(() => (globalThis as { fleetdHeldOnReload?: () => boolean }).fleetdHeldOnReload?.())).toBe(false);
      // A renderer hot update's reload, as main's (renderer-hot-app.ts reloadUnlessHeld).
      await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.reload());
      await first.page.waitForEvent("load");
      await show(first.page, "shell", CHAT);
      await expect.poll(async () => (await atTop(first.page))?.words).toBe(was?.words);
      expect(Math.abs(((await atTop(first.page))?.down ?? 0) - (was?.down ?? 0))).toBeLessThanOrEqual(2);
    } finally {
      await first.close();
    }
    // A restart into a new build: the app quits, and starts again on the same data, at the same line.
    const again = await launch("typical", undefined, { realClock: true, userData });
    try {
      await again.settled();
      await show(again.page, "shell", CHAT);
      await expect.poll(async () => (await atTop(again.page))?.words).toBe(was?.words);
      expect(Math.abs(((await atTop(again.page))?.down ?? 0) - (was?.down ?? 0))).toBeLessThanOrEqual(2);
    } finally {
      await again.close();
    }
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
});

test("Check for Updates explains a local build without reloading or disturbing a chat draft", async () => {
  const { app, page, settled, close } = await launch("settings-local", undefined, { realClock: true });
  try {
    await setView(app, page, "medium", "light");
    await settled();
    const openChat = async (name: RegExp) => {
      const bot = page.getByRole("region", { name: "Bots" }).getByRole("button", { name });
      await bot.click();
      await expect(bot).toHaveAttribute("aria-current", "page");
    };
    await openChat(/^storefront/);
    const composer = page.locator('[data-screen="chat"]').getByRole("textbox", { name: "Message the lead" });
    const draft = "Cobalt kite 719: compare checkout notes";
    const more = " after the menu check";
    await composer.click();
    await composer.pressSequentially(draft);
    await expect(composer).toHaveValue(draft);
    const opened = await page.evaluate(() => performance.timeOrigin);

    await app.evaluate(({ Menu, BrowserWindow }) => {
      const menu = Menu.getApplicationMenu();
      const parent = process.platform === "darwin" ? menu?.items[0] : menu?.items.find((item) => item.role === "help");
      const check = parent?.submenu?.items.find((item) => item.label === "Check for Updates…");
      const win = BrowserWindow.getAllWindows()[0];
      if (!check?.enabled || !check.visible || !win) throw new Error("Check for Updates is unavailable");
      Reflect.apply(check.click, check, [{ triggeredByAccelerator: false }, win, win.webContents]);
    });
    const settings = page.getByRole("dialog", { name: "Settings" });
    const status = settings.locator("[data-update-status]");
    await expect(status.getByText("The workspace runs a local build, which doesn't update itself.")).toBeVisible();
    await expect(status.getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /install|restart/i })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await expect(composer).toHaveValue(draft);
    await composer.press("End");
    await composer.pressSequentially(more);
    await expect(composer).toHaveValue(draft + more);

    await openChat(/^checkout/);
    await expect(composer).toHaveValue("");
    await openChat(/^storefront/);
    await expect(composer).toHaveValue(draft + more);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(opened);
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
