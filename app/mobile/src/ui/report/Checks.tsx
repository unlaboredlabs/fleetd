// A report's ```checks: pass, fail and warn, each its symbol in the status colour beside its words (never colour
// alone), a note under it; one column on a phone, two once there is room. Bare under its heading, as on the desktop.
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { statusColor, type CheckItem, type ReportChecks } from "../../report";
import { space, type } from "../../theme";
import { Icon } from "../Icon";
import { Heading, useLook } from "./parts";

const WORD = { pass: "Passed", fail: "Failed", warn: "Warning" } as const;

export function Checks({ block }: { block: ReportChecks }) {
  const { t } = useLook();
  const [width, setWidth] = useState(0);
  const two = width >= 520;
  const half = Math.ceil(block.items.length / 2);
  const columns = two ? [block.items.slice(0, half), block.items.slice(half)] : [block.items];
  return (
    <View style={styles.block}>
      <Heading title={block.title} subtitle={block.subtitle} t={t} />
      <View style={styles.columns} onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))}>
        {columns.map((items, c) => (
          <View key={c} style={styles.column}>
            {items.map((item, i) => (
              <Check key={i} item={item} />
            ))}
          </View>
        ))}
      </View>
    </View>
  );
}

function Check({ item }: { item: CheckItem }) {
  const { t, theme } = useLook();
  const tone = statusColor(item.status === "pass" ? "good" : item.status === "fail" ? "bad" : "warn", theme);
  return (
    <View style={styles.item} accessible accessibilityLabel={`${WORD[item.status]}: ${item.label}${item.note === undefined ? "" : `, ${item.note}`}`}>
      <View style={styles.mark}>
        <Icon name={item.status === "pass" ? "done" : item.status === "fail" ? "close" : "irreversible"} size={14} color={tone} weight="semibold" />
      </View>
      <View style={styles.words}>
        <Text style={[type.subhead, { color: t.label }]}>{item.label}</Text>
        {item.note === undefined ? null : <Text style={[type.footnote, { color: t.secondary }]}>{item.note}</Text>}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  block: { gap: space.md },
  columns: { flexDirection: "row", gap: space.xl },
  column: { flex: 1, gap: space.sm + 2 },
  item: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  mark: { width: 18, height: 20, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, gap: 1 },
});
