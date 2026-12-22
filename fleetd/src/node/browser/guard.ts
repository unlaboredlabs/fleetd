// What the agent's CDP proxy lets through (credentials.rs
// `sealed_refusal`), as an allowlist: a command goes to the browser only when it is one agent-browser itself sends.
// The Rust proxy refuses named methods; three review rounds of #800 each found another method around such a list, so
// here everything not on agent-browser's own list is refused, and a session that filled a login keeps a narrower one.
//
// New driver commands need separate review before admission. 0.45.1 adds only element geometry for clicks here.

import { refusal as scriptRefusal, sealedDriverFunction } from "./shapes.ts";

/** The CDP commands the driver may send. */
export const AGENT_BROWSER_METHODS: ReadonlySet<string> = new Set([
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Browser.close",
  "Browser.getVersion",
  "Browser.getWindowForTarget",
  "Browser.grantPermissions",
  "Browser.setContentsSize",
  "Browser.setDownloadBehavior",
  "DOM.describeNode",
  "DOM.enable",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getDocument",
  "DOM.getFrameOwner",
  "DOM.getNodeForLocation",
  "DOM.querySelectorAll",
  "DOM.resolveNode",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.setFileInputFiles",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setEmulatedMedia",
  "Emulation.setGeolocationOverride",
  "Emulation.setLocaleOverride",
  "Emulation.setTimezoneOverride",
  "Emulation.setUserAgentOverride",
  "Fetch.continueRequest",
  "Fetch.continueWithAuth",
  "Fetch.disable",
  "Fetch.enable",
  "Fetch.failRequest",
  "Fetch.fulfillRequest",
  "IO.close",
  "IO.read",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.dispatchTouchEvent",
  "Input.insertText",
  "Network.clearBrowserCookies",
  "Network.emulateNetworkConditions",
  "Network.enable",
  "Network.getAllCookies",
  "Network.getCookies",
  "Network.getResponseBody",
  "Network.setCookies",
  "Network.setExtraHTTPHeaders",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.bringToFront",
  "Page.captureScreenshot",
  "Page.createIsolatedWorld",
  "Page.enable",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.handleJavaScriptDialog",
  "Page.navigate",
  "Page.printToPDF",
  "Page.reload",
  "Page.removeScriptToEvaluateOnNewDocument",
  "Page.screencastFrameAck",
  "Page.setDocumentContent",
  "Page.startScreencast",
  "Page.stopScreencast",
  "Runtime.addBinding",
  "Runtime.callFunctionOn",
  "Runtime.enable",
  "Runtime.evaluate",
  "Runtime.releaseObject",
  "Runtime.runIfWaitingForDebugger",
  "Security.setIgnoreCertificateErrors",
  "Target.activateTarget",
  "Target.attachToTarget",
  "Target.closeTarget",
  "Target.createBrowserContext",
  "Target.createTarget",
  "Target.detachFromTarget",
  "Target.getTargetInfo",
  "Target.getTargets",
  "Target.setAutoAttach",
  "Target.setDiscoverTargets",
  "Tracing.end",
  "Tracing.start",
]);

/**
 * Of those, the ones that read the browser's cookies back, values and httpOnly ones included: refused in every session.
 * Every session starts with its bot's saved sign-ins (browser/signins.ts), and they never go to an agent's transcript.
 * A page still reads its own cookies as a page does; agent-browser's other commands don't need these.
 */
export const COOKIE_READS: ReadonlySet<string> = new Set(["Network.getAllCookies", "Network.getCookies"]);

/** What a cookie's value says to the driver in place of it. */
export const COOKIE_HIDDEN = "***cookie***";

const COOKIE_HEADER = /^(set-)?cookie2?$/i;
const COOKIE_LINE = /^((?:set-)?cookie2?)[ \t]*:.*$/gim;
const COOKIE_LISTS = new Set(["associatedCookies", "blockedCookies", "exemptedCookies", "cookies"]);

/**
 * A message from the browser with the cookies it carries hidden, for every session: the bot's saved sign-ins are in its
 * browser, and the network events a driver may enable (Network.*, Fetch.*, Audits.*) name them in headers (Cookie,
 * Set-Cookie, raw header text) and cookie lists (associatedCookies, blockedCookies, cookieLine). Their names, domains
 * and flags stay. The same message when it carries none; a copy otherwise.
 */
export function scrubCookies(message: Record<string, unknown>): Record<string, unknown> {
  const method = typeof message.method === "string" ? message.method : "";
  if (!/^(Network|Fetch|Audits)\./.test(method) || message.params === undefined) return message;
  let changed = false;
  const hide = () => {
    changed = true;
    return COOKIE_HIDDEN;
  };
  const cookie = (c: unknown): unknown => {
    if (!c || typeof c !== "object" || Array.isArray(c)) return c;
    const o = { ...(c as Record<string, unknown>) };
    if ("value" in o) o.value = hide();
    if (o.cookie !== undefined) o.cookie = cookie(o.cookie);
    if (typeof o.cookieLine === "string") o.cookieLine = hide();
    return o;
  };
  const walk = (v: unknown, key: string): unknown => {
    if (typeof v === "string") {
      if (!/headers?text$/i.test(key)) return v;
      const out = v.replace(COOKIE_LINE, (_line, name: string) => `${name}: ${hide()}`);
      return out;
    }
    if (Array.isArray(v)) {
      if (COOKIE_LISTS.has(key)) return v.map(cookie);
      // Fetch's headers: [{ name, value }].
      if (/headers$/i.test(key)) {
        return v.map((h) => (h && typeof h === "object" && COOKIE_HEADER.test(String((h as { name?: unknown }).name)) ? { ...(h as object), value: hide() } : walk(h, "")));
      }
      return v.map((x) => walk(x, ""));
    }
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (/headers$/i.test(key) && COOKIE_HEADER.test(k) && typeof x === "string") out[k] = hide();
      else if (k === "cookieLine" && typeof x === "string") out[k] = hide();
      else out[k] = walk(x, k);
    }
    return out;
  };
  const params = walk(message.params, "params");
  return changed ? { ...message, params } : message;
}

/**
 * Of those, what a session that filled a login from 1Password keeps: nothing that reads a page's contents back in
 * another form (a PDF, a response body, a trace), changes what a page runs or where it sends, rewrites traffic, or
 * grants a page more. Its scripts and selectors are checked too (`sealedRefusal`).
 */
export const SEALED_METHODS: ReadonlySet<string> = new Set(
  [...AGENT_BROWSER_METHODS].filter(
    (m) =>
      !m.startsWith("Fetch.") &&
      !m.startsWith("Tracing.") &&
      !m.startsWith("IO.") &&
      ![
        "Page.printToPDF",
        "Page.addScriptToEvaluateOnNewDocument",
        "Page.setDocumentContent",
        "Page.createIsolatedWorld",
        "Runtime.addBinding",
        "Network.getResponseBody",
        "Network.setExtraHTTPHeaders",
        "Browser.grantPermissions",
      ].includes(m),
  ),
);

/** A CDP error answer for command `id`. */
export const refused = (id: unknown, message: string) => ({ id, error: { code: -32000, message } });

/** What the proxy knows of its session when it checks a command. */
export type GuardSession = {
  /** The broker's own sessions and targets on the browser, which the driver never sees. */
  isOwn(session: string): boolean;
  isOwnTarget(target: string): boolean;
  /** It filled a login from 1Password: the narrower list. */
  sealed(): boolean;
  /** It goes out through its workspace's own address (egress.ts): no browser context may name a proxy of its own. */
  readonly routed?: boolean;
};

type Command = { id?: unknown; method?: unknown; params?: Record<string, unknown>; sessionId?: unknown };

/** Only the destination goes to the holder from a box, never the command or its contents. */
export type DriverPage = { targetId: string } | { sessionId: string };

/** agent-browser selects with bringToFront. Ignore setup, tab and title reads, and the post-click
 * scroll check in an isolated context, which may still be on the opener after a popup appears. */
export function driverPage({ method, params, sessionId }: Command): DriverPage | undefined {
  if (method === "Target.activateTarget" && typeof params?.targetId === "string") return { targetId: params.targetId };
  if (typeof sessionId !== "string") return;
  // A press can open a popup before the matching release arrives on its opener.
  if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") return;
  if (method === "Input.dispatchKeyEvent" && params?.type === "keyUp") return;
  if (method === "Input.dispatchTouchEvent" && params?.type === "touchEnd") return;
  switch (method) {
    case "Page.bringToFront":
    case "Page.navigate":
    case "Page.reload":
    case "Page.setDocumentContent":
    case "Page.handleJavaScriptDialog":
    case "Page.captureScreenshot":
    case "Page.printToPDF":
    case "Accessibility.getFullAXTree":
    case "DOM.setFileInputFiles":
    case "DOM.scrollIntoViewIfNeeded":
    case "Input.insertText":
    case "Input.dispatchKeyEvent":
    case "Input.dispatchMouseEvent":
    case "Input.dispatchTouchEvent":
      return { sessionId };
    case "Runtime.callFunctionOn":
      // Element actions such as focus and scroll have an object, unlike the context-wide check.
      if (typeof params?.objectId === "string") return { sessionId };
  }
}

/** Why the proxy refuses `command` itself; undefined lets it through to the browser. */
export function refusal(session: GuardSession, command: Command): string | undefined {
  const method = typeof command.method === "string" ? command.method : "";
  const params = command.params ?? {};
  // The broker's sessions, whether the command goes to one or names one, are as if they didn't exist.
  for (const s of [command.sessionId, params.sessionId]) {
    if (typeof s === "string" && session.isOwn(s)) return "No session with given id";
  }
  // A command wrapped in another would pass every check here unread. agent-browser flattens.
  if (method === "Target.attachToTarget" && params.flatten !== true) {
    return `${method} is refused here: attach with flatten: true and send each command with its sessionId.`;
  }
  // By target, a detach could take the broker's session on it rather than the driver's.
  if (method === "Target.detachFromTarget" && typeof params.targetId === "string" && session.isOwnTarget(params.targetId)) {
    return "Target.detachFromTarget by targetId is refused here: detach your own session by its sessionId.";
  }
  // A context on a proxy of the driver's, or none, would go out from the computer's own address, and could be handed the
  // workspace's proxy credentials.
  if (session.routed && method === "Target.createBrowserContext" && (params.proxyServer !== undefined || params.proxyBypassList !== undefined)) {
    return `${method} with a proxy is refused here: this browser goes out through the workspace's own address. Create the context without proxyServer or proxyBypassList.`;
  }
  if (!AGENT_BROWSER_METHODS.has(method)) {
    return `${method || "A command with no method"} is refused here: this browser session takes the commands agent-browser sends. Drive it with agent-browser.`;
  }
  if (COOKIE_READS.has(method)) {
    return `${method} is refused here: this browser session has its bot's saved sign-ins, and their cookies are never read back. Sign in or out on the site itself.`;
  }
  return session.sealed() ? sealedRefusal(method, params) : undefined;
}

const REVEALING_SELECTORS = [
  ":invalid",
  ":valid",
  ":user-invalid",
  ":user-valid",
  ":placeholder-shown",
  ":autofill",
  ":-webkit-autofill",
  ":in-range",
  ":out-of-range",
  "[value",
  "|value",
];

/** A selector with comments, escapes and whitespace taken out, lower case (shapes.rs `css_plain`). */
export function cssPlain(selector: string): string {
  const chars = [...selector];
  let out = "";
  for (let i = 0; i < chars.length; ) {
    const c = chars[i]!;
    if (c === "/" && chars[i + 1] === "*") {
      const rest = chars.slice(i + 2).join("");
      const end = rest.indexOf("*/");
      if (end < 0) break;
      i += 2 + [...rest.slice(0, end)].length + 2;
    } else if (c === "\\") {
      let hex = "";
      while (hex.length < 6 && /[0-9a-fA-F]/.test(chars[i + 1 + hex.length] ?? "")) hex += chars[i + 1 + hex.length];
      if (hex === "") {
        out += chars[i + 1] ?? "";
        i += 2;
      } else {
        i += 1 + hex.length;
        if (/\s/.test(chars[i] ?? "")) i += 1;
        const code = Number.parseInt(hex, 16);
        out += code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
      }
    } else if (/\s/.test(c)) i += 1;
    else {
      out += c;
      i += 1;
    }
  }
  return out.toLowerCase();
}

/** The part of `selector` that could test a field's state, one guess at a time (shapes.rs `revealing_selector`). */
export const revealingSelector = (selector: string) => {
  const plain = cssPlain(selector);
  return REVEALING_SELECTORS.find((part) => plain.includes(part));
};

/** Why a session that filled a credential refuses `method` with `params`, if it does. */
export function sealedRefusal(method: string, params: Record<string, unknown>): string | undefined {
  const sealed = `${method} is off in this browser session: it filled a protected field, and nothing may read that value back or send it elsewhere. Use snapshots, clicks and typing; start a new session for anything else.`;
  if (
    method === "Page.createIsolatedWorld" &&
    params.worldName === "agent-browser-click" &&
    params.grantUniveralAccess === false &&
    typeof params.frameId === "string" &&
    Object.keys(params).length === 3
  ) return undefined;
  if (!SEALED_METHODS.has(method)) return sealed;
  // A reload may carry a script to run.
  if (method === "Page.reload" && params.scriptToEvaluateOnLoad !== undefined && params.scriptToEvaluateOnLoad !== null) {
    return sealed;
  }
  if (method === "DOM.querySelectorAll") {
    const part = revealingSelector(typeof params.selector === "string" ? params.selector : "");
    return part
      ? `${method} with ${part} is off in this browser session: it filled a protected field, and a field's state (${part}) could tell that value one guess at a time. Select by id, name, role or text.`
      : undefined;
  }
  if (method === "Page.navigate" || method === "Target.createTarget") {
    const url = typeof params.url === "string" ? params.url : "";
    return url.trimStart().toLowerCase().startsWith("javascript:") ? sealed : undefined;
  }
  if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
    const [script, kind] =
      method === "Runtime.evaluate" ? [params.expression, "script" as const] : [params.functionDeclaration, "function" as const];
    if (kind === "function" && typeof script === "string") {
      const safe = sealedDriverFunction(script);
      if (safe !== undefined) {
        params.functionDeclaration = safe;
        return undefined;
      }
    }
    const why = scriptRefusal(typeof script === "string" ? script : "", kind);
    return why
      ? `This script is refused: this browser session filled a protected field, so it runs only agent-browser's own scripts, and ${why}. Use agent-browser's snapshot, get, click, fill and scroll; start a new session for anything else.`
      : undefined;
  }
  return undefined;
}
