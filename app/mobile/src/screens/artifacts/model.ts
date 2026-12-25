// A chat's Artifacts on the phone (W367, D292), kept pure: the hub calls' shapes, a format's word, the lines under a
// row, a file and a version, an artifact link's target (`artifact:<name>`, `artifact:<name>@<version>`, another bot's
// `artifact:<bot>/<name>`), and the fence an
// HTML artifact runs in. An HTML artifact is a page with its scripts on and nothing else, as on the desktop: the page
// gets a CSP ahead of everything it says (default-src 'none', its own inline scripts and styles, data: images and
// fonts, every HTML string through one Trusted Types policy) and DNS prefetching off, then a first script that takes
// WebRTC away (no CSP sees its STUN and TURN) and hands a person's click on a link to the app with the page's key,
// which only that script holds. A report gets no frames: a frame's fresh window would bring WebRTC back, so its tags
// are taken out of the source, and the first script refuses to make one. The WebView keeps no storage, cookies or
// files, and loads nothing past the page itself; the only messages the app takes from it are such a link, which opens in
// the browser as a Markdown link does, and a file the person saves in it, whose bytes go to the share sheet. On iOS its own data store sends every connection to a proxy that goes nowhere
// (patches/react-native-webview), as the desktop's does: no CSP covers a preconnect. Android has no such proxy, so there
// the page shows still, its scripts off (stillPage).
import { fileSize } from "../../chatView";
import { toBase64 } from "../../bytes";
import { ARTIFACT_LINK, ARTIFACT_SAVE, artifactTarget, botNamed, dataUrl, kindOf, linkIn, PAGE_FILE_MAX, PAGE_FILE_TOO_BIG, PAGE_FILE_UNREADABLE, pageFileName, saveOf, type ArtifactFormat, type ArtifactPublished, type ArtifactSummary, type ArtifactVersion, type ChatFile, type HubState, type ProjectSummary } from "../../desktop";

export type { ArtifactFormat, ArtifactPublished, ArtifactSummary, ArtifactVersion, ChatFile };

/** The hub keeps artifacts (`artifacts`), as the desktop checks. */
export const artifactsShown = (hub: HubState): boolean => hub.phase === "live" && hub.features?.includes("artifacts") === true;

/** artifact_get's answer. */
export interface ArtifactRead {
  readonly name: string;
  readonly artifact: ArtifactVersion;
  readonly content: string;
  /** Newest first. */
  readonly versions: readonly ArtifactVersion[];
}

/** Who made it, where that says something: an agent by its title. The bot's own ("Lead" to the hub) goes without. */
const madeBy = (by: string): readonly string[] => (by === "Lead" ? [] : [by]);

/** A row's line: when it was published, its version once there is more than one, and the agent that made it. */
export const rowLine = (v: ArtifactVersion, when: string): string => [when, ...(v.version > 1 ? [`Version ${String(v.version)}`] : []), ...madeBy(v.by)].join(", ");

/** A file's line: its kind, or once it was corrected its version (both cut the time off), its size and when it was sent. */
export const fileLine = (f: ChatFile, when: string): string =>
  [f.versions?.[0] === undefined ? kindOf(f.mime) : `Version ${String(f.versions[0].version)}`, fileSize(f.bytes), when].join(", ");

/** The versions a file's hold menu opens: the ones before the newest, newest first, as many as a menu takes. */
export const earlierOf = (f: ChatFile): NonNullable<ChatFile["versions"]> => (f.versions ?? []).slice(1, 7);

/** The chat card's line: the version it published once past the first, and the agent that made it. */
export const cardLine = (p: ArtifactPublished): string => ["Report", ...(p.version > 1 ? [`Version ${String(p.version)}`] : []), ...madeBy(p.by)].join(", ");

/**
 * A link's artifact, version and the chat it is in, or undefined for any other link: the chat `key`'s own, or another
 * bot's (`artifact:<bot>/<name>`) among `projects`; one no bot there answers to is no link.
 */
export const linkTarget = (
  url: string,
  key: string,
  projects: Readonly<Record<string, ProjectSummary>> | undefined,
): { key: string; name: string; version: number | undefined } | undefined => {
  const to = artifactTarget(url);
  if (to === undefined) return undefined;
  const bot = to.bot === undefined ? undefined : botNamed(to.bot, Object.values(projects ?? {}));
  if (to.bot !== undefined && bot === undefined) return undefined;
  return { key: bot === undefined ? key : `${bot.machineId}/${bot.projectId}`, name: to.name, version: to.version };
};

/** A report a message links: its name, the version the link named, and the link's words. */
export interface LinkedReport {
  readonly name: string;
  readonly version: number | undefined;
  readonly words: string;
}

/**
 * The reports `links` (a message's links) name in its own chat, each name and version once, in order: a lead's message
 * shows each as its card. Another bot's (`artifact:<bot>/<name>`) stays a link only.
 */
export const linkedReports = (links: ReadonlyArray<{ url: string; words: string }>): LinkedReport[] => {
  const out: LinkedReport[] = [];
  for (const { url, words } of links) {
    const to = artifactTarget(url);
    if (to === undefined || to.bot !== undefined || out.some((o) => o.name === to.name && o.version === to.version)) continue;
    out.push({ name: to.name, version: to.version, words });
  }
  return out;
};

/**
 * The chat's reports as its cards read them: still `reading`; `read`, by name; or `unknown`, a workspace that can't
 * list them (or didn't answer).
 */
export type ReportsState = { readonly kind: "reading" } | { readonly kind: "read"; readonly list: ReadonlyMap<string, ArtifactSummary> } | { readonly kind: "unknown" };

/**
 * What a linked report's card shows, the same size whatever the chat's reports say, so it never moves: drawn at once
 * from the link (its title the link's words, or the report's name for a bare `artifact:<name>`), and filled in once
 * the list is read. `line` is undefined while it reads: the card holds a quiet bar in its place.
 */
export const linkedCard = (l: LinkedReport, reports: ReportsState): { title: string; format: ArtifactFormat; line: string | undefined } => {
  const fromLink = l.words === "" || l.words.startsWith("artifact:") ? l.name : l.words;
  if (reports.kind === "reading") return { title: fromLink, format: "md", line: undefined };
  if (reports.kind === "unknown") return { title: fromLink, format: "md", line: l.version === undefined ? "Report" : `Report, Version ${String(l.version)}` };
  const newest = reports.list.get(l.name)?.newest;
  if (newest === undefined) return { title: fromLink, format: "md", line: "Not in this bot's reports" };
  return { title: newest.title, format: newest.format, line: linkedLine(newest, l.version) };
};

/** A linked report's card line: the version the link named (else the newest past its first), and the agent that made it. */
export const linkedLine = (v: ArtifactVersion, named: number | undefined): string =>
  ["Report", ...(named !== undefined ? [`Version ${String(named)}`] : v.version > 1 ? [`Version ${String(v.version)}`] : []), ...madeBy(v.by)].join(", ");

/** A report as a file to hand on: named by its title, a page as .html (with the characters it is in said), Markdown as .md. */
export const reportFile = (v: Pick<ArtifactVersion, "title" | "format">, content: string): { readonly name: string; readonly mime: string; readonly text: string } => {
  const html = v.format === "html";
  const name = v.title.replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 100).trim() || "Report";
  // Opened from a folder, a page is read in the computer's own characters unless it names them.
  const text = html && !/<meta[^>]+charset/iu.test(content) ? content.replace(/^(\s*<!doctype[^>]*>)?/iu, (d) => `${d}<meta charset="utf-8">`) : content;
  return { name: `${name}.${html ? "html" : "md"}`, mime: html ? "text/html" : "text/markdown", text };
};

/** What an artifact's page may do: run its own inline scripts and styles; load nothing. */
export const ARTIFACT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  // Every string the page makes into HTML, or a script out of, goes through the first script's policy.
  "require-trusted-types-for 'script'",
  "trusted-types default",
].join("; ");

/**
 * The page's first script, holding its key. It takes itself out of the document, so the page's code never reads the
 * key, and keeps the WebView's own message handler as it is now, so a page that swaps window.webkit or
 * window.ReactNativeWebView later can't listen in. A person's tap on a link (a trusted event; a script's click isn't)
 * goes to the app instead of navigating the page; a #fragment stays in it. So does a file the page saves, as on the
 * desktop (artifactPage.ts there): its bytes, as a data: URL. The key goes into a message past anything the page can
 * have put in place of JSON's own.
 *
 * WebRTC's constructors go from every window the page can reach, and the page gets no frame, whose fresh window would
 * bring them back: making one (createElement, a customized built-in, XSLT) is refused, HTML strings with one are refused
 * by the Trusted Types default policy (innerHTML, srcdoc, DOMParser, document.write; javascript: URLs too), and
 * artifactPage takes the tags out of the page's own source. Should one appear anyway, its window loses WebRTC as it is
 * made (an about:blank frame's load event fires as it is inserted) or reached (contentWindow), and the frame goes at the
 * next microtask. document.open, which would erase these listeners, is refused, as is document.write once loaded.
 */
export const first = (key: string): string => `<script>(() => {
  document.currentScript.remove();
  const handler = window.webkit?.messageHandlers?.ReactNativeWebView ?? window.ReactNativeWebView;
  const post = handler === undefined ? () => {} : handler.postMessage.bind(handler);
  const text = JSON.stringify;
  const tell = (what, value) => post('{"' + what + '":' + text(value) + ',"key":"${key}"}');
  const RTC = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceTransport", "RTCSctpTransport", "RTCDtlsTransport", "RTCRtpSender", "RTCRtpReceiver", "RTCRtpTransceiver", "RTCIceCandidate", "RTCSessionDescription", "RTCCertificate"];
  const FRAME = /^(iframe|frame|frameset|object|embed)$/iu;
  const lock = (o, name, desc) => { try { Object.defineProperty(o, name, { ...desc, configurable: false }); } catch {} };
  const refuse = (w, what) => { throw new w.DOMException(what + " is off in a report", "SecurityError"); };
  const hardened = new WeakSet();
  const harden = (w) => {
    let doc;
    try { doc = w.document; } catch { return; }
    if (hardened.has(doc)) return;
    hardened.add(doc);
    for (const name of RTC) lock(w, name, { value: undefined, writable: false });
    const D = w.Document.prototype;
    for (const name of ["createElement", "createElementNS"]) {
      const real = D[name];
      lock(D, name, { writable: false, value: function (...a) {
        if (FRAME.test(String(a[name === "createElement" ? 0 : 1] ?? "").split(":").pop())) refuse(w, "A frame");
        return real.apply(this, a);
      } });
    }
    lock(D, "open", { writable: false, value: () => refuse(w, "document.open") });
    for (const name of ["write", "writeln"]) {
      const real = D[name];
      lock(D, name, { writable: false, value: function (...a) {
        if (this.readyState !== "loading") refuse(w, "document." + name + " once loaded");
        return real.apply(this, a);
      } });
    }
    const define = w.CustomElementRegistry.prototype.define;
    lock(w.CustomElementRegistry.prototype, "define", { writable: false, value: function (n, c, o) {
      if (o?.extends !== undefined && FRAME.test(String(o.extends))) refuse(w, "A frame");
      return define.call(this, n, c, o);
    } });
    lock(w, "XSLTProcessor", { value: undefined, writable: false });
    for (const Owner of [w.HTMLIFrameElement, w.HTMLFrameElement, w.HTMLObjectElement]) {
      if (Owner === undefined) continue;
      const win = Object.getOwnPropertyDescriptor(Owner.prototype, "contentWindow");
      const content = Object.getOwnPropertyDescriptor(Owner.prototype, "contentDocument");
      if (win === undefined) continue;
      lock(Owner.prototype, "contentWindow", { get() { const f = win.get.call(this); if (f) harden(f); return f; } });
      if (content !== undefined) lock(Owner.prototype, "contentDocument", { get() { const f = win.get.call(this); if (f) harden(f); return content.get.call(this); } });
    }
    doc.addEventListener("load", (e) => { const f = e.target?.contentWindow; if (f) harden(f); }, true);
    new w.MutationObserver((records) => {
      for (const r of records) for (const n of r.type === "attributes" ? [r.target] : r.addedNodes) {
        if (n.nodeType !== 1) continue;
        for (const f of [n, ...n.querySelectorAll("iframe, frame, frameset, object, embed")]) if (FRAME.test(f.localName)) f.remove();
      }
    }).observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcdoc", "data"] });
  };
  window.trustedTypes?.createPolicy("default", {
    createHTML: (s, _t, sink) => {
      if (/srcdoc/iu.test(sink) || /<(iframe|frame|object|embed)/iu.test(s)) throw new TypeError("a report has no frames");
      return s;
    },
    createScript: (s, _t, sink) => {
      if (sink !== "eval" && sink !== "Function" && !/^HTMLScriptElement /u.test(sink)) throw new TypeError("a report has no javascript: URLs");
      return s;
    },
    createScriptURL: (s) => s,
  });
  harden(window);
  const now = performance.now.bind(performance);
  const blobs = new Map();
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (o) => { const url = createObjectURL.call(URL, o); if (o instanceof Blob) blobs.set(url, o); return url; };
  URL.revokeObjectURL = (url) => { blobs.delete(String(url)); revokeObjectURL.call(URL, url); };
  let files = 0;
  let until = 0;
  for (const type of ["click", "keydown"]) window.addEventListener(type, (e) => { if (e.isTrusted) { files = 10; until = now() + 30000; } }, true);
  const save = (a) => {
    const file = a.hasAttribute("download") ? blobs.get(a.href) ?? (/^data:/iu.test(a.href) ? a.href : undefined) : undefined;
    if (file === undefined) return false;
    if (files > 0 && now() < until) {
      files -= 1;
      if (typeof file === "string") tell("${ARTIFACT_SAVE}", { name: a.download, file });
      else {
        const reader = new FileReader();
        const { download: name } = a;
        reader.onload = () => tell("${ARTIFACT_SAVE}", { name, file: reader.result });
        reader.readAsDataURL(file);
      }
    }
    return true;
  };
  window.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (a === null || a.getAttribute("href").startsWith("#")) return;
    e.preventDefault();
    if (!save(a) && e.isTrusted) tell("${ARTIFACT_LINK}", a.href);
  }, true);
  const loose = (a) => a instanceof HTMLAnchorElement && !a.isConnected && save(a);
  const { click } = HTMLElement.prototype;
  const { dispatchEvent } = EventTarget.prototype;
  HTMLElement.prototype.click = function () { if (!loose(this)) click.call(this); };
  EventTarget.prototype.dispatchEvent = function (e) { return (e?.type === "click" && loose(this)) || dispatchEvent.call(this, e); };
})();</script>`;

/** The page's own frame tags, made inert: the HTML parser makes a frame only of these, whatever their case. */
const FRAME_TAG = /<(iframe|frameset|frame|object|embed)(?=[\t\n\f\r />])/giu;

/**
 * The page as the WebView loads it: the CSP, DNS prefetching off, a viewport and its first script, ahead of anything
 * the page says (after its doctype, which must stay first or the page renders in quirks mode), and its frame tags made
 * inert. A policy in force can't be lifted by a later one, and prefetching once turned off stays off.
 */
export const artifactPage = (source: string, key: string): string => {
  const html = source.replace(FRAME_TAG, "<fleetd-removed-$1");
  const head = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="viewport" content="width=device-width, initial-scale=1">${first(key)}`;
  const doctype = /^\s*<!doctype[^>]*>/iu.exec(html)?.[0];
  return doctype === undefined ? `<!doctype html>${head}${html}` : `${doctype}${head}${html.slice(doctype.length)}`;
};

/** What the still page's own host may do: run its one script, by its nonce, and draw what the page holds. No connection. */
const stillCsp = (nonce: string): string =>
  ["default-src 'none'", `script-src 'nonce-${nonce}'`, "style-src 'unsafe-inline'", "img-src data:", "font-src data:", "media-src data:", "connect-src 'none'", "frame-src 'none'", "worker-src 'none'", "form-action 'none'", "base-uri 'none'"].join("; ");

/** Tags that reach out without a script: `<link>` (a preconnect, which no CSP covers), `<meta>` (a refresh), `<base>`, frames. */
const REACHING_TAG = /<(?=(?:link|meta|base|iframe|frameset|frame|object|embed|portal|fencedframe)(?:[\t\n\f\r />]|$))/giu;

/** Whether the page has scripts of its own, which a still page leaves out. */
export const hasScripts = (source: string): boolean => /<script[\s/>]/iu.test(source);

/**
 * The page as Android shows it: still, its own scripts off. Android's web view has no proxy to nowhere to send every
 * connection to, as iOS's has, and a script can always add a preconnect; so the page stands in a frame without scripts,
 * and can't navigate, submit, or reach the app. Around it is a host of fleetd's own, whose policy the frame inherits and
 * whose one script takes a person's tap on a link: a #fragment scrolls to its place, a web link, or a file the link
 * itself holds (`download`, data:), goes to the app with the host's `key`. The tags that reach out by themselves are taken out of the source.
 */
export const stillPage = (source: string, key: string): string => {
  const page = `<!doctype html><meta http-equiv="x-dns-prefetch-control" content="off">${source.replace(/^\s*<!doctype[^>]*>/iu, "").replace(REACHING_TAG, "<!")}`;
  const attribute = page.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;");
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${stillCsp(key)}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%;background:#fff}</style><iframe sandbox="allow-same-origin" srcdoc="${attribute}"></iframe><script nonce="${key}">(() => {
  const frame = document.querySelector("iframe");
  const listen = () => {
    const page = frame.contentDocument;
    page.addEventListener("click", (e) => {
      const a = e.target?.closest?.("a[href]");
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute("href");
      if (a.hasAttribute("download") && /^data:/iu.test(href)) return window.ReactNativeWebView.postMessage(JSON.stringify({ ${ARTIFACT_SAVE}: { name: a.download, file: a.href }, key: "${key}" }));
      if (!href.startsWith("#")) return window.ReactNativeWebView.postMessage(JSON.stringify({ ${ARTIFACT_LINK}: a.href, key: "${key}" }));
      const id = decodeURIComponent(href.slice(1));
      (page.getElementById(id) ?? page.getElementsByName(id)[0])?.scrollIntoView({ behavior: "smooth" });
    }, true);
  };
  if (frame.contentDocument?.readyState === "complete" && frame.contentDocument.URL === "about:srcdoc") listen();
  else frame.addEventListener("load", listen, { once: true });
})();</script>`;
};

const parsedOf = (data: string): unknown => {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return undefined;
  }
};

/** The web link a WebView message names when it carries the page's `key`; undefined for any other message. */
export const linkOf = (data: string, key: string): string | undefined => {
  const href = linkIn(parsedOf(data), key);
  return href !== undefined && /^(https?:\/\/|mailto:)/iu.test(href) ? href : undefined;
};

/** The file a WebView message hands over when it carries the page's `key`, ready to share, or why it can't be. */
export const savedIn = (data: string, key: string): { readonly name: string; readonly mime: string; readonly dataB64: string } | { readonly name: string; readonly problem: string } | undefined => {
  const saved = saveOf(parsedOf(data), key);
  if (saved === undefined || typeof saved.file !== "string") return undefined;
  const name = pageFileName(saved.name);
  const read = dataUrl(saved.file);
  if (read === undefined) return { name, problem: PAGE_FILE_UNREADABLE };
  return read.bytes.byteLength > PAGE_FILE_MAX ? { name, problem: PAGE_FILE_TOO_BIG } : { name, mime: read.mime, dataB64: toBase64(read.bytes) };
};

/** The only address the WebView loads: the page itself. A link, form, script or redirect elsewhere is refused. */
export const loadsOnly = (url: string, still = false): boolean =>
  url === "about:blank" || url.startsWith("about:blank#") || (still && url === "about:srcdoc");

/** The WebView's settings: scripts on; no storage, cookies, files, camera, microphone, popups or links out. */
export const FENCE = {
  javaScriptEnabled: true,
  domStorageEnabled: false,
  incognito: true,
  cacheEnabled: false,
  sharedCookiesEnabled: false,
  thirdPartyCookiesEnabled: false,
  allowFileAccess: false,
  allowFileAccessFromFileURLs: false,
  allowUniversalAccessFromFileURLs: false,
  allowsLinkPreview: false,
  allowsBackForwardNavigationGestures: false,
  allowsInlineMediaPlayback: false,
  mediaPlaybackRequiresUserAction: true,
  javaScriptCanOpenWindowsAutomatically: false,
  setSupportMultipleWindows: false,
  geolocationEnabled: false,
  mediaCapturePermissionGrantType: "deny",
  allowsAirPlayForMediaPlayback: false,
  // Every address passes the library's own list, so every navigation reaches loadsOnly: one that fails the list is
  // opened in the browser by react-native-webview itself (Linking.openURL), whatever onShouldStartLoadWithRequest says,
  // which would let a page's script send anything anywhere.
  originWhitelist: ["*"] as string[],
  mixedContentMode: "never",
  textInteractionEnabled: true,
} as const;
