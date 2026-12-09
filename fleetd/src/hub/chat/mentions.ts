// `@mentions` in a bot's chat: who can be mentioned (`chat_mentions`), checking whether a person can see a bot,
// resolving and authorizing structured mention targets on `chat_send`, and emitting `chat.mention` events.
import type {
  ChatMention,
  ChatMentionInput,
  ChatMentionableBot,
  ChatMentionablePerson,
  ChatMessage,
  Person,
  PersonId,
  PersonRef,
  ProjectRef,
  ProjectSummary,
} from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import { unknownProject } from "../api/refusals.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { allows, info, type KeyRow } from "../auth/index.ts";
import { HOSTED_ID, hostedGone } from "../hosted_gone/index.ts";
import { archivedNote } from "../leads/lead_wakes.ts";
import { people } from "../people/store.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { dedupeMentionInputs, mentionExcerpt, mentionNotifyPeople, mentionSummary } from "./mentions_rules.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** Active human keys joined with active people, for checking who can read a bot's machine. */
function liveHumanKeys(hub: Hub): KeyRow[] {
  return hub.db.conn
    .query<KeyRow, []>(
      `SELECT k.key_id, k.name, k.kind, k.prefix, k.grants, k.created_ms, k.last_used_ms, k.revoked_ms,
         p.person_id, p.name AS person_name, p.role AS person_role, p.removed_ms IS NOT NULL AS person_removed
       FROM agent_keys k JOIN people p ON p.person_id = k.person_id
       WHERE k.kind = 'human' AND k.revoked_ms IS NULL AND p.removed_ms IS NULL`,
    )
    .all();
}

/** Active people who can see `r`: not removed, with at least one live human key reading `r.machineId`. */
export function peopleWhoCanSee(hub: Hub, r: ProjectRef): Person[] {
  const allowed = new Set<PersonId>();
  for (const row of liveHumanKeys(hub)) {
    if (row.person_id === null) continue;
    if (allows(info(row), "read", r.machineId)) allowed.add(row.person_id);
  }
  if (allowed.size === 0) return [];
  return people(hub)
    .list(false)
    .filter((p) => allowed.has(p.personId));
}

/** Whether `personId` is an active person on this workspace who can see `r`. */
export function personCanSee(hub: Hub, personId: PersonId, r: ProjectRef): boolean {
  const rows = hub.db.conn
    .query<KeyRow, [string]>(
      `SELECT k.key_id, k.name, k.kind, k.prefix, k.grants, k.created_ms, k.last_used_ms, k.revoked_ms,
         p.person_id, p.name AS person_name, p.role AS person_role, p.removed_ms IS NOT NULL AS person_removed
       FROM agent_keys k JOIN people p ON p.person_id = k.person_id
       WHERE k.kind = 'human' AND k.revoked_ms IS NULL AND p.removed_ms IS NULL AND p.person_id = ?1`,
    )
    .all(personId);
  return rows.some((row) => allows(info(row), "read", r.machineId));
}

/** Other non-archived bots on this workspace `caller` may write to, sorted by title. */
export function mentionableBots(hub: Hub, caller: Caller, r: ProjectRef): ChatMentionableBot[] {
  return store(hub)
    .projectsShown()
    .filter((p) => !same(p, r) && p.archivedAt === undefined && p.machineId !== HOSTED_ID && allows(caller, "operate", p.machineId))
    .map(
      (p): ChatMentionableBot => ({
        machineId: p.machineId,
        projectId: p.projectId,
        title: p.title,
        ...(p.avatar !== undefined ? { avatar: p.avatar } : {}),
        ...(p.avatarColor !== undefined ? { avatarColor: p.avatarColor } : {}),
        ...(p.avatarShape !== undefined ? { avatarShape: p.avatarShape } : {}),
      }),
    )
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) || a.machineId.localeCompare(b.machineId) || a.projectId.localeCompare(b.projectId));
}

/** Active people who can see `r`, sorted by name. */
export function mentionablePeople(hub: Hub, r: ProjectRef): ChatMentionablePerson[] {
  return peopleWhoCanSee(hub, r)
    .map(
      (p): ChatMentionablePerson => ({
        personId: p.personId,
        name: p.name,
        ...(p.avatar !== undefined ? { avatar: p.avatar } : {}),
      }),
    )
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.personId.localeCompare(b.personId));
}

export type ResolvedMentions = {
  /** Resolved mentions to store on the message; undefined when none were sent. */
  mentions?: ChatMention[];
  /** Mentioned bots to deliver the person's message to, in order. */
  bots: ProjectSummary[];
  /** Mentioned teammates to notify (excluding the writer). */
  notifyPeople: PersonId[];
};

/**
 * Validates and resolves structured `mentions` on `chat_send` before anything is stored:
 * - Only a person (`author === "human"`) may mention bots or teammates.
 * - Each `@bot` must exist, not be `r` itself, not be archived/hosted-gone, and be operable by `caller`.
 * - Each `@person` must be an active person who can see `r`.
 */
export function resolveMentions(
  hub: Hub,
  caller: Caller,
  r: ProjectRef,
  author: "human" | "agent",
  writerPersonId: PersonId | undefined,
  raw: readonly ChatMentionInput[] | undefined,
): ResolvedMentions {
  if (!raw || raw.length === 0) return { bots: [], notifyPeople: [] };
  if (author !== "human") {
    throw new ToolError(
      "forbidden",
      "Only a person can mention bots or teammates in chat.",
      "A bot's lead texts another bot's lead with project_message instead.",
    );
  }
  const unique = dedupeMentionInputs(raw);
  const mentions: ChatMention[] = [];
  const bots: ProjectSummary[] = [];
  for (const item of unique) {
    if (item.kind === "bot") {
      const botRef: ProjectRef = { machineId: item.machineId, projectId: item.projectId };
      if (same(botRef, r)) {
        throw new ToolError("invalid", "You're already in this bot's chat.", "Mention another bot, or send without mentioning this one.");
      }
      requireRole(caller, "operate", botRef.machineId);
      const target = store(hub).projectGet(botRef);
      if (!target) {
        throw new ToolError("not_found", `No bot ${botRef.projectId} on ${botRef.machineId}.`, "Pick a bot from chat_mentions.");
      }
      if (target.archivedAt !== undefined) {
        throw new ToolError("invalid", `${target.title} is archived.`, "Unarchive it first, or mention an active bot.");
      }
      const archived = archivedNote(hub, botRef);
      if (archived) throw new ToolError("invalid", archived.message, archived.fix);
      if (botRef.machineId === HOSTED_ID) {
        const gone = hostedGone(hub, botRef);
        throw new ToolError("invalid", gone.message, gone.fix);
      }
      mentions.push({ kind: "bot", machineId: target.machineId, projectId: target.projectId, title: target.title });
      bots.push(target);
    } else {
      const person = people(hub).get(item.personId);
      if (!person || person.removedAt !== undefined || !personCanSee(hub, person.personId, r)) {
        const who = person && person.removedAt === undefined ? person.name : "That person";
        throw new ToolError("forbidden", `${who} can't see this bot.`, "Only people with access to this bot can be mentioned here.");
      }
      mentions.push({ kind: "person", personId: person.personId, name: person.name });
    }
  }
  return {
    mentions,
    bots,
    notifyPeople: mentionNotifyPeople(mentions, writerPersonId),
  };
}

/** Emits one `chat.mention` event for mentioned teammates (excluding the writer), so their apps and phones notify them. */
export function announceMention(
  hub: Hub,
  r: ProjectRef,
  message: ChatMessage,
  by: PersonRef | undefined,
  byName: string,
  notifyPeople: readonly PersonId[],
): void {
  if (notifyPeople.length === 0) return;
  const excerpt = mentionExcerpt(message.text);
  const summary = mentionSummary(by?.name ?? byName, message.text);
  events(hub).append({
    at: isoMs(hub.clock.now()),
    type: "chat.mention",
    machineId: r.machineId,
    projectId: r.projectId,
    attention: "loud",
    summary,
    data: {
      projectRef: r,
      messageId: message.messageId,
      seq: message.seq,
      ...(by !== undefined ? { by } : {}),
      people: [...notifyPeople],
      text: excerpt,
    },
  });
}

export function register(tools: Registry): void {
  tools.add("chat_mentions", (hub, caller, input) => {
    const r = input.projectRef;
    requireRole(caller, "read", r.machineId);
    if (!store(hub).projectGet(r)) throw unknownProject(r);
    return {
      bots: mentionableBots(hub, caller, r),
      people: mentionablePeople(hub, r),
    };
  });
}
