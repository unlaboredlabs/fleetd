import assert from "node:assert/strict";
import { test } from "node:test";
import { DMG, RELEASES } from "./download-mac.mjs";
import { rewrite } from "../media.mjs";
import { serve } from "./worker.mjs";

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
    assert.equal(await upgrade.text(), "Redirecting...");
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
  for (const agent of ["Mozilla/5.0", "curl", "bot curl/8", ""]) {
    const response = await get("/", { "user-agent": agent });
    assert.equal(await response.text(), "/home.html");
    checkHeaders(response, security);
    checkHeaders(response, { vary: "User-Agent" });
    assert.equal(response.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  }
  checkHeaders(await get("/install.sh"), installer);
  assert.equal(await (await get("/pricing", { "user-agent": "curl/8" })).text(), "/pricing.html");
});

test("the clip map is byte stable regardless of R2 probe order", () => {
  const entries = [["showcase-a.mp4", "a"], ["showcase-b.webm", "b"]];
  const page = "var fleetdMedia={};";
  assert.equal(rewrite(page, new Map(entries)), rewrite(page, new Map(entries.reverse())));
});

test("clean URLs, every legacy docs redirect and query strings", async () => {
  for (const path of ["/docs", "/docs/", "/docs/reference/cli", "/docs/reference/cli/"]) {
    assert.equal(await (await get(path)).text(), path.includes("cli") ? "/docs/reference/cli.html" : "/docs/index.html");
  }
  const redirects = [
    ["cli", "reference/cli"], ["concepts", "how-fleetd-works"], ["projects-and-orders", "bots"], ["navi", "bots"],
    ["projects", "bots"], ["time-inspector", "agent-time"], ["integrations", "connections"],
    ["moving-a-hub", "moving-a-workspace"], ["several-hubs", "several-workspaces"],
  ];
  for (const [from, to] of redirects) {
    for (const suffix of ["", "/"]) {
      const response = await get(`/docs/${from}${suffix}?q=1`);
      assert.equal(response.status, 308);
      assert.equal(response.headers.get("location"), `/docs/${to}?q=1`);
      assert.equal(await response.text(), "Redirecting...\n");
    }
  }
  for (const [from, to] of [["/home.html", "/home"], ["/docs/index", "/docs"], ["/docs/index.html", "/docs"], ["/index", "/"]]) {
    assert.equal((await get(from)).headers.get("location"), to);
  }
});

test("the Mac function filename redirects to its clean URL", async () => {
  for (const suffix of ["", "/"]) {
    const response = await get(`/api/download-mac.mjs${suffix}?via=site`);
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), "/api/download-mac?via=site");
    checkHeaders(response, security);
  }
});

test("redirects encode query components for Location and the URL again for the HTML link", async () => {
  for (const [path, destination] of [["/docs/cli", "/docs/reference/cli"], ["/pricing.html", "/pricing"],
    ["/updates/edge/assets/file", `${media}/updates/edge/assets/file`]]) {
    const response = await get(`${path}?ref=foo+bar&next=a%2fb&ref=%2B&flag&empty=`, { accept: "text/html" });
    assert.equal(response.headers.get("location"), `${destination}?ref=foo%20bar&next=a%2Fb&ref=%2B&flag&empty=`);
    assert.ok((await response.text()).includes(`<a href="${destination}?ref=foo%2520bar&next=a%252Fb&ref=%252B&flag&empty=">here</a>`));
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

test("Mac links use the real HEAD check and fall back to the release", async () => {
  for (const path of ["/download/mac", "/download/mac/", "/api/download-mac"]) {
    for (const status of [200, 302, 404, 500, null]) {
      const response = await get(path, {}, (url, init) => {
        assert.equal(url, DMG);
        assert.equal(init.method, "HEAD");
        assert.equal(init.redirect, "manual");
        if (!status) throw new Error("offline");
        return new Response(null, { status });
      }, status === 302 ? "HEAD" : "GET");
      checkHeaders(response, security);
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), status && status < 400 ? DMG : RELEASES);
      assert.equal(response.headers.get("cache-control"), "public, max-age=0");
    }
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
