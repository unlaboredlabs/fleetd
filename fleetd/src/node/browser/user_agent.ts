// Normal Chrome User-Agent and User-Agent Client Hints for browser sessions: Playwright's headless shell (and Chrome
// under --headless=new) otherwise advertises `HeadlessChrome/<version>` in its User-Agent header, navigator.userAgent,
// navigator.userAgentData and Sec-CH-UA headers, which sites such as x.com answer with 403.
//
// Two halves work together:
// 1. At launch (`chrome.ts`, `../place/box_chrome.ts`), `--user-agent` sets the browser-process default UA so requests
//    that happen before a target attaches (ServiceWorker script fetches, worker initial navigator.userAgent) never carry
//    `HeadlessChrome`.
// 2. Over CDP (`applyUserAgentOverride`), a broker-owned session on the browser target:
//    - auto-attaches to every page, popup, tab, shared worker and service worker (`waitForDebuggerOnStart: true`) and
//      pipelines `Emulation.setUserAgentOverride` (with full `userAgentMetadata`) + `Runtime.runIfWaitingForDebugger`
//      so both HTTP headers and initial inline scripts see the real Chrome version, platform, architecture, bitness and
//      non-headless brand list (iframes and dedicated workers inherit from their page);
//    - enables `Fetch.enable` for `Document` requests so initial navigations on opener-less tabs
//      (`Target.createTarget({ url })`, `agent-browser tab new`, `agent-browser click --new-tab`, `<a target="_blank">`,
//      `window.open(..., "noopener")`), whose first `NavigationRequest` Chromium builds before `Target.attachedToTarget`
//      fires, also have their `Sec-CH-UA*` / `User-Agent` headers rewritten before leaving Chrome.
//
// Box side (docs/CONTRIBUTING.md "The package"): pure over Cdp, with no fs, process or env imports.
import type { Cdp } from "./cdp.ts";

/** The machine running Chrome, for User-Agent Client Hints (`Sec-CH-UA-Platform`, `-Platform-Version`, `-Arch`, `-Bitness`). */
export type HostPlatform = {
  /** `"Linux"`, `"macOS"`, or `"Windows"`. */
  platform: string;
  /** OS version (`""` on Linux, e.g. `"15.3.0"` on macOS, `"10.0.0"` on Windows). */
  platformVersion: string;
  /** `"x86"` or `"arm"`. */
  architecture: string;
  /** `"64"` or `"32"`. */
  bitness: string;
};

/** One entry of CDP `Emulation.UserAgentBrandVersion`. */
export type UserAgentBrandVersion = { brand: string; version: string };

/** CDP `Emulation.UserAgentMetadata` for `Emulation.setUserAgentOverride`. */
export type UserAgentMetadata = {
  brands: UserAgentBrandVersion[];
  fullVersionList: UserAgentBrandVersion[];
  fullVersion: string;
  platform: string;
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
};

/** The consistent User-Agent string and client-hint metadata applied to a Chrome session. */
export type UserAgentOverride = {
  userAgent: string;
  userAgentMetadata: UserAgentMetadata;
};

/** Active CDP auto-attach applying the override to every target on a Chrome connection. */
export type UserAgentHandle = {
  /** The broker's own session on the browser target, kept across snapshots so a new holder can detach and replace it. */
  session: string;
  /** The header values its documents' requests are given (`rewriteToExpected`): the bridge in a hosted box rewrites them
   * next to its Chrome (./box_rtc.ts `pages`). Nothing secret: what every page of it is told anyway. */
  expected: Record<string, string>;
  /** Stops listening on this connection (the session is ending or reconnecting). */
  stop(): void;
};

/** Chromium's UA-CH GREASE characters and versions (`components/embedder_support/user_agent_utils.cc`). */
const GREASY_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"] as const;
const GREASY_VERSIONS = ["8", "99", "24"] as const;
const BRAND_ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const;

/** Normalizes a macOS product version (e.g. `"15.3"` -> `"15.3.0"`) as Chrome reports `Sec-CH-UA-Platform-Version`. */
function normalizeMacVersion(raw: string): string {
  const m = raw.trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return "";
  return `${m[1]}.${m[2] ?? "0"}.${m[3] ?? "0"}`;
}

/** Maps an OS name (`process.platform` or `uname -s`), CPU architecture (`process.arch` or `uname -m`), and optional
 * OS version (`sw_vers -productVersion` on macOS) to Chromium's User-Agent Client Hints platform fields. */
export function hostPlatformFrom(os: string, arch: string, osVersion = ""): HostPlatform {
  const lowerOs = os.trim().toLowerCase();
  const lowerArch = arch.trim().toLowerCase();
  const architecture = /^(arm|aarch)/.test(lowerArch) ? "arm" : "x86";
  const bitness = /(64|amd64)/.test(lowerArch) ? "64" : "32";
  if (lowerOs === "darwin" || lowerOs === "macos") {
    return { platform: "macOS", platformVersion: normalizeMacVersion(osVersion), architecture, bitness };
  }
  if (lowerOs === "win32" || lowerOs.startsWith("win")) {
    return { platform: "Windows", platformVersion: osVersion.trim() || "10.0.0", architecture, bitness };
  }
  return { platform: "Linux", platformVersion: "", architecture, bitness };
}

/** Extracts a Chrome version (`major.minor.build.patch`) from `--version` output or `Browser.getVersion().product`. */
export function parseChromeVersion(text: string): string | undefined {
  return text.match(/\b(\d+\.\d+\.\d+\.\d+)\b/)?.[1];
}

/** Parses the `OS=…` / `ARCH=…` / `VER=…` / `MAC=…` / `BIN=…` lines emitted by `boxChrome`'s setup shell command. */
export function parseBoxProbe(output: string): { version?: string; host?: HostPlatform; bin?: string } {
  const fields: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key === "OS" || key === "ARCH" || key === "VER" || key === "MAC" || key === "BIN") fields[key] = line.slice(eq + 1).trim();
  }
  const version = fields.VER ? parseChromeVersion(fields.VER) : undefined;
  const host = fields.OS && fields.ARCH ? hostPlatformFrom(fields.OS, fields.ARCH, fields.MAC ?? "") : undefined;
  const bin = fields.BIN || undefined;
  return { ...(version ? { version } : {}), ...(host ? { host } : {}), ...(bin ? { bin } : {}) };
}

/** Whether `extra` Chrome launch flags already pass `--user-agent`. */
export function hasUserAgentFlag(extra: readonly string[]): boolean {
  return extra.some((arg) => arg === "--user-agent" || arg.startsWith("--user-agent="));
}

/** Builds a normal desktop Chrome User-Agent string and matching User-Agent Client Hints metadata for `fullVersion` on
 * `host`, matching real desktop Chrome (reduced UA `Chrome/<major>.0.0.0`, full version in `fullVersionList`, and
 * Chromium's deterministic GREASE brand and brand order for that major version). */
export function buildUserAgent(fullVersion: string, host: HostPlatform): UserAgentOverride {
  const major = fullVersion.split(".")[0]!;
  const seed = Number.parseInt(major, 10) || 0;
  const uaPlatform =
    host.platform === "macOS"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : host.platform === "Windows"
        ? "Windows NT 10.0; Win64; x64"
        : "X11; Linux x86_64";
  const greaseBrand = `Not${GREASY_CHARS[seed % GREASY_CHARS.length]}A${GREASY_CHARS[(seed + 1) % GREASY_CHARS.length]}Brand`;
  const greaseVersion = GREASY_VERSIONS[seed % GREASY_VERSIONS.length]!;
  const order = BRAND_ORDERS[seed % BRAND_ORDERS.length]!;
  const baseBrands: [UserAgentBrandVersion, UserAgentBrandVersion, UserAgentBrandVersion] = [
    { brand: greaseBrand, version: greaseVersion },
    { brand: "Chromium", version: major },
    { brand: "Google Chrome", version: major },
  ];
  const baseFull: [UserAgentBrandVersion, UserAgentBrandVersion, UserAgentBrandVersion] = [
    { brand: greaseBrand, version: `${greaseVersion}.0.0.0` },
    { brand: "Chromium", version: fullVersion },
    { brand: "Google Chrome", version: fullVersion },
  ];
  return {
    userAgent: `Mozilla/5.0 (${uaPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    userAgentMetadata: {
      brands: order.map((i) => baseBrands[i]!),
      fullVersionList: order.map((i) => baseFull[i]!),
      fullVersion,
      platform: host.platform,
      platformVersion: host.platformVersion,
      architecture: host.architecture,
      model: "",
      mobile: false,
      bitness: host.bitness,
      wow64: false,
    },
  };
}

/** Infers a fallback `HostPlatform` from Chrome's `Browser.getVersion().userAgent` when the launcher didn't provide one. */
function inferPlatform(userAgent: string): HostPlatform {
  if (/Macintosh|Mac OS X/i.test(userAgent)) return { platform: "macOS", platformVersion: "", architecture: "x86", bitness: "64" };
  if (/Windows/i.test(userAgent)) return { platform: "Windows", platformVersion: "10.0.0", architecture: "x86", bitness: "64" };
  const arm = /(?:aarch64|arm64|\barm\b)/i.test(userAgent);
  return { platform: "Linux", platformVersion: "", architecture: arm ? "arm" : "x86", bitness: "64" };
}

/** Computes the session's normal Chrome UA and client hints from `Browser.getVersion()` and an optional `host`. Returns
 * `undefined` for non-Chrome stand-ins (tests' fake browsers). */
export function userAgentFromVersion(version: Record<string, unknown>, host?: HostPlatform): UserAgentOverride | undefined {
  const product = typeof version.product === "string" ? version.product : "";
  const rawUa = typeof version.userAgent === "string" ? version.userAgent : "";
  const fullVersion =
    product.match(/(?:Headless)?Chrome\/(\d+(?:\.\d+)*)/)?.[1] ??
    rawUa.match(/(?:Headless)?Chrome\/(\d+(?:\.\d+)*)/)?.[1];
  if (!fullVersion) return undefined;
  return buildUserAgent(fullVersion, host ?? inferPlatform(rawUa));
}

/** Formats a `brands` or `fullVersionList` array as a Structured Fields list (`"Brand";v="156", …`). */
function formatBrandList(list: readonly UserAgentBrandVersion[]): string {
  return list.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
}

/** Expected `User-Agent` and `Sec-CH-UA*` header values for `override`, keyed by lower-case header name. */
function expectedHintHeaders(override: UserAgentOverride): Record<string, string> {
  const m = override.userAgentMetadata;
  return {
    "user-agent": override.userAgent,
    "sec-ch-ua": formatBrandList(m.brands),
    "sec-ch-ua-full-version-list": formatBrandList(m.fullVersionList),
    "sec-ch-ua-full-version": `"${m.fullVersion}"`,
    "sec-ch-ua-platform": `"${m.platform}"`,
    "sec-ch-ua-platform-version": `"${m.platformVersion}"`,
    "sec-ch-ua-arch": `"${m.architecture}"`,
    "sec-ch-ua-bitness": `"${m.bitness}"`,
    "sec-ch-ua-mobile": m.mobile ? "?1" : "?0",
    "sec-ch-ua-model": `"${m.model}"`,
    "sec-ch-ua-wow64": m.wow64 ? "?1" : "?0",
  };
}

/**
 * Rewrites any present `User-Agent` or `Sec-CH-UA*` headers that disagree with `override` (for example the initial
 * document navigation of an opener-less tab created by `Target.createTarget({ url })` or `<a target="_blank">`, which
 * Chromium builds before `Target.attachedToTarget` fires). Returns `undefined` when every present header already
 * matches, so `Fetch.continueRequest` passes the request through untouched; never injects headers the browser did not
 * send.
 */
export function rewriteHintHeaders(
  headers: Record<string, string>,
  override: UserAgentOverride,
  expected = expectedHintHeaders(override),
): { name: string; value: string }[] | undefined {
  return rewriteToExpected(headers, expected);
}

/** As `rewriteHintHeaders`, from the `expected` values themselves (`UserAgentHandle.expected`). */
export function rewriteToExpected(headers: Record<string, string>, expected: Record<string, string>): { name: string; value: string }[] | undefined {
  let dirty = false;
  for (const [name, value] of Object.entries(headers)) {
    const want = expected[name.toLowerCase()];
    if (want !== undefined && value !== want) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return undefined;
  return Object.entries(headers).map(([name, value]) => ({
    name,
    value: expected[name.toLowerCase()] ?? value,
  }));
}

const rejectPasskeys = `(() => {
  if (!globalThis.CredentialsContainer) return;
  const credentials = CredentialsContainer.prototype;
  for (const method of ["get", "create"]) {
    const original = credentials[method];
    credentials[method] = function (options) {
      if (options?.publicKey) return Promise.reject(new DOMException("Passkeys are unavailable in this browser session", "NotAllowedError"));
      return original.apply(this, arguments);
    };
  }
})()`;

/**
 * Applies normal Chrome UA and User-Agent Client Hints to every existing and future target on `cdp` (pages, popups,
 * iframes and workers) over a broker-owned session on the browser target, hidden from the driver.
 *
 * On reconnect or adopt, `previousSession` (from the earlier holder) is detached first so Chrome releases any target
 * or request that paused while nobody answered and the new session re-applies overrides to every open target.
 */
export async function applyUserAgentOverride(
  cdp: Cdp,
  host?: HostPlatform,
  previousSession?: string,
): Promise<UserAgentHandle | undefined> {
  if (previousSession) {
    await cdp.call(undefined, "Target.detachFromTarget", { sessionId: previousSession }).catch(() => {});
    cdp.releaseSession(previousSession);
  }
  const version = await cdp.call(undefined, "Browser.getVersion").catch(() => undefined);
  const override = version ? userAgentFromVersion(version, host) : undefined;
  if (!override) return undefined;

  const info = (await cdp.call(undefined, "Target.getTargetInfo").catch(() => undefined)) as
    | { targetInfo?: { targetId?: string; type?: string } }
    | undefined;
  const browserTarget = info?.targetInfo?.type === "browser" ? info.targetInfo.targetId : undefined;
  if (!browserTarget) return undefined;

  const browserSession = await cdp.attach(browserTarget);
  const owned = new Set<string>([browserSession]);
  const expected = expectedHintHeaders(override);
  const pending = new Set<Promise<void>>();
  const track = (p: Promise<void>) => {
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };

  const stop = cdp.events((e) => {
    if (!e.sessionId || !owned.has(e.sessionId)) return;
    if (e.method === "Fetch.requestPaused") {
      const requestId = typeof e.params.requestId === "string" ? e.params.requestId : undefined;
      if (!requestId) return;
      const rawHeaders = (e.params.request as { headers?: Record<string, string> } | undefined)?.headers ?? {};
      const rewritten = rewriteHintHeaders(rawHeaders, override, expected);
      cdp.post(e.sessionId, "Fetch.continueRequest", rewritten ? { requestId, headers: rewritten } : { requestId });
    } else if (e.method === "Target.attachedToTarget") {
      const sid = typeof e.params.sessionId === "string" ? e.params.sessionId : undefined;
      if (!sid) return;
      owned.add(sid);
      cdp.ownSession(sid);
      const targetType = (e.params.targetInfo as { type?: string } | undefined)?.type;
      const waiting = e.params.waitingForDebugger === true;
      // Pipeline setUserAgentOverride, child auto-attach (for cross-origin OOPIF iframes and their workers), and
      // runIfWaitingForDebugger without awaiting the first: CDP processes commands on a session in order, while a
      // brand-new Target.createTarget(url) won't answer Emulation until resumed.
      const set = cdp
        .call(sid, "Emulation.setUserAgentOverride", {
          userAgent: override.userAgent,
          userAgentMetadata: override.userAgentMetadata,
        })
        .catch(() => {});
      const documentSetup =
        targetType === "page" || targetType === "iframe"
          ? Promise.all([
              cdp.call(sid, "Page.enable"),
              cdp.call(sid, "Page.addScriptToEvaluateOnNewDocument", { source: rejectPasskeys, runImmediately: true }),
              cdp.call(sid, "Target.setAutoAttach", {
                autoAttach: true,
                waitForDebuggerOnStart: true,
                flatten: true,
                filter: [
                  { type: "iframe", exclude: false },
                  { type: "worker", exclude: false },
                  { exclude: true },
                ],
              }),
            ]).catch(() => {})
          : Promise.resolve();
      const resume = waiting ? cdp.call(sid, "Runtime.runIfWaitingForDebugger").catch(() => {}) : Promise.resolve();
      track(Promise.all([set, documentSetup, resume]).then(() => {}));
    } else if (e.method === "Target.detachedFromTarget") {
      const sid = typeof e.params.sessionId === "string" ? e.params.sessionId : undefined;
      if (sid) {
        owned.delete(sid);
        cdp.releaseSession(sid);
      }
    }
  });

  try {
    await cdp.call(browserSession, "Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document" }],
    });
    await cdp.call(browserSession, "Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [
        { type: "page", exclude: false },
        { type: "iframe", exclude: false },
        { type: "worker", exclude: false },
        { type: "shared_worker", exclude: false },
        { type: "service_worker", exclude: false },
        { exclude: true },
      ],
    });
    // Wait until every target already open when setAutoAttach ran has received its override.
    if (pending.size > 0) await Promise.all([...pending]);
  } catch {
    stop();
    await cdp.call(undefined, "Target.detachFromTarget", { sessionId: browserSession }).catch(() => {});
    cdp.releaseSession(browserSession);
    return undefined;
  }

  return { session: browserSession, expected, stop };
}
