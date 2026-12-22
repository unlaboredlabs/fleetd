// A lead's project_propose opens a card through its session's permission prompt or directly if the runner didn't
// ask. Only a person's Approve makes the project. Its result goes to the waiting call or wakes the proposing lead.
import type { GitHubRepo, MachineId, ProjectId, ProjectProblem, ProjectRef, ToolPreview } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { approvals } from "../approvals/index.ts";
import { PROJECT_PROPOSE_TOOL } from "../approvals/names.ts";
import { directProposal, proposalPending, settleProposal } from "../approvals/permissions.ts";
import type { ProposalApprover } from "../approvals/ports.ts";
import { executors } from "../executor/index.ts";
import { clipUtf16, sortedValue } from "../integrations/policy.ts";
import { type LeadCall, type LeadCaller, leadWakes } from "../leads/seams.ts";
import { store } from "../store/hub_store.ts";
import { add, type CloneEnd } from "./add.ts";
import { repoOf } from "./discover.ts";

/**
 * What a card shows, and all that approving it makes. `projectId` is the id the new bot will have, reserved as the card
 * opens: a bot's shape and color come from its id, so the card shows the ones it gets. None on a card from before.
 */
type Shown = { title: string; repo: GitHubRepo | null; machineId: MachineId; path: string; projectId?: ProjectId };

/** What a lead's call returns once a person approved its card. */
type Outcome = { key: string; result: Record<string, unknown> };

/** The approvals that made a project under this hub process, and what each one's call is still to return. */
type Proposals = { made: Set<string>; outcomes: Outcome[] };

const proposals = (hub: Hub) => hub.area<Proposals>("project_proposals", () => ({ made: new Set(), outcomes: [] }));

/** A person's own way to the same, said where a proposal can't go on. */
const THEMSELVES = "The person makes it themselves with New bot in the app";

const keyOf = (r: ProjectRef, title: string, repo: GitHubRepo | null) => JSON.stringify([r.machineId, r.projectId, title, repo]);

/** A proposal as its call gives it: a title on one line, and a GitHub repo or none. */
function asked(input: unknown): { title: string; repo: GitHubRepo | null } {
  const { title, url } = (input !== null && typeof input === "object" ? input : {}) as { title?: unknown; url?: unknown };
  const name = typeof title === "string" ? title.trim() : "";
  if (name === "" || name.length > 200 || /[\r\n]/u.test(name)) throw new ToolError("invalid", "Give title: the new bot's name, on one line of at most 200 characters.");
  if (url === undefined) return { title: name, repo: null };
  if (typeof url !== "string") throw new ToolError("invalid", "url is a GitHub URL or owner/repo.");
  return { title: name, repo: repoOf(url) };
}

/** A key that may add a project on any machine: the hub's own for a card's check, or the approver's. */
function keyFor(by?: ProposalApprover): Caller {
  return {
    keyId: "project-propose",
    name: by?.name ?? "fleetd",
    prefix: "",
    kind: by ? "human" : "agent",
    grants: [{ role: "operate", machines: "*" }],
    createdAt: new Date(0).toISOString(),
    ...(by?.person ? { person: by.person } : {}),
  } as unknown as Caller;
}

const words = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\.+$/u, "");

function preview(shown: Shown): ToolPreview {
  // As `project_add` from a person's own device: everyone on the hub can use it, with a repo or without (D491).
  const whose = shown.repo === null ? "once you approve" : `cloned from ${shown.repo} once you approve`;
  // `onlyMe: false` for one release: an app from before D491 shows a card without it as a generic one, not New project.
  const card = { ...shown, onlyMe: false, what: `A new bot, ${whose}. Everyone on this workspace can use it. Nothing is made before that.` };
  return {
    server: "fleetd",
    tool: "project_propose",
    action: "write",
    title: clipUtf16(`Create the bot “${shown.title}”`, 200),
    input: JSON.stringify(sortedValue(card), null, 2),
  };
}

/**
 * The card for a proposal: its title, its repo and the folder, checked as `project_add`'s dry run
 * checks them and making nothing. What could not be made is refused here, before a person is asked.
 */
export async function proposal(hub: Hub, _project: ProjectRef, input: unknown): Promise<{ ask: ToolPreview } | { deny: string }> {
  try {
    const { title, repo } = asked(input);
    const out = await add(hub, keyFor(), { ...(repo === null ? { create: true } : { url: repo }), title, dryRun: true });
    const m = out.machineId;
    if (out.clone?.exists) {
      return { deny: `Blocked by fleetd: no card was shown. ${out.clone.path} already exists, so ${repo} can't be cloned there. ${THEMSELVES}, where a checkout that is there can be added as it is.` };
    }
    return { ask: preview({ title, repo, machineId: m, path: out.path, projectId: crypto.randomUUID() as ProjectId }) };
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
    // A folder that is taken has a fix worded for a person's form; any other fix is the lead's to pass on.
    const fix = e.code === "invalid" || !e.fix ? `Propose it under another title, or: ${THEMSELVES}` : e.fix;
    return { deny: `Blocked by fleetd: no card was shown. ${words(e)}. ${fix.replace(/\.+$/u, "")}.` };
  }
}

function shownOf(shown: unknown): Shown | undefined {
  const s = (shown !== null && typeof shown === "object" ? shown : {}) as Record<string, unknown>;
  if (typeof s.title !== "string" || typeof s.machineId !== "string" || typeof s.path !== "string") return undefined;
  if (s.repo !== null && typeof s.repo !== "string") return undefined;
  const id = typeof s.projectId === "string" && UUID.test(s.projectId) ? { projectId: s.projectId as ProjectId } : {};
  return { title: s.title, repo: s.repo as GitHubRepo | null, machineId: s.machineId as MachineId, path: s.path, ...id };
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/** Why a bot was not made, for the person looking at its card: no path, no command, no machine's own words. */
function plainly(code: string, message: string, repo: GitHubRepo | null): string {
  if (/no space left/iu.test(message)) return "The computer is out of disk space.";
  if (code === "machine_offline" || /link dropped/iu.test(message)) return "The computer went offline.";
  if (code === "dest_exists" || /\balready (?:exists|holds|has|is)\b/u.test(message)) return "Its folder is already taken.";
  if (repo === null) return "Its folder couldn't be made.";
  return code === "gh_no_access" || code === "not_found" ? `GitHub didn't let fleetd open ${repo}.` : `${repo} couldn't be cloned.`;
}

/**
 * The proposals a stopped hub left approved, once their clones are told of (calls.ts `tellInterrupted`): one whose bot
 * is there was made, any other was not. A card from before bots' ids were reserved stays as it is.
 */
export function settleInterrupted(hub: Hub): void {
  const a = approvals(hub);
  for (const r of a.listQuiet({ states: ["approved"], kind: "approval" })) {
    if (r.permission?.toolName !== PROJECT_PROPOSE_TOOL) continue;
    let card: Shown | undefined;
    try {
      card = shownOf(JSON.parse(r.permission.preview?.input ?? ""));
    } catch {}
    if (card?.projectId === undefined) continue;
    const there = store(hub).projectExists({ machineId: card.machineId, projectId: card.projectId });
    settleProposal(a, r.requestId, there ? undefined : card.repo === null ? "fleetd restarted before it was made." : `fleetd restarted while cloning ${card.repo}.`);
  }
}

/** Wakes the proposing lead with one line. Never throws: what it tells of has happened. */
function tell(hub: Hub, r: ProjectRef, text: string): void {
  try {
    leadWakes(hub).trigger(r, { kind: "line", line: "request", text });
  } catch (error) {
    console.warn("a lead was not told of the project it proposed:", error);
  }
}

const cloneDone = (hub: Hub, addId: string) => hub.db.conn.query("DELETE FROM project_setup_clones WHERE add_id = ?").run(addId);

/** What the lead whose proposal's clone a hub restart cut off is told (calls.ts `tellInterrupted`). */
export const interrupted = (title: string, repo: string, path: string) =>
  `project_propose: the workspace restarted while cloning ${repo} into ${path}, so the bot ${title} was not created. Tell the person: they can add it with New bot in the app, where a clone that finished on the machine is added as it is.`;

/**
 * A person approved the card showing `shown`: the project is made as their own `project_add` makes it, at the folder
 * the card named. A string is why it was not made, its first line in the
 * person's words and the rest for the lead. The request ends when the bot does: made, or not (its clone failed). A card approved twice (its answer undelivered) makes one.
 */
export async function make(hub: Hub, project: ProjectRef, shown: unknown, by: ProposalApprover, requestId: string): Promise<string | undefined> {
  const state = proposals(hub);
  if (state.made.has(requestId)) return undefined;
  const card = shownOf(shown);
  if (!card) return "Its card showed nothing to create.";
  const { title, repo, path, projectId } = card;
  const keepMachine = executors(hub).isConnected(card.machineId);
  const who = by.person?.name ?? by.name;
  const LEAD = "its own lead starts with their first message there";
  const done = (result: Record<string, unknown> & { next: string }) => {
    state.made.add(requestId);
    if (by.direct) return tell(hub, project, `project_propose: ${result.next}`);
    state.outcomes.push({ key: keyOf(project, title, repo), result });
    // What no call came back for (a turn that ended first) is not kept for ever.
    if (state.outcomes.length > 50) state.outcomes.shift();
  };
  try {
    if (repo === null) {
      const out = await add(hub, keyFor(by), keepMachine ? { create: true, title, path, machineId: card.machineId } : { create: true, title }, undefined, projectId);
      settleProposal(approvals(hub), requestId);
      done({ created: true, projectId: out.projectId, title, path: out.path, next: `${title} is a bot now, at ${out.path}, in everyone's list of bots; ${LEAD}.` });
      return undefined;
    }
    // A clone can end before `add` returns: its row is written only while it still runs.
    let ended = false;
    let addId: string | undefined;
    const end: CloneEnd = {
      added: (projectId, at) => {
        ended = true;
        if (addId !== undefined) cloneDone(hub, addId);
        settleProposal(approvals(hub), requestId);
        tell(hub, project, `project_propose: ${repo} is cloned, and ${title} is a bot now (${projectId}), at ${at}, as one ${who} added themselves; ${LEAD}.`);
      },
      failed: (problem: ProjectProblem) => {
        ended = true;
        if (addId !== undefined) cloneDone(hub, addId);
        settleProposal(approvals(hub), requestId, `${plainly(problem.code, problem.message, repo)}\n${problem.message}${problem.fix ? `. ${problem.fix}` : ""}`);
        tell(hub, project, `project_propose: the bot ${title} was not created. ${problem.message}${problem.fix ? ` ${problem.fix}.` : ""} Tell the person.`);
      },
    };
    const out = await add(hub, keyFor(by), keepMachine ? { url: repo, title, dest: path, machineId: card.machineId } : { url: repo, title }, end, projectId);
    addId = out.addId;
    if (!ended && addId !== undefined) {
      hub.db.conn
        .query("INSERT OR REPLACE INTO project_setup_clones (add_id, machine_id, project_id, repo, path, proposed) VALUES (?, ?, ?, ?, ?, ?)")
        .run(addId, project.machineId, project.projectId, repo, out.path, title);
    }
    done({
      cloning: true,
      title,
      path: out.path,
      next: `${who} approved it: cloning ${repo} into ${out.path}, and ${title} is a bot once that ends. You are woken when it ends, or when it fails: tell the person then, and never before that it exists.`,
    });
    return undefined;
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
    return `${plainly(e.code, e.message, repo)}\nThe bot was not created: ${words(e)}. Propose it again once that is sorted, or: ${THEMSELVES}`;
  }
}

export async function answer(hub: Hub, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  const { projectRef: project, threadId } = caller;
  const { title, repo } = asked(call);
  const { outcomes } = proposals(hub);
  const at = outcomes.findIndex((o) => o.key === keyOf(project, title, repo));
  if (at >= 0) return (outcomes.splice(at, 1)[0] as Outcome).result;
  if (!threadId) throw new ToolError("forbidden", "Only a lead's own session can propose a bot.");
  const card = await proposal(hub, project, call);
  if ("deny" in card) throw new ToolError("invalid", card.deny);
  const requests = approvals(hub);
  const opened = requests.create({ ...directProposal(project, threadId, card.ask), at: requests.now(), atMs: requests.deps.clock.now() });
  return proposalPending(opened.requestId);
}

/** Fills the approvals' hooks for a proposal's card and its approval. */
export function fill(hub: Hub): void {
  Object.assign(approvals(hub).deps.hooks, {
    projectProposal: (project: ProjectRef, input: unknown) => proposal(hub, project, input),
    projectProposed: (project: ProjectRef, shown: unknown, by: ProposalApprover, requestId: string) => make(hub, project, shown, by, requestId),
  });
}
