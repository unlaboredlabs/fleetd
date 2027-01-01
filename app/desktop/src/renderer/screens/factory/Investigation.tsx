import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MetricsMerge, PipelineDay, RepoCoverage } from "../../../shared/contracts";
import { changeLabel } from "../../../shared/gitHost";
import { Button, Text } from "../../ui";
import { stampMs } from "../time/format";
import { STAGES, STAGE_HINT, STAGE_LABEL, addPipeline, fmtMs, mergeName, plural, sortMerges, stages, type Column } from "./model";
import s from "./Factory.module.css";

/** Average from recorded totals and counts. These stages are not a partition of order-to-merge time. */
const combined = (columns: readonly Column[]) => columns.reduce<PipelineDay | undefined>((sum, c) =>
  c.pipeline === undefined ? sum : addPipeline(sum, c.pipeline), undefined);

function Profile({ pipeline, previous }: { pipeline: PipelineDay | undefined; previous: PipelineDay | undefined }) {
  if (!pipeline?.n) return <Text tone="quiet">No merge train timings recorded for these changes.</Text>;
  const rows = STAGES.map((stage) => ({
    stage,
    ms: pipeline.stages[stage] / pipeline.n,
    before: previous?.n ? previous.stages[stage] / previous.n : undefined,
  }));
  const max = Math.max(1, ...rows.map((r) => r.ms));
  return (
    <section className={s.section} aria-labelledby="factory-profile">
      <Text as="h2" strong id="factory-profile">Time in the merge train</Text>
      <Text size="xs" tone="quiet">Average per PR · {pipeline.n} recorded{previous?.n ? ` · ${previous.n} before` : ""}</Text>
      {rows.map(({ stage, ms, before }) => (
        <div key={stage} className={s.stageRow} title={STAGE_HINT[stage]}>
          <span>{STAGE_LABEL[stage]}</span>
          <span className={s.track} aria-hidden><span style={{ width: `${100 * ms / max}%` }} /></span>
          <span>{fmtMs(ms)}</span>
          {before !== undefined ? <span className={s.before}>{fmtMs(before)} before</span> : null}
        </div>
      ))}
      <Text size="xs" tone="quiet">Review includes requested revisions. Blocked time includes waiting for conflict and check fixes.</Text>
    </section>
  );
}

function Measures({ rows }: { rows: { label: string; ms: number | undefined }[] }) {
  if (!rows.some((row) => row.ms !== undefined)) return null;
  return (
    <dl className={s.measures}>
      {rows.map(({ label, ms }) => ms === undefined ? null : (
        <div key={label}><dt>{label}</dt><dd>{fmtMs(ms)}</dd></div>
      ))}
    </dl>
  );
}

export function Timings({ merge }: { merge: MetricsMerge }) {
  const pipeline = merge.pipeline;
  return (
    <div className={s.timings}>
      <Text size="xs">{merge.requestedBasis === "opened" ? "Timed from order opening" : merge.orderToMergedMs !== undefined ? "Timed from request" : "No recorded order time"} · Merged {stampMs(Date.parse(merge.mergedAt))}</Text>
      <Measures rows={stages(merge)} />
      {pipeline === undefined ? <Text size="xs" tone="quiet">No merge train timings recorded.</Text> : (
        <>
          <Text size="xs" strong>Recorded train stages</Text>
          <Measures rows={STAGES.map((k) => ({ label: STAGE_LABEL[k], ms: pipeline.stages[k] }))} />
          <Text size="xs" tone="quiet">{[plural(pipeline.reviews, "review round"), plural(pipeline.blocking, "blocking finding"), plural(pipeline.ciRuns, "CI run"),
            ...(pipeline.redRuns ? [`${pipeline.redRuns} failed`] : []), ...(pipeline.sentBack.conflicts ? [plural(pipeline.sentBack.conflicts, "conflict")] : [])].join(" · ")}</Text>
        </>
      )}
    </div>
  );
}

interface Props {
  columns: readonly Column[];
  previous: readonly Column[] | undefined;
  picked: Column | undefined;
  merges: readonly MetricsMerge[];
  coverage: readonly RepoCoverage[];
  total: number;
  pending: boolean;
  error: boolean;
}

export function Investigation({ columns, previous, picked, merges, coverage, total, pending, error }: Props) {
  const [more, setMore] = useState(false);
  const panel = useRef<HTMLElement>(null);
  // Reveal the first change without stealing focus from the chart's arrow keys.
  useLayoutEffect(() => {
    if (!picked?.from || pending) return;
    const first = panel.current?.querySelector("details");
    (first ?? panel.current)?.scrollIntoView({ block: "nearest" });
  }, [picked?.from, pending]);
  const slow = useMemo(() => sortMerges(merges.filter((m) => m.orderToMergedMs !== undefined), { key: "toMerged", desc: true }), [merges]);
  const was = picked === undefined ? undefined : previous?.[columns.indexOf(picked)];
  return (
    <div className={s.investigation}>
      <section ref={panel} className={s.section} aria-labelledby="factory-slow">
        <Text as="h2" strong id="factory-slow">Slowest changes{picked ? ` · ${picked.label}` : ""}</Text>
        {pending ? <span role="status">Loading changes…</span> : error ? <span role="alert">Couldn’t load changes for this interval.</span> : (
          <>
            <Text size="xs" tone="quiet">{merges.length < total ? `In the latest ${merges.length} of ${total} merges` : `${slow.length} timed · ${total} merged`}</Text>
            {slow.length === 0 ? <Text tone="quiet">No timed changes in this list.</Text> : null}
            {slow.slice(0, more ? 20 : 4).map((m, i) => (
              <details key={`${m.repo}:${m.prNumber ?? m.sha ?? m.mergedAt}:${i}`} className={s.change} open={picked !== undefined && i === 0}>
                <summary>
                  <span className={s.changeName}>{m.title ?? mergeName(m, coverage)}</span>
                  {m.title && m.prNumber ? <Text size="xs" tone="quiet">{changeLabel(m.prNumber)}</Text> : null}
                  <span>{m.orderToMergedMs !== undefined ? fmtMs(m.orderToMergedMs) : "—"}</span>
                </summary>
                <Text size="xs" strong>{mergeName(m, coverage)}{m.title ? ` · ${m.title}` : ""}</Text>
                <Timings merge={m} />
              </details>
            ))}
            {slow.length > 4 ? <span><Button variant="ghost" onClick={() => setMore(!more)}>{more ? "Show fewer" : `Show ${Math.min(20, slow.length)} slowest`}</Button></span> : null}
          </>
        )}
      </section>
      <Profile pipeline={picked === undefined ? combined(columns) : picked.pipeline} previous={picked === undefined ? previous && combined(previous) : was?.pipeline} />
    </div>
  );
}
