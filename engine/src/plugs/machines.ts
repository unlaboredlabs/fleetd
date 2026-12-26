// What machines, projects, browser and artifacts ask of the host service: plugs as in ../plugs.ts, by its rules.
import type { ModelProvider, PersonId, ProjectRef } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { ConnectionProbe } from "fleetd/shared/connections";
import type { ClaudeSecretSet } from "fleetd/shared/sessions";
import type { CodingToolId } from "fleetd/shared/tool_options";
import type { Caller, Service, Tx } from "../area.ts";
import { plug, type Sql } from "../plugs.ts";

// ── fleetd's computers ───────────────────────────────────────────────────────────────────────────────────────────

/** Where bot `projectId`, now on fleetd's computers, has its folder there; `was`: the one it had. */
export const botFolder = plug(async (_tx: Tx, _projectId: string, was: string): Promise<string> => was);

/** Why no computer of fleetd's could fetch `repo` for a bot, as the person reads it; undefined when one can. */
export const computerCantFetch = plug(async (_service: Service, _team: string, _repo: string): Promise<{ code: "git" | "invalid"; message: string; fix: string } | undefined> => undefined);

/** Whether an order's variable with that fingerprint is kept for its sessions on fleetd's computers. */
export const orderVarHere = plug(async (_tx: Tx, _projectId: string, _order: string, _name: string, _fingerprint: string): Promise<boolean> => false);

/** The browser profile bot `projectId` had on fleetd's computers from before saved sign-ins, gone. */
export const dropLegacyProfile = plug(async (_service: Service, _team: string, _projectId: string): Promise<void> => {});

/** The copies of sessions' work whose saves were cut off, settled (src/artifacts/objects.ts `takeCopies`). */
export const settleCopies = plug(async (_service: Service, _team: string): Promise<void> => {});

// The copy of a secret that fleetd's computers use: `set` as the app sealed it to them, or none to forget it. A save
// answers the value's fingerprint, none when nothing is kept, and throws why it can't.

/** The key of the model endpoint `id` a team added. */
export const saveConnectionKey = plug(async (_service: Service, _team: string, _tx: Tx, _id: string, _set: ClaudeSecretSet | undefined): Promise<string | undefined> => undefined);

/** The key a test of an endpoint uses: one just sealed, or the one kept for a saved endpoint; undefined while none is. */
export const trialKey = plug(async (_service: Service, _team: string, _from: { sealed: string } | { id: string }): Promise<string | undefined> => undefined);

/** A test of the model endpoint at `address` with `key`: how it is asked and what it serves. By default none is made. */
export const testConnection = plug(
  async (_at: { service: Service; team: string }, _input: { address: string; key?: string; model?: string }): Promise<ConnectionProbe> => ({
    failure: { at: "address", why: "unreachable", text: "This fleetd can't test an endpoint yet" },
  }),
);

/** The value of a variable the team gives a coding tool. */
export const saveToolVariable = plug(
  async (_service: Service, _team: string, _tx: Tx, _tool: CodingToolId, _name: string, _set: ClaudeSecretSet | undefined): Promise<string | undefined> => undefined,
);

/** Forgets the values of `tool`'s variables other than `names`. */
export const forgetToolVariables = plug(async (_tx: Tx, _tool: CodingToolId, _names: readonly string[]): Promise<void> => {});

// ── What private code keeps of a machine ─────────────────────────────────────────────────────────────────────────

/**
 * Private tables with rows by `machine_id` (and `project_id`): which are cleared with a machine that leaves the team,
 * which move with its bots, and which are cleared with a bot deleted. Table names, for the one statement that does each.
 */
export const machineTables = plug((): { readonly machineGone: readonly string[]; readonly botMoved: readonly string[]; readonly botGone: readonly string[] } => ({ machineGone: [], botMoved: [], botGone: [] }));

/** `machine` is leaving the team, in the transaction that removes it. */
export const machineGone = plug(async (_tx: Tx, _clock: Clock, _machine: string): Promise<void> => {});

/** Bot `r` is being deleted, in the transaction that erases it: what the host service keeps of it in rows that stay. */
export const botErased = plug(async (_tx: Tx, _r: ProjectRef): Promise<void> => {});

// ── What a team may keep ─────────────────────────────────────────────────────────────────────────────────────────

/** `recordingsDays`: the most days a recording is kept; `capBytes`: the most the team stores in all, recordings included. */
export type Keep = { recordingsDays: number; capBytes: number };

/** What the transaction's team keeps at `nowMs`: everything. */
export const keepOf = plug(async (_tx: Tx, _nowMs: number): Promise<Keep> => ({ recordingsDays: Number.POSITIVE_INFINITY, capBytes: Number.POSITIVE_INFINITY }));

/** SQL, true when the team ever paid. */
export const everPaid = plug((tx: Tx, _team: string): Sql => tx`false`);

// ── Ops ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Whether `caller` is the operator's own check of the service, whose bots are made to be thrown away. */
export const onlyChecks = plug((_caller: Caller): boolean => false);
