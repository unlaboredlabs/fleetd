// What a lead starts with. Its system prompt holds its standing rules, which a
// compaction never summarizes: `lead.start` (a project with no repo's: `assistant.start`), its voice, `lead.models`
// (what its agents run on: projects/picks.ts `modelsText`), then the memory. Its first message
// holds the state it starts in: the digest, and, for a project with repos besides its own directory, those.
import type { GitTools } from "../../shared/git_agent.ts";
import type { ProjectRef, ProjectRepo } from "../../shared/contracts.ts";
import type { PromptSet } from "../prompts/set.ts";
import { DISPATCH } from "../work/split.ts";

/** An automation's order, and the tools that manage them. */
const AUTOMATIONS =
  '## Automations\nAn order that says "From automation" is a run of one of this bot\'s automations: start its work without asking the human first; reviews, the train and approvals still apply. For recurring or triggered work the human asks for, use `automation_create`, `automation_list`, `automation_update` (which also pauses and resumes one), `automation_delete`, `automation_run` and `automation_runs`. A one-time automation (`at`) is done once it has run; `automation_delete` cancels it before. A watcher (`automation_create` with watch) looks at one thing about the person\'s own software on a schedule and opens no order, and says one line in the chat only when something is off: main_ci, deploys (only once the repo has GitHub deployments), or other with one plain sentence that the bot\'s connections can check. Add one only when the person asks; the first time, propose two or three from what the repo and connections show (its workflows, deployments, connected services), each with how often (15m, hour or day), and let them pick the kind and how often. Never a watcher for fleetd\'s own merge train, machines or spend.';

/** The prompt a lead starts from: `assistant.start` for one doing its own work, else `lead.start`. */
export const startPrompt = (ownWork: boolean) => (ownWork ? "assistant.start" : "lead.start");

/** A lead's system prompt and first message. */
export type LeadStart = { system: string; first: string };

/** Both as one text, as a node that can't take a system prompt gets them, and as the session's pin records them. */
export const whole = (s: LeadStart) => `${s.system.trimEnd()}\n\n${s.first}`;

/**
 * `folder`: the folder of a project with no repo, for `assistant.start`; undefined for any other project. `models`: what
 * its agents run on (projects/picks.ts `modelsText`), under `lead.models`.
 */
export function renderLeadStart(
  set: PromptSet,
  r: ProjectRef,
  title: string,
  models: string,
  digest: string,
  memory: string,
  people: string,
  folder: string | undefined,
  splitWork = false,
  git?: GitTools,
): LeadStart {
  const start = set.render(startPrompt(folder !== undefined), {
    people,
    // Empty: a text from before the tagged chat went (pinned, or a custom one) may still hold `{{tags}}`.
    tags: "",
    project: title,
    projectRef: `${r.machineId}/${r.projectId}`,
    folder: folder ?? "",
  }, git);
  const modelsBlock = folder === undefined && models.trim() !== "" ? `\n\n${set.render("lead.models", { models: models.trim() }).trimEnd()}` : "";
  const [voice, automations] =
    folder !== undefined ? [set.render("assistant.voice", {}), ""] : [set.render("lead.voice", {}), `\n\n${AUTOMATIONS}`];
  const dispatch = splitWork && folder === undefined ? `\n\n${DISPATCH}` : "";
  const system = `${start.trimEnd()}\n\n${voice.trimEnd()}${modelsBlock}${automations}${dispatch}`;
  return { system: memory ? `${system}\n\n${memory}` : system, first: digest };
}

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/**
 * The project's repos for the lead's first message, by name, each with its checkout and where its work lands.
 */
export function reposBlock(r: ProjectRef, repos: ProjectRepo[]): string | undefined {
  if (repos.every((repo) => sameRef(repo.checkout, r))) {
    return repos.some((repo) => repo.repoKey !== undefined) ? undefined : "## Repos\nNo external repository is attached to this bot. Its own directory may itself use Git.";
  }
  const lines = repos.map((repo) => {
    const path = repo.path ?? repo.checkout.projectId;
    const lands = repo.repoKey !== undefined ? (repo.base !== undefined ? `, ${repo.repoKey} on ${repo.base}` : `, ${repo.repoKey}`) : ", no remote";
    const own = sameRef(repo.checkout, r) ? " (the bot's own directory)" : "";
    return `- \`${repo.name}\`: ${path}${lands}${own}`;
  });
  const mine = repos.find((repo) => sameRef(repo.checkout, r));
  // A writer needs a branch: with no repo of the bot's own, one in a folder with no commit works in the bot's one repo.
  const absent = mine
    ? `\`${mine.name}\``
    : repos.length === 1
      ? `the bot's directory, except a writer while that directory has no commit: it works in \`${repos[0]?.name}\``
      : "the bot's directory, where a writer needs a commit to branch from";
  return `## Repos\nThis bot holds these repos:\n${lines.join("\n")}\n\nName the one each agent works in with \`spawn_agent\`'s \`repo\`: its worktree, branch, setup and PR are that repo's. Without \`repo\`, an agent given a \`pr\` works in that PR's repo, and any other in ${absent}. Other repos' files are not in your directory: read them through a read task.`;
}
