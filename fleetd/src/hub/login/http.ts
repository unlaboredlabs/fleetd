// `fleetd login` on a self-hosted workspace: a sign-in the command line starts and polls, which the person allows
// from the fleetd app on their computer. The workspace has no browser sign-in of its own, so its page hands the Allow
// to the app, which answers with its own key. fleetd cloud answers the same paths with the same bodies on a team's
// address (and on its app's address), with a browser sign-in of its own behind the page.
//   POST /login/start    {deviceName}           → {deviceCode, userCode, approveUrl, expiresAt, interval}
//   POST /login/poll     {deviceCode}           → {status: "pending"}, or once {status: "approved", key, keyId, hubUrl, hubName}
//   GET  /login/approve?token=…                 → the page; its Allow opens fleetd://login?hub=…&token=…
//   POST /login/approve  {token[, allow]} + key → what is asked ({deviceName, userCode, workspace}), or the answer
//   POST /logout         + key                  → 204: that key revoked
// Errors are {code, message, fix}: 403 login_denied, 410 login_expired, 429 rate_limited and slow_down.
// Pending sign-ins live in memory only: a restarted workspace forgets them, and the command line says to run
// `fleetd login` again. The key is made when the command line collects it, never before, so a sign-in allowed and
// never collected leaves no key behind.
import type { PersonId, Role } from "../../shared/contracts.ts";
import { sha256 } from "../auth/allows.ts";
import { secret } from "../auth/node_rules.ts";
import { authenticate } from "../auth/http.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { isHuman } from "../api/grants.ts";
import { hubId } from "../link/server.ts";
import { bodyOf } from "../http/body.ts";
import { clientOf } from "../http/client.ts";
import { json, type Route } from "../http/route.ts";
import { announce, change } from "../people/events.ts";
import { people } from "../people/store.ts";
import { allowsEverywhere } from "../people/tools.ts";
import { newCode } from "../pair/codes.ts";
import { bucket, hubUrl } from "../pair/http.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";

/** How long a started sign-in waits to be allowed and collected. */
export const LOGIN_TTL_MS = 10 * 60_000;
/** The seconds the command line waits between polls. */
export const POLL_INTERVAL_SEC = 2;
/** Starts per address per minute. */
const MAX_STARTS = 10;
/**
 * Sign-ins open at once, from everyone together. At it, a start ends the oldest sign-in nobody allowed yet of the
 * address with the most of them open, and takes its place: whoever holds the most gives way first, and a start from
 * any other address is still served. Only when every open one is allowed and waits for its poll does a start wait.
 */
export const MAX_PENDING = 200;
/**
 * Sign-ins one address keeps open at once. A sign-in waits ten minutes and a start takes no key, so without this two
 * addresses starting as fast as they may held all MAX_PENDING and nobody else could sign in. Past it, the address's
 * oldest makes way: a person who ran `fleetd login` again and again is never told to wait.
 */
export const MAX_PENDING_PER_ADDRESS = 5;
const MAX_DEVICE_NAME = 64;
/** The most of a request's body read. */
const MAX_BODY = 4 * 1024;

type Answer = { allow: false } | { allow: true; personId: PersonId; role: Role };
type Pending = {
  deviceHash: string;
  tokenHash: string;
  userCode: string;
  deviceName: string;
  /** Whose it is: the starting address's `bucket`. */
  from: string;
  expiresMs: number;
  lastPollMs: number;
  answer?: Answer;
};

/** The open sign-ins, by the command line's secret and by the page's. */
export class Logins {
  private readonly byDevice = new Map<string, Pending>();
  private readonly byToken = new Map<string, Pending>();
  private readonly starts = new Map<string, number[]>();

  private sweep(now: number) {
    for (const [hash, p] of this.byDevice) {
      if (p.expiresMs > now) continue;
      this.byDevice.delete(hash);
      this.byToken.delete(p.tokenHash);
    }
  }

  /** Whether `addr` may start one more now; counts it when it may. */
  allowStart(addr: string | undefined, now: number): boolean {
    if (this.starts.size > 1024) this.starts.clear();
    const key = bucket(addr);
    const kept = (this.starts.get(key) ?? []).filter((at) => now - at < 60_000);
    if (kept.length >= MAX_STARTS) {
      this.starts.set(key, kept);
      return false;
    }
    kept.push(now);
    this.starts.set(key, kept);
    return true;
  }

  /** The sign-ins open now. */
  pendingCount(): number {
    return this.byDevice.size;
  }

  start(deviceName: string, now: number, addr?: string): { deviceCode: string; token: string; pending: Pending } | undefined {
    this.sweep(now);
    const from = bucket(addr);
    // Oldest first, as a Map keeps them: the address's own make way before the workspace's count is looked at.
    const theirs = [...this.byDevice.values()].filter((p) => p.from === from);
    for (const old of theirs.slice(0, Math.max(0, theirs.length - (MAX_PENDING_PER_ADDRESS - 1)))) this.close(old);
    if (this.byDevice.size >= MAX_PENDING) {
      const waiting = [...this.byDevice.values()].filter((p) => p.answer?.allow !== true);
      const held = new Map<string, number>();
      for (const p of waiting) held.set(p.from, (held.get(p.from) ?? 0) + 1);
      // Oldest first again: of the addresses that hold the most, the one whose first is oldest gives that one up.
      let first: Pending | undefined;
      for (const p of waiting) if (first === undefined || held.get(p.from)! > held.get(first.from)!) first = p;
      if (first === undefined) return undefined;
      this.close(first);
    }
    const deviceCode = secret("");
    const token = secret("");
    const pending: Pending = {
      deviceHash: sha256(deviceCode),
      tokenHash: sha256(token),
      userCode: newCode(),
      deviceName,
      from,
      expiresMs: now + LOGIN_TTL_MS,
      lastPollMs: 0,
    };
    this.byDevice.set(pending.deviceHash, pending);
    this.byToken.set(pending.tokenHash, pending);
    return { deviceCode, token, pending };
  }

  byPageToken(token: string, now: number): Pending | undefined {
    this.sweep(now);
    return this.byToken.get(sha256(token));
  }

  byDeviceCode(deviceCode: string, now: number): Pending | undefined {
    this.sweep(now);
    return this.byDevice.get(sha256(deviceCode));
  }

  /** Spent: neither secret finds it again. */
  close(p: Pending) {
    this.byDevice.delete(p.deviceHash);
    this.byToken.delete(p.tokenHash);
  }
}

export const logins = (hub: Hub) => hub.area("logins", () => new Logins());

const failure = (status: number, code: string, message: string, fix: string) => json({ code, message, fix }, status, { "cache-control": "no-store" });
const expired = () => failure(410, "login_expired", "That sign-in expired or was already used.", "Run `fleetd login` again.");

/** The body's object, or undefined when it isn't one or runs past MAX_BODY. */
async function body(req: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(await bodyOf(req, MAX_BODY)));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The computer's name as the command line sent it: trimmed, no control characters, at most 64; blank → "this computer". */
export function deviceName(sent: unknown): string {
  const clean = typeof sent === "string" ? [...sent.replace(/\p{Cc}/gu, "").trim()].slice(0, MAX_DEVICE_NAME).join("").trim() : "";
  return clean === "" ? "this computer" : clean;
}

/** The most the caller's key may do on every machine: the command line's key gets no more. */
const roleEverywhere = (caller: Caller): Role | undefined =>
  (["admin", "operate", "read"] as const).find((role) => allowsEverywhere(caller, role));

/** `POST /login/start`. */
export const loginStart: Route = async (req, { hub, ip: peer }) => {
  // Behind a proxy on the workspace's machine, the client it names: the peer there is everyone.
  const ip = clientOf(hub, req, peer);
  const now = hub.clock.now();
  const all = logins(hub);
  if (!all.allowStart(ip, now)) {
    return failure(429, "rate_limited", "Too many sign-ins started from this address.", "Wait a minute, then run `fleetd login` again.");
  }
  const request = await body(req);
  if (request === undefined) {
    return failure(400, "invalid", 'Expected {"deviceName": "<this computer\'s name>"}.', "Sign in with `fleetd login`.");
  }
  const started = all.start(deviceName(request.deviceName), now, ip);
  if (started === undefined) {
    return failure(429, "rate_limited", "Too many sign-ins are waiting on this workspace.", "Wait a few minutes, then run `fleetd login` again.");
  }
  const base = hubUrl(hub, req.headers.get("host")).replace(/\/+$/, "");
  return json(
    {
      deviceCode: started.deviceCode,
      userCode: started.pending.userCode,
      approveUrl: `${base}/login/approve?token=${started.token}`,
      expiresAt: isoMs(started.pending.expiresMs),
      interval: POLL_INTERVAL_SEC,
    },
    200,
    { "cache-control": "no-store" },
  );
};

/** `POST /login/poll`: pending until allowed, then the key once. */
export const loginPoll: Route = async (req, { hub }) => {
  const now = hub.clock.now();
  const request = await body(req);
  const code = request?.deviceCode;
  if (typeof code !== "string" || code === "") return expired();
  const all = logins(hub);
  const p = all.byDeviceCode(code, now);
  if (p === undefined) return expired();
  if (now - p.lastPollMs < (POLL_INTERVAL_SEC * 1000) / 2) {
    p.lastPollMs = now;
    return failure(429, "slow_down", "Asked too often.", `Wait ${POLL_INTERVAL_SEC + 2} seconds between asks.`);
  }
  p.lastPollMs = now;
  if (p.answer === undefined) return json({ status: "pending" }, 200, { "cache-control": "no-store" });
  all.close(p);
  const answer = p.answer;
  const person = answer.allow ? people(hub).get(answer.personId) : undefined;
  if (!answer.allow || person === undefined || person.removedAt !== undefined) {
    return failure(403, "login_denied", "Not allowed. Nothing was signed in.", "Run `fleetd login` again if that was a mistake.");
  }
  const name = `Command line on ${p.deviceName}`;
  let created;
  try {
    created = hub.auth.keys.createKeyFor(name, [{ role: answer.role, machines: "*" }], "human", answer.personId);
  } catch (error) {
    console.error("login: the key was not made:", error);
    return failure(500, "internal", "The workspace could not make the key.", "Check the workspace's log, then run `fleetd login` again.");
  }
  try {
    events(hub).append({
      at: isoMs(now),
      type: "key.paired",
      summary: `${name} signed in as ${person.name}`,
      data: { keyId: created.info.keyId, deviceName: name, personId: person.personId, inviteId: null },
    });
  } catch (error) {
    console.warn("key.paired event not recorded:", error);
  }
  return json(
    { status: "approved", key: created.key, keyId: created.info.keyId, hubUrl: hubUrl(hub, req.headers.get("host")), hubName: hubId() },
    200,
    { "cache-control": "no-store" },
  );
};

/** The person who may allow: a person's own device with a key for every machine. A Response when it isn't one. */
function allower(hub: Hub, req: Request): { caller: Caller; role: Role; personId: PersonId } | Response {
  const caller = authenticate(hub, req);
  if (caller instanceof Response) return caller;
  const role = roleEverywhere(caller);
  if (!isHuman(caller) || caller.person === undefined || role === undefined) {
    return failure(
      403,
      "forbidden",
      "Only a person's own device with a key for every machine allows a sign-in.",
      "Allow it from the fleetd app you use for this workspace.",
    );
  }
  return { caller, role, personId: caller.person.personId };
}

/** `POST /login/approve`: what is asked, then the person's answer, from the app with its own key. */
export const loginAnswer: Route = async (req, { hub }) => {
  const who = allower(hub, req);
  if (who instanceof Response) return who;
  const request = await body(req);
  const token = request?.token;
  if (typeof token !== "string" || token === "") return expired();
  const p = logins(hub).byPageToken(token, hub.clock.now());
  if (p === undefined) return expired();
  const workspace = hubUrl(hub, req.headers.get("host"));
  const allow = request?.allow;
  if (allow === undefined) return json({ deviceName: p.deviceName, userCode: p.userCode, workspace }, 200, { "cache-control": "no-store" });
  if (typeof allow !== "boolean") return failure(400, "invalid", "allow is true or false.", "Answer with Allow or Don't allow.");
  if (p.answer !== undefined) return expired();
  p.answer = allow ? { allow: true, personId: who.personId, role: who.role } : { allow: false };
  return json({ status: allow ? "allowed" : "denied", deviceName: p.deviceName }, 200, { "cache-control": "no-store" });
};

/** `POST /logout`: the key it is sent with, revoked. */
export const logout: Route = (req, { hub }) => {
  const caller = authenticate(hub, req);
  if (caller instanceof Response) return caller;
  if (!isHuman(caller)) {
    return failure(403, "forbidden", "Only a person's device signs out this way.", "Revoke an agent's key with `fleetd workspace key revoke`.");
  }
  try {
    hub.auth.keys.revoke(caller.keyId);
  } catch (error) {
    console.error("logout:", error);
    return failure(500, "internal", "The workspace could not revoke the key.", "Sign it out in the app (Settings › Account) instead.");
  }
  if (caller.person !== undefined) {
    announce(hub, { ...change("device_revoked", caller.person, caller.person), keyId: caller.keyId }, `${caller.name} of ${caller.person.name} signed out`);
  }
  return new Response(null, { status: 204 });
};

const esc = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** `fleetd://login?hub=<url-encoded>&token=<token>`: the app's Allow. */
export const appLink = (hub: string, token: string) => `fleetd://login?hub=${encodeURIComponent(hub)}&token=${encodeURIComponent(token)}`;

function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1c1c1f;background:#fff}
@media (prefers-color-scheme:dark){body{color:#ececef;background:#1c1c1f}}
h1{font-size:1.4rem;margin:0 0 1rem}
code{font:600 1.1rem ui-monospace,Menlo,monospace;letter-spacing:.05em}
a.button{display:inline-block;margin:1rem 0;padding:.6rem 1.2rem;border-radius:.5rem;background:#2563eb;color:#fff;text-decoration:none;font-weight:600}
.small{font-size:.9rem;opacity:.75}
</style></head><body>
<h1>${esc(title)}</h1>
${body}
</body></html>
`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}

/** `GET /login/approve?token=…`: the page `fleetd login` opens. */
export const loginPage: Route = (req, { hub }) => {
  const token = new URL(req.url).searchParams.get("token") ?? "";
  const p = token === "" ? undefined : logins(hub).byPageToken(token, hub.clock.now());
  if (p === undefined || p.answer !== undefined) {
    return page(410, "This sign-in link has expired", "<p>Run <code>fleetd login</code> again in your terminal for a new one.</p>");
  }
  const workspace = hubUrl(hub, req.headers.get("host"));
  return page(
    200,
    "Sign in the command line?",
    `<p>Let the fleetd command line on <strong>${esc(p.deviceName)}</strong> act as you in the workspace at ${esc(workspace)}?</p>
<p>Check that your terminal shows the code <code>${esc(p.userCode)}</code>.</p>
<p><a class="button" href="${esc(appLink(workspace, token))}">Allow in the fleetd app</a></p>
<p class="small">The fleetd app on this computer, signed in to this workspace, asks you once more and allows it. Not you, or not now? Close this tab: nothing is signed in until you allow it.</p>`,
  );
};

/** `/login/approve`: the page on GET, the app's answer on POST. */
export const loginApprove: Route = (req, ctx) => {
  if (req.method === "GET" || req.method === "HEAD") return loginPage(req, ctx);
  if (req.method === "POST") return loginAnswer(req, ctx);
  return new Response(null, { status: 405 });
};
