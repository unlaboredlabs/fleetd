// Requests (`Q<n>`), ported from crates/fleetd/src/hub/approvals/mod.rs: what a lead needs a person for that a chat
// can't carry safely, shown inline in the project's chat.
// - secret (`request_secret`): the desktop app seals the value to the sink machine's box key; the hub relays the
//   ciphertext to that node without storing it and keeps only the fingerprint the node reports. An `order:` sink
//   makes it one variable of an open order's agents on the project's machine, until the order closes.
// - approval of a command: the exact command runs only once a person approves. `gated_run` uses the bot's computer;
//   `gated_task_run` requires the recorded linked writer and its original working folder, or nothing runs.
// - approval of a project's purchase or secure input (purchases.ts, secure_input.ts), and of a tool prompt
//   (permissions.ts).
// Every change is announced as `request.opened` / `request.updated`; the chat shows each request as its item.
import type { Clock } from "../../shared/clock.ts";
import type { HumanRequest, PersonRef, ProjectRef, RequestState } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { isoMs } from "../store/time.ts";
import { AUTOMATION_CONFIRM_TOOL, PROJECT_PROPOSE_TOOL, projectOf } from "./names.ts";
import { keyAnswers, notDeliveredLine, requestAttention, reusedEvidence, undeliveredEvidence, undeliveredWhy } from "./outcome.ts";
import { secretSkipped, SIGN_IN_SESSION_ENDED, signInDismissed, signInHeldNext } from "./sign_in_rules.ts";
import { answerPrompt, isDirectProposal, refusePrompt } from "./permissions.ts";
import {
  type ApprovalEvents,
  type ApprovalHooks,
  type ApprovalHub,
  type ApprovalNodes,
  type GatedOutcome,
  NodeCommandError,
  type SignInRelay,
} from "./ports.ts";
import { base64Bytes, envNameReserved, formOrder, isFingerprint, parseSecretSink, SEAL_OVERHEAD, secretEnvName } from "./sink.ts";
import { type NewRequest, type RequestFilter, RequestStoreError, Requests, settled } from "./store.ts";
import {
  closedTaskEvidence,
  EVIDENCE_MAX,
  FOLDER_REMOVED,
  gatedRefusal,
  type GatedRunInput,
  HUMAN_ONLY_SECRET_FIX,
  mayHaveRun,
  NO_ASK,
  NOT_RUN_AFTER_RESTART,
  OFFLINE_WAIT_MS,
  ORDER_CLOSED,
  RELINK_POLL_MS,
  RELINK_WAIT_MS,
  type RequestSecretCall,
  RUNNING,
} from "./rules.ts";
import type { TaskRoute } from "./task_target.ts";
import { clip, shownArgv } from "./text.ts";

export { AUTOMATION_CONFIRM_TOOL, PROJECT_PROPOSE_TOOL, projectOf } from "./names.ts";
export {
  GATED_DEFAULT_TIMEOUT_SEC,
  GATED_MAX_TIMEOUT_SEC,
  type GatedRunInput,
  HUMAN_ONLY_SECRET_FIX,
  NO_ASK,
  NOT_RUN_AFTER_RESTART,
  type RequestSecretCall,
} from "./rules.ts";

/** Who called: a human or agent key, by name, with its grants. */
export type ApprovalCaller = {
  human: boolean;
  name: string;
  /** A human key's person, recorded as who answered. */
  person?: PersonRef;
  /** Whether the key holds operate on `machine`. */
  allowsOperate: (machine: string) => boolean;
};

export type ApprovalsDeps = {
  requests: Requests;
  prepareTask?(request: HumanRequest, route: TaskRoute, personId?: string): () => Promise<GatedOutcome>;
  nodes: ApprovalNodes;
  hub: ApprovalHub;
  hooks: ApprovalHooks;
  events: ApprovalEvents;
  clock: Clock;
  /** Waits `ms` (tests pass their own). */
  sleep?: (ms: number) => Promise<void>;
  /** Aborts the followers when the hub stops. */
  signal?: AbortSignal;
};

export const refuse = (code: ToolError["code"], message: string, fix?: string) => new ToolError(code, message, fix);

export const notFound = (id: string) =>
  refuse("not_found", `No request ${id}.`, "Use a requestId from the chat or requests_list.");

/** A store failure in the tools' words. */
export function storeRefusal(e: unknown): ToolError {
  if (e instanceof ToolError) return e;
  if (e instanceof RequestStoreError) {
    if (e.kind === "not_found") return notFound(e.id);
    if (e.kind === "invalid") return refuse("invalid", e.message);
    return refuse("invalid", `${e.message}.`, "Nothing to do: someone settled it first.");
  }
  console.error("approvals: request store failed:", e);
  return refuse("failed", "The workspace failed while saving the request.", "Try again shortly.");
}

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

export class Approvals {
  /** The prompts a project's checker is judging now (machine, thread, prompt): each is judged once. */
  readonly checking = new Set<string>();
  /** Called whenever a checker's verdict landed. */
  readonly idle = new Set<() => void>();

  /** Secret requests whose value is on its way: not skipped, withdrawn or entered again until it lands or fails. */
  private readonly sending = new Set<string>();

  constructor(readonly deps: ApprovalsDeps) {}

  sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : Bun.sleep(ms);
  }

  now(): string {
    return isoMs(this.deps.clock.now());
  }

  get(id: string): HumanRequest | undefined {
    try {
      return this.deps.requests.get(id);
    } catch (e) {
      console.warn("approvals: a request was not read:", e);
      return undefined;
    }
  }

  list(filter: RequestFilter): HumanRequest[] {
    try {
      return this.deps.requests.list(filter);
    } catch (e) {
      throw storeRefusal(e);
    }
  }

  /** Every request in `states` of `kind`, or none when the store fails. */
  listQuiet(filter: Omit<RequestFilter, "limit">): HumanRequest[] {
    try {
      return this.deps.requests.list({ ...filter, limit: Number.MAX_SAFE_INTEGER });
    } catch (e) {
      console.warn("approvals: requests not listed:", e);
      return [];
    }
  }

  announce(type: "request.opened" | "request.updated", r: HumanRequest): void {
    const project = projectOf(r);
    let what = "";
    if (r.secret) what = `secret ${r.secret.key}`;
    else if (r.taskGated) what = shownArgv(r.taskGated.argv);
    else if (r.gated) what = shownArgv(r.gated.argv);
    else if (r.permission) what = `${r.permission.toolName} ${r.permission.summary}`;
    else if (r.purchase) what = `purchase at ${r.purchase.shop.domain} (${r.purchase.total.amount} ${r.purchase.total.currency})`;
    const attention = requestAttention(r);
    this.deps.events.append({
      at: this.now(),
      type,
      machineId: project.machineId,
      projectId: project.projectId,
      summary: clip(`${r.requestId} ${r.state}: ${what}`, 200),
      data: {
        requestId: r.requestId,
        kind: r.kind,
        state: r.state,
        workstreamId: r.workstreamId ?? null,
        by: r.answeredBy ?? null,
      },
      ...(attention ? { attention } : {}),
    });
  }

  create(add: NewRequest): HumanRequest {
    let r: HumanRequest;
    try {
      r = this.deps.requests.create(add);
    } catch (e) {
      throw storeRefusal(e);
    }
    this.announce("request.opened", r);
    return r;
  }

  /**
   * A request kept as a record and approved as it opens, with no ask (D310: a purchase, a 1Password secure input):
   * announced once approved, so no card waits on the person and no notification asks them.
   */
  createApproved(add: NewRequest): HumanRequest {
    let r: HumanRequest;
    try {
      const opened = this.deps.requests.create(add);
      const at = this.now();
      r = this.deps.requests.updateFrom(opened.requestId, "open", (r) => {
        r.state = "approved";
        r.answeredAt = at;
        r.answeredBy = NO_ASK;
      });
    } catch (e) {
      throw storeRefusal(e);
    }
    this.announce("request.opened", r);
    return r;
  }

  /** Saves a change to a request and announces it. */
  change(id: string, f: (r: HumanRequest) => void): HumanRequest {
    let r: HumanRequest;
    try {
      r = this.deps.requests.update(id, f);
    } catch (e) {
      throw storeRefusal(e);
    }
    this.announce("request.updated", r);
    return r;
  }

  /** As `change`, only while the request is still `from`: the one write that moves it wins, any other is refused. */
  changeFrom(id: string, from: RequestState, f: (r: HumanRequest, route?: TaskRoute) => void): HumanRequest {
    let r: HumanRequest;
    try {
      r = this.deps.requests.updateFrom(id, from, f);
    } catch (e) {
      throw storeRefusal(e);
    }
    this.announce("request.updated", r);
    return r;
  }

  /** An approved request back to open, with why. */
  reopen(id: string, why: string): HumanRequest {
    const evidence = clip(why, EVIDENCE_MAX);
    return this.changeFrom(id, "approved", (r, route) => {
      if (r.taskGated && r.workstreamId) {
        const closed = route?.folderRemoved ? FOLDER_REMOVED : this.deps.hub.taskClosure?.(r.workstreamId, r.taskGated.taskId);
        if (closed) {
          r.state = "denied";
          r.evidence = closedTaskEvidence(closed, evidence, r.taskGated.machineId);
          r.answeredAt = this.now();
          r.answeredBy = "hub";
          delete r.answeredByPerson;
          return;
        }
      }
      r.state = "open";
      if (r.taskGated) r.taskGated.confirmationId = crypto.randomUUID();
      r.evidence = evidence;
      delete r.answeredAt;
      delete r.answeredBy;
      delete r.answeredByPerson;
    });
  }

  /** Records `evidence` on a request. */
  note(id: string, evidence: string): HumanRequest {
    const text = clip(evidence, EVIDENCE_MAX);
    return this.change(id, (r) => {
      r.evidence = text;
    });
  }

  /** Runs `f`, logging instead of throwing: a background step's write that may lose to another. */
  quietly<T>(f: () => T): T | undefined {
    try {
      return f();
    } catch (e) {
      if (!(e instanceof ToolError)) console.warn("approvals:", e);
      return undefined;
    }
  }

  /**
   * `request_secret`: a secret the person enters in the project's chat. Returns the open request; or, stored, the
   * record of the call's order given the value the bot was given for the key before, with nothing entered.
   * `beforeAsking` runs once the call is sound and nothing kept answers it, just before a form opens: it throws to
   * answer something else (a variable another bot shares, lead_calls.ts).
   */
  async requestSecret(project: ProjectRef, call: RequestSecretCall, beforeAsking?: () => void): Promise<HumanRequest> {
    const sink = parseSecretSink(call.sink);
    if (!sink) {
      throw refuse(
        "invalid",
        `${call.sink} is not a sink fleetd can write.`,
        "Use env:<machine>:<absolute path> or file:<machine>:<absolute path>.",
      );
    }
    if (sink.fill !== undefined) {
      throw refuse(
        "invalid",
        "A fill: sink is a bot's secure input, which its browser session asks for.",
        "The lead calls request_secure_input on the page with the field instead.",
      );
    }
    if (call.envName !== undefined && !call.sink.startsWith("env:") && !call.sink.startsWith("order:")) {
      throw refuse("invalid", "only an env: or order: sink has an env name");
    }
    if ((await this.deps.hub.boxKey(sink.machineId)) === undefined) {
      throw refuse("not_found", `No machine ${sink.machineId}.`, "Name a machine from fleetd_status in the sink.");
    }
    let workstreamId = call.workstreamId;
    if (sink.order !== undefined) {
      const name = await this.orderSink(project, sink.order, sink.machineId, call);
      // `anyway` has the person enter a new value: nothing kept is moved or given again.
      const answer = call.anyway === true ? undefined : this.answerFor(project, call.key);
      if (answer && undeliveredWhy(answer) !== undefined && this.deps.hooks.moveSecret(answer, sink.order, name)) {
        return this.changeFrom(answer.requestId, "stored", (request) => {
          request.workstreamId = sink.order;
          request.secret = { ...request.secret!, sink: call.sink, envName: name };
          request.evidence = `fingerprint ${request.secret.fingerprint}; moved to ${call.sink} as ${name}`;
        });
      }
      // A key the bot was given before, which the vault still keeps: this order gets that value, and nobody enters it again.
      if (answer && this.deps.hooks.reuseSecret(answer, sink.order, name)) return this.givenAgain(answer, call, sink.order, name);
      workstreamId = sink.order;
    } else {
      if (call.sink.startsWith("env:") && call.envName === undefined && secretEnvName(call.key) === undefined) {
        throw refuse("invalid", `${call.key} names no valid variable.`, "Ask again with envName.");
      }
      const why = await this.deps.nodes.checkSecretSink(sink.machineId, call.sink).catch((error) => {
        if (error instanceof NodeCommandError && error.reason === "offline") {
          throw refuse("machine_offline", `${sink.machineId} is offline, so this path can't be checked: ask again once it's back, or use an order variable.`);
        }
        throw refuse("machine_offline", `Could not check the sink on ${sink.machineId}.`, "Try again when its node is online.");
      });
      if (why !== undefined) throw refuse("invalid", why, "Use a path the machine can write, or an order sink.");
    }
    beforeAsking?.();
    const now = this.deps.clock.now();
    // The vault keeps it (W549): the app seals it to the hub's key, and the hub delivers it to the sink.
    const sealTo = this.deps.hooks.vaultSealTo();
    return this.create({
      projectRef: project,
      workstreamId,
      kind: "secret",
      text: call.text,
      secret: {
        key: call.key,
        sink: call.sink,
        ...(call.envName !== undefined ? { envName: call.envName } : {}),
        ...(sealTo !== undefined ? { sealTo } : {}),
      },
      at: isoMs(now),
      atMs: now,
    });
  }

  /**
   * The record of `order` given the value of `answer` again under `name`: stored as it opens, with nobody asked (as
   * `createApproved`), and a person's answer to no request. The answer keeps its own record, so its order, still
   * open, finds the value under the name it has there (`orderNames`). `answer` itself when it is this order's and name's.
   */
  private givenAgain(answer: HumanRequest, call: RequestSecretCall, order: string, name: string): HumanRequest {
    const fingerprint = answer.secret?.fingerprint;
    if (answer.secret?.sink === call.sink && (answer.secret.envName ?? secretEnvName(call.key)) === name) return answer;
    let r: HumanRequest;
    try {
      const now = this.deps.clock.now();
      const opened = this.deps.requests.create({
        projectRef: answer.projectRef,
        workstreamId: order,
        kind: "secret",
        text: call.text,
        secret: { key: call.key, sink: call.sink, envName: name },
        at: isoMs(now),
        atMs: now,
      });
      const at = this.now();
      r = this.deps.requests.updateFrom(opened.requestId, "open", (r) => {
        r.state = "stored";
        r.answeredAt = at;
        r.answeredBy = NO_ASK;
        if (r.secret && fingerprint !== undefined) r.secret.fingerprint = fingerprint;
        r.evidence = reusedEvidence(fingerprint, call.sink, name);
      });
    } catch (e) {
      throw storeRefusal(e);
    }
    this.announce("request.opened", r);
    return r;
  }

  /** `project`'s answer to each key: the value a person last entered for it, in its newest record (`keyAnswers`). */
  answers(project: ProjectRef): Map<string, HumanRequest> {
    return keyAnswers(this.listQuiet({ projectRef: project, kind: "secret", states: ["stored"] }));
  }

  /** The answer to `key` in `project`: the value its bot was last given for it. */
  answerFor(project: ProjectRef, key: string): HumanRequest | undefined {
    return this.answers(project).get(key);
  }

  /** An `order:` sink's checks: the project's machine, an open order of the project, and a name not fleetd's own. */
  private async orderSink(project: ProjectRef, order: string, machineId: string, call: RequestSecretCall): Promise<string> {
    if (machineId !== project.machineId) {
      throw refuse(
        "invalid",
        `An order's variable goes to the machine its agents run on, ${project.machineId}, not ${machineId}.`,
        `Use order:${project.machineId}:${order}.`,
      );
    }
    if (call.workstreamId !== undefined && call.workstreamId !== order) {
      throw refuse(
        "invalid",
        `The sink names ${order} but workstreamId is another order.`,
        "Leave workstreamId out, or name the same order.",
      );
    }
    const why = await this.deps.hooks.orderRefusal(project, order);
    if (why !== undefined) throw refuse("invalid", why, "Name an open order of this bot in the sink.");
    const name = call.envName ?? secretEnvName(call.key);
    if (name === undefined) throw refuse("invalid", `${call.key} names no valid variable.`, "Ask again with envName.");
    if (envNameReserved(name)) {
      throw refuse("invalid", `${name} is reserved for fleetd itself: an order can't set it.`, "Ask for it under another envName.");
    }
    return name;
  }

  /**
   * `secret_submit`: relays the sealed value to the sink's node and stores the request with the node's fingerprint. A
   * sign-in form's box is the hub's to open: its fields go on sealed to the node, and `save` keeps the login once they
   * filled.
   */
  async submitSecret(caller: ApprovalCaller, requestId: string, sealed: string, save = false): Promise<Record<string, unknown>> {
    if (!caller.human) throw refuse("forbidden", "Only a person enters secrets.", HUMAN_ONLY_SECRET_FIX);
    const r = this.get(requestId);
    const secret = r?.secret;
    if (!r || !secret) throw notFound(requestId);
    const sink = parseSecretSink(secret.sink);
    if (!sink) throw notFound(requestId);
    for (const m of [...new Set([sink.machineId, r.projectRef.machineId])].sort()) {
      if (!caller.allowsOperate(m)) {
        throw refuse("forbidden", `This device's key can't act on ${m}: it has no Operate access there.`, "Use a device whose key has Operate on that machine.");
      }
    }
    const id = r.requestId;
    if (r.state !== "open") throw refuse("invalid", `${settled(id, r.state)}.`, "Nothing to enter: it is settled.");
    if (this.sending.has(id)) throw refuse("invalid", `${id} is being entered right now.`, "Enter it again if that fails.");
    this.sending.add(id);
    try {
      return await this.sendSecret(caller, r, secret, sink, sealed, save);
    } finally {
      this.sending.delete(id);
    }
  }

  private async sendSecret(
    caller: ApprovalCaller,
    r: HumanRequest,
    secret: NonNullable<HumanRequest["secret"]>,
    sink: NonNullable<ReturnType<typeof parseSecretSink>>,
    sealed: string,
    save: boolean,
  ): Promise<Record<string, unknown>> {
    const id = r.requestId;
    // The order may have closed since the lead asked: its variable would outlive it.
    if (sink.order !== undefined) {
      const why = await this.deps.hooks.orderRefusal(projectOf(r), sink.order);
      if (why !== undefined) {
        throw refuse("invalid", why, "Nothing to enter: tell the lead in chat if an open order still needs it.");
      }
    }
    const m = sink.machineId;
    const box = await this.deps.hub.boxKey(m);
    if (box === undefined) {
      throw refuse("not_found", `There is no machine named ${m}.`, "Tell the lead in chat: it asks again for a machine the workspace knows.");
    }
    // Sealed to the hub's key: the vault keeps it and delivers it; sealed to the node's: relayed as before.
    const kept =
      sink.fill === undefined
        ? await this.deps.hooks.vaultSecret(r, sealed, {
            name: caller.name,
            ...(caller.person ? { person: caller.person } : {}),
            machines: [...new Set([sink.machineId, r.projectRef.machineId])],
          })
        : undefined;
    if (kept !== undefined) {
      if (kept.undelivered === undefined) return this.stored(caller, r, kept.fingerprint);
      // Told only once it lands: the lead hears why it hasn't, and again when a retry delivers it.
      const next = `Kept in fleetd's vault, but ${notDeliveredLine(m, kept.undelivered)}. fleetd tries again by itself; you needn't enter it again.`;
      return this.stored(caller, r, kept.fingerprint, next, undefined, kept.undelivered);
    }
    if (box === null) {
      throw refuse("invalid", `fleetd on ${m} can't take secrets yet: it has no encryption key.`, `Update fleetd on ${m}, then try again.`);
    }
    const key = secret.key;
    const signIn =
      sink.fill !== undefined && r.secureInput?.signIn
        ? this.deps.hooks.signIn(r, sealed, box, {
            name: caller.name,
            ...(caller.person ? { person: caller.person } : {}),
            machines: [...new Set([sink.machineId, r.projectRef.machineId])],
            save,
          })
        : undefined;
    const input: Record<string, unknown> = { sink: secret.sink, sealed: signIn?.forNode ?? sealed, secretKey: key };
    if (secret.envName !== undefined) input.envName = secret.envName;
    if (sink.order !== undefined) input.projectId = r.projectRef.projectId;
    // A secure input's value fills its own field, of the several its browser session may wait for.
    if (sink.fill !== undefined) input.requestId = id;
    // A form the node can't type in is held for its agent and answered `held`, which this hub reads (`stored`).
    if (signIn) input.hold = true;
    // The ciphertext is never queued: the person enters it again once the node is back.
    let delivered;
    try {
      delivered = await this.deps.nodes.deliverSecret(m, input);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      throw refuse("machine_offline", `${m} did not take the secret: ${message}.`, `Try again when ${m} is online.`);
    }
    // The node writes the sink before it answers: a fingerprint that doesn't parse still means it was saved.
    const fingerprint = delivered.fingerprint;
    if (fingerprint === undefined) {
      throw refuse(
        "invalid",
        `fleetd on ${m} could not save it: ${delivered.error ?? "no reason given"}.`,
        "Try again, or tell the lead in chat where to save it instead.",
      );
    }
    if (sink.order !== undefined) {
      const name = secret.envName ?? secretEnvName(key) ?? "";
      const bytes = Math.max(0, (base64Bytes(sealed) ?? 0) - SEAL_OVERHEAD);
      const why = await this.deps.hooks.orderEnvSaved(
        { project: projectOf(r), orderId: sink.order, name, fingerprint, bytes, requestId: id },
        this.now(),
      );
      if (why !== undefined) throw refuse("failed", why, "Enter it again; the request is still open.");
      await this.deps.hooks.vaultTakeIn(m);
    }
    // A form the node took but could not type in: it holds it sealed for the agent, which is told to have it filled.
    if (signIn) return this.stored(caller, r, fingerprint, undefined, signIn.save(), undefined, delivered.held);
    return this.stored(caller, r, fingerprint, `Saved on ${m}; the lead hears it in its next wake.`);
  }

  /** Marks a secret request stored with the node's fingerprint and wakes its lead (a sign-in form's task, its task). */
  private async stored(
    caller: ApprovalCaller,
    r: HumanRequest,
    fingerprint: string,
    savedNext?: string,
    signIn?: ReturnType<SignInRelay["save"]>,
    undelivered?: string,
    held?: string,
  ): Promise<Record<string, unknown>> {
    const id = r.requestId;
    const by = `human:${caller.name}`;
    const at = this.now();
    if (!isFingerprint(fingerprint)) {
      console.warn(`approvals: ${id}: the node's fingerprint is not 8 hex characters; kept in evidence only`);
    }
    const saved = this.changeFrom(id, "open", (r) => {
      r.state = "stored";
      if (r.secret) {
        if (isFingerprint(fingerprint)) r.secret.fingerprint = fingerprint;
        else delete r.secret.fingerprint;
      }
      r.evidence =
        signIn?.notSaved !== undefined
          ? `not saved to the vault: ${clip(signIn.notSaved, 200)}`
          : undelivered !== undefined
            ? undeliveredEvidence(fingerprint, undelivered)
            : `fingerprint ${fingerprint}`;
      if (r.secureInput) r.secureInput.filledAt = at;
      if (r.secureInput?.signIn && signIn?.saved) r.secureInput.signIn.saved = signIn.saved;
      if (r.secureInput?.signIn && held !== undefined) r.secureInput.signIn.held = clip(held, 300);
      r.answeredAt = at;
      r.answeredBy = by;
      if (caller.person) r.answeredByPerson = caller.person;
      else delete r.answeredByPerson;
    });
    if (!(saved.secureInput?.signIn && (await this.deps.hooks.signInSettled(saved)))) await this.deps.hub.wakeRequest(saved);
    if (saved.secureInput?.signIn) {
      const kept = signIn?.saved ? `; saved to the vault as ${signIn.saved.label}` : signIn?.notSaved ? `; not saved to the vault: ${signIn.notSaved}` : "";
      if (saved.secureInput.signIn.held !== undefined) {
        return { requestId: id, fingerprint, next: signInHeldNext(saved.secureInput.signIn.fields, saved.secureInput.site) };
      }
      return { requestId: id, fingerprint, next: `Filled on ${saved.secureInput.site.domain}${kept}. The agent never sees it.` };
    }
    if (saved.secureInput) {
      return {
        requestId: id,
        fingerprint,
        next: `Filled into ${saved.secureInput.label} on ${saved.secureInput.site.domain}; the lead never sees it.`,
      };
    }
    return { requestId: id, fingerprint, next: savedNext ?? "Saved in fleetd's vault and delivered to its machine; the lead is told on its next turn." };
  }

  /** `gated_run`: opens the approval holding exactly this command, run in the project workspace by default. */
  async gatedRun(project: ProjectRef, call: GatedRunInput, task?: { cwd: string; route: TaskRoute }): Promise<HumanRequest> {
    if (task && (call.cwd !== undefined || call.secretEnv !== undefined)) throw refuse("invalid", "A linked command takes no cwd or secretEnv.");
    const target = task?.route ?? this.deps.hub.runTarget?.(project);
    const runMachine = target?.machineId ?? project.machineId;
    const root = task?.cwd ?? target?.workspaceRoot ?? (await this.deps.hub.workspaceRoot(project));
    if (root === undefined) {
      throw refuse(
        "not_found",
        `No workspace is recorded for bot ${project.projectId} on ${runMachine}.`,
        "Check fleetd_status, then run it again.",
      );
    }
    // Stored resolved, so the person approves the exact directory too.
    const cwd = call.cwd ?? root;
    const why = gatedRefusal(call, cwd);
    if (why) throw refuse("invalid", `The command is not one fleetd can store: ${why}.`);
    if (!task && !(await this.deps.nodes.isLinked(runMachine))) {
      throw refuse("machine_offline", `${runMachine} is offline. Ask again once it's connected.`);
    }
    const now = this.deps.clock.now();
    const spec = { argv: call.argv, cwd, class: call.class as never, reason: call.reason, timeoutSec: call.timeoutSec };
    return this.create({
      projectRef: project,
      workstreamId: call.workstreamId,
      kind: "approval",
      text: clip(`Run ${shownArgv(call.argv)} on ${runMachine} in ${cwd}: ${call.reason}`, 500),
      ...(task ? {
        taskRoute: task.route,
        taskGated: { ...spec, machineId: runMachine, machineName: task.route.machineName, taskId: task.route.taskId, confirmationId: crypto.randomUUID() },
      } : { gatedMachine: runMachine, gated: { ...spec, ...(call.secretEnv !== undefined ? { secretEnv: call.secretEnv } : {}) } }),
      at: isoMs(now),
      atMs: now,
    });
  }

  /** Same transaction as the lead fence. Only the interrupted invocation's native prompts expire. The hub's
   * gated commands, purchases, secure inputs and other durable requests don't belong to the runner. */
  expirePrompts(projectRef: ProjectRef, threadId: string): void {
    for (const r of this.list({ projectRef, kind: "approval", states: ["open"], limit: Number.MAX_SAFE_INTEGER })) {
      if (r.permission?.threadId !== threadId || isDirectProposal(r.permission)) continue;
      this.changeFrom(r.requestId, "open", (request) => {
        request.state = "denied";
        request.answeredBy = "hub";
        request.answeredAt = this.now();
        request.evidence = "expired: the lead changed models and the tool invocation stopped";
      });
    }
  }

  /**
   * `approval_answer`: a person approves or denies an open approval. A command runs on the project's node; a tool
   * prompt's answer goes to the waiting run.
   */
  async answer(caller: ApprovalCaller, requestId: string, approve: boolean, message?: string, confirmationId?: string): Promise<HumanRequest> {
    if (!caller.human) {
      throw refuse("forbidden", "Only a person approves or denies a request.", "Answer it in the fleetd app, or with a --human key.");
    }
    const r = this.get(requestId);
    if (!r || r.kind !== "approval") throw notFound(requestId);
    const machine = r.projectRef.machineId;
    if (!caller.allowsOperate(machine)) {
      throw refuse("forbidden", `This device's key can't act on ${machine}: it has no Operate access there.`, "Use a device whose key has Operate on that machine.");
    }
    if (r.state !== "open") throw refuse("invalid", `${settled(r.requestId, r.state)}.`, "Nothing to answer: it is settled.");
    if (r.permission && !isDirectProposal(r.permission) && this.deps.hub.promptCurrent?.(r.projectRef, r.permission.threadId) === false) {
      throw refuse("invalid", "This tool request has expired.", "Only answer a fresh request from the current lead.");
    }
    const by = `human:${caller.name}`;
    const at = this.now();
    const reason = !approve && message !== undefined && message.trim() !== "" ? message : undefined;
    // Guarded on open: of two answers at once only one moves it, so a command runs at most once per approval.
    let run: (() => Promise<GatedOutcome>) | undefined;
    const answered = this.changeFrom(r.requestId, "open", (r, route) => {
      const target = r.taskGated;
      if (approve && confirmationId !== target?.confirmationId) {
        throw refuse("invalid", "Review the computer, folder and command in an updated app before approving.");
      }
      if (approve && target) {
        if (!confirmationId || !route || !this.deps.prepareTask || !caller.allowsOperate(target.machineId)) {
          throw refuse("forbidden", "Approving this command requires Operate access on the linked computer.");
        }
        run = this.deps.prepareTask(r, route, caller.person?.personId);
      }
      r.state = approve ? "approved" : "denied";
      // A denial reason goes to the lead with it.
      if (reason !== undefined) r.evidence = clip(reason, EVIDENCE_MAX);
      else if (run && target) r.evidence = `${RUNNING} ${target.machineId}, approved by ${by}`;
      else delete r.evidence;
      r.answeredAt = at;
      r.answeredBy = by;
      if (caller.person) r.answeredByPerson = caller.person;
      else delete r.answeredByPerson;
    });
    const p = answered.permission;
    if (p) {
      // Letting an automation run on its own is the person's alone: their approval marks it here.
      if (approve && p.toolName === AUTOMATION_CONFIRM_TOOL && p.preview) {
        let shown: unknown;
        try {
          shown = JSON.parse(p.preview.input);
        } catch {
          shown = undefined;
        }
        if (shown !== undefined) await this.deps.hooks.automationConfirm(projectOf(answered), shown, by, caller.person);
      }
      // A new project is the person's alone to make: their approval of the card makes it here, as theirs, before the
      // lead's call runs. Not made, the lead hears why in place of the go-ahead.
      if (approve && p.toolName === PROJECT_PROPOSE_TOOL) {
        const why = await this.makeProposed(answered, caller);
        if (why !== undefined) {
          await refusePrompt(this, answered, why);
          return this.get(requestId) ?? answered;
        }
      }
      await answerPrompt(this, answered, reason);
      return this.get(requestId) ?? answered;
    }
    // A purchase or a secure input runs nothing here: the project hears the answer, and its node fills it if approved.
    if (answered.purchase || answered.secureInput) {
      await this.deps.hub.wakeRequest(answered);
      return answered;
    }
    if (run) void this.runTask(answered, run).catch((e) => console.error(`approvals: ${answered.requestId} did not settle:`, e));
    else if (approve) void this.runApproved(answered).catch((e) => console.error(`approvals: ${answered.requestId} didn't run:`, e));
    else await this.deps.hub.wakeRequest(answered);
    return this.get(requestId) ?? answered;
  }

  /** Makes the project an approved `project_propose` card showed, as the person's who approved it; a string is why not. */
  private async makeProposed(r: HumanRequest, caller: ApprovalCaller): Promise<string | undefined> {
    let shown: unknown;
    try {
      shown = JSON.parse(r.permission?.preview?.input ?? "");
    } catch {
      return "its card showed nothing to create";
    }
    try {
      const by = { name: caller.name, ...(caller.person ? { person: caller.person } : {}), direct: !!r.permission && isDirectProposal(r.permission) };
      return await this.deps.hooks.projectProposed(projectOf(r), shown, by, r.requestId);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** `request_withdraw`: the lead takes back an open request of its own project. A secret is withdrawn; an approval denied. */
  async withdraw(project: ProjectRef, by: string, requestId: string): Promise<HumanRequest> {
    const r = this.get(requestId);
    if (!r || !sameProject(projectOf(r), project)) {
      throw refuse(
        "not_found",
        `There is no request ${requestId} in your bot.`,
        "Use a requestId your own request_secret, gated_run or gated_task_run returned.",
      );
    }
    if (r.state !== "open") throw refuse("invalid", `${settled(r.requestId, r.state)}.`, "Nothing to withdraw.");
    if (this.sending.has(r.requestId)) throw refuse("invalid", `${r.requestId} is being entered right now.`, "Withdraw it if that fails.");
    const at = this.now();
    const done = this.changeFrom(r.requestId, "open", (r) => {
      r.state = r.kind === "secret" ? "withdrawn" : "denied";
      r.evidence = "withdrawn by the lead";
      r.answeredAt = at;
      r.answeredBy = by;
    });
    // A waiting tool prompt hears it was refused.
    await answerPrompt(this, done, undefined);
    return done;
  }

  /**
   * `sign_in_dismiss`: the person ends an open secret request for good, nothing given: dismisses a sign-in form, skips
   * any other. The task that asked for a sign-in hears it at once; the lead is woken with the rest, as with any request.
   */
  async dismissSecret(caller: ApprovalCaller, requestId: string): Promise<HumanRequest> {
    if (!caller.human) throw refuse("forbidden", "Only a person skips a secret or dismisses a sign-in form.", "Do it in the fleetd app, or with a --human key.");
    const r = this.get(requestId);
    if (r?.kind !== "secret") throw notFound(requestId);
    const machine = r.projectRef.machineId;
    if (!caller.allowsOperate(machine)) {
      throw refuse("forbidden", `This device's key can't act on ${machine}: it has no Operate access there.`, "Use a device whose key has Operate on that machine.");
    }
    if (r.state !== "open") throw refuse("invalid", `${settled(r.requestId, r.state)}.`, "Nothing to skip: it is settled.");
    if (this.sending.has(r.requestId)) throw refuse("invalid", `${r.requestId} is being entered right now.`, "Skip it if that fails.");
    const at = this.now();
    const done = this.changeFrom(r.requestId, "open", (r) => {
      r.state = "withdrawn";
      r.evidence = clip(r.secureInput?.signIn ? signInDismissed(caller.name) : secretSkipped(caller.name), EVIDENCE_MAX);
      r.answeredAt = at;
      r.answeredBy = `human:${caller.name}`;
      if (caller.person) r.answeredByPerson = caller.person;
      else delete r.answeredByPerson;
    });
    if (!(await this.deps.hooks.signInSettled(done))) await this.deps.hub.wakeRequest(done);
    return done;
  }

  /**
   * Withdraws every open sign-in form whose browser session isn't live (`live` says which are), with no wake: nothing
   * can be filled into a session that ended, and its agent has moved on. Returns how many it closed.
   */
  closeEndedSignIns(live: (sessionId: string) => boolean): number {
    let closed = 0;
    for (const r of this.listQuiet({ states: ["open"], kind: "secret" })) {
      if (r.secureInput?.signIn === undefined || live(r.secureInput.sessionId)) continue;
      const at = this.now();
      const done = this.quietly(() =>
        this.changeFrom(r.requestId, "open", (r) => {
          r.state = "withdrawn";
          r.evidence = SIGN_IN_SESSION_ENDED;
          r.answeredAt = at;
          r.answeredBy = "hub";
        }),
      );
      if (done) closed += 1;
    }
    return closed;
  }

  /** Closes every open request of a project (or of one of its orders) nobody needs any more. `why` is the evidence. */
  async closeOpen(project: ProjectRef, workstream: string | undefined, why: string, matches?: (request: HumanRequest) => boolean): Promise<void> {
    for (const r of this.listQuiet({ projectRef: project, states: ["open"] })) {
      if (workstream !== undefined && r.workstreamId !== workstream) continue;
      if (matches && !matches(r)) continue;
      const at = this.now();
      const closed = this.quietly(() =>
        this.changeFrom(r.requestId, "open", (r) => {
          r.state = r.kind === "secret" ? "withdrawn" : "denied";
          r.evidence = r.taskGated && workstream ? closedTaskEvidence(matches ? why : ORDER_CLOSED, r.evidence, r.taskGated.machineId) : why;
          r.answeredAt = at;
          r.answeredBy = "hub";
        }),
      );
      // A waiting tool prompt hears it was refused.
      if (closed) await answerPrompt(this, closed, undefined);
    }
  }

  /** The open secret and sign-in forms of `order`: a person may be typing into one, so closing the order waits for them. */
  orderForms(project: ProjectRef, order: string): HumanRequest[] {
    return this.listQuiet({ projectRef: project, kind: "secret", states: ["open"] }).filter(
      (r) => r.workstreamId === order || formOrder(r) === order,
    );
  }

  /** What an order takes with it as it ends: its commands on linked computers, and the forms for its variables. */
  closeEnded(project: ProjectRef, order: string): Promise<void> {
    return this.closeOpen(project, order, ORDER_CLOSED, (r) => !!r.taskGated || formOrder(r) === order);
  }

  /**
   * Withdraws the forms left open by an order that has ended (`open` says which haven't): what is typed there can't be
   * saved, and its bot would wait on the person for good. For the orders that ended before `closeEnded` did it.
   */
  async closeDeadForms(open: (order: string) => boolean): Promise<void> {
    for (const r of this.listQuiet({ kind: "secret", states: ["open"] })) {
      const order = formOrder(r);
      if (order !== undefined && !open(order)) await this.closeOpen(projectOf(r), undefined, ORDER_CLOSED, (other) => other.requestId === r.requestId);
    }
  }

  closeTaskCommands(project: ProjectRef, order: string, taskId?: string): Promise<void> {
    if (taskId) {
      for (const request of this.listQuiet({ projectRef: project, kind: "approval", states: ["approved"] })) {
        if (request.workstreamId !== order || request.taskGated?.taskId !== taskId) continue;
        this.deps.requests.updateFrom(request.requestId, "approved", (_, route) => {
          if (route) route.folderRemoved = true;
        });
      }
    }
    return this.closeOpen(project, order, taskId ? FOLDER_REMOVED : ORDER_CLOSED,
      request => !!request.taskGated && (!taskId || request.taskGated.taskId === taskId));
  }

  /**
   * The approved commands running on the machine, as the hub's database records them: approved and sent to its node,
   * with no result yet. Kept across a hub restart, as each one's run goes on (node/gated), so an update of the machine
   * waits for them before restarting its node, which would cut them off.
   */
  runningOn(machineId: string): number {
    return this.listQuiet({ states: ["approved"], kind: "approval" }).filter(
      (r) => (r.gated || r.taskGated) && (r.taskGated?.machineId ?? r.projectRef.machineId) === machineId && r.evidence?.startsWith(RUNNING) === true,
    ).length;
  }

  /**
   * Approved commands the hub never saw finish: one it never sent goes back to the person, never run late; one that
   * was running is asked of its node once it links again (`recover`), never silently lost.
   */
  reopenUnfinished(): void {
    for (const r of this.listQuiet({ states: ["approved"], kind: "approval" })) {
      if (!r.gated && !r.taskGated) continue;
      if (r.evidence?.startsWith(RUNNING)) {
        const ranOn = r.taskGated?.machineId ?? /^running on ([^, ]+)/u.exec(r.evidence ?? "")?.[1] ?? this.deps.hub.runTarget?.(projectOf(r))?.machineId ?? r.projectRef.machineId;
        void this.recover(r, `the workspace restarted while it ran on ${ranOn}`, ranOn).catch((e) =>
          console.error(`approvals: ${r.requestId}'s result wasn't recovered:`, e),
        );
      } else {
        this.quietly(() => this.reopen(r.requestId, NOT_RUN_AFTER_RESTART));
      }
    }
  }

  /** A linked command is sent only once, immediately. A dropped reply permits a result lookup, not a resend. */
  private async runTask(r: HumanRequest, run: () => Promise<GatedOutcome>): Promise<void> {
    let outcome: GatedOutcome;
    try {
      outcome = await run();
    } catch (e) {
      await this.recover(r, e instanceof Error ? e.message : String(e));
      return;
    }
    await this.deps.hub.wakeRequest(this.settle(r, outcome));
  }

  /** Runs an approval's stored command on its bot's own node after a person approved it. */
  async runApproved(r: HumanRequest): Promise<void> {
    const spec = r.gated;
    if (!spec || r.taskGated) return;
    const project = projectOf(r);
    const id = r.requestId;
    const target = this.deps.hub.runTarget?.(project);
    const machine = project.machineId;
    const nodeProjectId = target?.projectId ?? project.projectId;
    const by = r.answeredBy ?? "";
    const cwd = spec.cwd ?? target?.workspaceRoot ?? (await this.deps.hub.workspaceRoot(project));
    // Marks it in flight, so after a hub restart before the result arrives it is asked of the node, never run again.
    this.quietly(() => this.note(id, `${RUNNING} ${machine}, approved by ${by}`));
    let ran: GatedOutcome;
    if (cwd === undefined || (target && (!target.workspaceRoot || target.machineId !== machine))) {
      ran = { outputTail: "", timedOut: false, error: "the bot has no workspace on record" };
    } else {
      const input: Record<string, unknown> = { argv: spec.argv, cwd, timeoutSec: spec.timeoutSec, requestId: id, projectId: nodeProjectId };
      // An order's command may read that order's variables on the node (an order: sink), each by the name its request gave.
      if (r.workstreamId) input.orderId = r.workstreamId;
      // A Vault variable no file on the node holds goes with this run, sealed for it: in `input` only, never stored.
      const env =
        spec.secretEnv === undefined
          ? undefined
          : this.deps.hooks.sentWithRun(
              { project, machineId: machine, requestId: id, argv: spec.argv, cwd, ...(r.workstreamId ? { order: r.workstreamId } : {}), ...(r.answeredByPerson ? { person: r.answeredByPerson } : {}) },
              this.orderNames(r, spec.secretEnv),
            );
      if (env !== undefined && typeof env !== "string") input.secretEnv = env;
      try {
        if (typeof env === "string") ran = { outputTail: "", timedOut: false, error: env };
        else {
          ran = await this.runOnceLinked(machine, id, input);
          if (ran.error !== undefined && spec.secretEnv !== undefined) ran = await this.undelivered(machine, spec.secretEnv, ran);
          const hint = ran.error !== undefined && spec.secretEnv !== undefined ? this.deps.hooks.sentHint(project, spec.secretEnv, ran.error) : undefined;
          if (hint !== undefined) ran = { ...ran, error: hint };
        }
      } catch (e) {
        const err = e instanceof NodeCommandError ? e : new NodeCommandError("failed", String(e));
        if (err.reason === "offline") {
          // Nothing ran, so the person can approve it again once the machine is back.
          const done = this.quietly(() =>
            this.reopen(
              id,
              `not run: ${machine}'s node was offline when ${by} approved it; approve it again once it is online`,
            ),
          );
          if (done) await this.deps.hub.wakeRequest(done);
          return;
        }
        // A link that dropped mid-run: the node keeps the command going and its result, for when it is back.
        await this.recover(r, err.message, machine);
        return;
      }
    }
    const done = this.quietly(() => this.settle(r, ran));
    if (done) await this.deps.hub.wakeRequest(done);
  }

  /**
   * A command the node didn't run for want of a secret the vault holds for one of its sinks there: why that delivery
   * failed, in place of the node's advice to ask the person for it, who already gave it.
   */
  private async undelivered(machine: string, env: { secretKey: string }[], ran: GatedOutcome): Promise<GatedOutcome> {
    const error = ran.error ?? "";
    for (const { secretKey } of env) {
      if (!error.includes(`secret ${secretKey} `)) continue;
      const held = await this.deps.hooks.undeliveredSecret(machine, secretKey);
      if (held === undefined) continue;
      const why =
        held.why === undefined
          ? `secret ${secretKey} is in fleetd's vault and had not reached ${machine}; it is delivered now: run this command again`
          : `secret ${secretKey} is in fleetd's vault, but its delivery to ${machine} failed: ${held.why}. fleetd tries again ` +
            "every few minutes and wakes you once it lands: run this command again then, and don't ask the person for it again";
      return { ...ran, error: why };
    }
    return ran;
  }

  /** `secretEnv` with each entry that names no order variable itself, and that the command's order was given by an
   * `order:` request under its own `envName`, naming that variable, so the node finds it in the order's variables. */
  private orderNames<E extends { name: string; secretKey: string; envName?: string }>(r: HumanRequest, env: E[]): E[] {
    const order = r.workstreamId;
    if (!order) return env;
    const sink = `order:${r.projectRef.machineId}:${order}`;
    // Newest first: the latest request for a key gave the name its value is under now.
    const named = new Map<string, string | undefined>();
    for (const asked of this.listQuiet({ projectRef: projectOf(r), states: ["stored"], kind: "secret" })) {
      const s = asked.secret;
      if (s?.sink === sink && !named.has(s.key)) named.set(s.key, s.envName);
    }
    return env.map((e) => {
      const envName = named.get(e.secretKey);
      return e.envName === undefined && envName !== undefined ? { ...e, envName } : e;
    });
  }

  /** Runs an approved command on `machine`'s node. Offline, nothing was sent: a node restarting (an update) gets
   * OFFLINE_WAIT_MS to link again, and past it the offline error is thrown. */
  private async runOnceLinked(machine: string, id: string, input: Record<string, unknown>): Promise<GatedOutcome> {
    const deadline = this.deps.clock.now() + OFFLINE_WAIT_MS;
    for (;;) {
      const saved = this.deps.requests.record(id);
      const askedOn = saved?.gatedMachine;
      if (askedOn === null) return { outputTail: "", timedOut: false, error: `${machine} was removed. Ask for a new approval.` };
      const request = saved?.request;
      if (!request?.gated || (askedOn === undefined ? !request.text.startsWith(`Run ${shownArgv(request.gated.argv)} on ${machine} in `) : askedOn !== machine)) {
        return { outputTail: "", timedOut: false, error: `The card didn't confirm ${machine}. Ask for a new approval.` };
      }
      try {
        return await this.deps.nodes.runGated(machine, input);
      } catch (e) {
        if (!(e instanceof NodeCommandError && e.reason === "offline") || this.deps.clock.now() >= deadline) throw e;
        await this.sleep(RELINK_POLL_MS);
        if (!(await this.linkedBy(machine, deadline))) throw e;
      }
    }
  }

  /** Whether `machine`'s node is linked, or links again before `deadline`, looking every RELINK_POLL_MS. A hub
   * shutting down stops looking. */
  private async linkedBy(machine: string, deadline: number): Promise<boolean> {
    for (;;) {
      if (await this.deps.nodes.isLinked(machine)) return true;
      if (this.deps.clock.now() >= deadline || this.deps.signal?.aborted) return false;
      await this.sleep(RELINK_POLL_MS);
    }
  }

  /**
   * The approved command `r` was running when its result was lost. Once its node is linked again it is asked for
   * that result, which settles it as if it had come in time. Only when the node has none either, or isn't back within
   * RELINK_WAIT, does it go back to the person, saying it may have run.
   */
  async recover(r: HumanRequest, lost: string, onMachine?: string): Promise<void> {
    const id = r.requestId;
    const machine =
      r.taskGated?.machineId ?? onMachine ??
      /^running on ([^, ]+)/u.exec(r.evidence ?? "")?.[1] ??
      this.deps.hub.runTarget?.(projectOf(r))?.machineId ??
      r.projectRef.machineId;
    const timeoutSec = r.taskGated?.timeoutSec ?? r.gated?.timeoutSec ?? 0;
    let deadline = this.deps.clock.now() + RELINK_WAIT_MS;
    let why: string;
    for (;;) {
      if (this.deps.signal?.aborted) return;
      if (!(await this.linkedBy(machine, deadline))) {
        if (this.deps.signal?.aborted) return;
        why = `${lost}, and ${machine}'s node has not linked again since`;
        break;
      }
      const linkedAt = this.deps.clock.now();
      try {
        const o = await this.deps.nodes.resumeGated(machine, id, timeoutSec);
        if (o.unknown !== undefined) {
          why = `${lost}, and ${o.unknown}`;
          break;
        }
        const done = this.quietly(() => this.settle(r, o));
        if (done) await this.deps.hub.wakeRequest(done);
        return;
      } catch (e) {
        const err = e instanceof NodeCommandError ? e : new NodeCommandError("failed", String(e));
        // Dropped again while the node answered: it still keeps the result.
        deadline += this.deps.clock.now() - linkedAt;
        if ((err.reason === "lost" || err.reason === "offline") && this.deps.clock.now() < deadline) {
          await this.sleep(RELINK_POLL_MS);
          continue;
        }
        why = `${lost}, and ${err.message}`;
        break;
      }
    }
    const done = this.quietly(() => this.reopen(id, mayHaveRun(why, machine)));
    if (done) await this.deps.hub.wakeRequest(done);
  }

  /** Records the node's answer for the approved command `r`: it ran (its exit code and output) or it didn't (why). */
  settle(r: HumanRequest, o: GatedOutcome): HumanRequest {
    const id = r.requestId;
    const machine = r.taskGated?.machineId ?? r.projectRef.machineId;
    const by = r.answeredBy ?? "";
    const timeoutSec = r.taskGated?.timeoutSec ?? r.gated?.timeoutSec ?? 0;
    const at = this.now();
    if (o.error !== undefined) {
      const why = clip(notRunWhy(machine, o.error), EVIDENCE_MAX);
      return this.changeFrom(id, "approved", (r) => {
        r.state = "failed";
        r.finishedAt = at;
        r.evidence = why;
      });
    }
    const code = o.exitCode === undefined ? "none (ended by a signal)" : String(o.exitCode);
    const head = o.timedOut
      ? `killed after ${timeoutSec} s on ${machine}, approved by ${by}`
      : `exit ${code} on ${machine}, approved by ${by}`;
    const tail = clip(o.outputTail.trimEnd(), EVIDENCE_MAX);
    return this.changeFrom(id, "approved", (r) => {
      r.state = "ran";
      r.finishedAt = at;
      r.evidence = head;
      if (o.exitCode !== undefined) r.exitCode = o.exitCode;
      else delete r.exitCode;
      r.outputTail = tail;
    });
  }

  /** Follows `project.removed`: a removed project's open requests are closed. */
  async followRemovals(): Promise<void> {
    let cursor = this.deps.events.head();
    while (!this.deps.signal?.aborted) {
      const page = await this.deps.events.wait({ cursor, types: ["project.removed"], timeoutSec: 3600 }, this.deps.signal);
      cursor = page.cursor;
      for (const event of page.events) {
        if (event.machineId === undefined || event.projectId === undefined) continue;
        // One event's failure is logged, never the follower's end.
        try {
          await this.closeOpen({ machineId: event.machineId, projectId: event.projectId }, undefined, "the bot was removed");
        } catch (e) {
          console.error(`approvals: a removed project's requests weren't closed (${event.seq}):`, e);
        }
      }
    }
  }
}

/** The hub's approvals, `hub.area("approvals")`: `approvals(hub).requestSecret(…)`. */
export const approvals = (hub: Hub) => hub.area("approvals", (h) => new Approvals(hubDeps(h)));

import { hubDeps } from "./wire.ts";

/**
 * Every open request, newest first, at most `limit` (leads/wiring.rs `open_requests`); of one project when `project`
 * is given. What the orders board counts per workstream (D352).
 */
export function openRequests(hub: Hub, limit: number, project?: ProjectRef): HumanRequest[] {
  return new Requests(hub.db).list({ ...(project ? { projectRef: project } : {}), states: ["open"], limit });
}

/**
 * Why an approved command didn't run, as the person reads it under the card: a program the machine doesn't have says
 * so ("fly isn't installed on devbox"), not the node's `spawn fly ENOENT`; anything else in the node's words.
 */
export function notRunWhy(machine: string, error: string): string {
  const start = /^could not start (\S+?):[\s\S]*\b(ENOENT|EACCES)\b/u.exec(error.trim());
  if (start?.[2] === "ENOENT") return `${start[1]} isn't installed on ${machine}, or isn't on the PATH fleetd runs commands with.`;
  if (start?.[2] === "EACCES") return `${machine} doesn't let fleetd run ${start[1]}: it isn't executable for fleetd's user.`;
  return `not run on ${machine}: ${error}`;
}
