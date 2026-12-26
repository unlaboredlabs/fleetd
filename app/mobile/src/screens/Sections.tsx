// The person's sections in the chats list (sections.ts): each one's quiet label, which folds it at a tap and holds its
// own menu (Rename…, Move Up, Move Down, Remove Section), and Move to Section… in a chat's hold menu, which asks where
// in iOS's action sheet: each section with a ✓ on the chat's own, No Section, and New Section…, named in iOS's own
// prompt. Android has neither, so it asks in the app's drawn menu and a small prompt of its own. A change shows at once
// and goes to the hub (Session.changeSections); a name the hub would refuse never leaves the prompt. A chat's hold menu
// hides it (into Hidden, folded until opened) or unhides it (W1358).
import { useRef, useState } from "react";
import { AccessibilityInfo, ActionSheetIOS, Alert, Modal, Platform, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import type { ChatRow } from "../lists";
import { dispatchPrefs } from "../prefsStore";
import type { HubOrigin } from "../prefs";
import { moveSection, removeSection, renameSection, SECTIONS_MAX } from "../desktop";
import {
  addSection,
  foldOf,
  hideChat,
  isHidden,
  labelActions,
  labelWords,
  moveChat,
  nameProblem,
  newSectionId,
  ownSection,
  roomForSection,
  sectionChoices,
  type LabelAction,
  type Section,
  type SectionChoice,
  type SectionLine,
} from "../sections";
import type { Session } from "../session";
import { shape, space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { HoldMenu } from "../ui/HoldMenu";
import { Icon, type IconName } from "../ui/Icon";
import { Menu, type MenuItem, type Rect } from "../ui/Menu";
import { useStrip } from "../ui/pane";

/** A name being asked for: a new section's, or a rename (`except`: the section renamed, whose own name is no clash). */
interface Naming {
  readonly title: string;
  readonly message?: string;
  readonly value: string;
  readonly button: string;
  readonly except?: string;
  readonly onName: (name: string) => void;
}

const LABEL_ITEMS: Record<LabelAction, { readonly label: string; readonly icon: IconName; readonly presents?: true; readonly destructive?: true }> = {
  rename: { label: "Rename…", icon: "edit", presents: true },
  up: { label: "Move Up", icon: "moveUp" },
  down: { label: "Move Down", icon: "moveDown" },
  remove: { label: "Remove Section", icon: "noSection", destructive: true },
};

/**
 * The list's ways to change the sections (`sections`: this hub's, as the phone has them now). `moveItem` is a chat's
 * Move to Section…; `labelItems` a held label's menu (`shown`: the sections on show, in order); `asking` is what
 * Android draws to ask, for the screen to render.
 */
export function useSectionMenus(session: Session, sections: readonly Section[], hub: HubOrigin) {
  // What a prompt answers to is the list as it is then, not as it was when the menu opened.
  const latest = useRef(sections);
  latest.current = sections;
  const screen = useWindowDimensions();
  const [picking, setPicking] = useState<ChatRow | null>(null);
  const [naming, setNaming] = useState<Naming | null>(null);

  // A change is made to the hub's own list (sections.ts), which the one on show may not be yet.
  const change = (how: (now: readonly Section[]) => readonly Section[]) => {
    if (how(latest.current) === latest.current) return;
    haptics.select();
    void session.changeSections(how);
  };

  const askName = (o: Naming) => {
    if (Platform.OS !== "ios") return setNaming(o);
    Alert.prompt(
      o.title,
      o.message,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: o.button,
          onPress: (typed?: string) => {
            const name = typed ?? "";
            const problem = nameProblem(latest.current, name, o.except);
            if (problem === undefined) return o.onName(name);
            // Said, then asked again with what was typed.
            haptics.warning();
            Alert.alert(problem, undefined, [{ text: "OK", onPress: () => askName({ ...o, value: name }) }]);
          },
        },
      ],
      "plain-text",
      o.value,
    );
  };

  const newSection = (row: ChatRow) => {
    if (!roomForSection(latest.current, row.key)) {
      haptics.warning();
      return Alert.alert(`You can have up to ${String(SECTIONS_MAX)} sections`, "Remove one to make another.");
    }
    const onName = (name: string) => {
      const id = newSectionId();
      change((now) => addSection(now, id, name, row.key));
    };
    askName({ title: "New Section", message: `A name for a section with ${row.project.title} in it.`, value: "", button: "Create", onName });
  };

  const choose = (row: ChatRow, to: SectionChoice["to"]) => {
    if (to.t === "new") return newSection(row);
    change((now) => moveChat(now, row.key, to.t === "none" ? null : to.id));
  };

  const move = (row: ChatRow) => {
    // No sections of the person's yet: the only place to move it is a new one.
    if (!latest.current.some(ownSection)) return newSection(row);
    if (Platform.OS !== "ios") return setPicking(row);
    const choices = sectionChoices(latest.current, row.key);
    ActionSheetIOS.showActionSheetWithOptions({ title: `Move ${row.project.title} to`, options: [...choices.map((c) => (c.ticked ? `✓ ${c.label}` : c.label)), "Cancel"], cancelButtonIndex: choices.length }, (i) => {
      const choice = choices[i];
      if (choice !== undefined) choose(row, choice.to);
    });
  };

  const moveItem = (row: ChatRow): MenuItem => ({ label: "Move to Section…", icon: "folder", presents: true, onPress: () => move(row) });

  /** A chat's Hide, or Unhide once hidden. `unpin`: a pinned chat is unpinned as it is hidden, out of sight. */
  const hideItem = (row: ChatRow, unpin?: () => void): MenuItem =>
    isHidden(sections, row.key)
      ? { label: "Unhide", icon: "eye", onPress: () => change((now) => moveChat(now, row.key, null)) }
      : {
          label: "Hide",
          icon: "hidden",
          onPress: () => {
            unpin?.();
            change((now) => hideChat(now, row.key));
          },
        };

  const act = (section: Section, action: LabelAction, shown: readonly string[]) => {
    if (action === "rename") return askName({ title: "Rename Section", value: section.name, button: "Rename", except: section.id, onName: (name) => change((now) => renameSection(now, section.id, name)) });
    if (action === "remove") {
      // Folded is this phone's note about a section that is no more.
      dispatchPrefs({ t: "fold", hub, id: section.id, on: false });
      return change((now) => removeSection(now, section.id));
    }
    change((now) => moveSection(now, section.id, action === "up" ? -1 : 1, shown));
  };

  const labelItems = (section: Section, shown: readonly string[]): readonly MenuItem[] => labelActions(section.id, shown).map((a) => ({ ...LABEL_ITEMS[a], onPress: () => act(section, a, shown) }));

  // Android's: the drawn menu in the middle of the screen, and the prompt.
  const at: Rect = { x: (screen.width - MENU_WIDTH) / 2, y: screen.height / 4, width: MENU_WIDTH, height: 0 };
  const asking = (
    <>
      <Menu
        at={picking === null ? null : at}
        title={picking === null ? undefined : `Move ${picking.project.title} to`}
        items={picking === null ? [] : sectionChoices(sections, picking.key).map((c) => ({ label: c.label, icon: c.ticked ? "done" : c.to.t === "new" ? "plus" : c.to.t === "none" ? "noSection" : "folder", presents: c.to.t === "new", onPress: () => choose(picking, c.to) }))}
        onClose={() => setPicking(null)}
      />
      {naming === null ? null : <NamePrompt key={naming.title + naming.value} ask={naming} problemOf={(name) => nameProblem(latest.current, name, naming.except)} onClose={() => setNaming(null)} />}
    </>
  );

  return { moveItem, hideItem, labelItems, asking };
}

/** ui/Menu.tsx's width: the drawn menu stands in the middle of the screen. */
const MENU_WIDTH = 250;

/** Android's stand-in for iOS's prompt: a card with one field, which says why a name won't do under it. */
function NamePrompt({ ask, problemOf, onClose }: { ask: Naming; problemOf: (name: string) => string | undefined; onClose: () => void }) {
  const t = useTheme();
  // Centred in the room the iPhone Duo's side strip leaves; the dim covers the strip too.
  const strip = useStrip();
  const [typed, setTyped] = useState(ask.value);
  const [problem, setProblem] = useState<string>();
  const done = () => {
    const said = problemOf(typed);
    if (said !== undefined) {
      haptics.warning();
      AccessibilityInfo.announceForAccessibility(said);
      return setProblem(said);
    }
    onClose();
    ask.onName(typed);
  };
  return (
    <Modal transparent visible animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={[StyleSheet.absoluteFill, styles.dim]} onPress={onClose} accessibilityRole="button" accessibilityLabel="Cancel" />
      <View style={[styles.promptAt, { marginLeft: strip?.left ?? 0, marginRight: strip?.right ?? 0 }]} pointerEvents="box-none">
        <View style={[styles.prompt, { backgroundColor: t.cell }]} accessibilityViewIsModal>
          <Text style={[type.headline, { color: t.label }]}>{ask.title}</Text>
          {ask.message === undefined ? null : <Text style={[type.footnote, { color: t.secondary }]}>{ask.message}</Text>}
          <TextInput
            value={typed}
            onChangeText={(text) => {
              setTyped(text);
              setProblem(undefined);
            }}
            autoFocus
            selectTextOnFocus
            returnKeyType="done"
            onSubmitEditing={done}
            accessibilityLabel="Name"
            placeholder="Name"
            placeholderTextColor={t.tertiary}
            selectionColor={t.accent}
            style={[type.body, styles.field, { color: t.label, backgroundColor: t.fillQuiet }]}
          />
          {problem === undefined ? null : <Text style={[type.footnote, { color: t.danger }]}>{problem}</Text>}
          <View style={styles.promptButtons}>
            <Pressable onPress={onClose} accessibilityRole="button" hitSlop={8}>
              <Text style={[type.body, { color: t.secondary }]}>Cancel</Text>
            </Pressable>
            <Pressable onPress={done} accessibilityRole="button" hitSlop={8}>
              <Text style={[type.body, styles.promptDone, { color: t.accent }]}>{ask.button}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/**
 * A section's label over its chats, Bots over the chats in none (sections.ts BOTS) the same: quiet, in line with the
 * avatars, with no line, its chevron beside the name pointing down while open. A tap folds the section to this one line,
 * its chevron turned to the side, which then says how many chats it holds, with a dot when one of them needs you or is
 * unread; held, its menu (none for Bots). VoiceOver reads it as a header that says folded or open.
 */
export function SectionLabel({ line, items, hub }: { line: Extract<SectionLine, { t: "section" }>; items: readonly MenuItem[]; hub: HubOrigin }) {
  const t = useTheme();
  return (
    <HoldMenu
      items={items}
      radius={LABEL_RADIUS}
      color={t.bg}
      onPress={() => {
        haptics.select();
        // Kept by hub, as the desktop keeps them (prefs.ts foldKey): each hub has its own Bots.
        // Hidden is folded until opened: what is kept for it is that it was (sections.ts foldOf).
        dispatchPrefs({ t: "fold", hub, ...foldOf(line.section.id, !line.folded) });
      }}
      accessibilityRole="header"
      accessibilityLabel={labelWords(line)}
      accessibilityHint={line.folded ? "Opens the section" : "Folds the section"}
      // A press dims the words, as iOS's headers that fold do: no fill, which ran as a grey band across the list.
      style={({ pressed }) => (pressed ? styles.labelPressed : null)}
    >
      <View style={styles.label}>
        <View style={styles.labelStart}>
          <Text style={[type.subhead, styles.labelName, { color: t.quiet }]} numberOfLines={1}>
            {line.section.name}
          </Text>
          <Icon name={line.folded ? "chevron" : "chevronDown"} size={11} color={t.tertiary} weight="medium" />
        </View>
        {line.folded ? (
          <View style={styles.labelEnd}>
            {line.dot ? <View style={[styles.labelDot, { backgroundColor: t.accentFill }]} /> : null}
            <Text style={[type.subhead, { color: t.tertiary }]}>{line.count}</Text>
          </View>
        ) : null}
      </View>
    </HoldMenu>
  );
}

/**
 * Where a header's words start: on the line every row's avatar starts on, a bot's body or a picture alike (ui/Avatar.tsx
 * BOT_INK_INSET: 3 pt into the row's 52 pt box, which starts at 16), less the 1 pt a letter's side bearing leaves at
 * this size, so the first letter's ink, not its frame, stands on that line.
 */
export const HEADER_INSET = 18;

/** A held label lifts as a card with these corners. */
const LABEL_RADIUS = shape.mark;

const styles = StyleSheet.create({
  // As tall as a finger needs (44 pt), its name nearer its own chats than those above.
  // Its words start on the avatars' line (HEADER_INSET): at the rows' 16 pt they stood left of the bots.
  label: { flexDirection: "row", alignItems: "flex-end", gap: space.sm, minHeight: 44, paddingLeft: HEADER_INSET, paddingRight: space.lg, paddingTop: space.lg, paddingBottom: 6 },
  labelPressed: { opacity: 0.5 },
  labelStart: { flex: 1, flexDirection: "row", alignItems: "center", gap: 6 },
  labelName: { flexShrink: 1 },
  labelEnd: { flexDirection: "row", alignItems: "center", gap: 6 },
  labelDot: { width: 8, height: 8, borderRadius: 8 / 2 },
  dim: { backgroundColor: "rgba(0,0,0,0.4)" },
  promptAt: { flex: 1, alignItems: "center", paddingTop: "30%", paddingHorizontal: space.xl },
  prompt: { alignSelf: "stretch", borderRadius: shape.float, borderCurve: "continuous", padding: space.lg, gap: space.sm },
  field: { borderRadius: shape.field, borderCurve: "continuous", paddingHorizontal: space.md, paddingVertical: 10, marginTop: space.xs },
  promptButtons: { flexDirection: "row", justifyContent: "flex-end", gap: space.xl, marginTop: space.sm },
  promptDone: { fontWeight: "600" },
});
