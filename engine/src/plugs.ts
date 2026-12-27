// What shared code asks of private code, each question a plug: a function shared code imports from here and calls, which
// answers what suits one self-hosted team until the cloud fills it (at start, once for the process).
// This file imports types alone, and nothing private: it goes where the shared code goes.
//
// One that answers for a statement gives a piece of SQL, not rows, so the statement asks it in its own round trip.
import type { SQL } from "bun";
import type { ScreenBox } from "fleetd/browser/box_chrome";
import type { LeadText, PersonId, ProjectRef } from "fleetd/contracts";
import type { Limit } from "fleetd/shared/sandbox";
import type { Service, Tx } from "./area.ts";

/** A plug's own two words, beside the call: `fill` gives it the cloud's answer, `filled` whether that was done. */
type Plug<F> = F & { fill(answer: F): void; filled(): boolean };

export function plug<A extends unknown[], R>(usual: (...args: A) => R): Plug<(...args: A) => R> {
  let answer = usual;
  return Object.assign((...args: A) => answer(...args), {
    fill: (given: (...args: A) => R) => void (answer = given),
    filled: () => answer !== usual,
  });
}

/** A piece of a statement on `Tx`, for another to hold. */
export type Sql = SQL.Query<unknown>;

// ── People: who signs in, and with what account ──────────────────────────────────────────────────────────────────

/** A browser's sign-in to the web app: the person's email, their key in each team of theirs, and that key itself, for the check that it still works. */
export type BrowserSession = { email: string; keys: readonly { team: string; keyId: string }[]; keyIn: (team: string) => string };

/** The person signed in to the web app in the browser `request` came from. */
export const browserSession = plug(async (_service: Service, _request: Request): Promise<BrowserSession | undefined> => undefined);

/** SQL, true when `person`, an id or a column that holds one, is linked to an account of their own, beyond the team. */
export const hasAccount = plug((tx: Tx, _person: PersonId | Sql): Sql => tx`false`);

/** Who a team's phone error reports count as across teams: the account behind it, when it has one, and whether the team pays. */
export type Reporter = { account?: string; pays: boolean };

/** The calling team's `Reporter` now (src/app/errors.ts): one self-hosted team has no account and pays nothing. */
export const errorReporter = plug(async (_tx: Tx, _nowMs: number): Promise<Reporter> => ({ pays: false }));

// ── What fleetd says to a person ─────────────────────────────────────────────────────────────────────────────────

/** What goes out to a person, put in the words a team may read: one line fleetd says, a tool's whole answer, or a frame's JSON text. In an answer or a frame a team's own content stays as written. */
export type Words = { line(text: string): string; answer<T>(value: T): T; frame(text: string): string };
const AS_WRITTEN: Words = { line: (text) => text, answer: (value) => value, frame: (text) => text };
export const words = plug((): Words => AS_WRITTEN);

// ── fleetd's computers: agents' sessions that run on no machine of the team's ────────────────────────────────────

/** A session's computer: its guest, its home folder, and the session's folder while it is live. */
export type Computer = { guest: ScreenBox; home: string; cwd?: string };

/** The session's computer, live or kept, from the instance that holds the team's; undefined when it has none now. */
export const computerHere = plug(async (_service: Service, _team: string, _thread: string): Promise<Computer | "elsewhere" | undefined> => undefined);

/** The address of the instance that holds the team's computers (`computerHere` answers there); undefined when none does. */
export const computersAt = plug(async (_service: Service, _team: string): Promise<string | undefined> => undefined);

/** Whether the session's computer is a new one for each start, which nothing of the session outlives. */
export const freshComputer = plug(async (_tx: Tx, _sessionId: string): Promise<boolean> => false);

// Those sessions as rows, for a statement to read in its own round trip: `from ${computerRuns(tx)} r where …`, joined
// like a table. The columns are the ones given here; one more goes to the cloud's piece and to this one alike. To be
// read only: a statement that writes them, or reads them `for update`, is a plug of its own.

/** Each session there: `state` is starting, live or stopped, `launch` and `summary` as the session's own (SessionLaunch, SessionSummary). */
export const computerSessions = plug((tx: Tx): Sql => tx`(select null::uuid as team_id, null::text as session_id, null::text as state, null::jsonb as launch, null::jsonb as summary,
  null::jsonb as prompts, null::jsonb as monitors, null::boolean as superseded where false)`);

/** Each run of those sessions: `info` is its RunInfo, `stopped_previous` whether it stopped the run before it. */
export const computerRuns = plug((tx: Tx): Sql => tx`(select null::uuid as team_id, null::text as session_id, null::text as run_id, null::text as text, null::jsonb as info,
  null::boolean as stopped_previous where false)`);

/** The start under way of each that isn't up yet: `capacity_ms` since when it waits in line for a computer, `line` why, in a person's words. */
export const computerStarts = plug((tx: Tx): Sql => tx`(select null::uuid as team_id, null::text as session_id, null::text as step, null::bigint as first_ms, null::bigint as next_ms,
  null::text as reason, null::text as line, null::text as error, null::bigint as capacity_ms, null::bigint as free_ms, null::bigint as told_ms where false)`);

/** The computer each of them has now: `unreached_ms` since when it can't be reached, `folder_heads` the copies of its bot's folders it began with. */
export const computerBoxes = plug((tx: Tx): Sql => tx`(select null::uuid as team_id, null::text as session_id, null::bigint as unreached_ms, null::jsonb as folder_heads where false)`);

/** Whether the team's agents may run on fleetd's computers at all. */
export const providedOn = plug(async (_tx: Tx): Promise<boolean> => false);

/** Where the team's agents may be placed beside its own machines at `nowMs`, and how many more at each. */
export const providedLimits = plug(async (_tx: Tx, _nowMs: number): Promise<Limit[]> => []);

/** Why no computer may run for the team at `nowMs`; undefined while they may. */
export const heldAt = plug(async (_tx: Tx, _nowMs: number): Promise<string | undefined> => undefined);

/** What the team may run on them at `nowMs`: how many at once, of what size at most, and by what (`tier`: credits, free or its plan's name). */
export type ComputersAllowed = { atOnce: number; largest: { cpu: number; memGb: number }; tier: string };
export const computersAllowed = plug(async (_tx: Tx, _nowMs: number): Promise<ComputersAllowed> => ({ atOnce: Infinity, largest: { cpu: Infinity, memGb: Infinity }, tier: "" }));

// ── The team's own computers ─────────────────────────────────────────────────────────────────────────────────────

/** Which addresses a computer of the team's may call for a model endpoint someone added: `public`, the public internet's, and the team's own tailnet's where that is known; `as_added`, the endpoint's own address wherever it leads, for a service that runs on the team's own network. */
export type EndpointReach = "public" | "as_added";
/** …asked at each launch on such an endpoint (src/projects/connections.ts). Any answer but `as_added`, and none, is `public`. */
export const endpointReach = plug((): EndpointReach => "public");

// ── Ops: what the operator of many teams turned off ──────────────────────────────────────────────────────────────

/** Whose previews are off: teams' ids, or `all` (src/share_links/limits.ts). Read at every beat. */
export const previewsOff = plug(async (_service: Service): Promise<ReadonlySet<string>> => new Set());

/** What one team's previews may take of an instance: requests a minute, connections to its machines at once, bytes an hour both ways, and one request's bytes. Infinity is no cap. */
export type PreviewCaps = { requestsPerMinute: number; connections: number; bytesPerHour: number; requestBytes: number };

/** The caps on a team's previews, given the usual ones (src/share_links/limits.ts), which also stand for any that comes back missing or as no number above 0. */
export const previewCaps = plug((usual: PreviewCaps): PreviewCaps => usual);

/** Told of the bytes this instance sent or took on its sockets: a live screen's frames, or anything else's. */
export const noteTraffic = plug((_service: Service, _kind: "screens" | "websockets", _bytes: number): void => {});

/** What a team does for the first time only once. */
export type First = "bot" | "message" | "agent" | "merged_change";
/** Told, in the transaction that does it, each time a team does what may be its first: only the first counts. */
export const noteFirst = plug(async (_tx: Tx, _service: Service, _what: First, _by: { atMs: number; personId?: string }): Promise<void> => {});

// ── Outside agents: connected apps and keys (no such connections self-hosted) ────────────────────────────────────

/** The sentinel machine id an outside agent's side of an ask carries; undefined when there are none. */
export const outsideMachine = plug((): string | undefined => undefined);

/** Refusal words when a lead names an outside agent instead of a bot in `project_message`; undefined when none matches. */
export const outsideTarget = plug(async (_tx: Tx, _name: string): Promise<{ message: string; fix: string } | undefined> => undefined);

/** Answers an outside agent's ask when `asked.from` is one; undefined when `asked.from` is a bot. */
export const outsideReply = plug(
  async (
    _tx: Tx,
    _service: Service,
    _from: ProjectRef,
    _asked: { handle: string; from: ProjectRef; to: ProjectRef },
    _text: string,
    _helpers: {
      title: () => Promise<string>;
      noteSent: (by: string, requestId: string, lead: LeadText & { to: string }) => Promise<void>;
    },
  ): Promise<{ handle: string; projectRef: ProjectRef; title: string; next: string } | undefined> => undefined,
);

/** Tells an outside agent when its ask's order closes; returns true when `asked.from` is an outside agent (never wakes a lead). */
export const outsideOrderNews = plug(
  async (
    _tx: Tx,
    _asked: { handle: string; from: ProjectRef; to: ProjectRef },
    _event: { type: string; data: Record<string, unknown> },
    _what: string,
    _title: () => Promise<string>,
  ): Promise<boolean> => false,
);

/** The footer a bot's lead reads under an outside agent's chat message; undefined when the message isn't from one. */
export const outsideMessageFooter = plug((_name: string, _clientRequestId: string | undefined): string | undefined => undefined);

/** Updates outside agents' picked bots when `projectIds` move from machine `from` to `to`. */
export const outsideBotsMoved = plug(async (_tx: Tx, _from: string, _to: string, _projectIds: readonly string[]): Promise<void> => {});

/** Removes an erased bot from outside agents' picked lists. */
export const outsideBotErased = plug(async (_tx: Tx, _project: ProjectRef): Promise<void> => {});
