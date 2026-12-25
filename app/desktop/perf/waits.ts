// The waits a person has inside the web app, timed click by click in Google Chrome against a made-up workspace that
// answers late: `node perf/waits.ts --dir <out/web of a build>` after `pnpm build:web` and `pnpm fixtures`. Run it on
// two builds for a before and an after.
//   node perf/waits.ts [--dir out/web] [--rtt 45] [--runs 3] [--mbit 0] [--up 0] [--loss 0] [--rest 0] [--only settings,pages,panel,history,menu,pr,prnow,approve,attach,mention,dead,nogithub,search] [--old-hub] [--shot <path prefix>] [--dark]
// Every file and every answer waits --rtt; GitHub's reads in pr_get, pr_files and pr_diff wait GITHUB on top, kept for
// the next read as the workspace keeps them. --old-hub: a workspace without names_get that reads a pull request's files
// after its detail. --up: the line's speed for what the app sends, in Mbit/s; --loss: the share of frames, in percent, held
// back as a lost packet holds them, with all behind them. --rest: how long the pointer rests on what it presses first. A step's time runs from the press to the
// frame its words are on screen; `calls` counts what it asked. `search` types into Find and the palette at a person's
// pace and gives each key's time, median and slowest twentieth, until the results are those of what it typed, or more.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromium, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { hitText, marksOf, parseWords } from "../../../fleetd/src/hub/chat/find_rules.ts";

const desktopDir = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : (args[at + 1] ?? fallback);
};
const WEB = path.resolve(arg("dir", path.join(desktopDir, "out", "web")));
const RTT = Number(arg("rtt", "45"));
const RUNS = Number(arg("runs", "3"));
const ONLY = arg("only", "settings,pages,panel,history,menu,pr,prnow,approve,attach,mention,dead,nogithub,search").split(",");
/** The line's speed in Mbit/s; 0, no limit. */
const MBIT = Number(arg("mbit", "0"));
const UP = Number(arg("up", "0"));
const LOSS = Number(arg("loss", "0")) / 100;
const REST = Number(arg("rest", "0"));
const OLD_HUB = args.includes("--old-hub");
const SHOT = arg("shot", "");
/** How long GitHub takes for a pull request's detail and for its files, and the workspace to carry an approval out. */
const GITHUB = { detail: 520, files: 380 };
const APPROVE = 900;
/** What a hub takes to search a chat of 200,000 messages (fleetd/bench/chat-find.ts), for each letter typed, and how long a person takes between keys. */
const FIND = { hub: 10, key: 140 };
/**
 * What a file's calls took fleetd cloud on 24 December 2026: each piece, a put, and each kept piece the put reads back
 * (a 3 MB picture in six pieces and a put took 7.4 s, its first piece and the rest in one put 2.0 s, one put 1.1 s).
 */
const FILE_CALLS = { piece: 650, put: 900, kept: 450 };
/** A lost packet is sent again after about this long. */
const LOST_MS = 300;
/** An order's own read carries its whole record: 1,330 KB for 137 orders and 138 agents on a seeded workspace (test/hub_seed.ts). */
const ORDER_BYTES = 9000;
/** The pull request whose repository the workspace can't read. */
const NO_GITHUB = 230;
/** The approval the workspace refuses. */
const REFUSED = "Q124";
const ORIGIN = "https://standin.test";

interface Outcome { readonly ok: boolean; readonly output?: unknown; readonly error?: Record<string, unknown> }
interface Fixture {
  readonly now: string;
  readonly frames: readonly ({ readonly t: string } & Record<string, unknown>)[];
  readonly calls: readonly { readonly tool: string; readonly input?: unknown; readonly outcome: Outcome }[];
}
const load = (name: string) => JSON.parse(fs.readFileSync(path.join(desktopDir, "fixtures", `${name}.json`), "utf8")) as Fixture;

/** As fixture.ts matches a call's input: every field of `part` in `whole`. */
const matches = (part: unknown, whole: unknown): boolean => {
  if (part === null || typeof part !== "object") return Object.is(part, whole);
  if (whole === null || typeof whole !== "object") return false;
  if (Array.isArray(part)) return Array.isArray(whole) && part.length === whole.length && part.every((p, i) => matches(p, whole[i]));
  return Object.entries(part).every(([k, v]) => k in whole && matches(v, (whole as Record<string, unknown>)[k]));
};

const BOT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const CHAT = `#/project/${BOT.machineId}/${BOT.projectId}`;
const ok = (output: unknown): Outcome => ({ ok: true, output });
/** A call's input: only the fields the made-up workspace reads. */
interface Input { readonly taskId?: string; readonly workstreamId?: string; readonly number?: number; readonly requestId?: string; readonly ids?: readonly string[]; readonly uploadId?: string; readonly dataB64?: string; readonly words?: string; readonly limit?: number }

/** History: 50 rows a page, each naming an agent and an order the board no longer has. */
const EVENTS = Array.from({ length: 50 }, (_, i) => ({
  seq: 900 - i, at: new Date(Date.parse("2026-10-18T09:00:00Z") - i * 600_000).toISOString(), type: "task.completed", ...BOT,
  summary: `T${7000 + i} completed: T${7100 + i} and W${8000 + i} are done`, data: { taskId: `T${7000 + i}`, workstreamId: `W${8000 + i}`, title: `Past work ${i}` },
}));

/** What the made-up workspace answers itself, over the fixture's: with its wait past the round trip. */
const github = () => {
  const read = new Map<string, Promise<void>>();
  const once = (key: string, ms: number) => {
    let at = read.get(key);
    if (at === undefined) read.set(key, (at = new Promise((r) => setTimeout(r, ms))));
    return at;
  };
  return {
    detail: (n: number) => once(`detail ${n}`, GITHUB.detail),
    files: async (n: number) => {
      const detail = once(`detail ${n}`, GITHUB.detail);
      if (OLD_HUB) await detail;
      await Promise.all([detail, once(`files ${n}`, GITHUB.files)]);
    },
  };
};
const FILE = { path: "src/pay.ts", status: "modified", additions: 2, deletions: 1, diffLines: 4 };
const DIFF = { lines: [{ kind: "hunk", text: "@@ -1,2 +1,3 @@" }, { kind: "del", old: 1, text: "charge(order);" }, { kind: "add", new: 1, text: "if (order.paid) return;" }, { kind: "add", new: 2, text: "charge(order);" }], total: 4 };

/** A picture of about 3 MB that a browser draws: 1000 by 1000 pixels, kept uncompressed. */
const picture = () => {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([size, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(1000, 0);
  head.writeUInt32BE(1000, 4);
  head.set([8, 2], 8);
  const rows = Buffer.alloc(3001 * 1000, 120);
  for (let y = 0; y < 1000; y++) rows[y * 3001] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows, { level: 0 })), chunk("IEND", Buffer.alloc(0))]);
};

interface Ask { readonly tool: string; readonly input: Input; readonly at: number }

/** The line to a made-up workspace: `dead` once what is open stops answering without closing; each new link, as it is dialled and as its first frames land. */
class Line {
  opened = 0;
  dead = 0;
  dialled: number[] = [];
  ready: number[] = [];
}

function workspace(fixture: Fixture, asked: Ask[], line: Line, only: string) {
  const gh = github();
  let kept = 0;
  const chat = fixture.calls
    .filter((c) => c.tool === "chat_history" && matches({ projectRef: BOT }, c.input))
    .flatMap((c) => (c.outcome.output as { messages: readonly { messageId: string; seq: number; author: string; createdAt: string; text: string }[] }).messages)
    .sort((a, b) => b.seq - a.seq);
  chat.push({ messageId: "m-first", seq: 0, author: "human", createdAt: "2026-06-01T09:00:00.000Z", text: "The quokka stays on the landing page" });
  const found = (tool: string, input: Input) => fixture.calls.find((c) => c.tool === tool && (c.input === undefined || matches(c.input, input)))?.outcome;
  const answer = async (tool: string, input: Input): Promise<Outcome> => {
    if (tool === "names_get" && !OLD_HUB) return ok({ names: (input.ids ?? []).map((id) => ({ id, projectRef: BOT, title: `Past work ${id}` })) });
    if (tool === "task_get" && /^T7\d{3}$/u.test(input.taskId ?? "")) return ok({ task: { taskId: input.taskId, projectRef: BOT, title: `Past work ${input.taskId}`, kind: "write", state: "done" } });
    if (tool === "order_get" && /^W8\d{3}$/u.test(input.workstreamId ?? "")) return ok({ order: { workstreamId: input.workstreamId, projectRef: BOT, title: `Past work ${input.workstreamId}`, state: "done", record: "x".repeat(ORDER_BYTES) } });
    if (tool === "attachment_part") {
      await new Promise((r) => setTimeout(r, FILE_CALLS.piece));
      kept++;
      return ok({ uploadId: "up-1" });
    }
    if (tool === "attachment_put") {
      await new Promise((r) => setTimeout(r, FILE_CALLS.put + kept * FILE_CALLS.kept));
      kept = 0;
      return ok({ attachmentId: "F900", bytes: 3_000_000 });
    }
    if (tool === "chat_mentions") return ok({ bots: [{ ...BOT, title: "Billing" }], people: [] });
    if (only === "nogithub" && (tool === "pr_files" || tool === "pr_diff")) return { ok: false, error: { code: "failed", message: "GitHub isn't connected: an admin connects it in Connections." } };
    if (tool === "chat_find" || tool === "workspace_find") {
      await new Promise((r) => setTimeout(r, FIND.hub));
      const terms = parseWords(input.words ?? "");
      const all = chat.filter((m) => terms.every((t) => marksOf(m.text, [t]).length > 0));
      const hits = all.slice(0, input.limit ?? 20).map((m) => ({ messageId: m.messageId, seq: m.seq, author: m.author, createdAt: m.createdAt, ...hitText(m.text, [], terms) }));
      return ok(tool === "chat_find" ? { hits, more: all.length > hits.length, count: all.length } : { reports: [], files: [], messages: hits.map((hit) => ({ projectRef: BOT, hit })) });
    }
    if (tool === "events_list") return ok({ events: EVENTS, more: false });
    if (tool === "pr_get") await gh.detail(input.number ?? 0);
    if (tool === "pr_files" || tool === "pr_diff") {
      await gh.files(input.number ?? 0);
      return ok(tool === "pr_files" ? { files: [FILE], total: 1 } : DIFF);
    }
    if (tool === "approval_answer") {
      await new Promise((r) => setTimeout(r, APPROVE));
      if (input.requestId === REFUSED) return { ok: false, error: { code: "conflict", message: "The computer it runs on is off." } };
      return ok({ request: { requestId: input.requestId, kind: "approval", projectRef: BOT, state: "approved", text: "", createdAt: fixture.now } });
    }
    if (tool === "pr_list") {
      // The showcase lists a pull request once per story beat; a workspace lists it once.
      const out = found(tool, input);
      const prs = (out?.output as { prs: { repo: string; number: number }[] } | undefined)?.prs ?? [];
      return ok({ ...(out?.output as object), prs: prs.filter((p, i) => prs.findIndex((q) => q.repo === p.repo && q.number === p.number) === i) });
    }
    return found(tool, input) ?? { ok: false, error: { code: "not_found", message: `no answer for ${tool}` } };
  };
  return async (ws: WebSocketRoute) => {
    const link = ++line.opened;
    const dead = () => link <= line.dead;
    line.dialled.push(performance.now());
    // The connection, its encryption and its upgrade: a round trip each.
    await new Promise((r) => setTimeout(r, 3 * RTT));
    // A round trip late, and after what is already on the line.
    let free = 0;
    let upFree = 0;
    const send = (frame: object) => {
      const text = JSON.stringify(frame);
      const now = performance.now();
      free = Math.max(free, now) + (MBIT === 0 ? 0 : (text.length * 8) / (MBIT * 1000)) + (Math.random() < LOSS ? LOST_MS : 0);
      setTimeout(() => {
        if (dead()) return;
        if (line.ready.length < link) line.ready.push(performance.now());
        try { ws.send(text); } catch { /* closed */ }
      }, free - now + RTT);
    };
    const replay = () => {
      for (const frame of fixture.frames) {
        if (frame.t === "snapshot") send({ t: "snapshot", ...(frame["snapshot"] as object) });
        else if (frame.t === "event") send({ t: "event", ...(frame["event"] as object) });
        else if (frame.t === "live") send({ t: "live", ...(frame["frame"] as object) });
      }
    };
    const ready = () => send({ t: "ready", protocol: 1, features: ["chat_mentions", "chat_find_pins", "workspace_find", ...(OLD_HUB ? [] : ["names"])] });
    ready();
    replay();
    let early: "auth" | "snapshot" | "none" = "auth";
    ws.onMessage((data) => {
      const now = performance.now();
      upFree = Math.max(upFree, now) + (UP === 0 ? 0 : (data.length * 8) / (UP * 1000));
      // In order, once the line has carried it.
      if (upFree > now) setTimeout(() => { heard(data); }, upFree - now);
      else heard(data);
    });
    const heard = (data: string | Buffer) => {
      if (dead()) return;
      const frame = JSON.parse(String(data)) as { t: string; id?: string; tool?: string; input?: Input };
      const was = early;
      early = was === "auth" && frame.t === "auth" ? "snapshot" : "none";
      if ((was === "auth" && frame.t === "auth") || (was === "snapshot" && frame.t === "snapshot")) return;
      if (frame.t === "auth") ready();
      else if (frame.t === "snapshot") replay();
      else if (frame.t === "ping") send({ t: "pong" });
      else if (frame.t === "call") {
        asked.push({ tool: frame.tool ?? "", input: frame.input ?? {}, at: Date.now() });
        void answer(frame.tool ?? "", frame.input ?? {}).then((out) => send(out.ok ? { t: "result", id: frame.id, output: out.output } : { t: "error", id: frame.id, ...out.error }));
      }
    };
  };
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const TEAMS = ["Perf", "Shop", "Studio", "Lab"].map((name, i) => ({ id: `team_${i}`, name, url: `${ORIGIN}/${name}` }));

const errors = new Set<string>();
const browser = await chromium.launch({ channel: "chrome" });

async function open(fixture: string, hash: string, teams = 1, width = 1360, only = "") {
  const context = await browser.newContext({ viewport: { width, height: 860 }, deviceScaleFactor: SHOT === "" ? 1 : 2, serviceWorkers: "block", colorScheme: args.includes("--dark") ? "dark" : "light" });
  const asked: Ask[] = [];
  const line = new Line();
  const data = load(fixture);
  await context.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    await new Promise((r) => setTimeout(r, RTT));
    if (url.pathname === "/web/session") return route.fulfill({ json: { email: "perf@example.com", teams: TEAMS.slice(0, teams) } });
    const file = path.join(WEB, path.normalize(url.pathname));
    const at = file.startsWith(WEB) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
    if (at === null && /^\/(t|web)\//u.test(url.pathname)) return route.fulfill({ status: 404, json: { code: "not_found", message: "Not in the stand-in." } });
    const from = at ?? path.join(WEB, "index.html");
    return route.fulfill({ body: fs.readFileSync(from), contentType: TYPES[path.extname(from)] ?? "application/octet-stream" });
  });
  await context.routeWebSocket(/\/t\/team_\d+\/app/u, workspace(data, asked, line, only));
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (e) => void errors.add(e.message.slice(0, 400)));
  await page.goto(`${ORIGIN}/${hash}`);
  // Everything the app loads by itself once idle has loaded: what is timed is what a person's press waits for.
  await page.waitForFunction(() => (document.querySelector('[aria-label="Conversation with the bot"]')?.textContent.length ?? 0) > 40, undefined, { timeout: 20_000 });
  await page.waitForTimeout(1200);
  return { page, asked, line, close: () => context.close() };
}

/** What a step waits for: every one of `words` inside `within` with `heading` as its title, and nothing of it busy unless `partly`. */
interface Goal { readonly step: string; readonly within: string; readonly heading?: string; readonly words?: readonly string[]; readonly partly?: boolean }
interface Took { readonly shown: number | null; readonly last: number; readonly calls: number }
const took = new Map<string, Took[]>();

/** From the press in `act` to the first frame each goal holds, and to the last time its words changed in the `watch` ms after. */
async function time(page: Page, asked: Ask[], act: () => Promise<unknown>, goals: readonly Goal[], watch = 1600 + 12 * RTT + (LOSS > 0 ? 1500 : 0)) {
  await page.evaluate(({ goals, watch }) => {
    const w = window as unknown as { __wait: Promise<{ shown: number | null; last: number }[]> };
    let from = 0;
    const press = () => (from ||= performance.now());
    for (const kind of ["pointerdown", "keydown", "hashchange", "change"]) window.addEventListener(kind, press, { capture: true, once: true });
    w.__wait = new Promise((resolve) => {
      const seen = goals.map(() => ({ shown: null as number | null, last: 0, was: "" }));
      const frame = () => {
        if (from > 0) {
          const now = performance.now() - from;
          goals.forEach((goal, i) => {
            const at = [...document.querySelectorAll<HTMLElement>(goal.within)];
            const text = at.map((e) => e.innerText).join("\n");
            const it = seen[i];
            if (it === undefined) return;
            if (text !== it.was) { it.was = text; it.last = now; }
            const busy = goal.partly !== true && at.some((e) => e.matches("[aria-busy=true]") || e.querySelector("[aria-busy=true]") !== null);
            const titled = goal.heading === undefined || at.some((e) => [...e.querySelectorAll<HTMLElement>("h1, h2")].some((h) => h.innerText === goal.heading));
            if (it.shown === null && at.length > 0 && !busy && titled && (goal.words ?? []).every((word) => text.includes(word))) it.shown = now;
          });
          if (now > watch) return resolve(seen.map(({ shown, last }) => ({ shown, last })));
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
  }, { goals, watch });
  const before = asked.length;
  await act();
  const out = await page.evaluate(() => (window as unknown as { __wait: Promise<{ shown: number | null; last: number }[]> }).__wait);
  goals.forEach(({ step }, i) => {
    const it = out[i];
    if (it !== undefined) took.set(step, [...(took.get(step) ?? []), { ...it, calls: asked.length - before }]);
  });
}

/** A mouse that comes from elsewhere and presses after --rest: at 0, no rest over the button for a read-ahead to use. */
const press = async (page: Page, at: Locator) => {
  await at.waitFor();
  // What just came can still be swapped for its next state: null then, asked again.
  let box = await at.boundingBox();
  for (let i = 0; box === null && i < 100; i++) { await page.waitForTimeout(20); box = await at.boundingBox(); }
  if (box === null) throw new Error("not on screen");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  if (REST > 0) await page.waitForTimeout(REST);
  await page.mouse.down();
  await page.mouse.up();
};
const shot = async (page: Page, name: string) => {
  if (SHOT !== "") await page.screenshot({ path: `${SHOT}-${name}.png` });
};
/** Until a row stays where it is: on a slow line, lists that come later still push it down, and a press would miss it. */
const settled = async (page: Page, at: Locator) => {
  await at.waitFor();
  for (let was = "", same = 0; same < 5; ) {
    await page.waitForTimeout(50 + RTT / 2);
    const now = JSON.stringify(await at.boundingBox());
    same = now === was ? same + 1 : 0;
    was = now;
  }
};
/** Each key's time until the results are those of what is typed by then, or of more: the words marked in them say which. */
const keys = new Map<string, number[]>();
async function typed(page: Page, step: string, within: string, word: string) {
  await page.evaluate(({ within, word }) => {
    const w = window as unknown as { __keys: Promise<number[]> };
    w.__keys = new Promise((resolve) => {
      const at: number[] = [];
      const took: number[] = [];
      window.addEventListener("keydown", () => at.push(performance.now()), { capture: true });
      const frame = () => {
        const marks = [...document.querySelectorAll<HTMLElement>(`${within} [role=option] mark`)].map((m) => m.innerText.toLowerCase());
        const shown = Math.max(0, ...marks.filter((m) => word.startsWith(m)).map((m) => m.length));
        for (let i = 0; i < Math.min(shown, at.length); i++) took[i] ??= performance.now() - (at[i] ?? 0);
        // One letter finds everything, so the palette asks from the second.
        if (at.length >= word.length && took[word.length - 1] !== undefined) resolve(took.slice(1));
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
  }, { within, word });
  await page.keyboard.type(word, { delay: FIND.key });
  keys.set(step, [...(keys.get(step) ?? []), ...(await page.evaluate(() => (window as unknown as { __keys: Promise<number[]> }).__keys))]);
}

const go = (page: Page, hash: string) => page.evaluate((h) => void (location.hash = h), hash);

const suites: Record<string, () => Promise<void>> = {
  async settings() {
    const { page, asked, close } = await open("showcase-hero", CHAT);
    await go(page, "#/settings/general");
    await page.waitForTimeout(800);
    for (const heading of ["Account", "Memory", "AI & models", "People", "Connections", "Machines", "Audit log"])
      await time(page, asked, () => press(page, page.getByRole("dialog").getByRole("button", { name: heading, exact: true })), [{ step: `Settings ${heading}`, within: "[role=dialog]", heading }], 900);
    await shot(page, "settings");
    await close();
  },
  async pages() {
    const { page, asked, close } = await open("showcase-hero", CHAT);
    await time(page, asked, () => go(page, "#/factory"), [{ step: "Factory", within: "main" }]);
    await go(page, CHAT);
    await page.waitForTimeout(300);
    await time(page, asked, () => press(page, page.getByRole("button", { name: "New bot" }).first()), [{ step: "New bot", within: "[role=dialog]", partly: true }]);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    await time(page, asked, () => press(page, page.locator("[data-opens=connections]")), [{ step: "Connections", within: "[role=dialog]", partly: true }]);
    await shot(page, "connections");
    await close();
  },
  async panel() {
    // Narrow enough that the panel is closed until it is asked for.
    const { page, asked, close } = await open("showcase-hero", CHAT, 1, 900);
    await time(page, asked, () => press(page, page.locator("[data-opens=panel]")), [{ step: "Side panel", within: "#project-panel", words: ["query.ts"], partly: true }]);
    await shot(page, "panel");
    await close();
  },
  async history() {
    const { page, asked, close } = await open("showcase-hero", CHAT);
    const rows = (step: string, words: readonly string[]): Goal => ({ step, within: "#project-panel", words, partly: true });
    await time(page, asked, () => go(page, `${CHAT}/activity`), [rows("History, its rows", ["Agent finished"]), rows("History, its names", ["Past work T7100", "Past work W8000"])], 3000);
    await shot(page, "history");
    await close();
  },
  async menu() {
    const { page, asked, close } = await open("showcase-hero", CHAT, 4);
    const menu = page.locator("[data-opens=hubs]");
    await time(page, asked, () => press(page, menu), [{ step: "Workspace menu, first", within: "[role=menu]" }]);
    await shot(page, "menu");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    await time(page, asked, () => press(page, menu), [{ step: "Workspace menu, again", within: "[role=menu]" }]);
    await close();
  },
  async pr() {
    const { page, asked, close } = await open("showcase-hero", `${CHAT}/prs`);
    const row = (n: number) => page.locator(`#project-panel a[data-pr="${String(n)}"]`).first();
    const pr = (step: string, words: readonly string[], partly = false): Goal => ({ step, within: "[data-screen^='prs.detail']", words, partly });
    await settled(page, row(229));
    const opened = time(page, asked, () => press(page, row(229)), [pr("PR opens, what is known", ["Search filters by price range", "Written by"], true), pr("PR opens, all of it", ["Search filters by price range", "Checks"])]);
    if (SHOT !== "") { await page.waitForTimeout(200); await shot(page, "pr-opening"); }
    await opened;
    await shot(page, "pr");
    const changes = ["charge(order);"];
    await time(page, asked, () => press(page, page.locator("[data-changes]")), [pr("PR Changes tab", changes)]);
    await shot(page, "pr-changes");
    await press(page, page.getByRole("button", { name: "All pull requests" }));
    await page.waitForTimeout(500);
    await time(page, asked, () => press(page, row(230)), [pr("Next PR, Changes open: what is known", ["Checkout buttons in German"], true), pr("Next PR, Changes open: its changes", changes)]);
    await press(page, page.getByRole("button", { name: "All pull requests" }));
    await page.waitForTimeout(500);
    await time(page, asked, () => press(page, row(229)), [pr("PR opens, again", changes)]);
    await close();
  },
  async prnow() {
    // Changes pressed the moment the pull request has shown, not after a look at it.
    const { page, asked, close } = await open("showcase-hero", `${CHAT}/prs`);
    const row = page.locator('#project-panel a[data-pr="229"]').first();
    await settled(page, row);
    await press(page, row);
    await page.waitForFunction(() => document.querySelector("[data-screen^='prs.detail']")?.querySelector("[aria-busy=true]") === null);
    await time(page, asked, () => press(page, page.locator("[data-changes]")), [{ step: "PR Changes tab, at once", within: "[data-screen^='prs.detail']", words: ["charge(order);"] }]);
    await close();
  },
  async approve() {
    const { page, asked, close } = await open("inline-asks", CHAT);
    const answer = async (id: string, step: string) => {
      const card = page.locator(`[data-request=${id}]`).first();
      await card.scrollIntoViewIfNeeded();
      await page.waitForTimeout(700);
      const within = `[data-request=${id}]`;
      const approve = card.getByRole("button", { name: /^Approve/u });
      const sure = card.getByRole("button", { name: "Yes, run it" });
      // One that can't be undone asks again first: what is timed is the press that sends it.
      if (id === REFUSED) { await approve.click(); await page.waitForTimeout(300); }
      const answered = time(page, asked, () => press(page, id === REFUSED ? sure : approve), [{ step, within, words: [id === REFUSED ? "Not approved" : "Approved"], partly: true }], 1800);
      if (SHOT !== "") { await page.waitForTimeout(400); await shot(page, `approve-${id}-sent`); }
      await answered;
      await shot(page, `approve-${id}-done`);
      return (await card.innerText()).replace(/\s+/gu, " ");
    };
    const gave = await answer("Q119", "Approve");
    if (!gave.includes("Approved")) throw new Error(`an approval that went through must stay given: ${gave}`);
    const refused = await answer(REFUSED, "Approve, refused");
    if (refused.includes("Approved") || !refused.includes("Approve")) throw new Error(`a refused approval must be open again: ${refused}`);
    await close();
  },
  async attach() {
    const { page, asked, close } = await open("showcase-hero", CHAT);
    const file = { name: "photo.png", mimeType: "image/png", buffer: picture() };
    await time(page, asked, () => page.locator("input[type=file]").first().setInputFiles(file), [{ step: "3 MB picture attached", within: "[data-composer] [data-attached]:not([data-uploading]):not(:has([aria-label^='Try ']))", partly: true }], UP > 0 ? 60_000 : 12_000);
    await shot(page, "attach");
    await close();
  },
  async mention() {
    const { page, asked, close } = await open("showcase-hero", CHAT);
    await press(page, page.locator("[data-composer] textarea"));
    await page.waitForTimeout(400);
    await time(page, asked, () => page.keyboard.press("@"), [{ step: "@ list, first", within: "[data-mention-picker]", words: ["Billing"] }]);
    await shot(page, "mention");
    await close();
  },
  async dead() {
    const { page, line, close } = await open("showcase-hero", CHAT);
    const back = async () => {
      const at = performance.now();
      const links = line.opened;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForTimeout(8000);
      return { at, links, dialled: line.dialled[links], ready: line.ready[links] };
    };
    // A good link, however late it answers, is kept.
    const good = await back();
    took.set("Good link, window back: links dialled", [...(took.get("Good link, window back: links dialled") ?? []), { shown: 0, last: 0, calls: line.opened - good.links }]);
    line.dead = line.opened;
    const lost = await back();
    const ms = (t: number | undefined) => (t === undefined ? null : t - lost.at);
    for (const [step, t] of [["Dead link, window back: noticed", lost.dialled], ["Dead link, window back: live again", lost.ready]] as const)
      took.set(step, [...(took.get(step) ?? []), { shown: ms(t), last: ms(t) ?? 0, calls: line.opened - lost.links }]);
    await close();
  },
  async search() {
    // Words of the messages the chat opens with, and one said only long ago.
    for (const [kind, words] of [["", ["receipt", "pricing", "checkout", "headline"]], [", long ago", ["quokka"]]] as const)
      for (const word of words)
        for (const [name, chord, within] of [["Find", "Control+f", "[data-find]"], ["Palette", "Control+k", "[role=dialog]"]] as const) {
          const { page, close } = await open("chat-long", CHAT);
          await page.keyboard.press(chord);
          await page.locator(`${within} input`).waitFor();
          await page.waitForTimeout(500);
          await typed(page, `${name}${kind}`, within, word);
          await shot(page, `${name.toLowerCase()}-${word}`);
          await close();
        }
  },
  async nogithub() {
    const { page, asked, close } = await open("showcase-hero", `${CHAT}/prs`, 1, 1360, "nogithub");
    const row = page.locator(`#project-panel a[data-pr="${String(NO_GITHUB)}"]`).first();
    await settled(page, row);
    await press(page, row);
    await page.waitForTimeout(1500);
    await time(page, asked, () => press(page, page.locator("[data-changes]")), [{ step: "Changes, GitHub not connected", within: "[data-screen^='prs.detail']", words: ["Couldn’t load the changed files."], partly: true }], 6000);
    await shot(page, "nogithub");
    await close();
  },
};

for (let run = 0; run < RUNS; run++) await Promise.all(ONLY.map(async (name) => { await suites[name]?.(); }));
await browser.close();
for (const error of errors) console.log(`page error: ${error}`);

const mid = (xs: readonly (number | null)[]) => {
  const at = [...xs].map((x) => x ?? Infinity).sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
  return Number.isFinite(at) ? String(Math.round(at)) : "never";
};
console.log(`${WEB}, ${UP > 0 ? `${String(UP)} Mbit/s up, ` : ""}${LOSS > 0 ? `${String(LOSS * 100)}% lost, ` : ""}${OLD_HUB ? "a workspace without names_get" : "a workspace with names_get"}, ${String(RTT)} ms a round trip, ${String(RUNS)} runs, ${String(REST)} ms over it first: median ms shown / last change, calls`);
for (const [step, runs] of took) console.log(`${step.padEnd(38)} ${mid(runs.map((r) => r.shown)).padStart(6)} / ${mid(runs.map((r) => r.last)).padStart(5)}  ${mid(runs.map((r) => r.calls)).padStart(4)}`);
const at = (xs: readonly number[], share: number) => String(Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * share))] ?? NaN));
for (const [step, times] of keys) console.log(`${step.padEnd(38)} each key's results: ${at(times, 0.5)} ms at the median, ${at(times, 0.95)} for the slowest twentieth, ${String(times.length)} keys`);
