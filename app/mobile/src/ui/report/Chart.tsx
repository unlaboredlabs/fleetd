// A report's ```chart on the phone: line, area and bar (grouped, stacked, sideways), drawn as the desktop draws it
// (app/desktop/src/renderer/ui/report), in the shared palette, fitted to the width: bars whose names don't fit side by
// side lie on their side, and a line's names turn, so every bar and point has its own. A tap reads out every series at
// that point, a sideways drag runs the readout along the chart, and a tap on the same point puts it away; VoiceOver
// steps through the points by swiping up and down. Range chips (4W · 8W · 12W) show the last so many points of dated
// data, and Chart | Table swaps the picture for its numbers, the one view that scrolls sideways.
import { useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import Svg, { Circle, Line, Path, Text as SvgText } from "react-native-svg";
import { along, axisUnit, barPath, BARS_RIGHT, dateAxis, endLabels, formatFull, formatTick, formatValue, LABEL_PAD, lastPoints, liesDown, nearestIndex, pointIn, rangeChips, risingScale, seriesColor, shownLabels, sideways, SLANT_MAX, slantNames, stackGap, textWidth, tipLeft, valueAxis, wrapName, type ReportChart } from "../../report";
import { shape, space, type } from "../../theme";
import type { Inline } from "../../markdown";
import { haptics } from "../haptics";
import { Grid } from "../Markdown";
import { dur, ease } from "../motion";
import { BlockCard, CARD_PAD, Heading, Key, Legend, useLook } from "./parts";
import { Scrub } from "./Scrub";
import { Segmented } from "./Segmented";

/** Axis and end-label type: 11 pt, at a fixed size, since the room for it is worked out ahead. */
const TICK = 11;
const PLOT_H = 184;
/** Room under the plot for the x labels. */
const X_ROOM = 22;
const BAR_MAX = 24;
const GAP = 2;
const RADIUS = 4;
const END_GAP = 16;
/** Room over the plot for the unit, when its ticks don't carry it. */
const UNIT_ROOM = 16;

const cellText = (text: string): Inline[] => [{ t: "text", text }];

export function Chart({ block }: { block: ReportChart }) {
  const { t, theme, look } = useLook();
  const [width, setWidth] = useState(0);
  const [view, setView] = useState<"chart" | "table">("chart");
  const axis = useMemo(() => dateAxis(block.x), [block.x]);
  const chips = useMemo(() => rangeChips(axis), [axis]);
  const [range, setRange] = useState<number | undefined>(undefined);
  const count = range ?? block.x.length;
  const c = useMemo(() => lastPoints(block, count), [block, count]);
  const labels = useMemo(() => {
    if (axis === undefined) return { short: c.x, long: c.x };
    const from = axis.short.length - c.x.length;
    return { short: axis.short.slice(from), long: axis.long.slice(from) };
  }, [axis, c.x]);
  const colors = block.series.map((_, i) => seriesColor(i, theme));
  const scale = useMemo(() => axis !== undefined || risingScale(c.x), [axis, c.x]);
  const shape = block.chart === "line" ? "line" : "box";
  const many = block.series.length > 1;

  const table = useMemo(() => {
    const header = [cellText(block.horizontal || axis === undefined ? "" : "Date"), ...block.series.map((s) => cellText(s.name)), ...(block.stacked ? [cellText("Total")] : [])];
    const rows = c.x.map((_, i) => [
      cellText(labels.long[i] ?? ""),
      ...c.series.map((s) => cellText(formatFull(s.values[i] ?? 0, block.unit))),
      ...(block.stacked ? [cellText(formatFull(c.series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0), block.unit))] : []),
    ]);
    return { header, rows };
  }, [block, c, labels, axis]);

  return (
    <BlockCard>
      <Heading title={block.title} subtitle={block.subtitle} t={t} />
      <View style={styles.controls}>
        {chips.length > 0 ? (
          <Segmented
            label="Range"
            ground={look.card}
            options={chips.map((ch) => ({ value: String(ch.count), label: ch.label }))}
            value={String(count)}
            onChange={(v) => setRange(Number(v))}
          />
        ) : (
          <View />
        )}
        <Segmented
          label="View"
          ground={look.card}
          options={[
            { value: "chart", label: "Chart" },
            { value: "table", label: "Table" },
          ]}
          value={view}
          onChange={setView}
        />
      </View>
      {view === "table" ? (
        <Grid header={table.header} rows={table.rows} ink={t.label} rule={look.hairline} ground={look.card} bleed={CARD_PAD} />
      ) : (
        <View onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))}>
          {many ? <Legend items={block.series.map((s, i) => ({ name: s.name, color: colors[i] ?? "" }))} shape={shape} t={t} /> : null}
          {width > 0 ? <Drawn c={c} labels={labels} colors={colors} width={width} scale={scale} /> : <View style={{ height: PLOT_H + X_ROOM }} />}
        </View>
      )}
    </BlockCard>
  );
}

interface PlotProps {
  c: ReportChart;
  labels: { short: readonly string[]; long: readonly string[] };
  colors: readonly string[];
  width: number;
}

/** The chart, bars on their side when asked or when their names (not a `scale`'s dates and numbers) don't fit. */
const Drawn = ({ scale, ...p }: PlotProps & { scale: boolean }) =>
  p.c.horizontal || (!scale && liesDown(p.c, p.labels.short, p.width, TICK)) ? <Bars {...p} /> : <Plot {...p} scale={scale} />;

/**
 * Each series' value at `i`, top to bottom as the stack draws, and the stack's total. One series under a title that
 * names it reads as just its value, as the desktop's.
 */
const readoutRows = (c: ReportChart, i: number, colors: readonly string[]) => {
  const bare = c.series.length === 1 && c.title !== undefined;
  const rows = c.series.map((s, k) => ({ name: bare ? "" : s.name, value: s.values[i] ?? 0, color: colors[k] ?? "" }));
  return c.stacked ? rows.slice().reverse() : rows;
};

/**
 * The tapped point, as an index into the `n` points drawn now. A range chip changing them forgets it, so the readout
 * never shows a point that isn't there and no bar stays dimmed.
 */
function usePoint(n: number) {
  const [picked, setPicked] = useState<{ i: number; n: number } | undefined>(undefined);
  if (picked !== undefined && picked.n !== n) setPicked(undefined);
  const setAt = (next: number | undefined | ((a: number | undefined) => number | undefined)) =>
    setPicked((p) => {
      const i = typeof next === "function" ? next(pointIn(p, n)) : next;
      return i === undefined ? undefined : { i, n };
    });
  return [pointIn(picked, n), setAt] as const;
}

/** Line, area and upright bars. */
function Plot({ c, labels, colors, width, scale }: PlotProps & { scale: boolean }) {
  const { t, look } = useLook();
  const n = c.x.length;
  const [at, setAt] = usePoint(n);
  const bar = c.chart === "bar";
  const { ticks, tickText, left: axisW } = valueAxis(c, TICK);
  const lo = ticks[0] ?? 0;
  const hi = ticks[ticks.length - 1] ?? 1;
  const unit = axisUnit(c.unit);

  // End labels on lines and areas, ≤ 4 series, where they don't collide: the right gutter is theirs.
  const last = n - 1;
  // One series: the title names it, so its end label is just the value.
  const ends = c.series.map((s, k) => ({ name: c.series.length === 1 ? "" : s.name, value: formatValue(s.values[last] ?? 0, c.unit), top: c.stacked ? c.series.slice(0, k + 1).reduce((sum, x) => sum + (x.values[last] ?? 0), 0) : (s.values[last] ?? 0) }));
  const endRoom = Math.max(...ends.map((e) => (e.name === "" ? 0 : textWidth(e.name, TICK, true) + 4) + textWidth(e.value, TICK))) + 10;
  const wantsEnds = !bar && c.series.length <= 4 && endRoom < width * 0.4;
  const y = (v: number) => PLOT_H - ((v - lo) / (hi - lo || 1)) * PLOT_H;
  const endYs = wantsEnds ? endLabels(ends.map((e) => y(e.top)), END_GAP, 4, PLOT_H - 4) : undefined;
  const right = endYs === undefined ? BARS_RIGHT : endRoom;
  // Names under a line that don't all fit side by side turn, each ending at its point.
  const fit = shownLabels(labels.short, Math.max(40, width - axisW - right), TICK, bar);
  const slant = bar || scale || fit.length === n ? undefined : slantNames(labels.short.map((s) => textWidth(s, TICK)), axisW, width - right);
  const left = slant?.left ?? axisW;
  const xRoom = slant?.drop ?? X_ROOM;
  const plotW = Math.max(40, width - left - right);
  const x = (i: number) => left + along(i, n, plotW, bar);

  // Stacked tops: each series' cumulative value at each point.
  const tops = useMemo(() => {
    const acc = new Array<number>(n).fill(0);
    return c.series.map((s) => s.values.map((v, i) => (c.stacked ? (acc[i] = (acc[i] ?? 0) + v) : v)));
  }, [c, n]);

  const marks: React.ReactNode[] = [];
  if (bar) {
    const band = plotW / Math.max(1, n);
    const k = c.stacked ? 1 : c.series.length;
    const w = Math.max(2, Math.min(BAR_MAX, (band * 0.72 - (k - 1) * GAP) / k));
    const groupW = k * w + (k - 1) * GAP;
    for (let i = 0; i < n; i++) {
      const dim = at !== undefined && at !== i;
      const x0 = x(i) - groupW / 2;
      c.series.forEach((s, j) => {
        const v = s.values[i] ?? 0;
        const top = tops[j]?.[i] ?? 0;
        const base = c.stacked ? top - v : 0;
        const isTop = !c.stacked || c.series.slice(j + 1).every((r) => (r.values[i] ?? 0) === 0);
        const yTop = y(Math.max(top, base));
        const yBase = y(Math.min(top, base));
        if (yBase - yTop <= 0) return;
        // A stacked segment leaves a 2 pt gap of the card under the one above it (less under a thin one).
        const yBottom = yBase - (c.stacked && j > 0 && v > 0 ? stackGap(yBase - yTop, GAP) : 0);
        const bx = c.stacked ? x0 : x0 + j * (w + GAP);
        const d = isTop ? barPath(bx, yTop, w, yBottom - yTop, RADIUS, false) : `M${String(bx)},${String(yTop)}h${String(w)}V${String(yBottom)}h${String(-w)}Z`;
        if (d !== "") marks.push(<Path key={`${String(i)}:${String(j)}`} d={d} fill={colors[j] ?? ""} opacity={dim ? 0.4 : 1} />);
      });
    }
  } else {
    c.series.forEach((s, j) => {
      const pts = (tops[j] ?? []).map((v, i) => `${(Math.round(x(i) * 10) / 10).toString()},${(Math.round(y(v) * 10) / 10).toString()}`);
      const line = `M${pts.join("L")}`;
      if (c.chart === "area") {
        const under = c.stacked && j > 0 ? (tops[j - 1] ?? []).map((v, i) => `${String(x(i))},${String(y(v))}`).reverse() : [`${String(x(n - 1))},${String(y(Math.max(lo, 0)))}`, `${String(x(0))},${String(y(Math.max(lo, 0)))}`];
        marks.push(<Path key={`a${String(j)}`} d={`${line}L${under.join("L")}Z`} fill={colors[j] ?? ""} opacity={c.stacked ? 0.22 : 0.1} />);
      }
      marks.push(<Path key={`l${String(j)}`} d={line} stroke={colors[j] ?? ""} strokeWidth={2} fill="none" strokeLinejoin="round" strokeLinecap="round" />);
    });
    // End dots, ringed in the card's colour.
    c.series.forEach((_, j) => {
      const v = tops[j]?.[n - 1];
      if (v === undefined || at !== undefined) return;
      marks.push(<Circle key={`e${String(j)}`} cx={x(n - 1)} cy={y(v)} r={4} fill={colors[j] ?? ""} stroke={look.card} strokeWidth={2} />);
    });
  }

  const pick = (px: number, tap: boolean) => {
    const i = nearestIndex(px - left, n, plotW, bar);
    if (tap && (i === undefined || i === at)) return setAt(undefined);
    if (i !== at) {
      if (i !== undefined) haptics.select();
      setAt(i);
    }
  };
  const step = (by: number) => setAt((a) => Math.min(n - 1, Math.max(0, (a ?? (by > 0 ? -1 : n)) + by)));
  const rows = at === undefined ? [] : readoutRows(c, at, colors);
  const said = at === undefined ? "Swipe up or down to read the values" : `${labels.long[at] ?? ""}: ${rows.map((r) => `${r.name} ${formatFull(r.value, c.unit)}`.trim()).join(", ")}`;

  return (
    <Scrub
      onPoint={(px) => pick(px, false)}
      onTap={(px) => pick(px, true)}
      style={{ height: PLOT_H + xRoom, marginTop: unit === undefined ? space.md : space.md + UNIT_ROOM }}
    >
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={`${c.chart === "bar" ? "Bar" : c.chart === "area" ? "Area" : "Line"} chart${c.title === undefined ? "" : `, ${c.title}`}`}
        accessibilityValue={{ text: said }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(e) => step(e.nativeEvent.actionName === "increment" ? 1 : -1)}
        style={StyleSheet.absoluteFill}
      >
        <Svg width={width} height={PLOT_H + xRoom}>
          {ticks.map((v) => (
            <Line key={v} x1={left} x2={left + plotW} y1={y(v)} y2={y(v)} stroke={v === 0 ? look.rule : look.grid} strokeWidth={1} />
          ))}
          {marks}
          {at !== undefined && !bar ? <Line x1={x(at)} x2={x(at)} y1={0} y2={PLOT_H} stroke={t.tertiary} strokeWidth={1} /> : null}
          {at !== undefined && !bar
            ? c.series.map((_, j) => <Circle key={`h${String(j)}`} cx={x(at)} cy={y(tops[j]?.[at] ?? 0)} r={4} fill={colors[j] ?? ""} stroke={look.card} strokeWidth={2} />)
            : null}
          {slant === undefined
            ? null
            : labels.short.map((name, i) =>
                (last - i) % slant.every === 0 ? (
                  <SvgText key={`n${String(i)}`} x={x(i)} y={PLOT_H + 14} fontSize={TICK} fill={t.quiet} textAnchor="end" rotation={-45} originX={x(i)} originY={PLOT_H + 14}>
                    {cutName(name)}
                  </SvgText>
                ) : null,
              )}
        </Svg>
        {unit === undefined ? null : (
          <Text maxFontSizeMultiplier={1} numberOfLines={1} style={[styles.unit, { color: t.quiet }]}>
            {unit}
          </Text>
        )}
        {ticks.map((v, i) => (
          <Text key={v} numberOfLines={1} maxFontSizeMultiplier={1} style={[styles.tick, styles.yTick, { color: t.quiet, top: y(v) - 7, left: left - axisW, width: axisW - 6 }]}>
            {tickText[i]}
          </Text>
        ))}
        {(slant === undefined ? fit : []).map((i) => {
          const w = textWidth(labels.short[i] ?? "", TICK) + LABEL_PAD;
          const l = Math.min(Math.max(x(i) - w / 2, left - 4), left + plotW + 4 - w);
          return (
            <Text key={i} maxFontSizeMultiplier={1} numberOfLines={1} style={[styles.tick, styles.xTick, { color: t.quiet, left: l, width: w, top: PLOT_H + 6 }]}>
              {labels.short[i]}
            </Text>
          );
        })}
        {endYs === undefined || at !== undefined
          ? null
          : ends.map((e, j) => (
              <Text key={e.name} maxFontSizeMultiplier={1} numberOfLines={1} style={[styles.tick, styles.end, { left: left + plotW + 8, top: (endYs[j] ?? 0) - 7 }]}>
                {e.name === "" ? null : <Text style={[styles.endName, { color: t.label }]}>{`${e.name} `}</Text>}
                <Text style={{ color: t.quiet }}>{e.value}</Text>
              </Text>
            ))}
        {at === undefined ? null : <Readout title={labels.long[at] ?? ""} rows={rows} unit={c.unit} total={c.stacked} shape={bar ? "box" : "line"} anchor={x(at)} width={width} />}
      </View>
    </Scrub>
  );
}

/** A name on a slant, cut where it would run past the room for it; the readout has it whole. */
function cutName(name: string): string {
  if (textWidth(name, TICK) <= SLANT_MAX) return name;
  let end = name.length;
  while (end > 1 && textWidth(`${name.slice(0, end)}…`, TICK) > SLANT_MAX) end--;
  return `${name.slice(0, end).trimEnd()}…`;
}

/** How far apart a name's lines are, in a sideways bar's row. */
const NAME_LINE = 18;

/** Sideways bars: the names down the left, a long one on more lines, each bar's value at its tip. */
function Bars({ c, labels, colors, width }: PlotProps) {
  const { t, look } = useLook();
  const n = c.x.length;
  const [at, setAt] = usePoint(n);
  const k = c.stacked ? 1 : c.series.length;
  const thick = k === 1 ? 20 : Math.max(8, Math.min(14, 28 / k));
  const groupH = k * thick + (k - 1) * GAP;
  const names = labels.short.map((s) => wrapName(s, width * 0.38 - 4, (w) => textWidth(w, 13)));
  const nameW = Math.max(...names.flat().map((s) => textWidth(s, 13))) + 4;
  // Each row's top, and under the last the rows' whole height.
  const tops = [0];
  for (const lines of names) tops.push((tops[tops.length - 1] ?? 0) + Math.max(groupH, lines.length * NAME_LINE) + 12);
  const rowsH = tops[n] ?? 0;
  const mid = (i: number) => ((tops[i] ?? 0) + (tops[i + 1] ?? 0)) / 2;
  const tip = (v: number) => formatValue(v, c.unit);
  const totals = c.x.map((_, i) => (c.stacked ? c.series.reduce((s, x) => s + (x.values[i] ?? 0), 0) : Math.max(...c.series.map((s) => s.values[i] ?? 0))));
  const tipW = Math.max(...totals.map((v) => textWidth(tip(v), TICK))) + 8;
  const showTips = k === 1 || c.stacked;
  // Every value a bar reaches: a stack's running sums, else each value, negative ones running left of 0.
  const reach = c.stacked ? c.x.flatMap((_, i) => c.series.map((_, j) => c.series.slice(0, j + 1).reduce((s, x) => s + (x.values[i] ?? 0), 0))) : c.series.flatMap((s) => s.values.slice());
  const { ticks, sx } = sideways(reach, { nameW, gap: space.sm, tipW, tips: showTips, width });
  const scale = Math.max(...ticks.map(Math.abs));
  const height = rowsH + X_ROOM;

  const marks: React.ReactNode[] = [];
  for (let i = 0; i < n; i++) {
    const dim = at !== undefined && at !== i;
    const top = mid(i) - groupH / 2;
    let acc = 0;
    c.series.forEach((s, j) => {
      const v = s.values[i] ?? 0;
      const isEnd = !c.stacked || c.series.slice(j + 1).every((r) => (r.values[i] ?? 0) === 0);
      const y0 = c.stacked ? top : top + j * (thick + GAP);
      let d: string;
      if (c.stacked) {
        const from = sx(acc);
        const x0 = from + (j > 0 && acc > 0 ? stackGap(sx(acc + v) - sx(acc), GAP) : 0);
        const w = sx(acc + v) - x0;
        acc += v;
        d = isEnd ? barPath(x0, y0, w, thick, RADIUS, true) : w > 0 ? `M${String(x0)},${String(y0)}h${String(w)}v${String(thick)}h${String(-w)}Z` : "";
      } else {
        // From 0 to the value: right of the axis, or left of it with its end rounded there.
        d = barPath(sx(Math.min(0, v)), y0, Math.abs(sx(v) - sx(0)), thick, RADIUS, true, v < 0);
      }
      if (d !== "") marks.push(<Path key={`${String(i)}:${String(j)}`} d={d} fill={colors[j] ?? ""} opacity={dim ? 0.4 : 1} />);
    });
  }

  const pick = (py: number, tap: boolean) => {
    const i = py < 0 || py > rowsH ? undefined : Math.max(0, tops.findLastIndex((y, k) => k < n && py >= y));
    if (tap && (i === undefined || i === at)) return setAt(undefined);
    if (i !== at) {
      if (i !== undefined) haptics.select();
      setAt(i);
    }
  };
  const step = (by: number) => setAt((a) => Math.min(n - 1, Math.max(0, (a ?? (by > 0 ? -1 : n)) + by)));
  const rows = at === undefined ? [] : readoutRows(c, at, colors);
  const said = at === undefined ? "Swipe up or down to read the values" : `${labels.long[at] ?? ""}: ${rows.map((r) => `${r.name} ${formatFull(r.value, c.unit)}`.trim()).join(", ")}`;

  return (
    <Scrub onPoint={(_, py) => pick(py, false)} onTap={(_, py) => pick(py, true)} style={{ height, marginTop: space.xs }}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={`Bar chart${c.title === undefined ? "" : `, ${c.title}`}`}
        accessibilityValue={{ text: said }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(e) => step(e.nativeEvent.actionName === "increment" ? 1 : -1)}
        style={StyleSheet.absoluteFill}
      >
        <Svg width={width} height={height}>
          {ticks.map((v) => (
            <Line key={v} x1={sx(v)} x2={sx(v)} y1={0} y2={rowsH} stroke={v === 0 ? look.rule : look.grid} strokeWidth={1} />
          ))}
          {marks}
        </Svg>
        {names.map((lines, i) => (
          <Text key={i} maxFontSizeMultiplier={1} style={[type.footnote, styles.barName, { color: at === i ? t.label : t.secondary, width: nameW, top: mid(i) - (lines.length * NAME_LINE) / 2 }]}>
            {lines.join("\n")}
          </Text>
        ))}
        {showTips
          ? totals.map((v, i) => (
              <Text key={i} maxFontSizeMultiplier={1} style={[styles.tick, { color: t.secondary, left: tipLeft(v, sx(v), textWidth(tip(v), TICK)), top: mid(i) - 7, opacity: at !== undefined && at !== i ? 0.4 : 1 }]}>
                {tip(v)}
              </Text>
            ))
          : null}
        {ticks.map((v) => {
          const s = formatTick(v, c.unit, scale);
          const w = textWidth(s, TICK) + 8;
          return (
            <Text key={v} maxFontSizeMultiplier={1} style={[styles.tick, styles.xTick, { color: t.quiet, left: Math.max(0, Math.min(sx(v) - w / 2, width - w)), width: w, top: rowsH + 6 }]}>
              {s}
            </Text>
          );
        })}
        {at === undefined || (k === 1 && !c.stacked) ? null : (
          <Readout title={labels.long[at] ?? ""} rows={rows} unit={c.unit} total={c.stacked} shape="box" anchor={sx(totals[at] ?? 0)} width={width} top={Math.min(tops[at + 1] ?? 0, Math.max(0, rowsH - 120))} />
        )}
      </View>
    </Scrub>
  );
}

/**
 * The readout: the point's label, then each series' value (strong) and name (quiet), keyed by its colour; a stack's
 * total under them. It stands beside the crosshair, on whichever side has room, and fades in as the desktop's does.
 */
function Readout({ title, rows, unit, total, shape, anchor, width, top = 0 }: { title: string; rows: ReadonlyArray<{ name: string; value: number; color: string }>; unit: string | undefined; total: boolean; shape: "line" | "box"; anchor: number; width: number; top?: number }) {
  const { t, look } = useLook();
  const w = Math.min(width - 8, Math.max(textWidth(title, 13) + 24, ...rows.map((r) => textWidth(formatFull(r.value, unit), 13, true) + textWidth(r.name, 13) + 44)));
  const leftSide = anchor + 12 + w > width;
  const l = leftSide ? Math.max(0, anchor - 12 - w) : anchor + 12;
  return (
    <Animated.View
      entering={FadeIn.duration(dur.fast).easing(ease.out)}
      exiting={FadeOut.duration(dur.fast).easing(ease.out)}
      pointerEvents="none"
      style={[styles.readout, { left: l, top, width: w, backgroundColor: look.tip, borderColor: look.rule, shadowColor: "#000" }]}
    >
      <Text style={[type.caption, { color: t.secondary }]} numberOfLines={1}>
        {title}
      </Text>
      {rows.map((r) => (
        <View key={r.name} style={styles.readRow}>
          {r.name === "" ? null : <Key color={r.color} shape={shape} />}
          <Text style={[type.footnote, styles.readValue, { color: t.label }]}>{formatFull(r.value, unit)}</Text>
          {r.name === "" ? null : (
            <Text style={[type.footnote, styles.grow, { color: t.secondary }]} numberOfLines={1}>
              {r.name}
            </Text>
          )}
        </View>
      ))}
      {total ? (
        <View style={[styles.readRow, styles.total, { borderTopColor: look.rule }]}>
          <Text style={[type.footnote, styles.readValue, { color: t.label }]}>{formatFull(rows.reduce((s, r) => s + r.value, 0), unit)}</Text>
          <Text style={[type.footnote, { color: t.secondary }]}>Total</Text>
        </View>
      ) : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  controls: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: space.sm, flexWrap: "wrap" },
  tick: { position: "absolute", fontSize: TICK, lineHeight: 14, fontVariant: ["tabular-nums"] },
  unit: { position: "absolute", left: 0, top: -UNIT_ROOM - 4, fontSize: 12, lineHeight: 14 },
  yTick: { textAlign: "right" },
  xTick: { textAlign: "center" },
  end: { width: 200 },
  endName: { fontWeight: "600" },
  barName: { position: "absolute", left: 0, textAlign: "right", lineHeight: NAME_LINE },
  readout: {
    position: "absolute",
    borderRadius: shape.quote,
    borderCurve: "continuous",
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 3,
    shadowOpacity: 0.12,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  readRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  readValue: { fontWeight: "600", fontVariant: ["tabular-nums"] },
  grow: { flexShrink: 1 },
  total: { borderTopWidth: 1, paddingTop: 4, marginTop: 2 },
});
