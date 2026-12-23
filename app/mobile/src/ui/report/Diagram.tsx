// A report's ```diagram: boxes, arrows, labels and group bands, laid out by the desktop's own layout
// (reportBlocks/diagramLayout) from the nodes and edges alone, a highlighted box in the first series colour as there.
// Left to right when that fits the width, else top to bottom; still too wide, it scales down to fit, so the report
// never scrolls sideways. A tap on a box picks out its arrows and the boxes they reach, the phone's hover; a tap on it
// again, or off the boxes, puts them all back.
import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { layoutDiagram, seriesColor, textWidth, tint, type DiagramLayout, type DiagramNode, type ReportDiagram } from "../../report";
import { shape, space } from "../../theme";
import { haptics } from "../haptics";
import { Heading, useLook } from "./parts";

const NAME = 13;
const SUB = 12;
const PAD_X = 12;
const MIN_W = 96;
/** Below this, a left-to-right diagram reads better top to bottom. */
const MIN_SCALE = 0.86;

export function Diagram({ block, ground }: { block: ReportDiagram; ground: string }) {
  const { t, theme, look } = useLook();
  const [width, setWidth] = useState(0);
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const laid = useMemo(() => (width === 0 ? undefined : fit(block, width)), [block, width]);
  const near = useMemo(() => {
    if (picked === undefined) return undefined;
    const ids = new Set([picked]);
    for (const e of block.edges) if (e.from === picked || e.to === picked) ids.add(e.from === picked ? e.to : e.from);
    return ids;
  }, [picked, block.edges]);
  const border = t.dark ? "#3a3d44" : "#d5d8dd";
  const strong = seriesColor(0, theme);
  const hot = tint(strong, look.card, 0.09);
  const said = `Diagram${block.title === undefined ? "" : `, ${block.title}`}: ${block.edges.map((e) => `${label(block, e.from)} to ${label(block, e.to)}${e.label === undefined ? "" : `, ${e.label}`}`).join("; ")}`;

  return (
    <View style={styles.block}>
      <Heading title={block.title} subtitle={block.subtitle} t={t} />
      <Pressable onPress={() => setPicked(undefined)} accessible accessibilityLabel={said} onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))}>
        {laid === undefined ? (
          <View style={{ height: 120 }} />
        ) : (
          <View style={{ height: laid.layout.height * laid.scale }}>
            <View style={[styles.canvas, { left: Math.max(0, (width - laid.layout.width * laid.scale) / 2), width: laid.layout.width, height: laid.layout.height, transform: [{ scale: laid.scale }] }]}>
              {laid.layout.groups.map((g) => (
                <Text key={g.group.id} maxFontSizeMultiplier={1} style={[styles.band, { color: t.quiet, top: g.labelY + 2, left: g.x }]}>
                  {g.group.label.toUpperCase()}
                </Text>
              ))}
              <Svg width={laid.layout.width} height={laid.layout.height} style={StyleSheet.absoluteFill}>
                {laid.layout.edges.map((e, i) => {
                  const on = picked === undefined || e.edge.from === picked || e.edge.to === picked;
                  const ink = picked !== undefined && on ? t.label : look.faint;
                  return (
                    <Path key={`p${String(i)}`} d={e.path} stroke={ink} strokeWidth={1.25} fill="none" opacity={on ? 1 : 0.3} />
                  );
                })}
                {laid.layout.edges.map((e, i) => {
                  const on = picked === undefined || e.edge.from === picked || e.edge.to === picked;
                  return <Path key={`a${String(i)}`} d={e.arrow} fill={picked !== undefined && on ? t.label : look.faint} opacity={on ? 1 : 0.3} />;
                })}
              </Svg>
              {laid.layout.edges.map((e, i) =>
                e.label === undefined ? null : (
                  <Text
                    key={`l${String(i)}`}
                    maxFontSizeMultiplier={1}
                    numberOfLines={1}
                    style={[styles.edgeLabel, { color: t.quiet, backgroundColor: ground, left: e.label.x - e.label.w / 2, top: e.label.y - e.label.h / 2, width: e.label.w, opacity: picked === undefined || e.edge.from === picked || e.edge.to === picked ? 1 : 0.3 }]}
                  >
                    {e.label.text}
                  </Text>
                ),
              )}
              {laid.layout.nodes.map((p) => {
                const dim = near !== undefined && !near.has(p.node.id);
                return (
                  <Pressable
                    key={p.node.id}
                    onPress={() => {
                      haptics.select();
                      setPicked((was) => (was === p.node.id ? undefined : p.node.id));
                    }}
                    style={[
                      styles.node,
                      {
                        left: p.x,
                        top: p.y,
                        width: p.w,
                        height: p.h,
                        backgroundColor: p.node.highlight ? hot : look.card,
                        borderColor: p.node.highlight ? strong : picked === p.node.id ? t.label : border,
                        borderWidth: p.node.highlight || picked === p.node.id ? 1.5 : 1,
                        opacity: dim ? 0.35 : 1,
                      },
                    ]}
                  >
                    <Text maxFontSizeMultiplier={1} numberOfLines={1} style={[styles.name, { color: t.label }]}>
                      {p.node.label}
                    </Text>
                    {p.node.sub === undefined ? null : (
                      <Text maxFontSizeMultiplier={1} numberOfLines={1} style={[styles.sub, { color: t.quiet }]}>
                        {p.node.sub}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}
      </Pressable>
    </View>
  );
}

const label = (d: ReportDiagram, id: string): string => d.nodes.find((n) => n.id === id)?.label ?? id;

/** The layout that fits `width` best: across at full size, else down, scaled to fit if it must. */
function fit(d: ReportDiagram, width: number): { layout: DiagramLayout; scale: number } {
  const hasSub = d.nodes.some((n) => n.sub !== undefined);
  const h = hasSub ? 50 : 36;
  const size = (cap: number) => (n: DiagramNode) => ({ w: Math.min(cap, Math.max(MIN_W, textWidth(n.label, NAME, true), n.sub === undefined ? 0 : textWidth(n.sub, SUB)) + 2 * PAD_X), h });
  const labelSize = (s: string) => ({ w: textWidth(s, SUB) + 8, h: 16 });
  const across = layoutDiagram(d, { direction: "right", nodeSize: size(180), labelSize, rankGap: 36 });
  if (across.width * MIN_SCALE <= width) return { layout: across, scale: Math.min(1, width / across.width) };
  const down = layoutDiagram(d, { direction: "down", nodeSize: size(Math.min(240, width)), labelSize, rankGap: 28 });
  return { layout: down, scale: Math.min(1, width / Math.max(1, down.width)) };
}

const styles = StyleSheet.create({
  block: { gap: space.md },
  canvas: { position: "absolute", top: 0, transformOrigin: "top left" },
  band: { position: "absolute", fontSize: 11, lineHeight: 14, fontWeight: "600", letterSpacing: 0.8 },
  node: { position: "absolute", borderRadius: shape.quote, borderCurve: "continuous", alignItems: "center", justifyContent: "center", paddingHorizontal: PAD_X - 2 },
  name: { fontSize: NAME, lineHeight: 17, fontWeight: "600" },
  sub: { fontSize: SUB, lineHeight: 15 },
  edgeLabel: { position: "absolute", fontSize: SUB, lineHeight: 16, textAlign: "center" },
});
