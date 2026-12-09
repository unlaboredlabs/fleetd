// The composer's `@` picker: floats in Liquid Glass directly above the message box and keyboard, showing bots (with
// their bot icon) and people who can see this bot, under quiet group labels when present. Materializes with `Glass
// appear` (never opacity-faded over glass, which flashes flat grey in UIKit) and closes immediately on pick.
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MentionGroups, MentionOption } from "../mentions";
import { space, TOUCH, type, useTheme } from "../theme";
import { Avatar } from "./Avatar";
import { Glass } from "./Glass";
import { haptics } from "./haptics";

export function MentionPicker({
  groups,
  onPick,
}: {
  groups: MentionGroups;
  onPick: (option: MentionOption) => void;
}) {
  const t = useTheme();
  if (groups.all.length === 0) return null;

  const renderGroup = (heading: string, items: readonly MentionOption[], first: boolean) => {
    if (items.length === 0) return null;
    return (
      <View key={heading} style={first ? undefined : [styles.groupGap, { borderTopColor: t.separator }]}>
        <Text style={[type.caption, styles.heading, { color: t.quiet }]} accessibilityRole="header" maxFontSizeMultiplier={1.3}>
          {heading}
        </Text>
        {items.map((option, i) => (
          <Pressable
            key={option.key}
            accessibilityRole="button"
            accessibilityLabel={`${option.label}, ${option.kind === "bot" ? "bot" : "person"}`}
            onPress={() => {
              haptics.tap();
              onPick(option);
            }}
            style={({ pressed }) => [
              styles.row,
              i > 0 && [styles.rowRule, { borderTopColor: t.separator }],
              pressed && { backgroundColor: t.accentSoft },
            ]}
          >
            {option.kind === "bot" ? (
              <Avatar
                name={option.label}
                size={AVATAR}
                picture={{
                  machineId: option.machineId,
                  projectId: option.projectId,
                  avatar: option.avatar,
                  avatarColor: option.avatarColor,
                  avatarShape: option.avatarShape,
                }}
              />
            ) : (
              <Avatar person name={option.label} size={AVATAR} picture={{ personId: option.personId, avatar: option.avatar }} />
            )}
            <View style={styles.words}>
              <Text style={[type.subhead, styles.name, { color: t.label }]} numberOfLines={1}>
                {option.label}
              </Text>
              {option.subtitle === undefined || option.subtitle === "" ? null : (
                <Text style={[type.caption, { color: t.secondary }]} numberOfLines={1}>
                  {option.subtitle}
                </Text>
              )}
            </View>
          </Pressable>
        ))}
      </View>
    );
  };

  return (
    <Glass appear style={[styles.sheet, { borderColor: t.separator }]}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        scrollsToTop={false}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {renderGroup("Bots", groups.bots, true)}
        {renderGroup("People", groups.people, groups.bots.length === 0)}
      </ScrollView>
    </Glass>
  );
}

const AVATAR = 28;

const styles = StyleSheet.create({
  sheet: {
    borderRadius: 18,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  scroll: { maxHeight: 224 },
  content: { paddingVertical: space.xs },
  groupGap: { marginTop: space.xs, paddingTop: space.xs, borderTopWidth: StyleSheet.hairlineWidth },
  heading: { fontWeight: "600", paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: 2 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TOUCH,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
  },
  rowRule: { borderTopWidth: StyleSheet.hairlineWidth },
  words: { flex: 1, minWidth: 0 },
  name: { fontWeight: "600" },
});
