// What every report block draws with: the desktop's card (raised ground, a hairline, 16 pt in), a block's
// heading in the phone's type scale, and a series' key: a short stroke for a line, a small square for a bar or area.
import type { ReactNode } from "react";
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { LOOK, themeOf } from "../../report";
import { type Palette, shape, space, type, useTheme } from "../../theme";

export const useLook = () => {
  const t = useTheme();
  const theme = themeOf(t.dark);
  return { t, theme, look: LOOK[theme] };
};

export const CARD_PAD = space.lg;

export function BlockCard({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { look } = useLook();
  return <View style={[styles.card, { backgroundColor: look.card, borderColor: look.hairline }, style]}>{children}</View>;
}

export function Heading({ title, subtitle, t }: { title: string | undefined; subtitle: string | undefined; t: Palette }) {
  if (title === undefined && subtitle === undefined) return null;
  return (
    <View style={styles.heading}>
      {title === undefined ? null : (
        <Text style={[type.headline, { color: t.label }]} accessibilityRole="header">
          {title}
        </Text>
      )}
      {subtitle === undefined ? null : <Text style={[type.footnote, { color: t.secondary }]}>{subtitle}</Text>}
    </View>
  );
}

export function Key({ color, shape }: { color: string; shape: "line" | "box" }) {
  return <View style={[shape === "line" ? styles.keyLine : styles.keyBox, { backgroundColor: color }]} />;
}

/** The chart's legend: each series' key and name, wrapping. */
export function Legend({ items, shape, t }: { items: ReadonlyArray<{ name: string; color: string }>; shape: "line" | "box"; t: Palette }) {
  return (
    <View style={styles.legend} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {items.map((s) => (
        <View key={s.name} style={styles.legendItem}>
          <Key color={s.color} shape={shape} />
          <Text style={[type.footnote, { color: t.secondary }]}>{s.name}</Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: shape.group, borderCurve: "continuous", borderWidth: 1, padding: CARD_PAD, gap: space.md },
  heading: { gap: 2 },
  keyLine: { width: 12, height: 2, borderRadius: shape.bar },
  keyBox: { width: 8, height: 8, borderRadius: shape.bar },
  legend: { flexDirection: "row", flexWrap: "wrap", columnGap: space.md, rowGap: space.xs },
  legendItem: { flexDirection: "row", alignItems: "center", gap: 6 },
});
