// Change threads and comments: one dispatch seam over GitHub pull requests (`./github_threads.ts`) and fleetd's own
// changes (`own`, wired by the engine for C-numbers), plus the two tools (`pr_comment`, `pr_thread_resolve`), their
// input checks, role checks, `clientRequestId` idempotency, and `change.thread` events.
import { createHash, randomUUID } from "node:crypto";
import type {
  ChangeComment,
  ChangeThread,
  ChangeThreadEventData,
  ChangeWho,
  PrCommentInput,
  PrCommentOutput,
  PrThreadResolveInput,
  PrThreadResolveOutput,
  ProjectRef,
} from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { changeLabel, isOwn } from "fleetd/shared/git_host";
import { redact } from "fleetd/shared/redact";
import { acquireLease, type Call, isHuman, keepingLease, releaseLease, requireRole, type Caller, type Service, type Tx } from "../area.ts";
import type { Deps } from "../github/app.ts";
import { DEPS } from "../github/deps.ts";
import * as told from "../github/told.ts";
import { githubThreads, loadClaimedCommentIds } from "./github_threads.ts";
import { canonical, get as localChange } from "./own.ts";
import { ownThreads } from "./own_threads.ts";
import { emit } from "./note.ts";
import * as records from "./records.ts";

/** Validated comment request passed to a thread backend (GitHub or fleetd's own storage). */
export type CommentRequest = {
  /** Stable comment id for a keyed write to fleetd's own table, assigned here after validation. */
  commentId?: string;
  headSha?: string;
  text: string;
  path?: string;
  line?: number;
  startLine?: number;
  side?: "old" | "new";
  replyTo?: string;
};

/** Result returned by a thread backend after posting a comment or reply. */
export type CommentResult = { thread: ChangeThread; comment: ChangeComment };

/** One side of change threads: GitHub for pull requests, or fleetd's own tables for C-numbers. */
export type ChangeThreadsBackend = {
  list(service: Service, team: string, repo: string, number: number): Promise<ChangeThread[]>;
  comment(service: Service, team: string, repo: string, number: number, caller: Caller, input: CommentRequest, taskId?: string): Promise<CommentResult>;
  /** Checks whether an uncertain prior comment attempt already landed on the host before repeating a keyed write. */
  reconcile?(
    service: Service,
    team: string,
    repo: string,
    number: number,
    caller: Caller,
    input: CommentRequest,
    startedAtMs: number,
  ): Promise<CommentResult | undefined>;
  resolve(service: Service, team: string, repo: string, number: number, caller: Caller, thread: string, resolved: boolean): Promise<ChangeThread>;
};

/** Both sides of change threads; `own` is supplied once fleetd-stored threads are wired. */
export type ChangeThreads = {
  readonly github: ChangeThreadsBackend;
  readonly own?: ChangeThreadsBackend;
};

/** Picks GitHub or fleetd's own backend from the change number alone. */
export function threadsFor(threads: ChangeThreads, number: number): ChangeThreadsBackend {
  if (isOwn(number)) {
    if (threads.own) return threads.own;
    throw new ToolError("failed", `Comments on fleetd change ${changeLabel(number)} aren't wired on this service yet.`);
  }
  return threads.github;
}

/** Default thread backends for a service: GitHub wired to `deps`, and the service’s own rows. */
export function defaultThreads(deps: Deps = DEPS): ChangeThreads {
  return { github: githubThreads(deps), own: ownThreads };
}

/** Lists threads for `(repo, number)` via the matching backend. Never swallows errors as an empty list. */
export async function listThreads(threads: ChangeThreads, service: Service, team: string, repo: string, number: number): Promise<ChangeThread[]> {
  return threadsFor(threads, number).list(service, team, repo, number);
}

type Outside = Omit<Call, "tx">;

const MAX_TEXT = 10_000;
const MAX_PATH = 1000;
const MAX_ID = 100;
const MAX_CLIENT_REQUEST_ID = 120;
const IDEM_LEASE_SECONDS = 60;
const IDEM_WAIT_MS = 50;
const IDEM_WAIT_TRIES = 200;

const positiveInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** Looks up the bot that owns `(repo, number)` and verifies the caller holds `operate` on its machine. */
async function operateProject(tx: Tx, caller: Caller, repo: string, number: number): Promise<ProjectRef> {
  const project =
    (await records.openFor(tx, repo, number))?.projectRef ??
    (await records.latestFor(tx, repo, number))?.projectRef ??
    (await records.train(tx, repo))?.projectRef ??
    (await records.list(tx, { repo, limit: 1 }))[0]?.projectRef;
  if (!project) {
    throw new ToolError("not_found", `No bot of this fleet lands changes on ${repo}.`, "pr_list shows a bot's changes.");
  }
  requireRole(caller, "operate", project.machineId);
  return project;
}

/** New threads stay on the change. A reply or resolution stays where the thread began. */
async function target(call: Outside, repo: string, input: number, thread?: string) {
  return call.service.db.transaction(call.team, async (tx) => {
    const change = await canonical(tx, repo, input);
    const project = await operateProject(tx, call.caller, repo, change);
    if (thread && isOwn(change)) {
      const row = await localChange(tx, repo, change);
      if (row?.hostPr && !(await tx`select 1 from change_threads where repo = ${row.repo} and number = ${change} and thread_id = ${thread}`).length) {
        return { change, number: row.hostPr, project };
      }
    }
    return { change, number: change, project };
  });
}

/** Validates `pr_comment` input before touching GitHub or leases. */
function validateCommentInput(input: PrCommentInput): {
  repo: string;
  number: number;
  request: CommentRequest;
  clientRequestId?: string;
} {
  const repo = typeof input.repo === "string" ? input.repo.trim() : "";
  if (repo === "") throw new ToolError("invalid", "repo is required.");
  if (!positiveInt(input.number)) throw new ToolError("invalid", "number must be a positive integer.");

  if (typeof input.text !== "string") throw new ToolError("invalid", "text is required.");
  const text = input.text.trim();
  if (text === "") throw new ToolError("invalid", "Comment text cannot be empty.");
  if (text.length > MAX_TEXT) throw new ToolError("invalid", `Comment text is too long (at most ${MAX_TEXT} characters).`);

  let clientRequestId: string | undefined;
  if (input.clientRequestId !== undefined) {
    if (typeof input.clientRequestId !== "string" || input.clientRequestId.trim() === "" || input.clientRequestId.trim().length > MAX_CLIENT_REQUEST_ID) {
      throw new ToolError("invalid", `clientRequestId must be a non-empty string of at most ${MAX_CLIENT_REQUEST_ID} characters.`);
    }
    clientRequestId = input.clientRequestId.trim();
  }

  const hasDiffLoc = input.headSha !== undefined || input.path !== undefined || input.line !== undefined || input.startLine !== undefined || input.side !== undefined;
  if (input.replyTo !== undefined) {
    if (typeof input.replyTo !== "string" || input.replyTo.trim() === "" || input.replyTo.trim().length > MAX_ID) {
      throw new ToolError("invalid", `replyTo must be a non-empty thread id of at most ${MAX_ID} characters.`);
    }
    if (hasDiffLoc) {
      throw new ToolError("invalid", "Pass either replyTo or a diff location (path and line), not both.");
    }
    return {
      repo,
      number: input.number,
      request: { text, replyTo: input.replyTo.trim() },
      ...(clientRequestId !== undefined ? { clientRequestId } : {}),
    };
  }

  if (hasDiffLoc) {
    if (input.headSha !== undefined && (typeof input.headSha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.headSha))) {
      throw new ToolError("invalid", "headSha must be a full commit SHA.");
    }
    if (typeof input.path !== "string" || input.path.length === 0) {
      throw new ToolError("invalid", "path is required when commenting on a diff line or range.");
    }
    const path = input.path;
    if (path.length > MAX_PATH || /[\r\n\0]/.test(path) || path.startsWith("/") || path.split("/").includes("..")) {
      throw new ToolError("invalid", "path must be a repo-relative file path.");
    }
    if (!positiveInt(input.line)) {
      throw new ToolError("invalid", "line must be a positive integer when path is set.");
    }
    if (input.startLine !== undefined) {
      if (!positiveInt(input.startLine)) {
        throw new ToolError("invalid", "startLine must be a positive integer.");
      }
      if (input.startLine > input.line) {
        throw new ToolError("invalid", "startLine must be less than or equal to line.");
      }
    }
    if (input.side !== undefined && input.side !== "old" && input.side !== "new") {
      throw new ToolError("invalid", "side must be 'old' or 'new'.");
    }
    return {
      repo,
      number: input.number,
      request: {
        text,
        path,
        line: input.line,
        ...(input.headSha && { headSha: input.headSha }),
        ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
        ...(input.side !== undefined ? { side: input.side } : {}),
      },
      ...(clientRequestId !== undefined ? { clientRequestId } : {}),
    };
  }

  return {
    repo,
    number: input.number,
    request: { text },
    ...(clientRequestId !== undefined ? { clientRequestId } : {}),
  };
}

/** Validates `pr_thread_resolve` input before touching GitHub. */
function validateResolveInput(input: PrThreadResolveInput): { repo: string; number: number; thread: string; resolved: boolean } {
  const repo = typeof input.repo === "string" ? input.repo.trim() : "";
  if (repo === "") throw new ToolError("invalid", "repo is required.");
  if (!positiveInt(input.number)) throw new ToolError("invalid", "number must be a positive integer.");
  if (typeof input.thread !== "string" || input.thread.trim() === "" || input.thread.trim().length > MAX_ID) {
    throw new ToolError("invalid", `thread must be a non-empty thread id of at most ${MAX_ID} characters.`);
  }
  if (typeof input.resolved !== "boolean") throw new ToolError("invalid", "resolved must be true or false.");
  return { repo, number: input.number, thread: input.thread.trim(), resolved: input.resolved };
}

function whoLabel(by: ChangeWho | undefined, caller: Caller): string {
  if (by?.person?.name) return by.person.name;
  if (by?.agent?.title) return by.agent.title;
  if (by?.login) return `@${by.login}`;
  return caller.person?.name ?? (caller.name || "Someone");
}

async function emitThreadEvent(
  tx: Tx,
  call: Outside,
  project: ProjectRef,
  data: ChangeThreadEventData,
): Promise<void> {
  const verb = data.action === "commented" ? "commented on" : data.action === "replied" ? "replied on" : data.action === "resolved" ? "resolved a thread on" : "reopened a thread on";
  const summary = `${whoLabel(data.by, call.caller)} ${verb} ${data.repo}${changeLabel(data.prNumber)}`;
  await emit(tx, call.clock, project, "change.thread", summary, data);
}

const commentNext = (reply: boolean) =>
  reply ? "pr_get with threads: true shows the updated thread." : "pr_get with threads: true reads all threads on this change.";

type IdemRecord =
  | { status: "done"; result: CommentResult }
  | { status: "pending"; startedAt: number; request: CommentRequest };

const RECONCILE_SKEW_MS = 60_000;

function doneResultOf(raw: unknown): CommentResult | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.status === "done" && obj.result && typeof obj.result === "object") {
    return obj.result as CommentResult;
  }
  if (obj.thread && obj.comment && obj.status === undefined) {
    return obj as CommentResult;
  }
  return undefined;
}

function pendingOf(raw: unknown): Extract<IdemRecord, { status: "pending" }> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.status === "pending" && typeof obj.startedAt === "number") {
    return obj as Extract<IdemRecord, { status: "pending" }>;
  }
  return undefined;
}

/** Fallback reconciliation using `backend.list` when a backend does not provide a dedicated `reconcile` method. */
function matchListedComment(
  threads: readonly ChangeThread[],
  request: CommentRequest,
  startedAtMs: number,
  claimedCommentIds: ReadonlySet<string>,
): CommentResult | undefined {
  const cutoff = startedAtMs - RECONCILE_SKEW_MS;
  for (let i = threads.length - 1; i >= 0; i--) {
    const thread = threads[i]!;
    if (request.replyTo !== undefined) {
      if (thread.id !== request.replyTo) continue;
    } else if (request.path !== undefined && request.line !== undefined) {
      const side = request.side ?? "new";
      if (thread.path !== request.path || thread.line !== request.line || (thread.side ?? "new") !== side) continue;
      if (request.startLine !== undefined && request.startLine < request.line && thread.startLine !== request.startLine) continue;
    } else if (thread.path !== undefined) {
      continue;
    }
    for (let j = thread.comments.length - 1; j >= 0; j--) {
      const comment = thread.comments[j]!;
      if (claimedCommentIds.has(comment.id)) continue;
      const atMs = Date.parse(comment.at);
      if (Number.isFinite(atMs) && atMs < cutoff) continue;
      if (comment.text === request.text) {
        return { thread, comment };
      }
    }
  }
  return undefined;
}

/**
 * `pr_comment`: posts a general comment, diff line/range comment, or reply in an existing thread.
 * Dispatches to GitHub or fleetd's own thread backend by `number`, enforces `operate`, deduplicates retries
 * carrying `clientRequestId` (sequential, concurrent, and across lost DB commits), and emits `change.thread`.
 */
export async function prComment(
  threads: ChangeThreads,
  call: Outside,
  input: PrCommentInput,
  sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
  writerTaskId?: string,
): Promise<PrCommentOutput> {
  const { repo, request, clientRequestId } = validateCommentInput(input);
  const { project, number, change } = await target(call, repo, input.number, request.replyTo);
  const backend = threadsFor(threads, number);
  const action: ChangeThreadEventData["action"] = request.replyTo !== undefined ? "replied" : "commented";
  const next = commentNext(request.replyTo !== undefined);

  if (clientRequestId === undefined) {
    const result = await backend.comment(call.service, call.team, repo, number, call.caller, request, writerTaskId);
    const unkeyedHash = createHash("sha256").update(result.comment.id).digest("hex").slice(0, 32);
    await call.service.db.transaction(call.team, async (tx) => {
      await told.keep(tx, repo.toLowerCase(), `comment:${number}:u:${unkeyedHash}`, call.clock.now(), { status: "done", result } satisfies IdemRecord);
      await emitThreadEvent(tx, call, project, {
        repo,
        prNumber: change,
        threadId: result.thread.id,
        action,
        commentId: result.comment.id,
        by: result.comment.by,
      });
    });
    return { thread: result.thread, comment: result.comment, next };
  }

  // Idempotency scoped to (team via RLS, repo, number, caller actor, clientRequestId) so one actor's
  // clientRequestId never collides with or exposes another actor's comment.
  const actorScope = call.caller.person ? `p:${call.caller.person.personId}` : `k:${call.caller.keyId}`;
  const hash = createHash("sha256").update(`${actorScope}\u0000${clientRequestId}`).digest("hex").slice(0, 32);
  if (isOwn(number)) {
    request.commentId = hash;
    request.text = redact(request.text);
  }
  const repoKey = repo.toLowerCase();
  const subject = `comment:${number}:${hash}`;
  const leaseName = `pr.comment:${repoKey}:${number}:${hash}`;
  const holder = `${call.service.instance.id}:${randomUUID()}`;

  let acquired = false;
  let pending: Extract<IdemRecord, { status: "pending" }> | undefined;
  let startedAt = call.clock.now();
  for (let tries = 0; ; tries++) {
    const now = call.clock.now();
    const state = await call.service.db.transaction(call.team, async (tx) => {
      const existing = await told.lastRead<IdemRecord | CommentResult>(tx, repoKey, subject, now);
      const hit = doneResultOf(existing?.data);
      if (hit) return { kind: "hit" as const, hit };
      if (!(await acquireLease(tx, leaseName, holder, IDEM_LEASE_SECONDS))) return { kind: "busy" as const };
      // Double-check under the lease in case the previous holder committed right before releasing.
      const after = await told.lastRead<IdemRecord | CommentResult>(tx, repoKey, subject, now);
      const afterHit = doneResultOf(after?.data);
      if (afterHit) {
        await releaseLease(tx, leaseName, holder);
        return { kind: "hit" as const, hit: afterHit };
      }
      const priorPending = pendingOf(after?.data);
      if (priorPending) {
        return { kind: "acquired" as const, pending: priorPending, startedAt: priorPending.startedAt };
      }
      // Record the in-flight attempt before touching GitHub so any crash or failed commit after the remote write
      // reconciles on retry instead of posting a duplicate.
      const marker: Extract<IdemRecord, { status: "pending" }> = { status: "pending", startedAt: now, request };
      await told.keep(tx, repoKey, subject, now, marker);
      return { kind: "acquired" as const, pending: undefined, startedAt: now };
    });
    if (state.kind === "hit") {
      return { thread: state.hit.thread, comment: state.hit.comment, next };
    }
    if (state.kind === "acquired") {
      acquired = true;
      pending = state.pending;
      startedAt = state.startedAt;
      break;
    }
    if (tries >= IDEM_WAIT_TRIES) {
      throw new ToolError("failed", "A comment with the same clientRequestId is still being posted; try again in a moment.");
    }
    await sleep(IDEM_WAIT_MS);
  }

  let released = false;
  try {
    const result = await keepingLease(call.service, call.team, leaseName, holder, IDEM_LEASE_SECONDS, async () => {
      let reconciled: CommentResult | undefined;
      // A local keyed write is atomic by comment id. Only remote backends must search for a prior post.
      if (pending !== undefined && request.commentId === undefined) {
        if (backend.reconcile) {
          reconciled = await backend.reconcile(call.service, call.team, repo, number, call.caller, request, pending.startedAt);
        } else if (typeof backend.list === "function") {
          const [listed, claimed] = await Promise.all([
            backend.list(call.service, call.team, repo, number),
            loadClaimedCommentIds(call.service, call.team, repo, number),
          ]);
          reconciled = matchListedComment(listed, request, pending.startedAt, claimed);
        } else {
          throw new ToolError(
            "failed",
            "A previous comment attempt with this clientRequestId did not finish committing and could not be verified; check the pull request before retrying with a new clientRequestId.",
          );
        }
      }
      if (reconciled) return reconciled;
      try {
        return await backend.comment(call.service, call.team, repo, number, call.caller, request);
      } catch (error) {
        // On a definite client refusal (invalid input, missing target, forbidden), clear the pending marker so a fixed retry starts clean.
        if (
          pending === undefined &&
          error instanceof ToolError &&
          (error.code === "invalid" || error.code === "not_found" || error.code === "forbidden")
        ) {
          await call.service.db.transaction(call.team, (tx) => told.forget(tx, repoKey, subject)).catch(() => {});
        }
        throw error;
      }
    });
    const doneAt = Math.max(call.clock.now(), startedAt);
    await call.service.db.transaction(call.team, async (tx) => {
      await told.keep(tx, repoKey, subject, doneAt, { status: "done", result } satisfies IdemRecord);
      await emitThreadEvent(tx, call, project, {
        repo,
        prNumber: change,
        threadId: result.thread.id,
        action,
        commentId: result.comment.id,
        by: result.comment.by,
      });
      await releaseLease(tx, leaseName, holder);
    });
    released = true;
    return { thread: result.thread, comment: result.comment, next };
  } finally {
    if (acquired && !released) {
      await call.service.db.transaction(call.team, (tx) => releaseLease(tx, leaseName, holder)).catch(() => {});
    }
  }
}

/**
 * `pr_thread_resolve`: resolves (`resolved: true`) or reopens (`resolved: false`) a review thread.
 * Requires a signed-in person (`isHuman` + `caller.person`) with `operate` role, matching `pr_merge`.
 */
export async function prThreadResolve(
  threads: ChangeThreads,
  call: Outside,
  input: PrThreadResolveInput,
): Promise<PrThreadResolveOutput> {
  if (!isHuman(call.caller) || !call.caller.person) {
    throw new ToolError("forbidden", "Only a person may resolve or reopen a thread.", "Sign in to the app to resolve or reopen a review thread.");
  }
  const { repo, thread: threadId, resolved } = validateResolveInput(input);
  const { project, number, change } = await target(call, repo, input.number, threadId);
  const backend = threadsFor(threads, number);
  const updated = await backend.resolve(call.service, call.team, repo, number, call.caller, threadId, resolved);
  const by: ChangeWho = resolved ? (updated.resolved?.by ?? { person: call.caller.person }) : { person: call.caller.person };
  await call.service.db.transaction(call.team, (tx) =>
    emitThreadEvent(tx, call, project, {
      repo,
      prNumber: change,
      threadId: updated.id,
      action: resolved ? "resolved" : "reopened",
      by,
    }),
  );
  return {
    thread: updated,
    next: resolved ? "The thread is resolved." : "The thread is open again.",
  };
}
