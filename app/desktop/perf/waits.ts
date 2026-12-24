// The waits a person has inside the web app, timed click by click in Google Chrome against a made-up workspace that
// answers late: `node perf/waits.ts --dir <out/web of a build>` after `pnpm build:web` and `pnpm fixtures`. Run it on
// two builds for a before and an after.
//   node perf/waits.ts [--dir out/web] [--rtt 45] [--runs 3] [--mbit 0] [--rest 0] [--only settings,pages,panel,history,menu,pr,approve] [--old-hub] [--shot <path prefix>] [--dark]
// Every file and every answer waits --rtt; GitHub's reads in pr_get, pr_files and pr_diff wait GITHUB on top, kept for
// the next read as the workspace keeps them. --old-hub: a workspace without names_get that reads a pull request's files
// after its detail. --rest: how long the pointer rests on what it presses first. A step's time runs from the press to the
// frame its words are on screen; `calls` counts what it asked.
import fs from "node:fs";
import path from "node:path";
import { chromium, type Locator, type Page, type WebSocketRoute } from "@playwright/test";

const desktopDir = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : (args[at + 1] ?? fallback);
};
const WEB = path.resolve(arg("dir", path.join(desktopDir, "out", "web")));
const RTT = Number(arg("rtt", "45"));
const RUNS = Number(arg("runs", "3"));
const ONLY = arg("only", "settings,pages,panel,history,menu,pr,approve").split(",");
/** The line's speed in Mbit/s; 0, no limit. */
const MBIT = Number(arg("mbit", "0"));
const REST = Number(arg("rest", "0"));
const OLD_HUB = args.includes("--old-hub");
const SHOT = arg("shot", "");
/** How long GitHub takes for a pull request's detail and for its files, and the workspace to carry an approval out. */
const GITHUB = { detail: 520, files: 380 };
const APPROVE = 900;
/** An order's own read carries its whole record: 1,330 KB for 137 orders and 138 agents on a seeded workspace (test/hub_seed.ts). */
const ORDER_BYTES = 9000;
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
interface Input { readonly taskId?: string; readonly workstreamId?: string; readonly number?: number; readonly requestId?: string; readonly ids?: readonly string[] }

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

interface Ask { readonly tool: string; readonly input: Input; readonly at: number }

function workspace(fixture: Fixture, asked: Ask[]) {
  const gh = github();
  const found = (tool: string, input: Input) => fixture.calls.find((c) => c.tool === tool && (c.input === undefined || matches(c.input, input)))?.outcome;
  const answer = async (tool: string, input: Input): Promise<Outcome> => {
    if (tool === "names_get" && !OLD_HUB) return ok({ names: (input.ids ?? []).map((id) => ({ id, projectRef: BOT, title: `Past work ${id}` })) });
    if (tool === "task_get" && /^T7\d{3}$/u.test(input.taskId ?? "")) return ok({ task: { taskId: input.taskId, projectRef: BOT, title: `Past work ${input.taskId}`, kind: "write", state: "done" } });
    if (tool === "order_get" && /^W8\d{3}$/u.test(input.workstreamId ?? "")) return ok({ order: { workstreamId: input.workstreamId, projectRef: BOT, title: `Past work ${input.workstreamId}`, state: "done", record: "x".repeat(ORDER_BYTES) } });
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
  return (ws: WebSocketRoute) => {
    // A round trip late, and after what is already on the line.
    let free = 0;
    const send = (frame: object) => {
      const text = JSON.stringify(frame);
      const now = performance.now();
      free = Math.max(free, now) + (MBIT === 0 ? 0 : (text.length * 8) / (MBIT * 1000));
      setTimeout(() => { try { ws.send(text); } catch { /* closed */ } }, free - now + RTT);
    };
    const replay = () => {
      for (const frame of fixture.frames) {
        if (frame.t === "snapshot") send({ t: "snapshot", ...(frame["snapshot"] as object) });
        else if (frame.t === "event") send({ t: "event", ...(frame["event"] as object) });
        else if (frame.t === "live") send({ t: "live", ...(frame["frame"] as object) });
      }
    };
    const ready = () => send({ t: "ready", protocol: 1, features: OLD_HUB ? [] : ["names"] });
    ready();
    replay();
    let early: "auth" | "snapshot" | "none" = "auth";
    ws.onMessage((data) => {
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
    });
  };
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const TEAMS = ["Perf", "Shop", "Studio", "Lab"].map((name, i) => ({ id: `team_${i}`, name, url: `${ORIGIN}/${name}` }));

const errors = new Set<string>();
const browser = await chromium.launch({ channel: "chrome" });

async function open(fixture: string, hash: string, teams = 1, width = 1360) {
  const context = await browser.newContext({ viewport: { width, height: 860 }, deviceScaleFactor: SHOT === "" ? 1 : 2, serviceWorkers: "block", colorScheme: args.includes("--dark") ? "dark" : "light" });
  const asked: Ask[] = [];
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
  await context.routeWebSocket(/\/t\/team_\d+\/app/u, workspace(data, asked));
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => void errors.add(e.message.slice(0, 400)));
  await page.goto(`${ORIGIN}/${hash}`);
  // Everything the app loads by itself once idle has loaded: what is timed is what a person's press waits for.
  await page.waitForFunction(() => (document.querySelector('[aria-label="Conversation with the bot"]')?.textContent.length ?? 0) > 40, undefined, { timeout: 20_000 });
  await page.waitForTimeout(1200);
  return { page, asked, close: () => context.close() };
}

/** What a step waits for: every one of `words` inside `within` with `heading` as its title, and nothing of it busy unless `partly`. */
interface Goal { readonly step: string; readonly within: string; readonly heading?: string; readonly words?: readonly string[]; readonly partly?: boolean }
interface Took { readonly shown: number | null; readonly last: number; readonly calls: number }
const took = new Map<string, Took[]>();

/** From the press in `act` to the first frame each goal holds, and to the last time its words changed in the `watch` ms after. */
async function time(page: Page, asked: Ask[], act: () => Promise<unknown>, goals: readonly Goal[], watch = 1600) {
  await page.evaluate(({ goals, watch }) => {
    const w = window as unknown as { __wait: Promise<{ shown: number | null; last: number }[]> };
    let from = 0;
    const press = () => (from ||= performance.now());
    for (const kind of ["pointerdown", "keydown", "hashchange"]) window.addEventListener(kind, press, { capture: true, once: true });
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
  const box = await at.boundingBox();
  if (box === null) throw new Error("not on screen");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  if (REST > 0) await page.waitForTimeout(REST);
  await page.mouse.down();
  await page.mouse.up();
};
const shot = async (page: Page, name: string) => {
  if (SHOT !== "") await page.screenshot({ path: `${SHOT}-${name}.png` });
};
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
    await row(229).waitFor();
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
};

for (let run = 0; run < RUNS; run++) await Promise.all(ONLY.map(async (name) => { await suites[name]?.(); }));
await browser.close();
for (const error of errors) console.log(`page error: ${error}`);

const mid = (xs: readonly (number | null)[]) => {
  const at = [...xs].map((x) => x ?? Infinity).sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
  return Number.isFinite(at) ? String(Math.round(at)) : "never";
};
console.log(`${WEB}, ${OLD_HUB ? "a workspace without names_get" : "a workspace with names_get"}, ${String(RTT)} ms a round trip, ${String(RUNS)} runs, ${String(REST)} ms over it first: median ms shown / last change, calls`);
for (const [step, runs] of took) console.log(`${step.padEnd(38)} ${mid(runs.map((r) => r.shown)).padStart(6)} / ${mid(runs.map((r) => r.last)).padStart(5)}  ${mid(runs.map((r) => r.calls)).padStart(4)}`);
