// A report's ```heatmap: rows by columns in the shared sequential scale (one blue, further from the card as the value
// grows), cells a 2 pt gap apart, fitted to the width, with the scale's legend under it. A tap on a cell, or a drag
// across them, reads it out over the grid and rings it; a tap on it again puts it away. VoiceOver steps cell by cell.
import { LinearGradient } from "expo-linear-gradient";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import Svg, { G, Rect } from "react-native-svg";
import { formatFull, formatValue, heatExtent, SEQUENTIAL, sequentialColor, shownColumns, textWidth, type ReportHeatmap } from "../../report";
import { shape, space, type } from "../../theme";
import { haptics } from "../haptics";
import { dur, ease } from "../motion";
import { BlockCard, Heading, useLook } from "./parts";
import { Scrub } from "./Scrub";

const TICK = 11;
const GAP = 2;
const SPILL = 2;

export function Heatmap({ block }: { block: ReportHeatmap }) {
  const { t, theme, look } = useLook();
  const [width, setWidth] = useState(0);
  const [at, setAt] = useState<{ r: number; c: number } | undefined>(undefined);
  const { min, max } = heatExtent(block.values);
  const rowsN = block.rows.length;
  const colsN = block.columns.length;
  const labelW = Math.min(Math.max(...block.rows.map((r) => textWidth(r, TICK))) + 10, width * 0.3);
  const cellW = width === 0 ? 0 : (width - labelW + GAP) / colsN - GAP;
  const cellH = Math.max(14, Math.min(28, cellW));
  const gridH = rowsN * (cellH + GAP) - GAP;
  const cols = shownColumns(block.columns, cellW + GAP, TICK);
  const scale = (v: number) => (max === min ? 0.6 : (v - min) / (max - min));
  const cellAt = (px: number, py: number) => {
    const c = Math.floor((px - labelW) / (cellW + GAP));
    const r = Math.floor(py / (cellH + GAP));
    return c < 0 || c >= colsN || r < 0 || r >= rowsN ? undefined : { r, c };
  };
  const pick = (px: number, py: number, tap: boolean) => {
    const hit = cellAt(px, py);
    if (tap && (hit === undefined || (hit.r === at?.r && hit.c === at.c))) return setAt(undefined);
    if (hit !== undefined && (hit.r !== at?.r || hit.c !== at.c)) {
      haptics.select();
      setAt(hit);
    }
  };
  const value = at === undefined ? undefined : block.values[at.r]?.[at.c];
  const words = at === undefined ? "" : `${block.rows[at.r] ?? ""}, ${block.columns[at.c] ?? ""}`;
  const shown = value === undefined ? "" : value === null ? "No data" : formatFull(value, block.unit);
  const step = (by: number) =>
    setAt((a) => {
      const i = Math.min(rowsN * colsN - 1, Math.max(0, (a === undefined ? (by > 0 ? -1 : rowsN * colsN) : a.r * colsN + a.c) + by));
      return { r: Math.floor(i / colsN), c: i % colsN };
    });
  const stops = SEQUENTIAL[theme];

  return (
    <BlockCard>
      <Heading title={block.title} subtitle={block.subtitle} t={t} />
      <View onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))}>
        {width === 0 ? (
          <View style={{ height: rowsN * 20 }} />
        ) : (
          <Scrub onPoint={(x, y) => pick(x, y, false)} onTap={(x, y) => pick(x, y, true)} style={{ height: gridH + 20 }}>
            <View
              accessible
              accessibilityRole="adjustable"
              accessibilityLabel={`Heatmap${block.title === undefined ? "" : `, ${block.title}`}`}
              accessibilityValue={{ text: at === undefined ? "Swipe up or down to read the cells" : `${words}: ${shown}` }}
              accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
              onAccessibilityAction={(e) => step(e.nativeEvent.actionName === "increment" ? 1 : -1)}
              style={StyleSheet.absoluteFill}
            >
              <Svg width={width + 2 * SPILL} height={gridH + 2 * SPILL} style={styles.spill}>
                <G x={SPILL} y={SPILL}>
                {block.values.map((row, r) =>
                  row.map((v, c) => {
                    const on = at !== undefined && at.r === r && at.c === c;
                    return (
                      <Rect
                        key={`${String(r)}:${String(c)}`}
                        x={labelW + c * (cellW + GAP)}
                        y={r * (cellH + GAP)}
                        width={cellW}
                        height={cellH}
                        rx={Math.min(3, cellW / 4)}
                        fill={v === null ? look.grid : sequentialColor(scale(v), theme)}
                        stroke={on ? look.card : "none"}
                        strokeWidth={on ? 1.5 : 0}
                      />
                    );
                  }),
                )}
                {at === undefined ? null : (
                  // The picked cell's ring, in the text's ink past a gap of the card, so it reads on the darkest cell too.
                  <Rect x={labelW + at.c * (cellW + GAP) - 1.5} y={at.r * (cellH + GAP) - 1.5} width={cellW + 3} height={cellH + 3} rx={Math.min(4, cellW / 4) + 1.5} fill="none" stroke={t.label} strokeWidth={1.5} />
                )}
                </G>
              </Svg>
              {block.rows.map((name, r) => (
                <Text key={r} numberOfLines={1} maxFontSizeMultiplier={1} style={[styles.tick, styles.rowName, { color: at?.r === r ? t.label : t.quiet, top: r * (cellH + GAP) + cellH / 2 - 7, width: labelW - 6 }]}>
                  {name}
                </Text>
              ))}
              {cols.map((c) => (
                <Text key={c} numberOfLines={1} maxFontSizeMultiplier={1} style={[styles.tick, styles.colName, { color: at?.c === c ? t.label : t.quiet, left: labelW + c * (cellW + GAP) + cellW / 2 - 20, top: gridH + 4 }]}>
                  {block.columns[c]}
                </Text>
              ))}
              {at === undefined ? null : (
                <Animated.View
                  entering={FadeIn.duration(dur.fast).easing(ease.out)}
                  exiting={FadeOut.duration(dur.fast).easing(ease.out)}
                  pointerEvents="none"
                  style={[
                    styles.readout,
                    {
                      backgroundColor: look.tip,
                      borderColor: look.rule,
                      top: Math.max(0, at.r * (cellH + GAP) - 52),
                      ...(labelW + at.c * (cellW + GAP) > width / 2 ? { right: width - (labelW + at.c * (cellW + GAP)) + 6 } : { left: labelW + (at.c + 1) * (cellW + GAP) + 4 }),
                    },
                  ]}
                >
                  <Text style={[type.caption, { color: t.secondary }]}>{words}</Text>
                  <Text style={[type.footnote, styles.strong, { color: t.label }]}>{shown}</Text>
                </Animated.View>
              )}
            </View>
          </Scrub>
        )}
      </View>
      <View style={[styles.legend, { marginLeft: labelW }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <LinearGradient colors={[stops[0] ?? "#fff", ...stops.slice(1)] as unknown as readonly [string, string, ...string[]]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={styles.ramp} />
        <View style={styles.ends}>
          <Text style={[type.caption, { color: t.secondary }]}>{block.low ?? formatValue(min, block.unit)}</Text>
          <Text style={[type.caption, { color: t.secondary }]}>{block.high ?? formatValue(max, block.unit)}</Text>
        </View>
      </View>
    </BlockCard>
  );
}

const styles = StyleSheet.create({
  tick: { position: "absolute", fontSize: TICK, lineHeight: 14 },
  rowName: { left: 0, textAlign: "right" },
  colName: { width: 40, textAlign: "center" },
  // The picked cell's ring draws a little past the grid's edge: the drawing bleeds SPILL past it on every side.
  spill: { margin: -SPILL },
  readout: { position: "absolute", borderRadius: shape.quote, borderCurve: "continuous", borderWidth: 1, paddingHorizontal: 10, paddingVertical: 6, shadowColor: "#000", shadowOpacity: 0.12, shadowRadius: 10, shadowOffset: { width: 0, height: 4 } },
  strong: { fontWeight: "600", fontVariant: ["tabular-nums"] },
  legend: { gap: 4, marginTop: space.xs },
  ramp: { height: 6, borderRadius: 6 / 2 },
  ends: { flexDirection: "row", justifyContent: "space-between" },
});
