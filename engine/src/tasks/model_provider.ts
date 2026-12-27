// Which provider a model is on, and which model a task's profile runs on: whose sign-in or key its agent needs.
import { agyModel } from "fleetd/box/antigravity";
import { codexModel } from "fleetd/box/codex";
import { grokModel } from "fleetd/box/grok";
import type { Task } from "fleetd/contracts";
import { isConnectionModel } from "fleetd/shared/connections";
import type { Tx } from "../area.ts";

/** The providers beside Claude a model may be on, each with what tells its models. */
const RUNS = { google: agyModel, openai: codexModel, xai: grokModel } as const;
export type OtherProvider = keyof typeof RUNS;

/** The provider beside Claude a model is on; undefined for Claude's. */
export const providerOfModel = (model: string): OtherProvider | undefined => (Object.keys(RUNS) as OtherProvider[]).find((p) => RUNS[p](model) !== undefined);

/** Whether a model runs on something else than Claude: another provider's sign-in or key, or an added endpoint's key. */
export const offClaude = (model: string | null | undefined): boolean => model != null && (isConnectionModel(model) || providerOfModel(model) !== undefined);

/** The profile a task's agent is launched on (src/projects/profiles.ts `chosen`): its own by name, else the default;
 * its model unless claude refused it (one on an added endpoint is kept, as its launch keeps it). Undefined when the team has no profile yet: the runner's own model, Claude. */
export async function modelOf(tx: Tx, name: string): Promise<{ profile: string; model: string | undefined } | undefined> {
  const [row] = await tx<{ name: string; model: string; refused: string | null }[]>`
    select name, model, refused from profiles where name = ${name} or is_default = 1 order by (name = ${name}) desc limit 1`;
  return row ? { profile: row.name, model: row.refused === null || isConnectionModel(row.model) ? row.model : undefined } : undefined;
}

/** The model the task's profile runs on; undefined for the runner's own, Claude's. */
export const taskModel = async (tx: Tx, task: Pick<Task, "profile">): Promise<string | undefined> => (await modelOf(tx, task.profile ?? "high"))?.model;

/** The provider beside Claude the task's profile runs on (Antigravity's models: Google; OpenAI's): its agent runs on
 * an account of that provider's, not Claude's. Undefined on Claude. */
export async function providerOf(tx: Tx, task: Pick<Task, "profile">): Promise<OtherProvider | undefined> {
  const model = await taskModel(tx, task);
  return model === undefined ? undefined : providerOfModel(model);
}
