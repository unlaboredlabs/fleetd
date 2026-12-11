// Pieces every report block shares: its heading, the legend, the readout card and the line under a bad block.
import type { ReactNode } from "react";
import { Text } from "../text/Text";
import r from "./report.module.css";

const color = (i: number) => `var(--series-${String(i + 1)})`;
export { color as seriesColor };

/** A block's title and subtitle on the left, its controls on the right; nothing when it has neither. */
export function Heading({ title, subtitle, children }: { title?: string | undefined; subtitle?: string | undefined; children?: ReactNode }) {
  if (title === undefined && subtitle === undefined && children === undefined) return null;
  return (
    <div className={r.head}>
      <div className={r.titles}>
        {title !== undefined ? (
          <Text as="div" size="md" strong>
            {title}
          </Text>
        ) : null}
        {subtitle !== undefined ? (
          <Text as="div" size="sm" tone="quiet">
            {subtitle}
          </Text>
        ) : null}
      </div>
      {children !== undefined ? <div className={r.controls}>{children}</div> : null}
    </div>
  );
}

/** Which colour is which series: a short line for lines, a square for bars and areas. */
export function Legend({ names, line }: { names: readonly string[]; line: boolean }) {
  if (names.length < 2) return null;
  return (
    <div className={r.legend}>
      {names.map((name, i) => (
        <span key={name} className={r.key}>
          <span className={line ? r.lineKey : r.boxKey} style={{ background: color(i) }} aria-hidden />
          <Text size="sm" tone="quiet">
            {name}
          </Text>
        </span>
      ))}
    </div>
  );
}

export interface ReadoutRow {
  readonly name: string;
  readonly value: string;
  /** Its series' slot; none for a total. */
  readonly slot?: number;
  readonly line?: boolean;
}

/** The hover and focus readout: the label, then each value strong with its series' key and name. */
export function Readout({ head, rows, style }: { head: string; rows: readonly ReadoutRow[]; style: React.CSSProperties }) {
  return (
    <div className={r.tip} style={style} role="status" aria-live="polite">
      <div className={r.tipHead}>{head}</div>
      {rows.length === 1 && rows[0]?.name === "" ? <span className={`${r.tipValue} ${r.tipSolo}`}>{rows[0].value}</span> : null}
      {rows.length === 1 && rows[0]?.name === ""
        ? null
        : rows.map((row) => (
            <div key={row.name} className={r.tipRow}>
              {row.slot !== undefined ? (
                <span className={row.line === true ? r.tipLine : r.tipBox} style={{ background: color(row.slot) }} aria-hidden />
              ) : (
                <span className={r.tipBlank} aria-hidden />
              )}
              <span className={r.tipValue}>{row.value}</span>
              <span className={r.tipName}>{row.name}</span>
            </div>
          ))}
    </div>
  );
}

/** Where a readout sits beside `x` in a box `width` wide: right of it, or left near the right edge. */
export function readoutAt(x: number, width: number, top: number): React.CSSProperties {
  return x > width * 0.58 ? { right: Math.max(0, width - x + 12), top } : { left: x + 12, top };
}

export function WarnIcon() {
  return (
    <svg className={r.noteIcon} viewBox="0 0 16 16" aria-hidden>
      <path d="M8 2.2 14.4 13.4H1.6Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M8 6.6v3.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="8" cy="11.6" r="0.85" fill="currentColor" />
    </svg>
  );
}
