// When fleetd's sessions compact their context, and what a compaction keeps. Box side (docs/CONTRIBUTING.md "The
// package"): the node's launch (../../sessions/index.ts) and a hosted service's box launch both take these.
//
// - A size: claude compacts by itself once a model call's context passes the role's `compactAt` (its auto-compact
//   window, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`), mid-turn too.
// - A cold cache: a message that wakes a session whose prompt cache lapsed since its last model call is sent after a
//   `/compact` (../host/mapper.ts), since the whole context would be written again at full price anyway.
// - A quiet moment: a lead whose turn ends with nothing waiting compacts then, from `QUIET_COMPACT_MIN_TOKENS`. The
//   size above is reached in the middle of a turn, and for the minutes that summary takes no message gets through.
// - What it keeps: the role's instructions go to claude's summary (a PreCompact hook's output), and an agent's brief,
//   its first message, comes back whole right after the summary (a SessionStart hook on `compact`). A session's system
//   prompt (its standing rules and memory) is never summarized.
import type { SessionRole } from "../../sessions/types.ts";

/** Context tokens at which a role's session compacts; none for a person's own thread, which keeps claude's default.
 * agy's sessions compact at the same size (../antigravity_spec.ts `compactEnv`). */
export const COMPACT_AT_WHY: readonly (readonly [readonly [SessionRole, number], string])[] = [
  [
    ["worker", 200_000],
    "Agents' model calls averaged 240k tokens, and 75% of what they re-read was in calls past 200k. A summary there keeps each wake's re-read small.",
  ],
  [
    ["lead", 300_000],
    "Leads ran at 430–700k tokens a call. Their rules and memory are in the system prompt, which compaction keeps whole.",
  ],
  [["assistant", 300_000], "As a lead with repos."],
];

/** claude compacts a call this far under its auto-compact window: its 20k of output room and its 13k buffer
 * (claude 2.1.332's `kfo` and `$Ue`). */
const WINDOW_ABOVE = 33_000;

/** claude's auto-compact window; set, it wins over settings. */
export const AUTO_COMPACT_WINDOW = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
/** Variables that set when claude compacts: either set in the node's environment or `claude.env` keeps the person's. */
export const COMPACT_VARS = [AUTO_COMPACT_WINDOW, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "DISABLE_AUTO_COMPACT", "DISABLE_COMPACT"];

export const compactAt = (role: SessionRole): number | undefined => COMPACT_AT_WHY.find(([[r]]) => r === role)?.[0][1];

/** The role's auto-compact window, as `CLAUDE_CODE_AUTO_COMPACT_WINDOW`; none when `env` already says when to compact. */
export function compactEnv(role: SessionRole, env: Record<string, string | undefined>): Record<string, string> {
  const at = compactAt(role);
  if (at === undefined || COMPACT_VARS.some((v) => env[v] !== undefined && env[v] !== "")) return {};
  return { [AUTO_COMPACT_WINDOW]: String(at + WINDOW_ABOVE) };
}

/** A wake compacts first when its cache lapsed and its context had at least this many tokens: below it, a summary
 * and the cache it starts cost about what rewriting the context does. */
export const COLD_COMPACT_MIN_TOKENS = 100_000;

/** Set for a role that compacts (agents and leads, never a person's own thread): the session's host then compacts a
 * cold wake first, from this many tokens (../host/cold.ts). */
export const COLD_COMPACT_ENV = "FLEETD_COLD_COMPACT_MIN_TOKENS";
/** Set for a role people write to: its host compacts after a turn, while nobody waits, from this many tokens. A message
 * from a person stops it (../host/lead_inputs.ts). */
export const QUIET_COMPACT_ENV = "FLEETD_QUIET_COMPACT_MIN_TOKENS";
/** Under a lead's `compactAt` by what a few busy turns add; much lower would summarize more often in a day. */
export const QUIET_COMPACT_MIN_TOKENS = 240_000;
/** `env`: a person who set when claude compacts keeps their own. */
export function coldCompactEnv(role: SessionRole, env: Record<string, string | undefined>): Record<string, string> {
  if (compactAt(role) === undefined) return {};
  const quiet = role !== "worker" && !COMPACT_VARS.some((v) => env[v] !== undefined && env[v] !== "");
  return { [COLD_COMPACT_ENV]: String(COLD_COMPACT_MIN_TOKENS), ...(quiet ? { [QUIET_COMPACT_ENV]: String(QUIET_COMPACT_MIN_TOKENS) } : {}) };
}

/** claude cuts a hook's output past 10,000 characters; what fleetd's hooks print stays under it. */
export const HOOK_OUTPUT_MAX = 9_500;

const AGENT_KEEP = `fleetd: how to compact this agent's conversation. The summary is all you keep of it, so it must let you carry on exactly where you are, without re-reading files or redoing work.

Keep word for word, quoted:
- Your brief: the task, its goal, done-when, constraints and rules (fleetd adds the whole first message back after the summary too).
- Every message since the brief from your lead, the person, other agents and fleetd: steers, answers to your questions, "Fix your PR", review findings, CI and merge notices. Keep their ids (S…, M…, X…) and order.
- Decisions: what your lead or the person decided, what you decided and why, and anything you were told not to do.

Keep exactly:
- Branches and their bases; every commit you pushed (sha and subject); every PR (number, URL, base, state: open, in review, blocked, on the train, merged or closed) and what its CI last said.
- Review findings still open, each with its path:line and what it asks; the ones you fixed and in which commit.
- What you wait on: wait_ci URLs, Monitors and background task ids, questions to your lead, messages you expect.
- Files you changed and why; the commands that test them and how they last ended; numbers you measured and how.
- Dead ends: what you tried that failed, and why.

Leave out: file contents, long command output and logs you already acted on, and tool results you can get again (name the path or command instead).

End with "Next step:" and the one concrete thing to do next.`;

/** The most a lead's summary may be, in characters: claude writes for as long as the text is, and a person may be waiting. */
export const LEAD_SUMMARY_MAX = 10_000;

// claude's own request (read in 2.1.358) asks for nine sections, with code, every message of the person and every check
// run: this says it replaces them. What fleetd keeps itself (agents, chat, decisions) is named by id and read again; a
// brief is only in the transcript, whose path claude gives after the summary.
const LEAD_KEEP = `fleetd: how to compact this lead's conversation. A person may be waiting for it, so keep it short: at most ${LEAD_SUMMARY_MAX.toLocaleString("en-US")} characters in all. This replaces the sections asked for elsewhere: only the <summary> block, with no analysis, no code, no list of all user messages and no list of checks run. Your standing rules and memory are in your system prompt and stay whole.

Write these sections under these headings, each point in a line or two:
- Open questions: yours to the person and theirs to you, and agents' questions to you (ask_lead), not yet answered. Quote what was asked, with who and its id.
- Promises: what you told the person you'd do, report or ask, and when or after what.
- Corrections and rules: what the person gave in this conversation that still holds and isn't in your memory: in their words, however old, each once. Everything they cancelled, stopped or put on hold belongs here too, each by name and id, also when a rule covers it.
- Open orders: id, title, the next step, and what it waits for (agent, PR, person, time) with its id. Add only what fleetd doesn't know: a limit in its brief that the next step must respect, why you chose something, or what you told an agent that changes its task.
- Follow-ups: what you set up yourself, with ids.
- Next: what you were doing, and the person's last message quoted if you haven't finished with it.

An earlier summary above is material, not text to copy: carry over what is still open or still holds, and drop the rest.

Leave out what you can look up again, and name its id instead: agents, their prompts and PRs (agents), old messages (chat_search, chat_read), decisions (decisions_search), reports (artifact_read), automations (automation_list). The state at each wake lists open orders and their done-when, shortened. No tool reads a whole brief back: it is in your own call in the transcript, so end the summary with "Before editing an order's brief, find its last text in the transcript: an edit replaces all of it." Leave out closed orders, answered questions and handled wakes. If it gets too long, shorten "Open orders" first, never the three before it.`;

/** What claude's summary must keep, by role; none for a person's own thread. */
export function compactInstructions(role: SessionRole): string | undefined {
  return role === "worker" ? AGENT_KEEP : role === "lead" || role === "assistant" ? LEAD_KEEP : undefined;
}

const BRIEF_HEAD = "fleetd: your first message, whole, as you started with it. The summary above may have shortened it: follow this one.\n\n";
const BRIEF_CUT = "\n\n[fleetd: the rest is cut here; brief_read gives your workstream's brief whole.]";

/** What comes back right after a summary: the agent's first message, cut to fit a hook's output. */
export function briefAfterCompact(first: string): string {
  const room = HOOK_OUTPUT_MAX - BRIEF_HEAD.length;
  const text = first.trim();
  if (text.length <= room) return BRIEF_HEAD + text;
  return BRIEF_HEAD + text.slice(0, room - BRIEF_CUT.length).trimEnd() + BRIEF_CUT;
}

/** The SessionStart hook's answer: the brief as context claude adds to the conversation. */
export const briefContext = (first: string) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: briefAfterCompact(first) } });

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
/** A hook command that prints `text`: plain `printf`, so a box with only a shell runs it, with no file to carry. */
const printing = (text: string) => `printf '%s\\n' ${quote(text)}`;

/**
 * The settings `hooks` that make a compaction keep the role's state: its instructions before the summary is written,
 * and for an agent its first message (`brief`) back after it. Empty for a person's own thread.
 */
export function compactHooks(role: SessionRole, brief?: string): Record<string, unknown[]> {
  const keep = compactInstructions(role);
  if (keep === undefined) return {};
  const hooks: Record<string, unknown[]> = { PreCompact: [{ hooks: [{ type: "command", command: printing(keep), timeout: 10 }] }] };
  if (role === "worker" && brief !== undefined && brief.trim() !== "")
    hooks.SessionStart = [{ matcher: "compact", hooks: [{ type: "command", command: printing(briefContext(brief)), timeout: 10 }] }];
  return hooks;
}
