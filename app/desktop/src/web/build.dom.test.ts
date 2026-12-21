// @vitest-environment happy-dom
// A page left open on an older build: it learns of the new one and switches to it by itself when its tab is hidden or
// the person moves to another screen, never in front of them, offline, under their typing, an open dialog or a draft's
// files.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECK_EVERY_MS, followNewBuild } from "./build";
import { FRESH_LOAD } from "./shell";

const index = (entry: string, stamp: string | null = null) =>
  `<!doctype html><html><head>${stamp === null ? "" : `<meta name="fleetd-build" content="${stamp}">`}<script type="module" crossorigin src="/assets/${entry}"></script><link rel="modulepreload" crossorigin href="/assets/hubs-1.js"></head><body><div id="root"></div></body></html>`;

/** Where the page is: its address, which a move to another screen changes. */
const at = { href: "" };
const page = { document, location: at as Location, sessionStorage: window.sessionStorage, addEventListener: window.addEventListener.bind(window) };

/** The cloud serving `current` as its build; a page on `own` follows it. */
const open = (own: string, opts: { holding?: () => boolean; stamp?: string } = {}) => {
  const cloud: { current: string; stamp: string | null; asked: number; down: boolean } = { current: own, stamp: opts.stamp ?? null, asked: 0, down: false };
  const went: string[] = [];
  let focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  let online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  window.sessionStorage.setItem(FRESH_LOAD, "1");
  followNewBuild(page, {
    own: `/assets/${own}`,
    ownBuild: opts.stamp ?? null,
    fetch: () => {
      cloud.asked++;
      return cloud.down ? Promise.reject(new Error("offline")) : Promise.resolve(new Response(index(cloud.current, cloud.stamp)));
    },
    go: (url) => void went.push(url),
    holding: opts.holding ?? (() => false),
  });
  return {
    cloud,
    went,
    blur: () => {
      focused = false;
      window.dispatchEvent(new Event("blur"));
    },
    offline: (off: boolean) => {
      online = !off;
      window.dispatchEvent(new Event(off ? "offline" : "online"));
    },
    hide: () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    },
  };
};
/** A deploy: the cloud now serves `entry` (stamped `stamp`), which the page finds at its next ask. */
const deploy = async (p: ReturnType<typeof open>, entry: string, stamp: string | null = null) => {
  p.cloud.current = entry;
  p.cloud.stamp = stamp;
  await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
};

beforeEach(() => {
  vi.useFakeTimers();
  at.href = "https://app.fleetd.dev/?team=t1#/project/a/b";
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});

describe("followNewBuild", () => {
  it("never reloads while a field holds words typed in this load, and does once they're sent or the screen is left", async () => {
    const p = open("index-1.js");
    const box = document.createElement("textarea");
    document.body.append(box);
    box.value = "half a sente";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await deploy(p, "index-2.js");
    p.hide();
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(p.went).toEqual([]);
    // Sent: the box is empty again.
    box.value = "";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.went).toHaveLength(1);
  });

  it("waits out an open dialog and a draft's files", async () => {
    let files = true;
    const p = open("index-1.js", { holding: () => files });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    await deploy(p, "index-2.js");
    p.hide();
    expect(p.went).toEqual([]);
    dialog.remove();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.went).toEqual([]);
    files = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.went).toHaveLength(1);
  });

  it("never goes back to an older build an older server still serves, and takes the newer one the next serves", async () => {
    const p = open("index-2.js", { stamp: AT2 });
    p.hide();
    // A server still on the build before (a deploy rolling out, or a cloud whose newest page waits on its pin).
    await deploy(p, "index-1.js", AT1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(p.went).toEqual([]);
    // Nor to a local build that names no stamp.
    await deploy(p, "index-0.js");
    expect(p.went).toEqual([]);
    await deploy(p, "index-3.js", AT3);
    expect(p.went).toHaveLength(1);
  });

  it("does not fetch /index.html on boot and wakes only once per CHECK_EVERY_MS when idle", async () => {
    const p = open("index-1.js");
    // No redundant boot fetch: the page just loaded its own index.html.
    expect(p.cloud.asked).toBe(0);
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS - 1_000);
    expect(p.cloud.asked).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(p.cloud.asked).toBe(1);
  });

  it("takes a newer build pushed by the service worker without polling /index.html", () => {
    const listeners: Array<(e: MessageEvent) => void> = [];
    const swMock = { addEventListener: (_: string, fn: (e: MessageEvent) => void) => void listeners.push(fn) };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: swMock });
    const p = open("index-1.js", { stamp: AT1 });
    p.hide();
    for (const fn of listeners) fn({ data: { t: "fleetd-new-build", html: index("index-2.js", AT2) } } as MessageEvent);
    expect(p.cloud.asked).toBe(0);
    expect(p.went).toHaveLength(1);
  });
});

const AT1 = `1765440000.${"1".repeat(40)}`;
const AT2 = `1765443600.${"2".repeat(40)}`;
const AT3 = `1765447200.${"3".repeat(40)}`;
