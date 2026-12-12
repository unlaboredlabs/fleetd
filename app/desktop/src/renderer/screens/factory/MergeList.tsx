// The merge list: one row per landed change, the table every chart's numbers can be read from without a hover.
// Sorts by any column; "Copy as table" puts the rows on the clipboard as CSV. A click on a chart's column narrows it
// to those days, until "Show all". The first hundred rows show until you ask for the rest.
import { ArrowDown, ArrowUp } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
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
  { key: "toMerged", label: "Order to merged", width: "9%", num: true },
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
}

/** Rows painted on the first frame before filling the rest of `FIRST_ROWS` across subsequent frames. */
const INITIAL_CHUNK = 25;
const CHUNK_STEP = 45;

export const MergeList = memo(function MergeList({ merges, total, coverage, sort, onSort, narrowed, onShowAll, orderTitle, orderHref }: MergeListProps) {
  const [every, setEvery] = useState(false);
  const rows = useMemo(() => (every ? merges : merges.slice(0, FIRST_ROWS)), [every, merges]);
  const hasRaf = typeof requestAnimationFrame === "function";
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
            {visibleRows.map((m) => (
              <Row key={`${m.repo}#${m.prNumber ?? m.sha ?? m.mergedAt}`} m={m} coverage={coverage} orderTitle={orderTitle} orderHref={orderHref} />
            ))}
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

const Row = memo(function Row({ m, coverage, orderTitle, orderHref }: { m: MetricsMerge } & Pick<MergeListProps, "coverage" | "orderTitle" | "orderHref">) {
  const [expanded, setExpanded] = useState(false);
  const route = knownRoute(m.route);
  const href = orderHref(m);
  // An order off the board (done before the last day) is named by its number.
  const order = m.workstreamId === undefined ? undefined : (orderTitle(m.workstreamId) ?? "An order");
  const lines = m.additions === undefined && m.deletions === undefined ? "—" : `+${m.additions ?? 0} −${m.deletions ?? 0}`;
  return (
    <tr>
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
