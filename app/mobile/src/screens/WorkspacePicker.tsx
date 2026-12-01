// fleetd's own workspace picker after a cloud sign-in (decision hosted.web-app: the workspace picked after sign-in),
// the web's and the desktop's (fleetd cloud's src/web/pick.ts, the desktop's shell/WorkspacePicker.tsx) as an iOS
// sheet: for a person paired into more than one workspace, each a row that tells it apart (its name, its address, its
// bots or "New, empty", its people, when they last used it; shared/workspaces.ts's words), the one used last first and
// checked, so Open opens it. Swiping the sheet away keeps that one too, as the sign-in already chose it.
//
// Asked from the sign-in's questions (cloud/account.ts AfterSignInAsk.pickWorkspace, Cloud.tsx), which run outside any
// screen: the question is kept here and the sheet is mounted once at the app's root (App.tsx), as NotifyAsk is.
import { useState, useSyncExternalStore } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { WorkspaceChoice } from "../cloud/account";
import { workspaceFacts } from "../desktop";
import { COLUMN, shape, space, type, useTheme } from "../theme";
import { Button } from "../ui/Button";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { SheetRoom } from "../ui/StripRoom";

/** One sign-in's question: who signed in, the workspaces in the pickers' order, the one preselected. */
interface Asked {
  readonly email: string;
  readonly list: readonly WorkspaceChoice[];
  readonly picked: string | undefined;
  readonly answer: (hub: string | undefined) => void;
}

let asked: Asked | null = null;
const listeners = new Set<() => void>();
const tell = () => {
  for (const l of listeners) l();
};

/** AfterSignInAsk.pickWorkspace: shows the sheet and resolves with the hub chosen, or undefined to keep `picked`. */
export const pickWorkspace = (email: string, list: readonly WorkspaceChoice[], picked: string | undefined): Promise<string | undefined> =>
  new Promise((resolve) => {
    // A question still open (a sign-in that never got its answer) is answered as kept: one sheet at a time.
    asked?.answer(undefined);
    const own: Asked = {
      email,
      list,
      picked,
      answer: (hub) => {
        if (asked === own) {
          asked = null;
          tell();
        }
        resolve(hub);
      },
    };
    asked = own;
    tell();
  });

const subscribe = (on: () => void) => {
  listeners.add(on);
  return () => void listeners.delete(on);
};

/** The sheet, mounted once at the app's root: shown while a sign-in asks. */
export function WorkspacePickerSheet() {
  const ask = useSyncExternalStore(subscribe, () => asked);
  return (
    <Modal visible={ask !== null} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => ask?.answer(undefined)}>
      {ask === null ? null : <Picker key={ask.email + ask.list.map((w) => w.hub).join(" ")} ask={ask} />}
    </Modal>
  );
}

/** The sheet's content, as the root shows it. */
export function Picker({ ask, now }: { ask: Pick<Asked, "email" | "list" | "picked" | "answer">; now?: number }) {
  // When it opened: its "Used 5 min ago" lines hold still while it shows.
  const [at] = useState(() => now ?? Date.now());
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const [chosen, setChosen] = useState(ask.picked ?? ask.list[0]?.hub);
  const top = ask.list[0];
  return (
    <SheetRoom style={[styles.sheet, { backgroundColor: t.grouped }]}>
      <ScrollView contentContainerStyle={styles.scroll} contentInsetAdjustmentBehavior="automatic">
        <View style={styles.column}>
          <Text style={[type.title1, { color: t.label }]} accessibilityRole="header">
            Pick a Workspace
          </Text>
          <Text style={[type.subhead, { color: t.secondary }]}>{`Signed in as ${ask.email}`}</Text>
          <View style={[styles.group, { backgroundColor: t.cell }]} accessibilityRole="radiogroup" accessibilityLabel="Workspace">
            {ask.list.map((w, i) => (
              <View key={w.hub}>
                {i === 0 ? null : <View style={[styles.separator, { backgroundColor: t.separator }]} />}
                <Row
                  w={w}
                  facts={workspaceFacts(w, at)}
                  tag={w === top && w.usedMs !== undefined ? "Last used" : undefined}
                  checked={chosen === w.hub}
                  onPick={() => {
                    haptics.select();
                    setChosen(w.hub);
                  }}
                />
              </View>
            ))}
          </View>
          <Text style={[type.footnote, styles.help, { color: t.secondary }]}>
            {"Two look alike? Rename one on the desktop or the web, in Settings › Workspaces & devices."}
          </Text>
        </View>
      </ScrollView>
      <View style={[styles.column, styles.buttons, { paddingBottom: insets.bottom + space.lg }]}>
        <Button label="Open" size="large" disabled={chosen === undefined} onPress={() => ask.answer(chosen)} />
      </View>
    </SheetRoom>
  );
}

/** One workspace: its name (and Last used), its address, then what's in it, a check on the one chosen. */
function Row({ w, facts, tag, checked, onPick }: { w: WorkspaceChoice; facts: string; tag: string | undefined; checked: boolean; onPick: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked }}
      accessibilityLabel={[w.name, tag, w.address, facts].filter((p) => p !== undefined && p !== "").join(", ")}
      onPress={onPick}
    >
      {({ pressed }) => (
        <View style={[styles.row, (pressed || checked) && { backgroundColor: pressed ? t.fillQuiet : t.accentSoft }]}>
          <View style={styles.grow}>
            <View style={styles.nameLine}>
              <Text style={[type.headline, styles.shrink, { color: t.label }]} numberOfLines={1}>
                {w.name}
              </Text>
              {tag === undefined ? null : (
                <View style={[styles.tag, { backgroundColor: t.fill }]}>
                  <Text style={[type.caption, styles.tagText, { color: t.secondary }]}>{tag}</Text>
                </View>
              )}
            </View>
            {w.address === undefined ? null : (
              <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={1} ellipsizeMode="middle">
                {w.address}
              </Text>
            )}
            {facts === "" ? null : <Text style={[type.footnote, { color: t.secondary }]}>{facts}</Text>}
          </View>
          <Icon name={checked ? "check" : "unchecked"} size={22} color={checked ? t.accent : t.tertiary} />
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  scroll: { paddingHorizontal: space.lg, paddingTop: space.xxl, paddingBottom: space.lg },
  column: { width: "100%", maxWidth: COLUMN, alignSelf: "center", gap: space.sm },
  group: { marginTop: space.lg, borderRadius: shape.group, borderCurve: "continuous", overflow: "hidden" },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: space.lg },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: shape.row, paddingHorizontal: space.lg, paddingVertical: space.md },
  grow: { flex: 1, gap: 2 },
  nameLine: { flexDirection: "row", alignItems: "center", gap: space.sm },
  shrink: { flexShrink: 1 },
  tag: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 },
  tagText: { fontWeight: "600" },
  help: { paddingHorizontal: space.lg },
  buttons: { paddingHorizontal: space.lg, paddingTop: space.sm },
});
