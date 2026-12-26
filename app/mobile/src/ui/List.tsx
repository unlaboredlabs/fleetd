import { Children, createContext, isValidElement, useContext, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, useWindowDimensions, View, type ViewStyle } from "react-native";
import { shape, space, TOUCH, type, useTheme } from "../theme";
import { Icon, type IconName } from "./Icon";

/** Rows in a `plain` section: flush with its label, on the page's ground. */
export const Plain = createContext(false);

/** Wraps a virtualized SectionList/FlatList row so it matches ListSection's rounded grouped container pixel-for-pixel. */
export const groupRowStyle = (index: number, count: number, backgroundColor: string): ViewStyle => ({
  marginHorizontal: space.lg,
  backgroundColor,
  borderCurve: "continuous",
  overflow: "hidden",
  ...(index === 0 ? { borderTopLeftRadius: shape.group, borderTopRightRadius: shape.group } : {}),
  ...(index === count - 1 ? { borderBottomLeftRadius: shape.group, borderBottomRightRadius: shape.group } : {}),
});

export function ListSection({ header, footer, plain = false, children }: { header?: string; footer?: string | undefined; plain?: boolean; children: ReactNode }) {
  const t = useTheme();
  const rows = Children.toArray(children).filter(isValidElement);
  const grouped = !plain && (rows.some((row) => row.type !== ListRow) || (header !== undefined && rows.length > 1));
  return (
    <View style={styles.section}>
      {header === undefined ? null : (
        <Text style={[type.headline, styles.header, { color: t.label }]} accessibilityRole="header">
          {header}
        </Text>
      )}
      <Plain.Provider value={!grouped}>
        {grouped ? <View style={[styles.group, { backgroundColor: t.cell }]}>{rows}</View> : rows}
      </Plain.Provider>
      {footer === undefined ? null : <Text style={[type.footnote, styles.footer, { color: t.secondary }]}>{footer}</Text>}
    </View>
  );
}

export function ListRow({
  title,
  detail,
  status = false,
  value,
  issue,
  icon,
  mark,
  tint,
  onPress,
  chevron = onPress !== undefined,
  destructive = false,
  off = false,
  selectable = false,
  checked,
  accessory,
}: {
  title: string;
  /** A line under the title: why, where it failed. */
  detail?: string | undefined;
  status?: boolean;
  value?: string | undefined;
  issue?: "warning" | "danger" | undefined;
  icon?: IconName;
  /** In place of `icon`: a service's own mark, drawn white on the tile. */
  mark?: ReactNode;
  /** The tile's colour under a white icon or mark: a service's brand. Unset, the tile is a soft neutral one. */
  tint?: string | undefined;
  onPress?: () => void;
  chevron?: boolean;
  destructive?: boolean;
  /** Shown but not for this person to press (a member's view of an admin's action): its title dimmed. */
  off?: boolean;
  /** The value can be copied (an address, a version). */
  selectable?: boolean;
  /** One of a choice (Appearance): a check mark when chosen, and VoiceOver says selected. */
  checked?: boolean;
  accessory?: ReactNode;
}) {
  const t = useTheme();
  const plain = useContext(Plain);
  const titleColor = off ? t.tertiary : destructive ? t.danger : t.label;
  // At the accessibility text sizes the value goes under the title, as iOS Settings does, rather than be cut short.
  const large = useWindowDimensions().fontScale >= 1.35;
  const stacked = large && value !== undefined && detail === undefined;
  // Nor is its title: it goes on to as many lines as it needs.
  const titleLines = large ? undefined : 1;
  const body = (pressed: boolean) => (
    <View style={[styles.row, plain && styles.plainRow, pressed && { backgroundColor: t.fillQuiet }]}>
      {icon === undefined && mark === undefined ? null : (
        <View style={[styles.tile, { backgroundColor: tint ?? t.fillQuiet }]}>{mark ?? (icon === undefined ? null : <Icon name={icon} size={17} color={tint === undefined ? t.label : "#FFFFFF"} weight="medium" />)}</View>
      )}
      {stacked ? (
        <View style={styles.grow}>
          <Text style={[type.body, { color: titleColor }]}>{title}</Text>
          <Text style={[type.callout, { color: t.quiet }]} selectable={selectable}>
            {value}
          </Text>
        </View>
      ) : detail === undefined ? (
        <Text style={[type.body, value === undefined ? styles.grow : styles.title, { color: titleColor }]} numberOfLines={titleLines}>
          {title}
        </Text>
      ) : (
        <View style={styles.grow}>
          <Text style={[type.body, { color: titleColor }]} numberOfLines={titleLines}>
            {title}
          </Text>
          <Text numberOfLines={status ? 1 : undefined} style={[type.subhead, { color: status ? t.quiet : t.secondary }]}>{detail}</Text>
        </View>
      )}
      {issue === undefined ? null : <View style={[styles.dot, { backgroundColor: t[issue] }]} />}
      {value === undefined || stacked ? null : (
        <Text style={[type.callout, detail === undefined && issue === undefined ? styles.value : styles.shortValue, { color: t.quiet }]} numberOfLines={1} selectable={selectable} ellipsizeMode="middle">
          {value}
        </Text>
      )}
      {accessory}
      {checked === true ? <Icon name="done" size={17} color={t.accent} weight="semibold" /> : null}
      {chevron ? <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" /> : null}
    </View>
  );
  if (onPress === undefined) return body(false);
  return (
    <Pressable accessibilityRole="button" {...(checked === undefined ? {} : { accessibilityState: { selected: checked } })} onPress={onPress}>
      {({ pressed }) => body(pressed)}
    </Pressable>
  );
}

export const listStyles = StyleSheet.create({
  section: { marginHorizontal: space.lg, marginTop: space.xl },
  sectionHeader: { marginHorizontal: space.lg, marginTop: space.xl, paddingBottom: space.sm },
  sectionSpacer: { height: space.xl },
  sectionFooter: { marginHorizontal: space.lg, paddingTop: space.sm },
  header: { paddingBottom: space.sm },
  footer: { paddingTop: space.sm },
  group: { borderRadius: shape.group, borderCurve: "continuous", overflow: "hidden" },
  plainRow: { paddingHorizontal: 0, minHeight: TOUCH + 4 },
  plainWrap: { marginHorizontal: space.lg },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: shape.row, paddingHorizontal: space.lg, paddingVertical: 11 },
  tile: { width: 29, height: 29, borderRadius: shape.tile, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
  title: { flexShrink: 0, maxWidth: "60%" },
  grow: { flex: 1 },
  value: { flex: 1, textAlign: "right" },
  shortValue: { maxWidth: "40%", flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 7 / 2, marginLeft: "auto", marginRight: -space.xs },
});
const styles = listStyles;
