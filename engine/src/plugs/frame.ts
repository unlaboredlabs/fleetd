// What the frame (instances, requests, jobs, /mcp), people, personal computers, the link and the tailnet ask of private
// code: plugs as in src/plugs.ts, by its rules.
import type { SQL } from "bun";
import type { PersonId } from "fleetd/contracts";
import type { JsonObject } from "fleetd/hub/mcp/rpc";
import type { Clock } from "fleetd/shared/clock";
import type { Caller, Service, Tx } from "../area.ts";
import { plug, type Sql } from "../plugs.ts";
import type { TailnetSeen } from "../tailnet/destination.ts";

const NO_TEAMS = (sql: SQL): Sql => sql`select null::uuid where false`;

// ── People: with what account, and what goes with them ───────────────────────────────────────────────────────────

/** SQL, true when `person`, an id or a column that holds one, may have a personal computer; with `by`, when they already might at that time (ms). */
export const mayUsePersonalComputer = plug((tx: Tx, _person: PersonId | Sql, _by?: Sql): Sql => tx`true`);

/** Told that a person used the workspace at `now` (ms), at most once in `everyMs`. */
export const personUsed = plug(async (_tx: Tx, _personId: PersonId, _now: number, _everyMs: number): Promise<void> => {});

/** What goes with a person removed from the team, in the removal's transaction: their account's link, their limits. */
export const personRemoved = plug(async (_tx: Tx, _personId: PersonId, _now: number): Promise<void> => {});

/** What names a person who deleted their account calls them `name` from now on, in the transaction that renames them. */
export const personErased = plug(async (_tx: Tx, _personId: PersonId, _name: string): Promise<void> => {});

/** The account linked to the person `from` is linked to `to` now: the same person, under the id a move brought. */
export const accountMoved = plug(async (_tx: Tx, _from: PersonId, _to: PersonId): Promise<void> => {});

/** The links of accounts to people the team no longer has go. */
export const strayAccounts = plug(async (_tx: Tx): Promise<void> => {});

// ── fleetd's computers ───────────────────────────────────────────────────────────────────────────────────────────

/** How long a session's computer takes at most to be ready for its first command. */
export const computerReadyMs = plug((): number => 0);

/** SQL, true while a computer of the team's runs. */
export const computersRunning = plug((tx: Tx): Sql => tx`false`);

/** SQL, the rows of the teams that have a computer running, whichever they are: each one's id. */
export const teamsRunning = plug((sql: SQL): Sql => NO_TEAMS(sql));

/** SQL, the rows of the teams whose computers or tailnet the instance holds: each one's id. */
export const teamsHeld = plug((sql: SQL, _instanceId: string): Sql => NO_TEAMS(sql));

/** An instance that stops waits for this before it refuses requests: the answers of models still on their way to computers it holds. */
export const answersDone = plug(async (_service: Service): Promise<void> => {});

// ── The team's machines and its tailnet ──────────────────────────────────────────────────────────────────────────

/** Told that a computer of the team's own joins it, in that transaction, before its row is there. */
export const machineJoins = plug(async (_tx: Tx): Promise<void> => {});

/** Told that a computer of the team's own said hello for the first time, in that transaction. */
export const machineCame = plug(async (_tx: Tx, _clock: Clock, _machineId: string): Promise<void> => {});

/** Told that a machine linked here: what it should hear at once is sent to it. */
export const machineLinked = plug((_service: Service, _team: string, _machineId: string): void => {});

/** The team's tailnet as the gateway that runs in it last saw it. */
export const tailnetSeen = plug(async (_tx: Tx): Promise<TailnetSeen> => ({ state: { status: "off" }, suffix: undefined }));

// ── The service itself ───────────────────────────────────────────────────────────────────────────────────────────

/** What this service calls itself to others, beside its version: in an export it wrote. */
export const serviceName = plug((): string => "fleetd");

/** What this instance was built from: the service's own commit, and fleetd's; "dev" for a checkout that wasn't built. */
export const builtFrom = plug((): { version: string; fleetd: string } => ({ version: "dev", fleetd: "dev" }));

// ── Ops: what the operator of many teams sees and is told ────────────────────────────────────────────────────────

/** What the frame lends the operator's host for one request: who asks, a longer wait for its answer, a socket of no team that says which instance took it. */
export type Lent = { remote: string; idle(seconds: number): void; probe(): Response | undefined };
/** The answer of the operator's own host, `ops`, while the instance drains too; undefined once the request became a socket. */
export const operatorHost = plug(async (_service: Service, _request: Request, _lent: Lent): Promise<Response | undefined> => new Response("not found", { status: 404 }));

/** The answer of a path that is the same on every host but a share link's, a team's or not; undefined for one that isn't. */
export const everyHost = plug((_path: string): Response | undefined => undefined);

/** Whether `name` was a team's that was deleted, and is no team's now. */
export const wasDeleted = plug(async (_service: Service, _name: string): Promise<boolean> => false);

/** The build that waits to be deployed, and when it is: `GET /version` says it. */
export const deployHeld = plug(async (_service: Service): Promise<{ sha: string; at: string } | undefined> => undefined);

/** What this release's private code does that an earlier one doesn't, beside what the areas declare (`Area.abilities`). */
export const abilities = plug((): readonly string[] => []);

/** Where an error nothing else answers for came from: a request, another instance's, an area's beat, or a job of a team's. */
export type ErrorFrom = { in: "http" | "peer" } | { in: "beat"; area: string } | { in: "job"; kind: string; team: string };
/** Told of an unexpected error, which is in the log by then. */
export const noteError = plug((_service: Service, _error: unknown, _from: ErrorFrom): void => {});

// ── Counts ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Where the app of the person who signed in sends its own counts; undefined when nowhere. */
export const appCounts = plug(async (_service: Service, _team: string, _caller: Caller): Promise<AppCounts | undefined> => undefined);
export type AppCounts = { host: string; token: string; distinctId: string; workspaceId: string; test?: true; internal?: true };

// ── Apps that aren't fleetd's ────────────────────────────────────────────────────────────────────────────────────

/** What a key that reaches tools of its own, never the workspace's, sees on /mcp: its list, and a call (undefined for a tool it hasn't). */
export type OwnTools = { list: JsonObject; call(name: string, input: unknown): Promise<{ value: unknown; isError: boolean } | undefined> };
/** The own tools of the caller's key; undefined for a key of the workspace's. */
export const ownTools = plug(async (_service: Service, _team: string, _caller: Caller): Promise<OwnTools | undefined> => undefined);
