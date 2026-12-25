// `workspace_find`: a person's search over every bot they may read at once, for the apps' search box: the messages, the
// reports by their newest version and the files by theirs that hold every word, each by its title or name and its words.
// Those holding the words in a row lead, and among equals those of the bot the person has open.
// Messages come from the chats' own index (chat/find.ts), reports and files from theirs (docs.ts). A bot on a machine
// the caller may not read, an archived one and one being deleted are in no answer: the bots are picked first, and every
// row found is read back from the bot it is in.
import type { Database } from "bun:sqlite";
import type { ArtifactFormat, AttachmentMime, ChatFindHit, ChatMessage, ProjectRef, WorkspaceFindFile, WorkspaceFindInput, WorkspaceFindOutput, WorkspaceFindReport } from "../../shared/contracts.ts";
import { readable } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { findAcross } from "../chat/find.ts";
import { parseWords, phraseOf, type Term } from "../chat/find_rules.ts";
import { hitOf } from "../chat/tools.ts";
import { mimeOf } from "../intake/mime.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { docLine, titleMarks } from "./doc_rules.ts";
import { catchUp, stillIndexing } from "./docs.ts";

const LIMIT = 6;

const keyOf = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** The bots a search of the caller's covers, each on a machine they may read, neither archived nor being deleted; and the others shown. */
function botsOf(hub: Hub, caller: Caller): { bots: Map<string, ProjectRef>; away: ProjectRef[] } {
  const archived = new Set(
    hub.db.conn
      .query<{ key: string }, []>("SELECT machine_id || '/' || project_id AS key FROM project_settings WHERE archived_ms IS NOT NULL")
      .all()
      .map((r) => r.key),
  );
  const bots = new Map<string, ProjectRef>();
  const away: ProjectRef[] = [];
  for (const { machineId, projectId } of store(hub).projectsShown()) {
    const ref = { machineId, projectId };
    if (!archived.has(keyOf(ref)) && readable(caller, machineId)) bots.set(keyOf(ref), ref);
    else away.push(ref);
  }
  return { bots, away };
}

/** The MATCH of every term, each in the title or the text, or in the title alone. Tokens are letters and numbers only. */
const matchOf = (terms: Term[], title: boolean) => terms.map((t) => `${title ? "title : " : ""}"${t.tokens.join(" ")}"${t.prefix ? "*" : ""}`).join(" AND ");

/** What one search is in: the bots it covers, as JSON of their keys too, and the open bot's key ("" for none). */
type Scope = { bots: Map<string, ProjectRef>; keys: string; near: string; limit: number };

/**
 * `sql`'s rows, those with the words in a row first, and among those and the rest a title match before any other; `line`
 * is the words' place in the row's text. ?1 the match, ?2 the bots, ?3 the limit, ?4 the open bot, whose rows lead.
 */
function bestFirst<T extends { id: number }>(conn: Database, sql: string, terms: Term[], { keys, near, limit }: Scope): (T & { line: ReturnType<typeof docLine> })[] {
  const query = conn.query<T, [string, string, number, string]>(sql);
  const phrase = phraseOf(terms);
  const rows = new Map<number, { row: T; exact: boolean }>();
  for (const words of phrase ? [[phrase], terms] : [terms]) {
    for (const title of [true, false]) {
      if (rows.size >= limit) break;
      for (const row of query.all(matchOf(words, title), keys, limit, near)) if (rows.size < limit && !rows.has(row.id)) rows.set(row.id, { row, exact: words !== terms });
    }
  }
  return [...rows.values()].map(({ row, exact }) => {
    const text = textOf(conn, row.id);
    return { ...row, line: (exact ? docLine(text, [phrase!]) : undefined) ?? docLine(text, terms) };
  });
}

const textOf = (conn: Database, id: number) => conn.query<{ text: string }, [number]>("SELECT text FROM doc_find WHERE rowid = ?").get(id)?.text ?? "";

type ReportRow = { id: number; project: string; name: string; version: number; title: string; format: string; at_ms: number };
/**
 * A report by the version the index holds, which is its newest but for the moment after a publish. The index leads, and
 * the reports themselves, each as long as it is, are read for the few that are shown.
 */
const REPORTS = `SELECT d.*, v.title, v.format FROM (
    SELECT d.id, d.project, d.name, d.version, d.at_ms
    FROM doc_find f CROSS JOIN doc_find_rows d ON d.id = f.rowid
    WHERE doc_find MATCH ?1 AND d.file_n IS NULL AND d.project IN (SELECT value FROM json_each(?2))
      AND EXISTS (SELECT 1 FROM artifact_versions v WHERE v.machine_id = substr(d.project, 1, instr(d.project, '/') - 1)
        AND v.project_id = substr(d.project, instr(d.project, '/') + 1) AND v.name = d.name AND v.version = d.version)
    ORDER BY d.project = ?4 DESC, d.at_ms DESC, d.id DESC LIMIT ?3
  ) d JOIN artifact_versions v ON v.machine_id = substr(d.project, 1, instr(d.project, '/') - 1)
    AND v.project_id = substr(d.project, instr(d.project, '/') + 1) AND v.name = d.name AND v.version = d.version
  ORDER BY d.project = ?4 DESC, d.at_ms DESC, d.id DESC`;

type FileRow = { id: number; n: number; project: string; name: string; mime: string; bytes: number; created_ms: number };
/** A file the bot shows, by its newest version: a corrected file's old words find nothing. */
const FILES = `SELECT * FROM (
    SELECT d.id, a.n, a.name, a.mime, a.bytes, a.created_ms, COALESCE(a.version_of, a.n) AS family,
      COALESCE(a.project, (SELECT w.machine_id || '/' || w.project_id FROM workstreams w WHERE w.n = CAST(substr(a.workstream_id, 2) AS INTEGER))) AS project
    FROM doc_find f CROSS JOIN doc_find_rows d ON d.id = f.rowid CROSS JOIN attachments a ON a.n = d.file_n
    WHERE doc_find MATCH ?1 AND (a.project IS NOT NULL OR a.workstream_id IS NOT NULL)
  ) f WHERE f.project IN (SELECT value FROM json_each(?2))
    AND NOT EXISTS (SELECT 1 FROM attachments b WHERE b.version_of = f.family AND b.n > f.n AND b.project = f.project)
  ORDER BY f.project = ?4 DESC, f.created_ms DESC, f.n DESC LIMIT ?3`;

function reports(conn: Database, terms: Term[], scope: Scope): WorkspaceFindReport[] {
  return bestFirst<ReportRow>(conn, REPORTS, terms, scope).map(({ line, ...r }) => {
    const title = r.title || "Untitled";
    return {
      projectRef: scope.bots.get(r.project)!,
      name: r.name,
      version: r.version,
      title,
      titleMarks: titleMarks(title, terms),
      format: (r.format === "html" ? "html" : "md") satisfies ArtifactFormat,
      at: isoMs(r.at_ms),
      ...(line ? { line } : {}),
    };
  });
}

function files(conn: Database, terms: Term[], scope: Scope): WorkspaceFindFile[] {
  return bestFirst<FileRow>(conn, FILES, terms, scope).flatMap(({ line, ...r }) => {
    const mime: AttachmentMime | undefined = mimeOf(r.mime);
    if (!mime) return [];
    return [
      {
        projectRef: scope.bots.get(r.project)!,
        file: { attachmentId: `F${r.n}`, name: r.name, mime, bytes: r.bytes, at: isoMs(r.created_ms) },
        nameMarks: titleMarks(r.name, terms),
        ...(line ? { line } : {}),
      },
    ];
  });
}

/** A message's hit, its line where the words are in a row when they are. */
function lineOf(m: ChatMessage, phrase: Term | undefined, terms: Term[]): ChatFindHit {
  const exact = phrase && hitOf(m, [phrase]);
  return exact && exact.marks.length > 0 ? exact : hitOf(m, terms);
}

export function workspaceFind(hub: Hub, caller: Caller, input: WorkspaceFindInput): WorkspaceFindOutput {
  const terms = parseWords(input.words);
  const { bots, away } = botsOf(hub, caller);
  if (terms.length === 0 || bots.size === 0) return { messages: [], reports: [], files: [] };
  const limit = input.limit ?? LIMIT;
  const conn = hub.db.conn;
  const near = input.near && bots.get(keyOf(input.near));
  const scope: Scope = { bots, keys: JSON.stringify([...bots.keys()]), near: near ? keyOf(near) : "", limit };
  const found = findAcross(conn, { bots: [...bots.values()], away, near }, terms, limit);
  const phrase = phraseOf(terms);
  const indexing = found.indexing === true || stillIndexing(hub);
  if (stillIndexing(hub)) void catchUp(hub);
  return {
    messages: found.messages.map((m) => ({ projectRef: m.projectRef, hit: lineOf(m, phrase, terms) })),
    reports: reports(conn, terms, scope),
    files: files(conn, terms, scope),
    ...(indexing ? { indexing: true as const } : {}),
  };
}

export function register(tools: Registry): void {
  tools.add("workspace_find", (hub, caller, input) => workspaceFind(hub, caller, input));
}
