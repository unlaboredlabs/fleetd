// Artifacts (W367, D292): the reports a lead or task publishes for the
// person with `artifact_publish`, a Markdown or HTML document under a name in its project. Each publish keeps a version
// in `artifact_versions` (the newest ARTIFACT_VERSIONS_KEPT of a name) and announces `artifacts.changed`; it posts nothing
// in the chat: a report shows there only where a message links it (`[Title](artifact:<name>)`), which the apps draw as its
// card. The content is stored and served as written. A lead or task
// reads one back with `artifact_read`, cut at ARTIFACT_READ_CAP: its own project's, or another bot's on this workspace
// as `<bot>/<name>` (projects/across.ts says which).
//
// Two agents writing one report: each task's last read or publish of a name is kept in `artifact_seen`, and a task's
// publish is refused while the name has a newer version than that one, so a version built from an older copy never
// drops another agent's sections. The refusal names the newest version and who published it; the agent reads it,
// merges, and publishes again. A first publish of a new name, and a lead's or a person's publish, are never refused.
//
// A Markdown report's ```chart, ```stats, ```heatmap, ```diagram and ```checks blocks are checked as it's published,
// by the same code the apps draw them with (app/desktop/src/shared/reportBlocks): it's kept either way, and a block
// that doesn't check comes back as a warning naming its line, as the apps show it as a plain table.
import type { Database } from "bun:sqlite";
import { reportBlockWarnings } from "../../../../app/desktop/src/shared/reportBlocks/index.ts";
import type { ArtifactFormat, ArtifactSummary, ArtifactVersion, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { LeadCall, LeadCaller } from "../leads/seams.ts";
import type { HubDb } from "../store/db.ts";
import { events } from "../store/events.ts";
import { botNamed, logRead, mayRead, sameBot, splitRef } from "../projects/across.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, nowMs } from "../store/time.ts";

export const ARTIFACT_VERSIONS_KEPT = 50;
export const ARTIFACTS_LISTED = 500;
/** What `artifact_read` returns of one artifact's content, in UTF-16 units; a longer one is cut with a note saying so. */
export const ARTIFACT_READ_CAP = 64 * 1024;

export const formatOfPath = (path: string): ArtifactFormat => (/\.html?$/i.test(path) ? "html" : "md");

/** Whitespace runs as one space, at most `cap` characters. */
const clip = (s: string, cap: number) => [...s.split(/\s+/u).filter(Boolean).join(" ")].slice(0, cap).join("");

const COLUMNS = "version, title, format, by_name, at_ms, COALESCE(bytes, length(CAST(content AS BLOB))) AS bytes";

type VersionRow = { version: number; title: string; format: string; by_name: string; at_ms: number; bytes: number };

const versionOf = (row: VersionRow): ArtifactVersion => ({
  version: row.version,
  title: row.title || "Untitled",
  format: row.format === "html" ? "html" : "md",
  by: row.by_name || "someone",
  at: isoMs(row.at_ms),
  bytes: row.bytes,
});

type NewVersion = { title: string; format: ArtifactFormat; by: string; content: string; atMs: number };

/** A new version of `name`; returns its number. Only the newest ARTIFACT_VERSIONS_KEPT stay. */
function keep(c: Database, r: ProjectRef, name: string, v: NewVersion): number {
  const last = (
    c
      .query<{ v: number | null }, [string, string, string]>(
        "SELECT MAX(version) AS v FROM artifact_versions WHERE machine_id = ? AND project_id = ? AND name = ?",
      )
      .get(r.machineId, r.projectId, name) as { v: number | null }
  ).v;
  const version = (last ?? 0) + 1;
  const bytes = Buffer.byteLength(v.content, "utf8");
  c.query(
    `INSERT INTO artifact_versions (machine_id, project_id, name, version, title, format, by_name, content, at_ms, bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.machineId, r.projectId, name, version, clip(v.title, 120), v.format, clip(v.by, 200), v.content, v.atMs, bytes);
  c.query("DELETE FROM artifact_versions WHERE machine_id = ? AND project_id = ? AND name = ? AND version <= ?").run(
    r.machineId,
    r.projectId,
    name,
    version - ARTIFACT_VERSIONS_KEPT,
  );
  return version;
}

/** The version of `name` task `taskId` last read or published: raised to `version`, never lowered by reading an older one. */
function saw(c: Database, r: ProjectRef, name: string, taskId: string, version: number): void {
  c.query(
    `INSERT INTO artifact_seen (machine_id, project_id, name, task_id, version) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (machine_id, project_id, name, task_id) DO UPDATE SET version = max(version, excluded.version)`,
  ).run(r.machineId, r.projectId, name, taskId, version);
}

/**
 * Refuses task `taskId`'s publish of `name` when the name has a newer version than the one the task last read or
 * published: publishing would drop that version's sections. A name with no version yet is never refused.
 */
function current(c: Database, r: ProjectRef, name: string, taskId: string): void {
  const newest = c
    .query<{ version: number; by_name: string }, [string, string, string]>(
      "SELECT version, by_name FROM artifact_versions WHERE machine_id = ? AND project_id = ? AND name = ? ORDER BY version DESC LIMIT 1",
    )
    .get(r.machineId, r.projectId, name);
  if (!newest) return;
  const seen = c
    .query<{ version: number }, [string, string, string, string]>(
      "SELECT version FROM artifact_seen WHERE machine_id = ? AND project_id = ? AND name = ? AND task_id = ?",
    )
    .get(r.machineId, r.projectId, name, taskId)?.version;
  if (seen !== undefined && seen >= newest.version) return;
  const by = newest.by_name || "someone";
  throw new ToolError(
    "invalid",
    `Not published: ${name} has version ${newest.version}, by ${by}, which you haven't read${seen === undefined ? "" : ` (you last saw version ${seen})`}. Publishing now would drop its sections.`,
    `Read it with artifact_read (name ${name}), merge its sections into yours, and publish again.`,
  );
}

/** The project's artifacts, each with its newest version, the newest published first. */
export function list(db: HubDb, r: ProjectRef): ArtifactSummary[] {
  return db
    .all<VersionRow & { name: string }>(
      `SELECT name, ${COLUMNS} FROM artifact_versions a WHERE machine_id = ?1 AND project_id = ?2
       AND version = (SELECT MAX(version) FROM artifact_versions b
                      WHERE b.machine_id = a.machine_id AND b.project_id = a.project_id AND b.name = a.name)
       ORDER BY at_ms DESC, rowid DESC LIMIT ?3`,
      [r.machineId, r.projectId, ARTIFACTS_LISTED],
    )
    .map((row) => ({ name: row.name, newest: versionOf(row) }));
}

/** The artifact's versions, newest first, without their content. */
export function versions(db: HubDb, r: ProjectRef, name: string): ArtifactVersion[] {
  return db
    .all<VersionRow>(
      `SELECT ${COLUMNS} FROM artifact_versions WHERE machine_id = ? AND project_id = ? AND name = ? ORDER BY version DESC`,
      [r.machineId, r.projectId, name],
    )
    .map(versionOf);
}

/** One version with its content: `version`, or the newest. */
export function get(db: HubDb, r: ProjectRef, name: string, version?: number): { artifact: ArtifactVersion; content: string } | undefined {
  const row = db.all<VersionRow & { content: string }>(
    `SELECT ${COLUMNS}, content FROM artifact_versions WHERE machine_id = ?1 AND project_id = ?2
     AND name = ?3 AND (?4 IS NULL OR version = ?4) ORDER BY version DESC LIMIT 1`,
    [r.machineId, r.projectId, name, version ?? null],
  )[0];
  return row ? { artifact: versionOf(row), content: row.content } : undefined;
}

/** A project's title, as everything a person reads names it (skills/calls.rs `title_of`). */
export const titleOf = (hub: Hub, r: ProjectRef) => store(hub).projectGet(r)?.title ?? r.projectId;

/** Who a version names: a task by its title, a project's lead as "Lead". */
function publisher(hub: Hub, caller: LeadCaller): string {
  if (caller.agent.kind === "task") {
    const n = Number.parseInt(caller.agent.taskId.slice(1), 10) || 0;
    const row = hub.db.all<{ title: string | null }>("SELECT json_extract(data, '$.title') AS title FROM tasks WHERE n = ?", [n])[0];
    if (row?.title) return row.title;
  }
  return "Lead";
}

/** The contracts' checks on an `artifact_publish` call. */
function checkPublish(call: LeadCall): { name: string; title: string; format?: ArtifactFormat; content?: string; path?: string } {
  const invalid = (why: string) => new ToolError("invalid", `Invalid artifact_publish call: ${why}.`);
  const { name, title, format, content, path } = call as Record<string, unknown>;
  if (typeof name !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) {
    throw invalid("name is lowercase words with hyphens, like sweep-report");
  }
  if (typeof title !== "string" || title.length < 1 || title.length > 120 || /[\r\n]/.test(title)) {
    throw invalid("title is one line of 1 to 120 characters");
  }
  if (format !== undefined && format !== "md" && format !== "html") throw invalid("format is md or html");
  return {
    name,
    title,
    ...(format === undefined ? {} : { format: format as ArtifactFormat }),
    ...(typeof content === "string" ? { content } : {}),
    ...(typeof path === "string" ? { path } : {}),
  };
}

export function publish(hub: Hub, caller: LeadCaller, raw: LeadCall): Record<string, unknown> {
  const call = checkPublish(raw);
  if (call.content === undefined) {
    throw new ToolError(
      "invalid",
      "The artifact has no content: give content, or path from your own session's publish_artifact tool, which reads the file.",
      "Call publish_artifact with content, or with path to a file it can read.",
    );
  }
  const r = caller.projectRef;
  const format = call.format ?? (call.path === undefined ? "md" : formatOfPath(call.path));
  const by = publisher(hub, caller);
  const atMs = nowMs(hub.clock);
  const content = call.content;
  const agent = caller.agent;
  const version = hub.db.transaction((c) => {
    if (agent.kind === "task") current(c, r, call.name, agent.taskId);
    const v = keep(c, r, call.name, { title: call.title, format, by, content, atMs });
    if (agent.kind === "task") saw(c, r, call.name, agent.taskId, v);
    return v;
  });
  const title = call.title;
  events(hub).append({
    at: isoMs(atMs),
    type: "artifacts.changed",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `artifact ${call.name} of ${r.machineId}/${r.projectId} published, version ${version}`,
    data: { projectRef: r, name: call.name, version, by: caller.by },
  });
  const link = `[${title}](artifact:${call.name})`;
  const next =
    caller.agent.kind === "task"
      ? `Published as version ${version}: the bot's Artifacts tab has it, and the chat shows it only where a message links it. Put ${link} in your result, so your lead can link to it.`
      : `Published as version ${version}: the bot's Artifacts tab has it, and the chat shows nothing until you link it. Put ${link} in your message (artifact:${call.name}@${version} for this version): the link shows as its card. Publish the same name again for a new version; older ones stay.`;
  const warnings = format === "md" ? reportBlockWarnings(content) : [];
  if (warnings.length === 0) return { name: call.name, version, next };
  const fix = `Fix ${warnings.length === 1 ? "that block" : "those blocks"} and publish ${call.name} again for a version that draws them.`;
  return { name: call.name, version, warnings, next: `${next} ${fix}` };
}

/** `content`, whole when it fits in `cap` UTF-16 units, else its first `cap` and a last line saying where it was cut. */
export function cut(content: string, cap: number): { content: string; truncated: boolean } {
  const units = content.length;
  if (units <= cap) return { content, truncated: false };
  let kept = 0;
  let head = "";
  for (const c of content) {
    kept += c.length;
    if (kept > cap) break;
    head += c;
  }
  return { content: `${head}\n\n[cut at ${cap / 1024} KB of ${Math.ceil(units / 1024)} KB]`, truncated: true };
}

/**
 * `artifact_read`: one of the caller's own project's artifacts, `version` or the newest, as published; or, named
 * `<bot>/<name>`, another bot's on this workspace that the caller's people may see, logged as a read of that bot.
 */
export function read(hub: Hub, caller: LeadCaller, raw: LeadCall): Record<string, unknown> {
  const { name: ref, version } = raw as unknown as { name: string; version?: number };
  const { bot, name } = splitRef(ref);
  const source = bot === undefined ? undefined : botNamed(hub, bot);
  const other = source !== undefined && !sameBot(source, caller.projectRef) ? source : undefined;
  const r = other ? { machineId: other.machineId, projectId: other.projectId } : caller.projectRef;
  if (other) mayRead(hub, caller.projectRef, r);
  const where = other ? other.title : "this bot";
  const found = get(hub.db, r, name, version);
  if (!found) {
    const names = list(hub.db, r)
      .slice(0, 20)
      .map((a) => (other ? `${bot}/${a.name}` : a.name));
    const fix =
      names.length === 0
        ? `${other ? other.title : "This bot"} has no artifacts yet.`
        : `${other ? `The newest artifacts of ${other.title}` : "This bot's newest artifacts"}: ${names.join(", ")}.`;
    throw new ToolError(
      "not_found",
      version !== undefined ? `${name} has no version ${version} in ${where}.` : `No artifact ${name} in ${where}.`,
      fix,
    );
  }
  if (other) logRead(hub, caller, r, name, { artifact: name, version: found.artifact.version });
  const agent = caller.agent;
  if (!other && agent.kind === "task") hub.db.transaction((c) => saw(c, r, name, agent.taskId, found.artifact.version));
  const { content, truncated } = cut(found.content, ARTIFACT_READ_CAP);
  return {
    name,
    artifact: found.artifact,
    content,
    ...(truncated ? { truncated: true } : {}),
    versions: versions(hub.db, r, name).map((v) => v.version),
    ...(other ? { bot: other.title } : {}),
  };
}
