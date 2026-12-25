import { RELEASES, macDmg } from "./download-mac.mjs";

const MEDIA = "https://media.unlabored.net";
const POSTHOG = "https://eu.i.posthog.com";
const POSTHOG_ASSETS = "https://eu-assets.i.posthog.com";
/** Which links the iPhone app opens itself: a file Apple names with no extension, read as JSON. */
const APPLE_LINKS = "/.well-known/apple-app-site-association";
const REVALIDATE = "public, max-age=0, must-revalidate";
const IMMUTABLE = "public, max-age=31536000, immutable";
const FONT_CACHE = "public, max-age=86400, stale-while-revalidate=604800";
const MEDIA_CACHE = "public, max-age=3600, stale-while-revalidate=86400";
const STATIC_CACHE = "public, max-age=300, stale-while-revalidate=3600";
const REDIRECT_CACHE = "public, max-age=3600, stale-while-revalidate=86400";
const SECURITY = {
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://media.unlabored.net; media-src 'self' https://media.unlabored.net; font-src 'self' data:; connect-src 'self' https://accounts.fleetd.dev; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; upgrade-insecure-requests",
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
};
export const DOCS = new Map([
  ["/docs/cli", "/docs/reference/cli"],
  ["/docs/concepts", "/docs/how-fleetd-works"],
  ["/docs/projects-and-orders", "/docs/bots"],
  ["/docs/navi", "/docs/bots"],
  ["/docs/projects", "/docs/bots"],
  ["/docs/time-inspector", "/docs/agent-time"],
  ["/docs/integrations", "/docs/connections"],
  ["/docs/moving-a-hub", "/docs/moving-a-workspace"],
  ["/docs/several-hubs", "/docs/several-workspaces"],
]);

/** Addresses people type or guess. The phone app's page opens by saying that Android isn't in a store yet. */
const APP_STORE = "https://apps.apple.com/us/app/fleetd/id6828359033";
export const TYPED = new Map([
  ["/ios", APP_STORE],
  ["/iphone", APP_STORE],
  ["/android", "/docs/mobile"],
  ["/download", "/docs/install"],
]);

/**
 * Cache-Control policy for static assets served by the Worker.
 * Content-hashed bundles and search chunks are immutable; unhashed static assets cache briefly with
 * stale-while-revalidate; HTML, JSON entry manifests (e.g. pagefind-entry.json), and text/XML metadata revalidate so
 * deploys take effect immediately without referencing stale hashed chunks.
 */
export function cacheControl(pathname) {
  if (
    pathname.startsWith("/docs/_astro/") ||
    /^\/docs\/pagefind\/(?:(?:fragment|index)\/[^/]+\.pf_(?:fragment|index)|pagefind\.[^/]+\.pf_meta)$/u.test(pathname) ||
    /\.[0-9a-f]{16}\.[a-z0-9]+$/iu.test(pathname)
  ) {
    return IMMUTABLE;
  }
  if (/\.(?:woff2?|ttf|otf)$/iu.test(pathname)) return FONT_CACHE;
  if (/\.(?:webp|mp4|webm|png|jpe?g|gif|avif|svg|ico)$/iu.test(pathname)) return MEDIA_CACHE;
  if (/\.(?:js|mjs|css|pagefind|wasm)$/iu.test(pathname)) return STATIC_CACHE;
  return REVALIDATE;
}

function redirectQuery(search) {
  const parts = search.slice(1).split("&").filter(Boolean).map((part) => {
    const [key, value] = new URLSearchParams(`?${part}`).entries().next().value;
    if (!key || !part.includes("=")) return encodeURIComponent(key || value);
    return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  });
  return parts.length ? `?${parts.join("&")}` : "";
}

function redirect(
  request,
  location,
  status = 308,
  security = { "strict-transport-security": "max-age=63072000" },
  cache = REDIRECT_CACHE,
) {
  const html = request.headers.get("accept")?.includes("text/html");
  const message = html
    ? `<!doctype html>\n<!-- https://vercel.app -->\n<h1>Redirecting (${status})</h1>\nThe document has moved\n<a href="${encodeURI(location)}">here</a>\n`
    : "Redirecting...\n";
  return new Response(request.method === "HEAD" ? null : message, {
    status,
    headers: {
      location,
      "cache-control": cache,
      "content-type": html ? "text/html" : "text/plain",
      ...security,
    },
  });
}

export function manifest(headers) {
  const channel = headers.get("expo-channel-name") ?? "";
  const platform = headers.get("expo-platform") ?? "";
  const runtime = headers.get("expo-runtime-version") ?? "";
  if (!/^(edge|stable)$/iu.test(channel) || !/^(ios|android)$/iu.test(platform)) return;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(runtime)) return;
  let group = "";
  if (channel.toLowerCase() === "edge") {
    const client = headers.get("eas-client-id") ?? "";
    if (/^(0[0-9a-f]|1[0-9a])[0-9a-f-]{34}$/iu.test(client)) group = "stage10/";
    else if (/^[0-7][0-9a-f-]{35}$/iu.test(client)) group = "stage50/";
  }
  return `/updates/${channel}/${group}${runtime}/${platform}`;
}

async function download(url, fetcher, context) {
  const cache = globalThis.caches?.default;
  const key = new URL("/download/mac", url).href;
  const cached = await cache?.match(key);
  if (cached) return cached;
  const dmg = await macDmg(fetcher);
  const response = new Response(null, { status: 302, headers: { location: dmg ?? RELEASES, "cache-control": "public, max-age=300" } });
  // Five minutes on what was found: a build's own release stays for hours. Nothing found is asked again at once.
  if (cache && dmg !== undefined) context.waitUntil(cache.put(key, response.clone()));
  return response;
}

function parseRange(range, size) {
  if (size <= 0) return null;
  if (range[1]) {
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    return start <= end && start < size ? [start, end] : null;
  }
  const suffix = Number(range[2]);
  if (!suffix) return null;
  return [Math.max(0, size - suffix), size - 1];
}

/** Streams bytes [start, end] (inclusive) from `body` and cancels the upstream reader as soon as `end` is sent. */
function sliceStream(body, start, end) {
  const reader = body.getReader();
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const chunkStart = offset;
        offset += value.byteLength;
        if (offset <= start) continue;
        const sliceStart = Math.max(0, start - chunkStart);
        const sliceEnd = Math.min(value.byteLength, end - chunkStart + 1);
        const out = sliceStart === 0 && sliceEnd === value.byteLength ? value : value.subarray(sliceStart, sliceEnd);
        if (out.byteLength > 0) controller.enqueue(out);
        if (offset > end) {
          await reader.cancel();
          controller.close();
        }
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

async function partial(response, headers, range, head) {
  const lengthHeader = response.headers.get("content-length");
  const knownSize =
    !response.headers.has("content-encoding") && lengthHeader !== null && /^\d+$/u.test(lengthHeader)
      ? Number(lengthHeader)
      : null;
  if (knownSize !== null) {
    const bounds = parseRange(range, knownSize);
    if (!bounds) {
      await response.body?.cancel();
      headers.set("content-range", `bytes */${knownSize}`);
      headers.set("content-length", "0");
      return new Response(null, { status: 416, headers });
    }
    const [start, end] = bounds;
    headers.set("content-range", `bytes ${start}-${end}/${knownSize}`);
    headers.set("content-length", String(end - start + 1));
    if (head || !response.body) {
      await response.body?.cancel();
      return new Response(null, { status: 206, headers });
    }
    return new Response(sliceStream(response.body, start, end), { status: 206, headers });
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const bounds = parseRange(range, bytes.length);
  if (!bounds) {
    headers.set("content-range", `bytes */${bytes.length}`);
    headers.set("content-length", "0");
    return new Response(null, { status: 416, headers });
  }
  const [start, end] = bounds;
  headers.set("content-range", `bytes ${start}-${end}/${bytes.length}`);
  headers.set("content-length", String(end - start + 1));
  return new Response(head ? null : bytes.subarray(start, end + 1), { status: 206, headers });
}

/** The most a count may weigh (an error with its twenty frames is some 5 KB), and a piece of a replay. */
const COUNT_MAX = 32 * 1024;
const REPLAY_MAX = 8 * 1024 * 1024;

/**
 * Passes what visit.js and replay.js send on to PostHog in the EU; no cookie or other header of the visitor's goes along.
 *   /visit/count           a plain count, with the visitor's address, which PostHog needs for the day's hash and drops
 *   /visit/event           the same after a yes, under the browser's own id: no address
 *   /visit/s/              a piece of a replay
 *   /visit/array/<token>/config   whether PostHog's project records replays, and how many
 * A count is answered at once: the page never waits for PostHog, and one it can't take is lost. The recorder hears
 * PostHog's own answer, as it tries again.
 */
async function visit(request, { pathname, search }, context, fetcher) {
  const answer = (status, body = null, type = undefined) =>
    new Response(body, { status, headers: { ...SECURITY, "cache-control": "no-store", ...(type && { "content-type": type }) } });
  const signal = AbortSignal.timeout(pathname === "/visit/s/" ? 20_000 : 5000);
  if (/^\/visit\/array\/phc_\w{1,80}\/config$/u.test(pathname)) {
    if (request.method !== "GET") return answer(405);
    // PostHog says no to an address that isn't on the project's list; a browser names none in a GET to its own site.
    const headers = { origin: "https://fleetd.sh" };
    const config = await fetcher(POSTHOG_ASSETS + pathname.slice("/visit".length), { headers, signal }).catch(() => undefined);
    return config?.ok ? answer(200, config.body, "application/json") : answer(502);
  }
  const replay = pathname === "/visit/s/";
  if (!replay && pathname !== "/visit/count" && pathname !== "/visit/event") return answer(404);
  if (request.method !== "POST") return answer(405);
  // Only the site's own pages: not a preview's, nor another site's.
  if (request.headers.get("origin") !== "https://fleetd.sh") return answer(403);
  const most = replay ? REPLAY_MAX : COUNT_MAX;
  if (Number(request.headers.get("content-length")) > most) return answer(413);
  const body = await request.arrayBuffer();
  if (body.byteLength > most) return answer(413);
  if (replay) {
    const headers = { "content-type": request.headers.get("content-type") ?? "text/plain" };
    const sent = await fetcher(`${POSTHOG}/s/${search}`, { method: "POST", headers, body, signal }).catch(() => undefined);
    return sent ? answer(sent.status, sent.body, "application/json") : answer(502);
  }
  const headers = { "content-type": "application/json" };
  const address = request.headers.get("cf-connecting-ip");
  if (address && pathname === "/visit/count") headers["x-forwarded-for"] = address;
  context.waitUntil(
    fetcher(`${POSTHOG}/i/v0/e/`, { method: "POST", headers, body, signal }).then(
      (response) => response.body?.cancel(),
      () => {},
    ),
  );
  return answer(204);
}

async function asset(request, assets, pathname) {
  const target = new URL(request.url);
  const clean = pathname.replace(/\/$/u, "");
  target.pathname = clean === "/docs" ? "/docs/index.html" : clean === APPLE_LINKS || /\.[^/]+$/u.test(clean) ? clean : `${clean}.html`;
  const rangeHeader = request.headers.get("range");
  const range = rangeHeader?.match(/^bytes=(\d*)-(\d*)$/iu);
  const singleRange = Boolean(range && (range[1] || range[2]));
  const source = new Request(target, request);
  // Forward valid single-byte Range requests to the Assets binding so native 206 responses stream without slicing.
  // Strip multi-range/malformed Range headers so the binding returns a full 200 representation.
  if (rangeHeader && !singleRange) source.headers.delete("range");
  let response = await assets.fetch(source);
  if (singleRange && request.method === "HEAD" && response.status === 200 && !response.headers.has("content-length")) {
    const fallback = new Request(source, { method: "GET" });
    fallback.headers.delete("range");
    response = await assets.fetch(fallback);
  }
  const headers = new Headers(response.headers);
  if (response.status === 404 || target.pathname.endsWith(".html")) headers.set("content-type", "text/html; charset=utf-8");
  else if (target.pathname.endsWith(".css")) headers.set("content-type", "text/css; charset=utf-8");
  else if (target.pathname.endsWith(".txt")) headers.set("content-type", "text/plain; charset=utf-8");
  else if (target.pathname.endsWith(".js")) headers.set("content-type", "application/javascript; charset=utf-8");
  else if (target.pathname.endsWith(".json") || target.pathname === APPLE_LINKS) headers.set("content-type", "application/json; charset=utf-8");
  else if (target.pathname.endsWith(".xml")) headers.set("content-type", "application/xml");
  else if (target.pathname.endsWith(".ico")) headers.set("content-type", "image/vnd.microsoft.icon");
  else if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
  headers.set("cache-control", response.status < 400 ? cacheControl(target.pathname) : REVALIDATE);
  if (response.status === 200) {
    headers.set("accept-ranges", "bytes");
    const validator = request.headers.get("if-range");
    if (singleRange && (!validator || validator === headers.get("etag") || validator === headers.get("last-modified"))) {
      return partial(response, headers, range, request.method === "HEAD");
    }
  } else if (response.status === 206) {
    headers.set("accept-ranges", "bytes");
  }
  return new Response(response.body, { status: response.status, headers });
}

export async function serve(request, env, context, fetcher = fetch) {
  const url = new URL(request.url);
  const { pathname, search } = url;
  if (url.protocol === "http:" && (url.hostname === "fleetd.sh" || url.hostname === "www.fleetd.sh")) {
    const location = `https://${url.hostname}${pathname}${search}`;
    return new Response(request.method === "HEAD" ? null : "Redirecting...", {
      status: 308,
      headers: { location, refresh: `0;url=${location}`, "content-type": "text/plain" },
    });
  }
  if (url.hostname === "www.fleetd.sh") return redirect(request, `https://fleetd.sh${pathname}${search}`);
  if (pathname.startsWith("/visit/")) return visit(request, url, context, fetcher);
  const clean = pathname.replace(/\/$/u, "");
  if (clean === "/api/download-mac.mjs") return redirect(request, "/api/download-mac" + redirectQuery(search), 308, SECURITY);
  if (clean === "/home" || clean === "/home.html") return redirect(request, "/" + search);
  if (clean.endsWith(".html") || clean.endsWith("/index")) {
    const destination = clean.replace(/\.html$/u, "").replace(/\/index$/u, "").replace(/^\/+/u, "/");
    return redirect(request, (destination || "/") + redirectQuery(search));
  }
  // 302: where they lead changes, as when Android is in a store.
  if (TYPED.has(clean.toLowerCase())) return redirect(request, TYPED.get(clean.toLowerCase()) + redirectQuery(search), 302);
  if (DOCS.has(clean)) return redirect(request, DOCS.get(clean) + redirectQuery(search));
  if (/^\/updates\/(edge|stable)\/assets\/[^/]+$/u.test(pathname)) {
    return redirect(request, MEDIA + pathname + redirectQuery(search), 302, undefined, IMMUTABLE);
  }

  const installer = pathname === "/install.sh" || (pathname === "/" && /^(curl|Wget|fetch)\//iu.test(request.headers.get("user-agent")));
  const phone = pathname === "/updates";
  const proxy = phone ? manifest(request.headers) : /^\/updates\/(edge|stable)(?:\/[^/]+)*$/u.test(pathname) && pathname;
  const mac = clean === "/download/mac" || clean === "/api/download-mac";
  let response;
  if (mac) {
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers: SECURITY });
    response = await download(url, fetcher, context);
  } else if (proxy) {
    const headers = new Headers();
    for (const name of ["range", "if-none-match", "if-modified-since", "if-range"]) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    }
    response = await fetcher(MEDIA + proxy + search, { method: request.method, headers, redirect: "manual" });
  } else {
    response = await asset(request, env.ASSETS, installer ? "/install.sh" : pathname === "/" ? "/home" : pathname);
    // Consolidate page aliases only after confirming the file exists. A miss still answers 404 at its own URL.
    if (response.status === 200 && /^\/(?:[a-z0-9-]+\/)+$/u.test(pathname) && response.headers.get("content-type")?.startsWith("text/html")) {
      return redirect(request, clean + search);
    }
  }

  const headers = new Headers(response.headers);
  if (response.status !== 304 || proxy) {
    for (const [name, value] of Object.entries(SECURITY)) headers.set(name, value);
  }
  if (!headers.has("cache-control")) headers.set("cache-control", REVALIDATE);
  if (mac) headers.set("cache-control", "public, max-age=0");
  if (pathname === "/") headers.set("vary", "User-Agent");
  if (installer) {
    headers.set("content-type", "text/plain; charset=utf-8");
    headers.set("cache-control", "public, max-age=300");
  }
  if (phone || /^\/updates\/(edge|stable)\/(served|updates)\.txt$/u.test(pathname)) headers.set("cache-control", "private, max-age=0");
  if (phone) {
    headers.set("content-type", "multipart/mixed; boundary=fleetd-update");
    headers.set("expo-protocol-version", "1");
    headers.set("expo-sfv-version", "0");
    headers.set("vary", "expo-channel-name, expo-runtime-version, expo-platform, eas-client-id");
  }
  if (response.status === 304) headers.delete("content-type");
  return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
}

export default { fetch: serve };
