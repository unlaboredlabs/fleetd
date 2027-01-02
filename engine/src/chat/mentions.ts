// `@mentions` in a bot's chat (the hub's hub/chat/mentions.ts): who can be mentioned (`chat_mentions`), checking
// whether a person can see a bot, resolving and authorizing structured mention targets on `chat_send`, and emitting
// `chat.mention` events. Everything is per team under row security, stateless on Postgres.
//
// A team's bots on fleetd's computers (`machineId === RUNNER_ID`) can be mentioned like any other non-archived bot.
import type {
  BotColor,
  BotShape,
  ChatMention,
  ChatMentionInput,
  ChatMentionableBot,
  ChatMentionablePerson,
  ChatMentionsInput,
  ChatMentionsOutput,
  ChatMessage,
  PersonId,
  PersonRef,
  ProjectRef,
} from "fleetd/contracts";
import { dedupeMentionInputs, mentionExcerpt, mentionNotifyPeople, mentionSummary } from "fleetd/hub/chat/mentions_rules";
import { cleanName, OWNER_FALLBACK } from "fleetd/hub/people/roles";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { allows, append, type Call, type Caller, projectExists, requireRole, together, type Tx, unknownProject } from "../area.ts";
import { onBot, seen, sees } from "../hidden.ts";
import { peopleWhoCanSeeMachine, personCanSeeMachine } from "../keys/index.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

type PersonRow = { person_id: string; name: string; avatar: string | null; removed_ms: string | null };

/** Active people on this team who can see `r`: not removed, on it when it is limited, with at least one live human key reading `r.machineId`. */
export async function peopleWhoCanSee(tx: Tx, r: ProjectRef): Promise<ChatMentionablePerson[]> {
  const allowed = await peopleWhoCanSeeMachine(tx, r.machineId);
  if (allowed.size === 0) return [];
  const rows = await tx<PersonRow[]>`
    select p.person_id, p.name, a.avatar, p.removed_ms
    from people p left join person_avatars a on a.team_id = p.team_id and a.person_id = p.person_id
    where p.removed_ms is null and ${onBot(tx, tx`p.person_id`, r)} order by p.created_ms, p.person_id`;
  return rows
    .filter((row) => allowed.has(row.person_id))
    .map(
      (row): ChatMentionablePerson => ({
        personId: row.person_id,
        name: cleanName(row.name) ?? OWNER_FALLBACK,
        ...(row.avatar !== null ? { avatar: row.avatar } : {}),
      }),
    );
}

/** Whether `personId` is an active person on this team who can see `r`. */
export async function personCanSee(tx: Tx, personId: PersonId, r: ProjectRef): Promise<boolean> {
  const [machine, [on]] = await together(personCanSeeMachine(tx, personId, r.machineId), tx<{ on: boolean }[]>`select ${onBot(tx, personId, r)} as on`);
  return machine && on?.on === true;
}

type MentionableBotRow = {
  machine_id: string;
  project_id: string;
  title: string;
  avatar: string | null;
  avatar_color: string | null;
  avatar_shape: string | null;
};

/**
 * Other non-archived bots on this team that whoever is looking sees and `caller` may write to, sorted by title.
 * Only what the asker sees: whoever writes can mention the bots they see.
 */
export async function mentionableBots(tx: Tx, caller: Caller, r: ProjectRef): Promise<ChatMentionableBot[]> {
  const rows = await tx<MentionableBotRow[]>`
    select p.machine_id, p.project_id, p.data ->> 'title' as title,
      a.avatar, s.avatar_color, s.avatar_shape
    from projects p
    left join project_settings s on s.team_id = p.team_id and s.machine_id = p.machine_id and s.project_id = p.project_id
    left join project_avatars a on a.team_id = p.team_id and a.machine_id = p.machine_id and a.project_id = p.project_id
    where s.archived_ms is null and ${seen(tx, tx`p.machine_id`, tx`p.project_id`)}
      and not (p.machine_id = ${r.machineId} and p.project_id = ${r.projectId})
      and not exists (
        select 1 from repos rp
        where rp.checkout_machine_id = p.machine_id and rp.checkout_project_id = p.project_id
          and not (rp.machine_id = p.machine_id and rp.project_id = p.project_id)
      )`;
  return rows
    .filter((row) => allows(caller, "operate", row.machine_id))
    .map(
      (row): ChatMentionableBot => ({
        machineId: row.machine_id,
        projectId: row.project_id,
        title: row.title,
        ...(row.avatar !== null ? { avatar: row.avatar } : {}),
        ...(row.avatar_color !== null ? { avatarColor: row.avatar_color as BotColor } : {}),
        ...(row.avatar_shape !== null ? { avatarShape: row.avatar_shape as BotShape } : {}),
      }),
    )
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) || a.machineId.localeCompare(b.machineId) || a.projectId.localeCompare(b.projectId));
}

/** Active people on this team who can see `r`, sorted by name. */
export async function mentionablePeople(tx: Tx, r: ProjectRef): Promise<ChatMentionablePerson[]> {
  return (await peopleWhoCanSee(tx, r)).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.personId.localeCompare(b.personId));
}

export type ResolvedMentionBot = { machineId: string; projectId: string; title: string };

export type ResolvedMentions = {
  /** Resolved mentions to store on the message; undefined when none were sent. */
  mentions?: ChatMention[];
  /** Mentioned bots to deliver the person's message to, in order. */
  bots: ResolvedMentionBot[];
  /** Mentioned teammates to notify (excluding the writer). */
  notifyPeople: PersonId[];
};

/**
 * Validates and resolves structured `mentions` on `chat_send` before anything is stored:
 * - Only a person (`author === "human"`) may mention bots or teammates.
 * - Each `@bot` must exist (one hidden from the writer doesn't, to them), not be `r` itself, not be archived, and be operable by `caller`.
 * - Each `@person` must be an active person on this team who can see `r`.
 */
export async function resolveMentions(
  tx: Tx,
  caller: Caller,
  r: ProjectRef,
  author: "human" | "agent",
  writerPersonId: PersonId | undefined,
  raw: readonly ChatMentionInput[] | undefined,
): Promise<ResolvedMentions> {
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
  const bots: ResolvedMentionBot[] = [];
  for (const item of unique) {
    if (item.kind === "bot") {
      const botRef: ProjectRef = { machineId: item.machineId, projectId: item.projectId };
      if (same(botRef, r)) {
        throw new ToolError("invalid", "You're already in this bot's chat.", "Mention another bot, or send without mentioning this one.");
      }
      requireRole(caller, "operate", botRef.machineId);
      const [target] = await tx<{ title: string; archived_ms: string | null }[]>`
        select p.data ->> 'title' as title, s.archived_ms
        from projects p
        left join project_settings s on s.team_id = p.team_id and s.machine_id = p.machine_id and s.project_id = p.project_id
        where p.machine_id = ${botRef.machineId} and p.project_id = ${botRef.projectId} and ${seen(tx, tx`p.machine_id`, tx`p.project_id`)}`;
      if (!target) {
        throw new ToolError("not_found", `No bot ${botRef.projectId} on ${botRef.machineId}.`, "Pick a bot from chat_mentions.");
      }
      if (target.archived_ms !== null) {
        throw new ToolError("invalid", `${target.title} is archived.`, "Unarchive it first, or mention an active bot.");
      }
      mentions.push({ kind: "bot", machineId: botRef.machineId, projectId: botRef.projectId, title: target.title });
      bots.push({ machineId: botRef.machineId, projectId: botRef.projectId, title: target.title });
    } else {
      const [person] = await tx<{ person_id: string; name: string; removed_ms: string | null }[]>`
        select person_id, name, removed_ms from people where person_id = ${item.personId}`;
      const name = person ? (cleanName(person.name) ?? OWNER_FALLBACK) : undefined;
      if (!person || person.removed_ms !== null || !(await personCanSee(tx, person.person_id, r))) {
        const who = person && person.removed_ms === null && name !== undefined ? name : "That person";
        throw new ToolError("forbidden", `${who} can't see this bot.`, "Only people with access to this bot can be mentioned here.");
      }
      mentions.push({ kind: "person", personId: person.person_id, name: name ?? OWNER_FALLBACK });
    }
  }
  return {
    mentions,
    bots,
    notifyPeople: mentionNotifyPeople(mentions, writerPersonId),
  };
}

/** Emits one `chat.mention` event for mentioned teammates (excluding the writer), so their apps and phones notify them. */
export async function announceMention(
  tx: Tx,
  clock: Clock,
  r: ProjectRef,
  message: ChatMessage,
  by: PersonRef | undefined,
  byName: string,
  notifyPeople: readonly PersonId[],
): Promise<void> {
  if (notifyPeople.length === 0) return;
  const excerpt = mentionExcerpt(message.text);
  const summary = mentionSummary(by?.name ?? byName, message.text);
  await append(tx, clock, {
    at: isoMs(clock.now()),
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

/** `chat_mentions`: other non-archived bots the caller may write to, and active people who can see this bot. */
export async function chatMentions({ tx, caller }: Call, input: ChatMentionsInput): Promise<ChatMentionsOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  const [there, shown] = await together(projectExists(tx, r), sees(tx, r));
  if (!there || !shown) throw unknownProject(r);
  const [bots, people] = await together(mentionableBots(tx, caller, r), mentionablePeople(tx, r));
  return { bots, people };
}
