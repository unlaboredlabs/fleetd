// The time inspector (docs/build/time-inspector-spec.md §8): where an order's, a project's or the fleet's agent
// time went. One filter bar over three tabs: the timeline (an order's lanes), the breakdown and the insights. Every
// number is the hub's (`time_*` tools); the screen lays them out and says plainly where a figure is a bound, a split
// or an approximation rather than a measurement (spec §2f).
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Dot, FrameTitle, Tab, TabList, TabPanel, Tabs, Text, Truncate, copyText, cx, toast } from "../../ui";
import { selectConnection } from "../../src/data/selectors";
import { useData } from "../../src/data/react";
import { useCommands } from "../palette";
import { toHash } from "../shell/routes";
import { Breakdown } from "./Breakdown";
import { FilterBar } from "./FilterBar";
import { Insights } from "./Insights";
import { LinkedSheet, TranscriptSheet } from "./Sheets";
import { Timeline } from "./Timeline";
import { keeperOf, openSpansTo, roleOf, useLinked, useNames, useTimeData, useWindow, type Linked } from "./data";
import { loadFilters, queryOf, saveFilters, type Filters } from "./filters";
import { ROLE_WORD, agentName, fmtDur, isMissingEmpty, missing, missingSentence } from "./format";
import { barsFor, buildModel } from "./model";
import { partOf, type TimePart } from "../../../shared/timeParts";
import type { Span } from "./types";
import s from "./Time.module.css";

type TabId = "timeline" | "breakdown" | "insights";

export interface TimeScreenProps {
  /** The order to open on (its timeline); none opens the fleet's breakdown. */
  readonly order?: string | undefined;
  /** Opens where the work lives, given its thread item when there is one. Defaults to its project's chat. */
  readonly onOpenOrder?: (order: string, at?: { readonly threadId: string; readonly itemId: string }) => void;
  /** Opens a CI check's page in the browser. Without one, the link is copied: the renderer opens nothing itself. */
  readonly onOpenUrl?: (url: string) => void;
  /** Fixed "now" for fixtures and screenshots. */
  readonly now?: number;
  /** Filters to start from instead of the saved ones (fixtures). */
  readonly initialFilters?: Filters;
  /** The Factory's tabs, this one Agent time (factory/FactoryTabs), first among the title row's controls. */
  readonly tabs?: ReactNode;
}


const navigateTo = (hash: string) => {
  window.location.hash = hash;
};

const copyLink = (url: string) => {
  void copyText(url).then((ok) => toast({ title: ok ? "Link to the check copied" : "Couldn't copy the link", tone: ok ? "success" : "danger" }));
};

const noSpans: readonly Span[] = [];


/** Minute-bucketed wall clock so warm revisits to Agent time reuse TanStack Query's cache instead of busting `since` every ms. */
const minuteNow = (): number => Math.floor(Date.now() / 60_000) * 60_000;

export function TimeScreen(props: TimeScreenProps) {
  // Going back from one piece of work goes to its project's chat.
  const openOrder =
    props.onOpenOrder ??
    ((o: string) => {
      const project = names.orders.get(o)?.ref;
      navigateTo(project === undefined ? "#/" : toHash({ id: "project", project, message: null }));
    });
  const openUrl = props.onOpenUrl ?? copyLink;
  const [order, setOrder] = useState(props.order);
  const [filters, setFilters] = useState<Filters>(() => props.initialFilters ?? loadFilters());
  const [nowMs, setNow] = useState(() => props.now ?? minuteNow());
  const [tab, setTab] = useState<TabId>(props.order !== undefined ? "timeline" : "breakdown");
  const [view, setView] = useState<readonly [number, number] | undefined>();
  const [highlight, setHighlight] = useState<Linked | undefined>();
  const [linked, setLinked] = useState<Linked | undefined>();
  const [windowAt, setWindowAt] = useState<Span | undefined>();

  // The route can re-aim the open screen at another order.
  const [routeOrder, setRouteOrder] = useState(props.order);
  if (props.order !== routeOrder) {
    setRouteOrder(props.order);
    setOrder(props.order);
    setTab(props.order !== undefined ? "timeline" : "breakdown");
    setView(undefined);
    setHighlight(undefined);
  }

  // Each new question is asked as of now (unless a fixture pins it).
  const fixedNow = props.now;
  const reaim = useCallback(() => setNow(fixedNow ?? minuteNow()), [fixedNow]);

  const query = useMemo(() => queryOf(filters, order, nowMs), [filters, order, nowMs]);
  const data = useTimeData(query, tab);
  const connection = useData(selectConnection);
  // Off the hub nothing can be asked; say so rather than show a loading line that never ends.
  const offline =
    connection.view === "live" || (connection.view === "skeleton" && connection.reason === undefined)
      ? undefined
      : "Not connected to the workspace. The figures come back when it reconnects.";
  const names = useNames(order);
  const breakdown = data.breakdown?.ok === true ? data.breakdown.value : undefined;
  const coverage = data.spansCoverage ?? breakdown?.coverage;

  const model = useMemo(
    () => (order !== undefined && data.spans.length > 0 ? buildModel(data.spans, breakdown?.criticalPath, coverage, names, nowMs) : undefined),
    [order, data.spans, breakdown?.criticalPath, coverage, names, nowMs],
  );

  const shown = useMemo(() => {
    if (coverage === undefined) return undefined;
    // An order is asked for a year back, so a retention cutoff matters only if the order began before it.
    const from = order !== undefined ? (model?.startMs ?? breakdown?.criticalPath?.startMs) : Date.parse(query.breakdown.since);
    return missing(coverage, from);
  }, [coverage, order, model?.startMs, breakdown?.criticalPath?.startMs, query.breakdown.since]);

  // The path's own steps by part, known with the path itself: a click never waits for the timeline's pages.
  const pathIds = useMemo(() => {
    const out = new Map<TimePart, number[]>();
    for (const seg of breakdown?.criticalPath?.segments ?? []) {
      const part = partOf(seg.kind, seg.cat);
      if (seg.spanId === undefined || part === undefined) continue;
      out.set(part, [...(out.get(part) ?? []), seg.spanId]);
    }
    return out;
  }, [breakdown?.criticalPath]);

  // Matched spans become the bars that show them (a finding's parallel call lights its group; a part lights only the
  // time it counts), and the list later lists exactly these: one set for both. It grows as the order's pages come.
  const role = query.breakdown.filters?.role;
  const lit = useMemo(() => {
    if (highlight === undefined || model === undefined) return undefined;
    const keeps = keeperOf(highlight);
    const anyRole = role === undefined || highlight.spanIds !== undefined;
    const matched = model.spans.filter((x) => keeps(x) && (anyRole || roleOf(names, x) === role));
    return barsFor(model, matched.map((x) => x.id), highlight.rule === undefined);
  }, [highlight, model, names, role]);

  const changeFilters = (f: Filters) => {
    setFilters(f);
    saveFilters(f);
    reaim();
  };

  const changeOrder = (o: string | undefined) => {
    setOrder(o);
    // The route follows, so back/forward and a reload keep the order; outside the router this changes nothing.
    window.location.hash = toHash({ id: "time", orderId: o ?? null });
    setView(undefined);
    setHighlight(undefined);
    setTab(o !== undefined ? "timeline" : tab === "timeline" ? "breakdown" : tab);
    reaim();
  };

  /** "Show spans": on an order, its own timeline lit up; elsewhere the hub lists them in a sheet. */
  const showLinked = (l: Linked) => {
    if (order !== undefined) {
      setHighlight(l);
      setTab("timeline");
      return;
    }
    // Stamped with its opening, so an answer kept from an earlier opening is read again rather than shown as now.
    setLinked({ ...l, openedMs: Date.now() });
  };

  const listHighlight = () => {
    if (highlight === undefined || lit === undefined) return;
    // The lit spans are already here, by id; asking the hub again by rule or kind would list other spans.
    setLinked({ ...highlight, ids: lit });
  };

  /** A click on one span: a check's page, else its transcript at that item. */
  const openSpan = (span: Span) => {
    if (span.extra?.url !== undefined) {
      openUrl(span.extra.url);
      return;
    }
    if (span.machineId === undefined || span.threadId === undefined || span.itemId === undefined) return;
    setWindowAt(span);
  };

  // While the inspector is open, the palette can drive it.
  const compareOn = filters.compare && order === undefined;
  useCommands(
    [
      { id: "time:timeline", title: "Time: timeline", group: "actions", enabled: () => order !== undefined, run: () => setTab("timeline") },
      { id: "time:breakdown", title: "Time: breakdown", group: "actions", run: () => setTab("breakdown") },
      { id: "time:insights", title: "Time: insights", group: "actions", run: () => setTab("insights") },
      { id: "time:whole", title: "Time: show it start to finish", detail: "Undo the zoom", group: "actions", enabled: () => view !== undefined, run: () => setView(undefined) },
      { id: "time:clear", title: "Time: clear the lit spans", group: "actions", enabled: () => highlight !== undefined, run: () => setHighlight(undefined) },
      {
        id: "time:compare",
        title: compareOn ? "Time: stop comparing" : "Time: compare with the period before",
        group: "actions",
        enabled: () => order === undefined,
        run: () => changeFilters({ ...filters, compare: !filters.compare }),
      },
    ],
    [compareOn],
  );

  const linkedList = useLinked(query, linked, model?.spans ?? noSpans, data.spansReadMs);
  const windowAnswer = useWindow(windowAt);

  const waitingOnHub = offline !== undefined && !data.spansDone;
  const timelineNote = waitingOnHub
    ? offline
    : data.spansDone
      ? "No steps recorded for this work yet. Recording starts when its first agent starts; a machine running an older fleetd records none."
      : "Loading its steps…";

  // Esc closes the innermost thing: the sheets, menus and the palette close themselves, then the highlight, then the
  // zoom. On the document, not the screen: after a tab switch or a click on a sheet's row, focus sits on <body>.
  const sheetOpen = linked !== undefined || windowAt !== undefined;
  const hasHighlight = highlight !== undefined;
  const zoomed = view !== undefined;
  useEffect(() => {
    if (!hasHighlight && !zoomed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || sheetOpen) return;
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]') !== null) return;
      if (hasHighlight) setHighlight(undefined);
      else setView(undefined);
      e.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [hasHighlight, zoomed, sheetOpen]);

  const orderInfo = order === undefined ? undefined : names.orders.get(order);
  const title = order === undefined ? "Where the time went" : (orderInfo?.title ?? "This work");
  const figures: string[] = [];
  if (breakdown !== undefined) {
    figures.push(`${order !== undefined ? "wall" : "wall of all work"} ${fmtDur(breakdown.wallMs)}`);
    const p = breakdown.criticalPath;
    if (p !== undefined) figures.push(`path ${fmtDur(p.endMs - p.startMs)}`);
    figures.push(`agents ${fmtDur(breakdown.agentMs)}`);
    if (breakdown.wallMs > 0) figures.push(`${(breakdown.agentMs / breakdown.wallMs).toFixed(1)}× in parallel`);
  }
  const badge: string[] = [];
  if (shown !== undefined && !isMissingEmpty(shown)) {
    if (shown.gaps > 0) badge.push(`${shown.gaps} gap${shown.gaps === 1 ? "" : "s"} in the data`);
    if (shown.capped) badge.push("capped");
    if (shown.detailSince !== undefined) badge.push(`detail since ${shown.detailSince}`);
  }
  const coverageText = shown !== undefined && coverage !== undefined ? missingSentence(shown, coverage) : undefined;

  const lane = windowAt?.threadId === undefined ? undefined : names.threads.get(windowAt.threadId);
  const who = lane === undefined ? "An agent" : `${ROLE_WORD[lane.role]}: ${agentName(lane)}`;
  const orderOf = windowAt?.workstreamId ?? order;

  // Fixed-height status slot in the tab row: quiet loading/refresh or kept-figures error + Try again, with zero layout jump.
  const spansRefreshError = model === undefined ? undefined : data.spansError;
  const activeRefreshError = tab === "breakdown" ? data.breakdownRefreshError : tab === "insights" ? data.insightsRefreshError : spansRefreshError;
  const activeRefreshing = tab === "breakdown" ? data.breakdownRefreshing : tab === "insights" ? data.insightsRefreshing : false;
  const activeFirstLoading =
    offline === undefined &&
    ((tab === "breakdown" && data.breakdown === undefined) || (tab === "insights" && data.insights === undefined));
  const activeRetry = tab === "breakdown" ? data.retryBreakdown : tab === "insights" ? data.retryInsights : data.retrySpans;

  return (
    <div className={cx(s.screen)} data-screen="time">
      <FrameTitle
        title={title}
        detail={figures.length > 0 ? figures.join(" · ") : undefined}
        lead={
          <>
            {order !== undefined ? (
              <Button variant="ghost" onClick={() => openOrder(order)}>
                ‹ Chat
              </Button>
            ) : null}
            {orderInfo !== undefined ? <Truncate tone="quiet" className={cx(s.crumb)}>{`${orderInfo.project} ›`}</Truncate> : null}
          </>
        }
      >
        {props.tabs}
        {badge.length > 0 ? (
          <span className={cx(s.badge)}>
            <Dot color="var(--warning)" />
            <Truncate size="xs" tone="warning">
              {badge.join(" · ")}
            </Truncate>
          </span>
        ) : null}
      </FrameTitle>
      <FilterBar filters={filters} order={order} names={names} nowMs={nowMs} onFilters={changeFilters} onOrder={changeOrder} />
      <Tabs value={tab} onValueChange={(v) => setTab(v as TabId)} className={cx(s.tabs)}>
        <div className={cx(s.tabBar)}>
          <TabList className={cx(s.tabList)} aria-label="Views">
            <Tab value="timeline" disabled={order === undefined} title={order === undefined ? "Pick one piece of work to see its timeline" : undefined}>
              Timeline
            </Tab>
            <Tab value="breakdown">Breakdown</Tab>
            <Tab value="insights" count={data.insights?.ok === true && data.insights.value.insights.length > 0 ? data.insights.value.insights.length : undefined}>
              Insights
            </Tab>
          </TabList>
          <div className={cx(s.tabStatus)} role={activeRefreshError !== undefined ? "alert" : "status"} aria-live="polite">
            {activeRefreshError !== undefined ? (
              <>
                <Dot color="var(--danger)" />
                <Truncate size="xs" tone="danger" className={cx(s.statusText)}>
                  {`${tab === "timeline" ? "Showing the steps read so far" : "Showing last figures"} · ${activeRefreshError}`}
                </Truncate>
                <Button variant="secondary" onClick={activeRetry}>
                  Try again
                </Button>
              </>
            ) : activeRefreshing ? (
              <Text size="xs" tone="quiet">
                Refreshing…
              </Text>
            ) : activeFirstLoading ? (
              <Text size="xs" tone="quiet">
                Loading…
              </Text>
            ) : null}
          </div>
        </div>
        <TabPanel value="timeline" className={cx(s.panel)}>
          {coverageText !== undefined ? (
            <div className={cx(s.banner)} role="note">
              <Dot color="var(--warning)" />
              <Text size="xs">
                Timeline not complete: {coverageText}. Missing stretches are marked under their rows; they have no bars and are not idle time.
              </Text>
            </div>
          ) : null}
          {highlight !== undefined && lit !== undefined ? (
            <div className={cx(s.banner)}>
              <span className={cx(s.litMark)} aria-hidden />
              <Truncate size="xs">{`${lit.size} span${lit.size === 1 ? "" : "s"} lit: ${highlight.title}`}</Truncate>
              <span className={cx(s.grow)} />
              <Button variant="ghost" onClick={listHighlight}>
                List them
              </Button>
              <Button variant="ghost" onClick={() => setHighlight(undefined)}>
                Clear
              </Button>
            </div>
          ) : null}
          {!data.spansDone && model !== undefined ? (
            // Busy until every page is in, so nothing (a screenshot, a screen reader) takes half an order as the whole.
            <div className={cx(s.loadingLine)} aria-busy="true">
              <Text size="xs" tone="quiet">
                Loading spans… {data.spans.length} so far
              </Text>
            </div>
          ) : null}
          {model !== undefined ? (
            <Timeline model={model} whole={data.spansWhole} names={names} nowMs={nowMs} view={view} onView={setView} lit={lit} onSpan={openSpan} />
          ) : data.spansError !== undefined ? (
            <div className={cx(s.empty)} data-screen="time.timeline.error">
              <Text tone="danger">{data.spansError}</Text>
              <Button onClick={data.retrySpans}>Try again</Button>
            </div>
          ) : (
            <div className={cx(s.empty)} data-screen={waitingOnHub ? "time.timeline.offline" : "time.timeline.empty"}>
              <Text tone="quiet">{timelineNote}</Text>
            </div>
          )}
        </TabPanel>
        <TabPanel value="breakdown" className={cx(s.panel)}>
          {data.breakdown === undefined ? (
            offline !== undefined ? (
              <div className={cx(s.empty)} data-screen="time.breakdown.offline">
                <Text tone="quiet">{offline}</Text>
              </div>
            ) : (
              <BreakdownLoading compare={compareOn} />
            )
          ) : !data.breakdown.ok ? (
            <div className={cx(s.empty)} data-screen="time.breakdown.error">
              <Text strong>The workspace couldn&apos;t answer</Text>
              <Text tone="quiet">{data.breakdown.error}</Text>
              <Button onClick={data.retryBreakdown}>Try again</Button>
            </div>
          ) : (
            <Breakdown
              data={data.breakdown.value}
              order={order !== undefined}
              missing={shown}
              pathIds={pathIds}
              onLinked={showLinked}
              names={names}
              dimmed={data.breakdownDimmed}
              comparePending={data.comparePending}
            />
          )}
        </TabPanel>
        <TabPanel value="insights" className={cx(s.panel)}>
          {data.insights === undefined ? (
            offline !== undefined ? (
              <div className={cx(s.empty)} data-screen="time.insights.offline">
                <Text tone="quiet">{offline}</Text>
              </div>
            ) : (
              <InsightsLoading />
            )
          ) : !data.insights.ok ? (
            <div className={cx(s.empty)} data-screen="time.insights.error">
              <Text strong>The workspace couldn&apos;t answer</Text>
              <Text tone="quiet">{data.insights.error}</Text>
              <Button onClick={data.retryInsights}>Try again</Button>
            </div>
          ) : (
            <Insights
              insights={data.insights.value.insights}
              compare={query.insights.compare !== undefined}
              everyRole={role !== undefined && !data.insightsDimmed && data.insights.value.role !== role}
              onLinked={showLinked}
              dimmed={data.insightsDimmed}
            />
          )}
        </TabPanel>
      </Tabs>
      <TranscriptSheet
        open={windowAt !== undefined}
        who={who}
        answer={windowAnswer}
        onClose={() => setWindowAt(undefined)}
        onOpenInOrder={
          orderOf !== undefined && windowAt?.threadId !== undefined && windowAt.itemId !== undefined
            ? () => openOrder(orderOf, { threadId: windowAt.threadId ?? "", itemId: windowAt.itemId ?? "" })
            : undefined
        }
      />
      <LinkedSheet
        title={linked?.title}
        answer={linkedList.answer}
        names={names}
        nowMs={nowMs}
        own={linked?.rule === undefined}
        more={linkedList.more}
        everyRole={linkedList.everyRole}
        asOfMs={linkedList.answer?.ok === true ? openSpansTo(query, linkedList.readMs, nowMs) : undefined}
        onClose={() => setLinked(undefined)}
        onSpan={(x) => {
          setLinked(undefined);
          openSpan(x);
        }}
      />
    </div>
  );
}

const SKELETON_GROUPS: readonly { readonly heading: number; readonly rows: readonly { readonly label: number; readonly bar: number; readonly inside?: number }[] }[] = [
  {
    heading: 58,
    rows: [
      { label: 124, bar: 78, inside: 52 },
      { label: 112, bar: 44, inside: 36 },
      { label: 102, bar: 12, inside: 48 },
    ],
  },
  {
    heading: 64,
    rows: [
      { label: 96, bar: 28 },
      { label: 114, bar: 22 },
      { label: 62, bar: 16, inside: 38 },
    ],
  },
  {
    heading: 52,
    rows: [
      { label: 92, bar: 24 },
      { label: 104, bar: 12, inside: 58 },
    ],
  },
];

/** Static first-load placeholder matching the Breakdown layout: no animation, no layout jump into place. */
function BreakdownLoading({ compare }: { compare: boolean }) {
  return (
    <div className={cx(s.scroll)} data-screen="time.breakdown.loading" aria-busy="true" aria-label="Loading agent time breakdown">
      <div className={cx(s.summary)} aria-hidden>
        <div className={cx(s.summaryLine)}>
          <span className={cx(s.skelBar, s.skelSummary)} />
        </div>
        <span className={cx(s.skelBar, s.skelSub)} />
      </div>
      <div className={cx(s.table, compare ? s.catsCompare : s.cats)} aria-hidden>
        <div className={cx(s.tableHead)}>
          <Text size="xs" tone="quiet">
            Agent time
          </Text>
          <span />
          <span />
          <span />
          <Text size="xs" tone="quiet">
            inside
          </Text>
          {compare ? (
            <>
              <Text size="xs" tone="quiet" className={cx(s.num)}>
                before
              </Text>
              <Text size="xs" tone="quiet" className={cx(s.num)}>
                change
              </Text>
            </>
          ) : null}
        </div>
        {SKELETON_GROUPS.map((group, gIdx) => (
          <Fragment key={gIdx}>
            <div className={cx(s.tableHead, s.partHead, s.skelRow)}>
              <span className={cx(s.skelBar, s.skelHeading)} style={{ width: `${group.heading}px` }} />
              <span className={cx(s.skelBar, s.skelNum)} />
              <span className={cx(s.skelBar, s.skelPct)} />
              {compare ? (
                <>
                  <span />
                  <span />
                  <span className={cx(s.skelBar, s.skelNum)} />
                  <span className={cx(s.skelBar, s.skelPct)} />
                </>
              ) : null}
            </div>
            {group.rows.map((row, idx) => (
              <div key={idx} className={cx(s.tableRow, s.skelRow)}>
                <span className={cx(s.catCell)}>
                  <span className={cx(s.swatch, s.skelSwatch)} />
                  <span className={cx(s.skelBar, s.skelLabel)} style={{ width: `${row.label}px` }} />
                </span>
                <span className={cx(s.skelBar, s.skelNum)} />
                <span className={cx(s.skelBar, s.skelPct)} />
                <span className={cx(s.meter)}>
                  <span className={cx(s.skelFill)} style={{ width: `${row.bar}%` }} />
                </span>
                {row.inside !== undefined ? <span className={cx(s.skelBar, s.skelInside)} style={{ width: `${row.inside}%` }} /> : <span />}
                {compare ? (
                  <>
                    <span className={cx(s.skelBar, s.skelNum)} />
                    <span className={cx(s.skelBar, s.skelPct)} />
                  </>
                ) : null}
              </div>
            ))}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

/** Static first-load placeholder matching the Insights list. */
function InsightsLoading() {
  return (
    <div className={cx(s.scroll)} data-screen="time.insights.loading" aria-busy="true" aria-label="Loading insights">
      <Text as="p" size="xs" tone="quiet" className={cx(s.intro)}>
        Asking the workspace for findings in this period…
      </Text>
      <div className={cx(s.insights)} aria-hidden>
        {[82, 68, 56].map((w, idx) => (
          <div key={idx} className={cx(s.insight, s.skelRow)}>
            <span className={cx(s.skelBar, s.skelNo)} />
            <div className={cx(s.insightBody)}>
              <span className={cx(s.skelBar)} style={{ width: `${w}%`, height: "14px" }} />
              <span className={cx(s.skelBar)} style={{ width: `${Math.max(30, w - 28)}%`, height: "12px" }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
