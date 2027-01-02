// What a masked replay sends, and when: `node perf/replay.ts` after `pnpm build:web` and `pnpm fixtures`.
// Opens the built web app in Google Chrome against a stand-in for fleetd's cloud and one for PostHog, which answers
// here and keeps every request, and fails when
//   - a self-hosted workspace, a person who hasn't answered, a no, a chat with an open request, a screen outside the
//     list, Stop or the usage switch lets a replay's request out, or the recorder load before a yes;
//   - a word of what the page shows, or of its attributes, stands in what was sent, from a chat, Settings, Factory and
//     Time full of made-up names, code and secrets.
//   node perf/replay.ts [--shots <folder>] [--dump <file>]
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { chromium, type Page } from "@playwright/test";
import { WebSocketServer } from "ws";

const desktopDir = path.resolve(import.meta.dirname, "..");
const webDir = path.join(desktopDir, "out", "web");
const args = process.argv.slice(2);
const arg = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);

/** Everything here is made up. Each piece would be easy to tell in what is sent. */
const PLANTED = {
  person: "Quillon Marsterby", bot: "zanzibar-ledger", repo: "marsterby/zanzibar-ledger", file: "src/vaultkeeper/oubliette.rs",
  secret: "sk-made-up-7Yq2LhV0pXw9", mail: "quillon@marsterby.example", place: "https://intra.marsterby.example/board?token=xyzzy81", language: "oublang",
  code: "plughWaldo", typed: "grault", draft: "corgeflump", alt: "thudpicture",
};
const TEXT = [
  `Hello ${PLANTED.person}, **${PLANTED.repo}** is ready. See [${PLANTED.bot} board](${PLANTED.place} "${PLANTED.alt}") or mail ${PLANTED.mail}.`,
  "", `## ${PLANTED.bot} plan`, "", `- [x] Rotate \`${PLANTED.secret}\``, `- [ ] Open \`${PLANTED.file}\``, "",
  "```" + PLANTED.language, `fn ${PLANTED.code}() { let key = "${PLANTED.secret}"; }`, "```", "",
  "```ts", `const ${PLANTED.code} = "${PLANTED.secret}"; // ${PLANTED.file}`, "```", "",
  `| Who | What |`, `| --- | --- |`, `| ${PLANTED.person} | ${PLANTED.place} |`, "", `![${PLANTED.alt}](${PLANTED.place})`,
].join("\n");

type Frame = { t: string } & Record<string, unknown>;
type Fixture = { frames: Frame[]; calls: Array<{ tool: string; input?: unknown; outcome: { ok: true; output: unknown } | { ok: false; error: Record<string, unknown> } }> };
const readFixture = (name: string) => JSON.parse(fs.readFileSync(path.join(desktopDir, "fixtures", `${name}.json`), "utf8")) as Fixture;
const fixture = readFixture("chat-waiting");
fixture.calls.push(...readFixture("factory-busy").calls);
const snapshot = fixture.frames[0]?.["snapshot"] as { projects: Array<Record<string, unknown>>; chats: Array<Record<string, unknown>> };
const [project] = snapshot.projects;
if (project === undefined) throw new Error("the fixture has no bot");
Object.assign(project, { title: PLANTED.bot, workspaceRoot: `/home/quillon/${PLANTED.bot}` });
const at = { machineId: project["machineId"] as string, projectId: project["projectId"] as string };
const CHAT = `#/project/${at.machineId}/${at.projectId}`;
for (const call of fixture.calls) {
  if (call.tool !== "chat_history" || !call.outcome.ok) continue;
  const { messages } = call.outcome.output as { messages: Array<Record<string, unknown>> };
  const last = messages.findLast((m) => m["author"] === "lead" && (m["projectRef"] as { projectId?: string }).projectId === at.projectId);
  if (last !== undefined) last["text"] = TEXT;
}

const matches = (part: unknown, whole: unknown): boolean => {
  if (part === null || typeof part !== "object") return Object.is(part, whole);
  if (whole === null || typeof whole !== "object") return false;
  return Object.entries(part).every(([k, v]) => k in whole && matches(v, (whole as Record<string, unknown>)[k]));
};

/** A workspace as a case starts it, and what its app asked of it. */
interface Cloud { readonly origin: string; readonly calls: string[]; answer: string | undefined; close: () => void }
const GRANT = {
  host: "https://eu.i.posthog.com", token: `phc_${"0".repeat(43)}`,
  distinctId: "10000000-0000-4000-8000-000000000001", workspaceId: "20000000-0000-4000-8000-000000000002", test: true,
};
interface Start { grant: boolean; answer?: string; open?: boolean }
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };

const serve = async (start: Start): Promise<Cloud> => {
  const cloud = { origin: "", calls: [] as string[], answer: start.answer, close: () => {} };
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname === "/web/session") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return void res.end(JSON.stringify({ email: PLANTED.mail, teams: [{ id: "team_check", name: "Marsterby Works", url: cloud.origin }] }));
    }
    if (pathname.startsWith("/t/") || pathname.startsWith("/web/")) return void res.writeHead(404, { "content-type": "application/json" }).end("{}");
    const asset = path.join(webDir, path.normalize(pathname));
    const file = asset.startsWith(webDir) && fs.existsSync(asset) && fs.statSync(asset).isFile() ? asset : path.join(webDir, "index.html");
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(fs.readFileSync(file));
  });
  const state = {
    projectRef: at, lastSeq: 1, lastMessageAt: "2026-10-19T09:02:47.195Z", leadWorking: false, needsYou: start.open === true,
    ...(start.open === true ? { openItems: [{ kind: "command_approval", messageId: "m1" }] } : {}),
  };
  const ours = (value: unknown) => (value as { projectRef?: { projectId?: string } } | undefined)?.projectRef?.projectId === at.projectId;
  new WebSocketServer({ server }).on("connection", (ws) => {
    const send = (frame: object) => ws.send(JSON.stringify(frame));
    const replay = () => send({ t: "snapshot", ...snapshot, chats: snapshot.chats.map((chat) => (ours(chat) ? state : chat)) });
    send({ t: "ready", protocol: 1, features: ["metrics"], ...(start.grant ? { analytics: GRANT } : {}) });
    replay();
    ws.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString("utf8")) as { t: string; id?: string; tool?: string; input?: { answer?: string } };
      if (frame.t === "snapshot") replay();
      if (frame.t === "ping") send({ t: "pong" });
      if (frame.t !== "call") return;
      const tool = frame.tool ?? "";
      cloud.calls.push(tool);
      if (tool.startsWith("replay_answer") && start.grant) {
        if (tool === "replay_answer_set") cloud.answer = frame.input?.answer;
        return send({ t: "result", id: frame.id, output: cloud.answer === undefined ? {} : { answer: cloud.answer } });
      }
      const answer = fixture.calls.find((c) => c.tool === tool && (c.input === undefined || matches(c.input, frame.input)));
      if (answer === undefined) send({ t: "error", id: frame.id, code: "not_found", message: `no answer for ${tool}` });
      else if (!answer.outcome.ok) send({ t: "error", id: frame.id, ...answer.outcome.error });
      else send({ t: "result", id: frame.id, output: tool === "chat_history" && ours(frame.input) ? { ...(answer.outcome.output as object), state } : answer.outcome.output });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cloud.origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
  cloud.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return cloud;
};

const failures: string[] = [];
type Check = (what: string, ok: boolean) => void;

interface Snapshot { properties: { $session_id: string; $snapshot_data: Array<{ type: number; data: { href?: string } }> } }
interface Case { check: Check; cloud: Cloud; page: Page; replays: Snapshot[]; raw: string[]; asked: string[]; loaded: string[]; question: ReturnType<Page["locator"]> }

const browser = await chromium.launch({ channel: "chrome" });
const run = async (name: string, start: Start, body: (c: Case) => Promise<void>) => {
  const cloud = await serve(start);
  const said = [`\n${name}`];
  const check: Check = (what, ok) => {
    said.push(`${ok ? "ok  " : "FAIL"} ${what}`);
    if (!ok) failures.push(`${name}: ${what}`);
  };
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  const page = await context.newPage();
  const c: Case = { check, cloud, page, replays: [], raw: [], asked: [], loaded: [], question: page.locator('[data-banner="replays"]') };
  page.on("request", (request) => c.loaded.push(new URL(request.url()).pathname));
  await context.route((url) => url.origin !== cloud.origin, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (url.pathname.startsWith("/s/") || url.pathname.startsWith("/array/")) c.asked.push(url.pathname);
    if (url.pathname.startsWith("/s/") && request.method() === "POST") {
      const json = gunzipSync(request.postDataBuffer() ?? Buffer.alloc(0)).toString("utf8");
      c.raw.push(json);
      c.replays.push(...(JSON.parse(json) as Snapshot[]));
    }
    await route.fulfill({ status: 200, headers, contentType: "application/json", body: url.pathname.startsWith("/array/") ? '{"sessionRecording":{"endpoint":"/s/"}}' : "{}" });
  });
  try {
    await page.goto(`${cloud.origin}/${CHAT}`);
    await page.waitForFunction((word) => document.querySelector('[data-screen="chat"]')?.textContent.includes(word), PLANTED.code, { timeout: 20_000 });
    await body(c);
  } catch (error) {
    check(error instanceof Error ? error.message : String(error), false);
    await page.screenshot({ path: path.join(process.env["TMPDIR"] ?? "/tmp", "replay-check-failed.png") });
  }
  await context.close();
  cloud.close();
  console.log(said.join("\n"));
};
const recorder = (c: Case) => c.loaded.some((file) => /\/recorder-/u.test(file) || /\/appReplay-/u.test(file));
/** Long enough for the question's code, a recorder and its first part. */
const quiet = (page: Page) => page.waitForTimeout(7_000);
const go = async (page: Page, hash: string, screen: string) => {
  await page.evaluate((to) => (location.hash = to), hash);
  await page.waitForSelector(screen, { timeout: 10_000 });
};
const sent = async (c: Case, screen: string) => {
  const until = Date.now() + 15_000;
  const has = () => c.replays.some((s) => s.properties.$snapshot_data.some((e) => e.type === 4 && e.data.href === `https://app.fleetd.dev/${screen}`));
  while (!has() && Date.now() < until) await c.page.waitForTimeout(100);
  return has();
};
const shots = arg("shots");
const shoot = async (page: Page, name: string) => {
  if (shots === undefined) return;
  for (const theme of ["light", "dark"] as const)
    for (const [size, width, height] of [["desktop", 1280, 800], ["tablet", 820, 1180], ["phone", 390, 844]] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(shots, `${name}-${size}-${theme}.png`) });
    }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });
};

await Promise.all([
run("A self-hosted workspace", { grant: false }, async (c) => {
  const { check, cloud } = c;
  await quiet(c.page);
  check("asks nothing", (await c.question.count()) === 0 && !cloud.calls.some((tool) => tool.startsWith("replay_")));
  check("sends nothing and loads nothing of a replay", c.asked.length === 0 && !recorder(c));
  await go(c.page, "#/settings/general", '[data-screen="settings.general"]');
  check("has no setting for it", (await c.page.getByText("Share masked replays").count()) === 0);
}),

run("Before an answer, then a no", { grant: true }, async (c) => {
  const { check, cloud } = c;
  await c.question.waitFor({ timeout: 15_000 });
  await shoot(c.page, "question");
  await quiet(c.page);
  check("nothing is sent or loaded before an answer", c.asked.length === 0 && !recorder(c));
  await c.question.getByRole("button", { name: "No thanks" }).click();
  await c.question.waitFor({ state: "detached" });
  await quiet(c.page);
  check("nothing is sent or loaded after a no", cloud.answer === "no" && c.asked.length === 0 && !recorder(c));
  await c.page.reload();
  await c.page.waitForSelector('[data-screen="chat"]');
  await quiet(c.page);
  check("it isn't asked again", (await c.question.count()) === 0 && c.asked.length === 0);
}),

run("A yes, with a request open in the chat", { grant: true, answer: "yes", open: true }, async (c) => {
  const { check } = c;
  await quiet(c.page);
  check("nothing is sent from that chat", c.asked.length === 0 && !recorder(c));
}),

run("A yes", { grant: true }, async (c) => {
  const { check, cloud, page } = c;
  await c.question.getByRole("button", { name: "Allow" }).click({ timeout: 15_000 });
  check("the chat is recorded", await sent(c, "chat"));
  const words = new Set<string>();
  /** Every word the page holds: its text, titles, labels, addresses, ids and any other attribute. */
  const collect = async () => {
    for (const word of await page.evaluate(() => {
      const found: string[] = [document.title, location.href];
      for (const element of document.body.querySelectorAll("*")) {
        for (const { value } of element.attributes) found.push(value);
        for (const child of element.childNodes) if (child.nodeType === Node.TEXT_NODE) found.push(child.textContent ?? "");
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) found.push(element.value);
      }
      return found.flatMap((text) => text.split(/[^\p{L}\p{N}_-]+/u)).filter((word) => word.length > 4);
    })) words.add(word);
  };
  await collect();
  const composer = page.locator("[data-composer] textarea");
  await composer.click();
  await composer.pressSequentially(`${PLANTED.typed} ${PLANTED.draft} ${PLANTED.secret}`);
  await collect();
  const before = c.replays.length;
  await page.waitForTimeout(5_500);
  check("typing is recorded too", c.replays.length > before);

  for (const [hash, marker] of [["#/settings/vault", '[data-screen^="settings.vault"]'], ["#/settings/accounts", '[data-sheet="settings"]'], ["#/screens", '[data-screen^="screens"]']] as const) {
    await go(page, hash, marker);
    await page.waitForTimeout(500);
    const left = c.replays.length;
    await page.mouse.move(300, 300);
    await page.mouse.move(500, 400);
    await page.waitForTimeout(6_000);
    check(`nothing is sent from ${hash}`, c.replays.length === left);
  }
  for (const [hash, marker, name] of [["#/factory", '[data-screen^="factory"]', "factory"], ["#/factory/time", '[data-screen^="time"]', "time"], ["#/settings/general", '[data-screen="settings.general"]', "settings/general"]] as const) {
    await go(page, hash, marker);
    await page.mouse.move(320, 300);
    check(`${name} is recorded`, await sent(c, name));
    await collect();
  }
  await shoot(page, "settings");
  await page.mouse.move(400, 420);
  const sharing = page.getByRole("switch", { name: "Share masked replays" });
  // Count starts in the page, at the click. Playwright can still be aiming at the switch when a part
  // goes out, or see a request after the click that the page started before it.
  const starts = await sharing.evaluateHandle((toggle) => {
    const requests = { clicked: false, count: 0 };
    toggle.addEventListener("click", () => { requests.clicked = true; }, { capture: true, once: true });
    const send = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (requests.clicked && (url.pathname.startsWith("/s/") || url.pathname.startsWith("/array/"))) requests.count++;
      return send(input, init);
    };
    return requests;
  });
  await sharing.click();
  await page.mouse.move(520, 300);
  await quiet(page);
  const { clicked, count } = await starts.jsonValue();
  check("Stop ends it at once", clicked && count === 0 && cloud.answer === "no");
  await sharing.click();
  await page.waitForTimeout(1_000);
  await page.mouse.move(420, 300);
  const was = c.asked.length;
  for (let i = 0; i < 100 && c.asked.length === was; i++) await page.waitForTimeout(100);
  check("switching it on again records again", c.asked.length > was && (await starts.jsonValue()).count > count);
  await page.getByRole("switch", { name: "Share usage and errors" }).click();
  await page.waitForTimeout(300);
  const off = c.asked.length;
  await quiet(page);
  check("turning off usage and errors ends it too", c.asked.length === off);

  const all = c.raw.join("\n");
  const dump = arg("dump");
  if (dump !== undefined) fs.writeFileSync(dump, all);
  for (const [what, value] of Object.entries(PLANTED)) check(`the ${what} isn't in what was sent`, !all.toLowerCase().includes(value.toLowerCase()));
  // The app's own stylesheets and the names of tags, attributes and fields are the same for everyone.
  const css = fs.readdirSync(path.join(webDir, "assets")).filter((file) => file.endsWith(".css")).map((file) => fs.readFileSync(path.join(webDir, "assets", file), "utf8")).join("\n");
  const body = all.replace(/"_cssText":"(?:[^"\\]|\\.)*"/gu, "").replace(/"href":"https:\/\/app\.fleetd\.dev\/(?:chat|factory|time|settings\/general)"/gu, "").replace(/"[\w$-]+":/gu, "");
  const leaked = [...words].filter((word) => body.includes(word) && !css.includes(word) && !/^\d+(?:px)?$/u.test(word));
  check(`none of the page's ${String(words.size)} words is in what was sent${leaked.length === 0 ? "" : `: ${leaked.slice(0, 30).join(" ")}`}`, words.size > 300 && leaked.length === 0);
  const ids = new Set(c.replays.map((s) => s.properties.$session_id));
  check("one session names them all", ids.size <= 2);
  console.log(`${String(c.raw.length)} parts, ${String(Math.round(all.length / 1024))} KB of JSON`);
}),
]);

await browser.close();
if (failures.length > 0) {
  console.error(`\n${String(failures.length)} failed`);
  process.exit(1);
}
process.exit(0);
