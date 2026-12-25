import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DMG, FEED, RELEASES } from "./download-mac.mjs";
import { serve } from "./worker.mjs";
import { signS3Request, upload as uploadMobileUpdates } from "../mobile-updates.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

const media = "https://media.unlabored.net";
const env = { ASSETS: { fetch: (request) => new Response(new URL(request.url).pathname) } };
const get = (path, headers = {}, fetcher = (url) => new Response(url), method = "GET") =>
  serve(new Request(`https://fleetd.sh${path}`, { headers, method }), env, {}, fetcher);

const security = {
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://media.unlabored.net; media-src 'self' https://media.unlabored.net; font-src 'self' data:; connect-src 'self' https://accounts.fleetd.dev; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; upgrade-insecure-requests",
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
};
const installer = { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" };
const feedCache = { "cache-control": "private, max-age=0" };
const protocol = {
  ...feedCache,
  "content-type": "multipart/mixed; boundary=fleetd-update",
  "expo-protocol-version": "1",
  "expo-sfv-version": "0",
  vary: "expo-channel-name, expo-runtime-version, expo-platform, eas-client-id",
};

function checkHeaders(response, expected) {
  for (const [key, value] of Object.entries(expected)) assert.equal(response.headers.get(key), value, key);
}

test("HTTP upgrades in place and www redirects to the apex without losing path or query", async () => {
  for (const hostname of ["fleetd.sh", "www.fleetd.sh"]) {
    const upgrade = await serve(new Request(`http://${hostname}/docs/cli?q=1`), env);
    assert.equal(upgrade.status, 308);
    assert.equal(upgrade.headers.get("location"), `https://${hostname}/docs/cli?q=1`);
  }
  const redirect = await serve(new Request("https://www.fleetd.sh/docs/cli?q=1"), env);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), "https://fleetd.sh/docs/cli?q=1");
});

test("only curl, Wget and fetch at / get the installer, with separate browser caching", async () => {
  for (const agent of ["curl/8.1", "Wget/1.2", "fetch/", "curl/1 extra", "Curl/8", "wget/1"]) {
    const response = await get("/?download", { "user-agent": agent });
    assert.equal(await response.text(), "/install.sh");
    checkHeaders(response, { ...security, ...installer, vary: "User-Agent" });
  }
  for (const agent of ["Mozilla/5.0", "Googlebot/2.1", "bingbot/2.0", "OAI-SearchBot/1.0", "ClaudeBot/1.0", "curl", "bot curl/8", ""]) {
    const response = await get("/", { "user-agent": agent });
    assert.equal(await response.text(), "/home.html");
    checkHeaders(response, security);
    checkHeaders(response, { vary: "User-Agent" });
    assert.equal(response.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  }
  checkHeaders(await get("/install.sh"), installer);
  assert.equal(await (await get("/pricing", { "user-agent": "curl/8" })).text(), "/pricing.html");
});

test("page aliases redirect to the canonical path, preserving queries and missing-page status", async () => {
  for (const [alias, canonical] of [["/docs/", "/docs"], ["/docs/install/", "/docs/install"], ["/pricing/", "/pricing"], ["/home/", "/"]]) {
    const response = await get(alias + "?ref=a%2Fb");
    assert.equal(response.status, 308, alias);
    assert.equal(response.headers.get("location"), canonical + "?ref=a%2Fb");
  }
  const missing = { ASSETS: { fetch: () => new Response("missing", { status: 404 }) } };
  assert.equal((await serve(new Request("https://fleetd.sh/docs/unknown/"), missing, {})).status, 404);
  assert.equal((await get("/docs")).status, 200);
});

test("redirects encode query components for Location and the URL again for the HTML link", async () => {
  for (const [path, destination] of [["/docs/cli", "/docs/reference/cli"], ["/pricing.html", "/pricing"],
    ["/updates/edge/assets/file", `${media}/updates/edge/assets/file`]]) {
    const response = await get(`${path}?ref=foo+bar&next=a%2fb&ref=%2B&flag&empty=`, { accept: "text/html" });
    assert.equal(response.headers.get("location"), `${destination}?ref=foo%20bar&next=a%2Fb&ref=%2B&flag&empty=`);
    assert.ok((await response.text()).includes(`<a href="${destination}?ref=foo%2520bar&next=a%252Fb&ref=%252B&flag&empty=">here</a>`));
  }
});

test("the phone's links to the app are JSON at the addresses Apple and Google read", async () => {
  for (const file of ["apple-app-site-association", "assetlinks.json"]) {
    const kept = fs.readFileSync(new URL(`../.well-known/${file}`, import.meta.url), "utf8");
    JSON.parse(kept);
    const env = { ASSETS: { fetch: (request) => new URL(request.url).pathname === `/.well-known/${file}` ? new Response(kept) : new Response("missing", { status: 404 }) } };
    const response = await serve(new Request(`https://fleetd.sh/.well-known/${file}`), env, {});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(await response.text(), kept);
  }
});

test("static assets handle single byte ranges even when the binding ignores them", async () => {
  const assets = { ASSETS: { fetch: () => new Response("abcdef", { headers: { etag: '"v1"', "content-length": "6" } }) } };
  const read = (range, headers, method = "GET") => serve(new Request("https://fleetd.sh/hero/fold-phone-dark.mp4", {
    headers: { range: `bytes=${range}`, ...headers }, method,
  }), assets);
  for (const [range, expected, body] of [["0-1", "0-1", "ab"], ["3-", "3-5", "def"], ["-2", "4-5", "ef"], ["2-8", "2-5", "cdef"]]) {
    const response = await read(range);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), `bytes ${expected}/6`);
    assert.equal(response.headers.get("accept-ranges"), "bytes");
    assert.equal(response.headers.get("content-length"), String(body.length));
    assert.equal(await response.text(), body);
  }
  const head = await read("0-1", { "if-range": '"v1"' }, "HEAD");
  assert.equal(head.status, 206);
  assert.equal(await head.text(), "");
  assert.equal((await read("0-1", { "if-range": '"other"' })).status, 200);
  assert.equal((await read("0-1,4-5")).status, 200);
  const invalid = await read("6-");
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), "bytes */6");
});

test("the Mac links give the image in the updater's build's own release, else edge's, else the release's page", async () => {
  const feed = (url) => `version: 0.9.896+20261225.2c87852\nfiles:\n  - url: ${url}\n`;
  const pinned = feed("https://github.com/unlaboredlabs/fleetd/releases/download/build-0.9.896/fleetd-desktop-macos-universal-2ff41b1069f8525a.zip");
  const own = "https://github.com/unlaboredlabs/fleetd/releases/download/build-0.9.896/fleetd-desktop-macos-universal.dmg";
  for (const [body, status, there, expected] of [
    [pinned, 200, [own, DMG], own],
    [pinned, 200, [own], own],
    // A build from before its release had the image.
    [pinned, 200, [DMG], DMG],
    // A feed that names no build's release, one that isn't there, and GitHub not answering.
    [feed("fleetd-desktop-macos-universal.zip"), 200, [own, DMG], DMG],
    ["Not Found", 404, [own, DMG], DMG],
    [null, 0, [DMG], DMG],
    [pinned, 200, [], RELEASES],
    [null, 0, null, RELEASES],
  ]) {
    for (const path of ["/download/mac", "/download/mac/", "/api/download-mac"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await get(path, {}, async (url, init) => {
          if (url === FEED) {
            if (body === null) throw new Error("offline");
            return new Response(body, { status });
          }
          assert.equal(init.method, "HEAD");
          assert.equal(init.redirect, "manual");
          if (!there) throw new Error("offline");
          return new Response(null, { status: there.includes(url) ? 302 : 404 });
        }, method);
        checkHeaders(response, security);
        assert.equal(response.status, 302);
        assert.equal(response.headers.get("location"), expected);
        assert.equal(response.headers.get("cache-control"), "public, max-age=0");
      }
    }
  }
});

test("the Mac link's answer is kept only when it found an image", async () => {
  const kept = new Map();
  globalThis.caches = { default: { match: async (key) => kept.get(key)?.clone(), put: async (key, response) => void kept.set(key, response) } };
  try {
    const waits = [];
    const ask = (there) => serve(new Request("https://fleetd.sh/download/mac"), {}, { waitUntil: (p) => waits.push(p) },
      async (url) => new Response(null, { status: there && url === DMG ? 302 : 404 }));
    assert.equal((await ask(false)).headers.get("location"), RELEASES);
    assert.equal((await ask(true)).headers.get("location"), DMG);
    await Promise.all(waits);
    assert.equal((await ask(false)).headers.get("location"), DMG);
  } finally {
    delete globalThis.caches;
  }
});

const expo = { "expo-channel-name": "edge", "expo-platform": "ios", "expo-runtime-version": "1.0_test-X" };
test("304s omit Content-Type, keep caching headers, and retain security headers only for proxied feeds", async () => {
  const cached = () => new Response(null, { status: 304, headers: { "content-type": "text/plain", etag: '"v1"' } });
  for (const path of ["/install.sh", "/docs", "/updates", "/updates/edge/served.txt"]) {
    const request = new Request(`https://fleetd.sh${path}`, { headers: { ...expo, "if-none-match": '"v1"' } });
    const response = await serve(request, { ASSETS: { fetch: cached } }, {}, cached);
    assert.equal(response.status, 304);
    assert.equal(response.headers.has("content-type"), false);
    assert.equal(response.headers.get("etag"), '"v1"');
    if (path.startsWith("/updates")) {
      checkHeaders(response, security);
      assert.equal(response.headers.get("cache-control"), "private, max-age=0");
    } else {
      for (const key of Object.keys(security)) assert.equal(response.headers.has(key), false);
      assert.equal(response.headers.get("cache-control"), path === "/install.sh" ? "public, max-age=300" : "public, max-age=0, must-revalidate");
    }
  }
});

test("stage10 wins over stage50, stable ignores rollout and each platform keeps its own manifest", async () => {
  const groups = [["00", "stage10/"], ["0F", "stage10/"], ["19", "stage10/"], ["1a", "stage10/"], ["1A", "stage10/"],
    ["1b", "stage50/"], ["7f", "stage50/"], ["80", ""], ["ff", ""], ["zz", ""], ["0", ""], ["", ""]];
  for (const [prefix, stage] of groups) {
    for (const channel of ["edge", "stable"]) {
      for (const platform of ["ios", "android"]) {
        const headers = { ...expo, "expo-channel-name": channel, "expo-platform": platform };
        if (prefix) headers["eas-client-id"] = prefix + "000000-0000-0000-0000-000000000000";
        const response = await get("/updates?test=1", headers);
        assert.equal(await response.text(), `${media}/updates/${channel}/${channel === "edge" ? stage : ""}1.0_test-X/${platform}?test=1`);
        checkHeaders(response, security);
        checkHeaders(response, protocol);
      }
    }
  }
});

test("bad or missing Expo headers never proxy; unknown runtime preserves the R2 miss", async () => {
  for (const bad of [{ "expo-channel-name": "test" }, { "expo-platform": "web" }, ...["", "-x", "../runtime", "x/y", "x".repeat(129)].map((runtime) => ({ "expo-runtime-version": runtime }))]) {
    const response = await get("/updates", { ...expo, ...bad }, () => assert.fail("unexpected proxy"));
    checkHeaders(response, protocol);
  }
  const miss = await get("/updates", { ...expo, "expo-runtime-version": "x".repeat(128) }, () => new Response("absent", { status: 404 }));
  assert.equal(miss.status, 404);
  assert.equal(await miss.text(), "absent");
  checkHeaders(miss, protocol);
  assert.equal((await get("/updates/")).headers.has("expo-protocol-version"), false);
});

test("both feed channels redirect only single assets and proxy other files, not private request headers", async () => {
  for (const channel of ["edge", "stable"]) {
    const asset = `/updates/${channel}/assets/file.bundle?download=1`;
    const response = await get(asset);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), media + asset);
    for (const file of ["updates.txt", "served.txt", "assets/sub/file", "stage10/runtime/ios"]) {
      const path = `/updates/${channel}/${file}`;
      const feed = await get(path, { cookie: "example", range: "bytes=0-9" }, (url, init) => {
        assert.equal(url, media + path);
        assert.deepEqual([...init.headers], [["range", "bytes=0-9"]]);
        return new Response("feed", { status: 206, headers: { "cache-control": "no-store" } });
      });
      assert.equal(feed.status, 206);
      checkHeaders(feed, security);
      if (file.endsWith(".txt")) checkHeaders(feed, feedCache);
      else assert.equal(feed.headers.get("cache-control"), "no-store");
    }
  }
  await get("/updates/other/served.txt", {}, () => assert.fail("unexpected channel"));
});

test("edge caching makes hashed assets immutable while HTML, search entry and update feeds stay fresh", async () => {
  const immutable = [
    "/docs/_astro/index.5vQeOqKS.css",
    "/docs/_astro/page.cNngjUgL.js",
    "/docs/_astro/icon.C-OYBwkn.svg",
    "/docs/pagefind/fragment/en_13f4304.pf_fragment",
    "/docs/pagefind/index/en_332845e.pf_index",
    "/docs/pagefind/pagefind.en_8d7f322da0.pf_meta",
    "/showcase-lead-dark.1111111111111111.mp4",
  ];
  for (const p of immutable) {
    assert.equal((await get(p)).headers.get("cache-control"), "public, max-age=31536000, immutable", p);
  }
  // 404s on hashed paths must never be cached as immutable.
  const missEnv = { ASSETS: { fetch: () => new Response("missing", { status: 404 }) } };
  const miss = await serve(new Request("https://fleetd.sh/docs/_astro/missing.deadbeef.js"), missEnv, {});
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get("cache-control"), "public, max-age=0, must-revalidate");

  for (const p of ["/fonts/geist-sans.woff2", "/docs/fonts/Geist-Variable.woff2"]) {
    assert.equal((await get(p)).headers.get("cache-control"), "public, max-age=86400, stale-while-revalidate=604800", p);
  }
  for (const p of ["/hero/fold-phone-dark.mp4", "/hero/back.webp", "/factory/linen.webp", "/docs/img/chat.png", "/favicon.ico"]) {
    assert.equal((await get(p)).headers.get("cache-control"), "public, max-age=3600, stale-while-revalidate=86400", p);
  }
  for (const p of ["/pebble.js", "/legal.css", "/legal.js", "/docs/pagefind/pagefind.js", "/docs/pagefind/wasm.en.pagefind"]) {
    assert.equal((await get(p)).headers.get("cache-control"), "public, max-age=300, stale-while-revalidate=3600", p);
  }
  // HTML pages and pagefind-entry.json must revalidate so deploys never serve stale pointers to hashed chunks.
  for (const p of ["/", "/pricing", "/docs", "/docs/install", "/terms", "/docs/pagefind/pagefind-entry.json", "/robots.txt"]) {
    assert.equal((await get(p)).headers.get("cache-control"), "public, max-age=0, must-revalidate", p);
  }
  // Content-addressed OTA asset redirects are immutable; update feeds stay private, max-age=0.
  assert.equal((await get("/updates/edge/assets/abc123.bundle")).headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal((await get("/updates/edge/served.txt")).headers.get("cache-control"), "private, max-age=0");
  assert.equal((await get("/updates", expo)).headers.get("cache-control"), "private, max-age=0");
});

test("Range requests stream and cancel upstream early instead of buffering whole videos", async () => {
  const chunkSize = 65536;
  const totalChunks = 64; // 4 MiB
  const totalSize = chunkSize * totalChunks;
  let pulled = 0;
  let cancelled = false;
  const assets = {
    ASSETS: {
      fetch: (req) => {
        if (req.method === "HEAD") {
          return new Response(null, { status: 200, headers: { "content-length": String(totalSize), etag: '"v1"' } });
        }
        pulled = 0;
        cancelled = false;
        const body = new ReadableStream({
          pull(controller) {
            if (pulled >= totalChunks) {
              controller.close();
              return;
            }
            const buf = new Uint8Array(chunkSize);
            buf.fill(pulled & 0xff);
            pulled += 1;
            controller.enqueue(buf);
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": String(totalSize), etag: '"v1"' },
        });
      },
    },
  };

  // Initial seek probe reads only the first chunk and cancels upstream.
  const res = await serve(new Request("https://fleetd.sh/hero/fold-phone-dark.mp4", { headers: { range: "bytes=0-1023" } }), assets, {});
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 0-1023/${totalSize}`);
  assert.equal((await res.arrayBuffer()).byteLength, 1024);
  assert.ok(pulled <= 2, `must stop reading early (pulled ${pulled} of ${totalChunks} chunks)`);
  assert.equal(cancelled, true, "must cancel upstream stream once range ends");

  // HEAD with Range reads zero body bytes.
  pulled = 0;
  const head = await serve(new Request("https://fleetd.sh/hero/fold-phone-dark.mp4", { method: "HEAD", headers: { range: "bytes=0-1023" } }), assets, {});
  assert.equal(head.status, 206);
  assert.equal(head.headers.get("content-range"), `bytes 0-1023/${totalSize}`);
  assert.equal(head.headers.get("content-length"), "1024");
  assert.equal(pulled, 0);

  // 416 Range Not Satisfiable cancels upstream and returns an empty body.
  const oob = await serve(new Request("https://fleetd.sh/hero/fold-phone-dark.mp4", { headers: { range: `bytes=${totalSize}-` } }), assets, {});
  assert.equal(oob.status, 416);
  assert.equal(oob.headers.get("content-range"), `bytes */${totalSize}`);
  assert.equal((await oob.arrayBuffer()).byteLength, 0);
  assert.equal(cancelled, true);

  // Native 206 from the Assets binding streams straight through without re-slicing.
  const nativeAssets = {
    ASSETS: {
      fetch: (req) => {
        assert.equal(req.headers.get("range"), "bytes=0-3");
        return new Response("abcd", { status: 206, headers: { "content-range": "bytes 0-3/10", "content-length": "4" } });
      },
    },
  };
  const nativeRes = await serve(new Request("https://fleetd.sh/hero/fold-phone-dark.mp4", { headers: { range: "bytes=0-3" } }), nativeAssets, {});
  assert.equal(nativeRes.status, 206);
  assert.equal(nativeRes.headers.get("accept-ranges"), "bytes");
  assert.equal(await nativeRes.text(), "abcd");
});

test("site/mobile-updates.mjs uploads via signed S3 HTTP with immutable assets, no-store feeds and batch stale delete", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-s3-"));
  const stored = new Map([
    ["updates/edge/assets/kept.bundle", { body: "old", cacheControl: "public, max-age=31536000, immutable" }],
    ["updates/edge/stale-rt/ios", { body: "stale", cacheControl: "no-store" }],
  ]);
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, "http://127.0.0.1");
      assert.match(req.headers.authorization ?? "", /^AWS4-HMAC-SHA256 Credential=testkey\/\d{8}\/auto\/s3\/aws4_request, /);
      const expectedHash = createHash("sha256").update(body).digest("hex");
      assert.equal(req.headers["x-amz-content-sha256"], expectedHash);
      calls.push(`${req.method} ${url.pathname}${url.search}`);
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const items = [...stored.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((k) => `<Contents><Key>${k}</Key></Contents>`)
          .join("");
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
        return;
      }
      if (req.method === "PUT") {
        const key = decodeURIComponent(url.pathname.replace(/^\/fleetd-media\//u, ""));
        stored.set(key, {
          body: body.toString("utf8"),
          contentType: req.headers["content-type"],
          cacheControl: req.headers["cache-control"],
        });
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "POST" && url.searchParams.has("delete")) {
        const xml = body.toString("utf8");
        assert.equal(req.headers["content-md5"], createHash("md5").update(body).digest("base64"));
        for (const m of xml.matchAll(/<Key>(.*?)<\/Key>/gu)) stored.delete(m[1]);
        res.writeHead(200, { "content-type": "application/xml" });
        res.end('<?xml version="1.0"?><DeleteResult></DeleteResult>');
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    fs.mkdirSync(path.join(dir, "rt1"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "kept.bundle"), "old");
    fs.writeFileSync(path.join(dir, "assets", "fresh.bundle"), "fresh-bytes");
    fs.writeFileSync(path.join(dir, "rt1", "ios"), "manifest-bytes");
    fs.writeFileSync(path.join(dir, "served.txt"), "everyone ios rt1 u1\n");

    const { port } = server.address();
    const ok = await uploadMobileUpdates("edge", dir, {
      requireR2: true,
      endpoint: `http://127.0.0.1:${port}`,
      accessKeyId: "testkey",
      secretAccessKey: "testsecret",
    });
    assert.equal(ok, true);
    assert.equal(stored.has("updates/edge/stale-rt/ios"), false, "stale manifest removed via batch delete");
    assert.equal(stored.get("updates/edge/assets/fresh.bundle")?.cacheControl, "public, max-age=31536000, immutable");
    assert.equal(stored.get("updates/edge/rt1/ios")?.cacheControl, "no-store");
    assert.equal(stored.get("updates/edge/served.txt")?.cacheControl, "no-store");
    assert.equal(calls.some((c) => c.startsWith("POST /fleetd-media?delete")), true);
    // Deterministic SigV4 smoke check.
    const sig = signS3Request({
      method: "GET",
      url: "https://example.r2.cloudflarestorage.com/fleetd-media?list-type=2&prefix=updates%2Fedge%2F",
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
      now: new Date("2026-12-21T00:00:00.000Z"),
    });
    assert.match(sig.authorization, /^AWS4-HMAC-SHA256 Credential=AKIA\/20261221\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("site/install.sh downloads large HTTP assets in parallel ranges, handles spaces/lying servers, and refuses corrupted checksums", async () => {
  const installerPath = path.resolve(HERE, "..", "install.sh");
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const osName = process.platform === "darwin" ? "darwin" : "linux";
  const cliName = `fleetd-bun-${osName}-${arch}`;
  const appName = osName === "darwin" ? "fleetd-desktop-macos-universal.zip" : arch === "x64" ? "fleetd-desktop-linux-x86_64.AppImage" : null;
  // 16 MiB + 123 bytes triggers 4-part parallel Range download (>= 16 MiB threshold).
  const payload = Buffer.alloc(16 * 1024 * 1024 + 123, 0x20);
  Buffer.from("#!/bin/sh\necho ok\n# ").copy(payload, 0);
  const sha = createHash("sha256").update(payload).digest("hex");
  const pinnedName = `${cliName}-${sha.slice(0, 16)}`;

  const appPayload = Buffer.alloc(16 * 1024 * 1024 + 45, 0x41);
  const appSha = createHash("sha256").update(appPayload).digest("hex");
  const pinnedAppName = appName
    ? `${appName.slice(0, appName.lastIndexOf("."))}-${appSha.slice(0, 16)}${appName.slice(appName.lastIndexOf("."))}`
    : null;

  const shaMap = { [cliName]: sha };
  if (appName) shaMap[appName] = appSha;
  const releaseJson = JSON.stringify({ channel: "edge", cliVersion: "0.0.1-test", sha256: shaMap });

  let rangeRequests = 0;
  let fullGets = 0;
  let corruptCli = false;
  let corruptApp = false;
  let lieRange = false;
  const serveAsset = (req, res, buf, corrupt) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "accept-ranges": "bytes", "content-length": String(buf.length) });
      res.end();
      return;
    }
    const m = /^bytes=(\d+)-(\d+)$/u.exec(req.headers.range ?? "");
    if (m && !lieRange) {
      rangeRequests += 1;
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), buf.length - 1);
      const slice = Buffer.from(buf.subarray(start, end + 1));
      if (corrupt && start === 0) slice[slice.length - 1] ^= 0xff;
      res.writeHead(206, {
        "accept-ranges": "bytes",
        "content-range": `bytes ${start}-${end}/${buf.length}`,
        "content-length": String(slice.length),
      });
      res.end(slice);
      return;
    }
    if (!m) fullGets += 1;
    res.writeHead(200, { "accept-ranges": "bytes", "content-length": String(buf.length) });
    res.end(buf);
  };
  const server = http.createServer((req, res) => {
    if (req.url === "/release.json") {
      res.writeHead(200, { "content-type": "application/json", "content-length": String(releaseJson.length) });
      res.end(req.method === "HEAD" ? undefined : releaseJson);
      return;
    }
    if (req.url === `/${pinnedName}`) return serveAsset(req, res, payload, corruptCli);
    if (pinnedAppName && req.url === `/${pinnedAppName}`) return serveAsset(req, res, appPayload, corruptApp);
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "install-range-"));
  const spacedTmp = fs.mkdtempSync(path.join(os.tmpdir(), "install tmp dir "));
  try {
    const { port } = server.address();
    // uutils tee can abort on a busy machine when its two pipes get different capacities (uutils/coreutils#15709).
    fs.writeFileSync(path.join(home, "tee"), `#!/bin/sh
ulimit -c 0
echo '2nd pipe should have enough spare' >&2
kill -ABRT $$
`, { mode: 0o755 });
    const env = {
      ...process.env,
      PATH: home + path.delimiter + process.env.PATH,
      HOME: home,
      TMPDIR: spacedTmp,
      FLEETD_BASE_URL: `http://127.0.0.1:${port}`,
      NO_COLOR: "1",
    };
    // 1. Parallel 4-part Range download succeeds even when TMPDIR contains spaces.
    const ok = await execFileAsync("sh", [installerPath, "--no-app", "--no-init"], { env, encoding: "utf8" });
    assert.match(ok.stdout, /Installed fleetd 0\.0\.1-test/);
    assert.equal(rangeRequests, 4, "expected 4 parallel Range chunk requests");
    assert.equal(fullGets, 0, "expected no single-stream fallback");
    const installed = fs.readFileSync(path.join(home, ".fleetd/bin/fleetd"));
    assert.equal(createHash("sha256").update(installed).digest("hex"), sha);

    // 2. A server that advertises Accept-Ranges: bytes on HEAD but returns 200 full bodies on Range GET falls back cleanly.
    lieRange = true;
    fullGets = 0;
    const lieHome = fs.mkdtempSync(path.join(os.tmpdir(), "install-lie-"));
    try {
      const fallback = await execFileAsync("sh", [installerPath, "--no-app", "--no-init"], {
        env: { ...env, HOME: lieHome },
        encoding: "utf8",
      });
      assert.match(fallback.stdout, /Installed fleetd 0\.0\.1-test/);
      assert.equal(fullGets, 1, "expected single-stream fallback after Range 200 rejection");
      const fallbackBin = fs.readFileSync(path.join(lieHome, ".fleetd/bin/fleetd"));
      assert.equal(createHash("sha256").update(fallbackBin).digest("hex"), sha);
    } finally {
      lieRange = false;
      fs.rmSync(lieHome, { recursive: true, force: true });
    }

    // 3. A corrupted Range CLI chunk must fail SHA-256 verification and never install.
    corruptCli = true;
    const badHome = fs.mkdtempSync(path.join(os.tmpdir(), "install-bad-"));
    try {
      await assert.rejects(
        () => execFileAsync("sh", [installerPath, "--no-app", "--no-init"], { env: { ...env, HOME: badHome }, encoding: "utf8" }),
        (err) => err.code === 1 && /checksum mismatch/.test(err.stderr),
      );
      assert.equal(fs.existsSync(path.join(badHome, ".fleetd/bin/fleetd")), false);
    } finally {
      corruptCli = false;
      fs.rmSync(badHome, { recursive: true, force: true });
    }

    // 4. A corrupted prefetched desktop app chunk must fail SHA-256 verification and never install the app.
    if (appName) {
      corruptApp = true;
      const badAppHome = fs.mkdtempSync(path.join(os.tmpdir(), "install-bad-app-"));
      try {
        await assert.rejects(
          () => execFileAsync("sh", [installerPath, "--app", "--no-init"], { env: { ...env, HOME: badAppHome }, encoding: "utf8" }),
          (err) => err.code === 1 && new RegExp(`checksum mismatch for ${appName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`).test(err.stderr),
        );
        assert.equal(fs.existsSync(path.join(badAppHome, ".local/share/fleetd/app/fleetd.AppImage")), false);
      } finally {
        corruptApp = false;
        fs.rmSync(badAppHome, { recursive: true, force: true });
      }
    }
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(spacedTmp, { recursive: true, force: true });
  }
});

test("a count goes on to PostHog in the EU with the visitor's address and nothing else of theirs", async () => {
  const sent = [];
  const waited = [];
  const post = (headers = {}, body = '{"event":"$pageview"}', method = "POST", fetcher = undefined) =>
    serve(
      new Request("https://fleetd.sh/visit/count", { method, headers, body: method === "POST" ? body : undefined }),
      env,
      { waitUntil: (promise) => waited.push(promise) },
      fetcher ?? (async (url, init) => (sent.push([url, init.method, init.headers, new TextDecoder().decode(init.body)]), new Response("{}"))),
    );
  const site = { origin: "https://fleetd.sh", "cf-connecting-ip": "203.0.113.7", cookie: "a=b", referer: "https://fleetd.sh/?token=1", "user-agent": "Mozilla/5.0" };

  const response = await post(site);
  assert.equal(response.status, 204);
  checkHeaders(response, { ...security, "cache-control": "no-store", "set-cookie": null });
  assert.deepEqual(sent, [
    ["https://eu.i.posthog.com/i/v0/e/", "POST", { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" }, '{"event":"$pageview"}'],
  ]);

  // Not from another site's page, a preview or a script, not by another method, not a pile of data.
  for (const [status, ...request] of [
    [403, { ...site, origin: "https://example.com" }],
    [403, { ...site, origin: "https://preview.workers.dev" }],
    [403, {}],
    [405, site, undefined, "GET"],
    [413, site, "x".repeat(32 * 1024 + 1)],
  ]) {
    assert.equal((await post(...request)).status, status);
  }
  assert.equal(sent.length, 1);

  // PostHog down: the page hears nothing of it, and nothing is left unhandled.
  assert.equal((await post(site, undefined, undefined, () => Promise.reject(new Error("down")))).status, 204);
  await Promise.all(waited);
});

test("after a yes: an event goes without the visitor's address, a replay with PostHog's answer, and nothing else goes on", async () => {
  const sent = [];
  const ask = (pathname, { method = "POST", body = "{}", fetcher, headers = {} } = {}) =>
    serve(
      new Request(`https://fleetd.sh${pathname}`, {
        method,
        headers: { origin: "https://fleetd.sh", "cf-connecting-ip": "203.0.113.7", cookie: "a=b", referer: "https://fleetd.sh/?token=1", "user-agent": "Mozilla/5.0", "content-type": "text/plain", ...headers },
        body: method === "POST" ? body : undefined,
      }),
      env,
      { waitUntil() {} },
      fetcher ?? (async (url, init) => (sent.push([url, init.method, init.headers]), new Response('{"status":1}', { status: 202 }))),
    );

  assert.equal((await ask("/visit/event")).status, 204);
  const piece = await ask("/visit/s/?compression=gzip-js&ver=1.467.13");
  assert.deepEqual([piece.status, await piece.text()], [202, '{"status":1}']);
  checkHeaders(piece, { ...security, "cache-control": "no-store", "content-type": "application/json", "set-cookie": null });
  const config = await ask("/visit/array/phc_abc123/config", { method: "GET", fetcher: async (url, init) => (sent.push([url, init.method, init.headers]), new Response('{"sessionRecording":false}')) });
  assert.deepEqual([config.status, await config.text()], [200, '{"sessionRecording":false}']);
  assert.deepEqual(sent, [
    ["https://eu.i.posthog.com/i/v0/e/", "POST", { "content-type": "application/json" }],
    ["https://eu.i.posthog.com/s/?compression=gzip-js&ver=1.467.13", "POST", { "content-type": "text/plain" }],
    ["https://eu-assets.i.posthog.com/array/phc_abc123/config", undefined, { origin: "https://fleetd.sh" }],
  ]);

  for (const [status, ...request] of [
    [404, "/visit/"],
    [404, "/visit/flags/"],
    [404, "/visit/e/"],
    [404, "/visit/array/phc_abc123/config.js"],
    [404, "/visit/array/phc_abc123/x/config"],
    [405, "/visit/s/", { method: "GET" }],
    [405, "/visit/array/phc_abc123/config"],
    [403, "/visit/s/", { headers: { origin: "https://example.com" } }],
    [413, "/visit/event", { body: "x".repeat(32 * 1024 + 1) }],
    [413, "/visit/s/", { body: "x".repeat(8 * 1024 * 1024 + 1) }],
  ]) {
    assert.equal((await ask(...request)).status, status, request[0]);
  }
  assert.equal(sent.length, 3);

  const down = () => Promise.reject(new Error("down"));
  assert.equal((await ask("/visit/event", { fetcher: down })).status, 204);
  assert.equal((await ask("/visit/s/", { fetcher: down })).status, 502);
  assert.equal((await ask("/visit/array/phc_abc123/config", { method: "GET", fetcher: down })).status, 502);
});

test("the addresses people type for the apps lead to them", async () => {
  const store = "https://apps.apple.com/us/app/fleetd/id6828359033";
  for (const [typed, to] of [["/ios", store], ["/iphone", store], ["/iPhone/", store], ["/android", "/docs/mobile"], ["/download", "/docs/install"], ["/download/?ref=x", "/docs/install?ref=x"]]) {
    const response = await get(typed);
    assert.equal(response.status, 302, typed);
    assert.equal(response.headers.get("location"), to);
  }
  // The Mac app's own address still downloads it.
  assert.equal((await get("/download/mac", {}, async () => new Response(null, { status: 200 }))).headers.get("location"), DMG);
  // Where /android leads says it isn't in a store, in its first lines.
  const phone = fs.readFileSync(path.join(HERE, "../../docs/site/src/content/docs/mobile.md"), "utf8");
  assert.match(phone.slice(0, 700), /Android isn't in a store yet/u);
});
