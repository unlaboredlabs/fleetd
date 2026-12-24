import { defineRouteMiddleware } from "@astrojs/starlight/route-data";
import { OLD_ANCHORS, oldAnchorScriptFor } from "./old-anchors.mjs";

// Pages are built as docs/<page>.html (build.format "file", astro.config.mjs) and served by the Worker at
// /docs/<page>, which is where a page's canonical link, og:url, the site title, the sidebar and Previous/Next point: the .html address
// only redirects there, a round trip a click.
const clean = (href: string): string => href.replace(/\/index\.html$/u, "").replace(/\.html$/u, "");

// The sidebar and h1 stay short. In a search result or a shared link the title has to stand on its own.
const titles: Record<string, string> = {
  "/docs": "fleetd docs · Set up and run coding agents",
  "/docs/quick-start": "Run your first coding agent",
  "/docs/install": "Install fleetd on macOS, Linux or a VPS",
  "/docs/how-fleetd-works": "How fleetd turns a request into a pull request",
  "/docs/faq": "Coding agents, hosting and billing FAQ",
  "/docs/chat": "Give a lead agent work in chat",
  "/docs/steering": "Steer or stop a running agent",
  "/docs/bots": "Create a bot and connect repositories",
  "/docs/models": "Choose models and limit parallel agents",
  "/docs/status": "Monitor coding agents in the app or terminal",
  "/docs/agent-time": "Track agent time and delays",
  "/docs/people": "Workspace members and roles",
  "/docs/automations": "Run coding tasks on a schedule or from webhooks",
  "/docs/skills": "Install and write agent skills",
  "/docs/memory": "Manage what agents remember",
  "/docs/github": "Connect a GitHub App and repositories",
  "/docs/merge-train": "Merge train · A merge queue for coding agents",
  "/docs/issues": "Assign GitHub issues to coding agents",
  "/docs/mcp-clients": "Connect Claude Code and other MCP clients to fleetd",
  "/docs/mcp-servers": "Add MCP servers for coding agents",
  "/docs/connections": "Connect tools and services to agents",
  "/docs/google": "Connect Gmail, Calendar and Google Drive",
  "/docs/machines": "Run coding agents on your own machines",
  "/docs/cloud-machines": "Run coding agents on fleetd cloud computers",
  "/docs/billing": "Cloud billing, credits and spending limits",
  "/docs/agents-mac": "Share Xcode and iOS simulators with coding agents",
  "/docs/browser-sessions": "Watch and take over agent browsers and desktops",
  "/docs/share-links": "Preview an agent’s dev server on another device",
  "/docs/mobile": "Monitor coding agents from your phone",
  "/docs/security": "Secure a self-hosted workspace",
  "/docs/moving-a-workspace": "Back up, restore or move a workspace",
  "/docs/troubleshooting": "Troubleshoot setup, connections and agents",
};

type Entry = { type: "link"; href: string } | { type: "group"; entries: Entry[] };
const cleanSidebar = (entries: Entry[]) => {
  for (const e of entries) {
    if (e.type === "link") e.href = clean(e.href);
    else cleanSidebar(e.entries);
  }
};

export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute;
  const pagePath = clean(context.url.pathname).replace(/\/$/u, "");
  const title = titles[pagePath];
  for (const item of route.head) {
    const { tag, attrs } = item;
    if (title && tag === "title") item.content = pagePath === "/docs" ? title : title + " | fleetd docs";
    if (title && attrs?.property === "og:title") attrs.content = title;
    if (tag === "link" && attrs?.rel === "canonical" && typeof attrs.href === "string") attrs.href = clean(attrs.href);
    if (tag === "meta" && attrs?.property === "og:url" && typeof attrs.content === "string") attrs.content = clean(attrs.content);
  }
  const { title: heading, description, pagefind } = route.entry.data;
  if (pagefind === false) {
    // The same switch keeps a guide out of Pagefind, the public sitemaps and web search.
    route.head.push({ tag: "meta", attrs: { name: "robots", content: "noindex" } });
  } else {
    route.head.push({
      tag: "script",
      attrs: { type: "application/ld+json" },
      content: JSON.stringify({
        "@context": "https://schema.org",
        "@type": pagePath === "/docs" ? "CollectionPage" : "TechArticle",
        headline: heading,
        description,
        url: new URL(pagePath, context.site).href,
      }).replaceAll("<", "\\u003c"),
    });
  }
  const moved = (OLD_ANCHORS as Record<string, Record<string, string>>)[pagePath];
  if (moved) route.head.push({ tag: "script", content: oldAnchorScriptFor(moved) });
  if (pagePath === "/docs/chat") {
    route.head.push({ tag: "link", attrs: { rel: "preload", as: "image", href: "/docs/img/chat.webp", fetchpriority: "high" } });
  }
  route.siteTitleHref = clean(route.siteTitleHref);
  cleanSidebar(route.sidebar as Entry[]);
  for (const link of [route.pagination.prev, route.pagination.next]) if (link !== undefined) link.href = clean(link.href);
});
