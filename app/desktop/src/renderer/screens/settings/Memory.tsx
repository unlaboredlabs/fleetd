// Memory, as the plain text files the hub keeps (D212): a project's MEMORY.md and the topic files it lists, on its
// Memory, which only its sessions get; your own memory, on You › Your memory, which only the agents of
// work you start read, and only you edit. The lead writes with `remember`; here a person reads
// each file as a list of entries (one card per line, with where and when the lead
// remembered it when the hub knows, and on a bot's, who taught it), edits or deletes one (its buttons, or its right-click
// menu), and undoes a delete from its toast. A bot's change that loosens what asks or merges, from someone who isn't an
// admin, waits on top until an admin keeps it or not. "Edit as text" is the whole file in a textarea. Every change is the file's new text through
// memory_set, a human key's write.
import { ChevronDown, ChevronRight, MessageSquareText, Pencil, Trash2 } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { clockFormat } from "../../../shared/clock";
import type { ChatMessage, MemoryChange, MemoryFile, MemoryHeld, MemoryNote, MemorySetInput, ProjectRef } from "../../../shared/contracts";
import { Button, ContextMenu, ContextMenuItem, cx, Field, Input, Text, Textarea, toast, Tooltip } from "../../ui";
import { useActable, useToolQuery } from "../../src/data/react";
import { projectRefOf, scopeKey, type Draft, type Scope } from "./editor";
import { errorText, useHubCall, useLive, useRefetch, useShown } from "./hub";
import { NOT_SAVED, useKept, useKeptKeys, useKeptText, useUnsaved } from "./kept";
import {
  authorWord,
  capState,
  fileName,
  lineMatches,
  memoryLines,
  noteRoute,
  projectCapState,
  restoreLine,
  withLine,
  type CapState,
  type MemoryLine,
} from "./memoryModel";
import { RefreshedBody, RefreshedChanges, RememberedUndo, tidied } from "../chat/Remembered";
import { useHref } from "../shell/navigation";
import { sameProject } from "../shell/routes";
import { useBotLocked } from "./botAdmin";
import { ListDetail } from "./ListDetail";
import { DangerButton, GroupNote, SettingsList, SettingsListRow, SettingsSection, useProjects } from "./parts";
import m from "./Memory.module.css";
import s from "./settings.module.css";

const when = (at: string) => clockFormat(undefined, { month: "short", day: "numeric" }).format(new Date(at));

/** The files of one project, for its cap across them all. */
interface ProjectFiles {
  readonly files: ReadonlyArray<MemoryFile>;
  readonly cap: number;
}

/** Which file a write goes to: memory_set's input without the text. */
type Target = Omit<MemorySetInput, "text">;

/** Where what you typed over a file is kept (kept.ts). */
const keptKey = (t: Target): string => `memory/${t.projectRef ? scopeKey({ kind: "project", ref: t.projectRef }) : "user"}/${fileName(t)}`;

/** `files`, one person's or bot's, with an empty one for each topic deleted while you had something unsaved over it: what
 *  you typed is still there to copy, save or drop. `core` is where their always-read file is kept. */
function withDeleted(files: ReadonlyArray<MemoryFile>, core: Target, keys: ReadonlyArray<string>, coreCap: number): ReadonlyArray<MemoryFile> {
  const key = keptKey(core);
  const folder = key.slice(0, -fileName(core).length);
  const names = keys.filter((k) => k.startsWith(folder)).map((k) => k.slice(folder.length).replace(/#lines$/u, ""));
  const lost = [...new Set(names)].filter((name) => folder + name !== key && !files.some((f) => fileName(f) === name));
  const cap = files.find((f) => f.topic !== undefined)?.cap ?? coreCap;
  return [...files, ...lost.map((name): MemoryFile => ({ scope: core.scope, topic: name.replace(/\.md$/u, ""), text: "", chars: 0, cap, notes: [] }))];
}

/** Memory, on a project's Memory: the project's own files. Yours is on You › Your memory. */
export function Memory({ project }: { project: Scope | null }) {
  const live = useLive();
  const shown = useShown();
  const [query, setQuery] = useState("");
  // The topic open as its own page in this one's place (ListDetail.tsx), keeping the search for the way back.
  const [opened, setOpened] = useState<string | null>(null);
  const ref = project ? projectRefOf(project) : undefined;
  const read = useToolQuery("memory_get", ref ? { projectRef: ref } : {}, { enabled: live });
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const unsaved = useUnsaved();
  const keptKeys = useKeptKeys();

  const save = (input: MemorySetInput) => hubCall("memory_set", input).then(() => refetch(["memory_get"]));
  // A file's text as the hub has it now, not as last shown: what an undo puts its entry back into.
  const reread = async (t: Target): Promise<string> => {
    const now = await hubCall("memory_get", t.projectRef ? { projectRef: t.projectRef } : {});
    const name = fileName(t);
    return now.files?.find((f) => fileName(f) === name)?.text ?? "";
  };

  const head = "What the lead remembers about this bot. Edit or delete anything that's wrong.";
  if (!shown) {
    return (
      <SettingsSection title="Memory" reveal="memory" hint={head}>
        <GroupNote>Not connected. Connect to a workspace to see what its leads remember.</GroupNote>
      </SettingsSection>
    );
  }

  const d = read.data;
  const files = ref && d?.files ? withDeleted(d.files, { scope: "project", projectRef: ref }, keptKeys, d.files.find((f) => f.topic === undefined)?.cap ?? 0) : [];
  const searching = query.trim() !== "";
  const matches = (f: MemoryFile) => memoryLines(f).filter((l) => l.kind === "entry" && lineMatches(l, query)).length;
  const hits = files.reduce((n, f) => n + matches(f), 0);
  const total = ref && d?.files ? projectCapState(files, null, d.projectCap ?? 0) : null;
  const group = (f: MemoryFile, target: Target, project: ProjectFiles, bare: boolean) => (
    <MemoryGroup
      key={keptKey(target)}
      kept={keptKey(target)}
      label={f.topic ?? "Always on"}
      help={f.topic ? "Read when needed." : "Always read."}
      name={fileName(target)}
      file={f}
      // A topic's own page shows all of it: the search that led there is not on it.
      query={bare ? "" : query}
      project={project}
      onSave={(text) => save({ ...target, text })}
      reread={() => reread(target)}
      deletable={target.topic !== undefined}
      bare={bare}
    />
  );
  const core = files.find((f) => f.topic === undefined);
  const topics = files.filter((f) => f.topic !== undefined);
  const cap = { files, cap: d?.projectCap ?? 0 };
  const openedFile = topics.find((f) => f.topic === opened);
  return (
    <>
      <SettingsSection
        title="Memory"
        reveal="memory"
        hint={head}
        intro={total ? <CapMeter state={total} label="This bot's memory" compact /> : undefined}
        aside={
          <div className={m.tools}>
            <Input type="search" aria-label="Search memory" placeholder="Search entries" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
        }
        bare
      >
        {read.isLoadingError ? <FileError read={read} /> : null}
        {searching && d && hits === 0 ? (
          <div role="status">
            <Text size="sm" tone="quiet">
              No entry has “{query.trim()}”.
            </Text>
          </div>
        ) : null}
        {ref && core ? group(core, projectTarget(ref, core), cap, false) : null}
      </SettingsSection>
      {ref && topics.length > 0 ? (
        <SettingsSection title="Topics" hint="Each is read only when its work comes up.">
          <SettingsList label="Topics">
            {topics.map((f) => {
              const topic = f.topic as string;
              const found = searching ? matches(f) : 0;
              const count = memoryLines(f).filter((l) => l.kind === "entry").length;
              return (
                <SettingsListRow
                  key={topic}
                  name={topic}
                  label={topic}
                  meta={searching ? plural(found, "match", "matches") : plural(count, "line")}
                  state={unsaved(keptKey(projectTarget(ref, f))) ? NOT_SAVED : undefined}
                  open={{ onClick: () => setOpened(topic) }}
                  data={{ "data-memory-topic": topic }}
                />
              );
            })}
          </SettingsList>
        </SettingsSection>
      ) : null}
      {(() => {
        const projectChanges = (d?.changes ?? []).filter((c) => c.remembered?.scope !== "user");
        return ref && projectChanges.length > 0 ? <RecentChanges changes={projectChanges} onUndone={() => refetch(["memory_get"])} /> : null;
      })()}
      <ListDetail
        back="Memory"
        onBack={() => setOpened(null)}
        detail={ref && openedFile ? { title: opened ?? "", screen: "settings.memory.topic", children: group(openedFile, projectTarget(ref, openedFile), cap, true) } : null}
      />
    </>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${String(n)} ${n === 1 ? one : many}`;

/**
 * On top of a bot's Memory, while any wait: its memory changes held for an admin's OK, where the chat's
 * "Waiting for an admin's OK" line leads (Review). Reads memory_get as the Memory part below does: one call.
 */
export function HeldMemory({ project }: { project: Scope | null }) {
  const live = useLive();
  const ref = project ? projectRefOf(project) : undefined;
  const read = useToolQuery("memory_get", ref ? { projectRef: ref } : {}, { enabled: live && ref !== undefined });
  const held = read.data?.held ?? [];
  return ref && held.length > 0 ? <HeldLines project={ref} held={held} /> : null;
}

/**
 * You › Your memory: how you work, as the leads remember it. The agents of work you start read its core every turn and
 * open a topic when its work comes up; only you edit it (memory_set at user scope writes the caller's own). On top, the
 * last tidy's "Memory refreshed" line with its Undo; then the core; then each topic, a row that opens in place. On a
 * hub with no people it is the hub's one user.md.
 */
export function YourMemory() {
  const live = useLive();
  const shown = useShown();
  const read = useToolQuery("memory_get", {}, { enabled: live });
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const unsaved = useUnsaved();
  const keptKeys = useKeptKeys();
  const [query, setQuery] = useState("");
  // The topic open as its own page in this one's place (ListDetail.tsx).
  const [opened, setOpened] = useState<string | null>(null);
  const topics = read.data ? withDeleted(read.data.userFiles ?? [], { scope: "user" }, keptKeys, read.data.user.cap) : [];
  const openedFile = topics.find((f) => f.topic === opened);
  const tidy = read.data?.tidied;
  const tidyRun = read.data?.tidyRun;
  const searching = query.trim() !== "";
  if (!shown) {
    return (
      <SettingsSection>
        <GroupNote>Not connected. Connect to a workspace to see what its leads remember about you.</GroupNote>
      </SettingsSection>
    );
  }
  return (
    <>
      {read.isLoadingError ? (
        <SettingsSection bare>
          <FileError read={read} />
        </SettingsSection>
      ) : null}
      {tidyRun?.state === "failed" ? (
        <SettingsSection bare data={{ "data-memory-tidy-failed": "" }}>
          <GroupNote tone="danger">{`Your memory's last cleanup didn't run: ${tidyRun.why ?? "it failed"}`}</GroupNote>
        </SettingsSection>
      ) : null}
      {tidy?.memoryRefreshed ? (
        <SettingsSection bare data={{ "data-memory-tidied": "" }}>
          <RefreshedChanges
            project={tidy.projectRef}
            message={tidy}
            refreshed={tidy.memoryRefreshed}
            at={when(tidy.createdAt)}
            onUndone={() => refetch(["memory_get"])}
          />
        </SettingsSection>
      ) : null}
      <MemoryGroup
        kept={keptKey({ scope: "user" })}
        bare
        label="Your memory"
        help=""
        name="your memory"
        file={read.data?.user}
        query={query}
        search={<Input type="search" aria-label="Search your memory" placeholder="Search entries" value={query} onChange={(e) => setQuery(e.target.value)} />}
        onSave={(text) => hubCall("memory_set", { scope: "user", text }).then(() => refetch(["memory_get"]))}
        reread={() => hubCall("memory_get", {}).then((now) => now.user.text)}
        deletable={false}
      />
      {topics.length > 0 ? (
        <SettingsSection title="Topics">
          <SettingsList label="Topics">
            {topics.map((f) => {
              const topic = f.topic as string;
              const found = searching ? memoryLines(f).filter((l) => l.kind === "entry" && lineMatches(l, query)).length : 0;
              return (
                <SettingsListRow
                  key={topic}
                  name={topic}
                  label={topic}
                  {...(searching ? { meta: plural(found, "match", "matches") } : {})}
                  state={unsaved(keptKey({ scope: "user", topic })) ? NOT_SAVED : undefined}
                  open={{ onClick: () => setOpened(topic) }}
                  data={{ "data-memory-topic": topic }}
                />
              );
            })}
          </SettingsList>
        </SettingsSection>
      ) : null}
      {(() => {
        const rest = (read.data?.changes ?? []).filter((c) => c.messageId !== tidy?.messageId && (c.remembered?.scope === "user" || c.memoryRefreshed !== undefined));
        return rest.length > 0 ? <RecentChanges changes={rest} onUndone={() => refetch(["memory_get"])} /> : null;
      })()}
      <ListDetail
        back="Memory"
        onBack={() => setOpened(null)}
        detail={
          openedFile === undefined || opened === null
            ? null
            : {
                title: opened,
                screen: "settings.your-memory.topic",
                children: (
                  <MemoryGroup
                    key={opened}
                    kept={keptKey({ scope: "user", topic: opened })}
                    bare
                    label={opened}
                    help=""
                    name={`${opened}.md`}
                    file={openedFile}
                    query=""
                    onSave={(text) => hubCall("memory_set", { scope: "user", topic: opened, text }).then(() => refetch(["memory_get"]))}
                    reread={() => hubCall("memory_get", {}).then((now) => now.userFiles?.find((u) => u.topic === opened)?.text ?? "")}
                    deletable
                  />
                ),
              }
        }
      />
    </>
  );
}

function FileError({ read }: { read: { isLoadingError: boolean; error: unknown; refetch: () => unknown } }) {
  return (
    <div className={s.inline}>
      <Text tone="danger">{errorText(read.error)}</Text>
      <Button onClick={() => void read.refetch()}>Try again</Button>
    </div>
  );
}

const projectTarget = (projectRef: ProjectRef, f: MemoryFile): Target => ({ scope: "project", projectRef, ...(f.topic ? { topic: f.topic } : {}) });

/** A file's length against its cap, as a bar and in words; `compact`, a small bar at its section's line, the words on hover. */
function CapMeter({ state, label, changed, inGroup, compact }: { state: CapState; label: string; changed?: string | undefined; inGroup?: boolean; compact?: boolean }) {
  const fill = state.cap > 0 ? Math.min(100, (state.chars / state.cap) * 100) : 0;
  if (compact === true) {
    // At the head of its file's group: a short bar, then its words; when it changed is the hover.
    return (
      <span className={m.meterCompact} data-cap-meter="" title={changed ? `Changed ${when(changed)}` : undefined}>
        <span className={m.track} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={state.cap} aria-valuenow={state.chars} aria-valuetext={state.line}>
          <span className={m.fill} data-over={state.over || undefined} style={{ width: `${String(Math.max(fill, 2))}%` }} />
        </span>
        <Text size="xs" tone={state.over ? "danger" : "quiet"}>
          {state.line}
        </Text>
      </span>
    );
  }
  return (
    <div className={inGroup === true ? `${m.meter} ${m.inGroup}` : m.meter}>
      <div className={m.track} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={state.cap} aria-valuenow={state.chars} aria-valuetext={state.line}>
        <div className={m.fill} data-over={state.over || undefined} style={{ width: `${String(fill)}%` }} />
      </div>
      <Text size="xs" tone={state.over ? "danger" : "quiet"}>
        {state.line}
        {changed ? ` · changed ${when(changed)}` : ""}
      </Text>
    </div>
  );
}

let undoSeq = 0;

/** Entries a long file shows before Show all. */
const FOLD = 6;

/** The lines up to and with the `n`th entry, headings over them included. */
function firstEntries(lines: ReadonlyArray<MemoryLine>, n: number): MemoryLine[] {
  const out: MemoryLine[] = [];
  let entries = 0;
  for (const l of lines) {
    if (entries === n) break;
    out.push(l);
    if (l.kind === "entry") entries += 1;
  }
  return out;
}

/** One file: its entries as cards under a search, or the whole text to edit. */
function MemoryGroup(props: {
  /** The key what you typed here is kept under until it is saved. */
  kept: string;
  label: string;
  help: string;
  name: string;
  /** Undefined while loading. */
  file: MemoryFile | undefined;
  query: string;
  project?: ProjectFiles;
  onSave: (text: string) => Promise<void>;
  /** The file's text on the hub now. */
  reread: () => Promise<string>;
  /** A topic file, which Edit as text can delete whole. */
  deletable: boolean;
  /** The page's one file, which the page already names: no label of its own, only Edit as text. */
  bare?: boolean;
  /** Where a search for the file lands. */
  part?: string;
  /** The page's search, beside Edit as text, when this file is all the page searches. */
  search?: ReactNode;
}) {
  const { file, name } = props;
  // What you typed and haven't saved: over the whole file, and over each line.
  const [whole] = useKept<Draft>(props.kept);
  const [typed, setTyped] = useKept<ReadonlyArray<TypedLine>>(`${props.kept}#lines`);
  const typeLine = (line: MemoryLine, text: string | null) =>
    setTyped((was) => {
      const next = [...(was ?? []).filter((x) => x.line.raw !== line.raw), ...(text === null ? [] : [{ line, text }])];
      return next.length === 0 ? null : next;
    });
  const [asText, setAsText] = useState(whole !== null);
  // Lines deleted from this text, hidden until the hub's newer text arrives.
  const [gone, setGone] = useState<{ text: string; raws: ReadonlyArray<string> }>({ text: "", raws: [] });
  const text = file?.text ?? "";
  const lines = (file ? memoryLines(file) : []).filter(
    (l) => !(gone.text === text && gone.raws.includes(l.raw)),
  );
  const searching = props.query.trim() !== "";
  // A line you left half edited may be past the fold.
  const [all, setAll] = useState(typed !== null);
  const matched = searching ? lines.filter((l) => l.kind === "entry" && lineMatches(l, props.query)) : lines;
  // A long file shows its first entries and how many more there are; a search shows every match.
  const entries = matched.filter((l) => l.kind === "entry").length;
  const folds = !searching && entries > FOLD + 2;
  const shown = folds && !all ? firstEntries(matched, FOLD) : matched;
  // Lines you were editing that are no longer in the file: what you typed stays, to copy or cancel.
  const strays = file === undefined ? [] : (typed ?? []).filter((x) => !lines.some((l) => l.raw === x.line.raw)).map((x) => x.line);

  // The project's cap is checked with this file's new text in place of its old.
  // A person's own memory is never refused for size (a tidy trims it), so its cap never blocks a save.
  const capOf = (next: string): CapState[] => file?.scope === "user" ? [] : [
    capState(next, file?.cap ?? 0),
    ...(props.project ? [projectCapState(props.project.files, { name, text: next }, props.project.cap)] : []),
  ];

  // Writes to this file one at a time, each built from the hub's text read just before it, never from the text last
  // shown: two quick deletes, or an edit right after a save, then each apply to what the one before wrote, and a line
  // the lead added since the last read stays.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const write = (change: (now: string) => string): Promise<void> => {
    return inTurn(async () => {
      const now = await props.reread();
      const next = change(now);
      if (next !== now) await props.onSave(next);
    });
  };
  const inTurn = <T,>(work: () => Promise<T>): Promise<T> => {
    const run = queue.current.then(work);
    queue.current = run.catch(() => undefined);
    return run;
  };
  // The whole file as typed, in turn with the cards' writes, but never over a change made since it was opened: that
  // answers the file as it is now, with nothing written.
  const writeWhole = (draft: Draft): Promise<string | null> =>
    inTurn(async () => {
      const now = await props.reread();
      if (now !== draft.from && now !== draft.text) return now;
      await props.onSave(draft.text);
      return null;
    });

  const undo = (line: MemoryLine, key: string) =>
    write((now) => restoreLine(now, line)).then(
      () => {
        // Put back, the file can read exactly as it did before the delete: stop hiding the line, or it stays hidden.
        setGone((g) => ({ ...g, raws: g.raws.filter((r) => r !== line.raw) }));
        toast({ key, title: `Put back in ${name}`, tone: "success" });
      },
      (e: unknown) => toast({ key, title: "Couldn't put it back", description: errorText(e), tone: "danger" }),
    );
  const remove = async (line: MemoryLine) => {
    await write((now) => withLine(now, name, line, null));
    setGone((g) => ({ text, raws: [...(g.text === text ? g.raws : []), line.raw] }));
    const key = `memory-undo-${String(++undoSeq)}`;
    toast({ key, title: `Deleted from ${name}`, description: line.text, action: { label: "Undo", onClick: () => void undo(line, key) } });
  };

  return (
    <SettingsSection
      title={props.label}
      part={props.part}
      intro={file && !asText ? <CapMeter state={capState(text, file.cap)} label={`How full ${name} is`} changed={file.updatedAt} compact /> : undefined}
      hint={
        props.bare === true ? undefined : (
          <>
            <span data-text="code">{name}</span>
            {` · ${props.help}`}
          </>
        )
      }
      aside={
        <div className={m.tools}>
          {props.search}
          <Button variant="ghost" size="sm" disabled={file === undefined} onClick={() => setAsText(!asText)}>
            {asText ? "Show entries" : "Edit as text"}
          </Button>
        </div>
      }
      bare={asText}
    >
      {asText ? (
        <FileEditor
          kept={props.kept}
          label={`All of ${name}`}
          file={file}
          {...(props.project ? { project: props.project } : {})}
          onSave={writeWhole}
          {...(props.deletable ? { onDelete: () => write(() => "").then(() => setTyped(() => null)) } : {})}
        />
      ) : (
        <>
          {file === undefined ? (
            <GroupNote>Loading…</GroupNote>
          ) : lines.length + strays.length === 0 ? (
            <GroupNote>Nothing remembered yet.</GroupNote>
          ) : shown.length + strays.length === 0 ? (
            <GroupNote>No entry here matches.</GroupNote>
          ) : (
            <ul className={m.entries} aria-label={`Entries of ${name}`}>
              {[...strays, ...shown].map((line) =>
                line.kind === "heading" ? (
                  <li key={`${String(line.at)}:${line.raw}`} className={m.heading}>
                    <Text size="xs" strong tone="quiet">
                      {line.text}
                    </Text>
                  </li>
                ) : (
                  <EntryCard
                    key={`${String(line.at)}:${line.raw}`}
                    line={line}
                    name={name}
                    typed={typed?.find((x) => x.line.raw === line.raw)?.text ?? null}
                    onType={(next) => typeLine(line, next)}
                    capOf={(next) => capOf(withLine(text, name, line, next))}
                    onSave={(next) => write((now) => withLine(now, name, line, next))}
                    onDelete={() => remove(line)}
                  />
                ),
              )}
              {folds ? (
                <li className={m.more}>
                  <Button variant="link" size="sm" aria-expanded={all} onClick={() => setAll(!all)}>
                    {all ? "Show fewer" : `Show all ${String(entries)}`}
                  </Button>
                </li>
              ) : null}
            </ul>
          )}
        </>
      )}
    </SettingsSection>
  );
}

/** What you typed over a line and haven't saved. */
interface TypedLine {
  readonly line: MemoryLine;
  readonly text: string;
}

/** One remembered line: what it says, where it came from, and its edit and delete. */
function EntryCard(props: {
  line: MemoryLine;
  name: string;
  /** What you typed over it and haven't saved, null while it reads as kept. */
  typed: string | null;
  onType: (next: string | null) => void;
  /** The caps with this entry reading `next`; throws when the entry is no longer in the file. */
  capOf: (next: string) => CapState[];
  onSave: (next: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const { line } = props;
  const [editing, setEditing] = useState(false);
  const draft = props.typed ?? (editing ? line.text : null);
  const close = () => {
    setEditing(false);
    props.onType(null);
  };
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"saving" | "deleting" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = (kind: "saving" | "deleting", work: () => Promise<void>, after?: () => void) => {
    setBusy(kind);
    setError(null);
    work().then(
      () => {
        setBusy(null);
        after?.();
      },
      (e: unknown) => {
        setBusy(null);
        setError(errorText(e));
      },
    );
  };

  let caps: CapState[] = [];
  let gone: string | null = null;
  if (draft !== null) {
    try {
      caps = props.capOf(draft);
    } catch (e) {
      gone = errorText(e);
    }
  }
  const over = caps.find((c) => c.over);
  const blank = draft !== null && draft.trim() === "";
  const unchanged = draft !== null && draft.trim() === line.text;
  const canSave = draft !== null && !blank && !unchanged && !over && !gone && busy === null;
  const save = () => {
    if (canSave) run("saving", () => props.onSave(draft), close);
  };

  return (
    <li className={m.card} data-editing={draft !== null || undefined}>
      {draft === null ? (
        <>
          <ContextMenu
            disabled={busy !== null}
            menu={() => (
              <>
                <ContextMenuItem icon={<Pencil />} onSelect={() => setEditing(true)}>
                  Edit
                </ContextMenuItem>
                <ContextMenuItem icon={<Trash2 />} danger onSelect={() => run("deleting", props.onDelete)}>
                  Delete
                </ContextMenuItem>
              </>
            )}
          >
            <div className={m.cardBody}>
              {/* One line until opened: a long memory scans as a list. Open, its whole words and who taught it. */}
              <Disclosure open={open} label={line.text} onToggle={() => setOpen(!open)} />
              <div className={m.entryText}>
                <Text className={open ? undefined : m.oneLine}>{line.text}</Text>
                {line.by !== undefined && open ? (
                  <Text size="xs" tone="quiet" className={m.author}>
                    From {line.by}
                  </Text>
                ) : null}
              </div>
              {line.by !== undefined && line.by !== "the lead" && !open ? (
                <Text size="xs" tone="quiet" className={m.byline}>
                  {line.by}
                </Text>
              ) : null}
              <div className={m.cardActions}>
                {line.note ? <Source note={line.note} /> : null}
                <Tooltip content="Edit">
                  <Button variant="quiet" size="sm" iconOnly aria-label={`Edit “${line.text}”`} disabled={busy !== null} onClick={() => setEditing(true)}>
                    <Pencil aria-hidden />
                  </Button>
                </Tooltip>
                <Tooltip content="Delete">
                  <Button variant="quiet" size="sm" iconOnly aria-label={`Delete “${line.text}”`} disabled={busy !== null} onClick={() => run("deleting", props.onDelete)}>
                    <Trash2 aria-hidden />
                  </Button>
                </Tooltip>
              </div>
            </div>
          </ContextMenu>
        </>
      ) : (
        <div className={s.stack}>
          <Textarea
            aria-label={`Edit the entry in ${props.name}`}
            value={draft}
            minRows={1}
            maxRows={8}
            autoFocus
            onChange={(e) => {
              setEditing(true);
              props.onType(e.target.value === line.text ? null : e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                save();
              } else if (e.key === "Escape") {
                e.preventDefault();
                close();
                setError(null);
              }
            }}
          />
          {over ? (
            <Text size="xs" tone="danger">
              {over.line}. Over the limit: shorten this or cut another entry.
            </Text>
          ) : null}
          <div className={s.actions}>
            <Button variant="primary" size="sm" disabled={!canSave} onClick={save}>
              {busy === "saving" ? "Saving…" : "Save"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                close();
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
      <div role="status">
        {gone || error ? (
          <Text size="xs" tone="danger">
            {gone ?? error}
          </Text>
        ) : busy === "deleting" ? (
          <Text size="xs" tone="quiet">
            Deleting…
          </Text>
        ) : null}
      </div>
    </li>
  );
}

/**
 * A bot's changes that wait for an admin's OK, as they loosen what asks or merges: each with who taught it, and for an
 * owner or admin Keep (written to memory then) and Don't keep, and Keep all while two or more wait. A member sees them
 * waiting, with no buttons. Each reads as two lines until opened; past the first few, the rest fold under Show.
 */
function HeldLines({ project, held }: { project: ProjectRef; held: ReadonlyArray<MemoryHeld> }) {
  const locked = useBotLocked();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  // Kept on screen through a drop, one may be answered by now: none is again until the list is read again.
  const actable = useActable("memory_get", { projectRef: project });
  // Answered one at a time, in order; the first refusal stops the rest and says why.
  const answer = (hs: ReadonlyArray<MemoryHeld>, keep: boolean) => {
    setBusy(hs.length === 1 ? (hs[0]?.messageId ?? null) : "all");
    setError(null);
    hs.reduce<Promise<unknown>>((done, h) => done.then(() => hubCall("memory_hold_answer", { projectRef: project, messageId: h.messageId, keep })), Promise.resolve())
      .finally(() => refetch(["memory_get"]))
      .then(
        () => setBusy(null),
        (e: unknown) => {
          setBusy(null);
          setError(errorText(e));
        },
      );
  };
  const hint = locked
    ? "These would let the bot ask you less or merge more on its own, so an owner or admin has to approve them. Until then the bot uses its memory as it was."
    : "These would let the bot ask you less or merge more on its own. Nothing changes until you keep one.";
  const folds = held.length > HELD_FOLD + 2;
  const shown = folds && !all ? held.slice(0, HELD_FOLD) : held;
  return (
    <SettingsSection
      title="Waiting for an admin"
      reveal="memory-held"
      revealWhole
      hint={hint}
      intro={plural(held.length, "change")}
      aside={
        locked || held.length < 2 ? undefined : (
          <Button size="sm" variant="primary" disabled={!actable || busy !== null} onClick={() => answer(held, true)}>
            {busy === "all" ? "Keeping…" : `Keep all ${String(held.length)}`}
          </Button>
        )
      }
      data={{ "data-memory-held": "" }}
    >
      <ul className={m.entries} aria-label="Waiting for an admin">
        {shown.map((h) => (
          <HeldLine key={h.messageId} held={h} locked={locked} busy={!actable || busy !== null} onAnswer={(keep) => answer([h], keep)} />
        ))}
        {folds ? (
          <li className={m.more}>
            <Button variant="link" size="sm" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show ${String(held.length - HELD_FOLD)} more`}
            </Button>
          </li>
        ) : null}
      </ul>
      <div role="status">
        {error ? (
          <Text size="xs" tone="danger">
            {error}
          </Text>
        ) : null}
      </div>
    </SettingsSection>
  );
}

/** Held changes shown before the rest fold. */
const HELD_FOLD = 3;

/** One held change: its words and who taught it, two lines and one until opened, and Keep and Don't keep. */
function HeldLine({ held: h, locked, busy, onAnswer }: { held: MemoryHeld; locked: boolean; busy: boolean; onAnswer: (keep: boolean) => void }) {
  const [open, setOpen] = useState(false);
  // Closed, what it does in a word; open, the line it would replace in full.
  const replaces = h.replaced === undefined ? undefined : open ? `in place of “${h.replaced}”` : "rewrites a line";
  const detail = [`From ${authorWord(h)}`, h.forgotten === true ? "would take this out" : replaces, h.topic]
    .filter((w) => w !== undefined)
    .join(" · ");
  return (
    <li className={m.card}>
      <div className={m.cardBody}>
        <Disclosure open={open} label={h.text} onToggle={() => setOpen(!open)} />
        <div className={m.entryText}>
          <Text className={open ? undefined : m.twoLines}>{h.text}</Text>
          <Text size="xs" tone="quiet" className={open ? m.author : cx(m.author, m.oneLine)}>
            {detail}
          </Text>
        </div>
        {locked ? null : (
          <div className={m.heldActions}>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => onAnswer(true)}>
              Keep
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAnswer(false)}>
              Don't keep
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}

/**
 * The chevron at an entry's left edge, the one thing that opens or closes it: its words stay plain text, to select and
 * copy.
 */
function Disclosure({ open, label, onToggle }: { open: boolean; label: string; onToggle: () => void }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <button type="button" className={m.disclosure} aria-expanded={open} aria-label={`${open ? "Close" : "Open"} “${label}”`} onClick={onToggle}>
      <Chevron aria-hidden />
    </button>
  );
}

/** Recent memory changes shown before folding under "Show N more". */
const CHANGES_FOLD = 5;

const changeMessage = (c: MemoryChange): ChatMessage => ({
  messageId: c.messageId,
  projectRef: c.projectRef,
  seq: 0,
  author: "system",
  text: c.text,
  createdAt: c.createdAt,
  state: "final",
  ...(c.remembered !== undefined ? { remembered: c.remembered } : {}),
  ...(c.memoryRefreshed !== undefined ? { memoryRefreshed: c.memoryRefreshed } : {}),
});

/** One refreshed-memory row in Recent changes: left-aligned with a disclosure chevron and full per-item Undo body. */
function RefreshedChangeRow({ change, onUndone }: { change: MemoryChange; onUndone: () => void }) {
  const [open, setOpen] = useState(false);
  const refreshed = change.memoryRefreshed;
  if (refreshed === undefined) return null;
  const label = tidied(change.text, refreshed);
  return (
    <>
      <div className={m.cardBody}>
        <Disclosure open={open} label={label} onToggle={() => setOpen((o) => !o)} />
        <div className={m.entryText}>
          <Text size="sm">{label}</Text>
          <Text size="xs" tone="quiet">
            {when(change.createdAt)}
          </Text>
        </div>
      </div>
      {open ? <RefreshedBody project={change.projectRef} message={changeMessage(change)} refreshed={refreshed} onUndone={onUndone} /> : null}
    </>
  );
}

/** Recent remembered, forgotten, and refreshed memory changes with Undo right in Settings > Memory. */
function RecentChanges({ changes, onUndone }: { changes: ReadonlyArray<MemoryChange>; onUndone: () => void }) {
  const [all, setAll] = useState(false);
  const folds = changes.length > CHANGES_FOLD + 2;
  const shown = folds && !all ? changes.slice(0, CHANGES_FOLD) : changes;
  return (
    <SettingsSection title="Recent changes" hint="What the lead remembered, forgot, or tidied. Undo takes a change back." data={{ "data-memory-changes": "" }}>
      <ul className={m.entries} aria-label="Recent memory changes">
        {shown.map((c) => (
          <li key={c.messageId} className={m.card} data-memory-change={c.messageId}>
            {c.memoryRefreshed !== undefined ? (
              <RefreshedChangeRow change={c} onUndone={onUndone} />
            ) : (
              <div className={m.cardBody}>
                <div className={m.entryText}>
                  <Text size="sm">{c.text}</Text>
                  <Text size="xs" tone="quiet">
                    {when(c.createdAt)}
                  </Text>
                </div>
                <div className={m.heldActions}>
                  <RememberedUndo project={c.projectRef} message={changeMessage(c)} onUndone={onUndone} />
                </div>
              </div>
            )}
          </li>
        ))}
        {folds ? (
          <li className={m.more}>
            <Button variant="link" size="sm" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show ${String(changes.length - CHANGES_FOLD)} more`}
            </Button>
          </li>
        ) : null}
      </ul>
    </SettingsSection>
  );
}

/** Where an entry came from: when and which bot remembered it, opening its Activity tab. */
function Source({ note }: { note: MemoryNote }) {
  const href = useHref();
  const bot = useProjects()?.find((p) => sameProject(p, note.projectRef));
  if (!bot) return null;
  const words = `Remembered by the lead · ${when(note.at)} in ${bot.title}`;
  return (
    <Tooltip content={words}>
      <a className={m.source} href={href(noteRoute(note))} aria-label={words}>
        <MessageSquareText aria-hidden />
      </a>
    </Tooltip>
  );
}

/** What a save or delete of a file came to. */
interface Said {
  readonly tone: "quiet" | "warning" | "danger";
  readonly text: string;
}
const SAVED: Said = { tone: "quiet", text: "Saved. New sessions get it." };

/** One file as text: the whole of it to edit, its length against its cap, and Save; a cap refusal shows here. */
function FileEditor(props: {
  kept: string;
  label: string;
  /** Undefined while loading. */
  file: MemoryFile | undefined;
  project?: ProjectFiles;
  /** Answers null once saved, or the file as it is now when it changed since `draft` was opened: then nothing is. */
  onSave: (draft: Draft) => Promise<string | null>;
  onDelete?: () => Promise<void>;
}) {
  const { file } = props;
  const { draft, dirty, type, discard, settle, join } = useKeptText(props.kept, file?.text ?? "");
  const [busy, setBusy] = useState(false);
  const [echo, setEcho] = useState<Said | null>(null);
  const cap = capState(draft.text, file?.cap ?? 0);
  const total = props.project && file ? projectCapState(props.project.files, { name: fileName(file), text: draft.text }, props.project.cap) : null;
  const over = file?.scope !== "user" && (cap.over || (total?.over ?? false));
  const name = file ? fileName(file) : "";

  const run = (work: () => Promise<Said>) => {
    setBusy(true);
    setEcho(null);
    work().then(
      (said) => {
        setBusy(false);
        setEcho(said);
      },
      (e: unknown) => {
        setBusy(false);
        setEcho({ tone: "danger", text: errorText(e) });
      },
    );
  };

  const save = async () => {
    const now = await props.onSave(draft);
    if (now === null) {
      settle(draft.text);
      return SAVED;
    }
    if (!join(now)) return SAVED;
    return { tone: "warning", text: "Not saved yet: this file changed since you opened it. Those changes are now in the text with yours. Check it, then save again." } as const;
  };
  const remove = async () => {
    await props.onDelete?.();
    settle("");
    discard();
    return { tone: "quiet", text: "Deleted." } as const;
  };

  return (
    <div className={s.stack}>
      {/* The file exactly as kept, markdown included: a code view to the QA text rule. */}
      <div data-text="code">
        <Field label={props.label}>
          <Textarea
            value={draft.text}
            disabled={file === undefined}
            minRows={4}
            maxRows={20}
            placeholder={file === undefined ? "Loading…" : "Nothing remembered yet."}
            onChange={(e) => type(e.target.value)}
          />
        </Field>
      </div>
      <Text size="xs" tone={over ? "danger" : "quiet"}>
        {total ? `${cap.line}; ${total.line}` : cap.line}
        {over ? ". Over the limit: merge or cut entries before saving." : ""}
      </Text>
      {/* Save shows once there is a change to save. */}
      {dirty || busy || props.onDelete ? (
        <div className={s.actions}>
          {dirty || busy ? (
            <>
              <Button variant="primary" disabled={file === undefined || !dirty || over || busy} onClick={() => run(save)}>
                {busy ? "Saving…" : "Save"}
              </Button>
              <Button variant="ghost" disabled={!dirty} onClick={discard}>
                Discard changes
              </Button>
            </>
          ) : null}
          {props.onDelete ? (
            <DangerButton disabled={busy || file === undefined} onClick={() => run(remove)}>
              Delete {name}
            </DangerButton>
          ) : null}
        </div>
      ) : null}
      <div role="status">
        {echo ? (
          <Text size="xs" tone={echo.tone}>
            {echo.text}
          </Text>
        ) : null}
      </div>
    </div>
  );
}
