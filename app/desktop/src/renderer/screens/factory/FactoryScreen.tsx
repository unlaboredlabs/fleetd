// Output uses one scoped metrics_get answer. Only a selected interval missing from the capped list needs another read.
import { hostOf } from "../../../shared/gitHost";
import { memo, useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { MetricsGetInput, MetricsGetOutput, MetricsMerge, ProjectRef } from "../../../shared/contracts";
import { useData, useToolQuery } from "../../src/data/react";
import { selectConnection } from "../../src/data/selectors";
import { Dialog, Dot, FrameTitle, Text, cx } from "../../ui";
import { useCommands } from "../palette";
import { useHref } from "../shell/navigation";
import type { ProjectKey } from "../shell/routes";
import { errorText } from "../time/data";
import { CallError } from "../../src/data/queries";
import { CiChart } from "./charts/Ci";
import { LeadChart } from "./charts/Lead";
import { MergedChart } from "./charts/Merged";
import { MinutesChart } from "./charts/Minutes";
import { HoverCard, type Hover } from "./charts/parts";
import { StagesChart } from "./charts/Stages";
import { FilterRow } from "./FilterRow";
import { FiguresLoading } from "./FactoryLoading";
import { loadFilters, queryOf, saveFilters, type Filters } from "./filters";
import { Investigation } from "./Investigation";
import { bounds } from "./trend";
import { MergeList } from "./MergeList";
import { DEFAULT_SORT, WEEKLY_OVER, columnsOf, dayLabel, fmtAbout, inDays, routeTotal, sortMerges, type Column, type Sort } from "./model";
import { Repos } from "./Repos";
import { Requests } from "./Requests";
import { lacksMetrics } from "./support";
import { Tiles } from "./Tiles";
import s from "./Factory.module.css";

export interface FactoryScreenProps {
  /** The route's project; null is every project. */
  readonly project: ProjectKey | null;
  /** The Factory's tabs, this one Output (FactoryTabs), first among the title row's controls. */
  readonly tabs?: ReactNode;
}

const OFFLINE = "Not connected to the workspace. The figures come back when it reconnects.";

const navigate = (hash: string) => {
  window.location.hash = hash;
};

export function FactoryScreen(props: FactoryScreenProps) {
  const [filters, setFilters] = useState<Filters>(loadFilters);
  const [nowMs, setNow] = useState(Date.now);
  const [sort, setSort] = useState<Sort>(DEFAULT_SORT);
  const [seen, setSeen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const project = props.project;

  const input = useMemo(() => queryOf(filters, project, nowMs), [filters, project, nowMs]);
  const query = useToolQuery("metrics_get", input);
  const connection = useData(selectConnection);
  const offline = connection.view === "live" || (connection.view === "skeleton" && connection.reason === undefined) ? undefined : OFFLINE;
  const projectRows = useData((st) => st.projects);
  const orders = useData((st) => st.orders);
  const projects = useMemo(
    () =>
      Object.values(projectRows)
        .map((p) => ({ machineId: p.machineId, projectId: p.projectId, title: p.title }))
        .sort((a, b) => a.title.localeCompare(b.title) || a.machineId.localeCompare(b.machineId)),
    [projectRows],
  );
  const projectTitle = useCallback(
    (ref: ProjectRef): string =>
      projects.find((p) => p.machineId === ref.machineId && p.projectId === ref.projectId)?.title ?? "a bot",
    [projects],
  );
  const orderTitle = useCallback((id: string): string | undefined => orders?.[id]?.title, [orders]);
  const href = useHref();
  const handleSeen = useCallback(() => setSeen(true), []);

  // Never put the last bot’s figures or selection under a new filter.
  const changeFilters = (f: Filters) => {
    setFilters(f);
    saveFilters(f);
    setNow(Date.now());
  };
  const changeProject = (p: ProjectKey | null) => {
    setNow(Date.now());
    navigate(href({ id: "factory", project: p }));
  };

  useCommands(
    [
      {
        id: "factory:compare",
        title: filters.compare ? "Factory: stop comparing" : "Factory: compare with the period before",
        group: "actions",
        run: () => changeFilters({ ...filters, compare: !filters.compare }),
      },
      { id: "factory:all", title: "Factory: all bots", group: "actions", enabled: () => project !== null, run: () => changeProject(null) },
    ],
    [filters, project],
  );

  const data: MetricsGetOutput | undefined = query.data;
  const title = project === null ? "Factory" : `Factory: ${projectTitle(project)}`;

  let body: ReactNode;
  let state: string;
  // A hub from before metrics: no error, just what to do (a link kept from a newer hub, or typed, lands here).
  const unsupported = data === undefined && query.isError && query.error instanceof CallError && lacksMetrics(query.error.error);
  if (data === undefined) {
    if (unsupported) {
      state = "factory.unsupported";
      body = (
        <div className={cx(s.empty)}>
          <Text strong>This workspace doesn&apos;t report metrics yet</Text>
          <Text tone="quiet">Update fleetd on the workspace&apos;s machine, and merges, order to merged and your minutes show here.</Text>
        </div>
      );
    } else if (query.isError) {
      state = "factory.error";
      body = (
        <div className={cx(s.empty)} role="alert">
          <Text strong>The workspace couldn&apos;t answer</Text>
          <Text tone="quiet">{query.error instanceof CallError ? errorText(query.error.error) : "The workspace couldn't answer."}</Text>
        </div>
      );
    } else if (offline !== undefined) {
      state = "factory.offline";
      body = (
        <div className={cx(s.empty)}>
          <Text tone="quiet">{offline}</Text>
        </div>
      );
    } else {
      state = "factory.loading";
      body = <FiguresLoading />;
    }
  } else {
    const hasRequests = (data.requests?.done ?? 0) > 0 || (data.requests?.open ?? 0) > 0;
    state = data.tiles.merged.n === 0 && !hasRequests ? "factory.empty" : "factory";
    body = (
      <Figures
        data={data}
        input={input}
        all={project === null}
        sort={sort}
        onSort={setSort}
        onSeen={handleSeen}
        orderTitle={orderTitle}
        projectTitle={projectTitle}
        scrollRef={scrollRef}
      />
    );
  }

  return (
    <div className={cx(s.screen)} data-screen={state}>
      <FrameTitle title={title} detail="What came out, and what it cost you">
        {props.tabs}
        {offline !== undefined && data !== undefined ? (
          <span role="status">
            <Text size="xs" tone="warning">
              {OFFLINE}
            </Text>
          </span>
        ) : null}
      </FrameTitle>
      <FilterRow filters={filters} project={project} projects={projects} nowMs={nowMs} onFilters={changeFilters} onProject={changeProject} />
      <div key={JSON.stringify(input)} ref={scrollRef} className={cx(s.scroll)}>{body}</div>
      {seen ? <SeenSheet open={seen} onOpenChange={setSeen} data={data} /> : null}
    </div>
  );
}

interface FiguresProps {
  readonly data: MetricsGetOutput;
  readonly input: MetricsGetInput;
  readonly all: boolean;
  readonly sort: Sort;
  readonly onSort: (s: Sort) => void;
  readonly onSeen: () => void;
  readonly orderTitle: (id: string) => string | undefined;
  readonly projectTitle: (ref: ProjectRef) => string;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
}

function Figures(p: FiguresProps) {
  const [hover, setHover] = useState<Hover>();
  return (
    <>
      <Output {...p} onHover={setHover} />
      {hover !== undefined ? <HoverCard hover={hover} /> : null}
    </>
  );
}

const Output = memo(function Output(p: FiguresProps & { onHover: (h: Hover | undefined) => void }) {
  const { data, input, onHover } = p;
  const href = useHref();
  const chatHref = useCallback((ref: ProjectRef, messageId?: string) => href({ id: "project", project: ref, message: messageId ?? null }), [href]);
  const factoryHref = useCallback((ref: ProjectRef | null) => href({ id: "factory", project: ref }), [href]);
  const mergeOrderHref = useCallback((m: MetricsMerge) => (m.workstreamId === undefined || m.projectRef === undefined ? undefined : chatHref(m.projectRef)), [chatHref]);
  const [selection, select] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const onPick = useCallback((c: Column) => {
    onHover(undefined);
    if (selection === c.from) frame.current?.scrollIntoView({ block: "start" });
    select(selection === c.from ? undefined : c.from);
  }, [selection, onHover]);
  const columns = useMemo(() => columnsOf(data.days), [data.days]);
  const weekly = data.days.length > WEEKLY_OVER;
  // Older hubs can send comparison days even when the previous period wasn't covered.
  const known = data.tiles.merged.previousPerDay !== undefined;
  const previous = useMemo(() => !known || !data.compare ? undefined : columnsOf(data.compare.days, weekly), [known, data.compare, weekly]);
  const picked = columns.find((c) => c.from === selection);
  const local = useMemo(() => picked ? inDays(data.merges, picked.from, picked.to) : data.merges, [data.merges, picked]);
  const total = picked ? routeTotal(picked.merged) : data.tiles.merged.n;
  const interval = picked && local.length < total && data.days.length > picked.days ? bounds(picked, data) : undefined;
  const detail = useToolQuery("metrics_get", interval ? { ...input, since: interval.since, until: interval.until, compare: false } : input, { enabled: !!interval });
  const rows = interval ? detail.data?.merges : local;
  // Only the Order column sorts by titles, so the board's other changes don't sort the list again.
  const titles = p.sort.key === "order" ? p.orderTitle : undefined;
  const merges = useMemo(() => sortMerges(rows ?? [], p.sort, titles), [rows, p.sort, titles]);
  const coverage = data.coverage.repos;
  // Reviews come only from a git host fleetd reads (GitHub first): with none in scope, the minutes chart says why it has none.
  const noReviews = coverage.length > 0 && coverage.every((c) => c.host === "git");
  const onShowAll = useCallback(() => select(undefined), []);
  const empty = data.tiles.merged.n === 0;

  const list = !empty && rows ? (
    <MergeList
      key={`list-${picked?.from ?? "all"}`}
      merges={merges}
      total={total}
      coverage={coverage}
      sort={p.sort}
      onSort={p.onSort}
      narrowed={picked?.label}
      onShowAll={onShowAll}
      orderTitle={p.orderTitle}
      orderHref={mergeOrderHref}
      scrollRef={p.scrollRef}
    />
  ) : null;

  return (
    <div ref={frame} className={s.frame}>
      {data.coverage.stale.length > 0 ? (
        <div className={cx(s.banners)} role="note">
          {data.coverage.stale.map((st) => (
            <span key={st.repo} className={cx(s.banner)}>
              <Dot color="var(--warning)" />
              <Text size="xs">{`${st.reason}. Its figures stop there.`}</Text>
            </span>
          ))}
        </div>
      ) : null}
      {data.days[0] !== undefined && Date.parse(data.since) > Date.parse(input.since) ? <Text size="xs" tone="warning">{`Showing only the range available from ${dayLabel(data.days[0].day)}.`}</Text> : null}
      {coverage.some((r) => r.partlyRead || (r.knownSince !== undefined && Date.parse(r.knownSince) > Date.parse(data.since))) ? (
        <Text size="xs" tone="warning">Some repos have only part of this history. Earlier figures may be incomplete.</Text>
      ) : null}
      {data.requests !== undefined ? (
        <Requests
          requests={data.requests}
          all={p.all}
          orderTitle={p.orderTitle}
          projectTitle={p.projectTitle}
          chatHref={chatHref}
        />
      ) : null}
      {empty ? (
        <div className={cx(s.empty)}>
          <Text strong>No merges in this range.</Text>
          {data.compare ? <Text size="xs" tone="quiet">{known
            ? `${data.compare.days.reduce((n, d) => n + routeTotal(d.merged), 0)} merged in the previous period.`
            : "Not enough history to compare the previous period."}</Text> : null}
          <Text tone="quiet">
            {coverage.length === 0
              ? "No repos to read here. Choose another bot or add a repo to see its merges."
              : "fleetd reads the default branch of every bot's repo: merges by the merge train, by you, or by anyone else show up here."}
          </Text>
        </div>
      ) : (
        <>
          <LeadChart data={data} columns={columns} weekly={weekly} picked={picked} onPick={onPick} onHover={onHover} />
          <Investigation key={picked?.from ?? "all"} columns={columns} previous={previous} picked={picked} merges={rows ?? []}
            coverage={coverage} total={total} pending={!!interval && detail.isPending} error={!!interval && detail.isError} />
          {picked ? list : null}
        </>
      )}
      <details className={s.breakdown} onToggle={(e) => { setExpanded(e.currentTarget.open); onHover(undefined); }}>
        <summary>Period details · Merge routes, checks and your minutes</summary>
        {expanded ? <div className={s.sections}>
          <Tiles githubOnly={coverage.every((c) => hostOf(c.repo).id === "github")} tiles={data.tiles} versus="vs the previous period" onSeen={p.onSeen} />
          {!empty ? (
            <>
              <MergedChart columns={columns} previous={previous} merges={data.merges} weekly={weekly} picked={picked} onPick={onPick} onHover={onHover} />
              {data.tiles.pipeline !== undefined && data.tiles.pipeline.ci.n > 0 ? (
                <CiChart merges={data.merges} days={data.days} tile={data.tiles.pipeline.ci} jobs={data.ciJobs ?? []} coverage={coverage} onHover={onHover} />
              ) : null}
              {columns.some((c) => (c.pipeline?.n ?? 0) > 0) ? <StagesChart columns={columns} previous={previous} weekly={weekly} onHover={onHover} /> : null}
              <MinutesChart columns={columns} previous={previous} weekly={weekly} noReviews={noReviews} onHover={onHover} />
            </>
          ) : null}
        </div> : null}
      </details>
      {p.all && data.repos !== undefined && data.repos.length > 0 ? (
        <Repos rows={data.repos} projectTitle={p.projectTitle} projectHref={factoryHref} />
      ) : null}
      {!picked ? list : null}
    </div>
  );
});

/** What "from what fleetd sees" means: the estimate, its low bound, and what fleetd can't see at all. */
function SeenSheet({ open, onOpenChange, data }: { open: boolean; onOpenChange: (open: boolean) => void; data: MetricsGetOutput | undefined }) {
  const human = data?.tiles.human;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Your minutes, from what fleetd sees"
      description="Each act you make (a chat message, an approval, a review, a steer, time with the app open on a bot) counts the least time it could take; acts under five minutes apart join into one stretch."
    >
      <div className={cx(s.section)}>
        {human !== undefined ? (
          <Text>{`${fmtAbout(human.totalMs)} on fleetd work in this range, at least ${fmtAbout(human.lowMs).slice(2)} counting only the acts themselves. Outside work: ${fmtAbout(human.outsideTotalMs)} over ${human.outsidePrs} merges, a bare minimum.`}</Text>
        ) : null}
        <Text strong>What fleetd can&apos;t see</Text>
        <ul>
          {(data?.coverage.invisible ?? []).map((line) => (
            <li key={line}>
              <Text>{line}</Text>
            </li>
          ))}
        </ul>
        <Text size="xs" tone="quiet">
          Time agents spent waiting on you isn&apos;t in it: that is on the Agent time tab.
        </Text>
      </div>
    </Dialog>
  );
}
