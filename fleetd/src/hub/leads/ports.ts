// What the leads area reads from the rest of the hub (hooks.rs, wiring.rs): the
// executor's launch and send, the node's one-lead mode, open requests and decisions, and the hooks of later areas
// (tasks, usage, train, work). Launch and send stay Rust's `Unwired` until the leads start sets them on
// `leadWiring(hub)` (wiring.ts); the reads are wired to the stores they read.
import { readRequest } from "../approvals/store.ts";
import type { Decision, HumanRequest, ProjectRef, ThreadRef, UsageParked } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { listDecisions } from "../ledger/repo.ts";
import { changeRecords, trainArea, trainUnlanded } from "../train/index.ts";
import type { AgentsLine } from "./events.ts";
import type { Whose } from "../claude_accounts/setup.ts";

/** One lead launch (hub/executor `LaunchInput`), the parts the leads area fills in. */
export type LaunchInput = {
  leadGroup?: string;
  /** Whose the launch's first turn is (leads/payer.ts): its Claude account is theirs. Absent: the hub's. */
  payer?: Whose;
  projectId: string;
  prompt: string;
  systemPrompt?: string;
  profile: string;
  choice: import("../projects/chosen.ts").Chosen;
  switching?: true;
  runtimeMode: "approval-required" | "full-access";
  title?: string;
  clientRequestId: string;
  beforeDispatch?: () => () => void;
  /** Started ahead of its first turn: the node starts claude and keeps `prompt` for the first send. */
  ahead?: true;
  /** Resumes the copy staged on the node via `session_restore` (`SessionLaunch.restore`). */
  restore?: true;
};

export type SessionRole = "lead" | "assistant";

export type LeadPorts = {
  launch(machineId: string, input: LaunchInput, role: SessionRole, projectRef?: ProjectRef): Promise<string>;
  /** Sends `message` to the thread, through the offline write queue: true when it was queued for the machine. */
  send(thread: ThreadRef, message: string, clientRequestId: string): Promise<boolean>;
  /** Stops the thread's turn now, as the chat's Stop does; a thread its node no longer has is nothing to stop. */
  interrupt(thread: ThreadRef): Promise<void>;
  /** Ends the thread's process and whatever it runs; the session itself stays, and can go on later. */
  halt(thread: ThreadRef): Promise<void>;
  /** Permanently fence just this session, including queued turns and delayed starts. */
  retire(thread: ThreadRef): Promise<void>;
  oneLeadMode(machineId: string): boolean;
  /** Whether `machineId` is currently reachable (live link and not offline); omitted in pure unit tests. */
  isOnline?(machineId: string): boolean;
};

/** The hooks of later areas (hooks.rs `LeadHooks`), each absent until its area sets it. */
export type LeadHooks = {
  /** The tasks area: the digest's Agents lines, the agents line, live tasks, cancel, an order's leftovers. */
  tasks?: {
    digestLines(r: ProjectRef, since: string | undefined, limit: number): string[];
    agents(r: ProjectRef): AgentsLine;
    cancel(r: ProjectRef, taskId: string, reason: string): Promise<void>;
    leftovers(r: ProjectRef, workstreamId: string): string[];
    /** The closed order's ended tasks go on no more (no wait_ci, no Monitor): those whose waits were dropped. */
    endFor?(r: ProjectRef, workstreamId: string): string[];
    /** Live tasks (of `r`, or every project's). */
    live?(r: ProjectRef | undefined): { taskId: string; projectRef: ProjectRef }[];
    /** Live tasks that work in a repo of their project. */
    liveInRepos?(): { taskId: string; projectRef: ProjectRef; repoId: string }[];
  };
  /** Why no lead may start or take a turn on this hub now: it moved to fleetd cloud (hub/transfer/move.ts). */
  moved?(): string | undefined;
  /** The usage layer: the pause on the machine the lead runs (or would run) on, a thread's park and hold, and when a hold clears. */
  /** `payer`: whose a launch's first turn is (leads/payer.ts), whose login it would run on. */
  usageGate?(r: ProjectRef, runMachine?: string, model?: string, payer?: Whose): string | undefined;
  parkedOf?(thread: ThreadRef): UsageParked | undefined;
  usageHold?(thread: ThreadRef): string | undefined;
  whenClear?(thread: ThreadRef): Promise<void>;
  /** The train's digest lines, and the work area's Elsewhere lines. */
  trainLines?(r: ProjectRef, since: string | undefined): string[] | undefined;
  elsewhere?(r: ProjectRef): string[] | undefined;
  /**
   * A queued `unanswered` wake's text at delivery, for the messages it asks for still unanswered, and their ids, or none
   * (chat/unanswered.ts).
   */
  unansweredAsk?(r: ProjectRef): { text: string; ids: string[] } | undefined;
  /** Whether the project's lead is mid-turn, as its thread last said (chat/flow.ts). */
  leadWorking?(r: ProjectRef): boolean;
};

const unwired = (what: string) => new ToolError("failed", `${what} is not wired in this workspace yet.`);

export type LeadWiring = { ports: LeadPorts; hooks: LeadHooks };

/** The leads area's ports and hooks: other areas set theirs when they start. */
export const leadWiring = (hub: Hub) =>
  hub.area<LeadWiring>("lead_wiring", () => ({
    ports: {
      launch: async () => {
        throw unwired("Launching a lead thread");
      },
      send: async () => {
        throw unwired("Sending to a lead thread");
      },
      interrupt: async () => {
        throw unwired("Stopping a lead's turn");
      },
      halt: async () => {
        throw unwired("Halting a lead thread");
      },
      retire: async () => {
        throw unwired("Retiring a lead thread");
      },
      oneLeadMode: () => false,
    },
    hooks: {},
  }));

/** The project's open secret and approval requests, newest first (approvals/store.rs `list`). */
export function openRequests(hub: Pick<Hub, "db">, r: ProjectRef | undefined, limit: number): HumanRequest[] {
  // Through `requests_by_project`, or `requests_by_state` for every project's.
  return hub.db
    .all<{ data: string }>(
      r
        ? "SELECT data FROM requests WHERE project_key = ?1 AND state = 'open' ORDER BY n DESC LIMIT ?2"
        : "SELECT data FROM requests WHERE state = 'open' ORDER BY n DESC LIMIT ?2",
      [r ? `${r.machineId}/${r.projectId}` : null, Math.max(limit, 1)],
    )
    .map((row) => readRequest(row.data).request);
}

/** Global, project and every workstream-scoped decision in the project. */
export const decisionsInProject = (hub: Hub, r: ProjectRef, limit: number): Decision[] =>
  listDecisions(hub.db.conn, { chain: { projectRef: r }, limit });

/** An order's PRs still in the train: `#<n> <state>` (hooks.rs `unlanded`). */
export const unlanded = (hub: Hub, r: ProjectRef, workstreamId: string): string[] => trainUnlanded(hub, r, workstreamId);

/** Before refusing a close on the last stored state, check the order's queued PRs against GitHub. */
export async function checkQueued(hub: Hub, r: ProjectRef, workstreamId: string): Promise<void> {
  const changes = changeRecords(hub).unlanded(r, workstreamId);
  if (changes.some((c) => c.state === "queued")) await trainArea(hub).train.reconcileQueued(changes);
}
