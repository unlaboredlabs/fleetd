// Unit tests for site/build.mjs (Worker static assets) and site/mobile-updates.mjs (R2 OTA upload
// planner). Run by .github/site-check.mjs via `node --test site/site.test.mjs`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assemble, copyPosthog, POSTHOG_FILES } from "./build.mjs";
import { changedPages } from "./cloudflare/indexnow.mjs";
import { MANIFEST_TYPE, planUpload } from "./mobile-updates.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const dirs = [];
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("site/build.mjs omits R2-served showcase media, scripts, cloudflare/ and updates/, keeps fallback media and does not mutate source home.html", () => {
  const siteDir = tempDir("site-src-");
  const outDir = path.join(siteDir, "dist");
  const sourceHome = '<img src="/showcase-a-dark.jpg"><img src="/showcase-b-dark.jpg"><script>var fleetdMedia={};</script>';
  fs.writeFileSync(path.join(siteDir, "home.html"), sourceHome);
  // A page of its own loads its stills from R2 too: the files themselves aren't in dist/.
  fs.writeFileSync(path.join(siteDir, "a-guide.html"), '<source srcset="/showcase-a-dark.jpg 1400w, /showcase-b-dark.jpg 2800w">');
  fs.writeFileSync(path.join(siteDir, "guide.html"), '<link rel="stylesheet" href="/page.css"><img src="/showcase-a-dark.jpg">');
  fs.writeFileSync(path.join(siteDir, "page.css"), "body{color:blue}");
  const sourceTerms = '<head><link rel="stylesheet" href="/legal.css"></head>';
  fs.writeFileSync(path.join(siteDir, "terms.html"), sourceTerms);
  fs.writeFileSync(path.join(siteDir, "legal.css"), "body{color:red}\n");
  fs.writeFileSync(path.join(siteDir, "404.html"), "404");
  fs.writeFileSync(path.join(siteDir, "install.sh"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(siteDir, "README.md"), "docs");
  fs.writeFileSync(path.join(siteDir, ".stale-terms"), "old");
  fs.writeFileSync(path.join(siteDir, "media.mjs"), "// script");
  fs.writeFileSync(path.join(siteDir, "build.mjs"), "// script");
  fs.writeFileSync(path.join(siteDir, "site.test.mjs"), "// test");
  fs.writeFileSync(path.join(siteDir, "showcase-a-dark.jpg"), "a-jpg");
  fs.writeFileSync(path.join(siteDir, "showcase-a-dark.webm"), "a-webm");
  fs.writeFileSync(path.join(siteDir, "showcase-b-dark.jpg"), "b-jpg");
  fs.mkdirSync(path.join(siteDir, ".well-known"));
  fs.writeFileSync(path.join(siteDir, ".well-known", "security.txt"), "Contact: security@fleetd.sh\n");
  fs.mkdirSync(path.join(siteDir, "cloudflare"));
  fs.writeFileSync(path.join(siteDir, "cloudflare", "worker.mjs"), "export function GET() {}");
  fs.mkdirSync(path.join(siteDir, "updates", "edge"), { recursive: true });
  fs.writeFileSync(path.join(siteDir, "updates", "edge", "served.txt"), "edge");
  fs.mkdirSync(path.join(siteDir, "docs"));
  fs.writeFileSync(path.join(siteDir, "docs", "index.html"), "docs");

  const urls = new Map([
    ["showcase-a-dark.jpg", "https://media.unlabored.net/showcase-a-dark.1111111111111111.jpg"],
    ["showcase-a-dark.webm", "https://media.unlabored.net/showcase-a-dark.2222222222222222.webm"],
  ]);
  const res = assemble({ siteDir, outDir, urls });

  assert.ok(res.count > 0);
  // Source home.html and terms.html stay untouched; built terms.html inlines legal.css.
  assert.equal(fs.readFileSync(path.join(siteDir, "home.html"), "utf8"), sourceHome);
  assert.equal(fs.readFileSync(path.join(siteDir, "terms.html"), "utf8"), sourceTerms);
  assert.equal(fs.readFileSync(path.join(outDir, "terms.html"), "utf8"), "<head><style>\nbody{color:red}\n</style></head>");
  assert.equal(fs.readFileSync(path.join(outDir, "guide.html"), "utf8"),
    '<style>\nbody{color:blue}\n</style><img src="https://media.unlabored.net/showcase-a-dark.1111111111111111.jpg">');
  // Rewritten dist/home.html points showcase-a at R2 and leaves showcase-b local.
  const builtHome = fs.readFileSync(path.join(outDir, "home.html"), "utf8");
  assert.ok(builtHome.includes("https://media.unlabored.net/showcase-a-dark.1111111111111111.jpg"));
  assert.ok(builtHome.includes("https://media.unlabored.net/showcase-a-dark.2222222222222222.webm"));
  assert.ok(builtHome.includes('src="/showcase-b-dark.jpg"'));
  assert.equal(
    fs.readFileSync(path.join(outDir, "a-guide.html"), "utf8"),
    '<source srcset="https://media.unlabored.net/showcase-a-dark.1111111111111111.jpg 1400w, /showcase-b-dark.jpg 2800w">',
  );
  // R2-served media are omitted from dist/, while un-uploaded fallback media stay.
  assert.equal(fs.existsSync(path.join(outDir, "showcase-a-dark.jpg")), false);
  assert.equal(fs.existsSync(path.join(outDir, "showcase-a-dark.webm")), false);
  assert.equal(fs.existsSync(path.join(outDir, "showcase-b-dark.jpg")), true);
  // Site pages, installer, .well-known and built docs are included.
  assert.equal(fs.existsSync(path.join(outDir, "404.html")), true);
  assert.equal(fs.existsSync(path.join(outDir, "install.sh")), true);
  assert.equal(fs.existsSync(path.join(outDir, ".well-known", "security.txt")), true);
  assert.equal(fs.existsSync(path.join(outDir, "docs", "index.html")), true);
  // Repo/build/server/OTA entries stay out of dist/.
  for (const excluded of ["README.md", ".stale-terms", "media.mjs", "build.mjs", "site.test.mjs", "cloudflare", "updates", "dist"]) {
    assert.equal(fs.existsSync(path.join(outDir, excluded)), false);
  }
});

test("site/mobile-updates.mjs plans deduplicated immutable assets, no-store manifests/texts, and prunes only stale manifests", () => {
  const dir = tempDir("ota-dir-");
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(dir, "stage10", "rt1"), { recursive: true });
  fs.mkdirSync(path.join(dir, "rt1"), { recursive: true });
  fs.mkdirSync(path.join(dir, "back", "rt1"), { recursive: true });
  fs.writeFileSync(path.join(dir, "assets", "old.bundle"), "old");
  fs.writeFileSync(path.join(dir, "assets", "new.bundle"), "new");
  fs.writeFileSync(path.join(dir, "assets", "icon.png"), "png");
  fs.writeFileSync(path.join(dir, "stage10", "rt1", "ios"), "manifest-10");
  fs.writeFileSync(path.join(dir, "rt1", "ios"), "manifest-all");
  fs.writeFileSync(path.join(dir, "back", "rt1", "ios"), "back-copy");
  fs.writeFileSync(path.join(dir, "served.txt"), "stage10 ios rt1 u1\n");

  const held = new Set([
    "updates/edge/assets/old.bundle",
    "updates/edge/assets/older-still-kept.bundle",
    "updates/edge/rt0/ios",
    "updates/edge/stage10/rt0/ios",
    "updates/edge/rt1/ios",
    "updates/stable/rt0/ios",
  ]);
  const plan = planUpload("edge", dir, held);

  assert.equal(plan.skippedAssets, 1);
  assert.deepEqual(
    plan.assets.map((a) => [a.key, a.contentType, a.cacheControl]),
    [
      ["updates/edge/assets/icon.png", "image/png", "public, max-age=31536000, immutable"],
      ["updates/edge/assets/new.bundle", "application/javascript", "public, max-age=31536000, immutable"],
    ],
  );
  assert.deepEqual(
    plan.manifests.map((m) => [m.key, m.contentType, m.cacheControl]),
    [
      ["updates/edge/rt1/ios", MANIFEST_TYPE, "no-store"],
      ["updates/edge/stage10/rt1/ios", MANIFEST_TYPE, "no-store"],
    ],
  );
  assert.deepEqual(
    plan.texts.map((t) => [t.key, t.contentType, t.cacheControl]),
    [["updates/edge/served.txt", "text/plain; charset=utf-8", "no-store"]],
  );
  // Stale manifests for edge are removed; assets and other channels are untouched; back/ is never uploaded.
  assert.deepEqual(plan.stale, ["updates/edge/rt0/ios", "updates/edge/stage10/rt0/ios"]);
});

test("site/mobile-updates.mjs --require-r2 exits non-zero when R2 env vars are missing so rollout never advances mobile-updates.tar.gz without R2", () => {
  const dir = tempDir("ota-env-");
  const cleanEnv = { ...process.env };
  delete cleanEnv.R2_ACCOUNT_ID;
  delete cleanEnv.R2_ACCESS_KEY_ID;
  delete cleanEnv.R2_SECRET_ACCESS_KEY;

  const strict = spawnSync(process.execPath, [path.join(HERE, "mobile-updates.mjs"), "upload", "edge", dir, "--require-r2"], {
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /R2_ACCOUNT_ID/);

  const optional = spawnSync(process.execPath, [path.join(HERE, "mobile-updates.mjs"), "upload", "edge", dir], {
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.equal(optional.status, 0);
  assert.match(optional.stdout, /skipped/);
});

test("landing site and docs static asset size budgets prevent unoptimized asset regressions", () => {
  const ROOT = path.resolve(HERE, "..");
  const budgets = [
    ["site/fonts/geist-sans.woff2", 30_000],
    ["site/fonts/geist-mono.woff2", 30_000],
    ["docs/site/public/fonts/Geist-Variable.woff2", 30_000],
    ["docs/site/public/fonts/GeistMono-Variable.woff2", 30_000],
    ["site/hero/back.webp", 140_000],
    ["site/hero/fold-wide-closed.webp", 50_000],
    ["site/hero/fold-wide-open.webp", 80_000],
    ["site/hero/fold-phone-closed.webp", 45_000],
    ["site/hero/fold-phone-open.webp", 85_000],
    ["site/hero/fold-wide-dark.mp4", 300_000],
    ["site/hero/fold-wide-light.mp4", 300_000],
    ["site/hero/fold-phone-dark.mp4", 340_000],
    ["site/hero/fold-phone-light.mp4", 360_000],
    ["site/showcase-hero.mp4", 1_200_000],
    ["site/brand/models/gemini.svg", 8_000],
    ["docs/site/src/assets/icon.svg", 2_000],
    ["docs/site/public/img/chat.webp", 55_000],
    ["docs/site/public/img/chat-command.webp", 75_000],
    ["docs/site/public/img/chat-secret.webp", 75_000],
  ];
  for (const [rel, maxBytes] of budgets) {
    const size = fs.statSync(path.join(ROOT, rel)).size;
    assert.ok(size <= maxBytes, `${rel} is ${size} bytes (budget ${maxBytes})`);
  }
});

test("site/build.mjs writes the commit it builds into visit.js", () => {
  const siteDir = tempDir("site-visit-");
  const outDir = path.join(siteDir, "dist");
  fs.copyFileSync(path.join(HERE, "visit.js"), path.join(siteDir, "visit.js"));
  const before = process.env.GITHUB_SHA;
  try {
    for (const [sha, release] of [["0123456789abcdef0123456789abcdef01234567", "0123456789ab"], ["", "dev"]]) {
      process.env.GITHUB_SHA = sha;
      assemble({ siteDir, outDir, urls: new Map() });
      assert.ok(fs.readFileSync(path.join(outDir, "visit.js"), "utf8").includes(`const RELEASE = "${release}";`));
    }
  } finally {
    if (before === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = before;
  }
});

test("the phone page leads to the App Store, as the apps' Open on your phone does", () => {
  const source = fs.readFileSync(path.join(HERE, "../app/desktop/src/shared/phoneLink.ts"), "utf8");
  const [, iphone] = /IPHONE_APP = "([^"]+)"/u.exec(source);
  const [, android] = /ANDROID_APP = "([^"]+)"/u.exec(source);
  const page = fs.readFileSync(path.join(HERE, "phone.html"), "utf8");
  const ways = page.match(/<p class="get">.*<\/p>/gu);
  assert.equal(ways.length, 2);
  for (const way of ways) {
    assert.ok(way.includes(`href="${iphone}"`), way);
    assert.ok(way.includes(android), way);
  }
});

/** The phone page's own script, run at `hash` with a clock of the test's; `scan` is Safari coming back to the open tab. */
function phonePage(hash) {
  const page = fs.readFileSync(path.join(HERE, "phone.html"), "utf8");
  const script = page.slice(page.lastIndexOf("<script>") + "<script>".length, page.lastIndexOf("</script>"));
  const ids = new Map([...page.matchAll(/<(?:section|a|button)[^>]* id="([^"]+)"[^>]*>/gu)].map(([tag, id]) => [id, { hidden: / hidden\b/u.test(tag), setAttribute() {}, addEventListener() {} }]));
  const heard = new Map();
  let now = 0;
  const timers = new Map();
  const location = { hash, pathname: "/phone" };
  const on = (type, run) => heard.set(type, [...(heard.get(type) ?? []), run]);
  const say = (type) => { for (const run of heard.get(type) ?? []) run({}); };
  vm.runInNewContext(script, {
    location,
    history: { replaceState: () => { location.hash = ""; } },
    document: { getElementById: (id) => ids.get(id), addEventListener: on, visibilityState: "visible" },
    addEventListener: on,
    fleetdTheme: { get: () => "dark" },
    Date: { now: () => now },
    setTimeout: (run, ms, ...args) => { timers.set(timers.size + 1, { run: () => run(...args), at: now + ms }); return timers.size; },
    clearTimeout: (id) => { if (timers.has(id)) timers.get(id).at = Infinity; },
  });
  return {
    location,
    ids,
    shown: () => [...ids].filter(([id, el]) => ["ready", "again"].includes(id) && !el.hidden).map(([id]) => id).join(),
    scan: (next) => { location.hash = next; say("hashchange"); },
    /** Time passes; `asleep`, in another app, where a page's timers don't run until it's back. */
    pass: (ms, asleep = false) => {
      now += ms;
      if (!asleep) for (const timer of timers.values()) if (timer.at <= now) { timer.at = Infinity; timer.run(); }
      say("visibilitychange");
    },
  };
}
const GRANTS = ["A", "B"].map((c) => `fp_${c.repeat(43)}`);

test("a second scan in the tab still open from the first one opens fleetd with the code just scanned", () => {
  const page = phonePage(`#${GRANTS[0]}`);
  assert.equal(page.ids.get("open").href, `fleetd://phone?grant=${GRANTS[0]}`);
  assert.equal(page.location.hash, "");
  page.scan(`#${GRANTS[1]}`);
  assert.equal(page.ids.get("open").href, `fleetd://phone?grant=${GRANTS[1]}`);
  assert.equal(page.location.hash, "", "the second one leaves the address too");
  assert.equal(page.shown(), "ready");
});

test("the phone page offers no code that ran out: it asks for a new scan, and takes it", () => {
  const page = phonePage(`#${GRANTS[0]}`);
  page.pass(100_000);
  assert.equal(page.shown(), "ready");
  // Two minutes, the code's whole life, gone in the App Store.
  page.pass(30_000, true);
  assert.equal(page.shown(), "again");
  page.scan(`#${GRANTS[1]}`);
  assert.equal(page.shown(), "ready");
  page.pass(119_000);
  assert.equal(page.shown(), "ready", "the first code's end isn't the second's");
  page.pass(1_000);
  assert.equal(page.shown(), "again");
  for (const damaged of ["", "#fp_short", "#x"]) assert.equal(phonePage(damaged).shown(), "again");
});

test("IndexNow sends only changed public pages once the new HTML and sitemaps are live", async () => {
  const dir = tempDir("site-indexnow-");
  fs.mkdirSync(path.join(dir, "docs"));
  const paths = ["/", "/new", "/same", "/redirect", "/stale", "/blocked"];
  const xml = paths.map((p) => `<loc>https://fleetd.sh${p}</loc>`).join("") + "<loc>https://example.com/</loc>";
  fs.writeFileSync(path.join(dir, "sitemap.xml"), xml);
  fs.writeFileSync(path.join(dir, "docs/sitemap-0.xml"), "<loc>https://fleetd.sh/docs</loc>");
  for (const page of ["home", "new", "same", "redirect", "stale", "blocked", "docs/index"]) {
    fs.writeFileSync(path.join(dir, page + ".html"), "current");
  }
  let deployed = false;
  const live = async (url) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "https://fleetd.sh");
    if (pathname.endsWith(".xml")) return new Response(fs.readFileSync(path.join(dir, pathname)));
    if (!deployed && pathname === "/new") return new Response(null, { status: 404 });
    if (pathname === "/redirect") return new Response(null, { status: 308 });
    const headers = { "content-type": "text/html" };
    if (pathname === "/blocked") headers["x-robots-tag"] = "noindex";
    return new Response(pathname === "/same" || (deployed && pathname !== "/stale") ? "current" : "old", { headers });
  };
  const changed = await changedPages(undefined, live, dir);
  deployed = true;
  assert.deepEqual(await changedPages(changed, live, dir), ["https://fleetd.sh/", "https://fleetd.sh/docs", "https://fleetd.sh/new"]);
  assert.deepEqual(await changedPages([], live, dir), []);
  await assert.rejects(changedPages(changed, async () => new Response("outdated"), dir), /not live/u);
});

test("site/build.mjs serves PostHog's recorder from the site itself, with its license and no pointer to a source map", () => {
  const from = tempDir("site-posthog-");
  const outDir = tempDir("site-posthog-dist-");
  fs.mkdirSync(path.join(from, "dist"));
  for (const [name, file] of Object.entries(POSTHOG_FILES)) fs.writeFileSync(path.join(from, file), `${name} here;\n//# sourceMappingURL=${name}.map\n`);
  copyPosthog(outDir, from);
  assert.deepEqual(fs.readdirSync(path.join(outDir, "posthog")).sort(), ["LICENSE", "module.js", "recorder.js"]);
  for (const name of Object.keys(POSTHOG_FILES)) assert.equal(fs.readFileSync(path.join(outDir, "posthog", name), "utf8"), `${name} here;\n`);
});

/** Runs pricing.html's script with a stubbed `fetch` response and returns controls to inspect and drive the calculator. */
function pricingPage(livePlans) {
  const html = fs.readFileSync(path.join(HERE, "pricing.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map((m) => m[1]);
  const script = scripts.at(-1);
  const strip = (s) => s.replace(/<[^>]+>/gu, "");
  const node = (tag = "div") => {
    const el = {
      tag,
      dataset: {},
      children: [],
      attrs: {},
      listeners: {},
      style: { setProperty() {} },
      textContent: "",
      min: "",
      max: "",
      value: "",
      setAttribute(k, v) { el.attrs[k] = v; },
      addEventListener(t, fn) { (el.listeners[t] ??= []).push(fn); },
      replaceChildren(...items) {
        el.children = items.filter((x) => typeof x === "object");
        el.textContent = items.map((x) => (typeof x === "string" ? x : x.textContent)).join("");
      },
      append(...items) { el.children.push(...items); },
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    return el;
  };
  const ids = new Map();
  const byId = (id) => {
    if (!ids.has(id)) ids.set(id, node());
    return ids.get(id);
  };
  for (const m of html.matchAll(/<input[^>]*id="(c-[a-z]+)"[^>]*min="(\d+)"[^>]*max="(\d+)"[^>]*value="(\d+)"/gu)) {
    Object.assign(byId(m[1]), { min: m[2], max: m[3], value: m[4] });
  }
  const fields = new Map();
  const field = (name) => {
    if (!fields.has(name)) fields.set(name, node());
    return fields.get(name);
  };
  let settleFetch;
  const fetched = new Promise((resolve) => { settleFetch = resolve; });
  vm.runInNewContext(script, {
    document: {
      getElementById: byId,
      querySelector: () => null,
      querySelectorAll: (sel) => {
        const m = /^\[data-f="([^"]+)"\]$/u.exec(sel);
        return m ? [field(m[1])] : [];
      },
      createElement: (tag) => node(tag),
    },
    addEventListener() {},
    fleetdTheme: { get: () => "dark", set() {}, apply() {} },
    AbortController,
    setTimeout: () => 0,
    fetch: () => Promise.resolve({ ok: livePlans !== null, json: () => Promise.resolve(livePlans) }).finally(() => setImmediate(settleFetch)),
  });
  const set = (id, value) => {
    const el = byId(id);
    el.value = String(value);
    for (const fn of el.listeners.input ?? []) fn();
  };
  return {
    html,
    initialTotal: strip(/<b id="c-total"[^>]*>([\s\S]*?)<\/b>/u.exec(html)[1]),
    initialHow: strip(/<p class="how" id="c-how">([\s\S]*?)<\/p>/u.exec(html)[1]),
    initialCreditsAgents: /data-f="credits-agents">(\d+)</u.exec(html)[1],
    creditsAgents: () => field("credits-agents").textContent,
    total: () => byId("c-total").textContent,
    how: () => byId("c-how").textContent,
    set,
    fetched,
  };
}

test("pricing page matches its initial markup at load, caps live credits agents at 10, and offers Solo from 11 agents", async () => {
  const liveOld = {
    currency: "usd",
    plans: [
      { key: "solo", name: "Solo", priceCents: 2000, includedCents: 2000, agentsAtOnce: 25, largest: { cpu: 8, memGb: 16 } },
      { key: "team", name: "Team", priceCents: 5000, includedCents: 5000, agentsAtOnce: 100, largest: { cpu: 8, memGb: 16 } },
      { key: "scale", name: "Scale", priceCents: 20000, includedCents: 20000, agentsAtOnce: 300, largest: { cpu: 8, memGb: 16 } },
    ],
    credits: { agentsAtOnce: 25, minCents: 1000, months: 12, largest: { cpu: 8, memGb: 16 } },
    sizes: [
      { cpu: 2, memGb: 4, centsPerHour: 3 },
      { cpu: 4, memGb: 8, centsPerHour: 6 },
      { cpu: 8, memGb: 16, centsPerHour: 12 },
    ],
  };
  const page = pricingPage(liveOld);
  assert.equal(page.initialCreditsAgents, "10");
  assert.equal(page.creditsAgents(), page.initialCreditsAgents);
  assert.equal(page.total(), page.initialTotal);
  assert.equal(page.how(), page.initialHow);
  assert.match(page.how(), /^The Solo plan, \$20 a month/u);

  // Even while /v1/plans still returns 25 for credits, the page keeps 10.
  await page.fetched;
  assert.equal(page.creditsAgents(), "10");
  assert.equal(page.how(), page.initialHow);

  // At 10 agents: credits ($19.80) beats Solo ($20).
  page.set("c-agents", 10);
  assert.equal(page.total(), "$19.80");
  assert.match(page.how(), /^No plan needed: up to 10 agents at once run on credits/u);

  // From 11 agents: Solo is offered, never credits, even for low usage ($0.33).
  page.set("c-agents", 11);
  page.set("c-hours", 1);
  page.set("c-days", 1);
  assert.equal(page.total(), "$20");
  assert.match(page.how(), /^The Solo plan, \$20 a month, runs up to 25 agents at once\./u);

  // If live /v1/plans reports an even lower cap, the lower number wins.
  const lower = pricingPage({ ...liveOld, credits: { ...liveOld.credits, agentsAtOnce: 8 } });
  await lower.fetched;
  assert.equal(lower.creditsAgents(), "8");
});
