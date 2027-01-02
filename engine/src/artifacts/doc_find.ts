// The search of a workspace's reports and files (the hub's hub/find/docs.ts and tools.ts on SQLite FTS5), and the index
// it reads, `doc_find_words`: a report by its newest version, a file by
// the newest version its bot shows, each with its title and its words, split and folded as the hub's.
//
// How the index is kept: a publish writes its report's row in its own transaction (`keepReport`). A file's words are in
// the store, so its row is written by the job `artifacts.doc_find` once it is shown. The job compares the index with the
// team's reports and files (`STALE`, `GONE`) and writes the difference, so whatever else puts one there (an import, a
// move, an instance of the release before, everything from before the index) is caught up the same way. A search makes
// the same comparison: while anything is missing it answers `indexing` and queues the job.
//
// What a search answers never rests on the index alone: each row found is read back from the report or file it names, in
// the bot it is in, so one replaced or removed since finds nothing. The bots are the caller's to give: they are part of
// the match (`fleetd_doc_find_best`), never a filter on what was found.
import type { ArtifactFormat, AttachmentId, AttachmentMime, ProjectRef, WorkspaceFindFile, WorkspaceFindReport } from "fleetd/contracts";
import { phraseOf, type Term, tokensOf } from "fleetd/hub/chat/find_rules";
import { DOC_TEXT_MAX, docLine, fileText, hasText, reportText, titleMarks } from "fleetd/hub/find/doc_rules";
import { mimeOf } from "fleetd/hub/intake/mime";
import { isoMs } from "fleetd/hub/store/time";
import { failure, jobNow, outsideJob, type Service, together, type Tx } from "../area.ts";
import { LEXEME_BYTES, POSITION_MAX, POSITIONS, quoted, termsQuery } from "../chat/find.ts";
import { line } from "./attachments.ts";
import { objects } from "./objects.ts";

export const DOC_FIND_JOB = "artifacts.doc_find";
/** The reports and files one look of the job takes. */
export const DOC_BATCH = 20;
/** The looks one run of the job takes before it queues itself again, so a large team's first fill holds no place for long. */
const LOOKS = 10;
/** Rows found past the limit, for those the index holds an old version of. */
const SPARE = 10;
/** Of a vector's words, the bytes kept: Postgres refuses one past 1 MiB, words and their places together. */
const VECTOR_BYTES = 900_000;

type Kind = "report" | "file";
type Doc = { machine_id: string; project_id: string; kind: Kind; key: string; version: string };

/**
 * Every report's versions and every file's versions its bot shows, `and` this of each: a row of the index holds the
 * newest of its own (a file's `key` is its first version's number). A file placed in an order from before files named
 * their bot is found through the order.
 */
const shown = (and: (kind: Kind, key: string, version: string, machine: string, project: string) => string) => `
  select v.machine_id, v.project_id, 'report' as kind, v.name as key, v.version from artifact_versions v
    where ${and("report", "v.name", "v.version", "v.machine_id", "v.project_id")}
  union all
  select p.machine_id, p.project_id, 'file', coalesce(a.version_of, a.n)::text, a.n from attachments a
    join projects p on p.machine_id || '/' || p.project_id = a.project
    where a.project is not null and ${and("file", "coalesce(a.version_of, a.n)::text", "a.n", "p.machine_id", "p.project_id")}
  union all
  select w.machine_id, w.project_id, 'file', coalesce(a.version_of, a.n)::text, a.n from attachments a
    join workstreams w on a.workstream_id = 'W' || w.n
    where a.project is null and a.workstream_id is not null and ${and("file", "coalesce(a.version_of, a.n)::text", "a.n", "w.machine_id", "w.project_id")}`;
/** The versions newer than what the index holds of their report or file. */
const UNREAD = shown((kind, key, version, machine, project) => `not exists (select 1 from doc_find_words d
  where d.machine_id = ${machine} and d.project_id = ${project} and d.kind = '${kind}' and d.key = ${key} and d.version >= ${version})`);
/** The reports and files the index lacks, or holds an older version of, by their newest. */
const STALE = `select machine_id, project_id, kind, key, max(version) as version from (${UNREAD}) u group by 1, 2, 3, 4`;
/** Deletes the rows whose version is no more: a removed file's, a deleted bot's. */
const GONE = `delete from doc_find_words d where not exists (select 1 from (${shown(() => "true")}) l
  where l.machine_id = d.machine_id and l.project_id = d.project_id and l.kind = d.kind and l.key = d.key and l.version = d.version)`;

/** `title`'s words and `text`'s after them as a tsvector's text; its team's and kind's token is the statement's. */
export function docVector(title: string, text = ""): string {
  const at = new Map<string, Set<number>>();
  let position = 0;
  let bytes = 0;
  const add = (words: readonly string[]) => {
    for (const word of words) {
      // Past Postgres's last place they begin again, so a phrase deep in a long report is still one.
      const place = (position++ % (POSITION_MAX - 1)) + 1;
      let places = at.get(word);
      if (!places) {
        const length = Buffer.byteLength(word);
        if (length > LEXEME_BYTES || bytes + length + 8 > VECTOR_BYTES) continue;
        bytes += length + 8;
        at.set(word, (places = new Set()));
      }
      if (places.size >= POSITIONS || places.has(place) || bytes + 2 > VECTOR_BYTES) continue;
      bytes += 2;
      places.add(place);
    }
  };
  add(tokensOf(title));
  // No phrase runs from the title into the text.
  position++;
  add(tokensOf(text));
  return [...at].map(([word, places]) => `${quoted(word)}${places.size > 0 ? `:${[...places].join(",")}` : ""}`).join(" ");
}

type Read = { title: string; text: string; atMs: number; vector: string };
const read = (title: string, text: string, atMs: number): Read => ({ title, text, atMs, vector: docVector(title, text) });

/** Writes one row of the index, unless it holds a newer version already. */
async function put(tx: Tx, d: Pick<Doc, "machine_id" | "project_id" | "kind" | "key">, version: number, r: Read): Promise<void> {
  await tx`insert into doc_find_words (machine_id, project_id, kind, key, version, at_ms, title, text, titled, fts)
    values (${d.machine_id}, ${d.project_id}, ${d.kind}, ${d.key}, ${version}, ${r.atMs}, ${r.title}, ${r.text === "" ? null : r.text}, ${docVector(r.title)}::tsvector,
      ${r.vector}::tsvector || array_to_tsvector(array['~t' || (nullif(current_setting('fleetd.team', true), '')) || ${`/${d.kind}`}::text]))
    on conflict (team_id, machine_id, project_id, kind, key) do update
      set version = excluded.version, at_ms = excluded.at_ms, title = excluded.title, text = excluded.text, titled = excluded.titled, fts = excluded.fts
      where doc_find_words.version <= excluded.version`;
}

/** A report's words, read before the transaction that publishes it: a long one takes a while. */
export const readReport = (v: { title: string; format: ArtifactFormat; content: string; atMs: number }): Read =>
  read(v.title, reportText(v.format, v.content.replaceAll("\0", " ")), v.atMs);

/** Keeps the words of report `name`, just published as `version`, in its transaction. */
export async function keepReport(tx: Tx, r: ProjectRef, name: string, version: number, words: Read): Promise<void> {
  await put(tx, { machine_id: r.machineId, project_id: r.projectId, kind: "report", key: name }, version, words);
}

/** A file was shown in a chat, or copied to one: its words are read after this transaction. */
export const fileShown = (tx: Tx): Promise<void> => jobNow(tx, DOC_FIND_JOB, {});

/** Takes a removed file out of the index: `family` is its first version's number. */
export async function forgetFile(tx: Tx, r: ProjectRef, family: number): Promise<void> {
  await tx`delete from doc_find_words where machine_id = ${r.machineId} and project_id = ${r.projectId} and kind = 'file' and key = ${String(family)}`;
}

type ReportSource = { title: string; format: string; at_ms: string; content: string; sha256: string | null };
type FileSource = { name: string; mime: string; bytes: string; created_ms: string; sha256: string };

const reportSource = (tx: Tx, d: Doc) => tx<ReportSource[]>`select title, format, at_ms, content, sha256 from artifact_versions
  where machine_id = ${d.machine_id} and project_id = ${d.project_id} and name = ${d.key} and version = ${d.version}`;
const fileSource = (tx: Tx, d: Doc) => tx<FileSource[]>`select name, mime, bytes, created_ms, sha256 from attachments where n = ${d.version}`;

/** Reads what `d` names from the store, with no transaction open; undefined when it went meanwhile. One with no bytes there is found by its title. */
async function sourceOf(service: Service, team: string, d: Doc): Promise<Read | undefined> {
  const store = objects(service, team);
  if (d.kind === "report") {
    const [r] = await service.db.one(team, (tx) => reportSource(tx, d));
    if (!r) return undefined;
    const content = r.sha256 === null ? r.content : new TextDecoder().decode((await store.get(["artifacts", r.sha256])) ?? new Uint8Array(0));
    return readReport({ title: r.title, format: r.format === "html" ? "html" : "md", content, atMs: Number(r.at_ms) });
  }
  const [f] = await service.db.one(team, (tx) => fileSource(tx, d));
  if (!f) return undefined;
  const mime = f.mime as AttachmentMime;
  let text = "";
  if (hasText(mime)) {
    const path = ["attachments", f.sha256];
    // Of a table or a text, only what is kept is read.
    const plain = mime === "text/plain" || mime === "text/csv";
    const bytes = plain ? await store.slice(path, 0, DOC_TEXT_MAX * 4, Number(f.bytes)) : await store.get(path);
    if (bytes) text = await fileText(mime, bytes);
  }
  return read(f.name, text, Number(f.created_ms));
}

/** Writes `d`'s words if what they were read from is still there: removed meanwhile, or its bot deleted, it stays out. */
async function keep(tx: Tx, d: Doc, words: Read): Promise<void> {
  const there =
    d.kind === "report"
      ? await tx`select 1 from artifact_versions where machine_id = ${d.machine_id} and project_id = ${d.project_id} and name = ${d.key} and version = ${d.version} for key share`
      : await tx`select 1 from attachments where n = ${d.version} for key share`;
  if (there.length > 0) await put(tx, d, Number(d.version), words);
}

/**
 * The job: takes the rows that are no more out of the index, then reads what it lacks, the newest files first, one at a
 * time, so it never holds more than one file. It comes again while any is left.
 */
export const docFindJob = outsideJob(
  async ({ service, team }) => {
    const { db } = service;
    await db.transaction(team, (tx) => tx.unsafe(GONE));
    for (let look = 0; look < LOOKS; look++) {
      const left = await db.transaction(team, (tx) => tx.unsafe<Doc[]>(`${STALE} order by kind, version desc limit ${DOC_BATCH}`));
      for (const d of left) {
        const words = await sourceOf(service, team, d);
        if (!words) continue;
        await db.transaction(team, (tx) => keep(tx, d, words)).catch(async (error: unknown) => {
          // Words the database refuses never hold up the rest: that one is found by its title.
          console.error(`doc find: a ${d.kind}'s words not kept, its title alone: ${failure(error)}`);
          await db.transaction(team, (tx) => keep(tx, d, read(words.title, "", words.atMs)));
        });
      }
      if (left.length < DOC_BATCH) return;
    }
    await db.transaction(team, (tx) => jobNow(tx, DOC_FIND_JOB, {}));
  },
  // One at a time in a team: a second would read the same files again.
  { key: () => DOC_FIND_JOB },
);

/**
 * Whether the index lacks a report or a file of `bots`. The job that adds it is queued when it lacks any of the team's;
 * that another bot has one is not the caller's to know.
 * Only what the asker sees, counts too: another asker's search queues the job for what this one doesn't see, and the
 * job reads every bot's.
 */
async function lacking(tx: Tx, bots: unknown): Promise<boolean> {
  const [row] = await tx<{ any: boolean; mine: boolean }[]>`
    select count(*) > 0 as any, coalesce(bool_or(s.machine_id || '/' || s.project_id = any (${bots})), false) as mine
    from (${tx.unsafe(UNREAD)}) s`;
  if (row?.any) await jobNow(tx, DOC_FIND_JOB, {});
  return row?.mine === true;
}

type ReportHit = { machine_id: string; project_id: string; key: string; version: string; title: string; format: string; at_ms: string; text: string | null };
type FileHit = { machine_id: string; project_id: string; n: string; name: string; mime: string; bytes: string; created_ms: string; text: string | null };

/**
 * The reports and files of `bots` that hold every term in their title and words together, at most `limit` of each: those
 * holding them in a row first, then those whose title holds them all, then those of the bot `near`, then the newest.
 */
export async function findDocs(tx: Tx, team: string, bots: readonly ProjectRef[], near: ProjectRef | undefined, terms: Term[], limit: number): Promise<{ reports: WorkspaceFindReport[]; files: WorkspaceFindFile[]; indexing: boolean }> {
  const words = termsQuery(terms);
  if (bots.length === 0 || words.length === 0) return { reports: [], files: [], indexing: false };
  const keys = tx.array(bots.map((b) => `${b.machineId}/${b.projectId}`), "text");
  const phrase = phraseOf(terms);
  const exact = phrase ? termsQuery([phrase]).join("") : null;
  const found = (kind: Kind) =>
    tx`fleetd_doc_find_best(${keys}, ${near ? `${near.machineId}/${near.projectId}` : ""}::text, ${kind}::text, ${[quoted(`~t${team}/${kind}`), ...words].join(" & ")}::tsquery, ${exact}::tsquery, ${words.join(" & ")}::tsquery, ${limit + SPARE}::integer) with ordinality as f(machine_id, project_id, key, version, place)`;
  const text = (kind: Kind) => tx`(select d.text from doc_find_words d where d.machine_id = h.machine_id and d.project_id = h.project_id and d.kind = ${kind} and d.key = h.key)`;
  const [indexing, reports, files] = await together(
    lacking(tx, keys),
    tx<ReportHit[]>`select h.machine_id, h.project_id, h.key, h.version, h.title, h.format, h.at_ms, ${text("report")} as text from (
        select f.machine_id, f.project_id, f.key, f.version, f.place, v.title, v.format, v.at_ms from ${found("report")}
        join artifact_versions v on v.machine_id = f.machine_id and v.project_id = f.project_id and v.name = f.key and v.version = f.version
        where not exists (select 1 from artifact_versions b where b.machine_id = f.machine_id and b.project_id = f.project_id and b.name = f.key and b.version > f.version)
        order by f.place limit ${limit}) h order by h.place`,
    tx<FileHit[]>`select h.machine_id, h.project_id, h.n, h.name, h.mime, h.bytes, h.created_ms, ${text("file")} as text from (
        select f.machine_id, f.project_id, f.key, f.place, a.n, a.name, a.mime, a.bytes, a.created_ms from ${found("file")}
        join attachments a on a.n = f.version
        where (a.project = f.machine_id || '/' || f.project_id or (a.project is null and exists (
            select 1 from workstreams w where a.workstream_id = 'W' || w.n and w.machine_id = f.machine_id and w.project_id = f.project_id)))
          and not exists (select 1 from attachments b where b.version_of = f.key::bigint and b.n > a.n and b.project = f.machine_id || '/' || f.project_id)
        order by f.place limit ${limit}) h order by h.place`,
  );
  const lineOf = (words: string | null) => {
    const found = words === null ? undefined : ((phrase && docLine(words, [phrase])) ?? docLine(words, [...terms]));
    return found ? { line: found } : {};
  };
  return {
    reports: reports.map((r) => {
      const title = r.title || "Untitled";
      return {
        projectRef: { machineId: r.machine_id, projectId: r.project_id },
        name: r.key,
        version: Number(r.version),
        title,
        titleMarks: titleMarks(title, [...terms]),
        format: r.format === "html" ? "html" : "md",
        at: isoMs(Number(r.at_ms)),
        ...lineOf(r.text),
      };
    }),
    files: files.flatMap((r) => {
      const mime = mimeOf(r.mime);
      if (!mime) return [];
      return [
        {
          projectRef: { machineId: r.machine_id, projectId: r.project_id },
          file: { attachmentId: `F${r.n}` as AttachmentId, name: line(r.name), mime, bytes: Number(r.bytes), at: isoMs(Number(r.created_ms)) },
          nameMarks: titleMarks(line(r.name), [...terms]),
          ...lineOf(r.text),
        },
      ];
    }),
    indexing,
  };
}
