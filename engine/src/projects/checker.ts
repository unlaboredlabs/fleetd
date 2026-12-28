// A project's approval checker (the hub's project_lead/hooks.ts `check` and project_lead/checker_turn.ts, its
// `project_lead` loop): before one of a project's risky actions becomes an approval card in checker mode, a
// fresh model judges it. Chat's tool prompts call `checkAction` (approvals' `checkAction` hook), as the hub's approvals
// call its.
//
// The review is the hub's own, imported: its input built from the action exactly as it runs, where each of its parts
// came from, and the person's recent messages (`reviewOf`); a plain public read passes on its rule (`publicRead`);
// the floors refuse with no model (`review.rules`); the model's one JSON verdict, or anything else, is decided by
// `review.decide`. A failure, a timeout or a machine that can't run it asks the person, saying why.
//
// Where the model runs:
// - On fleetd's computers for a workspace on its own Claude API key with a directly reachable endpoint: one direct
//   Messages API call from the service with no tools, same prompt/rules/model/effort, masked (via `directLookAsk`).
// - Everywhere else (subscriptions, private custom endpoints, or a person's own machine): a tool-less session held
//   apart from the project's folder on the account its lead runs on (the team's), launched through `executorTurn`.
//   On fleetd's computers it answers as soon as the reply is written, and its computer is stopped after that.
//
// What differs from the hub:
// - No transaction is held while the session runs: each read and write opens a short one, and the session's end is
//   its end event in the team's log, looked for again at each notice of the team's events (`woken`, from the area's
//   `events`), within the hub's limit.
// - Chat's tool prompts take turns per thread across instances while a check runs, so one prompt is checked once.
import type { Automation, ChatMessage, CheckerNote, ClaudeAccount, ProjectApprovals, PersonId, ProjectRef, ThreadRef } from "fleetd/contracts";
import type { Action, Checked } from "fleetd/hub/approvals/ports";
import type { LaunchInput, LaunchOptions } from "fleetd/hub/executor/launch_call";
import { type Context, oneLine, publicRead, reviewOf } from "fleetd/hub/project_lead/checker_rules";
import * as review from "fleetd/hub/project_lead/review";
import { isoMs } from "fleetd/hub/store/time";
import { CAP_ISOLATED } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { numberOf, perInstance, type Run, type Service, type Tx } from "../area.ts";
import { revision } from "../automations/revision.ts";
import { ownTurn, queueOwnTurn } from "../leads/own_turn.ts";
import { bindCall, bindLinkedInputs, requester, type Requester } from "../leads/requester.ts";
import { directCheck } from "../plugs/train.ts";
import { leadTarget } from "../leads/runs_on.ts";
import { failure } from "../log.ts";
import { pickProfile } from "./picks.ts";
import { type Seams, STAND_INS } from "./seams.ts";

/** The hub loop this is, by its name there: the area's `loops`. */
export const CHECKER_LOOP = "project_lead";

/** The person's messages the checker reads, newest last. */
const MESSAGES = 12;
/** The chat messages looked through for them. */
const MESSAGES_LOOKED = 200;
/** Each of the person's messages, cut to this many characters. */
const MESSAGE_MAX = 2_000;
/** The lead's recent tool calls whose output counts as content it read. */
export const READS = 60;
/** A checker's session still going after this long is stopped, and the step asks (the hub's `limitMs`). */
export const CHECK_LIMIT_MS = 120_000;
/** How long the session's stop waits on its machine. */
const STOP_WAIT_MS = 30_000;
/** A session's end, as its thread's events tell it. */
const ENDS = ["thread.completed", "thread.failed", "thread.interrupted", "thread.usage_limited"];

type Outside = Omit<Run, "tx">;

/** The checker's session, as the executor launches it, on the machine where the bot's lead runs now. */
export type CheckerLaunch = { machineId: string; input: LaunchInput; options: LaunchOptions };

/** Runs the checker's session to its end on the project's machine and gives back its last reply, or throws why there is none. */
export type CheckerTurn = { run(run: Outside, r: ProjectRef, person: PersonId | undefined, launch: CheckerLaunch): Promise<string> };

/** What the lead read lately: each recent tool call, with its whole output (the executor's `reads`). */
export type CheckerReads = (run: Outside, thread: ThreadRef, limit: number) => Promise<[string, string][]>;

/** The executor's `reads` of the lead's thread. */
const executorReads: CheckerReads = async ({ service, team }, thread, limit) => {
  const { executors } = await import("../tasks/executor/index.ts");
  return await executors(service).views.reads(team, thread, limit);
};

/** What the checker reaches (the hub's `checkerSeams`): the machines (their capabilities), the lead's reads and its turn. A test's replace them. */
export const checkerSeams = perInstance((): { seams: Seams; reads: CheckerReads; turn: CheckerTurn } => ({ seams: STAND_INS, reads: executorReads, turn: executorTurn() }));

const inTx = <T>(run: Outside, work: (tx: Tx) => Promise<T>) => run.service.db.transaction(run.team, work);

/** One read of the context: a failed one is logged, and the check goes on without it, as on the hub. */
async function readOr<T>(what: string, work: () => Promise<T>, without: T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    console.warn(`approval checker: ${what} not read: ${failure(error)}`);
    return without;
  }
}

/** A human message is the person's own word when typed in the app or `fleetd chat`, not from a share sheet or a shortcut. */
const authority = (m: ChatMessage) => m.client !== "share" && m.client !== "shortcuts";

type Said = { said: string[]; asked?: string; relayed: review.Read[] };

/**
 * Only this turn's verified inputs, oldest first, with an explicit reply's question for context. Shared and shortcut
 * content is untrusted, never part of the person's instruction.
 */
async function chatOf(tx: Tx, r: ProjectRef, origin: Requester): Promise<Said> {
  const { page } = await import("../chat/messages.ts");
  const { messages } = (await page(tx, r, undefined, undefined, MESSAGES_LOOKED)) as { messages: ChatMessage[] };
  const said = (origin.messages ?? []).map((m) => m.text.trim()).filter(Boolean).slice(-MESSAGES).map((text) => review.clip(text, MESSAGE_MAX));
  // Only an explicit reply quotes a question. Never infer consent from adjacent text or a routing hint.
  const reply = origin.messages?.at(-1)?.replyTo;
  const question = reply && messages.find((m) => m.messageId === reply.messageId && m.author === "lead");
  const asked = question && (!question.for || question.for.personId === origin.person?.personId) ? review.clip(question.text, 1_000) : undefined;
  const relayed = messages
    .filter((m) => m.author === "human" && !authority(m))
    .map((m) => ({ source: m.client === "share" ? "a message from the share sheet" : "a message from a shortcut", text: review.clip(m.text, MESSAGE_MAX) }));
  // Other chat remains private for URL and provenance checks, but is never consent for this request.
  const current = new Set(origin.messages?.map((m) => m.messageId));
  const other = messages.filter((m) => m.author === "human" && authority(m) && !current.has(m.messageId))
    .slice(-MESSAGES).map((m) => ({ source: "other chat", text: review.clip(m.text, MESSAGE_MAX) }));
  return { said, ...(asked !== undefined ? { asked } : {}), relayed: [...relayed.slice(-MESSAGES), ...other] };
}

/** Only the run that opened this bot's order, with approval for that exact instruction. A queued
 * webhook batch shares the first run's order. No approval comes from an unrelated open run or a quoted id. */
async function standing(tx: Tx, r: ProjectRef, order: string | undefined): Promise<review.Standing[]> {
  if (!order) return [];
  const [row] = await tx<{ data: Automation; automation_revision: string | null }[]>`select a.data, w.automation_revision
    from workstreams w join automation_runs ar on ar.run_id = w.client_request_id
    join automations a on a.automation_id = ar.automation_id
    where w.n = ${numberOf("W", order) ?? 0} and w.machine_id = ${r.machineId} and w.project_id = ${r.projectId}
      and w.state = 'open' and ar.workstream_id = ${order} and ar.state = 'running'
      and a.machine_id = w.machine_id and a.project_id = w.project_id and a.data -> 'confirmed' = 'true'::jsonb`;
  return row && revision(row.data) === row.automation_revision ? [{ automation: row.data.name, prompt: row.data.prompt }] : [];
}

/**
 * The checker's verdict on one of the lead's actions (approvals' `checkAction`): a plain public read passes on its rule;
 * anything else goes to the checker. Never throws: what fails asks the person, saying why.
 */
export async function checkAction(run: Outside, r: ProjectRef, threadId: string, action: Action, settings: ProjectApprovals): Promise<Checked> {
  try {
    const caller = { projectRef: r, threadId, agent: { kind: "lead" as const }, by: "lead" };
    await inTx(run, (tx) => bindCall(tx, caller));
    await bindLinkedInputs(run.service, run.team, caller);
    const { chat, standingWord } = await inTx(run, async (tx) => {
      const origin = await requester(tx, caller);
      return { chat: await chatOf(tx, r, origin), standingWord: await standing(tx, r, origin.order) };
    });
    const allowedSites = await readOr("the allowed sites", () => inTx(run, async (tx) => (await tx<{ site: string }[]>`select site from project_sites where machine_id = ${r.machineId} and project_id = ${r.projectId} order by site`).map((s) => s.site)), [] as string[]);
    const reads = await readOr(
      `the lead's reads (${threadId})`,
      async () => (await checkerSeams(run.service).reads(run, { machineId: (await inTx(run, (tx) => leadTarget(tx, r))).machineId, threadId }, READS)).map(([call, text]) => ({ source: oneLine(call), text })),
      [] as review.Read[],
    );
    const context: Context = {
      // A project is everyone's on the team: no one person's name.
      person: { name: null },
      personMessages: chat.said,
      ...(chat.asked !== undefined ? { leadLastQuestion: chat.asked } : {}),
      standing: standingWord,
      reads: [...reads, ...chat.relayed],
      allowedSites,
      today: isoMs(run.clock.now()).slice(0, 10),
    };
    if (publicRead(action, context)) return { publicRead: true };
    const note = await check(run, r, undefined, settings, action, context);
    if (note.verdict === "go") {
      const valid = await inTx(run, async (tx) => {
        const origin = await requester(tx, caller);
        return origin.person !== undefined || (await standing(tx, r, origin.order)).length === 1;
      });
      if (!valid) return { note: { verdict: "ask", reason: "The request changed while I was checking it." } };
    }
    // Their own word may allow it: no card before the turn that has it.
    const own = note.verdict === "ask" ? await inTx(run, (tx) => ownTurn(tx, caller)) : undefined;
    if (!own) return { note };
    await queueOwnTurn(run.service, run.team, caller, own);
    return { later: `${own.message} ${own.fix}` };
  } catch (error) {
    return { note: { verdict: "ask", reason: review.clip(`the checker couldn't run: ${error instanceof Error ? error.message : String(error)}`, 300) } };
  }
}

/**
 * The checker's verdict on `action`: the floors refuse with no model; else its session's reply, decided by fleetd's
 * code rules (`review.decide`). Anything but a readable verdict asks the person, saying why.
 */
async function check(run: Outside, r: ProjectRef, owner: PersonId | undefined, settings: ProjectApprovals, action: Action, context: Context): Promise<CheckerNote> {
  const rv = reviewOf(action, context);
  const rule = review.rules(rv);
  if (rule?.verdict === "block") return rule;
  if (!context.personMessages.length && !context.standing.length) return rule ?? { verdict: "ask", reason: "I couldn't match this action to a request or approved automation." };
  let answer: review.Answer;
  const launched = await launchOf(run, r, owner, settings, rv);
  if (typeof launched === "string") answer = { failed: launched };
  else {
    try {
      answer = { reply: await checkerSeams(run.service).turn.run(run, r, owner, launched) };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      answer = review.refused(why) ? { refused: true } : { failed: why };
    }
  }
  return review.decide(rv, answer);
}

const nonce = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The checker's session: no tools at all, held apart from the project's folder, on `owner`'s Claude (the team's when
 * none, as every caller passes), on the checker's model and effort, with `approvals.checker` as its rules and the review as its one message.
 * A string says why it can't start.
 */
async function launchOf(run: Outside, r: ProjectRef, owner: PersonId | undefined, settings: ProjectApprovals, rv: review.Review): Promise<CheckerLaunch | string> {
  const { seams } = checkerSeams(run.service);
  return await inTx(run, async (tx) => {
    // Run apart from the project's folder and its settings: only on a node that can.
    // Where the bot's lead runs now (the hub's `checkerTarget`): a moved lead's bot's own machine may be gone.
    const target = await leadTarget(tx, r);
    const link = await seams.machines.link(tx, target.machineId);
    if (!link?.linked) return `${target.machineId} is offline`;
    if (!link.capabilities.includes(CAP_ISOLATED)) return `${target.machineId} runs a fleetd too old to hold the checker apart from the lead; update it`;
    let claudeAccount: ClaudeAccount | undefined;
    try {
      const { setup, nodeAccounts, isRefusal } = await import("../vault/claude_accounts.ts");
      const { launchAccount } = await import("fleetd/hub/claude_accounts/setup");
      const s = await setup(tx);
      const node = await nodeAccounts(tx, target.machineId);
      const account = launchAccount(s, owner !== undefined ? { person: owner } : { hub: true }, target.machineId, () => node);
      if (isRefusal(account)) return `it couldn't start: ${account.message}`;
      claudeAccount = account;
    } catch (error) {
      return `it couldn't start: ${error instanceof Error ? error.message : String(error)}`;
    }
    let profile = "high";
    await tx`savepoint checker_profile`;
    try {
      profile = await pickProfile(tx, run.clock, r, "agents");
      await tx`release savepoint checker_profile`;
    } catch {
      await tx`rollback to savepoint checker_profile`;
    }
    const { prompts } = await import("../leads/prompts.ts");
    const systemPrompt = (await prompts(tx).current()).render("approvals.checker", {});
    return {
      machineId: target.machineId,
      input: {
        projectId: target.projectId,
        prompt: review.render(rv),
        systemPrompt,
        profile,
        // Its node asks for any tool, and refuses it: it has none.
        runtimeMode: "approval-required",
        title: "fleetd approval check",
        clientRequestId: `fleetd-approval-check:${target.projectId}:${nonce()}`,
      },
      options: {
        role: "plain",
        usageProjectRef: r,
        mcp: { userServers: false, servers: [] },
        onlyTools: [],
        ...(claudeAccount !== undefined ? { claudeAccount } : {}),
        isolated: true,
        model: [settings.model, settings.effort] as LaunchOptions["model"],
      },
    };
  });
}

// ---- The turn (the hub's executor/turn.ts `ExecutorTurn`, owner `approval_check`).

/** Who waits here for a session's end, by team: woken at each notice of the team's events (`woken`). */
const waiting = perInstance(() => new Map<string, Set<() => void>>());

/** A notice of `team`'s events (of any team's, without one): whoever waits for a session's end there looks again. */
export function woken(service: Service, team: string | undefined): void {
  for (const [t, wakes] of waiting(service)) if (team === undefined || t === team) for (const wake of wakes) wake();
}

/** Whether the session ended after `startedMs`: true when it completed, undefined while it runs. */
async function ended(tx: Tx, thread: ThreadRef, startedMs: number): Promise<boolean | undefined> {
  const [row] = await tx<{ type: string }[]>`
    select type from events where type in ${tx(ENDS)} and machine_id = ${thread.machineId}
      and thread_id = ${thread.threadId} and created_ms >= ${startedMs} order by seq limit 1`;
  return row ? row.type === "thread.completed" : undefined;
}

/**
 * The checker's session on the project's machine through the tasks area's launch, recorded in `approval_checks` while
 * it runs (as the hub records it; erase and a machine's forget clear it), waited on to its end within `limitMs`, read,
 * and stopped either way.
 */
export function executorTurn(limitMs = CHECK_LIMIT_MS): CheckerTurn {
  return {
    run: async (run, r, person, { machineId, input, options }) => {
      const { service, team, clock } = run;
      // On fleetd's computers with a workspace API key and directly reachable endpoint: one direct Messages call,
      // no tools, same prompt/model/effort, masked. Any failure asks the person — never silently falls back to a computer.
      if (machineId === RUNNER_ID) {
        const direct = await directCheck(
          service,
          team,
          { machineId, options },
          {
            prompt: input.prompt,
            ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
            limitMs,
          },
        );
        if (direct !== undefined) return direct;
      }
      const { launch } = await import("../tasks/executor/sessions.ts");
      const { executors } = await import("../tasks/executor/index.ts");
      const started = clock.now();
      // Listening before the launch, so an end logged before the first look still wakes the wait.
      const wait = waiter(service, team);
      let thread: ThreadRef;
      try {
        const { threadId } = await launch(service, team, machineId, input, options);
        thread = { machineId, threadId };
        await inTx(run, (tx) => tx`insert into approval_checks (machine_id, thread_id, project_id, person_id, started_ms)
          values (${machineId}, ${threadId}, ${r.projectId}, ${person ?? null}, ${started}) on conflict do nothing`);
      } catch (error) {
        wait.done();
        throw error;
      }
      let reply: { ok: string } | { err: string };
      try {
        const completed = await wait.until(() => inTx(run, (tx) => ended(tx, thread, started)), limitMs);
        if (completed === "timeout") reply = { err: "it ran past its time" };
        else if (!completed) reply = { err: "it stopped before it answered" };
        else {
          const messages = await executors(service).views.messages(team, thread);
          const last = messages.findLast((m) => m.role === "assistant" && m.text.trim() !== "");
          reply = last ? { ok: last.text } : { err: "it answered nothing" };
        }
      } catch (error) {
        reply = { err: error instanceof Error ? error.message : String(error) };
      } finally {
        wait.done();
      }
      const finish = async () => {
        let stopped = false;
        try {
          await executors(service).call(team, thread.machineId, "stop", { op: "stop", sessionId: thread.threadId, removeWorktree: false }, STOP_WAIT_MS);
          stopped = true;
        } catch (error) {
          console.warn(`approval check: session ${thread.threadId} not stopped: ${failure(error)}`);
        }
        if (stopped || thread.machineId !== RUNNER_ID) {
          try {
            await inTx(run, (tx) => tx`delete from approval_checks where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}`);
          } catch (error) {
            console.warn(`approval check: session ${thread.threadId} still recorded: ${failure(error)}`);
          }
        }
      };
      // On fleetd's computers, return the verdict as soon as the reply is written: the stop comes after it, and its
      // computer is cleaned up there even if this instance restarts in between.
      if (machineId === RUNNER_ID) void finish();
      else await finish();
      if ("err" in reply) throw new Error(reply.err);
      return reply.ok;
    },
  };
}

/** A wait on `team`'s events: `until` looks again at each notice until `look` says, or `limitMs` passes. */
function waiter(service: Service, team: string) {
  const all = waiting(service);
  const wakes = all.get(team) ?? new Set<() => void>();
  all.set(team, wakes);
  let changed = false;
  let wake: (() => void) | undefined;
  const woke = () => {
    changed = true;
    wake?.();
  };
  wakes.add(woke);
  return {
    async until<T>(look: () => Promise<T | undefined>, limitMs: number): Promise<T | "timeout"> {
      let over = false;
      const timer = setTimeout(() => {
        over = true;
        wake?.();
      }, limitMs);
      try {
        for (;;) {
          changed = false;
          const seen = await look();
          if (seen !== undefined) return seen;
          if (over) return "timeout";
          if (!changed) await new Promise<void>((resolve) => (wake = resolve));
          wake = undefined;
        }
      } finally {
        clearTimeout(timer);
      }
    },
    done() {
      wakes.delete(woke);
      if (wakes.size === 0 && all.get(team) === wakes) all.delete(team);
    },
  };
}
