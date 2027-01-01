// What running agents (src/tasks), and the areas beside it, ask of the host service: where agents run, and what holds
// or stops one on fleetd's computers. Plugs as in ../plugs.ts, by its rules.
import type { KnownModelProvider, ProjectRef, Task, ThreadRef } from "fleetd/contracts";
import type { Limit } from "fleetd/shared/sandbox";
import type { Service, Tx } from "../area.ts";
import { plug } from "../plugs.ts";

// ── fleetd's computers: agents' sessions that run on no machine of the team's ────────────────────────────────────

/** A writer restarted in a new checkout can get these parts of its handoff there. Undefined to ask the old node. */
export type HandoffWork = { workspace: string; commits: string; uncommitted: string };
export const hostedHandoff = plug((_sessionId: string): HandoffWork | undefined => undefined);

/** The newest whole reply of the session's agent, or the newest that ends with `ends`, where the service keeps every
 * message itself. Undefined for a session on a machine, whose own copy is read. */
export const wholeReply = plug(async (_tx: Tx, _sessionId: string, _ends?: string): Promise<string | undefined> => undefined);

/** A start under way there: the step it is `doing`, the setup command it runs, since when, and its next look. `inLine`:
 * why it waits in line; `failed`: why its last try didn't start. */
export type ComputerStart = { doing: string; setup?: string; firstMs: number; nextMs: number; inLine?: string; failed?: string };

/** The starts under way of `sessionIds`, by session id. */
export const startsOf = plug(async (_tx: Tx, _sessionIds: string[]): Promise<Map<string, ComputerStart>> => new Map());

/** Whether the session keeps a command in its background that may still wake its agent. */
export const wakesItself = plug(async (_tx: Tx, _nowMs: number, _sessionId: string): Promise<boolean> => false);

/** Whether a person's own sign-in with `provider`, by its account's key, is there for their agents. */
export const signinThere = plug(async (_tx: Tx, _provider: KnownModelProvider | "claude", _account: string): Promise<boolean> => false);

/** Why the task's start there failed as `said`, when what its profile runs on isn't there: the line it waits with on its
 * bot's own computer, by that one's name. Undefined for any other failure. */
export const unfitStart = plug(async (_tx: Tx, _task: Task, _said: string): Promise<((machine: string) => string) | undefined> => undefined);

/** Moves agents that wait for a computer there back to their bot's own, once it has room; whether any still waits. */
export const goHome = plug(async (_tx: Tx, _service: Service): Promise<boolean> => false);

/** What the answer to a spawn says of an agent that waits long for a computer there; undefined when it doesn't. */
export const spawnedInLine = plug(async (_service: Service, _team: string, _task: Task): Promise<string | undefined> => undefined);

// ── Where agents run: the team's own computers, or fleetd's ──────────────────────────────────────────────────────

/** Where the team's agents run: on its own computers only, on those first and then fleetd's, or on fleetd's only. */
export type AgentsOn = "own_only" | "own_first" | "hosted_only";

/** Only the lead's state asks for the default for this bot alongside the workspace pick. A host that
 * answers just the pick leaves the line as it was. */
export type AgentLine = {
  bot: ProjectRef;
  /** "local": the work needs this bot's machine, even if the workspace setting prevents a start there. */
  placement?: "own_only" | "hosted_default" | "local";
  /** When only some programs default to fleetd's computers, their display names. */
  programs?: string[];
};

/** Always returns the workspace pick. When asked, also fills in the bot's placement for its lead. */
export const pickOf = plug(async (_tx: Tx, _line?: AgentLine): Promise<AgentsOn> => "own_only");

/** Whether an agent of a bot on the team's own computer may run on fleetd's computers instead. */
export const spills = plug(async (_tx: Tx): Promise<boolean> => false);

/** Why the task's profile wouldn't run on fleetd's computers: no sign-in or key for its model there, its model's address
 * out of their reach, or a workspace key its person may not use. Undefined when it would. */
export const profileUnfit = plug(async (_tx: Tx, _task: Task): Promise<{ why: "signin" | "endpoint" | "barred" } | undefined> => undefined);

/** fleetd's computers as the slot board counts them: their at-once limits, the team's pick, whether agents of its own
 * computers' bots go there, and those of its computers that can't run agents now, each with why. */
export type HostedRoom = { limits: Limit[]; pick: AgentsOn; spill: boolean; unable: Map<string, string> };

/** Asked for every start, in the same round trips as the board's own reads (src/tasks/slots.ts). */
export const hostedRoom = plug(async (_tx: Tx, _nowMs: number): Promise<HostedRoom> => ({ limits: [], pick: "own_only", spill: false, unable: new Map() }));

/** For a task whose next start is a send into its session on fleetd's computers, which goes on with the account it
 * has: that account's usage key, none for a session on no account there. Undefined for any other start. */
export const sentOn = plug(async (_tx: Tx, _task: Task): Promise<{ key: string | undefined } | undefined> => undefined);

/** Whether fleetd's computers would take the task, whose bot's work is on `machineId`. Undefined where there are none,
 * so its account on that machine says. */
export const takesTask = plug(async (_tx: Tx, _service: Service, _task: Task, _machineId: string): Promise<boolean | undefined> => undefined);

/** The same for a task known to have an account there, by its bot and its profile alone. */
export const fitsThere = plug(async (_tx: Tx, _task: Task, _machineId: string): Promise<boolean> => false);

/** Why a task its lead asked to run on fleetd's computers can't; undefined when it can. */
export const hostedRefusal = plug(async (_tx: Tx, _task: Task): Promise<string | undefined> => "Fleetd's computers aren't available in this workspace.");

/** Whether the task runs on fleetd's computers only, though its bot is on the team's own: its thread, or its bot's
 * folder, is there. `refused`: why it can't go on there now. Undefined for one the board places. */
export const goesThere = plug(async (_tx: Tx, _task: Task, _thread: ThreadRef | undefined): Promise<{ refused?: string } | undefined> => undefined);

/** The board's `reason` for a task that waits on `machineId`, as the team reads it. */
export const waitWords = plug(async (_tx: Tx, _task: Task, _machineId: string, reason: string): Promise<string> => reason);

/** What the bot's computer refused to seal for fleetd's computers, so the task waits rather than go on there without
 * it, as its line; undefined when nothing is. */
export const sealRefused = plug(async (_tx: Tx, _task: Task): Promise<string | undefined> => undefined);

/** Has a computer of `size` begun for an agent of the bot about to start there: `agent` says which order's it is and the
 * model it runs on (Claude's own without one), for whom the bot runs some agents another way. Never awaited, and never fails. */
export const computerSoon = plug(
  (_service: Service, _team: string, _projectId: string, _size: { cpu: number; memGb: number } | undefined, _agent: { orderId: string; model?: string }): void => undefined,
);

// ── What stops or holds work on fleetd's computers ───────────────────────────────────────────────────────────────

/** Whose work something is: its bot, and the person who started it. */
export type Whose = { projectId?: string; personId?: string };

/** Why a limit stopped `whose` work there: `line` for the chat, `reason` in a few words, `why` as its agent and lead
 * read it. Undefined while it may run. */
export const stoppedFor = plug(async (_tx: Tx, _whose: Whose): Promise<{ line: string; reason: string; why: string } | undefined> => undefined);

/** Why an agent's computer was stopped from outside its work, a limit its team reached for one: `why` as the agent reads it,
 * `line` for the chat, `wait` as the queue says it (`line` without one). */
export type HeldEnd = { why: string; line: string; wait?: string };

/** What stopped the task's computer there that was none of its own doing; undefined when nothing did. */
export const heldEnd = plug(async (_tx: Tx, _task: Task): Promise<HeldEnd | undefined> => undefined);

/** Why the team's computers there are held, in a few words, as the team was last told; undefined while they may run. */
export const heldSaid = plug(async (_tx: Tx): Promise<string | undefined> => undefined);

/** Why the team can't start a computer there now, of `size` when given: `line` for the chat, `reason` in a few words.
 * Undefined while it can. Worked out now, where `heldSaid` is what was said. */
export const heldNow = plug(async (_tx: Tx, _nowMs: number, _size?: { cpu: number; memGb: number }): Promise<{ line: string; reason: string } | undefined> => undefined);

/** Why a task that waits for a slot there waits, before the board's own line; `full` is that line, given when it may
 * say the team's agents fill what it runs at once. Undefined when only the board's holds. */
export const slotWait = plug(async (_tx: Tx, _nowMs: number, _task: Task, _full?: string): Promise<string | undefined> => undefined);

/** Why the team can't have a computer of `size` there; undefined when it can. */
export const sizeRefused = plug(async (_tx: Tx, _nowMs: number, _size: { cpu: number; memGb: number }): Promise<string | undefined> => undefined);
