import { createHash } from "node:crypto";
import fs from "node:fs";
import { parseArgs } from "node:util";

const { values, positionals: [candidate] } = parseArgs({
  options: { save: { type: "string" }, baseline: { type: "string" } },
  allowPositionals: true,
});
if (!candidate || (values.save && values.baseline)) {
  throw new Error("usage: node site/cloudflare/parity.mjs <candidate origin> [--save file | --baseline file]");
}
const live = "https://fleetd.sh";
const fields = ["location", "content-type", "cache-control", "content-security-policy", "strict-transport-security",
  "x-content-type-options", "vary", "expo-protocol-version", "expo-sfv-version"];
const browser = { "user-agent": "Mozilla/5.0", accept: "text/html,application/xhtml+xml" };

async function requests() {
  const cases = [];
  function add(path, headers = browser, method = "GET") {
    cases.push({ path, headers, method });
  }
  const files = fs.readdirSync(new URL("../dist/", import.meta.url), { recursive: true });
  if (!files.includes("docs/pagefind/pagefind-entry.json")) throw new Error("Build site/dist including search first");
  for (const file of files.sort()) {
    if (file.endsWith(".html")) add("/" + file.replace(/(\/index)?\.html$/u, ""));
    else if (/\.(css|js|json|pf_meta|pf_index|pagefind|xml|txt|svg|ico)$/u.test(file)) add("/" + file);
  }
  for (const path of ["/", "/home/", "/docs/", "/docs/reference/cli/", "/docs/index", "/docs/index.html", "/pricing.html?q=1",
    "/404-missing", "/install.sh", "/download/mac", "/download/mac/", "/api/download-mac", "/updates", "/updates/"]) add(path);
  add("/download/mac", browser, "HEAD");
  for (const path of ["/api/download-mac.mjs", "/docs/cli?ref=foo+bar", "/pricing.html?ref=a%2Fb", "/updates/edge/assets/foo?ref=foo+bar"]) add(path);
  for (const path of ["/hero/fold-phone-dark.mp4", "/install.sh", "/docs", "/docs/pagefind/pagefind.js"]) {
    add(path, { ...browser, range: "bytes=0-1" });
  }
  for (const path of ["/install.sh", "/docs", "/updates/edge/served.txt"]) cases.push({ path, headers: browser, revalidate: true });
  for (const agent of ["curl/8.1", "Wget/1.2", "fetch/1.0", "wget/1.0"]) add("/", { "user-agent": agent });
  for (const old of ["cli", "concepts", "projects-and-orders", "navi", "projects", "time-inspector", "integrations", "moving-a-hub", "several-hubs"]) {
    add(`/docs/${old}`);
    add(`/docs/${old}/?q=1`, { "user-agent": "curl/8.1" });
  }
  const served = await fetch(`${live}/updates/edge/served.txt`, { signal: AbortSignal.timeout(15000) });
  if (!served.ok) throw new Error(`edge served.txt: ${served.status}`);
  const rows = (await served.text()).trim().split("\n").map((row) => row.split(" "));
  for (const channel of ["edge", "stable"]) {
    for (const file of ["served.txt", "updates.txt", "assets/test.bundle?download=1", "missing/ios"]) add(`/updates/${channel}/${file}`);
    for (const platform of ["ios", "android"]) {
      for (const [prefix, group] of [["00", "stage10"], ["1b", "stage50"], ["80", "everyone"], [null, "everyone"]]) {
        const runtime = rows.find(([stage, os]) => stage === group && os === platform)?.[2];
        if (!runtime) throw new Error(`Missing ${group} ${platform} runtime`);
        const headers = { "expo-channel-name": channel, "expo-platform": platform, "expo-runtime-version": runtime, "expo-protocol-version": "1" };
        if (prefix) headers["eas-client-id"] = prefix + "000000-0000-4000-8000-000000000000";
        add("/updates", headers);
        if (!prefix) {
          if (channel === "edge") cases.push({ path: "/updates", headers, revalidate: true });
          add(`/updates/${channel}/${runtime}/${platform}`);
          add("/updates", { ...headers, "expo-runtime-version": "missing" });
        }
      }
    }
  }
  return cases;
}

async function fingerprint(origin, { path, headers, method, revalidate }) {
  const url = new URL(path, origin);
  if (revalidate) {
    const head = await fetch(url, { method: "HEAD", headers, redirect: "manual", signal: AbortSignal.timeout(30000) });
    const tag = head.headers.get("etag");
    if (!tag) throw new Error(`Missing ETag on ${url}`);
    headers = { ...headers, "if-none-match": tag };
  }
  const response = await fetch(url, { headers, method, redirect: "manual", signal: AbortSignal.timeout(30000) });
  const sha256 = createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex");
  const compared = headers.range ? [...fields, "content-range", "accept-ranges"] : fields;
  return { status: response.status, ...Object.fromEntries(compared.map((key) => [key, response.headers.get(key)])), sha256 };
}

const entries = values.baseline ? JSON.parse(fs.readFileSync(values.baseline, "utf8")) : (await requests()).map((request) => ({ request }));
if (!entries.length) throw new Error("Empty baseline");
let failures = 0;
for (let start = 0; start < entries.length; start += 6) {
  await Promise.all(entries.slice(start, start + 6).map(async (entry) => {
    const [expected, actual] = await Promise.all([entry.expected ?? fingerprint(live, entry.request), fingerprint(candidate, entry.request)]);
    entry.expected = expected;
    const diffs = Object.keys(expected).filter((key) => expected[key] !== actual[key]);
    if (diffs.length || expected.status >= 500) {
      failures++;
      console.error(JSON.stringify(entry.request), diffs.map((key) => `${key}: ${expected[key]} -> ${actual[key]}`).join("; ") || `upstream ${expected.status}`);
    }
  }));
}
console.log(`${entries.length - failures}/${entries.length} responses match (status, ${fields.join(", ")}, SHA-256)`);
if (failures) process.exitCode = 1;
else if (values.save) fs.writeFileSync(values.save, JSON.stringify(entries, null, 2));
