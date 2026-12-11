// What a sign-in through the browser with a loopback redirect needs (githubConnect.ts, github.ts): a PKCE pair, and the
// page the browser lands on.
import { createHash, randomBytes } from "node:crypto";

const base64url = (bytes: Buffer): string => bytes.toString("base64url");

/** A PKCE pair (RFC 7636, S256): a 43-character verifier and its challenge. */
export const pkce = (): { verifier: string; challenge: string } => {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
};

const escape = (text: string): string => text.replace(/[&<>"']/gu, (c) => `&#${String(c.charCodeAt(0))};`);

// The bot and the tokens of fleetd's own sign-in page (fleetd-cloud's web/page.ts, from renderer/ui/tokens.css), so the
// tab the browser is left on looks like the pages before it; the system's font, as nothing is fetched from here.
const BOT =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="9.1 16.5 81.8 78.3" preserveAspectRatio="none" width="48" height="48" aria-hidden="true">` +
  `<path fill="var(--bot)" d="M50 22C66.2 22 79.6 33.2 83.2 50.6C85.9 63.6 84.2 75.6 72.4 81.4C66.2 84.4 58.6 85 50 85C41.4 85 33.8 84.4 27.6 81.4C15.8 75.6 14.1 63.6 16.8 50.6C20.4 33.2 33.8 22 50 22Z"/>` +
  `<g fill="var(--eye)"><rect x="32.4" y="51.2" width="9.6" height="14.6" rx="4.2" transform="rotate(6 37.2 58.5)"/><rect x="58" y="51.2" width="9.6" height="14.6" rx="4.2" transform="rotate(-6 62.8 58.5)"/></g></svg>`;
const STYLE =
  ":root{color-scheme:light dark;--frame:#f4f5f7;--text:#0b0d10;--quiet:#5c626b;--bot:oklch(0.55 0.008 258);--eye:oklch(0.99 0.006 258)}" +
  "@media (prefers-color-scheme:dark){:root{--frame:#0c0d0f;--text:#ecedf0;--quiet:#9a9fa8;--bot:oklch(0.6 0.008 258)}}" +
  "html,body{margin:0;background:var(--frame);color:var(--text)}" +
  'body{font:13px/20px system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}' +
  "main{display:flex;flex-direction:column;align-items:center;max-width:376px;margin:0 auto;padding:calc(40px + clamp(24px,12vh,140px)) 24px 32px;text-align:center}" +
  "h1{margin:16px 0 0;font-size:20px;line-height:28px;font-weight:600;text-wrap:balance}" +
  "p{margin:4px 0 0;color:var(--quiet);text-wrap:pretty}";

/** The page the browser lands on: fleetd's bot, what happened, and the way back to the app. */
export const landing = (title: string, line: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<title>${escape(title)} · fleetd</title><style>${STYLE}</style></head>` +
  `<body><main>${BOT}<h1>${escape(title)}</h1><p>${escape(line)}</p></main></body></html>`;
