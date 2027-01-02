// Phone notifications, end-to-end encrypted (the hub's hub/push): each person registers their phones (a push token
// and an X25519 public key); for what needs a person, a payload is sealed to each of that person's devices and posted
// to the team's push relay, which sees a token and ciphertext, or just a token and badge for a silent update.
//
// What the hub leans on that an instance doesn't have:
// - One process following the event log from memory. Here every instance hears a team's events, so the one that
//   takes the team's lease `push` follows it, from a cursor kept in `push_follow`; the others leave it. A
//   notification is sent once whichever instances see its event. The cursor moves on after each event's pushes, so an
//   instance that dies mid-event leaves that event to the next follower: at worst it reaches a phone twice, never not.
// - The chat messages already pushed, in memory: kept with the cursor.
// - The relay's key sealed to the hub's box key on disk. Here it is sealed to the team's key by the vault.
// - Logging each failure once an hour: per instance, which is all a log line needs.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { AgentKeyInfo, ChatMessage, HubEvent, HumanRequest, PersonId, PersonRef, ProjectRef, PushChats, PushDevice, PushNotify, PushPlatform } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { type Fetched, FetchRefused, fetchSeam, guardedFetch, isPublicAddress, ownName, ownWords } from "../artifacts/fetch.ts";
import { chatStates, openRequests, orderPerson, personCanSee, requestFor, requestForMany } from "../chat/area.ts";
import { newId } from "../keys/index.ts";
import { acquireLease, allowsEverywhere, isHuman, keepingLease, perInstance, releaseLease, type Service, together, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import {
  cut,
  DEFAULT_RELAY,
  defaultHost,
  httpUrl,
  isBase64,
  isLine,
  keptNotify,
  type Notice,
  type NoticeShape,
  noticeOf,
  noticeShape,
  type Outcome,
  outcomeOf,
  PUSH_DEVICES_MAX,
  type PushSwitch,
  payloadJson,
  POLICY_TZ_KEY,
  QUIET_HOURS_KEY,
  quietHours,
  quietUntil,
  readNotify,
  type RelayBadge,
  type RelayPush,
  type RelaySetting,
  refusesBadge,
  relayRequest,
  seal,
  sendable,
  takes,
  zone,
} from "./hub.ts";
import { badge, type BadgeDevice, type Counter } from "./badge.ts";
import { globalValue, type Seams } from "./seams.ts";
import { words } from "../plugs.ts";
import { teamsRunning } from "../plugs/frame.ts";
import { callsAs } from "../plugs/own.ts";
import { serviceLabel } from "../plugs/words.ts";

const SENT_MEMORY = 500;
const WARN_EVERY_MS = 60 * 60 * 1000;
const RELAY_TIMEOUT_MS = 15_000;
/** The relay answers a line of JSON: more is no relay's answer. */
const RELAY_ANSWER_MAX = 64 * 1024;
const RECONNECT_MS = [1000, 3000];
/** Events read at a time, and how long the follower's lease lasts: longer than a page's pushes take. */
const PAGE = 100;
const LEASE = "push";
const LEASE_SECONDS = 120;

type DeviceRow = { device_id: string; platform: string; name: string; created_ms: string; last_sent_ms: string | null; notify: string | null };

function readDevice(row: DeviceRow): PushDevice {
  return {
    createdAt: isoMs(Number(row.created_ms)),
    deviceId: row.device_id,
    ...(row.last_sent_ms === null ? {} : { lastSentAt: isoMs(Number(row.last_sent_ms)) }),
    name: isLine(row.name) ? row.name : "Phone",
    notify: readNotify(row.notify),
    platform: row.platform === "android" ? "android" : "ios",
  };
}

/** The caller's person: phones are a person's, so only a person's own device registers or reads them. */
export function person(caller: AgentKeyInfo): PersonId {
  if (isHuman(caller) && caller.person !== undefined) return caller.person.personId;
  throw new ToolError(
    "forbidden",
    "Phone notifications are a person's: only a person's own paired device registers them.",
    "Pair the phone with the workspace (Pair a phone in the app, or an invite), then register it from the app.",
  );
}

/** A person's devices, oldest first; a phone signed out of the hub isn't listed. */
export async function devices(tx: Tx, who: PersonId): Promise<PushDevice[]> {
  const rows = await tx<DeviceRow[]>`select device_id, platform, name, created_ms, last_sent_ms, notify from push_devices where person_id = ${who}
    and key_id in (select key_id from agent_keys where revoked_ms is null) order by created_ms, n`;
  return rows.map(readDevice);
}

/** The team's relay as set; `fallback` without a key when never set; undefined when pushes are off. */
export async function relay(tx: Tx, fallback: string): Promise<RelaySetting | undefined> {
  const [row] = await tx<{ url: string; key_sealed: string | null }[]>`select url, key_sealed from push_relay where id = 1`;
  if (!row) return { url: fallback };
  if (row.url === "") return undefined;
  return { url: row.url, ...(row.key_sealed === null ? {} : { keySealed: row.key_sealed }) };
}

export type Registered = { device: PushDevice; relay: boolean };

/**
 * Saves a device, or updates the one with that token (moving it to `who`); undefined when they have the most already.
 * Its switches (`notify`) go over the ones that token had, as the hub's `registerDevice`: left out, they stay; a new
 * device has every one on.
 */
export async function register(
  tx: Tx,
  seams: Seams,
  d: { person: PersonId; keyId: string; platform: PushPlatform; token: string; publicKey: Uint8Array; name: string; notify?: PushNotify | undefined; chats?: PushChats },
  now: number,
): Promise<Registered | undefined> {
  // A person's registrations take turns, so two at once don't both take the last place.
  await tx`select 1 from people where person_id = ${d.person} for update`;
  const mine = await devices(tx, d.person);
  const [had] = await tx<{ person_id: string; notify: string | null }[]>`select person_id, notify from push_devices where token = ${d.token}`;
  const known = had?.person_id === d.person;
  if (!known && mine.length >= PUSH_DEVICES_MAX) return undefined;
  const publicKey = Buffer.from(d.publicKey).toString("base64");
  const notify = keptNotify(readNotify(had?.notify ?? null), d.notify);
  const [row] = await tx<DeviceRow[]>`
    insert into push_devices (device_id, person_id, key_id, platform, token, public_key, name, created_ms, notify, chats)
    values (${newId("pd")}, ${d.person}, ${d.keyId}, ${d.platform}, ${d.token}, ${publicKey}, ${d.name}, ${now}, ${notify}, ${d.chats ? JSON.stringify(d.chats) : null})
    on conflict (team_id, token) do update set person_id = excluded.person_id, key_id = excluded.key_id,
      platform = excluded.platform, public_key = excluded.public_key, name = excluded.name, notify = excluded.notify, chats = excluded.chats,
      badge = case when push_devices.key_id = excluded.key_id and push_devices.chats is not null and excluded.chats is not null then push_devices.badge end
    returning device_id, platform, name, created_ms, last_sent_ms, notify`;
  // Start at registration, so the first read or card change after pairing isn't skipped.
  if (d.chats) await followFromNow(tx);
  return { device: readDevice(row as DeviceRow), relay: (await relay(tx, seams.defaultRelay)) !== undefined };
}

/** Follows the events from the newest one, whichever bot's it is, unless they are followed already. */
const followFromNow = (tx: Tx) => forEveryBot(tx, "pushes follow every bot's events", () => tx`insert into push_follow (id, seq) values (1, (select coalesce(max(seq), 0) from events)) on conflict do nothing`.execute());

/** Removes one of `who`'s devices; undefined when they have no such device. */
export async function removeDevice(tx: Tx, who: PersonId, id: string): Promise<PushDevice | undefined> {
  const [row] = await tx<DeviceRow[]>`delete from push_devices where device_id = ${id} and person_id = ${who} returning device_id, platform, name, created_ms, last_sent_ms, notify`;
  return row && readDevice(row);
}

/** A removed person's phones go with them, and their inbox with the answers it still held (the people area's `onPersonRemoved`, in the removal's transaction). */
export async function forgetPerson(tx: Tx, personId: PersonId): Promise<void> {
  await tx`delete from push_devices where person_id = ${personId}`;
  await tx`delete from chat_reads where person_id = ${personId}`;
  await tx`delete from chat_inbox_answers where person_id = ${personId}`;
  await tx`update people set inbox_ms = null, inbox_since_ms = null where person_id = ${personId}`;
}

/** Sets the team's push relay: undefined goes back to the default, an empty URL turns pushes off. */
async function setRelay(tx: Tx, r: RelaySetting | undefined): Promise<void> {
  if (r) {
    await tx`insert into push_relay (id, url, key_sealed) values (1, ${r.url}, ${r.keySealed ?? null})
      on conflict (team_id, id) do update set url = excluded.url, key_sealed = excluded.key_sealed`;
  } else await tx`delete from push_relay`;
}

/**
 * push_relay_set: the URL checked, the key opened from the team's box, trimmed and kept sealed to the team's key. A
 * tool that waits: the relay's name is looked up with no transaction held (a slow nameserver holds no pooled
 * connection), and the setting is kept in one short transaction after.
 */
export async function relaySet(
  at: { team: string; service: Service; caller: AgentKeyInfo },
  seams: Seams,
  input: { url: string; key?: string },
): Promise<{ default: boolean; key: boolean; url?: string }> {
  if (!allowsEverywhere(at.caller, "admin")) {
    throw new ToolError("forbidden", "The push relay is workspace-wide: it needs Admin on every machine.", "Ask an owner or admin of the workspace.");
  }
  const trimmed = input.url.trim().replace(/\/+$/, "");
  let url: string | undefined;
  if (trimmed !== "") {
    if (!httpUrl(trimmed)) {
      throw new ToolError("invalid", `${trimmed} isn't an http(s) URL.`, "Give the relay's address, such as https://push.example.com or http://devbox:4795.");
    }
    // Every post would be refused with a name and password in it (guardedFetch): refused here, where it is typed.
    const typed = new URL(trimmed);
    if (typed.username !== "" || typed.password !== "") {
      throw new ToolError("invalid", "A relay address carries no user name or password.", "Give the relay's address alone; its key goes in key, sealed to the workspace.");
    }
    if (defaultHost(trimmed) && (!trimmed.startsWith("https://") || input.key !== undefined)) {
      throw new ToolError("invalid", `${DEFAULT_RELAY} takes pushes over https, without a key.`, `Set ${DEFAULT_RELAY} without a relay key.`);
    }
    // The relay fleetd runs is under one of its own names; no other address there is a relay.
    if (!defaultHost(trimmed) && ownName(callsAs(at.service), typed.hostname)) {
      throw new ToolError("invalid", ownWords(typed.hostname), "Give the relay's public address, such as https://push.example.com, or set it back to https://push.fleetd.sh.");
    }
    if (!(await publicHost(callsAs(at.service), new URL(trimmed).hostname))) {
      throw new ToolError(
        "invalid",
        `${trimmed} is a private or internal address: ${serviceLabel()} sends pushes only to a relay on the public internet.`,
        "Give the relay's public address, such as https://push.example.com, or set it back to https://push.fleetd.sh.",
      );
    }
    url = trimmed;
  }
  return await at.service.db.transaction(at.team, (tx) => keepRelay({ tx, service: at.service }, seams, url, input.key));
}

/** The checked relay kept: its key, if any, opened from the team's box and sealed to the team's key at rest. */
async function keepRelay(at: { tx: Tx; service: Service }, seams: Seams, url: string | undefined, sentKey: string | undefined): Promise<{ default: boolean; key: boolean; url?: string }> {
  let keySealed: string | undefined;
  if (url !== undefined && sentKey !== undefined) {
    const opened = isBase64(sentKey) ? await seams.openBox(at, new Uint8Array(Buffer.from(sentKey, "base64"))) : undefined;
    let plain: string | undefined;
    try {
      plain = opened ? new TextDecoder("utf-8", { fatal: true }).decode(opened) : undefined;
    } catch {
      plain = undefined;
    }
    const key = plain?.trim();
    if (key === undefined || key === "" || /\s/u.test(key)) {
      throw new ToolError(
        "invalid",
        "The relay key wasn't sealed to this workspace, or is empty.",
        "Seal the relay's key to boxPubKey from hub_info, or run `fleetd push-relay set <url> --relay-key-file <path>`.",
      );
    }
    keySealed = Buffer.from(await seams.seal(at, new TextEncoder().encode(key))).toString("base64");
  }
  let setting: RelaySetting | undefined;
  if (url === undefined) setting = { url: "" };
  else if (url === DEFAULT_RELAY && keySealed === undefined) setting = undefined;
  else setting = { url, ...(keySealed === undefined ? {} : { keySealed }) };
  await setRelay(at.tx, setting);
  const now = await relay(at.tx, seams.defaultRelay);
  return { default: now !== undefined && now.url === DEFAULT_RELAY && now.keySealed === undefined, key: now?.keySealed !== undefined, ...(now === undefined ? {} : { url: now.url }) };
}

// ── who is pushed ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Who an event about `project` (undefined: about no project) is for: a project's, the person who last wrote in its
 * chat, else the team's owner; about no project, the owners and admins.
 */
export async function recipients(tx: Tx, project: ProjectRef | undefined): Promise<PersonId[]> {
  if (!project) {
    const rows = await tx<{ person_id: string }[]>`select person_id from people where role in ('owner', 'admin') and removed_ms is null order by created_ms, person_id`;
    return rows.map((r) => r.person_id);
  }
  const [writer] = await tx<{ p: string }[]>`
    select data #>> '{person,personId}' as p from chat_messages
    where machine_id = ${project.machineId} and project_id = ${project.projectId} and data ->> 'author' = 'human' and data #>> '{person,personId}' is not null
    order by seq desc limit 1`;
  const [owner] = writer ? [] : await tx<{ person_id: string }[]>`select person_id from people where role = 'owner' and removed_ms is null order by created_ms, person_id limit 1`;
  const who = writer?.p ?? owner?.person_id;
  if (who === undefined) return [];
  const on = await tx`select 1 from people where person_id = ${who} and removed_ms is null`;
  return on.length > 0 ? [who] : [];
}

/**
 * Pre-read-mark devices keep counting open requests and chats waiting for a reply.
 * Only what the asker sees: a phone's badge is of its person's bots.
 */
export async function legacyBadge(tx: Tx, clock: Clock, who: PersonId): Promise<number> {
  const [open, projects] = await together(
    openRequests(tx, 1000),
    tx<{ machine_id: string; project_id: string }[]>`
      select p.machine_id, p.project_id from projects p left join project_settings s
        on s.team_id = p.team_id and s.machine_id = p.machine_id and s.project_id = p.project_id
      where s.archived_ms is null order by p.machine_id, p.project_id`,
  );
  if (projects.length === 0) return 0;
  const projectSet = new Set(projects.map((p) => `${p.machine_id}\u0000${p.project_id}`));
  const relevantOpen = open.filter((q) => projectSet.has(`${q.projectRef.machineId}\u0000${q.projectRef.projectId}`));
  const reqForMap = await requestForMany(tx, clock, relevantOpen);
  const reqCountByProject = new Map<string, number>();
  for (const q of relevantOpen) {
    if (reqForMap.get(q.requestId)?.personId === who) {
      const k = `${q.projectRef.machineId}\u0000${q.projectRef.projectId}`;
      reqCountByProject.set(k, (reqCountByProject.get(k) ?? 0) + 1);
    }
  }
  let count = 0;
  const checkWaits: ProjectRef[] = [];
  for (const p of projects) {
    const k = `${p.machine_id}\u0000${p.project_id}`;
    const requests = reqCountByProject.get(k) ?? 0;
    if (requests > 0) count += requests;
    else checkWaits.push({ machineId: p.machine_id, projectId: p.project_id });
  }
  if (checkWaits.length === 0) return count;
  const states = await chatStates(tx, clock, checkWaits);
  const needRecipients: ProjectRef[] = [];
  for (let i = 0; i < checkWaits.length; i++) {
    const s = states[i]!;
    if (!s.needsYou) continue;
    if (s.needsYouFor !== undefined) {
      if (s.needsYouFor.includes(who)) count += 1;
    } else {
      needRecipients.push(checkWaits[i]!);
    }
  }
  if (needRecipients.length === 0) return count;
  // Batch fallback `recipients` across all waiting projects without an explicit `for`.
  const keys = needRecipients.map((r) => ({ m: r.machineId, p: r.projectId }));
  const [writers, ownerRows, activePeople] = await together(
    tx<{ m: string; p: string; who: string }[]>`
      select k.m, k.p, m.who
      from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
      cross join lateral (
        select data #>> '{person,personId}' as who from chat_messages
        where machine_id = k.m and project_id = k.p and data ->> 'author' = 'human' and data #>> '{person,personId}' is not null
        order by seq desc limit 1
      ) m`,
    tx<{ person_id: string }[]>`select person_id from people where role = 'owner' and removed_ms is null order by created_ms, person_id limit 1`,
    tx<{ person_id: string }[]>`select person_id from people where removed_ms is null`,
  );
  const writerBy = new Map(writers.map((w) => [`${w.m}\u0000${w.p}`, w.who]));
  const ownerId = ownerRows[0]?.person_id;
  const present = new Set(activePeople.map((p) => p.person_id));
  for (const r of needRecipients) {
    const target = writerBy.get(`${r.machineId}\u0000${r.projectId}`) ?? ownerId;
    if (target !== undefined && target === who && present.has(target)) count += 1;
  }
  return count;
}

/** `person` while still on the team, else who an event about `project` is for (`recipients`). */
async function forOrRecipients(tx: Tx, person: PersonRef | undefined, project: ProjectRef | undefined): Promise<PersonId[]> {
  if (person && (await tx`select 1 from people where person_id = ${person.personId} and removed_ms is null`).length > 0) return [person.personId];
  return await recipients(tx, project);
}

/**
 * Who a notification is for (the hub's `peopleFor`): a lead message's `for`; a card's person
 * (`requestFor`); a landing's or stop's order's starter, else the owner; anything else, or one whose person left, the
 * project's `recipients`.
 */
async function peopleFor(tx: Tx, clock: Clock, event: HubEvent, shape: NoticeShape, message: ChatMessage | undefined, request: HumanRequest | undefined): Promise<PersonId[]> {
  // A deleted bot's people, read before it went (src/projects/remove.ts), still on the team.
  const told = event.type === "project.erased" ? (event.data as { people?: unknown } | undefined)?.people : undefined;
  if (Array.isArray(told)) {
    const ids = told.filter((p): p is string => typeof p === "string");
    if (ids.length === 0) return [];
    const live = await tx<{ person_id: string }[]>`select person_id from people where person_id = any(${tx.array(ids, "text")}) and removed_ms is null`;
    const kept = new Set(live.map((row) => row.person_id));
    return ids.filter((p) => kept.has(p));
  }
  if (shape.kind === "mention") {
    const told = (event.data as { people?: unknown } | undefined)?.people;
    if (!Array.isArray(told)) return [];
    const out: PersonId[] = [];
    for (const p of told) {
      if (typeof p === "string" && (await personCanSee(tx, p, shape.project))) out.push(p);
    }
    return out;
  }
  if (shape.kind === "message") return await forOrRecipients(tx, message?.for, shape.project);
  if (shape.kind === "approval") return await forOrRecipients(tx, request ? await requestFor(tx, clock, request) : undefined, shape.project);
  const order = (event.data as { workstreamId?: unknown } | undefined)?.workstreamId;
  if (shape.kind === "order" && typeof order === "string") return await forOrRecipients(tx, await orderPerson(tx, order), shape.project);
  return await recipients(tx, shape.project);
}

function preferences(row: { chats: string | null; grants: string }): BadgeDevice | undefined {
  if (row.chats === null) return undefined;
  try {
    const chats = JSON.parse(row.chats) as PushChats;
    if (Array.isArray(chats.muted) && Array.isArray(chats.unread)) return { chats, grants: JSON.parse(row.grants) };
  } catch {
    // An unreadable preference from an import uses the legacy count.
  }
  return undefined;
}

type Target = { prefs?: BadgeDevice; keyId: string; deviceId: string; platform: PushPlatform; token: string; publicKey: Uint8Array };

/**
 * `who`'s devices that may still get notifications: their key not revoked, the person still on the team, and the
 * switch `turnsOff` on for that device; never one on the key `except`.
 */
async function targets(tx: Tx, who: PersonId, turnsOff: PushSwitch, except?: string): Promise<Target[]> {
  const rows = await tx<{ device_id: string; key_id: string; platform: string; token: string; public_key: string; notify: string | null; chats: string | null; grants: string }[]>`
    select d.device_id, d.key_id, d.platform, d.token, d.public_key, d.notify, d.chats, k.grants from push_devices d
    join people p on p.team_id = d.team_id and p.person_id = d.person_id and p.removed_ms is null
    join agent_keys k on k.team_id = d.team_id and k.key_id = d.key_id and k.revoked_ms is null
    where d.person_id = ${who} and d.key_id is distinct from ${except ?? null} order by d.created_ms, d.n`;
  return rows.flatMap((r) => {
    if (!takes(readNotify(r.notify), turnsOff)) return [];
    const key = Buffer.from(r.public_key, "base64");
    if (key.length !== 32) return [];
    return [{ prefs: preferences(r), keyId: r.key_id, deviceId: r.device_id, platform: r.platform === "android" ? "android" : "ios", token: r.token, publicKey: new Uint8Array(key) }];
  });
}

// ── the loop ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Each failure logged, and when: per instance, which is all a log line needs. */
const warned = perInstance(() => new Map<string, number>());
function warnOnce(service: Service, why: string): void {
  const seen = warned(service);
  const now = service.clock.now();
  for (const [k, at] of seen) if (now - at >= WARN_EVERY_MS) seen.delete(k);
  if (seen.has(why)) return;
  console.warn(`push: ${why}`);
  seen.set(why, now);
}

/**
 * Posts one sealed notification to the relay, with its key when it has one. The relay's address is one a team typed,
 * so it goes through `guardedFetch`: a private or metadata address, or a redirect, is refused rather than followed.
 */
async function post(service: Service, team: string, relayUrl: string, key: string | undefined, push: RelayPush | RelayBadge): Promise<Outcome & { retryable?: boolean }> {
  const { url, init } = relayRequest(relayUrl, key, push);
  const waits = [...RECONNECT_MS];
  let answer: Fetched;
  for (;;) {
    try {
      answer = await guardedFetch(callsAs(service), url, {
        team,
        // The relay fleetd runs is one of its own names, which a typed address may never be.
        ...(defaultHost(url) ? { reach: new URL(url).hostname } : {}),
        method: "POST",
        headers: init.headers as Record<string, string>,
        body: init.body as string,
        timeoutMs: RELAY_TIMEOUT_MS,
        maxBytes: RELAY_ANSWER_MAX,
      });
      break;
    } catch (error) {
      const wait = waits.shift();
      // The hub posts again only when nothing took the connection; a refused address is refused each time.
      if (wait === undefined || !(error instanceof FetchRefused) || error.reason !== "unreachable") {
        const retryable = error instanceof FetchRefused && (error.reason === "unreachable" || error.reason === "timeout");
        return { kind: "failed", why: `the relay can't be reached: ${(error as Error).message}`, retryable };
      }
      await Bun.sleep(wait);
    }
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(answer.body));
  } catch {
    body = undefined;
  }
  const { status } = answer;
  const outcome = outcomeOf({ status, statusText: "", ok: status >= 200 && status < 300 }, body);
  return { ...outcome, retryable: status === 408 || status === 429 || status >= 500 };
}

/** Whether every address `host` names is a public one: a relay inside the service's own network is refused. */
async function publicHost(service: Service, host: string): Promise<boolean> {
  const seam = fetchSeam(service);
  const bare = host.replace(/^\[|\]$/g, "");
  let found: string[];
  if (isIP(bare)) found = [bare];
  else {
    try {
      found = seam.resolve ? await seam.resolve(bare) : (await lookup(bare, { all: true, verbatim: true })).map((f) => f.address);
    } catch {
      // A name that doesn't resolve now is kept: each post checks it again.
      return true;
    }
  }
  return found.every((address) => isPublicAddress(address) || seam.allow?.(address) === true);
}

/** The longest device name a new-device notice shows. */
const DEVICE_NAME_MAX = 40;

/**
 * A person key minted at /pair (`key.paired`, which every sign-in, accepted invite and paired phone ends in): a notice
 * to that person's other devices, never to the new one, so each new sign-in is seen, and can be revoked under Devices, where the new key is listed and where a tap
 * on the notice opens (`route`, for the team its `hub` names). Every new key
 * tells, a re-sign-in of the same device too: only the device name says which device it is, and that is the
 * caller's to choose. The name is the caller's, so it is flattened and capped; the payload is sealed as any.
 */
function newDevice(event: HubEvent, hubUrl: string, quietNow: boolean): { notice: Notice; keyId: string } | undefined {
  if (event.type !== "key.paired") return undefined;
  const data = event.data as { keyId?: unknown; deviceName?: unknown; personId?: unknown } | undefined;
  if (typeof data?.personId !== "string" || typeof data.keyId !== "string") return undefined;
  // Control and format characters (a right-to-left override, say) could make the name read as another.
  const plain = typeof data.deviceName === "string" ? data.deviceName.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
  const name = plain === "" ? "A device" : cut(plain, DEVICE_NAME_MAX);
  const team = new URL(hubUrl).hostname.split(".")[0] as string;
  return {
    keyId: data.keyId,
    notice: {
      payload: {
        v: 1,
        kind: "alert",
        title: "New sign-in",
        body: `${name} signed in to ${team} as you. If it wasn't you, revoke it under Devices.`,
        hub: hubUrl,
        route: "devices",
        ...(quietNow ? { quiet: true as const } : {}),
        at: event.at,
      },
      people: [data.personId],
      // An alert, so the switch the hub gives alerts (`switchOf`): a phone with it off doesn't get it.
      turnsOff: "needsMe",
    },
  };
}

/** One event's pushes, made in the team's transaction: per person, the payload and the devices it goes to. */
type Planned = { seq: number; messageId?: string; sends: { person: PersonId; push: RelayPush; deviceId: string; keyId: string; badge?: number }[]; per: Map<PersonId, number> };

/** A notice's title and body as a person's lock screen shows them: fleetd's words, or an agent's ask, sanitized
 * through the `words` plug whatever the stored line they come from holds. A lead's or an agent's chat message
 * (`theirs`) keeps its words as written. */
const said = (notice: Notice, theirs: boolean): Notice =>
  theirs ? notice : { ...notice, payload: { ...notice.payload, title: words().line(notice.payload.title), body: words().line(notice.payload.body) } };

async function plan(tx: Tx, clock: Clock, seams: Seams, event: HubEvent, notice: Notice, except?: string): Promise<Planned> {
  const sends: Planned["sends"] = [];
  const per = new Map<PersonId, number>();
  for (const who of notice.people) {
    const mine = await targets(tx, who, notice.turnsOff, except);
    per.set(who, mine.length);
    let current: Counter | undefined;
    let legacy: number | undefined;
    try {
      if (mine.some((t) => t.prefs)) current = await badge(tx, who);
      if (mine.some((t) => !t.prefs)) legacy = await seams.badge(tx, clock, who);
    } catch (error) {
      console.warn(`push: badge not counted: ${(error as Error).message}`);
    }
    for (const t of mine) {
      const count = t.prefs ? current?.(t.prefs) : legacy;
      const plainJson = payloadJson({ ...notice.payload, ...(count === undefined ? {} : { badge: count }) });
      sends.push({
        person: who,
        deviceId: t.deviceId,
        keyId: t.keyId,
        badge: t.prefs ? count : undefined,
        push: { platform: t.platform, token: t.token, ciphertext: Buffer.from(seal(t.publicKey, plainJson)).toString("base64"), ...(notice.collapse === undefined ? {} : { collapseKey: notice.collapse }) },
      });
    }
  }
  return { seq: event.seq, ...(notice.payload.messageId === undefined ? {} : { messageId: notice.payload.messageId }), sends, per };
}

export const BADGES = "automations.badges";

// A read is private to one person. A settled card may have waited on any of the team's admins.
type Refresh = Record<string, true>;
function refreshFor(events: HubEvent[]): Refresh {
  const who: Refresh = {};
  for (const event of events) {
    if (event.type === "chat.reads" || event.type === "chat.sections") {
      const person = (event.data as { personId?: string } | undefined)?.personId;
      if (person) who[person] = true;
    } else if (
      event.type === "chat.waiting" || event.type === "request.updated" || event.type === "people.changed" ||
      event.type === "project.settings" || event.type === "project.added" || event.type === "project.removed" ||
      event.type === "project.erased" || event.type === "machine.removed"
    ) {
      who["*"] = true;
    } else if (event.type === "chat.message") {
      // A teammate's reply and a phone with alerts off have no notification to carry the rise.
      if ((event.data as { state?: string } | undefined)?.state !== "streaming") who["*"] = true;
    }
  }
  return who;
}

/** Fold new readers into the queued job until an instance claims it. A change while it sends
 * starts the next burst. Nothing runs periodically for an idle team. */
export async function queueBadges(tx: Tx, who: Refresh) {
  if (!Object.keys(who).length) return;
  await tx`with pending as (
      update jobs set data = data || ${who}::jsonb where kind = ${BADGES} and leased_until is null returning 1
    )
    insert into jobs (kind, due_at, data)
    select ${BADGES}, now() + interval '3 seconds', ${who}::jsonb
    where not exists (select 1 from pending)
      and exists (select 1 from push_devices where chats is not null)`;
}

const unsupported = perInstance(() => new Map<string, number>());

/** Serialize silent updates with ordinary pushes so a late notification can't put back
 * the old number. No transaction waits on the relay. */
export async function refreshBadges(service: Service, team: string, seams: Seams, who: Refresh, attempt: number): Promise<void> {
  const holder = `${service.instance.id}/${crypto.randomUUID()}`;
  const acquired = await service.db.transaction(team, async (tx) => {
    if (await acquireLease(tx, LEASE, holder, LEASE_SECONDS)) return true;
    await queueBadges(tx, who);
    return false;
  });
  if (!acquired) return;
  try {
    await keepingLease(service, team, LEASE, holder, LEASE_SECONDS, () => sendBadges(service, team, seams, who, attempt));
  } finally {
    await service.db.transaction(team, (tx) => releaseLease(tx, LEASE, holder));
    // Catch notices which arrived while we held the lease.
    await follow(service, team, seams);
  }
}

async function sendBadges(service: Service, team: string, seams: Seams, who: Refresh, attempt: number) {
  const next = await service.db.transaction(team, async (tx) => {
    const relay = await pushRelay(tx, service, seams);
    if (!relay) return;
    const rows = await tx<{ person_id: string; device_id: string; key_id: string; token: string; platform: PushPlatform; public_key: string; chats: string; grants: string; badge: string | null }[]>`
      select d.person_id, d.device_id, d.key_id, d.token, d.platform, d.public_key, d.chats, k.grants, d.badge
      from push_devices d join agent_keys k on k.team_id = d.team_id and k.key_id = d.key_id and k.person_id = d.person_id
      join people p on p.team_id = d.team_id and p.person_id = d.person_id
      where d.chats is not null and k.revoked_ms is null and p.removed_ms is null
        and (${who}::jsonb ? d.person_id or ${!!who["*"]})
      order by d.person_id`;
    const sends = [];
    const counters = new Map<PersonId, Counter>();
    for (const row of rows) {
      const prefs = preferences(row);
      if (!prefs) continue;
      const counter = counters.get(row.person_id) ?? await badge(tx, row.person_id);
      counters.set(row.person_id, counter);
      const count = counter(prefs);
      if (row.badge === null || count !== Number(row.badge)) sends.push({ row, count });
    }
    return { relay, sends };
  });
  if (!next) return;
  const hub = next.sends.some(({ row }) => row.platform === "android") ? await service.hubUrl(team) : "";
  let retry = false;
  for (const { row, count } of next.sends) {
    const { url, key } = next.relay;
    let push: RelayPush | RelayBadge;
    if (row.platform === "ios") {
      if ((unsupported(service).get(url) ?? 0) > service.clock.now()) continue;
      push = { platform: "ios", token: row.token, badge: count };
    } else {
      const publicKey = Buffer.from(row.public_key, "base64");
      if (publicKey.length !== 32) continue;
      const plain = payloadJson({ v: 1, kind: "badge", title: "", body: "", hub, badge: count, at: isoMs(service.clock.now()) });
      push = { platform: "android", token: row.token, quiet: true, collapseKey: "badge", ciphertext: Buffer.from(seal(publicKey, plain)).toString("base64") };
    }
    const outcome = await post(service, team, url, key, push);
    if (row.platform === "ios" && refusesBadge(outcome)) {
      unsupported(service).set(url, service.clock.now() + WARN_EVERY_MS);
      continue;
    }
    // Only a regular notification's dead-token checks can remove a device.
    if (outcome.kind === "failed") {
      warnOnce(service, outcome.why);
      if (outcome.retryable) retry = true;
    }
    if (outcome.kind !== "sent") continue;
    await service.db.transaction(team, async (tx) => {
      await tx`update push_devices set badge = ${count}
        where device_id = ${row.device_id} and key_id = ${row.key_id} and chats is not null`;
    });
  }
  // The job backs off for one then two minutes. Each try recomputes current counts
  // and skips devices that already got theirs, even when another instance takes it.
  if (retry && attempt < 3) throw new Error("Temporary relay failure sending a badge");
}

type Page = { relay: { url: string; key?: string } | undefined; planned: Planned[]; cursor: number; more: boolean };
type Batch = { sent: string[]; events: HubEvent[]; last: number; more: boolean };

async function batchAfterCursor(tx: Tx): Promise<Batch | undefined> {
  const [follow] = await tx<{ seq: string; sent: string[] }[]>`select seq, sent from push_follow where id = 1`;
  if (!follow) {
    await followFromNow(tx);
    return undefined;
  }
  const cursor = Number(follow.seq);
  const rows = await tx<{ seq: string; data: Omit<HubEvent, "seq"> }[]>`select seq, data from events where seq > ${cursor} order by seq limit ${PAGE + 1}`;
  if (!rows.length) return undefined;
  const events = rows.slice(0, PAGE).map((row) => ({ ...row.data, seq: Number(row.seq) }) as HubEvent);
  await queueBadges(tx, refreshFor(events));
  return { sent: follow.sent, events, last: events.at(-1)!.seq, more: rows.length > PAGE };
}

async function pushRelay(tx: Tx, service: Service, seams: Seams): Promise<Page["relay"]> {
  const r = await relay(tx, seams.defaultRelay);
  if (!r) return undefined;
  const ok = sendable(r);
  if ("error" in ok) {
    warnOnce(service, ok.error);
    return undefined;
  }
  let key: string | undefined;
  if (ok.key !== undefined) {
    try {
      const opened = await seams.open({ tx, service }, new Uint8Array(Buffer.from(ok.key, "base64")));
      key = opened ? new TextDecoder("utf-8", { fatal: true }).decode(opened) : undefined;
    } catch {
      key = undefined;
    }
    if (key === undefined) {
      warnOnce(service, "the push relay's key can't be opened with this workspace's key: set it again with push_relay_set");
      return undefined;
    }
  }
  return { url: r.url, key };
}

/** Reads the events after the cursor and plans their pushes; starts the cursor at the log's head the first time. */
async function readPage(service: Service, team: string, seams: Seams, first?: Batch): Promise<Page | undefined> {
  return await service.db.transaction(team, async (tx) => {
    const batch = first ?? await batchAfterCursor(tx);
    if (!batch) return undefined;
    const { events, last, more } = batch;
    const destination = await pushRelay(tx, service, seams);
    if (!destination) return { relay: undefined, planned: [], cursor: last, more };
    const sent = new Set(batch.sent);
    const globals = new Map<string, string | undefined>();
    for (const k of [POLICY_TZ_KEY, QUIET_HOURS_KEY]) globals.set(k, await globalValue(tx, k));
    // No quiet hours until the team's `policy.tz` names a zone, as for fleetd_status's `notify`: the
    // service has no machine's zone to fall back to as the hub does.
    const named = globals.get(POLICY_TZ_KEY);
    const tz = named === undefined ? undefined : zone(named);
    const quietNow = tz !== undefined && quietUntil(service.clock.now(), tz, quietHours(globals.get(QUIET_HOURS_KEY))) !== undefined;
    const hubUrl = await service.hubUrl(team);
    const planned: Planned[] = [];
    for (const event of events) {
      const signedIn = newDevice(event, hubUrl, quietNow);
      if (signedIn) {
        planned.push(await plan(tx, service.clock, seams, event, said(signedIn.notice, false), signedIn.keyId));
        continue;
      }
      const shape = noticeShape(event);
      if (!shape) continue;
      const message = shape.kind === "message" ? (shape.message ?? (shape.seq === undefined ? undefined : await seams.chatMessageAt(tx, shape.project, shape.seq))) : undefined;
      const request = shape.kind === "approval" ? await seams.openRequest(tx, shape.requestId) : undefined;
      const title = shape.project ? await seams.projectTitle(tx, shape.project) : undefined;
      const people = await peopleFor(tx, service.clock, event, shape, message, request);
      const notice = noticeOf(event, shape, { ...(message ? { message } : {}), ...(request ? { request } : {}), people, ...(title === undefined ? {} : { title }), quietNow, hubUrl });
      if (!notice) continue;
      if (notice.payload.messageId !== undefined && sent.has(notice.payload.messageId)) continue;
      if (notice.payload.messageId !== undefined) sent.add(notice.payload.messageId);
      planned.push(await plan(tx, service.clock, seams, event, said(notice, shape.kind === "mention" || message?.author === "lead" || message?.author === "agent")));
    }
    return { relay: destination, planned, cursor: last, more };
  });
}

type Delivery = [deviceId: string, outcome: Outcome, person: PersonId, keyId: string, count?: number];

/** After one event's pushes: the cursor past it, the devices' last send, a dead token's device gone. */
async function record(service: Service, team: string, seq: number, messageId: string | undefined, outcomes: Delivery[]): Promise<void> {
  const now = service.clock.now();
  await service.db.transaction(team, async (tx) => {
    for (const [deviceId, outcome, , keyId, count] of outcomes) {
      if (outcome.kind === "sent") await tx`update push_devices set last_sent_ms = ${now}, badge = ${count ?? null}
        where device_id = ${deviceId} and key_id = ${keyId}`;
      else if (outcome.kind === "dead") await tx`delete from push_devices where device_id = ${deviceId} and key_id = ${keyId}`;
    }
    if (messageId === undefined) await tx`update push_follow set seq = greatest(seq, ${seq}) where id = 1`;
    else {
      await tx`update push_follow set seq = greatest(seq, ${seq}),
        sent = (select coalesce(jsonb_agg(m), '[]') from (select m from jsonb_array_elements(sent || jsonb_build_array(${messageId}::text)) as m
          offset greatest(jsonb_array_length(sent) + 1 - ${SENT_MEMORY}, 0)) kept) where id = 1`;
    }
  });
}

/** Per team: a `follow` already running on this instance, and whether another wake arrived meanwhile. */
const activeFollows = perInstance(() => new Map<string, { again: boolean; done: Promise<number> }>());

/**
 * Sends the notifications of the team's events after its cursor, if this instance holds the team's push lease;
 * another that holds it does it instead. Answers how many pushes the relay was asked for.
 */
export async function follow(service: Service, team: string, seams: Seams): Promise<number> {
  const active = activeFollows(service);
  const existing = active.get(team);
  if (existing) {
    existing.again = true;
    return await existing.done;
  }
  const state = { again: true, done: Promise.resolve(0) };
  const run = (async () => {
    let total = 0;
    try {
      while (state.again) {
        state.again = false;
        total += await followOnce(service, team, seams);
      }
      return total;
    } finally {
      active.delete(team);
    }
  })();
  state.done = run;
  active.set(team, state);
  return await run;
}

async function takePage(tx: Tx, holder: string): Promise<Batch | undefined> {
  // A team without phones has nothing to push: its cursor keeps up with the log in one statement, so the first phone
  // it registers isn't sent what happened before.
  const [check] = await tx<{ needed: boolean }[]>`
    with has as (select 1 from push_devices limit 1),
         up as (
           insert into push_follow (id, seq)
           select 1, coalesce((select max(seq) from events), 0)
           where not exists (select 1 from has)
           on conflict (team_id, id) do update set seq = greatest(push_follow.seq, excluded.seq)
         )
    select exists (select 1 from has) and not exists (
      select 1 from push_follow where id = 1 and seq >= coalesce((select max(seq) from events), 0)
    ) as needed`;
  if (!check?.needed || !(await acquireLease(tx, LEASE, holder, LEASE_SECONDS))) return undefined;
  const batch = await batchAfterCursor(tx);
  if (batch) {
    if (batch.more || batch.events.some((event) => event.type === "key.paired" || noticeShape(event))) return batch;
    await tx`update push_follow set seq = greatest(seq, ${batch.last}) where id = 1`;
  }
  await releaseLease(tx, LEASE, holder);
  return undefined;
}

async function followOnce(service: Service, team: string, seams: Seams): Promise<number> {
  // A holder per call: two follows on one instance (its notice and the slow re-read) take turns too.
  const holder = `${service.instance.id}/${crypto.randomUUID()}`;
  let posted = 0;
  for (;;) {
    let first = await service.db.transaction(team, (tx) => takePage(tx, holder));
    if (!first) return posted;
    try {
      for (;;) {
        const page = await readPage(service, team, seams, first);
        first = undefined;
        if (!page) break;
        for (const p of page.planned) {
          const outcomes: Delivery[] = [];
          for (const s of p.sends) {
            outcomes.push([s.deviceId, page.relay ? await post(service, team, page.relay.url, page.relay.key, s.push) : { kind: "failed", why: "no relay" }, s.person, s.keyId, s.badge]);
            posted++;
          }
          // A relay set up wrong answers every token dead: one notification never drops most of a person's phones.
          for (const [who, n] of p.per) {
            const theirs = outcomes.filter(([, , person]) => person === who);
            const dead = theirs.filter(([, o]) => o.kind === "dead").length;
            if (dead * 2 > n) {
              const why =
                `the push relay says ${dead} of ${who}'s ${n} phones are gone at once: kept them, as a relay set ` +
                "up wrong (APNs environment or bundle id, Firebase project) is the likelier cause; check its log";
              for (const o of theirs) if (o[1].kind === "dead") o[1] = { kind: "failed", why };
            }
          }
          for (const [, o] of outcomes) if (o.kind === "failed") warnOnce(service, o.why);
          await record(service, team, p.seq, p.messageId, outcomes);
          await service.db.transaction(team, (tx) => acquireLease(tx, LEASE, holder, LEASE_SECONDS));
        }
        await record(service, team, page.cursor, undefined, []);
        if (!page.more) break;
      }
    } finally {
      await service.db.transaction(team, (tx) => releaseLease(tx, LEASE, holder)).catch(() => {});
    }
    // An event that came while this instance held the lease woke the others for nothing: look once more.
  }
}

/** The follows an instance's notices started and that haven't ended (`followsSettled`). */
const following = perInstance(() => new Set<Promise<void>>());

/** Runs `work` (a follow a notice starts, which handles its own failure) off the caller, kept until it ends. */
export function followInBackground(service: Service, work: () => Promise<void>): void {
  const running = following(service);
  const one: Promise<void> = work().finally(() => running.delete(one));
  running.add(one);
}

/** Waits until every follow this instance's notices started has ended, those started meanwhile too. */
export async function followsSettled(service: Service): Promise<void> {
  for (const running = following(service); running.size > 0; ) await Promise.all(running);
}

/**
 * The awake teams whose follower is behind, when a notice may have been lost (the instance's 30 s re-read): an idle
 * team is looked into once it wakes (`fleetd_push_behind_of`).
 */
export async function behind(service: Service): Promise<string[]> {
  const rows = await service.db.sql<{ team: string }[]>`select fleetd_push_behind_of(array(${teamsRunning(service.db.sql)})) as team`;
  return rows.map((r) => r.team);
}
