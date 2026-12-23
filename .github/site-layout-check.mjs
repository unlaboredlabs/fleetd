// fleetd.sh's pages fit every width. Run by CI's `site` job from the repo root:
//   node .github/site-layout-check.mjs
// Renders each of PAGES (site/home.html, site/pricing.html, site/404.html, the legal and support pages and the drafts) in headless Chrome ($CHROME, else google-chrome or chromium on PATH) at each width below and
// fails, one line per page and width, when the page scrolls sideways: something on it is wider than the viewport.
// It also checks the landing page's device stage once its foldable has opened (STAGE_WIDTHS, at 2x): nothing drawn
// beside the two devices (no hairline from the folding half, the line a person found on Nov 23), no line on the
// stage's floor, and neither device past the stage's edge (stray(), below).
// And the stage's two films each play in their own video when the theme changes before they start (films(), below).
// And the laptop's film starts by itself with a third of its screen in view, before the phone moves, waits out of view,
// and goes round without a seam: it plays on past its end, whose picture is the one it starts with (plays(), below).
// And each policy page legal.js names, opened as the phone app opens it (?app=1): no site header or footer shows, and
// no link leads anywhere but another policy page (with the flag kept), a mail address or the status page, so App
// Review finds no way from the app to pricing or sign-up (appOnly(), below).
// It talks to Chrome over the DevTools protocol on node's own WebSocket, so it needs no npm install. The page names its
// fonts and images from the site root (/fonts/...), which a file:// page would look for at the filesystem root, so
// those requests are answered from site/: the text wraps as it does on fleetd.sh.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";
import os from "node:os";
import path from "node:path";

const WIDTHS = [320, 390, 768, 1001, 1180, 1280, 1366, 1440, 1600, 1920];
const HEIGHT = 900;
const SITE = path.resolve("site");
/** The widths the stage is checked at, at 2x in a window 800 px tall, scrolled to as a reader does: laptops' and
 * wider screens', and a phone's (the phone alone). At the first, the window is also resized while the phone unfolds. */
const STAGE_WIDTHS = [1280, 1440, 1512, 1728, 390];
const PAGES = ["home.html", "pricing.html", "404.html", "terms.html", "privacy.html", "refunds.html", "imprint.html", "support.html", "security.html", "subprocessors.html", "dpa.html"];
/** The policy pages the phone app opens with ?app=1: those legal.js keeps the flag on, as <name>.html. */
const POLICIES = fs.readFileSync(path.join(SITE, "legal.js"), "utf8").match(/var POLICIES = \/\^\\\/\(([a-z|]+)\)\$\//u)?.[1].split("|");
if (!POLICIES) throw new Error("site/legal.js: no POLICIES list of the policy pages");
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".webm": "video/webm", ".mp4": "video/mp4", ".webp": "image/webp", ".json": "application/json" };

function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  for (const name of ["google-chrome", "chromium", "chromium-browser"]) {
    if (spawnSync("sh", ["-c", `command -v ${name}`]).status === 0) return name;
  }
  throw new Error("no Chrome: set $CHROME or put google-chrome or chromium on PATH");
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "site-layout-"));
const chrome = spawn(
  chromePath(),
  ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars", "about:blank"],
  // Its own process group, so that killing it takes its renderer and GPU processes along.
  { stdio: ["ignore", "ignore", "pipe"], detached: true },
);
const kill = () => {
  try {
    process.kill(-chrome.pid, "SIGKILL");
  } catch {}
};
const exited = new Promise((resolve) => chrome.on("exit", resolve));
/** Kills Chrome and, once it is gone (it writes its profile until then), removes the profile. */
async function stop() {
  kill();
  await exited;
  fs.rmSync(profile, { recursive: true, force: true });
}
// On an error the finally below hasn't run: kill Chrome at least, and remove what's there.
process.on("exit", () => (kill(), fs.rmSync(profile, { recursive: true, force: true })));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));

/** Chrome prints its DevTools endpoint on stderr once it listens. */
const endpoint = await new Promise((resolve, reject) => {
  let err = "";
  // GitHub runners sometimes take well over 30 s to start Chrome (it waits on a session bus that isn't there).
  const timer = setTimeout(() => reject(new Error(`Chrome didn't start in 120 s:\n${err}`)), 120_000);
  chrome.stderr.on("data", (d) => {
    err += d;
    const m = err.match(/DevTools listening on (ws:\/\/\S+)/u);
    if (m) clearTimeout(timer), resolve(m[1]);
  });
  chrome.on("exit", (code) => reject(new Error(`Chrome exited (${code}):\n${err}`)));
  chrome.on("error", (e) => reject(new Error(`can't start Chrome: ${e.message}`)));
});

const ws = new WebSocket(endpoint);
await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = () => reject(new Error(`can't reach ${endpoint}`)))));
let nextId = 0;
const pending = new Map();
const listeners = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id !== undefined) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`));
    else p.resolve(m.result);
  } else listeners.get(m.method)?.(m.params);
};
// Chrome gone mid-run: fail what's waiting on it rather than leave the check hanging.
ws.onclose = () => {
  for (const p of pending.values()) p.reject(new Error(`${p.method}: Chrome closed the DevTools connection`));
  pending.clear();
};
let session;
function send(method, params = {}) {
  const id = ++nextId;
  ws.send(JSON.stringify({ id, method, params, sessionId: session }));
  return new Promise((resolve, reject) => pending.set(id, { method, resolve, reject }));
}

const { targetId } = await send("Target.createTarget", { url: "about:blank" });
({ sessionId: session } = await send("Target.attachToTarget", { targetId, flatten: true }));

// file:///fonts/x.woff2 is site/fonts/x.woff2; the page itself and anything inside site/ load as they are.
listeners.set("Fetch.requestPaused", ({ requestId, request }) => {
  const p = decodeURIComponent(new URL(request.url).pathname);
  const file = path.join(SITE, p);
  if (p.startsWith(SITE) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    send("Fetch.continueRequest", { requestId }).catch(() => {});
    return;
  }
  const headers = [{ name: "Content-Type", value: TYPES[path.extname(file)] ?? "application/octet-stream" }, { name: "Access-Control-Allow-Origin", value: "*" }];
  send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: headers, body: fs.readFileSync(file).toString("base64") }).catch(() => {});
});
await send("Fetch.enable", { patterns: [{ urlPattern: "file://*" }] });
await send("Page.enable");

/** The page's width against the viewport's, and what sticks out past it, once the page's fonts and images are in. */
const MEASURE = `(async () => {
  for (const img of document.images) img.loading = "eager";
  await Promise.all([...document.images].map((img) => img.complete || new Promise((r) => (img.onload = img.onerror = r))));
  await document.fonts.ready;
  const fonts = [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family + " " + f.weight);
  const viewport = document.documentElement.clientWidth;
  const wide = [...document.body.querySelectorAll("*")]
    .filter((el) => el.getBoundingClientRect().right > viewport + 0.5)
    .slice(0, 3)
    .map((el) => el.tagName.toLowerCase() + (el.className ? "." + String(el.className).split(" ").join(".") : "") + " (" + Math.round(el.getBoundingClientRect().right) + "px)");
  return { viewport, scroll: document.documentElement.scrollWidth, fonts, wide };
})()`;

/** A PNG Chrome captured (8-bit RGB or RGBA, not interlaced) as rows of RGB. */
function decodePng(buf) {
  let at = 8, width = 0, height = 0, channels = 0;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), type = buf.toString("ascii", at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); channels = data[9] === 6 ? 4 : 3; if (data[8] !== 8 || data[12] !== 0) throw new Error("unexpected PNG format"); }
    if (type === "IDAT") idat.push(data);
    at += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = width * channels, out = new Uint8Array(width * height * 3);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0, b = prev[i], c = i >= channels ? prev[i - channels] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      cur[i] = (line[i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]) & 255;
    }
    for (let x = 0; x < width; x++) for (let k = 0; k < 3; k++) out[(y * width + x) * 3 + k] = cur[x * channels + k];
    prev = cur;
  }
  return { width, height, px: out };
}

/** Wait for the real playback surface, not just the fallback image underneath it. */
const STAGE = `(async () => {
  const video = document.querySelector(".unfold");
  const image = document.querySelector(".exposure");
  const until = performance.now() + 10000;
  while (video?.isConnected && !video.ended && performance.now() < until) await new Promise((r) => setTimeout(r, 50));
  await image.decode();
  const held = () => video?.isConnected && video.ended && video.readyState >= 2 && getComputedStyle(video).visibility === "visible";
  if (!held()) throw new Error("the foldable didn't hold its last video frame");
  await new Promise((r) => setTimeout(r, 300));
  if (!held()) throw new Error("the video was replaced after opening");
  if (!image.currentSrc.endsWith("-open.webp")) throw new Error("the open fallback isn't ready");
  const floor = document.querySelector(".floor").getBoundingClientRect();
  const lap = document.querySelector(".lap");
  const wide = lap.offsetWidth > 0;
  if (wide) await lap.decode();
  // The actual silhouettes inside the two studio renders, excluding their soft shadows.
  const rect = (r, x, y, w, h, scale) => ({ x: r.left + x * scale, y: r.top + y * scale, w: w * scale, h: h * scale });
  const film = video.getBoundingClientRect();
  return {
    floor: { x: floor.left + scrollX, y: floor.top + scrollY, w: floor.width, h: floor.height }, at: [scrollX, scrollY],
    body: rect(film, 84, wide ? 103 : 87, 808, 578, film.width / 976),
    lap: wide ? rect(floor, 24, 70, 1818, 1149, floor.width / 2304) : null,
  };
})()`;

/** Compare the settled film with the open still, then check for stray lines or clipped devices at 2x. */
async function stray(width, resize = width === STAGE_WIDTHS[0]) {
  const S = 2;
  const metrics = (w) => send("Emulation.setDeviceMetricsOverride", { width: w, height: 800, deviceScaleFactor: S, mobile: false });
  await metrics(width);
  const loaded = new Promise((resolve) => listeners.set("Page.loadEventFired", resolve));
  await send("Page.navigate", { url: `file://${SITE}/home.html` });
  await loaded;
  // Scrolled to, in two steps as a wheel does; resized while it unfolds, at one width.
  const scroll = (y) => send("Runtime.evaluate", { expression: `scrollBy(0, ${y})` });
  await new Promise((r) => setTimeout(r, 300));
  await scroll(250);
  await new Promise((r) => setTimeout(r, 200));
  await send("Runtime.evaluate", { expression: `document.querySelector(".stage").scrollIntoView({ block: "center" })` });
  if (resize) {
    await new Promise((r) => setTimeout(r, 900));
    await metrics(width - 120);
    await new Promise((r) => setTimeout(r, 250));
    await metrics(width);
  }
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: STAGE, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(`the stage at ${width}px: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  const g = result.value;
  const shot = async (css) => {
    await send("Runtime.evaluate", { expression: `(() => { let s = document.getElementById("stray-check"); if (!s) { s = document.createElement("style"); s.id = "stray-check"; document.head.append(s); } s.textContent = ${JSON.stringify(css)}; })()` });
    await new Promise((r) => setTimeout(r, 150));
    const { data } = await send("Page.captureScreenshot", { format: "png", clip: { x: g.floor.x, y: g.floor.y, width: g.floor.w, height: g.floor.h, scale: 1 } });
    return decodePng(Buffer.from(data, "base64"));
  };
  // The laptop's own film starts now: without it, the two shots differ by the phone's film alone.
  const full = await shot(".story{visibility:hidden!important}");
  const still = await shot(":is(.story,.unfold){visibility:hidden!important}");
  const { width: W, height: H } = full;
  // The devices' boxes are the window's coordinates, the floor's the page's.
  const fx = g.floor.x - g.at[0], fy = g.floor.y - g.at[1];
  const box = (r, m) => [Math.round((r.x - fx) * S) - m, Math.round((r.y - fy) * S) - m, Math.round((r.x - fx + r.w) * S) + m, Math.round((r.y - fy + r.h) * S) + m];
  const inside = ([x0, y0, x1, y1], x, y) => x >= x0 && x < x1 && y >= y0 && y < y1;
  // The fallback is lossless RGB, the film YUV. A moved rim or a missing control leaves a
  // coherent edge, unlike small codec differences scattered over the screenshot.
  const found = [];
  const xs = new Map(), ys = new Map();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    if (Math.abs(full.px[i + 1] - still.px[i + 1]) > 75) {
      xs.set(x, (xs.get(x) ?? 0) + 1);
      ys.set(y, (ys.get(y) ?? 0) + 1);
    }
  }
  if ([...xs.values(), ...ys.values()].some((n) => n >= 20)) found.push("the open still doesn't line up with the held frame");
  // Thin lines on the floor: a pixel unlike both neighbours 3 px away, 30 or more of them in one column or row.
  const lum = (x, y) => { const i = (y * W + x) * 3; return (full.px[i] + full.px[i + 1] + full.px[i + 2]) / 3; };
  // (Each device's box and a little more: the phone's side keys stand up to 6 device px above its top edge.)
  const devices = [box(g.body, 8), ...(g.lap ? [box(g.lap, 5)] : [])];
  const floor = (x, y) => x >= 8 && y >= 8 && x < W - 8 && y < H - 8 && !devices.some((d) => inside(d, x, y));
  const cols = new Map(), rows = new Map();
  for (let y = 3; y < H - 3; y++) for (let x = 3; x < W - 3; x++) {
    if (!floor(x, y)) continue;
    const l = lum(x, y);
    if (Math.abs(l - (lum(x - 3, y) + lum(x + 3, y)) / 2) > 12) cols.set(x, (cols.get(x) ?? 0) + 1);
    if (Math.abs(l - (lum(x, y - 3) + lum(x, y + 3)) / 2) > 12) rows.set(y, (rows.get(y) ?? 0) + 1);
  }
  const lines = (m) => [...m].filter(([, n]) => n >= 30).map(([k]) => k);
  if (lines(cols).length) found.push(`a vertical line on the stage's floor at x ${lines(cols).slice(0, 4).join(", ")} (2x)`);
  if (lines(rows).length) found.push(`a horizontal line on the stage's floor at y ${lines(rows).slice(0, 4).join(", ")} (2x)`);
  for (const [name, r] of [["the phone", g.body], ["the laptop", g.lap]]) {
    if (r && (r.x < fx - 0.5 || r.y < fy - 0.5 || r.x + r.w > fx + g.floor.w + 0.5 || r.y + r.h > fy + g.floor.h + 0.5)) found.push(`${name} runs past the stage's edge`);
  }
  return found;
}

/** The phone's film and the laptop's, after the theme changes between the phone's film loading and its start: each keeps
 * its own video, and the laptop's plays. Hidden videos get no frame callback here, as in some WebKit builds. */
const FILMS = `(async () => {
  const wait = async (what, f) => {
    for (const until = performance.now() + 10000; !f(); await new Promise((r) => setTimeout(r, 50))) if (performance.now() > until) throw new Error(what);
  };
  const native = HTMLVideoElement.prototype.requestVideoFrameCallback;
  HTMLVideoElement.prototype.requestVideoFrameCallback = function (cb) {
    const ask = () => { if (getComputedStyle(this).visibility === "visible") native.call(this, cb); else setTimeout(ask, 50); };
    ask();
    return 0;
  };
  const floor = document.querySelector(".floor"), story = document.querySelector(".story");
  scrollTo({ top: floor.getBoundingClientRect().top + scrollY - innerHeight - 40, behavior: "instant" });
  await wait("the phone's film didn't load near the stage", () => document.querySelector(".unfold[src]"));
  document.getElementById("theme").click();
  document.querySelector(".stage").scrollIntoView({ block: "center", behavior: "instant" });
  await wait("the phone's film didn't play", () => document.querySelector(".fold .unfold")?.ended);
  if (floor.querySelectorAll("video").length !== 2 || story.parentNode !== floor || !story.matches(".story")) throw new Error("the phone took the laptop's video");
  await wait("the laptop's film didn't play in view", () => story.currentTime > 0.2 && getComputedStyle(story).visibility === "visible");
})()`;

async function films() {
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 800, deviceScaleFactor: 1, mobile: false });
  const loaded = new Promise((resolve) => listeners.set("Page.loadEventFired", resolve));
  await send("Page.navigate", { url: `file://${SITE}/home.html` });
  await loaded;
  const { exceptionDetails } = await send("Runtime.evaluate", { expression: FILMS, awaitPromise: true });
  return exceptionDetails ? [exceptionDetails.exception?.description?.split("\n")[0] ?? exceptionDetails.text] : [];
}

/** The laptop's film in a window too short for its whole screen: loaded before it is in view, playing as soon as a third
 * of it is, though the phone hasn't moved, carrying on from where it was after it was scrolled away, and going round. */
const PLAYS = `(async () => {
  const story = document.querySelector(".story"), phone = document.querySelector(".fold .unfold");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (what, ms, f) => {
    for (const until = performance.now() + ms; !f(); await sleep(20)) if (performance.now() > until) throw new Error(what);
  };
  // So much of the screen above the window's bottom edge.
  const share = (part) => { const r = story.getBoundingClientRect(); scrollTo({ top: scrollY + r.top + r.height * part - innerHeight, behavior: "instant" }); };
  const shown = () => getComputedStyle(story).visibility === "visible";
  share(-.2);
  await wait("the laptop's film isn't loaded before its screen is in view", 10000, () => story.readyState >= 3);
  if (story.currentTime > 0 || shown()) throw new Error("the laptop's film started out of view");
  share(.35);
  await wait("the laptop's film didn't start with a third of its screen in view", 2000, () => story.currentTime > .1 && shown());
  if (phone.currentTime > 0) throw new Error("the phone unfolded first");
  scrollTo({ top: 0, behavior: "instant" });
  await wait("the laptop's film played on out of view", 2000, () => story.paused);
  const at = story.currentTime;
  await sleep(300);
  share(.35);
  await wait("the laptop's film didn't carry on when back in view", 2000, () => !story.paused);
  if (story.currentTime < at) throw new Error("the laptop's film went back");
  await wait("the laptop's film didn't carry on when back in view", 2000, () => story.currentTime > at + .1);
  story.currentTime = story.duration - .4;
  // The film has just one keyframe, so seeking near the end decodes almost the whole film.
  await wait("the laptop's film didn't get near its end", 16_000, () => !story.seeking && story.currentTime > story.duration - .4);
  await wait("the laptop's film didn't go round", 5000, () => story.currentTime < 5);
  await wait("the laptop's film stopped at its end", 2000, () => story.currentTime > .1 && !story.paused && shown());
  // For two shots that differ by the film alone: it stays paused, and the phone closed, as in a hidden tab.
  Object.defineProperty(document, "hidden", { value: true });
  story.play = () => Promise.resolve();
  story.pause();
  const box = (r) => ({ x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height });
  return { fold: box(document.querySelector(".fold").getBoundingClientRect()), screen: box(story.getBoundingClientRect()) };
})()`;

async function plays() {
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 400, deviceScaleFactor: 1, mobile: false });
  const loaded = new Promise((resolve) => listeners.set("Page.loadEventFired", resolve));
  await send("Page.navigate", { url: `file://${SITE}/home.html` });
  await loaded;
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: PLAYS, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) return [exceptionDetails.exception?.description?.split("\n")[0] ?? exceptionDetails.text];
  // The film's own corner holds the open phone: none of it may show around the closed one.
  const shot = async (clip = result.value.fold) => decodePng(Buffer.from((await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { ...clip, scale: 1 } })).data, "base64"));
  // Round after round without a seam: the picture it ends on is the one it starts with, but for the codec's rounding.
  const still = async (t) => {
    const expression = `new Promise((r) => { const v = document.querySelector(".story"); v.onseeked = () => setTimeout(r, 200); v.currentTime = ${t}; })`;
    await send("Runtime.evaluate", { expression, awaitPromise: true });
    return shot(result.value.screen);
  };
  const end = await still(`v.duration - .02`), start = await still("0");
  let seam = 0;
  for (let i = 0; i < start.px.length; i++) if (Math.abs(start.px[i] - end.px[i]) > 40) seam++;
  if (seam > 30) return [`the laptop's film doesn't end on the picture it starts with (${seam} samples differ)`];
  const on = await shot();
  await send("Runtime.evaluate", { expression: `document.querySelector(".story").style.setProperty("visibility", "hidden", "important")` });
  const off = await shot();
  let most = 0;
  for (let i = 0; i < on.px.length; i++) most = Math.max(most, Math.abs(on.px[i] - off.px[i]));
  return most > 6 ? [`the laptop's film shows around the closed phone (${most} levels of 255)`] : [];
}

/** What `page` opened with ?app=1 shows that it shouldn't: the site's header or footer, or a link off the policies. */
const APP_ONLY = `(() => {
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const found = [];
  if (!document.documentElement.classList.contains("app")) found.push("it isn't in app-only mode (no .app on <html>)");
  for (const sel of [".top", ".foot"]) {
    const el = document.querySelector(sel);
    if (!el) found.push("no " + sel + " for app-only mode to hide");
    else if (shown(el)) found.push("its " + sel + " (the site's " + (sel === ".top" ? "header" : "footer") + ") shows");
  }
  const policies = new RegExp("^/(" + ${JSON.stringify(POLICIES.join("|"))} + ")$");
  for (const a of document.querySelectorAll("a[href]")) {
    const url = new URL(a.getAttribute("href"), location.href);
    if (url.protocol === "mailto:" || url.host === "status.fleetd.dev") continue;
    if (url.host === location.host && url.pathname === location.pathname && url.hash !== "") continue;
    if (url.host === location.host && policies.test(url.pathname) && url.searchParams.get("app") === "1") continue;
    found.push("a link to " + a.getAttribute("href") + " (" + a.textContent.trim().slice(0, 40) + ")");
  }
  return found;
})()`;

async function appOnly(page) {
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: HEIGHT, deviceScaleFactor: 1, mobile: true });
  const loaded = new Promise((resolve) => listeners.set("Page.loadEventFired", resolve));
  await send("Page.navigate", { url: `file://${SITE}/${page}?app=1` });
  await loaded;
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: APP_ONLY, returnByValue: true });
  if (exceptionDetails) throw new Error(`${page}?app=1: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  return result.value;
}

const problems = [];
try {
  for (const page of PAGES) for (const width of WIDTHS) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    const loaded = new Promise((resolve) => listeners.set("Page.loadEventFired", resolve));
    await send("Page.navigate", { url: `file://${SITE}/${page}` });
    await loaded;
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: MEASURE, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`measuring ${page} at ${width}px: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    const { viewport, scroll, fonts, wide } = result.value;
    if (!fonts.some((f) => f.startsWith("Geist"))) throw new Error(`at ${width}px ${page}'s Geist font didn't load, so its text wouldn't wrap as on fleetd.sh`);
    if (scroll > viewport) problems.push(`${page} at ${width}px: the page is ${scroll}px wide, wider than the ${viewport}px viewport; first past the edge: ${wide.join(", ")}`);
  }
  for (const width of STAGE_WIDTHS) problems.push(...(await stray(width)).map((p) => `home.html at ${width}px: ${p}`));
  problems.push(...(await films()).map((p) => `home.html, theme changed before the phone unfolds: ${p}`));
  problems.push(...(await plays()).map((p) => `home.html, scrolled to in a short window: ${p}`));
  for (const name of POLICIES) problems.push(...(await appOnly(`${name}.html`)).map((p) => `${name}.html?app=1, as the phone app opens it: ${p}`));
} finally {
  ws.close();
  await stop();
}

if (problems.length > 0) {
  for (const p of problems) console.error(p);
  console.error(`site: ${problems.length} layout problem${problems.length === 1 ? "" : "s"}`);
  process.exit(1);
}
console.log(`site/${PAGES.join(", site/")}: nothing is wider than the viewport at ${WIDTHS.join(", ")}px`);
console.log(`site/home.html: nothing stray on the device stage at ${STAGE_WIDTHS.join(", ")}px`);
console.log(`site/${POLICIES.join(".html, site/")}.html with ?app=1: the policy alone, linking only the policies`);
