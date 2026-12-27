// The bots a tool call names in its input, found by the tool's own schema: `projectRef` in most, `machineId` beside
// `projectId` in others, one or the other inside `scope`, `project` or `filters`. src/call.ts asks of each whether it
// exists for whoever calls, before the tool runs, so no tool asks it again and none can forget to.
//
// A list of bots (pins, read marks, sections, a message's mentions) is not here: a call isn't about each of them, and
// whoever reads the list leaves out the ones that aren't there.
import type { ProjectRef } from "fleetd/contracts";
import { type JsonSchema, SCHEMAS, TOOL_LIST } from "fleetd/tools";

const defs = SCHEMAS.$defs as Record<string, JsonSchema>;

/** What a field only hints at: `workspace_find` lists what is near this bot first, and finds the same without it. */
const HINTS = new Set(["workspace_find near"]);

/** Every path in `schema`, outside lists, to a value that holds a machine and a bot of it. */
function paths(schema: JsonSchema, at: readonly string[], within: readonly string[], found: Map<string, readonly string[]>): void {
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.slice(schema.$ref.lastIndexOf("/") + 1);
    if (!within.includes(name) && defs[name]) paths(defs[name], at, [...within, name], found);
  }
  for (const branches of [schema.oneOf, schema.anyOf, schema.allOf]) for (const branch of (branches ?? []) as JsonSchema[]) paths(branch, at, within, found);
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  if (properties.machineId && properties.projectId) found.set(at.join("."), at);
  for (const [name, property] of Object.entries(properties)) paths(property, [...at, name], within, found);
}

/** Each tool that names a bot, with where in its input: `[]` is the input itself, `["scope", "projectRef"]` a field in a field. */
export const NAMING: ReadonlyMap<string, readonly (readonly string[])[]> = new Map(
  TOOL_LIST.flatMap(({ name, input }): [string, (readonly string[])[]][] => {
    const found = new Map<string, readonly string[]>();
    paths(input, [], [], found);
    const at = [...found.values()].filter((path) => !HINTS.has(`${name} ${path.join(".")}`));
    return at.length > 0 ? [[name, at]] : [];
  }),
);

/**
 * Tools that answer for themselves about a bot that isn't there: a list of nothing, no picture, their own words. What
 * they read is a limited bot's rows, which the database leaves out for whoever isn't on it, so they answer about it as
 * about a missing one. Reads alone, none of them in the audit log, but for `memory_undo`: the bot it names is only where
 * the line it undoes hangs, and a line of someone's own memory hangs on no bot, or on one that has gone since, and stays
 * theirs to undo. Every other tool that names a bot, a new one too, is refused before it runs (src/call.ts).
 */
export const ANSWERS_ITSELF: ReadonlySet<string> = new Set([
  "agent_messages",
  "agents_list",
  "artifact_get",
  "artifacts_list",
  "attachment_get",
  "attachment_link",
  "automation_list",
  "changes_list",
  "chat_find",
  "chat_history",
  "chat_message_pins",
  "decisions_search",
  "events_list",
  "job_list",
  "job_show",
  "memory_undo",
  "metrics_get",
  "orders_board",
  "project_avatar_get",
  "project_get",
  "requests_list",
  "status_get",
  "tasks_list",
  "time_breakdown",
  "time_insights",
  "time_spans",
  "vault_audit",
  "workstream_list",
]);

const refOf = (value: unknown): ProjectRef | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const { machineId, projectId } = value as { machineId?: unknown; projectId?: unknown };
  return typeof machineId === "string" && typeof projectId === "string" ? ({ machineId, projectId } as ProjectRef) : undefined;
};

/** The bots the decoded `input` of `tool` names; none for a tool, or a call, that names none. */
export function botsNamed(tool: string, input: unknown): ProjectRef[] {
  const at = NAMING.get(tool);
  if (!at) return [];
  return at.flatMap((path) => refOf(path.reduce<unknown>((value, key) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined), input)) ?? []);
}

/** The bot that what isn't a call is about, where `data` names it: `projectRef`, or `projectId` beside `machineId` (else on `machine`). */
export function botOf(data: unknown, machine?: string): ProjectRef | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { projectRef } = data as { projectRef?: unknown };
  return refOf(projectRef) ?? refOf(machine === undefined ? data : { ...data, machineId: machine });
}
