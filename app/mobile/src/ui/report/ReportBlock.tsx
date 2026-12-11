// A report's rich block (```chart, ```stats, ```heatmap, ```diagram, ```checks), read by the desktop's own validator
// (reportBlocks/spec) and drawn by its kind. A bad one never breaks the report: a one-line note in the desktop's
// words says what was wrong, and its data shows as a plain table; JSON that doesn't parse holds none, so its source
// shows as code.
import { useMemo, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { Inline } from "../../markdown";
import { parseReportBlock, statusColor, type ReportBlockKind } from "../../report";
import { space, type } from "../../theme";
import { Icon } from "../Icon";
import { Grid } from "../Markdown";
import { Chart } from "./Chart";
import { Checks } from "./Checks";
import { Diagram } from "./Diagram";
import { Heatmap } from "./Heatmap";
import { Heading, useLook } from "./parts";
import { Stats } from "./Stats";

const cellText = (text: string): Inline[] => [{ t: "text", text }];

export function ReportBlock({ kind, source, ground, code }: { kind: ReportBlockKind; source: string; ground: string; code: ReactNode }) {
  const parsed = useMemo(() => parseReportBlock(kind, source), [kind, source]);
  const { t, theme } = useLook();
  if (parsed.ok) {
    const b = parsed.block;
    switch (b.kind) {
      case "chart":
        return <Chart block={b} />;
      case "stats":
        return <Stats block={b} />;
      case "heatmap":
        return <Heatmap block={b} />;
      case "diagram":
        return <Diagram block={b} ground={ground} />;
      case "checks":
        return <Checks block={b} />;
    }
  }
  const note = `Couldn't draw this ${parsed.kind}: ${parsed.note}.`;
  return (
    <View style={styles.block}>
      <Heading title={parsed.title} subtitle={undefined} t={t} />
      <View style={styles.note} accessible accessibilityLabel={note}>
        <View style={styles.mark}>
          <Icon name="irreversible" size={12} color={statusColor("warn", theme)} weight="semibold" />
        </View>
        <Text style={[type.footnote, styles.grow, { color: t.quiet }]}>{note}</Text>
      </View>
      {parsed.table === undefined ? code : <Grid header={parsed.table.columns.map(cellText)} rows={parsed.table.rows.map((r) => r.map(cellText))} ink={t.label} rule={t.separator} ground={ground} bleed={0} />}
    </View>
  );
}

const styles = StyleSheet.create({
  block: { gap: space.sm },
  note: { flexDirection: "row", alignItems: "flex-start", gap: 6 },
  // As tall as the note's first line, so the triangle sits beside it however many lines the note runs to.
  mark: { height: 18, justifyContent: "center" },
  grow: { flex: 1 },
});
