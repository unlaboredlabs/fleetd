// A report's ```stats: tiles of label, value, delta and sparkline, each the desktop's card. Two to a row on a phone,
// more on a wide screen; an odd last tile takes the row. The delta's colour says whether the change is good news (the
// spec reads which way is better), and its arrow says which way it went, so the colour is never alone.
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Circle, Polyline } from "react-native-svg";
import { seriesColor, statusColor, type ReportStats, type StatTile } from "../../report";
import { space, type } from "../../theme";
import { BlockCard, Heading, useLook } from "./parts";

const SPARK_H = 28;

export function Stats({ block }: { block: ReportStats }) {
  const { t } = useLook();
  const [width, setWidth] = useState(0);
  const per = width >= 640 ? 4 : width >= 440 ? 3 : 2;
  const basis = width === 0 ? "45%" : (width - (per - 1) * space.sm) / per;
  return (
    <View style={styles.block}>
      <Heading title={block.title} subtitle={block.subtitle} t={t} />
      <View style={styles.tiles} onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))}>
        {block.tiles.map((tile, i) => (
          <Tile key={i} tile={tile} basis={basis} />
        ))}
      </View>
    </View>
  );
}

function Tile({ tile, basis }: { tile: StatTile; basis: number | `${number}%` }) {
  const { t, theme } = useLook();
  const d = tile.delta;
  const tone = d === undefined ? t.secondary : d.tone === "neutral" ? t.secondary : statusColor(d.tone, theme);
  const arrow = d === undefined ? "" : d.direction === "up" ? "▲ " : d.direction === "down" ? "▼ " : "";
  const said = [tile.label, tile.value, d === undefined ? "" : `${d.direction === "up" ? "up" : d.direction === "down" ? "down" : ""} ${d.text}${d.tone === "neutral" ? "" : d.tone === "good" ? ", good" : ", bad"}`, tile.note ?? ""].filter((s) => s.trim() !== "").join(", ");
  return (
    <BlockCard style={[styles.tile, { flexBasis: basis }]}>
      <View accessible accessibilityLabel={said} style={styles.words}>
        <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={2}>
          {tile.label}
        </Text>
        <Text style={[styles.value, { color: t.label }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
          {tile.value}
        </Text>
        {d === undefined && tile.note === undefined ? null : (
          <Text style={[type.footnote, { color: t.secondary }]}>
            {d === undefined ? null : <Text style={[styles.delta, { color: tone }]}>{`${arrow}${d.text}`}</Text>}
            {tile.note === undefined ? null : `${d === undefined ? "" : " "}${tile.note}`}
          </Text>
        )}
      </View>
      {tile.spark === undefined ? null : <Spark values={tile.spark} />}
    </BlockCard>
  );
}

/** The trend in the faint grey, its last point a dot in the first series' blue. */
function Spark({ values }: { values: readonly number[] }) {
  const { theme, look } = useLook();
  const [w, setW] = useState(0);
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const v of values) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  const pad = 4;
  const x = (i: number) => pad + (i * (w - 2 * pad)) / Math.max(1, values.length - 1);
  const y = (v: number) => pad + (SPARK_H - 2 * pad) * (hi === lo ? 0.5 : 1 - (v - lo) / (hi - lo));
  const last = values.length - 1;
  return (
    <View style={styles.spark} onLayout={(e) => setW(Math.floor(e.nativeEvent.layout.width))} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {w > 0 ? (
        <Svg width={w} height={SPARK_H}>
          <Polyline points={values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ")} fill="none" stroke={look.faint} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
          <Circle cx={x(last)} cy={y(values[last] ?? 0)} r={3} fill={seriesColor(0, theme)} />
        </Svg>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: { gap: space.md },
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  tile: { flexGrow: 1, gap: space.sm, justifyContent: "space-between" },
  words: { gap: 2 },
  value: { fontSize: 24, lineHeight: 30, fontWeight: "600", letterSpacing: -0.24 },
  delta: { fontWeight: "500", fontVariant: ["tabular-nums"] },
  spark: { height: SPARK_H, marginHorizontal: -4 },
});
