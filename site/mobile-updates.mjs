// The phone app's over-the-air updates (D219, D800) on Cloudflare R2 (the fleetd-media bucket at
// https://media.unlabored.net/updates/<channel>/..., site/README.md). Keeping them on R2 keeps the ~133 MiB of
// Hermes bundles and assets out of Vercel deployments, and lets releases and rollout ticks publish without triggering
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
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { BASE, BUCKET } from "./media.mjs";

const execFileAsync = promisify(execFile);

export const CHANNELS = new Set(["edge", "stable"]);
export const MANIFEST_TYPE = "multipart/mixed; boundary=fleetd-update";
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

function r2Config() {
  const { R2_ACCOUNT_ID: account, R2_ACCESS_KEY_ID: id, R2_SECRET_ACCESS_KEY: secret } = process.env;
  const missing = [
    ["R2_ACCOUNT_ID variable", account],
    ["R2_ACCESS_KEY_ID secret", id],
    ["R2_SECRET_ACCESS_KEY secret", secret],
  ]
    .filter(([, value]) => !value)
    .map(([what]) => what);
  if (missing.length > 0) return { missing };
  return {
    endpoint: `https://${account}.r2.cloudflarestorage.com`,
    env: {
      ...process.env,
      AWS_ACCESS_KEY_ID: id,
      AWS_SECRET_ACCESS_KEY: secret,
      AWS_DEFAULT_REGION: "auto",
      AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
      AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
    },
  };
}

/** Lists every object key under `prefix`, following continuation tokens. */
async function listKeys(prefix, { env, endpoint }) {
  const keys = new Set();
  let token;
  do {
    const args = [
      "s3api",
      "list-objects-v2",
      "--bucket",
      BUCKET,
      "--prefix",
      prefix,
      "--no-paginate",
      "--endpoint-url",
      endpoint,
      "--output",
      "json",
      ...(token ? ["--continuation-token", token] : []),
    ];
    const { stdout } = await execFileAsync("aws", args, { env, encoding: "utf8", maxBuffer: 64 << 20 });
    const page = stdout.trim() ? JSON.parse(stdout) : {};
    for (const item of page.Contents ?? []) if (item.Key) keys.add(item.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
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

async function putObject(item, { env, endpoint }) {
  await execFileAsync(
    "aws",
    [
      "s3api",
      "put-object",
      "--bucket",
      BUCKET,
      "--key",
      item.key,
      "--body",
      item.file,
      "--content-type",
      item.contentType,
      "--cache-control",
      item.cacheControl,
      "--endpoint-url",
      endpoint,
      "--output",
      "json",
    ],
    { env, encoding: "utf8", maxBuffer: 16 << 20 },
  );
}

async function deleteObject(key, { env, endpoint }) {
  await execFileAsync(
    "aws",
    ["s3api", "delete-object", "--bucket", BUCKET, "--key", key, "--endpoint-url", endpoint, "--output", "json"],
    { env, encoding: "utf8", maxBuffer: 16 << 20 },
  );
}

export async function upload(channel, dir, { requireR2 = false } = {}) {
  const cfg = r2Config();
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
  await mapPool(plan.assets, 6, (item) => putObject(item, cfg));
  await mapPool(plan.manifests, 6, (item) => putObject(item, cfg));
  await mapPool(plan.texts, 6, (item) => putObject(item, cfg));
  await mapPool(plan.stale, 6, (key) => deleteObject(key, cfg));
  console.log(
    `mobile updates (${channel} -> ${BASE}/updates/${channel}/): ${plan.assets.length} assets uploaded (${plan.skippedAssets} already in ${BUCKET}), ${plan.manifests.length} manifests + ${plan.texts.length} index files updated, ${plan.stale.length} stale removed`,
  );
  return true;
}

async function sync() {
  const cfg = r2Config();
  if (cfg.missing) {
    console.log(`::notice::Mobile updates R2 sync skipped: no ${cfg.missing.join(", ")} (site/README.md, Phone app updates).`);
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY || "unlaboredlabs/fleetd";
  for (const channel of ["edge", "stable"]) {
    const tag = channel === "edge" ? "download/edge" : "latest/download";
    const url = `https://github.com/${repo}/releases/${tag}/mobile-updates.tar.gz`;
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (res.status === 404) {
      console.log(`mobile updates: no ${channel} release`);
      continue;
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
