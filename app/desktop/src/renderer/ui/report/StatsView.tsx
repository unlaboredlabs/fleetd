// A ```stats block: a row of tiles, each a label, a big value, its change coloured by whether it's good news, and a
// sparkline of where it came from. The tiles wrap as the report narrows.
import { memo } from "react";
import type { ReportStats, StatDelta, StatTile } from "../../../shared/reportBlocks";
import { Heading } from "./parts";
import r from "./report.module.css";

const SPARK_H = 28;

function Arrow({ direction }: { direction: StatDelta["direction"] }) {
  if (direction === "flat") return null;
  return (
    <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden style={{ alignSelf: "center" }}>
      <path d={direction === "up" ? "M4 0.8 7.6 6.8H0.4Z" : "M4 7.2 0.4 1.2H7.6Z"} fill="currentColor" />
    </svg>
  );
}

function Delta({ delta }: { delta: StatDelta }) {
  const said = delta.direction === "flat" ? delta.text : `${delta.direction} ${delta.text.replace(/^[+−]/u, "")}`;
  const mood = delta.tone === "neutral" ? "" : delta.tone === "good" ? ", better" : ", worse";
  return (
    <span className={r.delta} data-tone={delta.tone} aria-label={`${said}${mood}`}>
      <Arrow direction={delta.direction} />
      <span aria-hidden>{delta.direction === "flat" ? delta.text : delta.text.replace(/^[+−]/u, "")}</span>
    </span>
  );
}

/** The values' shape, scaled to the tile: a grey line, its latest point a dot. */
function Spark({ values }: { values: readonly number[] }) {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const n = values.length;
  const at = (v: number, i: number) => ({ x: (i / (n - 1)) * 100, y: hi === lo ? SPARK_H / 2 : 2 + (1 - (v - lo) / span) * (SPARK_H - 4) });
  const points = values.map((v, i) => at(v, i));
  const last = points[n - 1] ?? { x: 100, y: SPARK_H / 2 };
  return (
    <div className={r.sparkFoot} aria-hidden>
      <div className={r.spark}>
        <svg viewBox={`0 0 100 ${String(SPARK_H)}`} preserveAspectRatio="none">
          <polyline className={r.sparkLine} points={points.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ")} />
        </svg>
        <span className={r.sparkDot} style={{ left: `${String(last.x)}%`, top: `${String((last.y / SPARK_H) * 100)}%` }} />
      </div>
    </div>
  );
}

function Tile({ tile }: { tile: StatTile }) {
  return (
    <div className={`${r.card} ${r.tile}`} role="group" aria-label={tile.label}>
      <div className={r.tileLabel} title={tile.label}>
        {tile.label}
      </div>
      <div className={r.tileValue}>{tile.value}</div>
      {tile.delta !== undefined || tile.note !== undefined ? (
        <div className={r.tileFoot}>
          {tile.delta !== undefined ? <Delta delta={tile.delta} /> : null}
          {tile.note !== undefined ? <span className={r.tileNote}>{tile.note}</span> : null}
        </div>
      ) : null}
      {tile.spark !== undefined ? <Spark values={tile.spark} /> : null}
    </div>
  );
}

export const StatsView = memo(function StatsView({ stats }: { stats: ReportStats }) {
  return (
    <div className={r.block}>
      <Heading title={stats.title} subtitle={stats.subtitle} />
      <div className={r.tiles}>
        {stats.tiles.map((t, i) => (
          <Tile key={`${t.label}-${String(i)}`} tile={t} />
        ))}
      </div>
    </div>
  );
});
