// What approvals reaches outside its own table (crates/fleetd/src/hub/approvals/mod.rs `ApprovalNodes`,
// `ApprovalHub`; the real hub's side is usage/wire_approvals.rs). Nodes go over the node link; the rest is the hub's
// store, or a hook (D348) the area that owns it sets: project leads', orders' and intake's are T2246's, automations' T2255's.
import type { Clock } from "../../shared/clock.ts";
import type {
  Automation,
  CheckerNote,
  HubEvent,
  HumanRequest,
  McpServer,
  ProjectApprovals,
  PersonRef,
  ProjectRef,
  RequestState,
  ToolAbout,
  ToolPreview,
} from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { NewRequest, RequestFilter } from "./request.ts";

/** A node command's failure: "offline", "lost", "no_reply", "invalid", "not_found", "old" or "failed". */
export class NodeCommandError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "NodeCommandError";
  }
}

/** One entry of an approved command's `secretEnv`, and the run it is sent with. */
export type SecretEnv = { name: string; secretKey: string; envName?: string };
export type ApprovedRun = { project: ProjectRef; machineId: string; order?: string; requestId: string; argv: string[]; cwd: string; person?: PersonRef };

/** What a node answered a `secret_deliver`. `held`, beside a fingerprint: a sign-in form's fields it took but could not
 * type in, why; it keeps them sealed for the agent's next request_sign_in there. */
export type SecretOutcome = { fingerprint?: string; error?: string; held?: string };

export type GatedOutcome = {
  exitCode?: number;
  outputTail: string;
  timedOut: boolean;
  error?: string;
  /** Only from `resumeGated`: why the node has no result for it either. The command may have run. */
  unknown?: string;
};

/** A session's answer to a tool prompt (fleetd-contracts sessions.rs `PermissionDecision`, tagged by `behavior`). */
export type PermissionDecision = { behavior: "allow"; updatedInput?: unknown } | { behavior: "deny"; message: string };
export type DecidedBy = "lead" | "human" | "policy" | "hub_rule";

/** The prompt a thread's run waits on (sessions.rs `PendingPermission`); `input` absent when over 64 KiB. */
export type PendingPermission = { requestId: string; toolName: string; summary: string; input?: unknown };

/** The node link's request/reply commands approvals sends. Every failure is a `NodeCommandError`. */
export interface ApprovalNodes {
  checkSecretSink(machineId: string, sink: string): Promise<string | undefined>;
  /** `secret_deliver`: `{ sink, sealed, secretKey, envName?, projectId?, requestId?, hold? }`. */
  deliverSecret(machineId: string, input: Record<string, unknown>): Promise<SecretOutcome>;
  /** `gated_run`: `{ argv, cwd, timeoutSec, secretEnv?, requestId }`. */
  runGated(machineId: string, input: Record<string, unknown>): Promise<GatedOutcome>;
  /** `gated_resume`: the result of the approved command the node ran, whose `gated_run` answer was lost. */
  resumeGated(machineId: string, requestId: string, timeoutSec: number): Promise<GatedOutcome>;
  /** The machine's node is linked and its session stream subscribed. */
  isLinked(machineId: string): Promise<boolean>;
  /** `session_call answer`: the decision for the prompt `requestId` the thread's run waits on. */
  answerPermission(
    machineId: string,
    threadId: string,
    requestId: string,
    decision: PermissionDecision,
    by?: DecidedBy,
  ): Promise<void>;
  /** The prompt the thread's run waits on now, with its input. */
  pendingPermission(machineId: string, threadId: string): Promise<PendingPermission | undefined>;
}

/** A variable a node saved for one order's agents. */
export type OrderEnvSaved = {
  project: ProjectRef;
  orderId: string;
  name: string;
  fingerprint: string;
  bytes: number;
  requestId: string;
};

/** One of a lead's actions the approval step judges (hub/project_lead/checker.rs `Action`). */
export type Action = { tool: string; summary: string; input: unknown; preview?: ToolPreview; site?: string };

/** The checker's answer: a plain public read passes on its rule; anything else is its note. */
/** `later`: not now and no card, with what the lead is told (the person's own turn comes next, leads/own_turn.ts). */
export type Checked = { publicRead: true } | { note: CheckerNote } | { later: string };

/** The person who approved a proposed project, whose it becomes: their key's name and person. */
export type ProposalApprover = { name: string; person?: PersonRef; direct?: boolean };

/** The hub policy's first word on a prompt (integrations policy, a project's confirm step, its bridge, automation confirm). */
export type PromptVerdict = { allow: true } | { deny: string } | { ask: ToolPreview };

/**
 * The hooks other areas fill (D348), each with a safe default until they do: order checks refuse, and every
 * prompt files a card for the person.
 */
export type ApprovalHooks = {
  /** Why the project's order can't take a variable now; undefined when it can (projects/order_env.rs `refusal`). */
  orderRefusal(project: ProjectRef, orderId: string): Promise<string | undefined>;
  /** Records a variable a node saved for an order; a string is why it could not (order_env.rs `saved`). */
  orderEnvSaved(saved: OrderEnvSaved, at: string): Promise<string | undefined>;
  /** Whether the thread is the project's lead, the one session the tool prompt relay answers. */
  isLead(project: ProjectRef, threadId: string): Promise<boolean>;
  /** Whether the project's lead may open `site` without asking (false with no site); undefined when unread. */
  siteAllowed(project: ProjectRef, site: string | undefined): Promise<boolean | undefined>;
  /** A person approved a first visit to `site`: from now on it opens without asking. */
  allowSite(project: ProjectRef, site: string, by: string): Promise<void>;
  /** The project's own automation `id`, for `automation_confirm`'s card. */
  ownAutomation(project: ProjectRef, id: string): Promise<Automation | undefined>;
  /**
   * The person approved `automation_confirm`'s card showing `shown`: whether the automation is marked confirmed (only
   * an owner's or admin's approval marks it).
   */
  automationConfirm(project: ProjectRef, shown: unknown, by: string, person?: PersonRef): Promise<boolean>;
  /** The card for a lead's `project_propose`: exactly what approving it makes, or why the proposal is refused. */
  projectProposal(project: ProjectRef, input: unknown): Promise<PromptVerdict>;
  /**
   * A person approved `project_propose`'s card showing `shown`: the project is made here, as theirs. A string is why
   * it was not made; `requestId` keeps a card approved twice (its answer undelivered) from making two.
   */
  projectProposed(project: ProjectRef, shown: unknown, by: ProposalApprover, requestId: string): Promise<string | undefined>;
  /** Whether `id` is an image of the project's own (`chat_file`); if so it becomes the project's, for its card. */
  ownImage(project: ProjectRef, id: string): Promise<boolean>;
  /** How the project's risky actions are approved; undefined when unread. */
  approvalSettings(project: ProjectRef): Promise<ProjectApprovals | undefined>;
  /** The checker's verdict on one of the lead's actions (project_lead/checker.rs `judge`). */
  checkAction(project: ProjectRef, threadId: string, action: Action, settings: ProjectApprovals): Promise<Checked>;
  /** A tool prompt is about to be let through, by a person or a rule: what its area keeps of that, before the tool runs.
   * `askedAt`: when the call it answers was asked for. */
  allowed(project: ProjectRef, threadId: string, tool: string, input: unknown, askedAt: string): void;
  /** What a call's card says of a thing its input names by an id alone (the subject a reply answers, a changed
   * event's title, a shared file's name); undefined: the card says it couldn't be looked up. It waits for this a moment at most (`LOOK_UP_MS`). */
  about(project: ProjectRef, tool: string, input: unknown): Promise<ToolAbout | undefined>;
  /** An action ran without asking: an entry in the project's auto-approved log (checker.rs `auto_approved`). */
  autoApproved(project: ProjectRef, action: Action, by: "checker" | "yolo", reason?: string): Promise<void>;
  /**
   * The project's rules on a prompt the integrations policy had no word on (project_lead confirm.rs `refused`/`preview`,
   * automations calls.rs `confirm_preview`, project_lead bridge.rs `preview`); undefined: no rule, so the approval mode decides.
   */
  promptVerdict(
    project: ProjectRef,
    tool: string,
    input: unknown,
    servers: McpServer[],
    automation: Automation | undefined,
  ): PromptVerdict | undefined;
  /** A fetch or browser visit (project_lead/sites.rs `visit`): its host, `null` for one it can't tell; undefined: no visit. */
  siteVisit(tool: string, input: unknown): string | null | undefined;
  /** The floors every mode keeps (project_lead/review.rs `floor`): why `shown` (the input with its `tool`) is refused. */
  floor(shown: Record<string, unknown>): string | undefined;
  /** A visit whose link carries data (project_lead/review.rs `visit_url` + `carries_data`). */
  visitCarriesData(input: unknown): boolean;
  /** Whether a new mail started what the bot's lead does now in `threadId`: then nothing goes out, in any mode. */
  mailStarted(project: ProjectRef, threadId: string): boolean;
  /** A shell command YOLO still refuses (project_lead/shell_guard.rs `refused`). */
  shellRefused(command: string): string | undefined;
  /** An action the checker never judges (project_lead/checker.rs `always_asks`). */
  alwaysAsks(action: Action): boolean;
  /** The key a new secret request's value is sealed to (the vault's: the hub's own); undefined: the sink machine's. */
  vaultSealTo(): string | undefined;
  moveSecret(answer: HumanRequest, order: string, name: string): boolean;
  /**
   * The value the person gave for `answer`, which the vault still keeps, becomes variable `name` of the bot's order
   * `order` as well and is delivered there (vault/items.ts `reuseSecret`). False: the vault doesn't keep it.
   */
  reuseSecret(answer: HumanRequest, order: string, name: string): boolean;
  /**
   * A secret sealed to the hub's key, kept in the vault and delivered from there: the node's fingerprint and the size.
   * Undefined for one sealed to the sink machine's key, which goes the old way. `undelivered`: an env: or file: sink's
   * node hasn't taken it (why); the vault's fingerprint stands in until it does.
   */
  vaultSecret(
    request: HumanRequest,
    sealed: string,
    by: { name: string; person?: PersonRef; machines: string[] },
  ): Promise<{ fingerprint: string; bytes: number; undelivered?: string } | undefined>;
  /**
   * The vault's secret `secretKey` for an env: or file: sink on `machineId` that wasn't delivered there, sent once more:
   * `why` it still isn't, none once it is; undefined when the vault holds no such secret or it was delivered.
   */
  undeliveredSecret(machineId: string, secretKey: string): Promise<{ why?: string } | undefined>;
  /**
   * `env` as an approved command's node gets it (vault/approved.ts): an entry naming a Vault variable of the command's
   * own bot that no file on the node holds carries its value, sealed to the run's machine for that one run. It goes in
   * the frame to the node only. A string: why the command isn't run, nothing sent.
   */
  sentWithRun(run: ApprovedRun, env: SecretEnv[]): (SecretEnv & { sealed?: string })[] | string;
  /** What to tell the lead of a command the node didn't run (`error`) for want of a secret that such a variable
   * holds: the entry that reads it. Undefined: nothing to add. */
  sentHint(project: ProjectRef, env: SecretEnv[], error: string): string | undefined;
  /**
   * An order's variable the node saved the old way (sealed to it, under the order's bot only) moves into the vault,
   * which then delivers it at each checkout of the bot's repos and lists it in vault_items. Never throws.
   */
  vaultTakeIn(machineId: string): Promise<void>;
  /**
   * A sign-in form's box, sealed to the hub's key: opened and checked, the same fields sealed again to `nodeBox` for
   * its node (`forNode`), and `save`, run once the node filled them, which keeps the login in the team vault when the
   * person ticked "Save to Vault". Never logs or returns a value.
   */
  signIn(request: HumanRequest, sealed: string, nodeBox: string, by: SignInBy): SignInRelay;
  /** A settled sign-in form's agent is told: a task straight away; false: it is the lead's, woken as any request's. */
  signInSettled(request: HumanRequest): Promise<boolean>;
};

/** Who submitted a sign-in form, and whether they ticked "Save to Vault". */
export type SignInBy = { name: string; person?: PersonRef; machines: string[]; save: boolean };

/** A sign-in form's fields for its node, and the vault save run once they filled. */
export type SignInRelay = { forNode: string; save(): { saved?: { itemId: string; label: string }; notSaved?: string } };

export const NOT_PORTED_ORDERS = "The Bun workspace can't set an order's variable yet (src/hub/projects: order_env).";

/** The hooks before their areas set them: order variables refused, project reads unknown, every prompt asks. */
export const defaultHooks = (): ApprovalHooks => ({
  orderRefusal: async () => NOT_PORTED_ORDERS,
  orderEnvSaved: async () => NOT_PORTED_ORDERS,
  isLead: async () => false,
  siteAllowed: async () => undefined,
  allowSite: async () => {},
  ownAutomation: async () => undefined,
  automationConfirm: async () => false,
  projectProposal: async () => ({ deny: "Blocked by fleetd: this workspace can't put a new bot on a card yet." }),
  projectProposed: async () => "this workspace can't create a bot from a card yet",
  ownImage: async () => false,
  approvalSettings: async () => undefined,
  checkAction: async () => ({ note: { verdict: "ask", reason: "the approval checker isn't ported to the Bun workspace yet" } }),
  allowed: () => {},
  about: async () => undefined,
  autoApproved: async () => {},
  promptVerdict: () => undefined,
  siteVisit: () => undefined,
  floor: () => undefined,
  visitCarriesData: () => false,
  mailStarted: () => false,
  shellRefused: () => undefined,
  alwaysAsks: () => false,
  vaultSealTo: () => undefined,
  moveSecret: () => false,
  reuseSecret: () => false,
  vaultSecret: async () => undefined,
  undeliveredSecret: async () => undefined,
  sentWithRun: (_run, env) => env,
  sentHint: () => undefined,
  vaultTakeIn: async () => {},
  signIn: () => {
    throw new ToolError("failed", "This workspace can't take a sign-in form yet.", "Update fleetd on the workspace's machine.");
  },
  signInSettled: async () => false,
});

/** The rest of the hub approvals reads or wakes, over the hub's own store. */
export interface ApprovalHub {
  /** The machine's `boxPubKey`: undefined for no machine, null for one that takes no secrets. */
  boxKey(machineId: string): Promise<string | null | undefined>;
  /** The project's workspace root; undefined when the hub has no record of it. */
  workspaceRoot(project: ProjectRef): Promise<string | undefined>;
  taskClosure?(orderId: string, taskId: string): string | undefined;
  /** Wakes the project's lead with a request's outcome (one event line). */
  wakeRequest(request: HumanRequest): Promise<void>;
  /** The MCP servers the project's sessions are configured from, for the integrations policy. */
  mcpServers(project: ProjectRef): Promise<McpServer[]>;
  /** Resolves a thread event's `(runMachineId, nodeProjectId, threadId)` back to its canonical bot `ProjectRef`. */
  resolveBot?(runMachineId: string, nodeProjectId: string, threadId: string): ProjectRef;
  /** Synchronous fence just before filing or answering a native prompt, after any asynchronous policy reads. */
  promptCurrent?(project: ProjectRef, threadId: string): boolean;
  /** The machine where `project`'s `threadId` currently runs (may differ from `project.machineId` after a lead move). */
  threadMachine?(project: ProjectRef, threadId: string): string;
  /** The bot's own machine, node project id and workspace root, independent of lead placement. */
  runTarget?(project: ProjectRef): { machineId: string; projectId: string; workspaceRoot?: string } | undefined;
}

/** The event log approvals appends to and follows (src/hub/store/events.ts). */
export interface ApprovalEvents {
  append(event: Omit<HubEvent, "seq">): unknown;
  head(): number;
  wait(
    input: { cursor?: number; types?: string[]; timeoutSec: number },
    signal?: AbortSignal,
  ): Promise<{ events: HubEvent[]; cursor: number }>;
}

/**
 * What the tool prompt relay (permissions.ts) reaches of approvals: the hub's `Approvals` is one, and another server
 * may hold its own over its store. Every request read and write is synchronous.
 */
export interface PromptApprovals {
  readonly deps: {
    hooks: ApprovalHooks;
    hub: Pick<ApprovalHub, "mcpServers" | "wakeRequest" | "resolveBot" | "threadMachine" | "promptCurrent">;
    nodes: Pick<ApprovalNodes, "answerPermission" | "pendingPermission">;
    clock: Clock;
    events: ApprovalEvents;
    signal?: AbortSignal;
  };
  /** The prompts a project's checker is judging now (machine, thread, prompt): each is judged once. */
  readonly checking: Set<string>;
  /** Called whenever a checker's verdict landed. */
  readonly idle: Set<() => void>;
  now(): string;
  /** Every request in `states` of `kind`, or none when the store fails. */
  listQuiet(filter: Omit<RequestFilter, "limit">): HumanRequest[];
  /** Opens a request and announces it. */
  create(add: NewRequest): HumanRequest;
  /** Saves a change to a request while it is still `from`, and announces it; a request no longer `from` throws. */
  changeFrom(id: string, from: RequestState, f: (r: HumanRequest) => void): HumanRequest;
  /** An approved request back to open, with why. */
  reopen(id: string, why: string): HumanRequest;
  /** Records `evidence` on a request. */
  note(id: string, evidence: string): HumanRequest;
  /** Runs `f`, logging instead of throwing: a background step's write that may lose to another. */
  quietly<T>(f: () => T): T | undefined;
}
