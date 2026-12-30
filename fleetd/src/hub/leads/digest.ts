// The lead digest: the code-rendered project state at the top of a lead's
// first message and every wake (the event lines follow it, `events`). It is the lead's real memory, so it stays small
// (DIGEST_MAX_CHARS) and says plainly what was left out. A fixed format, not a prompt.
import type { ChatMessage, Decision, HumanRequest, ProjectRef, Workstream, WorkstreamState } from "../../shared/contracts.ts";
import { questionTail } from "../../../../app/desktop/src/shared/chatQuestions.ts";
import { askedWords } from "../chat/rules.ts";
import { type AgentsLine, agentsFree, agentsLineText } from "./events.ts";
import { oneLine } from "./text.ts";

export { clip, oneLine } from "./text.ts";

/** About 1,500 tokens: ids, keys and paths run near 3 characters a token. */
export const DIGEST_MAX_CHARS = 4500;
/** Free slots this long with no agent starting or ending while approved work is open earn the idle line. */
export const IDLE_SLOTS_MINUTES = 10;
/** Decisions listed by full value; the rest only appear by key under "do not re-ask". */
export const DIGEST_DECISIONS = 10;
/** Stalled orders' lines the head holds. */
const STALLED_SHOWN = 10;
/** The Elsewhere section's "more" words (work/elsewhere.rs `CUT_FIRST`). */
const ELSEWHERE_CUT_FIRST = "expired claims, then landings, are cut first";

/** What backs a workstream's status beyond the lead's word: the human's latest direct steers to its tasks. */
export type WorkstreamFacts = { steers?: string };

export type DigestInput = {
  projectRef: ProjectRef;
  title: string;
  at: string;
  /** Open workstreams, newest first. */
  workstreams: Workstream[];
  /** The project's open secret and approval requests: what waits on the person in chat. */
  openRequests: HumanRequest[];
  /** The lead's own questions in the chat that still wait for an answer, oldest first. */
  questions?: ChatMessage[];
  /** Active decisions along the project's scope chain, any order. */
  decisions: Decision[];
  agents?: AgentsLine;
  /** The idle line under it, once per idle stretch. */
  idle?: string;
  /** The usage layer's pause on the project's machine ("usage: paused until …"). */
  usage?: string;
  /** Open orders nothing has run, queued or waited on for a while (stalled.ts), a line each. */
  stalled?: string[];
  /** Lines from the tasks area; undefined leaves the section out. */
  tasks?: string[];
  train?: string[];
  elsewhere?: string[];
  checklist?: string[];
  facts: Map<string, WorkstreamFacts>;
  /** The bot checks changes on screens before merge: its lead writes user steps into briefs (leads/steps.ts). */
  proofByUse?: boolean;
  /** Someone on the workspace has the inbox on (hub/inbox). */
  inbox?: boolean;
  /** Personal computers enabled in this workspace (when at least one is enabled). */
  personalComputer?: string;
};

/** The head's line while the bot checks changes on screens; without it a lead writes no steps. The sample bots are the ones
 * scripts/screen-check.sh opens (tests/lab/phoneLab.ts): a step naming the person's own fails on them. */
export const PROOF_LINE =
  "Checks on screens: on. Give each order that changes what users see 3-6 user `steps` in `brief`, in the person's words; hide 2 at most. " +
  "They're tried on a throwaway copy of the app with sample bots (inventory, storefront, payments, docs), canned replies and no sign-ins: " +
  "name no bot, sign-in or data of the person's own.";

/** The head's line while someone has the inbox on: without it a lead isn't told how to mark a question. */
export const INBOX_LINE =
  "Inbox: on. The person answers your questions from a list, away from the chat, so each says in its own bubble what it is about. " +
  "Open one about a single order `[reply:ask W12]`, or `[reply:ask W12 failed]` when something went wrong there (in an `ask` block: `order`, `failed`); " +
  "about none or several, leave the order out. One settled by other words stays in their list until you open a bubble with `[closes m12]`.";

/** The lead's open questions, every one: past ten, or when the digest is full, in fewer words each instead of fewer lines. */
const QUESTIONS_IN_FULL = 10;
const questionLines = (open: { messageId: string; words: string }[], short: boolean): string[] =>
  open.map(({ messageId, words }) => `- ${messageId} ${short ? oneLine(questionTail(words) ?? words, 60) : oneLine(words, 120)}`);

/** The pause, when it ends, and who can lift it. */
export function usageLine(_machine: string, paused: string): string {
  const why = paused.startsWith("usage: ") ? paused.slice(7) : paused;
  return `Usage pause: ${why}. Parked agents go on by themselves when it ends. The human can press Resume at the end of the "Blocked: …" line above the message box in the paused bot's chat; once you know the login has capacity again, \`usage_resume\` lifts it (once per 10 min).`;
}

/**
 * One plain line when the project's free slots have sat idle a while and approved work could take more agents;
 * undefined otherwise. `held`: orders with an agent already waiting to start. The disk guard holds one before it claims a
 * slot, so `agents.queued` misses it; its order's work is in, and spawning it again would duplicate it.
 */
export function idleLine(
  agents: AgentsLine,
  workstreams: Workstream[],
  openRequests: HumanRequest[],
  paused: boolean,
  held: ReadonlySet<string> = new Set(),
): string | undefined {
  const [free, minutes] = [agentsFree(agents), agents.idleMinutes];
  const waiting = (w: Workstream) => openRequests.some((r) => r.workstreamId === w.workstreamId);
  const idle = workstreams.filter((w) => w.brief !== undefined && !waiting(w) && !held.has(w.workstreamId));
  const approved = idle.length;
  if (paused || agents.queued > 0 || free === 0 || minutes < IDLE_SLOTS_MINUTES || approved === 0) return undefined;
  const slots = free === 1 ? "slot has" : "slots have";
  const orders = approved === 1 ? "1 approved order is" : `${approved} approved orders are`;
  return `Idle: ${free} ${slots} sat free for ${minutes} min while ${orders} open. Split the work into parts that touch different files and spawn them now; sequence only parts that share code.`;
}

function scopeLabel(d: Decision): string {
  if (d.scope.kind === "workstream") return d.scope.workstreamId;
  return d.scope.kind === "project" ? "project" : "global";
}

/** Open workstreams' own decisions first, then the project's, then global ones; newest first within each. */
export function rankDecisions(decisions: Decision[], open: Set<string>): Decision[] {
  const rank = (d: Decision) => (d.scope.kind === "workstream" ? (open.has(d.scope.workstreamId) ? 0 : 3) : d.scope.kind === "project" ? 1 : 2);
  return [...decisions].sort((a, b) => rank(a) - rank(b) || (b.at < a.at ? -1 : b.at > a.at ? 1 : 0));
}

/** The done-when lines as `done:<n> <line>`. */
export const doneWhenText = (lines: string[], max: number) => lines.map((line, i) => `done:${i} ${oneLine(line, max)}`).join("; ");

export const stateText = (state: WorkstreamState) => state;

export function draftLines(order: Workstream, state = order.state): string {
  return `- ${order.workstreamId} ${stateText(state)}: ${oneLine(order.title, 120)}\n  no brief yet: register it with \`brief\` {workstreamId: "${order.workstreamId}"}`;
}

function workstreamLines(w: Workstream, facts: WorkstreamFacts | undefined): string {
  if (!w.brief) return draftLines(w);
  const head = `- ${w.workstreamId} ${stateText(w.state)}: ${oneLine(w.title, 120)}`;
  const steers = facts?.steers === undefined ? "" : `\n  steers: ${facts.steers}`;
  const incident = w.brief.incident;
  const owner = incident === undefined ? "" : `\n  urgent incident, yours until its retry succeeds: reported "${oneLine(incident.report, 200)}"; retry: ${oneLine(incident.retry, 200)}`;
  return `${head}${owner}\n  done when: ${doneWhenText(w.brief.doneWhen, 120)}${steers}`;
}

function requestLine(r: HumanRequest): string {
  const what = r.secret
    ? `secret ${r.secret.key} to enter`
    : r.taskGated
      ? `approve your command on ${r.taskGated.machineId}: ${oneLine(r.taskGated.reason, 120)}`
    : r.gated
      ? `approve your command: ${oneLine(r.gated.reason, 120)}`
      : r.permission
        ? `approve a tool prompt: ${r.permission.toolName} ${oneLine(r.permission.summary, 120)}`
        : oneLine(r.text, 120);
  const again = r.evidence === undefined ? "" : ` (open again: ${oneLine(r.evidence, 160)})`;
  return `- ${r.requestId} ${what}${again}`;
}

const decisionLine = (d: Decision) => `- ${d.decisionId} ${d.key} = ${oneLine(d.value, 200)} (${scopeLabel(d)}, ${d.source})`;

type Section = { title: string; items: string[]; omitted: number; more: string; join: string };

function section(title: string, items: string[], max: number, more: string, join: string): Section {
  return { title, items: items.slice(0, max), omitted: Math.max(items.length - max, 0), more, join };
}

function renderSection(s: Section): string {
  const body = s.items.length === 0 && s.omitted === 0 ? "none" : s.items.join(s.join);
  const more = s.omitted === 0 ? "" : `${s.items.length === 0 ? "" : s.join}(+${s.omitted} more: ${s.more})`;
  return `## ${s.title}\n${body}${more}`;
}

const WORKSTREAMS = 0;
const TASKS = 1;
const TRAIN = 2;
const ELSEWHERE = 3;
const REQUESTS = 4;
const DECISIONS = 5;
const DO_NOT_RE_ASK = 6;
const CHECKLIST = 7;
const QUESTIONS = 8;

const chars = (s: string) => [...s].length;

export function renderLeadDigest(input: DigestInput): string {
  const open = new Set(input.workstreams.map((w) => w.workstreamId));
  const ranked = rankDecisions(input.decisions, open);
  const keys: string[] = [];
  for (const d of ranked) if (!keys.includes(d.key)) keys.push(d.key);
  let head = `# bot ${oneLine(input.title, 80)}, ${input.at}`;
  if (input.agents) head += `\n${agentsLineText(input.agents)}`;
  const stalled = input.stalled ?? [];
  for (const line of stalled.slice(0, STALLED_SHOWN)) head += `\n${line}`;
  if (stalled.length > STALLED_SHOWN) head += `\n(+${stalled.length - STALLED_SHOWN} more orders with nothing running)`;
  if (input.idle !== undefined) head += `\n${input.idle}`;
  if (input.usage !== undefined) head += `\n${usageLine(input.projectRef.machineId, input.usage)}`;
  if (input.proofByUse === true) head += `\n${PROOF_LINE}`;
  if (input.inbox === true) head += `\n${INBOX_LINE}`;
  if (input.personalComputer !== undefined) head += `\n${input.personalComputer}`;
  const questions = (input.questions ?? []).flatMap((m) => {
    const asks = askedWords(m);
    return (input.inbox ? asks : asks.slice(0, 1)).map((words) => ({ messageId: m.messageId, words }));
  });
  const sections: Section[] = [
    section("Work", input.workstreams.map((w) => workstreamLines(w, input.facts.get(w.workstreamId))), 20, "older ones not shown", "\n"),
    section("Agents", input.tasks ?? [], 20, "`agents`", "\n"),
    section("Merge train", input.train ?? [], 12, "older ones not shown", "\n"),
    section("Elsewhere", input.elsewhere ?? [], 8, ELSEWHERE_CUT_FIRST, "\n"),
    section("Waiting on the person (in chat)", input.openRequests.map(requestLine), 20, "older ones not shown", "\n"),
    section("Decisions", ranked.map(decisionLine), DIGEST_DECISIONS, "`decisions_search`", "\n"),
    section("Decided already: never ask again", keys, 200, "check with `decisions_search`", ", "),
    section("Checklist", input.checklist ?? [], 20, "the rest of the list", "\n"),
    section(
      "Your questions still open in chat. One that needs no answer now: say so in a bubble opening with `[closes <its id>]`",
      questionLines(questions, !!input.inbox && questions.length > QUESTIONS_IN_FULL),
      input.inbox ? questions.length : QUESTIONS_IN_FULL,
      "newer ones not shown",
      "\n",
    ),
  ];
  const shown = [WORKSTREAMS];
  if (input.checklist) shown.push(CHECKLIST);
  if (input.tasks) shown.push(TASKS);
  if (input.train) shown.push(TRAIN);
  if (input.elsewhere) shown.push(ELSEWHERE);
  shown.push(REQUESTS, QUESTIONS, DECISIONS, DO_NOT_RE_ASK);
  // An empty section says nothing a wake needs, except that there is no work.
  const render = () =>
    `${head}\n\n${shown
      .filter((i) => i === WORKSTREAMS || (sections[i] as Section).items.length > 0 || (sections[i] as Section).omitted > 0)
      .map((i) => renderSection(sections[i] as Section))
      .join("\n\n")}`;
  // Lowest value first; the first pass keeps a few of each so no section vanishes while another is long.
  const dropOrder: [number, number][] = [
    [DO_NOT_RE_ASK, 30],
    [DECISIONS, 3],
    [ELSEWHERE, 3],
    [REQUESTS, 5],
    [QUESTIONS, 3],
    [TASKS, 5],
    [TRAIN, 4],
    [CHECKLIST, 4],
    [WORKSTREAMS, 5],
  ];
  let text = render();
  const asked = sections[QUESTIONS] as Section;
  if (input.inbox && chars(text) > DIGEST_MAX_CHARS) {
    asked.items = questionLines(questions, true);
    text = render();
  }
  // The questions past the tenth come on top: many open ones never push the work out.
  const max = DIGEST_MAX_CHARS + chars(asked.items.slice(QUESTIONS_IN_FULL).join("\n"));
  for (const pass of [1, 0]) {
    for (const [i, floor] of dropOrder) {
      if (i === QUESTIONS && input.inbox) continue;
      const s = sections[i] as Section;
      const keep = i === CHECKLIST && s.items[1]?.startsWith("- Reconcile ") ? 2 : 0;
      while (chars(text) > max && s.items.length > Math.max(keep, floor * pass)) {
        s.items.pop();
        s.omitted += 1;
        text = render();
      }
    }
  }
  return text;
}
