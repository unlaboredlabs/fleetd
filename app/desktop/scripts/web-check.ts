// `pnpm build:web` ends with this: the web app's bundle (out/web) holds nothing of Electron or Node (a module Vite left
// out for the browser leaves its stub, `__vite-browser-external`) and loads nothing from another origin, which the
// cloud's CSP ('self') would refuse anyway. And its first load, the files index.html names (vite.web.config.ts), comes
// in one wave and stays within its budget, with nothing in it the first chat doesn't draw. And the page opens: loaded
// once in headless Chromium, it draws into #root with no error thrown. Fails with what it found.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { gzipSync } from "node:zlib";

const dir = path.join(import.meta.dirname, "..", "out", "web");
const FORBIDDEN: ReadonlyArray<readonly [RegExp, string]> = [
  [/__vite-browser-external/u, "a Node module left out for the browser"],
  [/require\(["']electron["']\)|from\s*["']electron["']/u, "Electron"],
  [/<script[^>]+src=["']https?:/u, "a script from another origin"],
  [/<link[^>]+href=["']https?:/u, "a style or preload from another origin"],
];

/**
 * The first chat's load's budget, gzip (level 9) of every file index.html names for a signed-in page (its own and the
 * signed-in <template>'s, scripts/preloadChunks.ts): 641 KB / 47 files when set (W701), down from 827 KB / 50 files
 * in 3-4 waves; 613 KB / 34 once the side panel loaded after the chat, 441 KB / 28 once the fonts' everyday cut, the
 * markdown parser and the chat's cards of other screens came after it too, 373 KB / 29 once the hub's frames and the
 * session were read without zod and Medium and SemiBold came after the chat (W793), 383 KB / 22 once the app's shared
 * modules came as one chunk and the icons chunk held only the first chat's (scripts/firstLoadChunks.ts), 359 KB / 20
 * once New bot's flow, Get started's model and the chart card came after the chat, 366 KB / 23 with the page's first
 * script (src/web/first.ts) and the error reports (shared/errorReport.ts), 390 KB / 21 by December, 381 KB / 18 once
 * toasts, dialogs, right-click menus and checkboxes came on use (the first chat draws none open), and the overlays it
 * does draw and the page's modules later chunks share came as a file each (scripts/firstLoadChunks.ts). A change that
 * needs more moves what the first chat doesn't draw out of it (a chunk loaded on use, or once the chat has shown:
 * ui/lib/idle.ts), rather than raising these.
 */
const FIRST_LOAD_KB = 390;
const FIRST_LOAD_FILES = 32;
/**
 * The sign-in page's (signed out: the gate), the same way: 360 KB / 21 files while it downloaded the whole app too (the
 * launch sweep's Lighthouse 80 on a phone), 257 KB / 23 once only the gate and its faces came, the app's files in their
 * <template>. Its entry still holds the web shell the app starts (main.tsx imports it), the next thing to move out.
 */
const SIGNED_OUT_KB = 265;
const SIGNED_OUT_FILES = 26;
/** Chunks and files that load on use or once the chat has shown, never with either first load. */
const NOT_FIRST: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Settings(Screen|Sheet)-/u, "Settings, loaded once the chat has shown"],
  [/^(core|engine-javascript|typescript|tsx|javascript)-/u, "Shiki, loaded once the chat has painted"],
  [/^libsodium/u, "libsodium, loaded on the first secret"],
  [/^(ProjectPanel|panes|ChecklistPane)-[\w-]+\.js$/u, "the side panel, loaded once the chat has shown"],
  [/-(more|latin)-[\w-]+\.woff2$/u, "a font's symbols or extended Latin, loaded when the text uses them"],
  [/^MarkdownBody-[\w-]+\.js$/u, "the markdown parser, loaded once the chat has shown its plain words"],
  [/^GeistMono-/u, "the mono font, loaded when code or an id shows"],
  [/^(ToastList|DialogPanel|ContextMenuPanel|SignInForm|Choice)-[\w-]+\.js$/u, "a toast, dialog, right-click menu or checkbox, loaded on use or once the chat has shown"],
  [/^(Replays|recorder|appReplay)-[\w-]+\.js$/u, "masked replays, whose question comes once the chat has shown and whose recorder after a yes"],
];
/** Each case: its <template>, what it draws first (named, or it comes a wave later), and what it never loads first. */
const CASES = [
  {
    name: "the first chat (signed in)",
    template: "fleetd-signed-in",
    kb: FIRST_LOAD_KB,
    files: FIRST_LOAD_FILES,
    first: [
      [/^main-[\w-]+\.js$/u, "the app"],
      [/^Geist-Regular-basic-[\w-]+\.woff2$/u, "the text's font"],
    ],
    never: [
      [/^Geist-(Medium|SemiBold)-/u, "Geist's Medium and SemiBold, added once the chat has shown (ui/laterFonts.ts)"],
      [/^Gate-[\w-]+\.js$/u, "the gate, which a signed-in page never draws"],
    ],
  },
  {
    name: "the sign-in page (signed out)",
    template: "fleetd-signed-out",
    kb: SIGNED_OUT_KB,
    files: SIGNED_OUT_FILES,
    first: [
      [/^Gate-[\w-]+\.js$/u, "the gate"],
      [/^Geist-Regular-basic-[\w-]+\.woff2$/u, "the text's font"],
      [/^Geist-(Medium|SemiBold)-basic-[\w-]+\.woff2$/u, "the gate's title and box's faces (main.tsx's addLaterFonts)"],
    ],
    never: [[/^main-[\w-]+\.js$/u, "the app, which the gate doesn't draw"]],
  },
] as const satisfies ReadonlyArray<{ first: ReadonlyArray<readonly [RegExp, string]>; never: ReadonlyArray<readonly [RegExp, string]> } & Record<string, unknown>>;

const found: string[] = [];
const walk = (at: string): void => {
  for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
    const file = path.join(at, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.(js|html|css)$/u.test(entry.name)) {
      const text = fs.readFileSync(file, "utf8");
      for (const [pattern, what] of FORBIDDEN) if (pattern.test(text)) found.push(`${path.relative(dir, file)}: ${what}`);
    }
  }
};
if (!fs.existsSync(path.join(dir, "index.html"))) {
  console.error("out/web/index.html is missing: run vite build -c vite.web.config.ts first");
  process.exit(1);
}
walk(dir);
// Each chunk parses as a module, as the browser parses it before anything runs: a chunk that exports a name it never
// declares (a bundler's slip over a chunk group: scripts/firstLoadChunks.ts) leaves the page blank, budget or not.
const parse = spawnSync(
  process.execPath,
  [
    "--experimental-vm-modules",
    "--no-warnings",
    "--input-type=module",
    "-e",
    `import fs from "node:fs"; import vm from "node:vm";
     for (const file of process.argv.slice(1)) {
       try { new vm.SourceTextModule(fs.readFileSync(file, "utf8")); } catch (e) { console.log(file + ": " + e.message); }
     }`,
    ...fs.readdirSync(path.join(dir, "assets")).filter((f) => f.endsWith(".js")).map((f) => path.join(dir, "assets", f)),
  ],
  { encoding: "utf8" },
);
if (parse.status !== 0) found.push(`the chunks couldn't be parsed: ${parse.stderr.trim()}`);
for (const line of parse.stdout.split("\n")) if (line !== "") found.push(path.relative(dir, line));
if (found.length > 0) {
  console.error(`The web bundle holds what a browser can't run:\n${found.join("\n")}`);
  process.exit(1);
}

// Each first load: every file index.html names outside the <template>s, and its case's <template>'s (src/web/first.ts
// adds it), their static imports among them (else they'd come a wave later).
const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
const names = (text: string) => new Set([...text.matchAll(/(?:src|href)="\/assets\/([^"]+)"/gu)].map((m) => m[1] ?? ""));
const templates = new Map([...html.matchAll(/<template id="([\w-]+)">([\s\S]*?)<\/template>/gu)].map((m) => [m[1] ?? "", m[2] ?? ""]));
const every = names(html.replace(/<template[\s\S]*?<\/template>/gu, ""));
const sizes: string[] = [];
for (const each of CASES) {
  const own = templates.get(each.template);
  if (own === undefined) {
    found.push(`index.html has no <template id="${each.template}">: ${each.name} would come a wave later`);
    continue;
  }
  const first = new Set([...every, ...names(own)]);
  let bytes = 0;
  for (const file of first) {
    const at = path.join(dir, "assets", file);
    if (!fs.existsSync(at)) {
      found.push(`index.html names assets/${file}, which the build doesn't hold`);
      continue;
    }
    const body = fs.readFileSync(at);
    bytes += gzipSync(body, { level: 9 }).length;
    for (const [pattern, what] of [...NOT_FIRST, ...each.never]) if (pattern.test(file)) found.push(`${each.name} loads ${file} first: ${what}`);
    if (!file.endsWith(".js")) continue;
    for (const m of body.toString("utf8").matchAll(/(?:import|from)\s*["']\.\/([^"']+\.js)["']/gu)) {
      const dep = m[1] ?? "";
      if (!first.has(dep)) found.push(`${file} imports ${dep}, which index.html doesn't name for ${each.name}: it would load a wave later`);
    }
  }
  for (const [pattern, what] of each.first) {
    if (![...first].some((f) => pattern.test(f))) found.push(`index.html doesn't name ${what} (${pattern.source}) for ${each.name}: it would load a wave later`);
  }
  const kb = Math.round(bytes / 1024);
  if (kb > each.kb) found.push(`${each.name}'s first load is ${kb} KB gzip, over its ${each.kb} KB budget`);
  if (first.size > each.files) found.push(`${each.name}'s first load is ${first.size} files, over its ${each.files}`);
  sizes.push(`${each.name} ${first.size} files, ${kb} KB gzip`);
}
// The page's first script, which adds a case's <template> (src/web/first.ts): without it, neither comes first.
if (!/<script type="module" async crossorigin src="\/assets\/first-[\w-]+\.js">/u.test(html))
  found.push("index.html doesn't run first.ts ahead of its entry: neither case's files would come with the first wave");
if (!html.includes('<link rel="preload" href="/web/session" as="fetch"'))
  found.push("index.html doesn't preload /web/session: the page would ask who is signed in only once its script has run");
// The tab's icon, at the origin's root: a browser asks /favicon.ico by itself, and the cloud answers index.html for a
// file it doesn't hold.
for (const icon of ["favicon.svg", "favicon.ico", "apple-touch-icon.png"]) {
  if (!fs.existsSync(path.join(dir, icon))) found.push(`the build holds no ${icon}`);
  else if (!html.includes(`href="/${icon}"`)) found.push(`index.html doesn't link /${icon}`);
}
// The service worker that serves a page opened again from the browser (src/web/public/sw.js), at the origin's root.
if (!fs.existsSync(path.join(dir, "sw.js"))) found.push("the build holds no sw.js: a page opened again would wait on the network");
if (found.length > 0) {
  console.error(`The web bundle's first load is off:\n${found.join("\n")}`);
  process.exit(1);
}

/**
 * The page opens: out/web served as the cloud does, with no hub or session behind it, loaded once in headless Chromium
 * ($CHROME, else google-chrome or chromium on PATH, else Playwright's own). It must draw into #root (the screen that says
 * the session can't be read) with no error thrown: chunks that import each other can each parse and still leave the page
 * blank, a binding read before the chunk that holds it ran.
 */
const opens = async (): Promise<string | null> => {
  const types: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
  const server = http.createServer((req, res) => {
    const at = new URL(req.url ?? "/", "http://localhost").pathname;
    const file = path.join(dir, at === "/" ? "index.html" : path.normalize(at));
    if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" }).end(fs.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const onPath = ["google-chrome", "chromium", "chromium-browser"].find((name) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0);
  const executablePath = process.env.CHROME ?? (onPath === undefined ? undefined : spawnSync("sh", ["-c", `command -v ${onPath}`], { encoding: "utf8" }).stdout.trim());
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch(executablePath === undefined ? {} : { executablePath });
  try {
    const page = await (await browser.newContext({ serviceWorkers: "block" })).newPage();
    const errors: string[] = [];
    // The first error ends the wait: the page won't draw after it.
    const thrown = new Promise<void>((resolve) =>
      page.on("pageerror", (e) => {
        errors.push(e.message);
        resolve();
      }),
    );
    await page.goto(`http://127.0.0.1:${port}/`);
    // In the page, as text: this script's types are Node's.
    const drawn = page.waitForFunction("(document.getElementById('root')?.childElementCount ?? 0) > 0", undefined, { timeout: 15_000 });
    const ok = await Promise.race([drawn.then(() => true, () => false), thrown.then(() => false)]);
    if (errors.length > 0) return `the page throws as it opens: ${errors.join("; ")}`;
    return ok ? null : "the page opens blank: nothing drawn into #root";
  } finally {
    await browser.close();
    server.close();
  }
};
const blank = await opens();
if (blank !== null) {
  console.error(`The web bundle's first load is off:\n${blank}`);
  process.exit(1);
}
console.log(`out/web: the web app's bundle, browser only, opens; first load in one wave: ${sizes.join("; ")}`);
