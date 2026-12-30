// The chats list's own bars beside the chat on iOS (the iPhone Duo unfolded, an iPad; src/split.ts): at the top the
// person's avatar, which opens Settings, and +; at the bottom the filters' menu beside the search field, as the list's
// bars are alone. They are the app's views, in a column with the list between them (Chats.tsx), not iOS's bar items:
// on the Duo iOS 27.1 may move a navigation controller's items into its "vertical bar", a column at the controller's
// trailing edge, and the list's controller ends mid-window, so its avatar, +, filters and search stood in a column over
// the rows' times (the person's Duo, F2108). Nothing of the list's is iOS's to move now, and the rows start under the
// top bar and end over the bottom one at every scroll position.
import type { ReactNode } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BAR_BUTTON, BAR_GAP as GAP, bottomPad, topPad } from "../chatsBar";
import type { Filter } from "../lists";
import { space, type, useTheme } from "../theme";
import { Avatar, type Pictured } from "../ui/Avatar";
import { dockShift } from "../ui/dockShift";
import { Glass } from "../ui/Glass";
import { haptics } from "../ui/haptics";
import { Icon, type IconName } from "../ui/Icon";
import { MenuButton } from "../ui/MenuButton";


export function BesideTop({ initial, label, picture, word, onMe, onNew }: { initial: string; label: string; picture: Pictured | undefined; word: ReactNode; onMe: () => void; onNew: (() => void) | undefined }) {
  const t = useTheme();
  const { top } = useSafeAreaInsets();
  return (
    <View style={[styles.top, { paddingTop: topPad(top) }]}>
      <Pressable onPress={onMe} accessibilityRole="button" accessibilityLabel={label} hitSlop={4} style={({ pressed }) => [styles.button, { opacity: pressed ? 0.7 : 1 }]}>
        <Avatar person name={initial} size={BAR_BUTTON} picture={picture} />
      </Pressable>
      <View style={styles.word}>{word}</View>
      {onNew === undefined ? null : <Glass interactive style={styles.button}>
        <Pressable
          onPress={() => {
            haptics.tap();
            onNew();
          }}
          accessibilityRole="button"
          accessibilityLabel="New Bot"
          style={styles.hit}
        >
          <Icon name="plus" size={20} color={t.label} weight="medium" />
        </Pressable>
      </Glass>}
    </View>
  );
}

export function BesideBottom({
  filters,
  filtered,
  filterLabel,
  onPick,
  onSearch,
  onFocus,
}: {
  filters: ReadonlyArray<{ readonly id: Filter; readonly label: string; readonly icon: IconName }>;
  /** A filter other than All is on. */
  filtered: boolean;
  filterLabel: string;
  onPick: (f: Filter) => void;
  onSearch: (text: string) => void;
  onFocus: () => void;
}) {
  const t = useTheme();
  const pad = bottomPad(useSafeAreaInsets().bottom);
  return (
    <>
      <View style={[styles.bottom, { paddingBottom: pad }]}>
        <MenuButton icon={filtered ? "filterOn" : "filter"} label={filterLabel} items={filters.map((f) => ({ label: f.label, icon: f.icon, onPress: () => onPick(f.id) }))} size={BAR_BUTTON} />
        <Glass interactive style={styles.field}>
          <Icon name="search" size={18} color={t.secondary} weight="medium" />
          <TextInput
            placeholder="Search"
            placeholderTextColor={t.secondary}
            onChangeText={onSearch}
            onFocus={onFocus}
            returnKeyType="search"
            clearButtonMode="while-editing"
            autoCorrect={false}
            maxFontSizeMultiplier={1.35}
            accessibilityLabel="Search"
            style={[type.body, styles.input, { color: t.label }]}
          />
        </Glass>
      </View>
      <KeyboardRoom lift={pad - GAP} />
    </>
  );
}

/**
 * The room the keyboard takes under the bottom bar: the bar rides up on it, `lift` over it, and the list over the bar
 * gets shorter rather than going under it.
 */
function KeyboardRoom({ lift }: { lift: number }) {
  const { height } = useReanimatedKeyboardAnimation();
  const room = useAnimatedStyle(() => ({ height: -dockShift(height.value, lift) }), [lift]);
  return <Animated.View style={room} />;
}

const styles = StyleSheet.create({
  top: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingBottom: GAP },
  word: { flex: 1, alignItems: "center" },
  bottom: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingTop: GAP },
  button: { width: BAR_BUTTON, height: BAR_BUTTON, borderRadius: BAR_BUTTON / 2 },
  hit: { flex: 1, alignItems: "center", justifyContent: "center" },
  field: { flex: 1, height: BAR_BUTTON, borderRadius: BAR_BUTTON / 2, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md + 2, paddingRight: space.sm },
  input: { flex: 1, paddingVertical: 0 },
});
