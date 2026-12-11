// One report block from its fence: the JSON checked by shared/reportBlocks, then drawn by its kind's view. A block
// that doesn't check, or a view that throws, never breaks the report: its data shows as a plain table (or its source
// as code) under one line saying what was wrong.
import { Component, memo, useMemo, type ReactNode } from "react";
import { fallbackTable, parseReportBlock, type FallbackTable, type ReportBlock as Block, type ReportBlockKind } from "../../../shared/reportBlocks";
import { Code } from "../markdown/Code";
import { ChartView } from "./ChartView";
import { ChecksView } from "./ChecksView";
import { DiagramView } from "./DiagramView";
import { HeatmapView } from "./HeatmapView";
import { Heading, WarnIcon } from "./parts";
import { SortTable, type TableCell } from "./SortTable";
import { StatsView } from "./StatsView";
import r from "./report.module.css";

function View({ block }: { block: Block }) {
  switch (block.kind) {
    case "chart":
      return <ChartView chart={block} />;
    case "stats":
      return <StatsView stats={block} />;
    case "heatmap":
      return <HeatmapView heat={block} />;
    case "diagram":
      return <DiagramView diagram={block} />;
    case "checks":
      return <ChecksView checks={block} />;
  }
}

/** A cell that reads as a number ("1,204", "−3.5", "12%") sorts and aligns as one. */
const NUMERIC = /^[-−+]?[\d,]*\.?\d+%?$/u;
const tableCell = (text: string): TableCell => (NUMERIC.test(text) ? { text, sort: Number(text.replace(/[,%+]/gu, "").replace("−", "-")) } : { text });

/** A block that can't be drawn: the note, then its data as a table, or its source when there's none to read. */
export function Fallback({
  kind,
  note,
  title,
  table,
  source,
}: {
  kind: ReportBlockKind;
  note: string;
  title?: string | undefined;
  table?: FallbackTable | undefined;
  source: string;
}) {
  return (
    <div className={`${r.block} ${r.card}`}>
      <Heading title={title} />
      <div className={r.note} role="note">
        <WarnIcon />
        <span>{`Couldn't draw this ${kind}: ${note}.`}</span>
      </div>
      {table !== undefined ? (
        <SortTable columns={table.columns} rows={table.rows.map((row) => row.map(tableCell))} sortable={false} label={title ?? `The ${kind}'s data`} />
      ) : (
        <Code code={source} lang="json" />
      )}
    </div>
  );
}

/** Catches a view that throws on data the checker let through, and shows the fallback instead. */
class Guard extends Component<{ children: ReactNode; fallback: () => ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback() : this.props.children;
  }
}

/** A ```chart, ```stats, ```heatmap, ```diagram or ```checks fence in a Markdown report. */
export const ReportBlock = memo(function ReportBlock({ kind, source }: { kind: ReportBlockKind; source: string }) {
  const parsed = useMemo(() => parseReportBlock(kind, source), [kind, source]);
  if (!parsed.ok)
    return (
      <div data-report={kind} data-report-bad="">
        <Fallback kind={kind} note={parsed.note} title={parsed.title} table={parsed.table} source={source} />
      </div>
    );
  const broke = () => {
    let table: FallbackTable | undefined;
    try {
      table = fallbackTable(JSON.parse(source));
    } catch {
      table = undefined;
    }
    return <Fallback kind={kind} note="it hit a problem drawing" title={parsed.block.title} table={table} source={source} />;
  };
  return (
    <div data-report={kind}>
      <Guard fallback={broke}>
        <View block={parsed.block} />
      </Guard>
    </div>
  );
});
