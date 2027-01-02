// Artifacts (the hub's hub/artifacts): the reports a lead or task publishes for the person,
// a Markdown or HTML document under a name in its project, each publish a version (the newest 50 of a name kept).
// Here: the chat's Artifacts tab (artifacts_list, artifact_get), and the two halves of the lead calls
// artifact_publish and artifact_read that need the rows and the store (`keepVersion`, `readVersion`). Who wires the
// lead calls adds what the hub's publish does around them: who the publisher is and the event.
//
// What the hub keeps that an instance doesn't: a version's content in its row. Here it is an object of the team
// (`artifacts/<sha256>`), and the row keeps its `object_sha256` and `size_bytes`.
// A version whose row holds its content (one imported from a hub) is read from the row. Nothing here waits on the store
// with a transaction open: a publish writes the content first and its row after (objects.ts, `putThen`), a read takes
// the row in a short transaction and the content with none.
//
// Two agents writing one report (the hub's `current` and `saw`): each task's last read or publish of a name is kept in
// `artifact_seen`, and a task's publish is refused while the name has a newer version than that one, so a version built
// from an older copy never drops another agent's sections. A first publish of a new name, and a lead's or a person's
// publish, are never refused.
import type { ArtifactFormat, ArtifactGetInput, ArtifactGetOutput, ArtifactsListInput, ArtifactsListOutput, ArtifactSummary, ArtifactVersion, ProjectRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { artifactPage, type ArtifactReadOptions } from "fleetd/shared/artifact_page";
import { internalError, ToolError } from "fleetd/shared/errors";
import { type Call, requireRole, type Service, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { ofChat } from "./attachments.ts";
import { keepReport, readReport } from "./doc_find.ts";
import { objects, type Objects, putThen } from "./objects.ts";

export const ARTIFACT_VERSIONS_KEPT = 50;
export const ARTIFACTS_LISTED = 500;

export const formatOfPath = (path: string): ArtifactFormat => (/\.html?$/i.test(path) ? "html" : "md");

/** Whitespace runs as one space, at most `cap` characters. */
const clip = (s: string, cap: number) => [...s.split(/\s+/u).filter(Boolean).join(" ")].slice(0, cap).join("");

const contentPath = (sha256: string) => ["artifacts", sha256];

type VersionRow = { version: string; title: string; format: string; by_name: string; at_ms: string; size: string };

const versionOf = (row: VersionRow): ArtifactVersion => ({
  version: Number(row.version),
  title: row.title || "Untitled",
  format: row.format === "html" ? "html" : "md",
  by: row.by_name || "someone",
  at: isoMs(Number(row.at_ms)),
  bytes: Number(row.size),
});

export type NewVersion = { title: string; format: ArtifactFormat; by: string; content: string; atMs: number };

/** The version of `name` task `taskId` last read or published: raised to `version`, never lowered by reading an older one. */
export async function saw(tx: Tx, r: ProjectRef, name: string, taskId: string, version: number): Promise<void> {
  await tx`insert into artifact_seen (machine_id, project_id, name, task_id, version)
    values (${r.machineId}, ${r.projectId}, ${name}, ${taskId}, ${version})
    on conflict (team_id, machine_id, project_id, name, task_id) do update set version = greatest(artifact_seen.version, excluded.version)`;
}

/**
 * Refuses task `taskId`'s publish of `name` when the name has a newer version than the one the task last read or
 * published: publishing would drop that version's sections. A name with no version yet is never refused.
 */
async function current(tx: Tx, r: ProjectRef, name: string, taskId: string): Promise<void> {
  const [newest] = await tx<{ version: string; by_name: string }[]>`
    select version, by_name from artifact_versions where machine_id = ${r.machineId} and project_id = ${r.projectId} and name = ${name}
    order by version desc limit 1`;
  if (!newest) return;
  const [row] = await tx<{ version: string }[]>`
    select version from artifact_seen where machine_id = ${r.machineId} and project_id = ${r.projectId} and name = ${name} and task_id = ${taskId}`;
  const seen = row === undefined ? undefined : Number(row.version);
  const version = Number(newest.version);
  if (seen !== undefined && seen >= version) return;
  const by = newest.by_name || "someone";
  throw new ToolError(
    "invalid",
    `Not published: ${name} has version ${version}, by ${by}, which you haven't read${seen === undefined ? "" : ` (you last saw version ${seen})`}. Publishing now would drop its sections.`,
    `Read it with artifact_read (name ${name}), merge its sections into yours, and publish again.`,
  );
}

/**
 * A new version of `name`, its content into the store first, then its row in a short transaction of its own, which
 * runs `before` first (the caller's checks and writes) and `after` with the version's number (what goes with it, a
 * chat card and an event); returns its number. Only the newest ARTIFACT_VERSIONS_KEPT stay. With `taskId`, a task's
 * publish: refused while the name has a version newer than the one that task last read or published, and that task has
 * seen the new one once it's kept.
 */
export async function keepVersion(
  service: Service,
  team: string,
  r: ProjectRef,
  name: string,
  v: NewVersion,
  around: { before?: (tx: Tx) => Promise<void>; after?: (tx: Tx, version: number) => Promise<void>; taskId?: string } = {},
): Promise<number> {
  const bytes = new TextEncoder().encode(v.content);
  const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  // What a search finds it by, kept with its row (./doc_find.ts).
  const title = clip(v.title, 120);
  const words = readReport({ title, format: v.format, content: v.content, atMs: v.atMs });
  const type = v.format === "html" ? "text/html; charset=utf-8" : "text/markdown; charset=utf-8";
  return putThen(service, team, [{ path: contentPath(sha), data: bytes, type, same: true }], async (tx) => {
    await around.before?.(tx);
    // The name's newest version, its row locked: two publishes of one name take numbers one after the other.
    await tx`select pg_advisory_xact_lock(hashtextextended(${`artifact ${team} ${r.machineId}/${r.projectId}/${name}`}, 0))`;
    const [last] = await tx<{ v: string | null }[]>`
      select max(version) as v from artifact_versions where machine_id = ${r.machineId} and project_id = ${r.projectId} and name = ${name}`;
    if (around.taskId !== undefined) await current(tx, r, name, around.taskId);
    const version = Number(last?.v ?? 0) + 1;
    await tx`insert into artifact_versions (machine_id, project_id, name, version, title, format, by_name, content, at_ms, sha256, bytes)
      values (${r.machineId}, ${r.projectId}, ${name}, ${version}, ${title}, ${v.format}, ${clip(v.by, 200)}, '', ${v.atMs}, ${sha}, ${bytes.length})`;
    const dropped = await tx<{ sha256: string | null }[]>`
      delete from artifact_versions where machine_id = ${r.machineId} and project_id = ${r.projectId} and name = ${name}
        and version <= ${version - ARTIFACT_VERSIONS_KEPT} returning sha256`;
    await forget(tx, objects(service, team, tx), dropped);
    await keepReport(tx, r, name, version, words);
    if (around.taskId !== undefined) await saw(tx, r, name, around.taskId, version);
    await around.after?.(tx, version);
    return version;
  });
}

/** Deletes the objects of versions that went, unless another version of the team still names them. */
async function forget(tx: Tx, store: Objects, dropped: { sha256: string | null }[]): Promise<void> {
  for (const sha of new Set(dropped.flatMap((d) => (d.sha256 ? [d.sha256] : [])))) {
    const [used] = await forEveryBot(tx, "a report's bytes stay while any bot's version has them", () => tx`select 1 from artifact_versions where sha256 = ${sha} limit 1`);
    if (!used) await store.drop(contentPath(sha));
  }
}

const COLUMNS = "version, title, format, by_name, at_ms, coalesce(bytes, octet_length(content)) as size";

/** The project's artifacts, each with its newest version, the newest published first. */
export async function list(tx: Tx, r: ProjectRef): Promise<ArtifactSummary[]> {
  const rows = await tx.unsafe<(VersionRow & { name: string })[]>(
    `select distinct on (name) name, ${COLUMNS} from artifact_versions where machine_id = $1 and project_id = $2 order by name, version desc`,
    [r.machineId, r.projectId],
  );
  return rows
    .sort((a, b) => Number(b.at_ms) - Number(a.at_ms) || Number(b.version) - Number(a.version) || (a.name < b.name ? 1 : -1))
    .slice(0, ARTIFACTS_LISTED)
    .map((row) => ({ name: row.name, newest: versionOf(row) }));
}

/** The artifact's versions, newest first, without their content. */
export async function versions(tx: Tx, r: ProjectRef, name: string): Promise<ArtifactVersion[]> {
  const rows = await tx.unsafe<VersionRow[]>(`select ${COLUMNS} from artifact_versions where machine_id = $1 and project_id = $2 and name = $3 order by version desc`, [
    r.machineId,
    r.projectId,
    name,
  ]);
  return rows.map(versionOf);
}

type Found = { artifact: ArtifactVersion; content: string; versions: ArtifactVersion[] };

/**
 * One version with its content (`version`, or the newest) and every version of the name: the rows in a short
 * transaction of the team, the content read from the store with none open.
 */
export async function getVersion(service: Service, team: string, r: ProjectRef, name: string, version?: number, preserveBOM = false): Promise<Found | undefined> {
  const read = await service.db.transaction(team, async (tx) => {
    const [row] = await tx.unsafe<(VersionRow & { content: string; sha256: string | null })[]>(
      `select ${COLUMNS}, content, sha256 from artifact_versions where machine_id = $1 and project_id = $2 and name = $3
       and ($4::bigint is null or version = $4::bigint) order by version desc limit 1`,
      [r.machineId, r.projectId, name, version ?? null],
    );
    return row ? { row, versions: await versions(tx, r, name) } : undefined;
  });
  if (!read) return undefined;
  const { row } = read;
  if (row.sha256 === null) return { artifact: versionOf(row), content: row.content, versions: read.versions };
  const bytes = await objects(service, team).get(contentPath(row.sha256));
  if (!bytes) {
    console.error("artifact content missing from the object store");
    throw internalError();
  }
  return { artifact: versionOf(row), content: new TextDecoder("utf-8", { ignoreBOM: preserveBOM }).decode(bytes), versions: read.versions };
}

/**
 * The lead call `artifact_read`'s answer: one of project `r`'s artifacts, `version` or the newest, as published.
 * `other` is set for another bot's than the caller's: its title, for the words of a refusal, and the `<bot>` the
 * caller wrote, which the refusal's list of its artifacts names them with, so a copy of one reads it.
 */
export async function readVersion(service: Service, team: string, r: ProjectRef, name: string, raw: ArtifactReadOptions, version?: number, other?: { title: string; bot: string }): Promise<Record<string, unknown>> {
  const byteExact = raw.save === true || raw.offset !== undefined || raw.length !== undefined;
  const found = await getVersion(service, team, r, name, version, byteExact);
  if (!found) {
    const names = (await service.db.transaction(team, (tx) => list(tx, r))).slice(0, 20).map((a) => a.name);
    const where = other === undefined ? "this bot" : other.title;
    const fix =
      other === undefined
        ? names.length === 0
          ? "This bot has no artifacts yet."
          : `This bot's newest artifacts: ${names.join(", ")}.`
        : names.length === 0
          ? `${other.title} has no artifacts yet.`
          : `The newest artifacts of ${other.title}: ${names.map((n) => `${other.bot}/${n}`).join(", ")}.`;
    throw new ToolError("not_found", version !== undefined ? `${name} has no version ${version} in ${where}.` : `No artifact ${name} in ${where}.`, fix);
  }
  return { name, artifact: found.artifact, ...artifactPage(found.content, raw), versions: found.versions.map((v) => v.version) };
}

export async function artifactsList({ tx, caller }: Call, input: ArtifactsListInput): Promise<ArtifactsListOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  const [artifacts, files] = await Promise.all([list(tx, r), ofChat(tx, r)]);
  return { artifacts, files, ...(artifacts.length >= ARTIFACTS_LISTED ? { truncated: true } : {}) };
}

export async function artifactGet({ caller, service, team }: Omit<Call, "tx">, input: ArtifactGetInput): Promise<ArtifactGetOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  const found = await getVersion(service, team, r, input.name, input.version);
  if (!found) {
    throw new ToolError(
      "not_found",
      input.version === undefined ? `No artifact ${input.name} here.` : `${input.name} has no version ${input.version}.`,
      "Pick one from the chat's Artifacts.",
    );
  }
  return { name: input.name, artifact: found.artifact, content: found.content, versions: found.versions };
}
