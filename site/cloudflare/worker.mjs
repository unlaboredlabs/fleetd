import { DMG, RELEASES, dmgThere } from "../api/download-mac.mjs";

const MEDIA = "https://media.unlabored.net";
const REVALIDATE = "public, max-age=0, must-revalidate";
const SECURITY = {
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://media.unlabored.net; media-src 'self' https://media.unlabored.net; font-src 'self' data:; connect-src 'self' https://accounts.fleetd.dev; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; upgrade-insecure-requests",
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
};
const DOCS = new Map([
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

function redirect(request, location, status = 308) {
  const html = request.headers.get("accept")?.includes("text/html");
  const message = html
    ? `<!doctype html>\n<!-- https://vercel.app -->\n<h1>Redirecting (${status})</h1>\nThe document has moved\n<a href="${location}">here</a>\n`
    : "Redirecting...\n";
  return new Response(request.method === "HEAD" ? null : message, {
    status,
    headers: {
      location,
      "cache-control": REVALIDATE,
      "content-type": html ? "text/html" : "text/plain",
      "strict-transport-security": "max-age=63072000",
    },
  });
}

function manifest(headers) {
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
  const location = (await dmgThere(fetcher)) ? DMG : RELEASES;
  const response = new Response(null, { status: 302, headers: { location, "cache-control": "public, max-age=300" } });
  if (cache) context.waitUntil(cache.put(key, response.clone()));
  return response;
}

async function asset(request, assets, pathname) {
  const target = new URL(request.url);
  const clean = pathname.replace(/\/$/u, "");
  target.pathname = clean === "/docs" ? "/docs/index.html" : /\.[^/]+$/u.test(clean) ? clean : `${clean}.html`;
  const response = await assets.fetch(new Request(target, request));
  const headers = new Headers(response.headers);
  if (response.status === 404 || target.pathname.endsWith(".html")) headers.set("content-type", "text/html; charset=utf-8");
  else if (target.pathname.endsWith(".css")) headers.set("content-type", "text/css; charset=utf-8");
  else if (target.pathname.endsWith(".txt")) headers.set("content-type", "text/plain; charset=utf-8");
  else if (target.pathname.endsWith(".js")) headers.set("content-type", "application/javascript; charset=utf-8");
  else if (target.pathname.endsWith(".json")) headers.set("content-type", "application/json; charset=utf-8");
  else if (target.pathname.endsWith(".xml")) headers.set("content-type", "application/xml");
  else if (target.pathname.endsWith(".ico")) headers.set("content-type", "image/vnd.microsoft.icon");
  else if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
  headers.set("cache-control", REVALIDATE);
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
  const clean = pathname.replace(/\/$/u, "");
  if (clean.endsWith(".html") || clean.endsWith("/index")) {
    const destination = clean.replace(/\.html$/u, "").replace(/\/index$/u, "").replace(/^\/+/u, "/");
    return redirect(request, (destination || "/") + search);
  }
  if (DOCS.has(clean)) return redirect(request, DOCS.get(clean) + search);
  if (/^\/updates\/(edge|stable)\/assets\/[^/]+$/u.test(pathname)) return redirect(request, MEDIA + pathname + search, 302);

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
  }

  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY)) headers.set(name, value);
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
  return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
}

export default { fetch: serve };
