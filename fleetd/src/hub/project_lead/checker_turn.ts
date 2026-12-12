// A project's approval checker's turn (W239, D263; crates/fleetd/src/hub/project_lead/checker.rs, whose settings and log are
// checker.ts): before one of its risky actions becomes an approval card, a fresh model judges it. `go` runs it, with
// one quiet line in the chat and an entry in the project's auto-approved log; `ask` brings the card, with the checker's
// reason; `block` refuses it, tells the person why, and lets them approve it anyway.
//
// The checker is a tool-less turn on the account its project's lead runs on, in that project, on the hub's model and
// effort for it. Its input is built here, not by the project: the action exactly as it runs, where each of its parts came
// from (review.ts), and the requester's messages. The content the project read is only searched for those parts; it
// never reaches the checker. Its answer is one JSON verdict; anything else, a failure or a timeout asks the person.
//
// The turn itself, the project's reads and its running automations are other areas' (src/hub/executor, src/hub/automations):
// `checkerSeams(hub)` holds them, each with a default until its area sets it, which asks the person.
import type { Automation, AutoApproved, ClaudeAccount, AutoApprovedBy, CheckerNote, ChatMessage, ProjectApprovals, PersonId, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import { CAP_CLAUDE_ACCOUNTS, CAP_ISOLATED } from "../../shared/node_link.ts";
import type { McpSessionConfig, RuntimeMode, SessionRole } from "../../shared/sessions.ts";
import type { Hub } from "../api/hub.ts";
import type { Action, Checked } from "../approvals/ports.ts";
import { chat } from "../chat/index.ts";
import { ClaudeAccountStore, isRefusal, launchAccount, type NodeAccounts } from "../claude_accounts/index.ts";
import { leadOrigin } from "../leads/inputs.ts";
import { link } from "../link/server.ts";
import { pickProfile } from "../projects/picks.ts";
import { prompts } from "../prompts/store.ts";
import { autoApprovedEntry, autoApprovedText, type Context, oneLine, publicRead, reviewOf, TURN_NOT_PORTED } from "./checker_rules.ts";
import * as review from "./review.ts";
import { clip, type Read, type Standing } from "./review.ts";

export { addresses, alwaysAsks, autoApprovedEntry, autoApprovedText, type Context, publicRead, reviewOf, TURN_NOT_PORTED, what } from "./checker_rules.ts";

/** The person's messages the checker reads, newest last. */
const MESSAGES = 12;
/** The chat messages looked through for untrusted relays. */
const MESSAGES_LOOKED = 200;
/** Each of the person's messages, cut to this many characters. */
const MESSAGE_MAX = 2_000;
/** The project's recent tool calls whose output counts as content it read. */
export const READS = 60;

/**
 * An action that ran without asking: an entry in the project's log. A checker's go is also one quiet line in the project's
 * chat, which the entry links to; YOLO posts nothing, since the person chose not to be bothered.
 */
export function autoApproved(hub: Hub, r: ProjectRef, action: Action, by: AutoApprovedBy, reason?: string): AutoApproved {
  const text = autoApprovedText(action, by, reason);
  if (text !== undefined) chat(hub).activity(r, { kind: "approval", label: text });
  const at = hub.clock.now();
  const entry = autoApprovedEntry(action, by, reason, at);
  hub.db.conn
    .query("INSERT INTO project_auto_approved (machine_id, project_id, at_ms, data) VALUES (?, ?, ?, ?)")
    .run(r.machineId, r.projectId, at, JSON.stringify(entry));
  return entry;
}

/**
 * Whether a human message is the person's own word (D291): typed in the app or in
 * `fleetd chat`. What came through the share sheet or a shortcut is no go-ahead for a risky action.
 */
const authority = (m: ChatMessage) => m.client !== "share" && m.client !== "shortcuts";

/** Only this request's own words. A quoted question is context, never a second source of consent. */
export function personMessages(hub: Hub, r: ProjectRef, threadId?: string): [string[], string | undefined] {
  const origin = leadOrigin(hub, r, threadId);
  if (origin.kind !== "person") return [[], undefined];
  const said = origin.messages.map((m) => m.text.trim()).filter(Boolean).slice(-MESSAGES).map((text) => clip(text, MESSAGE_MAX));
  const reply = origin.messages.at(-1)?.replyTo;
  const question = reply && chat(hub).byId(reply.messageId);
  if (question?.author === "lead" && question.projectRef.machineId === r.machineId && question.projectRef.projectId === r.projectId &&
      (!question.for || question.for.personId === origin.person.personId)) return [said, clip(question.text.trim(), 1_000)];
  return [said, undefined];
}

/** The recent human messages that are no authority, as content the project read: what they name is untrusted. */
export function relayed(hub: Hub, r: ProjectRef, threadId?: string): Read[] {
  const { messages } = chat(hub).page(r, undefined, undefined, MESSAGES_LOOKED);
  const out = messages
    .filter((m) => m.author === "human" && !authority(m))
    .map((m) => ({
      source: m.client === "share" ? "a message from the share sheet" : "a message from a shortcut",
      text: clip(m.text, MESSAGE_MAX),
    }));
  // Other chat still counts as private content in the URL and provenance checks. Never send it as consent.
  const origin = leadOrigin(hub, r, threadId);
  const current = new Set(origin.kind === "person" ? origin.messages.map((m) => m.messageId) : []);
  const other = messages
    .filter((m) => m.author === "human" && authority(m) && m.text.trim() && !current.has(m.messageId))
    .slice(-MESSAGES)
    .map((m) => ({ source: "other chat", text: clip(m.text.trim(), MESSAGE_MAX) }));
  return [...out.slice(-MESSAGES), ...other];
}

/** The checker's session, as the executor launches it (executor `LaunchInput` and `LaunchOptions`). */
export type CheckerLaunch = {
  input: {
    projectId: string;
    prompt: string;
    systemPrompt: string;
    profile: string;
    runtimeMode: RuntimeMode;
    title: string;
    clientRequestId: string;
  };
  options: {
    role: SessionRole;
    mcp: McpSessionConfig;
    onlyTools: string[];
    claudeAccount?: ClaudeAccount;
    isolated: true;
    model: [string, string];
  };
};

/** A turn on a fresh session (executor/turn.rs `Turn`): its reply, or a thrown Error saying why there is none. */
export type Turn = { run(r: ProjectRef, person: PersonId | undefined, launch: CheckerLaunch): Promise<string> };

/** What the checker reaches in other areas, each with a default until that area sets it. */
export type CheckerSeams = {
  /** The approval check's turn (executor/turn.rs `executors(hub, Owner::ApprovalCheck)`). */
  turn: Turn;
  /** What the project's lead read lately: each recent tool call, with its whole output (executor `reads`). */
  reads(thread: ThreadRef, limit: number): Promise<[string, string][]>;
  /** Only a run open for this input's order. */
  running(r: ProjectRef, workstreamId: string): Automation[];
};

/** The checker's seams: `checkerSeams(hub).turn = …` from the area that runs turns. */
export const checkerSeams = (hub: Hub): CheckerSeams =>
  hub.area<CheckerSeams>("approval_checker", () => ({
    turn: {
      run: async () => {
        throw new Error(TURN_NOT_PORTED);
      },
    },
    reads: async () => [],
    running: () => [],
  }));

/** What the project's lead read lately: its recent tool calls' whole output, each with its call. */
export async function reads(hub: Hub, thread: ThreadRef): Promise<Read[]> {
  try {
    return (await checkerSeams(hub).reads(thread, READS)).map(([call, text]) => ({ source: oneLine(call), text }));
  } catch (error) {
    console.warn(`approval checker: the project's reads not read (${thread.threadId}): ${(error as Error).message}`);
    return [];
  }
}

/** A confirmation is scoped to the automation behind this order, not the bot or another open run. */
export function standing(hub: Hub, r: ProjectRef, threadId?: string): Standing[] {
  try {
    const origin = leadOrigin(hub, r, threadId);
    if (origin.kind !== "order") return [];
    return checkerSeams(hub)
      .running(r, origin.workstreamId)
      .filter((a) => a.confirmed)
      .map((a) => ({ automation: a.name, prompt: a.prompt }));
  } catch (error) {
    console.warn(`approval checker: the project's running automations not read (${r.projectId}): ${(error as Error).message}`);
    return [];
  }
}

/** The approval step on `action`: a plain public read passes on its rule; anything else goes to the checker. */
export async function judge(
  hub: Hub,
  turn: Turn,
  r: ProjectRef,
  owner: PersonId | undefined,
  settings: ProjectApprovals,
  action: Action,
  context: Context,
): Promise<Checked> {
  if (publicRead(action, context)) return { publicRead: true };
  return { note: await check(hub, turn, r, owner, settings, action, context) };
}

/**
 * The checker's verdict on `action`, in the project `r` of `owner`: its turn on `turn` with the review, then fleetd's code
 * rules (`review.decide`). Anything but a readable verdict asks the person, saying why.
 */
export async function check(
  hub: Hub,
  turn: Turn,
  r: ProjectRef,
  owner: PersonId | undefined,
  settings: ProjectApprovals,
  action: Action,
  context: Context,
): Promise<CheckerNote> {
  const rv = reviewOf(action, context);
  // The floors need no model: refused without one.
  const rule = review.rules(rv);
  if (rule?.verdict === "block") return rule;
  let answer: review.Answer;
  const target = checkerTarget(hub, r);
  const launched = launch(hub, r, owner, settings, rv);
  if (typeof launched === "string") answer = { failed: launched };
  else {
    try {
      answer = { reply: await turn.run(target, owner, launched) };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      answer = review.refused(why) ? { refused: true } : { failed: why };
    }
  }
  return review.decide(rv, answer);
}

/** What a machine's node said of Claude accounts in its hello (claude_accounts `node_accounts`). */
function nodeAccounts(hub: Hub, machine: string): NodeAccounts {
  const l = link(hub);
  const cap = CAP_CLAUDE_ACCOUNTS;
  return l.can(machine, cap) ? "runs" : l.lacks(machine, cap) ? "too_old" : "offline";
}

const nonce = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The execution machine and node checkout project id where `r`'s lead currently runs. */
function checkerTarget(hub: Hub, r: ProjectRef): ProjectRef {
  const lead = hub.db.conn
    .query<{ m: string }, [string, string]>("SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  const machineId = lead?.m ?? r.machineId;
  const nodeProjectId =
    hub.db.conn
      .query<{ node_project_id: string }, [string, string, string]>(
        "SELECT node_project_id FROM project_checkouts WHERE bot_machine_id = ? AND bot_project_id = ? AND run_machine_id = ? AND repo_name = '' LIMIT 1",
      )
      .get(r.machineId, r.projectId, machineId)?.node_project_id ?? r.projectId;
  return { machineId, projectId: nodeProjectId };
}

/**
 * The checker's session: no tools at all, on the owner's own Claude, on the checker's model and effort, with the
 * `approvals.checker` prompt as its rules and the review as its one message. A string says why it can't start.
 */
export function launch(hub: Hub, r: ProjectRef, owner: PersonId | undefined, settings: ProjectApprovals, rv: review.Review): CheckerLaunch | string {
  const target = checkerTarget(hub, r);
  // Run apart from the project's folder, whose CLAUDE.md and settings the project writes: only on a node that can.
  if (!link(hub).can(target.machineId, CAP_ISOLATED)) {
    return `${target.machineId} runs a fleetd too old to hold the checker apart from the lead; update it`;
  }
  let claudeAccount: ClaudeAccount | undefined;
  try {
    const setup = new ClaudeAccountStore(hub.db).setup();
    const account = launchAccount(setup, owner !== undefined ? { person: owner } : { hub: true }, target.machineId, () => nodeAccounts(hub, target.machineId));
    if (isRefusal(account)) return `it couldn't start: ${account.message}`;
    claudeAccount = account;
  } catch (error) {
    return `it couldn't start: ${(error as Error).message}`;
  }
  let profile = "high";
  try {
    profile = pickProfile(hub, r, "agents");
  } catch {}
  return {
    input: {
      projectId: target.projectId,
      prompt: review.render(rv),
      systemPrompt: prompts(hub.db).current().render("approvals.checker", {}),
      profile,
      // Its node asks for any tool, and refuses it: it has none.
      runtimeMode: "approval-required",
      title: "fleetd approval check",
      clientRequestId: `fleetd-approval-check:${target.projectId}:${nonce()}`,
    },
    options: {
      role: "plain",
      mcp: { userServers: false, servers: [] },
      onlyTools: [],
      ...(claudeAccount !== undefined ? { claudeAccount } : {}),
      isolated: true,
      model: [settings.model, settings.effort],
    },
  };
}
