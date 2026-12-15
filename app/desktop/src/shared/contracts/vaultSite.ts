/** Hosts many strangers share: an item for one matches only that exact host, never a neighbour. */
export const SHARED_HOSTING = [
  "github.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "herokuapp.com",
  "web.app",
  "firebaseapp.com",
  "azurewebsites.net",
  "cloudfront.net",
  "appspot.com",
];

/**
 * Whether a page on `host` is the item's `site`: the same host, or a subdomain of it. A site with no dot never
 * matches, a bare shared-hosting suffix never matches, and a site on shared hosting matches only itself.
 */
export function onSite(host: string, site: string): boolean {
  const h = host.toLowerCase();
  const s = site.toLowerCase();
  if (!s.includes(".") || SHARED_HOSTING.includes(s)) return false;
  if (h === s) return true;
  if (SHARED_HOSTING.some((x) => s === x || s.endsWith(`.${x}`))) return false;
  return h.endsWith(`.${s}`);
}
