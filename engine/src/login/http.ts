// What the command line calls for `fleetd login` and `fleetd logout`, the same on a team's address as on a
// self-hosted hub's (hub/login), and on the web app's host when it was given no address:
//
// - POST /login/start `{ deviceName }`: `{ deviceCode, userCode, approveUrl, expiresAt, interval }`; 429 `rate_limited`.
// - POST /login/poll `{ deviceCode }`: `{ status: "pending" }`, or once `{ status: "approved", key, keyId, hubUrl,
//   hubName }`; 403 `login_denied`, 410 `login_expired` (run out, unknown or taken), 429 `slow_down`.
// - POST /logout, with the key as its bearer: that key revoked, 204. A person's key only.
// - /login/approve on a team's address: GET, the web app's approve page (./approve.ts), where the person is signed in;
//   POST, the desktop app's answer with the person's key, as on a self-hosted hub (`approveOnTeam`).
//
// The approve link is always the web app's: a team's address serves agents' HTML and holds no browser sign-in.
import { isoMs } from "fleetd/hub/store/time";
import type { Asked, Service } from "../area.ts";
import { isHuman } from "../auth.ts";
import { callerIn, getKey, revokeKey } from "../keys/index.ts";
import { announce, change } from "../people/events.ts";
import { body } from "../web/request.ts";
import { webOrigin } from "../web/origin.ts";
import { allow, computerName, deny, isSecret, poll, POLL_SECONDS, roleEverywhere, start, waiting } from "./logins.ts";

export const APPROVE_PATH = "/login/approve";
const MAX_BODY = 4 * 1024;

const refuse = (status: number, code: string, message: string, fix: string, headers: Record<string, string> = {}) =>
  Response.json({ code, message, fix }, { status, headers: { "cache-control": "no-store", ...headers } });
const ok = (value: unknown) => Response.json(value, { headers: { "cache-control": "no-store" } });

const expired = () => refuse(410, "login_expired", "This sign-in ran out or was already used.", "Run `fleetd login` again.");

/** What the workspace is called: its title, else its address's name. */
async function workspaceName(service: Service, team: string): Promise<string> {
  const [row] = await service.db.sql<{ title: string | null; name: string }[]>`select title, name from teams where team_id = ${team}`;
  return row?.title ?? row?.name ?? "";
}

/** The request's JSON object, or undefined when it isn't one (or is too long). */
async function object(request: Request): Promise<Record<string, unknown> | undefined> {
  const raw = await body(request, MAX_BODY);
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(raw));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The team in the address; undefined on the web app's host, which names none. */
const teamOf = (asked: Asked) => (asked.team === "" ? undefined : asked.team);

/** POST /login/start. */
export async function loginStart(asked: Asked, service: Service): Promise<Response> {
  const sent = await object(asked.request);
  if (!sent) return refuse(400, "invalid", 'expected {"deviceName": "…"}', "Send the computer's name as JSON.");
  const now = service.clock.now();
  const started = await start(service.db, { team: teamOf(asked), computer: computerName(sent.deviceName), address: asked.remote, now });
  if (!started) {
    return refuse(429, "rate_limited", "Too many sign-ins were started from this address.", "Wait a few minutes, then run `fleetd login` again.", { "retry-after": "60" });
  }
  return ok({
    deviceCode: started.deviceCode,
    userCode: started.userCode,
    approveUrl: `${webOrigin(service.config)}${APPROVE_PATH}?token=${started.token}`,
    expiresAt: isoMs(started.expiresMs),
    interval: POLL_SECONDS,
  });
}

/** POST /login/poll. */
export async function loginPoll(asked: Asked, service: Service): Promise<Response> {
  const sent = await object(asked.request);
  if (!sent) return refuse(400, "invalid", 'expected {"deviceCode": "…"}', "Send the deviceCode from /login/start as JSON.");
  const polled = await poll(service.db, sent.deviceCode as string, teamOf(asked), service.clock.now());
  switch (polled.status) {
    case "pending":
      return ok({ status: "pending" });
    case "slow_down":
      return refuse(429, "slow_down", "Polled too soon.", `Wait ${POLL_SECONDS} seconds between polls.`);
    case "denied":
      return refuse(403, "login_denied", "The sign-in wasn't allowed in the browser.", "Run `fleetd login` again and press Allow.");
    case "expired":
      return expired();
    case "approved":
      return ok({ status: "approved", key: polled.key, keyId: polled.keyId, hubUrl: await service.hubUrl(polled.team), hubName: await workspaceName(service, polled.team) });
  }
}

/** POST /logout: the caller's own key revoked, and the person's Devices told, as a sign-out there does. */
export async function logout(asked: Asked, service: Service): Promise<Response> {
  const caller = asked.caller;
  if (!caller || !isHuman(caller) || caller.person === undefined) {
    return refuse(403, "forbidden", "Only a person's own sign-in signs out here.", "Use `fleetd logout` with the key `fleetd login` stored.");
  }
  const now = service.clock.now();
  await service.db.transaction(asked.team, async (tx) => {
    const key = await getKey(tx, caller.keyId);
    if (!key || key.revokedAt !== undefined) return;
    await revokeKey(tx, key.keyId, now);
    if (key.person) await announce(tx, now, { ...change("device_revoked", key.person, key.person), keyId: key.keyId }, `${key.name} of ${key.person.name} was signed out`);
  });
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/**
 * /login/approve on a team's address. GET: the same page on the web app's host, where the person is signed in. POST,
 * with a person's device key of this team as the bearer (the desktop app's, as on a self-hosted hub): `{ token }`
 * answers what is asked, `{ deviceName, userCode, workspace }`; `{ token, allow }` allows it as that person here, or
 * not, `{ status: "allowed" | "denied", deviceName }`. A sign-in started on another team's address isn't one here.
 * The key must be one for every machine (403 `forbidden` otherwise): the command line's gets its role there, no more.
 */
export async function approveOnTeam(asked: Asked, service: Service): Promise<Response> {
  if (asked.request.method === "GET" || asked.request.method === "HEAD") {
    return new Response(null, { status: 302, headers: { location: `${webOrigin(service.config)}${APPROVE_PATH}${asked.url.search}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }
  if (asked.request.method !== "POST") return refuse(405, "invalid", "GET or POST only.", "Open the link `fleetd login` printed.");
  const now = service.clock.now();
  const bearer = asked.request.headers.get("authorization");
  const caller = bearer === null ? undefined : await callerIn(service.db, asked.team, bearer, now);
  if (!caller || !isHuman(caller) || caller.person === undefined) {
    return refuse(401, "unauthorized", "Only a person's device of this workspace answers a sign-in.", "Open the link `fleetd login` printed, signed in as yourself.");
  }
  // As on a self-hosted hub: the command line's key gets what this one has on every machine, so one of some machines allows none.
  const role = roleEverywhere(caller);
  if (role === undefined) {
    return refuse(403, "forbidden", "Only a person's own device with a key for every machine allows a sign-in.", "Allow it from the fleetd app you use for this workspace.");
  }
  const sent = await object(asked.request);
  if (!sent || !isSecret(sent.token) || (sent.allow !== undefined && typeof sent.allow !== "boolean")) {
    return refuse(400, "invalid", 'expected {"token": "…", "allow": true | false}', "Send the token from the sign-in link as JSON.");
  }
  const login = await waiting(service.db, sent.token, now);
  if (!login || (login.team !== null && login.team !== asked.team)) return expired();
  if (sent.allow === undefined) return ok({ deviceName: login.computer, userCode: login.userCode, workspace: await workspaceName(service, asked.team) });
  const done = sent.allow ? (await allow(service.db, sent.token, asked.team, caller.person.personId, role, now)) !== undefined : await deny(service.db, sent.token, now);
  if (!done) return expired();
  return ok({ status: sent.allow ? "allowed" : "denied", deviceName: login.computer });
}
