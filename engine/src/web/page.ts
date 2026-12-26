// The few pages the service answers itself, outside the web app's bundle: a sign-in that didn't finish, GitHub's way back
// after an install opened from the desktop (src/github/install.ts), and the 500 page. One look, the web app's sign-in gate's (fleetd app/desktop/src/web/Gate.tsx), so the page a click
// before and this one read as one: the grey bot and the title centred in a 480 px column at the gate's height, then
// the gate's soft box holding the line and the way on, on the app's frame colour, light and dark as the system is, in
// the app's font (Geist, the bundle's own files at names that stay; a host other than the web
// app's falls back to the system's). No script, nothing else loaded.

import { SUPPORT_EMAIL } from "fleetd/apps/billing";

export const esc = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The gate's bot, standing still: Pebble's body (fleetd app/desktop/src/shared/bot.ts BODY) in the default grey, its
 * eyes (EYE there: 12.8 either side of the middle, at 58.5, their tops leaning in 6°) at rest, framed as the gate's
 * canvas draws it at 64 px (the body 54 px wide).
 */
export const BOT = `<svg class="bot" xmlns="http://www.w3.org/2000/svg" viewBox="9.1 16.5 81.8 78.3" preserveAspectRatio="none" width="64" height="64" aria-hidden="true"><path fill="var(--bot)" d="M50 22C66.2 22 79.6 33.2 83.2 50.6C85.9 63.6 84.2 75.6 72.4 81.4C66.2 84.4 58.6 85 50 85C41.4 85 33.8 84.4 27.6 81.4C15.8 75.6 14.1 63.6 16.8 50.6C20.4 33.2 33.8 22 50 22Z"/><g fill="var(--eye)"><rect x="32.4" y="51.2" width="9.6" height="14.6" rx="4.2" transform="rotate(6 37.2 58.5)"/><rect x="58" y="51.2" width="9.6" height="14.6" rx="4.2" transform="rotate(-6 62.8 58.5)"/></g></svg>`;

/** The tab's icon, as a data address so it shows on any host: the web app's favicon.svg (fleetd app/desktop/src/web/public). */
export const ICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="w" x2="0" y2="1"><stop offset="0" stop-color="#f7f3ec"/><stop offset="1" stop-color="#e3dbd0"/></linearGradient><linearGradient id="b" x2="0" y2="1"><stop offset="0" stop-color="#576d8e"/><stop offset="1" stop-color="#3f587c"/></linearGradient></defs><rect width="32" height="32" rx="7" fill="url(#w)"/><path transform="translate(-1.24 -1.59) scale(.345)" fill="url(#b)" d="M50 22C66.2 22 79.6 33.2 83.2 50.6C85.9 63.6 84.2 75.6 72.4 81.4C66.2 84.4 58.6 85 50 85C41.4 85 33.8 84.4 27.6 81.4C15.8 75.6 14.1 63.6 16.8 50.6C20.4 33.2 33.8 22 50 22Z"/><g fill="#f9fcff"><ellipse cx="12" cy="18.6" rx="2.1" ry="4.2"/><ellipse cx="20" cy="18.6" rx="2.1" ry="4.2"/></g></svg>`)}`;

// The app's tokens (fleetd app/desktop/src/renderer/ui/tokens.css): --frame behind, --group and --group-edge for the
// box, the button's own (ui/primitives Button, primary). The bot's grey is BOT_PAINT.grey's.
export const STYLE = `@font-face{font-family:"Geist";src:url("/web/fonts/geist-regular.woff2") format("woff2");font-weight:400;font-display:fallback}
@font-face{font-family:"Geist";src:url("/web/fonts/geist-medium.woff2") format("woff2");font-weight:500;font-display:fallback}
@font-face{font-family:"Geist";src:url("/web/fonts/geist-semibold.woff2") format("woff2");font-weight:600;font-display:fallback}
:root{color-scheme:light dark;--frame:#f4f5f7;--group:#ffffff;--group-edge:#e4e7ea;--bg:#ffffff;--text:#0b0d10;--quiet:#5c626b;--border:#d6dade;--accent:#0b0d10;--on-accent:#ffffff;--focus:#2b6be4;--danger:#b8322d;--bot:oklch(0.55 0.008 258);--eye:oklch(0.99 0.006 258)}
@media (prefers-color-scheme:dark){:root{--frame:#0c0d0f;--group:#0f1013;--group-edge:#212328;--bg:#121316;--text:#ecedf0;--quiet:#9a9fa8;--border:#33363d;--accent:#f3f4f6;--on-accent:#0c0e11;--focus:#5b91f5;--danger:#f2847f;--bot:oklch(0.6 0.008 258)}}
*{box-sizing:border-box}html,body{margin:0;background:var(--frame);color:var(--text)}
body{font:13px/20px "Geist",system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:528px;margin:0 auto;padding:calc(80px + clamp(32px,17vh,200px)) 24px 32px}
.head{display:flex;flex-direction:column;align-items:center;text-align:center}
.bot{display:block}
h1{margin:16px 0 0;font-size:20px;line-height:28px;font-weight:600}
.lead{margin-top:4px;color:var(--quiet)}
.box{display:flex;flex-direction:column;gap:4px;margin-top:32px;padding:16px;border-radius:8px;background:var(--group);box-shadow:inset 0 0 0 1px var(--group-edge)}
p{margin:0}
.actions{display:flex;gap:8px;margin-top:12px}
.button,.actions a{display:inline-flex;align-items:center;height:36px;padding:0 14px;border:1px solid transparent;border-radius:6px;background:var(--accent);color:var(--on-accent);font:inherit;font-weight:500;text-decoration:none;cursor:pointer;box-shadow:inset 0 1px 0 rgb(255 255 255/.12),0 1px 2px rgb(14 20 32/.07)}
.button:focus-visible,.actions a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.help{margin-top:12px;color:var(--quiet)}.help a{color:inherit}`;

/** The page's CSP: its inline style, bot and tab icon, and the app's font from its own host only. */
export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/**
 * A page's whole HTML: its tab's title (`<title> · fleetd`, as the web app's tabs say where they are), the bot and
 * `title` (and a quiet `lead` line under it, when given) over the box, which holds `box` (already HTML). The lead and the box are kept from an edge proxy's email obfuscation: it would
 * write a person's own address there as "[email protected]", decoded by a script this page's CSP never runs.
 */
export function pageHtml(title: string, box: string, style = "", lead?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#f4f5f7" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#0c0d0f" media="(prefers-color-scheme: dark)"><title>${esc(title)} · fleetd</title><link rel="icon" href="${ICON}" type="image/svg+xml"><style>${STYLE}${style}</style></head><body><main><div class="head">${BOT}<h1>${esc(title)}</h1>${lead === undefined ? "" : `<p class="lead"><!--email_off-->${esc(lead)}<!--/email_off--></p>`}</div><div class="box"><!--email_off-->${box}<!--/email_off--></div></main></body></html>`;
}

/** Loads `path` of this host again from this host: another site's redirect leaves the session's Strict cookie off, and this doesn't. */
export const hopPage = (path: string): Response =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${esc(path)}"><title>Signing in · fleetd</title></head><body><a href="${esc(path)}">Continue</a></body></html>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": PAGE_CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } },
  );

/**
 * A page of the service's own: a title, a line, and a link (`[words, address]`) when there is somewhere to go. One that
 * says something went wrong (a status of 400 or more) ends with where to write for help, so a person stuck there (a
 * sign-in that didn't finish, a code that never came) has somewhere to turn.
 */
export function plainPage(status: number, title: string, line: string, link?: readonly [string, string], headers: Record<string, string> = {}): Response {
  const a = link ? `<div class="actions"><a href="${esc(link[1])}">${esc(link[0])}</a></div>` : "";
  const help = status >= 400 ? `<p class="help">Still stuck? Write to <a href="mailto:${esc(SUPPORT_EMAIL)}">${esc(SUPPORT_EMAIL)}</a>.</p>` : "";
  const html = pageHtml(title, `<p>${esc(line)}</p>${a}${help}`);
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": PAGE_CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });
}
