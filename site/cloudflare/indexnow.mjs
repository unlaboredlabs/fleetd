// Production deploys only. Compare the public HTML with the build before publishing, then confirm the changed pages
// and their sitemaps are live before notifying Bing. Never submit preview hosts, query strings, redirects or misses.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const host = "fleetd.sh";
const origin = "https://" + host;
const dist = path.resolve(import.meta.dirname, "../dist");
const maps = ["/sitemap.xml", "/docs/sitemap-0.xml"];
const key = "e01675b287b6476ab8dcdaa7569ac715"; // Public proof of ownership, also served at /<key>.txt

export async function changedPages(previous, fetcher = fetch, directory = dist) {
  const read = (file) => fs.readFileSync(path.join(directory, file), "utf8");
  const get = (url) => fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(8000) });
  const changed = [];
  for (const map of maps) {
    const xml = read(map);
    if (previous) {
      const live = await get(origin + map);
      if (!live.ok || (await live.text()) !== xml) throw new Error(map + " is not live yet");
    }
    const paths = [...xml.matchAll(/<loc>https:\/\/fleetd\.sh(\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*)?)<\/loc>/gu)].map((m) => m[1]);
    await Promise.all(paths.map(async (route) => {
      const url = origin + route;
      if (previous && !previous.includes(url)) return;
      const html = read(route === "/" ? "/home.html" : route === "/docs" ? "/docs/index.html" : route + ".html");
      const response = await get(url);
      if (!previous && response.status === 404) {
        changed.push(url);
        return;
      }
      if (response.status !== 200 || !response.headers.get("content-type")?.includes("text/html")) return;
      const same = (await response.text()) === html;
      if (previous && /noindex|none/iu.test(response.headers.get("x-robots-tag"))) return;
      if (previous ? same : !same) changed.push(url);
    }));
  }
  return changed.sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, file] = process.argv;
  if (action === "before") {
    fs.writeFileSync(file, JSON.stringify(await changedPages()));
  } else if (action === "submit") {
    const urlList = await changedPages(JSON.parse(fs.readFileSync(file, "utf8")));
    if (urlList.length) {
      const response = await fetch("https://www.bing.com/indexnow", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ host, key, urlList }),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("IndexNow returned " + response.status);
    }
    console.log(`IndexNow: ${urlList.length} changed pages`);
  }
}
