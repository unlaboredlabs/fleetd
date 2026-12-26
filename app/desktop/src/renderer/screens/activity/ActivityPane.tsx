// The panel's History: what happened in the project while the person was away, newest first. Above the feed one line:
// the way to the decisions (which open in the feed's place) and, at its end, what it shows: at first what was asked,
// decided, merged or failed; everything, or one kind of event, when chosen. One calm line per event (an icon, what happened, the quieter detail, its time) under its day's name, a
// divider under what came in since they last looked, and runs of one thing (a PR reviewed again and again) folded
// into one row that opens. A line
// that names an agent or a PR opens it in the panel. Older events load as the list nears its end; new ones stream in
// from the data layer's events (hooks.ts), so nothing here polls.
import {
  Ban,
  Bookmark,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleSlash,
  CircleX,
  Flag,
  Gauge,
  GitMerge,
  GitPullRequestArrow,
  Hand,
  Info,
  KeyRound,
  ListFilter,
  ListPlus,
  Lock,
  MessageSquareText,
  Play,
  Plug,
  Scale,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  TriangleAlert,
  Undo2,
  MessageSquare,
  type LucideIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { ChatMessage, MemoryChange } from "../../../shared/contracts";
import { useData, useDataLayer, useNotLive, useToolQuery } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { Button, Dot, EmptyState, Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, Text, toast, Tooltip, Truncate, VirtualList, cx } from "../../ui";
import { shortClock } from "../chat/format";
import { RefreshedBody } from "../chat/Remembered";
import { useNow } from "../live/clock";
import { CallError } from "../../src/data/queries";
import { useHref } from "../shell/navigation";
import { panelRoute, type PanelView, type ProjectKey } from "../shell/routes";
import { useDecisionCount } from "../decisions/DecisionsPane";
import { DmLog } from "../dms/DmLog";
import { useDmsServed } from "../dms/hooks";
import { PanelEmpty } from "../panel/folds";
import { useActivityFeed } from "./hooks";
import { DMS, KINDS, KIND_WORD, layout, type Icon, type Line, type Row, type Shown, type Tone } from "./model";
import { activitySeenOf, markActivitySeen } from "./seen";
import s from "./activity.module.css";

const ICON: Readonly<Record<Icon, LucideIcon>> = {
  started: Play,
  finished: CircleCheck,
  failed: CircleX,
  cancelled: CircleSlash,
  review: MessageSquareText,
  queued: GitPullRequestArrow,
  merged: GitMerge,
  sentBack: Undo2,
  refused: Ban,
  approval: Hand,
  secret: KeyRound,
  answered: ShieldCheck,
  denied: CircleSlash,
  order: ListPlus,
  orderDone: Flag,
  decision: Scale,
  warning: TriangleAlert,
  device: Smartphone,
  cap: Gauge,
  dm: MessageSquare,
  noWake: Ban,
  memory: Bookmark,
  setup: SlidersHorizontal,
  connection: Plug,
  vault: Lock,
  activity: Info,
};

const TONE: Readonly<Record<Tone, string>> = {
  "needs-you": "var(--warning)",
  failed: "var(--danger)",
  done: "var(--success)",
  quiet: "var(--faint)",
};

/** What History opens on. */
const OPENS: Shown = "highlights";
const shownWord = (shown: Shown): string => (shown === "highlights" ? "Highlights" : shown === "everything" ? "Everything" : KIND_WORD[shown]);

type Item = Row | { readonly t: "end"; readonly key: string };

export function ActivityPane({ project, view }: { project: ProjectKey; view?: PanelView }) {
  // A fresh feed per project (and per way in: the lead chat's DM count opens it on DMs): what it shows, its open runs
  // and the mark it read on opening.
  const dms = view?.tab === "activity" && view.dms === true;
  return <Feed key={`${projectKey(project)}${dms ? "#dms" : ""}`} project={project} dms={dms} />;
}

function Feed({ project, dms }: { project: ProjectKey; dms: boolean }) {
  const key = projectKey(project);
  const fresh = useData((st) => st.fresh);
  // A hub from before DMs has none to show, and no filter for them.
  const href = useHref();
  const dmsServed = useDmsServed();
  const [chosen, setShown] = useState<Shown>(dms ? DMS : OPENS);
  const shown = dmsServed || chosen !== DMS ? chosen : OPENS;
  const onDms = shown === DMS;
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedMemory, setExpandedMemory] = useState<ReadonlySet<string>>(() => new Set());
  const [undoneLocal, setUndoneLocal] = useState<ReadonlySet<string>>(() => new Set());
  // What the person had seen before this opened: the divider stays there while they read.
  const [seenAtOpen] = useState(() => activitySeenOf(key));
  // DMs reads its own log: the feed rests meanwhile.
  const feed = useActivityFeed(project, shown, !onDms);
  const notLive = useNotLive("events_list", feed.input);
  const hasMemoryUndo = useMemo(() => feed.lines?.some((l) => l.undo?.kind === "memory") === true, [feed.lines]);
  const memoryRead = useToolQuery(
    "memory_get",
    { projectRef: { machineId: project.machineId, projectId: project.projectId } },
    { enabled: fresh && !onDms && hasMemoryUndo },
  );
  const memoryById = useMemo(() => {
    const map = new Map<string, MemoryChange>();
    for (const c of memoryRead.data?.changes ?? []) map.set(c.messageId, c);
    return map;
  }, [memoryRead.data?.changes]);
  const undoneIds = useMemo(() => {
    const ids = new Set<string>(undoneLocal);
    for (const l of feed.lines ?? []) {
      if (l.undoes !== undefined) ids.add(l.undoes);
    }
    for (const c of memoryRead.data?.changes ?? []) {
      if (c.remembered?.undone === true) ids.add(c.messageId);
      else if (c.memoryRefreshed !== undefined) {
        const total = c.memoryRefreshed.total ?? c.memoryRefreshed.items.length;
        const undone = c.memoryRefreshed.undone ?? c.memoryRefreshed.items.filter((i) => i.undone === true).length;
        if (total > 0 && undone >= total) ids.add(c.messageId);
      }
    }
    return ids;
  }, [feed.lines, undoneLocal, memoryRead.data?.changes]);
  const markUndone = useCallback(
    (id: string) => {
      setUndoneLocal((prev) => (prev.has(id) ? prev : new Set([...prev, id])));
      void memoryRead.refetch();
    },
    [memoryRead],
  );
  const refreshMemory = useCallback(() => {
    void memoryRead.refetch();
  }, [memoryRead]);
  const toggleMemory = useCallback(
    (id: string) =>
      setExpandedMemory((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );
  const nowMs = useNow(true, 60_000);
  const newest = feed.lines?.[0]?.seq;
  useEffect(() => {
    if (newest !== undefined) markActivitySeen(key, newest);
  }, [key, newest]);

  const items = useMemo((): readonly Item[] | undefined => {
    if (feed.lines === undefined) return undefined;
    const rows: Item[] = layout(feed.lines, { nowMs, seenSeq: seenAtOpen, open });
    return feed.lines.length === 0 ? rows : [...rows, { t: "end", key: "end" }];
  }, [feed.lines, nowMs, seenAtOpen, open]);

  const everything = useCallback(() => setShown("everything"), []);
  const decided = useDecisionCount(project);
  const toggleRun = (runKey: string) =>
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(runKey)) next.delete(runKey);
      else next.add(runKey);
      return next;
    });

  return (
    <div className={s.pane} data-screen={onDms ? "activity" : items === undefined && feed.error === null ? "activity.loading" : "activity"}>
      <div className={s.top}>
        <a className={s.decisions} href={href(panelRoute(project, { tab: "decisions" }))} data-decisions="">
          <span>Decisions</span>
          {decided !== undefined && decided > 0 ? <span className={s.decisionsCount}>{decided}</span> : null}
          <ChevronRight aria-hidden size={12} />
        </a>
        <Menu>
          <Tooltip content="Choose what shows">
            <MenuTrigger asChild>
              {/* The icon is the button's own (`icon`): among its children it would lie in the label, at its full size. */}
              <Button
                variant={shown === OPENS ? "quiet" : "secondary"}
                size="sm"
                iconOnly={shown === OPENS}
                icon={<ListFilter aria-hidden />}
                className={cx(shown !== OPENS && s.named)}
                aria-label={`Show: ${shownWord(shown)}`}
                data-filter=""
              >
                {shown === OPENS ? null : shownWord(shown)}
              </Button>
            </MenuTrigger>
          </Tooltip>
          <MenuContent align="end">
            <MenuRadioGroup value={shown} onValueChange={(v) => setShown(v as Shown)}>
              <MenuRadioItem value={OPENS}>{shownWord(OPENS)}</MenuRadioItem>
              <MenuRadioItem value="everything">{shownWord("everything")}</MenuRadioItem>
              <MenuSeparator />
              {KINDS.filter((k) => k !== DMS || dmsServed).map((k) => (
                <MenuRadioItem key={k} value={k}>
                  {KIND_WORD[k]}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuContent>
        </Menu>
      </div>
      {notLive ? (
        <span className={s.liveness} role="status">
          <Dot color="var(--warning)" />
          <Text size="xs">Not live: reconnecting</Text>
        </span>
      ) : null}
      {onDms ? (
        <DmLog project={project} />
      ) : feed.error !== null && items === undefined ? (
        <Failed error={feed.error} retry={feed.retry} />
      ) : items === undefined && !fresh ? (
        <div className={s.note}>
          <Text tone="quiet">Activity shows once you’re connected.</Text>
        </div>
      ) : items === undefined ? (
        <Skeleton />
      ) : items.length === 0 ? (
        shown === "everything" ? (
          <PanelEmpty title="Nothing has happened yet" line="What happens in this bot shows here as it happens." />
        ) : (
          <PanelEmpty
            title={shown === OPENS ? "Nothing asked, decided or merged yet" : "Nothing of this kind"}
            actions={
              <Button variant="secondary" size="sm" onClick={everything}>
                Show everything
              </Button>
            }
          />
        )
      ) : (
        <div className={s.list}>
          <VirtualList
            items={items}
            getKey={activityItemKey}
            renderItem={(item) => (
              <ItemView
                item={item}
                project={project}
                feed={feed}
                onEverything={shown === "everything" ? undefined : everything}
                onToggle={toggleRun}
                undoneIds={undoneIds}
                memoryById={memoryById}
                expandedMemory={expandedMemory}
                onToggleMemory={toggleMemory}
                onUndone={markUndone}
                onRefreshMemory={refreshMemory}
              />
            )}
            estimateSize={30}
            aria-label="Activity"
          />
        </div>
      )}
    </div>
  );
}

const activityItemKey = (item: Item) => item.key;

const ItemView = memo(function ItemView({
  item,
  project,
  feed,
  onEverything,
  onToggle,
  undoneIds,
  memoryById,
  expandedMemory,
  onToggleMemory,
  onUndone,
  onRefreshMemory,
}: {
  item: Item;
  project: ProjectKey;
  feed: ReturnType<typeof useActivityFeed>;
  onEverything: (() => void) | undefined;
  onToggle: (key: string) => void;
  undoneIds: ReadonlySet<string>;
  memoryById: ReadonlyMap<string, MemoryChange>;
  expandedMemory: ReadonlySet<string>;
  onToggleMemory: (id: string) => void;
  onUndone: (id: string) => void;
  onRefreshMemory: () => void;
}) {
  switch (item.t) {
    case "day":
      return (
        <div className={s.day} role="heading" aria-level={3}>
          <Text size="xs" tone="quiet" strong>
            {item.label}
          </Text>
        </div>
      );
    case "since":
      return (
        <div className={s.since} role="separator" aria-label="Since you last looked">
          <Text size="xs" tone="accent">
            Since you last looked
          </Text>
        </div>
      );
    case "line": {
      const undo = item.line.undo;
      const change = undo?.kind === "memory" ? memoryById.get(undo.id) : undefined;
      return (
        <LineRow
          line={item.line}
          project={project}
          child={item.child === true}
          undone={item.line.undone === true || (undo !== undefined && undoneIds.has(undo.id))}
          memoryChange={change}
          memoryOpen={undo !== undefined && expandedMemory.has(undo.id)}
          onToggleMemory={onToggleMemory}
          onUndone={onUndone}
          onRefreshMemory={onRefreshMemory}
        />
      );
    }
    case "run":
      return <RunRow item={item} onToggle={onToggle} />;
    case "end":
      return <End feed={feed} onEverything={onEverything} />;
  }
});

/** An icon in its tone. */
function Mark({ icon, tone }: { icon: Icon; tone: Tone }) {
  const Glyph = ICON[icon];
  return (
    <span className={s.icon} style={{ color: TONE[tone] }}>
      <Glyph size={14} strokeWidth={1.75} aria-hidden />
    </span>
  );
}

const syntheticMessage = (change: MemoryChange): ChatMessage => ({
  messageId: change.messageId,
  projectRef: change.projectRef,
  seq: 0,
  author: "system",
  text: change.text,
  createdAt: change.createdAt,
  state: "final",
  ...(change.remembered !== undefined ? { remembered: change.remembered } : {}),
  ...(change.memoryRefreshed !== undefined ? { memoryRefreshed: change.memoryRefreshed } : {}),
});

/** One event: icon, what happened, the detail, optional Undo (memory/setup), and its time. A link when it names an agent or a PR. */
const LineRow = memo(function LineRow({
  line,
  project,
  child,
  undone,
  memoryChange,
  memoryOpen,
  onToggleMemory,
  onUndone,
  onRefreshMemory,
}: {
  line: Line;
  project: ProjectKey;
  child: boolean;
  undone: boolean;
  memoryChange?: MemoryChange | undefined;
  memoryOpen: boolean;
  onToggleMemory: (id: string) => void;
  onUndone: (id: string) => void;
  onRefreshMemory: () => void;
}) {
  const href = useHref();
  const layer = useDataLayer();
  const [busy, setBusy] = useState(false);
  // Dropped held memory rules were never written to memory and have nothing to undo.
  const undo = memoryChange?.remembered?.hold === "dropped" ? undefined : line.undo;
  const expandableRefreshed = undo?.kind === "memory" && undo.refreshed === true && memoryChange?.memoryRefreshed !== undefined;
  const runUndo = () => {
    if (undo === undefined || busy) return;
    setBusy(true);
    const ref = { machineId: project.machineId, projectId: project.projectId };
    const call =
      undo.kind === "memory"
        ? layer.call("memory_undo", { projectRef: ref, messageId: undo.id })
        : layer.call("project_setup_undo", { projectRef: ref, messageId: undo.id });
    void call.then((out) => {
      setBusy(false);
      if (out.ok) {
        onUndone(undo.id);
      } else {
        const description = out.error.fix ? `${out.error.message} ${out.error.fix}` : out.error.message;
        toast({ title: "Couldn’t undo", description, tone: "warning", key: `undo:${undo.id}` });
      }
    });
  };
  const body = (
    <>
      <Mark icon={line.icon} tone={line.tone} />
      <span className={s.text}>
        <Truncate size="sm" expand="none" strong={line.tone === "needs-you" || line.strong === true}>
          {line.text}
        </Truncate>
      </span>
      {line.detail === undefined ? <span className={s.fill} /> : (
        <span className={s.detail}>
          <Truncate size="xs" tone="quiet" expand="none">
            {line.detail}
          </Truncate>
        </span>
      )}
      {expandableRefreshed ? (
        <Button
          variant="link"
          size="sm"
          className={s.undoBtn}
          aria-expanded={memoryOpen}
          onClick={() => onToggleMemory(undo.id)}
        >
          {memoryOpen ? "Hide" : "Changes"}
        </Button>
      ) : null}
      {undo !== undefined ? (
        undone ? (
          <Text size="xs" tone="faint" className={s.undone}>
            Undone
          </Text>
        ) : expandableRefreshed && memoryOpen ? null : (
          <Button variant="link" size="sm" className={s.undoBtn} disabled={busy} onClick={runUndo}>
            {busy ? "Undoing…" : undo.kind === "memory" && undo.refreshed === true ? "Undo all" : "Undo"}
          </Button>
        )
      ) : line.undone === true ? (
        <Text size="xs" tone="faint" className={s.undone}>
          Undone
        </Text>
      ) : null}
      <Text size="xs" tone="faint" tabular>
        {shortClock(line.at)}
      </Text>
    </>
  );
  const className = cx(s.row, child && s.child);
  // Its ids, if a person wants them, are in the tooltip: never in the row's words.
  if (line.link !== undefined) {
    return (
      <a className={cx(className, s.link)} href={href(panelRoute(project, line.link))} title={line.ids} data-event={line.seq}>
        {body}
      </a>
    );
  }
  return (
    <div data-event={line.seq}>
      <div className={className} title={line.ids}>
        {body}
      </div>
      {expandableRefreshed && memoryOpen && memoryChange.memoryRefreshed !== undefined ? (
        <div className={s.memoryDetail}>
          <RefreshedBody
            project={{ machineId: project.machineId, projectId: project.projectId }}
            message={syntheticMessage(memoryChange)}
            refreshed={memoryChange.memoryRefreshed}
            onUndone={(item) => {
              if (item === undefined) onUndone(undo.id);
              else onRefreshMemory();
            }}
          />
        </div>
      ) : null}
    </div>
  );
});

/** A run folded into one row: the newest line's icon, how many, the newest (an agent by its title), and a chevron that opens it. */
function RunRow({ item, onToggle }: { item: Extract<Row, { t: "run" }>; onToggle: (key: string) => void }) {
  const top = item.lines[0];
  if (top === undefined) return null;
  const Chevron = item.open ? ChevronDown : ChevronRight;
  return (
    <button type="button" className={cx(s.row, s.run)} aria-expanded={item.open} onClick={() => onToggle(item.key)} data-run={item.key}>
      <Mark icon={top.icon} tone={top.tone} />
      <span className={s.text}>
        <Truncate size="sm" expand="none">
          {item.label}
        </Truncate>
      </span>
      <span className={s.detail}>
        <Truncate size="xs" tone="quiet" expand="none">
          {`Latest: ${top.kind === "agents" || top.kind === "dms" ? (top.detail ?? top.text) : top.text}`}
        </Truncate>
      </span>
      <Text size="xs" tone="faint" tabular>
        {shortClock(top.at)}
      </Text>
      <Chevron className={s.chevron} size={14} aria-hidden />
    </button>
  );
}

/** The list's foot: loads the next page as it scrolls into view, or says the log ends here, with the way to all of it. */
function End({ feed, onEverything }: { feed: ReturnType<typeof useActivityFeed>; onEverything: (() => void) | undefined }) {
  const { hasOlder, loadOlder, loadingOlder, olderFailed, retryOlder } = feed;
  // A page that failed waits for Retry: asking again by itself would ask forever.
  useEffect(() => {
    if (hasOlder && !olderFailed) loadOlder();
  }, [hasOlder, olderFailed, loadOlder]);
  return (
    <div className={s.end}>
      {olderFailed && !loadingOlder ? (
        <Button variant="quiet" size="sm" onClick={retryOlder}>
          Couldn’t load older activity. Retry
        </Button>
      ) : hasOlder || loadingOlder ? (
        <span role="status">
          <Text size="xs" tone="faint">
            Loading older activity…
          </Text>
        </span>
      ) : onEverything !== undefined ? (
        <Button variant="quiet" size="sm" onClick={onEverything}>
          Show everything
        </Button>
      ) : (
        <Text size="xs" tone="faint">
          That’s everything from the last 30 days.
        </Text>
      )}
    </div>
  );
}

function Failed({ error, retry }: { error: Error; retry: () => void }) {
  // A hub from before events_list answers that it has no such tool.
  const old = error instanceof CallError && error.error.code === "not_found" && error.error.message.startsWith("No tool");
  return (
    <EmptyState
      tone="danger"
      title="Couldn’t read the activity"
      actions={
        old ? null : (
          <Button variant="secondary" size="sm" onClick={retry}>
            Retry
          </Button>
        )
      }
    >
      {old ? "This workspace is older than the app: update it to see a bot’s activity." : error.message}
    </EmptyState>
  );
}

function Skeleton() {
  return (
    <div className={s.skeleton} role="status" aria-label="Loading the activity">
      <span />
      <span />
      <span />
      <span />
    </div>
  );
}
