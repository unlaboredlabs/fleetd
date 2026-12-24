// Usage's one chart: a column per day (a week past a month) on one axis from 0, its series stacked or side by side.
// Each column is its own hit target over the whole plot, and the arrow keys walk them with the same card; the card is
// a small table, so a day's figures line up (dataviz: thin marks, 2 px between fills, rounded tops on the baseline).
import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Text, cx } from "../../ui";
import { columnPath, stack } from "../factory/model";
import { useWidth } from "../factory/charts/parts";
import type { Column } from "../../../shared/usage";
import f from "../factory/Factory.module.css";
import u from "./usage.module.css";

export interface ChartSeries {
  readonly key: string;
  readonly label: string;
  /** The mark's colour, a CSS value (`var(--model-claude-1)`). */
  readonly fill: string;
  readonly value: (c: Column) => number;
}

/** A line of a day's card: its key's colour when it is a series', its name, its figures. */
export interface CardRow {
  readonly fill?: string | undefined;
  readonly name: string;
  readonly figures: readonly string[];
  readonly strong?: boolean;
}

const PLOT_H = 148;
const TOP = 8;
const BOTTOM = 22;
const X_LABEL_W = 64;

export function Columns(p: {
  label: string;
  columns: readonly Column[];
  series: readonly ChartSeries[];
  stacked?: boolean;
  /** The series pointed at elsewhere on the page: the others step back. */
  lit?: string | undefined;
  height?: number;
  maxBar?: number;
  /** The axis' ticks for its largest column. */
  ticks: (max: number) => readonly number[];
  tickLabel: (v: number) => string;
  /** The card's head: each figure column's name, when it has more than one. */
  heads?: readonly string[];
  card: (c: Column) => readonly CardRow[];
}) {
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const [at, setAt] = useState<{ i: number; x: number; y: number }>();
  const plotH = p.height ?? PLOT_H;
  const maxBar = p.maxBar ?? 22;
  const n = p.columns.length;
  const tops = p.columns.map((c) => (p.stacked === true ? p.series.reduce((a, x) => a + x.value(c), 0) : Math.max(0, ...p.series.map((x) => x.value(c)))));
  const max = Math.max(0, ...tops);
  const axis = max > 0 ? p.ticks(max) : [0];
  const top = axis.at(-1) || 1;
  const left = Math.max(28, ...axis.map((t) => p.tickLabel(t).length * 8 + 8));
  const plotW = Math.max(0, width - left);
  const slot = n === 0 ? 0 : plotW / n;
  const k = p.stacked === true ? 1 : p.series.length;
  const bar = Math.max(2, Math.min(maxBar, (slot - Math.max(2, slot * 0.28) - 2 * (k - 1)) / k));
  const group = bar * k + 2 * (k - 1);
  const base = TOP + plotH;
  const px = (v: number) => (v / top) * plotH;
  const every = Math.max(1, Math.ceil(X_LABEL_W / Math.max(1, slot)));
  const faded = (key: string): CSSProperties | undefined => (p.lit !== undefined && p.lit !== key ? { opacity: 0.18 } : undefined);

  const show = (i: number, pointer?: { x: number; y: number }) => {
    if (p.columns[i] === undefined) return;
    const r = box.current?.getBoundingClientRect();
    setAt({ i, x: pointer?.x ?? (r?.left ?? 0) + left + (i + 1) * slot, y: pointer?.y ?? (r?.top ?? 0) + TOP });
  };
  const hide = () => setAt(undefined);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const on = at?.i ?? -1;
      show(Math.min(n - 1, Math.max(0, e.key === "ArrowRight" ? on + 1 : on < 0 ? n - 1 : on - 1)));
    } else if (e.key === "Escape") hide();
  };
  const over = at === undefined ? undefined : p.columns[at.i];
  return (
    <div ref={box} className={f.plot} style={{ height: base + BOTTOM }}>
      {width > 0 ? (
        <svg width={width} height={base + BOTTOM} role="img" aria-label={p.label} tabIndex={0} onKeyDown={onKey} onBlur={hide} onPointerLeave={hide}>
          {axis.map((t) => (
            <g key={t}>
              <line className={t === 0 ? f.baseline : f.grid} x1={left} x2={left + plotW} y1={base - px(t)} y2={base - px(t)} />
              <text className={f.tick} x={left - 8} y={base - px(t)} dy="0.32em" textAnchor="end">
                {p.tickLabel(t)}
              </text>
            </g>
          ))}
          {max > 0 ? null : (
            <text className={f.tick} x={left + plotW / 2} y={TOP + plotH / 2} textAnchor="middle">
              Nothing in this period
            </text>
          )}
          {at === undefined ? null : <rect className={u.slotOn} x={left + at.i * slot} y={TOP} width={slot} height={plotH} />}
          {p.columns.map((c, i) => {
            const x0 = left + i * slot + (slot - group) / 2;
            return (
              <g key={c.from}>
                {p.stacked === true
                  ? stack(p.series.map((x) => [x, x.value(c)] as const), px, base).map((seg) => (
                      <path key={seg.key.key} style={{ fill: seg.key.fill, ...faded(seg.key.key) }} className={u.mark} d={columnPath(x0, seg.y, bar, seg.h, seg.top)} />
                    ))
                  : p.series.map((x, j) => {
                      const h = px(x.value(c));
                      return h <= 0 ? null : <path key={x.key} style={{ fill: x.fill }} d={columnPath(x0 + j * (bar + 2), base - Math.max(1, h), bar, Math.max(1, h), true)} />;
                    })}
                {(n - 1 - i) % every === 0 && i * slot + slot / 2 >= X_LABEL_W / 2 - 8 ? (
                  <text className={f.tick} x={Math.min(left + i * slot + slot / 2, width - 21)} y={base + 16} textAnchor="middle">
                    {c.label.split(" to ")[0]}
                  </text>
                ) : null}
              </g>
            );
          })}
          {p.columns.map((c, i) => (
            <rect key={c.from} className={u.hit} x={left + i * slot} y={TOP} width={slot} height={plotH + BOTTOM} onPointerMove={(e) => show(i, { x: e.clientX, y: e.clientY })} />
          ))}
        </svg>
      ) : null}
      {at === undefined || over === undefined ? null : <DayCard title={over.label} heads={p.heads} rows={p.card(over)} x={at.x} y={at.y} />}
    </div>
  );
}

/** The column's card beside the pointer, kept inside the window. */
function DayCard({ title, heads, rows, x, y }: { title: string; heads?: readonly string[] | undefined; rows: readonly CardRow[]; x: number; y: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x + 14, top: y + 16 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const left = x + 14 + el.offsetWidth > window.innerWidth - 8 ? x - el.offsetWidth - 14 : x + 14;
    const top = y + 16 + el.offsetHeight > window.innerHeight - 8 ? y - el.offsetHeight - 8 : y + 16;
    setPos({ left: Math.max(8, left), top: Math.max(8, top) });
  }, [x, y, rows]);
  return (
    <div ref={ref} className={cx(f.card, u.dayCard)} style={pos} role="tooltip">
      <table>
        <thead>
          <tr>
            <th scope="col">
              <Text strong>{title}</Text>
            </th>
            {(heads ?? []).map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.name} className={cx(r.strong === true && u.cardTotal)}>
              <th scope="row">
                {r.fill === undefined ? null : <span className={u.dot} style={{ background: r.fill }} aria-hidden />}
                {r.name}
              </th>
              {r.figures.map((x, i) => (
                <td key={i}>{x}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
