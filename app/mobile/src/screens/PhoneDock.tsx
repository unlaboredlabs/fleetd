import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { type, useTheme } from "../theme";
import { Glass, GlassGroup } from "../ui/Glass";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { PRESSED_OPACITY } from "../ui/motion";

interface Props {
  three: boolean;
  driving: boolean;
  typing: boolean;
  onFront: () => void;
  onMode: () => void;
  onInspect: () => void;
  onKeys: () => void;
  action: { label: string; press: () => void; busy?: boolean; destructive?: boolean } | undefined;
}

export function PhoneDock({ three, driving, typing, onFront, onMode, onInspect, onKeys, action }: Props) {
  const theme = useTheme();
  const tint = action?.destructive ? theme.danger : theme.accentFill;
  const ink = action?.destructive ? "#FFFFFF" : theme.onAccent;
  return (
    <GlassGroup style={styles.row} spacing={8}>
      <Glass interactive style={styles.tools}>
        <Pressable
          accessibilityRole="button"
          accessibilityHint={driving ? "Turn and zoom without sending touches to the device" : "Face the phone forward and fit the whole display"}
          onPress={driving ? onInspect : onFront}
          style={({ pressed }) => [styles.hit, pressed && styles.pressed]}
        >
          <Text style={[type.subhead, styles.label, { color: theme.label }]} maxFontSizeMultiplier={1.3} adjustsFontSizeToFit numberOfLines={1}>
            {driving ? "Inspect" : three ? "Front" : "Fit"}
          </Text>
        </Pressable>
        <View style={[styles.divider, { backgroundColor: theme.separator }]} />
        {driving ? (
          <Pressable accessibilityRole="button" accessibilityLabel={typing ? "Hide keyboard" : "Type on the device"} onPress={onKeys} style={styles.hit}>
            <Icon name={typing ? "keyboardHide" : "keyboard"} size={20} color={theme.label} />
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityHint={three ? "Show only the display, without the device frame" : "Show the device and turn it by dragging"}
            onPress={onMode}
            style={({ pressed }) => [styles.hit, pressed && styles.pressed]}
          >
            <Text style={[type.subhead, styles.label, { color: theme.label }]} maxFontSizeMultiplier={1.3}>{three ? "Flat" : "3D"}</Text>
          </Pressable>
        )}
      </Glass>
      {action === undefined ? null : (
        <Glass interactive tint={tint} style={styles.action}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={action.label}
            accessibilityState={{ busy: action.busy === true }}
            disabled={action.busy}
            onPress={() => { haptics.tap(); action.press(); }}
            style={({ pressed }) => [styles.hit, pressed && styles.pressed]}
          >
            {action.busy ? <ActivityIndicator color={ink} /> : <Text style={[type.callout, styles.label, { color: ink }]} maxFontSizeMultiplier={1.3} adjustsFontSizeToFit numberOfLines={1}>{action.label}</Text>}
          </Pressable>
        </Glass>
      )}
    </GlassGroup>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, width: "100%", maxWidth: 350, paddingHorizontal: 10 },
  tools: { flexDirection: "row", alignItems: "center", height: 48, borderRadius: 48 / 2, width: "48%" },
  divider: { height: 21, width: StyleSheet.hairlineWidth },
  action: { flex: 1, height: 48, borderRadius: 48 / 2 },
  hit: { flex: 1, height: 48, alignItems: "center", justifyContent: "center", paddingHorizontal: 4 },
  label: { fontWeight: "600" },
  pressed: { opacity: PRESSED_OPACITY },
});
