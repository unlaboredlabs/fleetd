// A PR's changes: the files on the left, the diff on the right. Both lists draw only the rows on screen. Files come a
// page at a time as the list reaches them; each file's lines a page at a time as they scroll into view, then get
// their syntax colours. One column or side by side; a file folds from its header.
import { hostOf, HOSTS } from "../../../shared/gitHost";
import type { Virtualizer } from "@tanstack/react-virtual";
import { ChevronDown, MessageSquare, Plus } from "lucide-react";
import { createContext, useContext, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { refusedBy } from "../../src/data/queries";
import { useDataLayer, useToolPages, useToolQueries } from "../../src/data/react";
import type { ChangeThread, DiffLine, PrDiffOutput, PrFile } from "../../../shared/contracts";
import { Button, Text, Truncate, VirtualList, cx, renderTokens } from "../../ui";
import { diffInput, nextFiles } from "./ahead";
import { InlineComposer, ThreadCard } from "./ChangeThreads";
import { diffRows, fileRowIndex, hunkText, sidesOf, statusWords, targetRowIndex, type DiffMode, type DiffRow, type DraftAnchor, type Page, type Pages } from "./diffModel";
import { usePageTokens, type PageTokens } from "./tokens";
import { WithCode } from "./Bits";
import { stat } from "./words";
import s from "./prs.module.css";

// The layout is the reader's, kept while the app runs, so every PR opens the way the last one was read.
let lastMode: DiffMode = "unified";

/**
 * Pages of lines kept subscribed: the ones scrolled through last. A new commit refetches each subscribed page, so this
 * bounds that; a page dropped from it is read again from the cache when it is drawn again.
 */
const MAX_PAGES = 40;

interface Want {
  readonly path: string;
  readonly offset: number;
}

const pageObjects = new WeakMap<PrDiffOutput, Page>();
const pageOf = (path: string, offset: number, out: PrDiffOutput): Page => {
  let page = pageObjects.get(out);
  if (page === undefined) {
    page = { path, offset, headSha: out.headSha, lines: out.lines };
    pageObjects.set(out, page);
  }
  return page;
};

export interface DiffPaneProps {
  readonly repo: string;
  readonly number: number;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  /** GitHub wasn't reached, so an empty list means unknown rather than nothing changed. */
  readonly githubDown?: boolean;
  /** Whether the change has a web URL on the git host. */
  readonly hasHostUrl?: boolean;
  /** Inline and file-level threads to display inside the diff. */
  readonly threads?: readonly ChangeThread[] | undefined;
  /** Whether the user may post new line comments or reply/resolve threads. */
  readonly canComment?: boolean | undefined;
  /** Hub clock for relative comment timestamps. */
  readonly now?: number | undefined;
  /** Map of agent/task IDs to model display names for comment author fallback. */
  readonly models?: ReadonlyMap<string, string> | undefined;
  /** Jump to a specific file (and optional line) when navigated from Overview. */
  readonly focusTarget?: { readonly path: string; readonly line?: number | undefined } | null | undefined;
  readonly onFocusConsumed?: (() => void) | undefined;
}

type DiffFocusTarget = { readonly path: string; readonly line?: number | undefined } | null;

export function DiffPane({
  repo,
  number,
  additions,
  deletions,
  githubDown = false,
  hasHostUrl = true,
  threads,
  canComment = false,
  now,
  models,
  focusTarget = null,
  onFocusConsumed,
}: DiffPaneProps) {
  const layer = useDataLayer();
  const filesQuery = useToolPages("pr_files", { repo, number }, nextFiles);
  const { fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError } = filesQuery;
  const moreFailed = isFetchNextPageError && !isFetchingNextPage;
  const files = useMemo(() => filesQuery.data?.pages.flatMap((p) => p.files) ?? [], [filesQuery.data]);
  const total = filesQuery.data?.pages.at(-1)?.total ?? files.length;

  const [mode, setMode] = useState<DiffMode>(lastMode);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [wanted, setWanted] = useState<readonly Want[]>([]);
  const [selected, setSelected] = useState<number>();
  const [draftState, setDraftState] = useState<{ readonly key: string; readonly anchor: DraftAnchor } | null>(null);
  const [fallbackNow] = useState(() => Date.now());
  const clock = now ?? fallbackNow;
  const changeKey = `${repo}#${String(number)}`;
  const draft = draftState !== null && draftState.key === changeKey ? draftState.anchor : null;

  const [prevFocus, setPrevFocus] = useState<DiffFocusTarget>(null);
  if (focusTarget !== prevFocus) {
    setPrevFocus(focusTarget);
    if (focusTarget !== null) {
      if (folded.has(focusTarget.path)) {
        const next = new Set(folded);
        next.delete(focusTarget.path);
        setFolded(next);
      }
      const fileIndex = files.findIndex((f) => f.path === focusTarget.path);
      if (fileIndex !== -1) setSelected(fileIndex);
    }
  }

  const openThreadsByFile = useMemo(() => {
    const counts = new Map<string, number>();
    if (threads === undefined) return counts;
    for (const t of threads) {
      if (t.path === undefined || t.resolved !== undefined) continue;
      counts.set(t.path, (counts.get(t.path) ?? 0) + 1);
    }
    return counts;
  }, [threads]);

  const inputs = useMemo(() => wanted.map((w) => diffInput({ repo, number }, w.path, w.offset)), [wanted, repo, number]);
  const results = useToolQueries("pr_diff", inputs);
  // A new answer for any page changes this, and only that rebuilds the rows.
  const loadedKey = results.map((r) => `${r.dataUpdatedAt}:${r.status}`).join(",");
  const { pages, failed } = useMemo(() => {
    const pages: Map<string, Map<number, Page>> = new Map();
    const failed = new Set<string>();
    results.forEach((r, i) => {
      const w = wanted[i];
      if (w === undefined) return;
      if (r.data !== undefined) {
        let byOffset = pages.get(w.path);
        if (byOffset === undefined) {
          byOffset = new Map();
          pages.set(w.path, byOffset);
        }
        byOffset.set(w.offset, pageOf(w.path, w.offset, r.data));
      } else if (r.isError) failed.add(`${w.path}\u0000${w.offset}`);
    });
    const loaded: Pages = pages;
    return { pages: loaded, failed };
    // `results` is a new array every render; its answers are what `loadedKey` says.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedKey, wanted]);

  const host = hostOf(repo).name;
  const rows = useMemo(
    () => diffRows({ files, total, pages, mode, folded, host, hasHostUrl, threads, draft }),
    [files, total, pages, mode, folded, host, hasHostUrl, threads, draft],
  );
  const headers = useMemo(() => fileRowIndex(rows), [rows]);

  const addComment = useCallback((anchor: DraftAnchor) => setDraftState({ key: changeKey, anchor }), [changeKey]);
  const closeDraft = useCallback(() => setDraftState(null), []);

  const want = useCallback((path: string, offset: number) => {
    setWanted((w) => (w.some((x) => x.path === path && x.offset === offset) ? w : [...w, { path, offset }].slice(-MAX_PAGES)));
  }, []);
  // Read through a ref, so `retry` keeps one identity and the rows' memo holds.
  const latest = useRef({ wanted, results });
  useEffect(() => {
    latest.current = { wanted, results };
  });
  const retry = useCallback((path: string, offset: number) => {
    const { wanted: w, results: r } = latest.current;
    void r[w.findIndex((x) => x.path === path && x.offset === offset)]?.refetch();
  }, []);
  const toggle = useCallback((path: string) => {
    setFolded((f) => {
      const next = new Set(f);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }, []);
  // After one that failed, only Retry asks again.
  const more = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError]);
  const moreAgain = useCallback(() => void fetchNextPage(), [fetchNextPage]);

  const diff = useRef<Virtualizer<HTMLDivElement, Element> | null>(null);
  const jump = (file: number) => {
    setSelected(file);
    const at = headers.get(file);
    if (at !== undefined) diff.current?.scrollToIndex(at, { align: "start" });
  };

  useEffect(() => {
    if (focusTarget === null) return;
    if (folded.has(focusTarget.path)) return;
    const idx = targetRowIndex(rows, focusTarget.path, focusTarget.line);
    if (idx !== undefined) {
      diff.current?.scrollToIndex(idx, { align: "start" });
      onFocusConsumed?.();
    }
  }, [focusTarget, folded, rows, onFocusConsumed]);

  const switchMode = () => {
    const next = mode === "unified" ? "split" : "unified";
    lastMode = next;
    setMode(next);
  };

  // The workspace's own no is said as it comes (GitHub isn't connected, say): it is still asked again behind it, and the
  // files take the note's place when they come.
  const refused = refusedBy(filesQuery.failureReason);
  const again = async () => {
    // Now, not at the end of the wait before the next try behind it.
    await layer.queryClient.cancelQueries({ queryKey: layer.toolQuery("pr_files", { repo, number }).queryKey, exact: true });
    await filesQuery.refetch();
  };
  if ((filesQuery.isError || refused !== undefined) && files.length === 0) {
    return (
      <div className={s.paneNote} role="alert" data-screen="prs.changes.error">
        <Text tone="quiet">Couldn’t load the changed files.</Text>
        <Button onClick={() => void again()}>Retry</Button>
        {refused === undefined ? null : (
          <Text size="xs" tone="quiet" className={s.why}>
            <WithCode text={refused.message} />
          </Text>
        )}
      </div>
    );
  }
  if (filesQuery.data === undefined) {
    return (
      <div className={s.paneNote} aria-busy="true">
        <Text tone="quiet">Loading the changes…</Text>
      </div>
    );
  }
  if (total === 0) {
    return (
      <div className={s.paneNote}>
        <Text tone="quiet">{githubDown ? `The changed files aren’t known: ${host} wasn’t reached.` : "No files changed."}</Text>
      </div>
    );
  }

  return (
    <div className={s.changes} data-diff-mode={mode}>
      <div className={s.changesBar}>
        <Text size="xs" tone="quiet" tabular>
          {total === 1 ? "1 file" : `${total} files`}
          {additions !== undefined && deletions !== undefined ? (
            <>
              {" · "}
              <span className={s.add}>+{stat(additions)}</span> <span className={s.del}>−{stat(deletions)}</span>
            </>
          ) : null}
        </Text>
        <Button variant="quiet" onClick={switchMode} aria-label={mode === "unified" ? "Show side by side" : "Show in one column"}>
          {mode === "unified" ? "Side by side" : "One column"}
        </Button>
      </div>
      <div className={s.changesBody}>
        <nav className={s.fileList} aria-label="Changed files" data-text="code">
          <VirtualList
            items={files}
            getKey={(f, i) => `${i}\u0000${f.path}`}
            estimateSize={28}
            renderItem={(f, i) => (
              <FileItem
                f={f}
                current={selected === i}
                commentCount={openThreadsByFile.get(f.path) ?? 0}
                onPick={() => jump(i)}
                onEnd={i === files.length - 1 ? more : undefined}
              />
            )}
            aria-label="Changed files"
          />
        </nav>
        <div className={s.diff} data-text="code" aria-busy={results.some((r) => r.isPending && r.fetchStatus === "fetching") ? "true" : undefined}>
          <DiffHost value={host}>
            <VirtualList
              items={rows}
              getKey={(r) => r.key}
              estimateSize={(r) => (r.kind === "thread" ? 110 : r.kind === "composer" ? 130 : 20)}
              overscan={40}
              virtualizerRef={diff}
              role="presentation"
              renderItem={(r) => (
                <Row
                  row={r}
                  mode={mode}
                  repo={repo}
                  number={number}
                  canComment={canComment}
                  now={clock}
                  models={models}
                  want={want}
                  retry={retry}
                  failed={failed}
                  toggle={toggle}
                  more={more}
                  moreAgain={moreFailed ? moreAgain : undefined}
                  onAddComment={addComment}
                  onCloseDraft={closeDraft}
                />
              )}
              aria-label="Changes"
            />
          </DiffHost>
        </div>
      </div>
    </div>
  );
}

function FileItem({
  f,
  current,
  commentCount,
  onPick,
  onEnd,
}: {
  f: PrFile;
  current: boolean;
  commentCount: number;
  onPick: () => void;
  onEnd: (() => void) | undefined;
}) {
  // The last file listed asks for the next page of files once it is drawn.
  useEffect(() => onEnd?.(), [onEnd]);
  const name = f.path.split("/").pop() ?? f.path;
  const dir = f.path.slice(0, f.path.length - name.length).replace(/\/$/u, "");
  return (
    <button type="button" className={cx(s.fileItem, current && s.fileCurrent)} onClick={onPick} aria-current={current ? "true" : undefined} title={f.path}>
      <span className={s.fileName}>
        <Truncate size="sm" expand="none">
          {name}
        </Truncate>
        {dir !== "" ? (
          <Truncate size="xs" tone="quiet" expand="none">
            {dir}
          </Truncate>
        ) : null}
      </span>
      {commentCount > 0 ? (
        <span className={s.fileCommentCount} aria-label={commentCount === 1 ? "1 open comment" : `${String(commentCount)} open comments`}>
          <MessageSquare aria-hidden />
          {commentCount}
        </span>
      ) : null}
      <span className={s.fileStat}>
        <span className={s.add}>+{stat(f.additions)}</span>
        <span className={s.del}>−{stat(f.deletions)}</span>
      </span>
    </button>
  );
}

interface RowProps {
  readonly row: DiffRow;
  readonly mode: DiffMode;
  readonly repo: string;
  readonly number: number;
  readonly canComment: boolean;
  readonly now: number;
  readonly models?: ReadonlyMap<string, string> | undefined;
  readonly want: (path: string, offset: number) => void;
  readonly retry: (path: string, offset: number) => void;
  readonly failed: ReadonlySet<string>;
  readonly toggle: (path: string) => void;
  readonly more: () => void;
  /** Asks for the next page of files again, once it failed. */
  readonly moreAgain: (() => void) | undefined;
  readonly onAddComment: (anchor: DraftAnchor) => void;
  readonly onCloseDraft: () => void;
}

const Row = memo(function Row({
  row,
  mode,
  repo,
  number,
  canComment,
  now,
  models,
  want,
  retry,
  failed,
  toggle,
  more,
  moreAgain,
  onAddComment,
  onCloseDraft,
}: RowProps): ReactNode {
  switch (row.kind) {
    case "file":
      return <FileHeader f={row.f} open={row.open} toggle={toggle} />;
    case "hunk":
      return <HunkRow line={row.line} />;
    case "line":
      return <LineRow page={row.page} line={row.line} onAddComment={canComment ? onAddComment : undefined} />;
    case "pair":
      return <PairRow page={row.page} left={row.left} right={row.right} onAddComment={canComment ? onAddComment : undefined} />;
    case "thread":
      return <ThreadCard repo={repo} number={number} thread={row.thread} canComment={canComment} now={now} models={models} inline />;
    case "composer":
      return (
        <InlineComposer
          repo={repo}
          number={number}
          headSha={row.anchor.headSha}
          path={row.anchor.path}
          line={row.anchor.line}
          side={row.anchor.side}
          onCancel={onCloseDraft}
          onPosted={onCloseDraft}
        />
      );
    case "pending":
      return <Pending path={row.path} offset={row.offset} first={row.first} failed={failed.has(`${row.path}\u0000${row.offset}`)} want={want} retry={retry} split={mode === "split"} />;
    case "note":
      return (
        <div className={s.note}>
          <Text size="sm" tone="quiet">
            {row.text}
          </Text>
        </div>
      );
    case "more":
      return <More left={row.left} more={more} again={moreAgain} />;
  }
});

/** A file's header: its path, what happened to it, and its line counts; pressed, it folds. Also a chat diff block's. */
export function FileHeader({ f, open, toggle }: { f: PrFile; open: boolean; toggle: (path: string) => void }) {
  const words = statusWords(f);
  return (
    <button type="button" className={s.fileHead} aria-expanded={open} onClick={() => toggle(f.path)}>
      <ChevronDown aria-hidden />
      <span className={s.filePath}>
        <Truncate mono size="sm" expand="none">
          {f.path}
        </Truncate>
      </span>
      {words !== "" ? (
        <span className={s.fileWords}>
          <Truncate size="xs" tone="quiet" expand="none">
            {words}
          </Truncate>
        </span>
      ) : null}
      <span className={s.fileStat}>
        <span className={s.add}>+{stat(f.additions)}</span>
        <span className={s.del}>−{stat(f.deletions)}</span>
      </span>
    </button>
  );
}

/** A hunk's start: "Line 120 · fn main". */
export function HunkRow({ line }: { line: DiffLine }) {
  return (
    <div className={s.hunk}>
      <Truncate size="xs" tone="quiet" expand="none">
        {hunkText(line)}
      </Truncate>
    </div>
  );
}

const mark = (l: DiffLine | null) => (l === null ? "" : l.kind === "add" ? "+" : l.kind === "del" ? "−" : "");
const tone = (l: DiffLine | null) => (l === null ? s.empty : l.kind === "add" ? s.isAdd : l.kind === "del" ? s.isDel : undefined);

const DiffHost = createContext<string>(HOSTS.github.name);

function Cut() {
  return <span className={s.cut}> … cut, open on {useContext(DiffHost)} for the whole line</span>;
}

function Code({
  page,
  line,
  side,
  tokens: passedTokens,
  sides: passedSides,
}: {
  page: Page;
  line: DiffLine;
  side: "old" | "new";
  tokens?: PageTokens | undefined;
  sides?: ReturnType<typeof sidesOf> | undefined;
}) {
  const hasPassed = passedSides !== undefined;
  const subscribed = usePageTokens(page);
  const tokens = hasPassed ? passedTokens : subscribed;
  const sideTokens = tokens === undefined ? undefined : side === "old" ? tokens.old : tokens.new;
  const resolvedSides = sideTokens == null ? undefined : (passedSides ?? sidesOf(page));
  const at = resolvedSides === undefined ? undefined : (side === "old" ? resolvedSides.oldIndex : resolvedSides.newIndex).get(line);
  const toks = at === undefined ? undefined : sideTokens?.[at];
  return (
    <>
      {toks === undefined ? line.text : renderTokens(toks)}
      {line.cut === true ? <Cut /> : null}
    </>
  );
}

/** One line of a unified diff, coloured once its page is highlighted. Also a chat diff block's. */
export function LineRow({
  page,
  line,
  tokens,
  sides,
  onAddComment,
}: {
  page: Page;
  line: DiffLine;
  tokens?: PageTokens | undefined;
  sides?: ReturnType<typeof sidesOf> | undefined;
  onAddComment?: ((anchor: DraftAnchor) => void) | undefined;
}) {
  const side = line.kind === "del" ? "old" : "new";
  if (sides !== undefined) {
    const sideTokens = tokens === undefined ? undefined : side === "old" ? tokens.old : tokens.new;
    const at = sideTokens == null ? undefined : (side === "old" ? sides.oldIndex : sides.newIndex).get(line);
    const toks = at === undefined ? undefined : sideTokens?.[at];
    return (
      <div className={cx(s.line, s.unified)}>
        <span className={cx(s.num, tone(line))}>{line.old ?? ""}</span>
        <span className={cx(s.num, tone(line))}>{line.new ?? ""}</span>
        <span className={cx(s.mark, tone(line))}>{mark(line)}</span>
        <span className={cx(s.code, tone(line))}>
          {toks === undefined ? line.text : renderTokens(toks)}
          {line.cut === true ? <Cut /> : null}
        </span>
      </div>
    );
  }
  const commentLine = side === "old" ? line.old : (line.new ?? line.old);
  return (
    <div className={cx(s.line, s.unified)}>
      <span className={cx(s.num, onAddComment !== undefined && commentLine !== undefined && s.numCell, tone(line))}>
        {onAddComment !== undefined && commentLine !== undefined ? (
          <button
            type="button"
            className={s.commentAdd}
            aria-label={`Comment on line ${String(commentLine)}`}
            onClick={() => onAddComment({ headSha: page.headSha, path: page.path, line: commentLine, side })}
          >
            <Plus aria-hidden />
          </button>
        ) : null}
        {line.old ?? ""}
      </span>
      <span className={cx(s.num, tone(line))}>{line.new ?? ""}</span>
      <span className={cx(s.mark, tone(line))}>{mark(line)}</span>
      <span className={cx(s.code, tone(line))}>
        <Code page={page} line={line} side={side} />
      </span>
    </div>
  );
}

function PairRow({
  page,
  left,
  right,
  onAddComment,
}: {
  page: Page;
  left: DiffLine | null;
  right: DiffLine | null;
  onAddComment?: ((anchor: DraftAnchor) => void) | undefined;
}) {
  return (
    <div className={cx(s.line, s.split)}>
      <span className={cx(s.num, onAddComment !== undefined && left?.old !== undefined && s.numCell, tone(left))}>
        {onAddComment !== undefined && left?.old !== undefined ? (
          <button
            type="button"
            className={s.commentAdd}
            aria-label={`Comment on old line ${String(left.old)}`}
            onClick={() => onAddComment({ headSha: page.headSha, path: page.path, line: left.old as number, side: "old" })}
          >
            <Plus aria-hidden />
          </button>
        ) : null}
        {left?.old ?? ""}
      </span>
      <span className={cx(s.mark, tone(left))}>{mark(left)}</span>
      <span className={cx(s.code, s.splitLeft, tone(left))}>{left ? <Code page={page} line={left} side="old" /> : null}</span>
      <span className={cx(s.num, onAddComment !== undefined && right?.new !== undefined && s.numCell, tone(right))}>
        {onAddComment !== undefined && right?.new !== undefined ? (
          <button
            type="button"
            className={s.commentAdd}
            aria-label={`Comment on line ${String(right.new)}`}
            onClick={() => onAddComment({ headSha: page.headSha, path: page.path, line: right.new as number, side: "new" })}
          >
            <Plus aria-hidden />
          </button>
        ) : null}
        {right?.new ?? ""}
      </span>
      <span className={cx(s.mark, tone(right))}>{mark(right)}</span>
      <span className={cx(s.code, tone(right))}>{right ? <Code page={page} line={right} side="new" /> : null}</span>
    </div>
  );
}

/** A line still to load: one empty line high, so nothing moves when it lands. Drawing it asks for its page. */
function Pending({ path, offset, first, failed, want, retry, split }: { path: string; offset: number; first: boolean; failed: boolean; want: RowProps["want"]; retry: RowProps["retry"]; split: boolean }) {
  useEffect(() => want(path, offset), [want, path, offset]);
  if (failed && first) {
    return (
      <div className={s.note} role="alert">
        <Text size="sm" tone="quiet">
          Couldn’t load these lines.
        </Text>
        <Button variant="quiet" onClick={() => retry(path, offset)}>
          Retry
        </Button>
      </div>
    );
  }
  return <div className={cx(s.line, split ? s.split : s.unified, s.pending)} aria-hidden />;
}

function More({ left, more, again }: { left: number; more: () => void; again: (() => void) | undefined }) {
  useEffect(() => more(), [more]);
  if (again !== undefined) {
    return (
      <div className={s.note} role="alert">
        <Text size="sm" tone="quiet">
          {left === 1 ? "Couldn’t load 1 more file." : `Couldn’t load ${left} more files.`}
        </Text>
        <Button variant="quiet" onClick={again}>
          Retry
        </Button>
      </div>
    );
  }
  return (
    <div className={s.note} aria-busy="true">
      <Text size="sm" tone="quiet">
        {left === 1 ? "Loading 1 more file…" : `Loading ${left} more files…`}
      </Text>
    </div>
  );
}

