// The fleetd.sh page may only promise what fleetd has. Run by CI's `site` job from the repo root:
//   node .github/site-check.mjs <file holding `fleetd help` output>
// Fails on an index.* at the root of site/, on a vercel.json rewrite or redirect that lands on no file (or `/` not
// serving home.html to a browser and install.sh to curl; the phone app's update manifests, which the Vercel build
// fetches, are left out), on a redirect whose address with a trailing slash would 404, on a line of site/.stale-terms in the page's text or the docs' sources
// (docs/site/src/content/docs/**/*.md and .mdx), and on a `fleetd <command>` written as code that `fleetd help` doesn't list.
// Capture blocks (home.html's markers, the docs' ```console capture=NAME) are fleetd's own output
// (tests/lab/site-capture.ts), so the command check skips them; the stale terms still apply there, since a block nobody
// re-captured goes stale too. Also runs site/media.mjs's check: every clip and poster home.html names is in the R2
// upload set. site/docs/ is built from the sources, so it isn't checked here.
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const CONTENT = "docs/site/src/content/docs";
// Written whole by fleetd/scripts/docs.ts from the code (fleetd help, the agent tools), so they say only what fleetd has.
const GENERATED = new Set(["reference/cli.md", "reference/agent-tools.md"]);
const DOCS = fs
  .readdirSync(CONTENT, { recursive: true })
  .filter((n) => /\.mdx?$/u.test(n) && !GENERATED.has(n))
  .sort()
  .map((n) => `${CONTENT}/${n}`);
const FILES = ["site/home.html", "site/pricing.html", "site/terms.html", "site/privacy.html", "site/refunds.html", "site/imprint.html", "site/support.html", "site/security.html", "site/subprocessors.html", "site/dpa.html", "site/fleetd.txt", "site/README.md", ...DOCS];
const help = fs.readFileSync(process.argv[2], "utf8");
const errors = [];

// The twin's capture blocks are found by their shape; a marker there would be shown to its readers.
if (fs.readFileSync("site/fleetd.txt", "utf8").includes("<!--")) errors.push("site/fleetd.txt: no <!-- markers in the plain-text twin");

// Only the root: site/docs/index.html is /docs and harmless.
for (const name of fs.readdirSync("site")) {
  // Vercel serves index.* at / before applying rewrites, so curl -fsSL https://fleetd.sh would get it, not install.sh.
  if (/^index\./iu.test(name)) errors.push(`site/${name}: Vercel would serve it at / instead of install.sh; rename it`);
}

// site/vercel.json: every rewrite and redirect lands on a file Vercel serves, and `/` is the landing page for a browser
// and the installer for curl. With cleanUrls, Vercel serves x.html only as /x (it redirects /x.html), so a destination
// ending in .html 404s: that took fleetd.sh down for browsers once.
const vercel = JSON.parse(fs.readFileSync("site/vercel.json", "utf8"));
const clean = vercel.cleanUrls === true;
const isFile = (p) => fs.statSync(`site${p}`, { throwIfNoEntry: false })?.isFile() === true;
/** The file under site/ that Vercel serves for a path, or a reason it serves none. */
function served(urlPath) {
  const p = urlPath.split(/[?#]/u)[0];
  // A Vercel function of the site's (site/api/<name>.mjs, as /download/mac's) answers /api/<name>.
  if (/^\/api\/[a-z0-9-]+$/u.test(p)) {
    const fn = [".mjs", ".js", ".ts"].map((ext) => `${p}${ext}`).find(isFile);
    return fn === undefined ? { error: `no function in site/api/ serves ${p}` } : { file: fn };
  }
  if (clean && p.endsWith(".html")) return { error: `cleanUrls is on, so Vercel serves ${p} only as ${p.slice(0, -5)}` };
  const tries = p.endsWith("/") ? [`${p}index.html`] : [p, ...(clean ? [`${p}.html`] : []), `${p}/index.html`];
  const file = tries.find((t) => !(clean && t === p && t.endsWith(".html")) && isFile(t));
  return file === undefined ? { error: `no file in site/ serves ${p}` } : { file };
}
for (const [kind, rules] of [["rewrites", vercel.rewrites ?? []], ["redirects", vercel.redirects ?? []]]) {
  for (const { source, destination } of rules) {
    if (!destination.startsWith("/")) continue;
    // The phone app's update manifests are served from R2 (site/mobile-updates.mjs), and
    // app/mobile/scripts/updates.test.ts checks the routes against the files the release writes.
    if (destination.startsWith("/updates/")) continue;
    const { error } = served(destination);
    if (error) errors.push(`site/vercel.json: ${kind} ${source} -> ${destination}: ${error}`);
  }
}
// An old page's link with a trailing slash (/docs/cli/) matches no file and no plain /docs/cli source, so it 404s.
for (const { source } of vercel.redirects ?? []) {
  if (source.startsWith("/updates/")) continue;
  if (!source.endsWith("{/}?")) errors.push(`site/vercel.json: redirect ${source} must end in {/}? so its address with a trailing slash redirects too`);
}
/** What `/` serves to a user agent: the filesystem first (an index.* at the root, caught above), then the first rewrite
 * whose source is `/` and whose header conditions all match. */
function root(userAgent) {
  const rule = (vercel.rewrites ?? []).find(
    (r) => r.source === "/" && (r.has ?? []).every((h) => h.type === "header" && h.key.toLowerCase() === "user-agent" && new RegExp(h.value, "u").test(userAgent)),
  );
  return rule === undefined ? undefined : served(rule.destination).file;
}
for (const [agent, want] of [
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15", "/home.html"],
  ["curl/8.5.0", "/install.sh"],
  ["Wget/1.21.4", "/install.sh"],
]) {
  const got = root(agent);
  if (got !== want) errors.push(`site/vercel.json: / for ${agent.split(" ")[0]} serves ${got === undefined ? "nothing" : `site${got}`}, not site${want}`);
}

const terms = fs
  .readFileSync("site/.stale-terms", "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l !== "" && !l.startsWith("#"))
  .map((l) => new RegExp(l, "iu"));

// "  machine add <ssh-host> ..." -> ["machine", "add"]; "  init [--home <dir>] ..." -> ["init", undefined];
// "  instructions show|edit ..." -> ["instructions", "show"] and ["instructions", "edit"].
const commands = help.split("\n").flatMap((l) => {
  const m = /^ {2}([a-z][a-z-]*)(?: ([a-z][a-z|-]*))?/u.exec(l);
  if (!m) return [];
  return m[2] === undefined ? [[m[1], undefined]] : m[2].split("|").map((s) => [m[1], s]);
});
if (commands.length < 10) errors.push(`${process.argv[2]} doesn't look like \`fleetd help\` output`);

for (const file of FILES) {
  let inCapture = false;
  // In markdown: the open fence's language, or undefined outside a fence.
  let fence;
  fs.readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, i) => {
      const where = `${file}:${i + 1}`;
      for (const term of terms) if (term.test(line)) errors.push(`${where}: matches ${term} from site/.stale-terms: ${line.trim()}`);
      if (/<!-- capture:[\w-]+ -->/u.test(line)) inCapture = true;
      if (/<!-- \/capture:[\w-]+ -->/u.test(line)) inCapture = false;
      let code = [];
      // Fences may be indented, inside a list.
      if (/\.mdx?$/u.test(file) && /^\s*```/u.test(line)) {
        if (fence === undefined) {
          fence = line.trim().slice(3).trim().split(/\s+/u)[0] || "text";
          inCapture = /\bcapture=/u.test(line);
        } else {
          fence = undefined;
          inCapture = false;
        }
        return;
      }
      if (inCapture) return;
      if (fence === "sh") code = [line.trim()];
      else if (fence === "console") code = line.trim().startsWith("$ ") ? [line.trim().slice(2)] : [];
      else if (fence !== undefined) return;
      // A command is written as code: <code>fleetd …</code>, `fleetd …`, or a "$ fleetd …" line. Prose ("the fleetd app") isn't one.
      const found = fence === undefined ? [...line.matchAll(/<code[^>]*>(.*?)<\/code>|`([^`]+)`|^\s*\$ (.*)$/gu)] : code.map((c) => [c, undefined, undefined, c]);
      for (const [, html, tick, shell] of found) {
        const m = /^fleetd ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/u.exec(html ?? tick ?? shell);
        if (m === null) continue;
        const [, word, sub] = m;
        const known = commands.some(([c, s]) => c === word && (sub === undefined || s === undefined || s === sub));
        if (!known) errors.push(`${where}: \`fleetd ${word}${sub ? ` ${sub}` : ""}\` is not a command in \`fleetd help\``);
      }
    });
}

// Every clip and poster the landing page names is in the R2 upload set (site/README.md, Media on R2), and site/build.mjs
// keeps R2 media, updates, scripts and api/ out of the Vercel output directory.
const media = spawnSync(process.execPath, ["site/media.mjs", "check"], { encoding: "utf8" });
process.stdout.write(media.stdout);
if (media.status !== 0) errors.push(media.stderr.trim() || "site/media.mjs check failed");
const distCheck = spawnSync(process.execPath, ["site/build.mjs", "check"], { encoding: "utf8" });
process.stdout.write(distCheck.stdout);
if (distCheck.status !== 0) errors.push(distCheck.stderr.trim() || "site/build.mjs check failed");
const siteTests = spawnSync(process.execPath, ["--test", "site/site.test.mjs", "site/cloudflare/worker.test.mjs"], { encoding: "utf8" });
process.stdout.write(siteTests.stdout);
if (siteTests.status !== 0) errors.push(siteTests.stderr.trim() || "site/site.test.mjs failed");

for (const e of errors) console.log(`::error::${e}`);
if (errors.length > 0) process.exit(1);
console.log(`site check: ${FILES.join(", ")} ok (${terms.length} stale terms, ${commands.length} commands in fleetd help)`);
