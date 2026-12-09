// iOS Settings' grouped inset lists: a section is a rounded group of rows with hairlines inset to the text, a quiet
// label above and a footnote below. A row has an optional icon tile, a title and a line under it, a value on the right
// (with a status dot before it) and a chevron when it opens something. A tile is a soft neutral one with the icon in
// the text's colour, as the desktop keeps colour for what means something; only a service's own mark keeps its brand's.
// A `plain` section is the desktop Settings' document look instead (Settings, a bot's Info): no rounded group, the rows
// on the page's own ground between hairlines, flush with the label above them.
import { Children, createContext, Fragment, isValidElement, useContext, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { shape, space, TOUCH, type, useTheme } from "../theme";
import { Icon, type IconName } from "./Icon";

/** A row with a tile before its title: its hairline starts at the title. */
const tiled = (props: unknown): boolean => {
  const p = props as { icon?: unknown; mark?: unknown };
  return p.icon !== undefined || p.mark !== undefined;
};

/** Rows in a `plain` section: flush with its label, on the page's ground. */
const Plain = createContext(false);

export function ListSection({ header, footer, plain = false, children }: { header?: string; footer?: string; plain?: boolean; children: ReactNode }) {
  const t = useTheme();
  const rows = Children.toArray(children).filter(isValidElement);
  const line = <View style={[styles.separator, { backgroundColor: t.separator }]} />;
  return (
    <View style={styles.section}>
      {header === undefined ? null : (
        <Text style={[type.footnote, plain ? styles.plainEdge : styles.header, { color: t.secondary }]} accessibilityRole="header">
          {header}
        </Text>
      )}
      {plain ? (
        <Plain.Provider value>
          {line}
          {rows.map((row, i) => (
            <Fragment key={row.key ?? i}>
              {i === 0 ? null : <View style={[styles.separator, { backgroundColor: t.separator, marginLeft: tiled(row.props) ? 42 : 0 }]} />}
              {row}
            </Fragment>
          ))}
        </Plain.Provider>
      ) : (
        <View style={[styles.group, { backgroundColor: t.cell }]}>
          {rows.map((row, i) => (
            <Fragment key={row.key ?? i}>
              {i === 0 ? null : <View style={[styles.separator, { backgroundColor: t.separator, marginLeft: tiled(row.props) ? 58 : space.lg }]} />}
              {row}
            </Fragment>
          ))}
        </View>
      )}
      {footer === undefined ? null : <Text style={[type.footnote, plain ? styles.plainFooter : styles.footer, { color: t.secondary }]}>{footer}</Text>}
    </View>
  );
}

export function ListRow({
  title,
  detail,
  detailColor,
  value,
  valueColor,
  valueDot,
  icon,
  mark,
  tint,
  onPress,
  chevron = onPress !== undefined,
  destructive = false,
  off = false,
  selectable = false,
  titleDot,
  checked,
  accessory,
}: {
  title: string;
  /** A line under the title: why, where it failed. */
  detail?: string | undefined;
  /** The line's colour when it says how something went (a Test that worked or failed); else the secondary label's. */
  detailColor?: string | undefined;
  value?: string | undefined;
  valueColor?: string | undefined;
  /** A status dot's color, before the value: how a link is. */
  valueDot?: string | undefined;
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
  /** A status dot right after the title (Settings' workspace: how its link is), and what it says to VoiceOver. */
  titleDot?: { readonly color: string; readonly label: string } | undefined;
  /** One of a choice (Appearance): a check mark when chosen, and VoiceOver says selected. */
  checked?: boolean;
  accessory?: ReactNode;
}) {
  const t = useTheme();
  const plain = useContext(Plain);
  const titleColor = off ? t.tertiary : destructive ? t.danger : t.label;
  // At the accessibility text sizes the value goes under the title, as iOS Settings does, rather than be cut short.
  const stacked = useWindowDimensions().fontScale >= 1.35 && value !== undefined && detail === undefined;
  const body = (pressed: boolean) => (
    <View style={[styles.row, plain && styles.plainRow, pressed && { backgroundColor: t.fillQuiet }]}>
      {icon === undefined && mark === undefined ? null : (
        <View style={[styles.tile, { backgroundColor: tint ?? t.fillQuiet }]}>{mark ?? (icon === undefined ? null : <Icon name={icon} size={17} color={tint === undefined ? t.label : "#FFFFFF"} weight="medium" />)}</View>
      )}
      {stacked ? (
        <View style={styles.grow}>
          <Text style={[type.body, { color: titleColor }]}>{title}</Text>
          <Text style={[type.body, { color: valueColor ?? t.secondary }]} selectable={selectable}>
            {value}
          </Text>
        </View>
      ) : titleDot !== undefined && detail === undefined ? (
        <View style={[styles.titled, value === undefined ? styles.grow : styles.title]}>
          <Text style={[type.body, styles.shrink, { color: titleColor }]} numberOfLines={1}>
            {title}
          </Text>
          <View style={[styles.titleDot, { backgroundColor: titleDot.color }]} accessible accessibilityLabel={titleDot.label} />
        </View>
      ) : detail === undefined ? (
        <Text style={[type.body, value === undefined ? styles.grow : styles.title, { color: titleColor }]} numberOfLines={1}>
          {title}
        </Text>
      ) : (
        <View style={styles.grow}>
          <Text style={[type.body, { color: titleColor }]} numberOfLines={1}>
            {title}
          </Text>
          <Text style={[type.footnote, { color: detailColor ?? t.secondary }]}>{detail}</Text>
        </View>
      )}
      {valueDot === undefined || value === undefined || stacked ? null : <View style={[styles.dot, { backgroundColor: valueDot }]} />}
      {value === undefined || stacked ? null : (
        <Text style={[type.body, detail === undefined && valueDot === undefined ? styles.value : null, { color: valueColor ?? t.secondary }]} numberOfLines={1} selectable={selectable} ellipsizeMode="middle">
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

const styles = StyleSheet.create({
  section: { marginHorizontal: space.lg, marginTop: space.xl },
  header: { paddingHorizontal: space.lg, paddingBottom: 7 },
  footer: { paddingHorizontal: space.lg, paddingTop: 7 },
  group: { borderRadius: shape.group, borderCurve: "continuous", overflow: "hidden" },
  titled: { flexDirection: "row", alignItems: "center", gap: space.sm },
  shrink: { flexShrink: 1 },
  titleDot: { width: 8, height: 8, borderRadius: 4 },
  plainEdge: { paddingBottom: 7 },
  plainFooter: { paddingTop: 7 },
  plainRow: { paddingHorizontal: 0, minHeight: TOUCH + 4 },
  separator: { height: StyleSheet.hairlineWidth },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: shape.row, paddingHorizontal: space.lg, paddingVertical: 11 },
  tile: { width: 29, height: 29, borderRadius: 7, alignItems: "center", justifyContent: "center" },
  title: { flexShrink: 0, maxWidth: "60%" },
  grow: { flex: 1 },
  value: { flex: 1, textAlign: "right" },
  dot: { width: 7, height: 7, borderRadius: 3.5, marginLeft: "auto", marginRight: -space.xs },
});
