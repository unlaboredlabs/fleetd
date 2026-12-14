// The desktop app's five budgets, measured on the real chat (the chat-long fixture; stream-in-long for streaming), and
// how a chat opens (scroll-open): `pnpm perf` after `pnpm build:test` (a release build refuses the DevTools port the
// harness drives it through). Prints one line per budget.
//
//   --json FILE          also write the numbers as JSON
//   --baseline FILE      exit 1 when a number regressed past budgets.ts's limit from FILE (the Linux CI job)
//   --parts A,B          measure only these parts (start, open, stream, scroll, keys), as CI's jobs side by side do
//   --keys N             type N keys a round instead of all of KEYS (CI gates CPU, not the p95)
//   (CI gates first paint only over a bare Electron window, perf/reference, which moves with the runner too, and times
//   the start again once before a regression in it counts: a runner's slow spell can outlast a set; keypress only over
//   a bare textarea typed in turn with the composer, in one pass)
//
// First paint is timed from this script's spawn to the page's first contentful paint (FLEETD_PERF's stderr line),
// with no debugger attached. Memory is the RSS of every process in the app's tree after 10 s idle. Scroll and
// keypress drive the page over CDP (Playwright's connectOverCDP), with input going through Chromium's own pipeline;
// keypress latency is read from Chromium's EventLatency trace, which ends at presentation (perf/trace.ts).
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { type Browser, chromium, type Locator, type Page } from "@playwright/test";
import { devtoolsPort, launch, type Launched, type Memory, openChat, sleep } from "./app.ts";
import { frameStats, type KeyRound, keyTimes, type Launches, median, type Metric, METRICS, quantile, regressions, type Results, RULES, START, startTimes, withinBudget } from "./budgets.ts";
import { chatButtons, chatTitle, type Open, openFromSidebar } from "./frames.ts";
import { keyLatencies, traced } from "./trace.ts";
import { STREAM_IN_LONG_ARRIVE_MS, STREAM_IN_LONG_FROM_MS, STREAM_IN_LONG_TO_MS } from "../fixtures/stream/index.ts";
import { MACHINE_READ_MS } from "../fixtures/scroll/index.ts";

const { values: flags } = parseArgs({ options: { json: { type: "string" }, baseline: { type: "string" }, parts: { type: "string" }, keys: { type: "string" } } });
/**
 * What a run measures, in this order unless --parts names some (CI runs them on runners of their own, side by side).
 * Each part launches the app afresh, and each metric scaled to a reference on the runner (budgets.ts scaledBy) is
 * measured in the same part as it: the start beside a bare window, the composer's keys beside a bare textarea.
 */
const PARTS = ["start", "open", "stream", "scroll", "keys"] as const;
type Part = (typeof PARTS)[number];
const parts: ReadonlyArray<Part> =
  flags.parts === undefined
    ? PARTS
    : flags.parts.split(",").map((p) => {
        if (!(PARTS as ReadonlyArray<string>).includes(p)) throw new Error(`--parts: "${p}" is none of ${PARTS.join(", ")}`);
        return p as Part;
      });
/** Launches timed for first paint after an untimed first one; the fastest counts (budgets.ts startTimes). */
const RUNS = 5;
const IDLE_MS = 10_000;
const SCROLL_MS = 4_000;
/**
 * Rounds of SCROLL_MS timed after an untimed first one, each on a reloaded window so it pages older messages in as
 * the first did; the median round's rate counts. A single round on a shared runner read 51-57 fps for the same code.
 */
const SCROLL_ROUNDS = 5;
// About 160 keys a round: a p95 over fewer swings with two or three slow ones on a shared CI runner. CI types half
// (--keys 82): it gates renderer CPU, and the p95 is the Mac budget's.
const KEYS = "the writer ran the tests again and asked for a review. "
  .repeat(3)
  .slice(0, flags.keys === undefined ? undefined : Number(flags.keys))
  .trim();
if (KEYS.length < 40) throw new Error(`--keys ${flags.keys}: a round needs at least 40 keys`);
/** Paired rounds after warm-up. The median pair's CPU ratio counts, not a ratio of independent medians. */
const KEY_ROUNDS = 10;
/** Rounds of STREAM_MS timed after an untimed first one, each on a reloaded window (its fixture replays from the start); the median round's rate counts. */
const STREAM_ROUNDS = 5;
const STREAM_MS = 4_000;

const REFERENCE = path.join(import.meta.dirname, "reference", "main.mjs");

/**
 * From spawn until the window is shown and has painted its first content (the later of ready-to-show and FCP), and,
 * for the app, until the chat it opens on shows its words (FLEETD_PERF's chat line).
 */
const timeLaunch = async (entry?: string): Promise<{ paint: number; chat: number }> => {
  const spawned = Date.now();
  const app = launch(entry === undefined ? {} : { entry });
  try {
    const line = await app.waitFor(/^FLEETD_PERF launch .*first_contentful_paint_epoch_ms=([\d.]+).* ready_to_show_epoch_ms=(\d+)/u, 30_000);
    const paint = Math.max(Number(line[1]), Number(line[2])) - spawned;
    if (entry !== undefined) return { paint, chat: Number.NaN };
    const chat = await app.waitFor(/^FLEETD_PERF chat words_epoch_ms=([\d.]+)/u, 30_000);
    return { paint, chat: Number(chat[1]) - spawned };
  } finally {
    await app.stop();
  }
};

/**
 * The app and the bare reference, alternately, so both see the runner in the same state. One untimed launch of each
 * first (a fresh runner's first launch fills the OS page cache: 5-8 s on CI), then RUNS of each.
 */
const firstPaint = async (): Promise<Launches & { coldApp: number }> => {
  const app: Array<{ paint: number; chat: number }> = [];
  const bare: Array<number> = [];
  for (let i = 0; i <= RUNS; i++) {
    app.push(await timeLaunch());
    bare.push((await timeLaunch(REFERENCE)).paint);
  }
  const timed = app.slice(1);
  return { coldApp: app[0]?.paint ?? Number.NaN, app: timed.map((t) => t.paint), chat: timed.map((t) => t.chat), bare: bare.slice(1) };
};

/** The start's lines of the report, for `paints` timed in `sets` sets. */
const startDetail = (paints: Launches & { coldApp: number }, sets: number) => ({
  firstPaintMs: `fastest of ${paints.app.length} warm launches${sets > 1 ? `, timed in ${sets} sets` : ""}: ${paints.app.map((p) => p.toFixed(0)).join(", ")} ms (the untimed first: ${paints.coldApp.toFixed(0)} ms)`,
  firstPaintRefMs: `the same for a bare Electron window with one line of text, launched alternately: ${paints.bare.map((p) => p.toFixed(0)).join(", ")} ms`,
  chatShownMs: `the same launches, until the chat-long fixture's chat shows its words: ${paints.chat.map((p) => p.toFixed(0)).join(", ")} ms`,
});

/** rAF timestamps while `during` runs. */
const frames = async (page: Page, during: () => Promise<unknown>): Promise<Array<number>> => {
  await page.evaluate(() => {
    const stamps: Array<number> = [];
    Object.assign(window, { __perfStamps: stamps, __perfRun: true });
    const tick = (t: number) => {
      stamps.push(t);
      if ((window as unknown as { __perfRun: boolean }).__perfRun) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await during();
  return page.evaluate(() => {
    const w = window as unknown as { __perfRun: boolean; __perfStamps: Array<number> };
    w.__perfRun = false;
    return w.__perfStamps;
  });
};

/** One read back through the chat from its newest message: the rAF rate while wheel-scrolling up for SCROLL_MS. */
const scrollOnce = async (page: Page, list: Locator) => {
  await sleep(1000);
  // The display's refresh interval, from an idle second of frames.
  const idle = await frames(page, () => sleep(1000));
  const refreshMs = quantile(idle.slice(1).map((t, i) => t - (idle[i] ?? t)), 0.5);
  const box = await list.boundingBox();
  if (box === null) throw new Error("the chat has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Upward travel only: a page of older messages landing above shifts scrollTop down by its height, which isn't scrolling.
  await list.evaluate((el) => {
    const travel = { up: 0, last: el.scrollTop };
    el.addEventListener("scroll", () => {
      travel.up += Math.max(0, travel.last - el.scrollTop);
      travel.last = el.scrollTop;
    });
    Object.assign(el, { __perfTravel: travel });
  });
  const stamps = await frames(page, async () => {
    const end = performance.now() + SCROLL_MS;
    while (performance.now() < end) {
      // Up: a chat opens at its newest message, and reading back is the scroll that renders (and pages in) older ones.
      await page.mouse.wheel(0, -240);
      await sleep(16);
    }
  });
  const moved = await list.evaluate((el) => (el as unknown as { __perfTravel: { up: number } }).__perfTravel.up);
  if (moved < 5_000) throw new Error(`the chat scrolled only ${moved}px; the measurement would not mean anything`);
  return { ...frameStats(stamps, refreshMs), refreshHz: 1000 / refreshMs, moved };
};

/**
 * An untimed first read back, then SCROLL_ROUNDS timed ones, each after reloading the window: a loaded page of older
 * messages stays loaded, and a round over them would time scrolling alone, not the paging in of a first read back.
 */
const scroll = async (page: Page, list: Locator) => {
  await scrollOnce(page, list);
  const rounds: Array<Awaited<ReturnType<typeof scrollOnce>>> = [];
  for (let i = 0; i < SCROLL_ROUNDS; i++) {
    // A reload reopens a chat read back at the same line (keptPlace.ts), which the page writes as it goes; each round
    // reads back from the newest message, so the place it writes is dropped after it (a later listener runs last).
    await page.evaluate(() => window.addEventListener("pagehide", () => localStorage.removeItem("fleetd.chatPlaces.v1")));
    await page.reload();
    rounds.push(await scrollOnce(page, (await openChat(page)).log));
  }
  return { fps: median(rounds.map((r) => r.fps)), rounds };
};

/**
 * The rAF rate while the lead's reply streams into a long chat: stream-in-long (fixtures/stream) on a window of its
 * own, reloaded for each round so its 1,500 messages arrive into the open chat and its reply streams again. Each delta
 * rebuilds the chat's rows, so a cost per message held shows here, as a date formatter made per message once did.
 */
const streaming = async () => {
  const app = launch({ debug: true, env: { FLEETD_FIXTURE: "stream-in-long" } });
  try {
    const port = await devtoolsPort(app);
    await app.waitFor(/^FLEETD_PERF launch /u, 30_000);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    try {
      const page = browser.contexts().flatMap((c) => c.pages()).find((p) => new URL(p.url()).pathname.endsWith("/index.html"));
      if (page === undefined) throw new Error("no app window over CDP");
      await openChat(page);
      // The untimed first round takes a fresh runner's cold start, and its rate counts for nothing, so only timed rounds
      // must fit the fixture's timeline: on main, a first round's renderer once stalled 12 s and it ended past the last delta.
      const once = async (timed: boolean) => {
        const reloaded = Date.now();
        await page.reload();
        await openChat(page);
        const opened = Date.now() - reloaded;
        if (timed && opened > STREAM_IN_LONG_ARRIVE_MS) throw new Error(`the chat took ${opened} ms to open, past its messages' arrival; the measurement would not mean anything`);
        await sleep(STREAM_IN_LONG_FROM_MS + 500 - opened);
        const stamps = await frames(page, () => sleep(STREAM_MS));
        const ended = Date.now() - reloaded;
        if (timed && ended > STREAM_IN_LONG_TO_MS) throw new Error(`the round ended ${ended} ms after the reload, past the reply's last delta; the measurement would not mean anything`);
        const gaps = stamps.slice(1).map((t, i) => t - (stamps[i] ?? t));
        return { fps: (gaps.length * 1000) / ((stamps.at(-1) ?? 0) - (stamps[0] ?? 0)), worstMs: Math.max(...gaps) };
      };
      await once(false);
      const rounds: Array<Awaited<ReturnType<typeof once>>> = [];
      for (let i = 0; i < STREAM_ROUNDS; i++) rounds.push(await once(true));
      return { fps: median(rounds.map((r) => r.fps)), rounds };
    } finally {
      await browser.close();
    }
  } finally {
    await app.stop();
  }
};

/** How long the window stands after its first chat shows before the first click: a person's first look at it. */
const OPEN_AFTER_MS = 3_000;
/** How long each open is recorded from its click: past the fixture's reads (OPEN_READ_MS) and its pictures'. */
const OPEN_SETTLE_MS = 1_200;

/** The sections of Settings › Bots › <bot> the app times (useSectionShown), each a `fleetd <name>` measure on its timeline. */
const BOT_SECTIONS = ["settings.bot.repos", "settings.bot.env", "settings.bot.computer", "settings.bot.ai", "settings.bot.agents_at_once"];

/** Billing's bot in the scroll-open fixture, as Settings › Bots names it: `<machine>/<project>`. */
const billingRef = (): string => {
  const fixture = JSON.parse(readFileSync(new URL("../fixtures/scroll-open.json", import.meta.url), "utf8")) as {
    frames: Array<{ t: string; snapshot?: { projects: Array<{ title: string; machineId: string; projectId: string }> } }>;
  };
  const billing = fixture.frames.find((f) => f.t === "snapshot")?.snapshot?.projects.find((p) => p.title === "billing");
  if (billing === undefined) throw new Error("the scroll-open fixture has no billing bot");
  return `${billing.machineId}/${billing.projectId}`;
};

/**
 * Settings › Bots › billing opened from the chat on screen, its machine taking MACHINE_READ_MS to answer: each section's
 * ms from opening until its data showed, as the app timed it. Given past the machine's answer, so a page that waits for
 * it reads as slow rather than failing.
 */
const botSettingsOpen = async (page: Page): Promise<Record<string, number>> => {
  await page.evaluate((hash) => {
    performance.clearMeasures();
    window.location.hash = hash;
  }, `#/settings/projects?for=${billingRef()}`);
  const shown = (names: string[]) => names.every((n) => performance.getEntriesByName(`fleetd ${n}`, "measure").length > 0);
  await page.waitForFunction(shown, BOT_SECTIONS, { timeout: MACHINE_READ_MS + 5_000 });
  return await page.evaluate((names) => Object.fromEntries(names.map((n) => [n, Math.round(performance.getEntriesByName(`fleetd ${n}`, "measure")[0]?.duration ?? Number.NaN)])), BOT_SECTIONS);
};

/**
 * Each of the scroll-open fixture's chats opened from the sidebar, as a hand clicks (no rest on the row first), every
 * frame recorded (perf/frames.ts): the first time (billing's long chat of pictures, never drawn, and checkout's, each
 * read taking a cloud round trip), then again. Counts the frames with no messages and the most anything moved.
 */
const chatOpens = async () => {
  const app = launch({ debug: true, env: { FLEETD_FIXTURE: "scroll-open" } });
  try {
    const port = await devtoolsPort(app);
    await app.waitFor(/^FLEETD_PERF launch /u, 30_000);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    try {
      const page = browser.contexts().flatMap((c) => c.pages()).find((p) => new URL(p.url()).pathname.endsWith("/index.html"));
      if (page === undefined) throw new Error("no app window over CDP");
      await openChat(page);
      await sleep(OPEN_AFTER_MS);
      const chats = (await page.evaluate(chatButtons)).map((c) => c.name);
      if (chats.length < 3) throw new Error(`the sidebar lists ${String(chats.length)} chats; the measurement would not mean anything`);
      let current = await page.evaluate(chatTitle);
      // From the chat on screen, the others first, then it: each opened from the one before.
      const order = [...chats.filter((c) => c !== current), ...chats.filter((c) => c === current)];
      const opens: Array<Open & { readonly again: boolean }> = [];
      for (const again of [false, true])
        for (const chat of order) {
          const { open } = await openFromSidebar(page, chat, current, { settleMs: OPEN_SETTLE_MS });
          if (open.firstMs < 0) throw new Error(`${chat} never showed its messages`);
          opens.push({ ...open, again });
          current = chat;
        }
      const sections = await botSettingsOpen(page);
      return { blank: opens.reduce((n, o) => n + o.blank, 0), moved: Math.max(...opens.map((o) => Math.max(o.movedPx, o.lastPx))), opens, sections };
    } finally {
      await browser.close();
    }
  } finally {
    await app.stop();
  }
};

/** A window typed in: its browser (traced), its page and the box that takes the keys. */
interface Typed {
  readonly browser: Browser;
  readonly page: Page;
  readonly box: Locator;
}

const typeRound = async ({ browser, page, box }: Typed, timed: boolean): Promise<KeyRound> => {
  await box.focus();
  const type = async () => {
    await page.keyboard.type(KEYS, { delay: 60 });
    await sleep(500);
  };
  if (!timed) {
    await type();
    await box.fill("");
    return { p95: Number.NaN, p50: Number.NaN, slow: 0, work: 0, thread: 0 };
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  const metrics = async () => new Map((await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
  const before = await metrics();
  const latencies = keyLatencies(await traced(browser, type));
  const after = await metrics();
  await cdp.detach();
  const perKey = (name: string) => {
    const seconds = (after.get(name) ?? Number.NaN) - (before.get(name) ?? Number.NaN);
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`invalid renderer ${name}`);
    return (seconds * 1000) / KEYS.length;
  };
  const work = perKey("ScriptDuration") + perKey("RecalcStyleDuration") + perKey("LayoutDuration");
  const thread = perKey("ThreadTime");
  await box.fill("");
  if (latencies.length < KEYS.length * 0.9) throw new Error(`the trace has ${latencies.length} key presses for ${KEYS.length} keys`);
  return { p95: quantile(latencies, 0.95), p50: quantile(latencies, 0.5), slow: latencies.filter((l) => l >= 16).length, work, thread };
};

/**
 * The chat's composer and the bare textarea (perf/reference keys.html), a round each in turn, so a runner's slow
 * spell lands on both: an untimed first round of each (it warms the composer up, as the untimed first launch does for
 * first paint), then KEY_ROUNDS of each.
 */
const keys = async (app: Typed, bare: Typed) => {
  await app.box.click();
  await bare.box.click();
  await typeRound(app, false);
  await typeRound(bare, false);
  const rounds: Array<KeyRound> = [];
  const bareRounds: Array<KeyRound> = [];
  for (let i = 0; i < KEY_ROUNDS; i++) {
    rounds.push(await typeRound(app, true));
    bareRounds.push(await typeRound(bare, true));
  }
  return { rounds, bareRounds };
};

const keyRounds = (rounds: ReadonlyArray<KeyRound>) => rounds.map((r) => `${r.p95.toFixed(1)}/${r.p50.toFixed(1)} (${r.slow})`).join(", ");

/** The bare textarea's window, on a DevTools port of its own. */
const bareKeys = async () => {
  const ref = launch({ entry: REFERENCE, debug: true, env: { FLEETD_REFERENCE: "keys" } });
  try {
    const port = await devtoolsPort(ref);
    await ref.waitFor(/^FLEETD_PERF launch /u, 30_000);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const page = browser.contexts().flatMap((c) => c.pages())[0];
    if (page === undefined) throw new Error("no reference window over CDP");
    return { ref, typed: { browser, page, box: page.getByLabel("Message") } };
  } catch (e) {
    await ref.stop();
    throw e;
  }
};

type Measured = { results: Partial<Results>; detail: Partial<Record<Metric, string>> };

/**
 * The app on the chat-long fixture with a DevTools port: `before` run on it once it has started, before anything
 * connects to that port, then `use` on its window's page over CDP.
 */
const withApp = async <T>(use: (browser: Browser, page: Page) => Promise<T>, before?: (app: Launched) => Promise<void>): Promise<T> => {
  const app = launch({ debug: true });
  try {
    const port = await devtoolsPort(app);
    await app.waitFor(/^FLEETD_PERF launch /u, 30_000);
    await before?.(app);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    try {
      const page = browser.contexts().flatMap((c) => c.pages()).find((p) => new URL(p.url()).pathname.endsWith("/index.html"));
      if (page === undefined) throw new Error("no app window over CDP");
      return await use(browser, page);
    } finally {
      await browser.close();
    }
  } finally {
    await app.stop();
  }
};

/**
 * The start, timed again once when a baseline is given and a gated start metric regressed past it: a fresh set pooled
 * with the first. The fastest launch already drops a slow one, but a slow spell can outlast a set, and a real
 * regression slows every launch of both.
 */
const startPart = async (baseline: Results | undefined): Promise<Measured> => {
  let paints = await firstPaint();
  let results: Partial<Results> = startTimes(paints);
  let sets = 1;
  if (baseline !== undefined && regressed(results, baseline).some((r) => START.includes(r.metric))) {
    console.log(`the start read ${results.firstPaintOverMs?.toFixed(0)} ms over bare Electron, ${results.chatOverMs?.toFixed(0)} ms before the chat; timing it again`);
    const again = await firstPaint();
    paints = { coldApp: paints.coldApp, app: [...paints.app, ...again.app], chat: [...paints.chat, ...again.chat], bare: [...paints.bare, ...again.bare] };
    results = startTimes(paints);
    sets = 2;
  }
  return {
    results,
    detail: {
      ...startDetail(paints, sets),
      firstPaintOverMs: "what the app adds to Electron's own start; CI gates this, not the runner-bound first paint",
      chatOverMs: "what the app adds before its chat reads, over Electron's own start; CI gates this",
    },
  };
};

const streamPart = async (): Promise<Measured> => {
  const streamed = await streaming();
  return {
    results: { streamFps: streamed.fps },
    detail: {
      streamFps: `the stream-in-long fixture's chat (1,550 messages) while a reply streams in at 10 deltas a second; median of ${streamed.rounds.length} rounds of ${STREAM_MS / 1000} s from a reload, fps (worst frame): ${streamed.rounds.map((r) => `${r.fps.toFixed(1)} (${r.worstMs.toFixed(0)} ms)`).join(", ")}`,
    },
  };
};

const openPart = async (): Promise<Measured> => {
  const opened = await chatOpens();
  return {
    results: { chatOpenBlankFrames: opened.blank, chatOpenMovedPx: opened.moved, botSettingsShownMs: Math.max(...Object.values(opened.sections)) },
    detail: {
      chatOpenBlankFrames: `summed over the scroll-open fixture's chats opened from the sidebar, first then again (first frame with messages, ms; blank frames): ${opened.opens.map((o) => `${o.chat}${o.again ? " again" : ""} ${String(o.firstMs)} (${String(o.blank)})`).join(", ")}`,
      chatOpenMovedPx: `the most anything on screen moved from an open's first frame with messages, px (the last message): ${opened.opens.map((o) => `${o.chat}${o.again ? " again" : ""} ${String(o.movedPx)} (${String(o.lastPx)})`).join(", ")}`,
      botSettingsShownMs: `Settings › Bots › billing opened from its chat, its machine answering after ${String(MACHINE_READ_MS)} ms; the slowest of its sections, ms from opening until its data showed: ${Object.entries(opened.sections).map(([n, ms]) => `${n.replace("settings.bot.", "")} ${String(ms)}`).join(", ")}`,
    },
  };
};

/** Idle memory, read after IDLE_MS on a fresh launch with nothing connected to it yet, then scrolling in the same window. */
const scrollPart = (): Promise<Measured> => {
  const samples: Array<Memory> = [];
  const idle = async (app: Launched) => {
    await sleep(IDLE_MS);
    for (let i = 0; i < 3; i++) {
      samples.push(app.memory());
      await sleep(1000);
    }
  };
  return withApp(async (_browser, page) => {
    const scrolled = await scroll(page, (await openChat(page)).log);
    return {
      results: { idleMemoryMb: median(samples.map((m) => m.uniqueMb)), idleRssMb: median(samples.map((m) => m.rssMb)), scrollFps: scrolled.fps },
      detail: {
        idleRssMb: "summed RSS of the same processes; counts the shared Electron pages once per process, never gated",
        idleMemoryMb: `${process.platform === "linux" ? "PSS" : "physical footprint"} summed over all ${samples[0]?.processes ?? 0} processes read (${[...new Set(samples[0]?.kinds ?? [])].join(", ")}) after ${IDLE_MS / 1000} s idle`,
        scrollFps: `the chat-long fixture's chat; median of ${scrolled.rounds.length} rounds of ${SCROLL_MS / 1000} s from a reload, fps (long frames, px): ${scrolled.rounds.map((r) => `${r.fps.toFixed(1)} (${(r.dropped * 100).toFixed(1)}%, ${(r.moved / 1000).toFixed(0)}k)`).join(", ")}; display ${scrolled.rounds[0]?.refreshHz.toFixed(0) ?? "?"} Hz`,
      },
    };
  }, idle);
};

/**
 * The composer typed in turn with the bare textarea, on a chat read back once from its newest message first: the state
 * scrolling leaves it in, where the keys were typed when one launch measured both (the chat's rows are the DOM a
 * style rule over the page, like #2250's :has(), has to match on each key).
 */
const keysPart = (): Promise<Measured> =>
  withApp(async (browser, page) => {
    await scrollOnce(page, (await openChat(page)).log);
    const typedApp = { browser, page, box: (await openChat(page)).composer };
    const bare = await bareKeys();
    try {
      const typed = await keys(typedApp, bare.typed);
      return {
        results: keyTimes(typed),
        detail: {
          keyP95Ms: `the chat's composer; EventLatency, key press to presentation; median of ${typed.rounds.length} rounds of ${KEYS.length} keys, p95/p50 (keys at 16 ms or more): ${keyRounds(typed.rounds)} ms`,
          keyRefP50Ms: `p50 of a bare textarea's key presses in a bare Electron window, a round each in turn with the composer; p95/p50: ${keyRounds(typed.bareRounds)} ms`,
          keyCpuPercent: `script + style + layout / bare renderer CPU, ms per key by pair: ${typed.rounds.map((round, index) => `${round.work.toFixed(2)}/${typed.bareRounds[index]?.thread.toFixed(2)}`).join(", ")}`,
        },
      };
    } finally {
      await bare.typed.browser.close();
      await bare.ref.stop();
    }
  });

const PART_RUNS: Record<Part, (baseline: Results | undefined) => Promise<Measured>> = { start: startPart, open: openPart, stream: streamPart, scroll: scrollPart, keys: keysPart };

/** The regressions among the metrics `results` has: a run of some parts measures only theirs. */
const regressed = (results: Partial<Results>, baseline: Results) => regressions(results as Results, baseline).filter((r) => results[r.metric] !== undefined);

const main = async () => {
  const baseline = flags.baseline === undefined ? undefined : (JSON.parse(readFileSync(flags.baseline, "utf8")) as Results);
  // A fresh runner's first launch fills the OS page cache (5-8 s on CI): the start's own untimed launch takes it, and
  // a run that begins with another part launches once, untimed, first.
  if (parts[0] !== "start") await timeLaunch();
  let results: Partial<Results> = {};
  let detail: Partial<Record<Metric, string>> = {};
  for (const part of parts) {
    const began = Date.now();
    const measured = await PART_RUNS[part](baseline);
    results = { ...results, ...measured.results };
    detail = { ...detail, ...measured.detail };
    console.log(`${part}: ${((Date.now() - began) / 1000).toFixed(0)} s`);
  }

  const electron = `Electron ${electronVersion()}`;
  const header = `fleetd desktop budgets: ${os.platform()} ${os.arch()}, ${os.cpus()[0]?.model.trim() ?? "unknown cpu"}, ${electron}`;
  const rows = METRICS.flatMap((metric) => {
    const rule = RULES[metric];
    const value = results[metric];
    if (value === undefined) return [];
    const ok = withinBudget(metric, value);
    // Frame rates to a tenth: 56.7 fps misses a budget of 57, and printed whole it would read 57 next to MISS.
    const shown = metric === "keyP95Ms" || metric === "keyRefP50Ms" || metric === "keyCpuPercent" || metric === "scrollFps" || metric === "streamFps" ? value.toFixed(1) : value.toFixed(0);
    const gate = rule.limit !== undefined ? `budget ${rule.higher ? "≥" : "<"} ${rule.limit} ${rule.unit}` : rule.regress !== undefined ? "CI regression" : "information";
    const verdict = ok === undefined ? "    " : ok ? "ok  " : "MISS";
    return [{ ok, line: `  ${rule.label.padEnd(19)} ${`${shown} ${rule.unit}`.padStart(8)}   ${gate.padEnd(17)} ${verdict}  ${detail[metric] ?? ""}` }];
  });
  const definitions = [
    "  first paint: from spawning the app until its window is shown and has painted its first content (the later of ready-to-show and FCP)",
    "  chat shown: from spawning the app until the chat it opens on shows its words: three rows, none still waiting for the markdown parser, and the composer",
    "  idle memory: deduplicated memory summed over every app process after 10 s idle: PSS on Linux, physical footprint (Activity Monitor's Memory) on macOS",
    "  chat scroll: requestAnimationFrame rate while wheel-scrolling back through the chat",
    "  chat streaming: requestAnimationFrame rate while a reply from the lead streams into a long chat",
    "  chat open: a chat clicked in the sidebar, every frame from the click: frames drawn without its messages, and how far anything moved once they were on",
    `  keypress to screen: Chromium's EventLatency per key press, from the OS input timestamp to the presentation of the frame that shows it${process.platform === "linux" && process.env["WAYLAND_DISPLAY"] === undefined ? " (on X11/Xvfb, presentation is the swap, with no wait for a display's vsync)" : ""}`,
  ];
  const report = [`${header}; ${parts.join(", ")}`, ...rows.map((r) => r.line), ...definitions].join("\n");
  console.log(report);
  if (flags.json !== undefined) writeFileSync(flags.json, `${JSON.stringify(results, null, 2)}\n`);

  let failed = false;
  if (baseline !== undefined) {
    const worse = regressed(results, baseline);
    for (const r of worse) {
      const by = RULES[r.metric].scaledBy;
      const scaled = by === undefined ? "" : `, ${baseline[r.metric]} at ${RULES[by].label} ${baseline[by]} ms scaled to this runner's ${results[by]?.toFixed(1) ?? "?"}`;
      console.log(`REGRESSION ${RULES[r.metric].label}: ${r.value.toFixed(1)} past ${r.limit.toFixed(1)} (baseline ${r.base.toFixed(1)}${scaled})`);
    }
    failed ||= worse.length > 0;
    if (worse.length === 0) console.log(`no regression from ${flags.baseline}`);
  }
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary !== undefined) appendFileSync(summary, `### Desktop budgets: ${parts.join(", ")}\n\n\`\`\`\n${report}\n\`\`\`\n`);
  process.exitCode = failed ? 1 : 0;
};

const electronVersion = () => (JSON.parse(readFileSync(new URL("../node_modules/electron/package.json", import.meta.url), "utf8")) as { version: string }).version;

await main();
