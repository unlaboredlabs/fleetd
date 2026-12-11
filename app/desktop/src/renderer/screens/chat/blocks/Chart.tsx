// A chart block in chat: drawn by the reports' chart, so a chart reads the same in a bubble and in a report (hover
// readout, Chart/Table, end labels), and one that doesn't check shows as a table under a note instead of breaking.
import { memo, useMemo } from "react";
import type { ChartBlock } from "../../../../shared/contracts";
import { ReportBlock } from "../../../ui/report/ReportBlock";

export const Chart = memo(function Chart({ chart }: { chart: ChartBlock }) {
  // Only the chart's own fields: the block's envelope (v, kind) isn't part of a chart's spec.
  const source = useMemo(() => JSON.stringify({ title: chart.title, chart: chart.chart, unit: chart.unit, x: chart.x, series: chart.series }), [chart]);
  return <ReportBlock kind="chart" source={source} />;
});
