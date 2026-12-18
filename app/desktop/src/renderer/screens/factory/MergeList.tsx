// The merge list: one row per landed change, the table every chart's numbers can be read from without a hover.
// Sorts by any column; "Copy as table" puts the rows on the clipboard as CSV. A click on a chart's column narrows it
// to those days, until "Show all". The first hundred rows show until you ask for the rest.
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref, type RefObject } from "react";
import type { MetricsMerge, RepoCoverage } from "../../../shared/contracts";
import { Button, Text, Truncate, copyText, cx, toast } from "../../ui";
import { stampMs } from "../time/format";
import { ROUTE_LABEL, ROUTE_SLOT, fmtMs, knownRoute, mergeName, mergesCsv, type Sort, type SortKey } from "./model";
import { Timings } from "./Investigation";
import s from "./Factory.module.css";

/** Rows shown before "Show all": a 90-day range can hold hundreds. */
export const FIRST_ROWS = 100;

const COLUMNS: readonly { key: SortKey; label: string; width: string; num?: boolean }[] = [
  { key: "date", label: "Merged", width: "11%" },
  { key: "change", label: "Change", width: "25%" },
  { key: "route", label: "Route", width: "14%" },
  { key: "order", label: "Order", width: "12%" },
  { key: "toMerged", label: "Order to merge", width: "9%", num: true },
  { key: "prOpen", label: "PR open to merged", width: "9%", num: true },
  { key: "ci", label: "CI", width: "7%", num: true },
  { key: "lines", label: "Lines", width: "7%", num: true },
  { key: "touches", label: "Your acts", width: "6%", num: true },
];

export interface MergeListProps {
  readonly merges: readonly MetricsMerge[];
  /** Merges in the range; more than the list when the hub cut it. */
  readonly total: number;
  readonly coverage: readonly RepoCoverage[];
  readonly sort: Sort;
  readonly onSort: (s: Sort) => void;
  /** "Oct 12" when a chart's column narrowed the list. */
  readonly narrowed?: string | undefined;
  readonly onShowAll: () => void;
  readonly orderTitle: (workstreamId: string) => string | undefined;
  readonly orderHref: (m: MetricsMerge) => string | undefined;
  readonly scrollRef?: RefObject<HTMLDivElement | null> | undefined;
}

/** Rows above this count virtualize inside Factory's scroll container so long merge tables stay off the DOM until scrolled into view. */
export const MERGE_VIRTUAL_OVER = 30;
const MERGE_ROW_ESTIMATE = 46;

/** Rows painted on the first frame when no scroll container is supplied (tests / standalone). */
const INITIAL_CHUNK = 25;
const CHUNK_STEP = 45;

const SPACER_CELL = { padding: 0, border: 0 } as const;
let lastMergeScrollMargin = 0;

export const MergeList = memo(function MergeList({ merges, total, coverage, sort, onSort, narrowed, onShowAll, orderTitle, orderHref, scrollRef }: MergeListProps) {
  const [every, setEvery] = useState(false);
  const rows = useMemo(() => (every ? merges : merges.slice(0, FIRST_ROWS)), [every, merges]);
  const virtual = scrollRef !== undefined && rows.length > MERGE_VIRTUAL_OVER;
  const hasRaf = !virtual && typeof requestAnimationFrame === "function";
  const [shown, setShown] = useState(() => (hasRaf && rows.length > INITIAL_CHUNK ? INITIAL_CHUNK : rows.length));
  const [prevRows, setPrevRows] = useState(rows);
  if (rows !== prevRows) {
    setPrevRows(rows);
    const next = !hasRaf || rows.length <= INITIAL_CHUNK ? rows.length : INITIAL_CHUNK;
    if (next !== shown) setShown(next);
  }
  const limit = hasRaf ? Math.min(shown, rows.length) : rows.length;
  useEffect(() => {
    if (limit >= rows.length) return;
    const id = requestAnimationFrame(() => setShown((n) => Math.min(rows.length, n + CHUNK_STEP)));
    return () => cancelAnimationFrame(id);
  }, [limit, rows.length]);
  const visibleRows = limit < rows.length ? rows.slice(0, limit) : rows;
  const copy = () => {
    void copyText(mergesCsv(merges)).then((ok) =>
      toast({ title: ok ? `${merges.length} ${merges.length === 1 ? "row" : "rows"} copied as CSV` : "Couldn't copy the table", tone: ok ? "success" : "danger" }),
    );
  };
  return (
    <section className={cx(s.section)} aria-labelledby="factory-list">
      <div className={cx(s.sectionHead)}>
        <Text as="h2" strong id="factory-list">
          {narrowed === undefined ? "Every merge" : `Merges on ${narrowed}`}
        </Text>
        <Text size="xs" tone="quiet" tabular>
          {total > merges.length ? `the latest ${merges.length} of ${total}` : `${merges.length}`}
        </Text>
        {narrowed !== undefined ? (
          <Button variant="ghost" onClick={onShowAll}>
            Show all
          </Button>
        ) : null}
        <span className={cx(s.grow)} />
        <Button variant="ghost" onClick={copy} disabled={merges.length === 0}>
          Copy as table
        </Button>
      </div>
      <div className={cx(s.tableWrap)}>
        <table className={cx(s.table)}>
          <colgroup>
            {COLUMNS.map((c) => (
              <col key={c.key} style={{ width: c.width }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              {COLUMNS.map((c) => {
                const on = sort.key === c.key;
                return (
                  <th key={c.key} className={cx(c.num === true && s.num)} aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"}>
                    <button
                      type="button"
                      className={cx(s.sortButton)}
                      aria-pressed={on}
                      onClick={() => onSort({ key: c.key, desc: on ? !sort.desc : c.key === "date" })}
                    >
                      <Truncate size="xs" tone="inherit" expand="none">
                        {c.label}
                      </Truncate>
                      {on ? sort.desc ? <ArrowDown aria-hidden size={12} /> : <ArrowUp aria-hidden size={12} /> : null}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {virtual ? (
              <VirtualMergeRows rows={rows} scrollRef={scrollRef} coverage={coverage} orderTitle={orderTitle} orderHref={orderHref} />
            ) : (
              visibleRows.map((m) => (
                <Row key={`${m.repo}#${m.prNumber ?? m.sha ?? m.mergedAt}`} m={m} coverage={coverage} orderTitle={orderTitle} orderHref={orderHref} />
              ))
            )}
          </tbody>
        </table>
      </div>
      {rows.length < merges.length ? (
        <span>
          <Button variant="ghost" onClick={() => setEvery(true)}>
            {`Show all ${merges.length}`}
          </Button>
        </span>
      ) : null}
    </section>
  );
});

/** A row's CI cell on hover: its runs, runner time, reviews and trips back to its writer. */
const ciHint = (m: MetricsMerge): string | undefined => {
  const p = m.pipeline;
  if (p === undefined) return undefined;
  const back = p.sentBack.conflicts + p.sentBack.redCi;
  return [
    p.runnerMs === undefined ? undefined : `${fmtMs(p.runnerMs)} runner time`,
    `${p.ciRuns} CI ${p.ciRuns === 1 ? "run" : "runs"}${p.redRuns > 0 ? `, ${p.redRuns} red` : ""}`,
    `${p.reviews} ${p.reviews === 1 ? "review" : "reviews"}, ${p.blocking} blocking ${p.blocking === 1 ? "finding" : "findings"}`,
    back > 0 ? `sent back ${back === 1 ? "once" : `${back} times`}` : undefined,
  ]
    .filter((x) => x !== undefined)
    .join(" · ");
};

function VirtualMergeRows({
  rows,
  scrollRef,
  coverage,
  orderTitle,
  orderHref,
}: { rows: readonly MetricsMerge[]; scrollRef: RefObject<HTMLDivElement | null> } & Pick<MergeListProps, "coverage" | "orderTitle" | "orderHref">) {
  const anchorRef = useRef<HTMLTableRowElement>(null);
  const [scrollMargin, setScrollMargin] = useState(() => lastMergeScrollMargin);
  const observerRef = useRef<{ scroller: HTMLDivElement; disconnect: () => void } | null>(null);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const anchor = anchorRef.current;
    if (!scroller || !anchor) return;
    const measure = () => {
      const next = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      if (next > 0) lastMergeScrollMargin = next;
      setScrollMargin((prev) => (Math.abs(prev - next) < 1 ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(scroller);
    const frame = scroller.firstElementChild;
    if (frame !== null) ro.observe(frame);
    const disconnect = () => ro.disconnect();
    observerRef.current = { scroller, disconnect };
    return () => {
      disconnect();
      if (observerRef.current?.disconnect === disconnect) observerRef.current = null;
    };
  }, [scrollRef, rows.length]);
  // When the scroller mounts in the same commit as VirtualMergeRows (e.g. cached metrics), React attaches its ref
  // after this child's layout effect; install the observer once the commit completes.
  useEffect(() => {
    const scroller = scrollRef.current;
    const anchor = anchorRef.current;
    if (!scroller || !anchor || observerRef.current?.scroller === scroller) return;
    const measure = () => {
      const next = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      if (next > 0) lastMergeScrollMargin = next;
      setScrollMargin((prev) => (Math.abs(prev - next) < 1 ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(scroller);
    const frame = scroller.firstElementChild;
    if (frame !== null) ro.observe(frame);
    const disconnect = () => ro.disconnect();
    observerRef.current?.disconnect();
    observerRef.current = { scroller, disconnect };
    return () => {
      disconnect();
      if (observerRef.current?.disconnect === disconnect) observerRef.current = null;
    };
  }, [scrollRef, rows.length]);
  // TanStack Virtual returns a mutable instance the React Compiler can't memoize; this component opts out of it.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => {
      const m = rows[index];
      return m === undefined ? index : `${m.repo}#${m.prNumber ?? m.sha ?? m.mergedAt}`;
    },
    estimateSize: () => MERGE_ROW_ESTIMATE,
    overscan: 6,
    scrollMargin,
    initialRect: { width: 1000, height: 800 },
  });
  const virtualItems = virtualizer.getVirtualItems();
  const first = virtualItems[0];
  const last = virtualItems[virtualItems.length - 1];
  const padTop = first ? Math.max(0, first.start - scrollMargin) : virtualizer.getTotalSize();
  const padBottom = last ? Math.max(0, virtualizer.getTotalSize() - (last.end - scrollMargin)) : 0;
  return (
    <>
      <tr ref={anchorRef} aria-hidden style={padTop > 0 ? { height: padTop } : undefined}>
        <td colSpan={COLUMNS.length} style={SPACER_CELL} />
      </tr>
      {virtualItems.map((vi) => {
        const m = rows[vi.index];
        if (m === undefined) return null;
        return (
          <Row
            key={`${m.repo}#${m.prNumber ?? m.sha ?? m.mergedAt}`}
            m={m}
            coverage={coverage}
            orderTitle={orderTitle}
            orderHref={orderHref}
            rowRef={virtualizer.measureElement}
            index={vi.index}
          />
        );
      })}
      {padBottom > 0 ? (
        <tr aria-hidden style={{ height: padBottom }}>
          <td colSpan={COLUMNS.length} style={SPACER_CELL} />
        </tr>
      ) : null}
    </>
  );
}

const Row = memo(function Row({
  m,
  coverage,
  orderTitle,
  orderHref,
  rowRef,
  index,
}: { m: MetricsMerge; rowRef?: Ref<HTMLTableRowElement>; index?: number } & Pick<MergeListProps, "coverage" | "orderTitle" | "orderHref">) {
  const [expanded, setExpanded] = useState(false);
  const route = knownRoute(m.route);
  const href = orderHref(m);
  // An order off the board (done before the last day) is named by its number.
  const order = m.workstreamId === undefined ? undefined : (orderTitle(m.workstreamId) ?? "An order");
  const lines = m.additions === undefined && m.deletions === undefined ? "—" : `+${m.additions ?? 0} −${m.deletions ?? 0}`;
  return (
    <tr ref={rowRef} data-index={index}>
      <td>
        <Text size="xs" tone="quiet" tabular>
          {stampMs(Date.parse(m.mergedAt))}
        </Text>
      </td>
      <td>
        <span className={cx(s.cell)}>
          <details className={s.rowDetail} onToggle={(e) => setExpanded(e.currentTarget.open)}>
            <summary>{mergeName(m, coverage)}</summary>
            {expanded ? <Timings merge={m} /> : null}
          </details>
          {m.title !== undefined ? <Truncate size="xs" tone="quiet">{m.title}</Truncate> : null}
        </span>
      </td>
      <td>
        <span className={cx(s.routeCell)}>
          <span className={cx(s.swatch, route === undefined ? undefined : s[`s${ROUTE_SLOT[route]}`])} aria-hidden />
          <Text size="xs">{route === undefined ? "Merged" : ROUTE_LABEL[route]}</Text>
        </span>
      </td>
      <td>
        {order === undefined ? (
          <Text size="xs" tone="quiet">
            No order
          </Text>
        ) : href !== undefined ? (
          <a href={href}>
            <Truncate size="xs" tone="accent" expand="none">
              {order}
            </Truncate>
          </a>
        ) : (
          <Truncate size="xs">{order}</Truncate>
        )}
      </td>
      <td className={cx(s.num)}>
        <Text size="xs" tabular>
          {m.orderToMergedMs === undefined ? "—" : fmtMs(m.orderToMergedMs)}
        </Text>
      </td>
      <td className={cx(s.num)}>
        <Text size="xs" tabular>
          {m.prOpenToMergedMs === undefined ? "—" : fmtMs(m.prOpenToMergedMs)}
        </Text>
      </td>
      <td className={cx(s.num)} title={ciHint(m)}>
        <Text size="xs" tabular>
          {m.pipeline?.ciWallMs === undefined ? "—" : fmtMs(m.pipeline.ciWallMs)}
        </Text>
      </td>
      <td className={cx(s.num)}>
        <Text size="xs" tabular>
          {lines}
        </Text>
      </td>
      <td className={cx(s.num)}>
        <Text size="xs" tabular>
          {m.touches === 0 ? "—" : m.touches}
        </Text>
      </td>
    </tr>
  );
});
