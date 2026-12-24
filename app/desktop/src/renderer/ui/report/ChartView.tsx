// A ```chart block: line, area or bars (stacked, sideways), drawn as SVG at the report's width. Every bar and point
// has its name: bars whose names don't fit side by side lie on their side, and a line's turn. Hovering, or the arrow
// keys once the plot has focus, reads every series at one x; dated data offers range chips; the same rows are one
// press away as a sortable table.
import { memo, useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import { dateAxis, formatFull, formatTick, formatValue, rangeChips, risingScale, wrapName, type ReportChart } from "../../../shared/reportBlocks";
import { Segmented } from "../primitives/Segmented";
import { barPath, bandPath, END_GAP, linePath, stackOf, stackRun, TICK_SIZE, verticalGeometry, type VerticalGeometry } from "./chartGeometry";
import { textWidth, useWidth } from "./hooks";
import { Heading, Legend, Readout, readoutAt, seriesColor as color, type ReadoutRow } from "./parts";
import { SortTable, type TableCell } from "./SortTable";
import r from "./report.module.css";

type View = "chart" | "table";
const VIEWS = [
  { value: "chart", label: "Chart" },
  { value: "table", label: "Table" },
] as const;

/** The chart with only its last `count` points. */
function lastPoints(chart: ReportChart, count: number): ReportChart {
  if (count >= chart.x.length) return chart;
  const from = chart.x.length - count;
  return { ...chart, x: chart.x.slice(from), series: chart.series.map((s) => ({ name: s.name, values: s.values.slice(from) })) };
}

export const ChartView = memo(function ChartView({ chart, framed = true }: { chart: ReportChart; framed?: boolean }) {
  const axis = useMemo(() => dateAxis(chart.x), [chart.x]);
  const chips = useMemo(() => rangeChips(axis), [axis]);
  const [range, setRange] = useState<string>();
  const [view, setView] = useState<View>("chart");
  const chip = chips.find((c) => c.label === range) ?? chips[chips.length - 1];
  const shown = useMemo(() => (chip === undefined ? chart : lastPoints(chart, chip.count)), [chart, chip]);
  const from = chart.x.length - shown.x.length;
  const short = axis?.short.slice(from) ?? shown.x;
  const long = axis?.long.slice(from) ?? shown.x;
  const stacked = shown.stacked && shown.series.length > 1;

  const table = useMemo(() => {
    const columns = [axis !== undefined ? "Date" : "", ...shown.series.map((s) => s.name), ...(stacked ? ["Total"] : [])];
    const rows = shown.x.map((x, i) => {
      const cells: TableCell[] = [{ text: long[i] ?? x, sort: x }];
      let total = 0;
      for (const s of shown.series) {
        const v = s.values[i] ?? 0;
        total += v;
        cells.push({ text: formatFull(v, shown.unit), sort: v });
      }
      if (stacked) cells.push({ text: formatFull(total, shown.unit), sort: total });
      return cells;
    });
    return { columns, rows };
  }, [shown, long, stacked, axis]);

  const body = (
    <>
      <Heading title={chart.title} subtitle={chart.subtitle}>
        {chips.length > 1 ? (
          <Segmented label="Range" options={chips.map((c) => ({ value: c.label, label: c.label }))} value={chip?.label ?? ""} onChange={setRange} />
        ) : null}
        <Segmented<View> label="Show as" options={VIEWS} value={view} onChange={setView} />
      </Heading>
      {view === "table" ? (
        <SortTable columns={table.columns} rows={table.rows} label={chart.title ?? "Chart data"} />
      ) : (
        <>
          <Legend names={shown.series.map((s) => s.name)} line={shown.chart === "line"} />
          <Plot chart={shown} labels={short} readLabels={long} dated={axis !== undefined} />
        </>
      )}
    </>
  );
  return <div className={framed ? `${r.block} ${r.card}` : r.block}>{body}</div>;
});

/** What a plot's readout lists at one x: each series' value, the top of a stack first, then the total. */
function readoutRows(chart: ReportChart, i: number): ReadoutRow[] {
  const line = chart.chart === "line";
  // One series under a title that names it: the readout is just its value.
  if (chart.series.length === 1 && chart.title !== undefined) return [{ name: "", value: formatFull(chart.series[0]?.values[i] ?? 0, chart.unit) }];
  const rows: ReadoutRow[] = chart.series.map((s, slot) => ({ name: s.name, value: formatFull(s.values[i] ?? 0, chart.unit), slot, line }));
  if (chart.stacked && chart.series.length > 1) {
    rows.reverse();
    rows.push({
      name: "Total",
      value: formatFull(
        chart.series.reduce((t, s) => t + (s.values[i] ?? 0), 0),
        chart.unit,
      ),
    });
  }
  return rows;
}

/** Arrow keys, Home and End move a readout along `n` points; Escape puts it away. */
function stepKey(e: KeyboardEvent, at: number | undefined, n: number, keys: readonly [string, string]): number | undefined | null {
  const now = at ?? n - 1;
  if (e.key === keys[0]) return Math.max(0, at === undefined ? now : now - 1);
  if (e.key === keys[1]) return Math.min(n - 1, at === undefined ? now : now + 1);
  if (e.key === "Home") return 0;
  if (e.key === "End") return n - 1;
  if (e.key === "Escape") return undefined;
  return null;
}

function summary(chart: ReportChart, sideways = false): string {
  const kind = sideways ? "sideways bar" : chart.stacked ? `stacked ${chart.chart}` : chart.chart;
  return `${chart.title ?? "Chart"}: ${kind} chart of ${chart.series.map((s) => s.name).join(", ")}. Arrow keys read the values.`;
}

interface PlotProps {
  readonly chart: ReportChart;
  readonly labels: readonly string[];
  readonly readLabels: readonly string[];
}

/** The chart at the width it has, bars on their side when asked or when their names don't fit side by side. */
function Plot({ chart, labels, readLabels, dated }: PlotProps & { dated: boolean }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const height = width > 0 && width < 420 ? 190 : 230;
  const scale = useMemo(() => dated || risingScale(chart.x), [dated, chart.x]);
  const g = useMemo(() => (width > 0 ? verticalGeometry(chart, labels, width, height, scale) : undefined), [chart, labels, width, height, scale]);
  const sideways = chart.horizontal || (chart.chart === "bar" && !scale && g?.named === false);
  return (
    <div ref={box} className={r.fill} style={g === undefined ? { height } : undefined}>
      {g === undefined ? null : sideways ? <Sideways chart={chart} width={width} /> : <Upright chart={chart} readLabels={readLabels} g={g} />}
    </div>
  );
}

function Upright({ chart, readLabels, g }: { chart: ReportChart; readLabels: readonly string[]; g: VerticalGeometry }) {
  const [at, setAt] = useState<number>();
  const n = chart.x.length;
  const pick = (clientX: number, el: Element) => {
    if (n === 0) return;
    const x = clientX - el.getBoundingClientRect().left;
    const i = chart.chart === "bar" ? Math.floor((x - g.left) / g.band) : Math.round(((x - g.left) / Math.max(1, g.right - g.left)) * (n - 1));
    setAt(Math.min(n - 1, Math.max(0, i)));
  };
  const key = (e: KeyboardEvent) => {
    const next = stepKey(e, at, n, ["ArrowLeft", "ArrowRight"]);
    if (next === null) return;
    e.preventDefault();
    setAt(next);
  };
  return (
    <div
      className={r.plot}
      style={{ height: g.height }}
      tabIndex={0}
      aria-label={summary(chart)}
      onKeyDown={key}
      onFocus={() => setAt((a) => a ?? n - 1)}
      onBlur={() => setAt(undefined)}
      onPointerMove={(e: PointerEvent<HTMLDivElement>) => pick(e.clientX, e.currentTarget)}
      onPointerLeave={() => setAt(undefined)}
    >
      <UprightMarks chart={chart} g={g} at={at} />
      {at !== undefined ? (
        <Readout head={readLabels[at] ?? ""} rows={readoutRows(chart, at)} style={readoutAt(g.xs[at] ?? 0, g.width, g.top)} />
      ) : null}
    </div>
  );
}

function UprightMarks({ chart, g, at }: { chart: ReportChart; g: VerticalGeometry; at: number | undefined }) {
  const n = chart.x.length;
  const k = chart.series.length;
  const bar = chart.chart === "bar";
  const stacked = g.stack !== undefined;
  const zero = g.y(Math.max(g.ticks[0] ?? 0, Math.min(0, g.ticks[g.ticks.length - 1] ?? 0)));
  const groupW = Math.min(stacked || k === 1 ? 24 : 24 * k + 2 * (k - 1), g.band * 0.68);
  const barW = stacked ? groupW : Math.max(2, (groupW - 2 * (k - 1)) / k);
  const single = bar && k === 1;
  const tipLabels = single && n <= 14 && chart.series[0]?.values.every((v) => textWidth(formatValue(v, chart.unit), TICK_SIZE) <= g.band - 4) === true;
  return (
    <svg width={g.width} height={g.height} aria-hidden>
      {g.unitLabel !== undefined ? (
        <text className={r.unitLabel} x={0} y={g.top - 12}>
          {g.unitLabel}
        </text>
      ) : null}
      {g.ticks.map((t) => (
        <g key={t}>
          <line className={t === 0 ? r.axis : r.grid} x1={g.left} x2={g.right} y1={Math.round(g.y(t)) + 0.5} y2={Math.round(g.y(t)) + 0.5} />
          <text className={r.tick} x={g.left - 8} y={g.y(t)} dy="0.32em" textAnchor="end">
            {formatTick(t, chart.unit, Math.max(...g.ticks.map(Math.abs)))}
          </text>
        </g>
      ))}
      {g.shownX.map(({ i, text, anchor }) => {
        const x = g.xs[i] ?? 0;
        const y = g.bottom + (g.slanted ? 14 : 17);
        return (
          <text key={i} className={r.tick} x={x} y={y} textAnchor={anchor} transform={g.slanted ? `rotate(-45 ${String(x)} ${String(y)})` : undefined}>
            {text}
          </text>
        );
      })}
      {bar && at !== undefined ? <rect className={r.band} x={g.left + g.band * at} y={g.top} width={g.band} height={g.bottom - g.top} /> : null}
      {!bar && at !== undefined ? (
        <line className={r.cross} x1={Math.round(g.xs[at] ?? 0) + 0.5} x2={Math.round(g.xs[at] ?? 0) + 0.5} y1={g.top} y2={g.bottom} />
      ) : null}
      {bar
        ? chart.series.map((s, si) => (
            <g key={s.name} fill={color(si)}>
              {s.values.map((v, i) => {
                const cx = g.xs[i] ?? 0;
                if (g.stack !== undefined) {
                  const [lo, hi] = g.stack[si]?.[i] ?? [0, 0];
                  const top = si === k - 1 || chart.series.slice(si + 1).every((u) => (u.values[i] ?? 0) === 0);
                  const run = stackRun(g.y(lo), g.y(hi), si > 0 && lo !== 0);
                  return run === undefined ? null : <path key={i} d={barPath(cx - barW / 2, barW, run[0], run[1], false, top)} />;
                }
                const x = cx - groupW / 2 + si * (barW + 2);
                return <path key={i} d={barPath(x, barW, zero, g.y(v), false)} />;
              })}
            </g>
          ))
        : chart.series.map((s, si) => {
            const upper = g.stack?.[si]?.map(([, hi]) => g.y(hi)) ?? s.values.map(g.y);
            const lower = g.stack?.[si]?.map(([lo]) => g.y(lo)) ?? s.values.map(() => zero);
            return (
              <g key={s.name}>
                {chart.chart === "area" ? <path d={bandPath(g.xs, upper, lower)} fill={color(si)} opacity={stacked ? 0.2 : 0.1} /> : null}
                <path d={linePath(g.xs, upper)} fill="none" stroke={color(si)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              </g>
            );
          })}
      {tipLabels
        ? chart.series[0]?.values.map((v, i) => (
            // Under a negative bar's end, unless that's in the x labels: then above its base, at 0.
            <text key={i} className={r.barValue} x={g.xs[i]} y={v >= 0 ? g.y(v) - 6 : g.y(v) + 14 <= g.bottom - 3 ? g.y(v) + 14 : zero - 6} textAnchor="middle">
              {formatValue(v, chart.unit)}
            </text>
          ))
        : null}
      {!bar
        ? chart.series.map((s, si) => {
            const i = at ?? n - 1;
            const v = g.stack?.[si]?.[i]?.[1] ?? s.values[i] ?? 0;
            return <circle key={s.name} className={r.ring} cx={g.xs[i]} cy={g.y(v)} r={4} fill={color(si)} />;
          })
        : null}
      {g.ends.map((e) => {
        const x = g.right + END_GAP;
        const nameW = e.name === "" ? 0 : textWidth(e.name, TICK_SIZE, 600) + 5;
        return (
          <g key={e.slot}>
            {Math.abs(e.y - e.pointY) > 3 ? <line className={r.grid} x1={g.right + 5} x2={x - 2} y1={e.pointY} y2={e.y} /> : null}
            {e.name !== "" ? (
              <text className={r.endName} x={x} y={e.y} dy="0.32em">
                {e.name}
              </text>
            ) : null}
            <text className={r.endValue} x={x + nameW} y={e.y} dy="0.32em">
              {e.value}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** How far apart a name's lines are, in a sideways bar's row. */
const NAME_LINE = 16;

/** Bars running sideways: the names down the left, a long one on more lines, each bar's value at its tip, no value axis. */
function Sideways({ chart, width }: { chart: ReportChart; width: number }) {
  const [at, setAt] = useState<number>();
  const n = chart.x.length;
  const k = chart.series.length;
  const stacked = chart.stacked && k > 1;
  const geo = useMemo(() => {
    const stack = stacked ? stackOf(chart.series, n) : undefined;
    const ends = stack !== undefined ? (stack[k - 1] ?? []).map(([, hi]) => hi) : chart.series.flatMap((s) => s.values.slice(0, n));
    const lo = Math.min(0, ...ends);
    const hi = Math.max(0, ...ends);
    const names = chart.x.map((x) => wrapName(x, width * 0.34, (s) => textWidth(s, 13)));
    const labelW = Math.max(0, ...names.flat().map((s) => textWidth(s, 13)));
    const valueW = Math.max(0, ...ends.map((v) => textWidth(formatValue(v, chart.unit), TICK_SIZE)));
    const barH = stacked || k === 1 ? 18 : Math.max(8, Math.min(14, 40 / k));
    const groupH = stacked || k === 1 ? barH : k * barH + 2 * (k - 1);
    const tops = [0];
    for (const lines of names) tops.push((tops[tops.length - 1] ?? 0) + Math.max(groupH, lines.length * NAME_LINE) + 14);
    const x0 = Math.ceil(labelW) + 14;
    const negW = lo < 0 ? valueW + 8 : 0;
    const x1 = Math.max(x0 + 40, width - valueW - 10);
    const sx = (v: number) => x0 + negW + ((v - lo) / (hi - lo || 1)) * (x1 - x0 - negW);
    return { stack, names, tops, barH, groupH, x0, sx, height: tops[n] ?? 0 };
  }, [chart, width, n, k, stacked]);
  const key = (e: KeyboardEvent) => {
    const next = stepKey(e, at, n, ["ArrowUp", "ArrowDown"]);
    if (next === null) return;
    e.preventDefault();
    setAt(next);
  };
  const pick = (clientY: number, el: Element) => {
    const y = clientY - el.getBoundingClientRect().top;
    const i = geo.tops.findIndex((top, k) => y >= top && y < (geo.tops[k + 1] ?? top));
    setAt(i === -1 ? undefined : i);
  };
  return (
    <div
      className={r.plot}
      style={{ height: geo.height }}
      tabIndex={0}
      aria-label={summary(chart, true)}
      onKeyDown={key}
      onFocus={() => setAt((a) => a ?? 0)}
      onBlur={() => setAt(undefined)}
      onPointerMove={(e: PointerEvent<HTMLDivElement>) => pick(e.clientY, e.currentTarget)}
      onPointerLeave={() => setAt(undefined)}
    >
        <svg width={width} height={geo.height} aria-hidden>
          {at !== undefined ? <rect className={r.band} x={0} y={(geo.tops[at] ?? 0) + 1} width={width} height={(geo.tops[at + 1] ?? 0) - (geo.tops[at] ?? 0) - 2} /> : null}
          <line className={r.axis} x1={Math.round(geo.sx(0)) + 0.5} x2={Math.round(geo.sx(0)) + 0.5} y1={2} y2={geo.height - 2} />
          {geo.names.map((lines, i) => {
            const mid = ((geo.tops[i] ?? 0) + (geo.tops[i + 1] ?? 0)) / 2;
            const top = mid - geo.groupH / 2;
            const zero = geo.sx(0);
            const marks =
              geo.stack !== undefined
                ? chart.series.map((s, si) => {
                    const [lo, hi] = geo.stack?.[si]?.[i] ?? [0, 0];
                    const last = si === k - 1 || chart.series.slice(si + 1).every((u) => (u.values[i] ?? 0) === 0);
                    const run = stackRun(geo.sx(lo), geo.sx(hi), si > 0 && lo !== 0);
                    return run === undefined ? null : <path key={s.name} d={barPath(top, geo.barH, run[0], run[1], true, last)} fill={color(si)} />;
                  })
                : chart.series.map((s, si) => (
                    <path key={s.name} d={barPath(top + si * (geo.barH + 2), geo.barH, zero, geo.sx(s.values[i] ?? 0), true)} fill={color(si)} />
                  ));
            const tips =
              geo.stack !== undefined
                ? [{ v: geo.stack[k - 1]?.[i]?.[1] ?? 0, y: mid }]
                : chart.series.map((s, si) => ({ v: s.values[i] ?? 0, y: top + si * (geo.barH + 2) + geo.barH / 2 }));
            return (
              <g key={i}>
                <text className={r.category} textAnchor="end">
                  {lines.map((line, li) => (
                    <tspan key={li} x={geo.x0 - 10} y={mid + (li - (lines.length - 1) / 2) * NAME_LINE} dy="0.34em">
                      {line}
                    </tspan>
                  ))}
                </text>
                {marks}
                {tips.map((t, ti) => (
                  <text
                    key={ti}
                    className={r.barValue}
                    x={t.v >= 0 ? geo.sx(t.v) + 6 : geo.sx(t.v) - 6}
                    y={t.y}
                    dy="0.34em"
                    textAnchor={t.v >= 0 ? "start" : "end"}
                  >
                    {formatValue(t.v, chart.unit)}
                  </text>
                ))}
              </g>
            );
          })}
        </svg>
      {at !== undefined ? (
        <Readout
          head={chart.x[at] ?? ""}
          rows={readoutRows(chart, at)}
          style={at < n / 2 || n < 3 ? { left: geo.x0, top: geo.tops[at + 1] } : { left: geo.x0, bottom: geo.height - (geo.tops[at] ?? 0) }}
        />
      ) : null}
    </div>
  );
}
