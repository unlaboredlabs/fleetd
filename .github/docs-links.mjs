// Every link on fleetd.sh resolves. Run by CI from the repo root:
//   node .github/docs-links.mjs              internal: each href/src in site/*.html and the built docs
//                                            (site/docs/**/*.html) names a file in site/ (clean URLs as the Worker serves
//                                            them) and an id on that page
//                                            Also: each moved section in docs/site/src/old-anchors.mjs leads to a page
//                                            and an id that exist, and is gone from the page it moved from
//   node .github/docs-links.mjs --external   external: each http(s) link answers, 10 s per try, two tries 10 s apart
// Links into this repository on GitHub (…/fleetd/blob|tree|edit/main/<path>) are checked against the checkout instead,
// so a PR that adds a page and links to it passes before it merges.
import fs from "node:fs";
import path from "node:path";
import { OLD_ANCHORS } from "../docs/site/src/old-anchors.mjs";
import { DOCS } from "../site/cloudflare/worker.mjs";
import { pages } from "../docs/site/pages.mjs";
import { resolve } from "./docs-serve.mjs";

const PAGES = pages("site");
const OWN = /^https:\/\/github\.com\/unlaboredlabs\/fleetd\/(?:blob|tree|edit)\/main\/(.+)$/u;
// Hosts that are examples or this site itself (production lags a PR), never fetched.
const SKIP = new Set(["fleetd.sh", "www.fleetd.sh", "127.0.0.1", "localhost", "fleetd.your-tailnet.ts.net"]);
const errors = [];
const external = new Map();
const ids = new Map();
const idsOf = (file) => {
  if (!ids.has(file)) ids.set(file, new Set([...fs.readFileSync(file, "utf8").matchAll(/\sid="([^"]+)"/gu)].map((m) => m[1])));
  return ids.get(file);
};
for (const [from, to] of DOCS) {
  if (!resolve(to)) errors.push(`Worker redirect ${from} → ${to}: no file serves it`);
}
const decode = (s) => s.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">");

const titles = new Set(), descriptions = new Set(), links = new Map();
for (const { file: page, route, url, tags, meta, indexable } of PAGES) {
  const anchors = new Set();
  if (!indexable && ["/", "/docs", "/pricing"].includes(route)) errors.push(`${page}: unexpected noindex`);
  if (indexable) {
    links.set(route, anchors);
    const title = tags.find((t) => t.name === "title")?.children[0]?.value?.trim();
    const description = meta("description")?.trim();
    if (!title || titles.has(title)) errors.push(`${page}: missing or duplicate title`);
    if (!description || descriptions.has(description)) errors.push(`${page}: missing or duplicate description`);
    titles.add(title);
    descriptions.add(description);
    if (tags.filter((t) => t.name === "h1").length !== 1) errors.push(`${page}: expected one h1`);
    const canonical = tags.filter((t) => t.attributes.rel === "canonical");
    if (canonical.length !== 1 || canonical[0].attributes.href !== url || meta("og:url") !== url)
      errors.push(`${page}: canonical and og:url must both be ${url}`);
    const image = meta("og:image");
    if (!meta("og:title") || !meta("og:description") || !image?.startsWith("https://fleetd.sh/") || !resolve(new URL(image).pathname))
      errors.push(`${page}: missing share title, description or picture`);
    const schemas = tags.filter((t) => t.attributes.type === "application/ld+json");
    if ((route === "/" || route.startsWith("/docs")) && !schemas.length) errors.push(`${page}: missing structured data`);
    for (const script of schemas) JSON.parse(script.children[0].value);
  }
  for (const { name, attributes } of tags) {
    const raw = attributes.href ?? attributes.src;
    if (!raw) continue;
    const link = decode(raw).replace(/^https?:\/\/(?:www\.)?fleetd\.sh(?=\/)/u, "");
    if (name === "a" && link.startsWith("/")) anchors.add(new URL(link, url).pathname.replace(/\/$/u, "") || "/");
    if (/^(mailto:|tel:|data:)/u.test(link)) continue;
    const own = OWN.exec(link.split("#")[0]);
    if (own) {
      if (!fs.existsSync(own[1])) errors.push(`${page}: ${link}: ${own[1]} is not in the repository`);
      continue;
    }
    if (/^https?:\/\//u.test(link)) {
      if (!SKIP.has(new URL(link).hostname)) external.set(link, page);
      continue;
    }
    if (!link.startsWith("/") && !link.startsWith("#")) {
      errors.push(`${page}: ${link}: links on the site are absolute (/docs/…) or #anchors`);
      continue;
    }
    const [where, anchor] = link.split("#");
    if (where === "/download/mac" || where === "/download/mac/") continue;
    const target = where === "" ? page : resolve(where.split("?")[0]);
    if (target === undefined) errors.push(`${page}: ${link}: no file in site/ serves ${where}`);
    else if (anchor !== undefined && anchor !== "" && target.endsWith(".html") && !idsOf(target).has(anchor)) {
      errors.push(`${page}: ${link}: ${path.relative(".", target)} has no id="${anchor}"`);
    }
  }
}

// Only actual links from reachable, indexable pages count. Two orphan pages can link to each other.
const reached = new Set(["/"]);
for (const route of reached) for (const next of links.get(route) ?? []) reached.add(next);
for (const route of links.keys()) if (!reached.has(route)) errors.push(`${route}: no path of links from /`);
for (const [, link] of fs.readFileSync("site/llms.txt", "utf8").matchAll(/\]\(https:\/\/fleetd\.sh(\/[^)]+)\)/gu)) {
  if (!resolve(link) || PAGES.some((p) => p.route === link && !p.indexable))
    errors.push(`llms.txt: broken or non-indexable link to ${link}`);
}

// A moved section is sent on only while its page has no section of that id, to a page and section that exist.
for (const [from, moved] of Object.entries(OLD_ANCHORS)) {
  const page = resolve(from);
  if (page === undefined) errors.push(`docs/site/src/old-anchors.mjs: ${from}: no file in site/ serves it`);
  for (const [id, to] of Object.entries(moved)) {
    if (page !== undefined && idsOf(page).has(id)) errors.push(`docs/site/src/old-anchors.mjs: ${from}#${id} is still on that page`);
    const [where, anchor] = to.split("#");
    const target = resolve(where);
    if (target === undefined) errors.push(`docs/site/src/old-anchors.mjs: ${from}#${id}: no file in site/ serves ${where}`);
    else if (anchor !== undefined && !idsOf(target).has(anchor)) errors.push(`docs/site/src/old-anchors.mjs: ${from}#${id}: ${path.relative(".", target)} has no id="${anchor}"`);
  }
}

if (process.argv.includes("--external")) {
  const answer = async (url) => {
    let last = "no answer";
    for (let attempt = 0; attempt < 2; attempt++) {
      // A server's brief 5xx or reset (github.com's, Dec 1) lasts longer than an instant retry: wait before the second.
      if (attempt === 1) await new Promise((done) => setTimeout(done, 10_000));
      try {
        let r = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(10_000) });
        // Some servers refuse HEAD; ask again with GET.
        if (r.status === 405 || r.status === 403) r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10_000) });
        if (r.ok || r.status === 429) return undefined;
        if (r.status < 500) return `HTTP ${r.status}`;
        last = `HTTP ${r.status}`;
      } catch (error) {
        last = String(error.cause?.code ?? error.name ?? error);
      }
    }
    return `${last} (second of two tries, 10 s apart)`;
  };
  const results = await Promise.all([...external].map(async ([url, page]) => [url, page, await answer(url)]));
  for (const [url, page, problem] of results) if (problem) errors.push(`${page}: ${url}: ${problem}`);
}

for (const e of errors) console.log(`::error::${e}`);
if (errors.length > 0) process.exit(1);
console.log(`links: ${PAGES.length} pages ok${process.argv.includes("--external") ? `, ${external.size} external links answer` : ""}`);
