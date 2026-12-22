// The pure rules of a bot's cheap-helpers switch, which the cloud imports as they are: the ladder's model and the
// helpers' (tasks/ladder.ts, tasks/helpers.ts), why either can't run, what a lead is told of the ladder, and what a
// helper is told, may use and sends back.
import { AI_SETTINGS } from "../../shared/settings_path.ts";
import type { AiModel, Task, TaskResult } from "../../shared/contracts.ts";
import { shortName } from "../../shared/ai_models.ts";
import { jsPrefix } from "../../shared/text.ts";

/** The ladder's first step. */
export const LADDER_MODEL = "claude-sonnet-5-5";

/** The ladder's one step up from Sonnet, whatever the bot's Agents pick: never down to Haiku or along on Sonnet. */
export const CLIMB_MODEL = "claude-opus-5-6";

/** The helpers' model (tasks/helpers.ts). */
export const HELPER_MODEL = "claude-haiku-5-5";

/**
 * Why `model` can't run in a workspace offering `models` (`offered`): switched off in Settings › AI (the catalog's
 * default for Sonnet and Haiku), gone from the endpoint's list, or refused by Claude; else undefined.
 */
export function modelOff(models: readonly AiModel[], model: string, forWhat: string): string | undefined {
  const m = models.find((x) => x.id === model && x.fast !== true);
  if (m === undefined) return `${shortName(model)} is switched off in this workspace: switch it on in ${AI_SETTINGS} first, as ${forWhat}`;
  if (m.refused !== undefined) return `Claude refused ${m.name}: ${m.refused}`;
  return undefined;
}

/** Why the ladder can't start a job on Sonnet (`modelOff`). */
export const ladderOff = (models: readonly AiModel[]) => modelOff(models, LADDER_MODEL, "cheap helpers start routine jobs on it");

/** Why the ladder can't move a failed routine job up to Opus (`modelOff`). */
export const climbOff = (models: readonly AiModel[]) => modelOff(models, CLIMB_MODEL, "the ladder moves a failed routine job up to it");

/**
 * Why a bot's cheap-helpers switch can't go on: Sonnet (the ladder) or Haiku (the helpers) can't run. Turning it on is
 * refused with it, so nobody turns on helpers that would never run.
 */
export const cheapOff = (models: readonly AiModel[]) => ladderOff(models) ?? modelOff(models, HELPER_MODEL, "cheap helpers run on it");

/** What a lead with its bot's cheap helpers on is told of the routine ladder (tasks/ladder.ts `ledRoutine`), in its
 * Models text, as the lead's tools have no room left in Antigravity's budget for it. */
export const ROUTINE_LINE =
  "Cheap helpers are on: run a rebase, a conflict fix or PR text on model claude-sonnet-5-5. If its run fails there, it moves up to claude-opus-5-6.";

/** A helper's only tools: it looks and runs commands in its own worktree, and edits nothing. */
export const HELPER_TOOLS = ["Read", "Grep", "Glob", "Bash"];
/** A writer's helpers open at once, at most. */
export const HELPERS_OPEN_MAX = 4;
/** The most of a helper's answer its writer is sent. */
export const ANSWER_MAX = 8_000;

/** A helper's title, from its writer's question. */
export const helperTitle = (question: string) => `Helper: ${jsPrefix(question.split("\n")[0]?.trim() ?? "", 60)}`;

/** What a helper is told after its writer's question. */
export function helperPrompt(question: string, writer: Task): string {
  const branch =
    writer.branch !== undefined
      ? ` Your worktree is the default branch; the writer works on ${writer.branch}, which you may fetch and check out there once it is pushed.`
      : "";
  return [
    question,
    `You are a helper of ${writer.taskId}, a writer: you look and report, and it makes every change. Search the code, read files and logs, run tests and commands that only read.${branch} Never change, commit or push a file.`,
    "End with file:line pointers for what you found, then a summary of at most about 1,000 tokens: what is true, how sure you are, and what you couldn't check.",
  ].join("\n\n");
}

/** What `start_helper` answers its writer with. */
export const helperNext = (taskId: string) =>
  `${taskId} looks into it on ${HELPER_MODEL}. Its answer arrives as a message from it: carry on, or end your turn and it wakes you.`;

/** The message a helper's end sends its writer: its answer, or why there is none. */
export function helperAnswer(helper: Task, result: TaskResult, whole: string | undefined): string {
  const text = (whole ?? result.tail).trim();
  const answer = text.length > ANSWER_MAX ? `${jsPrefix(text, ANSWER_MAX - 1)}…` : text;
  if (result.status === "done") return `Helper's answer (${helper.title}):\n\n${answer}`;
  return `Helper ${result.status === "cancelled" ? "stopped" : "failed"}, no answer (${helper.title}). Do this looking yourself.${answer !== "" ? `\n\n${answer}` : ""}`;
}
