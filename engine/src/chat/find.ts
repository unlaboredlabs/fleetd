// A chat's search on Postgres (the hub's chat/find.ts on SQLite FTS5): one engine for a person's chat_find and the
// lead's chat_search. Words split and fold as the hub's (fleetd/hub/chat/find_rules), here in the service: each final
// message has a row in chat_find_words with its words as a tsvector, never one Postgres's own parser makes, so a word
// is the same word on both. Beside its words a vector holds tokens no word can be (they start with `~`): its chat's
// (`~c<team>/<machine>/<bot>`), who wrote it (`~a<author>`, `~p<person>`) and what it holds (`~h<what>`). A search
// ANDs its chat's token in, so the GIN over every team's words reads one chat's rows.
//
// How a page is read, measured on a chat of 200,000 messages: the newest WINDOW
// messages before the page's start are matched first, along the chat's own index. A query that finds its page there
// is a common one: its page is done, and its count reads the newest COUNT_WALK messages along the chat's index when it
// is dense (stopping at the cap), then the rest through the GIN; else all of it through the GIN. One that doesn't is a
// rare one, read through the GIN for the rest of the chat, its few hits sorted. A date range of a week or less
// reads the chat by time and matches within it. A wider range with an end goes through the GIN at once.
//
// The GIN is read through two SECURITY DEFINER functions, as the table's owner: under
// the table's policy Postgres uses no index for a match that isn't leakproof. They take the team from the setting
// the policy reads, so a search never reaches another team's rows. Each call of them uses `plan_cache_mode = force_custom_plan`
// so it is planned for its own words and dates, never once for any: with a generic plan, a search with no dates would
// read every entry of the chat's index by time.
//
// A chat from before the words were kept is filled by the index job, newest first, a batch per run (chat_find_filled
// says how far); until it is, a search says `indexing` and finds the newer part. A message still streaming has no
// row, and is found once it is final.
import type { ChatFindHas, ChatFindHit, ChatFindInput, ChatFindOutput, ChatMessage, ProjectRef } from "fleetd/contracts";
import { FIND_COUNT_CAP, FIND_LIMIT, hitText, holds, indexed, indexedText, parseWords, phraseOf, type Term, tokensOf } from "fleetd/hub/chat/find_rules";
import { parseMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { addJob, type Call, requireRole, type Run, together, type Tx } from "../area.ts";
import { isChatVisible } from "./activity.ts";
import { seqIn } from "./messages.ts";
import { quoteLeftovers } from "./whom.ts";

/** The newest messages a query is first matched on, before the GIN: a page found in them is found at once. */
export const WINDOW = 2000;
/** A share of the window's messages a query matches past which its count reads newest first, not through the GIN. */
const DENSE = 0.2;
/** The newest messages a dense query's count reads along the chat's index before it counts the rest through the GIN. */
const COUNT_WALK = 20_000;
/** Messages the index job fills per run, each run its own transaction. */
export const INDEX_BATCH = 2000;
export const FIND_INDEX_JOB = "chat.find_index";

/** Postgres's own limits on a tsvector: a lexeme's bytes and a position. A longer word is left out, a later one keeps the last position. */
export const LEXEME_BYTES = 2046;
export const POSITION_MAX = 16383;
/** Positions kept per word: Postgres keeps 256. */
export const POSITIONS = 256;

export const quoted = (lexeme: string) => `'${lexeme.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

/** A query's filters that are tokens in a message's vector. */
export type Filters = { author?: string; personId?: string; has?: readonly ChatFindHas[] };

/** The tokens of who wrote `m` and what it holds. */
function tagsOf(m: ChatMessage): string[] {
  return [`~a${m.author}`, ...(m.person ? [`~p${m.person.personId}`] : []), ...holds(m).map((h) => `~h${h}`)];
}

/** `m`'s vector as tsvector text, its chat's token left to the statement that stores it. */
export function vectorOf(m: ChatMessage): string {
  const at = new Map<string, number[]>();
  let position = 0;
  for (const word of tokensOf(indexedText(m))) {
    position = Math.min(position + 1, POSITION_MAX);
    if (Buffer.byteLength(word) > LEXEME_BYTES) continue;
    const list = at.get(word) ?? [];
    if (list.length < POSITIONS && list[list.length - 1] !== position) list.push(position);
    at.set(word, list);
  }
  return [...[...at].map(([word, list]) => `${quoted(word)}:${list.join(",")}`), ...tagsOf(m).map(quoted)].join(" ");
}

/** The token of `r`'s chat in `team`. */
export const chatToken = (team: string, r: ProjectRef) => `~c${team}/${r.machineId}/${r.projectId}`;

/** The terms as parts of a tsquery: a phrase's tokens in a row, the last a prefix for a bare word. */
export function termsQuery(terms: readonly Term[]): string[] {
  return terms
    .filter((t) => t.tokens.length > 0)
    .map((t) => {
      const last = t.tokens.length - 1;
      const each = t.tokens.map((token, i) => `${quoted(token)}${t.prefix && i === last ? ":*" : ""}`);
      return each.length === 1 ? (each[0] as string) : `(${each.join(" <-> ")})`;
    });
}

/** A query as tsquery text: every term and filter, ANDed with the chat. */
export function queryOf(team: string, r: ProjectRef, terms: readonly Term[], filters: Filters): string {
  const parts = termsQuery(terms);
  if (filters.author !== undefined) parts.push(quoted(`~a${filters.author}`));
  if (filters.personId !== undefined) parts.push(quoted(`~p${filters.personId}`));
  for (const h of filters.has ?? []) if (h !== "pinned") parts.push(quoted(`~h${h}`));
  return [quoted(chatToken(team, r)), ...parts].join(" & ");
}

/**
 * Writes the words of message `n` (canonical `m`, its row already written) when its text is final, with its chat's
 * token; a message still streaming gets them when it is final. Every write of a message's `data` comes here.
 */
export async function keepWords(tx: Tx, n: number, m: ChatMessage): Promise<void> {
  if (!indexed(m)) return;
  if (!isChatVisible(m)) {
    await tx`delete from chat_find_words where n = ${n}`;
    return;
  }
  await tx`insert into chat_find_words (n, machine_id, project_id, seq, created_ms, fts)
    select n, machine_id, project_id, seq, created_ms, ${vectorOf(m)}::tsvector || array_to_tsvector(array['~c' || team_id || '/' || machine_id || '/' || project_id])
    from chat_messages where n = ${n} and team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
    on conflict (team_id, n) do update set fts = excluded.fts`;
}

/** A new chat's words are kept as it is written: nothing to fill. */
export async function newChat(tx: Tx, r: ProjectRef): Promise<void> {
  await tx`insert into chat_find_filled (machine_id, project_id, below) values (${r.machineId}, ${r.projectId}, 1) on conflict do nothing`;
}

/**
 * Whether `r`'s chat is still being filled. A chat from before the words were kept is marked to be filled from its
 * newest message down, and the index job queued, the first time this asks.
 */
export async function filling(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [row] = await tx<{ below: string }[]>`select below from chat_find_filled where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (row) return Number(row.below) > 1;
  const [made] = await tx<{ below: string }[]>`insert into chat_find_filled (machine_id, project_id, below)
    select ${r.machineId}, ${r.projectId}, coalesce(max(seq), 0) + 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    on conflict do nothing returning below`;
  if (!made || Number(made.below) <= 1) return false;
  await addJob(tx, FIND_INDEX_JOB, { machineId: r.machineId, projectId: r.projectId });
  return true;
}

/**
 * Older messages that came in under chats already marked (a move's history): each chat's mark goes back above the
 * newest of them, `tops` each chat's highest seq among them, and the index job comes again for a chat it had finished.
 * A chat not marked yet is filled whole the first time `filling` asks.
 */
export async function refill(tx: Tx, tops: { machineId: string; projectId: string; top: number }[]): Promise<void> {
  if (tops.length === 0) return;
  const done = await tx<{ machine_id: string; project_id: string }[]>`select f.machine_id, f.project_id
    from chat_find_filled f join unnest(${tx.array(tops.map((t) => t.machineId), "text")}, ${tx.array(tops.map((t) => t.projectId), "text")}, ${tx.array(tops.map((t) => t.top), "int8")}) as u(m, p, top)
      on f.machine_id = u.m and f.project_id = u.p
    where f.below <= 1 and u.top >= 1
    for update of f`;
  await tx`update chat_find_filled f set below = greatest(f.below, u.top + 1)
    from unnest(${tx.array(tops.map((t) => t.machineId), "text")}, ${tx.array(tops.map((t) => t.projectId), "text")}, ${tx.array(tops.map((t) => t.top), "int8")}) as u(m, p, top)
    where f.machine_id = u.m and f.project_id = u.p`;
  for (const r of done) await addJob(tx, FIND_INDEX_JOB, { machineId: r.machine_id, projectId: r.project_id });
}

/** The index job: fills the words of a batch of `r`'s messages below its mark, newest first, and comes again while any is left. */
export async function indexJob({ tx }: Run, data: { machineId: string; projectId: string }): Promise<void> {
  const r = { machineId: data.machineId, projectId: data.projectId };
  const [mark] = await tx<{ below: string }[]>`select below from chat_find_filled where machine_id = ${r.machineId} and project_id = ${r.projectId} for update`;
  const below = Number(mark?.below ?? 1);
  if (below <= 1) return;
  const lo = Math.max(1, below - INDEX_BATCH);
  const rows = await tx<{ n: string; data: ChatMessage }[]>`select n, data from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq >= ${lo} and seq < ${below}`;
  const final = rows.filter((row) => indexed(row.data) && isChatVisible(row.data));
  if (final.length > 0) {
    await tx`insert into chat_find_words (n, machine_id, project_id, seq, created_ms, fts)
      select m.n, m.machine_id, m.project_id, m.seq, m.created_ms, u.v::tsvector || array_to_tsvector(array['~c' || m.team_id || '/' || m.machine_id || '/' || m.project_id])
      from unnest(${tx.array(final.map((row) => Number(row.n)), "int8")}, ${tx.array(final.map((row) => vectorOf(row.data)), "text")}) as u(n, v)
      join chat_messages m on m.n = u.n and m.team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid
      on conflict (team_id, n) do update set fts = excluded.fts`;
  }
  await tx`update chat_find_filled set below = ${lo} where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (lo > 1) await addJob(tx, FIND_INDEX_JOB, data);
}

/** A search, as both callers ask it. `before` is a seq, `since` and `until` ms (until exclusive). */
export type Search = {
  terms: readonly Term[];
  filters: Filters;
  since?: number;
  until?: number;
  before?: number;
  limit: number;
  /** Count every hit up to this many, and one more to say there are more; absent: no count. */
  countUpTo?: number;
};

export type Found = { messages: ChatMessage[]; more: boolean; count?: number; countMore?: boolean; indexing: boolean };

type Row = { data: ChatMessage };
const MAX = Number.MAX_SAFE_INTEGER;
const MIN = Number.MIN_SAFE_INTEGER;

/** That the message of the words `w` shows in its chat (`isChatVisible`), in SQL. */
const shown = (tx: Tx) => tx`not exists (select 1 from chat_messages m where m.n = w.n and (case
  when m.data -> 'item' is not null and m.data -> 'item' <> 'null'::jsonb then m.data #>> '{item,state}' = 'open' or (
    m.data #>> '{item,kind}' = 'command_approval' and m.data #> '{item,byPerson}' is not null) or (
    m.data #>> '{item,permission,preview,server}' = 'fleetd'
    and m.data #>> '{item,permission,preview,tool}' = 'project_propose'
    and strpos(m.data #>> '{item,permission,preview,input}', '"projectId":') > 0)
  when m.data -> 'vaultImport' is not null and m.data -> 'vaultImport' <> 'null'::jsonb then m.data #>> '{vaultImport,state}' = 'open'
  when m.data ->> 'stop' = 'true' then true
  when m.data ->> 'author' = 'system' then m.data #>> '{remembered,hold}' = 'waiting'
  else true
end) is not true offset 0)`;

/** The visible messages of `ns`, newest first. */
async function messagesOf(tx: Tx, ns: number[]): Promise<ChatMessage[]> {
  if (ns.length === 0) return [];
  const rows = await tx<Row[]>`select data from chat_messages where n = any(${tx.array(ns, "int8")}) order by seq desc`;
  const messages = rows.map((row) => row.data);
  await quoteLeftovers(tx, messages);
  return messages.filter(isChatVisible);
}

/**
 * The hits of `s` in `r`'s chat, newest first, with their count when asked. A filter of what it holds that is
 * `pinned` reads the chat's pins (at most 50) and matches the rest on those.
 */
export async function find(run: Pick<Run, "tx" | "team" | "clock">, r: ProjectRef, s: Search): Promise<Found> {
  const { tx, team } = run;
  const words = s.terms.some((t) => t.tokens.length > 0) || s.filters.author !== undefined || s.filters.personId !== undefined || (s.filters.has ?? []).some((h) => h !== "pinned");
  const before = s.before ?? MAX;
  const since = s.since ?? MIN;
  const until = s.until ?? MAX;
  const cap = s.countUpTo;
  const page = async (ns: number[], indexing: boolean, counted?: number): Promise<Found> => {
    const more = ns.length > s.limit;
    const messages = await messagesOf(tx, ns.slice(0, s.limit));
    if (cap === undefined) return { messages, more, indexing };
    const total = counted ?? ns.length;
    return { messages, more, count: Math.min(total, cap), ...(total > cap ? { countMore: true } : {}), indexing };
  };
  const q = queryOf(team, r, s.terms, s.filters);
  const visible = shown(tx);

  if ((s.filters.has ?? []).includes("pinned")) {
    const [indexing, rows] = await together(
      filling(tx, r),
      tx<{ n: string }[]>`select w.n from chat_message_pins p
        join chat_find_words w on w.n = p.message_n and w.machine_id = p.machine_id and w.project_id = p.project_id
        where p.machine_id = ${r.machineId} and p.project_id = ${r.projectId} and w.seq < ${before} and w.created_ms >= ${since} and w.created_ms < ${until}
        and w.fts @@ ${q}::tsquery and ${visible}
        order by w.seq desc`,
    );
    return page(rows.map((row) => Number(row.n)), indexing);
  }

  const shortRange = (s.until ?? run.clock.now()) - since <= 7 * 86_400_000;
  if (!words || shortRange) {
    const byTime = tx`select w.n, w.seq from chat_find_words w
      where w.machine_id = ${r.machineId} and w.project_id = ${r.projectId}
      and w.seq < ${before}::bigint and w.created_ms >= ${since}::bigint and w.created_ms < ${until}::bigint
      ${words ? tx`and w.fts @@ ${q}::tsquery` : tx``} and ${visible}`;
    if (cap !== undefined && shortRange) {
      const [indexing, [row]] = await together(
        filling(tx, r),
        tx<{ hits: string[]; total: string }[]>`with span as materialized (${byTime})
          select array(select n from span order by seq desc limit ${s.limit + 1}) as hits, count(*) as total from span`,
      );
      return page((row?.hits ?? []).map(Number), indexing, Number(row?.total ?? 0));
    }
    const [indexing, rows, counted] = await together(
      filling(tx, r),
      tx<{ n: string }[]>`${byTime} order by w.seq desc limit ${s.limit + 1}`,
      cap === undefined ? Promise.resolve(undefined) : tx<{ n: string }[]>`select count(*) as n from (${byTime} limit ${cap + 1}) x`,
    );
    return page(rows.map((row) => Number(row.n)), indexing, cap === undefined ? undefined : Number(counted?.[0]?.n ?? 0));
  }

  const gin = async (from: number, lim: number) =>
    (await tx<{ n: string }[]>`select fleetd_chat_find(${r.machineId}::text, ${r.projectId}::text, ${q}::tsquery, ${from}::bigint, ${since}::bigint, ${until}::bigint, ${lim}::integer) as n`).map((row) => Number(row.n));
  /** The hits before seq `from` through the GIN, up to `upTo` (the cap and one more, unless told). */
  const ginCount = async (from: number, upTo = (cap ?? 0) + 1) => {
    const [row] = await tx<{ n: string }[]>`select fleetd_chat_find_count(${r.machineId}::text, ${r.projectId}::text, ${q}::tsquery, ${from}::bigint, ${since}::bigint, ${until}::bigint, ${upTo}::integer) as n`;
    return Number(row?.n ?? 0);
  };
  if (s.until !== undefined) {
    if (cap === undefined) {
      const [indexing, found] = await together(filling(tx, r), gin(before, s.limit + 1));
      return page(found, indexing);
    }
    const [indexing, [row]] = await together(
      filling(tx, r),
      tx<{ hits: string[] | null; total: string }[]>`select array_agg(n order by ord) filter (where ord <= ${s.limit + 1}) as hits, count(*) as total
        from fleetd_chat_find(${r.machineId}::text, ${r.projectId}::text, ${q}::tsquery, ${before}::bigint, ${since}::bigint, ${until}::bigint, ${Math.max(cap, s.limit) + 1}::integer)
        with ordinality as hits(n, ord)`,
    );
    return page((row?.hits ?? []).map(Number), indexing, Number(row?.total ?? 0));
  }
  // The newest messages first, along the chat's own index. Match FTS in the window before checking visibility so
  // non-matching rows in the 2,000-row window never touch chat_messages.
  const [indexing, [w]] = await together(
    filling(tx, r),
    tx<{ hits: string[] | null; matched: string; floor: string | null; size: string }[]>`with w as materialized (
        select n, seq, fts, created_ms from chat_find_words
        where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq < ${before}::bigint
        order by seq desc limit ${WINDOW}),
      matched as materialized (
        select w.n, w.seq from w where w.created_ms >= ${since}::bigint and w.fts @@ ${q}::tsquery and ${visible})
      select array(select n from matched order by seq desc limit ${s.limit + 1}) as hits,
        (select count(*) from matched) as matched, (select min(seq) from w) as floor, (select count(*) from w) as size`,
  );
  const found = (w?.hits ?? []).map(Number);
  const size = Number(w?.size ?? 0);
  const whole = size < WINDOW;
  if (found.length <= s.limit && !whole) {
    // A rare query: the rest of the chat through the GIN (page + count pipelined together).
    const [rest, counted] = await together(
      gin(Number(w?.floor ?? before), s.limit + 1 - found.length),
      cap === undefined ? Promise.resolve(undefined) : ginCount(before),
    );
    return page([...found, ...rest], indexing, counted);
  }
  if (cap === undefined) return page(found, indexing);
  if (whole) return page(found, indexing, Number(w?.matched ?? 0));
  if (Number(w?.matched ?? 0) / size < DENSE) return page(found, indexing, await ginCount(before));
  // A dense one lately: the newest COUNT_WALK messages counted along the chat's index, where one dense everywhere
  // reaches the cap, then the rest through the GIN, where one dense only lately has few. Neither reads the chat whole.
  // The walk stops at the cap.
  const [walked] = await tx<{ n: string }[]>`select count(*) as n from (select 1 from (
      select n, fts, created_ms from chat_find_words
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq < ${before}::bigint
      order by seq desc limit ${COUNT_WALK}) w
    where w.created_ms >= ${since}::bigint and w.fts @@ ${q}::tsquery and ${visible}
    limit ${cap + 1}) x`;
  const near = Number(walked?.n ?? 0);
  if (near > cap) return page(found, indexing, near);
  const [edge] = await tx<{ seq: string }[]>`select seq from chat_find_words where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq < ${before}::bigint
    order by seq desc offset ${COUNT_WALK - 1} limit 1`;
  if (!edge) return page(found, indexing, near);
  return page(found, indexing, near + (await ginCount(Number(edge.seq), cap + 1 - near)));
}

/** A message found, as a person's search shows it. */
export const hitOf = (m: ChatMessage, terms: Term[]): ChatFindHit => ({
  messageId: m.messageId,
  seq: m.seq,
  createdAt: m.createdAt,
  author: m.author,
  ...(m.by !== undefined ? { by: m.by } : {}),
  ...(m.person !== undefined ? { person: m.person } : {}),
  ...hitText(m.text, m.attachments, terms),
});

/** `chat_find`: a person's search of a bot's chat, newest first, a page at a time, with the count on the first page. */
export async function chatFind(call: Call, input: ChatFindInput): Promise<ChatFindOutput> {
  const { tx, caller } = call;
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  const terms = parseWords(input.words ?? "");
  const has = input.has ?? [];
  const filtered = input.author !== undefined || input.personId !== undefined || input.since !== undefined || input.until !== undefined || has.length > 0;
  // An emptied field finds nothing.
  if (terms.length === 0 && !filtered) return { hits: [], more: false, count: 0 };
  const before = input.before === undefined ? undefined : await seqIn(tx, r, input.before);
  if (input.before !== undefined && before === undefined) throw new ToolError("not_found", `${input.before} is not a message of this chat.`);
  const ms = (t: string | undefined) => (t === undefined ? undefined : parseMs(t));
  const since = ms(input.since);
  const until = ms(input.until);
  const found = await find(call, r, {
    terms,
    filters: { ...(input.author !== undefined ? { author: input.author } : {}), ...(input.personId !== undefined ? { personId: input.personId } : {}), has },
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(before !== undefined ? { before } : {}),
    limit: input.limit ?? FIND_LIMIT,
    ...(before === undefined ? { countUpTo: FIND_COUNT_CAP } : {}),
  });
  const hits = found.messages.map((m) => hitOf(m, terms));
  return {
    hits,
    more: found.more,
    ...(found.count !== undefined ? { count: found.count } : {}),
    ...(found.countMore ? { countMore: true } : {}),
    ...(found.indexing ? { indexing: true } : {}),
  };
}

/** The team's newest messages a search across its bots is first matched on, before the GIN. */
export const ACROSS_WINDOW = 4000;
/** A share of those messages a query matches past which its words are common ones, and how many older ones are then read for them in a row. */
const ACROSS_DENSE = 0.02;
const ACROSS_WALK = 10_000;

/** Whether any of `bots`' chats is still being filled; one from before its words were kept starts being filled. */
async function fillingAny(tx: Tx, bots: readonly ProjectRef[]): Promise<boolean> {
  const rows = await tx<{ machine_id: string; project_id: string; marked: boolean }[]>`
    select b.m as machine_id, b.p as project_id, f.below is not null as marked
    from unnest(${tx.array(bots.map((b) => b.machineId), "text")}, ${tx.array(bots.map((b) => b.projectId), "text")}) as b(m, p)
    left join chat_find_filled f on f.machine_id = b.m and f.project_id = b.p
    where f.below is null or f.below > 1`;
  let on = rows.some((row) => row.marked);
  for (const row of rows) if (!row.marked && (await filling(tx, { machineId: row.machine_id, projectId: row.project_id }))) on = true;
  return on;
}

/**
 * The messages of `bots`' chats that hold every term, at most `limit`: those holding them in a row first, then those of
 * the bot `near`, then the newest. One search over many chats, whose bots the caller picked. The team's newest
 * ACROSS_WINDOW messages are read first, along the words' own key: a common word is found there. What they lack of the
 * best is looked for past them, through the GIN, asked for those chats' rows alone.
 * Only what the asker sees, counts too: a search finds in the chats of whoever searches.
 */
export async function findAcross(run: Pick<Run, "tx" | "team">, bots: readonly ProjectRef[], near: ProjectRef | undefined, terms: Term[], limit: number): Promise<{ hits: { projectRef: ProjectRef; message: ChatMessage }[]; indexing: boolean }> {
  const { tx, team } = run;
  const words = termsQuery(terms).join(" & ");
  if (bots.length === 0 || words === "") return { hits: [], indexing: false };
  const phrase = phraseOf(terms);
  const exact = phrase ? termsQuery([phrase]).join("") : null;
  const inBots = (of: readonly ProjectRef[]) => [tx.array(of.map((b) => b.machineId), "text"), tx.array(of.map((b) => b.projectId), "text")] as const;
  const [machines, projects] = inBots(bots);
  const [indexing, [w]] = await together(
    fillingAny(tx, bots),
    tx<{ hits: string[] | null; tiers: number[] | null; matched: string; floor: string | null; size: string }[]>`with w as materialized (
        select n, machine_id, project_id, fts from chat_find_words order by n desc limit ${ACROSS_WINDOW}),
      matched as materialized (
        select w.n, case when w.fts @@ ${exact}::tsquery then 0 else 2 end + case when w.machine_id = ${near?.machineId ?? ""} and w.project_id = ${near?.projectId ?? ""} then 0 else 1 end as tier
        from w where w.fts @@ ${words}::tsquery and (w.machine_id, w.project_id) in (select b.m, b.p from unnest(${machines}, ${projects}) as b(m, p))),
      best as materialized (
        select w.n, w.tier from (select n, tier from matched order by tier, n desc offset 0) w where ${shown(tx)} limit ${limit})
      select array(select n from best order by tier, n desc) as hits, array(select tier from best order by tier, n desc) as tiers,
        (select count(*) from matched) as matched, (select min(n) from w) as floor, (select count(*) from w) as size`,
  );
  // Each message found, and whether it holds the words in a row.
  const found = new Map((w?.hits ?? []).map((n, i) => [Number(n), Number(w?.tiers?.[i]) < 2]));
  /** How many of the window's are of `tier` or better: 0 in a row and in `near`, 1 in a row, 2 in `near`, 3 the rest. */
  const upTo = (tier: number) => (w?.tiers ?? []).filter((t) => t <= tier).length;
  const add = (ns: readonly number[], inARow: boolean) => {
    for (const n of ns) if (!found.has(n)) found.set(n, inARow);
  };
  if (Number(w?.size ?? 0) === ACROSS_WINDOW) {
    const floor = Number(w?.floor);
    const common = Number(w?.matched) / ACROSS_WINDOW >= ACROSS_DENSE;
    const past = async (q: string, of: readonly ProjectRef[]) => {
      const chats = of.map((b) => quoted(chatToken(team, b))).join(" | ");
      const [ms, ps] = inBots(of);
      return (await tx<{ n: string }[]>`select fleetd_chat_find_across(${ms}, ${ps}, ${`(${chats}) & ${q}`}::tsquery, ${floor}::bigint, ${limit}::integer) as n`).map((row) => Number(row.n));
    };
    // The GIN knows no order of words, so it reads every message holding them all: of common ones the newest ACROSS_WALK (and of `near`'s own) are read instead.
    const walked = async (q: string) =>
      (await tx<{ n: string }[]>`select w.n from (select n, machine_id, project_id, fts from chat_find_words where n < ${floor}::bigint order by n desc limit ${ACROSS_WALK}) w
        where w.fts @@ ${q}::tsquery and (w.machine_id, w.project_id) in (select b.m, b.p from unnest(${machines}, ${projects}) as b(m, p)) and ${shown(tx)}
        order by w.n desc limit ${limit}`).map((row) => Number(row.n));
    if (exact !== null && upTo(near ? 0 : 1) < limit) {
      // Others' in the window may be enough already, and `near`'s older ones still come before them.
      const all = upTo(1) < limit ? (common ? await walked(exact) : await past(exact, bots)) : undefined;
      if (all) add(all, true);
      // Fewer than asked for are all there are, `near`'s among them.
      if (near && (common || !all || all.length === limit)) add(common ? (await newestOf(tx, near, exact, ACROSS_WALK, limit)).hits : await past(exact, [near]), true);
    }
    const all = found.size < limit ? await past(words, bots) : undefined;
    if (all) add(all, false);
    if (near && upTo(2) < limit && (!all || all.length === limit)) {
      // Words the window has a few times over are in the bot's own newest messages as well: read along its chat, without the GIN.
      const own = Number(w?.matched) >= limit * 4 ? await newestOf(tx, near, words, WINDOW, limit) : undefined;
      add(own && (own.whole || own.hits.length === limit) ? own.hits : await past(words, [near]), false);
    }
  }
  if (found.size === 0) return { hits: [], indexing };
  const rows = await tx<{ n: string; machine_id: string; project_id: string; data: ChatMessage }[]>`
    select n, machine_id, project_id, data from chat_messages where n = any(${tx.array([...found.keys()], "int8")})`;
  const tier = (row: (typeof rows)[number]) => (found.get(Number(row.n)) ? 0 : 2) + (row.machine_id === near?.machineId && row.project_id === near.projectId ? 0 : 1);
  const best = rows
    .filter((row) => isChatVisible(row.data))
    .sort((a, b) => tier(a) - tier(b) || Number(b.n) - Number(a.n))
    .slice(0, limit);
  await quoteLeftovers(tx, best.map((row) => row.data));
  return { hits: best.map((row) => ({ projectRef: { machineId: row.machine_id, projectId: row.project_id }, message: row.data })), indexing };
}

/** The newest `limit` messages of `r`'s chat that match `q`, found in its newest `window`; `whole`: it has no more than those. */
async function newestOf(tx: Tx, r: ProjectRef, q: string, window: number, limit: number): Promise<{ hits: number[]; whole: boolean }> {
  const [w] = await tx<{ hits: string[] | null; size: string }[]>`with w as materialized (
      select n, fts from chat_find_words where machine_id = ${r.machineId} and project_id = ${r.projectId} order by seq desc limit ${window})
    select array(select w.n from (select n from w where fts @@ ${q}::tsquery order by n desc offset 0) w where ${shown(tx)} limit ${limit}) as hits, (select count(*) from w) as size`;
  return { hits: (w?.hits ?? []).map(Number), whole: Number(w?.size ?? 0) < window };
}
