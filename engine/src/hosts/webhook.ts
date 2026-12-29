// The webhooks of fleetd's own apps on GitCafe and Origin, on the accounts host:
//
//   POST https://accounts.<base>/gitcafe/webhook   the GitCafe app's webhook URL
//   POST https://accounts.<base>/origin/webhook    the Origin app's webhook URL
//
// A delivery is taken only when it is the host's own and new: the host's own signature over the raw body (GitCafe: an
// HMAC with the app's webhook secret; Origin: Ed25519 by one of the keys Origin publishes, and for fleetd's app),
// checked before anything in the body is read; its time within 5 minutes of now; and its id never seen, each kept 24
// hours in `host_deliveries` (of no team: ids and times only). A copy sent again answers 200 and does nothing.
//
// An event never carries a decision. What one does, and nothing else:
// - any event of an installation a team has bound and that has a train on that host: the team is awake
//   (`fleetd_awake()`), so its train's polls are due and read the host themselves;
// - an `installation.*` event of a bound installation: `hosts.refresh` is queued for that team, which asks the host
//   with fleetd's own key what the installation is now (./passes.ts). Only that read unbinds or holds anything, so a
//   forged or replayed "uninstalled" cuts nobody off: at most fleetd reads once more. GitCafe refuses that read alike
//   for an installation gone and for a key it doesn't take, so its signed "uninstalled" is kept to tell them apart
//   (./disconnect.ts `look`);
// - GitCafe's `installation.created`: kept with its own time and the account it names, for the connect that waits
//   for it (./install.ts). Keeping it binds nothing: the binding needs the round's state and sign-in too.
import { HOSTS } from "fleetd/shared/git_host";
import type { AppHost } from "fleetd/hub/host_apps/rules";
import type { Asked, Service, Tx } from "../area.ts";
import { type Deps, hosts } from "./deps.ts";
import * as cafe from "./gitcafe_facts.ts";
import * as origin from "./origin_facts.ts";
import { refreshSoon, teamOf } from "./rows.ts";
import { body as bodyOf } from "../web/request.ts";

/** How far a delivery's own time may be from now, either way. */
export const WINDOW_MS = 5 * 60_000;
/** How long a delivery's id is kept. */
export const KEPT_MS = 24 * 60 * 60_000;
/** The most of a delivery read: a larger body isn't read whole. */
const BODY_MAX_BYTES = 1024 * 1024;
const ID = /^[\x21-\x7e]{1,200}$/;

const answer = (status: number, message: string) => Response.json({ message }, { status });
const taken = () => new Response(null, { status: 204 });

/** Whether `timestamp` (Unix seconds) is within the window of now. */
function fresh(service: Service, timestamp: string): boolean {
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  return Math.abs(service.clock.now() - Number(timestamp) * 1000) <= WINDOW_MS;
}

type Seen = { id: string; installationId?: string; type: string; atMs?: number; actor?: string };

/** What a verified, new event does for the team that bound its installation: nothing for an installation no team has. */
async function act(service: Service, host: AppHost, seen: Seen, installation: boolean): Promise<void> {
  const { installationId } = seen;
  if (installationId === undefined) return;
  const team = await teamOf(service, host, installationId);
  if (team === undefined) return;
  const prefix = `${HOSTS[host].key}/`;
  await service.db.transaction(team, async (tx) => {
    // Still this team's, read in its own transaction: the row of no team alone moves nothing.
    if ((await tx`select 1 from host_installations where host = ${host} and installation_id = ${installationId}`).length === 0) return;
    if (installation) {
      // Kept with the read it makes due: at GitCafe that read goes by the uninstall kept here (./disconnect.ts `look`).
      await insert(tx, service, host, seen);
      await refreshSoon(tx, host);
      return;
    }
    if ((await tx`select 1 from trains where starts_with(repo, ${prefix}) limit 1`).length > 0) await tx`select fleetd_awake()`;
  });
}

/** Whether this delivery's id is already kept. */
async function seenBefore(service: Service, host: AppHost, id: string): Promise<boolean> {
  return (await service.db.sql`select 1 as seen from host_deliveries where host = ${host} and delivery_id = ${id} and seen_ms >= ${service.clock.now() - KEPT_MS}`).length > 0;
}

/** Keeps a delivery's id, and drops those past their day. */
async function keep(service: Service, host: AppHost, seen: Seen): Promise<void> {
  const now = service.clock.now();
  await service.db.sql`delete from host_deliveries where seen_ms < ${now - KEPT_MS}`;
  await insert(service.db.sql, service, host, seen);
}

const insert = (sql: Tx | Service["db"]["sql"], service: Service, host: AppHost, seen: Seen) =>
  sql`insert into host_deliveries (host, delivery_id, installation_id, event_type, event_ms, actor, seen_ms)
    values (${host}, ${seen.id}, ${seen.installationId ?? null}, ${seen.type}, ${seen.atMs ?? null}, ${seen.actor ?? null}, ${service.clock.now()})
    on conflict do nothing`;

/**
 * A verified delivery, once: one seen before does nothing. What it does comes before its id is kept, so an instance
 * that stops in between loses nothing: the host sends it again, and doing it twice is doing it once (a refresh that
 * waits is one, and being awake is being awake).
 */
async function once(service: Service, host: AppHost, seen: Seen, installation: boolean): Promise<Response> {
  if (await seenBefore(service, host, seen.id)) return answer(200, "This delivery was taken before.");
  await act(service, host, seen, installation);
  await keep(service, host, seen);
  return taken();
}

/** `POST /gitcafe/webhook` on the accounts host. */
export async function cafeWebhookRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  const app = deps.apps.gitcafe;
  if (asked.request.method !== "POST" || !app?.webhookSecret) return answer(404, "Nothing is here.");
  const raw = await bodyOf(asked.request, BODY_MAX_BYTES);
  if (!raw) return answer(413, "This delivery is too large.");
  const h = asked.request.headers;
  const timestamp = h.get(cafe.HEADERS.timestamp) ?? "";
  if (!cafe.signed(app.webhookSecret, timestamp, raw, h.get(cafe.HEADERS.signature))) return answer(401, "The signature doesn't match.");
  if (!fresh(service, timestamp)) return answer(401, "This delivery's time is more than 5 minutes from now.");
  let event: cafe.CafeEvent | undefined;
  try {
    event = cafe.eventOf(JSON.parse(Buffer.from(raw).toString("utf8")));
  } catch {
    return answer(400, "This delivery isn't JSON.");
  }
  // The event's own id with its installation: the same however often GitCafe sends it, signed anew or not.
  const id = event && `${event.installationId ?? ""}:${event.id}`;
  if (!event || id === undefined || !ID.test(id)) return answer(400, "This delivery names no event.");
  const seen: Seen = { id, type: event.type };
  if (event.installationId !== undefined) seen.installationId = event.installationId;
  if (event.atMs !== undefined) seen.atMs = event.atMs;
  if (event.actor !== undefined) seen.actor = event.actor;
  return once(service, "gitcafe", seen, cafe.isInstallation(event.type));
}

/** `POST /origin/webhook` on the accounts host. */
export async function originWebhookRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  const app = deps.apps.origin;
  if (asked.request.method !== "POST" || !app) return answer(404, "Nothing is here.");
  const raw = await bodyOf(asked.request, BODY_MAX_BYTES);
  if (!raw) return answer(413, "This delivery is too large.");
  const h = asked.request.headers;
  const id = h.get(origin.HEADERS.id) ?? "";
  const timestamp = h.get(origin.HEADERS.timestamp) ?? "";
  const signature = h.get(origin.HEADERS.signature);
  // No signature is nothing a newer key would make right.
  if (!ID.test(id) || !/^\d{1,12}$/.test(timestamp) || !signature) return answer(401, "The signature doesn't match.");
  const url = `${deps.endpoints.origin.api}${origin.KEYS_PATH}`;
  const keys = await hosts(service).keys.keys(url);
  // Without Origin's keys nothing can be checked: Origin sends it again.
  if (keys.length === 0) return answer(503, "Origin's keys can't be read just now.");
  if (!origin.signed(keys, id, timestamp, raw, signature)) {
    // The signature names no key, so one made with a key newer than those in hand looks like a forged one: Origin's
    // keys are read once more (never more often than every half minute), and it is checked against those. When they
    // can't be read anew just now (read a moment ago, or Origin doesn't answer), nothing says the keys in hand are
    // today's: the delivery is not taken, and not refused for good either, so Origin sends it again (it does after a
    // 5xx, never after a 401).
    const newer = await hosts(service).keys.again(url);
    if (!newer) return answer(503, "Origin's keys can't be read again just now.");
    if (!origin.signed(newer, id, timestamp, raw, signature)) return answer(401, "The signature doesn't match.");
  }
  if (!fresh(service, timestamp)) return answer(401, "This delivery's time is more than 5 minutes from now.");
  let event: origin.OriginEvent | undefined;
  try {
    event = origin.eventOf(JSON.parse(Buffer.from(raw).toString("utf8")));
  } catch {
    return answer(400, "This delivery isn't JSON.");
  }
  if (!event) return answer(400, "This delivery names no event.");
  // Origin signs every app's deliveries with the same keys: one for another app is none of fleetd's.
  if (event.appId !== app.appId) return answer(401, "This delivery is for another app.");
  const seen: Seen = { id, type: event.type };
  if (event.installationId !== undefined) seen.installationId = event.installationId;
  if (event.atMs !== undefined) seen.atMs = event.atMs;
  return once(service, "origin", seen, origin.isInstallation(event.type));
}
