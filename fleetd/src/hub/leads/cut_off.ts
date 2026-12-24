// A lead whose turn was cut off carries on by itself. Its node stopping or
// restarting under it wakes it every time; its own turn ending badly (the stall guard, its claude exiting unasked, its
// machine sleeping) wakes it once per run of such turns, so a turn that keeps hanging doesn't loop. The wake goes
// through the offline write queue like any other. A run whose hosted sandbox didn't come up never reached claude: the
// person reads why in the chat, and the lead is started again by itself once its provider is offered again, its message
// (which the node keeps) first (`not_started`, ./start_retry.ts). A turn Claude refused for its sign-in (an expired or
// revoked token, a bad key) wakes nothing, which would be refused the same way: the person reads where to reconnect it,
// and the lead carries on once they do (`signed_out`, ./signed_in.ts). A turn the model declined to answer wakes nothing
// either, which would send the same again: its node dropped that turn from the lead's conversation, the person reads so,
// and their next message is answered (`declined`).
import type { ClaudeAccount, HubEvent, HubEventType, ProjectRef } from "../../shared/contracts.ts";
import { ASIDE_MS, providerName, RATE_MS, RATE_WORDS, RUNNER_ID } from "../../shared/sandbox.ts";
import { oneLine } from "./text.ts";
import { type StoredLead, threadMachineOf } from "./stored.ts";
import { AI_SETTINGS, settingsPath } from "../../shared/settings_path.ts";

/** How a run died (tasks/recovery.rs `Kind`), the kinds the lead's wake reads. */
export type DeathKind = "node_lost" | "stalled" | "exited" | "unreachable" | "no_sandbox" | "signed_out" | "declined" | "context_full" | "cut" | "not_dead" | "fatal";

/** Reads a `thread.failed` or `thread.interrupted` event (tasks/recovery.rs `death`): its kind and its words. */
export function death(type: HubEventType, data: Record<string, unknown> | undefined, machine: string): { kind: DeathKind; text: string } {
  const field = (...path: string[]) => {
    let v: unknown = data;
    for (const k of path) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
    return typeof v === "string" ? v : undefined;
  };
  const message = field("error", "message") ?? "";
  const cls = field("error", "class") ?? "";
  const late = data?.late === true;
  const reported = typeof data?.endCause === "string" ? (data.endCause as string) : undefined;
  const stalled = field("reason") === "stalled";
  const node = (how: string) => `the node on ${machine} ${how}`;
  const byClass = (): DeathKind =>
    cls === "process_exited" ? "exited" : cls === "network" || cls === "overloaded" ? "unreachable" : cls === "sandbox" ? "no_sandbox" : cls === "auth" || cls === "signed_out" ? "signed_out" : cls === "refused" ? "declined" : "fatal";
  const nodeEnd =
    reported === "node_stopping" || reported === "node_restarted"
      ? reported
      : message.trim() === "the node stopped"
        ? "node_stopping"
        : message.trim() === "node restarted mid-run"
          ? "node_restarted"
          : undefined;
  let kind: DeathKind;
  let text: string;
  if (stalled) [kind, text] = ["stalled", `no output for too long: ${message}`];
  else {
    switch (nodeEnd ?? reported) {
      case "node_stopping":
        [kind, text] = ["node_lost", node("stopped")];
        break;
      case "node_restarted":
        [kind, text] = ["node_lost", node("restarted mid-run (a crash, a kill or a power loss)")];
        break;
      case "machine_slept":
        [kind, text] = ["unreachable", `${machine} slept and the agent's stream did not come back`];
        break;
      case "exited":
        [kind, text] = ["exited", message];
        break;
      case "context_full":
        [kind, text] = ["context_full", "its context is full"];
        break;
      case "failed":
        [kind, text] = [byClass(), message];
        break;
      case "superseded":
        [kind, text] = ["cut", "it was stopped for a message that then never ran"];
        break;
      case "requested":
      case "completed":
      case "limited":
      case "stalled":
        [kind, text] = ["not_dead", message];
        break;
      default:
        // A node that records no cause: an interrupt reported on the node's return is the node going away.
        if (type === "thread.interrupted" && late) [kind, text] = ["node_lost", node("went away")];
        else if (type === "thread.interrupted") [kind, text] = ["not_dead", message];
        else [kind, text] = [byClass(), message];
    }
  }
  const t = text.trim();
  return { kind, text: t === "" ? (kind === "exited" ? "the agent exited" : "it failed without saying why") : oneLine(t, 200) };
}

/** How a lead's thread ended, as its wakes see it. `not_started`: its claude never started; `message` is the node's
 * words for why (`notStartedLine` makes the chat's line of them), once per run (`runId`). `signed_out`: Claude refused
 * its sign-in (`signedOutLine`; another provider's account, `modelSignedOutLine` with the node's words, `why`), once per run. `declined`: the model declined to answer the turn (`DECLINED_LINE`),
 * once per run. */
export type End =
  | { kind: "node_lost"; text: string }
  | { kind: "own"; text: string }
  | { kind: "not_started"; message: string; runId?: string }
  | { kind: "signed_out"; runId?: string; why?: string }
  | { kind: "declined"; runId?: string }
  | { kind: "completed" };

/** Anthropic's words for a key whose account has no prepaid credit left (its 400 invalid_request_error). */
const CREDIT_REFUSED = /credit balance is too low/i;
/** The failure classes of a lead's turn nothing else says in its chat: a limit or a pool is the usage layer's. */
const UNSAID = new Set(["invalid_request", "content_safety", "other", ""]);

/**
 * A lead's own turn that failed before it replied for a reason `end` wakes nothing for and nothing else says (a key out
 * of credit, a request the API won't take): its project, the node's words (`message`) and its run. Undefined for any
 * other end, another thread's included. Its chat says why, once per run (`failedLine`): a wake would fail the same way,
 * and without it the person's message waited on a lead that had stopped ("Waiting for the lead to start").
 */
export function failedTurn(event: HubEvent, leads: StoredLead[]): { project: ProjectRef; message: string; runId?: string } | undefined {
  if (event.type !== "thread.failed") return undefined;
  const data = event.data as Record<string, unknown> | undefined;
  const thread = event.threadId ?? (typeof data?.threadId === "string" ? data.threadId : undefined);
  const lead = leads.find((l) => threadMachineOf(l) === event.machineId && l.threadId === thread);
  if (!lead || event.machineId === undefined || death(event.type, data, event.machineId).kind !== "fatal") return undefined;
  const error = data?.error as { class?: unknown; message?: unknown } | undefined;
  if (!UNSAID.has(typeof error?.class === "string" ? error.class : "")) return undefined;
  const runId = typeof data?.runId === "string" ? data.runId : undefined;
  return { project: lead.projectRef, message: typeof error?.message === "string" ? error.message : "", ...(runId ? { runId } : {}) };
}

/** The model a lead's failed turn ran on (its short name) and where it was chosen: the bot's own Leads pick, the
 * workspace's, or Auto's. */
export type LeadModel = { name: string; chosen: "bot" | "workspace" | "auto" };

/**
 * The chat's line for a lead's turn that failed before it replied (`failedTurn`), in plain words with what to do: a key
 * out of credit named as such, any other failure in its own words, with the model it ran on and where that was chosen
 * (`model`). A bot's own pick wins over Settings › AI, so a line pointing only there sent the person to a page that
 * said Auto while the bot ran on the model that failed. `workspaceKey`: the lead runs on the workspace's Anthropic
 * key, which an admin replaces in Settings.
 */
export function failedLine(message: string, workspaceKey: boolean, model?: LeadModel): string {
  const where = model?.chosen === "bot" ? "this bot's General › Models & limits on desktop or web" : "Settings › AI & models › Default models on desktop or web";
  const retry = `pick another model in ${where}`;
  if (CREDIT_REFUSED.test(message)) {
    const key = workspaceKey ? "the workspace’s Anthropic API key" : "the Anthropic API key it runs on";
    const swap = workspaceKey ? `, put in another key in ${AI_SETTINGS}, or ${retry}` : ` or ${retry}`;
    return `The lead couldn’t answer: ${key} is out of credit (Anthropic said “Credit balance is too low”). Buy credits or turn on auto-reload in that key’s Anthropic Console (Billing)${swap}, then send your message again.`;
  }
  const said = oneLine(message, 300);
  const what = model === undefined ? "its turn" : `${model.name} (${CHOSEN[model.chosen]})`;
  return `The lead couldn’t answer: ${what} failed before it replied${said === "" ? "" : ` (“${said}”)`}. Send your message again; if it fails the same way, ${retry}.`;
}

const CHOSEN: Record<LeadModel["chosen"], string> = {
  bot: "pinned in this bot's settings",
  workspace: "pinned in the workspace settings",
  auto: "Auto's pick",
};

/** The chat's line when Claude refused the lead's sign-in, by what the lead runs on (the thread's account; none: the
 * machine's own login) and where (`machineId`): where it is reconnected, and that the lead then carries on by itself.
 * A bot in hosted sandboxes (fleetd's computers on a cloud team) has no machine of its own to sign in on: with no
 * account it is told where an admin adds the key, which its next turn then runs on (leads/index.ts `accountMoved`). A
 * machine whose key is set in a file (`loginFile`, its runner says: `~/.fleetd/claude.env`) is told to replace it there. */
export function signedOutLine(account: ClaudeAccount | undefined, machineId?: string, loginFile?: string): string {
  if (account?.kind === "hub") return `The workspace's Claude API key stopped working for this bot: an admin replaces it in ${AI_SETTINGS}. The lead carries on by itself once it is.`;
  if (account) return `Your Claude sign-in for this bot stopped working: reconnect it in ${AI_SETTINGS}. The lead carries on by itself once it is.`;
  if (machineId === RUNNER_ID) {
    return `This bot has no Claude account to run on yet: an admin adds a Claude API key in ${AI_SETTINGS}. The lead carries on by itself once it is.`;
  }
  // A key set in a file there (claude.env) wins over any `claude auth login`: it is replaced where it is set.
  if (loginFile !== undefined) return `Claude refused the key on this bot's machine: replace it in \`${loginFile}\` there, then send a message.`;
  return "Claude's sign-in on this bot's machine stopped working: sign it in again there with `claude auth login`, then send a message.";
}

/** The chat's line when another provider (Google's, OpenAI's) refused the account the lead runs on (`account`, as
 * thread_accounts keeps it) in its node's words (`why`), and where it is set up again (`words`, model_accounts'), after
 * which the lead carries on by itself, as with Claude's. */
export function modelSignedOutLine(words: { account: (a: ClaudeAccount) => string; connect: (a: ClaudeAccount) => string }, account: ClaudeAccount, why?: string): string {
  // The node's words name the fix when they can (OpenAI's do, node/runner/codex_spec.ts); else where it is set up again.
  const said = why?.trim() ? why.trim().replace(/([^.!?])$/, "$1.") : `${words.account(account)} stopped working for this bot.`;
  const fix = said.includes("Settings") ? "" : ` ${words.connect(account)}.`;
  return `${said}${fix} The lead carries on by itself once that's done.`;
}

/** The chat's line when another provider refused the sign-in of the machine itself (no account the workspace chose):
 * the node's words, else that it stopped working, and where a person connects their own instead. */
export function machineSignedOutLine(title: string, why?: string): string {
  const said = why?.trim() ? why.trim().replace(/([^.!?])$/, "$1.") : `${title}'s sign-in on this bot's machine stopped working.`;
  const fix = said.includes("Settings") ? "" : ` Connect yours in Settings › AI & models › Providers › ${title} on desktop or web.`;
  return `${said}${fix} The lead carries on by itself once that's done.`;
}

/** The chat's one line for a lead whose provider doesn't answer, however long that lasts. */
export const unansweredLine = (provider: string): string =>
  `${provider} isn't answering. The lead keeps trying and carries on by itself once it does.`;

/** The chat's line when the model declined to answer a turn of the lead's (the API's stop reason `refusal`): its node
 * took that turn out of the lead's conversation, which would otherwise have every later turn declined too. */
export const DECLINED_LINE =
  "The model declined to answer that message, so fleetd dropped it from the lead's conversation. The lead didn't see it: send your next message as usual, worded differently if you still need it.";

/** The wake's line for a lead whose sign-in was reconnected: its last turn was refused before it began. */
export const SIGNED_IN_LINE =
  "- The account you run on was reconnected. Your last turn was refused for it before you could answer, so the message above has no answer yet: answer it, and carry on from where you were.";

/** How many times in a row a lead whose start didn't come up is started again by itself. */
export const START_RETRIES = 3;
/** A little past the provider's set-aside, so the start again finds it offered. */
const RETRY_MARGIN_MS = 30_000;

/** The minutes after its `n`-th start in a row that didn't come up until the lead is started again: the provider's
 * set-aside, doubled each time (10, 20, 40); one each time when the node's words (`message`) say the provider's start
 * rate refused it (shared/sandbox.ts RATE_WORDS), which frees by itself in a minute; none after START_RETRIES. */
const retryMinutes = (n: number, message = ""): number | undefined =>
  n >= 1 && n <= START_RETRIES ? (message.includes(RATE_WORDS) ? RATE_MS / 60_000 : (ASIDE_MS / 60_000) * 2 ** (n - 1)) : undefined;

/** The wait in milliseconds after the `n`-th start in a row that didn't come up, a little past `retryMinutes`. */
export function retryWaitMs(n: number, message?: string): number | undefined {
  const m = retryMinutes(n, message);
  return m === undefined ? undefined : m * 60_000 + RETRY_MARGIN_MS;
}

/** The chat's line when the lead's `n`-th start in a row didn't come up (the node's words: "… no hosted sandbox came
 * up at fleetd's computers: …", an older node's supplier name read as fleetd's computers): why, and that it is tried
 * again by itself with the person's message kept, or, past START_RETRIES, that their next message tries again. In the person's words: the provider's own error stays in the
 * run's failure, and the node's "try again" and its clock time (UTC, the node's) go, since this line says when. A box
 * that came up but couldn't start the lead (Claude out of its reach) has the node's own sentence, which says what to do,
 * without the node's wrapper (its claude's path, its cwd). */
export function notStartedLine(message: string, n: number): string {
  const minutes = retryMinutes(n, message);
  const again =
    minutes === undefined
      ? `It was tried again ${START_RETRIES} times by itself; your message is kept, and the lead tries again when you send another.`
      : `It tries again by itself in about ${minutes === 1 ? "a minute" : `${minutes} minutes`}, and your message is kept for it.`;
  const sent = /no hosted sandbox came up at ([^:]+?):/.exec(message)?.[1];
  const at = sent === undefined ? undefined : providerName(sent);
  if (at) return `The lead couldn't start: no sandbox came up for it at ${at}. ${again} If it keeps failing, check ${at} in ${settingsPath()} › Machines on desktop or web.`;
  const own = (/^could not start \S+: ([\s\S]*?)(?: \(cwd [^)]*\))?$/.exec(message.trim())?.[1] ?? message)
    // A path the node names (its settings file's) is for the log, not the person.
    .replace(/\s*\([^()]*\/[^()]*\)/g, "")
    // The provider's set-aside as the node words it (shared/sandbox.ts troubleLine): this line says when instead.
    .replace(/;\s*trying again at \d{1,2}:\d{2}/g, "")
    .replace(/\s*\(try again in a minute\)/g, "")
    .trim()
    .replace(/[.\s]+$/, "");
  return `The lead couldn't start${own ? `: ${own}` : ""}. ${again}`;
}

/** The wake's line for a lead started again by itself: the message ahead of it (the node's kept one) never reached it. */
export const RETRY_LINE =
  "- Your last start didn't come up (no sandbox), so the message above never reached you until now: fleetd started you again by itself. Answer it.";

/** The lead's starts in a row that didn't come up, from its project's `thread.failed` and `thread.completed` events
 * newest first: how many runs (`n`), and the newest one's event (`seq`, `at`); they end at its thread's last other end
 * (a completed turn, another failure). Undefined when its thread's newest end is another. The start again is due
 * `retryWaitMs(n, message)` after `at`, `message` being the newest one's words. */
export function failedRun(newestFirst: Iterable<HubEvent>, lead: StoredLead): { n: number; seq: number; at: string; message: string } | undefined {
  const runs = new Set<string>();
  let newest: HubEvent | undefined;
  let message = "";
  for (const e of newestFirst) {
    const found = end(e, [lead]);
    if (!found) {
      // Its thread's end that wakes nothing (a stop asked for): the run of failed starts is over there.
      if ((e.threadId ?? (e.data as { threadId?: unknown } | undefined)?.threadId) === lead.threadId) break;
      continue;
    }
    if (found.end.kind !== "not_started") break;
    if (!newest) [newest, message] = [e, found.end.message];
    runs.add(found.end.runId ?? `seq:${e.seq}`);
  }
  return newest ? { n: runs.size, seq: newest.seq, at: newest.at, message } : undefined;
}

/** The project and how its lead's thread ended; undefined for another thread, or an end that wakes nothing. */
export function end(event: HubEvent, leads: StoredLead[]): { project: ProjectRef; end: End } | undefined {
  if (event.type !== "thread.failed" && event.type !== "thread.interrupted" && event.type !== "thread.completed") return undefined;
  const machine = event.machineId;
  const data = event.data as Record<string, unknown> | undefined;
  const thread = event.threadId ?? (typeof data?.threadId === "string" ? data.threadId : undefined);
  if (machine === undefined || thread === undefined) return undefined;
  const lead = leads.find((l) => threadMachineOf(l) === machine && l.threadId === thread);
  if (!lead) return undefined;
  if (event.type === "thread.completed") return { project: lead.projectRef, end: { kind: "completed" } };
  const died = death(event.type, data, machine);
  if (died.kind === "node_lost") {
    return {
      project: lead.projectRef,
      end: {
        kind: "node_lost",
        text: `- Your last turn was cut off: ${died.text}, and it is back. Carry on from where you were; a step you were taking may be half done, so check it before you repeat it.`,
      },
    };
  }
  if (died.kind === "no_sandbox") {
    const runId = typeof data?.runId === "string" ? data.runId : undefined;
    const message = (data?.error as { message?: unknown } | undefined)?.message;
    return { project: lead.projectRef, end: { kind: "not_started", message: typeof message === "string" ? message : "", ...(runId ? { runId } : {}) } };
  }
  if (died.kind === "signed_out") {
    const runId = typeof data?.runId === "string" ? data.runId : undefined;
    const why = (data?.error as { message?: unknown } | undefined)?.message;
    // The node's own words are its first line; what the agent itself said follows, for the run's record, not the chat.
    const said = typeof why === "string" ? (why.trim().split("\n")[0] ?? "") : "";
    return { project: lead.projectRef, end: { kind: "signed_out", ...(runId ? { runId } : {}), ...(said.trim() !== "" ? { why: oneLine(said, 300) } : {}) } };
  }
  if (died.kind === "declined") {
    const runId = typeof data?.runId === "string" ? data.runId : undefined;
    return { project: lead.projectRef, end: { kind: "declined", ...(runId ? { runId } : {}) } };
  }
  if (died.kind === "stalled" || died.kind === "exited" || died.kind === "unreachable") {
    return {
      project: lead.projectRef,
      end: {
        kind: "own",
        text: `- Your last turn was cut off: ${died.text}. Carry on from where you were; a step you were taking may be half done, so check it before you repeat it, and don't retry a step that hung the same way.`,
      },
    };
  }
  return undefined;
}
