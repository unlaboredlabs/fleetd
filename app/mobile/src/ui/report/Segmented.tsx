// A report block's small switch (Chart | Table, 4W | 8W | 12W): the desktop's segmented pill, a quiet track with the
// picked one lifted onto the card's own ground (in the dark, a step lighter). Each option is a 44 pt touch target, wider than it draws.
import { Pressable, StyleSheet, Text, View } from "react-native";
import { shape, space, type, useTheme } from "../../theme";
import { haptics } from "../haptics";

/** In the dark a lifted pill reads lighter than its track, as iOS's own segmented control does, never darker. */
const LIFT_DARK = "#3a3c42";

export function Segmented<T extends string>({ options, value, onChange, label, ground }: { options: ReadonlyArray<{ value: T; label: string }>; value: T; onChange: (v: T) => void; label: string; ground: string }) {
  const t = useTheme();
  return (
    <View style={[styles.track, { backgroundColor: t.fillQuiet }]} accessibilityRole="radiogroup" accessibilityLabel={label}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityState={{ selected: on }}
            accessibilityLabel={o.label}
            hitSlop={{ top: 10, bottom: 10 }}
            onPress={() => {
              if (on) return;
              haptics.select();
              onChange(o.value);
            }}
            style={[styles.option, on && [styles.on, { backgroundColor: t.dark ? LIFT_DARK : ground, shadowColor: t.dark ? "#000" : "#0B0D10" }]]}
          >
            <Text style={[type.footnote, styles.word, { color: on ? t.label : t.secondary }]}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  track: { flexDirection: "row", borderRadius: shape.field, borderCurve: "continuous", padding: 2, alignSelf: "flex-start" },
  option: { paddingHorizontal: space.sm + 2, paddingVertical: 4, borderRadius: shape.field - 2, borderCurve: "continuous" },
  on: { shadowOpacity: 0.12, shadowRadius: 2, shadowOffset: { width: 0, height: 1 } },
  word: { fontWeight: "500", fontVariant: ["tabular-nums"] },
});
