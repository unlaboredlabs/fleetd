// A share link's own host, `https://<name>.<preview domain>`: who may open it, and the dev server's answers.
//
// - A visitor with no cookie of the link's, or one that ended, goes to the web app's `/preview/<name>` (app.<base
//   domain>, where the browser's sign-in is kept): signed out, through the web app's sign-in and back; signed in as a
//   member of the link's workspace, back here at `/.fleetd/preview` with a one-time code (60 s, once), which sets the
//   link's own cookie (`__Host-fleetd_preview`, fleetd's hub/share_links/cookie: host-only, an hour, renewed while
//   it is used) and goes on to the path asked for. Anyone else is refused: a non-member sees that the link isn't
//   theirs, and no preview is ever public.
// - Every request with a cookie is checked again against the link (revoked, ended, the admin switch, the
//   operator's), and the person (still a member), each read kept a few seconds: a revoke closes it within that.
// - Then the dev server's answer, over a stream to its port (./dial.ts), spoken by fleetd's proxy: HTTP on a few
//   kept-open streams per link, a WebSocket (hot reload) on one of its own, its subprotocol echoed in the 101.
// - Every sign-in to a link is an audit line (share_link.open); each request isn't.
import { createHmac } from "node:crypto";
import type { Duplex } from "node:stream";
import { cookieEnd, header, read, refreshDue, sign, verify } from "fleetd/hub/share_links/cookie";
import { bridge, Upstream, upgradeToDev } from "fleetd/hub/share_links/proxy";
import { ENTER_PATH, enterUrl, NAME, previewUrl, safePath } from "fleetd/hub/share_links/rules";
import type { ToolError } from "fleetd/shared/errors";
import { type AreaSocket, type Asked, type Channel, failure, perInstance, refusal, type Route, type Service } from "../area.ts";
import { getKey } from "../keys/index.ts";
import { browserSession } from "../plugs.ts";
import { webOrigin, WEB_HOST } from "../web/origin.ts";
import { esc, PAGE_CSP, pageHtml, plainPage } from "../web/page.ts";
import { open as dial, Unreachable } from "./dial.ts";
import { PREVIEW_HOST, previewName, previewOrigin } from "./host.ts";
import { caps, LIMITS, previews } from "./limits.ts";
import * as rows from "./rows.ts";
import type { LinkRow } from "./rows.ts";

/** How long an instance keeps what it read of a link, its workspace's switch and a person's membership. */
const KEPT_MS = 5_000;

type Seen = { team: string; link: LinkRow; on: boolean; at: number };

/**
 * A link's kept-open streams to its dev server (fleetd's Upstream), and how many of its requests are under way: each
 * counted until its answer is read through, cancelled, or its visitor left. One `retired` takes no new request, and
 * closes once none is under way.
 */
type Way = { key: string; upstream: Upstream; live: number; retired: boolean };

class Gate {
  /** By link name. */
  readonly seen = new Map<string, Seen>();
  /** `<team>/<person>`: when they were last seen a member. */
  readonly members = new Map<string, number>();
  /** Each link's way to its dev server, by `<team>/<name>`. */
  readonly upstreams = new Map<string, Way>();
  /** The ways retired with requests still under way. */
  readonly retiring = new Set<Way>();
  /** Each link's open WebSockets (a dev server's hot reload), by `<team>/<name>`, with the person each is for. */
  readonly sockets = new Map<string, Map<AreaSocket, string>>();
  constructor(private readonly service: Service) {}

  /** A visitor's WebSocket on the link, closed when the link stops or its person is no longer a member. */
  hold(team: string, name: string, ws: AreaSocket, personId: string): void {
    const key = `${team}/${name}`;
    let open = this.sockets.get(key);
    if (!open) this.sockets.set(key, (open = new Map()));
    open.set(ws, personId);
  }

  letGo(team: string, name: string, ws: AreaSocket): void {
    const open = this.sockets.get(`${team}/${name}`);
    open?.delete(ws);
    if (open?.size === 0) this.sockets.delete(`${team}/${name}`);
  }

  /** The link, its workspace and its switch, from what was read lately; undefined for a name no link has. */
  async find(name: string): Promise<Seen | undefined> {
    const now = this.service.clock.now();
    const kept = this.seen.get(name);
    if (kept && now - kept.at < KEPT_MS) return kept;
    const team = kept?.team ?? (await rows.teamOf(this.service, name));
    if (team === undefined) return undefined;
    const got = await this.service.db.transaction(team, async (tx) => ({ link: await rows.link(tx, name), on: await rows.enabled(tx) }));
    if (!got.link) return undefined;
    const seen = { team, link: got.link, on: got.on, at: now };
    this.seen.set(name, seen);
    if (!rows.opens(got.link, now) || !got.on) this.forget(team, name);
    return seen;
  }

  async member(team: string, personId: string): Promise<boolean> {
    const now = this.service.clock.now();
    const at = this.members.get(`${team}/${personId}`);
    if (at !== undefined && now - at < KEPT_MS) return true;
    const yes = await this.service.db.transaction(team, (tx) => rows.member(tx, personId));
    if (yes) this.members.set(`${team}/${personId}`, now);
    else this.members.delete(`${team}/${personId}`);
    return yes;
  }

  /** A new stream to the link's port, counted against its workspace's connections. */
  opener(team: string, link: LinkRow): () => Promise<Duplex> {
    return async () => {
      const p = previews(this.service);
      if (p.isOff(team)) throw new Unreachable("Previews are off.");
      if (!p.connects(team)) throw new Unreachable("Too many people have this workspace's previews open at once. Try again in a moment.");
      const stream = await dial(this.service, team, link);
      p.hold(team, stream);
      return stream;
    };
  }

  limits(team: string) {
    return { maxRequestBytes: caps().requestBytes, idleMs: LIMITS.idleMs, onBytes: (n: number) => previews(this.service).counted(team, n) };
  }

  upstream(team: string, link: LinkRow, origin: string): Way {
    const key = `${team}/${link.name}`;
    let way = this.upstreams.get(key);
    if (!way) this.upstreams.set(key, (way = { key, upstream: new Upstream(this.opener(team, link), this.limits(team), { port: link.port, origin }), live: 0, retired: false }));
    return way;
  }

  /**
   * The dev server's answer to the visitor's `request`, on the link's kept-open streams. When a visitor leaves
   * before it (a browser's cancel, the front giving up), the link takes new streams at once, and the old ones close as
   * soon as the requests still read on them are through.
   */
  async fetch(team: string, link: LinkRow, origin: string, request: Request): Promise<Response> {
    const signal = request.signal;
    // Gone while its cookie was checked: nothing to ask the dev server for.
    if (signal.aborted) return new Response(null, { status: 499 });
    const way = this.upstream(team, link, origin);
    way.live++;
    let counted = true;
    const done = () => {
      if (!counted) return;
      counted = false;
      way.live--;
      if (way.retired && way.live === 0) this.#close(way);
    };
    const left = () => {
      done();
      this.#retire(way);
    };
    signal.addEventListener("abort", left, { once: true });
    let answer: Response;
    try {
      answer = await way.upstream.fetch(request);
    } finally {
      signal.removeEventListener("abort", left);
    }
    // Its visitor left meanwhile: no one reads it, so it is read to its end here, which frees its stream. Not
    // cancelled: a cancelled answer can still be handed the next bytes.
    if (signal.aborted) {
      void answer.body?.pipeTo(new WritableStream()).catch(() => {});
      done();
      return new Response(null, { status: 499 });
    }
    if (!answer.body) {
      done();
      return answer;
    }
    const reader = answer.body.getReader();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          try {
            const { done: end, value } = await reader.read();
            if (end) {
              done();
              c.close();
            } else c.enqueue(value);
          } catch (error) {
            done();
            c.error(error);
          }
        },
        cancel(why) {
          done();
          return reader.cancel(why).catch(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: answer.status, statusText: answer.statusText, headers: answer.headers });
  }

  /** The link's way takes no new request: the next one opens a fresh way. */
  #retire(way: Way): void {
    if (way.retired) return;
    way.retired = true;
    if (this.upstreams.get(way.key) === way) this.upstreams.delete(way.key);
    if (way.live === 0) this.#close(way);
    else this.retiring.add(way);
  }

  #close(way: Way): void {
    this.retiring.delete(way);
    way.upstream.close();
  }

  /** A link that no longer opens: its kept-open streams close. */
  forget(team: string, name: string): void {
    const key = `${team}/${name}`;
    this.upstreams.get(key)?.upstream.close();
    this.upstreams.delete(key);
    for (const way of this.retiring) if (way.key === key) this.#close(way);
    for (const ws of this.sockets.get(key)?.keys() ?? []) ws.close(ENDED_CODE, ENDED_REASON);
    this.sockets.delete(key);
  }

  /**
   * Every beat: what was read long ago goes, and the streams of a link that ended or whose workspace is off. A link
   * with WebSockets open is read again (its read kept KEPT_MS, so a stop on another instance counts within a beat or
   * two), and each socket of a person who is no member now closes: HTTP is checked at every request, a socket only here.
   */
  async beat(): Promise<void> {
    const now = this.service.clock.now();
    for (const [name, s] of this.seen) {
      if (now - s.at > 60_000) this.seen.delete(name);
      if (!rows.opens(s.link, now) || !s.on || previews(this.service).isOff(s.team)) this.forget(s.team, name);
    }
    for (const [k, at] of this.members) if (now - at > 60_000) this.members.delete(k);
    for (const [key, open] of [...this.sockets]) {
      const [team = "", name = ""] = key.split("/");
      try {
        const seen = await this.find(name);
        if (!seen || seen.team !== team || !rows.opens(seen.link, this.service.clock.now()) || !seen.on || previews(this.service).isOff(team)) {
          this.forget(team, name);
          continue;
        }
        for (const [ws, personId] of [...open]) if (!(await this.member(team, personId))) ws.close(ENDED_CODE, ENDED_REASON);
      } catch (error) {
        console.warn(`share links: a link's sockets weren't checked: ${failure(error)}`);
      }
    }
  }
}

export const gate = perInstance((service) => new Gate(service));

/** A preview address the workspace sets itself, where it has the service to itself. */
export type OwnAddress = {
  /** Where its links live; undefined while none is set. */
  origin(): string | undefined;
  /** Keeps `url`, or with an empty one forgets it; refuses one links can't live at. */
  set(url: string): void;
  /** The refusal to share while none is set. */
  none(): ToolError;
  /** What a visitor who isn't signed in gets in place of the web app's sign-in, for the link's page at `url`. */
  signIn(url: string): Response;
};
export const ownAddress = perInstance((): { is?: OwnAddress } => ({}));

/** Where this service's links live (./host.ts previewOrigin), or the workspace's own address; undefined while there is none. */
export const linksAt = (service: Service): string | undefined => {
  const own = ownAddress(service).is;
  return own ? own.origin() : previewOrigin(service.config);
};

/** What a visitor's WebSocket is closed with when its link stops opening for them. */
const ENDED_CODE = 1008;
const ENDED_REASON = "This preview has ended";

const page = (status: number, title: string, line: string, link?: readonly [string, string]) => plainPage(status, title, line, link, { "x-frame-options": "DENY" });
const ENDED = () => page(410, "This preview has ended", "The link ran out or was stopped. Ask for a new one in the chat it came from.");
const UNKNOWN = () => page(404, "No such preview", "This preview link doesn't exist. Check the address, or ask for a new link.");
const OFF = () => page(403, "Previews are off", "Share links are turned off for this workspace. An admin can turn them on in Settings.");

/** Sends a visitor without a cookie to sign in: at the web app's `/preview/<name>`, then back to `to`. */
const toSignIn = (service: Service, name: string, to: string): Response => {
  const own = ownAddress(service).is;
  if (own) return own.signIn(`${previewUrl(own.origin() as string, name)}${safePath(to)}`);
  return new Response(null, { status: 302, headers: { location: `${webOrigin(service.config)}/preview/${name}?to=${encodeURIComponent(safePath(to))}`, "cache-control": "no-store" } });
};

type Admitted = { seen: Seen; personId: string; refresh?: string };
type SocketState = { team: string; name: string; personId: string; socket: Duplex; head: Buffer; protocol?: string; bridged?: ReturnType<typeof bridge> };

/** The visitor, once they may open the link: else the answer that sends them to sign in or refuses them. */
async function admit(service: Service, asked: Asked, name: string): Promise<Admitted | Response> {
  const g = gate(service);
  const seen = await g.find(name);
  if (!seen) return UNKNOWN();
  const now = service.clock.now();
  // A workspace the frame wouldn't serve now (suspended, deleting) serves no preview either.
  const stopped = refusal(service, seen.team, { kind: "request", path: asked.url.pathname, socket: asked.request.headers.get("upgrade") !== null, signed: true });
  if (stopped) return page(stopped.status, "This preview isn't available", stopped.message);
  if (previews(service).isOff(seen.team) || !seen.on) return OFF();
  if (!rows.opens(seen.link, now)) return ENDED();
  // The cookie's key is made from the link's secret with the service's own: the row alone signs nothing.
  const secret = createHmac("sha256", service.config.peerKey).update(`fleetd share link cookie\0${seen.link.secret}`).digest("base64url");
  const { request, url } = asked;
  if (url.pathname === ENTER_PATH) return await enter(service, asked, seen, secret);
  const secure = !linksAt(service)?.startsWith("http:");
  const value = read(request.headers.get("cookie"), secure);
  const held = value === undefined ? undefined : verify(secret, name, value, now);
  if (!held || !(await g.member(seen.team, held.personId))) {
    const to = url.pathname + url.search;
    if (request.method === "GET" && request.headers.get("sec-fetch-mode") !== "cors" && request.headers.get("upgrade") === null) {
      return toSignIn(service, name, to);
    }
    return page(401, "Sign in to open this preview", "Open the link again in this browser to sign in.");
  }
  const admitted: Admitted = { seen, personId: held.personId };
  if (refreshDue(held.expMs, now, seen.link.expiresMs)) {
    const exp = cookieEnd(now, seen.link.expiresMs);
    admitted.refresh = header(sign(secret, name, held.personId, exp), exp, now, secure);
  }
  return admitted;
}

/** `/.fleetd/preview?code=…&to=…`: the web app's one-time code, as the link's cookie. */
async function enter(service: Service, asked: Asked, seen: Seen, secret: string): Promise<Response> {
  const code = asked.url.searchParams.get("code") ?? "";
  const { team, link } = seen;
  const now = service.clock.now();
  const done = await service.db.transaction(team, async (tx) => {
    const got = await rows.redeem(tx, service.clock, link.name, code);
    if (!got || !(await rows.member(tx, got.personId))) return undefined;
    await rows.said(tx, service.clock, "open", link, { kind: "person", personId: got.personId }, `Opened the share link of port ${link.port}`);
    return got;
  });
  if (!done) return toSignIn(service, link.name, asked.url.searchParams.get("to") ?? "/");
  const exp = cookieEnd(now, link.expiresMs);
  const secure = !linksAt(service)?.startsWith("http:");
  return new Response(null, {
    status: 302,
    headers: { location: safePath(done.to), "set-cookie": header(sign(secret, link.name, done.personId, exp), exp, now, secure), "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

/** The visitor's request, past the gate and the limits: the dev server's answer, or its WebSocket's state. */
async function forward(service: Service, asked: Asked, admitted: Admitted): Promise<Response | SocketState> {
  const { team, link } = admitted.seen;
  const limited = previews(service).request(team);
  if (limited) return plainPage(429, "Too many requests", `${limited.why} Try again in a minute.`, undefined, { "retry-after": String(limited.retryAfter) });
  const origin = previewUrl(linksAt(service) as string, link.name);
  const g = gate(service);
  if (asked.request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    const got = await upgradeToDev(asked.request, g.opener(team, link), g.limits(team), { port: link.port, origin });
    if ("refused" in got) return got.refused;
    return { team, name: link.name, personId: admitted.personId, socket: got.socket, head: got.head, ...(got.protocol ? { protocol: got.protocol } : {}) };
  }
  const answer = await g.fetch(team, link, origin, asked.request);
  // The dev server's own cookies stay; this host's sign-in is never the dev server's to set or see.
  if (admitted.refresh) answer.headers.append("set-cookie", admitted.refresh);
  return answer;
}

/** Every request on a link's host, a WebSocket's upgrade among them. */
export const previewSocket: Channel = {
  async upgrade(asked, service) {
    const name = previewName(service.config, asked.request.headers.get("host") ?? "");
    if (name === undefined || !NAME.test(name)) return UNKNOWN();
    try {
      const admitted = await admit(service, asked, name);
      if (admitted instanceof Response) return admitted;
      return await forward(service, asked, admitted);
    } catch (error) {
      // 503, not 502: reverse proxies often replace an origin's 502 with a generic "Bad gateway" page, so the visitor
      // would never read why (nothing on the port, the agent's computer gone).
      if (error instanceof Unreachable) return page(503, "The preview isn't reachable", error.message);
      console.warn(`share links: a preview request failed: ${failure(error)}`);
      return page(500, "Something went wrong", "fleetd couldn't open this preview. Try again in a moment.");
    }
  },
  headers: (state) => {
    const s = state as SocketState;
    return s.protocol ? { "sec-websocket-protocol": s.protocol } : undefined;
  },
  open(ws: AreaSocket, service) {
    const s = ws.data.state as SocketState;
    gate(service).hold(s.team, s.name, ws, s.personId);
    s.bridged = bridge(
      { send: (d) => ws.send(d), close: (code, reason) => ws.close(code, reason) },
      s.socket,
      s.head,
      (n) => previews(service).counted(s.team, n),
    );
  },
  message(ws, raw) {
    const s = ws.data.state as SocketState;
    s.bridged?.message(typeof raw === "string" ? raw : new Uint8Array(raw));
  },
  close(ws, code, reason, service) {
    const s = ws.data.state as SocketState | undefined;
    s?.bridged?.close(code, reason);
    if (s?.name) gate(service).letGo(s.team, s.name, ws);
  },
};

/** A navigation another site started (Sec-Fetch-Site, which no page can set). */
const isCrossSite = (request: Request) => {
  const site = request.headers.get("sec-fetch-site");
  return site === "cross-site" || site === "same-site";
};

/** The web app's way in once more, loaded by its own page (a refresh, no script), so the session cookie rides along. */
function again(back: string): Response {
  const html = pageHtml("Opening the preview", `<p>One moment.</p><div class="actions"><a href="${esc(back)}">Open the preview</a></div>`).replace("<head>", `<head><meta http-equiv="refresh" content="0;url=${esc(back)}">`);
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": PAGE_CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY" },
  });
}

/** `GET /preview/<name>?to=…` on the web app's host: a signed-in member goes back to the link with a one-time code. */
export async function signIn(asked: Asked, service: Service): Promise<Response> {
  const name = asked.params.name ?? "";
  const to = safePath(asked.url.searchParams.get("to"));
  const origin = linksAt(service);
  if (!NAME.test(name) || origin === undefined) return UNKNOWN();
  const team = await rows.teamOf(service, name);
  if (team === undefined) return UNKNOWN();
  const session = await browserSession(service, asked.request);
  const back = `/preview/${name}?to=${encodeURIComponent(to)}`;
  // The session cookie is SameSite=Strict, so a browser leaves it off a navigation another site started: every visit
  // from the link's own host, a link clicked in a mail or a chat, and the way back from a sign-in page. Such a one
  // loads this page again from the web app's own (Sec-Fetch-Site `same-origin` then), which carries it; only a
  // browser that still sends none is signed out.
  if (!session && isCrossSite(asked.request)) return again(back);
  if (!session) return new Response(null, { status: 302, headers: { location: `/web/sign-in?return=${encodeURIComponent(back)}`, "cache-control": "no-store" } });
  const refuse = () =>
    page(403, "This preview isn't yours to open", `${session.email} isn't a member of the workspace this preview belongs to. Ask its admin to invite you, or sign in with another account.`, [
      "Sign in with another account",
      `/web/sign-in?return=${encodeURIComponent(back)}`,
    ]);
  const key = session.keys.find((k) => k.team === team);
  if (!key) return refuse();
  if (previews(service).isOff(team)) return OFF();
  const now = service.clock.now();
  const got = await service.db.transaction(team, async (tx) => {
    const k = await getKey(tx, key.keyId);
    const personId = k && k.revokedAt === undefined ? k.person?.personId : undefined;
    if (personId === undefined || !(await rows.member(tx, personId))) return "refused" as const;
    const link = await rows.link(tx, name);
    if (!link || !rows.opens(link, now)) return "ended" as const;
    if (!(await rows.enabled(tx))) return "off" as const;
    return { code: await rows.mintCode(tx, service.clock, name, personId, to) };
  });
  if (got === "refused") return refuse();
  if (got === "ended") return ENDED();
  if (got === "off") return OFF();
  return new Response(null, { status: 302, headers: { location: enterUrl(origin, name, got.code, to), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

/** The routes: every path of a link's host, and the web app's way in. */
export const routes: Route[] = [
  { host: PREVIEW_HOST, method: "ANY", path: "/{rest*}", auth: "none", socket: previewSocket },
  { host: WEB_HOST, method: "GET", path: "/preview/{name}", auth: "none", handle: signIn },
];
