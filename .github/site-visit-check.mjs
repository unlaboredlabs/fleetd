// What a visit to fleetd.sh sends and stores. Run by CI's `site` job from the repo root, after the docs are built:
//   node .github/site-visit-check.mjs            checks; --print also shows a visit's fields
// Opens the site's pages at https://fleetd.sh in headless Chrome ($CHROME, else google-chrome or chromium on PATH), with
// every request answered here: the site's own through its Worker (site/cloudflare/worker.mjs) from site/, PostHog by a
// stand-in that keeps what it is sent, anything else refused. So it proves, on the shipped code and without a network:
//   - a visit is counted with its source, exactly the fields of FIELDS, and nothing is stored on the device;
//   - the source goes along to the next page and to sign-up, and off the address;
//   - an id or a token in the referring site's name, or anything a link's author typed, never leaves the device;
//   - the clicks that matter count, each under its name;
//   - an error in the site's own code is sent scrubbed, and not at all with Global Privacy Control;
//   - a policy page opened inside the phone app (?app=1), a preview, and a robot send nothing;
//   - with PostHog down or visit.js blocked, the page and its links work.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
const chrome = spawn(name, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], {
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
/** `check` until it holds, 15 s at most. */
async function until(what, check) {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const found = await check();
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ---- A visitor ---------------------------------------------------------------------------------------------------------

/** site/ as the Worker's static files, each page ending in the inline `script`, when there is one. */
const assets = (script) => ({
  fetch(request) {
    const file = path.join(SITE, decodeURIComponent(new URL(request.url).pathname));
    const found = file.startsWith(SITE + path.sep) && fs.statSync(file, { throwIfNoEntry: false })?.isFile();
    const bytes = fs.readFileSync(found ? file : path.join(SITE, "404.html"));
    const page = !found || file.endsWith(".html");
    return new Response(script && page ? bytes.toString().replace("</body>", `<script>${script}</script></body>`) : bytes, { status: found ? 200 : 404 });
  },
});

/** A new visitor, in a browser profile of their own: `counted` is what PostHog got, `requests` every address asked for. */
async function visitor({ agent = AGENT, posthog = () => new Response("{}"), blocked = [], before = "", script = "" } = {}) {
  const { browserContextId } = await cdp("Target.createBrowserContext");
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const on = (method, params) => cdp(method, params, sessionId);
  const counted = [];
  const requests = [];
  const upstream = async (url, init) => {
    assert.equal(url, "https://eu.i.posthog.com/i/v0/e/");
    assert.deepEqual(init.headers, { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" });
    counted.push(JSON.parse(new TextDecoder().decode(init.body)));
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
      const response = url.hostname === "app.fleetd.dev"
        ? new Response("<title>app</title>", { headers: { "content-type": "text/html" } })
        : await serve(
            new Request(request.url, { method: request.method, headers: { ...request.headers, "cf-connecting-ip": "203.0.113.7" }, body: request.postData }),
            { ASSETS: assets(script) },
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
    counted,
    requests,
    run,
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
    for (const options of [{ posthog: () => Promise.reject(new Error("down")) }, { posthog: () => new Promise(() => {}) }, { blocked: ["/visit.js"] }]) {
      const v = await visitor(options);
      await v.open("https://fleetd.sh/");
      await v.run("document.querySelector('header a[href=\"/pricing\"]').click()");
      await v.at((href) => href === "https://fleetd.sh/pricing");
      await v.close();
    }
  },
};

// Side by side: each has visitors of its own, in browser profiles of their own.
let failures = 0;
await Promise.all(
  Object.entries(checks).map(async ([what, check]) => {
    try {
      await check();
      console.log(`ok  ${what}`);
    } catch (error) {
      failures += 1;
      console.error(`not ok  ${what}\n${error.stack}`);
    }
  }),
);
kill();
await gone;
process.exit(failures ? 1 : 0);
