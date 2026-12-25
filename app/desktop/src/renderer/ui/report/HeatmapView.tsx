// A ```heatmap block: rows × columns, each cell's value as a step of one blue from light to dark (its own steps in
// dark mode), a legend of the scale's two ends, and a readout of the cell under the pointer or the arrow keys.
import { memo, useMemo, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { formatFull, formatValue, inkOn, SEQUENTIAL, sequentialColor, type ReportHeatmap, type ReportTheme } from "../../../shared/reportBlocks";
import { fitText, textWidth, useWidth } from "./hooks";
import { Heading, Readout, readoutAt } from "./parts";
import r from "./report.module.css";

const GAP = 2;
const HEAD = 22;

const ramp = (theme: ReportTheme) => `linear-gradient(to right, ${SEQUENTIAL[theme].join(", ")})`;

/** A colour for each theme, picked in CSS (.byTheme), so the drawn page can be shown in either. */
const byTheme = (light: string, dark: string) => ({ "--on-light": light, "--on-dark": dark }) as CSSProperties;

export const HeatmapView = memo(function HeatmapView({ heat }: { heat: ReportHeatmap }) {
  const [box, width] = useWidth<HTMLDivElement>();
  const [at, setAt] = useState<{ row: number; col: number }>();
  const nr = heat.rows.length;
  const nc = heat.columns.length;
  const range = useMemo(() => {
    const all = heat.values.flat().filter((v): v is number => v !== null);
    return { min: Math.min(...all), max: Math.max(...all) };
  }, [heat.values]);
  const g = useMemo(() => {
    if (width === 0) return undefined;
    const labelW = Math.min(Math.max(0, ...heat.rows.map((l) => textWidth(l, 13))), width * 0.3);
    const left = Math.ceil(labelW) + 12;
    const cellW = Math.max(6, (width - left) / nc);
    const cellH = Math.round(Math.min(32, Math.max(20, cellW * 0.62)));
    const widest = Math.max(0, ...heat.columns.map((c) => textWidth(c, 12)));
    const step = Math.max(1, Math.ceil((widest + 10) / cellW));
    const values = heat.values.flat().filter((v): v is number => v !== null);
    const inCells = cellH >= 22 && values.every((v) => textWidth(formatValue(v, heat.unit), 12) <= cellW - GAP - 8);
    return { labelW, left, cellW, cellH, step, inCells, height: HEAD + nr * cellH };
  }, [width, heat, nr, nc]);
  const t = (v: number) => (range.max === range.min ? 0.6 : (v - range.min) / (range.max - range.min));
  const pick = (e: PointerEvent<HTMLDivElement>) => {
    if (g === undefined) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const col = Math.floor((e.clientX - rect.left - g.left) / g.cellW);
    const row = Math.floor((e.clientY - rect.top - HEAD) / g.cellH);
    setAt(row >= 0 && row < nr && col >= 0 && col < nc ? { row, col } : undefined);
  };
  const key = (e: KeyboardEvent) => {
    const now = at ?? { row: 0, col: 0 };
    const moves: Record<string, { row: number; col: number } | undefined> = {
      ArrowLeft: { row: now.row, col: Math.max(0, now.col - 1) },
      ArrowRight: { row: now.row, col: Math.min(nc - 1, now.col + 1) },
      ArrowUp: { row: Math.max(0, now.row - 1), col: now.col },
      ArrowDown: { row: Math.min(nr - 1, now.row + 1), col: now.col },
      Home: { row: now.row, col: 0 },
      End: { row: now.row, col: nc - 1 },
      Escape: undefined,
    };
    if (!(e.key in moves)) return;
    e.preventDefault();
    setAt(moves[e.key]);
  };
  const lowText = heat.low ?? formatValue(range.min, heat.unit);
  const highText = heat.high ?? formatValue(range.max, heat.unit);
  const cellValue = at === undefined ? undefined : heat.values[at.row]?.[at.col];
  return (
    <div className={`${r.block} ${r.card}`}>
      <Heading title={heat.title} subtitle={heat.subtitle} />
      <div
        ref={box}
        className={`${r.plot} ${r.heat}`}
        style={{ height: g?.height ?? HEAD + nr * 26 }}
        tabIndex={0}
        aria-label={`${heat.title ?? "Heatmap"}: ${String(nr)} rows by ${String(nc)} columns, from ${lowText} to ${highText}. Arrow keys read the cells.`}
        onKeyDown={key}
        onFocus={() => setAt((a) => a ?? { row: 0, col: 0 })}
        onBlur={() => setAt(undefined)}
        onPointerMove={pick}
        onPointerLeave={() => setAt(undefined)}
      >
        {g === undefined ? null : (
          <svg width={width} height={g.height} aria-hidden>
            {heat.columns.map((c, ci) =>
              (nc - 1 - ci) % g.step === 0 || ci === 0 ? (
                <text
                  key={ci}
                  className={r.tick}
                  x={g.left + ci * g.cellW + (g.cellW - GAP) / 2}
                  y={HEAD - 8}
                  textAnchor={g.step > 1 && ci === 0 ? "start" : "middle"}
                >
                  {g.step > 1 || textWidth(c, 12) <= g.cellW ? c : fitText(c, g.cellW - 2, 12)}
                </text>
              ) : null,
            )}
            {heat.rows.map((row, ri) => (
              <g key={ri}>
                <text className={r.category} x={0} y={HEAD + ri * g.cellH + (g.cellH - GAP) / 2} dy="0.34em">
                  {fitText(row, g.labelW, 13)}
                </text>
                {heat.columns.map((_, ci) => {
                  const v = heat.values[ri]?.[ci] ?? null;
                  const x = g.left + ci * g.cellW;
                  const y = HEAD + ri * g.cellH;
                  const light = v === null ? undefined : sequentialColor(t(v), "light");
                  const dark = v === null ? undefined : sequentialColor(t(v), "dark");
                  return (
                    <g key={ci} className={r.heatCell}>
                      <rect x={x} y={y} width={g.cellW - GAP} height={g.cellH - GAP} rx={3} className={v === null ? r.heatEmpty : r.byTheme} style={light === undefined || dark === undefined ? undefined : byTheme(light, dark)} />
                      {g.inCells && v !== null && light !== undefined && dark !== undefined ? (
                        <text
                          x={x + (g.cellW - GAP) / 2}
                          y={y + (g.cellH - GAP) / 2}
                          dy="0.34em"
                          textAnchor="middle"
                          fontSize={12}
                          className={r.byTheme}
                          style={{ ...byTheme(inkOn(light), inkOn(dark)), fontVariantNumeric: "tabular-nums" }}
                        >
                          {formatValue(v, heat.unit)}
                        </text>
                      ) : null}
                    </g>
                  );
                })}
              </g>
            ))}
            {at !== undefined ? (
              <rect
                className={r.heatOn}
                x={g.left + at.col * g.cellW - 0.75}
                y={HEAD + at.row * g.cellH - 0.75}
                width={g.cellW - GAP + 1.5}
                height={g.cellH - GAP + 1.5}
                rx={3.5}
              />
            ) : null}
          </svg>
        )}
        {g !== undefined && at !== undefined ? (
          <Readout
            head={`${heat.rows[at.row] ?? ""} · ${heat.columns[at.col] ?? ""}`}
            rows={[{ name: "", value: cellValue === null || cellValue === undefined ? "No data" : formatFull(cellValue, heat.unit) }]}
            style={readoutAt(g.left + (at.col + 1) * g.cellW, width, HEAD + (at.row + 1) * g.cellH + 4)}
          />
        ) : null}
      </div>
      <div className={r.scale} aria-label={`Scale from ${lowText} to ${highText}`}>
        <span>{lowText}</span>
        <span className={`${r.scaleBar} ${r.byTheme}`} style={byTheme(ramp("light"), ramp("dark"))} />
        <span>{highText}</span>
      </div>
    </div>
  );
});
