// Assembles site/dist/, the Worker’s static asset directory.
// Copies only what the site serves (HTML pages, static assets, brand/, fonts/, hero/, .well-known/, and the built
// docs/), rewrites dist/home.html to load every clip and poster R2 already serves from media.unlabored.net without
// mutating site/home.html, and leaves R2-served showcase-* files, Worker code (cloudflare/), repo/build scripts, and
// OTA updates (updates/) out of the deployment upload.
//
//   node build.mjs          writes site/dist/ (after Astro + Pagefind)
//   node build.mjs check    CI's `site` job (.github/site-check.mjs): verifies what a build with all media on R2
//                           includes and excludes, without touching disk or the network.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BASE, files as mediaFiles, MEDIA, rewrite, served } from "./media.mjs";

const SITE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(SITE, "dist");

/** Top-level entries in site/ that are repo/build/server files, never static assets. */
const EXCLUDED = new Set([
  "README.md",
  "cloudflare",
  "dist",
  "updates",
]);

/** Whether a top-level entry in site/ belongs in site/dist/, given the showcase media names R2 already serves. */
export function includeEntry(name, r2Media) {
  if (EXCLUDED.has(name)) return false;
  if (name.startsWith(".") && name !== ".well-known") return false;
  if (name.endsWith(".mjs")) return false;
  if (MEDIA.test(name) && r2Media.has(name)) return false;
  return true;
}

/** Total byte count and file count under a directory. */
function measure(dir) {
  let bytes = 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = measure(at);
      bytes += sub.bytes;
      count += sub.count;
    } else if (entry.isFile()) {
      bytes += fs.statSync(at).size;
      count += 1;
    }
  }
  return { bytes, count };
}

/** The commit being built, short, for visit.js to name the release an event or error comes from. */
const release = () => /^[0-9a-f]{12}/u.exec(process.env.GITHUB_SHA ?? "")?.[0] ?? "dev";

/** Assembles `outDir` from `siteDir`, rewriting `home.html` with `urls` (name -> R2 URL), omitting those media files,
 * inlining `/legal.css` into legal pages so cold loads pay zero render-blocking CSS round trips, and writing the commit
 * into `visit.js`. */
export function assemble({ siteDir = SITE, outDir = DIST, urls }) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const r2Media = new Set(urls.keys());
  const legalCssPath = path.join(siteDir, "legal.css");
  const legalCss = fs.existsSync(legalCssPath) ? fs.readFileSync(legalCssPath, "utf8").trim() : null;
  const entries = fs.readdirSync(siteDir).sort();
  for (const name of entries) {
    if (!includeEntry(name, r2Media)) continue;
    const from = path.join(siteDir, name);
    const to = path.join(outDir, name);
    if (name === "home.html") {
      const html = fs.readFileSync(from, "utf8");
      fs.writeFileSync(to, urls.size > 0 ? rewrite(html, urls) : html);
    } else if (name === "visit.js") {
      fs.writeFileSync(to, fs.readFileSync(from, "utf8").replace('const RELEASE = "dev";', `const RELEASE = "${release()}";`));
    } else if (legalCss && name.endsWith(".html")) {
      const html = fs.readFileSync(from, "utf8");
      const inlined = html.includes('<link rel="stylesheet" href="/legal.css">')
        ? html.replace('<link rel="stylesheet" href="/legal.css">', `<style>\n${legalCss}\n</style>`)
        : html;
      fs.writeFileSync(to, inlined);
    } else {
      fs.cpSync(from, to, { recursive: true });
    }
  }
  return measure(outDir);
}

async function build() {
  const urls = await served();
  const totalMedia = mediaFiles().length;
  const fallback = totalMedia - urls.size;
  const { bytes, count } = assemble({ urls });
  console.log(
    `dist: ${count} files, ${(bytes / (1024 * 1024)).toFixed(2)} MiB (media: ${urls.size} of ${totalMedia} from ${BASE}, ${fallback} fallback)`,
  );
}

function check() {
  const all = mediaFiles();
  const r2 = new Set(all.map(({ name }) => name));
  const included = fs
    .readdirSync(SITE)
    .filter((name) => includeEntry(name, r2))
    .sort();
  const errors = [];
  for (const required of ["home.html", "404.html", "install.sh", "pricing.html", "robots.txt", "sitemap.xml", "visit.js", ".well-known", "brand", "fonts", "hero"]) {
    if (!included.includes(required)) errors.push(`site/build.mjs would omit required ${required}`);
  }
  for (const forbidden of ["README.md", "cloudflare", "dist", "updates", "media.mjs", "build.mjs", "mobile-updates.mjs", ".stale-terms"]) {
    if (included.includes(forbidden)) errors.push(`site/build.mjs would include forbidden ${forbidden}`);
  }
  const leaked = included.filter((name) => MEDIA.test(name));
  if (leaked.length > 0) errors.push(`site/build.mjs would include R2-served media: ${leaked.join(", ")}`);
  if (errors.length > 0) {
    console.error(`site/build.mjs:\n${errors.map((e) => `  ${e}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`site/build.mjs: ${included.length} top-level entries for site/dist/ (0 R2 media, 0 updates, 0 Worker scripts)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  if (command === undefined || command === "build") await build();
  else if (command === "check") check();
  else {
    console.error("usage: node build.mjs [build|check]");
    process.exit(2);
  }
}
