// A session's permission prompt as an approval (W97). A lead running
// in `manual` mode (D310) asks before any tool off its allow-list. The ask reaches the hub as `thread.waiting`
// carrying `data.permission`, and the tool's input is read off the thread. The hub's rules decide first
// (`hooks.promptVerdict`: the integrations policy, a project's confirm step and bridge, automation confirm), then the
// site gate for a fetch or browser visit, then the project's approval mode: a card the person answers, the checker's
// verdict, or (YOLO) at once. Approved, the tool runs with exactly the input the approval showed; denied, the session
// hears who said no. A prompt that goes away (answered elsewhere, or its run ended) closes its request.
//
// The project-lead and integrations decisions are hooks (ports.ts, D348) that their areas fill; until it does, every
// prompt files a card for the person.
import { CARD_REPLY } from "../../shared/chat_markers.ts";
import type { CheckerNote, HubEvent, HumanRequest, ProjectRef, ToolPermission, ToolPreview } from "../../shared/contracts.ts";
import { inMachineWords, machineWords } from "../../shared/sandbox.ts";
import { MAIL_NEVER_SENDS } from "../automations/mail.ts";
import { isoMs } from "../store/time.ts";
import { custom, customGateway, provided, verdict as policyVerdict } from "../integrations/policy.ts";
import { forBot } from "../mcp_servers/model.ts";
import { AUTOMATION_CONFIRM_TOOL, PROJECT_PROPOSE_TOOL, projectOf } from "./names.ts";
import { personOnly } from "./person_only.ts";
import type { Action, Checked, PendingPermission, PermissionDecision, PromptApprovals as Approvals, PromptVerdict } from "./ports.ts";
import { clip } from "./text.ts";

/** A prompt whose input the node didn't send (over 64 KiB): an approval couldn't show what approving it runs. */
const UNSHOWN = "Blocked by fleetd: what this call would do is too large to show on an approval card.";
/** A project's final Confirm on a site (project_lead/confirm.rs `TOOL`): its screenshot shows on the card. */
export const CONFIRM_TOOL = "mcp__fleetd__confirm_step";

/** Events that change whether a thread's prompt is still open. */
export const THREAD_EVENTS = [
  "thread.waiting",
  "thread.started",
  "thread.completed",
  "thread.failed",
  "thread.interrupted",
  "thread.usage_limited",
];

const blocked = (p: ToolPermission) => p.checker?.verdict === "block";
const deny = (why: string): PermissionDecision => ({ behavior: "deny", message: clip(why, 2000) });
const ALLOW: PermissionDecision = { behavior: "allow" };
const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

const PROPOSAL_PREFIX = "hub:project_propose:";
export const isDirectProposal = (permission: ToolPermission) =>
  permission.toolName === PROJECT_PROPOSE_TOOL && permission.requestId.startsWith(PROPOSAL_PREFIX);

export function directProposal(projectRef: ProjectRef, threadId: string, preview: ToolPreview) {
  return {
    projectRef,
    kind: "approval" as const,
    text: preview.title,
    permission: { threadId, requestId: PROPOSAL_PREFIX + crypto.randomUUID(), toolName: PROJECT_PROPOSE_TOOL, summary: preview.title, preview },
  };
}

export const proposalPending = (requestId: string) => ({
  pending: true,
  requestId,
  next: `The person has the proposal card. Nothing was created. You will be woken with their answer. ${CARD_REPLY}`,
});

function pendingOf(data: unknown): PendingPermission | undefined {
  const p = (data as { permission?: unknown } | undefined)?.permission as Partial<PendingPermission> | undefined;
  if (!p || typeof p.requestId !== "string" || !p.requestId || typeof p.toolName !== "string" || !p.toolName) return undefined;
  return { requestId: p.requestId, toolName: p.toolName, summary: typeof p.summary === "string" ? p.summary : "", input: p.input };
}

/** Follows thread events from the head: answers or files new prompts, and closes requests whose prompt is gone. */
export async function followThreads(a: Approvals): Promise<void> {
  let cursor = a.deps.events.head();
  while (!a.deps.signal?.aborted) {
    const page = await a.deps.events.wait({ cursor, types: THREAD_EVENTS, timeoutSec: 3600 }, a.deps.signal);
    cursor = page.cursor;
    for (const event of page.events) {
      // One event's failure (a hook, a store read) is logged, never the follower's end: on_thread_event can't fail.
      try {
        await onThreadEvent(a, event);
      } catch (e) {
        console.error(`approvals: a thread event wasn't handled (${event.seq}):`, e);
      }
    }
  }
}

/** A prompt as the hub took it up at `askedAt`: whatever changes before its answer, it was asked for as things stood then. */
type AskedPrompt = PendingPermission & { askedAt: string };

export async function onThreadEvent(a: Approvals, event: HubEvent): Promise<void> {
  const askedAt = a.now();
  const { machineId, threadId, projectId } = event;
  if (machineId === undefined || threadId === undefined || projectId === undefined) return;
  const runMachine = machineId;
  const project = a.deps.hub.resolveBot?.(runMachine, projectId, threadId) ?? { machineId: runMachine, projectId };
  const fromEvent = pendingOf(event.data);
  let fetched: PendingPermission | undefined;
  let leadChecked = false;
  if (event.type === "thread.waiting" && !fromEvent) {
    // A truncated thread.waiting event (`{ truncated: true }`) may still reflect a live prompt on the node.
    if (!(await a.deps.hooks.isLead(project, threadId))) return;
    leadChecked = true;
    fetched = await a.deps.nodes.pendingPermission(runMachine, threadId);
    if (!fetched) return;
  }
  const current = fromEvent ?? fetched;
  const why =
    current || event.type === "thread.started" ? "closed: the prompt was answered elsewhere" : "expired: the run ended";
  let filed = false;
  for (const open of openPrompts(a)) {
    const p = open.permission!;
    if (p.threadId !== threadId || (!sameProject(open.projectRef, project) && open.projectRef.machineId !== runMachine)) continue;
    if (current && current.requestId === p.requestId) filed = true;
    else closePrompt(a, open.requestId, why);
  }
  if (!current || filed) return;
  // Only a lead runs with prompts; any other session's are not this relay's to answer.
  if (!leadChecked && !(await a.deps.hooks.isLead(project, threadId))) return;
  // The event carries no input (an event's data is at most 2 KB): the thread does.
  const pending = fetched ?? (await a.deps.nodes.pendingPermission(runMachine, threadId));
  await raise(a, project, runMachine, threadId, { ...(pending && pending.requestId === current.requestId ? pending : current), askedAt });
}

/**
 * Re-drives a lead thread's pending permission prompt when no open approval card exists and no checker is already
 * judging it (e.g. after a transient answer failure, a missed event, or a restart). Returns true when it re-drove one.
 */
export async function reconcilePending(a: Approvals, project: ProjectRef, threadId: string): Promise<boolean> {
  const runMachine = a.deps.hub.threadMachine?.(project, threadId) ?? project.machineId;
  const bot = a.deps.hub.resolveBot?.(runMachine, project.projectId, threadId) ?? project;
  if (!(await a.deps.hooks.isLead(bot, threadId))) return false;
  const pending = await a.deps.nodes.pendingPermission(runMachine, threadId);
  if (!pending) return false;
  const alreadyOpen = openPrompts(a).some(
    (open) =>
      (sameProject(open.projectRef, bot) || open.projectRef.machineId === runMachine) &&
      open.permission?.threadId === threadId &&
      open.permission.requestId === pending.requestId,
  );
  if (alreadyOpen) return false;
  const key = JSON.stringify([runMachine, threadId, pending.requestId]);
  if (a.checking.has(key)) return false;
  await onThreadEvent(a, {
    seq: 0,
    at: a.now(),
    type: "thread.waiting",
    machineId: runMachine,
    projectId: project.projectId,
    threadId,
    summary: "",
    data: { status: "waiting", permission: { requestId: pending.requestId, toolName: pending.toolName, summary: pending.summary } },
  });
  return true;
}

const toObject = (input: unknown): Record<string, unknown> =>
  input !== null && typeof input === "object" && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : {};

/**
 * Answers a new prompt by the hub's policy, or decides it by the project's approval mode: a card the person answers,
 * the checker's verdict, or (YOLO) at once.
 */
async function raise(a: Approvals, project: ProjectRef, machine: string, threadId: string, prompt: AskedPrompt): Promise<void> {
  const { hooks } = a.deps;
  const tool = prompt.toolName;
  const servers = await a.deps.hub.mcpServers(project);
  const input = prompt.input ?? null;
  const unshown = prompt.input === undefined;
  // Letting an automation run on its own: its card shows the automation as the hub has it, never the project's words.
  const confirming = tool === AUTOMATION_CONFIRM_TOOL;
  const automationId = toObject(input).automationId;
  const automation =
    confirming && typeof automationId === "string" ? await hooks.ownAutomation(project, automationId) : undefined;
  // A new project a lead proposes: its card says exactly what would be made, and only a person's answer settles it.
  const proposing = tool === PROJECT_PROPOSE_TOOL;
  const before = proposing ? answeredBefore(a, project, threadId, prompt.requestId) : undefined;
  if (before) {
    await answerByRule(a, project, machine, threadId, prompt, before);
    return;
  }
  // The integrations policy first, for an MCP server's tool; then the project's own rules (its confirm step, its bridge,
  // automation confirm), which the project-lead area sets.
  // A custom connection's send, share, delete or spend asks only on a bot whose setting asks (D2044). The setting is
  // read here just for such a call, and once: every other call of the connection is answered without it, as before.
  const asking = proposing ? undefined : policyVerdict(tool, input, servers, true);
  // A gateway's call is the tool its input names: one whose input the node didn't send could be a send, so on a bot
  // that asks it is refused as any call too large to show is, never run by the gateway's own name.
  const hidden = !proposing && unshown && customGateway(tool, servers);
  const hangs = hidden || (asking !== undefined && !("allow" in asking) && custom(tool, servers));
  const early = hangs ? await hooks.approvalSettings(project) : undefined;
  const policy = hangs && early?.mode === "yolo" ? policyVerdict(tool, input, servers) : hidden ? { block: UNSHOWN } : asking;
  const verdict: PromptVerdict | undefined = proposing
    ? unshown
      ? undefined
      : await hooks.projectProposal(project, input)
    : policy
      ? "allow" in policy
        ? { allow: true }
        : "block" in policy
          ? { deny: policy.block }
          : { ask: policy.ask }
      : hooks.promptVerdict(project, tool, input, servers, automation);
  let decided: PermissionDecision | undefined;
  let preview: ToolPreview | undefined;
  if (verdict && "allow" in verdict) decided = ALLOW;
  else if (unshown) decided = deny(UNSHOWN);
  else if (verdict && "deny" in verdict) decided = deny(verdict.deny);
  else if (verdict && "ask" in verdict) {
    preview = verdict.ask;
    // fleetd's own tools, on the connection as this bot has it: only their card says in words what they send, and only
    // for them are names looked up. The name alone says nothing: a bot's own connection may have the same one.
    const own = policy === undefined ? undefined : provided(tool, servers);
    if (own?.provider !== undefined && own.enabled && own.roles.lead && forBot(own, project)) preview = { ...preview, provider: own.provider };
  }
  // A project's fetch or browser visit: a site the person allowed before goes through; any other asks, and its
  // approval allows the site.
  let site: string | undefined;
  const visit = hooks.siteVisit(tool, input);
  if (visit !== undefined) {
    // The floors first, on any site, allowed or not, in every mode.
    if (!decided) {
      const why = hooks.floor({ ...toObject(input), tool });
      if (why !== undefined) decided = deny(why);
    }
    const host = visit ?? undefined;
    // A link that carries data goes through the project's mode even on an allowed site.
    const data = hooks.visitCarriesData(input);
    const allowed = await hooks.siteAllowed(project, host);
    if (!decided) {
      if (allowed === true && !data) decided = ALLOW;
      else if (allowed !== undefined) site = host;
    }
  }
  // Work a new mail started sends, shares, deletes and spends nothing, in every mode and whoever approved it before.
  // Its last step on a site is refused here too: the person's yes would come to nothing (lead_calls/policy.ts).
  const reaches = hidden || tool === CONFIRM_TOOL || (asking !== undefined && !("allow" in asking)) || (visit !== undefined && hooks.visitCarriesData(input));
  if (reaches && !(decided && "deny" in decided) && hooks.mailStarted(project, threadId)) decided = deny(MAIL_NEVER_SENDS);
  if (a.deps.hub.promptCurrent?.(project, threadId) === false) return;
  if (decided) {
    await answerByRule(a, project, machine, threadId, prompt, decided);
    return;
  }
  const action: Action = {
    tool,
    summary: prompt.summary,
    input,
    ...(preview ? { preview } : {}),
    ...(site !== undefined ? { site } : {}),
  };
  // What the person approved anyway after the checker blocked it runs once, when the project asks again.
  const anyway = unshown ? undefined : approvedAnyway(a, project, threadId, action);
  if (anyway !== undefined) {
    await answerByRule(a, project, machine, threadId, { ...prompt, askedAt: anyway.createdAt }, ALLOW);
    return;
  }
  const risky = action.preview !== undefined || action.site !== undefined;
  // A purchase, a spend, a payment command and a new project are the person's alone: no checker and no YOLO answers them.
  const alone = hooks.alwaysAsks(action) || confirming || proposing || personOnly(prospect(a, project, threadId, prompt, action));
  // Every mode keeps the floors; YOLO and what never asks skip everything else.
  const floored = () => {
    const command = toObject(input).command;
    return hooks.floor({ ...toObject(input), tool }) ?? (tool === "Bash" && typeof command === "string" ? hooks.shellRefused(command) : undefined);
  };
  // Shell commands never ask, in any mode (D311): only one that is a first visit (a site, or a visit the gate can't
  // read) or a payment goes on to the mode.
  if (tool === "Bash" && !alone && !risky && visit !== null) {
    const refused = floored();
    await answerByRule(a, project, machine, threadId, prompt, refused !== undefined ? deny(refused) : ALLOW);
    return;
  }
  const settings = unshown ? undefined : (early ?? (await hooks.approvalSettings(project)));
  if (a.deps.hub.promptCurrent?.(project, threadId) === false) return;
  if (!alone && settings?.mode === "yolo") {
    // YOLO skips the checker and every ask, never the floors.
    const refused = floored();
    if (refused !== undefined) {
      await answerByRule(a, project, machine, threadId, prompt, deny(refused));
      return;
    }
    await go(a, project, machine, threadId, prompt, action, "yolo");
    return;
  }
  if (!alone && settings?.mode === "checker" && risky) {
    aside(a, machine, threadId, prompt, "the checker", async () => {
      const verdict = await hooks.checkAction(project, threadId, action, settings);
      await checked(a, project, machine, threadId, prompt, action, verdict);
    });
    return;
  }
  if (preview?.provider !== undefined) {
    aside(a, machine, threadId, prompt, "a card's look-up", async () => {
      const shown = await named(a, project, action);
      if (await current(a, project, machine, threadId, prompt)) await file(a, project, threadId, prompt, shown, undefined);
    });
    return;
  }
  await file(a, project, threadId, prompt, action, undefined);
}

/** Work on one prompt that takes its time (a checker's turn, a look-up): the follower goes on with other prompts
 * meanwhile, and the same prompt heard of again starts no second one. */
function aside(a: Approvals, machine: string, threadId: string, prompt: AskedPrompt, what: string, work: () => Promise<void>): void {
  const key = JSON.stringify([machine, threadId, prompt.requestId]);
  if (a.checking.has(key)) return;
  a.checking.add(key);
  void (async () => {
    try {
      await work();
    } catch (e) {
      console.warn(`approvals: ${what} failed:`, e);
    } finally {
      a.checking.delete(key);
      for (const f of a.idle) f();
    }
  })();
}

/** Whether the thread still waits on `prompt`, after work that took its time. */
async function current(a: Approvals, project: ProjectRef, machine: string, threadId: string, prompt: AskedPrompt): Promise<boolean> {
  const still = await a.deps.nodes.pendingPermission(machine, threadId);
  return still?.requestId === prompt.requestId && a.deps.hub.promptCurrent?.(project, threadId) !== false;
}

/** How long a card waits for the names of what its input gives by an id alone. */
export const LOOK_UP_MS = 2_000;

/** The action with what its preview's input names by an id alone, looked up on fleetd's own connection; as it was when
 * that fails or takes long, and for any other connection's call. */
async function named(a: Approvals, project: ProjectRef, action: Action): Promise<Action> {
  const { preview } = action;
  if (preview?.provider === undefined) return action;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), LOOK_UP_MS);
  });
  try {
    const about = await Promise.race([a.deps.hooks.about(project, action.tool, action.input), late]);
    return about === undefined ? action : { ...action, preview: { ...preview, about } };
  } catch (e) {
    console.warn("approvals: what a card names wasn't looked up:", e instanceof Error ? e.message : e);
    return action;
  } finally {
    clearTimeout(timer);
  }
}

/** The request a prompt's card would be, before there is one: what `personOnly` judges. */
function prospect(a: Approvals, project: ProjectRef, threadId: string, prompt: PendingPermission, action: Action): HumanRequest {
  return {
    requestId: "Q0",
    projectRef: project,
    kind: "approval",
    text: clip(`${prompt.toolName}: ${prompt.summary}`, 500),
    state: "open",
    permission: permissionOf(threadId, prompt, action.preview, prompt.input, action.site, undefined, undefined),
    createdAt: a.now(),
  };
}

function permissionOf(
  threadId: string,
  prompt: PendingPermission,
  preview: ToolPreview | undefined,
  input: unknown,
  site: string | undefined,
  checker: CheckerNote | undefined,
  screenshot: string | undefined,
): ToolPermission {
  const p: ToolPermission = { threadId, requestId: prompt.requestId, toolName: prompt.toolName, summary: prompt.summary };
  if (preview) p.preview = preview;
  if (input !== undefined) p.input = input;
  if (site !== undefined) p.site = site;
  if (checker) p.checker = checker;
  if (screenshot !== undefined) p.screenshot = screenshot;
  return p;
}

/** Answers a prompt by a hub rule, without asking anyone. */
async function answerByRule(
  a: Approvals,
  project: ProjectRef,
  machine: string,
  threadId: string,
  prompt: AskedPrompt,
  decision: PermissionDecision,
): Promise<boolean> {
  try {
    if (decision.behavior === "allow") a.deps.hooks.allowed(project, threadId, prompt.toolName, prompt.input, prompt.askedAt);
    await a.deps.nodes.answerPermission(machine, threadId, prompt.requestId, decision, "hub_rule");
    return true;
  } catch (e) {
    console.warn("approvals: the policy's answer to a prompt was not delivered:", e instanceof Error ? e.message : e);
    return false;
  }
}

/** Runs an action nobody was asked about: answered on its node, then an entry in its auto-approved log. */
async function go(
  a: Approvals,
  project: ProjectRef,
  machine: string,
  threadId: string,
  prompt: AskedPrompt,
  action: Action,
  by: "checker" | "yolo",
  reason?: string,
): Promise<void> {
  if (!(await answerByRule(a, project, machine, threadId, prompt, ALLOW))) return;
  if (action.site !== undefined && a.deps.hub.promptCurrent?.(project, threadId) !== false) await a.deps.hooks.allowSite(project, action.site, by);
  await a.deps.hooks.autoApproved(project, action, by, reason);
}

/**
 * The approval step's answer on a prompt, once it came: a plain public read runs on its rule; the checker's go runs
 * it; ask files the card with its reason; block refuses it on its node and files a card the person may approve
 * anyway. A prompt gone meanwhile is left alone.
 */
async function checked(
  a: Approvals,
  project: ProjectRef,
  machine: string,
  threadId: string,
  prompt: AskedPrompt,
  action: Action,
  verdict: Checked,
): Promise<void> {
  // Before the prompt is read again: it may be gone by the time a name came.
  if ("note" in verdict && verdict.note.verdict !== "go") action = await named(a, project, action);
  if (!(await current(a, project, machine, threadId, prompt))) return;
  if ("publicRead" in verdict) {
    await answerByRule(a, project, machine, threadId, prompt, ALLOW);
    return;
  }
  if ("later" in verdict) {
    await answerByRule(a, project, machine, threadId, prompt, deny(verdict.later));
    return;
  }
  const note = verdict.note;
  if (note.verdict === "go") {
    await go(a, project, machine, threadId, prompt, action, "checker", note.reason);
  } else if (note.verdict === "ask") {
    await file(a, project, threadId, prompt, action, note);
  } else {
    const why =
      `Blocked by fleetd's approval checker: ${note.reason.replace(/\.+$/, "")}. The person was told, and can approve it ` +
      "anyway; don't try it another way. If they approve it, call it again with exactly the same input.";
    if (await answerByRule(a, project, machine, threadId, prompt, deny(why))) await file(a, project, threadId, prompt, action, note);
  }
}

/** The request by which the person approved exactly this call anyway after the checker blocked it, if it hasn't run since. */
function approvedAnyway(a: Approvals, project: ProjectRef, threadId: string, action: Action): HumanRequest | undefined {
  const same = JSON.stringify(action.input);
  const r = a
    .listQuiet({ states: ["approved"], kind: "approval" })
    .find(
      (r) =>
        sameProject(projectOf(r), project) &&
        r.permission?.threadId === threadId &&
        blocked(r.permission) &&
        r.permission.toolName === action.tool &&
        r.permission.input !== undefined &&
        jsonEqual(r.permission.input, action.input, same),
    );
  if (!r) return undefined;
  const at = a.now();
  return a.quietly(() =>
    a.changeFrom(r.requestId, "approved", (r) => {
      r.state = "ran";
      r.evidence = "ran: the lead asked again with exactly the input approved";
      r.finishedAt = at;
    }),
  );
}

/** serde_json's Value equality: objects by their keys, not their order. */
function jsonEqual(x: unknown, y: unknown, yText?: string): boolean {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]))
        : v;
  if (yText !== undefined && JSON.stringify(x) === yText) return true;
  return JSON.stringify(sorted(x)) === JSON.stringify(sorted(y));
}

/** Opens the approval a person answers: the tool, exactly what it runs with, and the checker's word when it had one. */
async function file(
  a: Approvals,
  project: ProjectRef,
  threadId: string,
  prompt: AskedPrompt,
  action: Action,
  checker: CheckerNote | undefined,
): Promise<void> {
    // A confirm step's screenshot shows on its card once it is the project's own image (`chat_file`).
    const shot = toObject(action.input).screenshot;
    const screenshot =
      prompt.toolName === CONFIRM_TOOL && typeof shot === "string" && /^F[1-9][0-9]*$/.test(shot) && (await a.deps.hooks.ownImage(project, shot))
        ? shot
        : undefined;
    if (a.deps.hub.promptCurrent?.(project, threadId) === false) return;
    const now = a.deps.clock.now();
    try {
      a.create({
        projectRef: project,
        kind: "approval",
        text: clip(`${prompt.toolName}: ${prompt.summary}`, 500),
        // What approving runs: the prompt's input.
        permission: permissionOf(
          threadId,
          prompt,
          action.preview,
          prompt.input !== undefined ? action.input : undefined,
          action.site,
          checker,
          screenshot,
        ),
        at: prompt.askedAt,
        atMs: now,
      });
    } catch (e) {
    console.error("approvals: a tool prompt's request was not opened:", e instanceof Error ? e.message : e);
  }
}

/** Open tool-prompt requests; a blocked prompt's card was refused on its node already. */
function openPrompts(a: Approvals): HumanRequest[] {
  return a.listQuiet({ states: ["open"], kind: "approval" }).filter((r) => r.permission && !blocked(r.permission) && !isDirectProposal(r.permission));
}

/** Closes a prompt's open request nobody needs to answer any more: denied, with why. */
function closePrompt(a: Approvals, id: string, why: string): void {
  const at = a.now();
  try {
    a.changeFrom(id, "open", (r) => {
      r.state = "denied";
      r.evidence = why;
      r.answeredAt = at;
      r.answeredBy = "hub";
    });
  } catch (e) {
    console.warn(`approvals: a stale prompt request ${id} was not closed:`, e instanceof Error ? e.message : e);
  }
}

/** Waits until no checker and no look-up runs: the tests' way to see a verdict or a card land. */
export async function checksDone(a: Approvals): Promise<void> {
  while (a.checking.size > 0) {
    await new Promise<void>((resolve) => {
      const done = () => {
        a.idle.delete(done);
        resolve();
      };
      a.idle.add(done);
    });
  }
}

/**
 * A prompt a person approved whose own step the hub couldn't do (a proposed project that wasn't made): the request
 * fails with why, and its session hears the same in place of the go-ahead.
 */
export async function refusePrompt(a: Approvals, r: HumanRequest, why: string): Promise<void> {
  const p = r.permission;
  if (!p) return;
  const at = a.now();
  const failed = a.quietly(() =>
    a.changeFrom(r.requestId, "approved", (r) => {
      r.state = "failed";
      r.evidence = clip(why, 2000);
      r.finishedAt = at;
    }),
  );
  // Its first line is the person's, for the card; the lead hears it all on one.
  const line = why.replaceAll("\n", " ");
  if (isDirectProposal(p)) {
    if (failed) await a.deps.hub.wakeRequest({ ...failed, evidence: clip(line, 2000) });
    return;
  }
  const by = r.answeredBy ?? "a person";
  const project = projectOf(r);
  const machine = a.deps.hub.threadMachine?.(project, p.threadId) ?? project.machineId;
  await answerByRule(a, project, machine, p.threadId, { requestId: p.requestId, toolName: p.toolName, summary: p.summary, askedAt: r.createdAt }, deny(`${by} approved it (${r.requestId}), but the bot was not created: ${line}`));
}

/**
 * What became of an approved `project_propose`: the bot is there, or `why` it isn't, its first line in the person's
 * words. Only an approved request moves, so a second end changes nothing.
 */
export function settleProposal(a: Pick<Approvals, "quietly" | "changeFrom" | "now">, requestId: string, why?: string): HumanRequest | undefined {
  const at = a.now();
  return a.quietly(() =>
    a.changeFrom(requestId, "approved", (r) => {
      r.state = why === undefined ? "ran" : "failed";
      if (why !== undefined) r.evidence = clip(why, 2000);
      r.finishedAt = at;
    }),
  );
}

/** Where an approved bot really went, as its card's fields, when that isn't the place the card named. */
export function proposalPlaced(a: Pick<Approvals, "quietly" | "changeFrom">, requestId: string, input: string): void {
  a.quietly(() =>
    a.changeFrom(requestId, "approved", (r) => {
      if (r.permission?.preview) r.permission.preview.input = input;
    }),
  );
}

/**
 * The answer a prompt already had, for one raised again because it never reached the session: a proposal's approval
 * makes its bot before the session hears, so asking the person twice would make two.
 */
function answeredBefore(a: Approvals, project: ProjectRef, threadId: string, requestId: string): PermissionDecision | undefined {
  const r = a
    .listQuiet({ states: ["approved", "ran", "failed"], kind: "approval" })
    .find((r) => r.permission?.toolName === PROJECT_PROPOSE_TOOL && r.permission.requestId === requestId && r.permission.threadId === threadId && sameProject(projectOf(r), project));
  if (!r) return undefined;
  return r.state === "failed" ? deny(`${r.answeredBy ?? "a person"} approved it (${r.requestId}), but the bot was not created: ${(r.evidence ?? "").replaceAll("\n", " ")}`) : ALLOW;
}

/**
 * A tool prompt's request was answered: approved runs the tool with the input claude asked with, never the copy shown,
 * which the node or the cloud masked (`***NAME***`, `[secret hidden]` in place of a secret); denied (by a person, or
 * withdrawn by the lead) refuses it, saying who. An approval the node didn't take goes back to the person.
 */
export async function answerPrompt(a: Approvals, r: HumanRequest, said: string | undefined): Promise<void> {
  const p = r.permission;
  if (!p) return;
  if (isDirectProposal(p)) {
    if (r.state === "denied") await a.deps.hub.wakeRequest(r);
    return;
  }
  const project = projectOf(r);
  const machine = a.deps.hub.threadMachine?.(project, p.threadId) ?? project.machineId;
  // As a person reads it on the card: fleetd's computers by what they are to the bot, never their id.
  const where = machineWords(machine);
  const by = r.answeredBy ?? "a person";
  // A proposal's bot is made before its call hears so: its request may have ended already, and never opens again.
  const proposed = p.toolName === PROJECT_PROPOSE_TOOL;
  const allow = proposed ? r.state !== "denied" : r.state === "approved";
  const told = (evidence: string) =>
    a.quietly(() =>
      proposed && allow
        ? a.changeFrom(r.requestId, "approved", (r) => {
            r.evidence = evidence;
          })
        : a.note(r.requestId, evidence),
    );
  const current = () => a.deps.hub.promptCurrent?.(project, p.threadId) !== false;
  if (!current()) return;
  // Its prompt was refused already: approved anyway, the project hears so and runs exactly this input once when it asks
  // again; kept blocked, nothing changes.
  if (blocked(p)) {
    if (allow) {
      const approved = a.quietly(() =>
        a.note(r.requestId, "approved anyway: call it again with exactly the same input, and it runs once"),
      );
      if (approved) await a.deps.hub.wakeRequest(approved);
    }
    return;
  }
  const decision: PermissionDecision = allow
    ? { behavior: "allow" }
    : deny(`${by} said no (${r.requestId})${said !== undefined ? `: ${said}` : ""}`);
  const verb = allow ? "allowed" : "denied";
  let evidence: string;
  try {
    if (allow) a.deps.hooks.allowed(project, p.threadId, p.toolName, p.input, r.createdAt);
    await a.deps.nodes.answerPermission(machine, p.threadId, p.requestId, decision, by.startsWith("human") ? "human" : "lead");
    evidence = `${verb} on ${where}, answered by ${by}`;
  } catch (e) {
    const reason = (e as { reason?: string }).reason;
    const message = inMachineWords(machine, e instanceof Error ? e.message : String(e));
    if (allow && !proposed && reason === "offline" && current()) {
      a.quietly(() => a.reopen(r.requestId, `not delivered: ${message}; approve it again once ${where} is online`));
      return;
    }
    evidence = `not delivered to ${where}: ${message}`;
    told(evidence);
    return;
  }
  told(evidence);
  // Don't persist a site grant for a prompt the retired runner never accepted.
  if (allow && p.site !== undefined && current()) await a.deps.hooks.allowSite(project, p.site, by);
}
