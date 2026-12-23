// Phone notifications, end-to-end encrypted (D218), as crates/fleetd/src/hub/push/mod.rs sends them. Each person
// registers their phones (`push_devices`: a push token and an X25519 public key). `run` follows the event log and,
// for what needs a person (an event with `attention`, a lead's final chat message, an order that landed or stopped),
// seals a payload to each of that person's devices whose switch for it is on (a phone's own `notify`: needsMe, finished,
// machineOffline) and posts it to the hub's push relay. The relay sees a token and
// ciphertext, never the content. A token the relay reports dead is dropped, unless one notification would drop more
// than half of a person's phones that way. Each failure is logged once an hour at most.
import type { Database } from "bun:sqlite";
import type {
  AgentKeyInfo,
  ChatMessage,
  HubEvent,
  HumanRequest,
  PersonId,
  PersonRef,
  ProjectRef,
  PushChats,
  PushDevice,
  PushNotify,
  PushPlatform,
} from "../../shared/contracts.ts";
import { openSealed, seal as sealBox } from "../../shared/sealed_box.ts";
import type { Hub } from "../api/hub.ts";
import { hubZone, POLICY_TZ_KEY, QUIET_HOURS_KEY, type QuietHours, quietHours } from "../attention/index.ts";
import { readRequest, Requests } from "../approvals/store.ts";
import { allows, info, type KeyRow } from "../auth/index.ts";
import { base32 } from "../auth/nodes.ts";
import { boxKey } from "../auth/box_key.ts";
import { chat } from "../chat/index.ts";
import { waiters, waitsFor } from "../chat/rules.ts";
import { readStored } from "../chat/stored_answers.ts";
import { orderPerson, requestFor } from "../chat/whom.ts";
import { ownerOn } from "../people/store.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import {
  DEFAULT_RELAY,
  isLine,
  type Notice,
  keptNotify,
  type NoticeShape,
  noticeOf,
  noticeShape,
  type Outcome,
  outcomeOf,
  payloadJson,
  type PushSwitch,
  readNotify,
  refusesBadge,
  type RelayBadge,
  type RelayPush,
  relayRequest,
  type RelaySetting,
  sendable,
  takes,
} from "./payload.ts";
import { iconNumbers, keptChats, readChats } from "./unseen.ts";

export {
  approvalNotice,
  cut,
  DEFAULT_RELAY,
  defaultHost,
  type Notice,
  type Outcome,
  payloadJson,
  plain,
  PUSH_DEVICES_MAX,
  PUSH_PAYLOAD_MAX,
  type PushCategory,
  type PushKind,
  type PushPayload,
  type PushSwitch,
  type RelayPush,
  type RelaySetting,
  sendable,
  shownWhole,
} from "./payload.ts";

/** Chat messages already sent, so a final message announced again isn't sent twice. */
const SENT_MEMORY = 500;
/** How long a failure logged stays quiet. */
const WARN_EVERY_MS = 60 * 60 * 1000;
const RELAY_TIMEOUT_MS = 15_000;
const NUMBER_WAIT_MS = 3000;
/** How long a relay that takes no numbers on their own is left alone. */
const NO_NUMBERS_FOR_MS = 60 * 60 * 1000;
/** Maximum concurrent HTTP requests from one `step()` to the push relay. */
const PUSH_CONCURRENCY = 32;
/** How many of the latest lead and people's messages a question may still wait in (matches `chat/index.ts`). */
const CHAT_WAIT_WINDOW = 100;
/** The waits before posting again a push that never reached the relay (no connection). */
const RECONNECT_MS = [1000, 3000];

const B64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** A device's id: "pd_" and 8 base32 characters. */
const newId = () => `pd_${base32(crypto.getRandomValues(new Uint8Array(5)))}`;

const COLUMNS = "device_id, platform, name, created_ms, last_sent_ms, notify";

type DeviceRow = { device_id: string; platform: string; name: string; created_ms: number; last_sent_ms: number | null; notify: string | null };

function readDevice(row: DeviceRow): PushDevice {
  return {
    createdAt: isoMs(row.created_ms),
    deviceId: row.device_id,
    ...(row.last_sent_ms === null ? {} : { lastSentAt: isoMs(row.last_sent_ms) }),
    name: isLine(row.name) ? row.name : "Phone",
    notify: readNotify(row.notify),
    platform: row.platform === "android" ? "android" : "ios",
  };
}

export type NewDevice = {
  person: PersonId;
  keyId: string;
  platform: PushPlatform;
  token: string;
  publicKey: Uint8Array;
  name: string;
  /** Its notification switches; absent keeps the ones it had (every one on for a new device). */
  notify?: PushNotify | undefined;
  /** What it muted and marked unread by hand; absent, its app is from before the read marks. */
  chats?: PushChats | undefined;
};

/** Saves a device, or updates the one with that token (moving it to `person`). One paired anew has an icon nobody has set. */
export function register(c: Database, d: NewDevice, atMs: number): PushDevice {
  const had = c.query<{ notify: string | null }, [string]>("SELECT notify FROM push_devices WHERE token = ?").get(d.token);
  const notify = keptNotify(readNotify(had?.notify ?? null), d.notify);
  c.query(
    `INSERT INTO push_devices (device_id, person_id, key_id, platform, token, public_key, name, created_ms, notify, chats)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (token) DO UPDATE SET person_id = excluded.person_id, key_id = excluded.key_id,
       platform = excluded.platform, public_key = excluded.public_key, name = excluded.name, notify = excluded.notify, chats = excluded.chats,
       badge = CASE WHEN push_devices.key_id = excluded.key_id THEN push_devices.badge END`,
  ).run(newId(), d.person, d.keyId, d.platform, d.token, B64(d.publicKey), d.name, atMs, notify, keptChats(d.chats));
  return readDevice(c.query<DeviceRow, [string]>(`SELECT ${COLUMNS} FROM push_devices WHERE token = ?`).get(d.token) as DeviceRow);
}

/** A person's devices, oldest first; a phone signed out of the hub isn't listed. */
export const list = (c: Database, person: PersonId): PushDevice[] =>
  c
    .query<DeviceRow, [string]>(
      `SELECT d.device_id, d.platform, d.name, d.created_ms, d.last_sent_ms, d.notify
       FROM push_devices d
       JOIN agent_keys k ON k.key_id = d.key_id AND k.revoked_ms IS NULL
       WHERE d.person_id = ?
       ORDER BY d.created_ms, d.rowid`,
    )
    .all(person)
    .map(readDevice);

/** Removes one of `person`'s devices; undefined when they have no such device. */
export function remove(c: Database, person: PersonId, id: string): PushDevice | undefined {
  const row = c
    .query<DeviceRow, [string, string]>(`SELECT ${COLUMNS} FROM push_devices WHERE device_id = ? AND person_id = ?`)
    .get(id, person);
  if (!row) return undefined;
  c.query("DELETE FROM push_devices WHERE device_id = ?").run(id);
  return readDevice(row);
}

/**
 * The hub's push relay as set; `fallback` (normally DEFAULT_RELAY) without a key when never set; undefined when pushes
 * are turned off (a row with an empty URL).
 */
export function relay(c: Database, fallback: string): RelaySetting | undefined {
  const row = c.query<{ url: string; key_sealed: string | null }, []>("SELECT url, key_sealed FROM push_relay WHERE id = 1").get();
  if (!row) return { url: fallback };
  if (row.url === "") return undefined;
  return { url: row.url, ...(row.key_sealed === null ? {} : { keySealed: row.key_sealed }) };
}

/** Sets the hub's push relay: undefined goes back to DEFAULT_RELAY, an empty URL turns pushes off. */
export function setRelay(c: Database, r: RelaySetting | undefined): void {
  if (r) {
    c.query(
      `INSERT INTO push_relay (id, url, key_sealed) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET url = excluded.url, key_sealed = excluded.key_sealed`,
    ).run(r.url, r.keySealed ?? null);
  } else c.query("DELETE FROM push_relay").run();
}

/** A device a notification goes to. */
export type Target = { deviceId: string; platform: PushPlatform; token: string; publicKey: Uint8Array };

type StoredTarget = Target & {
  person: PersonId;
  notify: PushNotify;
  /**
   * Its number is counted by the apps' rule (unseen.ts); absent: `badges`, for an older app. `shows`: the number the
   * last push that reached it carried; absent once its app may show another.
   */
  icon?: { key: AgentKeyInfo; chats: PushChats; shows?: number };
};

function targetsMany(c: Database, people: readonly PersonId[]): Map<PersonId, StoredTarget[]> {
  const out = new Map<PersonId, StoredTarget[]>();
  if (people.length === 0) return out;
  const rows = c
    .query<
      KeyRow & { person_id: string; device_id: string; platform: string; token: string; public_key: string; notify: string | null; chats: string | null; badge: number | null },
      [string]
    >(
      `SELECT d.person_id, d.device_id, d.platform, d.token, d.public_key, d.notify, d.chats, d.badge,
         k.key_id, k.name, k.kind, k.prefix, k.grants, k.created_ms, k.last_used_ms, k.revoked_ms,
         p.name AS person_name, p.role AS person_role, 0 AS person_removed
       FROM push_devices d
       JOIN people p ON p.person_id = d.person_id AND p.removed_ms IS NULL
       JOIN agent_keys k ON k.key_id = d.key_id AND k.revoked_ms IS NULL
       WHERE d.person_id IN (SELECT value FROM json_each(?))
       ORDER BY d.created_ms, d.rowid`,
    )
    .all(JSON.stringify(people));
  for (const r of rows) {
    const key = Buffer.from(r.public_key, "base64");
    if (key.length !== 32) continue;
    const chats = readChats(r.chats);
    const item: StoredTarget = {
      person: r.person_id,
      deviceId: r.device_id,
      platform: r.platform === "android" ? "android" : "ios",
      token: r.token,
      publicKey: new Uint8Array(key),
      notify: readNotify(r.notify),
      ...(chats === undefined ? {} : { icon: { key: info(r), chats, ...(r.badge === null ? {} : { shows: r.badge }) } }),
    };
    const list = out.get(r.person_id);
    if (list) list.push(item);
    else out.set(r.person_id, [item]);
  }
  return out;
}

/** Seals `plain` to a device's X25519 public key: a libsodium sealed box, standard base64. */
export const seal = (publicKey: Uint8Array, plain: Uint8Array) => B64(sealBox(publicKey, plain));

/** Cached chat wait state per project, keyed by `temp.chat_versions` so any SQLite chat write invalidates it. */
type BadgeChatEntry = {
  version: number | null;
  waitingNoHeld: (PersonId | undefined)[];
  hasHeld: boolean;
  /** Lazily populated last human writer (`undefined` = not queried yet, `null` = none). */
  lastHumanWriter?: PersonId | null;
};

type BadgeCacheState = {
  chat: Map<string, BadgeChatEntry>;
  reqFor: Map<number, PersonId | null>;
  reqForEventSeq: number;
  reqForPeopleSig: string;
};

function badgeCache(hub: Hub): BadgeCacheState {
  return hub.area("push_badge_cache", (h) => {
    // Ensure `temp.chat_versions` and its triggers exist on `chat_messages` when writable.
    chat(h);
    const state: BadgeCacheState = {
      chat: new Map<string, BadgeChatEntry>(),
      reqFor: new Map<number, PersonId | null>(),
      reqForEventSeq: -1,
      reqForPeopleSig: "",
    };
    events(h).onOthers((got) => {
      state.reqFor.clear();
      state.reqForEventSeq = -1;
      if (got.some((e) => e.type === "chat.message" || e.type === "people.changed")) state.chat.clear();
    });
    return state;
  });
}

const mayContainQuestion = (raw: string) => raw.includes("?") || raw.includes('"ask"') || raw.includes("\\u");

function hasUntargetedHuman(rows: readonly { data: string }[]): boolean {
  for (let i = rows.length - 1; i >= 0; i--) {
    const raw = rows[i]!.data;
    if (!raw.includes('"human"') && !raw.includes("\\u")) continue;
    try {
      const m = JSON.parse(raw) as { author?: string; replyTo?: unknown };
      if (m.author === "human" && !m.replyTo) return true;
    } catch {}
  }
  return false;
}

function askedMessages(c: Database, r: ProjectRef): ChatMessage[] {
  const tail = c
    .query<{ seq: number; data: string }, [string, string, number]>(
      `SELECT seq, data FROM (SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
       AND json_extract(data, '$.author') IN ('lead', 'human') AND json_extract(data, '$.history') IS NULL
       ORDER BY seq DESC LIMIT ?3) ORDER BY seq`,
    )
    .all(r.machineId, r.projectId, CHAT_WAIT_WINDOW);
  let rows = tail;
  const first = tail[0]?.seq;
  if (first !== undefined && tail.length === CHAT_WAIT_WINDOW && !hasUntargetedHuman(tail)) {
    const earlier = c
      .query<{ seq: number; data: string }, [string, string, number]>(
        `SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq < ?3
         AND seq > (SELECT COALESCE(MAX(seq), 0) FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
           AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL
           AND json_extract(data, '$.replyTo') IS NULL)
         AND json_extract(data, '$.author') IN ('lead', 'human') AND json_extract(data, '$.history') IS NULL
         ORDER BY seq`,
      )
      .all(r.machineId, r.projectId, first);
    if (earlier.length > 0) rows = [...earlier, ...tail];
  }
  if (!rows.some((row) => mayContainQuestion(row.data))) return [];
  return rows.map((row) => readStored(c, row.data));
}

function lastHumanWriterOf(c: Database, r: ProjectRef): PersonId | null {
  const row = c
    .query<{ p: string }, [string, string]>(
      `SELECT json_extract(data, '$.person.personId') AS p FROM chat_messages
       WHERE machine_id = ? AND project_id = ? AND json_extract(data, '$.author') = 'human'
         AND json_extract(data, '$.person.personId') IS NOT NULL
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(r.machineId, r.projectId);
  return row?.p ?? null;
}

/**
 * The app icon's badge for each person in `peopleIds` whose app is from before the read marks, computed in one shared
 * pass: each open request for them, and each chat waiting on them with none of theirs open. A chat waiting on no one in
 * particular counts for its project's `recipients`.
 */
function badges(hub: Hub, peopleIds: readonly PersonId[]): Map<PersonId, number> {
  const counts = new Map<PersonId, number>();
  for (const p of peopleIds) counts.set(p, 0);
  if (peopleIds.length === 0) return counts;

  const c = hub.db.conn;
  const shown = c
    .query<{ machine_id: string; project_id: string }, []>(
      `SELECT machine_id, project_id FROM projects
       WHERE NOT EXISTS (SELECT 1 FROM repos r WHERE r.checkout_machine_id = projects.machine_id
           AND r.checkout_project_id = projects.project_id
           AND NOT (r.machine_id = projects.machine_id AND r.project_id = projects.project_id))
         AND NOT EXISTS (SELECT 1 FROM project_erases e WHERE e.machine_id = projects.machine_id
           AND e.project_id = projects.project_id)`,
    )
    .all();
  if (shown.length === 0) return counts;

  const shownKeys = new Set<string>();
  for (const s of shown) shownKeys.add(`${s.machine_id}/${s.project_id}`);

  // Read active & removed people once: gives onHub, admins, ownerId, and removedIds in 1 query.
  const onHub = new Set<PersonId>();
  const removedIds = new Set<PersonId>();
  const admins: PersonId[] = [];
  let ownerId: PersonId | undefined;
  for (const row of c
    .query<{ person_id: string; role: string; removed_ms: number | null }, []>(
      "SELECT person_id, role, removed_ms FROM people ORDER BY created_ms, rowid",
    )
    .all()) {
    if (row.removed_ms !== null) {
      removedIds.add(row.person_id);
      continue;
    }
    onHub.add(row.person_id);
    if (row.role === "owner") {
      if (ownerId === undefined) ownerId = row.person_id;
      admins.push(row.person_id);
    } else if (row.role === "admin") {
      admins.push(row.person_id);
    }
  }

  // Read open requests once through `requests_by_state`, resolving `requestFor` once per request across all people.
  const canCache = !hub.db.readonly;
  const cacheState = canCache ? badgeCache(hub) : undefined;
  const cache = cacheState?.chat;
  const peopleSig = `${removedIds.size}:${ownerId ?? ""}`;
  const headSeq = cacheState ? events(hub).head() : -1;
  if (cacheState && (cacheState.reqForEventSeq !== headSeq || cacheState.reqForPeopleSig !== peopleSig)) {
    cacheState.reqFor.clear();
    cacheState.reqForEventSeq = headSeq;
    cacheState.reqForPeopleSig = peopleSig;
  }

  const openRows = c
    .query<{ n: number; project_key: string; ws: string | null; data: string }, []>(
      `SELECT n, project_key, json_extract(data, '$.workstreamId') AS ws, data
       FROM requests WHERE state = 'open' ORDER BY n DESC LIMIT 1000`,
    )
    .all();
  const openShown: { n: number; projectKey: string; ws: string | null; data: string }[] = [];
  const wsNums = new Set<number>();
  for (const row of openRows) {
    if (!shownKeys.has(row.project_key)) continue;
    openShown.push({ n: row.n, projectKey: row.project_key, ws: row.ws, data: row.data });
    if (typeof row.ws === "string" && /^W[1-9][0-9]*$/.test(row.ws)) {
      wsNums.add(Number(row.ws.slice(1)));
    }
  }
  const wsStarter = new Map<number, string | null>();
  if (wsNums.size > 0) {
    for (const row of c
      .query<{ n: number; starter: string | null }, [string]>(
        "SELECT n, json_extract(data, '$.startedBy.personId') AS starter FROM workstreams WHERE n IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify([...wsNums]))) {
      wsStarter.set(row.n, row.starter);
    }
  }
  const reqByProject = new Map<string, Map<PersonId, number>>();
  const uniquePeople = new Set(peopleIds);
  for (const q of openShown) {
    let who: PersonId | undefined;
    if (typeof q.ws === "string" && /^W[1-9][0-9]*$/.test(q.ws)) {
      const starter = wsStarter.get(Number(q.ws.slice(1))) ?? undefined;
      who = starter !== undefined && !removedIds.has(starter) ? starter : ownerId;
    } else if (cacheState && cacheState.reqFor.has(q.n)) {
      who = cacheState.reqFor.get(q.n) ?? undefined;
    } else {
      who = requestFor(hub, readRequest(q.data).request)?.personId;
      cacheState?.reqFor.set(q.n, who ?? null);
    }
    if (who === undefined || !uniquePeople.has(who)) continue;
    let perPerson = reqByProject.get(q.projectKey);
    if (!perPerson) {
      perPerson = new Map();
      reqByProject.set(q.projectKey, perPerson);
    }
    perPerson.set(who, (perPerson.get(who) ?? 0) + 1);
  }

  // Load current chat versions once when writable; check which projects need a cache fill.
  const versions = canCache ? new Map<string, number>() : undefined;
  if (versions) {
    for (const row of c.query<{ m: string; p: string; v: number }, []>("SELECT machine_id AS m, project_id AS p, v FROM temp.chat_versions").all()) {
      versions.set(`${row.m}/${row.p}`, row.v);
    }
  }

  const misses: { key: string; ref: ProjectRef; version: number | null }[] = [];
  const needChat: { key: string; ref: ProjectRef; people: PersonId[] }[] = [];
  for (const s of shown) {
    const k = `${s.machine_id}/${s.project_id}`;
    const perPerson = reqByProject.get(k);
    const withoutReq: PersonId[] = [];
    for (const person of uniquePeople) {
      const n = perPerson?.get(person) ?? 0;
      if (n > 0) counts.set(person, (counts.get(person) ?? 0) + n);
      else withoutReq.push(person);
    }
    if (withoutReq.length === 0) continue;
    const ref: ProjectRef = { machineId: s.machine_id, projectId: s.project_id };
    needChat.push({ key: k, ref, people: withoutReq });
    const version = versions ? (versions.get(k) ?? null) : null;
    const cached = cache?.get(k);
    if (!cached || cached.version !== version) misses.push({ key: k, ref, version });
  }

  // Populate only cache-missed projects, batching open items and held memory lines hub-wide in 2 index queries.
  const entries = new Map<string, BadgeChatEntry>();
  if (misses.length > 0) {
    const missSet = new Set(misses.map((m) => m.key));
    const openItemsByProject = new Map<string, ChatMessage[]>();
    for (const row of c
      .query<{ m: string; p: string; data: string }, []>(
        `SELECT machine_id AS m, project_id AS p, data FROM chat_messages
         WHERE json_extract(data, '$.item.state') IN ('open', 'approved') AND json_extract(data, '$.item.state') = 'open'
         ORDER BY machine_id, project_id, seq`,
      )
      .all()) {
      const k = `${row.m}/${row.p}`;
      if (!missSet.has(k)) continue;
      let list = openItemsByProject.get(k);
      if (!list) {
        list = [];
        openItemsByProject.set(k, list);
      }
      if (list.length < 20) list.push(readStored(c, row.data));
    }
    const heldProjects = new Set<string>();
    for (const row of c
      .query<{ m: string; p: string }, []>(
        `SELECT DISTINCT machine_id AS m, project_id AS p FROM chat_messages
         WHERE json_extract(data, '$.remembered.hold') = 'waiting' AND json_extract(data, '$.remembered.scope') = 'project'`,
      )
      .all()) {
      heldProjects.add(`${row.m}/${row.p}`);
    }
    for (const m of misses) {
      const waitingNoHeld = waiters(askedMessages(c, m.ref), openItemsByProject.get(m.key) ?? []);
      const entry: BadgeChatEntry = {
        version: m.version,
        waitingNoHeld,
        hasHeld: heldProjects.has(m.key),
      };
      if (cache) cache.set(m.key, entry);
      else entries.set(m.key, entry);
    }
  }

  for (const item of needChat) {
    const entry = cache ? cache.get(item.key)! : entries.get(item.key)!;
    const waiting = entry.hasHeld ? [...entry.waitingNoHeld, ...admins] : entry.waitingNoHeld;
    if (waiting.length === 0) continue;
    const waits = waitsFor(waiting, (p) => onHub.has(p));
    if (!waits.needsYou) continue;
    let recipientsFor: readonly PersonId[];
    if (waits.for !== undefined) {
      recipientsFor = waits.for;
    } else {
      if (entry.lastHumanWriter === undefined) entry.lastHumanWriter = lastHumanWriterOf(c, item.ref);
      const fallback = entry.lastHumanWriter ?? ownerId;
      recipientsFor = fallback !== undefined && onHub.has(fallback) ? [fallback] : [];
    }
    for (const person of item.people) {
      if (recipientsFor.includes(person)) counts.set(person, (counts.get(person) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * The app icon's badge for `person` on an app from before the read marks (a newer one's is unseen.ts's): each open
 * request for them, and each chat waiting on them with none of theirs open. A chat waiting on no one in particular counts for its project's `recipients`.
 */
export function badge(hub: Hub, person: PersonId): number {
  return badges(hub, [person]).get(person) ?? 0;
}

/** Whose phones' numbers to look at again soon; `run` listens. */
export const numberChecks = (hub: Hub) => hub.area("push_number_checks", () => ({ ask: (_person: PersonId): void => undefined }));

/** The number of each phone in `devices` counted by the apps' rule. */
function numbersOf(hub: Hub, devices: readonly StoredTarget[]): Map<string, number> {
  const phones = devices.flatMap((d) => (d.icon ? [{ deviceId: d.deviceId, person: d.person, ...d.icon }] : []));
  const numbers = iconNumbers(hub, phones);
  return new Map(phones.map((p, i) => [p.deviceId, numbers[i]!]));
}

/**
 * The number for the app that holds `key`, by the apps' rule. What it muted and marked unread is kept for its phone, so
 * the pushes to come count the same. The answer may never reach the icon, as an app on its way out can be stopped
 * first: a phone whose last push said another number is sent this one as well (`sendNumbers`).
 */
export function numberFor(hub: Hub, person: PersonId, key: AgentKeyInfo, chats: PushChats): number {
  const number = iconNumbers(hub, [{ person, key, chats }])[0]!;
  const { changes } = hub.db.conn
    .query("UPDATE push_devices SET chats = ?1, badge = CASE WHEN badge = ?2 THEN badge END WHERE key_id = ?3 AND person_id = ?4")
    .run(keptChats(chats), number, key.keyId, person);
  if (changes > 0) numberChecks(hub).ask(person);
  return number;
}

/** `person` while still on the hub, else who an event about `project` is for (`recipients`). */
function forOrRecipients(c: Database, person: PersonRef | undefined, project: ProjectRef | undefined): PersonId[] {
  if (person && c.query("SELECT 1 FROM people WHERE person_id = ? AND removed_ms IS NULL").get(person.personId)) return [person.personId];
  return recipients(c, project);
}

function peopleCanSeeMany(c: Database, ids: readonly string[], r: ProjectRef): Set<PersonId> {
  const allowed = new Set<PersonId>();
  if (ids.length === 0) return allowed;
  const rows = c
    .query<KeyRow, [string]>(
      `SELECT k.key_id, k.name, k.kind, k.prefix, k.grants, k.created_ms, k.last_used_ms, k.revoked_ms,
         p.person_id, p.name AS person_name, p.role AS person_role, p.removed_ms IS NOT NULL AS person_removed
       FROM agent_keys k JOIN people p ON p.person_id = k.person_id
       WHERE k.kind = 'human' AND k.revoked_ms IS NULL AND p.removed_ms IS NULL
         AND p.person_id IN (SELECT value FROM json_each(?1))`,
    )
    .all(JSON.stringify(ids));
  for (const row of rows) {
    if (row.person_id !== null && !allowed.has(row.person_id) && allows(info(row), "read", r.machineId)) {
      allowed.add(row.person_id);
    }
  }
  return allowed;
}

/**
 * Who a notification is for (threads-design): a lead message's `for`; a card's person (`requestFor`); a landing's or
 * stop's order's starter, else the owner; anything else, or one whose person left, the project's `recipients`.
 */
function peopleFor(hub: Hub, event: HubEvent, shape: NoticeShape, message: ChatMessage | undefined, request: HumanRequest | undefined): PersonId[] {
  const c = hub.db.conn;
  // A deleted bot's people, read before it went (projects/remove.ts), still on the hub.
  const told = event.type === "project.erased" ? (event.data as { people?: unknown } | undefined)?.people : undefined;
  if (Array.isArray(told)) {
    const strs = told.filter((p): p is string => typeof p === "string");
    if (strs.length === 0) return [];
    const active = new Set(
      c
        .query<{ person_id: string }, [string]>(
          "SELECT person_id FROM people WHERE removed_ms IS NULL AND person_id IN (SELECT value FROM json_each(?))",
        )
        .all(JSON.stringify(strs))
        .map((r) => r.person_id),
    );
    return strs.filter((p) => active.has(p));
  }
  if (shape.kind === "mention") {
    const told = (event.data as { people?: unknown } | undefined)?.people;
    if (!Array.isArray(told)) return [];
    const strs = told.filter((p): p is string => typeof p === "string");
    if (strs.length === 0) return [];
    const allowed = peopleCanSeeMany(c, strs, shape.project);
    return strs.filter((p) => allowed.has(p));
  }
  if (shape.kind === "message") return forOrRecipients(c, message?.for, shape.project);
  if (shape.kind === "approval") return forOrRecipients(c, request ? requestFor(hub, request) : undefined, shape.project);
  const order = (event.data as { workstreamId?: unknown } | undefined)?.workstreamId;
  if (shape.kind === "order" && typeof order === "string") return forOrRecipients(c, orderPerson(hub, order), shape.project);
  return recipients(c, shape.project);
}

/** A lead's final message the event was too big to carry, read from the chat. */
function messageAt(hub: Hub, r: ProjectRef, seq: number): ChatMessage | undefined {
  try {
    const row = hub.db.conn
      .query<{ data: string }, [string, string, number]>(
        "SELECT data FROM chat_messages WHERE machine_id = ? AND project_id = ? AND seq = ?",
      )
      .get(r.machineId, r.projectId, seq);
    return row ? (JSON.parse(row.data) as ChatMessage) : undefined;
  } catch {
    return undefined;
  }
}

let cachedEnvTz: string | undefined;
let cachedLocalZone: string | undefined;
function localZone(): string {
  const envTz = process.env.TZ;
  if (cachedLocalZone !== undefined && cachedEnvTz === envTz) return cachedLocalZone;
  cachedEnvTz = envTz;
  cachedLocalZone = hubZone();
  return cachedLocalZone;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat | null>();
function formatterFor(tz: string): Intl.DateTimeFormat | undefined {
  let fmt = zoneFormatters.get(tz);
  if (fmt === undefined) {
    try {
      fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
    } catch {
      fmt = null;
    }
    if (zoneFormatters.size < 64) zoneFormatters.set(tz, fmt);
  }
  return fmt ?? undefined;
}

function isQuietNow(nowMs: number, tz: string, qh: QuietHours | undefined): boolean {
  if (!qh) return false;
  const fmt = formatterFor(tz);
  if (!fmt) return false;
  const parts = fmt.formatToParts(new Date(nowMs));
  let h = 0;
  let m = 0;
  for (const p of parts) {
    if (p.type === "hour") h = Number(p.value);
    else if (p.type === "minute") m = Number(p.value);
  }
  const minutes = h * 60 + m;
  return qh.start < qh.end ? minutes >= qh.start && minutes < qh.end : minutes >= qh.start || minutes < qh.end;
}

function globalDecisionValue(c: Database, key: string): string | undefined {
  const row = c
    .query<{ value: unknown }, [string]>(
      `SELECT json_extract(data, '$.value') AS value FROM decisions
       WHERE key = ? AND scope_kind = 'global' AND scope_id = '' AND state = 'active'
       ORDER BY n DESC LIMIT 1`,
    )
    .get(key);
  return typeof row?.value === "string" ? row.value.trim() : undefined;
}

function readQuietPolicy(c: Database): [string, QuietHours | undefined] {
  const tzName = globalDecisionValue(c, POLICY_TZ_KEY);
  const tz = (tzName !== undefined && formatterFor(tzName) !== undefined ? tzName : undefined) ?? localZone();
  return [tz, quietHours(globalDecisionValue(c, QUIET_HOURS_KEY))];
}

function projectTitle(c: Database, r: ProjectRef): string | undefined {
  const row = c
    .query<{ title: unknown }, [string, string]>(
      "SELECT json_extract(data, '$.title') AS title FROM projects WHERE machine_id = ? AND project_id = ?",
    )
    .get(r.machineId, r.projectId);
  return typeof row?.title === "string" ? row.title : undefined;
}

function noticeWith(hub: Hub, event: HubEvent, shape: NoticeShape, policy: [string, QuietHours | undefined]): Notice | undefined {
  const project = shape.project;
  let message: ChatMessage | undefined;
  if (shape.kind === "message") {
    // Too big for the event: read it from the chat.
    message = shape.message ?? (shape.seq === undefined ? undefined : messageAt(hub, shape.project, shape.seq));
  }
  const request = shape.kind === "approval" ? new Requests(hub.db).get(shape.requestId) : undefined;
  return noticeOf(event, shape, {
    message,
    request,
    people: peopleFor(hub, event, shape, message, request),
    title: project ? projectTitle(hub.db.conn, project) : undefined,
    quietNow: isQuietNow(hub.clock.now(), policy[0], policy[1]),
    hubUrl: hub.url(),
  });
}

/** The notification `event` makes, if it is one a person is pushed for. */
export function notice(hub: Hub, event: HubEvent): Notice | undefined {
  const shape = noticeShape(event);
  if (!shape) return undefined;
  return noticeWith(hub, event, shape, readQuietPolicy(hub.db.conn));
}

/**
 * Who an event about `project` (undefined: about no project) is for when it names no person of its own: a project's,
 * the person who last wrote in its chat, else the hub's owner; about no project, the hub's owners and admins.
 */
export function recipients(c: Database, project: ProjectRef | undefined): PersonId[] {
  if (!project) {
    return c
      .query<{ person_id: string }, []>(
        `SELECT person_id FROM people WHERE role IN ('owner', 'admin') AND removed_ms IS NULL
         ORDER BY created_ms, rowid`,
      )
      .all()
      .map((r) => r.person_id);
  }
  const writer = c
    .query<{ p: string }, [string, string]>(
      `SELECT json_extract(data, '$.person.personId') AS p FROM chat_messages
       WHERE machine_id = ? AND project_id = ? AND json_extract(data, '$.author') = 'human'
         AND json_extract(data, '$.person.personId') IS NOT NULL
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(project.machineId, project.projectId);
  const person = writer?.p ?? ownerOn(c)?.personId;
  if (person === undefined) return [];
  const on = c.query<{ person_id: string }, [string]>("SELECT person_id FROM people WHERE person_id = ? AND removed_ms IS NULL").get(person);
  return on ? [on.person_id] : [];
}

/** Posts one sealed notification, or only an icon's number, to the relay, with its key when it has one. */
export async function post(relayUrl: string, key: string | undefined, push: RelayPush | RelayBadge): Promise<Outcome> {
  const { url, init } = relayRequest(relayUrl, key, push);
  const waits = [...RECONNECT_MS];
  let answer: Response;
  for (;;) {
    try {
      answer = await fetch(url, { ...init, signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) });
      break;
    } catch (error) {
      const wait = waits.shift();
      const connect = (error as { code?: string }).code === "ConnectionRefused" || (error as { code?: string }).code === "ECONNREFUSED";
      if (wait === undefined || !connect) return { kind: "failed", why: `the relay can't be reached: ${(error as Error).message}` };
      await Bun.sleep(wait);
    }
  }
  let body: unknown;
  try {
    body = await answer.json();
  } catch {
    body = undefined;
  }
  return outcomeOf(answer, body);
}

/** The loop's memory between pages. */
export class Follow {
  private readonly sent = new Set<string>();
  private readonly order: string[] = [];
  /** Each failure logged, and when. */
  private readonly warned = new Map<string, number>();
  /** Opened relay key cached per (hub, sealed ciphertext) to avoid X25519 open per page. */
  private keyCache: { hub: Hub; sealed: string; plain: string } | undefined;

  /** Until when no number goes on its own: the relay answered that it takes only notifications. */
  noNumbersUntilMs = 0;

  /**
   * `defaultRelay`: where pushes go when no relay is set; a fake one in tests. `numberWaitMs`: how long a phone's number
   * waits before it goes on its own, so chats read one after another are one push.
   */
  constructor(
    readonly defaultRelay = DEFAULT_RELAY,
    readonly numberWaitMs = NUMBER_WAIT_MS,
  ) {}

  /** False when `id` was sent already; remembers it otherwise. */
  first(id: string): boolean {
    if (this.sent.has(id)) return false;
    this.sent.add(id);
    this.order.push(id);
    if (this.order.length > SENT_MEMORY) this.sent.delete(this.order.shift() as string);
    return true;
  }

  /** Logs `why` unless it was logged in the last hour; never with a token or ciphertext. True when it logged. */
  warnOnce(why: string, nowMs: number): boolean {
    for (const [k, at] of this.warned) if (nowMs - at >= WARN_EVERY_MS) this.warned.delete(k);
    if (this.warned.has(why)) return false;
    console.warn(`push: ${why}`);
    this.warned.set(why, nowMs);
    return true;
  }

  /** Opens `sealed` with `hub`'s box key, reusing the plaintext while both are unchanged. */
  openRelayKey(hub: Hub, sealed: string): string | undefined {
    if (this.keyCache !== undefined && this.keyCache.hub === hub && this.keyCache.sealed === sealed) {
      return this.keyCache.plain;
    }
    const plain = openKey(hub, sealed);
    if (plain !== undefined) this.keyCache = { hub, sealed, plain };
    return plain;
  }
}

/** The relay's key, opened with the hub's box key. */
function openKey(hub: Hub, sealed: string): string | undefined {
  try {
    const plainKey = openSealed(boxKey(hub), Buffer.from(sealed, "base64"));
    return plainKey ? new TextDecoder("utf-8", { fatal: true }).decode(plainKey) : undefined;
  } catch {
    return undefined;
  }
}

/** Bounds concurrent relay HTTP requests across a step without serializing independent devices. */
function limiter(max: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** Where pushes go now, with the relay's key opened; undefined when they are off, or its setting can't be used (logged). */
function openRelay(hub: Hub, follow: Follow): { url: string; key: string | undefined } | undefined {
  const r = relay(hub.db.conn, follow.defaultRelay);
  if (!r) return undefined;
  const sendableKey = sendable(r);
  if ("error" in sendableKey) {
    follow.warnOnce(sendableKey.error, hub.clock.now());
    return undefined;
  }
  if (sendableKey.key === undefined) return { url: r.url, key: undefined };
  const key = follow.openRelayKey(hub, sendableKey.key);
  if (key === undefined) {
    follow.warnOnce(
      "the push relay's key can't be opened with this workspace's box key: set it again with " +
        "`fleetd push-relay set <url> --relay-key-file <path>`",
      hub.clock.now(),
    );
    return undefined;
  }
  return { url: r.url, key };
}

/**
 * Sends the notifications of the events after `cursor`: the cursor to resume from, whether more are ready, and what
 * each push came to, by device.
 */
export async function step(
  hub: Hub,
  follow: Follow,
  cursor: number,
): Promise<{ cursor: number; more: boolean; outcomes: [string, Outcome][] }> {
  const page = events(hub).page(cursor);
  const outcomes: [string, Outcome][] = [];
  const done = { cursor: page.cursor, more: page.more, outcomes };
  const to = openRelay(hub, follow);
  if (!to) return done;
  if (page.events.length === 0) return done;

  // Build notices for pushable events only; read quiet policy at most once per step.
  let policy: [string, QuietHours | undefined] | undefined;
  const notices: Notice[] = [];
  for (const event of page.events) {
    const shape = noticeShape(event);
    if (!shape) continue;
    policy ??= readQuietPolicy(hub.db.conn);
    const n = noticeWith(hub, event, shape, policy);
    if (!n) continue;
    if (n.payload.messageId !== undefined && !follow.first(n.payload.messageId)) continue;
    notices.push(n);
  }
  if (notices.length === 0) return done;

  // Collect unique people once, compute all badges in one shared pass, and load all devices in one query.
  const allPeople: PersonId[] = [];
  const seenPeople = new Set<PersonId>();
  for (const n of notices) {
    for (const person of n.people) {
      if (seenPeople.has(person)) continue;
      seenPeople.add(person);
      allPeople.push(person);
    }
  }
  const devicesByPerson = targetsMany(hub.db.conn, allPeople);
  const devices = [...devicesByPerson.values()].flat();
  /** Each phone's number: by the apps' rule, or for an older app its person's as it was. */
  const numbers = new Map<string, number>();
  try {
    const older = badges(hub, [...new Set(devices.flatMap((d) => (d.icon ? [] : [d.person])))]);
    for (const d of devices) if (!d.icon) numbers.set(d.deviceId, older.get(d.person) ?? 0);
    for (const [deviceId, n] of numbersOf(hub, devices)) numbers.set(deviceId, n);
  } catch (error) {
    console.warn("push: badge not counted:", error);
  }

  type Group = {
    person: PersonId;
    notice: Notice;
    /** The payload by the number in it, as a person's phones may differ in theirs. */
    plain: (number: number | undefined) => Uint8Array;
    devices: Target[];
    posted: [string, Outcome][];
  };
  const groups: Group[] = [];
  const byPerson = new Map<PersonId, Group[]>();
  for (const n of notices) {
    for (const person of n.people) {
      const made = new Map<number | undefined, Uint8Array>();
      const plain = (number: number | undefined) => {
        let json = made.get(number);
        if (!json) made.set(number, (json = payloadJson({ ...n.payload, ...(number === undefined ? {} : { badge: number }) })));
        return json;
      };
      const matching = (devicesByPerson.get(person) ?? []).filter((d) => takes(d.notify, n.turnsOff));
      const group: Group = { person, notice: n, plain, devices: matching, posted: [] };
      groups.push(group);
      const list = byPerson.get(person);
      if (list) list.push(group);
      else byPerson.set(person, [group]);
    }
  }

  // Dispatch across people and devices concurrently while preserving per-person event order and dead-majority checks.
  const runLimited = limiter(PUSH_CONCURRENCY);
  await Promise.all(
    [...byPerson.values()].map(async (personGroups) => {
      const deadDevices = new Set<string>();
      for (const group of personGroups) {
        const active = deadDevices.size === 0 ? group.devices : group.devices.filter((d) => !deadDevices.has(d.deviceId));
        if (active.length === 0) continue;
        const posted = await Promise.all(
          active.map(async (target): Promise<[string, Outcome]> => {
            const number = numbers.get(target.deviceId);
            const push: RelayPush = {
              platform: target.platform,
              token: target.token,
              ciphertext: seal(target.publicKey, group.plain(number)),
              ...(group.notice.collapse === undefined ? {} : { collapseKey: group.notice.collapse }),
            };
            const outcome = await runLimited(() => post(to.url, to.key, push));
            return [target.deviceId, outcome];
          }),
        );
        // A relay set up wrong answers every token dead: one notification never drops most of a person's phones.
        const dead = posted.filter(([, o]) => o.kind === "dead").length;
        if (dead * 2 > posted.length) {
          const why =
            `the push relay says ${dead} of ${group.person}'s ${posted.length} phones are gone at once: kept them, as a relay set ` +
            "up wrong (APNs environment or bundle id, Firebase project) is the likelier cause; check its log";
          for (const p of posted) if (p[1].kind === "dead") p[1] = { kind: "failed", why };
        } else {
          for (const [deviceId, outcome] of posted) if (outcome.kind === "dead") deadDevices.add(deviceId);
        }
        group.posted = posted;
      }
    }),
  );

  // Record warnings and batch all device timestamp/delete writes into one transaction.
  const now = hub.clock.now();
  const sentIds: string[] = [];
  const deletedIds: string[] = [];
  for (const group of groups) {
    for (const [deviceId, outcome] of group.posted) {
      if (outcome.kind === "failed") follow.warnOnce(outcome.why, now);
      else if (outcome.kind === "sent") sentIds.push(deviceId);
      else deletedIds.push(deviceId);
    }
    outcomes.push(...group.posted);
  }
  if (sentIds.length > 0 || deletedIds.length > 0) {
    hub.db.transaction((c) => {
      if (sentIds.length > 0) {
        const markSent = c.query("UPDATE push_devices SET last_sent_ms = ?, badge = coalesce(?, badge) WHERE device_id = ?");
        for (const deviceId of sentIds) markSent.run(now, numbers.get(deviceId) ?? null, deviceId);
      }
      if (deletedIds.length > 0) {
        const dropDead = c.query("DELETE FROM push_devices WHERE device_id = ?");
        for (const deviceId of deletedIds) dropDead.run(deviceId);
      }
    });
  }
  return done;
}

/** Whose phones' numbers may have changed: these people's, or anyone's. */
export type Changed = { people: Set<PersonId>; anyone: boolean };

/** Whose number `event` may have changed: "anyone", one person's id, or undefined for nobody's. */
function changedBy(event: HubEvent): "anyone" | PersonId | undefined {
  switch (event.type) {
    // One person's own marks, or what they hid.
    case "chat.reads":
    case "chat.sections": {
      const person = (event.data as { personId?: unknown } | undefined)?.personId;
      return typeof person === "string" ? person : "anyone";
    }
    // A reply still being written counts once it is whole, as its notification does.
    case "chat.message":
      return (event.data as { state?: unknown } | undefined)?.state === "streaming" ? undefined : "anyone";
    // A card opened or answered; a bot archived, brought back, added or gone; someone's access.
    case "chat.waiting":
    case "project.settings":
    case "project.added":
    case "project.removed":
    case "machine.removed":
    case "people.changed":
      return "anyone";
    default:
      return undefined;
  }
}

/**
 * Gives a phone its number on its own, without a notification, when the last push that reached it said another: its
 * person read a chat on another device, a card was answered, a bot was archived, a teammate was the one replied to.
 * An iPhone takes the bare number. An Android phone, whose app sets it, takes it sealed and quiet.
 */
export async function sendNumbers(hub: Hub, follow: Follow, changed: Changed): Promise<[string, Outcome][]> {
  const people = changed.anyone
    ? hub.db.conn.query<{ p: string }, []>("SELECT DISTINCT person_id AS p FROM push_devices WHERE chats IS NOT NULL").all().map((r) => r.p)
    : [...changed.people];
  const takesNumber = (d: StoredTarget) => d.icon && (d.platform === "android" || hub.clock.now() >= follow.noNumbersUntilMs);
  const devices = [...targetsMany(hub.db.conn, people).values()].flat().filter(takesNumber);
  if (devices.length === 0) return [];
  const numbers = numbersOf(hub, devices);
  const due = devices.filter((d) => numbers.get(d.deviceId) !== d.icon!.shows);
  if (due.length === 0) return [];
  const to = openRelay(hub, follow);
  if (!to) return [];
  const runLimited = limiter(PUSH_CONCURRENCY);
  return Promise.all(
    due.map(async (d): Promise<[string, Outcome]> => {
      const badge = numbers.get(d.deviceId)!;
      const outcome = await runLimited(() => post(to.url, to.key, numberPush(hub, d, badge)));
      if (outcome.kind === "sent") hub.db.conn.query("UPDATE push_devices SET badge = ? WHERE device_id = ? AND key_id = ?").run(badge, d.deviceId, d.icon!.key.keyId);
      // An older relay: the number goes with the next notification, or as the app is next opened. A dead token is left
      // to the next notification, which tells one phone gone from a relay set up wrong.
      else if (d.platform === "ios" && refusesBadge(outcome)) follow.noNumbersUntilMs = hub.clock.now() + NO_NUMBERS_FOR_MS;
      else if (outcome.kind === "failed") follow.warnOnce(outcome.why, hub.clock.now());
      return [d.deviceId, outcome];
    }),
  );
}

function numberPush(hub: Hub, d: StoredTarget, badge: number): RelayPush | RelayBadge {
  if (d.platform === "ios") return { platform: "ios", token: d.token, badge };
  const plain = payloadJson({ v: 1, kind: "badge", title: "", body: "", hub: hub.url(), badge, at: isoMs(hub.clock.now()) });
  return { platform: "android", token: d.token, ciphertext: seal(d.publicKey, plain), collapseKey: "badge", quiet: true };
}

/**
 * Follows the event log from its head at the hub's start (what happened while the hub was down is old news) until
 * the hub stops: a step after each append, one at a time. The phones' numbers on their own go in the same line, so the
 * last push a phone gets is the newest number; the first look is at the start, for what a restart cut off.
 */
export function run(hub: Hub, follow = new Follow()): void {
  let cursor = events(hub).head();
  let running = false;
  let again = false;
  /** Whose numbers may have changed, once their wait is over. */
  let due: Changed | undefined;
  const signal = hub.shutdown.signal;
  const drain = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        try {
          for (;;) {
            const out = await step(hub, follow, cursor);
            cursor = out.cursor;
            if (!out.more || signal.aborted) break;
          }
          const now = due;
          due = undefined;
          if (now && !signal.aborted) await sendNumbers(hub, follow, now).catch((error) => console.error("push: numbers not sent:", error));
        } catch (error) {
          console.error("push: events not followed:", error);
          await Bun.sleep(5000);
          again = true;
        }
      } while (again && !signal.aborted);
    } finally {
      running = false;
    }
  };
  let changed: Changed | undefined;
  let numbers: ReturnType<typeof setTimeout> | undefined;
  const check = (whose: "anyone" | PersonId) => {
    changed ??= { people: new Set(), anyone: false };
    if (whose === "anyone") changed.anyone = true;
    else changed.people.add(whose);
    numbers ??= setTimeout(() => {
      const { people, anyone } = changed!;
      numbers = undefined;
      changed = undefined;
      due = { people: new Set([...(due?.people ?? []), ...people]), anyone: anyone || (due?.anyone ?? false) };
      void drain();
    }, follow.numberWaitMs);
    numbers.unref?.();
  };
  numberChecks(hub).ask = check;
  check("anyone");
  signal.addEventListener("abort", () => clearTimeout(numbers), { once: true });
  const unsubscribe = events(hub).subscribe((event) => {
    const whose = changedBy(event);
    if (whose !== undefined) check(whose);
    if (!running && event.seq === cursor + 1 && noticeShape(event) === undefined) {
      cursor = event.seq;
      return;
    }
    void drain();
  });
  signal.addEventListener("abort", unsubscribe, { once: true });
}
