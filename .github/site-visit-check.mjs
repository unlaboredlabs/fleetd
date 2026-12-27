// What a visit to fleetd.sh sends and stores. Run by CI's `site` job from the repo root, after the docs are built:
//   node .github/site-visit-check.mjs            checks; --print also shows a visit's fields
//   node .github/site-visit-check.mjs --pictures <dir>   the choice about replays instead, on a phone and a desktop, dark and light
// Opens the site's pages at https://fleetd.sh in headless Chrome ($CHROME, else google-chrome or chromium on PATH), with
// every request answered here: the site's own through its Worker (site/cloudflare/worker.mjs) from site/, PostHog by a
// stand-in that keeps what it is sent, anything else refused. So it proves, on the shipped code and without a network:
//   - a visit is counted with its source, exactly the fields of FIELDS, and nothing is stored on the device;
//   - the source goes along to the next page and to sign-up, and off the address;
//   - an id or a token in the referring site's name, or anything a link's author typed, never leaves the device;
//   - the clicks that matter count, each under its name;
//   - an error in the site's own code is sent scrubbed, and not at all with Global Privacy Control;
//   - after a no to replays, or with Global Privacy Control, only the plain count is left, and the choice stays away;
//   - after a yes, and not before, the recorder loads and the visit goes under a random id; a replay holds none of the
//     page's words, and changing to no on /privacy ends it and removes the id;
//   - an answer shows on every page already open, and one page opened is one view, a yes or not;
//   - the choice appears below what is on screen, its two buttons the same;
//   - a policy page opened inside the phone app (?app=1), a preview, and a robot send nothing;
//   - with PostHog down or visit.js blocked, the page and its links work.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { POSTHOG, POSTHOG_FILES } from "../site/build.mjs";
import { serve } from "../site/cloudflare/worker.mjs";

const SITE = path.resolve("site");
const AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const FIELDS = {
  surface: "site",
  release: "dev",
  utm_source: "x",
  utm_medium: "post",
  utm_campaign: "launch-1",
  $referring_domain: "ycombinator.com",
  $host: "fleetd.sh",
  $pathname: "/",
  $current_url: "https://fleetd.sh/",
  $device_type: "Desktop",
  $browser: "Chrome",
  $os: "Windows",
  $raw_user_agent: AGENT,
  $cookieless_mode: true,
  $process_person_profile: false,
  $geoip_disable: true,
};
if (!fs.existsSync(path.join(SITE, "docs", "index.html"))) throw new Error("build the docs first: npm run build --prefix docs/site");

// ---- Chrome ------------------------------------------------------------------------------------------------------------

const name = process.env.CHROME ?? ["google-chrome", "chromium", "chromium-browser"].find((n) => spawnSync("sh", ["-c", `command -v ${n}`]).status === 0);
if (!name) throw new Error("no Chrome: set $CHROME or put google-chrome or chromium on PATH");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "site-visit-"));
// No name resolves: a request this check no longer holds, as when it is cut off, fails instead of reaching the real site.
const chrome = spawn(name, ["--headless=new", "--host-resolver-rules=MAP * ~NOTFOUND", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], {
  stdio: ["ignore", "ignore", "pipe"],
  detached: true,
});
const gone = new Promise((resolve) => chrome.on("exit", resolve));
const kill = () => {
  try {
    process.kill(-chrome.pid, "SIGKILL");
  } catch {}
};
process.on("exit", () => (kill(), fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 })));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));
const endpoint = await new Promise((resolve, reject) => {
  let err = "";
  const timer = setTimeout(() => reject(new Error(`Chrome didn't start in 120 s:\n${err}`)), 120_000);
  chrome.stderr.on("data", (d) => {
    err += d;
    const m = /DevTools listening on (ws:\/\/\S+)/u.exec(err);
    if (m) clearTimeout(timer), resolve(m[1]);
  });
  chrome.on("exit", (code) => reject(new Error(`Chrome exited (${code}):\n${err}`)));
});
const ws = new WebSocket(endpoint);
await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
let ids = 0;
const waiting = new Map();
const listeners = new Set();
ws.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (message.id) {
    const { resolve, reject } = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  } else for (const listener of listeners) listener(message);
};
const cdp = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    waiting.set(++ids, { resolve, reject });
    ws.send(JSON.stringify({ id: ids, method, params, sessionId }));
  });
/** `check` until it holds, 60 s at most: a busy machine takes over 10 s to load the recorder and send a first replay. */
async function until(what, check) {
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const found = await check();
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ---- A visitor ---------------------------------------------------------------------------------------------------------

/** What a page of `parts` waits for after its first section. */
const REST = "/the-rest.js";
/** site/ as the Worker's static files, each page ending in the inline `script`, when there is one. */
const assets = (script, parts) => ({
  fetch(request) {
    const { pathname } = new URL(request.url);
    const library = pathname.startsWith("/posthog/") && POSTHOG_FILES[pathname.slice("/posthog/".length)];
    if (library) return new Response(fs.readFileSync(path.join(POSTHOG, library)));
    const file = path.join(SITE, decodeURIComponent(pathname));
    const found = file.startsWith(SITE + path.sep) && fs.statSync(file, { throwIfNoEntry: false })?.isFile();
    const bytes = fs.readFileSync(found ? file : path.join(SITE, "404.html"));
    const page = !found || file.endsWith(".html");
    let body = bytes;
    if (script && page) body = body.toString().replace("</body>", `<script>${script}</script></body>`);
    if (parts && page) body = body.toString().replace("</section>", `</section><script src="${REST}"></script>`);
    return new Response(body, { status: found ? 200 : 404 });
  },
});

/** A new visitor, in a browser profile of their own, or another tab of the visitor `beside`: `counted` is what PostHog
 * got, `requests` every address asked for. With `parts`, a page's rest comes once all to its first section's end is painted. */
async function visitor({ parts = false, agent = AGENT, posthog = () => new Response("{}"), blocked = [], before = "", script = "", size: [width, height] = [1280, 800], beside } = {}) {
  const { browserContextId } = beside ?? (await cdp("Target.createBrowserContext"));
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const on = (method, params) => cdp(method, params, sessionId);
  const counted = [];
  const replayed = [];
  const requests = [];
  const upstream = async (url, init) => {
    if (/^https:\/\/eu-assets\.i\.posthog\.com\/array\/phc_\w+\/config$/u.test(url)) return new Response(config(init.headers?.origin));
    if (url.startsWith("https://eu.i.posthog.com/s/")) {
      assert.deepEqual(Object.keys(init.headers), ["content-type"]);
      const body = Buffer.from(init.body);
      replayed.push(...[JSON.parse(body[0] === 0x1f ? zlib.gunzipSync(body) : body)].flat());
      return new Response('{"status":1}');
    }
    assert.equal(url, "https://eu.i.posthog.com/i/v0/e/");
    const count = JSON.parse(new TextDecoder().decode(init.body));
    // Only the plain count takes the visitor's address along, for the day's hash.
    assert.deepEqual(init.headers, { "content-type": "application/json", ...(count.distinct_id === "$posthog_cookieless" && { "x-forwarded-for": "203.0.113.7" }) });
    counted.push(count);
    return posthog();
  };
  const listener = async ({ method, params, sessionId: from }) => {
    if (from !== sessionId || method !== "Fetch.requestPaused") return;
    const { requestId, request } = params;
    requests.push(request.url);
    const url = new URL(request.url);
    try {
      if (blocked.includes(url.pathname) || !["fleetd.sh", "app.fleetd.dev", "preview.example"].includes(url.hostname)) {
        await on("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        return;
      }
      if (url.pathname === REST) {
        await until("the first part's paint", () => run("performance.getEntriesByName('first-contentful-paint').length > 0"));
        await on("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/javascript" }] });
        return;
      }
      const response = url.hostname === "app.fleetd.dev"
        ? new Response("<title>app</title>", { headers: { "content-type": "text/html" } })
        : await serve(
            new Request(request.url, { method: request.method, headers: { ...request.headers, "cf-connecting-ip": "203.0.113.7" }, body: request.postDataEntries && Buffer.concat(request.postDataEntries.map(({ bytes }) => Buffer.from(bytes, "base64"))) }),
            { ASSETS: assets(script, parts) },
            { waitUntil() {} },
            upstream,
          );
      assert.equal(response.headers.get("set-cookie"), null);
      await on("Fetch.fulfillRequest", {
        requestId,
        responseCode: response.status,
        responseHeaders: [...response.headers].map(([key, value]) => ({ name: key, value })),
        body: Buffer.from(await response.arrayBuffer()).toString("base64"),
      });
    } catch (error) {
      // A page that has gone takes its requests with it.
      if (!/Invalid InterceptionId|session/iu.test(error.message)) throw error;
    }
  };
  listeners.add(listener);
  await on("Page.enable");
  await on("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await on("Emulation.setUserAgentOverride", { userAgent: agent });
  await on("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: width < 500 });
  // Newer Chromes say here that a program drives them, and visit.js counts no robot.
  await on("Page.addScriptToEvaluateOnNewDocument", { source: "Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false })" });
  if (before) await on("Page.addScriptToEvaluateOnNewDocument", { source: before });
  const run = async (expression) => {
    const { result, exceptionDetails } = await on("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  const at = (test) => until(`the page at ${test}`, () => run("document.readyState === 'complete' && location.href").then((href) => href && test(href) && href, () => false));
  return {
    browserContextId,
    counted,
    replayed,
    requests,
    run,
    on,
    at,
    events: () => counted.map(({ event, properties }) => (event === "site_click" ? properties.target : `${event} ${properties.$pathname}`)),
    async open(url, referrer) {
      await on("Page.navigate", { url, referrer, referrerPolicy: "unsafeUrl" });
      await at((href) => href.startsWith(new URL(url).origin + new URL(url).pathname));
    },
    counts: (n) => until(`${n} counts, had ${JSON.stringify(counted.map((c) => c.event))}`, () => counted.length >= n),
    /** Long enough for a count that shouldn't come to have come. */
    quiet: () => new Promise((resolve) => setTimeout(resolve, 400)),
    /** Everything the site left on the device. */
    async stored() {
      const { cookies } = await cdp("Storage.getCookies", { browserContextId });
      return { cookies, ...(await run("(async () => ({ local: { ...localStorage }, session: { ...sessionStorage }, bases: await indexedDB.databases(), caches: await caches.keys() }))()")) };
    },
    async close() {
      listeners.delete(listener);
      await cdp("Target.disposeBrowserContext", { browserContextId });
    },
  };
}
/** PostHog's settings for the project, as far as the recorder asks: mask nothing by itself, and record everything, but only
 * for a request that says it comes from an address on the project's list. */
const config = (origin) => JSON.stringify({ supportedCompression: ["gzip-js"], sessionRecording: origin === "https://fleetd.sh" && { endpoint: "/s/", recorderVersion: "v2" }, capturePerformance: false, autocapture_opt_out: true, surveys: false });
/** Presses the choice's No or Yes as a person does, once it is there. */
const say = async (v, word) => {
  await until("the choice", () => v.run("!!document.querySelector('.replays button')"));
  await v.run(`[...document.querySelectorAll('.replays button')].find((b) => b.textContent === "${word}").click()`);
};
/** Moves the mouse and clicks beside the text: the recorder sends nothing until there is someone. */
const move = async (v) => {
  for (const [type, x] of [["mouseMoved", 5], ["mouseMoved", 9], ["mousePressed", 9], ["mouseReleased", 9]]) await v.on("Input.dispatchMouseEvent", { type, x, y: 300, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
};
/** A replay's events, with the parts the recorder packs unpacked. */
const unpacked = (events) => events.flatMap(({ properties }) => properties.$snapshot_data).map((event) => {
  const open = (value) => (typeof value === "string" && value.startsWith("\x1f\x8b") ? JSON.parse(zlib.gunzipSync(Buffer.from(value, "latin1"))) : value);
  const data = open(event.data);
  return { ...event, data: data && typeof data === "object" && !Array.isArray(data) ? Object.fromEntries(Object.entries(data).map(([k, value]) => [k, open(value)])) : data };
});
const NOTHING = { cookies: [], local: {}, session: {}, bases: [], caches: [] };
const TAGGED = "https://fleetd.sh/?utm_source=X&utm_medium=post&utm_campaign=Launch%201&utm_content=jo@example.com&keep=1#top";

const checks = {
  async "a tagged visit is counted with exactly its fields, and stores nothing"() {
    const v = await visitor();
    await v.open(TAGGED, "https://news.ycombinator.com/item?id=1");
    await v.counts(1);
    const [{ api_key: key, event, distinct_id: id, properties, ...rest }] = v.counted;
    assert.match(key, /^phc_\w+$/u);
    assert.equal(event, "$pageview");
    assert.equal(id, "$posthog_cookieless");
    assert.deepEqual(rest, {});
    assert.deepEqual(properties, FIELDS);
    if (process.argv.includes("--print")) console.log(JSON.stringify(v.counted[0], null, 2));
    assert.equal(await v.run("location.href"), "https://fleetd.sh/?keep=1#top");
    assert.deepEqual(await v.stored(), NOTHING);
    const elsewhere = v.requests.filter((url) => !/^(https:\/\/(fleetd\.sh|media\.unlabored\.net)\/|data:|blob:)/u.test(url));
    assert.deepEqual(elsewhere, []);
    await v.close();
  },
  async "the source goes along to the next pages and to sign-up"() {
    const v = await visitor();
    await v.open(TAGGED, "https://news.ycombinator.com/item?id=1");
    await v.run("document.querySelector('header a[href=\"/pricing\"]').click()");
    assert.equal(await v.at((href) => href.includes("/pricing")), "https://fleetd.sh/pricing");
    await v.counts(3);
    await v.run("document.querySelector('header a[href^=\"/docs\"]').click()");
    await v.at((href) => href.includes("/docs"));
    await v.counts(5);
    assert.deepEqual(v.events(), ["$pageview /", "pricing", "$pageview /pricing", "docs", "$pageview /docs"]);
    for (const { properties } of v.counted) {
      assert.deepEqual(
        [properties.utm_source, properties.utm_medium, properties.utm_campaign, properties.$referring_domain],
        ["x", "post", "launch-1", "ycombinator.com"],
      );
    }
    await v.open(TAGGED.replace("&utm_medium=post&utm_campaign=Launch%201", ""), "https://news.ycombinator.com/item?id=1");
    await v.run("document.querySelector('header a[href=\"/pricing\"]').click()");
    await v.at((href) => href.includes("/pricing"));
    await v.run("document.querySelector('header a.up').click()");
    assert.equal(await v.at((href) => href.includes("app.fleetd.dev")), "https://app.fleetd.dev/?sign-up&utm_source=x&from=ycombinator.com");
    await v.counts(9);
    assert.equal(v.events().at(-1), "sign_up");
    await v.close();
  },
  async "nothing a link's author typed, and no id in a referring site's name, is sent or taken along to sign-up"() {
    const table = [
      // A link's own words: only listed ones.
      ["?utm_source=X&utm_medium=post&utm_campaign=launch-10", undefined, { utm_source: "x", utm_medium: "post", utm_campaign: "launch-10" }],
      ["?ref=producthunt", undefined, { utm_source: "producthunt" }],
      ["?ref=0123456789abcdef0123456789abcdef&from=a1b2c3d4e5f6.preview.example.com", undefined, { utm_source: "other" }],
      [
        "?ref=qmxvkzptbn47&utm_campaign=fix-login&utm_content=qmxvkzptbn47.preview.example.com&from=0123456789abcdef0123456789abcdef.com",
        undefined,
        { utm_source: "other" },
      ],
      ["?utm_source=qmxvkzptbn47.x.com&utm_medium=acme-shop&utm_term=launch-4711&from=acme/shop", undefined, { utm_source: "other" }],
      // `from` in a link that isn't on a page of ours, however much it looks like a site: not believed.
      ["?from=qmxvkzptbn47.com", undefined, {}],
      ["?from=fix-login.dev", undefined, {}],
      ["?from=wbpcxqmgntuksvfjhrxlnqzewtpyroda.com", undefined, {}],
      ["?from=0123456789abcdef0123456789abcdef.com", undefined, {}],
      ["?from=reddit.com", undefined, {}],
      ["?from=qmxvkzptbn47.com", "https://news.ycombinator.com/", { from: "ycombinator.com" }],
      ["?from=qmxvkzptbn47.com", "https://app.fleetd.dev/", { from: "fleetd" }],
      ["?from=qmxvkzptbn47.com", "http://localhost:3000/", {}],
      // The site before: by its registered name.
      ["?utm_source=launch", "https://a1b2c3d4e5f6.preview.example.com/", { utm_source: "launch", from: "example.com" }],
      ["", "https://notes.small-blog.co.uk/2027/fleetd?draft=a1b2c3", { from: "small-blog.co.uk" }],
      ["", "https://old.reddit.com/r/programming/comments/abc123/", { from: "reddit.com" }],
      // Of shared hosting, the shared part.
      ["", "https://shop-git-fix-login-acme.vercel.app/", { from: "vercel.app" }],
      ["", "https://some-person.github.io/fleetd/", { from: "github.io" }],
      ["", "https://some-person.substack.com/p/fleetd", { from: "substack.com" }],
      // Our own, and previews.
      ["", "https://app.fleetd.dev/", { from: "fleetd" }],
      ["", "https://pr-12-fleetd-site.some-account.workers.dev/", { from: "fleetd" }],
      // No public address, or an ending that isn't known.
      ["", "http://localhost:3000/", {}],
      ["", "http://192.168.1.20/", {}],
      ["", "http://[fd00::1]/", {}],
      ["", "http://some-laptop/", {}],
      ["", "http://some-laptop.local/", {}],
      ["", "https://wiki.acme.internal/", {}],
      ["", "https://co.uk/", {}],
      ["", "https://wiki.acme.zz/", { from: "other" }],
    ];
    // Three at a time, on a light page.
    await Promise.all([0, 1, 2].map(async (nth) => {
      const v = await visitor();
      for (const [query, referrer, sent] of table.filter((_, i) => i % 3 === nth)) {
        v.counted.length = 0;
        await v.open(`https://fleetd.sh/pricing${query}`, referrer);
        await v.run("document.querySelector('header a.up').click()");
        const tags = new URLSearchParams(sent).toString();
        assert.equal(await v.at((href) => href.includes("app.fleetd.dev")), `https://app.fleetd.dev/?sign-up${tags && `&${tags}`}`);
        await v.counts(2);
        const { from: site = "$direct", ...utm } = sent;
        for (const { properties } of v.counted) {
          assert.deepEqual(Object.fromEntries(Object.entries(properties).filter(([key]) => /^utm_|referring/u.test(key))), { ...utm, $referring_domain: site });
        }
      }
      await v.close();
    }));
  },
  async "copying the uninstall command isn't an install, by its button or by hand"() {
    const v = await visitor();
    const copy = (flag) => `(() => {
      const button = [...document.querySelectorAll("button[data-code]")].find(({ dataset: { code } }) => code.includes("https://fleetd.sh") && code.includes("--uninstall") === ${flag});
      getSelection().selectAllChildren(button.closest("figure, .expressive-code").querySelector("pre"));
      document.dispatchEvent(new ClipboardEvent("copy", { bubbles: true }));
      return button;
    })()`;
    await v.open("https://fleetd.sh/docs/updating-and-uninstall");
    await v.run(`${copy(true)}.click()`);
    await v.quiet();
    assert.deepEqual(v.events(), ["$pageview /docs/updating-and-uninstall"]);
    await v.open("https://fleetd.sh/docs/install");
    await v.run(`${copy(false)}; 1`);
    await v.counts(3);
    await v.open("https://fleetd.sh/docs/install");
    await v.run("document.querySelector('button[data-code*=\"https://fleetd.sh\"]').click()");
    await v.counts(5);
    assert.deepEqual(v.events().slice(1), ["$pageview /docs/install", "copy_install", "$pageview /docs/install", "copy_install"]);
    await v.close();
  },
  async "a visit with no source is direct, its links stay as they are, and a test link marks it"() {
    const v = await visitor();
    await v.open("https://fleetd.sh/");
    await v.run("document.querySelector('header a.up').click()");
    assert.equal(await v.at((href) => href.includes("app.fleetd.dev")), "https://app.fleetd.dev/?sign-up");
    await v.counts(2);
    assert.equal(v.counted[0].properties.$referring_domain, "$direct");
    assert.equal("test" in v.counted[0].properties, false);
    await v.open("https://fleetd.sh/pricing?utm_source=test");
    await v.counts(3);
    assert.equal(v.counted[2].properties.test, true);
    await v.close();
  },
  async "copying the install command, downloading and signing in count; a missing page says only that"() {
    const v = await visitor();
    await v.open("https://fleetd.sh/");
    await v.run("document.querySelector('[data-copy]').click(); document.querySelector('[data-copy]').click(); 1");
    await v.run("addEventListener('click', (e) => e.preventDefault()); document.querySelector('a[href=\"/download/mac\"]').click(); document.querySelector('header a.in').click(); 1");
    await v.counts(4);
    await v.quiet();
    assert.deepEqual(v.events(), ["$pageview /", "copy_install", "download", "sign_in"]);
    await v.open("https://fleetd.sh/some/secret-abc123?token=1");
    await v.counts(5);
    assert.equal(v.events().at(-1), "$pageview /404");
    assert.ok(!JSON.stringify(v.counted).includes("secret"));
    assert.deepEqual(await v.stored(), NOTHING);
    await v.close();
  },
  async "an error in the site's code is sent scrubbed, once; an extension's isn't"() {
    const script = `function broke() { throw new TypeError('no jo@example.com at https://fleetd.sh/x?token=1 "a quoted text that is longer than a name"'); }
      addEventListener("load", () => {
        setTimeout(broke);
        setTimeout(broke);
        if (location.hash) setTimeout(() => document.querySelector(location.hash + "!"));
        setTimeout(() => { const e = new Error("theirs"); e.stack = "Error: theirs\\n at x (chrome-extension://abc/x.js:1:1)"; reportError(e); });
      });`;
    const v = await visitor({ script });
    await v.open("https://fleetd.sh/pricing?token=1");
    await v.counts(2);
    await v.quiet();
    assert.equal(v.counted.length, 2);
    const [error] = v.counted[1].properties.$exception_list;
    assert.equal(error.type, "TypeError");
    assert.equal(error.value, 'no … at … "…"');
    const last = error.stacktrace.frames.at(-1);
    assert.equal(last.function, "broke");
    assert.equal(last.filename, "/pricing");
    assert.ok(last.lineno > 0 && last.colno > 0);
    // An address anyone can make up, and an error that quotes it.
    v.counted.length = 0;
    await v.open("https://fleetd.sh/qmxvkzptbn47.js?q=qmxvkzptbn47#qmxvkzptbn47");
    await v.counts(3);
    assert.deepEqual(v.events(), ["$pageview /404", "$exception /404", "$exception /404"]);
    assert.equal(v.counted[1].properties.$exception_list[0].stacktrace.frames.at(-1).filename, "/404");
    assert.ok(!JSON.stringify(v.counted).includes("qmxvkzptbn47"));
    await v.close();

    const no = await visitor({ script, before: "Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true })" });
    await no.open("https://fleetd.sh/pricing");
    await no.counts(1);
    await no.quiet();
    assert.deepEqual(no.events(), ["$pageview /pricing"]);
    assert.deepEqual(await no.stored(), NOTHING);
    await no.close();
  },
  async "the choice comes below what is on screen, moves nothing, and is as easy to refuse as to accept"() {
    // Without the site's fonts: one that comes late moves the page by itself. In two parts, as over a slow line: the first
    // is no higher than the screen, and the scrollbar the rest brings mustn't move it.
    const blocked = fs.readdirSync(path.join(SITE, "fonts"), { recursive: true }).map((file) => `/fonts/${file}`);
    for (const [url, ...size] of [["https://fleetd.sh/", 1280, 800], ["https://fleetd.sh/", 430, 932], ["https://fleetd.sh/", 768, 1024], ["https://fleetd.sh/pricing", 390, 844]]) {
      const v = await visitor({ size, blocked, parts: true, before: "window.shifts = []; new PerformanceObserver((l) => { for (const s of l.getEntries()) if (s.value > 0.001) shifts.push(s.value + ' ' + s.sources.map(({ node, previousRect: a, currentRect: b }) => `${node?.nodeName}.${node?.className} ${a.x},${a.y} ${a.width}x${a.height} to ${b.x},${b.y} ${b.width}x${b.height}`)); }).observe({ type: 'layout-shift', buffered: true })" });
      await v.open(url);
      await until("the choice", () => v.run("!!document.querySelector('.replays button')"));
      const seen = await v.run(`(() => {
        const [no, yes] = [...document.querySelectorAll(".replays button")];
        const look = (b) => { const { width, height } = b.getBoundingClientRect(); const s = getComputedStyle(b); return [Math.round(width), Math.round(height), s.color, s.backgroundColor, s.borderColor, s.font].join(" "); };
        return { words: no.textContent + yes.textContent, no: look(no), yes: look(yes), below: document.querySelector(".replays").getBoundingClientRect().top >= innerHeight, position: getComputedStyle(document.querySelector(".replays")).position, shifts };
      })()`);
      assert.deepEqual(seen, { words: "NoYes", no: seen.yes, yes: seen.yes, below: true, position: "static", shifts: [] });
      assert.deepEqual(await v.stored(), NOTHING);
      await v.close();
    }
  },
  async "after a no the choice is gone for good and only the plain count is left"() {
    const v = await visitor({ script: 'addEventListener("load", () => setTimeout(() => { if (localStorage["fleetd-replays"]) throw new Error("late"); }, 50))' });
    await v.open("https://fleetd.sh/");
    await say(v, "No");
    await until("the choice to go", () => v.run("!document.querySelector('.replays')"));
    await v.open("https://fleetd.sh/pricing");
    await v.open("https://fleetd.sh/");
    await v.run("document.querySelector('header a.up').click()");
    assert.equal(await v.at((href) => href.includes("app.fleetd.dev")), "https://app.fleetd.dev/?sign-up");
    await v.open("https://fleetd.sh/terms");
    await v.counts(5);
    await v.quiet();
    assert.deepEqual(v.events(), ["$pageview /", "$pageview /pricing", "$pageview /", "sign_up", "$pageview /terms"]);
    for (const { distinct_id: id, properties } of v.counted) assert.deepEqual([id, properties.$cookieless_mode, "consented" in properties], ["$posthog_cookieless", true, false]);
    assert.deepEqual(v.requests.filter((url) => /posthog|replay|visit\/(?!count)/u.test(url)), []);
    assert.deepEqual(await v.stored(), { ...NOTHING, local: { "fleetd-replays": "no" } });
    assert.equal(await v.run("!!document.querySelector('.replays')"), false);
    await v.close();
  },
  async "an answer given on another page or in another tab shows on the pages already open"() {
    const offered = "!!document.querySelector('.replays')";
    const pressed = "document.querySelector('.replays [aria-pressed=\"true\"]')?.textContent";
    const v = await visitor();
    await v.open("https://fleetd.sh/");
    await until("the choice", () => v.run(offered));
    await v.run("window.same = true; document.querySelector('.replays a').click()");
    await v.at((href) => href.includes("/privacy"));
    await say(v, "No");
    await v.run("history.back()");
    await v.at((href) => href === "https://fleetd.sh/");
    assert.equal(await v.run("window.same"), true, "the browser kept the page");
    await until("the answered choice to go", async () => !(await v.run(offered)));
    await v.close();

    const home = await visitor();
    await home.open("https://fleetd.sh/");
    await until("the choice", () => home.run(offered));
    const privacy = await visitor({ beside: home });
    await privacy.open("https://fleetd.sh/privacy");
    const other = await visitor({ beside: home });
    await other.open("https://fleetd.sh/pricing");
    await until("the choice", () => other.run(offered));
    await say(home, "Yes");
    await until("Yes on /privacy", () => privacy.run(`${pressed} === "Yes"`));
    await until("the other tab's choice to go", async () => !(await other.run(offered)));
    await say(privacy, "No");
    await until("No on /privacy", () => privacy.run(`${pressed} === "No"`));
    await until("the id to go", () => home.run("!localStorage['fleetd-visitor']"));
    await home.run("localStorage.clear()");
    await until("no answer on /privacy", () => privacy.run(`!${pressed}`));
    await home.close();
  },
  async "Global Privacy Control is a no: no choice, nothing stored"() {
    const v = await visitor({ before: "Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true })" });
    await v.open("https://fleetd.sh/");
    await v.counts(1);
    await v.quiet();
    assert.equal(await v.run("!!document.querySelector('.replays')"), false);
    assert.deepEqual(await v.stored(), NOTHING);
    await v.open("https://fleetd.sh/privacy");
    await until("the page to say so", () => v.run("document.querySelector('.replays')?.textContent.includes('says no for you') && !document.querySelector('.replays button')"));
    await v.close();
  },
  async "after a yes, and not before, the visit has an id and a replay that holds none of the page's words"() {
    const v = await visitor();
    await v.open("https://fleetd.sh/?utm_source=x&keep=secret-query");
    await v.counts(1);
    await v.quiet();
    assert.deepEqual(v.requests.filter((url) => /posthog|replay/u.test(url)), []);
    assert.deepEqual(await v.stored(), NOTHING);
    await say(v, "Yes");
    await v.counts(2);
    const [, { distinct_id: id, properties }] = v.counted;
    assert.deepEqual(v.events(), ["$pageview /", "replays_accepted /"], "one page opened is one view");
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4/u);
    const { $raw_user_agent: agent, $cookieless_mode: cookieless, utm_medium: medium, utm_campaign: campaign, ...common } = FIELDS;
    assert.deepEqual(properties, { ...common, $referring_domain: "$direct", consented: true, $session_id: properties.$session_id });
    await until("a replay", async () => (await move(v), unpacked(v.replayed).some(({ type }) => type === 2)));
    // Someone reads on: what changes on the page is masked too.
    await v.run("document.querySelector('.facts').append('a word added later'); document.querySelector('.facts').title = 'a title added later'; 1");
    await v.open("https://fleetd.sh/pricing");
    await v.counts(3);
    assert.equal(v.counted[2].distinct_id, id);
    assert.equal(v.counted[2].properties.$session_id, properties.$session_id);
    await until("the next page's replay", async () => (await move(v), 1) && unpacked(v.replayed).filter(({ type }) => type === 2).length >= 2);

    for (const { event, properties: sent } of v.replayed) {
      assert.equal(event, "$snapshot");
      assert.deepEqual([sent.distinct_id, sent.$session_id, sent.surface, sent.consented], [id, properties.$session_id, "site", true]);
      const known = new Set(["token", "distinct_id", "$session_id", "$window_id", "$snapshot_data", "$snapshot_bytes", "$lib", "$lib_version", "surface", "release", "consented", "$process_person_profile", "$geoip_disable"]);
      assert.deepEqual(Object.keys(sent).filter((key) => !known.has(key)), []);
    }
    const events = unpacked(v.replayed);
    const texts = [];
    const attributes = new Set();
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (node.type === 3 && !node.isStyle && typeof node.textContent === "string") texts.push(node.textContent);
      if (typeof node.value === "string" && "id" in node) texts.push(node.value);
      for (const [name, value] of Object.entries(node.attributes ?? {})) if (typeof value === "string" && !/^(rr_.*|_cssText|class|id|style|dir|lang|type|rel|media|hidden|open|disabled|colspan|rowspan|width|height|data-theme)$/u.test(name) && !/^\**$/u.test(value)) attributes.add(`${name}=${value}`);
      for (const child of Object.values(node)) if (typeof child === "object") walk(child);
    };
    events.forEach(({ data }) => walk(data));
    assert.ok(texts.length > 200, `only ${texts.length} texts in the replay`);
    assert.deepEqual(texts.filter((text) => /[^\s*]/u.test(text) && text !== "SCRIPT_PLACEHOLDER"), []);
    assert.deepEqual([...attributes], []);
    const all = JSON.stringify(events);
    for (const word of ["secret-query", "Software factories", "added later", "curl -fsSL"]) assert.ok(!all.includes(word), word);
    assert.deepEqual([...new Set(events.filter(({ type }) => type === 4).map(({ data }) => data.href))].sort(), ["https://fleetd.sh/", "https://fleetd.sh/pricing"]);

    const { local, ...rest } = await v.stored();
    assert.deepEqual(Object.keys(local).sort(), ["fleetd-replays", "fleetd-visitor"]);
    assert.match(local["fleetd-replays"], /^yes:\d{4}-\d\d-\d\d$/u);
    assert.deepEqual({ ...rest, local: {} }, NOTHING);

    await v.open("https://fleetd.sh/privacy");
    await until("the answer", () => v.run("document.querySelector('.replays [aria-pressed=\"true\"]')?.textContent === 'Yes'"));
    await v.quiet();
    await say(v, "No");
    await say(v, "Yes");
    await v.counts(5);
    assert.notEqual(v.counted[4].distinct_id, id, "a new yes is someone new");
    assert.notEqual(v.counted[4].properties.$session_id, properties.$session_id);
    await say(v, "No");
    const [pieces, counts] = [v.replayed.length, v.counted.length];
    await v.run("document.body.append('more'); scrollTo(0, 500)");
    await move(v);
    await v.open("https://fleetd.sh/terms");
    await v.counts(counts + 1);
    await v.quiet();
    assert.equal(v.replayed.length, pieces);
    assert.equal(v.counted.at(-1).distinct_id, "$posthog_cookieless");
    assert.deepEqual(await v.stored(), { ...NOTHING, local: { "fleetd-replays": "no" } });
    await v.close();
  },
  async "a yes and Sign up at once: the visit is there under the id the link takes along"() {
    const v = await visitor();
    await v.open("https://fleetd.sh/?utm_source=x");
    await until("the choice", () => v.run("!!document.querySelector('.replays button')"));
    await v.run("document.querySelectorAll('.replays button')[1].click(); document.querySelector('header a.up').click()");
    const href = await v.at((at) => at.includes("app.fleetd.dev"));
    await v.counts(3);
    const [, after, click] = v.counted;
    assert.deepEqual([after.event, after.properties.consented, click.properties.target], ["replays_accepted", true, "sign_up"]);
    assert.equal(click.distinct_id, after.distinct_id);
    assert.equal(href, `https://app.fleetd.dev/?sign-up&utm_source=x&vid=${after.distinct_id}`);
    await v.close();
  },
  async "nothing is sent from the phone app's policy pages, a preview or a robot"() {
    for (const [url, options] of [
      ["https://fleetd.sh/privacy?app=1", {}],
      ["https://preview.example/", {}],
      ["https://fleetd.sh/", { agent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" }],
    ]) {
      const v = await visitor(options);
      await v.open(url);
      await v.quiet();
      assert.deepEqual(v.counted, []);
      assert.deepEqual(v.requests.filter((r) => r.includes("/visit/")), []);
      assert.deepEqual(await v.stored(), NOTHING);
      await v.close();
    }
  },
  async "with PostHog down, or visit.js blocked, the page and its links work"() {
    for (const options of [{ posthog: () => Promise.reject(new Error("down")) }, { posthog: () => new Promise(() => {}) }, { blocked: ["/visit.js"] }, { yes: true, blocked: ["/visit/event", "/replay.js"] }, { yes: true, blocked: ["/visit/s/", "/posthog/recorder.js"] }]) {
      const v = await visitor(options);
      await v.open("https://fleetd.sh/");
      if (options.yes) await say(v, "Yes");
      await v.run("document.querySelector('header a[href=\"/pricing\"]').click()");
      await v.at((href) => href === "https://fleetd.sh/pricing");
      await v.close();
    }
  },
};

async function pictures(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const all = [["phone", 390, 844], ["desktop", 1280, 800], ["large-phone", 430, 932]].flatMap((size) => ["dark", "light"].flatMap((theme) => ["home", "pricing", "privacy"].map((page) => [size, theme, page])));
  await Promise.all(all.map(async ([[size, width, height], theme, page]) => {
    const v = await visitor({ size: [width, height], before: `if (location.hostname === "fleetd.sh") localStorage.setItem("starlight-theme", "${theme}")` });
    await v.open(`https://fleetd.sh/${page === "home" ? "" : page}`);
    await until("the choice", () => v.run("!!document.querySelector('.replays button')"));
    await v.run("document.querySelector('.replays').scrollIntoView({ block: 'center', behavior: 'instant' })");
    await new Promise((r) => setTimeout(r, 1500));
    const { data } = await v.on("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(dir, `${page}-${size}-${theme}.png`), Buffer.from(data, "base64"));
    await v.close();
  }));
}
if (process.argv.includes("--pictures")) {
  await pictures(process.argv[process.argv.indexOf("--pictures") + 1]);
  kill();
  await gone;
  process.exit(0);
}

// Side by side, as many as there are cores: each has visitors of its own, in browser profiles of their own.
let failures = 0;
const left = Object.entries(checks);
await Promise.all(
  Array.from({ length: os.availableParallelism() }, async () => {
    for (let next = left.shift(); next; next = left.shift()) {
      const [what, check] = next;
      try {
        await check();
        console.log(`ok  ${what}`);
      } catch (error) {
        failures += 1;
        console.error(`not ok  ${what}\n${error.stack}`);
      }
    }
  }),
);
kill();
await gone;
process.exit(failures ? 1 : 0);
