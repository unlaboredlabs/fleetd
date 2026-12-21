// The phone app's over-the-air updates (D219, D800) on Cloudflare R2 (the fleetd-media bucket at
// https://media.unlabored.net/updates/<channel>/..., site/README.md). Keeping them on R2 keeps the ~133 MiB of
// Hermes bundles and assets out of Worker deployments, and lets releases and rollout ticks publish without triggering
// a site rebuild or deploy.
//
//   node site/mobile-updates.mjs upload <channel> <dir>   uploads an unpacked channel directory (rollout.ts for edge,
//                                                         build-release.yml for stable): new content-addressed assets
//                                                         first (immutable, skipping keys already in R2), then signed
//                                                         manifests, then served.txt / updates.txt (all no-store), then
//                                                         removes stale manifest keys. Skips with a notice while R2
//                                                         secrets aren't set.
//   node site/mobile-updates.mjs sync                     site-media.yml on main (and workflow_dispatch): downloads
//                                                         edge's and stable's mobile-updates.tar.gz from GitHub
//                                                         releases and uploads each to R2.
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASE, BUCKET } from "./media.mjs";

export const CHANNELS = new Set(["edge", "stable"]);
export const MANIFEST_TYPE = "multipart/mixed; boundary=fleetd-update";
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const UPLOAD_CONCURRENCY = 16;
const DELETE_BATCH_SIZE = 1000;
const ASSET_TYPES = {
  bundle: "application/javascript",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ttf: "font/ttf",
  otf: "font/otf",
  json: "application/json",
};

/** Content-Type for a file under assets/. */
export function assetContentType(relPath) {
  const ext = path.extname(relPath).slice(1).toLowerCase();
  return ASSET_TYPES[ext] ?? "application/octet-stream";
}

/** Walks `root`, returning sorted POSIX-relative file paths. */
function walk(root, base = "") {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = base === "" ? entry.name : `${base}/${entry.name}`;
    const at = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walk(at, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

/**
 * Plans the R2 writes for `channel` from unpacked directory `dir`, given `heldKeys` already in R2 under
 * `updates/<channel>/`. Assets come first (deduplicated against `heldKeys`), then manifests, then index text files
 * (`served.txt`, `updates.txt`), then stale non-asset keys to delete.
 */
export function planUpload(channel, dir, heldKeys) {
  if (!CHANNELS.has(channel)) throw new Error(`unknown OTA channel ${channel}: want edge or stable`);
  const prefix = `updates/${channel}/`;
  const assetsPrefix = `${prefix}assets/`;
  const assets = [];
  const manifests = [];
  const texts = [];
  const desiredNonAssets = new Set();
  let skippedAssets = 0;

  for (const rel of walk(dir)) {
    if (rel === "back" || rel.startsWith("back/")) continue;
    const key = `${prefix}${rel}`;
    const file = path.join(dir, rel);
    if (rel.startsWith("assets/")) {
      if (heldKeys.has(key)) {
        skippedAssets += 1;
      } else {
        assets.push({
          rel,
          key,
          file,
          contentType: assetContentType(rel),
          cacheControl: "public, max-age=31536000, immutable",
        });
      }
    } else if (rel === "served.txt" || rel === "updates.txt") {
      desiredNonAssets.add(key);
      texts.push({
        rel,
        key,
        file,
        contentType: "text/plain; charset=utf-8",
        cacheControl: "no-store",
      });
    } else {
      desiredNonAssets.add(key);
      manifests.push({
        rel,
        key,
        file,
        contentType: MANIFEST_TYPE,
        cacheControl: "no-store",
      });
    }
  }

  const stale = [...heldKeys]
    .filter((key) => key.startsWith(prefix) && !key.startsWith(assetsPrefix) && !desiredNonAssets.has(key))
    .sort();

  return { assets, skippedAssets, manifests, texts, stale };
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeKeyPath(key) {
  return key.split("/").map(encodeRfc3986).join("/");
}

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

/** Signs an S3/R2 HTTP request with AWS Signature Version 4. */
export function signS3Request({
  method,
  url,
  headers = {},
  bodyHash = EMPTY_SHA256,
  accessKeyId,
  secretAccessKey,
  region = "auto",
  service = "s3",
  now = new Date(),
}) {
  const parsed = typeof url === "string" ? new URL(url) : url;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/gu, "");
  const dateStamp = amzDate.slice(0, 8);
  const canonicalUri = parsed.pathname.split("/").map((seg) => encodeRfc3986(decodeURIComponent(seg))).join("/") || "/";
  const queryPairs = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    queryPairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  }
  queryPairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

  const headerMap = new Map();
  headerMap.set("host", parsed.host);
  headerMap.set("x-amz-content-sha256", bodyHash);
  headerMap.set("x-amz-date", amzDate);
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) headerMap.set(k.toLowerCase(), String(v).trim().replace(/\s+/gu, " "));
  }
  const sortedNames = [...headerMap.keys()].sort();
  const canonicalHeaders = sortedNames.map((k) => `${k}:${headerMap.get(k)}\n`).join("");
  const signedHeaders = sortedNames.join(";");
  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${bodyHash}`;

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

  const out = {};
  for (const [k, v] of headerMap.entries()) {
    if (k !== "host") out[k] = v;
  }
  out.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

function decodeXml(text) {
  return text.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/giu, (_, ent) => {
    const low = ent.toLowerCase();
    if (low === "amp") return "&";
    if (low === "lt") return "<";
    if (low === "gt") return ">";
    if (low === "quot") return '"';
    if (low === "apos") return "'";
    if (low.startsWith("#x")) return String.fromCodePoint(parseInt(low.slice(2), 16));
    return String.fromCodePoint(parseInt(low.slice(1), 10));
  });
}

function escapeXml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function r2Config(overrides = {}) {
  const { R2_ACCOUNT_ID: account, R2_ACCESS_KEY_ID: id, R2_SECRET_ACCESS_KEY: secret, R2_ENDPOINT: envEndpoint } = process.env;
  const endpointOverride = overrides.endpoint ?? envEndpoint;
  const accessKeyId = overrides.accessKeyId ?? id;
  const secretAccessKey = overrides.secretAccessKey ?? secret;
  const missing = [
    ["R2_ACCOUNT_ID variable", endpointOverride || account],
    ["R2_ACCESS_KEY_ID secret", accessKeyId],
    ["R2_SECRET_ACCESS_KEY secret", secretAccessKey],
  ]
    .filter(([, value]) => !value)
    .map(([what]) => what);
  if (missing.length > 0) return { missing };
  return {
    endpoint: (endpointOverride || `https://${account}.r2.cloudflarestorage.com`).replace(/\/+$/u, ""),
    accessKeyId,
    secretAccessKey,
    fetchImpl: overrides.fetchImpl ?? fetch,
  };
}

async function s3Request(cfg, { method, url, headers = {}, body }) {
  const payload = body === undefined ? undefined : typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const bodyHash = payload === undefined ? EMPTY_SHA256 : sha256Hex(payload);
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    const signed = signS3Request({
      method,
      url,
      headers,
      bodyHash,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    });
    try {
      const res = await cfg.fetchImpl(url, {
        method,
        headers: signed,
        body: payload,
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) return res;
      const errText = await res.text();
      if (res.status !== 429 && res.status < 500) {
        throw new Error(`R2 ${method} ${new URL(url).pathname}: HTTP ${res.status} ${errText.slice(0, 300)}`);
      }
      lastErr = new Error(`R2 ${method} ${new URL(url).pathname}: HTTP ${res.status} ${errText.slice(0, 300)}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith(`R2 ${method} `) && !/HTTP (429|5\d\d)\b/u.test(err.message)) {
        throw err;
      }
      lastErr = err;
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1) * (attempt + 1)));
  }
  throw lastErr;
}

/** Lists every object key under `prefix`, following continuation tokens via S3 ListObjectsV2. */
async function listKeys(prefix, cfg) {
  const keys = new Set();
  let token;
  do {
    const url = new URL(`${cfg.endpoint}/${BUCKET}`);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("prefix", prefix);
    if (token) url.searchParams.set("continuation-token", token);
    const res = await s3Request(cfg, { method: "GET", url: url.href });
    const xml = await res.text();
    for (const match of xml.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/gu)) {
      keys.add(decodeXml(match[1]));
    }
    const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/iu.test(xml);
    const nextMatch = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/u);
    token = truncated && nextMatch ? decodeXml(nextMatch[1]) : undefined;
  } while (token);
  return keys;
}

/** Runs `fn` over `items` with at most `limit` in flight. */
async function mapPool(items, limit, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++];
        await fn(item);
      }
    }),
  );
}

async function putObject(item, cfg) {
  const body = await fs.promises.readFile(item.file);
  const url = `${cfg.endpoint}/${BUCKET}/${encodeKeyPath(item.key)}`;
  const res = await s3Request(cfg, {
    method: "PUT",
    url,
    headers: {
      "content-type": item.contentType,
      "cache-control": item.cacheControl,
    },
    body,
  });
  await res.arrayBuffer();
}

/** Batch-deletes stale object keys in chunks of up to 1000 per S3 DeleteObjects request. */
async function deleteObjects(keys, cfg) {
  for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + DELETE_BATCH_SIZE);
    const objectsXml = batch.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join("");
    const xml = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${objectsXml}</Delete>`;
    const body = Buffer.from(xml, "utf8");
    const contentMd5 = createHash("md5").update(body).digest("base64");
    const url = `${cfg.endpoint}/${BUCKET}?delete=`;
    const res = await s3Request(cfg, {
      method: "POST",
      url,
      headers: {
        "content-type": "application/xml",
        "content-md5": contentMd5,
      },
      body,
    });
    const text = await res.text();
    if (/<Error>/u.test(text)) {
      throw new Error(`R2 batch delete failed: ${text.slice(0, 400)}`);
    }
  }
}

export async function upload(channel, dir, { requireR2 = false, endpoint, accessKeyId, secretAccessKey, fetchImpl } = {}) {
  const cfg = r2Config({ endpoint, accessKeyId, secretAccessKey, fetchImpl });
  if (cfg.missing) {
    const why = `no ${cfg.missing.join(", ")} (site/README.md, Phone app updates)`;
    if (requireR2) {
      console.error(`::error::Mobile updates R2 upload failed: ${why}.`);
      process.exitCode = 1;
      return false;
    }
    console.log(`::notice::Mobile updates R2 upload skipped: ${why}.`);
    return false;
  }
  const held = await listKeys(`updates/${channel}/`, cfg);
  const plan = planUpload(channel, dir, held);
  // Assets first (immutable), then manifests, then index files (served.txt / updates.txt), then prune stale manifests.
  await mapPool(plan.assets, UPLOAD_CONCURRENCY, (item) => putObject(item, cfg));
  await mapPool(plan.manifests, UPLOAD_CONCURRENCY, (item) => putObject(item, cfg));
  await mapPool(plan.texts, UPLOAD_CONCURRENCY, (item) => putObject(item, cfg));
  if (plan.stale.length > 0) await deleteObjects(plan.stale, cfg);
  console.log(
    `mobile updates (${channel} -> ${BASE}/updates/${channel}/): ${plan.assets.length} assets uploaded (${plan.skippedAssets} already in ${BUCKET}), ${plan.manifests.length} manifests + ${plan.texts.length} index files updated, ${plan.stale.length} stale removed`,
  );
  return true;
}

async function syncChannel(channel, repo) {
  const tag = channel === "edge" ? "download/edge" : "latest/download";
  const url = `https://github.com/${repo}/releases/${tag}/mobile-updates.tar.gz`;
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  if (res.status === 404) {
    console.log(`mobile updates: no ${channel} release`);
    return;
  }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `mobile-updates-${channel}-`));
  try {
    const tarPath = path.join(tmp, "mobile-updates.tar.gz");
    const outDir = path.join(tmp, "out");
    fs.writeFileSync(tarPath, Buffer.from(await res.arrayBuffer()));
    fs.mkdirSync(outDir, { recursive: true });
    execFileSync("tar", ["-xzf", tarPath, "-C", outDir, "--no-same-owner"]);
    await upload(channel, outDir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function sync() {
  const cfg = r2Config();
  if (cfg.missing) {
    console.log(`::notice::Mobile updates R2 sync skipped: no ${cfg.missing.join(", ")} (site/README.md, Phone app updates).`);
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY || "unlaboredlabs/fleetd";
  await Promise.all(["edge", "stable"].map((channel) => syncChannel(channel, repo)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const requireR2 = args.includes("--require-r2");
  const pos = args.filter((a) => a !== "--require-r2");
  const [command, channel, dir] = pos;
  if (command === "upload" && channel && dir) await upload(channel, dir, { requireR2 });
  else if (command === "sync") await sync();
  else {
    console.error("usage: node mobile-updates.mjs upload <edge|stable> <dir> [--require-r2] | sync");
    process.exit(2);
  }
}
