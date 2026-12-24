// The same files feed the deployed sitemaps and CI's metadata, reachability and link checks.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { minifySync } from "rolldown/utils";
import { parse, walkSync } from "ultrahtml";

const origin = "https://fleetd.sh";
const root = path.resolve(import.meta.dirname, "../..");
const content = "docs/site/src/content/docs";

export function pages(dir) {
  const files = [
    ...fs.readdirSync(dir).filter((name) => name.endsWith(".html")),
    ...fs.readdirSync(path.join(dir, "docs"), { recursive: true }).filter((name) => name.endsWith(".html")).map((name) => "docs/" + name),
  ];
  return files.map((name) => {
    const file = path.join(dir, name);
    const route = "/" + name.replace(/^home\.html$/u, "").replace(/\/index\.html$|\.html$/u, "");
    const tags = [];
    walkSync(parse(fs.readFileSync(file, "utf8")), (node) => {
      if (node.name) tags.push(node);
    });
    const meta = (key) => tags.find((t) => t.name === "meta" && (t.attributes.name || t.attributes.property) === key)?.attributes.content;
    const indexable = !/\b(noindex|none)\b/iu.test(meta("robots"));
    return { file, route, url: origin + route, tags, meta, indexable };
  });
}

// Read dates in one pass. A shallow checkout can't tell a file's last change from the checkout boundary.
function dates() {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const result = new Map();
  if (git("rev-parse", "--is-shallow-repository") === "true") return result;
  let date;
  for (const line of git("log", "--no-renames", "--format=%cs", "--name-only", "--", "site/*.html", content).split("\n")) {
    if (/^\d{4}-/u.test(line)) date = line;
    else if (line && !result.has(line)) result.set(line, date);
  }
  return result;
}

// Keep the inline scripts readable in source. Only plain scripts are JS here, never the JSON-LD or external files.
export function minifyHome(html) {
  return html.replace(/<script>([\s\S]*?)<\/script>/gu, (_, js) => {
    const { code, errors } = minifySync("home.js", js, { module: false });
    if (errors.length || /<\/script/iu.test(code)) throw new Error("Cannot inline home.js: " + errors.join("\n"));
    return `<script>${code}</script>`;
  });
}

export function writeSitemaps(dir) {
  const modified = dates();
  const site = [], docs = [];
  for (const { route, url, indexable } of pages(dir)) {
    if (!indexable) continue;
    const doc = route === "/docs" || route.startsWith("/docs/");
    const slug = route === "/docs" ? "/index" : route.slice(5);
    const md = content + slug + ".md";
    const source = doc ? (fs.existsSync(path.join(root, md)) ? md : md + "x") : "site" + (route === "/" ? "/home" : route) + ".html";
    const date = modified.get(source);
    if (!date && process.env.GITHUB_ACTIONS) throw new Error("Missing Git history for " + source);
    const lastmod = date ? `<lastmod>${date}</lastmod>` : "";
    (doc ? docs : site).push(`  <url><loc>${url}</loc>${lastmod}</url>`);
  }
  for (const [file, entries] of [["sitemap.xml", site], ["docs/sitemap-0.xml", docs]]) {
    fs.writeFileSync(path.join(dir, file), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.sort().join("\n")}
</urlset>
`);
  }
}
