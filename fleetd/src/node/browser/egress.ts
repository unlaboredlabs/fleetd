// A browser session that goes out through its workspace's own address: on fleetd cloud's computers, when a workspace
// admin turned it on in Settings, the browser in an agent's box goes out through one of the workspace's own machines
// (the person's home address) or a proxy the admin pasted, rather than the computer's own address. The cloud says which
// for each session (BrokerHost `egress`); a node never does, so the person's own machines browse as they always did.
//
// Only the browser goes through it. Its Chrome is launched on a proxy at the box's loopback port `EGRESS_PORT`, which
// the cloud relays to the broker's gate (gate.ts, BrowserBroker `serveEgress`), with no DNS of its own (every lookup
// but loopback's fails, so a name never leaks to the computer's resolver: the route resolves it), no QUIC, and WebRTC
// kept to proxied traffic, so a page sees neither the computer's address nor its local one. Git, package installs, the
// model's API and the screen's stream never see it.
//
// The gate takes only the session's browser: Chrome must answer its challenge with a token made for the session, which
// anything else in the box (git, curl, a package manager) doesn't have. Chrome's --proxy-server takes no credentials,
// and the box is the agent's (it may be root there), so the token never goes in: not on Chrome's command line, its
// profile, the box's disk or environment. The broker answers the challenge itself, from outside the box, over a CDP
// session of its own on the browser target, hidden from the driver like its other sessions (cdp.ts): Fetch's auth
// handling, on every request (`PATTERNS`). Chrome only hands a challenge to Fetch for a request it paused, and keeps the
// credentials it was given per browser context. WebSocket reconnects from an existing tab can't answer a new challenge,
// so every holder derives the same token from the workspace's proxy key, browser session id and a fresh session nonce.
// Only the gate's own challenge is answered: one from a site gets Chrome's own handling. A page that can't go out says
// why: Chrome shows nothing of a refused CONNECT, and its headless shell draws its own error page blank, so when the
// gate just refused a page's host, the broker fills the failed load with a plain page of its own and the gate's reason
// (`refused`). Any other failure (a loopback page with nothing listening, a site that reset) is Chrome's, as it was. The proxy's credentials, when
// the admin pasted one, stay with the cloud, which opens each connection itself (`EgressRoute` `via`); the token is
// never logged, recorded or snapshotted.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Duplex } from "node:stream";
import type { Cdp, Event } from "./cdp.ts";
import type { Proxy } from "./cdp_proxy.ts";

/** The box's loopback port its Chrome's proxy is at: the cloud relays it to the broker's gate for the box's session. */
export const EGRESS_PORT = 9334;

/**
 * Where a session's browser goes out now, as the workspace says (BrokerHost `egress`):
 * - `direct`: from the computer's own address (the workspace has it off);
 * - `down`: through an address that can't be reached now (its machine is offline): nothing goes out, and `message`
 *   says why in plain words;
 * - `via`: through `open`, which gives a byte stream already connected to `host:port` by the workspace's way out.
 */
export type EgressRoute =
  | { kind: "direct" }
  | { kind: "down"; message: string }
  | { kind: "via"; open: (host: string, port: number) => Promise<Duplex> };

/** What a snapshot keeps of a routed session (broker.ts `BrowserSnapshot`), never its token. */
export type EgressKept = { session: string; nonce?: string; check?: string };

/** The user name Chrome answers the gate with; the token is the password. */
export const GATE_USER = "fleetd";

/** The gate's origin as Chrome names it in a challenge, at the box's `port`. */
export const gateOrigin = (port = EGRESS_PORT) => `http://127.0.0.1:${port}`;

/** The requests the broker's session pauses, to be there for the gate's challenge: all of them, each continued at once.
 * Navigations alone aren't enough: a page on the box's loopback goes direct, so its fetches from the internet would be
 * its context's first through the gate, with a challenge nobody answers. */
export const PATTERNS = [{ urlPattern: "*" }];

const tokenCheck = (token: string) => createHash("sha256").update(token).digest();

/** Chrome's flags for a session through the gate at the box's `port`: the proxy, no DNS of its own, no QUIC, WebRTC
 * proxied only. Loopback stays direct: a page the agent serves in its box. */
export function flags(port = EGRESS_PORT): string[] {
  return [
    `--proxy-server=${gateOrigin(port)}`,
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost",
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
}

type Challenge = { source?: string; origin?: string };

/**
 * The broker's answer to the gate's challenges in one session's Chrome: its own CDP session on the browser target,
 * with Fetch's auth handling on. A redial or a new holder keeps the same token for that Chrome.
 */
export class EgressAuth {
  private stop: (() => void) | undefined;
  /** Requests answered once already: a second challenge for one means the gate refused the token. */
  private readonly tried = new Set<string>();
  /** Why the gate lately didn't take a request out, by host, for the page that asked (`refused`). */
  private readonly refusals = new Map<string, { message: string; at: number }>();

  private constructor(
    private cdp: Cdp,
    /** What the gate takes from this session's Chrome. */
    readonly token: string,
    private readonly nonce: string,
    /** The broker's session on the browser target. */
    public session: string,
    /** The gate's port in the box. */
    private readonly port: number,
  ) {}

  /** Starts answering on a new Chrome or takes over the browser in `kept`. */
  static async start(cdp: Cdp, proxy: Proxy, browserId: string, port = EGRESS_PORT, kept?: EgressKept): Promise<EgressAuth> {
    const nonce = kept?.nonce ?? randomBytes(32).toString("hex");
    const token = proxy.egressToken(browserId, nonce);
    if (kept) {
      if (!kept.nonce || !kept.check) throw new Error("the routed browser needs a restart after an update; reopen it with session_start");
      const check = Buffer.from(kept.check, "hex");
      if (check.length !== 32 || !timingSafeEqual(check, tokenCheck(token))) {
        throw new Error("the workspace's browser key changed; reopen the browser with session_start");
      }
      await cdp.call(undefined, "Target.detachFromTarget", { sessionId: kept.session }).catch(() => {});
    }
    return EgressAuth.attach(cdp, token, nonce, port);
  }

  private static async attach(cdp: Cdp, token: string, nonce: string, port: number): Promise<EgressAuth> {
    const session = await attachBrowser(cdp);
    const auth = new EgressAuth(cdp, token, nonce, session, port);
    auth.listen();
    try {
      await cdp.call(session, "Fetch.enable", { handleAuthRequests: true, patterns: PATTERNS });
    } catch (e) {
      auth.end();
      throw e;
    }
    return auth;
  }

  /** What a snapshot keeps of it. */
  kept(): EgressKept {
    return { session: this.session, nonce: this.nonce, check: tokenCheck(this.token).toString("hex") };
  }

  /**
   * Goes on over `cdp`, a new connection to the same Chrome (a redial): the session before is detached, which lets go of
   * what it paused while nobody was there to answer, and a new one takes over.
   */
  async moveTo(cdp: Cdp): Promise<void> {
    this.end();
    await cdp.call(undefined, "Target.detachFromTarget", { sessionId: this.session }).catch(() => {});
    const next = await EgressAuth.attach(cdp, this.token, this.nonce, this.port);
    this.cdp = cdp;
    this.session = next.session;
    next.end();
    this.listen();
  }

  private listen(): void {
    this.stop = this.cdp.events((e) => this.event(e));
  }

  /** The gate didn't take a request for `host` out, for `message` (gate.ts `refused`): a page that asked for it says so. */
  refused(host: string, message: string): void {
    this.refusals.delete(host);
    this.refusals.set(host, { message, at: Date.now() });
    if (this.refusals.size > REFUSALS_KEPT) this.refusals.delete(this.refusals.keys().next().value!);
  }

  private event(e: Event): void {
    if (e.sessionId !== this.session) return;
    const requestId = e.params.requestId;
    if (typeof requestId !== "string") return;
    if (e.method === "Fetch.requestPaused") {
      const paused = e.params as Paused;
      if (typeof paused.responseErrorReason === "string") return this.failed(requestId, paused.responseErrorReason, paused.request?.url);
      // A page's own load is seen again once it is answered, or fails: a failure gets a page that says why (`failed`).
      const page = paused.responseStatusCode === undefined && paused.resourceType === "Document";
      this.cdp.post(this.session, "Fetch.continueRequest", { requestId, ...(page ? { interceptResponse: true } : {}) });
    } else if (e.method === "Fetch.authRequired") {
      this.cdp.post(this.session, "Fetch.continueWithAuth", { requestId, authChallengeResponse: this.answer(requestId, e.params.authChallenge as Challenge) });
    }
  }

  /**
   * A page's load that failed with `reason` (Chrome's). When the gate just refused its host, a plain page with the
   * gate's reason, in place of the error page the headless shell draws blank. Any other failure fails as it would: the
   * page never went through the gate (its box's loopback), the page or its driver stopped it, or the site failed it.
   */
  private failed(requestId: string, reason: string, url: string | undefined): void {
    const host = hostOf(url);
    const said = host === undefined ? undefined : this.refusals.get(host);
    if (host !== undefined) this.refusals.delete(host);
    if (host === undefined || !said || Date.now() - said.at > REFUSAL_FRESH_MS || KEPT_FAILURES.has(reason)) {
      return void this.cdp.post(this.session, "Fetch.failRequest", { requestId, errorReason: reason });
    }
    this.cdp.post(this.session, "Fetch.fulfillRequest", {
      requestId,
      responseCode: 502,
      responseHeaders: [
        { name: "Content-Type", value: "text/html; charset=utf-8" },
        { name: "Cache-Control", value: "no-store" },
      ],
      body: Buffer.from(failurePage(host, said.message)).toString("base64"),
    });
  }

  /** The token for the gate's own challenge, once per request; anything else as Chrome would answer it. */
  private answer(requestId: string, challenge: Challenge | undefined): Record<string, unknown> {
    if (challenge?.source !== "Proxy" || !sameOrigin(challenge.origin, gateOrigin(this.port))) return { response: "Default" };
    if (this.tried.has(requestId)) {
      this.tried.delete(requestId);
      return { response: "CancelAuth" };
    }
    this.tried.add(requestId);
    if (this.tried.size > 1000) this.tried.clear();
    return { response: "ProvideCredentials", username: GATE_USER, password: this.token };
  }

  /** Stops answering on this connection (its Chrome is closing, or the connection went). */
  end(): void {
    this.stop?.();
    this.stop = undefined;
  }
}

/** What `Fetch.requestPaused` says that the broker reads. */
type Paused = { request?: { url?: string }; resourceType?: string; responseStatusCode?: number; responseErrorReason?: string };

/** Failures a page or its driver made itself (a navigation stopped, a request blocked): they fail as they would. */
const KEPT_FAILURES = new Set(["Aborted", "BlockedByClient", "BlockedByResponse"]);
/** How long the gate's reason for a host answers for a page's failure there: the gate tells it just before it
 * answers Chrome, so a few seconds is plenty, and an older one may be another failure's. */
const REFUSAL_FRESH_MS = 10_000;
/** The hosts whose reasons are kept. */
const REFUSALS_KEPT = 100;

/** `url`'s host as the gate names it (an IPv6 address without its brackets). */
function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).hostname.replace(/^\[(.*)\]$/, "$1") || undefined : undefined;
  } catch {
    return undefined;
  }
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page a failed load shows: `host` couldn't be reached through the workspace's own address, and `why`. */
export function failurePage(host: string, why: string): string {
  const title = `${host} couldn't be reached through the workspace's own address for browsers.`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(host)} can't be reached</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:40em;margin:15vh auto;padding:0 1.5em;color:#222}h1{font-size:1.25em}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(why)}</p></body></html>`;
}

function sameOrigin(said: string | undefined, ours: string): boolean {
  if (!said) return false;
  try {
    return new URL(said).origin === ours;
  } catch {
    return false;
  }
}

/** A session of the broker's own on the browser target, hidden from the driver. */
async function attachBrowser(cdp: Cdp): Promise<string> {
  const info = (await cdp.call(undefined, "Target.getTargetInfo")) as { targetInfo?: { targetId?: string; type?: string } };
  const target = info.targetInfo?.targetId;
  if (!target || info.targetInfo?.type !== "browser") throw new Error("the browser named no target of its own");
  return cdp.attach(target);
}
