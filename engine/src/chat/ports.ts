// What chat reaches in other areas, each behind a small interface: the area's own functions, or a stand-in until that
// area fills the seam:
//
// - `link`: a machine's node, whichever instance holds its socket: the link area's `links(service)` and
//   `machineLink(tx, …)`.
// - `leads`: the project's lead and its work. A message for the lead, a wake with a request's outcome and a stop are
//   jobs of the leads area's kinds (`leads.chat_message`, `leads.wake`, `leads.stop`), queued here; a message's job
//   starts as the sender's transaction commits, on the sender's instance (src/jobs.ts `soonKind`). The leads area
//   fills the seam as an instance starts (src/leads/chat.ts): whether the lead works, and what a stop came to.
//   `LEADS_PENDING` is the stand-in without that area: no lead is working, and a stop finds nothing running.
// - `vault`: a secret the app sealed: kept in the vault and delivered from it, or handed to its sink's node as it came
//   (`secret_deliver`). The vault area fills the seam as an instance starts (src/vault/chat.ts). `NO_VAULT` is a
//   test's stand-in: a vault that keeps nothing, and every node offline.
// - `attachments`: a message's files (src/artifacts/attachments.ts), which that area fills as an instance starts.
//   `NO_ATTACHMENTS` is the default until then: no upload exists, so a message that names one is refused as the hub
//   refuses an unknown upload, and a lead's media block shows as its text.
// - `orderVars`: an order's variables (src/projects/order_env.ts): whether the order can take one now, and what its
//   node saved. The projects area fills the seam as an instance starts: chat doesn't import that area, which reaches
//   chat back through the orders and leads areas. `NO_ORDER_VARS` is the default until then: no order takes one.
//
// The chosen seams live per instance (`perInstance`): a test fills them with fakes on the instance it drives. Nothing
// in them is state: they say where to reach, not what was reached.
import type { AttachmentId, AttachmentRef, ChatMessage, ChatPart, HumanRequest, ModelChip, ProjectRef } from "fleetd/contracts";
import type { ApprovedRun, SecretEnv } from "fleetd/hub/approvals/ports";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Clock } from "fleetd/shared/clock";
import type { HubFrame, NodeFrame, REPLY_OF, RequestTag } from "fleetd/shared/node_link";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { ToolError } from "fleetd/shared/errors";
import { addJob, afterCommit, type Call, type Caller, messageKind, perInstance, type Service, soonKind, type Tx } from "../area.ts";
import { links, machineLink } from "../link/area.ts";
import type { OrderVarSaved } from "../projects/order_env.ts";

/** What chat reads of a machine's link (the link area's `MachineLink`, the fields chat needs). */
export type LinkState = { linked: boolean; linkId: number; capabilities: readonly string[] };

export type Link = {
  /**
   * Sends a frame that wants no reply, on whichever instance holds the link: rejects with a NodeCommandError
   * (offline, lost). Where the link is, it reads in the caller's transaction `tx`, never in one of its own: a job's
   * handler sends while its job's transaction is open, and a second connection under it can wait on the pool for ever.
   */
  send(service: Service, team: string, machineId: string, frame: HubFrame, tx: Tx, linkId?: number): Promise<void>;
  /** A request and its reply, waited for in memory as on the hub. Never called inside a transaction: it waits minutes. */
  request<T extends RequestTag>(service: Service, team: string, machineId: string, frame: HubFrame<T>, options?: { waitSec?: number; linkId?: number }): Promise<NodeFrame<(typeof REPLY_OF)[T]> & { id: string }>;
  /** The machine's link as its row says, read in the caller's transaction; undefined for a machine that never linked. */
  state(tx: Tx, machineId: string): Promise<LinkState | undefined>;
};

const offline = (machineId: string) => new NodeCommandError(machineId, "offline", `${machineId}'s node is not linked to the workspace`);

/** The link area's: a frame goes to whichever instance holds the machine's socket, found in the caller's transaction. */
export const LINK: Link = {
  send: (service, team, machineId, frame, tx, linkId) => links(service).send(team, machineId, frame, { tx, linkId }),
  request: (service, team, machineId, frame, options = {}) => links(service).request(team, machineId, frame, options),
  state: (tx, machineId) => machineLink(tx, machineId),
};

/** What a stop of the project's work did, in `chat_stop`'s and `project_stop`'s terms. */
export type Stopped = {
  /** The lead's turn was interrupted; undefined when its machine didn't say so: it may still work. */
  lead: boolean | undefined;
  orders: number;
  cancelled: number;
  /** Agents still working after it. */
  left: number;
  offTrain: number[];
  /** The one person whose requests it ended, in a team of several: the others' go on. */
  only?: string;
};

/** Who pressed Stop: the key, and its person when it has one. */
export type Presser = { keyId: string; name: string; person?: { personId: string; name: string } };

export type Leads = {
  /** Whether the project's lead is mid-turn. */
  working(tx: Tx, r: ProjectRef): Promise<boolean>;
  /** Which of `refs` have a lead mid-turn, in one statement: by `machineId/projectId`. */
  workingMany?(tx: Tx, refs: readonly ProjectRef[]): Promise<Set<string>>;
  /**
   * A held message for the lead: the lead area takes it and releases it (`release` below) once its session has it.
   * Runs in the sender's transaction.
   */
  deliver(tx: Tx, r: ProjectRef, message: ChatMessage, options: { now: boolean; tz?: string }): Promise<void>;
  /** Wakes the lead with one line (a request's outcome), in the caller's transaction. */
  wake(tx: Tx, r: ProjectRef, line: string): Promise<void>;
  /**
   * A settled sign-in form of a task's browser session: the task is told at once, in the caller's transaction (the
   * hub's `signInSettled`). False: the form is the lead's, woken as any request's.
   */
  signedIn(tx: Tx, r: HumanRequest): Promise<boolean>;
  commandRan(tx: Tx, r: HumanRequest, taskId: string, text: string): Promise<void>;
  /**
   * Stops the lead's turn, the project's open orders and its agents. Waits on the lead's machine, so the caller holds
   * no transaction. `said` writes what it came to, in the transaction that finishes it (`source`: the line's own).
   */
  stop(service: Service, team: string, r: ProjectRef, by: Presser, reason: string | undefined, said: (tx: Tx, stopped: Stopped, source?: string) => Promise<void>): Promise<Stopped>;
};

/** The job kinds the leads area will declare: chat queues them, the leads area runs them. */
export const LEAD_MESSAGE_JOB = "leads.chat_message";
export const LEAD_STOP_JOB = "leads.stop";
export const LEAD_WAKE_JOB = "leads.wake";
// A person waits on a message's job: it doesn't wait for the jobs loop's next round.
messageKind(LEAD_MESSAGE_JOB);
// Nor does the rest of a person's Stop (its orders and agents) wait behind the team's other jobs.
soonKind(LEAD_STOP_JOB, true);

export const LEADS_PENDING: Leads = {
  working: async () => false,
  deliver: async (tx, r, message, options) => {
    // The first step of a reply's timeline in the log, before its job's kick.
    afterCommit(tx, () => console.log(`chat: message ${message.messageId} queued for its lead (${r.machineId}/${r.projectId})`));
    await addJob(tx, LEAD_MESSAGE_JOB, { projectRef: r, messageId: message.messageId, ...options });
  },
  wake: async (tx, r, text) => {
    await addJob(tx, LEAD_WAKE_JOB, { projectRef: r, line: "request", text });
  },
  signedIn: async () => false,
  commandRan: async () => {},
  stop: async (service, team, r, by, reason, said) => {
    const stopped: Stopped = { lead: false, orders: 0, cancelled: 0, left: 0, offTrain: [] };
    await service.db.transaction(team, async (tx) => {
      await addJob(tx, LEAD_STOP_JOB, { projectRef: r, by: by.keyId, ...(reason !== undefined ? { reason } : {}) });
      await said(tx, stopped);
    });
    return stopped;
  },
};

export type Vault = {
  /**
   * Hands the sealed value to the sink's node and answers what the node said (`secret_result`): its fingerprint,
   * or why it couldn't write it. `held`, beside a fingerprint: a sign-in form's fields it took but could not type in,
   * why; it keeps them sealed for the agent's next request_sign_in there. Never stores or logs the value. Rejects with
   * a NodeCommandError when not delivered.
   */
  deliver(service: Service, team: string, machineId: string, input: Record<string, unknown>): Promise<{ fingerprint?: string; error?: string; held?: string }>;
  /** The key a new secret request is sealed to when the vault keeps it; undefined: the sink machine's. */
  sealTo(at: { tx: Tx; service: Service }): Promise<string | undefined>;
  moveSecret(at: { tx: Tx; service: Service }, answer: HumanRequest, order: string, name: string): Promise<boolean>;
  /**
   * The value the person gave for `answer`, which the vault still keeps, becomes variable `name` of the bot's order
   * `order` as well and is delivered there: nobody enters it again. False: the vault doesn't keep it as it was given.
   */
  reuseSecret(at: { tx: Tx; service: Service }, answer: HumanRequest, order: string, name: string): Promise<boolean>;
  /**
   * A request's value sealed to `sealTo`'s key, kept in the vault in the caller's transaction and delivered from it
   * once that commits: the fingerprint of what it keeps. Undefined for a value sealed to another key (the node's),
   * which goes to the node as it came. An env: or file: sink's value is not on its machine yet (`undelivered`): why
   * not, and `soon` when its pass is about to take it there (the machine is linked), so the pass tells the lead.
   */
  keep(call: Pick<Call, "tx" | "caller" | "clock" | "service">, r: HumanRequest, sealed: string): Promise<Kept | undefined>;
  /**
   * Whether machine `machineId` misses the vault's value of `secretKey` for a sink of its: why (none while its first
   * pass is still to come), with a pass queued to try again; undefined when the vault holds no such secret or the
   * machine holds it (the hub's `undeliveredSecret`).
   */
  undelivered(tx: Tx, machineId: string, secretKey: string): Promise<{ why?: string } | undefined>;
  /**
   * A sign-in form's box, sealed to `sealTo`'s key: opened and checked, its fields sealed again to `nodeBox` for the
   * node hosting the form (`forNode`), and `save`, run in the transaction that stores the request once the node filled
   * them, which keeps the login in the team vault when the person ticked "Save to Vault". Never logs or answers a value.
   */
  signIn(at: { tx: Tx; service: Service }, r: HumanRequest, sealed: string, nodeBox: string): Promise<SignInRelay>;
  /**
   * The team's other bots that have a variable `name` of their own that doesn't reach `r` (none when one does, or `r`
   * has its own), and the hint that tells the lead to ask them to share it: a request for it asks them, not the person.
   */
  holders(tx: Tx, r: ProjectRef, name: string): Promise<{ elsewhere: { machineId: string; projectId: string; title: string }[]; next: string } | undefined>;
  /**
   * A lead's request for an order's variable `name` that its bot's Vault holds already, kept for the orders that name
   * it: the order names it, and what the lead is told. Undefined: the Vault holds no such variable, so the person is
   * asked.
   */
  named(at: { tx: Tx; service: Service }, caller: LeadCaller, name: string, order: string): Promise<Record<string, unknown> | undefined>;
  /**
   * `env` as an approved command's node gets it (src/vault/approved.ts): an entry naming a Vault variable of the
   * command's own bot that no file on the node holds carries its value, sealed to the run's machine for that one run.
   * It goes in the frame to the node only. A string: why the command isn't run, nothing sent.
   */
  sentWithRun(at: { tx: Tx; service: Service; clock: Clock }, run: ApprovedRun, env: SecretEnv[], capabilities: readonly string[]): Promise<(SecretEnv & { sealed?: string })[] | string>;
  /** What to tell the lead of a command that wasn't run (`error`) for want of a secret that such a variable holds: the
   * entry that reads it. Undefined: nothing to add. */
  sentHint(tx: Tx, r: ProjectRef, env: SecretEnv[], error: string): Promise<string | undefined>;
};

/** What `keep` kept: its fingerprint, and while an env: or file: sink's machine doesn't hold it yet, why not. */
export type Kept = { fingerprint: string; undelivered?: { why: string; soon: boolean } };

/** A sign-in form's fields for its node, and the vault save to run once they filled (src/vault/sign_in.ts). */
export type SignInRelay = {
  forNode: string;
  save(call: Pick<Call, "tx" | "caller" | "clock" | "service">, save: boolean): Promise<{ saved?: { itemId: string; label: string }; notSaved?: string }>;
};

/** A test's stand-in for a team whose vault keeps nothing and whose nodes are all offline. */
export const NO_VAULT: Vault = {
  deliver: async (_service, _team, machineId) => {
    throw offline(machineId);
  },
  sealTo: async () => undefined,
  moveSecret: async () => false,
  reuseSecret: async () => false,
  keep: async () => undefined,
  undelivered: async () => undefined,
  signIn: async () => {
    throw new ToolError("failed", "This workspace can't take a sign-in form yet.", "Try again shortly.");
  },
  holders: async () => undefined,
  named: async () => undefined,
  sentWithRun: async (_at, _run, env) => env,
  sentHint: async () => undefined,
};

export type Attachments = {
  /** Every upload exists and is the caller's own, for a message (`now`, its time) one from before they signed in again too; throws the hub's refusal otherwise. */
  check(tx: Tx, caller: Caller, ids: readonly AttachmentId[], now?: number, inbox?: boolean): Promise<void>;
  refs(tx: Tx, ids: readonly AttachmentId[]): Promise<AttachmentRef[]>;
  /** They are the project's from now on. */
  claim(tx: Tx, ids: readonly AttachmentId[], r: ProjectRef): Promise<void>;
  /** Clones each attachment row for another bot (sharing the underlying blob), returning the cloned refs. */
  copyFor(tx: Tx, clock: Clock, ids: readonly AttachmentId[], r: ProjectRef): Promise<AttachmentRef[]>;
  /** Removes cloned attachment rows when their message raced with an existing copy (leaves shared blobs intact). */
  dropRows(tx: Tx, ids: readonly AttachmentId[]): Promise<void>;
  /** A lead message's parts with its media blocks checked against the project's files. */
  show(tx: Tx, r: ProjectRef, parts: ChatPart[] | undefined): Promise<ChatPart[] | undefined>;
};

export const NO_ATTACHMENTS: Attachments = {
  check: async (_tx, _caller, ids) => {
    const [id] = ids;
    if (id !== undefined) throw new ToolError("not_found", `No attachment ${id}.`, "Upload it with attachment_put first; uploads expire after 24 h unused.");
  },
  refs: async () => [],
  claim: async () => {},
  copyFor: async () => [],
  dropRows: async () => {},
  show: async (_tx, _r, parts) =>
    parts?.map((part) => {
      const kind = part.block?.kind;
      if (kind !== "image" && kind !== "clip" && kind !== "file") return part;
      const { block: _, ...rest } = part;
      return rest;
    }),
};

export type OrderVars = {
  /** Why the project's order can't take a variable now, read in the caller's transaction; undefined when it can. */
  refusal(tx: Tx, r: ProjectRef, order: string): Promise<string | undefined>;
  /** Records what a node saved for an order, never inside a transaction: why it could not, or undefined. */
  saved(service: Service, team: string, saved: OrderVarSaved, at: string): Promise<string | undefined>;
};

const NOT_SERVED = "An order's variables aren't served here.";
export const NO_ORDER_VARS: OrderVars = { refusal: async () => NOT_SERVED, saved: async () => NOT_SERVED };

export type Ports = {
  link: Link;
  leads: Leads;
  vault: Vault;
  attachments: Attachments;
  orderVars: OrderVars;
  prepareChipCheck?(team: string, chips: readonly ModelChip[]): Promise<(tx: Tx) => Promise<void>>;
};

/** The seams this instance's chat goes through: the stand-ins until their areas fill them, or a test's fakes. */
export const ports = perInstance((): Ports => ({ link: LINK, leads: LEADS_PENDING, vault: NO_VAULT, attachments: NO_ATTACHMENTS, orderVars: NO_ORDER_VARS }));
