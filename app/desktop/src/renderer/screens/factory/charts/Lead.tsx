// One target per merge day/week, across both plots. Volume includes changes we can't time.
import { memo, useMemo, useRef, useState } from "react";
import type { MetricsGetOutput } from "../../../../shared/contracts";
import { Dialog, Text } from "../../../ui";
import { stampMs } from "../../time/format";
import { dayLabel, fmtMs, routeTotal, type Column } from "../model";
import { bounds, direction, linePath, timeAxis, trendOf, type Bucket, type Timing } from "../trend";
import { useWidth, type Hover } from "./parts";
import s from "../Factory.module.css";

interface LeadChartProps {
  data: MetricsGetOutput;
  columns: readonly Column[];
  weekly: boolean;
  picked: Column | undefined;
  onPick: (column: Column) => void;
  onHover: (h: Hover | undefined) => void;
}

const duration = (ms?: number) => ms === undefined ? "—" : fmtMs(ms);
const rate = (n: number) => n > 0 && n < 0.05 ? "<0.1" : String(Math.round(n * 10) / 10);
const basis = (b: Bucket) => `${b.n} timed${b.fromOpened ? ` · ${b.fromOpened} from order opening` : ""}`;
const times = (b: Bucket) => b.n === 0 ? "No recorded order times" : `${duration(b.medianMs)} median · ${duration(b.p90Ms)} p90${b.n < 10 ? " (max)" : ""}`;
const dates = (b: Bucket) => b.from === b.to ? dayLabel(b.from) : `${dayLabel(b.from)} to ${dayLabel(b.to)}`;

function comparison(before: NonNullable<MetricsGetOutput["compare"]>, lead: Timing) {
  const n = before.days.reduce((sum, d) => sum + routeTotal(d.merged), 0);
  const stamp = (iso: string) => stampMs(Date.parse(iso)).replace(",", `, ${new Date(iso).getFullYear()}`);
  return [
    `Previous period: ${stamp(before.since)} to ${stamp(before.until)}`,
    `${duration(lead.previousMedianMs)} median`,
    ...(lead.previousP90Ms === undefined ? [] : [`${duration(lead.previousP90Ms)} p90`]),
    ...(lead.previousN === undefined ? [] : [`${lead.previousN} timed`]),
    `${n} merged`,
  ].join(" · ");
}

function Summary({ data, weekly }: Pick<LeadChartProps, "data" | "weekly">) {
  const [about, setAbout] = useState(false);
  const lead: Timing = data.tiles.orderToMerged;
  const merged = data.tiles.merged;
  const before = data.compare;
  const excluded = merged.n - lead.n;
  const small = lead.n > 0 && lead.n < 10;
  const smallPrior = lead.previousN !== undefined && lead.previousN > 0 && lead.previousN < 10;
  return (
    <>
      <div className={s.sectionHead}>
        <Text as="h2" size="lg" strong id="factory-lead">Order to merge</Text>
        <Text tone="quiet" size="xs">{`${lead.n} of ${merged.n} recorded changes timed`}{small ? " · Small sample" : smallPrior ? " · Small prior sample" : ""}</Text>
        <span className={s.grow} />
        <button type="button" className={s.linkish} onClick={() => setAbout(true)}>How it’s measured</button>
      </div>
      <div className={s.summary}>
        <div>
          <span className={s.key}><span className={s.medianKey} />Median</span>
          <Text strong size="display" tabular>{duration(lead.medianMs)}</Text>
          <Text size="xs" tone="quiet">{direction(lead)}</Text>
        </div>
        <div>
          <span className={s.key}><span className={s.tailKey} />Slow end · p90</span>
          <Text strong size="xl" tabular>{duration(lead.p90Ms)}</Text>
          <Text size="xs" tone="quiet">{small ? "Slowest timed change" : lead.p90Ms === undefined ? "No timed changes" : "90% merged within this time"}</Text>
        </div>
        <div>
          <span className={s.key}><span className={s.volumeKey} />Merged</span>
          <Text strong size="xl" tabular>{merged.n}</Text>
          <Text size="xs" tone="quiet">{rate(merged.perDay)} per day{merged.previousPerDay === undefined ? "" : ` · ${rate(merged.previousPerDay)} before`}</Text>
        </div>
      </div>
      {before !== undefined ? (
        <Text size="xs" tone="quiet" tabular>
          {merged.previousPerDay === undefined ? "Not enough history to compare the previous period." : comparison(before, lead)}
        </Text>
      ) : null}
      {about ? (
        <Dialog open onOpenChange={setAbout} title="Order to merge" description="Elapsed time from the request to each change merging. One order can produce several changes. Each counts separately.">
          <div className={s.section}>
            <Text>{`Of ${lead.n} timed changes made by fleetd, ${lead.fromOpened} start when the lead opened the order rather than when it was requested. ${excluded} other changes are excluded from timing, including ${lead.noOrder} without an order.`}</Text>
            {before && lead.previousFromOpened !== undefined ? <Text>{`In the previous period, ${lead.previousFromOpened} were timed from order opening.`}</Text> : null}
            <Text>{`Grouped by local merge ${weekly ? "week (seven days from the start of the range)" : "day"}. Gaps mean no recorded time. Shading marks partial intervals. Partial intervals and single observations stand alone. The median is the middle time. The 90th percentile (p90) is the slowest time when fewer than ten changes were timed.`}</Text>
            <Text>Merged includes every route, even direct pushes. The daily rate counts partial days by elapsed time, with a minimum of one hour. Comparisons use the preceding period.</Text>
            {lead.prOpenMedianMs !== undefined ? <Text>{`Across all routes, the median from PR opening to merge was ${fmtMs(lead.prOpenMedianMs)}.`}</Text> : null}
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

const LEFT = 58;
const TOP = 12;
const HEIGHT = 156;
const BARS = 44;

export const LeadChart = memo(function LeadChart({ data, columns, weekly, picked, onPick, onHover }: LeadChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const [active, setActive] = useState<number>();
  const [tab, setTab] = useState(0);
  const lead: Timing = data.tiles.orderToMerged;
  const trend = useMemo(() => trendOf(data, columns), [data, columns]);
  const prior = data.compare && data.tiles.merged.previousPerDay !== undefined ? lead.previousTrend : undefined;
  const totals = columns.map((c) => routeTotal(c.merged));
  const peak = Math.max(1, ...totals);
  const slot = Math.max(0, width - LEFT - 38) / Math.max(columns.length, 1);
  const x = (i: number) => LEFT + slot * (i + 0.5);
  const bars = Math.min(24, slot * 0.6);
  const stride = Math.max(1, Math.ceil(76 / Math.max(1, slot)));
  const last = columns.length - 1;
  const acrossYears = columns[0]?.from.slice(0, 4) !== columns[last]?.to.slice(0, 4);
  const median = columns.map((_, i) => trend?.[i]?.medianMs);
  const tail = columns.map((_, i) => trend?.[i]?.p90Ms);
  const axis = timeAxis(Math.max(0, ...tail.map((v) => v ?? 0)), lead.medianMs ?? 0);
  const timed = trend !== undefined && lead.n > 0;
  const base = timed ? TOP + HEIGHT : 0;
  const bottom = base + BARS + 34;
  const y = (v: number) => base - axis.fraction(v) * HEIGHT;
  const hide = () => { setActive(undefined); onHover(undefined); };
  const cuts = columns.filter((c) => bounds(c, data).partial || (weekly && c.days < 7));
  // A single observation is not a trend. Draw the point, but don't connect it or a partial
  // endpoint. Similarly, p90 is just the maximum below ten samples: show it as a separate mark.
  const connected = (values: (number | undefined)[], min: number) => values.map((v, i) => {
    const column = columns[i];
    return column && !cuts.includes(column) && (trend?.[i]?.n ?? 0) >= min ? v : undefined;
  });
  const selected = picked && trend?.[columns.indexOf(picked)];
  const note = picked ? `${picked.label}${cuts.includes(picked) ? " (partial)" : ""}${selected ? ` · ${times(selected)} · ${selected.n} timed` : ""}` :
    `Select a ${weekly ? "week" : "day"} to inspect merges${cuts.length ? ` · Partial: ${cuts.map((c) => c.label).join(", ")}` : ""}`;
  return (
    <section className={s.lead} aria-labelledby="factory-lead">
      <Summary data={data} weekly={weekly} />
      {!timed ? <Text tone="quiet">{lead.n === 0 ? "No changes with a recorded order time. Showing merge volume only." : "This workspace only returned the latest merges. Choose a shorter range to see the time trend."}</Text> : null}
      <div className={s.plot} ref={box}>
        <svg width={width} height={bottom + 26} aria-hidden>
          {timed ? axis.ticks.map((v) => (
            <g key={v}>
              <line className={s.grid} x1={LEFT} x2={width - 38} y1={y(v)} y2={y(v)} />
              <text className={s.tick} x={LEFT - 10} y={y(v)} dy="0.32em" textAnchor="end">{fmtMs(v)}</text>
            </g>
          )) : null}
          <text className={s.tick} x={LEFT - 10} y={bottom - BARS} dy="0.32em" textAnchor="end">{peak}</text>
          <text className={s.tick} x={LEFT - 10} y={bottom} textAnchor="end">0</text>
          {columns.map((c, i) => {
            const h = (totals[i] ?? 0) * BARS / peak;
            const selected = picked?.from === c.from;
            return (
              <g key={c.from}>
                {cuts.includes(c) ? <rect x={x(i) - slot / 2} width={slot} height={bottom} className={s.partial} /> : null}
                {selected || i === active ? <rect x={x(i) - slot / 2} width={slot} height={bottom} className={selected ? s.picked : s.activeSlot} /> : null}
                <rect x={x(i) - bars / 2} width={bars} y={bottom - h} height={h} rx={2} className={selected ? s.selectedBar : s.volume} />
                {i === last || (i % stride === 0 && (last - i) * slot >= 65) ? (
                  <text className={s.tick} x={x(i)} y={bottom + 20} textAnchor="middle">
                    {dayLabel(c.from)}{acrossYears ? ` ’${c.from.slice(2, 4)}` : ""}
                  </text>
                ) : null}
              </g>
            );
          })}
          {timed ? [tail, median].map((series, j) => (
            <g key={j} className={j === 0 ? s.tailSeries : s.typicalSeries}>
              <path d={linePath(connected(series, j === 0 ? 10 : 2), x, y)} />
              {series.map((v, i) => {
                if (v === undefined) return null;
                const highlight = active === i || columns[i]?.from === picked?.from;
                if (j === 0 && (trend[i]?.n ?? 0) < 10) {
                  if (v === median[i]) return null;
                  const half = Math.min(slot * 0.35, highlight ? 7 : 4);
                  return <line key={i} x1={x(i) - half} x2={x(i) + half} y1={y(v)} y2={y(v)} />;
                }
                return <circle key={i} cx={x(i)} cy={y(v)} r={highlight ? 4.5 : 3} />;
              })}
            </g>
          )) : null}
        </svg>
        {columns.map((c, i) => {
          const b = trend?.[i];
          const prev = prior?.[i];
          const cut = cuts.includes(c);
          const title = `${c.label}${cut ? " (partial)" : ""} · ${totals[i] ?? 0} merged`;
          const prevCut = prev && data.compare && (bounds(prev, data.compare).partial || (weekly && (data.compare.days.length - 7 * i) < 7));
          const lines = [
            ...(b === undefined ? [] : [basis(b), times(b)]),
            ...(prev === undefined ? [] : [`Previous · ${dates(prev)}${prevCut ? " (partial)" : ""} · ${prev.n} timed`, times(prev)]),
          ];
          const show = () => {
            const r = box.current?.getBoundingClientRect();
            if (!r) return;
            setActive(i);
            onHover({ x: r.left + x(i), y: r.top + TOP, card: { title, lines: lines.map((text) => ({ text })) } });
          };
          return (
            <button type="button" key={c.from} className={s.interval} aria-label={[title, ...lines].join(". ")} aria-pressed={picked?.from === c.from}
              style={{ left: LEFT + i * slot, width: slot, height: bottom }} tabIndex={i === Math.min(tab, columns.length - 1) ? 0 : -1}
              onPointerEnter={show} onPointerLeave={hide} onFocus={() => { setTab(i); show(); }} onBlur={hide}
              onClick={() => { hide(); onPick(c); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { e.stopPropagation(); hide(); if (picked) onPick(picked); return; }
                const next = e.key === "ArrowLeft" ? i - 1 : e.key === "ArrowRight" ? i + 1 : e.key === "Home" ? 0 : e.key === "End" ? columns.length - 1 : undefined;
                if (next === undefined) return;
                e.preventDefault();
                box.current?.querySelectorAll("button")[next]?.focus();
              }} />
          );
        })}
      </div>
      <div className={s.sectionHead}>
        <Text tone={picked ? "default" : "quiet"} size="xs">{note}{axis.root ? " · Square-root time scale" : ""}</Text>
        {!picked && trend?.some((b) => b.n > 0 && b.n < 10) ? <Text size="xs" tone="quiet">· Under 10 changes, p90 marks the slowest.</Text> : null}
        {picked ? <button type="button" className={s.linkish} onClick={() => onPick(picked)}>Clear selection</button> : null}
      </div>
    </section>
  );
});
