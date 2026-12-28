// Plugs for automations, status, usage, approval checks, and the merge train: declared here with self-hosted defaults,
// which a service that runs fleetd for others may fill. Imports types and `plug` alone.
import type { ClaudeAccount, Effort, ProjectRef } from "fleetd/contracts";
import type { LaunchOptions } from "fleetd/hub/executor/launch_call";
import type { ToolError } from "fleetd/shared/errors";
import type { McpSessionServer } from "fleetd/shared/sessions";
import type { Service, Tx } from "../area.ts";
import { plug } from "../plugs.ts";
import type { Stop } from "../vault/account_stop.ts";
import type { Refusal } from "../vault/claude_accounts.ts";

// ── Looks and checks asked of the model directly, with no session of their own ────────────────────────────────

/** What a direct look asks of the Messages API, and what it answers. */
export type LookAsk = { prompt: string; model: string; effort: Effort; web: boolean; tools: string[]; servers: McpSessionServer[] };
export type LookAnswer = { text: string; costUsd?: number };

/** What to ask directly for a look that needs no session; undefined to run it in one. */
export const directLookAsk = plug(
  async (
    _tx: Tx,
    _project: ProjectRef,
    _account: ClaudeAccount | Refusal | undefined,
    _prompt: string,
    _options: LaunchOptions,
    _tools: string[],
  ): Promise<LookAsk | undefined> => undefined,
);

/** Asks a direct look (`directLookAsk`'s) and gives its answer; unavailable self-hosted. */
export const directLook = plug(async (_service: Service, _team: string, _ask: LookAsk): Promise<LookAnswer> => {
  throw new Error("Direct looks are unavailable self-hosted.");
});

/** Extracts the account stop from a failed direct look error, if any. */
export const directLookStop = plug((_error: unknown): Stop | undefined => undefined);

/** Asks an approval check of the model directly; undefined to run it in a session. */
export const directCheck = plug(
  async (
    _service: Service,
    _team: string,
    _launch: { machineId: string; options: { claudeAccount?: { kind: string }; model?: readonly [string, Effort?] } },
    _ask: { prompt: string; systemPrompt?: string; limitMs: number },
  ): Promise<string | undefined> => undefined,
);

// ── Mail watches: whose account an incoming mail is for, and a watch's end ────── ────────────────────────────────

/** The workspace that owns a Composio Google account id for an incoming mail webhook; undefined when unknown. */
export const googleAccountTeam = plug(async (_service: Service, _accountId: string): Promise<string | undefined> => undefined);

/** Ends the outside trigger of a mail watch once no watch uses it. `accountId`: whose mail it tells of. */
export const endMailWatch = plug(async (_tx: Tx, _triggerId: string, _accountId: string): Promise<void> => {});

// ── Spend shown with status and usage (self-hosted has none) ─ ───────────────────────────────────────────────────

/** One range's computer time and spend, for a bot and a person where it is told apart. */
export type UsageSpent = { range: number; bot?: string; person?: string; ms: number; units: number };

/** Computer time and spend over `ranges`; undefined where none is counted. */
export const usageSpend = plug(
  async (_tx: Tx, _ranges: readonly (readonly [number, number])[]): Promise<{ spent: UsageSpent[]; currency: string; unitsPerCent: number } | undefined> => undefined,
);

/** The bots stopped by a spend limit right now (projectId -> reason), read in one query. */
export const stoppedBots = plug(async (_tx: Tx): Promise<ReadonlyMap<string, string>> => new Map());

/** The kind of the job that still brings the use of sessions on computers of the service's into the rows usage is read from: a total waits while there is one. */
export const computerUsageJob = plug((): string | undefined => undefined);

// ── What of fleetd isn't served ──────────────────────────────────────────────────────────────────────────────────

/** The contract's tools that aren't served, by name: the apps hide their controls. */
export const leftOutTools = plug((): readonly string[] => []);

// ── Merge train: a limit on what a team stores (self-hosted has none) ────────────────────────────────────────────

/** The refusal when the workspace stores more than its limit; undefined when it doesn't, or has none. */
export const rowsOver = plug((_service: Service, _team: string): ToolError | undefined => undefined);
