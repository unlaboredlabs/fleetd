// What a bot's lead asks of the host service: plugs as in ../plugs.ts, whose rules hold here too.
import type { ProjectRef } from "fleetd/contracts";
import type { Service, Tx } from "../area.ts";
import type { LeadOp } from "../leads/calls.ts";
import { plug, type Sql } from "../plugs.ts";

// ── Rows of the sessions on fleetd's computers, read like those in ../plugs.ts ───────────────────────────────────

/** Each item of those sessions' threads, in the order `n`: `body` is a message's (`message`, ThreadMessage) or another item's (ThreadItem). */
export const computerItems = plug((tx: Tx): Sql => tx`(select null::uuid as team_id, null::text as session_id, null::text as item_id, null::boolean as message,
  null::bigint as n, null::jsonb as body where false)`);

/** Those stopped whose computer is kept, as its work isn't saved yet. */
export const computersKept = plug((tx: Tx): Sql => tx`(select null::uuid as team_id, null::text as session_id where false)`);

/** The moves of leads to a machine of the team's own as no computer was free for them (`moveOpen`): `carried_runs` the runs whose messages the session on `target` took over. */
export const capacityMoves = plug((tx: Tx): Sql => tx`(select null::uuid as team_id, null::text as session_id, null::text as bot_machine_id, null::text as bot_project_id,
  null::text as target, null::text[] as carried_runs where false)`);

// ── A lead on fleetd's computers ─────────────────────────────────────────────────────────────────────────────────

/** The folder a bot has on its lead's computer there, before it has one on record; undefined where a bot has none. */
export const botFolderThere = plug((_projectId: string): string | undefined => undefined);

/** When the session, waiting in line for a computer, asks again, its start locked until `tx` ends; undefined when it isn't in line. */
export const nextInLine = plug(async (_tx: Tx, _sessionId: string): Promise<number | undefined> => undefined);

/** The sessions the SQL `sessions` finds leave the line for a computer, and those behind them move up. */
export const leaveLine = plug(async (_tx: Tx, _sessions: Sql, _nowMs: number): Promise<void> => {});

/** A session launched there and not up yet opens with `prompt` instead of the message it was launched with. */
export const opensWith = plug(async (_tx: Tx, _sessionId: string, _prompt: string): Promise<void> => {});

/** The yeses a person gave the session that its agent hasn't heard are taken back; their prompts. */
export const takeBackYeses = plug(async (_tx: Tx, _sessionId: string): Promise<string[]> => []);

/** A transcript's `pieces` kept as the copy the session starts from there, unless it has one; whether it was. */
export const keepTranscript = plug(async (_service: Service, _team: string, _session: string, _pieces: AsyncIterable<Uint8Array>): Promise<boolean> => false);

/** Whether the bot's lead is moving to a machine of the team's own as no computer was free for it: no other start of it runs meanwhile. */
export const moveOpen = plug(async (_tx: Tx, _bot: ProjectRef): Promise<boolean> => false);

/** Whether a message for the bot's lead waits for such a move; a lead in line that a machine could take begins one. */
export const heldForMove = plug(async (_tx: Tx, _service: Service, _bot: ProjectRef, _sessionId: string): Promise<boolean> => false);

/** What is kept of an erased bot's moves goes. */
export const movesErased = plug(async (_tx: Tx, _bot: ProjectRef): Promise<void> => {});

// ── What a lead hears, and what it may call ──────────────────────────────────────────────────────────────────────

/** Whether a start held back for `reason` only waits, and isn't failing. */
export const onlyWaits = plug((_reason: string): boolean => false);

/** The words a lead's start that didn't come up is said in, of its machine's `message`; `there`: on fleetd's computers. */
export const notStartedWords = plug((message: string, _there: boolean): string => message);

/** What agents may call beside the calls every fleetd answers, by the call's `op`. */
export const cloudCalls = plug((): Readonly<Record<string, LeadOp>> => ({}));

/** Refuses an agent's call `op` that writes while the team is over what it may store: throws the ToolError it hears. */
export const roomForCall = plug((_service: Service, _team: string, _op: string): void => {});

/** Whether every running instance, and the build each could go back to, reads a lead's drafts as this one writes them. */
export const draftReaders = plug(async (_tx: Tx, _service: Service): Promise<boolean> => true);
