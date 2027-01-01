// The chats list's own bars beside the chat (unfolded iPhone Duo, iPad, or the swipe-aside drawer; src/split.ts): at
// the top the person's avatar, which opens Settings, and +; at the bottom the filters' menu beside the search field,
// as the list's bars are alone. They float over the scroll view inside EdgeEffect (native UIScrollEdgeEffect on iOS
// 26+, eased tint gradient on older iOS/Android) so rows scroll smoothly beneath both bars with a soft fade rather
// than a hard edge. They are the app's own views, not iOS's bar items, so iOS 27.1 on the Duo cannot relocate them
// into a vertical bar over the rows' times (F2108).
import { LinearGradient } from "expo-linear-gradient";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BAR_BUTTON, BAR_GAP as GAP, besideBottomBar, besideTopBar, bottomPad, topPad } from "../chatsBar";
import type { Filter } from "../lists";
import { space, type, useTheme } from "../theme";
import { Avatar, type Pictured } from "../ui/Avatar";
import { useDrawerListGround } from "../ui/drawerGesture";
import { EdgeEffect } from "../ui/EdgeEffect";
import { BOTTOM_EDGE_TAIL, bottomEdgeFade, EDGE_TAIL, topEdgeFade } from "../ui/edgeFade";
import { Glass } from "../ui/Glass";
import { haptics } from "../ui/haptics";
import { Icon, type IconName } from "../ui/Icon";
import { KeyboardDock } from "../ui/KeyboardDock";
import { MenuButton } from "../ui/MenuButton";

export function BesideTop({ initial, label, picture, word, onMe, onNew }: { initial: string; label: string; picture: Pictured | undefined; word: ReactNode; onMe: () => void; onNew: (() => void) | undefined }) {
  const t = useTheme();
  const ground = useDrawerListGround() ?? t.bg;
  const { top } = useSafeAreaInsets();
  const fade = topEdgeFade(ground, besideTopBar(top), top);
  return (
    <EdgeEffect
      side="top"
      tail={EDGE_TAIL}
      style={styles.topDock}
      fallback={<LinearGradient pointerEvents="none" colors={fade.colors} locations={fade.locations} style={[styles.topFade, { height: fade.height }]} />}
    >
      <View style={[styles.top, { paddingTop: topPad(top) }]} pointerEvents="box-none">
        <Pressable onPress={onMe} accessibilityRole="button" accessibilityLabel={label} hitSlop={4} style={({ pressed }) => [styles.button, { opacity: pressed ? 0.7 : 1 }]}>
          <Avatar person name={initial} size={BAR_BUTTON} picture={picture} />
        </Pressable>
        <View style={styles.word} pointerEvents="box-none">
          {word}
        </View>
        {onNew === undefined ? null : (
          <Glass interactive style={styles.button}>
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
          </Glass>
        )}
      </View>
    </EdgeEffect>
  );
}

export function BesideBottom({
  filters,
  filtered,
  filterLabel,
  onPick,
  search,
  onSearch,
  onFocus,
}: {
  filters: ReadonlyArray<{ readonly id: Filter; readonly label: string; readonly icon: IconName }>;
  /** A filter other than All is on. */
  filtered: boolean;
  filterLabel: string;
  onPick: (f: Filter) => void;
  search: string;
  onSearch: (text: string) => void;
  onFocus: () => void;
}) {
  const t = useTheme();
  const ground = useDrawerListGround() ?? t.bg;
  const { bottom } = useSafeAreaInsets();
  const pad = bottomPad(bottom);
  const fade = bottomEdgeFade(ground, besideBottomBar(bottom));
  return (
    <KeyboardDock lift={pad - GAP} style={styles.bottomDock} pointerEvents="box-none">
      <EdgeEffect
        side="bottom"
        tail={BOTTOM_EDGE_TAIL}
        fallback={<LinearGradient pointerEvents="none" colors={fade.colors} locations={fade.locations} style={[styles.bottomFade, { height: fade.height }]} />}
      >
        <View style={[styles.bottom, { paddingBottom: pad }]} pointerEvents="box-none">
          <MenuButton icon={filtered ? "filterOn" : "filter"} label={filterLabel} items={filters.map((f) => ({ label: f.label, icon: f.icon, onPress: () => onPick(f.id) }))} size={BAR_BUTTON} />
          <Glass interactive style={styles.field}>
            <Icon name="search" size={18} color={t.secondary} weight="medium" />
            <TextInput
              placeholder="Search"
              placeholderTextColor={t.secondary}
              value={search}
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
      </EdgeEffect>
    </KeyboardDock>
  );
}

const styles = StyleSheet.create({
  topDock: { position: "absolute", top: 0, left: 0, right: 0 },
  topFade: { position: "absolute", top: 0, left: 0, right: 0 },
  bottomDock: { position: "absolute", left: 0, right: 0, bottom: 0 },
  bottomFade: { position: "absolute", bottom: 0, left: 0, right: 0 },
  top: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingBottom: GAP },
  word: { flex: 1, alignItems: "center" },
  bottom: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingTop: GAP },
  button: { width: BAR_BUTTON, height: BAR_BUTTON, borderRadius: BAR_BUTTON / 2 },
  hit: { flex: 1, alignItems: "center", justifyContent: "center" },
  field: { flex: 1, height: BAR_BUTTON, borderRadius: BAR_BUTTON / 2, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md + 2, paddingRight: space.sm },
  input: { flex: 1, paddingVertical: 0 },
});
